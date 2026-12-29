'use strict';
// Seat slots: the ONE counter of live seats of a host. Every consumer (the launch gate,
// seat-count, wait-slot, author-launch and the cycle adapter) reads its seats from here, so
// the operator and the kernel always see the same set.
//
// One identity rule for every consumer: a seat ends only through `marker.ended` or a
// terminal record of the SAME attempt. The attempt is the pair (wrapperPid, startedAt) that
// the running record carries; a terminal record of another attempt (another PID or another
// start) never ends this seat, and the raw output of the launch never ends it either.
//
// One liveness rule: the seat lives while its wrapper process or its child process lives.
// A PID that was reused by another process (its start time is later than the attempt plus
// the reuse window) is not this seat. EPERM means alive, ESRCH means gone, and an unknown
// start time stays alive. The six hour cutoff applies only when no PID of the attempt lives.
//
// One domain rule: the roots are derived from the repository, not configured. They are the
// kernel runtime under the main root, the operator-kit root under the git common dir and the
// runtime a caller passes. A root is normalized (real path, folded case on Windows) so two
// spellings of one directory are one root.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const seatPolicy = require('./seat-policy.cjs');
const realPath = require('./real-path.cjs');

const MAX_AGE_MS = 6 * 3600 * 1000;
const PID_REUSE_MS = 120000;
const RUNNING = '.running.json';
const TERMINAL = '.terminal.json';
// Every field the launch wrapper (docs/ops/launch-wrapper.cjs) writes into these two records, and no other. The launch base, the
// child fields set at spawn, the SEAT-SPAWN and refusal lines and the idle flag reach both records (watch copies a dead launch's
// running record into its terminal); claim release and the end mark only the running record; the outcome only the terminal record.
// The cycle reader (tools/cycle/input-shapes.cjs) accepts exactly these lists and refuses any other field. The worktree head at
// spawn and the author candidate capture are part of the launch base; the candidate update and the launch refusal class are outcomes.
const LAUNCH_FIELDS = ['name', 'stream', 'task', 'owner', 'wrapperPid', 'startedAt', 'command', 'client', 'model', 'certifier', 'routeGate', 'launchRole',
  'completionMarker', 'spawnProof', 'precert', 'wrapperLaunchId', 'tempSweep', 'worktree', 'tempDir', 'resolver', 'taskFrame', 'selectionShadow',
  'riskClass', 'tier', 'assignLaunch', 'seatPersistenceBefore', 'childPid', 'cycleStop', 'seatSpawn', 'refusal', 'idle', 'head', 'candidateBefore', 'seatEndRetryOf', 'seatEndInputs'];
const RECORD_FIELDS = Object.freeze({
  running: Object.freeze([...LAUNCH_FIELDS, 'claimReleasedAt', 'ended']),
  terminal: Object.freeze([...LAUNCH_FIELDS, 'status', 'exitCode', 'signal', 'failureClass', 'reason', 'endedAt', 'wallSeconds', 'lastLines', 'note',
    'usage', 'writeBoundary', 'tokens', 'cost', 'seatRoute', 'seatPersistence', 'candidateShaUpdate', 'seatEnd', 'seatEndRetry', 'launchRefusal'])
});

function aliveDefault(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// The start times read in this process, kept for START_TTL_MS (LAUNCH-INTAKE-SPEED lis1): one seat count asks for the same
// PIDs again and again, and every probe is one PowerShell process. A PID reused inside that window keeps the earlier start
// time, which counts the seat as live (the safe side of the reuse rule), never as gone.
const START_TTL_MS = 60000;
const starts = new Map();
const remembered = pid => { const e = starts.get(pid); return e && Date.now() - e.at < START_TTL_MS ? e : null; };

// The start time of a process, or NaN when it cannot be read. An unknown start time is
// never a proof of reuse.
function processStartMs(pid) {
  if (pid === process.pid) return Date.now() - process.uptime() * 1000;
  const known = remembered(pid);
  if (known) return known.ms;
  const r = process.platform === 'win32'
    ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString("o")`], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
    : spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 20000 });
  const ms = r.error || r.status !== 0 ? NaN : Date.parse(String(r.stdout || '').trim());
  starts.set(pid, { ms, at: Date.now() });
  return ms;
}

// The start times of several PIDs in one probe process per 64 PIDs, kept like a single probe. A PID the probe does not
// name (gone, or its start time not readable) is left to the single probe, so the batch never decides less than it would.
function processStartsMs(pids) {
  const want = [...new Set(pids)].filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid && !remembered(pid));
  for (let i = 0; i < want.length; i += 64) {
    const chunk = want.slice(i, i + 64);
    const r = process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `foreach ($p in Get-Process -Id ${chunk.join(',')} -ErrorAction SilentlyContinue) { try { '{0} {1}' -f $p.Id, $p.StartTime.ToUniversalTime().ToString('o') } catch { } }; exit 0`], { encoding: 'utf8', windowsHide: true, timeout: 20000 })
      : spawnSync('ps', ['-p', chunk.join(','), '-o', 'pid=,lstart='], { encoding: 'utf8', timeout: 20000 });
    if (r.error || r.status !== 0 && process.platform === 'win32') continue;
    const at = Date.now();
    for (const line of String(r.stdout || '').split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
      const pid = m ? Number(m[1]) : NaN;
      if (chunk.includes(pid) && Number.isFinite(Date.parse(m[2]))) starts.set(pid, { ms: Date.parse(m[2]), at });
    }
  }
}

// The states of the seats of one root in name order. Without an injected probe the PIDs the states ask about are read in
// one batch first: every state is computed with an unknown start time (which keeps a seat live), and only the states that
// asked are computed again with the real start times, so the result is the one of the single probes.
function seatStates(root, names, options) {
  if (options.processStartMs) return names.map(name => seatState(root, name, options));
  const asked = names.map(() => []);
  const states = names.map((name, i) => seatState(root, name, { ...options, processStartMs: pid => { asked[i].push(pid); return NaN; } }));
  if (!asked.some(a => a.length)) return states;
  processStartsMs(asked.flat());
  return states.map((state, i) => asked[i].length ? seatState(root, names[i], { ...options, processStartMs }) : state);
}

const json = (io, file) => { try { return JSON.parse(io.readFileSync(file, 'utf8')); } catch { return null; } };

// The attempt of a marker: the pair that names one launch. Without it the marker cannot
// belong to a seat. A start that is not a valid date names no attempt: a damaged pair of
// records never proves that they belong together.
function attemptOf(marker) {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  if (!Number.isSafeInteger(marker.wrapperPid) || marker.wrapperPid <= 0) return null;
  if (typeof marker.startedAt !== 'string' || !Number.isFinite(Date.parse(marker.startedAt))) return null;
  return { wrapperPid: marker.wrapperPid, startedAt: marker.startedAt };
}

// The terminal identity: the same attempt and nothing else.
function sameAttempt(marker, terminal) {
  const a = attemptOf(marker), b = attemptOf(terminal);
  return Boolean(a && b && a.wrapperPid === b.wrapperPid && a.startedAt === b.startedAt);
}

// The state of one seat inside one root. -> { live, marker, attempt, reason, mtimeMs }
function seatState(runtimeDir, name, options = {}) {
  const io = options.io || fs;
  const dir = path.resolve(runtimeDir);
  const runningFile = path.join(dir, name + RUNNING);
  let st;
  try { st = io.statSync(runningFile); } catch { return { live: false, marker: null, attempt: null, reason: 'no-marker', mtimeMs: null }; }
  const now = options.now === undefined ? Date.now() : options.now;
  const maxAgeMs = options.maxAgeMs === undefined ? MAX_AGE_MS : options.maxAgeMs;
  const marker = json(io, runningFile);
  const attempt = attemptOf(marker);
  const dead = reason => ({ live: false, marker, attempt, reason, mtimeMs: st.mtimeMs });
  // A corrupt marker never disappears silently: the seat is counted (with an unknown client)
  // until the age cutoff, because nothing proves that the launch ended.
  if (!marker) return now - st.mtimeMs > maxAgeMs ? dead('expired') : { live: true, marker: null, attempt: null, corrupt: true, reason: 'corrupt-marker', mtimeMs: st.mtimeMs };
  if (marker.ended) return dead('ended');
  // read only here: a marker that says ended needs no second file
  const terminal = json(io, path.join(dir, name + TERMINAL));
  if (sameAttempt(marker, terminal)) return dead('terminal');
  const kill = options.kill || process.kill;
  const startedMs = Date.parse(marker.startedAt);
  // The liveness of one PID of the attempt. A PID whose process started after the attempt
  // (plus the reuse window) belongs to another process and is not this seat.
  const pidLives = pid => {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { kill(pid, 0); } catch (e) { if (!e || e.code !== 'EPERM') return false; }
    const created = (options.processStartMs || processStartMs)(pid);
    if (Number.isFinite(created) && Number.isFinite(startedMs) && created > startedMs + PID_REUSE_MS) return false;
    return true;
  };
  const wrapperAlive = pidLives(marker.wrapperPid);
  const childAlive = pidLives(marker.childPid);
  if (!wrapperAlive && !childAlive) {
    // No PID of the attempt lives: only then does the age of the record end the seat.
    return now - st.mtimeMs > maxAgeMs ? dead('expired') : dead('process-gone');
  }
  return { live: true, marker, attempt, reason: null, mtimeMs: st.mtimeMs, wrapperAlive, childAlive };
}

// The client of a seat, in this order (lis3, audit D1 of 2026-12-03): the explicit client of the record (the route gate, the
// record, the resolver, a --client of the command), the engine the command names, the model of a Claude or Gemini launch,
// the name of the seat. A launcher is never a client: `node kilo-seat.cjs` is a Kilo seat, never a `node` seat (the wrapper
// records only the first word of the command, so the name then decides). A seat that none of them names is UNKNOWN_CLIENT,
// and counts once in its own pool and in the host total; named warnings keep legacy records visible (LIS5).
// The name patterns are data (.ai/bin/ops-tools/seat-caps.json keeps only the names).
const UNKNOWN_CLIENT = seatPolicy.UNKNOWN_CLIENT;
const LAUNCHERS = new Set(['node', 'nodejs', 'cmd', 'bash', 'sh', 'powershell', 'pwsh', 'python', 'python3', 'py', 'npx', 'env', 'wsl', 'bun', 'deno']);
// The engine scripts whose name does not say their client (the launch tools of the operator).
const ENGINE_CLIENTS = Object.freeze({ 'opus-launch': 'claude', 'sonnet-launch': 'claude' });
function commandTokens(command) {
  if (Array.isArray(command)) return command.filter(token => typeof token === 'string');
  if (typeof command !== 'string') return [];
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
}
// Both option forms (--key VALUE, --key=VALUE), the first one.
function commandOption(tokens, key) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === `--${key}`) return typeof tokens[i + 1] === 'string' && tokens[i + 1].trim() ? tokens[i + 1] : null;
    if (tokens[i].startsWith(`--${key}=`) && tokens[i].length > key.length + 3) return tokens[i].slice(key.length + 3);
  }
  return null;
}
// The arguments of a launcher (lis4, certifier gliss2715 F02): the options whose value is the next word (never the engine),
// the options after which the next word is the script, the options after which the next word is a whole command line, and
// the options of inline code (no script names the engine). A script of node or python is a file: a bare word after their
// options is the value of an option this table does not name, never the engine. PowerShell and cmd options ignore case.
const NODE_ARGS = { file: true, inline: ['-e', '--eval', '-p', '--print'],
  value: ['--title', '--max-old-space-size', '--max-semi-space-size', '--stack-size', '-r', '--require', '--import', '--loader',
    '--experimental-loader', '--env-file', '--inspect-port', '--conditions', '-C', '--input-type', '--disable-warning', '--watch-path'] };
const PYTHON_ARGS = { file: true, value: ['-W', '-X', '--check-hash-based-pycs'], script: ['-m'], inline: ['-c'] };
const POWERSHELL_ARGS = { fold: true, script: ['-file', '-f'], command: ['-command', '-c'], inline: ['-encodedcommand', '-e', '-ec'],
  value: ['-executionpolicy', '-ep', '-ex', '-workingdirectory', '-wd', '-windowstyle', '-w', '-outputformat', '-of',
    '-inputformat', '-if', '-configurationname', '-version', '-v', '-settingsfile', '-psconsolefile', '-custompipename'] };
const SHELL_ARGS = { value: ['-o', '+o', '--rcfile', '--init-file'], command: ['-c'] };
const LAUNCHER_ARGS = { node: NODE_ARGS, nodejs: NODE_ARGS, bun: NODE_ARGS, deno: NODE_ARGS,
  python: PYTHON_ARGS, python3: PYTHON_ARGS, py: PYTHON_ARGS, powershell: POWERSHELL_ARGS, pwsh: POWERSHELL_ARGS,
  cmd: { fold: true, command: ['/c', '/k'] }, bash: SHELL_ARGS, sh: SHELL_ARGS,
  npx: { value: ['-p', '--package'], command: ['-c', '--call'] },
  env: { assignments: true, value: ['-u', '--unset', '-C', '--chdir'], command: ['-S', '--split-string'] },
  wsl: { value: ['-d', '--distribution', '-u', '--user', '--cd'], command: ['-e', '--exec'] } };
const engineName = token => path.basename(token.replace(/\\/g, '/')).toLowerCase().replace(/(\.(c?js|mjs|exe|cmd|bat|ps1|sh|py))+$/, '');
const fileLike = token => /[\\/]/.test(token) || /\.(c?js|mjs|ts|py|exe|cmd|bat|ps1|sh)$/i.test(token);
// The client of the engine: the script argument after the launchers, their options and the values of those options, by the
// declared map or by the first part of its name (kilo-seat.cjs, codex.cmd, kilo.exe). Anything else names no engine.
function engineClient(tokens, known) {
  let args = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i], name = engineName(token);
    if (LAUNCHERS.has(name)) { args = LAUNCHER_ARGS[name] || {}; continue; }
    const key = args.fold ? token.toLowerCase() : token;
    if (/^[-+]./.test(token) || /^\/[a-z]$/i.test(token)) {
      if (token.includes('=')) continue;
      if (args.inline?.includes(key)) return null;
      if (args.value?.includes(key)) { i++; continue; }
      if (args.script?.includes(key)) { args = {}; continue; }
      if (args.command?.includes(key) && /\s/.test(tokens[i + 1] || '')) return engineClient(commandTokens(tokens[i + 1]), known);
      continue;
    }
    if (args.assignments && /^[A-Za-z_]\w*=/.test(token) || args.file && !fileLike(token)) continue;
    if (Object.hasOwn(ENGINE_CLIENTS, name)) return ENGINE_CLIENTS[name];
    const first = name.split(/[-_.]/)[0];
    return known(first) ? first : null;
  }
  return null;
}
function patternRows(patterns) {
  if (Array.isArray(patterns)) return patterns;
  return patterns && Array.isArray(patterns.clients) ? patterns.clients : [];
}
function clientOf(name, patterns) {
  const folded = String(name || '').toLowerCase();
  for (const row of patternRows(patterns)) if (row.patterns.some(pattern => pattern.test(folded))) return row.name;
  return 'other';
}
function canonicalClient(client, patterns) {
  const folded = String(client).toLowerCase();
  const rows = patternRows(patterns);
  if (!rows.length || folded === UNKNOWN_CLIENT) return folded;
  if (seatPolicy.clientId(folded) || rows.some(row => row.name === folded)) return folded;
  const matched = clientOf(folded, rows);
  // Explicit identities that match no alias keep distinct default-capped pools.
  // A marker with no identity still reaches this function as `other`.
  return matched === 'other' ? folded : matched;
}
function recordedClient(marker, name, patterns) {
  const rows = patternRows(patterns);
  const tokens = commandTokens(marker.command);
  const explicit = [marker.routeGate && marker.routeGate.client, marker.client,
    marker.resolver && marker.resolver.operator && marker.resolver.operator.client, commandOption(tokens, 'client')]
    .find(value => typeof value === 'string' && value.trim());
  const known = client => rows.some(row => row.name === client) || seatPolicy.clientId(client);
  if (explicit) return explicit;
  const engine = engineClient(tokens, known);
  if (engine) return engine;
  const rawModel = recordedModel(marker);
  const model = typeof rawModel === 'string' ? rawModel : '';
  const byName = clientOf(name, rows);
  if (/^claude-/.test(model)) return byName === 'cline' ? 'cline' : 'claude';
  if (/^gemini-/.test(model)) return byName === 'kilo' ? 'kilo' : 'cline';
  return byName === 'other' ? UNKNOWN_CLIENT : byName;
}

function recordedModel(marker) {
  const tokens = commandTokens(marker.command);
  return (marker.routeGate && marker.routeGate.model) || marker.model
    || (marker.resolver && marker.resolver.operator && marker.resolver.operator.model)
    || commandOption(tokens, 'model') || null;
}

// Unknown clients have one separate pool, never a unit in every known client/route pool.
function seatInClient(seat, client) {
  return seat.client === client;
}
function seatInRoute(seat, route, policy) {
  return seat.client !== UNKNOWN_CLIENT && seat.route === route;
}
function identityWarnings(seats) {
  return seats.filter(seat => !seat.client || seat.client === UNKNOWN_CLIENT).map(seat => ({
    level: 'WARN', code: 'live-seat-client-unknown', seat: seat.name || 'unnamed-seat',
    ...(seat.root ? { root: seat.root } : {}),
    fix: 'Restart the named seat with docs/ops/launch-wrapper.cjs --client CLIENT.'
  }));
}

// The normalized identity of a root: the real path, folded on Windows. Two spellings of one
// directory are one root. A root that does not exist yet is named by its nearest existing
// ancestor; an existing root whose real path cannot be proven throws, because its spelling
// would make it a second identity (a worktree that looks free, a domain that looks foreign).
function normalizeRoot(dir, io = fs) {
  const real = realPath.forFs(io).physicalPathSync(path.resolve(dir));
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function gitCommonDir(cwd) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, encoding: 'utf8', windowsHide: true, timeout: 20000, env: require('../repo-paths.cjs').closedGitEnv() });
  return !r.error && r.status === 0 && r.stdout.trim() ? path.resolve(r.stdout.trim()) : null;
}
function gitMainRoot(cwd) {
  const common = gitCommonDir(cwd);
  return common ? path.resolve(common, '..') : null;
}

// The domain of the counter: the roots the repository derives plus the runtime of the
// caller. An explicit domain (a fixture) or an injected root set replaces the derived set.
// The derived set needs a repository: without one the caller sees only the roots it named.
// -> { roots: [absolute directories], closed: [the derived roots] }
function domainRoots(options = {}) {
  const declared = options.domain === undefined || options.domain === null
    ? []
    : (Array.isArray(options.domain) ? options.domain : [options.domain]).map(dir => path.resolve(dir));
  const closed = [];
  if (options.repo || options.mainRoot || options.gitCommonDir) {
    const repo = path.resolve(options.repo || process.cwd());
    const main = options.mainRoot ? path.resolve(options.mainRoot) : gitMainRoot(repo);
    const common = options.gitCommonDir ? path.resolve(options.gitCommonDir) : gitCommonDir(repo);
    if (main) {
      closed.push(path.join(main, '.ai', 'runtime'));
      // The operator's configured runtime is derived from the main checkout, never
      // from the requested launch runtime. All consumers must count the same root.
      try { closed.push(path.join(main, require('../operator/layer.cjs').loadSettings(main).runtime)); }
      catch { /* an absent or invalid operator setting adds no root */ }
    }
    if (common) closed.push(path.join(common, 'operator-kit'));
  }
  // The injected roots REPLACE the derived set: a fixture names its own domain.
  const injected = options.inject === undefined || options.inject === null
    ? []
    : (Array.isArray(options.inject) ? options.inject : [options.inject]).map(dir => path.resolve(dir));
  const roots = [];
  const seen = new Set();
  for (const dir of [...declared, ...(injected.length ? injected : closed), ...(options.runtimeDir ? [path.resolve(options.runtimeDir)] : [])]) {
    const key = normalizeRoot(dir);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(dir);
  }
  return { roots, closed, injected };
}

// The names of one root of the domain, or null when the root cannot be listed. On Windows a guarded atomic
// write (path-safe writeAtomicGuarded) holds its directory with an exclusive handle for the moment of the
// write, and a listing meanwhile fails EBUSY: the listing waits for that pin, bounded. Where the count
// admits (options.strict, under the admission lock) a root still busy is never counted as empty: the count
// fails SEAT-ROOT-BUSY and the admission waits outside the lock.
const ROOT_BUSY_ATTEMPTS = 8;
function rootNames(io, root, strict) {
  for (let attempt = 1; ; attempt++) {
    try { return io.readdirSync(root); }
    catch (e) {
      if (!e || e.code !== 'EBUSY') return null;
      if (attempt >= ROOT_BUSY_ATTEMPTS) {
        if (strict) throw Object.assign(Error(`SEAT-ROOT-BUSY ${root}`), { code: 'SEAT-ROOT-BUSY' });
        return null;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * attempt);
    }
  }
}

// The live seats of the whole domain. Every seat names its root, so one registry of live
// seats is reconstructible from the domain alone.
// -> [ { name, client, root, attempt, mtimeMs } ]
function runningSeats(options = {}) {
  const io = options.io || fs;
  const patterns = patternRows(options.patterns || options.caps);
  const domain = options.domainRoots || domainRoots(options);
  // One observation per PID within this count only. Liveness is still probed for
  // each record; the next count takes new process start times, including reuse.
  const starts = new Map();
  const readStart = options.processStartMs || processStartMs;
  const startOf = pid => {
    if (!starts.has(pid)) starts.set(pid, readStart(pid));
    return starts.get(pid);
  };
  const seats = [];
  for (const root of domain.roots) {
    const names = rootNames(io, root, options.strict === true);
    if (!names) continue;
    const seatNames = names.filter(name => name.endsWith(RUNNING)).map(file => file.slice(0, -RUNNING.length));
    // An injected probe is asked once per PID in this count; without one the PIDs are read in one batch (seatStates).
    const states = seatStates(root, seatNames, { ...options, io, processStartMs: options.processStartMs ? startOf : undefined });
    for (const [i, name] of seatNames.entries()) {
      const state = states[i];
      if (!state.live) continue;
      // The own attempt of the caller is excluded by its identity, never by its name: a
      // foreign attempt with the same name is a different seat.
      const own = options.exclude;
      if (own && state.attempt && own.wrapperPid === state.attempt.wrapperPid && own.startedAt === state.attempt.startedAt) continue;
      const client = canonicalClient(recordedClient(state.marker || {}, name, patterns), patterns);
      const model = recordedModel(state.marker || {});
      seats.push({ name, client, model, route: seatPolicy.routeOf(options.policy, client, model),
        root, attempt: state.attempt, mtimeMs: state.mtimeMs,
        worktree: state.marker && typeof state.marker.worktree === 'string' ? state.marker.worktree : null });
    }
  }
  seats.sort((a, b) => a.root === b.root ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : (a.root < b.root ? -1 : 1));
  return seats;
}

// The seats of one client in the domain.
function countClient(client, options = {}) {
  const patterns = patternRows(options.patterns || options.caps);
  const canonical = canonicalClient(client, patterns);
  return runningSeats(options).filter(seat => seatInClient(seat, canonical)).length;
}

// The worktree guard: one owner per worktree. The guard uses the identity of the seat, so a
// worktree is not freed because any terminal file exists: only the terminal record of the
// SAME attempt ends the seat that owns the worktree.
// -> the name of the owning seat, or null.
function busyWorktree(options = {}) {
  const io = options.io || fs;
  const want = normalizeRoot(options.worktree, io);
  const domain = options.domainRoots || domainRoots(options);
  const probe = { ...options, io };
  for (const root of domain.roots) {
    let names = null;
    for (let attempt = 0; attempt < 5 && !names; attempt++) {
      try { names = io.readdirSync(root); }
      catch (e) {
        if (e && e.code === 'ENOENT') break;
        if (!e || e.code !== 'EBUSY') throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    if (!names) continue;
    const seatNames = names.filter(n => n.endsWith(RUNNING)).map(file => file.slice(0, -RUNNING.length));
    const states = seatStates(root, seatNames, probe);
    for (const [i, name] of seatNames.entries()) {
      const state = states[i];
      if (!state.live) continue;
      const marker = state.marker;
      if (!marker || typeof marker.worktree !== 'string' || normalizeRoot(marker.worktree, io) !== want) continue;
      return name;
    }
  }
  return null;
}

// The pure admission rule of one pool: count < cap. A cap of null admits everything, a cap
// of zero admits nothing.
function admitPool({ count, cap }) {
  if (cap === null || cap === undefined) return true;
  if (!Number.isSafeInteger(count) || count < 0) return false;
  return count < cap;
}

// The state of the pools of one request against the live seats of the domain.
// caps: { total, client, route, clientName, routeName } (a null cap means "no cap here").
function slotState(options = {}, caps = {}) {
  const seats = runningSeats(options);
  const client = caps.clientName || null;
  const route = caps.routeName || null;
  const sameClient = seats.filter(seat => client ? seatInClient(seat, client) : !seat.client || seat.client === 'other' || seat.client === UNKNOWN_CLIENT).length;
  const sameRoute = route ? seats.filter(seat => seatInRoute(seat, route, options.policy)).length : 0;
  const free = admitPool({ count: seats.length, cap: caps.total === undefined ? null : caps.total })
    && admitPool({ count: sameClient, cap: caps.client === undefined ? null : caps.client })
    && (!route || admitPool({ count: sameRoute, cap: caps.route === undefined ? null : caps.route }))
    && !seatPolicy.groupsReached(caps.groups, seats);
  const warnings = identityWarnings(seats);
  return { free, running: seats.length, sameClient, sameRoute, seats, ...(warnings.length ? { warnings } : {}) };
}

// Serialize only the last live count and synchronous spawn/publication. No
// precert, route wait or client execution runs under this domain-wide lock.
// Every runtime in the same derived domain chooses the same lock root.
function withAdmission(options, readCaps, publish) {
  const domain = options.domainRoots || domainRoots(options);
  const roots = [...domain.roots].sort((a, b) => normalizeRoot(a) < normalizeRoot(b) ? -1 : normalizeRoot(a) > normalizeRoot(b) ? 1 : 0);
  if (!roots.length) throw Error('SEAT-DOMAIN-REFUSED');
  const root = roots[0];
  // Process creation queries can be slow on Windows. Observe them before taking
  // the lock; inside, probe liveness and records again. An unseen PID stays
  // conservatively alive (unknown start), so it cannot open an extra slot.
  const starts = new Map(), readStart = options.processStartMs || processStartMs;
  runningSeats({ ...options, domainRoots: domain, processStartMs: pid => {
    const value = readStart(pid); starts.set(pid, value); return value;
  } });
  fs.mkdirSync(root, { recursive: true });
  const lock = path.join(root, 'seat-admission');
  return require('./candidate-registry.cjs').withRegistryLock(lock, () => {
    const caps = readCaps();
    const state = slotState({ ...options, domainRoots: domain, strict: true,
      policy: caps.policy || options.policy, now: caps.now ?? options.now,
      processStartMs: pid => starts.get(pid) ?? NaN }, caps);
    // One live seat per name and per worktree in the domain. The lock orders two launches of one
    // seat: the second finds the first one published and is refused; waiting would not make it valid.
    const seat = options.seat;
    if (seat) {
      const rootOf = dir => { try { return normalizeRoot(dir); } catch { return path.resolve(dir).toLowerCase(); } };
      const tree = seat.worktree ? rootOf(seat.worktree) : null;
      const sameName = s => String(s.name).toLowerCase() === String(seat.name).toLowerCase();
      const sameTree = s => Boolean(tree && s.worktree && rootOf(s.worktree) === tree);
      const taken = state.seats.find(s => sameName(s) || sameTree(s));
      if (taken) throw Object.assign(Error(`SEAT_BUSY ${taken.name}`), { code: 'SEAT_BUSY', seat: taken.name });
    }
    if (!state.free) return { ok: false, state };
    const value = publish();
    if (value && typeof value.then === 'function') throw Error('SEAT-ADMISSION-ASYNC-PUBLISH');
    return { ok: true, value, state };
  });
}

// Wait until a slot is free. The clock, the sleep and the probe are injected, so a test
// never waits. The caps are read again on every tick by the caller (the policy is re-read
// at the admission step).
async function waitForSlot(options = {}, caps = {}) {
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const waitMs = options.waitMs === undefined ? 45 * 60 * 1000 : options.waitMs;
  const pollMs = options.pollMs === undefined ? 20000 : options.pollMs;
  const started = now();
  for (let first = true; ; first = false) {
    const state = slotState({ ...options, now: now() }, caps);
    if (state.free) return { ok: true, waitedMs: now() - started, running: state.running, sameClient: state.sameClient, sameRoute: state.sameRoute, seats: state.seats };
    if (now() - started >= waitMs) return { ok: false, waitedMs: now() - started, running: state.running, sameClient: state.sameClient, sameRoute: state.sameRoute, seats: state.seats };
    if (first && options.onWait) options.onWait(state);
    await sleep(pollMs);
  }
}

// The environment injection of the domain (a fixture): the roots that replace the derived set.
const DOMAIN_ENV = 'OK_SEAT_DOMAIN_INJECT';
function injectedRoots(env = process.env) {
  const raw = env && typeof env[DOMAIN_ENV] === 'string' ? env[DOMAIN_ENV] : '';
  return raw.split(/[,;]/).map(part => part.trim()).filter(Boolean).map(part => path.resolve(part));
}

module.exports = {
  MAX_AGE_MS, PID_REUSE_MS, RUNNING, TERMINAL, RECORD_FIELDS, DOMAIN_ENV, UNKNOWN_CLIENT,
  aliveDefault, processStartMs, processStartsMs, attemptOf, sameAttempt, seatState,
  clientOf, canonicalClient, recordedClient, recordedModel, seatInClient, seatInRoute, identityWarnings, normalizeRoot, injectedRoots,
  domainRoots, runningSeats, countClient, busyWorktree, admitPool, slotState, waitForSlot, withAdmission,
};
