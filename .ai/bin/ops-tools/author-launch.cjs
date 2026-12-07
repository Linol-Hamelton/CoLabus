'use strict';
// Launch an AUTHOR seat: lint the task file, check the worktree and the registry pin, wait
// for a slot, build the seat prompt, start the launch wrapper with an argv array and verify
// that the seat really runs. No shell, no bash seat script, no client started here.
//   node .ai/bin/ops-tools/author-launch.cjs NAME WORKTREE TASK STREAM CLIENT MODEL
//        --owner OWNER [--effort E] [--wrapper FILE] [--engine FILE] [--timeout SEC (>0)] [--no-wait] [--dry-run] [--packet-role implementer|fixer]
//        [--packet-bypass BP-nnn] [--package ID: the package whose author report the seat writes, e.g. RELEASE-PATCH-2.0.3-pre.4; default STREAM]
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { parseRegistry, withRegistryLock, ACTIVE_STATUSES } = require('../lib/candidate-registry.cjs');
const { parseOwnerIdentity } = require('../lib/owner-identity.cjs');
const paths = require('../lib/path-safe.cjs');
const { load, loadSeatCaps, loadSeatPolicy } = require('./lib/config.cjs');
const clientPath = require('./lib/client-path.cjs');
const seatCount = require('./seat-count.cjs');
const seatVerify = require('./seat-verify.cjs');
const authorReport = require('../lib/author-report.cjs');
const { lintTask, lintTaskFile, TASK_PROFILE } = require('../lib/task-lint.cjs');
const { markerOf } = require('../lib/seat-marker.cjs');
const installRoute = require('../lib/install-route.cjs');
const realPath = require('../lib/real-path.cjs');
const packetGate = require('../lib/packet-gate.cjs');
const phases = require('../lib/launch-phases.cjs');

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLACEHOLDER = new Set(['unknown', 'blank', 'none', 'null', 'anonymous', 'unnamed', 'placeholder', 'empty', 'tbd']);
const SHA = /^[0-9a-f]{40}$/;

function nameProblem(name) {
  if (typeof name !== 'string' || !NAME.test(name)) return 'the name must be one safe path segment (letters, digits, dot, dash, underscore)';
  if (name.endsWith('.')) return 'the name must not end with a dot';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(name)) return 'the name must not be a reserved Windows device name';
  if (PLACEHOLDER.has(name.toLowerCase())) return 'the name must not be a placeholder word';
  return null;
}

// Delegate to task-lint library for task profile linting
function taskFileProblems(text) {
  // Legacy adapter keeps its one-problem-per-line shape; the library owns grammar.
  const lintProblems = lintTask(String(text), { profile: TASK_PROFILE }).problems;
  const problems = [];
  const seen = new Set();
  for (const problem of lintProblems) {
    if (!['ANGLE_BRACKET', 'AMPERSAND_ENTITY'].includes(problem.code) || seen.has(problem.line)) continue;
    seen.add(problem.line);
    problems.push({ line: problem.line, kind: problem.code === 'ANGLE_BRACKET' ? 'angle bracket' : 'ampersand entity' });
  }
  return problems;
}

function buildPrompt({ worktree, taskFile, name, stream, packageId, text }) {
  const marker = markerOf(name);
  // Remove verified task footer before wrapping
  const normalizedText = String(text).replace(/\r\n/g, '\n');
  const lines = normalizedText.split('\n');
  let lastNonEmpty = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() !== '') {
      lastNonEmpty = i;
      break;
    }
  }
  const textWithoutFooter = lastNonEmpty >= 0 && /^Task-End: /.test(lines[lastNonEmpty])
    ? lines.slice(0, lastNonEmpty).join('\n')
    : normalizedText;
  return [
    '# You are the AUTHOR of this fix round (not a certifier).',
    '',
    authorReport.instruction(packageId || stream),
    `Work only inside ${worktree} (a git worktree on a branch). Read and execute the task file ${taskFile} completely: it names the rules, the reports to read and the work to do. You MAY edit files, run tests and make small commits in that worktree. Do not push. Do not run any delete command. Never print secrets. Which tests to run (affected, targeted or the full suite) is set by the task file; nothing in this header overrides it. End your final message with the single line ${marker}_DONE (or ${marker}_BLOCKED and the reason).`,
    '',
    'The task file follows verbatim:',
    '',
    textWithoutFooter,
  ].join('\n');
}

// The packet of an author round (docs/ops/launch-packet.cjs contextPacket): null while the packet context is switched off at the head, and then
// nothing is resolved or written. A branch with no commit of its own over its base is a new package and gets the implementer packet, a later
// round of the stream the fixer packet; --packet-role names one of the two. With a named client the packet is compiled here, so its pointer opens
// the prompt, and the engine compiles the same packet from the same context document; without one (assignment) the engine resolves and compiles
// for the client it starts.
const AUTHOR_PACKET_ROLES = Object.freeze(['implementer', 'fixer']);
function roundPacket(input, deps = {}) {
  const LP = deps.launchPacket || require('../../../docs/ops/launch-packet.cjs');
  const run = deps.run || ((file, args, opts) => spawnSync(file, args, opts));
  if (LP.contextSwitchAt(input.worktree, input.sha, deps).state !== 'on') return null;
  const base = LP.contextBase(input.worktree, input.selectionBase, run);
  const role = input.packetRole || (base === input.sha ? 'implementer' : 'fixer');
  const engineArgs = ['--packet-role', role, '--packet-stage', 'execute', '--allow-executor-packet', '--packet-stream', input.stream];
  if (input.auto) return { role, packet: null, engineArgs };
  const plan = LP.contextPacket({ worktree: input.worktree, head: input.sha, launchRole: 'author', packetRole: role, packetStage: 'execute', allowExecutor: true,
    stream: input.stream, base, taskFile: input.taskFile, client: input.client, run, dryRun: true }, deps);
  const packet = LP.preparePacket({ worktree: input.worktree, role, stage: 'execute', client: input.client, contextInput: LP.contextDocument(plan), dryRun: true });
  for (const text of LP.packetTexts(packet)) require('../../../docs/ops/lib/launch-packet-phase.cjs').checkText(text);
  // the launch gate of the packet (.ai/bin/lib/packet-gate.cjs): the packet carries the architecture context of the task with at least one target
  const missing = (deps.packetGate || packetGate).contextProblem(packet);
  if (missing) throw Object.assign(new Error(missing.reason), { code: 'CONTEXT_REFUSED', gate: missing.code });
  return { role, packet, publish: () => LP.publishPacket(packet), engineArgs: [...engineArgs, '--packet-context', plan.context] };
}
// A refusal of the launch gate before anything is started: a launch record of the start that did not happen (exit 3, the code and its reason in
// the note), as the engines write one; a record that cannot be written is named and the refusal stands.
// Read-only admission retains this diagnostic in memory instead of publishing it.
function gateRecord(options, sha, code, reason) {
  try {
    const lr = require('../launch-record.cjs');
    const at = new Date().toISOString();
    (options.launchRecord || lr).writeLaunchRecord({ name: options.name, client: options.client, model: options.model, effort: options.effort, startedAt: at, endedAt: at,
      ...lr.recordPaths(path.resolve(options.worktree || '.'), options.taskFile), role: 'author', stage: 'execute', head: sha, launchRole: 'author',
      exitCode: 3, failureClass: 'UNKNOWN', verdict: 'NONE', note: `launch-not-started ${code} reason=${reason}` });
    return null;
  } catch (error) { return `AUTHOR-LAUNCH NOTE: RECORD-WRITE-FAILED code=${String((error && error.code) || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN'}`; }
}

// The launch wrapper argv. Every element is one argument; no shell string exists.
function buildArgv({ wrapper, engine, nodeCli, stream, owner, name, worktree, promptFile, taskFile, selectionBase, client, model, effort, assign, quotaRequest, sha, wrapperArgs, engineArgs }) {
  const intakeArgs = [...(taskFile ? ['--task-file', taskFile] : []), ...(selectionBase ? ['--selection-base', selectionBase] : [])];
  const routeArgs = [...(client ? ['--client', client] : []), ...(model ? ['--model', model] : [])];
  return [
    nodeCli, wrapper, 'run', '--stream', stream, '--owner', owner, '--name', name, '--certifier',
    '--worktree', worktree, '--pin-files', promptFile, ...(client ? ['--client', client] : []), ...(model ? ['--model', model] : []), '--launch-role', 'author', ...(assign ? ['--assign', assign] : []), ...(quotaRequest ? ['--quota-request', quotaRequest] : []), ...(wrapperArgs || []), ...intakeArgs,
    '--', nodeCli, engine, ...routeArgs, '--worktree', worktree,
    '--name', name, '--prompt-file', promptFile, '--expect-sha', sha.slice(0, 8), '--launch-role', 'author',
    ...intakeArgs, ...(engineArgs || []), ...(effort ? ['--effort', effort] : []),
  ];
}

function registryRow(text, stream) {
  let parsed;
  try { parsed = parseRegistry(text); } catch { return { problem: 'the candidate registry is not valid' }; }
  const rows = parsed.rows.filter(row => row.cells[0] === stream && ACTIVE_STATUSES.includes(row.cells[4]));
  if (!rows.length) return { parsed, row: null };
  if (rows.length > 1) return { problem: `stream ${stream} is named twice in the candidate registry` };
  return { parsed, row: rows[0] };
}
function repin(text, parsed, row, sha) {
  const cells = row.cells.slice();
  cells[2] = sha;
  const lines = text.split('\n');
  lines[row.index] = `| ${cells.join(' | ')} |`;
  const next = lines.join('\n');
  parseRegistry(next);
  return next;
}

// A check of the read-only phase in the words of this launcher: the body pushes its notes to the lines it is handed and returns nothing for
// a pass ({ dynamic } names conditions of the moment), or the refusal { exit, lines } the launch returns.
const readOnly = (id, code, needs, body) => phases.step(id, code, needs, say => {
  const lines = [];
  const out = body(lines) || {};
  for (const line of (out.exit ? out.lines : lines)) say(line);
  return out.exit ? { exit: out.exit } : { dynamic: out.dynamic || [] };
});
// What only a real launch does after its read-only phase: each step waits, reserves, writes or starts, so a dry run names it as not checked.
const LATER_STEPS = Object.freeze(['proxy-wait', 'packet-publication', 'registry-repin', 'slot-wait', 'head-and-task-reread', 'prompt-file', 'wrapper-start']);

function preflight(options) {
  if (options.client === 'mcode') return { refuse: `AUTHOR-LAUNCH REFUSED: ${require('../lib/mcode-route.cjs').refusal('author')}` };
  const problem = nameProblem(options.name);
  if (problem) return { refuse: `AUTHOR-LAUNCH REFUSED: ${problem}` };
  if (!options.stream || /[|\r\n]/.test(options.stream)) return { refuse: 'AUTHOR-LAUNCH REFUSED: the stream is empty or unsafe' };
  try { authorReport.reportPath(options.packageId === undefined ? options.stream : options.packageId); }
  catch (error) { return { refuse: `AUTHOR-LAUNCH REFUSED: ${error.message}` }; }
  if (options.assign !== undefined && options.assign !== 'auto') return { refuse: 'AUTHOR-LAUNCH REFUSED: --assign takes auto' };
  if ((!options.client || !options.model) && !(options.assign === 'auto' && !options.client && !options.model)) return { refuse: 'AUTHOR-LAUNCH REFUSED: the client and the model are required' };
  const worktree = path.resolve(options.worktree || '.');
  if (!fs.existsSync(path.join(worktree, '.git'))) return { refuse: `AUTHOR-LAUNCH REFUSED: ${worktree} is not a worktree` };
  // The identity of where each path leads: an alias of the main checkout is the main checkout on every volume.
  const real = file => fs.existsSync(file) ? realPath.followedPathSync(file) : path.resolve(file);
  const fold = file => process.platform === 'win32' ? file.toLowerCase() : file;
  if (fold(real(worktree)) === fold(real(options.main))) return { refuse: 'AUTHOR-LAUNCH REFUSED: the main checkout is not an author worktree' };
  let bytes;
  // Capture the same bytes the reader validates; never reread an unchecked copy
  // for the prompt. The completion token comes from the seat, independently.
  const lintResult = lintTaskFile(path.resolve(options.taskFile), {
    profile: TASK_PROFILE, worktree, completion: markerOf(options.name) + '_DONE',
  }, { readFile: (file, encoding) => { bytes = fs.readFileSync(file, encoding); return bytes; } });
  if (!lintResult.ok) {
    const firstFive = lintResult.problems.slice(0, 5);
    const codes = firstFive.map(p => `${p.code} at line ${p.line}`).join(', ');
    return { refuse: `AUTHOR-LAUNCH REFUSED: task lint failed: ${codes}${lintResult.problems.length > 5 ? '...' : ''}` };
  }
  const text = bytes.toString('utf8');
  const git = options.run || ((file, args, opts) => spawnSync(file, args, opts));
  const head = git('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, env: require('../repo-paths.cjs').closedGitEnv() });
  const headText = typeof head === 'string' ? head : String(head && head.stdout || '');
  const headOk = typeof head === 'string' || Boolean(head && !head.error && head.status === 0);
  if (!headOk || !SHA.test(headText.trim())) return { refuse: `AUTHOR-LAUNCH REFUSED: ${worktree} has no HEAD` };
  return { worktree, taskFile: path.resolve(options.taskFile), text, sha: headText.trim() };
}

async function launch(options = {}) {
  const installRefusal = installRoute.launchCheck();
  if (installRefusal) return { ok: false, exit: 2, lines: [installRefusal] };
  const { validateRegistry } = require('../protocol-dispatch/registry.cjs');
  const { effortArgs } = require('../protocol-dispatch/clients.cjs');
  const auto = options.assign === 'auto' && !options.client && !options.model;
  const cfg = options.cfg || load({ root: options.root || process.cwd(), env: options.env || process.env });
  const dryRun = options.dryRun === true;
  // The read-only phase of the launch (../lib/launch-phases.cjs): one ordered list of checks, each ONE function for a dry run and a real launch. A check reads and
  // never writes; every independent refusal is reported, and a check that needs a refused one is skipped with that reason and is no pass.
  let check = null; let wrapperFile; let engineFile; let owner; let effort; let pathValue; let policy; let seatCaps; let proxyIdentity; let domainInject = [];
  let launchRegistry, round, packetFailure;
  const engineArgs = [...(options.engineArgs || [])];
  const registryFile = options.registryFile || path.join(cfg.runtimeDir, 'CANDIDATES.md');
  const proxy = require('./proxy-health.cjs');
  const launchConfig = cfg.config.launch || {};
  const checks = [
    readOnly('timeout', 'TIMEOUT_INVALID', [], () => {
      if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
        return { ok: false, exit: 2, lines: ['AUTHOR-LAUNCH REFUSED: --timeout must be a finite positive number of seconds'] };
      }
    }),
    readOnly('packet-role', 'PACKET_ROLE_INVALID', [], () => {
      if (options.packetRole !== undefined && !AUTHOR_PACKET_ROLES.includes(options.packetRole)) {
        return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: --packet-role takes ${AUTHOR_PACKET_ROLES.join(' or ')}`] };
      }
    }),
    // Refuse a working directory inside .ai/runtime before any side effect (no repin, no prompt, no spawn); the
    // launch wrapper refuses it too. The guard names the directory.
    readOnly('working-directory', 'RUNTIME_CWD_REFUSED', [], () => {
      const cwdGuard = require('../lib/runtime-cwd.cjs');
      const cwdRefusal = cwdGuard.runtimeCwdRefusal({
        cwd: options.cwd || process.cwd(),
        roots: [...cwdGuard.launchRuntimeRoots(cfg.main, cfg.runtimeDir),
          path.join(cfg.root, '.ai', 'runtime'), path.resolve(__dirname, '..', '..', '..', '.ai', 'runtime')],
      });
      if (cwdRefusal) return { ok: false, exit: 3, lines: [`AUTHOR-LAUNCH REFUSED: ${cwdGuard.refusalLine(cwdRefusal)}`] };
    }),
    // the name, the stream, the report path, the route options, the worktree, the task file and the head of the worktree
    readOnly('task', 'TASK_REFUSED', [], () => {
      check = preflight({ ...options, main: cfg.main });
      if (check.refuse) return { ok: false, exit: 2, lines: [check.refuse] };
    }),
    // Validate every launcher input before any registry or prompt write.
    readOnly('launcher', 'LAUNCHER_NOT_CONFIGURED', [], () => {
      const wrapper = options.wrapper || launchConfig.wrapper;
      const engine = options.engine || launchConfig.engine;
      if (!wrapper || !engine) return { ok: false, exit: 2, lines: ['AUTHOR-LAUNCH REFUSED: LAUNCHER-NOT-CONFIGURED: name --wrapper and --engine'] };
      const resolve = file => path.isAbsolute(file) ? file : path.resolve(cfg.root, file);
      wrapperFile = resolve(wrapper);
      engineFile = resolve(engine);
      for (const [label, file] of [['wrapper', wrapperFile], ['engine', engineFile]]) {
        let regular = false;
        try { regular = fs.statSync(file).isFile(); } catch { /* refused below */ }
        if (!regular) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: the ${label} ${file} is not a file`] };
      }
    }),
    readOnly('owner', 'OWNER_INVALID', [], () => {
      const rawOwner = options.owner !== undefined ? options.owner : launchConfig.owner || (cfg.config.candidate && cfg.config.candidate.owner);
      try { owner = parseOwnerIdentity(rawOwner).namespaced; }
      catch { return { ok: false, exit: 2, lines: ['AUTHOR-LAUNCH REFUSED: a valid owner is required (--owner or launch.owner)'] }; }
    }),
    // Validate against the same registry as the engine BEFORE repin, slot wait or spawn.
    // No default: clients with explicit effort values must receive an owner choice.
    readOnly('registry', 'EFFORT_REFUSED', ['task'], () => {
      const worktree = check.worktree;
      try {
        // the registry snapshot of the launch (../lib/registry-snapshot.cjs): the registry of the host of the worktree, read once
        const registry = options.registry || require('../lib/registry-snapshot.cjs').take(worktree, validateRegistry);
        launchRegistry = registry;
        if (!auto) require('../lib/client-registry.cjs').requireClient(registry, options.client, worktree);
        effort = auto ? { ok: true } : effortArgs(options.client, options.effort, registry);
      }
      catch (error) { return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: EFFORT REFUSED: ${error.message}`] }; }
      if (!effort.ok) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: EFFORT REFUSED: ${effort.error}`] };
    }),
    // Resolve the client before the registry can be repinned.
    readOnly('client-path', 'CLIENT_PATH_REFUSED', [], lines => {
      let location;
      try {
        location = auto ? { pathValue: (options.env || process.env).PATH, problems: [], client: { found: true } } : clientPath.resolveClient(options.client, {
          platform: options.platform || process.platform,
          processPath: options.env && options.env.PATH || process.env.PATH,
          run: options.regRun,
        });
      } catch (e) { return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: ${e.message}`] }; }
      pathValue = location.pathValue;
      for (const problem of location.problems) lines.push(`AUTHOR-LAUNCH NOTE: client PATH ${problem}`);
      if (!location.client.found) lines.push(`AUTHOR-LAUNCH NOTE: client ${options.client} is not on the resolved PATH (${location.client.searched} entries)`);
    }),
    // Never overwrite a prompt or repin a row while this seat name is still live.
    readOnly('seat-name', 'SEAT_NAME_LIVE', ['task'], lines => {
      domainInject = seatCount.injectedRoots ? seatCount.injectedRoots(options.env || process.env) : [];
      if (seatCount.seatState({ runtimeDir: cfg.runtimeDir, name: options.name, processStartMs: options.processStartMs || seatCount.processStartMs, maxAgeMs: cfg.seat.maxAgeMs, inject: domainInject }).live) {
        return { ok: false, exit: 2, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: this seat name already has a live wrapper'] };
      }
    }),
    readOnly('worktree-seat', 'WORKTREE_BUSY', ['seat-name'], lines => {
      const worktree = check.worktree;
      const busy = seatCount.busyWorktree({ runtimeDir: cfg.runtimeDir, worktree, kill: options.kill, processStartMs: options.processStartMs, inject: domainInject });
      if (busy) return { ok: false, exit: 3, lines: [...lines, `AUTHOR-LAUNCH REFUSED: seat ${busy} is live in ${worktree}; one author per worktree`] };
    }),
    // The cap precheck (item 5.9): a closed cap (zero) and an expired cap are refused BEFORE any
    // side effect. No registry repin, no prompt file, no spawn, no sleep: the seat never starts.
    readOnly('seat-policy', 'SEAT_POLICY_REFUSED', [], lines => {
      seatCaps = options.caps || loadSeatCaps();
      policy = options.policy;
      if (policy === undefined) {
        const read = loadSeatPolicy({ file: options.policyFile, main: cfg.main, env: options.env || process.env });
        if (!read.ok) return { ok: false, exit: 2, lines: [...lines, `AUTHOR-LAUNCH REFUSED: ${read.code}: ${read.detail || ''}`] };
        policy = read.policy;
      }
    }),
    readOnly('seat-cap', 'SEAT_CAP_CLOSED', ['seat-policy'], lines => {
      const caps = seatCount.requestCaps({ policy, client: options.client, model: options.model, caps: seatCaps, defaultCap: cfg.seat.defaultCap });
      if (!auto && caps.expiredReason) return { ok: false, exit: 3, lines: [...lines, `SEAT CAP: the policy entry of ${options.client} is expired (${caps.expiredReason}); nothing was started`] };
      if (!auto && caps.zero) return { ok: false, exit: 3, lines: [...lines, `SEAT CAP: the cap of ${options.client} is 0; nothing was started`] };
    }),
    readOnly('proxy-route', 'PROXY_ROUTE_REFUSED', [], () => {
      try { proxyIdentity = proxy.route({ client: options.client, model: options.model, argv: options.engineArgs || [] }); }
      catch { return { ok: false, exit: 2, lines: ['PROXY_ROUTE REFUSED'] }; }
    }),
    // The candidate registry is read here and never written: a row that cannot be read, or the row of another owner, refuses. The repin of a
    // row that names another head is a step of the real launch, which reads the row again under the registry lock.
    readOnly('candidate-registry', 'CANDIDATE_REGISTRY_REFUSED', ['task', 'owner'], lines => {
      if (!fs.existsSync(registryFile)) { lines.push(`AUTHOR-LAUNCH NOTE: no candidate registry at ${registryFile}; the seat starts unregistered`); return undefined; }
      const pin = registryRow(fs.readFileSync(registryFile, 'utf8'), options.stream);
      if (pin.problem) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: ${pin.problem}`] };
      if (pin.row) {
        let rowOwner;
        try { rowOwner = parseOwnerIdentity(pin.row.cells[3]).namespaced; } catch { /* invalid owner is foreign */ }
        if (rowOwner !== owner) return { ok: false, exit: 2, lines: ['AUTHOR-LAUNCH REFUSED: the registry row belongs to another owner'] };
      }
      if (!pin.row) lines.push(`AUTHOR-LAUNCH NOTE: no registry row for ${options.stream}; the seat starts unregistered`);
    }),
    readOnly('packet', 'PACKET_REFUSED', ['task', 'registry', 'packet-role'], lines => {
      try {
        const roundPlan = roundPacket({ worktree: check.worktree, sha: check.sha, stream: options.stream, taskFile: check.taskFile,
          client: options.client, selectionBase: options.selectionBase, packetRole: options.packetRole, auto, dryRun: true }, options.packetDeps);
        round = roundPlan;
        if (!round) return;
        engineArgs.push(...round.engineArgs);
        if (options.packetBypass !== undefined) engineArgs.push('--packet-bypass', String(options.packetBypass));
        lines.push(`AUTHOR-LAUNCH PACKET role=${round.role} stage=execute${round.packet ? ` packetHash=${round.packet.packetHash} profile=${round.packet.profile} context=${round.packet.context ? round.packet.context.level : 'none'} path=${round.packet.packetPath}` : ' compiled-by=engine'}`);
      } catch (error) {
        if (!error || (error.code !== 'CONTEXT_REFUSED' && error.exitCode === undefined && error.code !== 'PACKET_SECRET_REFUSED')) throw error;
        const reason = error.code === 'PACKET_SECRET_REFUSED' ? 'credential-shaped-packet' : String(error.message).replace(/[\r\n]+/g, ' ').slice(0, 240);
        const code = error.code === 'CONTEXT_REFUSED' ? error.gate : error.code === 'PACKET_SECRET_REFUSED' ? error.code : (options.packetDeps?.packetGate || packetGate).compileRefusal(error).code;
        if (code && code !== 'PACKET_SECRET_REFUSED' && options.packetBypass !== undefined) {
          engineArgs.push('--packet-bypass', String(options.packetBypass));
          lines.push(`AUTHOR-LAUNCH NOTE: ${code} reason=${reason}; the engine decides the bypass ${String(options.packetBypass).replace(/[^A-Za-z0-9-]/g, '').slice(0, 12)}`);
          return;
        }
        packetFailure = { code, reason };
        return { ok: false, exit: 3, lines: [`AUTHOR-LAUNCH REFUSED: ${code || 'PACKET REFUSED'} reason=${reason}; nothing was started`] };
      }
    }),
    // What a real launch waits for is a condition of this moment for a dry run: the state of the local proxy as it was last recorded (a dry
    // run does not probe it) and the seats that run now against the caps. Neither is promised for later.
    readOnly('conditions', 'CONDITIONS_UNREADABLE', ['seat-cap', 'proxy-route', 'seat-name'], () => {
      if (auto) return { dynamic: [] };
      const dynamic = [];
      if (!proxy.needsLocalProxy({ ...proxyIdentity })) dynamic.push('proxy=not-on-this-route');
      else {
        const state = proxy.readState({ runtimeDir: cfg.runtimeDir, config: cfg.proxy, ...(options.proxy || {}) });
        dynamic.push(`proxy=${state ? (proxy.available(state, proxy.config(cfg.proxy), Date.now()) ? 'up' : 'down') : 'unknown-not-probed'}`);
      }
      const caps = seatCount.requestCaps({ policy, client: options.client, model: options.model, caps: seatCaps, defaultCap: cfg.seat.defaultCap });
      const seats = seatCount.runningSeats({ runtimeDir: cfg.runtimeDir, repo: cfg.main, inject: domainInject, caps: seatCaps, policy, maxAgeMs: cfg.seat.maxAgeMs });
      const client = seatCount.canonicalClient(options.client, seatCaps ? seatCaps.clients : []);
      const clientCount = seats.filter(seat => seat.client === client).length;
      const routeCount = caps.routeName ? seats.filter(seat => seat.route === caps.routeName).length : 0;
      const free = seatCount.admit({ total: seats.length, cap: caps.totalCap, clientCount, clientCap: caps.clientCap, routeCount, routeCap: caps.routeCap });
      dynamic.push(`slot=${free ? 'free' : 'none-free'} running=${seats.length} client=${clientCount}/${caps.clientCap === null ? '-' : caps.clientCap}`);
      return { dynamic };
    }),
  ];
  const lines = [];
  const pre = phases.run(checks, {});
  phases.report(pre, { say: line => lines.push(...String(line).split('\n')), dryRun, label: 'author-launch', later: LATER_STEPS });
  if (!pre.ok) {
    if (!dryRun && packetFailure?.code) { const failed = gateRecord(options, check.sha, packetFailure.code, packetFailure.reason); if (failed) lines.push(failed); }
    return { ok: false, exit: pre.exit, lines };
  }
  const { worktree, taskFile, text, sha } = check;
  const marker = markerOf(options.name);
  const packet = round?.packet || null;
  const changedRegistry = () => require('../lib/registry-snapshot.cjs').changed(launchRegistry);

  // Wait before repin/prompt, including --no-wait (immediate proxy refusal).
  if (!dryRun && !auto) {
    const gate = await proxy.waitForProxy({ ...proxyIdentity, runtimeDir: cfg.runtimeDir, config: cfg.proxy,
      waitMs: options.wait === false ? 0 : options.proxyWaitMs, onWait: line => lines.push(line), ...(options.proxy || {}) });
    if (!gate.ok) return { ok: false, exit: 3, lines: [...lines, gate.reason] };
    const after = preflight({ ...options, main: cfg.main });
    if (after.refuse || after.sha !== sha || after.text !== text || after.worktree !== worktree) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: HEAD/task changed while waiting'] };
    if (changedRegistry()) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: CLIENT_REGISTRY_CHANGED; repeat preflight'] };
  }

  // The registry pin: a row for the stream either names this head or is repinned here, so
  // the next session does not launch a candidate on a stale commit.
  let pin = { row: null };
  if (fs.existsSync(registryFile)) {
    const registryText = fs.readFileSync(registryFile, 'utf8');
    pin = registryRow(registryText, options.stream);
    if (pin.problem) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: ${pin.problem}`] };
    if (pin.row && pin.row.cells[2] !== sha) {
      if (options.repin === false) lines.push(`AUTHOR-LAUNCH NOTE: registry sha ${pin.row.cells[2].slice(0, 8)} differs from the worktree head ${sha.slice(0, 8)}; --no-repin left the row as it is`);
      else if (options.dryRun) lines.push(`AUTHOR-LAUNCH NOTE: registry sha ${pin.row.cells[2].slice(0, 8)} differs from the worktree head ${sha.slice(0, 8)}; a real launch would repin the row`);
      else {
        lines.push(`AUTHOR-LAUNCH NOTE: registry sha ${pin.row.cells[2].slice(0, 8)} differs from the worktree head ${sha.slice(0, 8)}; repinning the registry row to the head`);
        // The row is read again under the registry lock: a row another tool adds or changes meanwhile is kept.
        let written;
        try {
          written = require('../../../docs/ops/ops-guard.cjs').withRegistryTransaction(registryFile, () => withRegistryLock(registryFile, () => {
            const fresh = registryRow(fs.readFileSync(registryFile, 'utf8'), options.stream);
            if (fresh.problem || !fresh.row) return { ok: false, reason: 'the row changed' };
            if (fresh.row.cells[2] === sha) return { ok: true };
            return paths.writeAtomicGuarded(registryFile, Buffer.from(repin(fs.readFileSync(registryFile, 'utf8'), fresh.parsed, fresh.row, sha), 'utf8'), { root: path.dirname(registryFile) });
          }));
        } catch (e) {
          if (e.code === 'REGISTRY-BUSY') written = { ok: false, reason: 'another tool holds the registry lock' };
          else return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: registry repin ${e.message}`] };
        }
        if (!written.ok) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: the registry repin was refused (${written.reason || 'write refused'})`] };
      }
    }
  }

  if (options.wait !== false && !options.dryRun && !auto) {
    const slot = await seatCount.waitForSlot({
      runtimeDir: cfg.runtimeDir, repo: cfg.main, inject: domainInject, caps: seatCaps, policy, client: options.client, model: options.model,
      defaultCap: cfg.seat.defaultCap, maxAgeMs: cfg.seat.maxAgeMs, pollMs: cfg.seat.pollMs, timeoutMs: cfg.seat.waitTimeoutMs,
      provider: proxyIdentity.provider, proxyConfig: cfg.proxy,
    });
    if (!slot.ok) {
      if (slot.reason) return { ok: false, exit: 3, lines: [...lines, `SEAT CAP: ${slot.reason}, nothing started (client ${options.client} cap ${slot.clientCap === null ? '-' : slot.clientCap})`] };
      return { ok: false, exit: 3, lines: [...lines, `SEAT CAP: no free slot, nothing started (${slot.total} running, client ${options.client} ${slot.clientCount}/${slot.clientCap})`] };
    }
    const busyAfterWait = seatCount.busyWorktree({ runtimeDir: cfg.runtimeDir, worktree, kill: options.kill, processStartMs: options.processStartMs, inject: domainInject });
    if (busyAfterWait) return { ok: false, exit: 3, lines: [...lines, `AUTHOR-LAUNCH REFUSED: seat ${busyAfterWait} is live in ${worktree}; one author per worktree`] };
  }

  if (!options.dryRun) {
    const refreshed = preflight({ ...options, main: cfg.main });
    if (refreshed.refuse || refreshed.sha !== sha || refreshed.text !== text) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: HEAD/task changed during slot wait'] };
    if (changedRegistry()) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: CLIENT_REGISTRY_CHANGED; repeat preflight'] };
  }

  const promptFile = path.join(cfg.promptRoot, `${options.name}-PROMPT.md`);
  const argv = buildArgv({
    wrapper: wrapperFile, engine: engineFile, nodeCli: process.execPath, stream: options.stream, owner,
    name: options.name, worktree, promptFile, taskFile, selectionBase: options.selectionBase, client: options.client, model: options.model,
    effort: options.effort, assign: options.assign, quotaRequest: options.quotaRequest, sha,
    wrapperArgs: [...(options.wrapperArgs || []), '--runtime', cfg.runtimeDir, ...(options.proxyContinue ? ['--proxy-continue'] : []), ...(options.wait === false ? ['--proxy-wait-min', '0'] : [])], engineArgs,
  });
  // A dry run ends here with an in-memory packet. Publication is execution only.
  if (options.dryRun) return { ok: true, exit: 0, argv, promptFile, sha, lines: [...lines, `AUTHOR-LAUNCH DRY-RUN: ${JSON.stringify(argv)}`] };
  try { round?.publish?.(); }
  catch { return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: packet-publication-failed; nothing was started'] }; }
  fs.mkdirSync(cfg.promptRoot, { recursive: true });
  const promptText = buildPrompt({ worktree, taskFile, name: options.name, stream: options.stream, packageId: options.packageId, text });
  // the pointer to the compiled packet is the first line of the prompt (PROTO-DEC-0171 item 1)
  fs.writeFileSync(promptFile, packet ? `${packet.pointerLine}\n${promptText}` : promptText, 'utf8');
  const lastProxy = await proxy.waitForProxy({ ...proxyIdentity, runtimeDir: cfg.runtimeDir, config: cfg.proxy, waitMs: 0, ...(options.proxy || {}) });
  const lastCheck = preflight({ ...options, main: cfg.main });
  if (changedRegistry()) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: CLIENT_REGISTRY_CHANGED; repeat preflight'] };
  if (!lastProxy.ok || lastCheck.refuse || lastCheck.sha !== sha || lastCheck.text !== text) return { ok: false, exit: 3, lines: [...lines, lastProxy.reason || 'AUTHOR-LAUNCH REFUSED: HEAD/task changed before spawn'] };

  fs.mkdirSync(cfg.runtimeDir, { recursive: true });
  // Keep every previous attempt, but never reuse its state or clobber a live wrapper.
  const oldFiles = ['.launch.out', '.running.json', '.terminal.json', '-call.txt']
    .map(suffix => path.join(cfg.runtimeDir, options.name + suffix)).filter(file => fs.existsSync(file));
  if (oldFiles.length) {
    const archive = path.join(cfg.runtimeDir, 'attempts', `${options.name}-${randomUUID()}`);
    fs.mkdirSync(archive, { recursive: true });
    for (const file of oldFiles) fs.renameSync(file, path.join(archive, path.basename(file)));
  }
  const outFile = path.join(cfg.runtimeDir, `${options.name}.launch.out`);
  const out = fs.openSync(outFile, 'w');
  const startedMs = Date.now();
  let child;
  try {
    const spawnFn = options.spawn || spawn;
    child = spawnFn(argv[0], argv.slice(1), {
      cwd: cfg.main, detached: true, windowsHide: true, stdio: ['ignore', out, out],
      env: require('../lib/seat-heavy.cjs').seatEnv({ ...(options.env || process.env), PATH: pathValue }, options.name),
    });
  } finally { fs.closeSync(out); }
  if (!child || !child.pid) return { ok: false, exit: 1, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: the wrapper did not start'] };
  if (typeof child.unref === 'function') child.unref();
  lines.push(`AUTHOR-LAUNCH started name=${options.name} pid=${child.pid} head=${sha} output=${outFile}`);

  const verify = options.verify || seatVerify.verifySeat;
  const verified = await verify({
    name: options.name, startedMs, wrapperPid: child.pid, runtimeDir: cfg.runtimeDir,
    timeoutMs: options.timeoutMs ?? cfg.seat.verifyTimeoutMs, pollMs: cfg.seat.verifyPollMs,
  });
  lines.push(verified.line);
  lines.push(`${verified.ok ? marker + '_DONE' : marker + '_BLOCKED'} ${verified.line}`);
  return { ok: verified.ok, exit: verified.ok ? 0 : 1, argv, promptFile, sha, lines };
}

async function main(argv) {
  const installRefusal = installRoute.launchCheck();
  if (installRefusal) { process.stdout.write(`${installRefusal}\n`); return 2; }
  const args = argv.slice();
  const effortIndex = args.indexOf('--effort');
  if (effortIndex >= 0 && (!args[effortIndex + 1] || args[effortIndex + 1].startsWith('--') || args.lastIndexOf('--effort') !== effortIndex)) {
    process.stderr.write('AUTHOR-LAUNCH REFUSED: --effort requires one value\n');
    return 2;
  }
  const value = name => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const effort = value('--effort');
  const owner = value('--owner'); const wrapper = value('--wrapper'); const engine = value('--engine');
  const selectionBase = value('--selection-base');
  const assign = value('--assign'), quotaRequest = value('--quota-request');
  const timeout = value('--timeout'); const registryFile = value('--file');
  const noWait = args.includes('--no-wait'); if (noWait) args.splice(args.indexOf('--no-wait'), 1);
  const dryRun = args.includes('--dry-run'); if (dryRun) args.splice(args.indexOf('--dry-run'), 1);
  const noRepin = args.includes('--no-repin'); if (noRepin) args.splice(args.indexOf('--no-repin'), 1);
  const proxyContinue = args.includes('--proxy-continue'); if (proxyContinue) args.splice(args.indexOf('--proxy-continue'), 1);
  const packetRole = value('--packet-role');
  const packetBypass = value('--packet-bypass');
  const packageGiven = args.includes('--package');
  const packageId = value('--package');
  const [name, worktree, taskFile, stream, client, model] = args;
  if (!name || !worktree || !taskFile || !stream || ((!client || !model) && assign !== 'auto') || (packageGiven && (!packageId || packageId.startsWith('--')))) {
    process.stderr.write('usage: author-launch.cjs NAME WORKTREE TASK STREAM CLIENT MODEL --owner O [--effort E] [--assign auto] [--wrapper FILE] [--engine FILE] [--timeout SEC] [--no-wait] [--dry-run] [--no-repin] [--packet-role implementer|fixer] [--packet-bypass BP-nnn] [--package ID]\n');
    return 2;
  }
  const result = await launch({ name, worktree, taskFile, stream, ...(packageGiven ? { packageId } : {}), client, model, effort, assign, quotaRequest, owner, wrapper, engine, selectionBase, timeoutMs: timeout === undefined ? undefined : Number(timeout) * 1000, wait: !noWait, dryRun, repin: !noRepin, registryFile, proxyContinue, packetRole, packetBypass });
  for (const line of result.lines) process.stdout.write(`${line}\n`);
  return result.exit;
}

module.exports = { taskFileProblems, buildPrompt, buildArgv, roundPacket, AUTHOR_PACKET_ROLES, LATER_STEPS, registryRow, repin, preflight, launch, main, nameProblem, markerOf };
if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
