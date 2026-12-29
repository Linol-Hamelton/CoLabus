'use strict';
//        [--expect-report-path docs/reviews/<name>.md] [--expect-task-digest HEX] [--expect-receipt-digest HEX]
// Intake integrity (INJECTION-DEFENSE R2, design P2a, P2b, P3, P8, P13; each refusal is a decision of THIS launcher, never an act of the advisory injection scanner):
// --expect-report-path pins the ONE report file the gate reads (docs/reviews/<name>.md, no other name, no mtime race: a file that only holds the substring is not a candidate)
// and switches the report gate to the strict form of gateReportVerdict (a header verdict is required, a conflicting verdict line at any depth refuses); --expect-task-digest
// refuses the start when the task file (--task-file, else the prompt file) no longer has the digest the dispatcher saw (TASK_PIN_REFUSED, exit 3); --expect-receipt-digest does the
// same for the author-check receipt a certifier launch rests on (RECEIPT_PIN_REFUSED, exit 3); a packet whose body holds a credential-shaped string is never written
// (PACKET_SECRET_REFUSED, exit 3, always on). Digests of the task file and the receipt, and the report path, go into the launch record (reportPath, taskSha256, receiptSha256, receiptHead).
const childProcess = require('node:child_process');
// Optional --chain overrides the blind-certifier MCP default: it enables the
// kernel servers for staged earlier reports, only on clients with a per-run MCP switch.
const fs = require('node:fs');
const path = require('node:path');
const confinement = require('./launch-packet.cjs');
const repoPaths = require('../../.ai/bin/repo-paths.cjs');
const servedModelTool = require('./served-model.cjs');
const { loadRegistry, validateRegistry } = require('../../.ai/bin/protocol-dispatch/registry.cjs');
const registrySnapshot = require('../../.ai/bin/lib/registry-snapshot.cjs');
const { effortArgs } = require('../../.ai/bin/protocol-dispatch/clients.cjs');
const seatMcp = require('../../.ai/bin/lib/seat-mcp.cjs');
const packetGate = require('../../.ai/bin/lib/packet-gate.cjs');
const { launchModel } = require('./lib/child-launch-preflight.cjs');
// <main checkout>/.ai/runtime of the repository these files live in (env OPS_RUNTIME_DIR overrides; repo-paths.cjs)
const DEFAULT_RUNTIME = repoPaths.runtimeDir();
const LAUNCH_ROLES = ['author', 'certifier', 'pre-review', 'unknown'];
const { seatMarker } = require('../../.ai/bin/lib/seat-marker.cjs');
const exactHead = require('../../.ai/bin/lib/exact-head.cjs');
const phases = require('../../.ai/bin/lib/launch-phases.cjs');
// What only a real launch does after its read-only phase: each step reserves, writes or starts, so a dry run names it as not checked.
const LATER_STEPS = Object.freeze(['injection-observation', 'work-root', 'packet-publication', 'budget-publication', 'export-directory', 'private-client-config', 'head-and-registry-reread', 'client-start']);
const unknownUsageFields = e => ({ tokens: null, cost: { usd: null, basis: 'unknown', priceSnapshot: null, formula: null, reason: `usage derivation failed: ${String((e && e.message) || e).slice(0, 200)}` } });
// The one line of a failed launch-record write (stderr and call file); the code is the error code (ENOSPC, EACCES, ...) reduced to safe characters.
const recordFailedLine = e => `RECORD-WRITE-FAILED code=${String((e && e.code) || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN'}`;

// P12(a) (INJECTION-DEFENSE R3, anti-G10): a hook planted in .git/hooks (shared by every linked worktree of the checkout) or a local core.hooksPath runs code at the
// next git call that does not switch hooks off. Every git call of the launchers (the head and status reads, the economy plan, the receipt reader, the mutant check)
// runs through noHooksSpawn: the same switch the kernel's own git calls carry (-c core.hooksPath=disabled, validator/repository.cjs, auto-retire.cjs). Only the
// git command is changed; the client itself is started by the plain spawn.
const GIT_NO_HOOKS = Object.freeze(['-c', 'core.hooksPath=disabled']);
const isGitCommand = command => /^git(\.exe)?$/i.test(path.basename(String(command)));
function noHooksSpawn(spawn) {
  return (command, args, options) => (isGitCommand(command) && Array.isArray(args) ? spawn(command, [...GIT_NO_HOOKS, ...args], options) : spawn(command, args, options));
}

function value(argv, name, dflt) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : dflt;
}
// A wrapper recovery has a fresh attempt name and the original task's marker.
// Only the wrapper identity of this exact child can supply that marker alias.
function authorMarkerName(name, env = process.env) {
  const alias = env.LAUNCH_WRAPPER_AUTHOR_NAME;
  return env.LAUNCH_WRAPPER_NAME === name && typeof env.LAUNCH_WRAPPER_ID === 'string'
    && env.LAUNCH_WRAPPER_ID.startsWith(`${name}@`) && typeof alias === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(alias) ? alias : name;
}
function authorAttempt(env = process.env) {
  const id = env.LAUNCH_WRAPPER_ID, name = env.LAUNCH_WRAPPER_NAME;
  return typeof id === 'string' && typeof name === 'string' && id.startsWith(`${name}@`)
    && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(id) ? id : 'standalone';
}

// The client and model come from the one reader the recovery and the route step of launch-wrapper use (both forms;
// a repeat, a missing value or another spelling is refused with its named reason).
const { identity: seatIdentity, spawnClient, splitPrecert } = require('./seat-failover.cjs'); // at module load: a plan that reads options() loads no module
function options(argv) {
  const stated = seatIdentity(argv);
  if (stated.problem) throw new Error(stated.problem);
  return {
    client: stated.client, model: stated.model, worktree: value(argv, 'worktree'),
    name: value(argv, 'name'), promptFile: value(argv, 'prompt-file'), expect: value(argv, 'expect-sha'),
    taskFile: value(argv, 'task-file'), selectionBase: value(argv, 'selection-base'),
    argsFile: value(argv, 'args-file', ''), maxTokens: value(argv, 'max-tokens', '16000'),
    opencodeInputs: value(argv, 'opencode-inputs'),
    expectReport: value(argv, 'expect-report', ''), dryRun: argv.includes('--dry-run'),
    expectReportPath: value(argv, 'expect-report-path', ''), expectTaskSha256: value(argv, 'expect-task-digest', ''),
    packetRole: value(argv, 'packet-role'), packetStage: value(argv, 'packet-stage'),
    packetFrame: value(argv, 'packet-frame'), packetProfile: value(argv, 'packet-profile'), packetRetrieval: value(argv, 'packet-retrieval'),
    allowExecutorPacket: argv.includes('--allow-executor-packet'),
    // the architecture context of the packet: a task-context/1 document made for the launch head, and its stream; branch: the one under review, for the guard of mcode
    packetContext: value(argv, 'packet-context'), packetStream: value(argv, 'packet-stream'), branch: value(argv, 'branch'),
    // the one way past the launch gate of the packet: a row of the kernel bypass register (BP-nnn), never an environment value
    packetBypass: value(argv, 'packet-bypass'),
    effort: value(argv, 'effort'), tier: value(argv, 'tier', 'T7'),
    // no silent default: a launch whose role the caller did not state is recorded as unknown, never as a certifier launch
    launchRole: value(argv, 'launch-role', 'unknown'),
    // the base of the candidate diff for the certifier budget and scope (default: the merge base with the integration branch)
    economyBase: value(argv, 'economy-base'),
    // --chain (PROTO-DEC-0252 item 2): a chained certifier seat gets the kernel MCP servers; refused for a client without a per-run MCP switch
    chain: argv.includes('--chain'), extraRead: value(argv, 'extra-read'),
  };
}

// The report gate is advice. The shared reader owns the grammar and masking.
const { readVerdict, listedVerdict, TOKENS: VERDICT_TOKENS } = require('../../.ai/bin/lib/verdict-read.cjs');
const { realInside } = require('../../.ai/bin/lib/path-safe.cjs');
function reportVerdict(input) {
  if (input === undefined || input === null || (typeof input === 'string' && !input.trim()) || (input instanceof Uint8Array && input.length === 0)) return { verdict: null, reason: 'empty' };
  const v = readVerdict(input);
  return require('../../tools/assign/task-routing.cjs').providerRefusal(input) ? { verdict: null, reason: 'provider-refusal' } : { verdict: v.token, reason: v.reason };
}
// P2b (INJECTION-DEFENSE R2, anti-G3): the strict form of the report gate, used only for a launch that pins its report (--expect-report-path). The shared reader
// (verdict-read.cjs) is NOT changed for any of its consumers; the strictness lives here. (1) The report is a source of the launch verdict only when the header
// carries it (a Mode line and a verdict line in the first 60 lines, as required by the launch prompt): a report whose verdict is only the closing line is
// NO_HEADER_VERDICT. (2) A keyed verdict line (Verdict or Overall with a token, an own line outside code and quotes) at ANY depth below the header window whose token
// differs from the header token is conflicting-sources. Same class of refusal as NO_VERDICT for the record.
const GATE_HEADER_LINES = 60;
const GATE_VERDICT_PATTERN = `(${VERDICT_TOKENS.join('|')})`;
const GATE_KEYED = new RegExp(String.raw`^(?:Verdict: ${GATE_VERDICT_PATTERN}|\*\*Verdict: ${GATE_VERDICT_PATTERN}\*\*|\*\*Verdict:\*\* ${GATE_VERDICT_PATTERN}|Overall: ${GATE_VERDICT_PATTERN}|\*\*Overall: ${GATE_VERDICT_PATTERN}\*\*|\*\*Verdict\*\*: ${GATE_VERDICT_PATTERN}(?:[ \t]+$)?)(?:(?: - | -- | — |: | \().*)?$`);
function gateReportVerdict(input) {
  const base = reportVerdict(input);
  if (base.verdict === null) return base;
  const v = readVerdict(input);
  if (v.source === 'closing') return { verdict: null, reason: 'NO_HEADER_VERDICT' };
  const textSafe = require('../../.ai/bin/lib/text-safe.cjs');
  let text;
  if (input instanceof Uint8Array) { const d = textSafe.decode(input, { bom: 'strip', crlf: 'normalise' }); if (!d.ok) return { verdict: null, reason: 'undecodable' }; text = d.text; }
  else text = String(input).charCodeAt(0) === 0xfeff ? String(input).slice(1) : String(input);
  const lines = textSafe.maskMarkdown(text).lines;
  for (let i = GATE_HEADER_LINES; i < lines.length; i++) {
    const l = lines[i];
    if (!l || l.masked || l.partial) continue;
    // A later verdict line is read as a reader sees it: compatibility forms (full-width letters) fold to ASCII and
    // invisible format characters drop, so a look-alike spelling of a conflicting verdict still conflicts.
    const m = GATE_KEYED.exec(l.text.normalize('NFKC').replace(textSafe.IGNORABLE_FORMAT_RE, ''));
    if (m && m.slice(1).find(Boolean) !== base.verdict) return { verdict: null, reason: 'conflicting-sources' };
  }
  return base;
}
// P2a: the pinned report path is one file of docs/reviews of the worktree: a forward-slash relative path, one segment after docs/reviews/, ending in .md.
const REPORT_PIN = /^docs\/reviews\/([A-Za-z0-9][A-Za-z0-9._-]*\.md)$/;
const reportPinName = pin => { const m = typeof pin === 'string' ? REPORT_PIN.exec(pin) : null; return m && !m[1].includes('..') ? m[1] : null; };
// --expect-report is a part of a report file NAME, in the grammar of that name (a letter or digit first, then letters, digits, dot, underscore
// and hyphen). A missing or empty value, a character outside that grammar, or a word that means no report (this closed list) can only end the
// launch NO_VERDICT whatever the client did, so it is a usage error before anything starts; a launch without a report takes no flag at all.
const REPORT_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NOT_A_REPORT = Object.freeze(['none', 'null', 'nil', 'undefined', 'false', 'true', 'no', 'yes', 'off', 'empty', 'skip']);
const reportPart = v => typeof v === 'string' && REPORT_PART.test(v) && !NOT_A_REPORT.includes(v.toLowerCase());
// The names a launch reads as its report: the one pinned file, else every .md of docs/reviews whose NAME holds the substring.
const reportNames = (io, dir, expectReport, pinName) => io.readdirSync(dir).filter(n => (pinName ? n === pinName : n.includes(expectReport)) && n.endsWith('.md'));
// Each attempt snapshots names, sizes, mtimes and bytes before invoking the client.
// Equal timestamps alone cannot attribute an earlier route's report to this route.
function snapshotReports(io, worktree, expectReport, pinName) {
  const dir = path.join(worktree, 'docs', 'reviews');
  let names;
  try { names = reportNames(io, dir, expectReport, pinName); }
  catch (e) { return e.code === 'ENOENT' ? new Map() : null; }
  const reports = new Map();
  for (const name of names) {
    try {
      const g = realInside(path.resolve(worktree), path.join(dir, name), { refuseHardlinks: true });
      if (!g.ok) { reports.set(name, { unsafe: true }); continue; }
      const stat = io.statSync(g.real);
      reports.set(name, { size: stat.size, mtimeMs: stat.mtimeMs, hash: require('node:crypto').createHash('sha256').update(io.readFileSync(g.real)).digest('hex') });
    } catch { return null; }
  }
  return reports;
}
// The reason a report is PARTIAL (the reader of the acceptance path, review-facts.cjs progressOf): the report cannot be read, it says
// Status: PARTIAL, it keeps an open item that could block, or it holds no progress table at all. One reason list for every launcher path,
// so a report without a progress table is PARTIAL with --expect-report and without it.
function partialReason(pr) {
  return !pr ? 'report-unreadable' : pr.statusPartial ? 'status-partial' : pr.open.length ? 'open-blocking-items' : pr.tables === 0 ? 'progress-table-missing' : null;
}
const CHECKED_REPORT_DIGEST = Symbol('checked-report-digest');
function checkReport(io, worktree, expectReport, startedAt, before, pinName) {
  const dir = path.join(worktree, 'docs', 'reviews');
  let names = [];
  try { names = reportNames(io, dir, expectReport, pinName); } catch { /* no docs/reviews dir */ }
  if (!names.length) return { ok: false, verdict: null, reason: 'missing', file: null };
  const stamp = n => { try { return io.statSync(path.join(dir, n)).mtimeMs; } catch { return 0; } };
  const since = Date.parse(startedAt || '');
  if (!Number.isNaN(since)) {
    const after = before === undefined ? undefined : snapshotReports(io, worktree, expectReport, pinName);
    if (before === null || after === null) return { ok: false, verdict: null, reason: 'unreadable-snapshot', file: null };
    const unsafe = names.find(n => after?.get(n)?.unsafe);
    if (unsafe) return { ok: false, verdict: null, reason: 'unsafe-path', file: unsafe };
    const fresh = names.filter(n => stamp(n) >= since && (before === undefined || (after.has(n) && after.get(n).hash && before.get(n)?.hash !== after.get(n).hash)));
    if (!fresh.length) return { ok: false, verdict: null, reason: 'stale', file: [...names].sort((a, b) => stamp(b) - stamp(a))[0] };
    names = fresh;
  }
  const sorted = [...names].sort((a, b) => stamp(b) - stamp(a));
  const file = sorted[0];
  let text;
  try { const g = realInside(path.resolve(worktree), path.join(dir, file), { refuseHardlinks: true }); if (!g.ok) return { ok: false, verdict: null, reason: 'unsafe-path', file }; text = io.readFileSync(g.real); } catch { return { ok: false, verdict: null, reason: 'unreadable', file }; }
  const v = pinName ? gateReportVerdict(text) : reportVerdict(text);
  if (!Number.isNaN(since) && sorted.length > 1) {
    const verdicts = new Set(sorted.map(n => { try { return (() => { const g = realInside(path.resolve(worktree), path.join(dir, n), { refuseHardlinks: true }); return g.ok ? reportVerdict(io.readFileSync(g.real)).verdict : null; })(); } catch { return null; } }).filter(Boolean));
    if (verdicts.size > 1) return { ok: false, verdict: null, reason: 'ambiguous-reports', file };
  }
  const raw = v.verdict === null && pinName ? reportVerdict(text).verdict : null, listed = ['no-closing-verdict-line', 'NO_HEADER_VERDICT'].includes(v.reason) ? listedVerdict(text) : null;
  const result = { ok: v.verdict !== null, verdict: v.verdict, reason: v.reason, file, ...(raw ? { findingVerdict: raw } : {}), ...(listed ? { listed } : {}) };
  const digest = require('node:crypto').createHash('sha256').update(text).digest('hex');
  return Object.defineProperty(result, CHECKED_REPORT_DIGEST, { value: `sha256:${digest}` });
}

// ---- wakeup tool (LAUNCH-RELIABILITY finding 7) ----
// A seat whose client calls its wakeup or pause tool ends its run at that call (kilo 7.8.17 schedule_wakeup, measured 2026-10-29: the run
// ended at once, NO_VERDICT, a half-written report). The call is read only from the structured stream of the json clients (kilo and mimo
// print one JSON event per line; a tool call is {"type":"tool_use","part":{"type":"tool","tool":NAME}}); the tool names are a closed list of
// measured names. Returns the tool name of the first such call, else null. A text that only mentions a tool name is never a call.
const WAKEUP_TOOLS = Object.freeze(['schedule_wakeup']);
function wakeupToolCall(client, text) {
  if (client !== 'kilo' && client !== 'mimo') return null;
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line.startsWith('{')) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const part = event && event.type === 'tool_use' && event.part && typeof event.part === 'object' ? event.part : null;
    if (part && part.type === 'tool' && typeof part.tool === 'string' && WAKEUP_TOOLS.includes(part.tool)) return part.tool;
  }
  return null;
}

// LAUNCH-RELIABILITY (item 8, kilo seats): every kilo seat of the kernel launchers runs with the client tool schedule_wakeup turned off, as the
// operator seat tool does (KILO_CONFIG_CONTENT {"tools":{"schedule_wakeup":false}}, 2026-10-30: DeepSeek certifier seats called it and ended at
// once with no verdict). KILO_CONFIG_CONTENT is kilo's inline config; the seat isolation (seat-mcp.cjs isolatedClientEnv) replaces the user's config
// and keeps of a caller value only its providers, and here only tools.schedule_wakeup is forced off. A value that is not one JSON object cannot be merged and refuses the launch before anything
// starts (it is never dropped silently). A wakeup call that still happens stays the named class WAKEUP_TOOL (wakeupToolCall above).
function kiloSeatConfig(env, extraRead = []) {
  const raw = env && env.KILO_CONFIG_CONTENT;
  let base = {};
  if (raw !== undefined && String(raw).trim() !== '') {
    try { base = JSON.parse(String(raw)); } catch { return { ok: false, reason: 'KILO_CONFIG_CONTENT is not JSON' }; }
    if (!base || typeof base !== 'object' || Array.isArray(base)) return { ok: false, reason: 'KILO_CONFIG_CONTENT is not a JSON object' };
    if (base.tools !== undefined && (!base.tools || typeof base.tools !== 'object' || Array.isArray(base.tools))) return { ok: false, reason: 'KILO_CONFIG_CONTENT tools is not an object' };
  }
  return kiloExtraRead(base, { ...base, tools: { ...(base.tools || {}), schedule_wakeup: false } }, extraRead);
}

// ---- vibe turn limit ----
const DEFAULT_VIBE_MAX_TURNS = 200;
// VIBE_MAX_TURNS (an environment NAME; the value is a plain number, never a secret) overrides the 200 turns of vibe for heavy certifications.
function vibeMaxTurns(env) {
  const raw = env && env.VIBE_MAX_TURNS !== undefined ? String(env.VIBE_MAX_TURNS).trim() : '';
  if (raw === '') return { value: DEFAULT_VIBE_MAX_TURNS, invalid: false };
  return /^[1-9]\d{0,3}$/.test(raw) ? { value: Number(raw), invalid: false } : { value: DEFAULT_VIBE_MAX_TURNS, invalid: true };
}
// How vibe -p ends on --max-turns (vibe 2.25.8, vibe/cli/programmatic.py): the turn stops with stop_reason limit; the CLI prints the last assistant text
// (or "The configured conversation limit was reached") on stderr and exits 1. Recognised, in this order, from the session store (stopReason limit),
// the two limit sentences, or exit 1 with the last assistant text repeated after the streamed messages (the only vibe path that prints plain assistant
// text and exits 1; every error path prints an "Error:", "Teleport error:" or "Warning:" prefix). Returns the evidence text, else null.
function vibeTurnLimit({ text, status, stopReason }) {
  if (stopReason === 'limit') return 'session store stopReason=limit';
  const t = String(text || '');
  if (/Turn limit of \d+ reached/.test(t)) return 'sentence "Turn limit of N reached"';
  if (/The configured conversation limit was reached/.test(t)) return 'sentence "The configured conversation limit was reached"';
  if (status !== 1) return null;
  const lines = t.split(/\r?\n/);
  let last = -1; let lastAssistant = '';
  lines.forEach((l, i) => {
    if (l[0] !== '{') return;
    try {
      const j = JSON.parse(l);
      if (j && typeof j === 'object') { last = i; if (j.role === 'assistant' && Array.isArray(j.content)) lastAssistant = j.content.filter(c => c && c.type === 'text').map(c => c.text).join(''); }
    } catch { /* not a message */ }
  });
  const trailing = lines.slice(last + 1).filter(l => l.trim() && !/^Warning:/.test(l)).join('\n').trim();
  if (trailing && lastAssistant.trim() && trailing === lastAssistant.trim() && !/^(Error|Teleport error):/.test(trailing)) return 'exit 1 with the last assistant text repeated on stderr (vibe limit path)';
  return null;
}

// The effort part of the command, from the client registry (P-L3-005). Returns effortArgs() of clients.cjs.
// The project supplies its own registry (PILOT-L4-L6.md); the development registry is never installed.
// A missing or broken registry refuses, with no fallback and no error-message discrimination.
// P-L3-005 Stop conditions also require a present client entry before a task can begin.
// effortArgs retains the registry template and the unknown-effort recording contract.
// EFFORT-EXPLICIT: effort must be explicitly provided; no default is applied.
function effortFor(o, registry) {
  const reg = registry || loadRegistry(undefined, o.worktree);
  const cfg = reg.clients && Object.hasOwn(reg.clients, o.client) && reg.clients[o.client];
  if (!cfg || cfg.present !== true) {
    const state = require('../../.ai/bin/lib/client-registry.cjs');
    const root = path.resolve(o.worktree || state.MODULE_ROOT);
    const error = state.failure('CLIENT_UNAVAILABLE', path.join(root, state.RELATIVE), root);
    return { ok: false, args: [], effortUsed: null, code: error.code, file: error.file, error: error.message };
  }
  // EFFORT-EXPLICIT: pass effort as-is without default; effortArgs will refuse if missing for effort-capable routes
  return effortArgs(o.client, o.effort, reg);

}

function certReportTemplate(o) {
  if (o.launchRole !== 'certifier') return '';
  const report = o.expectReportPath || `docs/reviews/${o.expectReport ? path.basename(o.expectReport).replace(/\.md$/, '') : o.name}.md`;
  const findingSeat = require('../../.ai/bin/lib/finding-to-test.cjs').seatKey(o.name || 'seat');
  const findings = o.findingToTestActive ? `A progress table without a Findings section is sufficient for PASS, RECOMMENDATION or an unfinished BLOCKED draft when there are no blocking findings. For a completed FAIL or BLOCKED report, "## Findings" must contain at least one blocking row.
Under the top-level heading "## Findings", write each finding as its own machine row: - Finding: F-1 | FAIL | defect-class | docs/reviews/repro/${findingSeat}/F-1.json
Use unique finding IDs, a lowercase defect class, and FAIL or BLOCKED for blocking findings. Save a bounded UTF-8 JSON fixture with schema finding-fixture/1 and an input field at the named path. Use synthetic data with no credentials or personal information. A fixture is data for a defensive regression test. Describe the expected behavior and deterministic setup in the report. RECOMMENDATION and ADVISORY rows use a final field of -.
When a deterministic test is infeasible, the final field may be not-testable:constructed-only, not-testable:windows-timing, not-testable:environment-only or not-testable:documentation-only. Explain why. Later readers accept or refuse with - Finding-Decision: FINDING-ID | ACCEPT | documentation-only (or REFUSE). Copy the full finding ID from the landing check. Acceptance needs one verified reader family different from the original, or two distinct verified families and seats when the original family is unknown. A refusal requires fresh decisions on a corrected landing head.
` : '';
  return `\n\nREPORT_FORMAT\nWrite ${report}. Use the following header at the TOP of the report, outside quotes and fences.
Reviewed commit must contain the bare full SHA alone: no backticks, command name or trailing annotation.
Replace {actual protocol session owner} with the exact Owner name printed by protocol-session.cjs start, never the session id.
BLOCKED is a safe initial verdict; replace it with your actual audited verdict and repeat that verdict on the LAST line.
Set Status: COMPLETE only when the audit is complete; an unfinished audit must say Status: PARTIAL.
The report must also list at least two distinct executed check commands with integer exit codes; never invent a check or copy the initial verdict as an audit result. List every finding, blocking or not, under a heading "## Findings" (write "none" there when there is none) or as rows of a progress table with the columns Audit item, State and Blocking; a report with neither is refused R-FINDINGS.
${findings}${o.client === 'mcode' ? 'The launcher records Evidence after you finish. Follow MCODE-SESSION for the final verdict check.' : `Record validator-only Evidence with protocol-handoff.cjs record --owner OWNER --quick through protocol-bg; wait for EXIT childExitCode=0.
After recording, run node .ai/bin/ops-tools/cert-verdict.cjs . --sha ${o.expect} --report ${report}; require COUNTED (exit 0) before ending. A refusal is not a counted certificate.`}
Report header:
Reviewed commit: ${o.expect}
Mode: CERTIFYING
Receipt-Owner: {actual protocol session owner}
Status: COMPLETE
Verdict: BLOCKED

Journal template (in your own session journal, before record; retain all five required entry labels):
Action: Independently audited ${report}.\n`;
}

function buildInvocation(o, env = process.env, packet) {
  if (o.client === 'mcode') require('../../.ai/bin/lib/mcode-route.cjs').assertLaunch(o.launchRole, o.mcodeSeat);
  o = { ...o, registry: o.registry || loadRegistry(undefined, o.worktree) };
  // The client is spawned WITHOUT a text encoding (encoding 'buffer'): its stdout and stderr stay
  // BYTES all the way to the strict decode inside the ONE derivation path (deriveForLaunch decodes them; nothing here decodes a stream).
  const eff = o.effortArgs ? { args: o.effortArgs } : effortFor(o, o.registry);
  const effort = eff.args || [];
  // the prompt the client reads: the copy whose first line points to the packet of this launch, when the prompt pointed to another one
  const prompt = (o.pointedPromptFile || o.promptFile).replace(/\\/g, '/');
  const legacyArgText = o.launchRole === 'author' && o.packetRole === 'fixer'
    ? `Read ${prompt} and execute it exactly (end with the DONE or BLOCKED marker named in the prompt).`
    : `Read and execute exactly the task in ${prompt} (the LAST line of your report must be the verdict line, for example Verdict: PASS, with one token of PASS, FAIL, BLOCKED or RECOMMENDATION). The environment variable PROTOCOL_NO_FULL_SUITE=1 is set for you.`;
  // One line only: cmd.exe /c ends the command line at the first newline, which silently dropped every argument after
  // argText (the model flag, the tool list, --trust). Any newline inside the pieces is folded to a space as well.
  const timeout = require('../../.ai/bin/lib/client-command-timeout.cjs');
  let baseText = timeout.append(o.instructionText ?? legacyArgText, timeout.lookup(o.client, o.registry), packet?.pointerLine);
  if (o.client === 'mcode') {
    // o.mcodeOwner: the session the launcher started for this seat; its end of the instruction says who starts and who records (mcode-route.cjs)
    const start = baseText.lastIndexOf('COMMAND-TIMEOUT-BEGIN');
    baseText = baseText.slice(0, start) + require('../../.ai/bin/lib/mcode-route.cjs').sessionText(baseText.slice(start), o.mcodeOwner);
  }
  let argText = (o.economyPointer ? `${o.economyPointer} ${baseText}` : baseText).replace(/[\r\n]+/g, ' '); if (o.watchersPointer) argText = `${o.watchersPointer} ${argText}`;
  // the receipt state of the head, from the receipt file, comes before every other word of the instruction and of the task; the newer decision blocks the launch gives (launch-packet-phase.cjs publish) come after it and before the task
  if (o.decisionsPointer) argText = `${o.decisionsPointer} ${argText}`; if (o.receiptState) argText = `${o.receiptState} ${argText}`;
  // the certifier budget sets the client's own turn limit where the client has one (cert-economy.cjs TURN_FLAGS)
  const vibeTurns = String(o.turnLimit || vibeMaxTurns(env).value);
  const mcp = seatMcp.forSeat(o.seatMcp, { role: o.launchRole, sealed: o.sealed, chained: o.chain === true, root: o.worktree, env, client: o.client });
  const commonEnv = seatMcp.clientEnv(mcp, o.client, { ...env, PROTOCOL_NO_FULL_SUITE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, { root: o.worktree });
  for (const key of Object.keys(commonEnv)) if (key.toUpperCase() === 'PROTOCOL_HANDOFF_MODE') delete commonEnv[key];
  if (o.launchRole === 'certifier') commonEnv.PROTOCOL_HANDOFF_MODE = 'certifier-validator-only';
  if (o.launchRole === 'certifier' && !o.economyPointer) argText += certReportTemplate({ ...o, expect: o.reportHead || o.expect }).replace(/[\r\n]+/g, ' ');
  if (mcp.list.some(s => s.name === 'semgrep')) argText += ` ${require('../../.ai/bin/lib/semgrep-mcp.cjs').RESTRICTION}`;
  // The MCP set of a seat (seat-mcp.cjs, which supersedes the header above for vibe): a server only on a client proven to reach it; codebase-memory
  // only with the client's read-only switch (codex enabled_tools, claude --disallowedTools, vibe --enabled-tools by name); vibe gets the two servers
  // declared in VIBE_MCP_SERVERS by clientEnv, so its seat no longer depends on the user's vibe config.
  const claudeMcp = mcp.mode === 'user' ? [] : ['--strict-mcp-config', ...(mcp.mode === 'kernel' && o.seatMcpConfigFile ? ['--mcp-config', o.seatMcpConfigFile.replace(/\\/g, '/'), ...seatMcp.claudeArgs(mcp.list)] : [])];
  if (o.client === 'claude') return { command: 'cmd.exe', args: ['/c', 'claude', '--model', o.model, ...effort, ...(o.turnLimit ? ['--max-turns', String(o.turnLimit)] : []), '--dangerously-skip-permissions', ...claudeMcp, '-p', argText, '--output-format', 'json'], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912 }, argText };
  if (o.client === 'kilo') {
    if (o.model.startsWith('external/')) {
      const invocation = o.externalInvocation || require('./lib/external-provider.cjs').buildInvocation({ routeId: o.model.slice('external/'.length), workDir: o.worktree, configDir: o.externalConfigDir || null, role: o.launchRole, prompt: argText, env: commonEnv, table: o.externalRoutes });
      if (!invocation.ok) throw new Error(`EXTERNAL REFUSED reason=${invocation.reason}`);
      return { command: 'cmd.exe', args: ['/c', invocation.command, ...invocation.args.slice(0, -1), argText], spawnOptions: { ...invocation.spawnOptions, env: seatMcp.clientEnv(mcp, 'kilo', { ...invocation.spawnOptions.env, PROTOCOL_NO_FULL_SUITE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, { root: o.worktree, configFile: invocation.spawnOptions.env.KILO_CONFIG }), maxBuffer: 536870912 }, argText };
    }
    const kiloConfig = kiloSeatConfig(commonEnv, o.extraRead || []); if (o.extraRead && o.extraRead.length) argText += kiloExtraReadText(o.extraRead);
    if (!kiloConfig.ok) throw new Error(`kilo seat config refused: ${kiloConfig.reason}`);
    return { command: 'cmd.exe', args: ['/c', 'kilo', 'run', '-m', o.model, ...effort, '--auto', '--dir', o.worktree, '--format', 'json', argText], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: { ...commonEnv, KILO_CONFIG_CONTENT: kiloConfig.value }, maxBuffer: 536870912 }, argText };
  }
  // VIBE_CLI=python pins the Python front end (it accepts --output-dir and writes the export); the Rust parser of vibe 2.26.1 refuses the flag.
  if (o.client === 'vibe') return { command: 'cmd.exe', args: ['/c', 'vibe', '-p', argText, '--enabled-tools', 'read_file', '--enabled-tools', 'grep', '--enabled-tools', 'write_file', '--enabled-tools', 'edit', '--enabled-tools', 'bash', ...(mcp.mode === 'kernel' ? seatMcp.vibeArgs(mcp.list) : []), '--auto-approve', '--trust', '--max-turns', vibeTurns, '--output', 'streaming', '--workdir', o.worktree, ...(o.exportDir ? ['--output-dir', o.exportDir] : [])], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: { ...commonEnv, VIBE_ACTIVE_MODEL: servedModelTool.vibeAlias(o.model, o.vibeModels).alias, VIBE_CLI: 'python' }, maxBuffer: 536870912 }, argText };
  // codex approval (AUTO-APPROVE): --approve-for-me (automatic review, can deny) by default; COLABUS_CODEX_SEAT_APPROVAL=bypass swaps it and the restated sandbox
  // for --dangerously-bypass-approvals-and-sandbox (launchOnce refuses that switch in a main checkout and refuses any other value)
  if (o.client === 'codex') { const bypass = codexSeatApproval(env).mode === 'bypass'; return { command: 'cmd.exe', args: ['/c', 'codex', 'exec', '-m', o.model, ...effort, ...(mcp.mode === 'user' ? [] : require('../../.ai/bin/lib/codex-window.cjs').args(o.model)), ...(mcp.mode === 'user' ? [] : ['--ignore-user-config', ...(bypass ? [] : ['-c', 'sandbox_mode=workspace-write', '-c', 'windows.sandbox=unelevated']), ...(mcp.mode === 'kernel' ? seatMcp.codexArgs(mcp.list) : [])]), ...(bypass ? ['--dangerously-bypass-approvals-and-sandbox'] : ['--approve-for-me']), '--skip-git-repo-check', '-C', o.worktree, argText], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912 }, argText }; }
  if (o.client === 'mimo') return { command: 'cmd.exe', args: ['/c', 'mimo', 'run', argText, '-m', o.model, ...effort, '--yolo', '--format', 'json'], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912 }, argText };
  // qwen (Qwen Code on the DashScope free quota): the prompt goes by stdin, the model is explicit, the key comes from the User environment; docs/ops/qwen-client.cjs.
  if (o.client === 'qwen') return require('./qwen-client.cjs').buildInvocation(o, argText, commonEnv);
  if (o.client === 'opencode' && o.opencodeInputs) return require('./opencode-cert.cjs').buildInvocation(o, argText, commonEnv);
  if (o.client === 'dahl') {
    const agent = env.OPENAI_COMPAT_AGENT || path.join(repoPaths.mainRoot(), 'tools', 'openai-compat-agent.cjs');
    const transcript = o.transcriptFile || path.join(DEFAULT_RUNTIME, `${o.name}-transcript.txt`);
    return { command: 'node', args: [agent, '--model', o.model, '--key-env', 'DAHL_API_KEY', '--prompt-file', o.launchPromptFile || o.promptFile, '--workdir', o.worktree, '--out', transcript, '--max-tokens', o.maxTokens, '--max-steps', String(o.turnLimit || 90), '--timeout-ms', '300000', '--allow', 'node', '--allow', 'git'], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912 }, argText };
  }
  // kimi (measured on Kimi Code 2.1.1): -p runs one prompt headless and refuses --auto and --yolo (it sets auto itself: file and shell tools work);
  // -m takes the alias of the private config.toml the launcher generates (kimi-code/<model> is the subscription; a moonshot-ai alias is refused in launchOnce and is not in that config); the stream-json format
  // keeps the answer machine-readable in the call file. The explicit -m proves the model (PROTO-DEC-0211); numeric usage is read separately from the private home (PROTO-DEC-0251).
  // The working directory is the process cwd (no flag). launchOnce resolves the command ONCE to an absolute path (kimi-route.cjs resolveLaunch).
  // cline (measured 2026-10-30, cline 3.0.74): its own settings (never --config, --data-dir or -k), stdin closed, --json for the run_result (usage and the model the launcher asked for); the effort is --thinking (cline-route.cjs launchArgs)
  if (o.client === 'cline') return { command: 'cmd.exe', args: ['/c', 'cline', ...require('../../.ai/bin/lib/cline-route.cjs').launchArgs({ model: o.model, worktree: o.worktree, prompt: argText, thinking: o.effort })], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912, stdio: ['ignore', 'pipe', 'pipe'] }, argText };
  // opencode (measured 2026-11-14, opencode 1.19.5, the model minimax/MiniMax-M3 only): the owner's own configuration, stdin closed, --auto and --dir so a seat writes inside its worktree and its launch temp folder, --format json for the step tokens (opencode-route.cjs launchArgs)
  if (o.client === 'opencode') return { command: 'cmd.exe', args: ['/c', 'opencode', ...require('../../.ai/bin/lib/opencode-route.cjs').launchArgs({ model: o.model, worktree: o.worktree, prompt: argText, role: o.launchRole })], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912, stdio: ['ignore', 'pipe', 'pipe'], timeout: require('../../.ai/bin/lib/opencode-route.cjs').SEAT_TIMEOUT_MS, killSignal: 'SIGKILL' }, argText };
  // mcode (owner directive): reader roles only, on the owner's own login in place; the prompt goes by stdin, and the seat environment drops the variables
  // the login plan names, so the client reads the owner's default data directory
  if (o.client === 'mcode') {
    const spec = require('../../.ai/bin/lib/mcode-route.cjs').commandSpec({ model: o.model, worktree: o.worktree, prompt: argText, role: o.launchRole, effort: o.effort ?? null });
    const seatEnv = { ...commonEnv };
    for (const key of Object.keys(seatEnv)) if (o.mcodeSeat.login.clearEnv.some(n => n.toUpperCase() === key.toUpperCase())) delete seatEnv[key];
    return { command: 'cmd.exe', args: ['/c', 'mcode', ...spec.args], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: seatEnv, input: spec.input, maxBuffer: 536870912, timeout: spec.timeout, killSignal: 'SIGKILL' }, argText };
  }
  if (o.client === 'kimi') return { command: 'kimi', args: ['-m', launchModel(o.registry?.clients?.kimi || {}, o.model), '-p', argText, '--output-format', 'stream-json'], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: commonEnv, maxBuffer: 536870912 }, argText };
  return null;
}

// The codex seat approval switch (AUTO-APPROVE): unset, empty or review keeps --approve-for-me; exactly bypass selects the full bypass; anything else is invalid.
const CODEX_APPROVAL_ENV = 'COLABUS_CODEX_SEAT_APPROVAL';
function codexSeatApproval(env) {
  const v = env[CODEX_APPROVAL_ENV];
  if (v === undefined || v === '' || v === 'review') return { mode: 'review' };
  if (v === 'bypass') return { mode: 'bypass' };
  return { mode: 'review', invalid: true };
}

// The MCP plan of one launch. o.seatMcpConfigFile is set only when the claude config file was written.
function seatMcpPlan(o, work, io) {
  const plan = seatMcp.forSeat(null, { role: o.launchRole, sealed: o.sealed, chained: o.chain === true, root: o.worktree, env: work.env, client: o.client });
  if (o.client !== 'claude' || plan.mode !== 'kernel' || !plan.list.length) return plan;
  try {
    const file = seatMcp.claudeConfigFile(plan, { role: o.launchRole, root: o.worktree, fallback: path.join(work.dir, 'seat-mcp.json'), io });
    o.seatMcpConfigFile = file;
    return plan;
  } catch (error) {
    const note = `claude config file not written (${String((error && error.code) || 'error').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40)})`;
    return { ...plan, mode: 'none', list: [], notes: [note], line: seatMcp.line('none', [], [note]) };
  }
}

// The plan line goes to RUNTIME/NAME-seat-mcp.txt beside the call file (the call file format stays as it was); mcp-wiring.cjs metric reads it.
// A failed write is never a refusal: MCP is advisory.
function writeSeatMcpLine(io, runtime, name, line) {
  try { io.writeFileSync(path.join(runtime, `${name}-seat-mcp.txt`), `${line}\n`, 'utf8'); return true; } catch { return false; }
}

// Injection observation (PROTO-DEC-0132 item 1, advisory): before the client starts, the package data files of the launch (the files the prompt names inside
// the worktree and the reports matching --expect-report; injection-scan.cjs packageSet) are scanned and the L1 lines go to RUNTIME/NAME-injection-l1.txt beside
// the call file (the call file format stays as it was); a hit, an unreadable input or a failed scan is also said on stdout, a clean scan is not. The prompt file
// and the task file are the operator's own text and are not scanned. Nothing here refuses, changes the exit or edits a file: any failure is one "unavailable" line.
function observeInjection(o, deps, io, say, runtime) {
  let result;
  try {
    const observe = deps.injectionObserve || require('./injection-scan.cjs').observeLaunch;
    result = observe({ worktree: o.worktree, promptFile: o.promptFile, taskFile: o.taskFile, expectReport: o.expectReport });
  } catch (error) { result = { ok: false, hits: 0, unknown: 0, lines: [`INJECTION-SCAN unavailable reason=${String((error && error.code) || 'ERROR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'ERROR'}`] }; }
  try { io.writeFileSync(path.join(runtime, `${o.name}-injection-l1.txt`), `${result.lines.join('\n')}\n`, 'utf8'); } catch { /* the observation never blocks */ }
  if (!result.ok || result.hits || result.unknown) for (const line of result.lines) { try { say(line); } catch { /* the observation never blocks */ } }
  return result;
}

// A main checkout keeps .git as a directory (a linked worktree has a .git file); only a main checkout can hold the codex trust that --ignore-user-config drops.
function isMainCheckout(worktree, io) {
  try { return io.statSync(path.join(worktree, '.git')).isDirectory(); } catch { return false; }
}

// ---- intake integrity (INJECTION-DEFENSE R2, design P3, P8, P13) ----
// Every refusal below is a decision of this launcher: the advisory injection scanner never refuses (design section 8, M-09).
const safeCode = e => String((e && e.code) || 'ERROR').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'ERROR';
const shaHex = value => { const m = /^(?:sha256:)?([0-9a-fA-F]{64})$/.exec(String(value || '').trim()); return m ? m[1].toLowerCase() : null; };
const sha256Of = bytes => require('node:crypto').createHash('sha256').update(bytes).digest('hex');
// P3 (anti-G4): the digest of the task file as the launch reads it now. The file is --task-file, else the prompt file: both live outside git and nobody else checks them.
// Without a pin the digest is only recorded; with a pin a different digest, or a file that cannot be read, refuses the start.
function taskPinGate(o, io) {
  let hex = null;
  try { hex = sha256Of(io.readFileSync(path.resolve(o.worktree, o.taskFile || o.promptFile))); } catch { hex = null; }
  if (o.taskPinHex && hex === null) return { ok: false, reason: 'TASK_FILE_UNREADABLE' };
  if (o.taskPinHex && hex !== o.taskPinHex) return { ok: false, reason: 'TASK_HASH_CHANGED' };
  return { ok: true, hex };
}
// P13 (anti-G11): the digest of the applicable author-check receipt of this head, else (no local receipt at all, farmReceipts given) of its green farm run (farmDigest). The reader is precert-facts
// authorReceipt, the one the precert gate and the certifier scope use, so the receipt hashed here is the one they accepted. -> { ok, hex, head, farm? } or { ok: false, reason, problem }: problem says why no digest was taken.
function receiptDigest({ worktree, head, authorChecks, farmReceipts, base, accepted }, deps = {}) {
  try {
    const reader = deps.authorReceipt || require('../../.ai/bin/lib/precert-facts.cjs').authorReceipt; const git = require('./cert-economy.cjs').gitOf(worktree, noHooksSpawn(deps.spawnSync || childProcess.spawnSync));
    const found = reader(authorChecks, head, git);
    if (!found || found.problem || !found.file) return found && found.problem && !found.red && farmReceipts !== undefined ? farmDigest({ worktree, head, farmReceipts, base, accepted, git }, deps)
      : { ok: false, reason: 'RECEIPT_UNAVAILABLE', problem: (found && found.problem) || 'the receipt reader named no receipt file' };
    return { ok: true, hex: sha256Of((deps.fs || fs).readFileSync(found.file)), head: found.receipt && found.receipt.head };
  } catch (error) { return { ok: false, reason: 'RECEIPT_UNAVAILABLE', problem: `the receipt cannot be read (${safeCode(error)})` }; }
}
// Why a receipt pin refuses: the problem of a receipt that is unavailable now; for another farm receipt up to three farm records that differ from the pinned
// ones (the pin carries them in memory only); else the two digests.
function pinCause(pin, now) {
  if (!now.ok) return now.problem;
  if (!pin.records || !now.records) return `the receipt read now is the ${now.farm ? 'farm' : 'author-check'} receipt ${now.hex.slice(0, 12)}, the pinned one is ${pin.hex.slice(0, 12)}`;
  const was = new Map(pin.records.map(r => [r.file, r.sha256])); const is = new Map(now.records.map(r => [r.file, r.sha256]));
  const moved = [...new Set([...was.keys(), ...is.keys()])].filter(file => was.get(file) !== is.get(file)).sort()
    .map(file => `${file} ${!was.has(file) ? 'added' : !is.has(file) ? 'removed' : 'changed'}`);
  if (!moved.length) return 'no farm record differs from the pinned ones; the plan, a listing, the base or the farm configuration does';
  return `${moved.length} farm record(s) differ from the pinned ones: ${moved.slice(0, 3).join(', ')}${moved.length > 3 ? ', ...' : ''}`;
}
// The cause as one line without control characters and without an absolute path of this host (the mask of the gate diagnostics hides a path to the end of the line,
// so a problem names its kind and its error code before the path): printed right before the refusal and kept as the second line of its call file.
const causeText = cause => require('../../tools/gates/diagnostic.cjs').safeLine(String(cause).replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ')).slice(0, 400).trim();
const causeLine = (o, cause) => `${o.name.toUpperCase()}_RECEIPT_PIN_CAUSE ${causeText(cause)}`;
// The refusal of the start by a pin: the call file says why (exit=NAME_PIN_REFUSED), the launch prints one line and starts nothing.
// The same refusal stated by a check of the read-only phase: the line is said, the line of the call file is carried by the refusal, nothing is written.
function pinLine(kind, reason, o, say, cause) {
  const why = cause === undefined ? [] : [causeLine(o, cause)];
  for (const line of why) say(line);
  say(`${o.name.toUpperCase()}_${kind} reason=${reason}; nothing was started`);
  return { exit: 3, code: kind, call: [`exit=${kind} reason=${reason}`, ...why].join('\n') };
}
function pinRefusal(kind, reason, o, io, say, callFile, cause) {
  const lines = []; const refusal = pinLine(kind, reason, o, line => lines.push(line), cause);
  try { confinement.assertContainedOutput(path.dirname(callFile), callFile, io, true); io.writeFileSync(callFile, `${refusal.call}\n`, 'utf8'); } catch { /* the refusal stands without its call file */ }
  for (const line of lines) say(line);
  return refusal.exit;
}
// P9 (INJECTION-DEFENSE R3, anti-G7): the budget packet of a certifier seat is the launcher's own text, except for a continuation: the name of the draft report and its
// open items were written by the PREVIOUS seat (a model). They are no longer put into the instruction line; the packet names them as data and carries them in the
// block of PROTO-DEC-0132 item 2 (lib/data-block.cjs). The values are still the sanitized ones (cert-economy packetSafe, packetOpen). A format, never a refusal.
function economyPacketText(tool, plan) {
  const draft = plan && plan.continuation;
  if (!draft) return tool.packetText(plan);
  const economy = require('./cert-economy.cjs');
  const items = [`draft report: ${economy.packetSafe(draft.report, 200)}`, ...economy.packetOpen(draft.open).map(item => `open item: ${item}`)];
  const text = tool.packetText({ ...plan, continuation: { ...draft, report: 'file named in the data block below', open: ['the open items in the data block below'] } });
  const wrapped = require('../../.ai/bin/lib/data-block.cjs').wrapData(items.join('\n'), { label: 'Draft of the previous seat' });
  return `${text}\n## Draft of the previous seat\n\n${wrapped}\n`;
}
// P8 (anti-G6): a packet whose body holds a credential-shaped string is never written. The guard wraps the io the packet writers use, so the check sits in front of EVERY write
// of a launch packet (the compiled packet, the certifier budget packet, the file prompt of dahl): nothing reaches the disk. The refusal names the class of the match, never the
// matched text. The body is also given to the advisory injection scan: a hit is one L1 line and never a refusal.
function packetGuard(io, o, deps, say, runtime) {
  const secrets = require('../../.ai/bin/lib/secrets.cjs');
  return Object.assign(Object.create(io), { writeFileSync(file, text, options) {
    // a byte body is read as its text (R2 finding F-2): the scan must never see the JSON spelling of a Buffer
    const kind = secrets.secretKind(ArrayBuffer.isView(text) ? Buffer.from(text.buffer, text.byteOffset, text.byteLength).toString('utf8') : text);
    if (kind) throw Object.assign(new Error('PACKET_SECRET_REFUSED'), { code: 'PACKET_SECRET_REFUSED', kind });
    try {
      const observe = deps.injectionTexts || require('./injection-scan.cjs').observeTexts;
      const seen = observe([{ name: 'packet', text }]);
      if (seen && (seen.flagged || !seen.ok)) {
        for (const line of seen.lines) { try { say(line); } catch { /* advisory */ } }
        try { io.appendFileSync(path.join(runtime, `${o.name}-injection-l1.txt`), `${seen.lines.join('\n')}\n`, 'utf8'); } catch { /* advisory */ }
      }
    } catch { /* the observation never blocks */ }
    return io.writeFileSync(file, text, options);
  } });
}
const isPacketSecretRefusal = error => Boolean(error) && error.code === 'PACKET_SECRET_REFUSED';
function packetSecretRefusal(error, o, io, say, callFile) {
  return pinRefusal('PACKET_SECRET_REFUSED', `credential-shaped-packet kind=${String(error.kind).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40)}`, o, io, say, callFile);
}
// The launch gate of the packet (.ai/bin/lib/packet-gate.cjs), only while its key is on at the candidate commit or the integration line. A finding on a
// pre-review launch is a warning and the launch goes on. On an author or certifier launch it is refused (gateRefusal) unless the bypass the
// launch names (--packet-bypass BP-nnn) is a row of the kernel bypass register that stands in for the packet; one bypass covers the whole
// launch and is counted once. -> null when the launch goes on, else the exit of the refusal.
function gateStop(problem, g) {
  g.found = true;
  const PG = g.deps.packetGate || packetGate;
  if (g.kind === 'advisory') { g.say(`PACKET-GATE WARN code=${problem.code} reason=${problem.reason}; a pre-review launch goes on`); return null; }
  if (g.o.packetBypassUse) return null;
  let refused = problem;
  if (g.o.packetBypass !== undefined) {
    const b = gateBypass(g, PG);
    if (b.ok) { g.o.packetBypassUse = PG.bypassNote(b, problem.code); g.say(`PACKET-GATE BYPASS ${g.o.packetBypassUse}`); return null; }
    refused = { code: problem.code, reason: `${problem.reason} bypass=${String(g.o.packetBypass).replace(/[^A-Za-z0-9-]/g, '').slice(0, 12)}:${b.reason}` };
  }
  if (g.planning) {
    g.problem = refused;
    g.say(`${g.o.name.toUpperCase()}_${refused.code} reason=${refused.reason}; nothing was started`);
    return 3;
  }
  return gateRefusal(refused, g);
}
// The bypass row of the register on the base commit of the candidate, with the uses the launch records already count for it.
function gateBypass(g, PG) {
  if (typeof g.o.packetBypass !== 'string' || !PG.BYPASS_ID.test(g.o.packetBypass)) return { ok: false, reason: 'bypass-id-invalid' };
  let base;
  try { base = (g.deps.launchPacket || confinement).contextBase(g.o.worktree, g.base, g.run); } catch { return { ok: false, reason: 'bypass-base-unknown' }; }
  let uses;
  try { uses = (g.deps.bypassUses || PG.bypassUses)(g.deps.pendingDir || require('../../.ai/bin/launch-record.cjs').PENDING_DIR, g.o.packetBypass); } catch (error) { return { ok: false, reason: error && PG.BYPASS_USE_REFUSAL.test(String(error.message)) ? error.message : 'bypass-uses-unreadable' }; }
  return PG.bypassFor({ worktree: g.o.worktree, base, id: g.o.packetBypass, run: g.run, nowMs: (g.deps.now || (() => new Date()))().getTime(), uses });
}
// A refused start of the gate: a launch record of the start that did not happen (exit 3, the code and its reason in the note), then the call file
// line and the one printed line of pinRefusal; a record that cannot be written is named in the call file and on stderr, the refusal stands.
function gateRefusal(problem, g) {
  let failed = '';
  try {
    const lr = require('../../.ai/bin/launch-record.cjs');
    const at = (g.deps.now || (() => new Date()))().toISOString();
    (g.deps.launchRecord || lr).writeLaunchRecord({ name: g.o.name, client: g.o.client, model: g.o.model, effort: g.o.effort, startedAt: at, endedAt: at,
      ...lr.wrapperFields(g.env, g.o.name, g.deps.continues), ...lr.recordPaths(g.o.worktree, g.o.promptFile), role: g.role, stage: g.stage, head: g.head, launchRole: g.launchRole,
      exitCode: 3, failureClass: 'UNKNOWN', verdict: 'NONE', note: `launch-not-started ${problem.code} reason=${problem.reason}` });
  } catch (e) { failed = recordFailedLine(e); }
  const code = pinRefusal(problem.code, problem.reason, g.o, g.io, g.say, g.callFile);
  if (failed) { try { g.io.appendFileSync(g.callFile, `${failed}\n`, 'utf8'); } catch { /* the refusal stands */ } (g.deps.error || console.error)(failed); }
  return code;
}

// The child proof of the version 2 path (tools/assign/assign-all-launch.cjs childCheck), loaded from its resolved path.
// A copy without the module has no version 2 path: a launch that carries its marks there is refused, never trusted.
const ASSIGN_ALL_LAUNCH_MODULE = path.join(__dirname, '..', '..', 'tools', 'assign', 'assign-all-launch.cjs');
function assignAllChild(launcher, own, env, deps) {
  if (fs.existsSync(ASSIGN_ALL_LAUNCH_MODULE)) return require(ASSIGN_ALL_LAUNCH_MODULE).childCheck(launcher, own, env, deps);
  return ['ASSIGN_ALL_ASSIGNMENT_ID', 'ASSIGN_ALL_ASSIGNMENT_DIGEST', 'ASSIGN_ALL_INTENT_DIR'].some(k => env[k] !== undefined)
    ? { status: 'deferred', diagnostic: 'module-absent', line: 'ASSIGN-DEFERRED reason=AA-CHILD effective=advise request=unknown' } : null;
}
function assignmentWithoutWrapper(argv, deps) {
  if (!argv.some((a, i) => a === '--assign=auto' || (a === '--assign' && argv[i + 1] === 'auto'))) return false;
  if ((deps.env || process.env).LAUNCH_WRAPPER_NAME) return false;
  (deps.say || console.log)('ASSIGN-DEFERRED reason=wrapper-required; nothing was started');
  return true;
}
function main(argv, deps = {}) {
  if (assignmentWithoutWrapper(argv, deps)) return 4;
  return require('./seat-failover.cjs').run(argv, deps, launchOnce, 'cert');
}

// Precert gate (rule gates): the command line of this launcher is the lowest launch layer of a cert-launch seat, so the gate
// sits here; a certifier seat started through another launcher under launch-wrapper --certifier passes this same step there
// (launch-wrapper.cjs precertWrapperStep, LAUNCH-RELIABILITY finding 4). A certifier seat (any --launch-role other than author and
// pre-review) starts only when the candidate head holds the precert facts (.ai/bin/lib/precert-facts.cjs); a refusal names
// each failed fact with its fix, writes exit=PRECERT_REFUSED into the call file and starts nothing (exit 3). The options
// --precert-base REF, --precert-prev SHA, --precert-journal PATH, --precert-override "REASON" and the repeatable
// --precert-override-fact CODE=REASON are read here and removed before the launch options are parsed. A dry run and a head that is not --expect-sha are left to the launch itself.
// An override does not lift a red author-check receipt of the head unless its reason names that state (receiptTextStep).
// The options are read by seat-failover splitPrecert, the reader the entry grammar of the route gate uses too.
// The prompt file of the launch (--prompt-file) is handed to the facts: P-CLEAN passes over it when it is an untracked file
// inside the worktree, and the receipt directory of the author check comes from ruleGates.precert.authorChecks of the
// launching repository.
// Both option forms (--key VALUE and --key=VALUE) are read, as the launch itself reads them (seat-failover normalize).
function optionOf(argv, key) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${key}`) return argv[i + 1];
    if (typeof argv[i] === 'string' && argv[i].startsWith(`--${key}=`)) return argv[i].slice(key.length + 3);
  }
  return undefined;
}
// R-L2-013.19: the launch states the result of the author check from the JSON of the receipt (ok, red files per group, class). That line is
// written first in the prompt of the certifier (deps.receiptLine, read by launchAttempt), so no task text can change the receipt state a
// certifier reads. The receipt is the newest one of the head, green or not (decidingReceipts); no receipt is stated as none and refuses nothing here
// (the precert gate and the farm evidence judge that). A red receipt is launched under --precert-override only when the reason names the red
// state in the closed form of receipt-text.cjs overrideNamesRed; a general reason never turns it into a launch. A task or prompt text that
// calls a red receipt green only warns: the guarantee is the line above, not the reading of the text.
function receiptTextStep({ worktree, head, name, authorChecks, files, runtime, override }, deps, io, say) {
  const text = require('../../.ai/bin/ops-tools/lib/receipt-text.cjs');
  let line = text.UNREADABLE; let red = null;
  try {
    const git = require('./cert-economy.cjs').gitOf(worktree, noHooksSpawn(deps.spawnSync || childProcess.spawnSync));
    const read = (deps.decidingReceipts || require('../../.ai/bin/lib/precert-facts.cjs').decidingReceipts)(authorChecks, head, git);
    // The receipt is green here only where the precert gate calls it green: it must name the tree that git holds for its head.
    const treeOf = r => { const t = git(['rev-parse', '--verify', `${r.head}^{tree}`]); return t.status === 0 ? String(t.stdout).trim() : null; };
    const rows = read.problem ? [] : read.deciding.map(row => ({ file: row.n, f: text.facts(row.r, treeOf(row.r)) }));
    red = rows.find(r => !r.f.ok) || null;
    line = rows.length ? text.sentence((red || rows[0]).f) : text.NONE;
  } catch { /* the line stays: unreadable */ }
  deps.receiptLine = text.stateLine(line);
  say(line);
  const callFile = path.join(runtime, `${name}-call.txt`);
  if (red && override !== undefined && !text.overrideNamesRed(override, head)) {
    const receipt = String(red.file).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
    try { confinement.assertContainedOutput(runtime, callFile, io, true); io.writeFileSync(callFile, `exit=PRECERT_REFUSED head=${head} facts=RECEIPT_RED_NOT_NAMED receipt=${receipt}\n`, 'utf8'); } catch { /* the refusal stands without its call file */ }
    say(`${name.toUpperCase()}_PRECERT_REFUSED facts=RECEIPT_RED_NOT_NAMED receipt=${receipt}; the receipt says: ${line}; the reason of --precert-override must name the red state as ${text.overrideWord(head)}; nothing was started`);
    return 3;
  }
  if (!red) return null;
  for (const file of files.filter(Boolean)) {
    let body;
    try { body = io.readFileSync(path.resolve(worktree, file), 'utf8'); } catch { continue; }
    const problem = text.textProblem(body, red.f);
    if (problem) { say(`${name.toUpperCase()}_RECEIPT_TEXT_WARN line=${problem.line} file=${path.basename(file)}; the text calls the receipt green and the line above is the receipt state: ${problem.sentence}`); break; }
  }
  return null;
}
// A seat whose newer decision blocks do not reach it: the named refusal line and the call file of the precert step, nothing started.
function undelivered({ name, head, runtime, detail, why }, io, say) {
  say(`${name.toUpperCase()}_PRECERT_REFUSED reason=DECISIONS_UNDELIVERED detail=${String(detail || 'refused').replace(/[\r\n\t]+/g, ' ')}; ${why}; nothing was started`);
  try { confinement.assertContainedOutput(runtime, path.join(runtime, `${name}-call.txt`), io, true); io.writeFileSync(path.join(runtime, `${name}-call.txt`), `exit=PRECERT_REFUSED head=${head} facts=DECISIONS_UNDELIVERED\n`, 'utf8'); } catch { /* the refusal stands without its call file */ }
  return 3;
}
// The author and pre-review roles have no precert step; the engines give them the newer blocks in their packet phase (launch-packet-phase.cjs
// plan). A launcher that starts such a seat by a command of its own (the launch wrapper of a child that is no kernel engine) cannot hand them
// on (dcl14k2 F1): a candidate the blocks would be given to, or one that lacks blocks it cannot be given, starts no author seat there; a
// pre-review seat is warned and goes on, as the gate warns it. -> null (go on) or the exit code of the refusal.
function undeliveredStep({ worktree, name, role, runtime }, deps) {
  const say = deps.say || (line => console.log(line));
  const io = deps.fs || fs;
  const spawn = noHooksSpawn(deps.spawnSync || childProcess.spawnSync);
  const head = String((spawn('git', ['-C', worktree, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8', windowsHide: true, env: repoPaths.closedGitEnv() }) || {}).stdout || '').trim();
  const PG = deps.packetGate || packetGate;
  let read;
  try { read = head ? PG.decisionsGiven({ worktree, commit: head, run: spawn, io }) : { ok: false, reason: 'head-unreadable' }; }
  catch (error) { read = { ok: false, reason: `decisions-read-failed ${String((error && error.message) || error).split(/\r?\n/)[0].slice(0, 160)}` }; }
  if (read.ok && !read.given.length) return null;
  const detail = read.ok ? `no-delivery-channel ${PG.decisionsNote(read.given)}` : read.reason;
  if (role === 'pre-review') { say(`${name.toUpperCase()}_DECISIONS_WARN detail=${String(detail || 'refused').replace(/[\r\n\t]+/g, ' ')}; this launcher cannot give the newer blocks to its seat; a pre-review launch goes on`); return null; }
  return undelivered({ name, head: head || 'unknown', runtime, detail, why: 'this launcher cannot give the newer blocks to its seat' }, io, say);
}
function precertStep(argv, p, deps) {
  if (argv.includes('--dry-run')) return null;
  const role = optionOf(argv, 'launch-role') || 'unknown';
  if (role === 'author' || role === 'pre-review') return null;
  const worktree = optionOf(argv, 'worktree'); const expect = optionOf(argv, 'expect-sha'); const name = optionOf(argv, 'name');
  if (!worktree || !expect || !name || !confinement.SAFE_SEGMENT.test(name)) return null;
  const spawn = noHooksSpawn(deps.spawnSync || childProcess.spawnSync);
  const exact = exactHead.check(expect, args => spawn('git', ['-C', worktree, ...args], { encoding: 'utf8', windowsHide: true, env: repoPaths.closedGitEnv() }));
  if (!exact.ok) return null;
  const head = exact.head;
  const say = deps.say || (line => console.log(line));
  const runtime = deps.runtimeDir || DEFAULT_RUNTIME;
  const kernel = deps.kernelRoot || path.resolve(__dirname, '..', '..');
  // A previous launch with this name and leftover seat journals is not a fresh
  // seat. Refuse before runGate (and before an override can bypass its facts).
  const io = deps.fs || fs;
  const oldSeat = path.join(runtime, `${name}.terminal.json`);
  if (io.existsSync(oldSeat)) {
    const status = spawn('git', ['-C', worktree, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], { encoding: 'utf8', windowsHide: true, env: repoPaths.closedGitEnv() });
    const journals = (status.stdout || '').split('\0').filter(l => l.startsWith('?? .ai/worklog/')).map(l => l.slice(3));
    if (status.status !== 0 || journals.length) {
      say(`${name.toUpperCase()}_PRECERT_REFUSED reason=SEAT_JOURNALS_REUSED journals=${journals.join(',') || 'unreadable'}; use a fresh seat name and worktree; nothing was started`);
      return 3;
    }
  }
  const gates = require('../../.ai/bin/lib/rule-gates.cjs');
  const facts = deps.precertFacts || require('../../.ai/bin/lib/precert-facts.cjs').precertFacts;
  const cfg = gates.config(kernel);
  const derived = cfg.precert && Object.hasOwn(cfg.precert, 'derived') ? cfg.precert.derived : undefined;
  const authorChecks = cfg.precert && Object.hasOwn(cfg.precert, 'authorChecks') ? cfg.precert.authorChecks : undefined; const farmReceipts = cfg.precert && Object.hasOwn(cfg.precert, 'farmReceipts') ? cfg.precert.farmReceipts : undefined;
  const promptFile = optionOf(argv, 'prompt-file');
  const taskFile = optionOf(argv, 'task-file');
  const textRefused = receiptTextStep({ worktree, head, name, authorChecks, files: [taskFile, promptFile], runtime, override: p.override }, deps, io, say);
  if (textRefused !== null) return textRefused;
  let snapshot = null; let judged = false; let farmSeen = null; let gateFacts = null;
  const r = gates.runGate({ gate: 'precert', root: kernel, runtime, subject: { name, head }, override: p.override, overrides: p.overrideFacts,
    evaluate: () => {
      const list = gateFacts = facts(worktree, { base: p.base, prev: p.prev, journal: p.journal, derived, promptFile, taskFile, authorChecks, candidateHead: head, onDecisions: s => { snapshot = s; }, decisionsChannel: deps.decisionsChannel, farmReceipts, farmSeen: seen => { farmSeen = seen; } });
      judged = Array.isArray(list) && list.some(f => f && f.code === 'P-DECISIONS' && f.ok === true);
      return list;
    } });
  for (const line of r.lines) say(line);
  if (r.ok) {
    // A reader of a candidate only behind the line (P-DECISIONS passed by decisionsGiven) is given the missing blocks: the launch writes them
    // into the worktree runtime and points the instruction to them (launch-packet-phase.cjs publish), whether the packet gate is on or off.
    // The blocks are the snapshot the fact judged (onDecisions), so no second read can lose them. A fact that passed without handing its
    // snapshot is read once more, and when that read does not give the blocks the launch is refused: no seat works without what its fact accepted.
    let given = snapshot;
    if (given === null) {
      try { given = (deps.packetGate || packetGate).decisionsGiven({ worktree, commit: head, run: spawn, io }); }
      catch (error) { given = { ok: false, reason: `decisions-read-failed ${String((error && error.message) || error).split(/\r?\n/)[0].slice(0, 160)}` }; }
    }
    if (given.ok && given.given.length) deps.decisionsGiven = { commit: head, ...given };
    // a caller that starts its seat by a command of its own has no way to hand the blocks on (deps.decisionsChannel false): a fact that passed by giving them is undelivered there
    if (judged && given.ok && given.given.length && deps.decisionsChannel === false) given = { ok: false, reason: `no-delivery-channel ${(deps.packetGate || packetGate).decisionsNote(given.given)}` };
    if (judged && !given.ok) return undelivered({ name, head, runtime, detail: given.reason, why: 'P-DECISIONS passed but its blocks do not reach the seat' }, io, say);
    // P13 (INJECTION-DEFENSE R2, anti-G11): the digest of the receipt the gate just accepted is pinned for the start of the launch (deps.receiptPin; launchAttempt reads the receipt
    // again). A dispatcher that saw the receipt earlier passes its digest as --expect-receipt-digest: another digest refuses here, before anything starts. A P-AUTHOR-RECEIPT the gate accepted whose receipt (local or farm) cannot be pinned refuses too.
    const wanted = optionOf(argv, 'expect-receipt-digest');
    const digest = authorChecks === undefined ? { ok: false, reason: 'RECEIPT_UNAVAILABLE', problem: 'ruleGates.precert.authorChecks is not configured in the launching repository' } : receiptDigest({ worktree, head, authorChecks, farmReceipts, base: farmSeen ? farmSeen.base : p.base, accepted: farmSeen ? farmSeen.answer : undefined }, deps);
    const callPath = path.join(runtime, `${name}-call.txt`);
    if (wanted !== undefined) {
      const hex = shaHex(wanted);
      if (!hex) return pinRefusal('RECEIPT_PIN_REFUSED', 'RECEIPT_PIN_FORMAT', { name }, io, say, callPath);
      if (!digest.ok || digest.hex !== hex) return pinRefusal('RECEIPT_PIN_REFUSED', digest.ok ? 'RECEIPT_HASH_CHANGED' : digest.reason, { name }, io, say, callPath, pinCause({ hex }, digest));
    }
    if (!digest.ok && Array.isArray(gateFacts) && gateFacts.some(f => f && f.code === 'P-AUTHOR-RECEIPT' && f.ok === true)) return pinRefusal('RECEIPT_PIN_REFUSED', digest.reason, { name }, io, say, callPath, digest.problem); if (digest.ok) deps.receiptPin = { hex: digest.hex, head: digest.head, fullHead: head, authorChecks, ...(digest.farm && digest.plan ? { plan: digest.plan } : {}), ...(digest.farm ? { farm: true, farmReceipts, base: digest.base, records: digest.records } : {}) };
    return null;
  }
  const callFile = path.join(runtime, `${name}-call.txt`); const open = (r.open || r.refused).map(f => f.code).join(',');
  try { confinement.assertContainedOutput(runtime, callFile, io, true); io.writeFileSync(callFile, `exit=PRECERT_REFUSED head=${head} facts=${open}\n`, 'utf8'); } catch { /* the refusal stands without its call file */ }
  say(`${name.toUpperCase()}_PRECERT_REFUSED facts=${open}; nothing was started`);
  return 3;
}
// Launch preflight (launch-preflight.cjs), before any seat or gate: the written reason of an override has its length (a batch refuses before its
// first entry starts, never half way), and a certifier of a family that authored a round of the package is refused by the family's name. The
// package is the stream (--packet-stream, else the branch of the worktree, else the one candidate row that holds a detached head). The
// length of an override reason is checked first, on every launch including a dry run (a short reason is a mistake of the input, and nothing
// starts either way). The lineage is left out for a dry run, an author or pre-review launch and a launch whose package cannot be named,
// which the launch itself handles; a fault of the preflight is a warning line, never a refusal.
function preflightStep(argv, p, deps) {
  const say = deps.say || (line => console.log(line));
  const pre = require('../../.ai/bin/ops-tools/launch-preflight.cjs');
  const bad = require('../../.ai/bin/lib/rule-gates.cjs').overrideProblem(p.override);
  if (bad) { say(`LAUNCH-PREFLIGHT REFUSED ${bad}: the --precert-override reason must be at least 12 visible characters on one line; nothing was started`); return 2; }
  const role = optionOf(argv, 'launch-role') || 'unknown';
  const worktree = optionOf(argv, 'worktree');
  if (argv.includes('--dry-run') || role === 'author' || role === 'pre-review' || !worktree) return null;
  try {
    const who = require('./seat-failover.cjs').identity(argv);
    if (who.problem || !who.client) return null;
    const spawn = noHooksSpawn(deps.spawnSync || childProcess.spawnSync);
    const git = args => String((spawn('git', ['-C', worktree, ...args], { encoding: 'utf8', windowsHide: true, env: repoPaths.closedGitEnv() }) || {}).stdout || '').trim();
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const named = branch && branch !== 'HEAD' ? branch : undefined;
    let stream = optionOf(argv, 'packet-stream') || named || null;
    // The candidate rows that hold the branch or the head name the package too: its report is written under the stream of the row.
    let names = [];
    try {
      const text = (deps.fs || fs).readFileSync(path.join(deps.runtimeDir || DEFAULT_RUNTIME, 'CANDIDATES.md'), 'utf8');
      const head = git(['rev-parse', 'HEAD']);
      names = pre.registryStreams(text, { branch: named, head });
      if (!stream) stream = pre.streamFromRegistry(text, head).stream;
    } catch { names = []; }
    if (!stream && !names.length) return null;
    const problem = pre.lineageProblem(who, pre.authorLineage(worktree, { stream, branch: named, names, runtimeDir: deps.runtimeDir || DEFAULT_RUNTIME }));
    if (!problem) return null;
    say(`LAUNCH-PREFLIGHT REFUSED ${problem.code} family=${problem.family}: ${problem.detail}; nothing was started`);
    return 3;
  } catch (error) { say(`LAUNCH-PREFLIGHT WARN the lineage check did not run (${String((error && error.message) || error).slice(0, 80)})`); return null; }
}
function cli(argv, deps = {}) {
  const split = splitPrecert(argv);
  if (split.problem) { (deps.error || console.error)(`PRECERT REFUSED reason=${split.problem}; nothing was started`); return 2; }
  deps = { ...deps, launchTimer: phases.stepTimer({ say: deps.say || console.log }) }; // the precert step hands the pinned receipt to the launch through this copy (deps.receiptPin), never through the caller's object
  const early = preflightStep(split.rest, split.opts, deps);
  if (early !== null) return early;
  deps.launchTimer.mark('lineage');
  const refused = precertStep(split.rest, split.opts, deps);
  if (refused !== null) return refused;
  deps.launchTimer.mark('precert');
  let release;
  if (deps.receiptPin?.farm && !split.rest.includes('--dry-run')) {
    try { release = registerFarmPin(deps.receiptPin); } catch (e) {
      (deps.say || console.log)(`RECEIPT_PIN_REFUSED reason=${e.message === 'FARM-RECEIPT-BUSY' ? e.message : 'FARM-RECEIPT-PIN-UNAVAILABLE'}`);
      return 3;
    }
  }
  // launchAttempt rereads the digest inside the pin before starting the seat.
  try { return (deps.launch || main)(split.rest, deps); } finally { if (release) release(); }
}

function registerFarmPin(pin) {
  const farm = require('../../.ai/bin/lib/farm-author-receipt.cjs');
  const config = farm.configOf(pin.farmReceipts);
  if (config.problem) throw Error('FARM-RECEIPT-PIN-UNAVAILABLE');
  return farm.pinReceipt(config.root, pin.head);
}

// Non-kernel launchers enter through launch-wrapper and need the same
// recheck inside the farm pin that launchAttempt performs for its own seats.
function pinFarmReceipt(worktree, pin, deps = {}) {
  const release = registerFarmPin(pin);
  try {
    const again = receiptDigest({ worktree, head: pin.fullHead, authorChecks: pin.authorChecks, farmReceipts: pin.farmReceipts, base: pin.base }, deps);
    if (!again.ok || again.hex !== pin.hex) {
      const code = again.ok ? 'RECEIPT_HASH_CHANGED' : again.reason;
      throw Object.assign(Error(`${code}: ${causeText(pinCause(pin, again))}`), { code });
    }
    return release;
  } catch (e) { release(); throw e; }
}

// A certifier launch whose report ends PARTIAL (an audit item that could block is still open) gets exactly one continuation: a new
// launch named NAME-c1 on the same candidate (or a descendant that adds only reports and journals) whose packet starts from the draft
// and its open items. The continuation belongs to the launch it continues: its rows carry the identity of that launch (continues).
// The continuation itself never continues; any other outcome returns as it was. The candidate is the full head the
// first launch resolved from --expect-sha and reviewed (outcome.head), never the pinned argument: a reader pinned by a prefix got no continuation.
function launchOnce(argv, deps = {}) {
  if (assignmentWithoutWrapper(argv, deps)) return 4;
  const outcome = {};
  const code = launchAttempt(argv, deps, null, outcome);
  if (!outcome.partial) return code;
  const say = deps.say || (line => console.log(line));
  const o = options(argv);
  const economy = deps.certEconomy || require('./cert-economy.cjs');
  const git = economy.gitOf(o.worktree, noHooksSpawn(deps.spawnSync || childProcess.spawnSync));
  const next = economy.continuationHead(git, outcome.head);
  if (!next.ok) { say(`CONTINUATION REFUSED reason=${next.reason}; the PARTIAL report stands`); return code; }
  const swap = (list, key, val) => { const i = list.indexOf(`--${key}`); const out = [...list]; if (i < 0) return null; out[i + 1] = val; return out; };
  const name = `${o.name}-c1`;
  const nextArgv = swap(argv, 'name', name) && swap(swap(argv, 'name', name), 'expect-sha', next.head);
  if (!confinement.SAFE_SEGMENT.test(name) || !nextArgv) { say('CONTINUATION REFUSED reason=options; the PARTIAL report stands'); return code; }
  say(`CONTINUATION name=${name} head=${next.head} open=${economy.packetOpenCount(outcome.partial.open)}`);
  return launchAttempt(nextArgv, { ...deps, continues: o.name }, outcome.partial, {});
}

function launchAttempt(argv, deps = {}, continuation = null, outcome = {}) {
  const o = options(argv);
  const fixer = o.launchRole === 'author' && o.packetRole === 'fixer';
  // mcode (owner directive): a reader seat needs the owner's login plan (docs/ops/client-home.json) and the outside guard (mcode-route.cjs guardPlan);
  // an author role, a plan that does not hold, a worktree path cmd.exe would re-read or a guarded checkout whose state cannot be read is refused by name, and nothing starts
  if (o.client === 'mcode') {
    const mcodeRoute = require('../../.ai/bin/lib/mcode-route.cjs');
    const envNow = deps.env || process.env;
    const login = deps.mcodeLogin ? deps.mcodeLogin(envNow) : require('./lib/client-data.cjs').ownerLogin('mcode', { env: envNow });
    const guard = mcodeRoute.guardPlan({ worktree: o.worktree, mainRoot: (deps.mainRoot || repoPaths.mainRoot)(o.worktree, envNow), env: envNow });
    // the shared work folder of the guarded checkouts is left out except for the records that decide whether this reading counts
    const own = mcodeRoute.ownRecords({ names: [o.name, deps.continues], stream: o.packetStream || envNow.LAUNCH_WRAPPER_STREAM, branch: o.branch });
    const why = mcodeRoute.refusal(o.launchRole, { login, guard, worktree: o.worktree }) || mcodeRoute.guardUnreadable(mcodeRoute.guardSnapshot(guard.roots, mcodeGitOf(deps.spawnSync || childProcess.spawnSync), undefined, undefined, undefined, own));
    o.mcodeSeat = { login, guard, own };
    if (why) { (deps.error || console.error)(`MCODE REFUSED reason=${why}; nothing was started`); return 3; }
  }
  o.seatFallback = deps.seatFallback === true;
  if (typeof deps.receiptLine === 'string' && o.launchRole !== 'author' && o.launchRole !== 'pre-review') o.receiptState = deps.receiptLine;
  // the newer decision blocks a precert step judged go to the seat of every role; the packet phase adds what its own reading gives
  if (deps.decisionsGiven) o.decisionsGiven = deps.decisionsGiven;
  const io = deps.fs || fs;
  const spawnSync = deps.spawnSync || childProcess.spawnSync;
  const gitSpawn = noHooksSpawn(spawnSync); // P12(a): the launcher's own git calls; the client is started by spawnSync itself
  const runtime = deps.runtimeDir || DEFAULT_RUNTIME;
  const say = deps.say || (line => console.log(line));
  // The read-only phase of the launch (.ai/bin/lib/launch-phases.cjs): one ordered list of checks, each ONE function for a dry run and a real launch. A check prints
  // nothing while the list runs and writes nothing. Every independent refusal is reported, a check that needs a refused one is skipped with that reason and is no pass,
  // and the line a refusal leaves in the call file is carried by the refusal and written by the real launch only.
  const env = deps.env || process.env;
  // With the wrapper's marks the intent record decides the route, consumed once; a recovery attempt of the same intent
  // is refused, never a fallback (assignAllChild). It consumes the intent, so it is no phase: it runs once, after the usage
  // fields are present and before the list.
  if (o.client && o.model && o.worktree && o.name && o.promptFile && o.expect) {
    const assignProof = assignAllChild('cert-launch', { client: o.client, model: o.model,
      effort: value(argv, 'effort') ?? null, worktree: o.worktree, taskFile: o.taskFile || o.promptFile }, env, deps.assignAllChild);
    if (assignProof && assignProof.status !== 'verified') { say(`${assignProof.line} diagnostic=${assignProof.diagnostic}; nothing was started`); return 4; }
  }
  const callFile = path.join(runtime, `${o.name}-call.txt`);
  const packetPhase = deps.packetPhase || require('./lib/launch-packet-phase.cjs');
  let packetState = null; let economy = null;
  let opencodePlan = null; let kc = null; let exact = null; let eff = null;
  // qwen: git is the absolute path the resolver found (never a bare name, never the worktree), with the child environment that does not search the current directory
  const git = (args, options = {}) => gitSpawn(o.client === 'qwen' ? o.qwen.git : 'git', args, { cwd: o.worktree, encoding: 'utf8', ...options, env: repoPaths.closedGitEnv(o.client === 'qwen' ? o.qwen.toolEnv : process.env) });
  const findingToTest = require('../../.ai/bin/lib/finding-to-test.cjs');
  // kimi: only the subscription route may start, and it is fixed BY CONSTRUCTION (PROTO-DEC-0211 item 1, PROTO-DEC-0212): the client is started on a private config
  // generated by the launcher from a fixed template (kimi-route.cjs), never on the user's own config, which is not read. Here only the checks that have no side effect run: a
  // moonshot-ai or malformed alias and a missing subscription login are refused BEFORE anything starts (exit 2); the private directory is made just before the start.
  const kimiRoute = o.client === 'kimi' ? (deps.kimiRoute || require('./kimi-route.cjs')) : null;
  const refuseKimi = (route, error = deps.error || console.error) => { const text = require('./kimi-route.cjs').safeText; error(`KIMI REFUSED reason=${text(route.reason, 80)}: ${text(route.detail || 'the route is not the Kimi Code subscription', 400)}; nothing was started`); return 2; };
  const checks = [
    phases.step('argv', 'USAGE', [], (say, error) => {
      if (!o.client || !o.model || !o.worktree || !o.name || !o.promptFile || !o.expect) { error('usage: --client --model --worktree --name --prompt-file --expect-sha'); return 2; }
    }),
    phases.step('name', 'NAME_UNSAFE', ['argv'], (say, error) => {
      if (!confinement.SAFE_SEGMENT.test(o.name)) { error('name must be one safe path segment'); return 2; }
    }),
    // Launch record extension: the role of this launch for the record (author | certifier | pre-review), checked before anything starts
    phases.step('role', 'LAUNCH_ROLE_INVALID', ['argv'], (say, error) => {
      if (!LAUNCH_ROLES.includes(o.launchRole)) { error(`--launch-role must be one of ${LAUNCH_ROLES.join(', ')}; nothing was started`); return 2; }
    }),
    // P2a and P3 (INJECTION-DEFENSE R2): the pins are checked for their form before anything starts (exit 2); a pinned report path is one file of docs/reviews
    // and, when the substring is also given, holds it; a pinned task digest is one sha256 value.
    phases.step('certifier-options', 'CERTIFIER_OPTION_REFUSED', [], (say, error) => {
      if (fixer && argv.some(a => /^--expect-(?:report-path|receipt-digest)(?:=|$)/.test(a))) {
        error('--expect-report-path and --expect-receipt-digest are certifier options; nothing was started'); return 2;
      }
    }),
    phases.step('report-pin-form', 'REPORT_PIN_INVALID', ['argv'], (say, error) => {
      if (argv.includes('--expect-report') && !reportPart(o.expectReport)) {
        error('--expect-report must be a part of a report file name (a letter or digit, then letters, digits, dot, underscore or hyphen; never a word for no report such as none); a launch without a report takes no --expect-report; nothing was started');
        return 2;
      }
      if (o.expectReportPath) {
        o.reportPinName = reportPinName(o.expectReportPath);
        if (!o.reportPinName) { error('--expect-report-path must be docs/reviews/<name>.md (one file name, forward slashes); nothing was started'); return 2; }
        if (o.expectReport && !o.reportPinName.includes(o.expectReport)) { error('--expect-report-path must name a file that holds the --expect-report substring; nothing was started'); return 2; }
        if (!o.expectReport) o.expectReport = o.reportPinName.replace(/\.md$/, '');
      }
    }),
    phases.step('task-pin-form', 'TASK_PIN_INVALID', ['argv'], (say, error) => {
      if (o.expectTaskSha256) {
        o.taskPinHex = shaHex(o.expectTaskSha256);
        if (!o.taskPinHex) { error('--expect-task-digest must be one sha256 value (64 hex characters); nothing was started'); return 2; }
      }
    }),
    phases.step('opencode-inputs', 'OPENCODE_INPUTS_REFUSED', ['name'], say => {
      if (o.opencodeInputs) {
        try { opencodePlan = require('./opencode-cert.cjs').preflight(o, io, deps); }
        catch { say('OPENCODE_INPUTS_REFUSED invalid or unavailable declared inputs; nothing was started'); return 2; }
      }
    }),
    // PROTO-DEC-0252 item 2: a chained certifier seat needs the kernel MCP servers; a client without a per-run MCP switch cannot carry them
    phases.step('chain', 'CHAIN_REFUSED', ['argv'], (say, error) => {
      if (o.chain && !seatMcp.CHAIN_MCP_CLIENTS.includes(o.client)) { error(`--chain requires a route with a per-run MCP switch (${seatMcp.CHAIN_MCP_CLIENTS.join(', ')}); nothing was started`); return 2; }
    }),
    phases.step('vibe-model', 'VIBE_MODEL_UNKNOWN', ['argv'], (say, error) => {
      o.vibeModels = deps.vibeModels;
      if (o.client === 'vibe' && !servedModelTool.vibeAlias(o.model, o.vibeModels).known) {
        const known = [...new Set([...(o.vibeModels || []), ...servedModelTool.VIBE_MODELS].map(m => m.alias))].join(', ');
        error(`unknown vibe model "${o.model}": vibe would silently serve its default model. Use one of the aliases (${known}) or a known name; nothing was started`);
        return 2;
      }
    }),
    // a kilo seat starts only with its wakeup tool off (kiloSeatConfig); a caller config that cannot be merged refuses here, before anything starts
    phases.step('kilo', 'KILO_REFUSED', ['role'], (say, error) => {
      if (o.client === 'kilo') {
        if (o.model.startsWith('external/')) {
          o.externalRoutes = deps.externalRoutes;
          const checked = require('./lib/external-provider.cjs').readRoute({ routeId: o.model.slice('external/'.length), role: o.launchRole, env: deps.env || process.env, table: o.externalRoutes });
          if (!checked.ok) { say(`EXTERNAL REFUSED reason=${checked.reason}; nothing was started`); return 2; }
        }
        if (!o.model.startsWith('external/')) {
          const kiloConfig = kiloSeatConfig(deps.env || process.env);
          if (!kiloConfig.ok) { error(`KILO REFUSED reason=${kiloConfig.reason}; the wakeup tool cannot be turned off; nothing was started`); return 2; }
        }
      }
    }),
    // The registry snapshot of the launch (registry-snapshot.cjs): the registry of the host of the launched worktree, read ONCE here, for a dry run and a real launch
    // alike, and handed to every reader of the launch (the effort, the invocation, the command timeout). No registry of the kernel checkout, of the working
    // directory or of a sample stands in for it; a caller that hands in its own registry object is its own source.
    phases.step('registry', 'REGISTRY_UNAVAILABLE', ['argv'], say => {
      try {
        o.registry = deps.registry || registrySnapshot.take(o.worktree, validateRegistry);
        require('../../.ai/bin/lib/client-registry.cjs').requireClient(o.registry, o.client, o.worktree);
      } catch (error) { say(`EFFORT REFUSED reason=registry unavailable (${error.message}); nothing was started`); return 2; }
    }),
    // qwen: the context of the route (the resolved client, git and reg, the prompt, the key source) is made here, before the head is read through o.qwen.git
    phases.step('qwen', 'QWEN_REFUSED', ['name'], say => {
      if (o.client === 'qwen') {
        const pf = require('./qwen-client.cjs').preflight(o, deps, { env: deps.env || process.env, runtime });
        if (!pf.ok) { say(`QWEN REFUSED reason=${pf.reason}; nothing was started`); return 2; }
        for (const w of pf.warnings || []) say(w);
      }
    }),
    phases.step('kilo-options', 'KILO_OPTION_REFUSED', ['argv'], (say, error) => { const kiloRefused = kiloOptionRefusal(o, env, say, error); if (kiloRefused) return kiloRefused; }),
    // codex approval switch (AUTO-APPROVE): an invalid value, or the bypass in a main checkout, starts nothing (a dry run refuses the same way)
    phases.step('approval', 'APPROVAL_REFUSED', ['argv'], say => {
      if (o.client === 'codex') {
        const approval = codexSeatApproval(env);
        if (approval.invalid) { say(`APPROVAL REFUSED reason=${CODEX_APPROVAL_ENV} must be review or bypass; nothing was started`); return 2; }
        if (approval.mode === 'bypass' && isMainCheckout(path.resolve(o.worktree), io)) { say('APPROVAL REFUSED reason=the codex bypass runs only in a linked worktree, not in a main checkout; nothing was started'); return 2; }
      }
    }),
    // kimi: the client is resolved ONCE to an absolute path before any key or config read and before the private directory is made or anything is started;
    // a failure refuses the launch with its fixed reason, and the dry run takes the same resolution path, so an unresolvable client stops it too.
    phases.step('kimi-client', 'KIMI_REFUSED', ['argv'], (say, error) => {
      kc = kimiRoute ? (kimiRoute.resolveLaunch || require('./kimi-route.cjs').resolveLaunch)({ env, platform: deps.platform, worktree: o.worktree, tmpRoot: deps.tmpRoot, osHome: deps.kimiOsHome }) : null;
      if (kc && !kc.ok) return refuseKimi(kc, error);
    }),
    phases.step('kimi-route', 'KIMI_REFUSED', ['kimi-client', 'registry'], (say, error) => {
      if (kimiRoute) {
        let route;
        try { route = kimiRoute.check({ model: launchModel(o.registry.clients.kimi, o.model), env, fs: io, osHome: deps.kimiOsHome }); } catch (fault) { route = { ok: false, reason: 'private-home-unavailable', detail: `the route check failed (${(fault && fault.code) || 'error'})` }; }
        if (!route.ok) return refuseKimi(route, error);
      }
    }),
    // the place of the call file (and of the transcript of a dahl seat) inside the launch runtime: the runtime directory is there already, so nothing is made here
    phases.step('output', 'OUTPUT_UNSAFE', ['name'], (say, error) => {
      try {
        confinement.assertContainedOutput(runtime, callFile, io, false);
        if (o.client === 'dahl') confinement.assertContainedOutput(runtime, path.join(runtime, `${o.name}-transcript.txt`), io, false);
      } catch (fault) { error(`refusing unsafe launcher output: ${fault.message}`); return 2; }
    }),
    // The expected commit is a prefix of the full head (exact-head.cjs). From here on the head is the full commit id in the call
    // file, the terminal, the record and the report, whatever length the caller pinned.
    phases.step('head', 'PREFLIGHT_FAIL', ['name', 'qwen'], say => {
      exact = exactHead.check(o.expect, git);
      let branch = '';
      if (fixer) {
        try {
          const named = git(['rev-parse', '--abbrev-ref', 'HEAD']);
          if (named.status === 0) branch = String(named.stdout || '').trim();
        } catch { /* an unreadable branch cannot match */ }
      }
      const branchOff = fixer && Boolean(o.branch) && branch !== o.branch;
      if (!exact.ok || branchOff) {
        const why = [exact.ok ? '' : exactHead.refusalText(exact, o.expect), branchOff ? `BRANCH_MISMATCH branch=${branch} expected=${o.branch}` : ''].filter(Boolean).join('; ');
        say(`${seatMarker(o.name, o.launchRole)}_DONE PREFLIGHT_FAIL ${why}`);
        return { exit: 2, code: exact.ok ? 'BRANCH_MISMATCH' : exact.code, call: `exit=PREFLIGHT_FAIL ${why}` };
      }
      if (o.launchRole !== 'author' && o.expectReport) {
        const marker = git(['ls-tree', '-z', 'HEAD', '--', findingToTest.EXPERIENCE], {
          cwd: path.resolve(__dirname, '../..'), windowsHide: true, timeout: 30000,
        });
        if (marker.error || marker.status !== 0) {
          say('FINDING-TO-TEST REFUSED restore access to the launcher checkout and retry; nothing was started');
          return 3;
        }
        o.findingToTestActive = findingToTest.active(marker.stdout);
      }
    }),
    phases.step('packet-options', 'PACKET_OPTIONS_INVALID', ['argv'], (say, error) => {
      if (Boolean(o.packetRole) !== Boolean(o.packetStage)) { error('--packet-role and --packet-stage must be given together'); return 2; }
    }),
    // P3 and P13 (INJECTION-DEFENSE R2): the intake pins are checked before anything is created or started. The task file digest is always taken (recorded; a pin refuses a
    // different digest). A certifier launch that passed the precert step carries the digest of the receipt it rested on (deps.receiptPin, cli()); the receipt is read again here
    // and a different digest refuses: a receipt swapped between the gate and the start is not the one the gate accepted.
    phases.step('task-pin', 'TASK_PIN_REFUSED', ['name', 'task-pin-form'], say => {
      const taskPin = taskPinGate(o, io);
      if (!taskPin.ok) return pinLine('TASK_PIN_REFUSED', taskPin.reason, o, say);
      o.taskSha256 = taskPin.hex;
    }),
    phases.step('receipt-pin', 'RECEIPT_PIN_REFUSED', ['name', 'head'], say => {
      if (deps.receiptPin) {
        const again = receiptDigest({ worktree: o.worktree, head: deps.receiptPin.fullHead, authorChecks: deps.receiptPin.authorChecks, farmReceipts: deps.receiptPin.farmReceipts, base: deps.receiptPin.base }, deps);
        if (!again.ok || again.hex !== deps.receiptPin.hex) return pinLine('RECEIPT_PIN_REFUSED', again.ok ? 'RECEIPT_HASH_CHANGED' : again.reason, o, say, pinCause(deps.receiptPin, again));
        o.receiptSha256 = again.hex; o.receiptHead = again.head;
      }
    }),
    // the effort of the route by the registry row of the client (P-L3-005 R-L3-005.7)
    phases.step('effort', 'EFFORT_REFUSED', ['registry'], say => {
      eff = effortFor(o, o.registry);
      if (!eff.ok) { say(`EFFORT REFUSED reason=${eff.error} (P-L3-005 R-L3-005.7); nothing was started`); return 2; }
      o.effortArgs = eff.args;
    }),
    phases.step('packet', 'PACKET_REFUSED', ['head', 'packet-options', 'task-pin', 'role'], say => {
      try {
        packetState = packetPhase.plan({ o, head: exact.head, launchRole: o.launchRole, runtime, io, env: deps.env || process.env, deps, run: gitSpawn, say, gateStop: gateStop });
        if (packetState.exit) return { exit: packetState.exit, code: packetState.g?.problem?.code || 'PACKET_REFUSED' };
      } catch (error) {
        if (isPacketSecretRefusal(error)) return pinLine('PACKET_SECRET_REFUSED', `credential-shaped-packet kind=${error.kind}`, o, say);
        say(`PACKET REFUSED reason=${error.message}; nothing was started`); return 3;
      }
    }),
    phases.step('certifier-budget', 'CERT_ECONOMY_REFUSED', ['head', 'role', 'registry', 'task-pin'], say => {
      if (o.launchRole === 'certifier') {
        const tool = deps.certEconomy || require('./cert-economy.cjs');
        try {
          const plan = tool.planFor({ worktree: o.worktree, head: exact.head, client: o.client, kernelRoot: deps.kernelRoot || path.resolve(__dirname, '..', '..'), base: o.economyBase, continuation, receiptPin: deps.receiptPin }, { ...(deps.certEconomyDeps || {}), fs: io, spawnSync: gitSpawn });
          const rel = `.ai/runtime/launch-prompts/${o.name}-economy-${Date.now().toString(36)}.md`;
          const text = economyPacketText(tool, plan) + certReportTemplate({ ...o, expect: exact.head });
          packetPhase.checkText(text);
          confinement.assertContainedOutput(o.worktree, path.join(o.worktree, ...rel.split('/')), io, false, true);
          economy = { tool, plan, rel, text };
        } catch (error) { if (isPacketSecretRefusal(error)) return pinLine('PACKET_SECRET_REFUSED', `credential-shaped-packet kind=${error.kind}`, o, say); say(`CERT-ECONOMY REFUSED reason=${String((error && error.message) || error).replace(/[\r\n]+/g, ' ').slice(0, 160)}; nothing was started`); return 3; }
        o.turnLimit = economy.plan.turns.limit || undefined;
        o.economyPointer = `CERTIFIER BUDGET AND SCOPE: read ${economy.rel} first (budget, progress table, required runs, heavy gate); it overrides any instruction to run the full protocol suite.`;
        const p = economy.plan;
        const line = `CERT-ECONOMY turns=${p.budget.turns} tokens=${p.budget.tokens} class=${p.budget.riskClass} limit=${p.turns.limit === null ? 'packet-rule' : `${p.turns.flag}=${p.turns.limit}`} scope=${p.scope.mode} fallbacks=${p.scope.fallbacks.map(f => f.code).join(',') || 'none'} runs=${p.scope.runs.join(',')}${continuation ? ' continuation=yes' : ''}`;
        economy.line = line;
        say(line);
      }
    }),
  ];
  const pre = phases.run(checks, o);
  deps.launchTimer?.mark('checks');
  phases.report(pre, { say, error: deps.error || console.error, dryRun: o.dryRun, label: 'cert-launch', later: LATER_STEPS });
  if (!pre.ok) {
    if (!o.dryRun && packetState?.g?.problem) {
      const g = packetState.g; g.planning = false;
      gateRefusal(g.problem, { ...g, say: () => {} });
    }
    // the real launch leaves the lines of its refusals in the call file; the place of that file is checked again there, so an unsafe one gets nothing
    const lines = phases.callLines(pre);
    if (!o.dryRun && lines.length) {
      try { confinement.assertContainedOutput(runtime, callFile, io, true); io.writeFileSync(callFile, `${lines.join('\n')}\n`, 'utf8'); } catch { /* the refusal stands without its call file */ }
    }
    return pre.exit;
  }
  if (o.dryRun) { say(`DRY-RUN cert-launch client=${o.client} name=${o.name}`); return 0; }
  const done = `${seatMarker(o.name, o.launchRole)}_DONE`;
  try {
    confinement.assertContainedOutput(runtime, callFile, io, true);
    if (o.client === 'dahl') {
      o.transcriptFile = path.join(runtime, `${o.name}-transcript.txt`);
      confinement.assertContainedOutput(runtime, o.transcriptFile, io, true);
    }
  } catch (error) {
    (deps.error || console.error)(`refusing unsafe launcher output: ${error.message}`);
    return 2;
  }
  const head = exact.head;
  o.reportHead = head;
  outcome.head = head;
  observeInjection(o, deps, io, say, runtime);
  // Launch isolation (docs/ops/lib/work-root.cjs): the work root of this launcher's repository is enforced for every launched child; TEMP, TMP, TMPDIR
  // and the toolchain caches point inside a per-launch directory created FRESH for this launch (an inherited TEMP that carries the marker of an
  // earlier run is not accepted again) with every cache directory created fresh and exclusively inside it, marker-kept for retention. A refusal
  // starts nothing and names the reason and the recovery line.
  const workTool = deps.workRoot || require('./lib/work-root.cjs');
  const work = workTool.kernelWorkEnv({ repo: path.resolve(__dirname, '..', '..'), name: o.name, env, io, client: o.client });
  if (work.refusal) {
    if (work.tempDir) io.appendFileSync(callFile, `TEMP-DIR ${JSON.stringify(work.tempDir)}\n`, 'utf8');
    io.appendFileSync(callFile, `exit=WORKROOT_REFUSED reason=${work.refusal.reason} root=${work.refusal.root}\nrecovery: ${work.refusal.recovery}\n`, 'utf8');
    say(`WORKROOT REFUSED reason=${work.refusal.reason} root=${work.refusal.root}; ${work.refusal.recovery}; nothing was started`);
    return 3;
  }
  for (const note of work.notes || []) say(`SEAT-CACHE ${note}`);
  // The creator settles its own kernel directory on every return and exception.
  let tempDir = null;
  const settleLaunch = code => {
    if (tempDir) return tempDir;
    tempDir = require('./lib/work-root.cjs').finishLaunchTmp({ dir: work.dir, root: work.root.dir, name: o.name, lease: work.lease }, code !== 0, 'KERNEL_EXIT');
    // This precedes the terminal marker; its path is the exact directory created above.
    io.appendFileSync(callFile, `TEMP-DIR ${JSON.stringify(tempDir)}\n`, 'utf8');
    return tempDir;
  };
  try {
  const PG = packetState.PG, g = packetState.g, packet = packetState.packet, contextual = packetState.contextual;
  const gio = packetGuard(io, o, deps, say, runtime);
  try { packetPhase.publish(packetState, o, gio, say); }
  catch (error) {
    if (isPacketSecretRefusal(error)) return packetSecretRefusal(error, o, io, say, callFile);
    say('PACKET REFUSED reason=packet-publication-failed; nothing was started'); return 3;
  }
  if (o.client === 'dahl' && packet) {
    const dir = path.join(o.worktree, '.ai', 'runtime', 'launch-prompts');
    o.launchPromptFile = path.join(dir, `${o.name}.md`);
    const timeout = require('../../.ai/bin/lib/client-command-timeout.cjs'); confinement.writeContainedFile(o.worktree, o.launchPromptFile, `${o.receiptState ? `${o.receiptState}\n\n` : ''}${o.decisionsPointer ? `${o.decisionsPointer}\n\n` : ''}${o.watchersPointer ? `${o.watchersPointer}\n\n` : ''}${timeout.append(io.readFileSync(o.pointedPromptFile || o.promptFile, 'utf8'), timeout.lookup(o.client, o.registry), packet.pointerLine, { singleLine: false })}` + certReportTemplate({ ...o, expect: o.reportHead }), gio);
  }
  if (economy) {
    confinement.writeContainedFile(o.worktree, path.join(o.worktree, ...economy.rel.split('/')), economy.text, gio);
    io.appendFileSync(callFile, economy.line + '\n', 'utf8');
  }
  const turns = vibeMaxTurns(env);
  if (o.client === 'vibe' && turns.invalid) say('WARN VIBE_MAX_TURNS ignored (not a whole number from 1 to 9999); the default of 200 turns applies');
  if (o.client === 'codex' && env.COLABUS_SEAT_MCP !== '1' && isMainCheckout(o.worktree, io)) say('WARN codex seat in a main checkout: --ignore-user-config drops the trusted [projects] entry and [hooks.state], so the repository hooks will not run; use a worktree or COLABUS_SEAT_MCP=1');
  if (opencodePlan) {
    try {
      o.opencodeStage = require('./opencode-cert.cjs').prepare(opencodePlan, gio);
      o.promptFile = o.opencodeStage.promptFile;
      o.launchPromptFile = path.join(o.worktree, o.promptFile);
      say(`OPENCODE_INPUTS manifest=${opencodePlan.rel}/inputs.json count=${opencodePlan.files.length}`);
    } catch (error) { if (isPacketSecretRefusal(error)) return packetSecretRefusal(error, o, io, say, callFile); say('OPENCODE_INPUTS_REFUSED staging failed or launch directory already exists; nothing was started'); return 2; }
  }
  // PROTO-DEC-0215 item 1: the launcher creates a NEW EMPTY directory per launch (mkdtemp under the launch runtime, drive D) and passes it by
  // --output-dir; the served model is later read only from its export.json. A directory that cannot be created refuses the launch before
  // anything starts: a vibe launch without its export directory can never prove its served model. The child carries
  // VIBE_CLI=python (set in buildInvocation), so the front end that accepts the flag and writes the export is the one that runs.
  if (o.client === 'vibe') {
    try { o.exportDir = io.mkdtempSync(path.join(runtime, 'launch-export-')); }
    catch (error) { say(`EXPORT-DIR-FAILED code=${String((error && error.code) || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN'}; nothing was started`); return 2; }
  }
  const reportsBefore = o.expectReport ? snapshotReports(io, o.worktree, o.expectReport, o.reportPinName) : undefined;
  // A certifier launch without --expect-report names no report, but a PARTIAL one is still never a verdict: every report this seat
  // writes or changes is read for the progress table after the run (snapshot of all reports, the same file-state comparison).
  const reportsBeforeAny = economy && !o.expectReport ? snapshotReports(io, o.worktree, '') : undefined;
  if (o.client === 'kilo' && o.model.startsWith('external/')) {
    o.externalInvocation = require('./lib/external-provider.cjs').buildInvocation({ routeId: o.model.slice('external/'.length), workDir: o.worktree, configDir: work.dir, role: o.launchRole, prompt: '', env: work.env, io, table: o.externalRoutes });
    if (!o.externalInvocation.ok) { say(`EXTERNAL REFUSED reason=${o.externalInvocation.reason}; nothing was started`); return 2; }
  }
  // The head is read again before the private directory, the heartbeat and the client: a worktree that moved since the read-only phase starts nothing.
  const headNow = exactHead.check(head, git);
  if (!headNow.ok) { const why = exactHead.refusalText(headNow, head); io.appendFileSync(callFile, `exit=PREFLIGHT_FAIL ${why}\n`, 'utf8'); say(`${done} PREFLIGHT_FAIL ${why}`); return 2; }
  // So is the registry: the file of the snapshot still holds the bytes the checks of this launch read.
  const registryNow = registrySnapshot.changed(o.registry);
  if (registryNow) { const why = `${registryNow.code} the client registry of the host changed after the checks of this launch`; io.appendFileSync(callFile, `exit=PREFLIGHT_FAIL ${why}\n`, 'utf8'); say(`${done} PREFLIGHT_FAIL ${why}`); return 2; }
  // kimi: the private config directory of this launch, after every other refusal and before the heartbeat; the whole life cycle (prepare, the one cleanup of every refusal path,
  // the checks before the start and after the exit) is kimi-route.cjs launchSession; this file holds only the call sites
  const kg = kimiRoute ? (kimiRoute.launchSession || require('./kimi-route.cjs').launchSession)(kimiRoute, { model: launchModel(o.registry.clients.kimi, o.model), env, fs: io, tmpRoot: seatMcp.kimiTmpRoot({ role: o.launchRole, root: o.worktree, io }) || deps.tmpRoot, osHome: deps.kimiOsHome, platform: deps.platform, error: deps.error || console.error }) : null;
  if (kg) { const route = kg.prepare(); if (!route.ok) return refuseKimi(route); o.kimiRoute = route; }
  const guarded = kg ? kg.guarded : fn => fn();
  const heartbeat = deps.heartbeat || repoPaths.heartbeatFor(runtime, say);
  const hb = guarded(() => heartbeat.start(o.name));
  let startedAt = (deps.now || (() => new Date()))().toISOString();
  // Wrapped launches bind metadata to the existing running marker. Direct-launch call contracts stay intact.
  const cycleControl=env.CYCLE_CONTROL==='1' && env.LAUNCH_WRAPPER_NAME===o.name;
  if(cycleControl) {
    let marker=null;
    try { marker=require('../../tools/cycle/reader.cjs').json(path.join(runtime,`${o.name}.running.json`),'seat'); } catch { /* unavailable means no attribution */ }
    if(marker?.name===o.name && marker.worktree===path.resolve(o.worktree) && marker.startedAt && !marker.ended) {
      startedAt=marker.startedAt;
      guarded(()=>io.appendFileSync(callFile, `CYCLE_CALL ${JSON.stringify({name:o.name,startedAt,client:o.client,role:o.launchRole})}\n`, 'utf8'));
    }
  }
  // The seat's MCP plan for its role; a claude kernel seat gets its --mcp-config file in the launch directory, and a file that cannot be
  // written degrades the seat to no server (MCP is advisory, PROTO-DEC-0170 item 4), never a refusal
  o.seatMcp = seatMcpPlan(o, work, io);
  if (o.client === 'kimi' && o.kimiRoute && !seatMcp.kimiConfig(o.seatMcp, o.kimiRoute.home, o.worktree, io)) {
    o.seatMcp = seatMcp.plan({ role: 'pre-review', root: o.worktree, env: work.env, io });
    o.seatMcp.notes.push('SEMGREP_KIMI_CONFIG_REFUSED: optional server skipped');
    o.seatMcp.line = seatMcp.line(o.seatMcp.mode, o.seatMcp.list, o.seatMcp.notes);
  }
  guarded(() => writeSeatMcpLine(io, runtime, o.name, o.seatMcp.line));
  // mcode: a certifier gets its session from the launcher, because the client may refuse the start and the record (mcode-route.cjs startSession)
  if (o.client === 'mcode' && o.launchRole === 'certifier') {
    const session = require('../../.ai/bin/lib/mcode-route.cjs').startSession({ worktree: o.worktree, run: spawnSync, env: { ...work.env, PROTOCOL_NO_FULL_SUITE: '1' } });
    if (session && !session.ok) { heartbeat.stop(hb); io.appendFileSync(callFile, `exit=MCODE_REFUSED reason=${session.reason}\n`, 'utf8'); say(`MCODE REFUSED reason=${session.reason}; nothing was started`); return 3; }
    o.mcodeOwner = session ? session.owner : null;
  }
  const invocation = guarded(() => buildInvocation(o, work.env, packet));
  // File-based clients must receive the same policy, not only an unused argText.
  if (o.client === 'dahl' && !o.launchPromptFile) {
    const timeout = require('../../.ai/bin/lib/client-command-timeout.cjs');
    o.launchPromptFile = path.join(o.worktree, '.ai', 'runtime', 'launch-prompts', `${o.name}.md`);
    try { confinement.writeContainedFile(o.worktree, o.launchPromptFile, `${o.receiptState ? `${o.receiptState}\n\n` : ''}${o.decisionsPointer ? `${o.decisionsPointer}\n\n` : ''}${o.watchersPointer ? `${o.watchersPointer}\n\n` : ''}${timeout.append(io.readFileSync(o.promptFile, 'utf8'), timeout.lookup(o.client, o.registry), packet?.pointerLine, { singleLine: false })}` + certReportTemplate({ ...o, expect: o.reportHead }), gio); }
    catch (error) { if (!isPacketSecretRefusal(error)) throw error; heartbeat.stop(hb); return packetSecretRefusal(error, o, io, say, callFile); }
    invocation.args[invocation.args.indexOf('--prompt-file') + 1] = o.launchPromptFile;
  }
  // kimi: the child gets the private home and no KIMI_* variable of the caller; the user's home, config and variables are out of the route
  if (invocation && kg) invocation.spawnOptions = { ...invocation.spawnOptions, env: kg.childEnv(invocation.spawnOptions.env) };
  // kimi: the spawn uses the resolved absolute path (a shim through the absolute command interpreter), never the bare name
  if (invocation && kg) { invocation.args = [...kc.prefix, ...invocation.args]; invocation.command = kc.command; }
  if (!invocation) { (deps.error || console.error)(`unknown client ${o.client}`); return 2; }
  // The intake and recommendation never change the invocation built above.
  // Certifiers always require an explicit --client/--model route. The assignment
  // switch is telemetry for them, never an automatic route or an admission gate;
  // eligibility also refuses certifier auto-assignment without an explicit route.
  const writer = require('../../.ai/bin/launch-record.cjs');
  const wrapperFields = writer.wrapperFields(env, o.name, deps.continues);
  const wrapperOwnsAdmission = wrapperFields.wrapperLaunchId && env.LAUNCH_WRAPPER_ADMISSION_FOR === o.name;
  const wrapped = wrapperOwnsAdmission || (authorAttempt(env) !== 'standalone' && env.LAUNCH_WRAPPER_NAME === o.name);
  const selectionChild = value(argv, 'selection-child');
  // The stream of a wrapped launch is the wrapper's when the packet names none; the child descriptor recheck reads the same input.
  const selectionInput = { worktree: o.worktree, taskFile: o.taskFile || o.promptFile, base: o.selectionBase,
    stream: contextual?.stream || o.packetStream || (wrapped ? env.LAUNCH_WRAPPER_STREAM : undefined), selectionChild, name: o.name,
    role: fixer ? 'fixer' : packet ? packet.role : o.launchRole === 'author' ? 'author' : o.launchRole === 'pre-review' ? 'reviewer' : 'certifier' };
  let intake = null;
  deps.launchTimer?.mark('prepare');
  try {
    // One launch, one admission: a row whose launch has its admission elsewhere (the wrapper took it, or the row continues a launch) takes none.
    const launchId = writer.admissionElsewhere(env, o.name, deps.continues) ? null : writer.buildLaunchRecord({ name: o.name, startedAt }).launchId;
    intake = require('../../tools/assign/launch-intake.cjs').capture({ launcher: 'cert-launch', name: o.name, launchId,
      ...selectionInput, ...(fixer ? { stageKind: 'kernel' } : {}), launchOwner: wrapped ? env.LAUNCH_WRAPPER_OWNER ?? null : null,
      deviationReason: value(argv, 'deviation-reason'), confirmModel: value(argv, 'confirm-model'),
      say, ownerExplicit: argv.includes('--client') || argv.includes('--model'),
      operator: { client: o.client, model: o.model, effort: eff.effortUsed } },
    { ...(deps.intake || {}), resolverShadow: deps.resolverShadow, runtimeDir: runtime, shadowDeps: { now: () => new Date(startedAt) } });
  } catch { /* the shadow never blocks a launch */ }
  deps.launchTimer?.mark('intake');
  if (intake?.selectionShadow.advice?.mode === 'assign' && intake.selectionShadow.advice.status === 'needs-operator-choice') {
    heartbeat.stop(hb);
    const reason = intake.selectionShadow.advice.reason;
    settleLaunch(3);
    try {
      (deps.launchRecord || require('../../.ai/bin/launch-record.cjs')).writeLaunchRecord({
        name: o.name, client: o.client, model: o.model, effort: eff.effortUsed, startedAt, ...wrapperFields,
        ...require('../../.ai/bin/launch-record.cjs').recordPaths(o.worktree, o.promptFile),
        role: intake.taskFrame.role, taskFrame: intake.taskFrame, selectionShadow: intake.selectionShadow,
        exitCode: 3, failureClass: 'UNKNOWN', verdict: 'NONE', note: `launch-not-started needs-operator-choice reason=${reason}` });
    } catch (e) { const line = recordFailedLine(e); io.appendFileSync(callFile, `${line}\n`, 'utf8'); (deps.error || console.error)(line); }
    io.appendFileSync(callFile, `exit=SELECTION_REFUSED reason=${reason}\n`, 'utf8');
    say(`SELECTION REFUSED needs-operator-choice reason=${reason}; nothing was started`); return 3;
  }
  // kimi (PROTO-DEC-0217 item 2): the private config still has the recorded sha256 and file identity; a mismatch refuses the launch and removes the directory
  if (kg) { const before = kg.preSpawn(io); if (before) { heartbeat.stop(hb); return refuseKimi(before); } }
  // The launch gate at the start: the packet is still the one of the kernel and of the head the worktree stands on now; a stale one starts nothing.
  if (g && packet) {
    const stale = PG.staleProblem({ worktree: o.worktree, packetPath: packet.packetPath, head: (git(['rev-parse', 'HEAD']).stdout || '').trim(), compiler: (deps.launchPacket || confinement).loadCompiler(o.worktree), io });
    if (stale) { const stop = gateStop(stale, g); if (stop !== null) { heartbeat.stop(hb); return stop; } }
  }
  // qwen: the private settings of the route are made immediately before the start (G1, PROTO-DEC-0212)
  if (o.client === 'qwen') {
    if (invocation.refused) { heartbeat.stop(hb); say(`QWEN REFUSED reason=${invocation.refused}; nothing was started`); return 2; }
    if (!invocation.command) { heartbeat.stop(hb); say('QWEN REFUSED reason=the client was not resolved to an absolute path; nothing was started'); return 2; }
    const gate = require('./qwen-client.cjs').recheck(o); if (!gate.ok) { heartbeat.stop(hb); say(`QWEN REFUSED reason=${gate.reason}; nothing was started`); return 2; }
  }
  // qwen: a spawn that throws is a client that never started (the private directories are still removed by afterRun)
  // kimi: the snapshot of the spawn result is what the check after the exit reads; the guarded wrapper is the kimi life cycle
  // The client starts only through the one spawn point (seat-failover spawnClient): the route of o.client and o.model is decided and recorded
  // immediately before the spawn, on every attempt; a refused route starts nothing and returns the result of a client that never started. The first
  // route was already decided by seat-failover run before anything of the launch existed and is handed to the spawn point.
  // kimi: the snapshot of the spawn result is taken inside the spawn point (seat.snapshot), so the check after the exit reads plain data
  // mcode: snapshot around the client itself. The spawn point first records the route decision in the call file,
  // which can live in a guarded checkout. Heartbeat cleanup also belongs outside the two snapshots.
  const mcodeRoute = o.client === 'mcode' ? require('../../.ai/bin/lib/mcode-route.cjs') : null;
  let mcodeBefore, mcodeAfter;
  const seat = { client: o.client, model: o.model, deps, env, say, io, callFile, snapshot: kg ? kg.snapshot : undefined };
  let reading = null;
  if (o.findingToTestActive) {
    try {
      const gitRecord = (args, input) => {
        const r = git(args, { input, windowsHide: true, timeout: 30000 });
        if (r.error || r.status !== 0) throw Error('Git reading ledger unavailable');
        return r.stdout.trim();
      };
      const { stream, unknown } = require('../../tools/assign/launch-facts.cjs').names({
        worktree: o.worktree, stream: selectionChild ? selectionInput.stream : contextual?.stream, head,
      }, {
        runtimeDir: runtime, run: (_command, args, options) => git(args, options),
      });
      if (unknown.length) throw Error('canonical package stream unavailable');
      reading = findingToTest.beginReading({ git: gitRecord, stream, seat: findingToTest.seatKey(o.name), head });
    } catch (error) {
      heartbeat.stop(hb);
      say(`FINDING-TO-TEST REFUSED ${error.code === 'LANDING_FINDING_TO_TEST' ? error.message : 'register the package stream and restore write access to the reading ledger; nothing was started'}`);
      return 3;
    }
  }
  const finishUnstartedReading = () => {
    if (reading) try { reading.finish(); } catch { say('FINDING-TO-TEST REFUSED settle the reading ledger for the launch that did not start'); }
  };
  if (mcodeRoute) {
    const roots = o.mcodeSeat.guard.roots;
    const mcodeGit = mcodeGitOf(spawnSync);
    const snapshot = () => mcodeRoute.guardSnapshot(roots, mcodeGit, undefined, undefined, undefined, o.mcodeSeat.own);
    seat.spawnGuard = {
      before: () => { mcodeBefore = snapshot(); },
      after: () => { mcodeAfter = snapshot(); },
    };
  }
  let result;
  if (selectionChild && (intake?.selectionShadow.taskDuration?.descriptorDigest !== selectionChild
      || !require('../../tools/assign/task-descriptor.cjs').recheckChild(selectionInput))) {
    heartbeat.stop(hb);
    finishUnstartedReading();
    settleLaunch(3);
    io.appendFileSync(callFile, 'exit=SELECTION_REFUSED reason=child-descriptor-refused\n', 'utf8');
    say('SELECTION REFUSED child-descriptor-refused; nothing was started');
    return 3;
  }
  // The time of the steps of this launcher, once and at once: the lines of an attempt are held back until its client ends.
  deps.launchTimer?.mark('gate');
  deps.launchTimer?.print('cert-launch', o.name);
  const clientFrom = Date.now();
  if (o.client === 'qwen' || o.externalInvocation) { try { result = spawnClient(seat, invocation, spawnSync); } catch (error) { result = { error, status: null, stdout: null, stderr: null }; } }
  else result = guarded(() => spawnClient(seat, invocation, spawnSync));
  if (result?.error?.code === 'ETIMEDOUT') stopTimedOut(result.pid, clientFrom, say);
  if (o.externalInvocation) {
    const externalProvider = require('./lib/external-provider.cjs');
    // Mask with the validated invocation's key name even if the route table changed during the run.
    result = externalProvider.maskResult(result, invocation.spawnOptions.env, o.externalInvocation.keyEnv);
  }
  // kimi: the check after the exit; a client that never started, gave no numeric exit status or ended with a non-zero one is unproven (fixed reason) and its directory is removed too
  // Read numeric events while the private home still exists, including failed runs.
  const nativeUsage = o.client === 'kimi' ? require('../../.ai/bin/accounting/lib/run-usage.cjs').kimiUsage(o.kimiRoute && o.kimiRoute.home) : undefined;
  const kimiAfter = kg ? kg.afterRun(io, result) : null;
  heartbeat.stop(hb);
  if (result.routeRefusal) {
    finishUnstartedReading();
    // qwen: its private directories are removed as after any run (afterRun reads no output); kimi's went with afterRun above
    if (o.client === 'qwen') { try { require('./qwen-client.cjs').afterRun(o, io, result); } catch { /* the cleanup never hides the refusal */ } }
    const refusedMarker = done.replace(/_DONE$/, '_ROUTE_REFUSED');
    io.appendFileSync(callFile, `marker=${refusedMarker}\n${refusedMarker} exit=3 reason=${result.routeRefusal.code} end=${(deps.now || (() => new Date()))().toISOString()}\n`, 'utf8');
    say(`${refusedMarker} exit=3 reason=${result.routeRefusal.code}; the client was not started`);
    return 3;
  }
  // After the exit the export file must be there. A vibe run that wrote no export.json proves no served model
  // (PROTO-DEC-0215 item 1 reads only that file), so the launch is REFUSED with its named reason: an unproven vibe seat never stands.
  let exportMissing = false;
  if (o.client === 'vibe') {
    try { exportMissing = !io.statSync(path.join(o.exportDir, 'export.json')).isFile(); }
    catch { exportMissing = true; }
  }
  const exportMissingText = exportMissing ? 'VIBE-EXPORT-REFUSED reason=export-missing; the launch is not a verdict' : '';
  const report = o.expectReport ? checkReport(io, o.worktree, o.expectReport, startedAt, reportsBefore, o.reportPinName) : { ok: true, verdict: null, reason: null, file: null };
  // Certifier budget: a report with a verdict that keeps an audit item open which could block, says Status: PARTIAL or has no progress
  // table is PARTIAL (the reader of the acceptance path, review-facts.cjs progressOf); it is not a verdict and gets one continuation.
  let partial = null;
  const progressOfFile = name => {
    let text = null;
    try { const g = realInside(path.resolve(o.worktree), path.join(o.worktree, 'docs', 'reviews', name), { refuseHardlinks: true }); if (g.ok) text = io.readFileSync(g.real, 'utf8'); } catch { text = null; }
    return text === null ? null : require('../../.ai/bin/lib/review-facts.cjs').progressOf(text);
  };
  if (economy && report.ok && report.file) {
    const pr = progressOfFile(report.file);
    const why = partialReason(pr);
    if (why) partial = { reason: why, report: `docs/reviews/${report.file}`, open: pr ? economy.tool.packetOpen(pr.open.map(r => r.item)) : [] };
  }
  if (economy && !o.expectReport && !partial) {
    const after = snapshotReports(io, o.worktree, '');
    if (after === null || reportsBeforeAny === null) partial = { reason: 'report-unreadable', report: 'docs/reviews', open: [] };
    else {
      for (const [name, state] of after) {
        // a continuation also re-reads the draft it was started from: a seat that leaves a PARTIAL draft untouched is still PARTIAL
        const draft = continuation && `docs/reviews/${name}` === continuation.report;
        if (!draft && reportsBeforeAny.get(name)?.hash && reportsBeforeAny.get(name).hash === state.hash) continue;
        const pr = state.unsafe ? null : progressOfFile(name);
        const why = partialReason(pr);
        if (why) { partial = { reason: why, report: `docs/reviews/${name}`, open: pr ? economy.tool.packetOpen(pr.open.map(r => r.item)) : [] }; break; }
      }
    }
  }
  const endedAt = (deps.now || (() => new Date()))().toISOString();
  // The ONE derivation path deriveForLaunch(context) reads the launch that really ran - the
  // argv and the spawn environment the client was started with, the export directory of a vibe launch, the streams it captured - and returns
  // requestedModelVia and the served-model proof TOGETHER (PROTO-DEC-0209: the explicit --model the launcher passed is a structured
  // source). No call of requestedModelVia or deriveServedModel remains here: no caller can hand the derivation a partial argument list.
  // The stream fields are the BYTES spawnSync returned (encoding 'buffer'); the entry point is the ONLY decode, and every text
  // this launcher shows or derives usage from below (the call file body, the usage, the turn-limit evidence) is the DECODED text the entry
  // point returned AFTER the check - never a decode of its own. A stream the decode refused is named by the fixed marker STREAM-REFUSED.
  // The record fields, the SERVED line and the note travel inside the one return (record, line, note); recordFields, servedLine
  // and servedNote are private exports of the derivation module no more.
  // qwen: the structured facts of the run (exit status, byte count and sha256 of each stream), the fault of a run that did not end cleanly and the route verdict; the private
  // directories are removed. NO text of the client output is kept or read anywhere (G3, G4; PROTO-DEC-0211, 0217): the captured text of a qwen launch is empty
  const qwenRun = o.client === 'qwen' ? require('./qwen-client.cjs').afterRun(o, io, result) : null;
  let served = null; let servedFields = {}; let servedText = ''; let mismatch = null; let servedNote = ''; let streamRefused = '';
  try {
    const sm = deps.servedModel || servedModelTool;
    // qwen: the streams are never handed over (their text is not read and not kept, G3/G4); the run's route and client fault travel with the derivation instead,
    // and the launcher states the flag fact it made itself (the cmd.exe shim collapses the child command line into one argv piece).
    // kimi (PROTO-DEC-0211): the route object the launcher prepared and the check made after the exit travel in the same context, so the served
    // model stays the explicit -m over the private subscription config; no file or output of the client is read for the model.
    served = sm.deriveForLaunch({ client: o.client, model: o.client === 'kimi' ? launchModel(o.registry.clients.kimi, o.model) : o.model, registry: o.registry, root: o.worktree, args: invocation.args, env: invocation.spawnOptions && invocation.spawnOptions.env, stdout: qwenRun ? null : result.stdout, stderr: qwenRun ? null : result.stderr, startedAt, endedAt, workdir: o.worktree, exportDir: o.exportDir, vibeModels: o.vibeModels, ...(qwenRun ? { requestedModelVia: 'flag', qwenRoute: qwenRun.route, qwenClientFault: qwenRun.clientFault } : {}), kiloExport: kiloExport(o, result && result.stdout, spawnSync), opencodeExport: opencodeExport(o, result && result.stdout, spawnSync, invocation.spawnOptions && invocation.spawnOptions.env), kimiRoute: o.kimiRoute, kimiConfigCheck: kimiAfter });
    servedFields = served.record || {}; servedText = [served.line, served.auxLine].filter(Boolean).join('\n');
    servedNote = served.note || '';
    if (served.match === false && served.servedModel && served.confidence !== 'none') mismatch = served;
    if (Array.isArray(served.refusedStreams) && served.refusedStreams.length) streamRefused = `STREAM-REFUSED streams=${served.refusedStreams.join(',')}`;
  } catch { served = null; servedFields = {}; servedText = ''; mismatch = null; servedNote = ''; streamRefused = ''; }
  // qwen (guarantee G5 of its client): a route that did not hold for the whole run proves nothing, whatever the derivation said; the SERVED line and the record stay silent about it
  if (qwenRun && qwenRun.routeFault) { mismatch = { servedModel: 'unproven', source: 'route-changed' }; servedFields = {}; servedText = ''; servedNote = `route-changed ${qwenRun.routeFault}`; }
  const decodedStreams = served && served.decoded ? served.decoded : {};
  // mcode: a guarded checkout that changed during the run refuses the verdict (class CONTENT), whatever the client reported
  const mcodeOutcome = mcodeBefore ? mcodeRoute.afterRun({ before: mcodeBefore, after: mcodeAfter, result, stdout: decodedStreams.stdout }) : { failure: null, text: '' };
  let mcodeFailure = mcodeOutcome.failure; const mcodeOutsideText = mcodeOutcome.text;
  // A continuation must never replace a refused outside write with a clean verdict.
  if (!mcodeOutsideText) {
    if (partial && !continuation) outcome.partial = partial;
  }
  const opencodeRoute = require('../../.ai/bin/lib/opencode-route.cjs');
  const opencodeFailure = o.client === 'opencode' ? opencodeRoute.failureOf(result, decodedStreams) || opencodeRoute.proofRefusal(o.model, served) : null;
  const opencodeFailureText = opencodeFailure ? `OPENCODE_FAILURE class=${opencodeFailure.failureClass} reason=${opencodeFailure.reason}` : '';
  // qwen: the captured text of the run stays empty (no text of the client output is read or kept; the call file carries the structured facts line instead)
  const captured = qwenRun ? '' : `${typeof decodedStreams.stdout === 'string' ? decodedStreams.stdout : ''}${typeof decodedStreams.stderr === 'string' ? decodedStreams.stderr : ''}`;
  const provenance = { requestedModelVia: served ? served.requestedModelVia : undefined, launchRole: o.launchRole };
  // PROBE-SERVED-MODEL: the named class of the mismatch - SERVED_FAMILY_MISMATCH when the maker families of the requested and the proven model are known and differ, else SERVED_MODEL_MISMATCH
  const mismatchClass = mismatch ? (mismatch.mismatchClass || 'SERVED_MODEL_MISMATCH') : null;
  const mismatchText = mismatch ? `SERVED_MODEL_MISMATCH requested=${o.model} served=${mismatch.servedModel} source=${mismatch.source} class=${mismatchClass}; the launch is not a verdict` : '';
  let findingProblem = null;
  if (reading) {
    try {
      const family = !mismatch && served?.confidence !== 'none'
        ? require('../../.ai/bin/lib/model-identity.cjs').declaredFamily(served?.servedModel) : 'UNKNOWN';
      const verdict = report.verdict || report.findingVerdict;
      findingProblem = reading.finish({ root: o.worktree, report: report.file && verdict ? `docs/reviews/${report.file}` : null,
        verdict, family, reportSha: report[CHECKED_REPORT_DIGEST] });
    } catch (error) {
      findingProblem = error.code === 'LANDING_FINDING_TO_TEST' ? error.message : 'reading ledger unavailable; preserve the report and settle the recorded reading';
    }
    if (findingProblem) say(`FINDING-TO-TEST REFUSED ${findingProblem}`);
  }
  const reportOk = report.ok && !partial && !findingProblem;
  // mcode: the launcher records the Evidence of a finished report, after the guard passed. A PARTIAL report gets none: a recorded binding of the
  // report would bar its continuation, which is a session of its own, from ever being counted (review-binding.cjs R-OWNER-REBOUND).
  let mcodeRecordText = '';
  if (o.mcodeOwner && reportOk && !mcodeFailure && !mismatch) {
    const recorded = mcodeRoute.recordEvidence({ worktree: o.worktree, owner: o.mcodeOwner, run: spawnSync, env: invocation.spawnOptions.env });
    mcodeRecordText = recorded.line;
    if (!recorded.ok) mcodeFailure = 'NO_VERDICT';
  }
  const reportWord = o.expectReport ? ` report=${partial ? 'PARTIAL' : reportOk ? 'ok' : 'NO_VERDICT'}` : '';
  // finding 7: a wakeup call ends the launch as WAKEUP_TOOL (exit 3) unless the report gate proved a closed verdict of this launch
  let wakeupTool = null;
  try { wakeupTool = wakeupToolCall(o.client, captured); } catch { wakeupTool = null; }
  const wakeupFails = Boolean(wakeupTool) && !(o.expectReport && reportOk);
  // Tokens and cost (cost-record): from the output the client printed or its own session store; unknown is never zero; advisory, never changes the exit.
  let usage = { fields: {}, info: {} }; let usageText = '';
  try {
    const writer = deps.usageTool || require('../../.ai/bin/launch-record.cjs');
    usage = writer.usageRecordFields({ client: o.client, model: o.model, servedModel: servedFields.servedModel, output: qwenRun ? '' : o.client === 'codex' ? captured : (decodedStreams.stdout || ''), startedAt, endedAt, env, workdir: o.worktree, nativeUsage }, deps.usage || {});
    usageText = (writer.usageLine && writer.usageLine(usage.fields)) || '';
  } catch (e) { usage = { fields: unknownUsageFields(e), info: {} }; usageText = ''; }
  // qwen (PROTO-DEC-0211): tokens are not counted for this client; the cost is the free quota when the pinned route held (qwen-client.cjs freeQuotaCost), never a priced number
  if (o.client === 'qwen') { try { usage = require('./qwen-client.cjs').usageFields({ model: o.model, servedModel: servedFields.servedModel }); usageText = require('../../.ai/bin/launch-record.cjs').usageLine(usage.fields) || ''; } catch (e) { usage = { fields: unknownUsageFields(e), info: {} }; usageText = ''; } }
  // The author round closes with its seat marker and an optional verdict. A missing or ambiguous ending is recorded as NO_VERDICT
  // (marker NAME_NO_VERDICT, exit 3). The final text is the result the
  // client reports where it reports one, else its standard output.
  const authorOutput = o.client === 'opencode' ? require('../../.ai/bin/lib/opencode-route.cjs').completionText(decodedStreams.stdout)
    : usage.info && typeof usage.info.resultText === 'string' ? usage.info.resultText : (decodedStreams.stdout || '');
  const authorName = authorMarkerName(o.name, env);
  const ending = g && o.launchRole === 'author' ? PG.authorEnding(authorOutput, authorName) : undefined;
  const authorEnded = g ? ending?.marker : undefined;
  const authorOutcome = ending ? (ending.reason === 'AUTHOR_END_AMBIGUOUS' ? 'AMBIGUOUS' : ending.marker)
    : o.launchRole === 'author' ? PG.legacyAuthorEnd(authorOutput, authorName) : undefined;
  const verdictOk = reportOk && authorEnded !== null && !opencodeFailure && !mcodeFailure;
  const authorText = ending?.reason === 'AUTHOR_END_AMBIGUOUS' ? 'AUTHOR-END verdict=none reason=AUTHOR_END_AMBIGUOUS' : authorEnded === null ? `AUTHOR-END verdict=none; the final text does not end with ${seatMarker(authorName, 'author')}_DONE or ${seatMarker(authorName, 'author')}_BLOCKED, the launch is not a verdict` : '';
  const marker = mismatch ? done.replace(/_DONE$/, '_SERVED_MODEL_MISMATCH') : exportMissing ? done.replace(/_DONE$/, '_EXPORT_MISSING') : partial ? done.replace(/_DONE$/, '_PARTIAL') : (verdictOk && !(kimiAfter && kimiAfter.notRun) && !wakeupFails ? done : done.replace(/_DONE$/, '_NO_VERDICT'));
  let limitEvidence = null;
  // Numeric usage cannot prove a billing route. An unproven private config keeps
  // its unknown price basis while the measured usage survives (PROTO-DEC-0251).
  if (o.client === 'kimi') {
    const served = require('./kimi-served.cjs'); const kimiShow = require('./kimi-route.cjs').show;
    const intact = Boolean(kimiAfter && kimiAfter.ok === true);
    if (!intact) usage.fields.cost = { ...served.usageFields(false, served.proofReason(kimiAfter)).cost, priceSnapshot: usage.fields.cost.priceSnapshot, reason: 'kimi route unproven; numeric usage retained' };
    usageText = require('../../.ai/bin/launch-record.cjs').usageLine(usage.fields) || '';
    const routeNote = !o.kimiRoute ? '' : intact ? `kimi-route=generated-config provider=${kimiShow(o.kimiRoute.provider, 64)}` : `kimi-route=unproven reason="${served.proofReason(kimiAfter)}"`;
    servedNote = [servedNote, routeNote, !usage.fields.tokens ? 'usage-unknown reason=no-structured-usage' : ''].filter(Boolean).join(' ');
  }
  try { if (o.client === 'vibe') limitEvidence = vibeTurnLimit({ text: captured, status: result.status, stopReason: usage.info && usage.info.stopReason }); } catch { limitEvidence = null; }
  const limitText = limitEvidence ? `TURN_LIMIT client=vibe max=${turns.value} evidence=${limitEvidence}` : '';
  // AUTO-APPROVE: a failed run whose output ends on a permission prompt is APPROVAL_STALL (after TURN_LIMIT, before NO_VERDICT); only a pattern id is printed
  let stall = null;
  try { stall = require('./approval-stall.cjs').approvalStall({ client: o.client, texts: qwenRun ? [] : [decodedStreams.stdout, decodedStreams.stderr], failed: result.status !== 0 || !verdictOk, registry: deps.approvalRegistry || o.registry, root: o.worktree }); } catch { stall = null; }
  const stallText = stall ? require('./approval-stall.cjs').stallLine(o.client, stall) : '';
  // A seat that ended without its answer on a quota error of the client (the closed formats of quota-reset.cjs, read only from the client's own
  // error records in its streams and, for vibe, in its own session journal; never from text the model wrote) is QUOTA, with the reset time the
  // record names (none: null); the route closes on it.
  let quota = null;
  try {
    if (!verdictOk || result.status !== 0) quota = require('../../.ai/bin/accounting/lib/quota-reset.cjs').seatQuota({ client: o.client, stdout: qwenRun ? '' : decodedStreams.stdout, stderr: qwenRun ? '' : decodedStreams.stderr,
      exitCode: result.status, at: endedAt, sessionId: usage.fields.calleeSession, sessionsDir: deps.usage && deps.usage.usageOptions ? deps.usage.usageOptions.sessionsDir : undefined, env });
  } catch { quota = null; }
  const quotaText = quota ? `QUOTA_REACHED client=${o.client} format=${quota.format} reset=${quota.resetAt || 'none'}` : '';
  const wakeupText = wakeupTool ? `WAKEUP_TOOL client=${o.client} tool=${wakeupTool}${wakeupFails ? '; the run ended at the wakeup call, the launch is not a verdict' : '; the report holds a closed verdict of this launch'}` : '';
  const reportText = o.expectReport && !reportOk && !partial ? `REPORT verdict=none reason=${report.reason}${report.file && !qwenRun ? ` file=${report.file}` : ''}${report.listed ? ` note="${report.listed}"` : ''}` : '';
  // The closed failureClass vocabulary of the record (launch-record-validate.cjs) has no export class and the
  // protocol accounting file is not in this task's scope, so the refusal records UNKNOWN there; its named reason travels in
  // the record note, in the VIBE-EXPORT-REFUSED line and in the EXPORT_MISSING marker.
  const failureClass = mcodeFailure || (opencodeFailure ? opencodeFailure.failureClass : mismatch ? mismatchClass : exportMissing ? 'UNKNOWN' : partial ? 'PARTIAL' : limitEvidence ? 'TURN_LIMIT' : wakeupFails ? 'WAKEUP_TOOL' : stall ? 'APPROVAL_STALL' : quota ? 'QUOTA' : (!verdictOk ? 'NO_VERDICT' : undefined));
  const partialText = partial ? `PARTIAL reason=${partial.reason} report=${partial.report}${partial.open.length ? ` open=${economy.tool.packetOpenCount(partial.open)}` : ''}${continuation ? ' (continuation: no further continuation)' : ''}` : '';
  // After the seat: a tracked file changed outside the report and journal directories is a mutant the seat left in the tree.
  let mutantText = '';
  if (economy) {
    try { const m = economy.tool.mutantsLeft(economy.tool.gitOf(o.worktree, gitSpawn)); mutantText = !m.ok ? 'MUTANTS-CHECK-FAILED' : m.files.length ? `MUTANTS-LEFT files=${m.files.length} first=${m.files.slice(0, 3).join(',')}` : ''; } catch { mutantText = 'MUTANTS-CHECK-FAILED'; }
  }
  const body = qwenRun ? require('./qwen-client.cjs').factsLine(qwenRun.facts)
    : fixer && o.client === 'claude' && typeof usage.info?.resultText === 'string' ? authorOutput : captured;
  const attemptExit = !verdictOk || mismatch || exportMissing || wakeupFails || stall ? 3 : (result.status === null ? 1 : result.status);
  settleLaunch(attemptExit);
  // The reading was recorded before the end of the attempt was known; one without a counted verdict says so in its own record.
  if (reading && attemptExit !== 0) {
    try { reading.uncounted(failureClass || `exit ${attemptExit}`); } catch { say('FINDING-TO-TEST REFUSED the ledger did not take the end of this attempt; its launch record names it'); }
  }
  let recordFailed = '';
  try {
    const writer = deps.launchRecord || require('../../.ai/bin/launch-record.cjs');
    // A fixed reason also survives subscription pricing; arbitrary usage errors
    // are never copied into this note.
    const paths = require('../../.ai/bin/launch-record.cjs').recordPaths(o.worktree, o.launchPromptFile || o.promptFile);
    const recordInput = { client: o.client, model: o.model, effort: eff.effortUsed, role: packet ? packet.role : 'certifier', stage: packet ? packet.stage : 'accept', route: `cli:${o.client}`, name: o.name, ...paths, ...provenance, ...wrapperFields, head, workRootDir: work.dir, exitCode: verdictOk && !mismatch && !exportMissing && !wakeupFails && !stall ? result.status : 3, startedAt, failureClass, note: [o.expectReport ? `report=${partial ? `PARTIAL reason=${partial.reason}` : reportOk ? 'ok' : `NO_VERDICT reason=${report.reason}`}` : '', mutantText ? mutantText.split(' first=')[0].toLowerCase() : '', mismatch ? `served-model-mismatch served=${mismatch.servedModel}` : '', exportMissing ? 'vibe-export-missing reason=export.json of the launch output directory is absent after the run' : '', stall ? `approval-stall pattern=${stall.id}` : '', servedNote, o.client === 'qwen' ? `tokens-not-counted reason="${require('./qwen-client.cjs').NOT_COUNTED}"` : ''].filter(Boolean).join(' ') || undefined,
      ...(packet ? { packetHash: packet.packetHash, packetProfile: packet.profile, packetBytes: packet.bytes, packetEstTokens: packet.estTokens } : {}), ...servedFields, ...usage.fields,
      ...(economy ? economy.tool.recordFields(economy.plan, usage.fields) : {}) };
    if (opencodeFailure) recordInput.note = [recordInput.note, opencodeFailureText].filter(Boolean).join(' ');
    if (o.opencodeStage) recordInput.note = [recordInput.note, `opencode-inputs=${opencodePlan.rel}/inputs.json`].filter(Boolean).join(' ');
    if (intake) Object.assign(recordInput, { taskClass: intake.taskFrame.tier, tier: intake.taskFrame.tier,
      riskClass: intake.taskFrame.riskClass, taskFrame: intake.taskFrame, selectionShadow: intake.selectionShadow });
    else recordInput.riskClass = 'A'; // PROTO-DEC-0136: unavailable intake cannot prove B.
    if (report?.verdict) recordInput.verdict = report.verdict;
    // Bind only an accepted report. Qwen keeps no client-controlled report name
    // in any output channel; an unbound reading stays outside outcome data.
    if (reportOk && report.file && !qwenRun) {
      const reportPath = `docs/reviews/${report.file}`;
      const got = require('../../.ai/bin/lib/path-safe.cjs').readFileGuarded(o.worktree, reportPath, { maxBytes: 200 * 1024 });
      if (got.ok) {
        recordInput.reportPath = reportPath;
        recordInput.outputs = [{ path: reportPath, sha256: require('node:crypto').createHash('sha256').update(got.bytes).digest('hex') }];
      }
    }
    if (quota && failureClass === 'QUOTA') recordInput.quotaReset = quota;
    // the intake pins of this launch (design P2a, P3, P13): the path the report gate read, the task digest and the receipt the launch rested on
    if (o.reportPinName) recordInput.reportPath = o.expectReportPath;
    if (o.taskSha256) recordInput.taskSha256 = `sha256:${o.taskSha256}`;
    if (o.receiptSha256) { recordInput.receiptSha256 = `sha256:${o.receiptSha256}`; if (o.receiptHead) recordInput.receiptHead = o.receiptHead; }
    // the architecture context the packet carried: its delivered level and the commit it was resolved for
    if (packet && packet.context) recordInput.note = [recordInput.note, `packet-context level=${packet.context.level} commit=${packet.context.commit}`, packet.context.trimmed > 0 ? `packet-trimmed=${packet.context.trimmed}` : ''].filter(Boolean).join(' ');
    // a launch behind the gate while the context is switched off says so: the measure leaves that period out
    else if (g && contextual && !contextual.context) recordInput.note = [recordInput.note, 'packet-context=off'].filter(Boolean).join(' ');
    // and the stream that context was made for, so the rounds of one stream can be counted
    if (packet && packet.context && contextual && contextual.stream) recordInput.stream = contextual.stream;
    // the end of an author round behind the gate; the bypass row first, so that the count of its uses survives a note cut to its length
    if (authorEnded !== undefined) recordInput.note = [recordInput.note, `author-end=${authorEnded || 'NO_VERDICT'}`].filter(Boolean).join(' ');
    // the newer decision blocks the seat was given, before the rest of the note
    if (o.decisionsNote) recordInput.note = [o.decisionsNote, recordInput.note].filter(Boolean).join(' ');
    if (o.packetBypassUse) recordInput.note = [o.packetBypassUse, recordInput.note].filter(Boolean).join(' ');
    if (fixer) {
      recordInput.role = 'fixer';
      recordInput.stage = 'execute';
      if (!usage.fields.tokens) recordInput.note = [recordInput.note, 'usage-unknown reason=no-complete-usage-evidence confidence=unknown'].filter(Boolean).join(' ');
    }
    else if (cycleControl) recordInput.role = o.launchRole;
    require('../../tools/assign/launch-route-record.cjs').writeCompletion(recordInput, { writer });
  } catch (e) { recordFailed = recordFailedLine(e); }
  if (recordFailed) (deps.error || console.error)(recordFailed);
  const mcodeFailureText = mcodeFailure ? `MCODE_FAILURE class=${mcodeFailure}` : '';
  const extra = [mcodeOutsideText, mcodeRecordText, mcodeFailureText, opencodeFailureText, wakeupText, limitText, stallText, quotaText, partialText, mutantText, reportText, authorText, usageText, mismatchText, exportMissingText, servedText, streamRefused, recordFailed].filter(Boolean).map(l => `${l}\n`).join('');
  const terminalStatus = mcodeFailure || opencodeFailure ? 3 : result.status;
  io.appendFileSync(callFile, `marker=${marker}\n${body}\n${extra}${marker} exit=${terminalStatus}${reportWord} end=${endedAt}\n`, 'utf8');
  (deps.usageWrite || (line => process.stdout.write(`\n${line}\n`)))(require('../../.ai/bin/accounting/lib/run-usage.cjs').frame(usage.fields));
  for (const line of [mcodeOutsideText, mcodeRecordText, mcodeFailureText, opencodeFailureText, wakeupText, limitText, stallText, quotaText, partialText, mutantText, reportText, authorText, usageText, mismatchText, exportMissingText, servedText, streamRefused]) if (line) say(line);
  if (authorOutcome !== undefined) say(`AUTHOR-END name=${authorName} attempt=${authorAttempt(env)} outcome=${authorOutcome || 'MISSING'}`);
  say(`${marker} exit=${terminalStatus}${reportWord}`);
  return attemptExit;
  } finally {
    settleLaunch(1);
  }
}

// ---- kilo seat options: --extra-read, the paid DeepSeek rule, the served model from the session export ----
//   node cert-launch.cjs ... --client kilo [--extra-read DIR,DIR]
// --extra-read DIR,DIR (kilo only): one to eight folders outside the worktree the seat may READ; they are named in the instruction
// (kiloExtraReadText) and allowed by permission.external_directory of the kilo config (kiloExtraRead, a pattern map; a caller value of that
// permission that is not a pattern map cannot be merged and refuses the launch like a bad KILO_CONFIG_CONTENT). A kilo deepseek/* model starts
// only on the owner word ALLOW_PAID_DEEPSEEK=1 or as the last resort named in PAID_DEEPSEEK_LAST_RESORT (the owner cost rule of the paid
// DeepSeek route, 2026-10-21, clarified 2026-11-01). Both refuse before anything starts, a dry run too (kiloOptionRefusal).
// Each folder of --extra-read is an absolute local path (a drive path on Windows) without a .. segment; a network or device path and any path
// that holds a protected name of the host anywhere (.ai/bin/lib/protected-paths.cjs; so a trailing dot or a short-name spelling of a protected
// folder is refused too) are refused, at the path named and at the real target of a folder that exists (a junction or a link is
// followed through the real-path helper, .ai/bin/lib/real-path.cjs); a folder that exists whose real target the helper cannot prove is
// refused, and an unreadable list of protected names refuses as well. -> { ok, dirs } | { ok: false, reason }
function extraReadDirs(raw, env = process.env) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'no folder named' };
  const dirs = raw.split(',').map(s => s.trim()).filter(Boolean);
  if (!dirs.length || dirs.length > 8) return { ok: false, reason: 'one to eight folders' };
  for (const dir of dirs) {
    if (/[\u0000-\u001f\u007f"*?<>|]/.test(dir)) return { ok: false, reason: 'a folder holds a control or reserved character' };
    if (/^[\\/]{2}/.test(dir)) return { ok: false, reason: 'a network path is never readable by a seat' };
    if (!(process.platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(dir) : path.posix.isAbsolute(dir))) return { ok: false, reason: 'a folder is not an absolute path' };
    const parts = dir.split(/[\\/]+/);
    if (parts.includes('..')) return { ok: false, reason: 'a folder holds a .. segment' };
    // a folder that exists is checked at its real target as well, so a junction or a link under a harmless name hides no protected folder
    let real = null;
    try { real = require('../../.ai/bin/lib/real-path.cjs').followedPathSync(dir).replace(/^\\\\\?\\(?=[A-Za-z]:)/, ''); } catch {
      // a folder that does not exist has no link of its own to follow and is judged where its nearest existing parent leads; one that exists is never judged by its spelling alone
      let exists = true;
      try { fs.lstatSync(dir); } catch (e) { exists = !(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')); }
      if (exists) return { ok: false, reason: 'the real target of a folder cannot be proven' };
      try {
        const there = p => { try { return Boolean(fs.lstatSync(p)); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return false; throw e; } };
        let parent = path.dirname(dir);
        while (path.dirname(parent) !== parent && !there(parent)) parent = path.dirname(parent);
        if (there(parent)) real = require('../../.ai/bin/lib/real-path.cjs').followedPathSync(parent).replace(/^\\\\\?\\(?=[A-Za-z]:)/, '');
      } catch { return { ok: false, reason: 'the real target of a folder cannot be proven' }; }
    }
    if (real && /^[\\/]{2}/.test(real)) return { ok: false, reason: 'a folder links to a network path' };
    let protectedDir;
    try { protectedDir = [dir, ...(real ? [real] : [])].some(p => require('../../.ai/bin/lib/protected-paths.cjs').isProtectedPath(p, { env })); } catch { return { ok: false, reason: 'the protected names of the host cannot be read' }; }
    if (protectedDir) return { ok: false, reason: 'a folder holds a protected name of the host' };
  }
  return { ok: true, dirs: dirs.map(d => d.replace(/\\/g, '/').replace(/\/+$/, '')) };
}
function kiloExtraRead(base, config, extraRead) {
  if (extraRead.length) {
    const isMap = v => v && typeof v === 'object' && !Array.isArray(v);
    if (base.permission !== undefined && !isMap(base.permission)) return { ok: false, reason: 'KILO_CONFIG_CONTENT permission is not an object' };
    const own = base.permission && base.permission.external_directory;
    if (own !== undefined && !isMap(own)) return { ok: false, reason: 'KILO_CONFIG_CONTENT permission.external_directory is not a pattern map' };
    const allowed = { ...(own || {}) };
    for (const dir of extraRead) { allowed[`${dir}/*`] = 'allow'; allowed[`${dir.replace(/\//g, '\\')}\\*`] = 'allow'; }
    config.permission = { ...(base.permission || {}), external_directory: allowed };
  }
  return { ok: true, value: JSON.stringify(config) };
}
function kiloExtraReadText(dirs) { return ` You may also READ (never write) these folders named by the task: ${dirs.join(', ')}.`; }
// The provider is the first segment of the kilo model in any case, after outer blanks, with / or \ as the separator; a DeepSeek model of
// another provider (nvidia/deepseek-ai/...) is not the paid route. -> { refused } | { note } | null
function paidDeepSeek(o, env) {
  if (o.client !== 'kilo' || String(o.model || '').trim().split(/[\\/]/)[0].toLowerCase() !== 'deepseek') return null;
  if (env.ALLOW_PAID_DEEPSEEK === '1') return null;
  const why = String(env.PAID_DEEPSEEK_LAST_RESORT || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (why) return { note: `PAID-DEEPSEEK last resort: ${why.slice(0, 200)}` };
  return { refused: `PAID-DEEPSEEK REFUSED model=${o.model}: the paid DeepSeek route is the lowest priority; use another route of the required class, or name the last resort in PAID_DEEPSEEK_LAST_RESORT; nothing was started` };
}
// -> 2 when an option refuses the launch (the line is said), else 0; o.extraRead becomes the checked folder list
function kiloOptionRefusal(o, env, say, error) {
  if (o.extraRead !== undefined) {
    const extra = o.client === 'kilo' ? extraReadDirs(o.extraRead, env) : { ok: false, reason: 'only a kilo seat takes it' };
    if (!extra.ok) { say(`EXTRA-READ REFUSED reason=${extra.reason}; nothing was started`); return 2; }
    o.extraRead = extra.dirs;
    const merged = kiloSeatConfig(env, o.extraRead);
    if (!merged.ok) { error(`KILO REFUSED reason=${merged.reason}; the extra read folders cannot be allowed; nothing was started`); return 2; }
  }
  const paid = paidDeepSeek(o, env);
  if (paid && paid.refused) { say(paid.refused); return 2; }
  if (paid && paid.note) say(paid.note);
  return 0;
}
// The served model of a kilo seat comes from the export of the one session its JSON event stream names: every event carries the session id,
// and `kilo export SESSION` prints that stored session after the seat ended (served-model.cjs checks the export against the stream again).
// The export starts no seat: it sends no prompt and calls no provider, so it is not a launch of the spawn point (seat-failover spawnClient
// decides routes for launches; deciding again here would print a second SEAT-SPAWN line for a seat that already ended). The bytes are only
// searched for that ASCII id here; a stream with no id or with two ids exports nothing (the served model stays unknown with its reason).
function kiloSessionId(stdout) {
  if (!Buffer.isBuffer(stdout)) return null;
  const ids = new Set([...stdout.toString('latin1').matchAll(/"sessionID":"(ses_[A-Za-z0-9]{6,64})"/g)].map(m => m[1]));
  return ids.size === 1 ? [...ids][0] : null;
}
// The timeout of spawnSync ends the process it started (cmd.exe) and leaves the client below it running. A process whose parent is that pid
// and that was created while the run lasted is a child of the run: each is stopped with its tree. An unreadable process table is said, never hidden.
// A child without a readable start time cannot be told from a reused pid: it is named and left alone.
function timedOutChildren(rows, pid, at, end) {
  const children = rows.filter(p => p.ppid === pid);
  return { left: children.filter(p => p.created >= at && p.created <= end), undated: children.filter(p => !Number.isFinite(p.created)) };
}
function stopTimedOut(pid, at, say) {
  if (process.platform !== 'win32' || !pid) return;
  try {
    const end = Date.now(), { left, undated } = timedOutChildren(require('../../.ai/bin/operator/processes.cjs').processTable(), pid, at, end);
    for (const p of left) childProcess.spawnSync('taskkill', ['/T', '/F', '/PID', String(p.pid)], { windowsHide: true, timeout: 15000 });
    const kept = left.filter(p => require('../../.ai/bin/lib/owned-temp.cjs').pidAlive(p.pid));
    say(`SEAT-TIMEOUT-STOP stopped=${left.length - kept.length}${kept.length ? ` not-stopped=${kept.map(p => p.pid).join(',')}; end them by hand` : ''}`);
    if (undated.length) say(`SEAT-TIMEOUT-STOP start-unknown=${undated.map(p => p.pid).join(',')}; not stopped: look whether this seat left them running`);
  } catch (e) { say(`SEAT-TIMEOUT-STOP unknown reason=${e.code || 'error'}; look for a client process this seat left running`); }
}
function kiloExport(o, stdout, spawnSync) {
  const id = o.client === 'kilo' && !String(o.model).startsWith('external/') ? kiloSessionId(stdout) : null;
  if (!id) return undefined;
  try {
    const r = spawnSync('cmd.exe', ['/c', 'kilo', 'export', id], { cwd: o.worktree, encoding: 'buffer', windowsHide: true, timeout: 60000, maxBuffer: 268435456 });
    return r && r.status === 0 && Buffer.isBuffer(r.stdout) ? r.stdout : undefined;
  } catch { return undefined; }
}

// Export only the session of this completed Go run, from the home the seat ran in (env). This invokes no provider.
function opencodeExport(o, stdout, spawnSync, env) {
  const route = require('../../.ai/bin/lib/opencode-route.cjs');
  const id = o.client === 'opencode' && route.isGo(o.model) && route.describe(o.model) ? kiloSessionId(stdout) : null;
  if (!id) return undefined;
  try {
    const r = spawnSync('cmd.exe', ['/c', 'opencode', 'export', id], { env, cwd: o.worktree, encoding: 'buffer', windowsHide: true, timeout: 60000, maxBuffer: 268435456 });
    return r && r.status === 0 && Buffer.isBuffer(r.stdout) ? r.stdout : undefined;
  } catch { return undefined; }
}

// mcode: the git runner of the outside guard: the closed environment and no hooks, like every git call of the launcher; the guard itself
// pins the git directory and the work tree of the checkout it reads and lists its whole index (the buffer holds a large listing)
function mcodeGitOf(spawn) {
  return (root, args) => noHooksSpawn(spawn)('git', args, { cwd: root, encoding: 'utf8', env: repoPaths.closedGitEnv(process.env), maxBuffer: 268435456 });
}

// P13 for the farm receipt (FARM-RECEIPT-AUTHOR-2.0.3): where no author-check receipt of the head exists at all and ruleGates.precert.farmReceipts is configured,
// the receipt a launch rests on is the green full farm run of lib/farm-author-receipt.cjs. Its digest binds the head, the plan, every farm record the landing
// reader read and the listings it read. The precert step pins the answer its gate accepted (accepted, with the base the gate resolved); without it the farm is read
// here with the base resolved as the precert gate resolves it (the stated ref, else the merge base with the integration branch: cert-economy baseOf). The start
// reads the farm again with the pinned base and compares, as it reads a local receipt again, so a farm result changed, added or turned red between the gate and
// the start refuses the start. A refused farm answer pins nothing. -> { ok, hex, head, farm: true, base, records } or { ok: false, reason, problem }.
function farmDigest({ worktree, head, farmReceipts, base, accepted, git }, deps) {
  const resolved = accepted ? { ok: Boolean(base), sha: base } : require('./cert-economy.cjs').baseOf(worktree, base, git, deps.fs || fs);
  const answer = accepted || (deps.farmReceipt || require('../../.ai/bin/lib/farm-author-receipt.cjs').farmReceipt)({ config: farmReceipts, root: worktree, sha: head, ...(resolved.ok ? { base: resolved.sha } : {}), git });
  const hex = answer && !answer.problem ? shaHex(answer.digest) : null;
  // plan: the name of the green run the reader accepted (the digest binds it); the records may name more plans of the head than that one
  return hex ? { ok: true, hex, head: answer.head, farm: true, base: resolved.ok ? resolved.sha : undefined, records: answer.records, ...(typeof answer.plan === 'string' ? { plan: answer.plan } : {}) }
    : { ok: false, reason: 'RECEIPT_UNAVAILABLE', problem: (answer && answer.problem) || 'the farm answer carries no digest' };
}

module.exports = { GIT_NO_HOOKS, noHooksSpawn, certReportTemplate, economyPacketText, DEFAULT_RUNTIME, CODEX_APPROVAL_ENV, codexSeatApproval, value, options, effortFor, buildInvocation, seatMcpPlan, writeSeatMcpLine, observeInjection, main, cli, splitPrecert, precertStep, undeliveredStep, launchOnce, reportVerdict, gateReportVerdict, reportPinName, taskPinGate, receiptDigest, farmDigest, packetGuard, isPacketSecretRefusal, packetSecretRefusal, pinRefusal, pinLine, LATER_STEPS, gateStop, gateRefusal, shaHex, checkReport, snapshotReports, vibeMaxTurns, vibeTurnLimit, wakeupToolCall, WAKEUP_TOOLS, kiloSeatConfig, extraReadDirs, paidDeepSeek, kiloSessionId, kiloExport, opencodeExport };
module.exports.authorMarkerName = authorMarkerName;
module.exports.authorAttempt = authorAttempt;
module.exports.pinFarmReceipt = pinFarmReceipt;
module.exports.timedOutChildren = timedOutChildren;
if (require.main === module) process.exitCode = cli(process.argv.slice(2));
