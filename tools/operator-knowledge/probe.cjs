'use strict';
// probe.cjs - the ONE table of client to probe argv and the reduction of a probe answer to a named
// reason (guarantee K5).
//
// One bounded cheap call per client type: a one-word answer, 150 s (300 s for the gate's timeout retry), no repository
// write (a fresh directory under a temp root outside the repository), and no secret printed. The raw
// output never leaves this module: runProbe returns { ok, reason, at } and nothing else, so the record
// and every printed line can only carry the closed reason name.
//
// COMMANDS is data and it is the whole table: one entry per client, each a FIXED argv array whose
// elements are separate strings (file and arguments are never joined into a command line). The model
// of the route is substituted as ONE element in the slot below. The child is started WITHOUT a shell
// (spawn with an argument array, windowsVerbatimArguments false), and every value that reaches argv
// first passes the closed model grammar; a value outside it makes the probe FAILED with the reason
// invalid-model-name before anything is created or started. A client absent from the table (including
// an inherited object member such as "constructor") has no probe and its row stays unknown.
//
// F02: the probe directory is created exclusively (a fresh random name under a temp root that is
// outside the repository, on drive D or a proved farm RAM disk, judged on its real path). ANY failure to create it is the probe
// result FAILED with the reason temp-unavailable: there is no fallback to another directory and no
// undefined cwd. The spawn always receives that directory as cwd.
//
// Identity: first-party routes use launch-command. Proxy routes may expose a Kilo
// banner or Cline launcher echo; the latter is not backend proof. The route reader
// judges certification separately from author/advice availability. Answer text
// never contributes model identity (PROBE-SERVED-MODEL, refined by PEC2).
//
// A scarce subscription route (claude, codex weekly) is never probed automatically: a probe must not burn the limit it
// measures. This module names the scarce clients and runProbe refuses them unless the caller passes explicitScarce, which
// only the explicit operator re-probe of one route does (refresh.cjs); every entry that can probe (the refresh and its
// tick, the probe batch, the route gate, the access inventory) checks the same predicate.
//
// An answer with an integer nonzero completion
// is ok with warning EXIT_NONZERO_AFTER_ANSWER. Provider errors, absent answers,
// timeout and missing completion remain failures. First-party identity comes
// from the launch command; proxy proof limits certification only.

const fs = require('node:fs');
const path = require('node:path');
const realPath = require('../../.ai/bin/lib/real-path.cjs').forFs(fs);
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const clineRoute = require('../../.ai/bin/lib/cline-route.cjs');
const opencodeRoute = require('../../.ai/bin/lib/opencode-route.cjs');
const textSafe = require('../../.ai/bin/lib/text-safe.cjs');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const owned = require('../../.ai/bin/lib/owned-temp.cjs');
const servedModelTool = require('../../docs/ops/served-model.cjs');
const identity = require('./launch-identity.cjs');
const launchConfig = require('./launch-config.cjs');

const QUESTION = 'reply with the single word OK';
const TIMEOUT_MS = 150000;
// Launch gates retry only a timeout, once, with room for a loaded client to start.
const RETRY_TIMEOUT_MS = 300000;
const MAX_BUFFER = 8 * 1024 * 1024;
// The shared probe temp is a resolved value: the environment input OK_PROBE_TEMP when it
// is set and not blank, else the operator default: the Probe sibling of the main checkout. refresh.cjs --temp-dir still
// overrides both per run. Whatever the source, makeProbeDir judges the root by tempRootProblem.
// PROTO-DEC-0240 item 3: the probe works in its own root, outside the work root of the launches
// (the temp root of the launch wrapper) and outside .ai/runtime; the launch gate refuses a probe root inside a launch root.
const PROBE_TEMP_ENV = 'OK_PROBE_TEMP';
const DEFAULT_PROBE_TEMP = `${require('../../.ai/bin/repo-paths.cjs').mainRoot().split(path.sep).join('/')}Probe`;
function resolveProbeTemp(env = process.env) {
  const value = env && typeof env[PROBE_TEMP_ENV] === 'string' ? env[PROBE_TEMP_ENV].trim() : '';
  return value || DEFAULT_PROBE_TEMP;
}
const PROBE_TEMP = resolveProbeTemp();
// The one list of scarce clients (live-policy.cjs, shared with the route state): a probe never starts one of them.
const { SCARCE_CLIENTS } = require('./live-policy.cjs');
const PROBE_REASONS = Object.freeze([
  'TIMEOUT',
  'SPAWN_FAILED',
  'EXIT_NONZERO',
  // Kept for reading historical failed measurements; new answers use warning instead.
  'EXIT_NONZERO_AFTER_ANSWER',
  'NO_ANSWER',
  'AUTH_FAILED',
  'PLAN_EXPIRED',
  'ACCOUNT_ERROR',
  'QUOTA_EXCEEDED',
  // The account pool of the subscription proxy is exhausted: a quota with a reset, never a dead route.
  'QUOTA_EXHAUSTED',
  'PAYMENT_OVERDUE',
  'NO_CREDITS',
  'RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
  'invalid-model-name',
  'temp-unavailable',
  'SERVED_MISMATCH',
  'SERVED_FAMILY_MISMATCH',
  'ROUTE_UNKNOWN', 'ROUTE_INVALID', 'NOT_A_FIXER_ROUTE', 'ROUTE_ROLE_REFUSED', 'ROUTE_NOT_ADMITTED',
  'WINDOW_UNSOURCED', 'WINDOW_TOO_SMALL',
]);
const SERVED_SOURCES = Object.freeze(['launch-command', 'client-banner', 'launcher-model', 'agent-result', 'client-log', 'none']);

// The model slot is the one element the route supplies. It is not a client name, a path or a flag: the
// closed grammar below is the only thing that may reach it (letters, digits and . _ : / -; 160 max).
const MODEL_SLOT = '\u0000model\u0000';
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;

const isWindows = process.platform === 'win32';
const REPO_REAL = (() => {
  try { return realPath.realPathSync(path.join(__dirname, '..', '..')); } catch { return null; }
})();

// client -> { file, args }. One entry per client type; the model is the route's own spelling, passed as
// one element where the client has a model flag. vibe has NO model flag: its seat is active_model in
// ~/.vibe/config.toml and --agent names an agent, not a model, so the route's model is not selectable
// per call there; runProbe selects the route alias with VIBE_ACTIVE_MODEL, as the seats do. Nothing is a shell.
const COMMANDS = Object.freeze(Object.assign(Object.create(null), {
  kilo: { file: 'kilo', args: ['run', '-m', MODEL_SLOT, QUESTION] },
  // kimi: the same machine-readable stream the seats use (cert-launch kimi argv); the text form pinned one
  // client version and broke on every self-update (2.3.3 on 2026-10-27 prints a thinking line first).
  kimi: { file: 'kimi', args: ['-m', MODEL_SLOT, '-p', QUESTION, '--output-format', 'stream-json'] },
  vibe: { file: 'vibe', args: ['-p', QUESTION, '--max-turns', '2'] },
  codex: { file: 'codex', args: ['exec', '-m', MODEL_SLOT, '--skip-git-repo-check', QUESTION] },
  mimo: { file: 'mimo', args: ['run', '-m', MODEL_SLOT, QUESTION] },
  claude: { file: 'claude', args: ['-p', QUESTION, '--model', MODEL_SLOT] },
  // cline (measured 2026-10-30, cline 3.0.74): the argv is built by cline-route.cjs probeArgs (the provider comes from the closed model table, stdin is closed, --json prints the run_result)
  cline: { file: 'cline', args: [] },
  // opencode (measured 2026-11-14, opencode 1.19.5, the model of the opencode-route.cjs table only): --format json prints the step events; the probe directory is the process cwd
  opencode: { file: 'opencode', args: [] },
}));

// -> null when the model may reach argv, else the reason text. The reader and every writer use this one
// grammar; a route whose model fails it is never started.
function modelProblem(model) {
  if (typeof model !== 'string' || !MODEL_RE.test(model)) {
    return 'the model must be 1 to 160 characters of A-Z a-z 0-9 . _ : / - and start with a letter or digit';
  }
  return null;
}

// -> { file, args } with the model as one element, or null when the client is unknown (own-key only,
// never an inherited member) or the model is outside the grammar. A caller that gets null starts nothing.
function probeCommand(route, timeoutMs = TIMEOUT_MS, config = null) {
  if (!route || typeof route.client !== 'string' || !Object.hasOwn(COMMANDS, route.client)) return null;
  try { if (config) route = launchConfig.resolve(route, config); } catch { return null; }
  if (modelProblem(route.model)) return null;
  if (route.client === 'cline') { const args = clineRoute.probeArgs({ model: route.model, question: QUESTION, timeoutS: Math.ceil(timeoutMs / 1000) }); return args ? { file: 'cline', args } : null; }
  if (route.client === 'opencode') { const args = opencodeRoute.probeArgs({ model: route.model, question: QUESTION }); return args ? { file: 'opencode', args } : null; }
  const entry = COMMANDS[route.client];
  return { file: entry.file, args: entry.args.map(arg => (arg === MODEL_SLOT ? route.model : arg)) };
}

function isScarce(client) {
  return SCARCE_CLIENTS.includes(client);
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;]*m/g, '');
}

// The closed list of known no-answer markers. A client that prints one of these
// lines has no answer, wherever the line appears in stdout. Matched on the trimmed, lowercased line.
const NO_ANSWER_LINES = Object.freeze([
  'no answer returned', 'no answer', 'no answer provided', 'no answer was returned',
  'no response', 'no response returned', 'no output', 'no result', 'no reply',
  'empty response', 'empty output', 'nothing returned', 'unable to answer', 'cannot answer',
]);

// Measured 2026-10-26: only Kimi 2.3.2 has an accepted decorated form. Every pattern matches a whole
// line, in the order header, optional preamble, answer, optional footer. The masked session id is
// the fixture spelling; live ids use session_UUID, as in the recorded Kimi Code stream-json sample.
// Unknown clients/versions get plain OK only.
const ANSWER_DECORATIONS = Object.freeze({
  kimi: Object.freeze({
    versionFamily: '2.3.2',
    header: /^kimi version 2\.3\.2$/,
    preamble: /^\u2022 The user wants just "OK"\.$/,
    answer: /^\u2022 OK$/,
    footer: /^To resume this session: kimi -r (?:session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\(session id\))$/,
  }),
});

// Kimi stream-json (measured 2026-10-28, kimi 2.3.3): one JSON object per line. The closed grammar is
// a version meta line of any 2.x, exactly one assistant entry whose content is the string OK, and an
// optional resume hint; any other line, role, type, content or a parse error is no answer.
const KIMI_VERSION_RE = /^2\.\d{1,3}\.\d{1,3}$/;
function kimiStreamProblem(lines) {
  let answers = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { return 'no-answer'; }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'no-answer';
    if (entry.role === 'assistant') {
      if (typeof entry.content !== 'string' || entry.content.trim() !== 'OK' || Object.keys(entry).some(k => !['role', 'content'].includes(k))) return 'no-answer';
      answers += 1;
    } else if (entry.role === 'meta' && entry.type === 'system.version') {
      if (typeof entry.version !== 'string' || !KIMI_VERSION_RE.test(entry.version)) return 'no-answer';
    } else if (entry.role === 'meta' && entry.type === 'session.resume_hint') {
      if (typeof entry.session_id !== 'string' || !/^session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(entry.session_id)) return 'no-answer';
    } else {
      return 'no-answer';
    }
  }
  return answers === 1 ? null : 'no-answer';
}

// Only stdout can answer. Every non-empty line must belong to the selected closed grammar; a
// question echo, unknown thinking text, duplicate answer or dump cannot precede an otherwise valid OK.
function answerProblem(stdoutPlain, client) {
  // cline prints JSON events: its answer is the run_result (cline-route.cjs probeVerdict), never a bare line
  if (client === 'cline' || client === 'opencode') return 'no-answer';
  const lines = stdoutPlain.split(/\r?\n/);
  if (client === 'kimi' && (lines.find(l => l.trim()) || '').trim().startsWith('{')) return kimiStreamProblem(lines);
  let okIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line && NO_ANSWER_LINES.includes(line.toLowerCase())) return 'no-answer';
    if (okIndex < 0 && line === 'OK') okIndex = i;
  }
  const form = Object.hasOwn(ANSWER_DECORATIONS, client) ? ANSWER_DECORATIONS[client] : null;
  const content = lines.map(line => line.trim()).filter(Boolean);
  if (form && form.header.test(content[0] || '')) {
    let i = 1;
    if (form.preamble.test(content[i] || '')) i += 1;
    if (content[i] !== 'OK' && !form.answer.test(content[i] || '')) return 'no-answer';
    i += 1;
    if (form.footer.test(content[i] || '')) i += 1;
    return i === content.length ? null : 'no-answer';
  }
  if (okIndex < 0) return 'no-answer';
  for (let i = 0; i < okIndex; i += 1) {
    if (lines[i].trim() !== '') return 'no-answer';
  }
  for (let i = okIndex + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '') return 'no-answer';
  }
  return null;
}

// The closed table of the known account errors a client prints (measured MiMo CLI lines; the access wrapper's
// Authentication error). mtp2xb F1: such a line in EITHER stream closes every success shortcut, whatever the exit
// code or the other stream says, so OK on stdout with Error: Invalid API Key on stderr is never a success; its reason
// is named after the plan, account, payment and credit classes, as the old stdout-only MiMo rows were.
// Each row is one phrase matched as whole words in any case, its words parted by spaces, tabs, _ or - on one line, or cut
// by the line end after an error line; the first row in table order names the reason.
const accountPhrase = words => new RegExp(`(?<![A-Za-z0-9])${words.join('(?:[^\\S\\r\\n]|[_-])+')}(?![A-Za-z0-9])`, 'i');
const KNOWN_ACCOUNT_ERRORS = Object.freeze([
  Object.freeze({ phrase: accountPhrase(['invalid', 'api', 'key']), reason: 'AUTH_FAILED' }),
  Object.freeze({ phrase: accountPhrase(['missing', 'api', 'token']), reason: 'AUTH_FAILED' }),
  Object.freeze({ phrase: accountPhrase(['authentication', 'error']), reason: 'AUTH_FAILED' }),
  Object.freeze({ phrase: accountPhrase(['insufficient', 'account', 'balance']), reason: 'NO_CREDITS' }),
]);
// A line a provider error opens.
const ERROR_LINE = /^\s*(?:\w*error\s*:|\[error\]|HTTP\b)/i;
// -> the reason of the first known account error in text, or null.
function knownAccountError(text) {
  const plain = stripAnsi(text);
  const lines = plain.split('\n');
  const joined = lines.slice(1).flatMap((line, i) => ERROR_LINE.test(lines[i]) ? [`${lines[i].trimEnd()} ${line.trimStart()}`] : []).join('\n');
  const row = KNOWN_ACCOUNT_ERRORS.find(entry => entry.phrase.test(plain) || entry.phrase.test(joined));
  return row ? row.reason : null;
}

// The closed reduction: the first matching class wins, in a fixed order. Detail never escapes; the
// caller stores only the returned name.
function reduceOutput(result, timedOut = false, client) {
  const r = result || {};
  if (timedOut || (r.error && (r.error.code === 'ETIMEDOUT' || r.error.code === 'ABORT_ERR'))) return { ok: false, reason: 'TIMEOUT' };
  if (r.error) return { ok: false, reason: 'SPAWN_FAILED' };
  const stdout = stripAnsi(`${r.stdout || ''}`);
  const stderr = stripAnsi(`${r.stderr || ''}`);
  // Vibe 3.2.3 emits this stderr line when the monthly plan allowance is exhausted.
  if (client === 'vibe' && /^Error: Your plan's monthly included Vibe usage is used up\b/im.test(stderr)) {
    return { ok: false, reason: 'QUOTA_EXCEEDED' };
  }
  // Plain diagnostic mentions are not provider failures. An explicit provider error
  // is inspected even with exit 0; it never becomes a successful response.
  // The closed grammar of an explicit provider error: one stderr line in any case, in the status shapes the supported clients print. The line
  // may begin with indentation and one marker (one or two symbol characters, or the letter x, then whitespace: a failed-step mark or a quoted response
  // line), then: a word ending in error and a colon (Error:, APIError:, HTTPError:) or a bracketed level tag [error] or [err], and later on the line a
  // 4xx or 5xx code or a named failure word; a word ending in error followed directly by a 4xx or 5xx code (Error 503:); an HTTP status line (HTTP, an
  // optional version such as /1.1 or /2, then a 4xx or 5xx code). Anywhere on a line: status code and a 4xx or 5xx code (Request failed with status
  // code 503). No part crosses a line end. Every other line stays data (wrote 503 bytes, see HTTP 503 docs, Errors: none 503), so a provider error
  // printed in a shape outside this list is not recognised here.
  const explicitProviderError = /^[^\S\r\n]*(?:(?:x|[^\w\s]{1,2})[^\S\r\n]+)?(?:(?:\w*error[^\S\r\n]*:|\[err(?:or)?\]).*(?:\b[45]\d\d\b|unauthorized|authentication|payment|credits|quota|rate limit|model not found|not available for this group)|\w*error[^\S\r\n]+[45]\d\d\b|HTTP(?:\/\d+(?:\.\d+)?)?[^\S\r\n]+[45]\d\d\b)|\bstatus code[^\S\r\n]+[45]\d\d\b/im.test(stderr);
  // The account-pool answers of the subscription proxy are a quota (route-lists answerClass), checked before any
  // answer or provider-error class so a 503 of an exhausted pool never reads as an unavailable route. Only the
  // provider-owned envelope is read: the error stream, the text of a Cline run that did not complete, and a stdout
  // line the provider message opens; the answer text, and a sentence of it that quotes such a message, is data.
  const routeLists = require('../../tools/assign/route-lists.cjs');
  const clineRun = client === 'cline' ? clineRoute.parseRun(stdout).run : null;
  const envelope = client === 'cline'
    ? [stderr, clineRun && clineRun.finishReason !== 'completed' && typeof clineRun.text === 'string' ? clineRun.text : '']
    : [stderr, ...stdout.split('\n').filter(line => routeLists.quotaLine(line))];
  const quota = routeLists.answerClass(envelope.join('\n'));
  if (quota) return { ok: false, reason: quota.class, ...(quota.resetAt ? { resetAt: quota.resetAt } : {}) };
  // Inspect provider error lines before a client's successful answer shortcut.
  const accountError = stderr.split('\n').filter(line => ERROR_LINE.test(line)).join('\n').toLowerCase();
  if (/subscription (?:has )?expired|plan (?:has )?expired|subscription (?:has )?ended/.test(accountError)) return { ok: false, reason: 'PLAN_EXPIRED' };
  if (/account (?:is )?(?:disabled|suspended|closed|deactivated)|account not found/.test(accountError)) return { ok: false, reason: 'ACCOUNT_ERROR' };
  // A known account error in stdout or stderr closes every success shortcut below; it is named in the reason order.
  // It reads both raw streams whole, the JSON event envelopes of cline and opencode included, not only their answer text.
  const known = knownAccountError(`${stdout}\n${stderr}`);
  // cline prints JSON events: its answer is the run_result, read by cline-route.cjs (a refused provider is named from its own error text)
  const verdict = client === 'cline' ? clineRoute.probeVerdict(stdout) : client === 'opencode' ? opencodeRoute.probeVerdict(stdout) : null;
  if (verdict) {
    if (verdict.ok && r.status === 0 && !explicitProviderError && !known) return { ok: true, reason: null };
    if (verdict.reason === 'NO_ANSWER' && r.status === 0 && !known) return { ok: false, reason: verdict.reason };
  }
  if (r.status === 0 && !explicitProviderError && !answerProblem(stdout, client) && !known) return { ok: true, reason: null };
  // cline: the class scan below reads only the answer text of the run_result, never the event envelopes (the known
  // account errors above are the one exception: they were read from the whole streams)
  const scanned = client === 'opencode' ? opencodeRoute.parseRun(stdout).text : verdict ? ((clineRoute.parseRun(stdout).run || {}).text || '') : stdout;
  const lower = `${scanned}\n${stderr}`.toLowerCase();
  // These two classes end the subscription and send the owner to the account. A finished text answer that names no error is
  // not the provider's word on it; the text of a failed client or of an unfinished event run is.
  const ending = r.status === 0 && !verdict && !/error|\bhttp\b/i.test(scanned) ? stderr.toLowerCase() : lower;
  if (/subscription (?:has )?expired|plan (?:has )?expired|subscription (?:has )?ended/.test(ending)) return { ok: false, reason: 'PLAN_EXPIRED' };
  if (/account (?:is )?(?:disabled|suspended|closed|deactivated)|account not found/.test(ending)) return { ok: false, reason: 'ACCOUNT_ERROR' };
  if (/overdue|past due|payment required/.test(lower)) return { ok: false, reason: 'PAYMENT_OVERDUE' };
  if (/add credits|no credits|credit balance|insufficient balance|insufficient_quota/.test(lower)) return { ok: false, reason: 'NO_CREDITS' };
  if (/\b402\b|billing_vibe_budget_exhausted/.test(lower)) return { ok: false, reason: 'NO_CREDITS' };
  if (known) return { ok: false, reason: known };
  if (/\b401\b|unauthorized|invalid api key|not logged in|access denied|authentication failed/.test(lower)) return { ok: false, reason: 'AUTH_FAILED' };
  if (/\b429\b|rate limit|too many requests/.test(lower)) return { ok: false, reason: 'RATE_LIMITED' };
  if (/quota|weekly limit|usage limit/.test(lower)) return { ok: false, reason: 'QUOTA_EXCEEDED' };
  // RPF1 (finding 11.34, measured 2026-11-05): the client's own text saying the requested model is not served -
  // cline run_result text: Model "X" is not available for this group; kilo stderr: Error: Model not found: X -
  // names the provider refusing the model (PROVIDER_UNAVAILABLE), not the generic EXIT_NONZERO.
  if ((verdict && verdict.reason === 'PROVIDER_UNAVAILABLE') || /model not found|not available for this group/.test(lower)) return { ok: false, reason: 'PROVIDER_UNAVAILABLE' };
  // An explicit provider error that no class above named is still a failure: neither an answer nor an exit 0 turns it into a success.
  if (explicitProviderError) return { ok: false, reason: /\b403\b|forbidden/.test(lower) ? 'AUTH_FAILED' : 'PROVIDER_UNAVAILABLE' };
  if (r.status === 0 && (verdict?.ok || !answerProblem(stdout, client))) return { ok: true, reason: null };
  if (r.status !== 0) {
    // A real answer survives an integer nonzero completion; a signal or missing exit does not.
    const answered = client === 'cline' || client === 'opencode' ? Boolean(verdict && verdict.ok) : answerProblem(stdout, client) === null;
    if (answered && Number.isInteger(r.status) && !r.signal) return { ok: true, reason: null, warning: 'EXIT_NONZERO_AFTER_ANSWER' };
    return { ok: false, reason: 'EXIT_NONZERO' };
  }
  return { ok: false, reason: 'NO_ANSWER' };
}

// ---------- the executable (no shell, ever) ----------

function isFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

function pathDirs() {
  return String(process.env.PATH || '')
    .split(path.delimiter)
    .map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

// The npm .cmd shim is not a PE file: Windows cannot start it without a command interpreter. Instead of
// handing data to cmd.exe, the shim's own single script target is read (an installer artifact, never the
// record) and run with this Node binary. Exactly one "%dp0%\<target>" "%*" line must name an existing
// file inside the shim's own directory; anything else leaves the client unresolvable (SPAWN_FAILED).
function npmShimScript(shim) {
  let text;
  try { text = fs.readFileSync(shim, 'utf8'); } catch { return null; }
  const matches = [...text.matchAll(/"%dp0%\\([^"\r\n]+)"\s+%\*/g)];
  if (matches.length !== 1) return null;
  const dir = path.dirname(path.resolve(shim));
  let candidate;
  try { candidate = realPath.realPathSync(path.resolve(dir, matches[0][1])); } catch { return null; }
  let realDir;
  try { realDir = realPath.realPathSync(dir); } catch { return null; }
  if (!isFile(candidate)) return null;
  if (candidate !== realDir && !candidate.startsWith(`${realDir}${path.sep}`)) return null;
  return candidate;
}

// -> { file, prefix } or null. On Windows a .exe is preferred; a .cmd shim is reduced to node + script;
// nothing else is started. On other platforms the name itself is the executable.
function resolveCommand(name) {
  if (!isWindows) return { file: name, prefix: [] };
  for (const dir of pathDirs()) {
    const exe = path.join(dir, `${name}.exe`);
    if (isFile(exe)) return { file: exe, prefix: [] };
  }
  for (const dir of pathDirs()) {
    const shim = path.join(dir, `${name}.cmd`);
    if (!isFile(shim)) continue;
    const script = npmShimScript(shim);
    // an npm shim of a native client (opencode) points at an .exe: it is started itself, never through node
    if (script && /\.exe$/i.test(script)) return { file: script, prefix: [] };
    if (script) return { file: process.execPath, prefix: [script] };
  }
  return null;
}

// ---------- the probe directory (exclusive, outside the repository, on drive D or a proved farm RAM disk) ----------

// The real path of absolute: the real path of its nearest existing ancestor joined with the missing rest.
// Only a segment that does not exist is looked past. An object that exists but whose real path cannot be
// read (a link to a volume without a Mount Manager name, a link the real-path walk refuses, a dangling
// link) throws: its spelling never stands in for a target that could be a drive root or on another drive.
function realOf(absolute) {
  let probe = path.resolve(absolute);
  const rest = [];
  for (;;) {
    try { return path.join(realPath.realPathSync(probe), ...rest.reverse()); } catch (error) {
      let exists = true;
      try { fs.lstatSync(probe); } catch (missing) { exists = !(missing && (missing.code === 'ENOENT' || missing.code === 'ENOTDIR')); }
      if (exists) throw error;
    }
    const up = path.dirname(probe);
    if (up === probe) return path.resolve(absolute);
    rest.push(path.basename(probe));
    probe = up;
  }
}

const lower = value => value.replace(/\\/g, '/').toLowerCase();
const inside = (parent, child) => {
  const p = lower(parent);
  const c = lower(child);
  return c === p || c.startsWith(`${p}/`);
};

// The RAM disk of a farm host is a temp root besides drive D. A volume is that disk only by what the kernel proves of it,
// never by its drive letter: the real-path helper walks it (its switch on, and the native real path of the volume root
// answered EISDIR: a volume without a Mount Manager name, as the RAM disk is), and its root holds the marker the RAM disk
// script of the farm writes: a plain file, no link, whose real path is the marker itself and whose text is the line of the
// script (the line the farm job temp checks before a job uses the disk). -> null when proved, else why not.
// The time of the line is written with [0-9] classes: a letter, a colon and a backslash in a row is the shape of a drive
// path for the personal-data check of the product, and this file ships.
const RAM_MARKER = '.farm-ramdisk';
const RAM_MARKER_LINE = /^\uFEFF?created [0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2} size=[0-9]{1,3}G$/;
function ramVolumeProblem(real) {
  if (typeof real !== 'string' || real.includes('\0')) return 'no-path';
  const root = path.win32.parse(path.win32.resolve(real)).root;
  if (!/^[A-Za-z]:\\$/.test(root)) return 'no-drive';
  try { if (realPath.state().switch !== 'on' || realPath.strategyOf(root) !== 'walk') return 'named-volume'; } catch { return 'named-volume'; }
  const marker = `${root}${RAM_MARKER}`;
  let st;
  try { st = fs.lstatSync(marker); } catch { return 'marker-absent'; }
  if (!st.isFile() || st.isSymbolicLink() || st.size > 256) return 'marker-not-the-script-file';
  let text;
  try { text = fs.readFileSync(marker, 'utf8'); } catch { return 'marker-unread'; }
  if (!RAM_MARKER_LINE.test(text.trim())) return 'marker-invalid';
  try { if (realPath.realPathSync(marker).toLowerCase() !== marker.toLowerCase()) return 'marker-off-volume'; } catch { return 'marker-off-volume'; }
  return null;
}

// -> null when the temp root may be used, else a named cause. The root may not be a drive root, may not
// be inside the repository and, on Windows, must be on drive D or on the RAM disk of a farm host proved by
// ramVolumeProblem. All three are judged on the real path: the spelling is resolved first, so a D-spelled
// path whose real target is a drive root or on C is refused, never used; a root whose real path cannot be
// proven is refused too.
function tempRootProblem(root) {
  if (typeof root !== 'string' || !root.trim() || root.includes('\0')) return 'the temp root is empty or malformed';
  if (!path.isAbsolute(root)) return 'the temp root is not an absolute path';
  const resolved = path.resolve(root);
  let real;
  try { real = realOf(resolved); } catch (error) { return `the temp root real path cannot be proven (${(error && error.code) || 'unknown'})`; }
  if (path.parse(real).root === real) return 'the temp root is a drive root';
  if (isWindows && !/^[Dd]:[\\/]/.test(real) && ramVolumeProblem(real)) return 'the temp root is not on drive D';
  if (REPO_REAL && inside(REPO_REAL, real)) return 'the temp root is inside the repository';
  return null;
}

function randomName() {
  return `ok-probe-${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
}

// -> the real path of a freshly created directory, or null. Any failure is null: never another
// directory, never an undefined cwd.
function makeProbeDir(root, deps = {}) {
  if (tempRootProblem(root)) return null;
  const mkdir = deps.mkdirSync || fs.mkdirSync;
  const createName = deps.randomName || randomName;
  try { mkdir(root, { recursive: true }); } catch { return null; }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const dir = path.join(root, createName());
    try {
      mkdir(dir, { recursive: false });
      const real = realPath.realPathSync(dir);
      if (!inside(realOf(root), real)) return null;
      return real;
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      return null;
    }
  }
  return null;
}

// ---------- the served model of a probe (PROBE-SERVED-MODEL) ----------

const UNPROVEN = reason => ({ served: null, source: 'none', match: 'unknown', family: 'unknown', mismatchClass: null, reason });

// kilo prints the model the client resolved on STDERR as its own line "> <agent> · <model>", between lines that hold colour sequences only (measured
// 2026-10-29 on the free Nemotron route; with --format json the client prints no model). The model cannot write to stderr. Closed rules: only the SGR
// colour sequences of the client are removed, before the strict decode of the whole bytes (every other control or invisible character, a BOM, NUL and a
// damaged byte refuse the stream); the FIRST non-blank line must be the banner; any other banner-shaped line must name the same model; the id passes the
// closed model grammar, is no placeholder and is listed in .ai/docs/clients.json for kilo (as printed, or with the client prefix kilo/ the registry uses) or is the model of the route itself.
const KILO_BANNER = /^> ([a-z][a-z0-9-]{0,31}) \u00b7 (\S+)$/;
const SERVED_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:+/@#~-]{0,119}$/;
function proveKilo(model, stderr) {
  if (!Buffer.isBuffer(stderr) && !(stderr instanceof Uint8Array)) return UNPROVEN('stderr is not bytes');
  const bare = Buffer.from(Buffer.from(stderr).toString('latin1').replace(/\x1b\[[0-9;]*m/g, ''), 'latin1');
  const decoded = textSafe.decode(bare, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
  if (!decoded.ok) return UNPROVEN('unreadable client stream');
  const lines = decoded.text.split('\n');
  const first = lines.find(line => !/^[\t ]*$/.test(line));
  const head = first === undefined ? null : KILO_BANNER.exec(first);
  if (!head) return UNPROVEN('no banner');
  const ids = lines.map(line => KILO_BANNER.exec(line)).filter(Boolean).map(m => m[2]);
  if (ids.some(id => id !== head[2])) return UNPROVEN('conflicting banners');
  const id = head[2];
  if (!SERVED_ID_RE.test(id) || /^(?:unknown|none|null|-)$/i.test(id)) return UNPROVEN('no model id');
  // the allow-list: a model the registry lists for kilo (as printed, or with the client prefix kilo/), or the very model the route names (the owner-declared row
  // of the record; the registry is a pinned source of the model ladder and is not widened for one route)
  const listed = servedModelTool.allowedModel('kilo', id) || servedModelTool.allowedModel('kilo', `kilo/${id}`);
  if (!listed && servedModelTool.modelsMatch(model, id) !== true) return UNPROVEN('model not in allow-list');
  const match = servedModelTool.modelsMatch(model, id);
  const family = servedModelTool.familyMatch(model, id);
  return { served: id, source: 'client-banner', match, family, mismatchClass: servedModelTool.mismatchClassOf(match, family), reason: null };
}

// -> { served, source, match, family, mismatchClass, reason }: served is the proven model id or null (then source is none and reason says why)
// A client proof is read on every route; the launch identity of a first-party route only fills its absence, never overrides it.
function proveServed(input) {
  let proof;
  try { proof = clientProof(input); } catch { proof = UNPROVEN('no structured source'); }
  if (proof.served || !identity.firstParty({ client: input.client, model: input.model })) return proof;
  return { served: input.model, source: 'launch-command', match: true, family: true, mismatchClass: null, reason: null };
}
function clientProof(input) {
  const { client, model, args, stdout, stderr } = input;
  if (client === 'kilo') return proveKilo(model, stderr);
  if (client === 'cline') {
    const proof = clineRoute.proofOf(String(stdout || ''), model);
    if (!proof || modelProblem(proof.servedModel)) return UNPROVEN('no structured source');
    return { served: proof.servedModel, source: proof.source, match: proof.match,
      family: servedModelTool.familyMatch(model, proof.servedModel), mismatchClass: null, reason: null };
  }
  if (client === 'opencode') {
    const proof = opencodeRoute.proofOf(String(stdout || ''), model);
    if (!proof || modelProblem(proof.servedModel)) return UNPROVEN('no structured source');
    return { served: proof.servedModel, source: proof.source, match: proof.match,
      family: servedModelTool.familyMatch(model, proof.servedModel), mismatchClass: null, reason: null };
  }
  if (client === 'codex') {
    const r = servedModelTool.deriveForLaunch({ client, model, args, stdout, stderr });
    if (!r.servedModel || r.confidence === 'none') return UNPROVEN(r.reason || 'no evidence');
    return { served: r.servedModel, source: r.source, match: r.match, family: r.familyMatch, mismatchClass: r.mismatchClass, reason: null };
  }
  return UNPROVEN('no structured source');
}

// One probe. `deps.spawnSync`, `deps.resolveCommand`, `deps.mkdirSync`, `deps.randomName` and
// `deps.nowMs` exist for the tests only; production uses the real child process, the real PATH and the
// real clock. The returned object is exactly what the record may store.
function runProbeUnlocked(route, deps = {}) {
  const nowMs = deps.nowMs === undefined ? Date.now() : deps.nowMs;
  const at = new Date(nowMs).toISOString();
  if (!route || typeof route.client !== 'string' || !Object.hasOwn(COMMANDS, route.client)) return { skipped: 'NO_PROBE_COMMAND' };
  if (modelProblem(route.model)) return { ok: false, reason: 'invalid-model-name', at };
  const external = route?.client === 'kilo' && typeof route.model === 'string' && route.model.startsWith('external/');
  let config;
  // External routes have their own launch table and guarded provider adapter below.
  // Injected parser fixtures without a config use no host model table, just as their spawn uses no host client.
  try { config = deps.launchConfig || (deps.spawnSync && !deps.repoRoot ? { policy: {}, registry: {} } : launchConfig.load(deps.repoRoot)); if (!external) route = launchConfig.resolve(route, config); }
  catch { return { ok: false, reason: 'ROUTE_INVALID', at }; }
  const externalProvider = external ? require('../../docs/ops/lib/external-provider.cjs') : null;
  const externalId = external ? route.model.slice('external/'.length) : null;
  const env = deps.env || process.env;
  let externalKeyEnv;
  if (external) {
    const checked = externalProvider.readRoute({ routeId: externalId, env, table: deps.externalRoutes });
    if (!checked.ok) return { ok: false, reason: checked.reason, at };
    externalKeyEnv = checked.route.keyEnv;
  }
  if (!route || typeof route.client !== 'string' || !Object.hasOwn(COMMANDS, route.client)) {
    return { skipped: 'NO_PROBE_COMMAND' };
  }
  if (modelProblem(route.model)) return { ok: false, reason: 'invalid-model-name', at };
  const timeoutMs = deps.timeoutMs === RETRY_TIMEOUT_MS ? RETRY_TIMEOUT_MS : TIMEOUT_MS;
  const command = probeCommand(route, timeoutMs, external ? null : config);
  // a Cline model outside the closed table has no provider to ask: no start
  if (!command) return { ok: false, reason: 'invalid-model-name', at };
  const resolve = deps.resolveCommand || resolveCommand;
  const resolved = resolve(command.file);
  if (!resolved) return { ok: false, reason: 'SPAWN_FAILED', at };
  const cwd = (deps.makeProbeDir || makeProbeDir)(deps.probeTemp || PROBE_TEMP, deps);
  if (!cwd) return { ok: false, reason: 'temp-unavailable', at };
  let invocation = null;
  if (external) {
    invocation = externalProvider.buildInvocation({ routeId: externalId, workDir: cwd, prompt: QUESTION, env, table: deps.externalRoutes });
    if (!invocation.ok) return { ok: false, reason: invocation.reason, at };
  }
  const spawn = deps.spawnSync || spawnSync;
  let result;
  try { result = spawn(resolved.file, [...resolved.prefix, ...(invocation ? invocation.args : command.args)], {
    cwd,
    encoding: 'buffer',
    timeout: timeoutMs,
    maxBuffer: MAX_BUFFER,
    windowsHide: true,
    shell: false,
    // Cline waits for input unless stdin is closed (measured 2026-10-30)
    ...(route.client === 'cline' ? { stdio: clineRoute.STDIO } : route.client === 'opencode' ? { stdio: opencodeRoute.STDIO } : {}),
    windowsVerbatimArguments: false,
    env: { ...(invocation ? invocation.spawnOptions.env : env), TEMP: cwd, TMP: cwd,
      ...(route.client === 'vibe' ? { VIBE_ACTIVE_MODEL: servedModelTool.vibeAlias(route.model).alias, VIBE_CLI: 'python' } : {}) },
  }); } catch (error) { if (!external) throw error; result = { error: { code: 'SPAWN_FAILED' }, status: null }; }
  if (external) result = externalProvider.maskResult(result, invocation.spawnOptions.env, externalKeyEnv);
  const timedOut = Boolean(result && result.error && result.error.code === 'ETIMEDOUT');
  const reduced = reduceOutput(result, timedOut, route.client);
  // The proof of the served model is read from the client's own bytes; a failed derivation is an unproven one, never a throw.
  let proof;
  try { proof = proveServed({ client: route.client, model: route.model, args: command.args, stdout: result && result.stdout, stderr: result && result.stderr }); } catch { proof = UNPROVEN('no structured source'); }
  const served = proof.served ? { served: proof.served, servedSource: proof.source } : { served: null, servedSource: 'none' };
  // A proxy identity problem restricts certification, not author/advice availability.
  return { ok: reduced.ok, reason: reduced.reason, at, ...served,
    ...(reduced.warning ? { warning: reduced.warning } : {}) };
}

// A cross-process lease on one probe identity, held by the explicit probe of a scarce route and by nothing else.
// The lease names its holder (owned-temp.cjs lockRecord). A lease whose holder is proven dead is replaced under the pin of its
// directory, and only while it still holds the judged text; a live or unknown holder keeps the route busy.
function claimProbeLease(route, root = PROBE_TEMP) {
  if (tempRootProblem(root)) return { error: true };
  let fd;
  let file;
  let held;
  const take = () => {
    fd = fs.openSync(file, 'wx');
    held = fs.fstatSync(fd, { bigint: true });
    fs.writeSync(fd, owned.lockRecord());
  };
  try {
    fs.mkdirSync(root, { recursive: true });
    const real = realPath.realPathSync(root);
    if (tempRootProblem(real)) return { error: true };
    const key = crypto.createHash('sha256').update(`${route.client}:${route.model}`).digest('hex');
    file = path.join(real, `scarce-probe-${key}.lock`);
    try { take(); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const text = fs.readFileSync(file, 'utf8');
      if (!owned.lockState(text).dead) throw e;
      const taken = pathSafe.withDirectoryPinned(real, () => {
        if (fs.readFileSync(file, 'utf8') !== text) return { ok: false };
        fs.unlinkSync(file);
        take();
        return { ok: true };
      });
      if (!taken.ok) throw e;
    }
    return { release() {
      try {
        let current;
        try { current = fs.lstatSync(file, { bigint: true }); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
        if (current.isFile() && !current.isSymbolicLink() && current.dev === held.dev && current.ino === held.ino) fs.unlinkSync(file);
      } finally { fs.closeSync(fd); }
    } };
  } catch (e) {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* already closed */ }
    return e.code === 'EEXIST' ? { busy: true } : { error: true };
  }
}
// The explicit operator probe of one scarce route (deps.explicitScarce === true, set by the refresh for --probe --reprobe
// --route ID --force-scarce): one bounded client call under the cross-process lease.
function runScarceProbe(route, deps) {
  if (modelProblem(route.model)) return runProbeUnlocked(route, deps);
  const lease = claimProbeLease(route, deps.probeTemp || PROBE_TEMP);
  if (lease.busy) return { skipped: 'PROBE_BUSY' };
  if (lease.error) return { ok: false, reason: 'temp-unavailable', at: new Date(deps.nowMs ?? Date.now()).toISOString() };
  try { return runProbeUnlocked(route, deps); } finally { lease.release(); }
}
function runProbe(route, deps = {}) {
  if (!deps.spawnSync && route && isScarce(route.client) && deps.explicitScarce === true) return runScarceProbe(route, deps);
  // A scarce route (claude, codex) is launch-only: a probe spends its limit, so no automatic caller and no flag alone starts a
  // client for it. An injected fixture spawn starts no client (the answer-grammar tests).
  if (!deps.spawnSync && route && isScarce(route.client)) return { skipped: 'SCARCE_LIMIT' };
  return runProbeUnlocked(route, deps);
}

module.exports = {
  QUESTION,
  TIMEOUT_MS,
  RETRY_TIMEOUT_MS,
  PROBE_TEMP,
  PROBE_TEMP_ENV,
  DEFAULT_PROBE_TEMP,
  resolveProbeTemp,
  SCARCE_CLIENTS,
  PROBE_REASONS,
  COMMANDS,
  MODEL_RE,
  modelProblem,
  probeCommand,
  isScarce,
  reduceOutput,
  answerProblem,
  KNOWN_ACCOUNT_ERRORS,
  knownAccountError,
  proveServed,
  proveKilo,
  SERVED_SOURCES,
  NO_ANSWER_LINES,
  ANSWER_DECORATIONS,
  resolveCommand,
  tempRootProblem,
  RAM_MARKER,
  RAM_MARKER_LINE,
  ramVolumeProblem,
  realOf,
  inside,
  makeProbeDir,
  runProbe,
  claimProbeLease,
};
