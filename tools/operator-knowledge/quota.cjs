'use strict';
// quota.cjs - the ONE table of client to account or quota status command, and the reduction of its output to the value
// of the measured field quota (route-state.cjs; only refresh.cjs --quota writes it).
//
// A status command reads the state of the client's own login: it sends no prompt, so it spends no limit and calls no paid
// model endpoint. Each entry is a FIXED argv with no model and no credential on the command line, started without a shell
// in a fresh probe directory (probe.cjs resolveCommand and makeProbeDir), bounded by TIMEOUT_MS. The raw output never leaves
// this module: reduce() returns { state, remaining, resetAt, at } and nothing else, where
//   state      ok | exhausted | unknown
//   remaining  the remaining share 0..1 when the client names one, else null
//   resetAt    the reset instant when the client names one, else null
// The parsers read only the keys named below; an account name, an email, an organisation, a key or an id is never copied.
// ok means only that the client is logged in ON THE SUBSCRIPTION the scarce route stands for: a login by an API key (or by any
// other method or provider) says nothing about the limit of that subscription, so it is unknown, for claude as for codex. Even
// a subscription login proves the login, not the remaining limit: the route gate never opens an expired declaration on it alone
// (route-gate.cjs, the rule of ROUTE_SCARCE_UNKNOWN).
//
// The clients, from their own help (2026-12-07):
//   claude  claude auth status --json   the login state only (loggedIn, authMethod, apiProvider); no quota or reset; ok only on
//                                       loggedIn true with authMethod claude.ai and apiProvider firstParty (the subscription)
//   codex   codex login status          the login state only (one stderr line); no quota or reset outside the interactive client;
//                                       ok only on the line Logged in using ChatGPT (the subscription), never on an API key
//   mmx     mmx quota show --output json  remaining percent and reset per window, but no route of the record runs on it
//   kimi    no status or quota command
// A client absent from the table (including an inherited object member) has no quota command and its route stays as it is.

const { spawnSync } = require('node:child_process');
const probe = require('./probe.cjs');

const TIMEOUT_MS = 60000;
const MAX_BUFFER = 1024 * 1024;

const COMMANDS = Object.freeze(Object.assign(Object.create(null), {
  claude: Object.freeze({ file: 'claude', args: Object.freeze(['auth', 'status', '--json']) }),
  codex: Object.freeze({ file: 'codex', args: Object.freeze(['login', 'status']) }),
}));

const text = bytes => (Buffer.isBuffer(bytes) ? bytes.toString('utf8') : typeof bytes === 'string' ? bytes : '');
const UNKNOWN = { state: 'unknown', remaining: null, resetAt: null };

// client -> (result of the status command) -> { state, remaining, resetAt }. A nonzero exit, a timeout or an output outside
// the grammar is unknown, never ok.
const PARSERS = Object.freeze(Object.assign(Object.create(null), {
  claude(result) {
    let parsed;
    try { parsed = JSON.parse(text(result.stdout)); } catch { return UNKNOWN; }
    const subscription = parsed !== null && typeof parsed === 'object' && parsed.loggedIn === true
      && parsed.authMethod === 'claude.ai' && parsed.apiProvider === 'firstParty';
    return subscription ? { state: 'ok', remaining: null, resetAt: null } : UNKNOWN;
  },
  codex(result) {
    const first = `${text(result.stderr)}\n${text(result.stdout)}`.split(/\r?\n/).map(line => line.trim()).find(Boolean) || '';
    return /^Logged in using ChatGPT$/.test(first) ? { state: 'ok', remaining: null, resetAt: null } : UNKNOWN;
  },
}));

// -> the stored value. Only the closed keys leave this function.
function reduce(client, result, at) {
  const parse = Object.hasOwn(PARSERS, client) ? PARSERS[client] : null;
  const failed = !result || result.error || result.status !== 0;
  const value = parse && !failed ? parse(result) : UNKNOWN;
  return { state: value.state, remaining: value.remaining, resetAt: value.resetAt, at };
}

// One status call for one route. -> the value to store, or { skipped } when the client has no status command. `deps.spawnSync`,
// `deps.resolveCommand`, `deps.makeProbeDir` and `deps.nowMs` exist for the tests only.
function runQuota(route, deps = {}) {
  const at = new Date(deps.nowMs === undefined ? Date.now() : deps.nowMs).toISOString();
  if (!route || typeof route.client !== 'string' || !Object.hasOwn(COMMANDS, route.client)) return { skipped: 'NO_QUOTA_COMMAND' };
  const entry = COMMANDS[route.client];
  const resolved = (deps.resolveCommand || probe.resolveCommand)(entry.file);
  if (!resolved) return reduce(route.client, null, at);
  const cwd = (deps.makeProbeDir || probe.makeProbeDir)(deps.probeTemp || probe.PROBE_TEMP, deps);
  if (!cwd) return reduce(route.client, null, at);
  let result;
  try {
    result = (deps.spawnSync || spawnSync)(resolved.file, [...resolved.prefix, ...entry.args], {
      cwd, encoding: 'buffer', timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, windowsHide: true, shell: false,
      windowsVerbatimArguments: false, stdio: ['ignore', 'pipe', 'pipe'], env: { ...(deps.env || process.env), TEMP: cwd, TMP: cwd },
    });
  } catch { result = null; }
  return reduce(route.client, result, at);
}

module.exports = { TIMEOUT_MS, COMMANDS, PARSERS, reduce, runQuota };
