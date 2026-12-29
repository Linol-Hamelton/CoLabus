'use strict';
// Launch an AUTHOR seat: lint the task file, check the worktree and the registry pin, wait
// for a slot, build the seat prompt, start the launch wrapper with an argv array and verify
// that the seat really runs. No shell, no bash seat script, no client started here.
//   node .ai/bin/ops-tools/author-launch.cjs NAME WORKTREE TASK STREAM CLIENT MODEL
//        --owner OWNER [--effort E] [--round-kind KIND] [--merge-ref REF] [--wrapper FILE] [--engine FILE] [--timeout SEC (>0)] [--no-wait] [--dry-run] [--packet-role implementer|fixer]
//        [--packet-bypass BP-nnn] [--package ID: the package whose author report the seat writes, e.g. RELEASE-PATCH-2.0.3-pre.4; default STREAM]
//        [--expect-head SHA: the branch head when the round was queued] [--rerun-reason TEXT: relaunch a name whose round ended] [--processes-unreadable-override TEXT]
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
const authorReport = require('../lib/author-report.cjs');
const findingToTest = require('../lib/finding-to-test.cjs');
const { lintTask, lintTaskFile, taskLines, parseTaskFacts, TASK_PROFILE } = require('../lib/task-lint.cjs');
const { markerOf } = require('../lib/seat-marker.cjs');
const installRoute = require('../lib/install-route.cjs');
const realPath = require('../lib/real-path.cjs');
const packetGate = require('../lib/packet-gate.cjs');
const phases = require('../lib/launch-phases.cjs');

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLACEHOLDER = new Set(['unknown', 'blank', 'none', 'null', 'anonymous', 'unnamed', 'placeholder', 'empty', 'tbd']);
const SHA = /^[0-9a-f]{40}$/;
// The identity of a round name (DIP12-F1, class C5): a name is one round on every platform whatever its letter case, as NTFS and APFS
// read its files and as markerOf reads its end line, so every lookup of a round, a seat or a stream by name compares these keys. The
// names are ASCII (NAME), so the fold is exact. -> the key of a name
const nameKey = name => String(name).toLowerCase();
// The files of one round in a directory listing (its real spellings): every entry that is NAME + SUFFIX by the key. -> [basename]
const roundFiles = (names, name, suffixes) => names.filter(file => suffixes.some(suffix => nameKey(file) === nameKey(name + suffix)));
// The stream of a seat: the desk- prefix folded as docs/ops/ops-guard.cjs folds it, and the case as the author report path folds it
// (../lib/author-report.cjs: package identity is case-insensitive).
const streamKey = stream => nameKey(stream).replace(/^desk-/, '');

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
  const textWithoutFooter = lastNonEmpty >= 0 && /^Task-End: /.test(taskLines(normalizedText)[lastNonEmpty])
    ? lines.slice(0, lastNonEmpty).join('\n')
    : normalizedText;
  const projection = paths.readFileGuarded(worktree, findingToTest.EXPERIENCE, { maxBytes: 8192 });
  const recent = projection.ok ? findingToTest.experience(projection.bytes).classes : [];
  return [
    '# You are the AUTHOR of this fix round (not a certifier).',
    '',
    authorReport.instruction(packageId || stream),
    ...(recent.length ? [`Recent landed defect classes, newest first: ${recent.join(', ')}. Apply the relevant classes and cite the proving tests under Defect classes.`] : []),
    `Work only inside ${worktree} (a git worktree on a branch). Read and execute the task file ${taskFile} completely: it names the rules, the reports to read and the work to do. You MAY edit files, run tests and make small commits in that worktree. Do not push. Do not run any delete command. Never print secrets. Which tests to run (affected, targeted or the full suite) is set by the task file; nothing in this header overrides it. End your final message with the single line ${marker}_DONE (or ${marker}_BLOCKED and the reason).`,
    '',
    'The task file follows verbatim:',
    '',
    textWithoutFooter,
  ].join('\n');
}

// With context off, forward an explicit role to the engine. Without a packet it records fixer/execute for a fixer and the default certifier/accept for an implementer, both with launchRole author.
// With context on, a branch with no commit of its own over its base is a new package and gets the implementer packet, a later
// round of the stream the fixer packet; --packet-role names one of the two. With a named client the packet is compiled here, so its pointer opens
// the prompt, and the engine compiles the same packet from the same context document; without one (assignment) the engine resolves and compiles
// for the client it starts.
const AUTHOR_PACKET_ROLES = Object.freeze(['implementer', 'fixer']);
function roundPacket(input, deps = {}) {
  const LP = deps.launchPacket || require('../../../docs/ops/launch-packet.cjs');
  const run = deps.run || ((file, args, opts) => spawnSync(file, args, opts));
  const contextOn = LP.contextSwitchAt(input.worktree, input.sha, deps).state === 'on';
  if (!contextOn && !input.packetRole) return null;
  const base = contextOn ? LP.contextBase(input.worktree, input.selectionBase, run) : null;
  const role = input.packetRole || (base === input.sha ? 'implementer' : 'fixer');
  const engineArgs = ['--packet-role', role, '--packet-stage', 'execute', '--allow-executor-packet', '--packet-stream', input.stream];
  if (!contextOn || input.auto) return { role, packet: null, engineArgs };
  const plan = LP.contextPacket({ worktree: input.worktree, head: input.sha, launchRole: 'author', packetRole: role, packetStage: 'execute', allowExecutor: true,
    stream: input.stream, base, taskFile: input.taskFile, client: input.client, run, dryRun: true }, deps);
  const packet = LP.preparePacket({ worktree: input.worktree, role, stage: 'execute', client: input.client, contextInput: LP.contextDocument(plan), dryRun: true });
  for (const text of LP.packetTexts(packet)) require('../../../docs/ops/lib/launch-packet-phase.cjs').checkText(text);
  // the launch gate of the packet (.ai/bin/lib/packet-gate.cjs): the packet carries the architecture context of the task with at least one target
  const missing = (deps.packetGate || packetGate).contextProblem(packet);
  if (missing) throw Object.assign(new Error(missing.reason), { code: 'CONTEXT_REFUSED', gate: missing.code });
  return { role, packet, publish: () => LP.publishPacket(packet), engineArgs: [...engineArgs, '--packet-context', plan.context] };
}
// dtc4x F-1: the one role of a launch, decided once: the role of its round packet (the role the engine states to its intake), else the
// launch role author. The packet and the descriptor prepare take it.
const roundRole = round => round?.role || 'author';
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
  return out.exit ? { exit: out.exit, ...(out.code ? { code: out.code } : {}) } : { dynamic: out.dynamic || [] };
});
// What only a real launch does after its read-only phase: each step waits, reserves, writes or starts, so a dry run names it as not checked.
const LATER_STEPS = Object.freeze(['proxy-wait', 'packet-publication', 'registry-repin', 'slot-wait', 'head-and-task-reread', 'task-descriptor', 'prompt-file', 'wrapper-start']);

// The task descriptor of a launch, prepared from the task file and published where the intake of the wrapper reads it (the
// worktree; the stream facts are read there too, as the intake reads them). It never refuses: a failure is named by its code.
// dtc2x F-1: the launch of an approved child keeps its selection-intake-child/1 (its digest and its minutes) for every consumer; a plain
// descriptor is never prepared over it, and a child that is not published for this task text is named, for the intake to refuse.
function prepareForLaunch({ taskFile, stream, role, worktree, base, authorFamilies, selectionChild }, deps = {}) {
  const descriptor = deps.descriptor || require('../../../tools/assign/task-descriptor.cjs');
  try {
    if (selectionChild) {
      const child = descriptor.publishedChild({ worktree, taskFile });
      return child?.digest === selectionChild ? { status: 'child-kept', digest: child.digest, minutes: child.minutes }
        : { status: 'not-prepared', reason: !child ? 'descriptor-child-missing' : child.digest ? 'descriptor-child-stale' : 'descriptor-child-invalid' };
    }
    const d = descriptor.prepare({ taskFile, stream, role, worktree, base, ...(authorFamilies?.length ? { authorFamilies } : {}) }, deps.prepareDeps || {});
    return { status: 'prepared', file: descriptor.publish(worktree, d) };
  } catch (error) {
    const reason = String((error && (error.code || error.message)) || '');
    return { status: 'not-prepared', reason: /^[a-z][a-z0-9-]{0,79}$/.test(reason) ? reason : 'descriptor-input-invalid' };
  }
}
// dt6x F-2: one base for the whole launch. The stated --selection-base, else the merge base with the integration branch read
// by the rule the descriptor prepare uses (launch-facts branchBase); the packet, the prepare and the wrapper intake all get it,
// so the frame base is the base of the loaded descriptor at the launch, at a recovery and at a restart. None known: none named.
// dt13x F-2: a stated ref moves (refs/heads/line advances between the prepare and the frame), so it is resolved to its commit
// here, once, and only that SHA travels on; a ref git cannot resolve stays as stated, and its consumers refuse it as before.
function launchBase(worktree, given, run) {
  const stated = given && !SHA.test(given) ? committed(worktree, given, run) || given : given;
  if (stated) return stated;
  try { return require('../../../tools/assign/launch-facts.cjs').branchBase({ worktree }, { run }) || undefined; } catch { return undefined; }
}
function committed(worktree, ref, run) {
  try { const sha = require('../../../docs/ops/launch-packet.cjs').contextBase(worktree, ref, run); return SHA.test(sha) ? sha : null; } catch { return null; }
}
// dtc2x F-1: the approved child descriptor of a launch, the stated --selection-child, else the digest of a valid one published for this
// task text, else none; read in a dry run as well, so the dry and the real argv name it alike.
function launchChild(worktree, taskFile, given) {
  if (given) return given;
  try { return require('../../../tools/assign/task-descriptor.cjs').publishedChild({ worktree, taskFile })?.digest || undefined; } catch { return undefined; }
}
const frameLine = (label, prepared) => `${label} TASK-FRAME descriptor=${prepared.status}${prepared.reason ? ` reason=${prepared.reason}` : ''}${prepared.digest ? ` digest=${prepared.digest} minutes=${prepared.minutes}` : ''}`;

function preflight(options) {
  if (options.client === 'mcode') return { refuse: `AUTHOR-LAUNCH REFUSED: ${require('../lib/mcode-route.cjs').refusal('author')}` };
  const problem = nameProblem(options.name);
  if (problem) return { refuse: `AUTHOR-LAUNCH REFUSED: ${problem}` };
  if (options.expectedHead !== undefined && !SHA.test(String(options.expectedHead))) {
    return { code: 'EXPECT_HEAD_INVALID', refuse: 'AUTHOR-LAUNCH REFUSED: EXPECT_HEAD_INVALID --expect-head takes one full commit id (40 lowercase hex); next step: pass the git rev-parse of the branch when the round was queued; nothing was started' };
  }
  if (!options.stream || /[|\r\n]/.test(options.stream)) return { refuse: 'AUTHOR-LAUNCH REFUSED: the stream is empty or unsafe' };
  try { authorReport.reportPath(options.packageId === undefined ? options.stream : options.packageId); }
  catch (error) { return { refuse: `AUTHOR-LAUNCH REFUSED: ${error.message}` }; }
  if (options.assign !== undefined && options.assign !== 'auto') return { refuse: 'AUTHOR-LAUNCH REFUSED: --assign takes auto' };
  if ((!options.client || !options.model) && !(options.assign === 'auto' && !options.client && !options.model)) return { refuse: 'AUTHOR-LAUNCH REFUSED: the client and the model are required' };
  // dip10x F1 (class C4): the worktree argument is read by the allow-list of treeReadings before anything resolves it, so the launch
  // and every later process check read one absolute spelling; a spelling that names a tree only by a context the row does not show is
  // refused here.
  const spelled = treeReadings(options.worktree === undefined ? '.' : options.worktree, { cwd: process.cwd() });
  if (!LAUNCH_SPELLINGS.has(spelled.kind) || spelled.readings.length !== 1) {
    return { code: 'WORKTREE_SPELLING', refuse: `AUTHOR-LAUNCH REFUSED: WORKTREE_SPELLING ${spelled.kind} ${JSON.stringify(String(options.worktree)).slice(0, 200)}; a drive-relative, UNC, device, MSYS or cygwin spelling names a tree by a context the process checks cannot see; next step: pass the absolute drive path of the worktree (its drive letter, a colon and a backslash first), then repeat; nothing was started` };
  }
  const worktree = spelled.readings[0];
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
  // The head the round was queued for (finding 11.598): every recheck of the launch calls this function, so each compares against it.
  if (options.expectedHead !== undefined && headText.trim() !== options.expectedHead) {
    return { code: 'HEAD_MOVED', refuse: `AUTHOR-LAUNCH REFUSED: HEAD_MOVED head=${headText.trim()} expected=${options.expectedHead}; next step: read the branch log to see whether the round already ran, then queue it again with the current head; nothing was started` };
  }
  return { worktree, taskFile: path.resolve(options.taskFile), text, sha: headText.trim() };
}

// Finding 11.598: a queue outside the kernel relaunched a round that had ended and put a second author into a live worktree, and no
// record showed either. The three checks below read what such a launch leaves: the files of the ended attempt, the running records of
// the stream and the node processes of the host.
const RERUN_LINE = 'next step: queue the next round under a new name, or relaunch this name with --rerun-reason TEXT (at least 12 characters, no control characters)';
const rerunReasonProblem = reason => reason === undefined ? null
  : typeof reason !== 'string' || reason.trim().length < 12 || /[\x00-\x1f\x7f]/.test(reason) ? 'the reason needs at least 12 characters and no control characters' : null;
// A terminal record shows a started client by an allowed SEAT-SPAWN or a seat end of any author class (docs/ops/lib/seat-end.cjs). A
// refused launch (status REFUSED, or a refusal object without an allowed spawn) never started one.
const SEAT_END_CLASSES = new Set(['done', 'blocked', 'refused', 'partial', 'no-work']);
function clientStarted(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.status === 'REFUSED') return false;
  if (record.seatSpawn && record.seatSpawn.decision === 'allowed') return true;
  if (record.refusal && typeof record.refusal === 'object') return false;
  return Boolean(record.seatEnd && typeof record.seatEnd === 'object' && SEAT_END_CLASSES.has(record.seatEnd.class));
}
// The end line of a call file (cert-launch.cjs: MARKER_DONE exit=N end=ISO). A preflight failure and a route refusal
// have the shape of one but started no client. The launcher appends its footer last, after the body of the client, so only the last
// line that is not empty can be it (dip5x F5): a line of the client body that quotes a footer, fenced or not, is never an end.
function endLine(text, name) {
  const lines = String(text).split(/\r?\n/);
  let i = lines.length - 1;
  while (i >= 0 && lines[i] === '') i--;
  if (i < 0) return 0;
  const m = new RegExp(`^${markerOf(name)}_([A-Z0-9_]+) exit=(\\S+)(?: .*)? end=\\S+$`).exec(lines[i]);
  return m && !/ROUTE_REFUSED$/.test(m[1]) && m[2] !== 'PREFLIGHT_FAIL' ? i + 1 : 0;
}
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// -> { ended: 'file[:line]' } | { unreadable: 'file CODE' } | {} over the current and the archived attempts of every domain root.
function roundHistory({ roots, name, io = fs }) {
  const { readRetry } = require('./lib/seat-watch.cjs');
  const read = fn => readRetry(fn, { sleep: sleepSync });
  const attempt = new RegExp(`^${name.replace(/[.]/g, '\\.')}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, 'i');
  const list = dir => { try { return read(() => io.readdirSync(dir)); } catch (e) { if (e && ['ENOENT', 'ENOTDIR'].includes(e.code)) return []; throw Object.assign(e || {}, { file: dir }); } };
  try {
    for (const root of roots) {
      const dirs = [root, ...list(path.join(root, 'attempts')).filter(d => attempt.test(d)).map(d => path.join(root, 'attempts', d))];
      for (const dir of dirs) {
        for (const file of roundFiles(list(dir), name, ['.terminal.json', '-call.txt']).map(f => path.join(dir, f))) {
          let text;
          try { text = read(() => io.readFileSync(file, 'utf8')); } catch (e) { if (e && e.code === 'ENOENT') continue; throw Object.assign(e || {}, { file }); }
          if (nameKey(file).endsWith('.terminal.json')) {
            let record;
            try { record = JSON.parse(text); } catch { return { unreadable: `${file} PARSE` }; }
            if (clientStarted(record)) return { ended: file };
          } else {
            const line = endLine(text, name);
            if (line) return { ended: `${file}:${line}` };
          }
        }
      }
    }
  } catch (e) { return { unreadable: `${e.file || '-'} ${String((e && e.code) || 'ERROR').replace(/[^A-Z0-9_]/g, '').slice(0, 32) || 'ERROR'}` }; }
  return {};
}
// The readings of a worktree spelling (dip5x F1 and dip10x F1, classes C4 and C5): one allow-list for the argument of this launcher and
// for the claim of a process row, and every reading is resolved against the cwd the row shows, never against a context of the checking
// process (Windows keeps one cwd per drive in the environment of each process, and path.resolve reads the checker's own). Kinds:
//   drive X:\... | long-path \\?\X:\... or \\.\X:\... (folded to its drive) | unc (a share of a host) or another device path (identity by the
//   object only) | msys /x/... and cygwin /cygdrive/x/... (two readings: the drive fold, and the root of the cwd drive, as Windows reads
//   it) | drive-relative X:name or X: (the cwd of drive X is the row's cwd only when the row's cwd is on X, else unknown: DRIVE) |
//   root-relative \name | relative name | absolute and relative on POSIX | empty. A reading that needs the cwd of a row without one
//   is unknown (CWD).
// -> { kind, readings: [absolute path], missing?: 'CWD' | 'DRIVE' | 'EMPTY' }
const DRIVE_PATH = /^[a-z]:[\\/]/i;
const LAUNCH_SPELLINGS = new Set(['drive', 'long-path', 'root-relative', 'relative', 'absolute']);
function treeReadings(spelling, { cwd, platform = process.platform } = {}) {
  const v = String(spelling);
  if (v === '') return { kind: 'empty', readings: [], missing: 'EMPTY' };
  if (platform !== 'win32') {
    if (path.posix.isAbsolute(v)) return { kind: 'absolute', readings: [path.posix.resolve(v)] };
    return typeof cwd === 'string' && path.posix.isAbsolute(cwd) ? { kind: 'relative', readings: [path.posix.resolve(cwd, v)] } : { kind: 'relative', readings: [], missing: 'CWD' };
  }
  const W = path.win32, based = typeof cwd === 'string' && (DRIVE_PATH.test(cwd) || /^[\\/]{2}[^\\/?.]/.test(cwd));
  const onCwd = kind => based ? { kind, readings: [W.resolve(cwd, v)] } : { kind, readings: [], missing: 'CWD' };
  if (DRIVE_PATH.test(v)) return { kind: 'drive', readings: [W.resolve(v)] };
  if (/^[a-z]:/i.test(v)) {
    if (!based) return { kind: 'drive-relative', readings: [], missing: 'CWD' };
    return cwd.slice(0, 2).toLowerCase() === v.slice(0, 2).toLowerCase() ? { kind: 'drive-relative', readings: [W.resolve(cwd, v)] } : { kind: 'drive-relative', readings: [], missing: 'DRIVE' };
  }
  const long = /^[\\/]{2}[?.][\\/]([a-z]:)(?=[\\/]|$)/i.exec(v);
  if (long) return { kind: 'long-path', readings: [W.resolve(`${long[1]}\\`, `.${v.slice(long[0].length)}`)] };
  if (/^[\\/]{2}/.test(v)) return { kind: 'unc', readings: [W.resolve(v)] };
  const msys = /^\/(?:cygdrive\/)?([a-z])(?=\/|$)/i.exec(v);
  if (msys) {
    const root = onCwd('msys');
    return { ...root, readings: [W.resolve(`${msys[1]}:\\`, `.${v.slice(msys[0].length)}`), ...root.readings] };
  }
  return onCwd(/^[\\/]/.test(v) ? 'root-relative' : 'relative');
}
// The identity of one absolute reading: its real path (a junction or a link followed to where it leads, Windows folds the letter case)
// and the object it names (device and file number), so a share, a subst drive or a mount of the same tree is the same tree. A path that
// does not exist keeps its resolved form and names no object (the worktree exists, so it is another tree); any other error is unknown
// and throws TREE_UNKNOWN. -> { real, object: 'dev:ino' | null }
function treeIdentity(abs, { platform = process.platform, io = fs } = {}) {
  const unknown = () => Object.assign(new Error('TREE_UNKNOWN'), { code: 'TREE_UNKNOWN' });
  const gone = e => e && ['ENOENT', 'ENOTDIR'].includes(e.code);
  let real, object = null;
  try { real = realPath.forFs(io).followedPathSync(abs); object = treeObject(abs, io); }
  catch (e) {
    if (!gone(e)) throw unknown();
    real = abs;
  }
  const folded = String(real).replace(/\\/g, '/').replace(/(?<=.)\/+$/, '');
  return { real: platform === 'win32' ? folded.toLowerCase() : folded, object };
}
// A file system seam without stat names no object; a file number 0 (a volume that has none) names none.
function treeObject(abs, io) {
  if (typeof io.statSync !== 'function') return null;
  const s = io.statSync(abs, { bigint: true });
  return s && s.ino ? `${s.dev}:${s.ino}` : null;
}
// The identity of a spelling read as this process reads it (its own cwd): -> the real path; throws TREE_UNKNOWN when it has no reading.
function canonicalTree(spelling, { cwd, platform = process.platform, io = fs } = {}) {
  const spelled = treeReadings(spelling, { cwd: cwd === undefined ? process.cwd() : cwd, platform });
  if (!spelled.readings.length) throw Object.assign(new Error('TREE_UNKNOWN'), { code: 'TREE_UNKNOWN', missing: spelled.missing });
  return treeIdentity(spelled.readings[0], { platform, io }).real;
}
// A live author seat of the stream (its streamKey), in any worktree: one author per stream. A
// seat in this very worktree is refused as well, so no spelling of its recorded tree can turn the refusal off. -> { name, worktree } or null
function streamSeat({ roots, stream, io = fs, kill, processStartMs }) {
  const slots = require('../lib/seat-slots.cjs');
  for (const root of roots) {
    let names;
    try { names = io.readdirSync(root); } catch { continue; }
    for (const file of names.filter(n => n.endsWith(slots.RUNNING))) {
      const name = file.slice(0, -slots.RUNNING.length);
      const state = slots.seatState(root, name, { io, kill, processStartMs: processStartMs || slots.processStartMs });
      const marker = state.marker;
      if (state.live && marker && marker.launchRole === 'author' && streamKey(marker.stream) === streamKey(stream)) return { name, worktree: typeof marker.worktree === 'string' ? marker.worktree : '-' };
    }
  }
  return null;
}
// The node processes of the host that hold the target worktree or name without a running record: a launcher of another queue, a
// second author-launch in its slot wait, a queue worker, any script with --worktree and --name. The table is the one of
// .ai/bin/operator/auto-retire.cjs (no new native tool caller); this process and its ancestors are dropped by pid and creation time.
// A row is decided only from what it proves (dip5x F2, class C2): a command line that parses, a row the OS denied (another principal,
// counted as auto-retire counts it), a row read in full whose command line is empty (no process of node has one). Every other row is
// unknown: a holder found in the readable rows still refuses, else the unknown rows throw.
// -> { holder: { pid, name } | null, denied } ; throws { code: 'WORKTREE_PROCESSES_UNREADABLE', reason }
function processHolder({ worktree, name, collect, self, platform = process.platform, io = fs }) {
  const retire = require('../operator/auto-retire.cjs');
  const unreadable = reason => Object.assign(new Error(reason), { code: 'WORKTREE_PROCESSES_UNREADABLE', reason });
  let rows;
  try { rows = (collect || retire.processes)(); } catch { throw unreadable('COLLECT'); }
  if (!Array.isArray(rows) || rows.filter(r => retire.isRootMarker(r)).length !== 1) throw unreadable('INCOMPLETE');
  const me = self || { pid: process.pid, ppid: process.ppid };
  if (!rows.some(r => r && r.pid === me.pid)) throw unreadable('SELF_MISSING');
  try { rows = retire.withoutSelf(rows, me); } catch { throw unreadable('SELF_UNKNOWN'); }
  let target;
  try {
    const spelled = treeReadings(worktree, { cwd: process.cwd(), platform });
    if (spelled.readings.length !== 1) throw new Error('TREE');
    target = treeIdentity(spelled.readings[0], { platform, io });
  } catch { throw unreadable('TREE'); }
  const wanted = nameKey(name);
  const unknown = [];
  let denied = 0;
  for (const row of rows) {
    if (retire.isRootMarker(row)) continue;
    if (!row || typeof row !== 'object' || Array.isArray(row) || !Number.isSafeInteger(row.pid)) { unknown.push('-:ROW'); continue; }
    // dip7x F7 (class C4): a Linux row is read by the argv its collector kept NUL-separated, never by splitting its text; a command
    // line that was read but proves no argv (an unbalanced quote, lost boundaries) is unknown on every platform, a denied row included.
    const said = typeof row.cmd === 'string' && row.cmd.trim() !== '';
    let argv = platform === 'linux' || said ? retire.rowArgv(row, platform) : null;
    const empty = platform === 'linux' ? Array.isArray(argv) && !argv.length && !said : row.cmd === '';
    if (argv && !argv.length) argv = null;
    if (!argv) {
      if (said) unknown.push(`${row.pid}:ARGV`);
      else if (row.state === 'denied') denied++;
      else if (!(row.state === 'ok' && empty)) unknown.push(`${row.pid}:CMD`);
      continue;
    }
    if (row.state === 'denied') denied++;
    for (const claim of rowClaims(argv)) {
      if (claim.name && nameKey(claim.name) === wanted) return { holder: { pid: row.pid, name: claim.name }, denied };
      if (!claim.worktree) continue;
      // dip10x F1 (class C5): every reading of the claim against the cwd of its own row; one that names the target by its real path or
      // by its object holds it, and a reading the row cannot give (no cwd, the cwd of another drive) or cannot prove is unknown.
      const spelled = treeReadings(claim.worktree, { cwd: row.cwd, platform });
      let problem = spelled.missing || null;
      for (const reading of spelled.readings) {
        let tree;
        try { tree = treeIdentity(reading, { platform, io }); } catch { problem = problem || 'TREE'; continue; }
        if (tree.real === target.real || (tree.object !== null && tree.object === target.object)) return { holder: { pid: row.pid, name: claim.name || '-' }, denied };
      }
      if (problem) unknown.push(`${row.pid}:${problem}`);
    }
  }
  if (unknown.length) throw unreadable(`ROWS ${unknown.length} first=${unknown[0]}`);
  return { holder: null, denied };
}
// The positions node can take its script from (dip5x F6, class C4): node reads its own options first, an option written without = may
// take the next word as its value (--require FILE, --import URL), so both readings of such an option are followed; -e, -p, --eval and
// --print run no script file, and -- ends the options. No list of node options is kept: every option is read both ways.
function scriptPositions(argv) {
  const found = new Set(), seen = new Set();
  const walk = i => {
    if (i >= argv.length || seen.has(i)) return;
    seen.add(i);
    const v = String(argv[i]);
    if (v === '--') { if (i + 1 < argv.length) found.add(i + 1); return; }
    if (/^(-e|-p|-pe|--eval|--print)(=|$)/.test(v)) return;
    if (v.length > 1 && v.startsWith('-')) { walk(i + 1); if (!v.includes('=')) walk(i + 2); return; }
    found.add(i);
  };
  walk(1);
  return [...found].sort((a, b) => a - b);
}
// The seats a node command line names: the wrapper by its options before --, author-launch by the parse of its main, the queue
// worker by the options after its request file, any other script only when it carries both --worktree and --name (as KEY VALUE or
// KEY=VALUE). Every position node can take its script from is read.
function rowClaims(argv) {
  if (!argv.length || !/^node(\.exe)?$/i.test(String(argv[0]).split(/[\\/]/).pop())) return [];
  const opt = (list, key) => {
    for (let i = 0; i < list.length; i++) {
      if (list[i] === key) return i + 1 < list.length ? list[i + 1] : null;
      if (String(list[i]).startsWith(`${key}=`)) return String(list[i]).slice(key.length + 1);
    }
    return null;
  };
  const claims = [];
  for (const at of scriptPositions(argv)) {
    const script = String(argv[at]).split(/[\\/]/).pop().toLowerCase(), rest = argv.slice(at + 1);
    if (script === 'launch-wrapper.cjs') {
      if (rest[0] !== 'run') continue;
      const end = rest.indexOf('--');
      const own = rest.slice(1, end < 0 ? undefined : end);
      claims.push({ name: opt(own, '--name'), worktree: opt(own, '--worktree') });
    } else if (script === 'author-launch.cjs') { const p = parseArgs(rest); if (p.name) claims.push({ name: p.name, worktree: p.worktree || null }); }
    else if (script === 'seat-queue-worker.cjs') claims.push({ name: opt(rest.slice(1), '--name'), worktree: opt(rest.slice(1), '--worktree') });
    else { const claim = { name: opt(rest, '--name'), worktree: opt(rest, '--worktree') }; if (claim.name && claim.worktree) claims.push(claim); }
  }
  return claims;
}
const rowClaim = argv => rowClaims(argv)[0] || null;
const OVERRIDE_FLAG = '--processes-unreadable-override';
const processRefusal = (error, exit) => ({ ok: false, exit, code: error.code,
  lines: [`AUTHOR-LAUNCH REFUSED: WORKTREE_PROCESSES_UNREADABLE the process table cannot be read (${error.reason}); next step: repeat the launch; when it stays unreadable, run the launch as the user of the seats (rows of other users are counted as denied) or with powershell.exe on PATH, or the owner checks by hand that no launcher holds the worktree and relaunches with ${OVERRIDE_FLAG} TEXT (the reason, at least 12 characters, written to the launch output); nothing was started`] });
const holderLine = (holder, worktree) => `AUTHOR-LAUNCH REFUSED: WORKTREE_BUSY_UNRECORDED pid=${holder.pid} name=${holder.name} holds ${worktree} or this name without a running record; next step: wait for pid ${holder.pid} to end, or stop it if it is a stray launch, then repeat; nothing was started`;

async function launch(options = {}) {
  const startedMs = Date.now();
  const result = await launchAttempt(options);
  if (result.ok || options.dryRun || !(result.wrapperPid || result.code === 'SPAWN_FAILED') || nameProblem(options.name)) return result;
  const cfg = options.cfg || load({ root: options.root || process.cwd(), env: options.env || process.env });
  const { recordRefusal } = require('../lib/launch-name.cjs');
  const failure = recordRefusal({ runtime: cfg.runtimeDir, name: options.name, startedMs: result.startedMs || startedMs,
    wrapperPid: result.wrapperPid, source: 'author-launch', code: result.code, lines: result.lines, exitCode: result.exit });
  if (failure) result.lines.push(failure);
  return result;
}

async function launchAttempt(options) {
  const installRefusal = installRoute.launchCheck();
  if (installRefusal) return { ok: false, exit: 2, lines: [installRefusal] };
  const { validateRegistry } = require('../protocol-dispatch/registry.cjs');
  const { effortArgs } = require('../protocol-dispatch/clients.cjs');
  const auto = options.assign === 'auto' && !options.client && !options.model;
  const cfg = options.cfg || load({ root: options.root || process.cwd(), env: options.env || process.env });
  const dryRun = options.dryRun === true;
  // The read-only phase of the launch (../lib/launch-phases.cjs): one ordered list of checks, each ONE function for a dry run and a real launch. A check reads and
  // never writes; every independent refusal is reported, and a check that needs a refused one is skipped with that reason and is no pass.
  let check = null; let selectionBase; let wrapperFile; let engineFile; let owner; let effort; let pathValue; let policy; let seatCaps; let proxyIdentity; let domainInject = [];
  let launchRegistry, round, packetFailure, rerunOf, roots;
  const domain = () => roots || (roots = require('../lib/seat-slots.cjs').domainRoots({ repo: cfg.main, runtimeDir: cfg.runtimeDir,
    inject: seatCount.injectedRoots ? seatCount.injectedRoots(options.env || process.env) : [] }).roots);
  const engineArgs = [...(options.engineArgs || [])];
  const registryFile = options.registryFile || path.join(cfg.runtimeDir, 'CANDIDATES.md');
  const proxy = require('./proxy-health.cjs');
  const launchConfig = cfg.config.launch || {};
  // The guards of the state of the host (dip5x F3 and F4, class C1): the read-only phase runs each once, and recheck() runs all of them
  // again after every wait and immediately before the spawn (no wait follows it), so a seat of the stream, a round end, a live record
  // or a launcher that appears meanwhile refuses as it would have refused at the start. -> a refusal { exit, code?, lines } or undefined
  let processOverride = null;
  const hostGuards = {
    'seat-name': () => {
      // every running record of this round by its nameKey (DIP12-F1): a record of another letter case is the same seat; a listing that
      // cannot be read leaves the exact spelling, and the round history refuses that root as unreadable
      let present = [];
      try { present = fs.readdirSync(cfg.runtimeDir); } catch { /* the exact spelling below */ }
      const spellings = new Set([options.name, ...roundFiles(present, options.name, ['.running.json']).map(f => f.slice(0, -'.running.json'.length))]);
      if ([...spellings].some(name => seatCount.seatState({ runtimeDir: cfg.runtimeDir, name, processStartMs: options.processStartMs || seatCount.processStartMs, maxAgeMs: cfg.seat.maxAgeMs, inject: domainInject }).live)) {
        return { exit: 2, lines: ['AUTHOR-LAUNCH REFUSED: this seat name already has a live wrapper'] };
      }
    },
    'worktree-seat': () => {
      const busy = seatCount.busyWorktree({ runtimeDir: cfg.runtimeDir, worktree: check.worktree, kill: options.kill, processStartMs: options.processStartMs, inject: domainInject });
      if (busy) return { exit: 3, lines: [`AUTHOR-LAUNCH REFUSED: seat ${busy} is live in ${check.worktree}; one author per worktree`] };
    },
    'round-history': notes => {
      const history = roundHistory({ roots: domain(), name: options.name });
      if (history.unreadable) return { exit: 3, code: 'ROUND_HISTORY_UNREADABLE', lines: [`AUTHOR-LAUNCH REFUSED: ROUND_HISTORY_UNREADABLE ${history.unreadable}; next step: repeat the launch; a file that stays unreadable is moved aside by hand (kept, never deleted); nothing was started`] };
      if (!history.ended) return undefined;
      if (options.rerunReason === undefined) return { exit: 3, lines: [`AUTHOR-LAUNCH REFUSED: ROUND_ENDED name=${options.name} ended=${history.ended}; ${RERUN_LINE}; nothing was started`] };
      if (!rerunOf) notes.push(`AUTHOR-LAUNCH NOTE: RERUN of the ended round ${history.ended}; the earlier files are archived, never deleted`);
      rerunOf = history.ended;
    },
    'stream-seat': () => {
      const seat = streamSeat({ roots: domain(), stream: options.stream, kill: options.kill, processStartMs: options.processStartMs });
      if (seat) return { exit: 3, lines: [`AUTHOR-LAUNCH REFUSED: STREAM_BUSY author seat ${seat.name} of stream ${options.stream} is live in ${seat.worktree}; next step: wait for that seat to end, or launch on another stream; nothing was started`] };
    },
    'worktree-process': notes => {
      let found;
      try { found = processHolder({ worktree: check.worktree, name: options.name, collect: options.processes, self: options.processSelf, platform: options.processPlatform }); }
      catch (error) {
        if (!error || error.code !== 'WORKTREE_PROCESSES_UNREADABLE') throw error;
        if (options.processesOverride === undefined) return { exit: 3, code: error.code, lines: processRefusal(error, 3).lines };
        if (processOverride === null) notes.push(`AUTHOR-LAUNCH OVERRIDE WORKTREE_PROCESSES_UNREADABLE (${error.reason}) taken by the owner: ${JSON.stringify(options.processesOverride)}`);
        processOverride = error.reason;
        return undefined;
      }
      if (found.denied) notes.push(`AUTHOR-LAUNCH NOTE: ${found.denied} process rows denied by the OS are counted, not read`);
      if (found.holder) return { exit: 3, lines: [holderLine(found.holder, check.worktree)] };
    },
  };
  const refusedBy = (id, notes) => {
    const refused = hostGuards[id](notes);
    if (refused) return { ok: false, exit: refused.exit, ...(refused.code ? { code: refused.code } : {}), lines: [...notes, ...refused.lines] };
  };
  // The table of processes is read first: it is the slow read (a native query), so the record guards after it see what changed meanwhile.
  const RECHECK = Object.freeze(['worktree-process', 'seat-name', 'worktree-seat', 'round-history', 'stream-seat']);
  const recheck = () => {
    const notes = [];
    for (const id of RECHECK) {
      const refused = hostGuards[id](notes);
      if (refused) return { ok: false, exit: refused.exit, lines: [...lines, ...refused.lines] };
    }
    for (const note of notes) if (!/process rows denied/.test(note)) lines.push(note);
    return null;
  };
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
      if (check.refuse) return { ok: false, exit: check.code === 'HEAD_MOVED' ? 3 : 2, code: check.code, lines: [check.refuse] };
      selectionBase = launchBase(check.worktree, options.selectionBase, options.run);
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
      return refusedBy('seat-name', lines);
    }),
    readOnly('worktree-seat', 'WORKTREE_BUSY', ['seat-name'], lines => refusedBy('worktree-seat', lines)),
    readOnly('rerun-reason', 'RERUN_REASON_INVALID', [], () => {
      const problem = rerunReasonProblem(options.rerunReason);
      if (problem) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: RERUN_REASON_INVALID ${problem}; next step: repeat with a reason that names why the ended round runs again; nothing was started`] };
    }),
    readOnly('process-override', 'OVERRIDE_REASON_INVALID', [], () => {
      const problem = rerunReasonProblem(options.processesOverride);
      if (problem) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: OVERRIDE_REASON_INVALID ${OVERRIDE_FLAG} ${problem}; next step: repeat with the reason of the owner who checked the worktree by hand; nothing was started`] };
    }),
    // The round of this name that started its client and ended is never launched again by accident (finding 11.598: nfl4).
    readOnly('round-history', 'ROUND_ENDED', ['task', 'rerun-reason'], lines => refusedBy('round-history', lines)),
    readOnly('stream-seat', 'STREAM_BUSY', ['task'], lines => refusedBy('stream-seat', lines)),
    readOnly('worktree-process', 'WORKTREE_BUSY_UNRECORDED', ['seat-name', 'process-override'], lines => refusedBy('worktree-process', lines)),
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
      const unregistered = () => {
        const scope = parseTaskFacts(check.text).facts?.scope;
        const refusal = require('./cand-add.cjs').elementaryRefusal({ repo: cfg.main, worktree: check.worktree, owner,
          scope, ownerDate: options.ownerDate, ownerWord: options.ownerWord,
          advise: answer => lines.push('SELECTION change-path=' + answer.kind + ' reason=' + answer.reason) });
        if (refusal) return { ok: false, code: 'CHANGE-IS-ELEMENTARY', exit: 2, lines: [refusal] };
      };
      if (!fs.existsSync(registryFile)) { lines.push(`AUTHOR-LAUNCH NOTE: no candidate registry at ${registryFile}; the seat starts unregistered`); return unregistered(); }
      const pin = registryRow(fs.readFileSync(registryFile, 'utf8'), options.stream);
      if (pin.problem) return { ok: false, exit: 2, lines: [`AUTHOR-LAUNCH REFUSED: ${pin.problem}`] };
      if (pin.row) {
        let rowOwner;
        try { rowOwner = parseOwnerIdentity(pin.row.cells[3]).namespaced; } catch { /* invalid owner is foreign */ }
        if (rowOwner !== owner) return { ok: false, exit: 2, lines: ['AUTHOR-LAUNCH REFUSED: the registry row belongs to another owner'] };
      }
      if (!pin.row) {
        const refusal = unregistered();
        if (refusal) return refusal;
      }
      if (!pin.row) lines.push(`AUTHOR-LAUNCH NOTE: no registry row for ${options.stream}; the seat starts unregistered`);
    }),
    // The work root the wrapper resolves for this worktree, by its own functions: a dry run gives the refusal of the launch.
    // It stands after the checks of the inputs: a wrong input is named first, with its own exit code.
    readOnly('work-root', 'WORKROOT', ['task'], () => {
      const workRoot = require('../../../docs/ops/lib/work-root.cjs'), env = options.env || process.env;
      const refusal = workRoot.workRootRefusal(workRoot.resolveWorkRoot(require('../../../docs/ops/launch-wrapper.cjs').kernelRoot(check.worktree).root, env), env);
      if (refusal) return { ok: false, exit: 3, lines: [workRoot.workRootRefusalLine(refusal)] };
    }),
    readOnly('packet', 'PACKET_REFUSED', ['task', 'registry', 'packet-role'], lines => {
      try {
        const roundPlan = roundPacket({ worktree: check.worktree, sha: check.sha, stream: options.stream, taskFile: check.taskFile,
          client: options.client, selectionBase, packetRole: options.packetRole, auto, dryRun: true }, options.packetDeps);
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
    if (after.refuse || after.sha !== sha || after.text !== text || after.worktree !== worktree) return { ok: false, exit: 3, lines: [...lines, after.code === 'HEAD_MOVED' ? after.refuse : 'AUTHOR-LAUNCH REFUSED: HEAD/task changed while waiting'] };
    if (changedRegistry()) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: CLIENT_REGISTRY_CHANGED; repeat preflight'] };
    const afterProxy = recheck();
    if (afterProxy) return afterProxy;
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
  }

  if (!options.dryRun) {
    const refreshed = preflight({ ...options, main: cfg.main });
    if (refreshed.refuse || refreshed.sha !== sha || refreshed.text !== text) return { ok: false, exit: 3, lines: [...lines, refreshed.code === 'HEAD_MOVED' ? refreshed.refuse : 'AUTHOR-LAUNCH REFUSED: HEAD/task changed during slot wait'] };
    if (changedRegistry()) return { ok: false, exit: 3, lines: [...lines, 'AUTHOR-LAUNCH REFUSED: CLIENT_REGISTRY_CHANGED; repeat preflight'] };
    const afterSlot = recheck();
    if (afterSlot) return afterSlot;
  }

  // The descriptor the intake of the wrapper consumes, prepared for this head and task after the last wait. A dry run writes nothing.
  // dtc2x F-1: the launch of an approved child keeps that child descriptor and hands its digest to the wrapper and the engine.
  // dtc4x F-1: the descriptor carries the role of the round packet of this launch (roundRole).
  const selectionChild = launchChild(worktree, taskFile, options.selectionChild);
  if (!options.dryRun) lines.push(frameLine('AUTHOR-LAUNCH', (options.prepareForLaunch || prepareForLaunch)({ taskFile, stream: options.stream, role: roundRole(round),
    worktree, base: selectionBase, ...(selectionChild ? { selectionChild } : {}) })));
  const promptFile = path.join(cfg.promptRoot, `${options.name}-PROMPT.md`);
  const argv = buildArgv({
    wrapper: wrapperFile, engine: engineFile, nodeCli: process.execPath, stream: options.stream, owner,
    name: options.name, worktree, promptFile, taskFile, selectionBase, client: options.client, model: options.model,
    effort: options.effort, assign: options.assign, quotaRequest: options.quotaRequest, sha,
    wrapperArgs: [...(options.wrapperArgs || []), '--runtime', cfg.runtimeDir, ...(selectionChild ? ['--selection-child', selectionChild] : []),
      // The declared kind of the round and the ref of a merge round: the intake of the wrapper checks them by the tree before the launch.
      ...(options.roundKind ? ['--round-kind', options.roundKind] : []), ...(options.mergeRef ? ['--merge-ref', options.mergeRef] : []),
      ...(options.proxyContinue ? ['--proxy-continue'] : []), ...(options.wait === false ? ['--proxy-wait-min', '0'] : [])],
    engineArgs: [...engineArgs, ...(selectionChild ? ['--selection-child', selectionChild,
      ...(!engineArgs.includes('--packet-stream') ? ['--packet-stream', options.stream] : [])] : [])],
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
  if (!lastProxy.ok || lastCheck.refuse || lastCheck.sha !== sha || lastCheck.text !== text) return { ok: false, exit: 3, lines: [...lines, lastProxy.reason || (lastCheck.code === 'HEAD_MOVED' ? lastCheck.refuse : 'AUTHOR-LAUNCH REFUSED: HEAD/task changed before spawn')] };
  // Every guard of the host again, after the last HEAD read and the last wait: a launcher, a seat of the stream or a round end that
  // appeared during the waits refuses as surely as one that was there before them. Nothing below waits before the spawn.
  const beforeSpawn = recheck();
  if (beforeSpawn) return beforeSpawn;

  fs.mkdirSync(cfg.runtimeDir, { recursive: true });
  // Keep every previous attempt, but never reuse its state or clobber a live wrapper; the files of the round in every letter case keep
  // their own names (DIP12-F1).
  const oldFiles = roundFiles(fs.readdirSync(cfg.runtimeDir), options.name, ['.launch.out', '.running.json', '.terminal.json', '-call.txt'])
    .map(file => path.join(cfg.runtimeDir, file));
  if (oldFiles.length) {
    const archive = path.join(cfg.runtimeDir, 'attempts', `${options.name}-${randomUUID()}`);
    fs.mkdirSync(archive, { recursive: true });
    for (const file of oldFiles) fs.renameSync(file, path.join(archive, path.basename(file)));
  }
  const outFile = path.join(cfg.runtimeDir, `${options.name}.launch.out`);
  const out = fs.openSync(outFile, 'w');
  if (rerunOf) fs.writeSync(out, `AUTHOR-LAUNCH RERUN name=${options.name} reason=${JSON.stringify(options.rerunReason)} ended=${rerunOf}\n`);
  if (processOverride !== null) fs.writeSync(out, `AUTHOR-LAUNCH OVERRIDE WORKTREE_PROCESSES_UNREADABLE name=${options.name} cause=${JSON.stringify(processOverride)} reason=${JSON.stringify(options.processesOverride)}\n`);
  const startedMs = Date.now();
  let child;
  try {
    const spawnFn = options.spawn || spawn;
    child = spawnFn(argv[0], argv.slice(1), {
      cwd: cfg.main, detached: true, windowsHide: true, stdio: ['ignore', out, out],
      env: require('../lib/seat-heavy.cjs').seatEnv({ ...(options.env || process.env), PATH: pathValue }, options.name),
    });
  } catch {
    return { ok: false, exit: 1, code: 'SPAWN_FAILED', lines: [...lines, 'AUTHOR-LAUNCH REFUSED: the wrapper did not start'] };
  } finally { fs.closeSync(out); }
  if (!child || !child.pid) {
    child?.once?.('error', () => {});
    return { ok: false, exit: 1, code: 'SPAWN_FAILED', lines: [...lines, 'AUTHOR-LAUNCH REFUSED: the wrapper did not start'] };
  }
  if (typeof child.unref === 'function') child.unref();
  lines.push(`AUTHOR-LAUNCH started name=${options.name} pid=${child.pid} head=${sha} output=${outFile}`);

  const verify = options.verify || require('../../../docs/ops/launch-wrapper.cjs').verifyStart;
  const verified = await verify({
    name: options.name, startedMs, wrapperPid: child.pid, runtimeDir: cfg.runtimeDir,
    timeoutMs: options.timeoutMs ?? cfg.seat.verifyTimeoutMs, pollMs: cfg.seat.verifyPollMs,
  });
  lines.push(verified.line);
  lines.push(`${verified.ok ? marker + '_DONE' : marker + '_BLOCKED'} ${verified.line}`);
  return { ok: verified.ok, exit: verified.ok ? 0 : 1, argv, promptFile, sha, lines, startedMs, wrapperPid: child.pid };
}

// The parse of the command line: main uses it, and the process check reads an author-launch row of the host with it.
function parseArgs(argv) {
  const args = argv.slice();
  const value = name => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const ownerDate = value('--owner-date'), ownerWord = value('--owner-word');
  const effort = value('--effort');
  const owner = value('--owner'); const wrapper = value('--wrapper'); const engine = value('--engine');
  const selectionBase = value('--selection-base');
  const childGiven = args.includes('--selection-child'), selectionChild = value('--selection-child');
  const assign = value('--assign'), quotaRequest = value('--quota-request');
  const roundGiven = args.includes('--round-kind'), roundKind = value('--round-kind');
  const refGiven = args.includes('--merge-ref'), mergeRef = value('--merge-ref');
  const timeout = value('--timeout'); const registryFile = value('--file');
  const noWait = args.includes('--no-wait'); if (noWait) args.splice(args.indexOf('--no-wait'), 1);
  const dryRun = args.includes('--dry-run'); if (dryRun) args.splice(args.indexOf('--dry-run'), 1);
  const noRepin = args.includes('--no-repin'); if (noRepin) args.splice(args.indexOf('--no-repin'), 1);
  const proxyContinue = args.includes('--proxy-continue'); if (proxyContinue) args.splice(args.indexOf('--proxy-continue'), 1);
  const packetRole = value('--packet-role');
  const packetBypass = value('--packet-bypass');
  const packageGiven = args.includes('--package');
  const packageId = value('--package');
  const expectGiven = args.includes('--expect-head'); const expectedHead = value('--expect-head');
  const rerunGiven = args.includes('--rerun-reason'); const rerunReason = value('--rerun-reason');
  const overrideGiven = args.includes(OVERRIDE_FLAG); const processesOverride = value(OVERRIDE_FLAG);
  const [name, worktree, taskFile, stream, client, model] = args;
  const usage = !name || !worktree || !taskFile || !stream || ((!client || !model) && assign !== 'auto') || (packageGiven && (!packageId || packageId.startsWith('--')))
    || (childGiven && !/^[a-f0-9]{64}$/.test(selectionChild || ''))
    || [[roundGiven, roundKind], [refGiven, mergeRef]].some(([given, text]) => given && (!text || text.startsWith('--')))
    // A kind or a merge ref stated twice is two declarations: neither is taken.
    || ['--round-kind', '--merge-ref'].some(flag => argv.filter(a => a === flag).length > 1)
    || (expectGiven && expectedHead === undefined) || (rerunGiven && rerunReason === undefined) || (overrideGiven && processesOverride === undefined);
  return { usage, name, ownerDate, ownerWord, worktree, taskFile, stream, packageGiven, packageId, client, model, effort, assign, quotaRequest, owner, wrapper, engine, selectionBase, selectionChild, roundKind, mergeRef,
    timeout, noWait, dryRun, noRepin, registryFile, proxyContinue, packetRole, packetBypass, expectGiven, expectedHead, rerunGiven, rerunReason, overrideGiven, processesOverride };
}

async function main(argv) {
  const installRefusal = installRoute.launchCheck();
  if (installRefusal) { process.stdout.write(`${installRefusal}\n`); return 2; }
  const effortIndex = argv.indexOf('--effort');
  if (effortIndex >= 0 && (!argv[effortIndex + 1] || argv[effortIndex + 1].startsWith('--') || argv.lastIndexOf('--effort') !== effortIndex)) {
    process.stderr.write('AUTHOR-LAUNCH REFUSED: --effort requires one value\n');
    return 2;
  }
  const a = parseArgs(argv);
  if (a.usage) {
    process.stderr.write('usage: author-launch.cjs NAME WORKTREE TASK STREAM CLIENT MODEL --owner O [--effort E] [--assign auto] [--round-kind KIND] [--merge-ref REF] [--wrapper FILE] [--engine FILE] [--timeout SEC] [--no-wait] [--dry-run] [--no-repin] [--packet-role implementer|fixer] [--packet-bypass BP-nnn] [--package ID] [--expect-head SHA] [--rerun-reason TEXT] [--processes-unreadable-override TEXT]\n');
    return 2;
  }
  const result = await launch({ name: a.name, worktree: a.worktree, taskFile: a.taskFile, stream: a.stream, ...(a.packageGiven ? { packageId: a.packageId } : {}),
    ...(a.expectGiven ? { expectedHead: a.expectedHead } : {}), ...(a.rerunGiven ? { rerunReason: a.rerunReason } : {}), ...(a.overrideGiven ? { processesOverride: a.processesOverride } : {}),
    ownerDate: a.ownerDate, ownerWord: a.ownerWord,
    client: a.client, model: a.model, effort: a.effort, assign: a.assign, quotaRequest: a.quotaRequest, roundKind: a.roundKind, mergeRef: a.mergeRef, owner: a.owner, wrapper: a.wrapper, engine: a.engine,
    selectionBase: a.selectionBase, selectionChild: a.selectionChild, timeoutMs: a.timeout === undefined ? undefined : Number(a.timeout) * 1000, wait: !a.noWait, dryRun: a.dryRun, repin: !a.noRepin,
    registryFile: a.registryFile, proxyContinue: a.proxyContinue, packetRole: a.packetRole, packetBypass: a.packetBypass });
  for (const line of result.lines) process.stdout.write(`${line}\n`);
  return result.exit;
}

module.exports = { taskFileProblems, buildPrompt, buildArgv, roundPacket, roundRole, AUTHOR_PACKET_ROLES, LATER_STEPS, prepareForLaunch, launchChild, launchBase, frameLine, registryRow, repin, preflight, launch, main, nameProblem, markerOf,
  parseArgs, rowClaim, rowClaims, scriptPositions, treeReadings, treeIdentity, canonicalTree, processHolder, roundHistory, streamSeat, clientStarted, endLine, rerunReasonProblem,
  nameKey, roundFiles, streamKey };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
