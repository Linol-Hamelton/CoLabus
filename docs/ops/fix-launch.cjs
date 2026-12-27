'use strict';
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const repoPaths = require('../../.ai/bin/repo-paths.cjs');
const { loadRegistry, validateRegistry } = require('../../.ai/bin/protocol-dispatch/registry.cjs');
const registrySnapshot = require('../../.ai/bin/lib/registry-snapshot.cjs');
const { effortArgs } = require('../../.ai/bin/protocol-dispatch/clients.cjs');
const seatMcp = require('../../.ai/bin/lib/seat-mcp.cjs');
const exactHead = require('../../.ai/bin/lib/exact-head.cjs');
const phases = require('../../.ai/bin/lib/launch-phases.cjs');
// What only a real launch does after its read-only phase: each step reserves, writes or starts, so a dry run names it as not checked.
const LATER_STEPS = Object.freeze(['injection-observation', 'work-root', 'packet-publication', 'export-directory', 'head-and-registry-reread', 'client-start']);
const { identity: seatIdentity, spawnClient, FIX_FIRST } = require('./seat-failover.cjs'); // the one reader of the fallback client and model; the one spawn point of a client; the first route

// <main checkout>/.ai/runtime of the repository these files live in (env OPS_RUNTIME_DIR overrides; repo-paths.cjs)
const DEFAULT_RUNTIME = repoPaths.runtimeDir();
const unknownUsageFields = e => ({ tokens: null, cost: { usd: null, basis: 'unknown', priceSnapshot: null, formula: null, reason: `usage derivation failed: ${String((e && e.message) || e).slice(0, 200)}` } });
const recordFailedLine = e => `RECORD-WRITE-FAILED code=${String((e && e.code) || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN'}`;
function value(argv, name, dflt) { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : dflt; }
function options(argv) { return { worktree: value(argv, 'worktree'), name: value(argv, 'name'), promptFile: value(argv, 'prompt-file'), expect: value(argv, 'expect-sha'), branch: value(argv, 'branch', ''), dryRun: argv.includes('--dry-run'),
  packetRole: value(argv, 'packet-role'), packetStage: value(argv, 'packet-stage'), packetFrame: value(argv, 'packet-frame'), packetProfile: value(argv, 'packet-profile'), packetRetrieval: value(argv, 'packet-retrieval'), allowExecutorPacket: argv.includes('--allow-executor-packet'),
  packetContext: value(argv, 'packet-context'), packetStream: value(argv, 'packet-stream'),
  // the one way past the launch gate of the packet: a row of the kernel bypass register (BP-nnn), never an environment value
  packetBypass: value(argv, 'packet-bypass'),
  taskFile: value(argv, 'task-file'), selectionBase: value(argv, 'selection-base'), expectTaskSha256: value(argv, 'expect-task-digest', ''),
  effort: value(argv, 'effort'), tier: value(argv, 'tier', 'T7') }; }
const MODEL = FIX_FIRST.model; // the first route is read from seat-failover FIX_FIRST, the pair the early route check decides
// P-L3-005: the project supplies its own registry, as for cert-launch.
// A missing or broken registry refuses; an absent or unavailable client entry also refuses.
// No fallback or error-message discrimination: only registered clients can begin a task.
// EFFORT-EXPLICIT: effort must be explicitly provided; no default is applied.
function effortFor(o, registry) {
  const reg = registry || loadRegistry(undefined, o.worktree);
  const cfg = reg.clients && Object.hasOwn(reg.clients, 'claude') && reg.clients.claude;
  if (!cfg || cfg.present !== true) {
    const state = require('../../.ai/bin/lib/client-registry.cjs');
    const root = path.resolve(o.worktree || state.MODULE_ROOT);
    const error = state.failure('CLIENT_UNAVAILABLE', path.join(root, state.RELATIVE), root);
    return { ok: false, args: [], effortUsed: null, code: error.code, file: error.file, error: error.message };
  }
  // EFFORT-EXPLICIT: pass effort as-is without default; effortArgs will refuse if missing for effort-capable routes
  return effortArgs('claude', o.effort, reg);

}

function buildInvocation(o, env = process.env, packet) {
  if (o.client === 'mcode') require('../../.ai/bin/lib/mcode-route.cjs').assertLaunch('fixer');
  o = { ...o, registry: o.registry || loadRegistry(undefined, o.worktree) };
  const effort = (o.effortArgs ? { args: o.effortArgs } : effortFor(o, o.registry)).args || [];
  // the prompt the client reads: the copy whose first line points to the packet of this launch, when the prompt pointed to another one
  const legacyArgText = `Read ${(o.pointedPromptFile || o.promptFile).replace(/\\/g, '/')} and execute it exactly (end with the DONE or BLOCKED marker named in the prompt).`;
  // One line only: cmd.exe /c ends the command line at the first newline (see cert-launch.cjs buildInvocation).
  // The client is spawned WITHOUT a text encoding (encoding 'buffer'): its streams stay BYTES to the strict decode of
  // the ONE derivation path (deriveForLaunch); nothing here decodes a client stream.
  const timeout = require('../../.ai/bin/lib/client-command-timeout.cjs');
  let argText = timeout.append(o.instructionText ?? legacyArgText, timeout.lookup(o.client || 'claude', o.registry), packet?.pointerLine);
  // the newer decision blocks the launch gives (launch-packet-phase.cjs publish) come before the task
  if (o.decisionsPointer) argText = `${o.decisionsPointer} ${argText}`;
  // PROTO-DEC-0251 requests structured usage on every run. The JSON result carries
  // tokens and modelUsage; token pricing remains separate from the subscription.
  const mcp = o.seatMcp || seatMcp.plan({ role: 'fixer', root: o.worktree, env });
  if (mcp.list.some(s => s.name === 'semgrep')) argText += ` ${require('../../.ai/bin/lib/semgrep-mcp.cjs').RESTRICTION}`;
  // the codebase-memory tools outside the read-only list are denied by name after the config file (seat-mcp.cjs claudeArgs)
  const mcpArgs = mcp.mode === 'user' ? [] : ['--strict-mcp-config', ...(mcp.mode === 'kernel' && o.seatMcpConfigFile ? ['--mcp-config', o.seatMcpConfigFile.replace(/\\/g, '/'), ...seatMcp.claudeArgs(mcp.list)] : [])];
  return { command: 'cmd.exe', args: ['/c', 'claude', '--model', MODEL, ...effort, '--dangerously-skip-permissions', ...mcpArgs, '-p', argText, '--output-format', 'json'], spawnOptions: { cwd: o.worktree, encoding: 'buffer', env: { ...env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' }, maxBuffer: 536870912 }, argText };
}

// The child proof of the version 2 path (tools/assign/assign-all-launch.cjs childCheck), loaded from its resolved path.
// A copy without the module has no version 2 path: a launch that carries its marks there is refused, never trusted.
const ASSIGN_ALL_LAUNCH_MODULE = path.join(__dirname, '..', '..', 'tools', 'assign', 'assign-all-launch.cjs');
function assignAllChild(launcher, own, env, deps) {
  if (fs.existsSync(ASSIGN_ALL_LAUNCH_MODULE)) return require(ASSIGN_ALL_LAUNCH_MODULE).childCheck(launcher, own, env, deps);
  return ['ASSIGN_ALL_ASSIGNMENT_ID', 'ASSIGN_ALL_ASSIGNMENT_DIGEST', 'ASSIGN_ALL_INTENT_DIR'].some(k => env[k] !== undefined)
    ? { status: 'deferred', diagnostic: 'module-absent', line: 'ASSIGN-DEFERRED reason=AA-CHILD effective=advise request=unknown' } : null;
}
function main(argv, deps = {}) {
  const auto = argv.some((s, i) => s === '--assign=auto' || s === '--assign' && argv[i + 1] === 'auto');
  if (auto && !(deps.env || process.env).LAUNCH_WRAPPER_NAME) { (deps.say || console.log)('ASSIGN-DEFERRED reason=wrapper-required; nothing was started'); return 4; }
  return require('./seat-failover.cjs').run(argv, deps, launchOnce, 'fix');
}

function launchOnce(argv, deps = {}) {
  const o = options(argv);
  const assigned = value(argv, 'assign') === 'auto';
  if (assigned && !(deps.env || process.env).LAUNCH_WRAPPER_NAME) { (deps.say || console.log)('ASSIGN-DEFERRED reason=wrapper-required; nothing was started'); return 4; }
  // With the wrapper's marks the intent record decides the route, consumed once; a recovery attempt of the same intent
  // is refused, never a fallback.
  if (assigned) {
    const proof = assignAllChild('fix-launch', { ...seatIdentity(argv), effort: o.effort ?? null,
      worktree: o.worktree, taskFile: o.taskFile || '' }, deps.env || process.env, deps.assignAllChild);
    if (proof && proof.status !== 'verified') { (deps.say || console.log)(`${proof.line} diagnostic=${proof.diagnostic}; nothing was started`); return 4; }
  }
  // Recovery changes only the transport/model. The fixer retains its SHA/branch,
  // packet, shadow and report contract on every attempt.
  const stated = deps.seatFallback || assigned ? seatIdentity(argv) : null;
  if (stated && stated.problem) throw new Error(stated.problem);
  o.client = stated ? stated.client : FIX_FIRST.client;
  o.model = stated ? stated.model : MODEL;
  o.vibeModels = deps.vibeModels;
  const io = deps.fs || fs;
  const spawnSync = deps.spawnSync || childProcess.spawnSync;
  const runtime = deps.runtimeDir || DEFAULT_RUNTIME;
  const say = deps.say || (line => console.log(line));
  // The read-only phase of the launch (.ai/bin/lib/launch-phases.cjs): one ordered list of checks, each ONE function for a dry run and a real launch. A check prints
  // nothing while the list runs and writes nothing; every independent refusal is reported, a check that needs a refused one is skipped with that reason and is no pass,
  // and the line a refusal leaves in the call file is carried by the refusal and written by the real launch only.
  const certLaunch = require('./cert-launch.cjs');
  const callFile = path.join(runtime, `${o.name}-call.txt`);
  const git = args => certLaunch.noHooksSpawn(spawnSync)('git', args, { cwd: o.worktree, encoding: 'utf8', env: repoPaths.closedGitEnv() }); // P12(a): hooks off for the launcher's git
  const packetPhase = deps.packetPhase || require('./lib/launch-packet-phase.cjs');
  let packetState = null;
  let exact = null; let branch = ''; let eff = null;
  const checks = [
    phases.step('argv', 'USAGE', [], (say, error) => {
      if (!o.worktree || !o.name || !o.promptFile || !o.expect) { error('usage: --worktree --name --prompt-file --expect-sha [--branch]'); return 2; }
    }),
    // The report path pin and the receipt pin belong to the certifier launcher: a fix launch that is given one refuses instead of silently ignoring a pin it cannot honour.
    phases.step('certifier-options', 'CERTIFIER_OPTION_REFUSED', [], (say, error) => {
      if (argv.some(a => /^--expect-(?:report-path|receipt-digest)(?:=|$)/.test(a))) { error('--expect-report-path and --expect-receipt-digest are certifier options; the fix launcher cannot honour them; nothing was started'); return 2; }
    }),
    // P3 (INJECTION-DEFENSE R2): a pinned task digest must be one sha256 value; the digest itself is checked by the task-pin check below (cert-launch.cjs taskPinGate)
    phases.step('task-pin-form', 'TASK_PIN_INVALID', ['argv'], (say, error) => {
      if (o.expectTaskSha256) {
        o.taskPinHex = certLaunch.shaHex(o.expectTaskSha256);
        if (!o.taskPinHex) { error('--expect-task-digest must be one sha256 value (64 hex characters); nothing was started'); return 2; }
      }
    }),
    // Launch isolation: the name becomes a directory name under the work root; a traversal is refused here (exit 2) exactly as
    // cert-launch refuses it, before anything is created, and prepareLaunchDir refuses it again defensively.
    phases.step('name', 'NAME_UNSAFE', ['argv'], (say, error) => {
      if (!require('./launch-packet.cjs').SAFE_SEGMENT.test(o.name)) { error('name must be one safe path segment'); return 2; }
    }),
    phases.step('vibe-model', 'VIBE_MODEL_UNKNOWN', ['argv'], (say, error) => {
      if (o.client === 'vibe' && !require('./served-model.cjs').vibeAlias(o.model, o.vibeModels).known) { error('unknown vibe model; nothing was started'); return 2; }
    }),
    // a kilo fallback route is built by cert-launch buildInvocation: its wakeup tool is off, and a caller config that cannot be merged refuses here
    phases.step('kilo', 'KILO_REFUSED', ['argv'], (say, error) => {
      if (o.client === 'kilo') {
        const kiloConfig = certLaunch.kiloSeatConfig(deps.env || process.env);
        if (!kiloConfig.ok) { error(`KILO REFUSED reason=${kiloConfig.reason}; the wakeup tool cannot be turned off; nothing was started`); return 2; }
      }
    }),
    // The registry snapshot of the launch (registry-snapshot.cjs): the registry of the host of the launched worktree, read ONCE here, for a dry run and a real launch
    // alike, and handed to every reader of the launch. No registry of the kernel checkout, of the working directory or of a sample stands in for it.
    phases.step('registry', 'REGISTRY_UNAVAILABLE', ['argv'], say => {
      try {
        o.registry = deps.registry || registrySnapshot.take(o.worktree, validateRegistry);
        require('../../.ai/bin/lib/client-registry.cjs').requireClient(o.registry, o.client, o.worktree);
      } catch (error) { say(`EFFORT REFUSED reason=registry unavailable (${error.message}); nothing was started`); return 2; }
    }),
    // the place of the call file inside the launch runtime: the runtime directory is there already, so nothing is made here
    phases.step('output', 'OUTPUT_UNSAFE', ['name'], (say, error) => {
      try { require('./launch-packet.cjs').assertContainedOutput(runtime, callFile, io, false); }
      catch (fault) { error(`refusing unsafe launcher output: ${fault.message}`); return 2; }
    }),
    // The expected commit is a prefix of the full head (exact-head.cjs); the head is the full commit id from here on. A branch that
    // is not the stated one is its own refusal, named beside the head refusal when both hold.
    phases.step('head', 'PREFLIGHT_FAIL', ['name'], say => {
      exact = exactHead.check(o.expect, git);
      // a branch that cannot be read is no branch: it matches no stated one
      let named = null; try { named = git(['rev-parse', '--abbrev-ref', 'HEAD']); } catch { named = null; }
      branch = String((named && named.stdout) || '').trim();
      const branchOff = Boolean(o.branch) && branch !== o.branch;
      if (!exact.ok || branchOff) {
        const why = [exact.ok ? '' : exactHead.refusalText(exact, o.expect), branchOff ? `BRANCH_MISMATCH branch=${branch} expected=${o.branch}` : ''].filter(Boolean).join('; ');
        say(`${o.name.toUpperCase()}_DONE PREFLIGHT_FAIL ${why}`);
        return { exit: 2, code: exact.ok ? 'BRANCH_MISMATCH' : exact.code, call: `exit=PREFLIGHT_FAIL ${why}` };
      }
    }),
    phases.step('packet-options', 'PACKET_OPTIONS_INVALID', ['argv'], (say, error) => {
      if (Boolean(o.packetRole) !== Boolean(o.packetStage)) { error('--packet-role and --packet-stage must be given together'); return 2; }
    }),
    // P3: the task file is hashed and a pinned digest that no longer holds refuses the start, before anything is created (the same gate as cert-launch.cjs).
    phases.step('task-pin', 'TASK_PIN_REFUSED', ['name', 'task-pin-form'], say => {
      const taskPin = certLaunch.taskPinGate(o, io);
      if (!taskPin.ok) return certLaunch.pinLine('TASK_PIN_REFUSED', taskPin.reason, o, say);
      o.taskSha256 = taskPin.hex;
    }),
    // the effort of the route by the registry row of the client (P-L3-005 R-L3-005.7)
    phases.step('effort', 'EFFORT_REFUSED', ['registry'], say => {
      eff = o.client === 'claude' ? effortFor(o, o.registry) : certLaunch.effortFor(o, o.registry);
      if (!eff.ok) { say(`EFFORT REFUSED reason=${eff.error} (P-L3-005 R-L3-005.7); nothing was started`); return 2; }
      o.effortArgs = eff.args;
    }),
    phases.step('packet', 'PACKET_REFUSED', ['head', 'packet-options', 'task-pin'], say => {
      try {
        packetState = packetPhase.plan({ o, head: exact.head, branch, launchRole: 'fixer', runtime, io, env: deps.env || process.env, deps, run: certLaunch.noHooksSpawn(spawnSync), say, gateStop: certLaunch.gateStop });
        if (packetState.exit) return { exit: packetState.exit, code: packetState.g?.problem?.code || 'PACKET_REFUSED' };
      } catch (error) {
        if (certLaunch.isPacketSecretRefusal(error)) return certLaunch.pinLine('PACKET_SECRET_REFUSED', `credential-shaped-packet kind=${error.kind}`, o, say);
        say(`PACKET REFUSED reason=${error.message}; nothing was started`); return 3;
      }
    }),
  ];
  const pre = phases.run(checks, o);
  phases.report(pre, { say, error: deps.error || console.error, dryRun: o.dryRun, label: 'fix-launch', later: LATER_STEPS });
  if (!pre.ok) {
    if (!o.dryRun && packetState?.g?.problem) {
      const g = packetState.g; g.planning = false;
      certLaunch.gateRefusal(g.problem, { ...g, say: () => {} });
    }
    // the real launch leaves the lines of its refusals in the call file; the place of that file is checked again there, so an unsafe one gets nothing
    const lines = phases.callLines(pre);
    if (!o.dryRun && lines.length) {
      try { require('./launch-packet.cjs').assertContainedOutput(runtime, callFile, io, true); io.writeFileSync(callFile, `${lines.join('\n')}\n`, 'utf8'); } catch { /* the refusal stands without its call file */ }
    }
    return pre.exit;
  }
  if (o.dryRun) { say(`DRY-RUN fix-launch name=${o.name}`); return 0; }
  const done = `${o.name.toUpperCase()}_DONE`;
  const head = exact.head;
  // Advisory L1 lines for the package data files before the client starts (cert-launch.cjs observeInjection); the launch never changes.
  require('./cert-launch.cjs').observeInjection(o, deps, io, say, runtime);
  // Launch isolation (docs/ops/lib/work-root.cjs): the work root of this launcher's repository is enforced for every launched child; TEMP, TMP, TMPDIR
  // and the toolchain caches point inside a per-launch directory created FRESH for this launch (an inherited TEMP that carries the marker of an
  // earlier run is not accepted again) with every cache directory created fresh and exclusively inside it, marker-kept for retention. A refusal
  // starts nothing and names the reason and the recovery line.
  const workTool = deps.workRoot || require('./lib/work-root.cjs');
  const work = workTool.kernelWorkEnv({ repo: path.resolve(__dirname, '..', '..'), name: o.name, env: deps.env || process.env, io, client: o.client });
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
  const env = deps.env || process.env;
  const PG = packetState.PG, g = packetState.g, packet = packetState.packet, contextual = packetState.contextual;
  const gio = certLaunch.packetGuard(io, o, deps, say, runtime);
  try { packetPhase.publish(packetState, o, gio, say); }
  catch (error) {
    if (certLaunch.isPacketSecretRefusal(error)) return certLaunch.packetSecretRefusal(error, o, io, say, callFile);
    say('PACKET REFUSED reason=packet-publication-failed; nothing was started'); return 3;
  }
  // PROTO-DEC-0215 item 1: as in cert-launch, a vibe launch (a seat-fallback route here) gets a NEW EMPTY directory per launch
  // and --output-dir; the served model is read only from its export.json after the exit.
  if (o.client === 'vibe') {
    try { o.exportDir = io.mkdtempSync(path.join(runtime, 'launch-export-')); }
    catch (error) { say(`EXPORT-DIR-FAILED code=${String((error && error.code) || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN'}; nothing was started`); return 2; }
  }
  // The head is read again before the heartbeat and the client: a worktree that moved since the read-only phase starts nothing.
  const headNow = exactHead.check(head, git);
  if (!headNow.ok) { const why = exactHead.refusalText(headNow, head); io.appendFileSync(callFile, `exit=PREFLIGHT_FAIL ${why}\n`, 'utf8'); say(`${done} PREFLIGHT_FAIL ${why}`); return 2; }
  // So is the registry: the file of the snapshot still holds the bytes the checks of this launch read.
  const registryNow = registrySnapshot.changed(o.registry);
  if (registryNow) { const why = `${registryNow.code} the client registry of the host changed after the checks of this launch`; io.appendFileSync(callFile, `exit=PREFLIGHT_FAIL ${why}\n`, 'utf8'); say(`${done} PREFLIGHT_FAIL ${why}`); return 2; }
  const heartbeat = deps.heartbeat || repoPaths.heartbeatFor(runtime, say);
  const hb = heartbeat.start(o.name);
  const startedAt = (deps.now || (() => new Date()))().toISOString();
  // A fixer seat gets the kernel servers (.ai/bin/lib/seat-mcp.cjs); the same plan reaches a fallback route built by cert-launch
  const mcpSeat = { client: o.client, launchRole: 'fixer', worktree: o.worktree };
  o.seatMcp = require('./cert-launch.cjs').seatMcpPlan(mcpSeat, work, io);
  o.seatMcpConfigFile = mcpSeat.seatMcpConfigFile;
  require('./cert-launch.cjs').writeSeatMcpLine(io, runtime, o.name, o.seatMcp.line);
  const fixerInvocation = buildInvocation(o, work.env, packet);
  if (o.client === 'claude' && (deps.seatFallback || assigned)) fixerInvocation.args[fixerInvocation.args.indexOf('--model') + 1] = o.model;
  const invocation = o.client === 'claude' ? fixerInvocation : require('./cert-launch.cjs').buildInvocation({ ...o, instructionText: fixerInvocation.argText, decisionsPointer: undefined }, work.env, packet);
  // The same read-only intake as author/certifier seats, before the client starts.
  const writer = require('../../.ai/bin/launch-record.cjs');
  const wrapperFields = writer.wrapperFields(env, o.name);
  let intake = null;
  try {
    const wrapperOwnsAdmission = wrapperFields.wrapperLaunchId && env.LAUNCH_WRAPPER_ADMISSION_FOR === o.name;
    const launchId = wrapperOwnsAdmission ? null : writer.buildLaunchRecord({ name: o.name, startedAt }).launchId;
    intake = require('../../tools/assign/launch-intake.cjs').capture({ launcher: 'fix-launch', name: o.name, launchId,
      worktree: o.worktree, taskFile: o.taskFile || o.promptFile, base: o.selectionBase, role: packet ? packet.role : 'fixer', stageKind: 'kernel',
      stream: contextual?.stream || o.packetStream,
      deviationReason: value(argv, 'deviation-reason'), confirmModel: value(argv, 'confirm-model'),
      say, ownerExplicit: argv.includes('--client') || argv.includes('--model'),
      operator: { client: o.client, model: o.model, effort: eff.effortUsed } },
    { ...(deps.intake || {}), resolverShadow: deps.resolverShadow, runtimeDir: runtime, shadowDeps: { now: () => new Date(startedAt) } });
  } catch { /* the shadow never blocks a launch */ }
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
  // The client starts only through the one spawn point (seat-failover spawnClient): the route of o.client and o.model (claude and MODEL on the
  // first launch, the fallback route of a switch) is recorded immediately before the spawn; a refused route starts nothing. The first route was
  // already decided by seat-failover run before anything of the launch existed and is handed here; later spawns are decided here.
  // The launch gate at the start (as in cert-launch.cjs): the packet is still the one of the kernel and of the head the worktree stands on now.
  if (g && packet) {
    const stale = PG.staleProblem({ worktree: o.worktree, packetPath: packet.packetPath, head: (git(['rev-parse', 'HEAD']).stdout || '').trim(), compiler: (deps.launchPacket || require('./launch-packet.cjs')).loadCompiler(o.worktree), io });
    if (stale) { const stop = certLaunch.gateStop(stale, g); if (stop !== null) { heartbeat.stop(hb); return stop; } }
  }
  const result = spawnClient({ client: o.client, model: o.model, deps, env, say, io, callFile }, invocation, spawnSync);
  heartbeat.stop(hb);
  if (result.routeRefusal) {
    const refusedMarker = done.replace(/_DONE$/, '_ROUTE_REFUSED');
    io.appendFileSync(callFile, `marker=${refusedMarker}\n${refusedMarker} exit=3 reason=${result.routeRefusal.code} end=${(deps.now || (() => new Date()))().toISOString()}\n`, 'utf8');
    say(`${refusedMarker} exit=3 reason=${result.routeRefusal.code}; the client was not started`);
    return 3;
  }
  // After the exit the export file must be there; a vibe route that wrote no export.json proves no served model
  // (PROTO-DEC-0215 item 1 reads only that file), so the launch is REFUSED with its named reason: an unproven vibe seat never stands.
  let exportMissing = false;
  if (o.client === 'vibe') {
    try { exportMissing = !io.statSync(path.join(o.exportDir, 'export.json')).isFile(); }
    catch { exportMissing = true; }
  }
  const exportMissingText = exportMissing ? 'VIBE-EXPORT-REFUSED reason=export-missing; the launch is not a verdict' : '';
  const endedAt = (deps.now || (() => new Date()))().toISOString();
  // PROTO-DEC-0169 item 4: served model from a source outside the report; advisory, never changes exit or marker.
  // The ONE derivation path deriveForLaunch(context) reads the launch that really ran - the argv and the spawn
  // environment this launcher started the client with (a seat-fallback route builds it through cert-launch buildInvocation, so a vibe route carries
  // its alias environment and its --output-dir), the export directory, the streams apart - and returns requestedModelVia and the served-model proof
  // TOGETHER. The claude -p text route prints no model line, so this records source=none until the client offers one. No call of requestedModelVia
  // or deriveServedModel remains here.
  let served = null; let servedFields = {}; let servedText = ''; let mismatch = null; let servedNote = '';
  try {
    const sm = deps.servedModel || require('./served-model.cjs');
    // The stream fields are the BYTES spawnSync returned (encoding 'buffer'); the ONE derivation path is the only decode,
    // and the decoded text below (the usage, the call file body) is what it returned AFTER the check. The record fields,
    // the SERVED line and the note travel inside the one return (record, line, note).
    served = sm.deriveForLaunch({ client: o.client, model: o.model, registry: o.registry, root: o.worktree, args: invocation.args, env: invocation.spawnOptions && invocation.spawnOptions.env, stdout: result.stdout, stderr: result.stderr, startedAt, endedAt, logDir: env.MIMOCODE_LOG_DIR, workdir: o.worktree, exportDir: o.exportDir, vibeModels: o.vibeModels });
    servedFields = served.record || {}; servedText = served.line || '';
    servedNote = served.note || '';
    if (served.match === false && served.servedModel && served.confidence !== 'none') mismatch = served;
  } catch { served = null; servedFields = {}; servedText = ''; mismatch = null; servedNote = ''; }
  // PROBE-SERVED-MODEL: the named class of the mismatch (as in cert-launch.cjs)
  const mismatchClass = mismatch ? (mismatch.mismatchClass || 'SERVED_MODEL_MISMATCH') : null;
  const mismatchText = mismatch ? `SERVED_MODEL_MISMATCH requested=${o.model} served=${mismatch.servedModel} source=${mismatch.source} class=${mismatchClass}; the launch is not a verdict` : '';
  // Tokens and cost (cost-record): claude is a flat-fee client (cost basis subscription); tokens only when the json format was asked for. Never changes the exit.
  // The decoded text of the streams, produced after the check - never a decode of the launcher's own.
  const decodedStreams = served && served.decoded ? served.decoded : {};
  const captured = `${typeof decodedStreams.stdout === 'string' ? decodedStreams.stdout : ''}${typeof decodedStreams.stderr === 'string' ? decodedStreams.stderr : ''}`;
  let usage = { fields: {}, info: {} }; let usageText = '';
  try {
    const writer = deps.usageTool || require('../../.ai/bin/launch-record.cjs');
    usage = writer.usageRecordFields({ client: o.client, model: o.model, output: decodedStreams.stdout || '', startedAt, endedAt, env, workdir: o.worktree }, deps.usage || {});
    usageText = (writer.usageLine && writer.usageLine(usage.fields)) || '';
  } catch (e) { usage = { fields: unknownUsageFields(e), info: {} }; usageText = ''; }
  const body = usage.info && typeof usage.info.resultText === 'string' ? usage.info.resultText : captured;
  const authorOutput = usage.info && typeof usage.info.resultText === 'string' ? usage.info.resultText : (decodedStreams.stdout || '');
  const authorName = certLaunch.authorMarkerName(o.name, env);
  const ending = g ? PG.authorEnding(authorOutput, authorName) : undefined;
  const authorEnded = ending?.marker;
  const authorOutcome = ending ? (ending.reason === 'AUTHOR_END_AMBIGUOUS' ? 'AMBIGUOUS' : ending.marker) : PG.legacyAuthorEnd(authorOutput, authorName);
  // With the gate off only the train's marker outcome frame is emitted.
  const authorMissing = authorEnded === null;
  const authorText = ending?.reason === 'AUTHOR_END_AMBIGUOUS' ? 'AUTHOR-END verdict=none reason=AUTHOR_END_AMBIGUOUS'
    : authorMissing ? `AUTHOR-END verdict=none; the final text does not end with ${done} or the _BLOCKED marker, the launch is not a verdict` : '';
  const marker = mismatch ? done.replace(/_DONE$/, '_SERVED_MODEL_MISMATCH') : exportMissing ? done.replace(/_DONE$/, '_EXPORT_MISSING') : authorMissing ? done.replace(/_DONE$/, '_NO_VERDICT') : done;
  // AUTO-APPROVE: a failed run whose output ends on a permission prompt is APPROVAL_STALL (docs/ops/approval-stall.cjs); only a pattern id is printed
  let stall = null;
  try { stall = require('./approval-stall.cjs').approvalStall({ client: o.client, texts: [decodedStreams.stdout, decodedStreams.stderr], failed: result.status !== 0, registry: deps.approvalRegistry || o.registry, root: o.worktree }); } catch { stall = null; }
  const stallText = stall ? require('./approval-stall.cjs').stallLine(o.client, stall) : '';
  // A failed round on a quota error of the client (the closed formats of quota-reset.cjs, read only from the client's own error records, as in
  // cert-launch.cjs) is QUOTA with the reset time the record names.
  let quota = null;
  try {
    if (result.status !== 0) quota = require('../../.ai/bin/accounting/lib/quota-reset.cjs').seatQuota({ client: o.client, stdout: decodedStreams.stdout, stderr: decodedStreams.stderr,
      exitCode: result.status, at: endedAt, sessionId: usage.fields.calleeSession, sessionsDir: deps.usage && deps.usage.usageOptions ? deps.usage.usageOptions.sessionsDir : undefined, env });
  } catch { quota = null; }
  const quotaText = quota ? `QUOTA_REACHED client=${o.client} format=${quota.format} reset=${quota.resetAt || 'none'}` : '';
  settleLaunch(mismatch || exportMissing || authorMissing ? 3 : (result.status === null ? 1 : result.status));
  let recordFailed = '';
  try {
    const writer = deps.launchRecord || require('../../.ai/bin/launch-record.cjs');
    const paths = require('../../.ai/bin/launch-record.cjs').recordPaths(o.worktree, o.promptFile);
    // The argv this launcher really started the client with; a fix round is an author launch. requestedModelVia
    // comes from the one derivation path (a fact of the real argv and spawn environment), never from a second partial computation here.
    const provenance = { requestedModelVia: served ? served.requestedModelVia : undefined, launchRole: 'author' };
    // The closed failureClass vocabulary has no export class (the protocol accounting file is out of this
    // task's scope), so the refusal records UNKNOWN there; the note, the VIBE-EXPORT-REFUSED line and the EXPORT_MISSING
    // marker carry the named reason.
    require('../../tools/assign/launch-route-record.cjs').writeCompletion({ client: o.client, model: o.model, effort: eff.effortUsed, role: packet ? packet.role : 'fixer', stage: packet ? packet.stage : 'execute', route: `cli:${o.client}`, name: o.name, ...paths, ...provenance, ...wrapperFields, head, workRootDir: work.dir, exitCode: mismatch || exportMissing || authorMissing ? 3 : result.status, startedAt, endedAt, failureClass: mismatch ? mismatchClass : exportMissing ? 'UNKNOWN' : stall ? 'APPROVAL_STALL' : quota ? 'QUOTA' : authorMissing ? 'NO_VERDICT' : undefined, ...(quota && !mismatch && !exportMissing && !stall ? { quotaReset: quota } : {}),
      // the bypass row first, so that the count of its uses survives a note cut to its length
      note: [o.packetBypassUse || '', o.decisionsNote || '', packet && packet.context ? `packet-context level=${packet.context.level} commit=${packet.context.commit}` : g && contextual && !contextual.context ? 'packet-context=off' : '', packet && packet.context && packet.context.trimmed > 0 ? `packet-trimmed=${packet.context.trimmed}` : '', authorEnded !== undefined ? `author-end=${authorEnded || 'NO_VERDICT'}` : '', mismatch ? `served-model-mismatch served=${mismatch.servedModel}` : '', exportMissing ? 'vibe-export-missing reason=export.json of the launch output directory is absent after the run' : '', stall ? `approval-stall pattern=${stall.id}` : '', servedNote, !usage.fields.tokens ? 'usage-unknown reason=no-complete-usage-evidence confidence=unknown' : ''].filter(Boolean).join(' ') || undefined,
      ...(intake ? { taskClass: intake.taskFrame.tier, tier: intake.taskFrame.tier, riskClass: intake.taskFrame.riskClass, taskFrame: intake.taskFrame, selectionShadow: intake.selectionShadow } : { riskClass: 'A' }),
      // the stream the architecture context of the round was made for, so the rounds of one stream can be counted
      ...(packet && packet.context && contextual && contextual.stream ? { stream: contextual.stream } : {}),
      ...(packet ? { packetHash: packet.packetHash, packetProfile: packet.profile, packetBytes: packet.bytes, packetEstTokens: packet.estTokens } : {}), ...(o.taskSha256 ? { taskSha256: `sha256:${o.taskSha256}` } : {}), ...servedFields, ...usage.fields }, { writer });
  } catch (e) { recordFailed = recordFailedLine(e); }
  if (recordFailed) (deps.error || console.error)(recordFailed);
  io.appendFileSync(callFile, `marker=${marker}\n${body}\n${stallText ? `${stallText}\n` : ''}${quotaText ? `${quotaText}\n` : ''}${authorText ? `${authorText}\n` : ''}${usageText ? `${usageText}\n` : ''}${mismatchText ? `${mismatchText}\n` : ''}${exportMissingText ? `${exportMissingText}\n` : ''}${servedText ? `${servedText}\n` : ''}${recordFailed ? `${recordFailed}\n` : ''}${marker} exit=${result.status} end=${endedAt}\n`, 'utf8');
  (deps.usageWrite || (line => process.stdout.write(`\n${line}\n`)))(require('../../.ai/bin/accounting/lib/run-usage.cjs').frame(usage.fields));
  if (stallText) say(stallText);
  if (quotaText) say(quotaText);
  if (usageText) say(usageText);
  if (mismatchText) say(mismatchText);
  if (exportMissingText) say(exportMissingText);
  if (servedText) say(servedText);
  if (authorText) say(authorText);
  say(`AUTHOR-END name=${authorName} attempt=${certLaunch.authorAttempt(env)} outcome=${authorOutcome || 'MISSING'}`);
  say(`${marker} exit=${result.status}`);
  return mismatch || exportMissing || authorMissing ? 3 : (result.status === null ? 1 : result.status);
  } finally {
    settleLaunch(1);
  }
}

module.exports = { DEFAULT_RUNTIME, LATER_STEPS, value, options, effortFor, buildInvocation, main, launchOnce };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
