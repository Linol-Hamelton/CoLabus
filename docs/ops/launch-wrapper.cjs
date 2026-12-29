'use strict';
// launch-wrapper: the one way to start a certifier, fixer or any agent session.
// run: claim the stream, run the launch gate (registry tip and pins), start the command, tee its output, and on EVERY exit path write a terminal marker
// (DONE or FAILED with exit code, the last 20 lines and a failure class) and release the claim. watch: find launches whose processes are gone without a
// terminal marker and mark them FAILED (the "died silently" case). status: list running and finished launches.
//   node docs/ops/launch-wrapper.cjs run --stream S --owner O --name N --worktree W [--ttl MIN] [--engine legacy|dispatch]
//        [--pin-files a,b] [--certifier] [--log FILE] [--no-gate] [--runtime DIR] [--registry FILE] [--claims FILE] [--repo DIR]
//        [--stall-seconds N] [--hard-seconds N] [--role R] [--tier T1..T9] [--client C --model M --effort E] [--task T]
//        [--route-state ROUTE_ID [--route-override "<owner act>"]] [--seat-cap N] [--client-cap N] [--slot-wait-min M] [--slot-poll-sec S]
//        [--caps FILE] [--launch-role author|certifier|pre-review|unknown] [--idle-minutes N] [--idle-kill-minutes M] -- <command> [args...]
//   node docs/ops/launch-wrapper.cjs watch [--runtime DIR] [--grace-min 5] [--now ISO] [--claims FILE] [--registry FILE] [--repo DIR]
//   node docs/ops/launch-wrapper.cjs status [--runtime DIR] [--repo DIR]
//   node docs/ops/launch-wrapper.cjs verify --name N [--runtime DIR] [--repo DIR] [--timeout SEC] [--poll SEC] [--settle SEC] [--since ISO] [--out FILE]
// LAUNCH-RELIABILITY (no seat dies or idles unseen):
// - seats: the claim, the launch gate and the release name the launch (--seat NAME of ops-guard), so a seat that ends releases only its
//   own seat of the stream's claim and never the claim of a sibling seat of the same stream (finding 3).
// - spawn proof (finding 1): the running record carries spawnProof: "seat-spawn-line" when the child is a kernel seat launcher
//   (cert-launch, run-client by the closed entry grammar of the route gate) under a route record, else "none". The wrapper reads
//   the child's SEAT-SPAWN decision line and the named refusal lines of the launchers (PRECERT_REFUSED, ROUTE_REFUSED, ...) and keeps them as
//   seatSpawn and refusal in the running and terminal records. `verify` waits for that proof (or for the refusal, the end or the timeout) and
//   prints the real state: VERIFY-OK only after the admitted SEAT-SPAWN line of a live launch (or, with spawnProof none, a live launch that
//   stayed up for --settle seconds); VERIFY-REFUSED, VERIFY-DEAD, VERIFY-ENDED or VERIFY-TIMEOUT otherwise.
// - precert (finding 4): a --certifier launch whose child is NOT cert-launch (the operator's kilo, kimi or claude seat runners) and names
//   the head it certifies (--expect-sha, the subject cert-launch gates too) passes the same precert gate as cert-launch (cert-launch.cjs precertStep, .ai/bin/lib/precert-facts.cjs) before the claim, with the same
//   --precert-base/-prev/-journal/-override grammar read from the child command (seat-failover splitPrecert); the wrapper removes those
//   items from such a child command. cert-launch keeps its own gate, so it is never run twice.
// - role (finding 5): --launch-role states the role of the seat once; a cert-launch child that states none gets it appended, a child that
//   states another is a usage error (exit 2). Without it the role is the child's --launch-role, else
//   unknown (gated as a certifier, no silent default).
// - idle (finding 6): with no child output line and no worktree change for --idle-minutes (default 30, 0 = off) the wrapper prints
//   SEAT-IDLE and records idle in the running record (a client that waits for a permission prompt looks exactly like this from outside);
//   with --idle-kill-minutes M (default 0 = off) it stops the child tree after M minutes of it and the launch ends FAILED class IDLE.
//   A FAILED launch that was idle at its end and has no more specific class is IDLE too.
// - classes (findings 2 and 7): TRANSPORT_EXHAUSTED (the child printed SEAT-RETRY-EXHAUSTED: the bounded retry of seat-failover ran out)
//   and WAKEUP_TOOL (the child printed WAKEUP_TOOL client=: the client called its wakeup or pause tool and its run ended there).
// Operator layer: this wrapper is the standard way to start an executor or a reviewer in a
// project (.ai/docs/CLI-AGENTS.md). `run` registers the wrapper and child PID, the worktree, the task (--task T, else the stream) and the
// start time in NAME.running.json; `status` adds to every line what .ai/bin/operator/layer.cjs computes from those records: the
// state (alive, stalled = alive with no file change in the worktree beyond the idle threshold of the route, dead = gone without a
// terminal record, exited), the handoff (pending until the operator accepts the result with layer.cjs accept), the last file change
// and the last commit of the worktree. Those are the only source of the "process alive" and "last change" columns of an operator report.
//   node docs/ops/launch-wrapper.cjs selftest
// Commit detection (WARN-only): `run` (--worktree is mandatory, exit 2 without it) snapshots HEAD and the current branch ref of that worktree before the
// child starts and after it exits (foreign branches and tags never count); when either moved it prints `WARN agent-committed head-before=<sha> head-after=<sha> refs-changed=N` and records the fact in the terminal
// record's `note` (a launch-record/1 field). The snapshot note itself is advisory; the author end contract below separately decides success.
// Exit of `run`: the command's code, except failed author ends return 1 and an eligible single recovery returns its own result; 3 on a gate refusal, 2 on usage errors.
// Exit of `watch`: 1 when it marked at least one silent death, else 0. The marker files live in the runtime directory of the MAIN checkout:
// <name>.running.json, <name>.terminal.json and <name>.marker.txt (one line `NAME_DONE exit=N end=ISO` or `NAME_FAILED exit=N class=C end=ISO`).
// G7: a terminal attempt also writes <name>.launch.json via the canonical launch-record/1 builder.
// Pass that file to cert-count --launch; report/receipt and served-model gates remain mandatory.
// --engine dispatch (opt-in; the default legacy keeps the direct-spawn path untouched): the command runs through the L4 executor
// (.ai/bin/protocol-dispatch/executor.cjs executeAttempt) in a per-launch scratch git workdir, under the single liveness (idle 10 min,
// hard 120 min, wake budget 3, own output only), the identity lease (PID + creation time; the lease lives with the executor logs under
// .ai/runtime/dispatch-wrapper in the repo runtime) and the leaf-first stop. The marker, running/terminal records, claims, exit codes and
// the commit check keep their legacy shapes. The executor's own semantics apply unchanged: the credential-stripped child environment
// (executorEnv), the binary --version probe, the command-line safety checks and the scope stop on the scratch workdir. A kill by the
// liveness rules is a FAILED marker (exit none, class STALL or INTERRUPTED) and exit code 1, like a legacy signal kill.
// Per-launch temp isolation (layer 2): before the claim, `run` resolves the work root (docs/ops/lib/work-root.cjs:
// PROTOCOL_WORK_ROOT, else COLABS_TMP_ROOT, else the protocol-manifest.json "workRoot" key, else <drive of the repository>:/ColabsTmp (for example <drive>:/ColabsTmp),
// else the OS temp dir) and REFUSES to start (exit 3, a named reason and the recovery line, nothing created: no claim, no temp dir, no file) when that root does not
// exist or sits on the system drive without PROTOCOL_WORK_ROOT_ON_SYSTEM_DRIVE=1 (the single-drive-host opt-in). After the gate, `run` creates <root>/<launch name> and
// gives the child TEMP, TMP, TMPDIR and the toolchain caches (npm_config_cache, PYTHONPYCACHEPREFIX, XDG_CACHE_HOME, NODE_COMPILE_CACHE when already set) pointing
// inside it. The directory carries its launch marker (written and read only by docs/ops/lib/launch-marker.cjs). When the child ends (any exit class, a liveness kill included) the
// wrapper removes it if it lies strictly under the root and carries its marker. After a FAILED launch it is kept for 12 hours instead (marker keepUntil) and the terminal
// record's `tempDir` field says so; the temp retention of the operator removes it later (it allows the same root: lib/tmp-root.cjs). A seat that cannot run delete commands therefore leaves nothing behind.
// --name is checked before anything is created (no claim, no temp dir, no file): at most 64 characters of letters, digits, dot, dash, underscore; no leading or trailing dot; no
// reserved Windows device name (exit 2). Any exception after the claim was taken still writes the terminal record, releases the claim and settles the temp dir (kills a started child).
// --stall-seconds N / --hard-seconds N (engine dispatch only, default off) replace the idle window (10 min) and the hard ceiling (120 min) of that
// run, like the same flags of protocol-dispatch.cjs run; without them the defaults above apply. They exist for short probes and for pilots that want a
// tighter idle limit; they never loosen a rule on their own, the wake budget and the own-output rule are unchanged.
// Cost record: the failure classes of the terminal record include NO_VERDICT (cert-launch printed report=NO_VERDICT: the report has no closed
// verdict token) and TURN_LIMIT (vibe stopped on its turn limit); the last `USAGE ...` line the child printed (tokens and cost basis, cert-launch.cjs
// prints it when the client told its tokens) is copied into the terminal record as `usage`. The wrapper itself reads no client output beyond that.
// Resolver shadow (PROTO-DEC-0143 item 3): after the gate and before the child starts, `run` asks resolver-shadow.cjs what the
// resolver would choose for the stated --role and --tier (task class) against the operator's --client/--model/--effort, and keeps the
// answer as the `resolver` field of the running and terminal records (and one line of <runtime>/resolver-shadow/). Without --tier the
// field records the error task-class-missing. It never changes the command, the exit code or the gate, and a failure never blocks.
// Route gate: EVERY `run` takes the route step FIRST after the
// argument checks (before the quota hook, the work root, the claim, the ops-guard gate, the launch directory, the records and the child). The route is
// the row of docs/ops/route-state.json named by --route-state ID, or else the row the gate derives from the client and model of the launch
// (route-gate.cjs deriveRoutes: the record is the only table). The client and model of the launch are the wrapper's --client and --model, else the
// --client and --model the child command names after -- (cert-launch and the operator's seat scripts state them there); two different
// values of one name are refused (ROUTE_MISMATCH). The child command is read through the closed entry grammar of a seat launcher (route-gate.cjs
// launchEntry): a seat launcher started as node [--no-warnings | --require VALUE] [--] SCRIPT is decided on the pair it starts first,
// and a command that cannot be shown not to run one is refused (ENTRY_FORM_REFUSED). the route gate (checkRoute) reads the record only through its strict reader,
// runs the one live probe of the route check when the record holds no fresh probe (never for a scarce route) and REFUSES with exit 3, a named reason and
// nothing created when the route failed its probe, is unknown or stale, or contradicts the client or model of the launch. --route-state,
// --route-override, --client and --model may each be given once (a repeat is a usage error, exit 2). --route-override "<owner act>" applies only to
// the overridable reasons (never to a failed route); the decision is printed (ROUTE-GATE ...) and kept as the `routeGate` field of the running and
// terminal records. TRANSITION (PROTO-DEC-0240 item 2): a launch whose client and model match no row is admitted while the record does not carry
// coverage.complete; its records carry routeGate decision=transition naming the missing route, and the same line goes to stderr after the quota step
// when the client of the launch is known. A launch without a known client keeps its output byte identical to the launch before this step
// (the quota tests hold the quota-off path to that); its decision lives in its records. A host project of the pilot kit that
// keeps no docs/ops/route-state.json records routeGate { applied: false, reason: ROUTE_STATE_ABSENT }, with the gate module or without it; a named route there,
// or a missing module beside a present record, is refused with ROUTE_GATE_ERROR. OK_ROUTE_STATE_FILE names another record file (the tests that run
// the wrapper as a child process); the decision then records and prints that file. PROBE ROOT (PROTO-DEC-0240 item 3): the step resolves the probe
// root of the route check (OK_PROBE_TEMP, else a probe folder outside the launch roots), refuses ROUTE_PROBE_ROOT when it lies inside a launch root (the repository, .ai/runtime, the
// state directory, the claims directory, the work root) or a launch root is unresolved, creates it, and runs the gate with TEMP/TMP/TMPDIR of this
// process set to it: the live probe's sandbox and the helper the strict reader compiles once per process on Windows land there, never in the OS temp.
// - idle of a reader seat, READINGS-BY-VERDICT (measure A2 of release 2.0.3): a reader seat (--certifier, or the role certifier or pre-review) for which the caller
//   states neither idle option is flagged after READER_SILENCE_MINUTES (15); a reader flagged idle prints SEAT-ROUTE-SILENT with its
//   client and model and the closed reason READER_SILENT, and its running and terminal records carry idle.reason READER_SILENT. The seat
//   wrapper replaces the silent reader once through the ordinary selection and launch gates, after its own child is confirmed gone.
//   A written verdict prevents replacement; progress and report reads are rechecked at stop and spawn. Refusals stay recorded.
//   The watcher relays the mark and replacement result. An explicit idle option of the caller wins.
// The sign and the doors of a dry run (rule 1 to 3 of lib/dry-run.cjs). The doors stand below every module of this process,
// so this module is loaded before any other.
const dry = require('./lib/dry-run.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync, ChildProcess } = require('node:child_process');
const { configuredTmpRoot, resolveTmpRoot, driveRootCandidate } = require('./lib/tmp-root.cjs');
const workRoot = require('./lib/work-root.cjs');
const writeBoundary = require('./lib/write-boundary.cjs');
const phases = require('../../.ai/bin/lib/launch-phases.cjs');
const seatPersistence = require('./lib/seat-persistence.cjs');
const seatEnd = require('./lib/seat-end.cjs');
// An author ends as done only with its own closing marker and fresh, authenticated
// journal Evidence. Blocked, no-work and partial are failed outcomes regardless
// of a zero client exit. Only no-work can recover, once, through another proven
// selection route; the original failure and both attempt identities remain visible.
// The route gate is loaded at run time from a resolved path: it is operator tooling of this repository (ROUTE-STATE and the probe of the route check),
// not part of the require() closure the pilot kit ships into other projects (docs/ops/pilot-install.cjs follows literal relative requires only).
const ROUTE_GATE_MODULE = path.join(__dirname, '..', '..', 'tools', 'operator-knowledge', 'route-gate.cjs');
const ROUTE_STATE_FILE = path.join(__dirname, 'route-state.json');
const ROUTE_STATE_FILE_ENV = 'OK_ROUTE_STATE_FILE';
const ROUTE_STATE_ABSENT = Object.freeze({ schema: 'route-gate/1', applied: false, reason: 'ROUTE_STATE_ABSENT' });
// The wrapper's own decision, handed to the child for the spawn point of the SAME client and model (docs/ops/seat-failover.cjs spawnClient,
// routeDecision): the ok live probe of this launch and the owner override given to this launch. Every other decision hands nothing: the
// variable is then not set (a child environment without a decision stays byte identical), and an empty value clears only a decision
// inherited from an outer launch. The spawn point decides every spawn itself; this only spares it a second probe.
const ROUTE_DECISION_ENV = 'OK_ROUTE_DECISION';
// The seat policy of the launch (item 5.9). OK_SEAT_POLICY_FILE names another policy file for
// the tests that run the wrapper as a child process (the same pattern as OK_ROUTE_STATE_FILE).
const SEAT_POLICY_FILE_ENV = 'OK_SEAT_POLICY_FILE';
const seatPolicy = require('../../.ai/bin/lib/seat-policy.cjs');
const seatSlots = require('../../.ai/bin/lib/seat-slots.cjs');
function handedDecision(g) {
  if (!g || g.applied !== true || g.decision !== 'allowed' || typeof g.client !== 'string' || typeof g.model !== 'string') return '';
  const probe = g.probe && g.probe.source === 'live' && g.probe.ok === true ? { ok: true, at: g.probe.at } : null;
  const override = g.override && typeof g.override.act === 'string' ? g.override.act : null;
  return probe || override ? JSON.stringify({ client: g.client, model: g.model, route: g.route, probe, override }) : '';
}
// The inputs of the route step; each may be given once (PROTO-DEC-0240 item 1: a repeated route flag is refused).
const ONCE = new Set(['--route-state', '--route-override', '--client', '--model', '--proxy-wait-min', '--task-file', '--proxy-attempt', '--selection-child']);
const LAUNCH_ROLES = ['author', 'certifier', 'pre-review', 'unknown'];

// A fresh launch owns its record mode; an author's nested launch must not
// inherit a certifier mode (including a differently cased Windows env name).
function recordModeEnv(parent, certifier) {
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) => key.toUpperCase() !== 'PROTOCOL_HANDOFF_MODE'));
  if (certifier) env.PROTOCOL_HANDOFF_MODE = 'certifier-validator-only';
  return env;
}

// Every seat queues local test drivers; a case variant cannot disable the switch.
function localTestEnv(parent = {}) {
  const env = Object.fromEntries(Object.entries(parent).filter(([key]) => key.toUpperCase() !== 'PROTOCOL_HEAVY_GATE'));
  env.PROTOCOL_HEAVY_GATE = '1';
  return env;
}

const { launchNameProblem, launchOutcome, MAX_NAME_LENGTH, FILE_CLOCK_SLACK_MS, refusalDetails, REFUSAL: LAUNCHER_REFUSAL, classify: refusalClass } = require('../../.ai/bin/lib/launch-name.cjs');
const GUARD = path.join(__dirname, 'ops-guard.cjs');
const INTERRUPTED_CODES = new Set([3221225786, 137, 143, -1073741510, 130]);

// The caller's GIT_* location variables never choose the repository, the main checkout or the head a launch works on.
function git(cwd, args) { const r = dry.git(spawnSync, args, { cwd, encoding: 'utf8', windowsHide: true, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() }); return { code: r.status, out: (r.stdout || '').trim() }; }
function mainRoot(repo) { const c = require('../../.ai/bin/repo-paths.cjs').commonDir(repo); return c.ok ? c.root : path.resolve(repo); }
// The live row of the stream when a repin moved it along this seat's own commits while the seat ran (the author-launch repin, or an
// operator repin of every live row to its branch tip, writes the sha cell in place): every other cell equal to the row captured at
// the start and its sha a descendant of the captured one. The end then refreshes from that row; any other change still refuses.
function repinnedCandidate(guard, file, stream, worktree, before) {
  if (!before || !Array.isArray(before.cells)) return null;
  let now;
  try { now = guard.captureAuthorCandidate(file, stream); } catch { return null; }
  if (now.sha === before.sha || now.branch !== before.branch || now.cells.length !== before.cells.length) return null;
  if (!now.cells.every((cell, i) => i === 2 || cell === before.cells[i])) return null;
  return git(worktree, ['merge-base', '--is-ancestor', before.sha, now.sha]).code === 0 ? now : null;
}

// Kernel identity follows its manifest. A nested Git repository without its own
// kernel must not borrow the ancestor host's client authority or runtime state.
function kernelRoot(folder) {
  const start = path.resolve(folder);
  const find = from => {
    for (let at = from; ; at = path.dirname(at)) {
      try {
        const st = fs.lstatSync(path.join(at, 'protocol-manifest.json'));
        if (!st.isFile() || st.isSymbolicLink()) throw new Error('kernel manifest is not a plain file');
        // A temp/work-root manifest outside a repository does not make every
        // repository below it a nested host. Ancestor authority belongs to a
        // checkout root; an explicitly named manifest root remains usable.
        if (at === from) return at;
        const top = git(at, ['rev-parse', '--show-toplevel']);
        if (top.code === 0 && path.relative(path.resolve(top.out), at) === '') return at;
      } catch (e) { if (!['ENOENT', 'ENOTDIR'].includes(e.code)) throw e; }
      if (path.dirname(at) === at) return null;
    }
  };
  const host = find(start) || find(mainRoot(start));
  if (!host) return { root: start, nested: null };
  const top = dry.git(spawnSync, ['-C', start, 'rev-parse', '--show-toplevel'], {
    env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv(), encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  if (top.error || top.status !== 0) return { root: host, nested: null };
  const repo = path.resolve(top.stdout.trim());
  const rel = path.relative(host, mainRoot(repo));
  return { root: host, nested: rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? repo : null };
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// The seat policy of the launch. The canonical file is the policy of the MAIN checkout, so
// every worktree of the repository reads the same policy and a closed policy cannot be
// bypassed by a missing file in another tree.
// -> { ok: true, policy, file, now } | { ok: false, code, detail, file }
// An absent canonical file is an UNCONFIGURED host (no cap at all). An absent or broken file
// that was NAMED (--caps or the test injection) is a refusal: never "uncapped".
function seatPolicyState(o, deps = {}) {
  const envBase = deps.env || process.env;
  const now = (deps.now || Date.now)();
  const main = mainRoot(path.resolve(o.repo || o.worktree || process.cwd()));
  const canonical = seatPolicy.canonicalFile(main);
  const injected = typeof envBase[SEAT_POLICY_FILE_ENV] === 'string' && envBase[SEAT_POLICY_FILE_ENV].trim()
    ? envBase[SEAT_POLICY_FILE_ENV].trim() : null;
  const named = o['caps'] !== undefined ? o['caps'] : null;
  const read = seatPolicy.resolvePolicy({ canonical, named, injected, now });
  if (!read.ok) return { ok: false, code: read.code, detail: read.detail, file: read.file, now };
  return { ok: true, policy: read.policy, file: read.file, now };
}

// The final count and the publication of a running record are one transaction.
// A contender waits outside the lock and re-reads policy on every admission.
// claimUntil (ms): the end of the ttl of the claim this launch already holds; the wait ends one poll and one
// minute before it, so a claim never lapses while its launch waits here.
const TRANSIENT_ADMISSION = new Set(['REGISTRY-BUSY', 'SEAT-ROOT-BUSY']);
async function admitAndPublish(o, deps, runtime, publish, claimUntil = null) {
  const started = Date.now();
  const waitMs = Number(o['slot-wait-min'] ?? 45) * 60000;
  const pollMs = Number(o['slot-poll-sec'] ?? 20) * 1000;
  for (;;) {
    let result;
    try { result = seatSlots.withAdmission({ runtimeDir: runtime, repo: path.resolve(o.repo || process.cwd()),
      inject: seatSlots.injectedRoots(deps.env || process.env), seat: { name: o.name, worktree: o.worktree ? path.resolve(o.worktree) : null },
      caps: require('../../.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps(), ...(deps.admission || {}) }, () => {
      const fresh = seatPolicyState(o, deps);
      if (!fresh.ok) throw Object.assign(Error(fresh.code), { code: fresh.code });
      const caps = seatCapsOf(o, fresh.policy, fresh.now);
      if (caps.zero || caps.expiredReason) throw Object.assign(Error(caps.expiredReason || 'SLOT_CAP_ZERO'), { code: caps.expiredReason || 'SLOT_CAP_ZERO' });
      return { ...caps, policy: fresh.policy, now: fresh.now };
    }, publish); }
    catch (error) {
      if (!TRANSIENT_ADMISSION.has(error.code)) throw error;
      result = { ok: false };
    }
    if (result.ok) return result.value;
    if (Date.now() - started >= waitMs || (claimUntil !== null && Date.now() + pollMs + 60000 >= claimUntil)) throw Object.assign(Error('SLOT_TIMEOUT'), { code: 'SLOT_TIMEOUT' });
    await sleep(pollMs);
  }
}

// The caps of the launch: the policy and the CLI cap. The CLI cap only TIGHTENS: it never
// reopens a zero and never reopens an expired cap.
function seatCapsOf(o, policy, now) {
  const patterns = require('../../.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps().clients;
  // Resolve the full command before its runtime record keeps only command[0].
  const rawClient = o.client || childClient(o) || seatSlots.recordedClient({ command: o.command || [], model: o.model }, o.name, patterns);
  const client = seatSlots.canonicalClient(rawClient, patterns);
  const model = o.model || childOption(o.command || [], 'model');
  const route = seatPolicy.routeOf(policy, client, model);
  const caps = seatPolicy.effectiveCaps(policy, { client, route, model }, now);
  const cliTotal = o['seat-cap'] !== undefined ? Number(o['seat-cap']) : null;
  const cliClient = o['client-cap'] !== undefined ? Number(o['client-cap']) : null;
  const total = seatPolicy.tighter(caps.total, cliTotal);
  const clientCap = seatPolicy.tighter(caps.client, cliClient);
  return { total, client: clientCap, clientName: client, model, route: caps.route, routeName: route, groups: caps.groups, expired: caps.expired, expiredReason: caps.expiredReason,
    zero: total === 0 || clientCap === 0 || caps.route === 0 || caps.groups.some(group => group.cap === 0) };
}

// K5-enf cut version: HEAD and the current branch ref of the launched worktree ONLY (never the shared refs directory, so a foreign branch or a tag cannot count).
// Two git commands: `rev-parse HEAD`, then `symbolic-ref -q --short HEAD` (+ `rev-parse` of that ref when attached). Detached HEAD: branch null, HEAD only.
// Returns null when git cannot answer (not a repository, unborn HEAD, no git).
function snapshot(dir) {
  try {
    const head = git(dir, ['rev-parse', 'HEAD']);
    if (head.code !== 0 || !head.out) return null;
    const sym = git(dir, ['symbolic-ref', '-q', '--short', 'HEAD']);
    if (sym.code !== 0 || !sym.out) return { head: head.out, branch: null, branchOid: null };
    const branch = `refs/heads/${sym.out}`;
    const oid = git(dir, ['rev-parse', branch]);
    return oid.code === 0 && oid.out ? { head: head.out, branch, branchOid: oid.out } : null;
  } catch { return null; }
}
// Pure: null when nothing moved, else { headBefore, headAfter, changedRefs } (changedRefs holds at most the current branch ref; empty for a detached-HEAD move).
function compareSnapshots(before, after) {
  if (!before || !after) return null;
  const headMoved = before.head !== after.head;
  const branchMoved = before.branch !== after.branch || before.branchOid !== after.branchOid;
  if (!headMoved && !branchMoved) return null;
  const changedRefs = branchMoved ? [...new Set([before.branch, after.branch].filter(Boolean))].sort().slice(0, 1) : [];
  return { headBefore: before.head, headAfter: after.head, changedRefs };
}
// null when nothing moved; the string `snapshot-unavailable` when a snapshot failed; else { line, note }.
function commitNote(before, after) {
  if (!before || !after) return 'snapshot-unavailable';
  const d = compareSnapshots(before, after);
  if (!d) return null;
  return { line: `WARN agent-committed head-before=${d.headBefore} head-after=${d.headAfter} refs-changed=${d.changedRefs.length}`, note: `agent-committed head-before=${d.headBefore} head-after=${d.headAfter} refs-changed=${d.changedRefs.join(',') || '-'}` };
}
// Round tfa8: a declared Task-Facts scope narrower than what the launch committed is a named finding of the
// seat end, never a silent pass. No declared scope says nothing here (the intake named it); never blocks.
// Round tfa14: an author seat carries its prompt only as a pin file (tools/operator/seats.cjs: --pin-files <prompt>;
// the operator shape: --pin-files <launcher>,<prompt>), so without a named task file the first pin file that declares a scope is read.
function scopeNote(o, dir, detected) {
  try {
    const scope = require('../../tools/assign/declared-scope.cjs');
    const read = name => { const file = path.resolve(dir, name); return fs.statSync(file).size > 200 * 1024 ? null : fs.readFileSync(file, 'utf8'); };
    const named = o['task-file'] || childOption(o.command || [], 'task-file') || childOption(o.command || [], 'prompt-file');
    let text = null;
    if (named) text = read(named);
    else for (const pin of (o['pin-files'] || '').split(',').filter(Boolean)) {
      try { const t = read(pin); if (t !== null && scope.declared(t)) { text = t; break; } } catch { /* an unreadable pin file declares nothing */ }
    }
    if (text === null || !scope.declared(text)) return null;
    let changed = [];
    if (detected === 'snapshot-unavailable') changed = null;
    else if (detected && detected.note) {
      const m = /head-before=([a-f0-9]{40}) head-after=([a-f0-9]{40})/.exec(detected.note);
      const r = m && git(dir, ['diff', '--name-only', '--no-renames', '-z', m[1], m[2], '--']);
      changed = r && r.code === 0 ? r.out.split('\0').filter(Boolean) : null;
    }
    return scope.seatFinding(text, changed);
  } catch { return null; }
}

function parseArgs(argv) {
  const o = { _: [] };
  const flags = new Set(['--certifier', '--no-gate', '--cycle-control', '--dry-run']);
  flags.add('--proxy-continue');
  const valued = new Set(['--task', '--stream', '--owner', '--name', '--worktree', '--ttl', '--engine', '--pin-files', '--log', '--runtime', '--registry', '--claims', '--repo', '--grace-min', '--now', '--stall-seconds', '--hard-seconds', '--role', '--tier', '--client', '--model', '--effort', '--quota-request', '--route', '--route-state', '--route-override', '--seat-cap', '--client-cap', '--slot-wait-min', '--slot-poll-sec', '--caps', '--launch-role', '--idle-minutes', '--idle-kill-minutes', '--timeout', '--poll', '--settle', '--since', '--out']);
  for (const key of ['--proxy-wait-min', '--task-file', '--proxy-attempt', '--selection-base', '--selection-child', '--deviation-reason', '--confirm-model']) valued.add(key);
  // The operator's choice from the list of five (an owner rule of the assignment layer): the rank taken (0 when none fitted) and its reason code.
  // The declared kind of the round and the ref of a merge round (an owner rule of the assignment layer): checked by the intake before the launch.
  for (const key of ['--choice-rank', '--choice-reason', '--round-kind', '--merge-ref']) valued.add(key);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.command = argv.slice(i + 1); break; }
    if (flags.has(a)) o[a.slice(2)] = true;
    // ASSIGN-EXECUTION R1: the launch asks to be assigned; only the value auto exists (checked at the start of runLaunch)
    else if (a === '--assign') { if (Object.hasOwn(o, 'assign')) return { error: 'repeated option --assign' }; if (typeof argv[i + 1] !== 'string' || argv[i + 1].startsWith('--')) return { error: 'option --assign needs a value' }; o.assign = argv[++i]; }
    else if (valued.has(a)) {
      if (ONCE.has(a) && Object.hasOwn(o, a.slice(2))) return { error: `repeated option ${a} (the route step takes one value)` };
      if (ONCE.has(a) && (typeof argv[i + 1] !== 'string' || !argv[i + 1].trim() || argv[i + 1].startsWith('--'))) return { error: `option ${a} needs a value (the route step takes one value)` };
      o[a.slice(2)] = argv[++i];
    }
    else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else o._.push(a);
  }
  return o;
}

// LAUNCH-RELIABILITY: WAKEUP_TOOL (cert-launch printed WAKEUP_TOOL client=: the client called its wakeup or pause tool) wins over NO_VERDICT,
// the run ended there; TRANSPORT_EXHAUSTED (seat-failover printed SEAT-RETRY-EXHAUSTED: the bounded transport retry ran out) wins over TRANSPORT.
// APPROVAL_STALL is the line a launcher prints when a failed client run ends on a permission prompt (docs/ops/approval-stall.cjs); it wins over NO_VERDICT.
// QUOTA_REACHED is the line a launcher prints when the seat ended on a quota error of its client (the closed formats of the accounting quota reader); it wins over NO_VERDICT.
function classify(exitCode, signal, text) {
  if (signal || INTERRUPTED_CODES.has(exitCode)) return 'INTERRUPTED';
  const mcode = /^MCODE_FAILURE class=(CONTENT|STALL|TURN_LIMIT|UNKNOWN|INTERRUPTED|TRANSPORT|NO_VERDICT)$/m.exec(text);
  if (mcode) return mcode[1];
  if (/^OPENCODE_FAILURE class=STALL reason=seat-timeout$/m.test(text)) return 'STALL';
  if (/^OPENCODE_FAILURE class=NO_VERDICT reason=(?:external-directory-rejected|permission-rejected)$/m.test(text)) return 'NO_VERDICT';
  if (/^SERVED_MODEL_MISMATCH requested=\S+ served=\S+ source=\S+ class=SERVED_FAMILY_MISMATCH;/m.test(text)) return 'SERVED_FAMILY_MISMATCH';
  if (/^SERVED_MODEL_MISMATCH requested=/m.test(text)) return 'SERVED_MODEL_MISMATCH';
  if (/^WAKEUP_TOOL client=/m.test(text)) return 'WAKEUP_TOOL';
  if (/^TURN_LIMIT client=/m.test(text)) return 'TURN_LIMIT';
  if (/^APPROVAL_STALL client=/m.test(text)) return 'APPROVAL_STALL';
  if (/^QUOTA_REACHED client=/m.test(text)) return 'QUOTA';
  if (/\breport=NO_VERDICT\b/.test(text)) return 'NO_VERDICT';
  if (/^SEAT-RETRY-EXHAUSTED /m.test(text)) return 'TRANSPORT_EXHAUSTED';
  if (/\b429\b|rate.?limit|quota|insufficient (credit|funds)|exhausted/i.test(text)) return 'QUOTA';
  if (/\b401\b|\b403\b|unauthori[sz]ed|invalid api key|forbidden/i.test(text)) return 'AUTH';
  if (/EPIPE|broken pipe|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|loadCodeAssist|eligibility|network|\bEOF\b/i.test(text)) return 'TRANSPORT';
  return 'UNKNOWN';
}

// LAUNCH-CONCURRENCY: the records go into .ai/runtime, where every launch and seat writes and lists, and the guarded publish
// pins that directory with an exclusive handle; its own ladder gives up after about four seconds of EBUSY, EPERM or EACCES,
// and launches prepared in parallel keep the directory busy longer than that. Only such a busy pin or busy rename (nothing
// published, no temp file left) is tried again, whole, with a jittered pause up to one minute; any other refusal throws at once.
const busyWait = { now: () => require('node:perf_hooks').performance.now(), sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) };
const WRITE_BUSY_DEADLINE_MS = 60000, WRITE_BUSY_MAX_PAUSE_MS = 1000;
const busyRefusal = r => Boolean(process.platform === 'win32' && r && r.ok === false && ['directory-pin-failed', 'rename-failed'].includes(r.reason)
  && ['EBUSY', 'EPERM', 'EACCES'].includes(r.detail) && !r.tempLeft && !(r.remains && r.remains.length));
// writeDeadline(): the one clock of one record write (lcc14p F1). inTime() stands immediately before every guarded call of
// the write: writeJson calls it before the directory preparation and before the publish call, and path-safe calls it
// before every pin attempt, before the publication (the temp file is written, its rename has not begun) and before every
// later rename attempt. At or after the deadline it throws WRITE_DEADLINE and stays late: that call is not started,
// path-safe removes its temp file, nothing is published and the write refuses by name, wherever the time went (a pause, a
// preparation, a pin, a temp file, a failed rename). Between a passed gate and its system call only the path checks of that
// same path-safe attempt remain, and a synchronous call that began in time is never cut short: a publication that began
// in time is reported as published. So one write waits at most the deadline plus the one call in flight.
// waitIfBusy(r): true after a pause when r is such a busy refusal and time is left, else false (r is the answer). The pause
// never reaches past the deadline (the remaining time rounds down; under 1 ms there is no pause) and the clock is read
// again after it, whatever the wakeup overshoot.
function writeDeadline() {
  const started = busyWait.now();
  let attempt = 0;
  const left = () => WRITE_BUSY_DEADLINE_MS - (busyWait.now() - started);
  const gate = {
    late: false,
    inTime() {
      if (left() > 0) return;
      gate.late = true;
      throw Object.assign(Error('the deadline of the record write has passed'), { code: 'WRITE_DEADLINE' });
    },
    waitIfBusy(r) {
      if (!busyRefusal(r)) return false;
      const step = Math.min(50 * (2 ** Math.min(attempt++, 5)), WRITE_BUSY_MAX_PAUSE_MS);
      const pause = Math.min(Math.ceil(step / 2 + Math.random() * step / 2), Math.floor(left()));
      if (!(pause >= 1)) return false;
      busyWait.sleep(pause);
      return left() > 0;
    },
  };
  return gate;
}
function writeJson(file, obj) {
  const atomicPaths = require('../../.ai/bin/lib/path-safe.cjs');
  const root = path.dirname(file);
  const deadline = writeDeadline();
  // One record write owns one directory (lcc14p F2): the device and inode its first directory preparation returned, not the
  // spelling. sameDirectory(real) binds that identity once and is asked again after every later preparation and by path-safe
  // immediately before the publication (which itself holds the directory to one identity from its pin to its rename), so a
  // retry never publishes into another directory under the same path: it refuses WRITE_DIRECTORY_CHANGED.
  let owned = null, moved = false;
  const sameDirectory = real => {
    const now = fs.lstatSync(real, { bigint: true });
    if (owned === null) owned = now;
    if (now.dev === owned.dev && now.ino === owned.ino) return;
    moved = true;
    throw Object.assign(Error('the directory of the record write changed'), { code: 'WRITE_DIRECTORY_CHANGED' });
  };
  const gates = { onBeforePinAttempt: deadline.inTime, onBeforeRenameAttempt: deadline.inTime,
    onTempWritten: ({ target }) => { sameDirectory(path.dirname(target)); deadline.inTime(); } };
  // guarded(code, call): one guarded call behind the clock gate. A call the gate or the identity check stopped, here or
  // inside path-safe (which answers it with a refusal and no publication), refuses the write by name.
  const guarded = (code, call) => {
    let r = null;
    try { deadline.inTime(); r = call(); } catch (e) { if (!deadline.late && !moved) throw e; }
    const reason = moved ? 'WRITE_DIRECTORY_CHANGED' : deadline.late ? 'WRITE_DEADLINE' : null;
    if (reason) throw Object.assign(Error(`${code} reason=${reason}`), { code });
    return r;
  };
  // An identity that cannot be read is no identity: it answers like a failed pin (busy waits, anything else refuses).
  const prepare = () => {
    const made = atomicPaths.mkdirGuarded(path.parse(root).root, root, { onBeforePinAttempt: deadline.inTime });
    if (!made.ok) return made;
    try { sameDirectory(made.real); } catch (e) { if (moved) throw e; return { ok: false, reason: 'directory-pin-failed', detail: String(e && e.code) }; }
    return made;
  };
  for (;;) {
    const directory = guarded('wrapper-directory-refused', prepare);
    if (deadline.waitIfBusy(directory)) continue;
    if (!directory.ok) throw Object.assign(Error('wrapper-directory-refused'), { code: 'wrapper-directory-refused' });
    const published = guarded('wrapper-write-refused', () => atomicPaths.writeAtomicGuarded(file, Buffer.from(JSON.stringify(obj, null, 2) + '\n'), { root, ...gates }));
    if (deadline.waitIfBusy(published)) continue;
    if (!published.ok || published.closeError) throw Object.assign(Error('wrapper-write-refused'), { code: 'wrapper-write-refused' });
    return;
  }
}
function ensureWritable(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const probe = path.join(dir, `.probe-${process.pid}-${Date.now()}`);
  fs.writeFileSync(probe, '');
  fs.unlinkSync(probe);
}
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

function guardArgs(o, extra) {
  const a = [GUARD, ...extra];
  for (const k of ['registry', 'claims', 'repo']) if (o[k]) a.push(k === 'registry' ? '--file' : `--${k}`, o[k]);
  return a;
}
const guard = (o, extra) => spawnSync(process.execPath, guardArgs(o, extra), { encoding: 'utf8', windowsHide: true });

// ---- per-launch temp isolation ----
// The root resolution (COLABS_TMP_ROOT, else <drive>:/ColabsTmp, else the OS temp dir) lives in lib/tmp-root.cjs.
// Pure: null when the name is fit to become a file name and a directory name on every platform, else the reason it is refused.
// Refused: empty, over MAX_NAME_LENGTH, anything but letters, digits, dot, dash and underscore (so no separator, drive letter or space),
// a leading dot (`.`, `..`, `...`, `.hidden`, `..-x`), a trailing dot (Windows drops it, two names would meet), and a reserved Windows device name.
// A fresh directory for this launch (docs/ops/lib/work-root.cjs). A same-named directory (kept after an earlier failed launch) is never reused or removed here: the new one gets a suffix.
// The leaf rule stays the wrapper's own: the bare launch name, colabs-launch-<name> only in the OS-temp fallback; the kernel launchers use the colabs-launch- leaf on every root.
// Every cache directory the child environment names is created fresh and exclusively inside the per-launch directory (an existing cache path is refused, never reused).
function prepareLaunchTmp(name, root, wrapperPid, io = fs, seat = null) {
  const bad = launchNameProblem(name);
  if (bad) throw new Error(bad);
  const lt = workRoot.prepareLaunchDir(name, root, wrapperPid, io);
  try { workRoot.prepareCacheDirs(lt.dir, process.env, io); }
  catch (e) { e.launchTmp = lt; e.tempDir = workRoot.finishLaunchTmp(lt, true, 'CACHE_PREPARE_FAILED'); throw e; }
  // The shared cache of the two large downloads and the data home of a class K client (work-root.cjs seatExtras): only when the caller names the seat.
  if (seat) {
    try { const x = workRoot.seatExtras({ dir: lt.dir, repo: seat.repo, client: seat.client, env: process.env, io, name, rootKind: root.kind }); Object.assign(lt, { seatEnv: x.env, lease: x.lease, notes: x.notes }); }
    catch (e) { e.launchTmp = lt; e.tempDir = workRoot.finishLaunchTmp(lt, true, 'CACHE_PREPARE_FAILED'); throw e; }
  }
  return lt;
}
const launchTmpEnv = (lt, baseEnv = process.env) => (lt ? workRoot.launchWorkEnv(lt.dir, baseEnv, lt.seatEnv) : {});
const { finishLaunchTmp } = workRoot;
const tempLine = t => (t && t.action === 'kept' ? `TEMP kept ${t.path}: ${t.reason}\n` : '');

// Every field this wrapper writes into a running or terminal record is listed in seatSlots.RECORD_FIELDS, which the cycle reader
// accepts exactly: a new record field is added to that list in the same change that writes it.
const { seatMarker } = require('../../.ai/bin/lib/seat-marker.cjs');
// A line of a refused receipt pin can name a file: its cause carries up to three farm records or a folder. That text is for the console and
// the call file of the launch; a stored record keeps which refusal it was, through the mask of the gate diagnostics. Every other line is
// stored as it was printed, a line that only quotes the name of a frame among them: a frame begins its line.
const storedLine = line => (typeof line === 'string' && /^\s*(?:[A-Z0-9_.-]+_)?RECEIPT_PIN_(?:CAUSE|REFUSED)\b/.test(line)
  ? require('../../tools/gates/diagnostic.cjs').safeLine(line.replace(/(RECEIPT_PIN_CAUSE)\b[^]*$/, '$1 the text is on the console and in the call file')) : line);
function writeTerminal(runtime, name, base, result) {
  if (result.seatPersistence) base = { ...base, seatPersistence: result.seatPersistence };
  if (result.seatEnd) base = { ...base, seatEnd: result.seatEnd };
  if (result.candidateShaUpdate) base = { ...base, candidateShaUpdate: result.candidateShaUpdate };
  const ended = new Date().toISOString();
  const last = (result.lastLines || []).filter(l => l.trim()).at(-1) || '';
  const expected = `${base.completionMarker || name.toUpperCase()}_`;
  const routed = last.startsWith(expected) && /^(?:DONE|NO_VERDICT|SERVED_MODEL_MISMATCH) exit=(?:-?\d+|null)(?: report=(?:ok|NO_VERDICT))? route=([a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._:/-]{0,127})$/.exec(last.slice(expected.length));
  const terminal = { ...base, status: result.status, exitCode: result.exitCode, signal: result.signal || null, failureClass: ['FAILED', 'REFUSED'].includes(result.status) ? result.failureClass : null, reason: storedLine(result.reason) || null, endedAt: ended, wallSeconds: Math.round((Date.parse(ended) - Date.parse(base.startedAt)) / 100) / 10, lastLines: (result.lastLines || []).map(storedLine), ...(result.note ? { note: result.note } : {}), ...(result.tempDir ? { tempDir: result.tempDir } : {}), ...(result.usage ? { usage: result.usage } : {}), ...(result.seatSpawn ? { seatSpawn: result.seatSpawn } : {}), ...(result.refusal ? { refusal: { ...result.refusal, line: storedLine(result.refusal.line) } } : {}), ...(result.idle ? { idle: result.idle } : {}), ...(result.writeBoundary ? { writeBoundary: result.writeBoundary } : {}) };
  Object.assign(terminal, result.usageFields || { tokens: null, cost: { usd: null, basis: 'unknown', priceSnapshot: null, formula: null, reason: 'no structured usage frame from child' } });
  const refusal = terminalRefusal(terminal);
  if (!refusal) {
    delete terminal.refusal;
    delete terminal.launchRefusal;
  } else {
    terminal.launchRefusal = refusal.class ? refusal : refusalDetails(refusal.code, [refusal.line, ...terminal.lastLines].join('\n'));
  }
  if (routed) terminal.seatRoute = routed[1];
  if (routed && terminal.selectionShadow?.advice) {
    const cut = routed[1].indexOf(':');
    const actual = { client: routed[1].slice(0, cut), model: routed[1].slice(cut + 1), effort: null };
    const original = terminal.selectionShadow.advice;
    const match = require('../../.ai/bin/lib/selection-metrics.cjs').compareRoutes(original.recommended, actual);
    const changed = require('../../.ai/bin/lib/selection-metrics.cjs').compareRoutes(original.actual, actual) === false;
    terminal.selectionShadow = { ...terminal.selectionShadow, advice: { ...original, actual,
      deviationReason: match === true ? 'recommendation-followed' : changed ? 'actual-route-changed' : original.deviationReason } };
  }
  writeJson(path.join(runtime, `${name}.terminal.json`), terminal);
  const token = base.completionMarker || name;
  const line = terminal.status === 'DONE' ? `${token}_DONE exit=${terminal.exitCode} end=${ended}` : `${token}_${terminal.status === 'REFUSED' ? 'REFUSED' : 'FAILED'} exit=${terminal.exitCode === null ? 'none' : terminal.exitCode} class=${terminal.failureClass} end=${ended}`;
  fs.appendFileSync(path.join(runtime, `${name}.marker.txt`), `${line}${routed ? ` route=${routed[1]}` : ''}\n`, 'utf8');
  const running = readJson(path.join(runtime, `${name}.running.json`));
  if (running) writeJson(path.join(runtime, `${name}.running.json`), { ...running, ended });
  return terminal;
}

function markClaimReleased(runtime, name, startedAt) {
  const file = path.join(runtime, `${name}.running.json`);
  const running = readJson(file);
  if (running && running.startedAt === startedAt) {
    try { writeJson(file, { ...running, claimReleasedAt:new Date().toISOString() }); }
    catch { process.stderr.write(`CLAIM_RELEASE_RECORD_FAILED name=${name}\n`); }
  }
}

// The route gate (PROTO-DEC-0240). It runs for EVERY launch before anything of the launch exists and writes nothing: a refusal leaves no claim,
// no record, no temp dir and no file. The time is read once here and handed to the gate; the record file, the probe dependencies, the gate module
// and the time come from deps for the tests only. -> { code: null | 2 | 3, record, notice } where record is the routeGate field of the launch
// records and notice is the transition line the caller prints to stderr after the quota step (null when there is nothing to print).
function routeGateStep(o, deps, readOnly = false) {
  const out = deps.routeGate?.say || (s => process.stdout.write(`${s}\n`));
  const error = deps.routeGate?.error || (s => process.stderr.write(`${s}\n`));
  const gd = deps.routeGate || {};
  const envBase = deps.env || process.env;
  const visible = (v, n) => String(v).replace(/[^\x20-\x7e]/g, '?').slice(0, n);
  const named = o['route-state'] !== undefined;
  const moduleFile = gd.module || ROUTE_GATE_MODULE;
  const fromEnv = typeof envBase[ROUTE_STATE_FILE_ENV] === 'string' && envBase[ROUTE_STATE_FILE_ENV].trim() ? path.resolve(envBase[ROUTE_STATE_FILE_ENV].trim()) : null;
  const recordFile = gd.recordFile ? path.resolve(gd.recordFile) : fromEnv || path.join(mainRoot(path.resolve(o.repo || o.worktree || process.cwd())), 'docs', 'ops', 'route-state.json');
  // A host project that keeps no ROUTE-STATE record has no route to check, whether the pilot kit installed the gate module or not.
  if (!named && !fromEnv && !fs.existsSync(recordFile)) return { code: null, record: { ...ROUTE_STATE_ABSENT }, notice: null };
  let routeGate;
  try { routeGate = require(moduleFile); } catch (e) {
    out(`ROUTE-GATE REFUSED reason=ROUTE_GATE_ERROR route=${named ? visible(o['route-state'], 64) : 'none'} detail=the route gate module cannot be loaded here (${(e && e.code) || 'error'}); nothing was started`);
    return { code: 3, record: null, notice: null };
  }
  if (named) {
    const idBad = routeGate.routeIdProblem(o['route-state']);
    if (idBad) { error(idBad); return { code: 2, record: null, notice: null }; }
  }
  const overrideBad = routeGate.overrideProblem(o['route-override']);
  if (overrideBad) { error(`--route-override: ${overrideBad}`); return { code: 2, record: null, notice: null }; }
  // The launch roots (PROTO-DEC-0240 item 3): every directory this launch writes to - the repository, .ai/runtime, the state directory, the claims
  // directory and the work root. An unresolved work root stays null and the probe root is refused rather than guessed.
  const launchRoots = (() => {
    const repo = path.resolve(o.repo || o.worktree || process.cwd());
    const shared = path.join(mainRoot(repo), '.ai', 'runtime');
    const roots = [repo, shared, path.resolve(o.runtime || shared)];
    if (o.claims) roots.push(path.dirname(path.resolve(o.claims)));
    let dir = null;
    try { dir = workRoot.resolveWorkRoot(repo, envBase, deps.fs || fs).dir || null; } catch { dir = null; }
    roots.push(dir);
    return roots;
  })();
  const recordPart = recordFile === ROUTE_STATE_FILE ? '' : ` record=${visible(recordFile, 200)}`;
  const refuse = (code, detail) => {
    out(`${routeGate.decisionLine({ allowed: false, refusal: { code, detail: visible(detail, 300), overridable: false }, record: null, route: null }, o['route-state'])}${recordPart}`);
    return { code: 3, record: null, notice: null };
  };
  // The client and model of the launch (PROTO-DEC-0240 item 1): the wrapper's own --client and --model, else the ones the child command names
  // (the kernel launcher cert-launch takes them, and the operator's seat scripts state them only there). The child command is
  // read only by the one reader the seat launchers use (routeGate.launchIdentity: --client VALUE and --client=VALUE; a repeat, a missing value
  // or another spelling is ROUTE_ARGS_REFUSED). A wrapper value that differs from the child's contradicts it and is refused (ROUTE_MISMATCH).
  // The child command is read through the closed entry grammar of a seat
  // launcher (routeGate.launchEntry): a launcher (cert-launch, the operator's run-client, by the real path of its script) is
  // decided on the pair it starts first, any other command on the pair it states, and a
  // command that cannot be shown NOT to run a launcher (a Node option outside the list, a launcher named outside the script position) is
  // refused ENTRY_FORM_REFUSED, all before the claim.
  // Everything the step reads and may write lives in the probe root, which lies outside every launch root (routeGate.inProbeRoot, the one
  // function the launchers' route decisions use too): the sandbox of a live probe, and the private helper compile of the shared strict
  // reader on Windows (.ai/bin/lib/read-handle.cjs; a warm verified cache compiles nothing, the cache lives in the user profile).
  // For the step the OS temp of this process IS the probe root, so a launch
  // writes nothing to the OS temp and nothing under a launch root before its decision.
  let scoped;
  try {
    const inspect = probeRoot => {
      const child = routeGate.launchEntry(o.command, { cwd: deps.cwd || process.cwd() });
      if (child.problem) return { refusal: [child.code, `the child command: ${child.problem}`] };
      const identity = {};
      const from = [];
      for (const name of ['client', 'model']) {
        const flag = `--${name}`;
        // The wrapper's own value is visible ASCII, as the one reader requires of the child's
        if (o[name] !== undefined && !/^[\x21-\x7e]+$/.test(o[name])) return { refusal: ['ROUTE_ARGS_REFUSED', `the launch: invalid-option-value option=${flag}`] };
        if (o[name] !== undefined && child[name] !== undefined && o[name] !== child[name]) return { refusal: ['ROUTE_MISMATCH', `the launch names ${flag} ${visible(o[name], 60)} and ${visible(child[name], 60)} (wrapper and child command must agree)`] };
        identity[name] = o[name] !== undefined ? o[name] : child[name];
        if (o[name] !== undefined) from.push(`wrapper-${name}`); else if (child[name] !== undefined) from.push(`command-${name}`);
      }
      let result;
      try {
        result = routeGate.checkRoute({ routeId: o['route-state'], client: identity.client, model: identity.model, now: gd.now || new Date().toISOString(), override: o['route-override'], ...(gd.economicAdvisory === true ? { economicAdvisory: true } : {}), ...(readOnly ? { liveProbe: false, ...(gd.recheck?.priorProbe ? { priorProbe: gd.recheck.priorProbe } : {}) } : {}) },
          { recordFile, probe: { ...(gd.probe || {}), probeTemp: probeRoot }, env: envBase, launchRoots });
      } catch (e) {
        result = { allowed: false, refusal: { code: 'ROUTE_GATE_ERROR', detail: visible((e && (e.code || e.message)) || e, 120), overridable: false }, record: null };
      }
      return { result, identity, from };
    };
    if (readOnly) {
      const probeRoot = gd.probe?.probeTemp || routeGate.probeRootFor(envBase);
      const problem = routeGate.probeRootProblem(probeRoot, launchRoots);
      scoped = problem ? { problem } : { value: inspect(probeRoot) };
    } else scoped = routeGate.inProbeRoot({ env: envBase, root: gd.probe?.probeTemp, launchRoots }, inspect);
  } catch (e) {
    return refuse('ROUTE_GATE_ERROR', visible((e && (e.code || e.message)) || e, 120));
  }
  if (scoped.problem) return refuse('ROUTE_PROBE_ROOT', scoped.problem);
  if (scoped.value.refusal) return refuse(...scoped.value.refusal);
  const { result, identity, from } = scoped.value;
  const line = `${routeGate.decisionLine(result, o['route-state'])}${recordPart}`;
  // Without the probe the only refusal is the probe it would run: the real launch runs it, so the dry run names it, never refuses.
  if (readOnly && !gd.recheck && !result.allowed && result.refusal?.code === 'ROUTE_STALE' && /this check runs no live probe$/.test(result.refusal.detail || '')) {
    return { code: null, record: null, notice: null, dynamic: `route=${visible(result.route || 'none', 64)} live-probe-needed` };
  }
  if (!result.allowed) { out(line); return { code: 3, record: null, notice: null }; }
  const record = { ...result.record, identityFrom: from, ...(recordPart ? { recordFile } : {}) };
  if (record.decision === 'transition') return { code: null, record: { ...record, line }, notice: identity.client !== undefined ? line : null };
  out(line);
  return { code: null, record, notice: null };
}

// Seat ledger (LAUNCH-RELIABILITY): every launch attempt that passed the pure checks before the claim is one line of
// <runtime>/seat-ledger.jsonl (append-only; .ai/bin/lib/rule-gates.cjs recordSeat): time, seat name, stream, client, model, route,
// outcome (done, failed, refused), the refusal or failure class and the exit code. A usage error (exit 2) is not an attempt, and a
// refusal of the route step, the quota step or the work root writes nothing (PROTO-DEC-0240: such a refusal creates no record or
// file of the launch); their named lines stay on stdout. Under node --test (NODE_TEST_CONTEXT) without --runtime the line is not
// written, so a test never writes into the live runtime.
const SLOT_OPTIONS = { 'seat-cap': [0, 999], 'client-cap': [0, 999], 'slot-wait-min': [0, 1440], 'slot-poll-sec': [1, 600] };
// A policy refusal (a closed cap, an expired cap) is not an attempt: it writes no ledger
// line, no claim, no temp dir and no running record (the same rule as the route, quota and work-root
// refusals); its only file is the REFUSED terminal record of refusedEnd (LAUNCH-OUTCOME-TRUTH), and RUNTIME_CWD and SEAT_DOMAIN write none.
const PURE_REFUSALS = new Set(['QUOTA', 'ASSIGN_DEFERRED', 'WORKROOT', 'SLOT_CAP_ZERO', 'SLOT_CAP_EXPIRED', 'SEAT_DOMAIN', 'PROXY_DOWN', 'PROXY_DOWN_TIMEOUT', 'RUNTIME_CWD']); // and every exit before trace.routePassed (the route step)
function proxyRuntime(repo) {
  try { return require('../../.ai/bin/operator/layer.cjs').loadSettings(repo).runtime; }
  catch { return '.ai/runtime'; }
}
// The one launch-record directory: run writes its records there and watch, status and verify read them there, so a host
// that configures the operator-layer runtime never has launches the readers cannot see. --runtime overrides it for all.
const recordsRuntime = o => {
  if (o.runtime) return path.resolve(o.runtime);
  const root = mainRoot(path.resolve(o.repo || process.cwd()));
  return path.resolve(path.join(root, proxyRuntime(root)));
};
// The client of the launch named in the child command, read by the one reader (route-gate launchIdentity, which is seat-failover
// identity). Explicit metadata remains readable without the optional live route gate.
// The module path is a parameter, so the product require closure classifies this load with routeGateStep's optional require(moduleFile).
const childClient = (o, moduleFile = ROUTE_GATE_MODULE) => {
  // Keep the canonical argv grammar even without the optional live route gate.
  const command = o.command || [], explicit = require('./seat-failover.cjs').identity(command);
  if (explicit.problem) return null;
  if (explicit.client !== undefined) {
    // Identity comes from argv; availability is decided by the host snapshot.
    return explicit.client;
  }
  try { const id = require(moduleFile).launchIdentity(command); return id && !id.problem && id.client ? id.client : null; } catch { return null; }
};
// The kernel seat launcher the child command starts (cert, fix or run-client), read by the closed entry grammar of the route gate
// (route-gate launchEntry: by the real path of the script in the script position); null for any other command or without the gate module.
const childLauncher = (o, moduleFile = ROUTE_GATE_MODULE) => { try { const e = require(moduleFile).launchEntry(o.command || [], { cwd: process.cwd() }); return e && !e.code && e.launcher ? e.launcher : null; } catch { return null; } };
// Optional host execution extension. Installed launchers keep the same inert
// path unless this launch explicitly asks for assignment.
const ASSIGN_EXECUTE_MODULE = path.join(__dirname, '..', '..', 'tools', 'assign', 'assign-execute.cjs');
function assignRuntimeStep(o, deps, kind, role) {
  return (deps.assignExecute || require(ASSIGN_EXECUTE_MODULE)).assignStep(o, assignmentDependencies(o, deps, kind, role));
}
function assignmentDependencies(o, deps, kind, role) {
  const api = deps.assignExecute || require(ASSIGN_EXECUTE_MODULE);
  const env = deps.env || process.env;
  const slotOptions = () => ({ repo: path.resolve(o.repo || process.cwd()), inject: seatSlots.injectedRoots(env),
    caps: require('../../.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps() });
  const activeSeats = () => {
    const seats = (deps.seatSlots || seatSlots).runningSeats(slotOptions());
    for (const warning of seatSlots.identityWarnings(seats)) (deps.say || console.log)(`ASSIGN WARN ${warning.code} seat=${JSON.stringify(warning.seat)} fix=${JSON.stringify(warning.fix)}`);
    return seats.map(s => ({ client: s.client, model: s.model,
      ...(s.client === seatSlots.UNKNOWN_CLIENT ? { name: s.name, root: s.root } : {}) }));
  };
  return { env, launcher: kind, role, intake: deps.intake, assertPath: deps.assertPath, activeSeats,
    readOnly: deps.readOnly === true,
    modeFile: deps.intake?.modeFile, say: deps.say || (s => process.stdout.write(`${s}\n`)),
    reserve: (r, file) => api.reserve(r, file, deps),
    recheck: (r, context) => {
      const candidate = api.inject(o, r);
      const p = seatPolicyState(candidate, deps);
      if (!p.ok) throw Error(p.code);
      const caps = seatCapsOf(candidate, p.policy, p.now);
      if (caps.zero || caps.expiredReason) throw Error(caps.expiredReason || 'SLOT_CAP_ZERO');
      const slots = (deps.seatSlots || seatSlots).slotState({ ...slotOptions(), policy: p.policy, now: p.now }, caps);
      if (!slots.free) throw Error('SLOT_TIMEOUT');
      // The spawn of the assign mode reads an absent or expired economic declaration as a mark, as its selection does.
      const gate = routeGateStep(candidate, { ...deps, routeGate: { ...deps.routeGate, say() {}, economicAdvisory: true } }, deps.readOnly === true);
      if (gate.code !== null || gate.record?.decision !== 'allowed') throw Error('route-gate-unproven');
      // A live route probe may refresh the record. Bind the assignment proof
      // to the bytes AFTER that gate, so its own refresh is not a control edit.
      const checked = require(ASSIGN_EXECUTE_MODULE).recheckLaunch(r, context, { ...deps, activeSeats: activeSeats() });
      const proxy = require('../../.ai/bin/ops-tools/proxy-health.cjs');
      const identity = proxy.route({ client: r.client, model: r.model, argv: candidate.command });
      const runtimeDir = path.resolve(o.runtime || path.join(mainRoot(slotOptions().repo), proxyRuntime(mainRoot(slotOptions().repo))));
      const config = require('../../.ai/bin/ops-tools/lib/config.cjs').load({ root: slotOptions().repo }).proxy;
      if (proxy.needsLocalProxy(identity) && !proxy.available(proxy.readState({ ...identity, runtimeDir, config }), proxy.config(config), context.now)) throw Error('PROXY_DOWN');
      return { ...checked, gate, caps: { client: r.client, clientCap: caps.client, running: slots.running, total: caps.total } };
    }, ...(deps.assignment || {}) };
}
// The version 2 path of the automatic assignment (tools/assign/assign-all-launch.cjs wrapperStep): the decision of every
// role gives the route. It returns null without a version 2 host declaration, and the version 1 step above runs unchanged.
// A copy without the module has no version 2 path; it is loaded from its resolved path.
const ASSIGN_ALL_LAUNCH_MODULE = path.join(__dirname, '..', '..', 'tools', 'assign', 'assign-all-launch.cjs');
const ASSIGN_ALL_INPUTS_MODULE = path.join(__dirname, '..', '..', 'tools', 'assign', 'assign-all-inputs.cjs');
function assignAllStep(o, deps, kind, role) {
  if (!fs.existsSync(ASSIGN_ALL_LAUNCH_MODULE)) return null;
  const api = require(ASSIGN_ALL_LAUNCH_MODULE);
  const modeFile = deps.assignAll?.modeFile ?? deps.intake?.modeFile ?? api.modeFileOf(o.worktree, deps.env || process.env);
  const seam = deps.assignAll?.inputs ? deps.assignAll : require(ASSIGN_ALL_INPUTS_MODULE).create({
    ...assignmentDependencies(o, deps, kind, role), modeFile, ...deps.assignAll });
  return api.wrapperStep(o, kind, role, { assignAll: { ...seam, modeFile } });
}
// Both option forms of a child argument (--key VALUE, --key=VALUE), the first one; the launchers refuse a repeat themselves.
// The intake questions of one launch, the same for the launch and for its dry run.
function selectionInputOf(o, roleOf) {
  const taskFile = o['task-file'] || childOption(o.command, 'task-file') || childOption(o.command, 'prompt-file') || (o['pin-files'] || '').split(',').filter(Boolean)[0];
  return { worktree: path.resolve(o.worktree), taskFile, name: o.name, stream: o.stream,
    base: o['selection-base'] || childOption(o.command, 'selection-base'), selectionChild: o['selection-child'],
    role: roleOf.assignmentRole || (roleOf.role !== 'unknown' ? roleOf.role : o.role || (o.certifier ? 'certifier' : 'unknown')) };
}
function intakeOptions(o, kind) {
  return { launcher: 'launch-wrapper', admissionLauncher: kind === 'cert' ? 'cert-launch' : null,
    deviationReason: o['deviation-reason'] || childOption(o.command, 'deviation-reason'),
    confirmModel: o['confirm-model'] || childOption(o.command, 'confirm-model'),
    choiceRank: o['choice-rank'] ?? childOption(o.command, 'choice-rank'), choiceReason: o['choice-reason'] || childOption(o.command, 'choice-reason'),
    roundKind: o['round-kind'] || childOption(o.command, 'round-kind'), mergeRef: o['merge-ref'] || childOption(o.command, 'merge-ref'),
    launchOwner: o.owner, ownerExplicit: Boolean(o.client || o.model || childOption(o.command, 'client') || childOption(o.command, 'model')),
    operator: { client: o.client || null, model: o.model || null, effort: o.effort || null },
    advisoryOperator: { client: o.client || childOption(o.command, 'client') || null, model: o.model || childOption(o.command, 'model') || null, effort: o.effort || childOption(o.command, 'effort') || null } };
}
// What the assignment layer would advise for this launch, for the dry run: one WOULD-ASSIGN line, then the list with the reason
// of every route it leaves out. Nothing is started and nothing is written: the intake and the bridge read the sign of the dry
// run themselves, and under it no record is made, the round index and the launch journal index are read and never saved and
// git compares the tree without refreshing its index file. The merge check of a merge round stores objects in the repository
// and has no reading form, so a dry run that names a merge ref is refused by its own line and the check is not run.
function wouldAssign(o, deps, { kind, roleOf, runtime }, say) {
  const line = (role, tier, first, reason) => say(`WOULD-ASSIGN role=${role} tier=${tier} first=${first} reason=${reason}`);
  let role = 'unknown';
  try {
    const input = selectionInputOf(o, roleOf), intake = deps.intake || {};
    role = input.role;
    const mode = require('../../tools/assign/host-mode.cjs').read(Object.hasOwn(intake, 'modeFile') ? intake.modeFile : undefined,
      intake.now ? Date.parse(intake.now()) : Date.now(), { worktree: input.worktree, env: intake.env });
    if (mode.mode === 'off') return line(role, 'unknown', 'none', `assignment-${mode.reason}`);
    let choices = null, mergeAsked = false;
    const treeFacts = (worktree, mergeRef, run, bases) => { mergeAsked ||= mergeRef !== undefined && mergeRef !== null && mergeRef !== ''; return (intake.treeFacts || require('../../tools/assign/round-kind.cjs').treeFacts)(worktree, undefined, run, bases); };
    const { taskFrame, selectionShadow } = require('../../tools/assign/launch-intake.cjs').capture({ ...input, ...intakeOptions(o, kind), say: () => {} },
      { ...intake, say: () => {}, runtimeDir: runtime, treeFacts, onChoices: list => { choices = list; } });
    if (mergeAsked) return line(taskFrame.role, 'unknown', 'none', 'dry-run-refused-merge-check-writes-objects');
    const first = choices?.advice;
    line(taskFrame.role, taskFrame.tier, first ? `${first.client}:${first.model}:${first.effort || 'unknown'}` : 'none',
      first ? `first-of-${choices.named}-list` : selectionShadow.advice?.reason || selectionShadow.reason || 'no-advice');
    for (const row of require('../../tools/assign/choice-list.cjs').lines(choices, Infinity)) say(row);
  } catch { line(role, 'unknown', 'none', 'advice-unavailable'); }
}
function childOption(command, key) {
  for (let i = 0; i < command.length; i++) {
    if (command[i] === `--${key}`) return typeof command[i + 1] === 'string' ? command[i + 1] : undefined;
    if (typeof command[i] === 'string' && command[i].startsWith(`--${key}=`)) return command[i].slice(key.length + 3);
  }
  return undefined;
}
// LAUNCH-RELIABILITY finding 5: the role of the seat. -> { role, inject } or { problem }. inject: append --launch-role to a cert-launch child.
function launchRole(o, kind) {
  const wrapperRole = o['launch-role'];
  const stated = childOption(o.command, 'launch-role');
  for (const [where, v] of [['--launch-role', wrapperRole], ['the child --launch-role', stated]]) {
    if (v !== undefined && !LAUNCH_ROLES.includes(v)) return { problem: `${where} must be one of ${LAUNCH_ROLES.join(', ')}` };
  }
  if (wrapperRole !== undefined && stated !== undefined && wrapperRole !== stated) return { problem: `--launch-role ${wrapperRole} and the child --launch-role ${stated} differ (state the role once)` };
  const role = stated || wrapperRole || 'unknown';
  const fixer = kind === 'cert' && require('./seat-failover.cjs').fixerPacket(o.command, role);
  return { role, ...(fixer ? { assignmentRole: 'fixer' } : {}), inject: kind === 'cert' && stated === undefined && wrapperRole !== undefined };
}
// LAUNCH-RELIABILITY finding 4: the precert gate of a --certifier launch whose child is not cert-launch (cert-launch runs its own).
// The subject is the one cert-launch gates: the head the child names with --expect-sha (every seat runner of the operator names it).
// A child that names no head certifies nothing and is not gated (precert { applied: false, reason: NO_EXPECT_SHA }); a head of --worktree
// that does not start with it is left to the child's own preflight, as in cert-launch. -> { code: null, command } (command: the child
// command without the precert items) or { code: 2|3 }. The gate module is the one of cert-launch, loaded by a computed path (the pilot kit
// ships no precert gate: without it the step records precert { applied: false, reason: PRECERT_GATE_ABSENT } and lets the launch go, as
// ROUTE_STATE_ABSENT does).
const CERT_LAUNCH_MODULE = path.join(__dirname, 'cert-launch.cjs');
// A dry run does not run the gate. The gate appends a row to the audit ledger of the runtime on every run and writes a call
// file when it refuses, and neither has a reading form; the dry run names the step among those it did not check, as the dry
// run of the certifier launcher does not run its own gate.
const PRECERT_NOT_RUN = command => ({ code: null, command, record: { applied: false, reason: 'DRY_RUN' } });
const laterSteps = context => (context?.pre?.record?.reason === 'DRY_RUN' ? ['precert-gate', ...WRAPPER_LATER] : WRAPPER_LATER);
function precertWrapperStep(o, kind, role, runtime, deps, say) {
  if (!o.certifier || kind === 'cert') return { code: null, command: o.command, record: null };
  let failover;
  try { failover = require(path.join(__dirname, 'seat-failover.cjs')); } catch { return { code: null, command: o.command, record: { applied: false, reason: 'PRECERT_GATE_ABSENT' } }; }
  const split = failover.splitPrecert(o.command);
  if (split.problem) { say(`PRECERT REFUSED reason=${split.problem}; nothing was started`); return { code: 2 }; }
  if (role === 'author' || role === 'pre-review') {
    // these roles have no precert step: only cert-launch delivers newer decision blocks (dcl14k2 F1)
    let own = null;
    try { own = require(deps.certLaunchModule || CERT_LAUNCH_MODULE); } catch { own = null; }
    if (own && typeof own.undeliveredStep === 'function' && dry.active()) return PRECERT_NOT_RUN(split.rest);
    const refused = own && typeof own.undeliveredStep === 'function' ? own.undeliveredStep({ worktree: path.resolve(o.worktree), name: o.name, role, runtime }, { say, spawnSync: deps.spawnSync || spawnSync, ...(deps.packetGate ? { packetGate: deps.packetGate } : {}) }) : null;
    if (refused !== null) return { code: refused };
    return { code: null, command: split.rest, record: { applied: false, reason: `ROLE_${role.toUpperCase().replace('-', '_')}` } };
  }
  const expect = childOption(split.rest, 'expect-sha');
  if (!expect) return { code: null, command: split.rest, record: { applied: false, reason: 'NO_EXPECT_SHA' } };
  let gate;
  try { gate = require(deps.certLaunchModule || CERT_LAUNCH_MODULE); } catch { return { code: null, command: split.rest, record: { applied: false, reason: 'PRECERT_GATE_ABSENT' } }; }
  if (dry.active()) return PRECERT_NOT_RUN(split.rest);
  const spawn = deps.spawnSync || spawnSync;
  const worktree = path.resolve(o.worktree);
  const head = (dry.git(spawn, ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() }).stdout || '').trim();
  const prompt = childOption(split.rest, 'prompt-file');
  const task = childOption(split.rest, 'task-file');
  const argv = ['--worktree', worktree, '--expect-sha', expect, '--name', o.name, '--launch-role', role, ...(prompt ? ['--prompt-file', prompt] : []), ...(task ? ['--task-file', task] : [])];
  const gateDeps = { runtimeDir: runtime, say, spawnSync: spawn, decisionsChannel: false, ...(deps.precertFacts ? { precertFacts: deps.precertFacts } : {}), ...(deps.kernelRoot ? { kernelRoot: deps.kernelRoot } : {}) };
  const refused = gate.precertStep(argv, split.opts, gateDeps);
  if (refused !== null) return { code: refused };
  return { code: null, command: split.rest, record: { applied: true, role, head },
    ...(gateDeps.receiptPin?.farm ? { pinFarm: () => gate.pinFarmReceipt(worktree, gateDeps.receiptPin, gateDeps) } : {}) };
}
// The child lines the wrapper reads for finding 1: the spawn decision of seat-failover spawnClient and the named refusals of the launchers.
const SPAWN_LINE = /^SEAT-SPAWN route=(\S+) decision=(allowed|transition|refused)\b/;
const REFUSAL_LINES = [
  [/^[A-Z0-9_.-]+_PRECERT_REFUSED\b|^PRECERT REFUSED\b/, 'PRECERT'],
  [/^(?:[A-Z0-9_.-]+_)?RECEIPT_PIN_REFUSED\b/, 'PRECERT'],
  [/^[A-Z0-9_.-]+_ROUTE_REFUSED\b|^SEAT-FAILOVER REFUSED\b/, 'ROUTE'],
  [/^[A-Z0-9_.-]+_DONE PREFLIGHT_FAIL\b/, 'PREFLIGHT_HEAD'],
  [/^(?:PACKET|EFFORT|KIMI|QWEN) REFUSED\b/, 'LAUNCHER'],
  [/^WORKROOT REFUSED\b/, 'WORKROOT'],
];
const { refusalRule, seatOf, terminalRefusal } = require('../../.ai/bin/ops-tools/lib/seat-watch.cjs');
function refusalOf(line) {
  const gate = /^ROUTE-GATE REFUSED reason=([A-Z][A-Z0-9_]*)(?:\s|$)/.exec(line);
  if (gate) return { code: gate[1], line: line.slice(0, 300) };
  for (const [re, code] of REFUSAL_LINES) if (re.test(line)) return { code, line: storedLine(line).slice(0, 300) };
  return null;
}
// Finding 6: the idle watchdog of a legacy launch. Activity is a child output line or a change in the worktree (the operator layer's own
// definition of the last change: .ai/bin/operator/layer.cjs treeFacts; asked only when the output has been silent past the threshold).
const IDLE_DEFAULT_MINUTES = 30;
const READER_SILENCE_MINUTES = 15;
const READER_ROLES = ['certifier', 'pre-review'];
function worktreeChange(dir) {
  try {
    const layer = require('../../.ai/bin/operator/layer.cjs');
    const facts = layer.treeFacts([dir]).get(dir);
    const c = facts && facts.change && facts.change.at ? facts.change.at : 0;
    const k = facts && facts.commit && facts.commit.at ? facts.commit.at : 0;
    return Math.max(c, k) || null;
  } catch { return null; }
}
// Stops the child and everything it started (the client under cert-launch): taskkill /T on Windows, else the child itself.
function stopTree(child, deps) {
  if (deps.stopTree) return deps.stopTree(child);
  if (process.platform === 'win32' && child.pid) { const r = spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, encoding: 'utf8' }); if (r.status === 0) return; }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}
// LAUNCH-OUTCOME-TRUTH (finding 11.595): a launch that ends before anything was spawned (a refusal of the preflight, the slot, the
// quota, the claim, the launch gate or the precert step, and an internal error before the spawn) leaves exactly one terminal
// record through writeTerminal, the writer of every terminal record: status REFUSED, failureClass the refusal class, reason the named
// refusal line, refusal { code, line }. The launch prints one line LAUNCH-RESULT started NAME PROOF when its seat starts (the admitted
// SEAT-SPAWN line of a kernel seat launcher, else the spawn of the child) or LAUNCH-RESULT refused NAME CLASS when it ends refused, and
// a refused launch exits non-zero. Without that record a missing terminal record looked like a live seat. A runtime that holds a running
// record of the name keeps the records of that other attempt (a live seat or the attempt its terminal closes): the refusal prints its
// line and writes no record over them. Usage errors before the name and the runtime are known print the line only, and so does a
// refusal of the route step (class ROUTE_REFUSED): PROTO-DEC-0240 items 1 and 3 keep a refused route free of any record or file.
// A refusal never creates the runtime directory and never writes into a runtime outside the admitted seat domain (SEAT_DOMAIN).
// The record goes only into a runtime that existed when the argument phase named it: a later step that creates the directory (the proxy
// health state of waitForProxy) does not open it to a refusal record. A launch from inside a runtime folder (RUNTIME_CWD) writes no record
// at all (RUNTIME-CWD-REFUSAL: before any claim, temp, record or spawn). The preflight reports every refused phase and its first one names
// the class, so the record also needs the cwd and domain phases passed and no refused route among the other phases (a launch refused for
// its arguments may name a runtime the domain step refused too). A dry run prints the same LAUNCH-RESULT line as the real launch.
const RESULT_LINES = 20;
const NO_RECORD = new Set(['ROUTE_REFUSED', 'SEAT_DOMAIN', 'RUNTIME_CWD']);
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
// The runtime of the launch records, with whether it existed before any step of this launch wrote (the first time it is named).
function noteRuntime(trace, runtime) {
  if (!runtime || trace.runtime === runtime) return;
  trace.runtime = runtime; trace.runtimeExisted = isDir(runtime);
}
function noteAdmission(trace, result) {
  if (['cwd', 'domain'].some(id => result.rows.find(r => r.id === id)?.state !== 'pass') || result.codes.some(c => NO_RECORD.has(c))) trace.noRecord = true;
}
// The resolver shadow tool of the intake, with its one line held in st.shadowLine instead of written at once (runLaunch flushShadow
// writes it, closeUnrecorded drops it). A tool without persist (a test stand-in) or one that cannot be loaded is left to the intake as before.
function heldShadow(injected, st) {
  let tool = injected;
  try { tool = tool || require('./resolver-shadow.cjs'); } catch { return injected; }
  if (typeof tool.persist !== 'function') return injected;
  return { ...tool, record: (input, d = {}) => { const line = tool.record(input, { ...d, write: false }); st.shadowLine = () => tool.persist(line, d); return line; } };
}
function outcomeSink(deps) {
  const lines = [];
  const keep = s => { for (const l of String(s).split(/\r?\n/)) if (l.trim()) lines.push(l.slice(0, 300)); if (lines.length > RESULT_LINES) lines.splice(0, lines.length - RESULT_LINES); };
  const say = s => { keep(s); if (deps.say) deps.say(s); else (deps.write || (x => process.stdout.write(x)))(`${s}\n`); };
  const error = s => { keep(s); (deps.error || (x => process.stderr.write(`${x}\n`)))(s); };
  return { lines, say, error, deps: { ...deps, say, error } };
}
// The named reason of a preflight refusal: the last line of the first refused phase, the phase that decides the exit and the class.
const firstRefusal = result => String(result.refused?.[0]?.refusal?.line || '').split(/\r?\n/).filter(l => l.trim()).at(-1)?.slice(0, 300) || null;
function launchResult(trace, say, state, name, why) {
  if (trace.launchResult) return;
  trace.launchResult = state;
  say(`LAUNCH-RESULT ${state} ${name && !launchNameProblem(name) ? name : '-'} ${String(why || 'UNKNOWN').replace(/[^A-Za-z0-9._:/=-]+/g, '_').slice(0, 80)}`);
}
function selectionForLaunch(intake, launchId, assignment, recheck) {
  const shadow = intake?.selectionShadow;
  const snapshot = intake?.admission || shadow?.admission;
  if (!snapshot) return shadow;
  const owner = require('../../.ai/bin/lib/selection-owner.cjs');
  const route = assignment?.route;
  const bound = owner.bindAdmission(snapshot, launchId, route, route ? 'kernel' : null);
  const admission = recheck ? owner.admissionRecheck(bound, assignment, recheck.refused) : bound;
  return owner.validAdmission(admission) ? { ...shadow, admission } : shadow;
}
// The stream of the launch in its journal row, so the lineage of a package joins every row of a launch (LINEAGE-JOIN-2.0.3); a
// name outside the record grammar is left out, as before, rather than making the whole row invalid for its readers.
function launchStream(stream) {
  return require('../../.ai/bin/accounting/launch-record-validate.cjs').FIELDS.stream[0](stream) ? { stream } : {};
}
// The roles a lineage reads as writers of a stream (tools/assign/launch-facts.cjs JOURNAL_WRITERS).
const WRITER_ROLES = new Set(['author', 'fixer', 'implementer']);
function refusedEnd(o, sink, trace, code, thrown, startedMs) {
  if (trace.launchResult || o['dry-run']) return;
  // The settled outcome survives a refused terminal write, and is shared by the legacy and dispatch return paths.
  if (trace.refused) { launchResult(trace, sink.say, 'refused', o.name, trace.refused); return; }
  if (code === 0 && !thrown) return;
  if (trace.terminal) {
    const refusal = terminalRefusal(trace.terminal);
    if (refusal) launchResult(trace, sink.say, 'refused', o.name, refusal.code || refusal.class);
    return;
  }
  if (trace.spawned) return;
  const cls = trace.refusal || (thrown ? 'WRAPPER_ERROR' : 'UNKNOWN');
  const named = trace.refusalLine || sink.lines.filter(l => /\bREFUSED\b|\bDEFERRED\b|nothing was started|^QUOTA |^run needs|^PROBLEM /.test(l)).at(-1) || sink.lines.at(-1) || (thrown ? `wrapper error: ${String(thrown.message || thrown).slice(0, 200)}` : cls);
  const env = trace.env || process.env;
  // A refusal creates no directory and writes nothing outside the admitted seat domain: no record into a runtime that does not exist
  // yet or that the domain step refused (SEAT_DOMAIN); those keep the line alone, like a usage error.
  const runtimeReady = !launchNameProblem(o.name) && trace.runtime && trace.runtimeExisted && !trace.noRecord && !NO_RECORD.has(cls) && isDir(trace.runtime);
  if (runtimeReady && !(!o.runtime && env.NODE_TEST_CONTEXT)) {
    try {
      if (fs.existsSync(path.join(trace.runtime, `${o.name}.running.json`))) sink.say(`TERMINAL kept name=${o.name}: the runtime holds the running record of another attempt of this name; no refused record is written over it`);
      else {
        const startedAt = new Date(startedMs).toISOString();
        const wrapperLaunchId = `${o.name}@${startedAt}`;
        const intake = trace.assignment?.intake;
        const shadow = selectionForLaunch(intake, wrapperLaunchId, trace.assignment?.record);
        const base = { name: o.name, stream: o.stream, task: o.task || o.stream, owner: o.owner, wrapperPid: process.pid, startedAt,
          ...(shadow?.admission ? { wrapperLaunchId, taskFrame: intake.taskFrame, selectionShadow: shadow } : {}),
          ...(o.command?.length && o.command[0] ? { command: String(o.command[0]) } : {}), client: o.client || childClient(o) || null, model: o.model || childOption(o.command || [], 'model') || null,
          ...(o.worktree ? { worktree: path.resolve(o.worktree) } : {}) };
        trace.terminal = writeTerminal(trace.runtime, o.name, base, { status: 'REFUSED', exitCode: Number.isInteger(code) ? code : null, signal: null, failureClass: cls,
          reason: named, lastLines: sink.lines.slice(), refusal: { code: cls, line: named } });
        if (shadow?.admission) {
          const writer = require('../../.ai/bin/launch-record.cjs');
          try {
            writer.writeLaunchRecord({ name: o.name, callerSession: o.owner, wrapperLaunchId, ...launchStream(o.stream),
              ...writer.recordPaths(base.worktree), client: base.client, model: base.model, effort: o.effort,
              startedAt, endedAt: trace.terminal.endedAt, exitCode: trace.terminal.exitCode, failureClass: 'UNKNOWN',
              taskFrame: base.taskFrame, selectionShadow: shadow }, {
              skipDue: true, ...(sink.deps.launchPendingDir ? { pendingDir: sink.deps.launchPendingDir } : {}),
            });
          } catch { sink.say('LAUNCH-RECORD-WRITE-FAILED'); }
        }
      }
    } catch (e) { sink.error(`launch-wrapper: terminal record not written: ${String((e && e.message) || e).slice(0, 160)}`); }
  }
  launchResult(trace, sink.say, 'refused', o.name, cls);
}
// The one place that decides whether this process is a dry run. Every step of the launch asks the sign itself (the intake,
// the bridge, the doors): no caller hands it on, so no step can be left without it.
async function run(o, deps = {}) {
  const leave = dry.enter(Boolean(o['dry-run']));
  try {
    if (o['dry-run']) dry.protect(...dryRoots(o, deps));
    const code = await launch(o, deps);
    return o['dry-run'] ? dryRefused(code, deps) : code;
  } finally { leave(); }
}
// The folders a dry run leaves as they are, named as the launch names them: the worktree, the Git folder of its repository
// (the folder of a linked worktree lies inside it), the runtime folder and the launch work root. A folder that cannot be named
// here is one the pre-check refuses.
function dryRoots(o, deps) {
  const roots = [], add = find => { try { const dir = find(); if (dir) roots.push(dir); } catch { /* the pre-check names what is wrong */ } };
  if (!o.worktree) return roots;
  const repo = () => kernelRoot(o.repo || o.worktree).root;
  add(() => path.resolve(o.worktree));
  add(() => { const c = require('../../.ai/bin/repo-paths.cjs').commonDir(path.resolve(o.worktree)); return c.ok ? c.dir : null; });
  add(() => path.resolve(o.runtime || path.join(mainRoot(repo()), proxyRuntime(mainRoot(repo())))));
  add(() => workRoot.resolveWorkRoot(repo(), deps.env || process.env, deps.fs || fs).dir);
  return roots;
}
// A write the doors refused in a dry run is a defect of the step that asked for it, whatever that step did with the error:
// each one is named here, and the dry run does not end clean.
function dryRefused(code, deps) {
  const refused = [...new Set(dry.refusals().map(r => `door=${r.door} what=${JSON.stringify(r.what)} detail=${JSON.stringify(r.detail)}`))];
  const say = deps.say || (s => (deps.write || (x => process.stdout.write(x)))(`${s}\n`));
  for (const line of refused) say(`DRY-RUN WRITE-REFUSED launch-wrapper ${line}; a dry run changes nothing, so the step that asked is a defect of the dry path`);
  return refused.length && code === 0 ? 3 : code;
}
async function launch(o, deps = {}) {
  const trace = { refusal: null, failureClass: null, routePassed: false, env: deps.env };
  const t0 = Date.now();
  const sink = outcomeSink(deps);
  let code, thrown = null;
  try {
    try { code = await require('../../.ai/bin/lib/decompose-supervisor.cjs').supervise(o, sink.deps, trace, runLaunch); }
    catch (e) { thrown = e; throw e; }
    finally { if (trace.assignment?.active && !trace.assignment.deferred) trace.assignment.cancel(trace.refusal || 'not-started'); }
    if (trace.assignment?.record && !trace.assignment.didSpawn() && code !== 4) {
      const reason = trace.refusal || 'launch-not-started';
      trace.refusal = 'ASSIGN_DEFERRED'; code = 4;
      sink.say(`ASSIGN-DEFERRED reason=${reason}; nothing was started`);
    }
  } finally {
    if (trace.releaseFarmReceipt) trace.releaseFarmReceipt();
    if (code === 0 && trace.refused) code = 3;
    refusedEnd(o, sink, trace, code, thrown, t0);
  }
  // a usage error of the wrapper ends before the route step; a child that exits 2 is a launch that ran and is recorded as failed;
  // a route refused by a recheck (trace.noRecord) writes no ledger line, as a route refused at the first check (PROTO-DEC-0240, lot11x F6)
  if (o['dry-run'] || !trace.routePassed || PURE_REFUSALS.has(trace.refusal) || trace.noRecord || (!o.runtime && (deps.env || process.env).NODE_TEST_CONTEXT)) return code;
  try {
    const repo = path.resolve(o.repo || process.cwd());
    const runtime = path.resolve(o.runtime || path.join(mainRoot(repo), proxyRuntime(mainRoot(repo))));
    const outcome = code === 0 ? 'done' : trace.refusal ? 'refused' : 'failed';
    const actual = trace.assignment?.record ? trace.assignment.currentOptions() : o;
    require('../../.ai/bin/lib/rule-gates.cjs').recordSeat(runtime, { name: o.name, stream: o.stream, owner: o.owner, client: actual.client || childClient(actual) || null, model: actual.model || null,
      route: actual['route-state'] || (trace.assignment?.record ? actual.route : null), outcome, refusalClass: trace.refusal || (code === 0 ? null : trace.failureClass || 'UNKNOWN'), exitCode: code, ms: Date.now() - t0 });
  } catch { /* the ledger never changes the launch */ }
  if (trace.readerReplacement) {
    const parent = readJson(path.join(recordsRuntime(o), `${o.name}.launch.json`));
    const replaced = await trace.readerReplacement.recover((next, recheck, context) => {
      if (!parent?.launchId || parent.wrapperLaunchId !== `${o.name}@${trace.readerBase.startedAt}`) throw Error('parent-launch-record-missing');
      return run(next, { ...deps, readerReplacementAttempt: 1, readerReplacementOf: parent.launchId, readerReplacementContext: context, seatEndRecheck: recheck });
    });
    if (replaced !== null) return replaced;
  }
  const recoveryAttempt = Math.max(deps.seatEndAttempt || 0, trace.seatEndAttempt || 0);
  if (seatEnd.retryAllowed(trace.seatEnd, recoveryAttempt)) {
    const runtime = recordsRuntime(o);
    const publish = recovery => {
      const file = path.join(runtime, `${o.name}.terminal.json`);
      const terminal = readJson(file);
      if (!terminal || terminal.startedAt !== trace.base.startedAt) throw Error('terminal-changed');
      writeJson(file, { ...terminal, seatEndRetry: recovery });
      (deps.say || console.log)(`SEAT-END-RETRY name=${o.name} state=${recovery.state} reason=${recovery.reason || '-'} next=${recovery.name || '-'}`);
    };
    const actual = trace.options || o;
    const parentLaunch = readJson(path.join(runtime, `${o.name}.launch.json`));
    if (!parentLaunch?.launchId || parentLaunch.wrapperLaunchId !== `${o.name}@${trace.base.startedAt}`) {
      publish({ state: 'refused', reason: 'parent-launch-record-missing' }); return code;
    }
    const recovery = await require('./lib/seat-end-retry.cjs').recover({ ...actual, 'task-file': actual['task-file'] || childOption(actual.command, 'task-file') || childOption(actual.command, 'prompt-file') }, trace.base, trace.seatEnd, {
      ...deps, ...(deps.seatEndRetry || {}), attempt: recoveryAttempt, runtime, launcher: childLauncher(actual), publish,
      parentLaunchId: parentLaunch.launchId,
      launch: (next, lineage) => run(next, { ...deps, seatEndAttempt: 1, seatEndRetryOf: lineage.retryOf,
        seatEndAuthorName: childOption(actual.command, 'name') || o.name, seatEndRecheck: lineage.recheck, seatEndParentLaunchId: lineage.parentLaunchId })
    });
    publish(recovery);
    if (recovery.state === 'finished') return recovery.exitCode;
  }
  return code;
}

const WRAPPER_LATER = ['assignment-selection', 'assignment-reservation', 'quota-reservation', 'proxy-wait', 'slot-wait', 'claim', 'boundary-audit-prune', 'child-client-version-and-model-probe', 'temp-config', 'client-spawn'];

function previewBoundary(options) {
  // prepare computes the same pruning and refusal with a read-only I/O view.
  // Its audit publisher uses only these three write operations.
  const io = Object.assign(Object.create(fs), { mkdirSync() {}, writeFileSync() {}, renameSync() {} });
  return writeBoundary.prepare({ ...options, io });
}

// A launch and a preview run this same list. The context carries the checked
// inputs into execution; nothing here reserves, probes, waits or writes.
function preflight(o, deps = {}, heldReservation = null) {
  const c = { o, env: deps.env || process.env, cwd: deps.cwd || process.cwd(), executionEnv: process.env, executionCwd: process.cwd() };
  const childInputs = require('./lib/child-launch-preflight.cjs');
  // A child that cannot be admitted is a refusal before the claim (exit 3), as the route gate refuses it; usage errors exit 2.
  const childCheck = (say, result) => result.code ? fail(say, result.code, `CHILD PREFLIGHT REFUSED reason=${result.code}${result.code === 'ENTRY_FORM_REFUSED' && result.reason ? ' ' + result.reason : ''}; nothing was started`) : undefined;
  const fail = (say, code, line, exit = 3) => { say(line); return { exit, code }; };
  const checks = [
    phases.step('argv', 'ARGV_INVALID', [], (say, error) => {
      for (const k of ['stream', 'owner', 'name', 'worktree']) if (!o[k]) return fail(error, 'ARGV_INVALID', `run needs --${k}`, 2);
      const bad = launchNameProblem(o.name);
      if (bad) return fail(error, 'ARGV_INVALID', bad, 2);
      if (!o.command?.length) return fail(error, 'ARGV_INVALID', 'run needs a command after --', 2);
      if (o.assign !== undefined && o.assign !== 'auto') return fail(error, 'ARGV_INVALID', 'run: --assign takes the value auto', 2);
      if (o.engine && !['legacy', 'dispatch'].includes(o.engine)) return fail(error, 'ARGV_INVALID', `unknown engine ${o.engine} (legacy|dispatch)`, 2);
      for (const k of ['stall-seconds', 'hard-seconds']) if (o[k] !== undefined) {
        if (o.engine !== 'dispatch') return fail(error, 'ARGV_INVALID', `--${k} needs --engine dispatch`, 2);
        if (!o[k] || !Number.isFinite(Number(o[k])) || Number(o[k]) <= 0) return fail(error, 'ARGV_INVALID', `--${k} needs a positive number of seconds`, 2);
      }
      if (o.task !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/.test(o.task)) return fail(error, 'ARGV_INVALID', '--task needs a task id (letters, digits, dot, dash, underscore, colon, slash; at most 80)', 2);
      const target = kernelRoot(o.worktree);
      const host = kernelRoot(o.repo || o.worktree);
      const nested = target.nested ? target : host;
      if (nested.nested) return fail(error, 'HOST_KERNEL_NESTED', `HOST_KERNEL_NESTED host=${JSON.stringify(nested.root)} nested=${JSON.stringify(nested.nested)}; the nested repository has no kernel; launch from a worktree of the host or install its own kernel; nothing was started`, 2);
      c.repo = host.root;
      c.runtime = path.resolve(o.runtime || path.join(mainRoot(c.repo), proxyRuntime(mainRoot(c.repo))));
      c.kind = childLauncher(o);
    }),
    phases.step('cwd', 'RUNTIME_CWD', ['argv'], say => {
      const guard = require('../../.ai/bin/lib/runtime-cwd.cjs');
      const r = guard.runtimeCwdRefusal({ cwd: deps.cwd || process.cwd(), roots: [
        ...guard.launchRuntimeRoots(mainRoot(c.repo), c.runtime),
        path.join(mainRoot(path.resolve(__dirname, '..', '..')), '.ai', 'runtime'),
        path.join(c.repo, '.ai', 'runtime'), path.resolve(__dirname, '..', '..', '.ai', 'runtime'),
      ] });
      if (r) return fail(say, 'RUNTIME_CWD', guard.refusalLine(r));
    }),
    // The seat and idle options are read after the runtime cwd guard, which refuses a launch from inside a runtime first.
    phases.step('options', 'ARGV_INVALID', ['argv'], (say, error) => {
      for (const [k, [lo, hi]] of Object.entries(SLOT_OPTIONS)) if (o[k] !== undefined && (!/^\d{1,4}$/.test(o[k]) || Number(o[k]) < lo || Number(o[k]) > hi)) return fail(error, 'ARGV_INVALID', `--${k} needs a whole number from ${lo} to ${hi}`, 2);
      for (const k of ['idle-minutes', 'idle-kill-minutes']) if (o[k] !== undefined && (!/^\d{1,4}$/.test(o[k]) || Number(o[k]) > 1440)) return fail(error, 'ARGV_INVALID', `--${k} needs a whole number of minutes from 0 to 1440`, 2);
      c.idleMin = o['idle-minutes'] !== undefined ? Number(o['idle-minutes']) : IDLE_DEFAULT_MINUTES;
      c.idleKillMin = Number(o['idle-kill-minutes'] || 0);
      if (c.idleKillMin && (!c.idleMin || c.idleKillMin < c.idleMin)) return fail(error, 'ARGV_INVALID', '--idle-kill-minutes needs --idle-minutes on (not 0) and not above it', 2);
    }),
    phases.step('owner', 'OWNER_INVALID', ['argv'], (say, error) => {
      try { require('./ops-guard.cjs').parseOwner(o.owner); } catch { return fail(error, 'OWNER_INVALID', 'run needs a valid --owner', 2); }
    }),
    phases.step('role', 'LAUNCH_ROLE_INVALID', ['argv'], (say, error) => {
      c.roleOf = launchRole(o, c.kind);
      if (c.roleOf.problem) return fail(error, 'LAUNCH_ROLE_INVALID', c.roleOf.problem, 2);
      // a reader seat is flagged silent after 15 minutes unless the caller stated an idle option
      c.reader = Boolean(o.certifier) || READER_ROLES.includes(c.roleOf.role);
      if (c.reader && o['idle-minutes'] === undefined && o['idle-kill-minutes'] === undefined) c.idleMin = READER_SILENCE_MINUTES;
    }),
    phases.step('head', 'HEAD_UNREADABLE', ['argv'], say => {
      const exact = require('../../.ai/bin/lib/exact-head.cjs');
      const run = args => dry.git(deps.spawnSync || spawnSync, ['-C', path.resolve(o.worktree), ...args], { encoding: 'utf8', windowsHide: true, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
      const expect = childOption(o.command, 'expect-sha');
      c.head = expect === undefined ? exact.readHead(run) : exact.check(expect, run);
      if (!c.head.ok) return fail(say, c.head.code, exact.refusalText(c.head, expect), 2);
    }),
    phases.step('seat-policy', 'SEAT_POLICY_REFUSED', ['argv', 'options'], (say, error) => {
      if (o['client-cap'] !== undefined && !(o.client || childClient(o))) return fail(error, 'ARGV_INVALID', '--client-cap needs the client of the launch (--client, or --client in the command)', 2);
      c.policyState = seatPolicyState(o, deps);
      if (!c.policyState.ok) return fail(error, c.policyState.code, `SEAT-CAP REFUSED reason=${c.policyState.code}; nothing was started`, 2);
      c.caps = seatCapsOf(o, c.policyState.policy, c.policyState.now);
      if (c.caps.expiredReason) return fail(say, c.caps.expiredReason, `SEAT-CAP REFUSED reason=${c.caps.expiredReason} client=${c.caps.clientName || '-'} cap=0; nothing was started`);
      if (c.caps.zero) return fail(say, 'SLOT_CAP_ZERO', `SEAT-CAP REFUSED reason=SLOT_CAP_ZERO client=${c.caps.clientName || '-'} total=${c.caps.total ?? '-'} client_cap=${c.caps.client ?? '-'}; nothing was started`);
      const state = (deps.seatSlots || seatSlots).slotState({ runtimeDir: c.runtime, repo: c.repo, now: c.policyState.now, policy: c.policyState.policy, caps: require('../../.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps(), inject: seatSlots.injectedRoots(c.env) }, { ...c.caps });
      c.slotState = state;
      for (const warning of state.warnings || []) say(`SEAT WARN ${warning.code} seat=${JSON.stringify(warning.seat)} fix=${JSON.stringify(warning.fix)}`);
      return { dynamic: [`slot=${state.free ? 'free' : 'busy'} running=${state.running}`] };
    }),
    phases.step('domain', 'SEAT_DOMAIN', ['argv'], say => {
      c.domain = seatSlots.domainRoots({ repo: c.repo, inject: seatSlots.injectedRoots(c.env) });
      if (!c.domain.roots.some(root => seatSlots.normalizeRoot(root) === seatSlots.normalizeRoot(c.runtime))) return fail(say, 'SEAT_DOMAIN', `SEAT-DOMAIN REFUSED reason=SEAT-DOMAIN-REFUSED runtime=${c.runtime} domain=${c.domain.roots.join(',') || '-'}; nothing was started`);
    }),
    phases.step('child-launcher', 'CHILD_LAUNCHER_REFUSED', ['argv'], say => {
      c.child = childInputs.launcher(o, c.cwd);
      return childCheck(say, c.child);
    }),
    phases.step('registry', 'REGISTRY_UNAVAILABLE', ['argv'], say => {
      c.client = o.client || c.child?.client || childClient(o);
      if (!c.client) return;
      try {
        c.registry = deps.registry || require('../../.ai/bin/lib/registry-snapshot.cjs').take(o.worktree, require('../../.ai/bin/protocol-dispatch/registry.cjs').validateRegistry);
        require('../../.ai/bin/lib/client-registry.cjs').requireClient(c.registry, c.client, o.worktree);
      } catch (e) { return fail(say, e.code || 'REGISTRY_UNAVAILABLE', `CLIENT REGISTRY REFUSED ${e.message}`, 2); }
    }),
    phases.step('child-executable', 'CHILD_EXECUTABLE_UNAVAILABLE', ['registry', 'child-launcher'], say => {
      return childCheck(say, childInputs.executable(o, c, deps));
    }),
    phases.step('child-provider', 'CHILD_PROVIDER_REFUSED', ['registry', 'child-launcher', 'role'], say => {
      return childCheck(say, childInputs.provider(c));
    }),
    phases.step('child-config', 'CHILD_CONFIG_UNAVAILABLE', ['registry', 'child-launcher', 'child-provider', 'role'], say => {
      return childCheck(say, childInputs.configuration(o, c, deps));
    }),
    phases.step('route', 'ROUTE_REFUSED', ['argv', 'child-launcher', 'child-executable', 'child-provider', 'child-config'], (say, error) => {
      // A real launch runs the one live probe of a route without a fresh probe here, before the claim; a dry run never probes,
      // and a recheck of the same launch reuses that launch's own ok live probe instead of probing again.
      // A launch of the assign mode (--assign auto) reads an absent or expired economic declaration as a mark, as its selection does.
      c.gate = routeGateStep(o, { ...deps, routeGate: { ...deps.routeGate, say, error, ...(o.assign === 'auto' ? { economicAdvisory: true } : {}) } }, Boolean(o['dry-run'] || deps.routeGate?.recheck));
      if (c.gate.code !== null) return { exit: c.gate.code };
      return { dynamic: [c.gate.dynamic || `route=${c.gate.record?.decision || c.gate.record?.reason || 'unconfigured'}`] };
    }),
    phases.step('quota', 'QUOTA', ['argv'], say => {
      if (o['quota-request'] === undefined) return;
      if (o.assign === 'auto' && !o.client && !o.model) return { dynamic: ['quota=assignment-dependent; checked for the selected route before execution'] };
      const q = require('./quota-launch-hook.cjs').beforeLaunch(o, deps, { readOnly: true, heldReservation });
      if (!q || q.status !== 'allow') return fail(say, 'QUOTA', `QUOTA ${q?.status || 'ask-owner'} reason=${q?.reason || 'preflight-unavailable'}`);
      return { dynamic: [`quota=${heldReservation ? 'reserved' : 'available'}; no reservation made by this check`] };
    }),
    phases.step('assignment', 'ASSIGN_DEFERRED', ['argv', 'role'], say => {
      if (o.assign !== 'auto') return;
      let preview;
      try { preview = assignRuntimeStep(o, { ...deps, readOnly: true, say }, c.kind, c.roleOf.role); }
      catch { preview = { deferred: true, reason: 'execution-unavailable' }; }
      if (preview.deferred) {
        const reasons = (preview.skipped || []).map(r => `rank=${r.rank}:${r.reason}`).join(',');
        return fail(say, 'ASSIGN_DEFERRED', `ASSIGN-DEFERRED reason=${preview.reason}${reasons ? ` routes=${reasons}` : ''}; nothing was started`, 4);
      }
      return { dynamic: [`assignment=${preview.preview ? `candidate:${preview.route.client}:${preview.route.model}` : 'inert-or-owner-explicit'}; no selection persisted or reservation made`] };
    }),
    phases.step('work-root', 'WORKROOT', ['argv'], say => {
      c.root = workRoot.resolveWorkRoot(c.repo, c.env, deps.fs || fs);
      const r = workRoot.workRootRefusal(c.root, c.env, deps.fs || fs);
      if (r) return fail(say, 'WORKROOT', workRoot.workRootRefusalLine(r));
    }),
    phases.step('proxy', 'PROXY_CONFIG', ['argv', 'role'], say => {
      const proxy = require('../../.ai/bin/ops-tools/proxy-health.cjs');
      if (o['proxy-wait-min'] !== undefined && (!/^\d{1,4}$/.test(o['proxy-wait-min']) || Number(o['proxy-wait-min']) > 1440)) return fail(say, 'PROXY_CONFIG', 'PROXY_CONFIG: --proxy-wait-min needs whole minutes 0..1440', 2);
      c.proxyClient = o.client || childClient(o) || (/^cline(?:\.exe|\.cmd)?$/i.test(path.basename(o.command[0])) ? 'cline' : '');
      c.proxyRoute = proxy.route({ client: c.proxyClient, model: o.model, argv: o.command });
      const config = require('../../.ai/bin/ops-tools/lib/config.cjs').load({ root: c.repo }).proxy;
      c.proxyOptions = { ...c.proxyRoute, argv: o.command, runtimeDir: c.runtime, config, waitMs: Number(o['proxy-wait-min'] ?? 45) * 60000, ...(deps.proxy || {}) };
      if (o['proxy-continue'] && (!o['task-file'] || c.roleOf.role !== 'author')) return fail(say, 'PROXY_CONFIG', 'PROXY_CONTINUE requires author role and --task-file', 2);
      const state = proxy.needsLocalProxy(c.proxyRoute) ? proxy.readState(c.proxyOptions) : null;
      return { dynamic: [`proxy=${!proxy.needsLocalProxy(c.proxyRoute) ? 'not-required' : proxy.available(state, proxy.config(config), (deps.now || Date.now)()) ? 'up' : 'unavailable-or-unknown'}; no probe or wait made`] };
    }),
    phases.step('task-pin', 'TASK_FILE', ['argv'], say => {
      if (o['task-file']) {
        try { c.taskBefore = require('../../.ai/bin/ops-tools/proxy-seats.cjs').facts(o.worktree, o['task-file']); }
        catch { return fail(say, 'TASK_FILE', 'PROXY_TASK REFUSED', 2); }
      }
    }),
    // The precert item of the child command is read before the launch gate, as a malformed item is a usage error first.
    phases.step('precert', 'PRECERT', ['argv', 'role', 'head'], say => {
      c.pre = precertWrapperStep(o, c.kind, c.roleOf.role, c.runtime, deps, say);
      if (c.pre.code !== null) return { exit: c.pre.code };
    }),
    phases.step('launch-gate', 'TASK_FILE', ['argv'], say => {
      if (!o['no-gate']) {
        const g = require('./ops-guard.cjs');
        const file = o.registry || path.join(c.runtime, 'CANDIDATES.md');
        const v = g.validate(file, c.repo, true, o.stream);
        const pins = (o['pin-files'] || '').split(',').filter(Boolean);
        const p = g.pinCheck(v.rows, o.stream, pins);
        const problems = [...v.problems, ...p.problems, ...(!pins.length ? ['launch-gate needs at least one launcher or prompt file'] : [])];
        // the lines of the launch gate itself: one PROBLEM line each (with its recovery command), then the refusal
        if (problems.length) { problems.forEach(p => say(`PROBLEM ${p}`)); return fail(say, 'TASK_FILE', 'LAUNCH REFUSED by the gate; nothing was started'); }
      }
    }),
    phases.step('boundary', 'WRITE_BOUNDARY_REPEATED', ['work-root'], say => {
      c.boundary = previewBoundary({ workRootDir: c.root.dir, env: c.env, repo: c.repo, runtime: c.runtime });
      if (c.boundary.note) say(c.boundary.note);
      if (c.boundary.refusal) return fail(say, c.boundary.refusal.code, `${c.boundary.refusal.line}; ${c.boundary.refusal.recovery}; nothing was started`);
      if (!c.boundary.applied && !['boundary-drive-not-in-allow-file', 'ALLOW_FILE_MISSING'].includes(c.boundary.reason)) say(`WRITE-BOUNDARY skipped reason=${c.boundary.reason}${c.boundary.allowFile ? ` allow=${c.boundary.allowFile}` : ''}`);
    }),
  ];
  const result = phases.run(checks, c);
  return { result, context: c };
}

// Execution starts only after the shared read-only checks.
async function runLaunch(o, deps = {}, trace = {}) {
  const assignmentNotice = s => !/^CHILD PREFLIGHT REFUSED\b/.test(s) && trace.assignment?.record && !trace.assignment.didSpawn() ? s.replace(/\bREFUSED\b/g, 'DEFERRED') : s;
  // LAUNCH-TIME: one line with the time of each step, printed at the admitted SEAT-SPAWN line of a kernel seat launcher (onLine).
  const timer = phases.stepTimer({ say: line => say(line) });
  let checked = preflight(o, deps);
  timer.mark('preflight');
  const emitChunk = deps.write || (s => process.stdout.write(s));
  const rawSay = deps.say || (s => emitChunk(`${s}\n`));
  const say = s => rawSay(assignmentNotice(s));
  const error = deps.error || (s => process.stderr.write(`${s}\n`));
  // a refused dry run prints the LAUNCH-RESULT line of the real launch right after the refusal lines, then its own DRY-RUN lines
  const dryRefused = Boolean(o['dry-run']) && !checked.result.ok;
  phases.report(checked.result, { say, error, dryRun: Boolean(o['dry-run']) && !dryRefused, label: 'launch-wrapper', later: laterSteps(checked.context) });
  if (dryRefused) {
    launchResult(trace, say, 'refused', o.name, checked.result.codes[0] || 'PREFLIGHT');
    phases.report({ ...checked.result, rows: [] }, { say, error, dryRun: true, label: 'launch-wrapper', later: laterSteps(checked.context) });
  }
  // the runtime of the launch records is known once the argument phase has checked the name (refusedEnd writes there)
  noteRuntime(trace, checked.context.runtime); noteAdmission(trace, checked.result);
  if (!checked.result.ok) { trace.refusal = checked.result.codes[0] || 'PREFLIGHT'; trace.refusalLine = firstRefusal(checked.result); return checked.result.exit; }
  if (o['dry-run']) {
    // The answer of the layer is printed only when no step of this dry run was refused a write; run names the refusals.
    const answer = [];
    wouldAssign(o, deps, checked.context, line => answer.push(line));
    if (!dry.refusals().length) for (const line of answer) say(line);
  }
  // A dry run ends here, on one line of its own: nothing below it is reached.
  if (o['dry-run']) { say(`DRY-RUN launch-wrapper head=${checked.context.head.head}`); return 0; }
  if (o.assign === 'auto') {
    let assignment;
    try { assignment = assignAllStep(o, deps, checked.context.kind, checked.context.roleOf.role) || assignRuntimeStep(o, deps, checked.context.kind, checked.context.roleOf.role); }
    catch { assignment = { active: true, deferred: true, reason: 'execution-unavailable' }; }
    trace.assignment = assignment;
    if (assignment.deferred) {
      trace.refusal = 'ASSIGN_DEFERRED';
      const reasons = (assignment.skipped || []).map(r => `rank=${r.rank}:${r.reason}`).join(',');
      say(`ASSIGN-DEFERRED reason=${assignment.reason}${assignment.diagnostic ? ` diagnostic=${assignment.diagnostic}` : ''}${reasons ? ` routes=${reasons}` : ''}; nothing was started`);
      return 4;
    }
    if (assignment.options) {
      o = assignment.options;
      checked = preflight(o, deps, assignment.heldReservation?.() || null);
      phases.report(checked.result, { say, error });
      noteRuntime(trace, checked.context.runtime); noteAdmission(trace, checked.result);
      if (!checked.result.ok) { trace.refusal = checked.result.codes[0] || 'PREFLIGHT'; trace.refusalLine = firstRefusal(checked.result); return checked.result.exit; }
    }
  }
  const checkedOptions = { ...o, command: [...o.command] };
  const { repo, runtime, policyState, caps, root, domain, kind, roleOf, idleMin, idleKillMin, reader, pre, taskBefore } = checked.context;
  if (pre.pinFarm) {
    try { trace.releaseFarmReceipt = pre.pinFarm(); } catch (e) {
      trace.refusal = 'PRECERT';
      say(`RECEIPT_PIN_REFUSED reason=${e.code || 'FARM-RECEIPT-PIN-UNAVAILABLE'}`);
      return 3;
    }
  }
  const certLaunchEnv = kind === 'cert' ? { LAUNCH_WRAPPER_STREAM: o.stream, LAUNCH_WRAPPER_OWNER: o.owner } : {};
  let { proxyClient, proxyRoute } = checked.context;
  let gate = checked.context.gate;
  const envBase = deps.env || process.env;
  o.command = roleOf.inject ? [...pre.command, '--launch-role', roleOf.role] : pre.command;
  trace.routePassed = true;
  const proxy = require('../../.ai/bin/ops-tools/proxy-health.cjs');
  let proxyOptions = { ...checked.context.proxyOptions, onWait: say };
  const proxyGate = await proxy.waitForProxy(proxyOptions);
  if (!proxyGate.ok) { trace.refusal = proxyGate.reason; say(`${proxyGate.reason}; nothing was started`); return 3; }
  if (taskBefore) { const after = require('../../.ai/bin/ops-tools/proxy-seats.cjs').facts(o.worktree, o['task-file']); if (JSON.stringify(after) !== JSON.stringify(taskBefore)) { trace.refusal = 'TASK_FILE'; say('PROXY_TASK_CHANGED; nothing was started'); return 3; } }
  if (gate.notice) error(gate.notice);
  let boundary = checked.context.boundary;
  // LAUNCH-RELIABILITY: the wrapper waits for a free slot BEFORE it takes the claim, so the
  // claim's ttl starts when the seat can start. The last admission after the claim waits only while the claim
  // holds (admitAndPublish claimUntil), so the claim never lapses in either queue. The wait polls every --slot-poll-sec (default 20)
  // and gives up after --slot-wait-min (default 45): SLOT REFUSED, exit 3, nothing created.
  // SEAT-CAPS (item 5.9): the policy is the only operational source of the caps. The policy
  // and the clock are read again on every tick, and once more at the admission step, after the
  // wait and before the claim and the spawn.
  if (caps.total !== null || caps.client !== null || caps.route !== null || o['seat-cap'] !== undefined || o['client-cap'] !== undefined) {
    const slots = deps.seatSlots || require('../../.ai/bin/lib/seat-slots.cjs');
    const waitMs = Number(o['slot-wait-min'] ?? 45) * 60000;
    const pollMs = Number(o['slot-poll-sec'] ?? 20) * 1000;
    const waitStart = policyState.now;
    let state = null;
    let live = caps;
    for (;;) {
      const fresh = seatPolicyState(o, deps);
      if (!fresh.ok) { say(`SEAT-CAP REFUSED reason=${fresh.code}; nothing was started`); trace.refusal = 'SLOT_CAP_ZERO'; return 3; }
      live = seatCapsOf(o, fresh.policy, fresh.now);
      if (live.expiredReason) { say(`SEAT-CAP REFUSED reason=${live.expiredReason}; nothing was started`); trace.refusal = 'SLOT_CAP_EXPIRED'; return 3; }
      if (live.zero) { say(`SEAT-CAP REFUSED reason=SLOT_CAP_ZERO; nothing was started`); trace.refusal = 'SLOT_CAP_ZERO'; return 3; }
      state = slots.slotState({ runtimeDir: runtime, repo, now: fresh.now, policy: fresh.policy, caps: require('../../.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps(), inject: seatSlots.injectedRoots(deps.env || process.env) }, { total: live.total, client: live.client, clientName: live.clientName, route: live.route, routeName: live.routeName, groups: live.groups });
      if (state.free) break;
      if (fresh.now - waitStart >= waitMs) break;
      say(`SLOT WAIT running=${state.running} cap=${live.total ?? '-'} client=${live.clientName || '-'} ${state.sameClient}/${live.client ?? '-'}`);
      await sleep(pollMs);
    }
    if (!state.free) {
      say(`SLOT REFUSED reason=SLOT_TIMEOUT running=${state.running} cap=${live.total ?? '-'} client=${live.clientName || '-'} ${state.sameClient}/${live.client ?? '-'} waited=${Math.round(waitMs / 1000)}s; nothing was started`);
      trace.refusal = 'SLOT_TIMEOUT';
      return 3;
    }
    say(`SLOT free running=${state.running} cap=${live.total ?? '-'} client=${live.clientName || '-'} ${state.sameClient}/${live.client ?? '-'}`);
  }
  const proxyLast = await proxy.waitForProxy({ ...proxyOptions, waitMs: 0 });
  if (!proxyLast.ok) { trace.refusal = proxyLast.reason; say(`${proxyLast.reason}; nothing was started`); return 3; }
  // The admission step follows both waits. Re-read before reservations, claim and spawn:
  // a policy closed or expired during the last asynchronous proxy check still refuses.
  const admission = seatPolicyState(o, deps);
  if (!admission.ok) { say(`SEAT-CAP REFUSED reason=${admission.code}; nothing was started`); trace.refusal = 'SLOT_CAP_ZERO'; return 3; }
  const admitted = seatCapsOf(o, admission.policy, admission.now);
  if (admitted.expiredReason) { say(`SEAT-CAP REFUSED reason=${admitted.expiredReason}; nothing was started`); trace.refusal = 'SLOT_CAP_EXPIRED'; return 3; }
  if (admitted.zero) { say(`SEAT-CAP REFUSED reason=SLOT_CAP_ZERO; nothing was started`); trace.refusal = 'SLOT_CAP_ZERO'; return 3; }
  let heldReservation = trace.assignment?.heldReservation?.() || null;
  const probed = gate.record?.probe?.source === 'live' && gate.record.probe.ok === true ? { route: gate.record.route, ok: true, at: gate.record.probe.at } : null;
  const recheck = () => {
    const fresh = preflight(checkedOptions, { ...deps, registry: checked.context.registry, routeGate: { ...deps.routeGate, recheck: { priorProbe: probed } } }, heldReservation);
    phases.report(fresh.result, { say, error, notes: false }); noteAdmission(trace, fresh.result);
    if (!fresh.result.ok) { trace.refusal = fresh.result.codes[0] || 'PREFLIGHT'; trace.refusalLine = firstRefusal(fresh.result); return fresh.result.exit; }
    if (!fresh.context.slotState.free) { trace.refusal = 'SLOT_TIMEOUT'; say('SLOT REFUSED reason=SLOT_TIMEOUT; nothing was started'); return 3; }
    const registryChanged = require('../../.ai/bin/lib/registry-snapshot.cjs').changed(checked.context.registry);
    if (registryChanged) { trace.refusal = registryChanged.code; say(`CLIENT_REGISTRY_CHANGED file=${registryChanged.file}; nothing was started`); return 3; }
    if (fresh.context.head.head !== checked.context.head.head) { trace.refusal = 'HEAD_CHANGED'; say(`HEAD_CHANGED head=${fresh.context.head.head} expected=${checked.context.head.head}; nothing was started`); return 3; }
    if (JSON.stringify(fresh.context.taskBefore) !== JSON.stringify(taskBefore)) { trace.refusal = 'TASK_FILE'; say('PROXY_TASK_CHANGED; nothing was started'); return 3; }
    // the recheck stood on this launch's own live probe: the launch record keeps the decision that ran it
    if (!probed) gate = fresh.context.gate;
    boundary = fresh.context.boundary;
    return null;
  };
  timer.mark('slot');
  const changedBeforeClaim = recheck();
  timer.mark('recheck');
  if (changedBeforeClaim !== null) return changedBeforeClaim;
  if (o['quota-request'] !== undefined && !trace.assignment?.record) {
    const q = require('./quota-launch-hook.cjs').beforeLaunch(o, deps);
    if (!q || q.status !== 'allow') { trace.refusal = 'QUOTA'; say(`QUOTA ${q?.status || 'ask-owner'} reason=${q?.reason || 'preflight-unavailable'}`); return 3; }
    heldReservation = q.reservationId || null;
  }
  boundary = writeBoundary.prepare({ workRootDir: root.dir, env: envBase, repo, runtime });
  if (boundary.refusal) { trace.refusal = boundary.refusal.code; say(`${boundary.refusal.line}; nothing was started`); return 3; }
  let proxyReservation = null;
  const proxySeats = require('../../.ai/bin/ops-tools/proxy-seats.cjs');
  if (proxy.needsLocalProxy(proxyRoute) && o['proxy-continue']) {
    try {
      if (o['proxy-attempt']) {
        const dir = proxySeats.directory(runtime); const file = proxySeats.reservationFile(dir, proxy.canonical(o.worktree));
        const card = proxySeats.validate(proxy.readJson(dir, file));
        if (card.attempt !== o['proxy-attempt'] || card.name !== o.name || card.owner !== o.owner || !['reserved', 'spawned'].includes(card.state)) throw new Error('PROXY_ATTEMPT');
        const current = proxySeats.facts(o.worktree, o['task-file']);
        if (current.worktree !== card.worktree || current.taskFile !== card.taskFile || current.taskSha256 !== card.taskSha256 || current.branch !== card.branch || current.head !== card.head) throw new Error('PROXY_ATTEMPT_CHANGED');
        proxySeats.candidate(card);
        proxyReservation = { dir, file, card };
      } else {
        const replay = [process.execPath, __filename, 'run'];
        for (const [key, value] of Object.entries(o)) {
          if (['_', 'command', 'proxy-attempt'].includes(key)) continue;
          if (value === true) replay.push(`--${key}`); else if (typeof value === 'string') replay.push(`--${key}`, value);
        }
        replay.push('--', ...o.command);
        proxyReservation = proxySeats.reserve({ ...proxyRoute, name: o.name, stream: o.stream, owner: o.owner, worktree: o.worktree, taskFile: o['task-file'], runtimeDir: runtime,
          registryFile: o.registry || path.join(runtime, 'CANDIDATES.md'), launchRole: roleOf.role, argv: replay, effort: o.effort, engineMode: o.engine, caps: { seat: o['seat-cap'] || null, client: o['client-cap'] || null } });
      }
    } catch (e) { say(`PROXY_RESERVATION REFUSED ${e.message}`); return 3; }
  }
  const attemptId = proxyReservation ? proxyReservation.card.attempt : require('node:crypto').randomUUID();
  // A replay reserved by an older wrapper has already spent recovery budget.
  trace.seatEndAttempt = proxyReservation?.card.budget || 0;
  const authorName = deps.seatEndAuthorName || childOption(o.command, 'name') || o.name;
  const completionMarker = kind === 'cert' && roleOf.role === 'author' ? seatMarker(childOption(o.command, 'name') || o.name, roleOf.role) : null;
  const proxyTracker = proxy.tracker(completionMarker || o.name.toUpperCase(), attemptId, proxy.endpoint(proxy.config(proxyOptions.config)));
  // The transport event of the Cline HTTP adapter is bound to the attempt and the endpoint, so a launch that really
  // uses the local proxy hands both to the child. Every other launch keeps the child environment byte identical to
  // the one before this package (tests/quotas.test.cjs S5-23).
  const proxyEnv = proxy.needsLocalProxy(proxyRoute) ? { COLABUS_PROXY_ATTEMPT: attemptId, COLABUS_PROXY_ENDPOINT: proxyTracker.endpoint } : {};
  let proxyLease;
  try { if (proxy.needsLocalProxy(proxyRoute)) proxyLease = proxySeats.lease(runtime, o.worktree, attemptId); }
  catch (e) { say(`PROXY_RESERVATION REFUSED ${e.message}`); return 3; }
  let claimed = false;
  const release = () => {
    try {
      if (!claimed) return;
      let r;
      // The transaction already waits for contention. One further idempotent
      // release covers a failed guard subprocess; a refusal remains explicit.
      for (let attempt = 0; attempt < 2; attempt++) {
        r = guard(o, ['release', '--stream', o.stream, '--owner', o.owner, '--seat', o.name]);
        if (r.status === 0) break;
      }
      if (r.status !== 0) throw Object.assign(Error(`CLAIM_RELEASE_FAILED code=${r.status === null ? 'SPAWN' : r.status}`), { code:'CLAIM_RELEASE_FAILED' });
      claimed = false;
      markClaimReleased(runtime, o.name, st.base.startedAt);
    } finally {
      if (proxyLease) { const r = proxyLease; proxyLease = null; r(); }
    }
  };
  // st: what has happened so far, so that the catch below can finish exactly what is still open (temp dir, terminal record, claim, child)
  const st = { started: false, child: null, temp: null, terminal: false, log: null, ring: [], launchTmp: null, base: { name: o.name, stream: o.stream, task: o.task || o.stream, owner: o.owner, wrapperPid: process.pid, startedAt: new Date().toISOString(), command: o.command[0], client: caps.clientName, model: caps.model || null, certifier: Boolean(o.certifier), routeGate: gate.record, launchRole: roleOf.role, ...(completionMarker ? { completionMarker } : {}), spawnProof: kind && gate.record && gate.record.applied !== false ? 'seat-spawn-line' : 'none', ...(pre.record ? { precert: pre.record } : {}) } };
  if (deps.seatEndRetryOf) st.base.seatEndRetryOf = deps.seatEndRetryOf;
  const settleTemp = (failed, why) => { if (!st.temp) st.temp = finishLaunchTmp(st.launchTmp, failed, why); return st.temp; };
  // The resolver shadow line of this launch is held from the intake until the last check before the spawn has passed or the launch
  // leaves a record. PROTO-DEC-0240 (lot11x F6): a route refused by a recheck after the claim leaves no record or file of the launch,
  // as at the first check, and so does a runtime the cwd or domain step now refuses (trace.noRecord): the launch directory goes at
  // once, the claim is released, nothing is recorded and the held line is dropped. null: a refusal of another class keeps its record.
  const flushShadow = () => { const write = st.shadowLine; st.shadowLine = null; if (write) write(); };
  const closeUnrecorded = code => {
    if (!trace.noRecord) return null;
    st.shadowLine = null;
    try { settleTemp(false, trace.refusal); } catch { /* the retention tool removes a directory that stayed */ }
    try { release(); } catch { /* the claim expires with its ttl */ }
    try { if (st.log) st.log.end(); } catch { /* log already closed */ }
    return code;
  };
  st.seatStarted = () => !kind || Boolean(st.seatSpawn) || st.authorMarker !== undefined;
  // What the row of the launch says of its seat (wrapperRow): true with a start proof; false when nothing was spawned, when the launcher
  // named a refusal, or when a seat launcher that prints its spawn decisions printed no admitted one; null when the wrapper has no way to
  // see a start (a seat launcher that prints no decision line), so it never says of such a launch that no seat started.
  st.seatSaid = () => (!st.started ? false : st.seatStarted() ? true : st.base.spawnProof === 'seat-spawn-line' || st.refusal || st.spawnRefusal ? false : null);
  st.seatProven = () => st.authorMarker !== undefined || seatOf({ seatSpawn: st.seatSpawn, launchRole: st.base.launchRole, seatStarted: st.seatStarted() });
  st.runningRefusal = () => (st.refusal && refusalRule({ spawnProof: st.base.spawnProof, seat: st.seatProven(), ended: false }) !== 'void' ? { refusal: st.refusal } : {});
  // A retry recheck is a refusal before either executor starts, including exceptions without an OS error code.
  st.retryRecheck = () => {
    try { if (deps.seatEndRecheck) deps.seatEndRecheck(); }
    catch {
      trace.refusal = 'SEAT_END_RETRY_REFUSED';
      trace.refusalLine = 'SEAT-END-RETRY-REFUSED reason=spawn-recheck-failed';
      say(trace.refusalLine);
      throw Object.assign(new Error(trace.refusalLine), { code: trace.refusal });
    }
  };
  // LAUNCH-RESULT started: at the admitted SEAT-SPAWN line of a kernel seat launcher (onLine), else at the spawn of the child itself
  st.onSpawn = proof => { trace.spawned = true; if (st.base.spawnProof !== 'seat-spawn-line') launchResult(trace, say, 'started', o.name, proof); };
  st.authorResult = result => {
    if (!st.started || st.base.launchRole !== 'author' || result.seatEnd) return result;
    const tail = !kind && !st.proofStreams?.unreadable.includes('stdout')
      ? require('../../.ai/bin/lib/packet-gate.cjs').authorEnding(st.proofStreams?.stdout.toString('utf8') || '', authorName) : null;
    const marker = kind ? st.authorMarker : tail?.reason === 'AUTHOR_END_AMBIGUOUS' ? 'AMBIGUOUS' : tail?.marker;
    return seatEnd.terminal(st.base, { ...result, authorMarker: marker, refusal: st.refusal,
      seatStarted: st.seatStarted() });
  };
  const record = result => {
    flushShadow();
    if (deps.seatEndRetryOf) st.base.seatEndRetryOf = deps.seatEndRetryOf;
    const actuallyStarted = trace.assignment?.record ? trace.assignment.didSpawn() : st.started;
    if (trace.assignment?.record && !actuallyStarted) result = { ...result, exitCode: 4 };
    // LAUNCH-OUTCOME-TRUTH: a launch whose seat never started is REFUSED, its class the refusal class and its reason the named refusal line:
    // the wrapper refused before the spawn (trace.refusal), or a kernel seat launcher (spawnProof seat-spawn-line) ended, whatever its exit,
    // with no admitted SEAT-SPAWN line: its named refusal (cert-launch precert, a refused SEAT-SPAWN decision, ...) decides, else the class
    // is NO_SEAT_SPAWN; such a launch exits non-zero (finish) and prints LAUNCH-RESULT refused in refusedEnd (lot9p F3, F4). An author end
    // keeps its seat-end class (seat-end-refused names the same refusal) and prints its LAUNCH-RESULT line in refusedEnd; an ORPHAN child may still start one.
    const unspawned = st.started && st.base.spawnProof === 'seat-spawn-line' && st.base.launchRole !== 'author' && result.failureClass !== 'ORPHAN' && !st.seatSpawn && st.authorMarker === undefined && !result.seatEnd;
    const refusal = !st.started ? (result.status === 'FAILED' ? result.refusal || st.refusal || { code: trace.refusal || 'WRAPPER_ERROR', line: trace.refusalLine || result.reason || trace.refusal || 'wrapper failed before spawn' } : null)
      : !unspawned ? null : st.refusal || st.spawnRefusal || { code: 'NO_SEAT_SPAWN', line: `NO_SEAT_SPAWN exit=${result.exitCode ?? 'none'}${result.signal ? ` signal=${result.signal}` : ''}${result.failureClass ? ` class=${result.failureClass}` : ''}: the seat launcher ended with no admitted SEAT-SPAWN line and no named refusal; its seat was not started${result.reason ? ` (${String(result.reason).slice(0, 100)})` : ''}` };
    if (refusal) {
      result = { ...result, status: 'REFUSED', failureClass: refusal.code, reason: refusal.line, refusal };
      if (!st.started) trace.refusal = refusal.code;
      st.seatRefused = st.started;
    }
    if (st.base.assignLaunch) st.base.assignLaunch = { ...st.base.assignLaunch, outcome: {
      status: !actuallyStarted ? 'not-started' : result.status === 'DONE' ? 'done' : 'failed',
      failureClass: actuallyStarted ? result.failureClass || null : null, wallSeconds: null, verdicts: [], closedAt: new Date().toISOString()
    } };
    if (st.started && st.base.launchRole === 'author') {
      result = st.authorResult(result);
      result = seatEnd.settlePersistence(st.base, result, seatPersistence.terminal);
      st.persistenceBlocked = Boolean(result.seatPersistence.blocked);
      say(`SEAT-PERSISTENCE name=${o.name} state=${result.seatPersistence.state}`);
      const note = seatPersistence.endNote(o.name, result); if (note) say(note);
      if (!o['no-gate'] && !st.persistenceBlocked && result.failureClass !== 'ORPHAN') {
        try {
          const registryGuard = require('./ops-guard.cjs'), registryFile = o.registry || path.join(runtime, 'CANDIDATES.md');
          const moved = repinnedCandidate(registryGuard, registryFile, o.stream, o.worktree, st.base.candidateBefore);
          result.candidateShaUpdate = registryGuard.finishAuthorCandidate(registryFile, o.stream, o.worktree,
            moved ? { ...st.base.seatPersistenceBefore, head: moved.sha } : st.base.seatPersistenceBefore, moved || st.base.candidateBefore, o.claims);
          if (moved) result.candidateShaUpdate = { ...result.candidateShaUpdate, state: result.candidateShaUpdate.state === 'UNCHANGED' ? 'CURRENT' : result.candidateShaUpdate.state,
            from: st.base.candidateBefore.sha, repinned: moved.sha };
        } catch (error) {
          // C2-D2: the registry refusal is a warning beside the seat end, never its outcome.
          result.candidateShaUpdate = { state: 'BLOCKED', reason: error.message };
          say(`WARN candidate-sha-update name=${o.name} reason=${error.message}; the seat end keeps its own class`);
        }
        say(`CANDIDATE-SHA-UPDATE name=${o.name} state=${result.candidateShaUpdate.state}`);
      }
      // Persistence and a caller-selected registry may have changed the tree.
      // A successful end must still have valid Evidence after those writes. A DONE token whose journal the
      // persistence committed is read again on the tree it left: commits, receipt and a clean tree (sed3 F-1).
      if (result.seatEnd.class === 'done' || (result.seatEnd.marker === 'DONE' && result.seatPersistence.state === 'JOURNAL_COMMITTED')) result = seatEnd.terminal(st.base, { ...result, authorMarker: result.seatEnd.marker });
      st.endFailed = result.seatEnd.class !== 'done';
      trace.seatEnd = result.seatEnd; trace.base = st.base; trace.options = o;
      say(`SEAT-END name=${o.name} class=${result.seatEnd.class} failure=${result.seatEnd.failureClass || '-'} commits=${result.seatEnd.commits?.join(',') || (result.seatEnd.commits ? 'none' : 'unknown')}`);
      if (result.seatEnd.basis === 'facts') say(`AUTHOR-END name=${authorName} attempt=${st.base.wrapperLaunchId} outcome=DONE basis=facts marker=${result.seatEnd.marker || 'MISSING'}`);
      // Settle author temp only after persistence and the final receipt check.
      // A late partial outcome must retain the same diagnostics as other failures.
      result = { ...result, tempDir: settleTemp(result.status !== 'DONE' || st.endFailed, result.failureClass) };
      const tl = tempLine(result.tempDir);
      if (tl) { if (st.log) st.log.write(`${tl}\n`); say(tl); }
    }
    if (actuallyStarted && st.base.assignLaunch?.outcome) {
      st.base.assignLaunch.outcome.status = result.status === 'DONE' ? 'done' : 'failed';
      // Assignment records use uppercase reason words; the terminal retains the seat-end diagnostic spelling.
      st.base.assignLaunch.outcome.failureClass = /^seat-end-(?:blocked|refused|partial|no-work)$/.test(result.failureClass || '')
        ? result.failureClass.replace(/-/g, '_').toUpperCase() : result.failureClass || null;
    }
    // Close only after author persistence and its final receipt check have settled the terminal outcome.
    if (st.base.assignLaunch && typeof trace.assignment?.finish === 'function') trace.assignment.finish(st.base.assignLaunch.outcome);
    trace.failureClass = result.failureClass || null;
    const admission = terminalRefusal({ ...st.base, ...result });
    if (admission && (result.status === 'REFUSED' || result.seatEnd?.class === 'refused')) trace.refused = admission.code || admission.class;
    try {
      trace.terminal = writeTerminal(runtime, o.name, st.base, result); st.terminal = true;
      // G7 consumes the canonical record, never the diagnostic terminal text.
      // A failed write stays loud and cannot change the child's exit status.
      try {
        const writer = require('../../.ai/bin/launch-record.cjs');
        const served = require('./served-model.cjs').deriveForLaunch({
          client: st.base.client, model: st.base.model, args: o.command.slice(1), env: st.spawnEnv,
          stdout: st.proofStreams?.stdout, stderr: st.proofStreams?.stderr,
          unreadableStreams: st.proofStreams?.unreadable || [],
          workdir: st.base.worktree || o.worktree, startedAt: st.base.startedAt, endedAt: new Date().toISOString(),
        });
        // The wrapper and its child can start in the same second. Keep both
        // outcome records joinable while their selection uses one wrapper ID.
        let journalName = o.name;
        if (st.admissionChild) {
          const idOf = name => writer.buildLaunchRecord({ name, startedAt: st.base.startedAt }).launchId;
          if (idOf(journalName) === idOf(st.admissionChild)) {
            journalName = `wrapper-${o.name}`;
            if (idOf(journalName) === idOf(st.admissionChild)) journalName = `outer-${o.name}`;
          }
        }
        // A writer launch whose seat has no start proof (no spawn, or a kernel launcher with no admitted SEAT-SPAWN line and no
        // end marker) names no writer role, like the refusal row of refusedEnd: it lends its stream to its group and is no
        // author of the stream (reader lj3x F-1).
        const unstartedWriter = WRITER_ROLES.has(roleOf.role) && !(st.started && st.seatStarted());
        // The identity of the launch, the word on its seat and the last route a client of it started on, as the row states them
        // (wrapperRow), whatever the role of the launch.
        const routeRecord = require('../../tools/assign/launch-route-record.cjs');
        const row = routeRecord.wrapperRow({ name: o.name, startedAt: st.base.startedAt, seatStarted: st.seatSaid(), seatRoute: st.seatRoute, seatEnd: result.seatEnd,
          launchRole: roleOf.role, notes: [served.note, st.base.readerReplacement ? `reader-replacement reason=READER_SILENT ordinal=1 state=${st.base.readerReplacement.state}` : null,
            deps.readerReplacementOf ? 'reader-replacement reason=READER_SILENT ordinal=1' : null] });
        const launch = routeRecord.writeCompletion({ name: journalName, callerSession: o.owner,
          ...writer.recordPaths(st.base.worktree), head: st.base.head,
          client: st.base.client, model: st.base.model, effort: o.effort,
          ...(unstartedWriter ? {} : { role: roleOf.assignmentRole || roleOf.role, launchRole: roleOf.role }),
          wrapperLaunchId: row.wrapperLaunchId, ...launchStream(st.base.stream),
          startedAt: st.base.startedAt, endedAt: new Date().toISOString(),
          ...(st.base.selectionShadow?.admission ? { taskFrame: st.base.taskFrame, selectionShadow: st.base.selectionShadow } : {}),
          exitCode: result.status === 'DONE' ? result.exitCode : result.seatEnd && result.exitCode === 0 ? 1 : (result.exitCode || null),
          failureClass: result.failureClass, ...served.record, note: row.note,
          ...(deps.seatEndParentLaunchId || deps.readerReplacementOf ? { attempt: 2, retryOf: deps.seatEndParentLaunchId || deps.readerReplacementOf } : {}),
        // The journal row only: the advisory stats-due signal stays out of the launch output (as for the proxy attempt record below).
        }, { writer, skipDue: true, ...(deps.launchPendingDir ? { pendingDir: deps.launchPendingDir } : {}) });
        writeJson(path.join(runtime, `${o.name}.launch.json`), launch.record);
      } catch { say('LAUNCH-RECORD-WRITE-FAILED'); }
      if (proxyReservation) {
        const card = proxyReservation.card;
        // Author recovery has one owner and one alternate-route budget. A proxy
        // drop remains diagnostic, never a second same-route replay controller.
        const proxyDrop = !result.seatEnd && result.failureClass === 'PROXY_DROP';
        const launch = require('../../.ai/bin/launch-record.cjs').writeLaunchRecord({ name: o.name, client: proxyClient, model: o.model, effort: o.effort,
          startedAt: st.base.startedAt, endedAt: new Date().toISOString(),
          exitCode: result.seatEnd && result.status !== 'DONE' && result.exitCode === 0 ? 1 : result.exitCode, failureClass: result.failureClass,
          launchRole: roleOf.role, attempt: card.budget + 1, ...(card.launchId ? { retryOf: card.launchId } : {}),
          note: `proxy-attempt=${card.attempt} retryOf=${card.retryOf || 'none'} reason=${result.failureClass || result.status}` }, { pendingDir: path.join(runtime, 'launch-record-pending'), skipDue: true });
        proxySeats.change(proxyReservation, { state: proxyDrop ? 'pending' : 'released', pid: null, launchId: launch.record.launchId,
          dropId: proxyDrop ? (proxy.readState(proxyOptions) || {}).dropId || null : null });
      }
    } finally { release(); }
  };
  st.proxy = { tracker: proxyTracker, options: proxyOptions, attempt: attemptId, env: proxyEnv };

  // Any exception after the claim was taken lands here: stop the child, settle the temp dir, write the terminal record, release the claim. Each step is
  // guarded on its own, so one failing step (for example a runtime directory that cannot be written) never skips the next.
  const abort = err => {
    const msg = (err && (err.code ? `${err.code}: ${err.message}` : err.message)) || String(err);
    try { process.stderr.write(`launch-wrapper: internal error, the launch is closed as FAILED: ${msg}\n`); } catch { /* stderr closed */ }
    if (st.child && st.child.exitCode === null && !st.child.killed) { try { st.child.kill('SIGKILL'); } catch { /* already gone */ } }
    let tempDir = st.temp;
    // a child that never started has nothing worth debugging: its temp dir goes at once; after a start it is kept 12 hours like any failed launch
    try { tempDir = settleTemp(st.started, 'WRAPPER_ERROR'); } catch (e) { tempDir = null; try { process.stderr.write(`launch-wrapper: temp dir not settled: ${e.message}\n`); } catch { /* stderr closed */ } }
    if (!st.terminal) {
      try { record({ status: 'FAILED', exitCode: null, signal: null, failureClass: st.started && st.child && st.child.exitCode === null ? 'ORPHAN' : 'UNKNOWN', reason: `wrapper error: ${msg}`, lastLines: st.ring.slice(), note: null, tempDir }); } catch (e) { try { process.stderr.write(`launch-wrapper: terminal record not written: ${e.message}\n`); } catch { /* stderr closed */ } }
    }
    try { release(); } catch { /* the claim expires with its ttl */ }
    try { if (st.log) st.log.end(); } catch { /* log already closed */ }
    return 1;
  };

  try {
    if (!o['no-gate']) {
      const claimFrom = Date.now();
      const c = guard(o, ['claim', '--stream', o.stream, '--owner', o.owner, ...(o.worktree ? ['--worktree', o.worktree] : []), '--ttl', String(o.ttl || 120), '--seat', o.name]);
      timer.mark('claim');
      say(`${c.stdout.trim()}${c.stderr.trim()}`);
      if (c.status !== 0) { release(); say('LAUNCH REFUSED by the claim; nothing was started'); trace.refusal = 'CLAIM'; return 3; }
      claimed = true;
      st.claimUntil = claimFrom + Number(o.ttl || 120) * 60000;
      const files = (o['pin-files'] || '').split(',').filter(Boolean);
      const g = guard(o, ['launch-gate', '--stream', o.stream, '--owner', o.owner, '--seat', o.name, ...files]);
      timer.mark('gate');
      say(g.stdout.trim());
      if (g.status !== 0) { release(); say('LAUNCH REFUSED by the gate; nothing was started'); trace.refusal = /PIN_HTML_REFUSED/.test(g.stdout) ? 'TASK_FILE' : 'LAUNCH_GATE'; return 3; }
    }

    const startedAt = st.base.startedAt;
    st.base.wrapperLaunchId = `${o.name}@${startedAt}`;
    // the per-launch directory exists or the launch closes as FAILED (abort path); the child never inherits a temp dir outside the work root
    // DISK-LEAKS dli1: the sweep of dead launchers' directories and the cap on kept ones runs before this launch makes its own; it never throws
    const tempSweep = workRoot.sweepLaunchRoots(root, { io: deps.fs || fs, report: say });
    st.base.tempSweep = tempSweep;
    try { st.launchTmp = prepareLaunchTmp(o.name, root, process.pid, fs, { repo, client: caps.clientName }); }
    catch (e) { if (e.launchTmp) { st.launchTmp = e.launchTmp; st.temp = e.tempDir; } throw Object.assign(new Error(`work root per-launch directory failed: ${e.message}`), { code: e.code || 'WORKROOT_LAUNCH_DIR_FAILED' }); }
    const launchTmp = st.launchTmp;
    for (const note of launchTmp.notes || []) say(`SEAT-CACHE ${note}`);
    timer.mark('temp');
    let resolver = null, intake = null;
    const selectionInput = selectionInputOf(o, roleOf);
    const childFactsFresh = () => !selectionInput.selectionChild || require('../../tools/assign/task-descriptor.cjs').recheckChild(selectionInput);
    try {
      intake = trace.assignment?.intake || require('../../tools/assign/launch-intake.cjs').capture({ ...selectionInput, ...intakeOptions(o, kind), launchId: st.base.wrapperLaunchId, say },
      { ...(deps.intake || {}), resolverShadow: heldShadow(deps.resolverShadow, st), runtimeDir: runtime });
      intake = { ...intake, selectionShadow: selectionForLaunch(intake, st.base.wrapperLaunchId, trace.assignment?.record) };
      if (intake.selectionShadow?.advice?.models?.reason === 'input-line-format') {
        const line = require('../../tools/assign/selection-adapter.cjs').lineFormatLine({ repoRoot: path.resolve(o.worktree), hostRegistry: require('../../tools/assign/live-context.cjs').registry(o.worktree) });
        if (line) say(line);
      }
      const sh = intake.shadow;
      resolver = { ...sh.resolver, taskClass: sh.taskClass, role: sh.role, operator: sh.operator };
    } catch (e) { resolver = { choice: null, candidates: [], reason: null, ladderVersion: null, error: 'resolver-error', detail: String((e && e.message) || e).slice(0, 200) }; }
    timer.mark('intake');
    const base = st.base = { ...st.base, tempSweep, startedAt, worktree: path.resolve(o.worktree), ...(launchTmp ? { tempDir: launchTmp.dir } : {}), resolver,
      ...(intake ? { taskFrame: intake.taskFrame, selectionShadow: intake.selectionShadow, riskClass: intake.taskFrame.riskClass, tier: intake.taskFrame.tier } : { riskClass: 'A' }) };
    if (o['selection-child'] && intake?.selectionShadow.taskDuration?.descriptorDigest !== o['selection-child']) {
      trace.refusal = 'TASK_FILE';
      const tempDir = settleTemp(false, 'TASK_FILE');
      record({ status: 'FAILED', exitCode: 3, signal: null, failureClass: 'UNKNOWN', reason: 'child-descriptor-refused', tempDir });
      release(); say('SELECTION REFUSED child-descriptor-refused; nothing was started'); return 3;
    }
    const childName = kind === 'cert' ? childOption(o.command, 'name') : null;
    st.admissionChild = childName && base.selectionShadow?.admission ? childName : '';
    const admissionKey = 'LAUNCH_WRAPPER_ADMISSION_FOR';
    const inheritedAdmission = Object.keys(checked.context.executionEnv).some(key => key.toUpperCase() === admissionKey);
    st.wrapperEnv = { LAUNCH_WRAPPER_NAME: o.name, LAUNCH_WRAPPER_ID: base.wrapperLaunchId,
      ...(st.admissionChild || inheritedAdmission ? { [admissionKey]: st.admissionChild } : {}) };
    // Only an explicit auto request outside the active execution path can be
    // deferred here. Inert and owner-chosen launches keep their existing path;
    // active assignments already carry the cached intake and fenced decision.
    if (o.assign === 'auto' && !trace.assignment?.inert && !trace.assignment?.record && intake?.selectionShadow.advice?.status !== 'owner-choice') {
      const reason = intake?.selectionShadow.advice?.reason || 'intake-unavailable';
      const tempDir = settleTemp(false, 'ASSIGN_DEFERRED');
      trace.refusal = 'ASSIGN_DEFERRED';
      record({ status: 'FAILED', exitCode: 4, signal: null, failureClass: 'UNKNOWN', reason: `assign-deferred:${reason}`, tempDir });
      release(); say(`ASSIGN-DEFERRED reason=${reason}; nothing was started`); return 4;
    }
    // Assign mode: a launch whose model the operator did not confirm (or whose other model has no deviation reason) never starts.
    if (intake?.selectionShadow.advice?.assignment?.status === 'refused') {
      const reason = intake.selectionShadow.advice.assignment.reason;
      const tempDir = settleTemp(false, 'ASSIGN_CONFIRMATION');
      trace.refusal = 'ASSIGN_CONFIRMATION';
      record({ status: 'FAILED', exitCode: 3, signal: null, failureClass: 'UNKNOWN', reason: `assign-confirmation:${reason}`, tempDir });
      release(); say(`SELECTION REFUSED needs-operator-choice reason=${reason}; nothing was started`); return 3;
    }
    // Launch isolation: the full child environment is built by the shared work-root module, which removes every case variant of the
    // overridden names from the base first (a parent NPM_CONFIG_CACHE would otherwise coexist with our npm_config_cache and win on Windows).
    const env = { ...recordModeEnv(localTestEnv(require('../../.ai/bin/lib/seat-heavy.cjs').seatEnv(workRoot.childLaunchEnv(checked.context.executionEnv, launchTmp ? launchTmp.dir : null, launchTmp ? launchTmp.seatEnv : null), o.name)), o.certifier || roleOf.role === 'certifier'), ...st.wrapperEnv,
      ...proxyEnv, ...certLaunchEnv,
      ...(o['cycle-control'] ? {OPS_RUNTIME_DIR:runtime,CYCLE_CONTROL:'1'} : {}) };
    for (const key of Object.keys(env)) {
      if (key.toUpperCase() === 'LAUNCH_WRAPPER_AUTHOR_NAME' || (key !== admissionKey && key.toUpperCase() === admissionKey)) delete env[key];
    }
    const replacementEnv = require('./lib/reader-replacement.cjs').ENV;
    for (const key of Object.keys(env)) if (key.toUpperCase() === replacementEnv) delete env[key];
    if (deps.readerReplacementContext) env[replacementEnv] = JSON.stringify({ ...deps.readerReplacementContext, wrapperId: st.base.wrapperLaunchId });
    if (deps.seatEndAuthorName) env.LAUNCH_WRAPPER_AUTHOR_NAME = authorName;
    if (o.certifier) env.PROTOCOL_NO_FULL_SUITE = '1';
    // The child launcher reads the same operator confirmation and deviation reason as this intake did.
    if (o['confirm-model']) env.SELECTION_CONFIRM_MODEL = o['confirm-model'];
    if (o['deviation-reason']) env.SELECTION_DEVIATION_REASON = o['deviation-reason'];
    // the route check of a seat switch inside the child (seat-failover) reads the same record the route step read; the default record adds nothing
    if (gate.record && gate.record.recordFile) env[ROUTE_STATE_FILE_ENV] = gate.record.recordFile;
    const handed = handedDecision(gate.record);
    if (handed) env[ROUTE_DECISION_ENV] = handed; else if (env[ROUTE_DECISION_ENV] !== undefined) env[ROUTE_DECISION_ENV] = '';
    const snapDir = path.resolve(o.worktree);
    const snapBefore = snapshot(snapDir);
    st.base.head = snapBefore?.head;
    if (roleOf.role === 'author') {
      st.base.seatPersistenceBefore = seatPersistence.capture(snapDir);
      st.base.seatEndInputs = require('./lib/seat-end-retry.cjs').inputs(o);
      if (!o['no-gate']) st.base.candidateBefore = require('./ops-guard.cjs').captureAuthorCandidate(o.registry || path.join(runtime, 'CANDIDATES.md'), o.stream);
    }
    // The seat window starts here: the wrapper's own per-launch directory already exists, so it is not a new entry. A boundary
    // that cannot be read never blocks the launch; it is recorded as a problem in the terminal record's writeBoundary field.
    // WB-HEAL (wbh1): the seat's own new plain empty folder is removed here (WRITE-BOUNDARY HEALED); anything else stays counted.
    const boundaryBefore = writeBoundary.begin(boundary);
    const settleBoundary = () => {
      if (!boundary.applied || !boundaryBefore) return boundary.applied ? null : { applied: false, reason: boundary.reason };
      try { return writeBoundary.settle({ ctx: boundary, before: boundaryBefore, launchName: o.name, heal: true }); }
      catch (e) { return { applied: true, checked: false, problem: { code: 'BOUNDARY_SETTLE_FAILED', detail: String((e && e.message) || e).slice(0, 160) } }; }
    };
    const ring = st.ring;
    const log = st.log = o.log ? fs.createWriteStream(path.resolve(o.log), { flags: 'a' }) : null;
    // the last `USAGE ...` line of the child (cert-launch.cjs prints one when the client told its tokens) is copied into the terminal record
    // LAUNCH-RELIABILITY: every child line is activity for the idle watchdog; the SEAT-SPAWN decision and a named launcher refusal are kept (finding 1)
    st.lastOutput = Date.now();
    const onLine = (l, channel = 'stdout') => {
      const marker = channel === 'stdout' ? seatEnd.frame(l, authorName, st.base.wrapperLaunchId) : undefined;
      if (marker !== undefined) {
        const firstFrame = st.authorMarker === undefined;
        st.authorMarker = marker;
        if (firstFrame) st.markRunning && st.markRunning();
      }
      const m = SPAWN_LINE.exec(l);
      if (m && m[2] !== 'refused' && !st.seatSpawn) { st.seatSpawn = { at: new Date().toISOString(), route: m[1].slice(0, 200), decision: m[2] }; st.markRunning && st.markRunning(); launchResult(trace, say, 'started', o.name, `seat-spawn:${st.seatSpawn.route}`); timer.mark('launcher'); timer.print('launch-wrapper', o.name); }
      // the route of the last admitted decision of a seat launcher is the route the launch ended on: the row of the launch names it
      // (wrapperRow); a client the wrapper runs itself prints no decision, so a line of that shape in its output names nothing
      if (kind && m && m[2] !== 'refused') st.seatRoute = m[1].slice(0, 200);
      // a refused SEAT-SPAWN decision before any admitted one names the route refusal when the launcher prints no refusal line (lot9p F3)
      if (m && m[2] === 'refused' && !st.seatSpawn && !st.spawnRefusal) st.spawnRefusal = { code: 'ROUTE', line: l.slice(0, 300) };
      const r = !st.refusal && refusalOf(l);
      if (r) { st.refusal = r; st.markRunning && st.markRunning(); }
    };
    let pendingLine = '';
    // Keep whole byte streams separately for the shared strict model parser.
    // Never derive proof from a truncated prefix or from mixed engine output.
    const proofLimit = 1024 * 1024;
    st.proofStreams = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), unreadable: [] };
    const push = (chunk, channel = 'stdout') => {
      const proof = st.proofStreams;
      if (!proof.unreadable.includes(channel)) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (proof[channel].length + bytes.length > proofLimit) {
          proof[channel] = Buffer.alloc(0); proof.unreadable.push(channel);
        } else proof[channel] = Buffer.concat([proof[channel], bytes]);
      }
      if (channel === 'stdout') proxyTracker.push(chunk);
      const s = String(chunk); if (log) log.write(s); emitChunk(s); st.lastOutput = Date.now();
      // Stderr diagnostics cannot enter a structured stdout frame. Preserve
      // their existing fragment order in the diagnostic ring.
      if (channel === 'stderr') {
        for (const l of s.split(/\r?\n/)) if (l.trim()) { ring.push(l.slice(0, 300)); if (ring.length > 20) ring.shift(); onLine(l.trim(), 'stderr'); }
        return;
      }
      // A pipe chunk need not end at a line boundary. Bound the carry, including
      // enormous message lines; a suffix of a long line cannot forge a frame.
      const lines = (pendingLine + s).split('\n'); pendingLine = lines.pop();
      for (const raw of lines) {
        const l = raw.replace(/\r$/, '');
        if (!l.trim()) continue;
        ring.push(l.slice(0, 300)); if (ring.length > 20) ring.shift();
        if (/^USAGE /.test(l)) st.usageLine = l.trim().slice(0, 300);
        if (l.startsWith('USAGE_JSON ')) st.usageFields = require('../../.ai/bin/accounting/lib/run-usage.cjs').parseFrame(l);
        onLine(l.trim());
      }
      if (pendingLine.length > 8192) pendingLine = '\0';
    };
    let finished = false;
    const finish = async (exitCode, signal, reason) => {
      if (finished) return 1;
      finished = true;
      if (pendingLine) push('\n');
      const text = ring.join('\n');
      const validCode = (Number.isInteger(exitCode) && exitCode >= 0) ? exitCode : null;
      const ok = validCode === 0 && !signal;
      const detected = commitNote(snapBefore, snapshot(snapDir));
      if (detected && detected.line) { const w = `${detected.line}\n`; if (log) log.write(w); emitChunk(w); }
      const scoped = scopeNote(o, snapDir, detected);
      if (scoped) { const w = `${scoped.line}\n`; if (log) log.write(w); emitChunk(w); }
      const note = [detected ? (detected.note || detected) : null, scoped && scoped.note].filter(Boolean).join('; ') || null;
      const textClass = ok ? null : classify(validCode, signal, `${text}\n${reason || ''}`);
      // finding 6: a kill by the idle watchdog is IDLE; a failed launch still idle at its end with no more specific class is IDLE too
      let failureClass = ok ? null : st.idleKilled ? 'IDLE' : (st.idle && (textClass === 'UNKNOWN' || textClass === 'INTERRUPTED') ? 'IDLE' : textClass);
      proxyTracker.end();
      if (proxy.needsLocalProxy(proxyRoute) && proxyTracker.signal && !proxyTracker.final && !signal && !st.idleKilled) {
        let s; try { s = await proxy.refresh(proxyOptions); } catch { /* unknown never retries */ }
        failureClass = proxy.classifyProxyDrop({ signal: proxyTracker.signal, attempt: attemptId, endpoint: proxyTracker.endpoint, final: proxyTracker.final, exitCode: validCode, failureClass, down: s && s.state === 'down', stopped: fs.existsSync(path.join(runtime, `${o.name}.stopped.json`)) }) || failureClass;
      }
      const boundaryResult = settleBoundary();
      if (boundaryResult && boundaryResult.note) { const w = `${boundaryResult.note}\n`; if (log) log.write(w); emitChunk(w); }
      if (boundaryResult && boundaryResult.healedLine) { const w = `${boundaryResult.healedLine}\n`; if (log) log.write(w); emitChunk(w); }
      if (boundaryResult && boundaryResult.warning) { const w = `${boundaryResult.warning}\n`; if (log) log.write(w); emitChunk(w); }
      const authorResult = st.authorResult({ status: ok ? 'DONE' : 'FAILED', exitCode: validCode, failureClass });
      const tempDir = authorResult.seatEnd ? null : settleTemp(st.started && !ok, failureClass);
      const tl = tempLine(tempDir);
      if (tl) { if (log) log.write(tl); emitChunk(tl); }
      if (st.idleTimer) clearInterval(st.idleTimer);
      record({ ...authorResult, signal, reason: reason || (st.idleKilled ? `idle for ${idleKillMin} min (no output, no worktree change): the child tree was stopped` : null), lastLines: ring.slice(), note, tempDir, usage: st.usageLine, usageFields: st.usageFields, seatSpawn: st.seatSpawn, refusal: st.refusal, idle: st.idle, writeBoundary: boundaryResult });
      release();
      if (log) log.end();
      // An author end done by its facts exits 0 whatever the client exit was (sed3 F-2).
      return st.persistenceBlocked || st.endFailed ? 1 : st.endFailed === false ? 0 : st.seatRefused && ok ? 3 : ok ? 0 : (validCode !== null && validCode !== 0 ? validCode : 1);
    };

    if (o.engine === 'dispatch') {
      const gate = await proxy.waitForProxy({ ...proxyOptions, waitMs: 0 });
      if (!gate.ok) { trace.refusal = gate.reason; return await finish(null, null, gate.reason); }
      const changed = recheck();
      if (changed !== null) return closeUnrecorded(changed) ?? await finish(null, null, trace.refusal);
      if (!childFactsFresh()) { trace.refusal = 'TASK_FILE'; return await finish(null, null, 'child-descriptor-refused'); }
      return await engineRun({ o, deps, repo, runtime, base, snapDir, snapBefore, ring, log, push, release, launchTmp, st, settleTemp, record, settleBoundary, recheck, closeUnrecorded, flushShadow, certLaunchEnv });
    }
    // the running record keeps its meaning "the child exists" (consumers wait for the file and read childPid), so it is written after the spawn; a runtime directory that
    // cannot be written is found out BEFORE the child starts, by a probe file, and stops the launch while nothing runs
    ensureWritable(runtime);
    const preSpawnProxy = await proxy.waitForProxy({ ...proxyOptions, waitMs: 0 });
    const preSpawnTask = taskBefore ? proxySeats.facts(o.worktree, o['task-file']) : null;
    if (!preSpawnProxy.ok || (taskBefore && JSON.stringify(taskBefore) !== JSON.stringify(preSpawnTask))) {
      trace.refusal = preSpawnProxy.reason || 'TASK_FILE';
      return await finish(null, null, preSpawnProxy.reason || 'PROXY_TASK_CHANGED');
    }
    timer.mark('prepare');
    const changedBeforeSpawn = recheck();
    timer.mark('spawn-recheck');
    if (changedBeforeSpawn !== null) return closeUnrecorded(changedBeforeSpawn) ?? await finish(null, null, trace.refusal);
    flushShadow();
    return await new Promise((resolve, reject) => {
      admitAndPublish(o, deps, runtime, () => {
      try {
        let child;
        if (trace.assignment?.record) {
          try {
            base.assignLaunch = trace.assignment.finalCheck();
            o = trace.assignment.currentOptions();
            gate = trace.assignment.currentFacts().gate || gate;
            base.client = o.client; base.model = o.model; base.routeGate = gate.record;
            proxyClient = o.client;
            proxyRoute = proxy.route({ client: o.client, model: o.model, argv: o.command });
            proxyOptions = { ...proxyOptions, ...proxyRoute, argv: o.command };
            st.proxy.options = proxyOptions;
            if (proxy.needsLocalProxy(proxyRoute)) {
              env.COLABUS_PROXY_ATTEMPT = attemptId; env.COLABUS_PROXY_ENDPOINT = proxyTracker.endpoint;
              if (!proxyLease) proxyLease = proxySeats.lease(runtime, o.worktree, attemptId);
            } else { delete env.COLABUS_PROXY_ATTEMPT; delete env.COLABUS_PROXY_ENDPOINT; }
            const currentHanded = handedDecision(gate.record);
            if (currentHanded) env[ROUTE_DECISION_ENV] = currentHanded;
            else if (env[ROUTE_DECISION_ENV] !== undefined) env[ROUTE_DECISION_ENV] = '';
            if (taskBefore && JSON.stringify(taskBefore) !== JSON.stringify(proxySeats.facts(o.worktree, o['task-file']))) throw Error('task-changed');
            // The last check sees the argv that is spawned; the child gets the marks of its intent record (version 2 path).
            trace.assignment.beforeSpawn(o.command);
            base.selectionShadow = selectionForLaunch(intake, base.wrapperLaunchId, base.assignLaunch, {});
            if (typeof trace.assignment.childEnv === 'function') Object.assign(env, trace.assignment.childEnv());
          }
          catch (e) {
            trace.refusal = 'ASSIGN_DEFERRED';
            trace.assignment.cancel(e.code || e.message);
            base.assignLaunch = { ...trace.assignment.record, outcome: { status: 'not-started', failureClass: null, wallSeconds: null, verdicts: [], closedAt: new Date().toISOString() } };
            base.selectionShadow = selectionForLaunch(intake, base.wrapperLaunchId, { ...base.assignLaunch,
              skippedRanks: e.skipped || base.assignLaunch.skippedRanks }, { refused: e.code || e.message || 'recheck-unavailable' });
            const tempDir = settleTemp(false, 'ASSIGN_DEFERRED');
            record({ status: 'FAILED', exitCode: 4, signal: null, failureClass: 'UNKNOWN', reason: `assign-deferred:${e.code || e.message}`, tempDir });
            say(`ASSIGN-DEFERRED reason=${e.code || e.message}${e.skipped ? ` routes=${e.skipped.map(r => `${r.rank}:${r.reason}`).join(',')}` : ''}; nothing was started`);
            resolve(4); return;
          }
        }
        st.spawnEnv = env;
        try { st.retryRecheck(); }
        catch { settleTemp(false, trace.refusal); resolve(finish(null, null, trace.refusalLine)); return; }
        if (!childFactsFresh()) { trace.refusal = 'TASK_FILE'; resolve(finish(null, null, 'child-descriptor-refused')); return; }
        st.spawnEnv = env;
        // LAUNCH-OUTCOME-TRUTH (lot11x F4): a spawn that throws, and a child process Node returns without a PID (it was not spawned; the
        // cause follows in its error event: ENOENT, EACCES, ...), started nothing. The launch ends REFUSED class SPAWN_FAILED, prints
        // LAUNCH-RESULT refused and leaves no running record; its launch directory goes at once. The exit stays 1 and the record carries no
        // child exit code, as before this change (the launch record of the seat counter reads both).
        const spawnFailed = why => { if (finished) return; trace.refusal = 'SPAWN_FAILED'; settleTemp(false, 'SPAWN_FAILED'); resolve(finish(null, null, `spawn failed: ${why}`)); };
        try { child = (deps.spawn || spawn)(o.command[0], o.command.slice(1), { env, cwd: checked.context.executionCwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { spawnFailed(e.message); return; }
        if (child instanceof ChildProcess && !(Number.isInteger(child.pid) && child.pid > 0)) {
          child.on('error', e => spawnFailed(e.code || e.message));
          child.on('close', () => spawnFailed('the child process has no PID'));
          return;
        }
        st.lastOutput = Date.now();
        st.child = child;
        if (trace.assignment?.record && Number.isInteger(child.pid) && child.pid > 0) trace.assignment.markSpawned(child.pid);
        if (proxyReservation) proxySeats.change(proxyReservation, { state: 'spawned', pid: child.pid });
        timer.mark('admission');
        st.started = true; st.onSpawn(`pid=${child.pid}`);
        const stopControl = require('./lib/cycle-stop.cjs').watchStop({runtime,name:o.name,startedAt,worktree:base.worktree,child,onNotice:s=>say(`CYCLE-STOP ${s}`)});
        child.on('close',()=>stopControl.close());
        child.on('error',()=>stopControl.close());
        const runningFile = path.join(runtime, `${o.name}.running.json`);
        const runningBase = { ...base, childPid: child.pid, cycleStop:true, ...(base.launchRole === 'author' ? { seatStarted: st.seatStarted() } : {}) };
        writeJson(runningFile, runningBase);
        if (trace.assignment?.record) trace.assignment.published();
        // the running record follows the spawn proof, the refusal and the idle flag (written only while the launch is not finished)
        st.markRunning = () => { if (finished) return; try { writeJson(runningFile, { ...runningBase, ...(base.launchRole === 'author' ? { seatStarted: st.seatStarted() } : {}), ...(st.seatSpawn ? { seatSpawn: st.seatSpawn } : {}), ...st.runningRefusal(), ...(st.idle ? { idle: st.idle } : {}) }); } catch { /* the record stays as it was */ } };
        if (reader && idleMin > 0 && o['idle-minutes'] === undefined && o['idle-kill-minutes'] === undefined && !deps.readerReplacementAttempt) {
          const publish = replacement => {
            // Write before stop/spawn. A refused write cannot spend another attempt.
            const file = path.join(runtime, `${o.name}.${finished ? 'terminal' : 'running'}.json`);
            const current = readJson(file);
            if (!current || current.startedAt !== base.startedAt) throw Error('replacement-record-changed');
            writeJson(file, { ...current, readerReplacement: replacement });
            base.readerReplacement = replacement;
            runningBase.readerReplacement = replacement;
            say(`READER-REPLACEMENT name=${o.name} reason=READER_SILENT ordinal=1 state=${replacement.state}${replacement.refusal ? ` refusal=${replacement.refusal}` : ''}`);
          };
          trace.readerBase = base;
          trace.readerReplacement = require('./lib/reader-replacement.cjs').create(o, base, child, {
            ...deps.readerReplacement, runtime, env: deps.env, launcher: kind, publish, finished: () => finished,
            silent: () => {
              const di = deps.idle || {}, now = di.now || Date.now;
              const changed = (di.lastChange || worktreeChange)(base.worktree);
              return now() - Math.max(st.lastOutput, Number.isFinite(changed) ? changed : 0) >= idleMin * (di.minuteMs || 60000);
            },
          });
        }
        if (st.seatSpawn || st.refusal) st.markRunning();
        // finding 6: the idle watchdog (deps.idle { tickMs, minuteMs, now, lastChange } is for the tests)
        if (idleMin > 0) {
          const di = deps.idle || {};
          const minuteMs = di.minuteMs || 60000;
          const now = di.now || Date.now;
          const lastChangeOf = di.lastChange || worktreeChange;
          st.idleTimer = setInterval(() => {
            if (finished) return;
            const t = now();
            let last = st.lastOutput;
            if (t - last >= idleMin * minuteMs) { const w = lastChangeOf(base.worktree); if (Number.isFinite(w) && w > last) last = w; }
            const idleMs = t - last;
            if (idleMs >= idleMin * minuteMs) {
              if (!st.idle) {
                st.idle = { since: new Date(last).toISOString(), flaggedAt: new Date(t).toISOString(), minutes: idleMin };
                say(`SEAT-IDLE name=${o.name} idle=${Math.floor(idleMs / minuteMs)}m since=${st.idle.since} (no output and no worktree change; a client waiting for a permission prompt looks the same)`);
                if (reader) {
                  st.idle.reason = 'READER_SILENT';
                  say(`SEAT-ROUTE-SILENT name=${o.name} client=${base.client || '(none)'} model=${base.model || '(none)'} reason=READER_SILENT after=${idleMin}m`);
                }
                st.markRunning();
              }
              if (reader && !deps.readerReplacementAttempt) trace.readerReplacement?.tick();
              if (idleKillMin && idleMs >= idleKillMin * minuteMs && !st.idleKilled) {
                st.idleKilled = true;
                say(`SEAT-IDLE-STOP name=${o.name} idle=${Math.floor(idleMs / minuteMs)}m limit=${idleKillMin}m; the child tree is stopped and the launch ends FAILED class IDLE`);
                stopTree(child, deps);
              }
            } else if (st.idle && !st.idleKilled) {
              say(`SEAT-ACTIVE name=${o.name} after=${Math.floor((t - Date.parse(st.idle.since)) / minuteMs)}m`);
              st.idle = null;
              st.markRunning();
            }
          }, di.tickMs || Math.min(60000, minuteMs));
          if (st.idleTimer.unref) st.idleTimer.unref();
        }
        child.stdout.on('data', push);
        child.stderr.on('data', chunk => push(chunk, 'stderr'));
        child.on('error', e => { finish(null, null, `spawn error: ${e.code || e.message}`).then(resolve, reject); });
        child.on('close', (code, signal) => { finish(code, signal, null).then(resolve, reject); });
      } catch (e) { reject(e); }
      }, st.claimUntil ?? null).catch(e => { trace.refusal = e.code || 'SLOT_TIMEOUT'; resolve(finish(3, null, e.code || 'seat-admission-failed')); });
    });
  } catch (err) {
    return abort(err);
  }
}

// ---- --engine dispatch: the command runs through the L4 executor, under its liveness, lease and leaf-first stop ----

const ENGINE_STATE_DIR = '.ai/runtime/dispatch-wrapper';
// engine classes that map straight onto a launch-record/1 class; the two vocabularies are separate layers
const ENGINE_CLASS_MAP = { AUTH_ERROR: 'AUTH', RATE_LIMIT: 'QUOTA', QUOTA_EXHAUSTED: 'QUOTA', NETWORK_ERROR: 'TRANSPORT', PROVIDER_ERROR: 'TRANSPORT' };

// launch-record/1 failure class of an engine result: STALL stays STALL, the hard ceiling is a supervisor kill (INTERRUPTED),
// a missing declared output is CONTENT, an unrecorded survivor is ORPHAN; a class the executor recognized maps directly,
// everything else keeps the legacy text classification of the child's own output.
function engineFailureClass(res, text) {
  if (!res || res.status === 'DONE') return null;
  if ((res.unrecordedProcesses || []).length || /^(?:attempt-not-settled|unsettled-attempt):/.test(res.reason || '')) return 'ORPHAN';
  if (res.class === 'STALL') return 'STALL';
  if (res.class === 'TIMEOUT') return 'INTERRUPTED';
  if (res.class === 'INVALID_OUTPUT') return 'CONTENT';
  if (ENGINE_CLASS_MAP[res.class]) return ENGINE_CLASS_MAP[res.class];
  if (Number.isInteger(res.exitCode) && res.exitCode >= 0) return classify(res.exitCode, null, text);
  return 'UNKNOWN';
}

// Executor signal/error sentinels are not child exit codes. Policy refusals and
// supervisor stops always exit 1, even if the stopped child happened to exit 0/7.
function engineOutcome(res, text) {
  const childCode = Number.isInteger(res.exitCode) && res.exitCode >= 0 ? res.exitCode : null;
  const ok = res.status === 'DONE' && childCode === 0;
  const failureClass = ok ? null : (engineFailureClass(res, text) || 'UNKNOWN');
  const supervisorFailure = res.status === 'BLOCKED' || ['ORPHAN', 'STALL', 'INTERRUPTED'].includes(failureClass);
  const exitCode = supervisorFailure ? null : childCode;
  return { ok, exitCode, failureClass, code: ok ? 0 : (exitCode !== null && exitCode !== 0 ? exitCode : 1) };
}

// A minimal git workdir for the attempt: the executor watches it (progress, scope stop) and runs the command in it.
function prepareEngineScratch(name, baseDir) {
  const dir = fs.mkdtempSync(path.join(baseDir || os.tmpdir(), `lww-${name}-`));
  const g = args => git(dir, args);
  fs.writeFileSync(path.join(dir, 'README.md'), 'launch-wrapper engine scratch\n');
  const ok = g(['init', '-q', '-b', 'main']).code === 0 && g(['add', 'README.md']).code === 0
    && g(['-c', 'user.name=launch-wrapper', '-c', 'user.email=wrapper@example.invalid', 'commit', '-q', '-m', 'scratch']).code === 0;
  if (!ok) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} throw new Error('git scratch preparation failed'); }
  return dir;
}

async function engineRun(ctx) {
  const { o, deps, repo, runtime, base, snapDir, snapBefore, ring, log, push, release, launchTmp, st, settleTemp, record, settleBoundary, certLaunchEnv } = ctx;
  const emitChunk = deps.write || (s => process.stdout.write(s));
  const executor = deps.executor || require(path.resolve(__dirname, '..', '..', '.ai', 'bin', 'protocol-dispatch', 'executor.cjs'));
  const slot = { id: `lw-${o.name}`, route: { client: 'child', model: '' } };
  const stateDir = path.resolve(repo, ENGINE_STATE_DIR);
  const logPath = path.join(stateDir, 'logs', `${slot.id}-1.log`);
  // The executor appends to a persistent slot log. Earlier author attempts
  // cannot supply this attempt's raw marker or structured proof frames.
  let tailed = 0;
  if (base.launchRole === 'author') {
    try { tailed = fs.statSync(logPath).size; }
    catch (e) { if (e.code !== 'ENOENT') throw Error('engine-log-unreadable'); }
  }
  const runningPath = path.join(runtime, `${o.name}.running.json`);
  let scratch;
  try {
    scratch = prepareEngineScratch(o.name, launchTmp && launchTmp.dir);
  } catch (e) {
    record({ status: 'FAILED', exitCode: null, signal: null, failureClass: 'UNKNOWN', reason: `engine scratch failed: ${e.message}`, lastLines: [], note: null, tempDir: settleTemp(false, 'UNKNOWN') });
    release();
    if (log) log.end();
    return 1;
  }
  const registry = {
    schema: 'clients/1',
    clients: {
      child: {
        binary: o.command[0], present: true, source: 'launch-wrapper argv', command: o.command,
        model: { how: 'none', listing: null }, effort: { how: 'none', values: null, note: null },
        env: { ...launchTmpEnv(launchTmp), ...localTestEnv(), LAUNCH_WRAPPER_AUTHOR_NAME: deps.seatEndAuthorName || '', ...st.proxy.env, ...st.wrapperEnv, ...certLaunchEnv, PROTOCOL_PACKET_ENGINE: 'dispatch', PROTOCOL_HANDOFF_MODE: '', ...recordModeEnv({}, o.certifier || base.launchRole === 'certifier'), ...(o.certifier ? { PROTOCOL_NO_FULL_SUITE: '1' } : {}), ...(base.routeGate && base.routeGate.recordFile ? { [ROUTE_STATE_FILE_ENV]: base.routeGate.recordFile } : {}), ...(handedDecision(base.routeGate) || process.env[ROUTE_DECISION_ENV] !== undefined ? { [ROUTE_DECISION_ENV]: handedDecision(base.routeGate) } : {}) },
        resume: { command: null, sessionId: null, note: 'none' }, usage: 'none', failureModes: []
      }
    }
  };
  const dispatch = { stateDir: ENGINE_STATE_DIR };
  // Scratch preparation can change the inputs. The in-memory child adapter
  // never replaces the host snapshot checked by the wrapper.
  const changed = ctx.recheck();
  if (changed !== null) {
    if (ctx.closeUnrecorded(changed) !== null) return changed;
    record({ status: 'FAILED', exitCode: changed, signal: null, failureClass: 'CONFIG_ERROR', reason: 'engine-preflight-changed', tempDir: settleTemp(false, 'CONFIG_ERROR') });
    release();
    if (log) log.end();
    return changed;
  }
  ctx.flushShadow();
  try {
    await admitAndPublish(o, deps, runtime, () => {
      st.retryRecheck();
      writeJson(runningPath, { ...base, childPid: null, ...(base.launchRole === 'author' ? { seatStarted: st.seatStarted() } : {}) });
    }, st.claimUntil ?? null);
  } catch (e) {
    const refusal = { code: e.code || 'SLOT_TIMEOUT', line: e.code === 'SEAT_END_RETRY_REFUSED' ? e.message : e.code || 'seat-admission-failed' };
    record({ status: 'FAILED', exitCode: null, signal: null, failureClass: refusal.code, reason: refusal.line, refusal, tempDir: settleTemp(false, refusal.code) });
    release(); if (log) log.end(); return 3;
  }
  if (base.launchRole === 'author') st.markRunning = () => {
    try {
      const running = readJson(runningPath);
      if (!running || running.ended) return;
      // a refusal the record took earlier goes when the seat is proven
      const { refusal: _earlier, ...kept } = running;
      writeJson(runningPath, { ...kept, seatStarted: st.seatStarted(), ...(st.seatSpawn ? { seatSpawn: st.seatSpawn } : {}), ...st.runningRefusal() });
    } catch { /* the record stays as it was */ }
  };
  // the running record follows the engine child (the watch command checks it) and the tailer tees the engine log like the legacy pipe
  let childPid = null;
  const pidTimer = setInterval(() => {
    const lease = executor.readLease(slot.id, stateDir);
    const pid = lease && lease.attempts.length ? lease.attempts[lease.attempts.length - 1].root.pid : null;
    if (pid && pid !== childPid) {
      childPid = pid;
      const running = readJson(runningPath);
      if (running && !running.ended) writeJson(runningPath, { ...running, childPid: pid });
    }
  }, 500);
  const drainTail = () => {
    try {
      if (!fs.existsSync(logPath)) return;
      const size = fs.statSync(logPath).size;
      if (size <= tailed) return;
      const fd = fs.openSync(logPath, 'r');
      try {
        const buf = Buffer.alloc(size - tailed);
        const read = fs.readSync(fd, buf, 0, buf.length, tailed);
        tailed += read;
        if (read > 0) push(buf.toString('utf8', 0, read));
      } finally { fs.closeSync(fd); }
    } catch {}
  };
  const tailTimer = setInterval(drainTail, 250);
  let res;
  // the executor runs in this process: its own temp use (hooks dir, git scratch) follows os.tmpdir(), so TEMP/TMP point at the launch dir for the run
  const savedTemp = {};
  for (const [k, v] of Object.entries(launchTmpEnv(launchTmp))) { savedTemp[k] = process.env[k]; process.env[k] = v; }
  try {
    st.retryRecheck();
    st.started = true; st.onSpawn('engine=dispatch');
    res = await executor.executeAttempt(slot, 1, dispatch, registry, {
      repoRoot: repo, workdir: scratch, sessionId: `${slot.id}-1`, message: 'launch-wrapper engine child',
      ...((deps.engineLimits && deps.engineLimits.stallSeconds) ? { stallSeconds: deps.engineLimits.stallSeconds } : (o['stall-seconds'] ? { stallSeconds: Number(o['stall-seconds']) } : {})),
      ...((deps.engineLimits && deps.engineLimits.hardSeconds) ? { hardSeconds: deps.engineLimits.hardSeconds } : (o['hard-seconds'] ? { hardSeconds: Number(o['hard-seconds']) } : {})),
      ...(deps.executorOpts || {})
    });
  } catch (e) {
    res = { status: 'FAILED', class: 'PROCESS_CRASH', reason: `engine error: ${e.message}`, exitCode: null };
  } finally {
    clearInterval(pidTimer);
    clearInterval(tailTimer);
    drainTail();
    push('\n'); // finish a last structured frame even when the client wrote no LF
    try { fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    for (const [k, v] of Object.entries(savedTemp)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  // the running record keeps the engine root identity even after a fast attempt the poller never saw
  const lease = executor.readLease(slot.id, stateDir);
  const rootPid = lease && lease.attempts.length ? lease.attempts[lease.attempts.length - 1].root.pid : null;
  const running = readJson(runningPath);
  if (running && !running.ended) writeJson(runningPath, { ...running, childPid: rootPid });
  const text = ring.join('\n');
  let { ok, exitCode, failureClass, code } = engineOutcome(res, text);
  st.proxy.tracker.end();
  if (require('../../.ai/bin/ops-tools/proxy-health.cjs').needsLocalProxy(st.proxy.options) && st.proxy.tracker.signal && !st.proxy.tracker.final && !['ORPHAN', 'STALL', 'INTERRUPTED'].includes(failureClass)) {
    const proxy = require('../../.ai/bin/ops-tools/proxy-health.cjs');
    let s; try { s = await proxy.refresh(st.proxy.options); } catch { /* unknown */ }
    failureClass = proxy.classifyProxyDrop({ signal: st.proxy.tracker.signal, attempt: st.proxy.attempt, endpoint: st.proxy.tracker.endpoint, final: st.proxy.tracker.final,
      exitCode, failureClass, down: s && s.state === 'down', stopped: fs.existsSync(path.join(runtime, `${o.name}.stopped.json`)) }) || failureClass;
  }
  const detected = commitNote(snapBefore, snapshot(snapDir));
  if (detected && detected.line) { const w = `${detected.line}\n`; if (log) log.write(w); process.stdout.write(w); }
  const scoped = scopeNote(o, snapDir, detected);
  if (scoped) { const w = `${scoped.line}\n`; if (log) log.write(w); process.stdout.write(w); }
  const note = [detected ? (detected.note || detected) : null, scoped && scoped.note].filter(Boolean).join('; ') || null;
  const reason = ok ? null : `engine ${res.status}${res.class ? ` class=${res.class}` : ''}${res.reason ? `: ${res.reason}` : ''}`;
  const boundaryResult = settleBoundary();
  if (boundaryResult && boundaryResult.note) { const w = `${boundaryResult.note}\n`; if (log) log.write(w); emitChunk(w); }
  if (boundaryResult && boundaryResult.healedLine) { const w = `${boundaryResult.healedLine}\n`; if (log) log.write(w); emitChunk(w); }
  if (boundaryResult && boundaryResult.warning) { const w = `${boundaryResult.warning}
`; if (log) log.write(w); process.stdout.write(w); }
  const authorResult = st.authorResult({ status: ok ? 'DONE' : 'FAILED', exitCode, failureClass });
  const tempDir = authorResult.seatEnd ? null : settleTemp(st.started && !ok, failureClass);
  const tl = tempLine(tempDir);
  if (tl) { if (log) log.write(tl); process.stdout.write(tl); }
  record({
    ...authorResult, signal: null,
    reason, lastLines: ring.slice(), note, tempDir, usage: st.usageLine, usageFields: st.usageFields, seatSpawn: st.seatSpawn, refusal: st.refusal, writeBoundary: boundaryResult
  });
  release();
  if (log) log.end();
  return st.persistenceBlocked || st.endFailed ? 1 : st.endFailed === false ? 0 : code;
}

function selftest() {
  const assert = require('node:assert/strict');
  const s = (head, branch, oid) => ({ head, branch: branch || null, branchOid: oid || null });
  const m = 'refs/heads/m';
  assert.equal(compareSnapshots(s('a', m, 'a'), s('a', m, 'a')), null);
  assert.deepEqual(compareSnapshots(s('a', m, 'a'), s('b', m, 'b')), { headBefore: 'a', headAfter: 'b', changedRefs: [m] });
  assert.deepEqual(compareSnapshots(s('a'), s('b')), { headBefore: 'a', headAfter: 'b', changedRefs: [] });
  assert.deepEqual(compareSnapshots(s('a', m, 'a'), s('a', m, 'b')).changedRefs, [m]);
  assert.equal(compareSnapshots(null, s('a')), null);
  assert.equal(commitNote(null, s('a')), 'snapshot-unavailable');
  assert.equal(commitNote(s('a', m, 'a'), s('a', m, 'a')), null);
  assert.equal(commitNote(s('a'), s('b')).line, 'WARN agent-committed head-before=a head-after=b refs-changed=0');
  assert.equal(engineFailureClass({ status: 'DONE', class: null }, ''), null);
  assert.equal(engineFailureClass({ status: 'FAILED', class: 'STALL', exitCode: null }, ''), 'STALL');
  assert.equal(engineFailureClass({ status: 'BLOCKED', class: 'TIMEOUT', exitCode: null }, ''), 'INTERRUPTED');
  assert.equal(engineFailureClass({ status: 'FAILED', class: 'INVALID_OUTPUT', exitCode: 0 }, ''), 'CONTENT');
  assert.equal(engineFailureClass({ status: 'BLOCKED', class: 'POLICY_FAILURE', unrecordedProcesses: [4242] }, ''), 'ORPHAN');
  assert.equal(engineFailureClass({ status: 'BLOCKED', class: 'POLICY_FAILURE', reason: 'attempt-not-settled: process-alive: recorded:4242' }, ''), 'ORPHAN');
  assert.equal(engineFailureClass({ status: 'BLOCKED', class: 'POLICY_FAILURE', reason: 'unsettled-attempt: not settled' }, ''), 'ORPHAN');
  assert.equal(engineFailureClass({ status: 'FAILED', class: 'AUTH_ERROR', exitCode: 7 }, ''), 'AUTH');
  assert.equal(engineFailureClass({ status: 'FAILED', class: 'RATE_LIMIT', exitCode: 7 }, ''), 'QUOTA');
  assert.equal(engineFailureClass({ status: 'FAILED', class: 'PROCESS_CRASH', exitCode: 7 }, 'plain failure'), 'UNKNOWN');
  assert.equal(engineFailureClass({ status: 'FAILED', class: 'PROCESS_CRASH', exitCode: -1 }, 'plain failure'), 'UNKNOWN');
  process.stdout.write('SELFTEST ok\nRESULT exit=0\n');
  return 0;
}

function watch(o) {
  const runtime = recordsRuntime(o);
  const now = o.now ? Date.parse(o.now) : Date.now();
  const grace = Number(o['grace-min'] || 5) * 60000;
  let silent = 0;
  let releaseFailed = false;
  if (!fs.existsSync(runtime)) { process.stdout.write('RESULT exit=0 silent=0 (no runtime directory)\n'); return 0; }
  for (const f of fs.readdirSync(runtime).filter(n => n.endsWith('.running.json'))) {
    const r = readJson(path.join(runtime, f));
    if (!r || r.claimReleasedAt) continue;
    const terminal = readJson(path.join(runtime, `${r.name}.terminal.json`));
    // A wrapper may die after terminal publication and before release. Reconcile
    // only a matching finished generation whose wrapper AND child are gone.
    // Never release on a terminal marker alone or while either process is live.
    if (terminal && ['DONE','FAILED','REFUSED'].includes(terminal.status) && terminal.endedAt
        && terminal.name === r.name && terminal.stream === r.stream && terminal.owner === r.owner
        && seatSlots.sameAttempt(r, terminal) && r.stream && r.owner
        && !alive(r.wrapperPid) && !alive(r.childPid)) {
      const released = guard(o, ['release', '--stream', r.stream, '--owner', r.owner, '--seat', r.name, '--not-after', terminal.endedAt]);
      if (released.status !== 0) { releaseFailed = true; process.stderr.write(`CLAIM_RELEASE_FAILED name=${r.name}\n`); }
      else markClaimReleased(runtime, r.name, r.startedAt);
      continue;
    }
    // A foreign terminal never authorizes release. Preserve an ambiguous record of this attempt for reconciliation
    // rather than replacing it with a new terminal. A terminal of another attempt of the name (a retry reuses the
    // name) is that attempt's outcome: it never hides the silent death of the attempt that runs now.
    if (r.ended || (terminal && seatSlots.sameAttempt(r, terminal))) continue;
    if (now - Date.parse(r.startedAt) < grace) continue;
    if (alive(r.wrapperPid) || alive(r.childPid)) continue;
    const result = seatEnd.settlePersistence(r, seatEnd.terminal(r, { status: 'FAILED', exitCode: null, signal: null, failureClass: 'INTERRUPTED',
      refusal: r.refusal, seatStarted: seatOf(r) || r.seatStarted, reason: 'process gone, no terminal marker (died silently)', lastLines: [] }), seatPersistence.terminal);
    writeTerminal(runtime, r.name, r, result);
    if (result.seatEnd) process.stdout.write(`SEAT-END name=${r.name} class=${result.seatEnd.class} failure=${result.seatEnd.failureClass || '-'} commits=${result.seatEnd.commits?.join(',') || (result.seatEnd.commits ? 'none' : 'unknown')}\n`);
    if (r.stream && r.owner) {
      const released = guard(o, ['release', '--stream', r.stream, '--owner', r.owner, '--seat', r.name]);
      if (released.status !== 0) { releaseFailed = true; process.stderr.write(`CLAIM_RELEASE_FAILED name=${r.name}\n`); }
      else markClaimReleased(runtime, r.name, r.startedAt);
    }
    process.stdout.write(`FAILED_SILENT name=${r.name} stream=${r.stream} owner=${r.owner} started=${r.startedAt} (replace the certifier now)\n`);
    silent++;
  }
  process.stdout.write(`RESULT exit=${silent || releaseFailed ? 1 : 0} silent=${silent}\n`);
  return silent || releaseFailed ? 1 : 0;
}

function status(o) {
  const repo = path.resolve(o.repo || process.cwd());
  const runtime = recordsRuntime(o);
  if (!fs.existsSync(runtime)) { process.stdout.write('no runtime directory\nRESULT exit=0\n'); return 0; }
  // The operator layer adds state, handoff, last change and last commit; without it (an older install) the lines stay as they were.
  const rows = new Map();
  let counts = null;
  try {
    const layer = require('../../.ai/bin/operator/layer.cjs');
    const root = mainRoot(repo);
    let settings;
    try { settings = layer.loadSettings(root); } catch { settings = layer.parseSettings({}); }
    const result = layer.launchRows(root, settings, { runtime });
    for (const r of result.rows) rows.set(r.name, r);
    counts = layer.counts(result.rows);
  } catch (e) { process.stdout.write(`WARN status details unavailable: ${String((e && e.message) || e).slice(0, 160)}\n`); }
  const more = (name, running) => {
    const r = rows.get(name);
    if (!r) return '';
    const parts = [`task=${r.task || '-'}`];
    if (running) parts.push(`state=${r.state}`);
    parts.push(`handoff=${r.handoff}`);
    if (r.idleMinutes !== undefined) parts.push(`idle=${r.idleMinutes}m threshold=${r.threshold.stallMinutes}m(${r.threshold.source})`);
    if (r.stallReason) parts.push(`stall=${r.stallReason}`);
    if ('lastChange' in r) parts.push(`lastChange=${r.lastChange || 'none'} lastCommit=${r.lastCommit ? `${r.lastCommit} ${r.lastCommitSha}` : 'none'}`);
    return ` ${parts.join(' ')}`;
  };
  for (const f of fs.readdirSync(runtime).filter(n => n.endsWith('.terminal.json'))) {
    const t = readJson(path.join(runtime, f));
    if (t) process.stdout.write(`${t.status.padEnd(6)} ${t.name} stream=${t.stream} exit=${t.exitCode} class=${t.failureClass || '-'} wall=${t.wallSeconds}s ended=${t.endedAt}${more(t.name, false)}\n`);
  }
  // One identity rule (seat-slots.cjs): only the terminal record of the same attempt (wrapper PID and start) ends a running
  // record; the terminal of another attempt of the name is listed above as that attempt's outcome and hides nothing.
  for (const f of fs.readdirSync(runtime).filter(n => n.endsWith('.running.json'))) {
    const r = readJson(path.join(runtime, f));
    if (r && !r.ended && !seatSlots.sameAttempt(r, readJson(path.join(runtime, `${r.name}.terminal.json`)))) process.stdout.write(`RUNNING ${r.name} stream=${r.stream} started=${r.startedAt} alive=${alive(r.wrapperPid) || alive(r.childPid)}${more(r.name, true)}\n`);
  }
  // WRITE-BOUNDARY (P-149): the audit counters are read from the same runtime directory as the launch records; a counter of
  // one is a warning that a later launch refuses, above one it has already repeated.
  try {
    const wb = writeBoundary.counters(path.join(runtime, writeBoundary.AUDIT_FILE));
    process.stdout.write(`${wb.line}\n`);
  } catch (e) { process.stdout.write(`WRITE-BOUNDARY audit unavailable: ${String((e && e.code) || (e && e.message) || e).slice(0, 80)}\n`); }
  process.stdout.write(`RESULT exit=0${counts ? ` alive=${counts.alive} stalled=${counts.stalled} dead=${counts.dead} handoffPending=${counts.pending}` : ''}\n`);
  return 0;
}

// LAUNCH-RELIABILITY finding 1: the real state of a launch after its start, read from its records and its launch output only (it starts and
// stops nothing). One line, exit 0 for VERIFY-OK and for VERIFY-ENDED status=DONE, else 1 (2 on usage errors):
//   VERIFY-OK N proof=seat-spawn route=R            the admitted SEAT-SPAWN line of a live launch (a kernel seat launcher under a route record)
//   VERIFY-OK N proof=alive-after-settle            spawnProof none (another launcher, or no route record): the launch is live --settle seconds after its start
//   VERIFY-REFUSED N class=C detail                 a named refusal: of the child (PRECERT, ROUTE, PREFLIGHT_HEAD, LAUNCHER, WORKROOT) or, before any record, of the wrapper in --out
//   VERIFY-DEAD N class=C                           the launch ended FAILED, or its wrapper is gone without a terminal record (class INTERRUPTED)
//   VERIFY-ENDED N status=DONE                      the launch already ended DONE; a refusal line that its child printed changes nothing
//   VERIFY-TIMEOUT N state=S                        no proof inside --timeout: no-record, or launcher-running-no-spawn
// Records older than --since (default: 60 seconds before the call) belong to an earlier launch of the same name and are not read.
// A launcher that knows its wrapper process names it (ctx.wrapperPid): the record of another process is another start, and the wait goes on.
// The refusals of the shared launch preflight (the host registry and the child admission) are refusals of the wrapper too.
const WRAPPER_REFUSAL = /^(LAUNCH REFUSED.*|ROUTE-GATE REFUSED.*|CHILD PREFLIGHT REFUSED.*|CLIENT REGISTRY REFUSED.*|WORKROOT REFUSED.*|SLOT REFUSED.*|QUOTA (?!allow).*|PRECERT REFUSED.*|[A-Z0-9_.-]+_PRECERT_REFUSED.*|[A-Z0-9_.-]+_ROUTE_REFUSED.*|SEAT-FAILOVER REFUSED.*)$/m;
const REFUSAL_CLASS = [[/^CHILD PREFLIGHT/, 'CHILD_PREFLIGHT'], [/^CLIENT REGISTRY/, 'REGISTRY'], [/PRECERT/, 'PRECERT'], [/ROUTE/, 'ROUTE'], [/^LAUNCH REFUSED by the claim/, 'CLAIM'], [/^LAUNCH REFUSED by the gate/, 'LAUNCH_GATE'], [/^WORKROOT/, 'WORKROOT'], [/^SLOT/, 'SLOT_TIMEOUT'], [/^QUOTA/, 'QUOTA']];
function verifyOnce(o, ctx) {
  const { runtime, since, now, settleMs, io, wrapperPid, until } = ctx;
  const TORN = {};
  const rd = f => { try { return JSON.parse(io.readFileSync(f, 'utf8')); } catch (e) { return e instanceof SyntaxError ? TORN : null; } };
  const written = f => { try { return io.statSync(f).mtimeMs; } catch { return NaN; } };
  // until: the clock of a start check, which reads no record of the future
  const fresh = r => r && typeof r.startedAt === 'string' && Date.parse(r.startedAt) >= since && !(Date.parse(r.startedAt) > until);
  const own = r => (r && (wrapperPid === undefined || r.wrapperPid === wrapperPid) ? r : null);
  const runningFile = path.join(runtime, `${o.name}.running.json`);
  const found = rd(runningFile);
  // a running record of this time without a readable process number proves no start and gets none by waiting
  if (found && !(Number.isSafeInteger(found.wrapperPid) && found.wrapperPid > 0) && (fresh(found) || (typeof found.startedAt !== 'string' && written(runningFile) >= since))) {
    return { ok: false, line: `VERIFY-REFUSED ${o.name} class=GATE unreadable wrapper pid` };
  }
  const running = own(found);
  // a terminal record that names another launch is not the record of this one (lot11x F1)
  const terminal = own((t => (t && t.name === o.name ? t : null))(rd(path.join(runtime, `${o.name}.terminal.json`))));
  if (fresh(terminal) && (!fresh(running) || running.startedAt === terminal.startedAt)) {
    // the end decides before a printed line: a launch that ended DONE was not refused, whatever text its child wrote
    if (terminal.status === 'DONE') return { ok: true, line: `VERIFY-ENDED ${o.name} status=DONE exit=${terminal.exitCode}` };
    // the named refusal of an ended launch: its refusal line, or the class its record names when the launcher printed none (NO_SEAT_SPAWN)
    const named = terminalRefusal(terminal);
    if (named) return { ok: false, line: `VERIFY-REFUSED ${o.name} class=${named.code || named.class} ${String(named.line || named.fix || '').slice(0, 160)}` };
    return { ok: false, line: `VERIFY-DEAD ${o.name} class=${terminal.failureClass || 'UNKNOWN'} exit=${terminal.exitCode === null ? 'none' : terminal.exitCode}` };
  }
  if (fresh(running) && !running.ended) {
    // while the child runs only a seat launcher with no admitted seat is refused by its line; any other child is judged by its end
    if (refusalRule({ spawnProof: running.spawnProof, seat: seatOf(running), ended: false }) !== 'stands') running.refusal = null;
    if (running.refusal) return { ok: false, line: `VERIFY-REFUSED ${o.name} class=${running.refusal.code} ${String(running.refusal.line || '').slice(0, 160)}` };
    if (!ctx.alive(running.wrapperPid)) return { ok: false, line: `VERIFY-DEAD ${o.name} class=INTERRUPTED reason=the wrapper is gone without a terminal record` };
    if (running.seatSpawn) return { ok: true, line: `VERIFY-OK ${o.name} proof=seat-spawn route=${running.seatSpawn.route}` };
    if (running.spawnProof !== 'seat-spawn-line' && now - Date.parse(running.startedAt) >= settleMs) return { ok: true, line: `VERIFY-OK ${o.name} proof=alive-after-settle settle=${Math.round(settleMs / 1000)}s` };
    return { ok: null, state: 'launcher-running-no-spawn' };
  }
  if (fresh(running)) return { ok: false, line: `VERIFY-DEAD ${o.name} class=UNKNOWN reason=the launch ended and its terminal record is not there` };
  const outFile = path.resolve(o.out || path.join(runtime, `${o.name}.launch.out`));
  let text = '', outputAt = NaN;
  try { outputAt = io.statSync(outFile).mtimeMs; if (outputAt >= since) text = io.readFileSync(outFile, 'utf8').replace(/^\uFEFF/, ''); } catch { /* no launch output */ }
  // the outcome line counts only when it was written at or after the verified start and never in the future
  // (lot11x F2; a file time may lead the process clock by FILE_CLOCK_SLACK_MS); the older refusal lines below keep their window
  const result = outputAt <= now + FILE_CLOCK_SLACK_MS ? launchOutcome(text, o.name) : null;
  if (result?.state === 'refused') return { ok: false, line: `VERIFY-REFUSED ${o.name} class=${result.detail} ${result.line.slice(0, 160)}` };
  const m = WRAPPER_REFUSAL.exec(text) || LAUNCHER_REFUSAL.exec(text);
  if (m) { const cls = (REFUSAL_CLASS.find(([re]) => re.test(m[1])) || [null, refusalClass(m[1])])[1]; return { ok: false, line: `VERIFY-REFUSED ${o.name} class=${cls} ${m[1].slice(0, 160)}` }; }
  return { ok: null, state: 'no-record' };
}
const START_SETTLE_SECONDS = 45;
// The one start check of the launchers (an author, a reader), from the start of their wrapper process. The start is proven by the admitted
// SEAT-SPAWN line. Where the launch can print none (spawnProof none: a host without a route record, or an engine of the host) a wrapper
// that lives settleMs after its start proves it; a reader passes Infinity, so only the line counts for it. Reads only.
// -> { ok, status: OK | REFUSED | DEAD | ENDED | TIMEOUT, line }
async function verifyStart({ name, runtimeDir, startedMs, wrapperPid, timeoutMs = 180000, pollMs = 5000, settleMs = START_SETTLE_SECONDS * 1000, deps = {} }) {
  if (launchNameProblem(name)) throw new Error('SEAT-VERIFY-NAME: one safe seat segment is required');
  const clock = deps.now || Date.now, sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const ctx = { runtime: path.resolve(runtimeDir || '.'), since: startedMs === undefined ? clock() - 60000 : startedMs, wrapperPid, settleMs, io: deps.io || fs, alive: deps.alive || alive };
  const end = clock() + timeoutMs;
  let r;
  for (;;) {
    const now = clock();
    r = verifyOnce({ name }, { ...ctx, now, until: now });
    if (r.ok !== null || clock() >= end) break;
    await sleep(pollMs);
  }
  if (r.ok === null) return { ok: false, status: 'TIMEOUT', line: `VERIFY-TIMEOUT ${name} state=${r.state} after=${Math.round(timeoutMs / 1000)}s` };
  const status = /^VERIFY-([A-Z]+)/.exec(r.line)[1];
  if (r.ok && status !== 'OK') return { ok: false, status, line: `${r.line} (no start proof: the launch ended before one was read)` };
  return { ok: r.ok, status, line: r.line };
}
async function verify(o, deps = {}) {
  if (!o.name || launchNameProblem(o.name)) { process.stderr.write('verify needs --name (a launch name)\n'); return 2; }
  const num = (k, d, lo, hi) => { if (o[k] === undefined) return d; const n = Number(o[k]); return /^\d{1,5}$/.test(o[k]) && n >= lo && n <= hi ? n : NaN; };
  const timeout = num('timeout', 180, 0, 86400); const poll = num('poll', 5, 1, 600); const settle = num('settle', START_SETTLE_SECONDS, 0, 3600);
  if ([timeout, poll, settle].some(Number.isNaN)) { process.stderr.write('verify: --timeout, --poll and --settle need whole seconds\n'); return 2; }
  const clock = deps.now || Date.now;
  const since = o.since !== undefined ? Date.parse(o.since) : clock() - 60000;
  if (Number.isNaN(since)) { process.stderr.write('verify: --since must be an ISO time\n'); return 2; }
  const runtime = recordsRuntime(o);
  const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
  const end = clock() + timeout * 1000;
  let state = 'no-record';
  for (;;) {
    const r = verifyOnce(o, { runtime, since, now: clock(), settleMs: settle * 1000, io: deps.fs || fs, alive: deps.alive || alive });
    if (r.ok !== null) { process.stdout.write(`${r.line}\n`); return r.ok ? 0 : 1; }
    state = r.state;
    if (clock() >= end) break;
    await sleep(poll * 1000);
  }
  process.stdout.write(`VERIFY-TIMEOUT ${o.name} state=${state} after=${timeout}s\n`);
  return 1;
}

async function main(argv, deps = {}) {
  const cmd = argv[0];
  const o = parseArgs(argv.slice(1));
  if (!['run', 'watch', 'status', 'selftest', 'verify'].includes(cmd) || o.error) { process.stderr.write(`${o.error || 'usage: launch-wrapper.cjs run|watch|status|verify [options] -- <command>'}\n`); return 2; }
  if (cmd === 'run') return run(o, deps);
  if (cmd === 'verify') return verify(o, deps);
  if (cmd === 'watch') return watch(o);
  if (cmd === 'selftest') return selftest();
  return status(o);
}

// The future integration consumes the SAME full local-ref audit as dispatch;
// legacy WARN behaviour is retained pending the scope check and the mode act.
const { permissionAudit, permissionSnapshot } = require('../../.ai/bin/protocol-dispatch/workdir.cjs');
module.exports = { mainRoot, precertWrapperStep, get quotaCoverageAudit() { return require('./quota-launch-hook.cjs').coverageAudit; }, permissionAudit, permissionSnapshot, classify, snapshot, compareSnapshots, commitNote, scopeNote, engineFailureClass, engineOutcome, resolveTmpRoot, configuredTmpRoot, driveRootCandidate, resolveWorkRoot: workRoot.resolveWorkRoot, workRootRefusal: workRoot.workRootRefusal, launchWorkEnv: workRoot.launchWorkEnv, kernelWorkEnv: workRoot.kernelWorkEnv, launchNameProblem, MAX_NAME_LENGTH, READER_SILENCE_MINUTES, prepareLaunchTmp, finishLaunchTmp, writeTerminal, main, launchRole, refusalOf, refusalRule, verifyOnce, SPAWN_LINE, IDLE_DEFAULT_MINUTES };
module.exports.terminalRefusal = terminalRefusal;
module.exports.verifyStart = verifyStart;
module.exports.requestStop = require('./lib/cycle-stop.cjs').requestStop;
module.exports.kernelRoot = kernelRoot;
module.exports.recordModeEnv = recordModeEnv;
module.exports.localTestEnv = localTestEnv;
module.exports.assignRuntimeStep = assignRuntimeStep;
module.exports.assignAllStep = assignAllStep;
module.exports.preflight = preflight;
module.exports.previewBoundary = previewBoundary;
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; });
