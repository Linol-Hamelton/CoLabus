'use strict';
// Foreground seat recovery. No inferred routes, no output text in journal metadata.
const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const failover = require('../../.ai/bin/protocol-failover.cjs');
const records = require('../../.ai/bin/launch-record.cjs');
const { loadRegistry } = require('../../.ai/bin/protocol-dispatch/registry.cjs');
const { isLocalRoute } = require('../../tools/assign/local-endpoints.cjs');

// Input domain: nonzero exit plus the client's diagnostic channel only.
// Bare numbers and loose words ("auth", "quota", "limit") are not evidence.
const httpAuth = /^(?:Error:\s*)?(?:HTTP(?: error)?\s+401\b|401 Unauthorized\b|invalid (?:API )?key\b)/im;
const httpQuota = /^(?:Error:\s*)?(?:HTTP(?: error)?\s+429\b|429 Too Many Requests\b)/im;
// LAUNCH-RELIABILITY (findings 2 and 7): "Connection reset by server" is the measured message of a kilo APIError event of a provider reset
// (2026-10-29, metadata.code ECONNRESET, isRetryable true); diagnostics() below also hands on the network code of such an event.
const network = /^(?:(?:Error|TypeError):\s*)?(?:HTTP(?: error)?\s+5\d\d\b|ECONNRESET\b|ECONNREFUSED\b|ETIMEDOUT\b|EAI_AGAIN\b|ENOTFOUND\b|socket hang up\b|fetch failed\b|Connection reset by (?:server|peer)\b)/im;
const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND']);
// LAUNCH-RELIABILITY (item 8, kimi seats): kimi ends a failed run with the stderr line "error: failed to run prompt: <message>" followed by
// "See log: <file>" (measured 2026-10-30, Kimi Code 2.3.3, exit 1), so the one-line stderr rule below never saw it. The measured message of a
// seat that died at once: "OAuth request to https://auth.kimi.ai/api/oauth/token failed: fetch failed: Connect Timeout Error (...)". A transport
// failure of that token refresh is a network failure (TRANSIENT: the bounded retry of run, then TRANSPORT_EXHAUSTED); an answer of the token
// endpoint (an HTTP status, invalid_grant) is not transport and stays outside this grammar.
const kimiFailure = /^error: failed to run prompt: ([^\r\n]+)\r?$/m;
const kimiTokenTransport = /^(?:Error:\s*)?OAuth request to https:\/\/auth\.kimi\.ai\/[^\s]* failed: (?:fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|socket hang up|Connect Timeout Error)\b/im;
const PATTERNS = {
  codex: { AUTH: [httpAuth, /^(?:Error:\s*)?(?:Authentication failed|Please (?:log|sign) in again)\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?(?:You(?:'ve| have) hit your usage limit|weekly limit (?:reached|exceeded))\b/im] },
  claude: { AUTH: [httpAuth, /^(?:Error:\s*)?(?:OAuth token (?:has )?expired|Invalid authentication token)\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?(?:You(?:'ve| have) hit your limit|usage limit (?:reached|exceeded)|weekly limit (?:reached|exceeded))\b/im] },
  vibe: { AUTH: [httpAuth, /^(?:Error:\s*)?AuthenticationError\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?(?:HTTP(?: error)?\s+402\b[^\n]*Vibe budget exhausted|Vibe budget exhausted)\b/im] },
  kilo: { AUTH: [httpAuth, /^(?:Error:\s*)?AuthenticationError\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?(?:Insufficient credits|Quota exceeded)\b/im] },
  mimo: { AUTH: [httpAuth, /^(?:Error:\s*)?AuthenticationError\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?(?:Insufficient balance|Quota exceeded)\b/im] },
  kimi: { AUTH: [httpAuth, /^(?:Error:\s*)?Login required\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?Quota exceeded\b/im], TRANSIENT: [kimiTokenTransport] },
  // cline (--json): the diagnostic is the one-line text of a run_result that ended with finishReason error (diagnostics below); the provider texts are the HTTP forms of the shared patterns
  cline: { AUTH: [httpAuth], QUOTA: [httpQuota] },
  qwen: { AUTH: [httpAuth, /^(?:Error:\s*)?InvalidApiKey\b/im], QUOTA: [httpQuota, /^(?:Error:\s*)?(?:Free quota exhausted|Quota exceeded)\b/im] },
};
function diagnostics(client, result, env = {}) {
  const stdout = String(result.stdout || '');
  const stderr = String(result.stderr || '').trimEnd();
  // kilo/mimo are invoked with --format json. Only a top-level error event is
  // diagnostic; text parts, assistant messages and nested JSON remain data.
  if (client === 'kilo' || client === 'mimo') {
    const errors = [];
    for (const line of stdout.split(/\r?\n/)) {
      try {
        const event = JSON.parse(line);
        if (event.type === 'error' && event.error && typeof event.error.data?.message === 'string') {
          errors.push(event.error.data.message);
          // the structured network code of a retryable provider error (kilo APIError metadata.code) is a diagnostic of its own
          const code = event.error.data.metadata && event.error.data.metadata.code;
          if (event.error.data.isRetryable === true && typeof code === 'string' && NETWORK_CODES.has(code)) errors.push(code);
        }
      } catch { /* not a structured event */ }
    }
    if (errors.length) return errors.join('\n');
  }
  // cline is invoked with --json. Only the text of the single run_result event that ended with finishReason error is diagnostic (one line); a completed run's answer and
  // every other event stay data.
  if (client === 'cline') {
    const { run } = require('../../.ai/bin/lib/cline-route.cjs').parseRun(stdout);
    if (run && run.finishReason === 'error' && typeof run.text === 'string' && /^[^\r\n]+$/.test(run.text.trim())) return run.text.trim();
  }
  // kimi: only its own failure line on stderr is diagnostic (the stream-json answer on stdout stays data); the message is handed on with the CLI prefix
  if (client === 'kimi') {
    const failure = kimiFailure.exec(stderr);
    if (failure) return `Error: ${failure[1]}`;
  }
  if ((client === 'claude' && env.CLAUDE_OUTPUT_FORMAT === 'json')) {
    try {
      const event = JSON.parse(stdout);
      if (event.error && typeof event.error.message === 'string' && !event.result && !event.content) return event.error.message;
    } catch { /* no structured diagnostic */ }
  }
  // Text transports: accept only a standalone terminal stderr diagnostic with
  // the CLI prefix. Never search the model stream or a multiline answer dump.
  // vibe repeats its last assistant message on stderr at the turn limit: reject
  // that echo even if the model chose a native-looking Error: prefix.
  if (!/^(?:Error|ERROR|TypeError|Teleport error): [^\r\n]+$/.test(stderr)) return '';
  const answers = [stdout.trim()];
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line);
      if (event.role === 'assistant' && Array.isArray(event.content)) answers.push(event.content.filter(p => p.type === 'text').map(p => p.text).join('').trim());
      if (event.type === 'text' && typeof event.part?.text === 'string') answers.push(event.part.text.trim());
    } catch { /* ordinary stdout is always answer data */ }
  }
  if (answers.some(answer => answer && answer.includes(stderr))) return '';
  return stderr.replace(/^(?:ERROR|TypeError|Teleport error): /, 'Error: ');
}
function classify(client, result, env) {
  if (result.status === 0 && !result.error && !result.signal) return 'SUCCESS';
  if (!Number.isInteger(result.status) || result.error || result.signal) return 'OTHER';
  const rules = Object.hasOwn(PATTERNS, client) && PATTERNS[client];
  if (!rules) return 'OTHER';
  const text = diagnostics(client, result, env);
  for (const kind of ['AUTH', 'QUOTA']) if (rules[kind].some(re => re.test(text))) return kind;
  if ((rules.TRANSIENT || []).some(re => re.test(text))) return 'TRANSIENT';
  return network.test(text) ? 'TRANSIENT' : 'OTHER';
}
const value = (argv, key, fallback) => { const n = argv.indexOf(`--${key}`); return n < 0 ? fallback : argv[n + 1]; };
// Normalize once before any Git, packet, heartbeat or client work. In particular,
// an equals-form exclusion must never silently disable the independence check.
// launch-role is the record's role field of the launch (PROTO-DEC-0169 item 4 sibling; cert-launch.cjs), a value option of every launcher that wraps here.
const VALUE_OPTIONS = new Set(['client', 'model', 'worktree', 'name', 'prompt-file', 'task-file', 'selection-base', 'expect-sha', 'branch', 'args-file', 'max-tokens', 'expect-report', 'packet-role', 'packet-stage', 'packet-frame', 'packet-profile', 'effort', 'tier', 'fallback', 'exclude-families', 'launch-role', 'economy-base', 'expect-report-path', 'expect-task-digest', 'expect-receipt-digest', 'packet-context', 'packet-stream', 'packet-bypass', 'packet-retrieval']);
VALUE_OPTIONS.add('selection-child');
VALUE_OPTIONS.add('assign');
VALUE_OPTIONS.add('opencode-inputs');
VALUE_OPTIONS.add('extra-read');
// The assign-mode confirmation of the launched model and the code of a deviation from the assigned model.
VALUE_OPTIONS.add('confirm-model');
VALUE_OPTIONS.add('deviation-reason');
// chain is the chained-certifier switch of cert-launch.cjs (PROTO-DEC-0252 item 2)
const FLAG_OPTIONS = new Set(['dry-run', 'allow-executor-packet', 'chain']);
const OPTION = /^--([a-z][a-z-]*)(?:=(.*))?$/s;
// The value of one value option at argv[i]: the next item (--name VALUE) or the inline part (--name=VALUE).
// -> { value, next } or { problem }; a blank value or one that is itself an option is a missing value.
function optionValue(argv, i, key, inline) {
  const item = inline === undefined ? argv[i + 1] : inline;
  if (typeof item !== 'string' || !item.trim() || item.startsWith('--')) return { problem: `missing-option-value option=--${key}` };
  return { value: item, next: inline === undefined ? i + 2 : i + 1 };
}
function normalize(argv, kind = 'cert') {
  const out = []; const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const match = OPTION.exec(argv[i]);
    if (!match || (!VALUE_OPTIONS.has(match[1]) && !FLAG_OPTIONS.has(match[1]))) throw new Error('unknown-option');
    const [, key, inline] = match;
    if (kind !== 'cert' && key === 'opencode-inputs') throw new Error('unknown-option');
    if (seen.has(key)) throw new Error(`duplicate-option option=--${key}`);
    seen.add(key);
    if (FLAG_OPTIONS.has(key)) {
      if (inline !== undefined) throw new Error(`unexpected-option-value option=--${key}`);
      out.push(`--${key}`); continue;
    }
    const got = optionValue(argv, i, key, inline);
    if (got.problem) throw new Error(got.problem);
    if (key === 'assign' && got.value !== 'auto') throw new Error('invalid-option-value option=--assign');
    out.push(`--${key}`, got.value);
    i = got.next - 1;
  }
  return out;
}
// The precert options of cert-launch.cjs (rule gates): read here, the one reader of launcher arguments, so the launcher
// and the entry grammar of the route gate (tools/operator-knowledge/route-gate.cjs) accept exactly the same items. Each
// option at most once, each with one non-blank value (--name VALUE or --name=VALUE; a value that starts with -- is a
// missing value); any other --precert-* name is refused. The one repeatable option is --precert-override-fact CODE=REASON,
// an override of one refused precert fact (opts.overrideFacts [{ code, reason }]). -> { rest, opts } or { problem }
const PRECERT_OPTIONS = Object.freeze(['precert-base', 'precert-prev', 'precert-journal', 'precert-override', 'precert-override-fact']);
function splitPrecert(argv) {
  const rest = []; const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(precert-[a-z]+(?:-[a-z]+)*)(?:=(.*))?$/s.exec(argv[i]);
    if (!m) { rest.push(argv[i]); continue; }
    if (!PRECERT_OPTIONS.includes(m[1])) return { problem: `unknown option --${m[1]}` };
    const v = m[2] !== undefined ? m[2] : argv[++i];
    if (typeof v !== 'string' || !v.trim() || (m[2] === undefined && v.startsWith('--'))) return { problem: `--${m[1]} needs a value` };
    if (m[1] === 'precert-override-fact') {
      const fact = /^([^=\s]+)=(.*)$/s.exec(v);
      if (!fact) return { problem: '--precert-override-fact needs CODE=REASON' };
      (opts.overrideFacts ||= []).push({ code: fact[1], reason: fact[2] });
      continue;
    }
    const key = m[1].slice('precert-'.length);
    if (Object.hasOwn(opts, key)) return { problem: `--${m[1]} given twice` };
    opts[key] = v;
  }
  return { rest, opts };
}
// The one reader of the client and model of a launch: the seat launcher (cert-launch), this
// recovery and the route step of launch-wrapper read them only here. tokens may be a launcher argv or a whole
// child command (other items are not options of a launcher and are passed over). Both forms are read
// (--client VALUE, --client=VALUE); a repeated name, a missing value and any other spelling of the name
// (another case, one dash, a colon or a space after it) are refused with a named reason.
// -> { client, model } (undefined when not stated) or { problem }
const IDENTITY_KEYS = ['client', 'model'];
const VISIBLE = /^[\x21-\x7e]+$/;
const LOOKALIKE = Object.fromEntries(IDENTITY_KEYS.map(key => [key, new RegExp(`^-{1,2}${key}(?:$|[=:\\s])`, 'i')]));
function identity(tokens) {
  const out = { client: undefined, model: undefined };
  for (const key of IDENTITY_KEYS) {
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      const match = typeof token === 'string' ? OPTION.exec(token) : null;
      if (!match || match[1] !== key) {
        if (typeof token === 'string' && LOOKALIKE[key].test(token)) return { problem: `unknown-option-form option=--${key}` };
        continue;
      }
      const got = optionValue(tokens, i, key, match[2]);
      if (got.problem) return { problem: got.problem };
      if (out[key] !== undefined) return { problem: `duplicate-option option=--${key}` };
      // A client or model is visible ASCII; an invisible or other character is never a route name
      if (!VISIBLE.test(got.value)) return { problem: `invalid-option-value option=--${key}` };
      out[key] = got.value;
      i = got.next - 1;
    }
  }
  return out;
}
function replace(argv, key, value) {
  const out = [...argv]; const n = out.indexOf(`--${key}`);
  if (n < 0) out.push(`--${key}`, value); else out[n + 1] = value;
  return out;
}
// The one family resolution of the exclusion grammar. Every --exclude-families item
// (a family name or a model spelling) is resolved through model-identity
// declaredFamily; an unknown spelling is refused. the model selection imports this function
// instead of copying the grammar, so both tools resolve an exclusion item identically.
function excludedFamilies(excluded, identity) {
  const id = identity || require('../../.ai/bin/lib/model-identity.cjs');
  const families = excluded.split(',').map(f => id.declaredFamily(f));
  if (families.includes('UNKNOWN')) throw new Error('unknown excluded family');
  return families;
}
function plan(argv, kind, deps = {}) {
  argv = normalize(argv, kind);
  const intended = identity(argv);
  if (intended.problem) throw new Error(intended.problem);
  const first = { client: intended.client, model: intended.model };
  const raw = value(argv, 'fallback', ''); const excluded = value(argv, 'exclude-families', '');
  if (typeof raw !== 'string' || typeof excluded !== 'string' || raw.startsWith('--') || excluded.startsWith('--')) throw new Error('missing option value');
  const routes = [first];
  if (raw) for (const item of raw.split(',')) {
    const m = /^([a-z][a-z0-9-]*):([A-Za-z0-9][A-Za-z0-9._:/-]{0,127})$/.exec(item);
    if (!m) throw new Error('invalid fallback route');
    routes.push({ client: m[1], model: m[2] });
  }
  if (new Set(routes.map(r => `${r.client}:${r.model}`)).size !== routes.length) throw new Error('duplicate route');
  // A local route has no fallback and is no fallback: its failure returns the task to advise, never to a hidden cloud route.
  if (routes.length > 1 && routes.some(isLocalRoute)) throw new Error('local-route-no-fallback');
  const modelIdentity = excluded ? (deps.modelIdentity || require('../../.ai/bin/lib/model-identity.cjs')) : null;
  const families = excluded ? excludedFamilies(excluded, modelIdentity) : [];
  for (const r of routes) {
    // qwen has an invocation as the PRIMARY route only (its route check and private directories are made by cert-launch before anything starts); as a fallback it stays
    // unsupported-invocation: the substitute launch of a fallback does not make them
    // kimi has an invocation in cert-launch.cjs, so it may be the PRIMARY route (one attempt; its launcher refuses before anything starts when the private subscription config cannot be made); as a fallback it
    // stays unsupported-invocation (the substitute launch of a fallback is not wired for it)
    // cline (CLINE-ROUTE) has an invocation in cert-launch.cjs (buildInvocation: its own settings, stdin closed), so it may be the PRIMARY route; as a fallback it stays unsupported-invocation (the registry of the substitute launch carries no cline client)
    // opencode has an invocation in cert-launch.cjs (buildInvocation: its own configuration, stdin closed, --auto and --dir), so it may be the PRIMARY route for a model of its closed table only (opencode-route.cjs); as a fallback it stays
    // unsupported-invocation (its failure texts are not read by classify, and the substitute launch of a fallback is not wired for it)
    // mcode has an invocation in cert-launch.cjs for reader roles (the owner's login in place and the outside guard), so it may be the PRIMARY route; as a fallback it stays
    // unsupported-invocation (the substitute launch of a fallback makes neither the login plan nor the guard snapshot)
    if (!['codex', 'claude', 'vibe', 'kilo', 'mimo', 'dahl'].includes(r.client) && !(r === first && (r.client === 'qwen' || r.client === 'kimi' || r.client === 'cline' || r.client === 'opencode' || r.client === 'mcode'))) throw new Error(`unsupported-invocation client=${r.client}`);
    if (r.client === 'opencode' && !require('../../.ai/bin/lib/opencode-route.cjs').describe(r.model)) throw new Error('unsupported-invocation client=opencode model-not-approved');
    if (families.length) {
      const family = modelIdentity.declaredFamily(r.model);
      if (family === 'UNKNOWN' || families.includes(family)) throw new Error('excluded or unknown route family');
    }
  }
  // dahl's legacy primary invocation has no diagnostic adapter for recovery.
  if (routes.slice(1).some(r => r.client === 'dahl')) throw new Error('unsupported-invocation client=dahl');
  if (routes.length > 1) {
    const registry = deps.registry || loadRegistry(undefined, value(argv, 'worktree', undefined));
    for (const r of routes.slice(1)) {
      if (!Object.hasOwn(PATTERNS, r.client) || !Object.hasOwn(registry.clients, r.client) || registry.clients[r.client].present !== true)
        throw Object.assign(new Error('CLIENT_UNAVAILABLE fallback client is unavailable'), { code: 'CLIENT_UNAVAILABLE' });
    }
  }
  return routes;
}

// The route decision of one client and model (PROTO-DEC-0240 items 1 and 2), the one decision of the spawn point
// (spawnClient below) and of the switch selection. The client and model are decided against the route record by the
// route gate that launch-wrapper runs before the first child (tools/operator-knowledge, loaded at run time only). It
// runs no live probe: a route the gate refuses (failed, stale, unknown status, a probe not fresh in the record), and a
// gate that cannot decide are refused with a recorded line; a client and model that no row of the record names are
// admitted with a recorded transition line while the record does not say its coverage is complete. The decision the
// launch wrapper took for this launch (ROUTE_DECISION_ENV, set by the wrapper in the child environment) is handed on
// only for the SAME client and model: its owner override (an owner act; it never applies to a failed route) and its ok
// live probe of this launch (route-gate checkRoute priorProbe). Without a route record (a project that keeps none, with or
// without the gate module) there is nothing to check. deps.routeGate { module, recordFile, now } is for the tests.
const ROUTE_GATE_MODULE = path.join(__dirname, '..', '..', 'tools', 'operator-knowledge', 'route-gate.cjs');
const ROUTE_STATE_FILE = path.join(__dirname, 'route-state.json');
const ROUTE_STATE_FILE_ENV = 'OK_ROUTE_STATE_FILE';
const ROUTE_DECISION_ENV = 'OK_ROUTE_DECISION';
const envText = (env, key) => (env && typeof env[key] === 'string' && env[key].trim() ? env[key] : null);
// The launch roots of a launcher process (PROTO-DEC-0240 item 3): its repository, the main checkout (its .ai/runtime), the runtime
// directory of the launch and the work root; a root that cannot be resolved stays null, and the probe root is then refused.
function launchRootsOf(deps, env) {
  const repo = path.resolve(__dirname, '..', '..');
  const repoPaths = require('../../.ai/bin/repo-paths.cjs');
  const roots = [repo];
  const add = fn => { try { roots.push(fn() || null); } catch { roots.push(null); } };
  add(() => repoPaths.mainRoot(repo, {}));
  add(() => repoPaths.runtimeDir(env, repo));
  if (deps.runtimeDir) add(() => path.resolve(deps.runtimeDir));
  add(() => require('./lib/work-root.cjs').resolveWorkRoot(repo, env, fs).dir);
  return roots;
}
// The wrapper's decision for this launch, when it names exactly this client and model; anything else is no decision.
function inheritedDecision(route, env) {
  let got;
  try { got = JSON.parse(envText(env, ROUTE_DECISION_ENV) || 'null'); } catch { return null; }
  if (!got || typeof got !== 'object' || got.client !== route.client || got.model !== route.model) return null;
  return got;
}
function routeDecision(route, deps, env, label) {
  const gd = deps.routeGate || {};
  const moduleFile = gd.module || ROUTE_GATE_MODULE;
  // deps.routeGate (the tests) names its own module and record; then nothing is taken from the environment
  const named = gd.module || gd.recordFile ? null : envText(env, ROUTE_STATE_FILE_ENV);
  const fromEnv = named ? path.resolve(named.trim()) : null;
  const recordFile = gd.recordFile ? path.resolve(gd.recordFile) : fromEnv || ROUTE_STATE_FILE;
  if (!fromEnv && !fs.existsSync(recordFile)) return { admit: true, line: null, code: null };
  // The line shows the pair in visible ASCII, and a pair with any other character is refused, never a transition
  const shown = v => String(v).replace(/[^\x21-\x7e]/g, '?').slice(0, 128);
  const head = `${label} route=${shown(route.client)}:${shown(route.model)}`;
  const bad = IDENTITY_KEYS.find(key => typeof route[key] === 'string' && !VISIBLE.test(route[key]));
  if (bad) return { admit: false, code: 'ROUTE_ARGS_REFUSED', line: `${head} decision=refused reason=ROUTE_ARGS_REFUSED gateRoute=none detail=invalid-option-value option=--${bad}` };
  let result;
  try {
    const gate = require(moduleFile);
    const input = { client: route.client, model: route.model, now: gd.now || new Date().toISOString(), liveProbe: false };
    const wrapper = inheritedDecision(route, env);
    if (wrapper && typeof wrapper.override === 'string' && !gate.overrideProblem(wrapper.override)) input.override = wrapper.override;
    if (wrapper && wrapper.probe && typeof wrapper.route === 'string') input.priorProbe = { route: wrapper.route, ok: wrapper.probe.ok, at: wrapper.probe.at };
    // liveProbe false asks for no probe, and the probe dependency resolves no command, so no probe client can start from here.
    // (PROTO-DEC-0240 item 3): the record is read only inside the one probe root of the gate
    // (gate.inProbeRoot), the root the wrapper uses: the helper the strict reader compiles once per process lands there, never in the
    // OS temp of this launch or under a launch root of it.
    const scoped = gate.inProbeRoot({ env, root: gd.probeRoot, launchRoots: launchRootsOf(deps, env) }, () => gate.checkRoute(input, { recordFile, env, probe: { resolveCommand: () => null } }));
    result = scoped.problem ? { allowed: false, route: null, refusal: { code: 'ROUTE_PROBE_ROOT', detail: String(scoped.problem).replace(/[^\x20-\x7e]/g, '?').slice(0, 300) } } : scoped.value;
  } catch (e) {
    result = { allowed: false, route: null, refusal: { code: 'ROUTE_GATE_ERROR', detail: String((e && e.code) || 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'error' } };
  }
  if (!result.allowed) return { admit: false, code: result.refusal.code, line: `${head} decision=refused reason=${result.refusal.code} gateRoute=${result.route || 'none'} detail=${result.refusal.detail}` };
  const g = result.record;
  if (g.decision === 'transition') return { admit: true, code: null, line: `${head} decision=transition gateRoute=none ${g.missing}; no row of the route record has this client and model` };
  // An availability admission is not proof for an automatic substitute selection.
  if (label === 'SEAT-ROUTE' && g.reasons.includes('SERVED_UNPROVEN')) {
    return { admit: false, code: 'ROUTE_UNKNOWN', line: `${head} decision=refused reason=ROUTE_UNKNOWN gateRoute=${g.route} detail=SERVED_UNPROVEN` };
  }
  const overridePart = g.override ? ` override="${g.override.act}" overrideApplied=${g.override.applied}${g.override.overridden.length ? ` overridden=${g.override.overridden.join(';')}` : ''}` : '';
  return { admit: true, code: null, line: `${head} decision=allowed gateRoute=${g.route} basis=${g.basis} state=${g.state}${overridePart}` };
}

// THE spawn point of a seat client (PROTO-DEC-0240 item 1; the closed construction of
// PROTO-DEC-0216). cert-launch (every attempt the recovery below makes: the first launch, a TRANSIENT
// retry, a switch to a fallback route) and the seat runner of the operator tools start a client process ONLY through
// this function; a source scan in the route-step tests finds any other spawn of a client command in the operations
// and tool directories. Immediately before the spawn the client and model the caller built the invocation from are decided by
// routeDecision; the decision is recorded (said, and appended to the call file when the caller has one) for every
// spawn. A refused route starts nothing: the result is the one of a client that never started (status null, error
// code ROUTE_REFUSED, empty streams) and carries routeRefusal { code, line } for the caller's marker.
//   seat   { client, model, deps, env, say, io, callFile, snapshot, spawnGuard }
//          snapshot copies the kimi result. spawnGuard.before and .after take the mcode snapshots around the admitted spawn.
//   spawn  the spawn function of the caller (its deps.spawnSync or child_process.spawnSync), called only when admitted
// The first spawn of a launch takes the decision run made before anything of the launch existed (deps.routeDecided):
// once, and only for the client and model it was made for; every other spawn is decided here.
const SPAWN_LABEL = 'SEAT-SPAWN';
function decidedEarly(seat) {
  const handed = seat.deps && seat.deps.routeDecided;
  if (!handed || handed.spent || handed.client !== seat.client || handed.model !== seat.model) return null;
  handed.spent = true;
  return handed.decision;
}
// The Windows launch templates use cmd /c for npm shims. Unix clients are
// executables on PATH and receive an argv array directly, without a shell.
function invocationForPlatform(invocation, platform = process.platform) {
  if (platform === 'win32' || invocation.command !== 'cmd.exe') return invocation;
  const [mode, command, ...args] = invocation.args;
  if (mode !== '/c' || !['claude', 'kilo', 'vibe', 'codex', 'mimo', 'cline', 'opencode', 'mcode'].includes(command)) {
    throw new Error(`SKIP platform=${platform} reason=windows-command-wrapper`);
  }
  const nativeArgs = [];
  for (let i = 0; i < args.length; i++) {
    if (command === 'codex' && args[i] === '-c' && args[i + 1] === 'windows.sandbox=unelevated') { i++; continue; }
    nativeArgs.push(args[i]);
  }
  return { ...invocation, command, args: nativeArgs, spawnOptions: { ...invocation.spawnOptions, shell: false } };
}
// The one environment of a Claude start, whatever launcher built it: an argument list with --strict-mcp-config is a kernel seat and gets the
// connector switch (seat-mcp.cjs clientEnv); a list without it is the open mode (COLABUS_SEAT_MCP=1) and keeps its environment. No other client
// passes here: clientEnv makes a new private home for kilo, mimo and opencode at each call, and their launcher has already made the one of this seat.
function seatTransport(client, transport) {
  if (client !== 'claude') return transport;
  const mode = transport.args.includes('--strict-mcp-config') ? 'kernel' : 'user';
  const env = require('../../.ai/bin/lib/seat-mcp.cjs').clientEnv({ mode, list: [] }, client, transport.spawnOptions?.env || process.env);
  return { ...transport, spawnOptions: { ...transport.spawnOptions, env } };
}
function spawnClient(seat, invocation, spawn) {
  const decision = decidedEarly(seat) || routeDecision({ client: seat.client, model: seat.model }, seat.deps || {}, seat.env || process.env, SPAWN_LABEL);
  const publishDecision = () => { if (decision.line) {
    (seat.say || console.log)(decision.line);
    if (seat.callFile) (seat.io || fs).appendFileSync(seat.callFile, `${decision.line}\n`, 'utf8');
  } };
  if (!decision.admit) {
    publishDecision();
    return { pid: 0, status: null, signal: null, output: [null, Buffer.alloc(0), Buffer.alloc(0)], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
      error: Object.assign(new Error(`the route check refused the client (${decision.code}); it was not started`), { code: 'ROUTE_REFUSED' }), routeRefusal: { code: decision.code, line: decision.line } };
  }
  const transport = seatTransport(seat.client, invocationForPlatform(invocation, seat.deps?.platform || process.platform));
  try { require('./lib/reader-replacement.cjs').clientGuard(seat.env || process.env, seat, transport, seat.deps?.readerReplacementProc); }
  catch (e) {
    const detail = /^[A-Za-z0-9._:-]{1,120}$/.test(e?.message || '') ? e.message : 'guard-unavailable';
    const line = `SEAT-SPAWN route=${seat.client}:${seat.model} decision=refused reason=READER_REPLACEMENT_REFUSED detail=${detail}`;
    (seat.say || console.log)(line);
    if (seat.callFile) (seat.io || fs).appendFileSync(seat.callFile, `${line}\n`, 'utf8');
    return { pid: 0, status: null, signal: null, output: [null, Buffer.alloc(0), Buffer.alloc(0)], stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
      error: Object.assign(new Error('reader replacement guard refused the client'), { code: 'ROUTE_REFUSED' }), routeRefusal: { code: 'READER_REPLACEMENT_REFUSED', line } };
  }
  publishDecision();
  const guard = seat.spawnGuard;
  guard?.before();
  let result;
  try {
    result = spawn(transport.command, transport.args, transport.spawnOptions);
  } finally {
    guard?.after();
  }
  return seat.snapshot ? seat.snapshot(result) : result;
}
function switchDecision(route, deps, env) {
  const d = routeDecision(route, deps, env, 'SEAT-ROUTE');
  return { admit: d.admit, line: d.line && d.line.replace(' decision=refused ', ' decision=skipped ') };
}

// LAUNCH-RELIABILITY (findings 2 and 7): a TRANSIENT attempt (a network or provider reset, a 5xx) is retried on the same route within one
// bounded window: at most RETRY_WAITS_MS.length retries, after these waits (140 seconds of waiting in all, a short outage like the one of
// 2026-10-28 15:03). Each retry is a new attempt decided again at the spawn point. When the window is spent, the last attempt is recorded
// with failureClass TRANSPORT_EXHAUSTED and the line SEAT-RETRY-EXHAUSTED goes to stdout and to the call file; a fallback route is not
// taken for a transport failure (it says nothing about the other route's provider).
const RETRY_WAITS_MS = Object.freeze([20000, 40000, 80000]);
const RETRY_WINDOW_S = RETRY_WAITS_MS.reduce((a, b) => a + b, 0) / 1000;
function attemptRecordName(name, number) {
  const suffix = `-attempt-${number}`;
  const prefixLength = 60 - suffix.length;
  if (name.length <= prefixLength) return name + suffix;
  // Keep the attempt suffix within the launch-record slug's 60 characters.
  const digest = createHash('sha256').update(name).digest('hex').slice(0, 12);
  return name.slice(0, prefixLength - digest.length - 1) + '-' + digest + suffix;
}

function retiredLauncher(command) {
  return command.some(token => /fix-launch\.cjs/i.test(token))
    ? 'fix-launch.cjs was removed; use node .ai/bin/ops-tools/author-launch.cjs NAME WORKTREE TASK STREAM CLIENT MODEL --owner OWNER --packet-role fixer'
    : null;
}

// Packet roles describe the work. Permissions always follow --launch-role.
function fixerPacket(argv, role = value(argv, 'launch-role')) {
  return role === 'author' && argv.some((arg, i) => arg === '--packet-role=fixer' || (arg === '--packet-role' && argv[i + 1] === 'fixer'));
}

function run(argv, deps, launchOnce, kind) {
  const say = deps.say || console.log; const error = deps.error || console.error;
  // The operator entry point (cert-launch through this run) refuses a working directory inside .ai/runtime
  // before any effect of the launch; the launch wrapper refuses it too. The guard names the directory.
  const cwdGuard = require('../../.ai/bin/lib/runtime-cwd.cjs');
  const repoPaths = require('../../.ai/bin/repo-paths.cjs');
  const env0 = deps.env || process.env;
  const launchRepo = path.resolve(__dirname, '..', '..');
  const main0 = repoPaths.mainRoot(launchRepo, env0);
  const cwdRefusal = cwdGuard.runtimeCwdRefusal({
    cwd: deps.cwd || process.cwd(),
    roots: [...cwdGuard.launchRuntimeRoots(main0, deps.runtimeDir || repoPaths.runtimeDir(env0, launchRepo)),
      path.join(launchRepo, '.ai', 'runtime')],
  });
  if (cwdRefusal) { say(cwdGuard.refusalLine(cwdRefusal)); return 3; }
  let routes;
  // One registry snapshot (registry-snapshot.cjs) for the route plan and for every attempt of this launch: the registry of the host of the launched worktree is read
  // once, here. A registry that cannot be read is named by the launch itself, in its read-only phase.
  const withSnapshot = given => {
    if (given.registry) return given;
    try { return { ...given, registry: require('../../.ai/bin/lib/registry-snapshot.cjs').take(value(argv, 'worktree', undefined), require('../../.ai/bin/protocol-dispatch/registry.cjs').validateRegistry) }; }
    catch { return given; }
  };
  try { argv = normalize(argv, kind); deps = withSnapshot(deps); routes = plan(argv, kind, deps); } catch (e) {
    const named = /^(?:local-route-no-fallback$|unsupported-invocation client=|missing-option-value option=|duplicate-option option=|unexpected-option-value option=|unknown-option$|invalid-option-value option=)/.test(e.message);
    error(`SEAT-FAILOVER REFUSED reason=${named ? e.message : 'invalid-route-or-family'}; nothing was started`); return 2;
  }
  const env = deps.env || process.env;
  const name = value(argv, 'name');
  // PROTO-DEC-0240 item 1: the route of the first spawn, the intended client and model plan read once,
  // is decided HERE, before the first effect of the launch (git, the call file, the
  // heartbeat, the work root and its launch directory, the packet, the shadow, the records): a refused route leaves nothing behind
  // and is named on stdout only. An admitted decision is handed to the spawn point for the first spawn (routeDecided), which does not
  // decide it again; a TRANSIENT retry and a switch are decided at the spawn point.
  const first = routeDecision(routes[0], deps, env, SPAWN_LABEL);
  deps.launchTimer?.mark('route');
  if (!first.admit) {
    say(first.line);
    say(`${/^[A-Za-z0-9._-]{1,64}$/.test(name || '') ? name.toUpperCase() : 'SEAT'}_ROUTE_REFUSED exit=3 reason=${first.code}; the client was not started`);
    return 3;
  }
  const fixer = fixerPacket(argv);
  const routeDecided = { client: routes[0].client, model: routes[0].model, decision: first };
  const io = deps.fs || fs;
  const runtime = deps.runtimeDir || require('../../.ai/bin/repo-paths.cjs').runtimeDir();
  const runId = `R-seat-${randomBytes(12).toString('hex')}`;
  let number = 0; let recovered = false;
  for (let index = 0; index < routes.length; index++) {
    const route = routes[index];
    let retries = 0;
    for (;;) {
      number++;
      let result = null; let launchRecordFailed = false; let diagnosticEnv = {};
      const lines = []; const errors = []; const appends = [];
      const attemptIO = Object.create(io);
      // Publish only the terminal attempt's legacy marker. Failed attempts get
      // structured safe diagnostics instead of an intermediate *_DONE marker.
      // The route decision of every spawn (spawnClient) is published at once, for every attempt, never buffered with the attempt.
      const spawnLine = text => typeof text === 'string' && text.startsWith(`${SPAWN_LABEL} `);
      attemptIO.appendFileSync = (file, ...args) => {
        if (path.basename(file) === `${name}-call.txt` && !spawnLine(args[0])) appends.push([file, ...args]);
        else io.appendFileSync(file, ...args);
      };
      const attemptDeps = { ...deps, ...(fixer ? { seatRole: 'fixer' } : {}), fs: attemptIO, say: line => (spawnLine(line) ? say(line) : lines.push(line)), error: line => errors.push(line),
        routeDecided: number === 1 ? routeDecided : undefined,
        spawnSync: (cmd, args, opts) => {
          const got = (deps.spawnSync || childProcess.spawnSync)(cmd, args, opts);
          if (cmd !== 'git') {
            result = got;
            const formatIndex = args.indexOf('--output-format');
            const format = formatIndex >= 0 ? args[formatIndex + 1] : 'text';
            diagnosticEnv = { CLAUDE_OUTPUT_FORMAT: format };
          }
          return got;
        },
        launchRecord: { writeLaunchRecord: attemptFields => {
          const cls = classify(route.client, result || {}, diagnosticEnv);
          const transport = retries < RETRY_WAITS_MS.length ? 'TRANSPORT' : 'TRANSPORT_EXHAUSTED';
          const fields = { ...attemptFields, attempt: number, attemptClass: cls,
            ...(number > 1 ? { name: attemptRecordName(name, number) } : {}),
            ...(fixer ? { role: 'fixer', stage: 'execute' } : {}),
            ...(cls !== 'SUCCESS' ? { failureClass: cls === 'TRANSIENT' ? transport : cls === 'OTHER' ? attemptFields.failureClass || 'UNKNOWN' : cls } : {}),
          };
          try {
            const admission = attemptFields.selectionShadow?.admission;
            if (number > 1 && admission) {
              const { name: originalName, startedAt } = attemptFields;
              const originalId = records.buildLaunchRecord({ name: originalName, startedAt }).launchId;
              // Only move the binding from the launcher's own ID. Wrapper IDs
              // and mismatches still go through the canonical writer unchanged.
              if (admission.launchId === originalId) {
                const launchId = records.buildLaunchRecord({ name: fields.name, startedAt }).launchId;
                fields.selectionShadow = { ...attemptFields.selectionShadow,
                  admission: { ...admission, launchId } };
              }
            }
            return (deps.launchRecord || records).writeLaunchRecord(fields);
          }
          catch (e) { launchRecordFailed = true; throw e; }
        } },
      };
      let args = argv; let launch = launchOnce;
      if (index > 0) {
        args = replace(replace(argv, 'client', route.client), 'model', route.model);
        launch = require('./cert-launch.cjs').launchOnce;
        attemptDeps.seatRole = fixer ? 'fixer' : 'certifier';
        attemptDeps.seatFallback = true;
      }
      const code = launch(args, attemptDeps);
      if (!result) { for (const a of appends) io.appendFileSync(...a); for (const l of lines) say(l); for (const l of errors) error(l); return code; }
      const cls = classify(route.client, result, diagnosticEnv);
      // a local route ends its attempt on any failure: no retry of a transport failure either
      const retry = !isLocalRoute(route) && cls === 'TRANSIENT' && retries < RETRY_WAITS_MS.length;
      const exhausted = cls === 'TRANSIENT' && !retry;
      // A switch goes to the first later route that passes the route check; the check runs before that child starts.
      const switching = (cls === 'AUTH' || cls === 'QUOTA') && index + 1 < routes.length && !launchRecordFailed;
      const routeLines = [];
      let target = -1;
      if (switching) {
        for (let j = index + 1; j < routes.length; j++) {
          const decision = switchDecision(routes[j], deps, env);
          if (decision.line) routeLines.push(decision.line);
          if (decision.admit) { target = j; break; }
        }
      }
      const advance = target > index;
      const noTarget = switching && !advance;
      const next = retry ? route : advance ? routes[target] : null;
      const summary = `SEAT-ATTEMPT attempt=${number} class=${cls} route=${route.client}:${route.model}`;
      let recordFailure = false;
      try {
        const reason = { AUTH: 'AUTH_ERROR', QUOTA: 'QUOTA_EXHAUSTED', TRANSIENT: 'NETWORK_ERROR', OTHER: 'PROCESS_CRASH', SUCCESS: 'SUCCESS' }[cls];
        const tool = deps.failover || failover;
        const stored = tool.appendEvent(value(argv, 'worktree'), { runId, slot: name, attempt: number, route: { ...route, role: index ? `substitute-${index}` : 'primary' }, reasonClass: reason,
          nextRoute: next, nextRouteSource: next ? 'operator-fallback' : 'none-remaining' }, { failoverFile: env.PROTOCOL_FAILOVER_FILE === undefined ? path.join(runtime, 'seat-failover.jsonl') : env.PROTOCOL_FAILOVER_FILE }, env);
        if (stored.skipped) throw new Error('journal disabled');
      } catch { error('SEAT-FAILOVER JOURNAL-WRITE-FAILED; recovery stopped'); recordFailure = true; }
      for (const l of errors) error(l); // one argument each: console.log as say would print the index and the array too
      if (cls !== 'SUCCESS' && cls !== 'OTHER') { say(summary); io.appendFileSync(path.join(runtime, `${name}-call.txt`), `${summary}\n`, 'utf8'); }
      if (exhausted) {
        const line = `SEAT-RETRY-EXHAUSTED attempts=${retries + 1} window=${RETRY_WINDOW_S}s route=${route.client}:${route.model} class=TRANSPORT_EXHAUSTED`;
        say(line); io.appendFileSync(path.join(runtime, `${name}-call.txt`), `${line}\n`, 'utf8');
      }
      for (const line of routeLines) { say(line); io.appendFileSync(path.join(runtime, `${name}-call.txt`), `${line}\n`, 'utf8'); }
      if (!recordFailure && !launchRecordFailed && (retry || advance)) {
        recovered = true;
        if (retry) { const ms = RETRY_WAITS_MS[retries]; retries++; say(`SEAT-RETRY attempt=${number + 1} wait=${ms / 1000}s route=${route.client}:${route.model}`); (deps.wait || (w => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, w)))(ms); continue; }
        index = target - 1;
        break;
      }
      if (recordFailure) {
        // Buffered marker and call body have not been published. A journal
        // failure must never expose a contradictory DONE on either channel.
        const failed = `${name.toUpperCase()}_FAILED exit=3 class=JOURNAL_WRITE_FAILED`;
        say(failed); io.appendFileSync(path.join(runtime, `${name}-call.txt`), `${failed}\n`, 'utf8');
        return 3;
      }
      if (cls !== 'SUCCESS' && isLocalRoute(route)) say(`SEAT-STOP class=${cls} route=local recovery=advise`);
      else if (cls === 'AUTH' || cls === 'QUOTA') say(`SEAT-STOP class=${cls} recovery=${cls === 'AUTH' ? 'reauthenticate' : 'wait-for-quota-reset'}-or-supply-an-allowed---fallback`);
      for (const a of appends) {
        if (recovered) a[1] = a[1].replace(/(\n[^\n]+ exit=[^\n]+ end=[^\n]+)\n$/, `$1 route=${route.client}:${route.model}\n`);
        io.appendFileSync(...a);
      }
      for (const line of lines) say(recovered && /^[A-Z0-9_.-]+ exit=/.test(line) ? `${line} route=${route.client}:${route.model}` : line);
      if (noTarget) {
        const refusal = `SEAT-FAILOVER REFUSED reason=ROUTE_NO_ADMISSIBLE_TARGET skipped=${routes.length - index - 1}; no later route passed the route check, so no substitute child was started`;
        error(refusal); io.appendFileSync(path.join(runtime, `${name}-call.txt`), `${refusal}\n`, 'utf8');
        return 3;
      }
      return recordFailure ? 3 : code;
    }
  }
  return 3;
}
module.exports = { retiredLauncher, fixerPacket, classify, plan, run, excludedFamilies, identity, normalize, PRECERT_OPTIONS, splitPrecert, spawnClient, invocationForPlatform, routeDecision, ROUTE_DECISION_ENV, RETRY_WAITS_MS };
