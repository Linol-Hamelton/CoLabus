'use strict';
// Client summaries omit raw banners and credentials; OS environment refresh stays in memory.
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const list = dir => { try { return fs.readdirSync(dir); } catch { return []; } };
const file = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const json = text => { try { return JSON.parse(text); } catch { return null; } };
// Public provider spellings that contain a credential word, each named whole by an owner decision; never a pattern:
// the Xiaomi Token Plan provider of the mimo CLI. The route inventory reads this list. It is a frozen array read through
// isPublicName; the lookup Set stays private, so no caller can add a name to it.
const PUBLIC_NAMES = Object.freeze(['xiaomi-token-plan-sgp', 'xiaomi-token-plan-sgp/mimo-v2.6-pro']);
const PUBLIC_SET = new Set(PUBLIC_NAMES);
const isPublicName = s => PUBLIC_SET.has(s);
const modelName = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(s) && (!/sk-|eyJ|token|secret/i.test(s) || isPublicName(s)) && !/[A-Za-z0-9_-]{40}/.test(s) ? s : null;
const models = text => [...new Set(String(text).split(/\r?\n/).map(s => modelName(s.trim())).filter(Boolean))].sort();

function registryEnv(env, platform, spawn = spawnSync) {
  const copy = { ...env, NO_COLOR: '1' };
  if (platform !== 'win32') return copy;
  if (typeof env.SystemRoot !== 'string' || !path.isAbsolute(env.SystemRoot)) throw new Error('REGISTRY_PATH_UNAVAILABLE');
  const ps = path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const r = spawn(ps, ['-NoProfile', '-NonInteractive', '-Command', "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','Machine')+';'+[Environment]::GetEnvironmentVariable('Path','User')"], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  if (r.status !== 0 || !String(r.stdout || '').trim()) throw new Error('REGISTRY_PATH_UNAVAILABLE');
  // Windows environment names are case insensitive; do not keep an older Path alongside PATH.
  for (const key of Object.keys(copy)) if (key.toLowerCase() === 'path') delete copy[key];
  copy.PATH = String(r.stdout).trim();
  return copy;
}

// Fixed OS metadata query only. Catalog variable names cannot inject PowerShell.
function registryKeyEnv(env, names, platform, spawn = spawnSync) {
  if (!Array.isArray(names) || names.some(n => typeof n !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(n))) throw Error('KEY_ENV_NAME_INVALID');
  const out = registryEnv(env, platform, spawn);
  if (platform !== 'win32' || !names.length) return out;
  const script = `[Console]::OutputEncoding=[Text.Encoding]::UTF8; $r=@{}; foreach($n in @(${names.map(n => `'${n}'`).join(',')})) { $v=[Environment]::GetEnvironmentVariable($n,'User'); if(-not $v){$v=[Environment]::GetEnvironmentVariable($n,'Machine')}; if($v){$r[$n]=$v} }; ConvertTo-Json -InputObject $r -Compress`;
  const r = spawn(path.join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile','-NonInteractive','-Command',script], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const values = r.status === 0 ? json(r.stdout) : null;
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw Error('KEY_ENV_UNAVAILABLE');
  for (const name of names) if (typeof values[name] === 'string' && values[name]) {
    for (const k of Object.keys(out)) if (k.toLowerCase() === name.toLowerCase()) delete out[k];
    out[name] = values[name];
  }
  return out;
}

function npmTarget(shim, io = { read, file }) {
  const matches = [...io.read(shim).matchAll(/"%dp0%\\([^"\r\n]+)"\s+%\*/g)];
  if (matches.length !== 1) return null;
  const dir = path.dirname(shim), target = path.resolve(dir, matches[0][1]);
  const relative = path.relative(dir, target);
  if (relative.startsWith('..') || path.isAbsolute(relative) || !io.file(target)) return null;
  return target;
}

// The MiniMax Code shim reads its release from the file `current` beside it and starts that release's Node entry; the
// release name keeps the shim's own grammar, and the entry must lie inside the shim's releases folder.
function mcodeTarget(shim, io = { read, file }) {
  const dir = path.dirname(shim), release = io.read(path.join(dir, 'current')).trim();
  if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(release) || !/SET \/P MCODE_RELEASE=<"%~dp0current"/i.test(io.read(shim))) return null;
  const target = path.join(dir, 'releases', release, 'node_modules/@minimax-ai/code/cli.js');
  const relative = path.relative(dir, target);
  return !relative.startsWith('..') && !path.isAbsolute(relative) && io.file(target) ? target : null;
}

function resolve(name, env, platform, home, io = { read, file, list }) {
  if (!/^[a-z][a-z0-9-]*$/.test(name)) return null;
  const dirs = String(env.PATH || env.Path || '').split(platform === 'win32' ? ';' : path.delimiter).filter(Boolean);
  const candidates = dirs.flatMap(d => (platform === 'win32' ? ['.exe', '.cmd'] : ['']).map(ext => path.join(d.replace(/^"|"$/g, ''), name + ext)));
  if (name === 'mcode' && platform === 'win32') {
    for (const candidate of candidates.filter(c => /\.cmd$/i.test(c) && io.file(c))) {
      const target = mcodeTarget(candidate, io);
      if (target) return { path: candidate, file: process.execPath, prefix: [target] };
    }
  }
  if (name === 'kilo') {
    for (const base of ['.vscode/extensions', '.vscode-insiders/extensions']) {
      const dir = path.join(home, base);
      for (const ext of io.list(dir).filter(n => /^kilocode\./i.test(n)).sort().reverse()) {
        candidates.push(path.join(dir, ext, 'bin', platform === 'win32' ? 'kilo.exe' : 'kilo'));
      }
    }
  }
  for (const candidate of candidates) {
    if (!io.file(candidate)) continue;
    if (name === 'copilot' && /[\\/]extensions[\\/].*copilot|[\\/]github\.copilot[^\\/]*[\\/]/i.test(candidate)) continue;
    if (/\.cmd$/i.test(candidate)) {
      const target = npmTarget(candidate, io);
      if (target && /\.exe$/i.test(target)) return { path: candidate, file: target, prefix: [] };
      if (target && /\.[cm]?js$/i.test(target)) return { path: candidate, file: process.execPath, prefix: [target] };
    } else return { path: candidate, file: candidate, prefix: [] };
  }
  return null;
}

function execute(resolved, args, env, cwd, spawn = spawnSync, timeout = 30000, binary = false) {
  if (!resolved) return { status: null, stdout: '', stderr: '', error: { code: 'ENOENT' } };
  try { return spawn(resolved.file, [...resolved.prefix, ...args], { cwd, env, shell: false, windowsHide: true, encoding: binary ? null : 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }); }
  catch { return { status: null, error: { code: 'SPAWN_FAILED' } }; }
}

function version(result) {
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (result.error || result.status !== 0 || /was not found|not installed|cannot find/i.test(text)) return null;
  return /\bv?(\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.]+)?)\b/.exec(text)?.[1] || null;
}

function login(id, run, home, io = { read, list, file }, now = Date.now(), network = true) {
  const unknown = { state: 'unknown', source: 'no-safe-check' };
  if (id === 'claude') {
    const r = run(['auth', 'status']), j = json(r.stdout);
    if (r.error || r.status !== 0 || typeof j?.loggedIn !== 'boolean') return unknown;
    return { state: j.loggedIn ? 'logged-in' : 'not-logged-in', source: 'claude-auth-status', subscription: ['free', 'pro', 'max', 'team', 'enterprise'].includes(j.subscriptionType) ? j.subscriptionType : null };
  }
  if (id === 'codex') {
    const r = run(['login', 'status']), s = `${r.stdout || ''}\n${r.stderr || ''}`;
    return { state: /not logged in/i.test(s) ? 'not-logged-in' : !r.error && r.status === 0 && /logged in/i.test(s) ? 'logged-in' : 'unknown', source: 'codex-login-status' };
  }
  if (id === 'mimo' && network) {
    const r = run(['auth', 'whoami']);
    return { state: /not logged in|unauthorized/i.test(`${r.stdout || ''}${r.stderr || ''}`) ? 'not-logged-in' : !r.error && r.status === 0 && /^\s*Provider:\s*\S+/mi.test(r.stdout || '') ? 'logged-in' : 'unknown', source: 'mimo-auth-whoami' };
  }
  if (id === 'vibe') {
    const j = json(io.read(path.join(home, '.vibe/whoami_cache.json')));
    const entries = Object.values(j || {}).filter(e => e?.payload && Number.isFinite(e.stored_at_timestamp));
    const e = entries.sort((a, b) => b.stored_at_timestamp - a.stored_at_timestamp)[0];
    if (e && e.stored_at_timestamp * 1000 <= now) return { state: 'cached', source: 'vibe-plan-cache', cachedAt: new Date(e.stored_at_timestamp * 1000).toISOString(), subscription: ['free', 'pro', 'team', 'enterprise'].includes(e.payload.plan_type) ? e.payload.plan_type : null };
  }
  if (id === 'kimi') return { state: 'unknown', source: io.list(path.join(home, '.kimi-code/credentials')).length ? 'credential-file-present' : 'credential-file-absent' };
  return unknown;
}

function configuredModels(id, home, io = { read }) {
  const rel = id === 'kimi' ? '.kimi-code/config.toml' : id === 'vibe' ? '.vibe/config.toml' : null;
  if (!rel) return [];
  const text = io.read(path.join(home, rel));
  const found = new Set();
  let modelSection = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) modelSection = /^\s*\[\[?models(?:\.[^\]]+)?\]\]?\s*(?:#.*)?$/.test(line);
    const alias = id === 'kimi' && /^\s*\[models\.(?:"([^"]+)"|([A-Za-z0-9._:/-]+))\]\s*(?:#.*)?$/.exec(line);
    if (alias && modelName(alias[1] || alias[2])) found.add(alias[1] || alias[2]);
    const m = /^\s*(default_model|active_model|model|name)\s*=\s*"([^"\r\n]+)"/.exec(line);
    if (m && (m[1] !== 'name' || modelSection) && modelName(m[2])) found.add(m[2]);
  }
  return [...found].sort();
}

// Model listing commands: inventory, never permission. Each is quoted from the client's own help, read on 2026-12-24 with
// the version named. A client without a row has no listing command in its help (NO_LISTING) and keeps its static rows.
// The stdout of a listing is parsed here, in memory, and never kept: kimi and mcode print credential fields beside the
// models, so only the whitelisted fields below leave this function, and every name passes modelName.
const spec = (args, format, help) => Object.freeze({ args: Object.freeze(args), format, help });
const LISTINGS = Object.freeze({
  kilo: spec(['models', '--verbose'], 'blocks', 'kilo 7.9.3 --help: "kilo models [provider]  list all available models"; models --help: "--verbose  use more verbose model output (includes metadata like costs)"'),
  opencode: spec(['models', '--verbose'], 'blocks', 'opencode 1.19.5 --help: "opencode models [provider]  list all available models"; models --help: "--verbose  use more verbose model output (includes metadata like costs)"'),
  mimo: spec(['models', '--verbose'], 'blocks', 'mimo 0.1.18 --help: "mimo models [provider]  list all available models"; models --help: "--verbose  use more verbose model output (includes metadata like costs)"'),
  codex: spec(['debug', 'models'], 'codex', 'codex-cli 0.178.0 debug --help: "models  Render the raw model catalog as JSON"'),
  kimi: spec(['provider', 'list', '--json'], 'kimi', 'kimi 2.10.0 provider --help: "list [options]  Show configured providers and their model counts"; provider list --help: "--json  Emit the raw providers/models config as JSON."'),
  mcode: spec(['provider', 'list', '--json'], 'mcode', 'mcode 0.8.0 provider --help: "list [options]  List configured providers"; provider list --help: "--json  print a JSON document"'),
});
const NO_LISTING = Object.freeze({
  claude: 'claude 2.1.312 --help: the command list names no model listing command',
  vibe: 'vibe 3.2.7 --help and vibe config --help: no model listing command (config schema only)',
  cline: 'cline is not installed on this host: its help was not read, so no listing command is known',
});
const LISTING_TIMEOUT_MS = 120000;
// These clients answer from a models cache of their own, which may be days old or the one they were built with. Their help
// (the versions above) names "--refresh  refresh the models cache from models.dev": a refresh of the lists asks for it, so
// a list that is only old never makes a served model look gone; without the network the listing fails and the rows stay.
const FRESH_LISTING = Object.freeze({ kilo: '--refresh', opencode: '--refresh', mimo: '--refresh' });
// The boundary of every parser of a source, a client or a public list: a count or a price that is absent, of another type
// or outside the range the listing document and the layer of route models hold is unknown (null) from here on. No later
// step clamps, repairs or refuses such a value, so one odd field costs that field alone.
const stated = Object.freeze({ count: v => (Number.isSafeInteger(v) && v >= 0 && v <= 1e9 ? v : null), price: v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1e6 ? v : null) });
const { count, price } = stated;
// The listing document holds at most 16 efforts of a model: a longer list is unknown, like every value out of range.
const levels = list => { const out = [...new Set((Array.isArray(list) ? list : []).filter(s => typeof s === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(s)))]; return out.length <= 16 ? out : []; };
// A provider as the listing document and the layer of route models hold it: one plain word, no colon and no slash.
const providerName = s => (modelName(s) !== null && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s) ? s : null);
const OUTPUTS = ['text', 'image', 'video', 'audio', 'pdf'];
// A name the guard refuses is counted, never kept or printed, and so is a model whose provider the listing document cannot
// hold: it costs that model alone. An entry with a good name whose record is not in the form read here is counted as
// unread: the listing was then not read whole, and listing() answers for it.
function listedModels(format, stdout) {
  const out = [], seen = new Set();
  let refused = 0, unread = 0;
  const push = m => {
    // Two spellings that differ by their letter case alone are one model: the first one stands for it.
    const key = `${m.provider}\0${m.id}`.toLowerCase();
    if (!modelName(m.id) || !providerName(m.provider)) { refused++; return; }
    if (m.id.includes('/') && m.id.split('/')[0] !== m.provider) { unread++; return; }
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ id: m.id, provider: m.provider, efforts: m.efforts || [], window: m.window ?? null, maxOutput: m.maxOutput ?? null,
      pricePerM: m.pricePerM || null, free: m.free === true, output: m.output?.length ? m.output : null });
  };
  const text = String(stdout || '');
  if (format === 'blocks') {
    // "provider/model" lines, each followed by its JSON metadata block; mimo appends " — window ..." to the name.
    for (const block of text.split(/\r?\n(?=\S+\/)/)) {
      const nl = block.indexOf('\n'), js = nl < 0 ? -1 : block.indexOf('{', nl), name = (nl < 0 ? block : block.slice(0, nl)).trim().split(/\s+/)[0];
      const d = js < 0 ? null : json(block.slice(js));
      // A model line without a record that reads is a model that was not read; a line without a model name is no entry.
      if (!d || typeof d !== 'object' || typeof d.providerID !== 'string') { if (name.includes('/') && modelName(name)) unread++; continue; }
      const stated = d.capabilities?.output && typeof d.capabilities.output === 'object' ? OUTPUTS.filter(k => d.capabilities.output[k] === true) : null;
      push({ id: name, provider: d.providerID, efforts: levels(Object.keys(d.variants || {}).filter(v => !/^(none|instant)$/.test(v))),
        window: count(d.limit?.context), maxOutput: count(d.limit?.output),
        pricePerM: d.cost && typeof d.cost === 'object' ? { in: price(d.cost.input), out: price(d.cost.output) } : null, free: d.isFree === true, output: stated });
    }
  } else if (format === 'codex') {
    for (const m of Array.isArray(json(text)?.models) ? json(text).models : []) {
      if (typeof m?.slug !== 'string') { unread++; continue; }
      push({ id: m.slug, provider: 'openai', efforts: levels((m.supported_reasoning_levels || []).map(l => l?.effort)), window: count(m.context_window), output: ['text'] });
    }
  } else if (format === 'kimi') {
    // Only the models table is read; the providers table carries the sign-in fields and is never touched.
    const table = json(text)?.models;
    for (const [alias, m] of Object.entries(table && typeof table === 'object' && !Array.isArray(table) ? table : {})) {
      if (!alias.includes('/')) continue;
      push({ id: alias, provider: alias.split('/')[0], efforts: levels(m?.supportEfforts), window: count(m?.maxContextSize), output: ['text'] });
    }
  } else if (format === 'mcode') {
    for (const p of Array.isArray(json(text)?.providers) ? json(text).providers : []) {
      for (const m of Array.isArray(p?.models) ? p.models : []) {
        const id = typeof m === 'string' ? m : typeof m?.id === 'string' ? m.id : null;
        if (id && typeof p.providerId === 'string') push({ id: id.includes('/') ? id : `${p.providerId}/${id}`, provider: id.includes('/') ? id.split('/')[0] : p.providerId, output: ['text'] });
        else unread++;
      }
    }
  }
  out.sort((a, b) => a.provider.localeCompare(b.provider, 'en') || a.id.localeCompare(b.id, 'en'));
  return Object.defineProperties(out, { refused: { value: refused }, unread: { value: unread } });
}
// The class of a listing that gave no models. The text is read for its class only and is never retained.
function listingError(result) {
  if (result.error) return result.error.code === 'ENOENT' ? 'NOT_INSTALLED' : result.error.code === 'ETIMEDOUT' ? 'TIMEOUT' : 'SPAWN_FAILED';
  const text = `${result.stdout || ''}\n${result.stderr || ''}`;
  if (result.status === 0) return null;
  if (/not logged in|log ?in|sign ?in|unauthori[sz]ed|\b40[13]\b|authenticat/i.test(text)) return 'AUTH_REQUIRED';
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|getaddrinfo|fetch failed|network/i.test(text)) return 'NETWORK_FAILED';
  return 'EXIT_NONZERO';
}
// One listing entry of a client: listed, listing-unavailable with its error class, or no-listing-command.
function listing(id, resolved, run) {
  const command = LISTINGS[id] ? `${id} ${LISTINGS[id].args.join(' ')}` : null;
  const entry = (state, errorClass, models = [], refused = 0) => ({ client: id, state, command, errorClass, refused, models: [...models] });
  // A client without a listing command keeps its static rows; one that is not installed says so.
  if (!LISTINGS[id]) return resolved ? entry('no-listing-command', null) : entry('listing-unavailable', 'NOT_INSTALLED');
  if (!resolved) return entry('listing-unavailable', 'NOT_INSTALLED');
  let result;
  try { result = run(LISTINGS[id].args, LISTING_TIMEOUT_MS); } catch { return entry('listing-unavailable', 'SPAWN_FAILED'); }
  const failed = listingError(result || { error: { code: 'SPAWN_FAILED' } });
  if (failed) return entry('listing-unavailable', failed);
  // An answer in a form the parser does not know costs this client alone: the entry is named and the others stay listed.
  let models;
  try { models = listedModels(LISTINGS[id].format, result.stdout); } catch { return entry('listing-unavailable', 'PARSE_FAILED'); }
  // A listing that was not read whole says nothing about a model it does not name: the client keeps what it had.
  if (models.unread) return entry('listing-unavailable', 'PARSE_FAILED', [], models.refused);
  if (models.length) return entry('listed', null, models, models.refused);
  return entry('listing-unavailable', LISTINGS[id].format === 'blocks' || json(result.stdout) ? 'EMPTY_LISTING' : 'PARSE_FAILED', [], models.refused);
}

// The listing document of every client of LISTINGS and NO_LISTING, one entry each, in name order. The caller checks it
// with inventory.readListing and modelName before any use; nothing here writes a file.
function collectListings(d) {
  const env = d.env, io = { read: d.read || read, file: d.file || file, list: d.list || list };
  const listings = [];
  for (const id of [...new Set([...Object.keys(LISTINGS), ...Object.keys(NO_LISTING)])].sort()) {
    const r = (d.resolve || resolve)(id, env, d.platform, d.home, io);
    listings.push(listing(id, r, (args, timeout) => (d.execute || execute)(r, args, env, d.cwd, undefined, timeout)));
  }
  return { schema: 'access-listing/1', at: new Date(d.now).toISOString(), listings };
}

// Stops a listing command with everything it started: an npm shim starts the real client as its child, so stopping the shim
// alone would leave the client running.
function stopTree(child, env, platform = process.platform) {
  if (!child.pid) return;
  if (platform === 'win32') {
    const root = env.SystemRoot || process.env.SystemRoot || 'C:/Windows';
    spawnSync(path.join(root, 'System32/taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], { shell: false, stdio: 'ignore', timeout: 5000, windowsHide: true });
  } else { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}
// One listing command without blocking the others: the result has the shape execute() gives, and closed: true when the client
// closed its output. That record, written here where the end of the stream is seen, is the only proof that the answer is
// whole. The end of the client itself is no such proof: a shim may end while the real client still writes, so the wait goes
// on until the output is closed or the limit is over, and at the limit there is no answer. A client that ended is not
// stopped by its number any more, which may belong to another process by then.
const MAX_LISTING_BYTES = 8 * 1024 * 1024;
const CLOSE_GRACE_MS = 2000;
function start(resolved, args, env, cwd, timeout = LISTING_TIMEOUT_MS, run = spawn) {
  return new Promise(done => {
    let child, timer = null, size = 0, over = false, ended = null, closed = false;
    const out = { stdout: [], stderr: [] };
    const text = k => Buffer.concat(out[k]).toString('utf8');
    const finish = result => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      for (const k of ['stdout', 'stderr']) child?.[k]?.destroy();
      child?.unref?.();
      done(result);
    };
    try { child = run(resolved.file, [...resolved.prefix, ...args], { cwd, env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' }); }
    catch { finish({ status: null, error: { code: 'SPAWN_FAILED' } }); return; }
    const stop = code => { if (!over) { if (!ended) stopTree(child, env); finish({ status: null, error: { code } }); } };
    timer = setTimeout(() => stop('ETIMEDOUT'), timeout);
    for (const k of ['stdout', 'stderr']) {
      child[k].on('data', b => { size += b.length; if (size > MAX_LISTING_BYTES) stop('ENOBUFS'); else out[k].push(b); });
      child[k].on('error', () => stop('EPIPE'));
    }
    child.on('error', error => finish({ status: null, error: { code: error.code || 'SPAWN_FAILED' } }));
    // A client that ended well with its output closed has answered, whoever still holds its error output open.
    const answered = () => { if (ended?.status === 0 && closed) finish({ status: 0, stdout: text('stdout'), stderr: text('stderr'), closed: true }); };
    child.stdout.on('end', () => { closed = true; answered(); });
    child.on('exit', status => { ended = { status }; answered(); });
    child.on('close', status => finish({ status, stdout: text('stdout'), stderr: text('stderr'), closed: true }));
  });
}
// The document of collectListings with the commands of all clients running at once, each under its own limit: one slow,
// absent or failing client costs its own entry and nothing else. Returns { doc, seconds }; seconds holds the time of each
// command that ran. d.start replaces the process (tests); a start that never answers is cut at the same limit, and a result
// without the record that its output was closed is an answer cut in the middle, whatever it holds.
async function collectListingsAtOnce(d) {
  const io = { read: d.read || read, file: d.file || file, list: d.list || list }, limit = d.timeout || LISTING_TIMEOUT_MS;
  const found = new Map(), results = new Map(), seconds = {};
  await Promise.all(Object.keys(LISTINGS).map(async id => {
    const r = (d.resolve || resolve)(id, d.env, d.platform, d.home, io);
    found.set(id, r);
    if (!r) return;
    const from = Date.now();
    let timer;
    const cut = new Promise(done => { timer = setTimeout(() => done({ status: null, error: { code: 'ETIMEDOUT' } }), limit + CLOSE_GRACE_MS); });
    try {
      const got = await Promise.race([(d.start || start)(r, [...LISTINGS[id].args, ...(FRESH_LISTING[id] ? [FRESH_LISTING[id]] : [])], d.env, d.cwd, limit), cut]);
      results.set(r, got?.status === 0 && got.closed !== true ? { status: null, error: { code: 'ETIMEDOUT' } } : got);
    } catch { results.set(r, { status: null, error: { code: 'SPAWN_FAILED' } }); }
    finally { clearTimeout(timer); }
    seconds[id] = Math.round((Date.now() - from) / 100) / 10;
  }));
  const doc = collectListings({ ...d, resolve: (id, ...rest) => found.has(id) ? found.get(id) : (d.resolve || resolve)(id, ...rest), execute: r => results.get(r) });
  return { doc, seconds };
}

module.exports = { read, list, file, json, PUBLIC_NAMES, isPublicName, modelName, models, registryEnv, registryKeyEnv, npmTarget, mcodeTarget, resolve, execute, version, login, configuredModels,
  LISTINGS, NO_LISTING, LISTING_TIMEOUT_MS, FRESH_LISTING, stated, listedModels, listingError, listing, collectListings, start, collectListingsAtOnce };
