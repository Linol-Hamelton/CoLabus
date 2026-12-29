#!/usr/bin/env node
'use strict';
// protocol-decompose.cjs - check a decomposition record (decomposition/1), render the task file and the task frame of
// one child, and move the record through its states on checked evidence, by the rules TD-nn of the task decomposition
// specification. Advise mode: the tool proposes nothing and launches nothing; the operator approves each record and
// each launch, and the tool records what was approved and what came back.
//
//   node .ai/bin/protocol-decompose.cjs validate RECORD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs render RECORD CHILD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs ready|start RECORD CHILD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs result RECORD CHILD RESULT-FILE [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs rerun RECORD CHILD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs accept|reject RECORD CHILD ACCEPT-FILE [--run] [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs integrate RECORD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs assemble RECORD ASSEMBLY-FILE [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs status RECORD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs children plan RECORD [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs children start RECORD [CHILD ...] --route CHILD=CLIENT:MODEL[:EFFORT] ...
//        --worktree-root DIR --owner OWNER [--dry-run] [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs children status RECORD [--once] [--poll SEC] [--runtime DIR] [--base REF] [--root DIR]
//   node .ai/bin/protocol-decompose.cjs preview RECORD --quota-request Q [--choice CHILD:ROLE=RANK ...] [--save] --root DIR
//   node .ai/bin/protocol-decompose.cjs approve RECORD --expect HASH --owner OWNER --act PROTO-DEC-NNNN|DEC-NNNN --quota-request Q
//        [--choice CHILD:ROLE=RANK ...] [--preview FILE] --root DIR
//   node .ai/bin/protocol-decompose.cjs budget raise RECORD --attempts N --rounds N --total-attempts N --total-rounds N
//        --approval FILE --root DIR
//   node .ai/bin/protocol-decompose.cjs close RECORD --reason TEXT --disposition abandoned|external-assembly --approval FILE --root DIR
//   node .ai/bin/protocol-decompose.cjs propose --task-file TASK --quota-request Q [--choice-rank N] --root DIR
//   node .ai/bin/protocol-decompose.cjs children run RECORD --assign advise|auto --worktree-root DIR --owner OWNER --quota-request QUOTA-FILE
//        [--choice CHILD:ROLE=RANK ...] --root DIR
//   node .ai/bin/protocol-decompose.cjs mode advise --by NAME [--days N]
//   node .ai/bin/protocol-decompose.cjs --help
//
// The guide of the whole way, its limits and its refusals: docs/ops/DECOMPOSE-PLANNER-GUIDE.md. mode advise declares the
// advise mode of the host when it declares none (.ai/bin/lib/decompose-mode.cjs). preview --save also writes the preview
// beside the record (RECORD.artifacts/preview-HASH.json, byte-equal to stdout); approve --preview FILE checks that file
// against --expect first. The owner act of approve is a decision id of either form the validator reads.
//
// propose asks the selection layer for the planner seat of the committed intake that names TASK and records it as
// planner-run/1 beside the record (advise: the operator rank, operator-named, never counted for N_DPF; assign: rank 1,
// engine-named); it launches nothing. children run starts the ready children of an approved decomposition/2 record
// through the controller: advise mode starts the children whose author the operator names from the printed lists,
// assign mode (--assign auto) takes the engine rank; the route and the quota are asked again before each spawn. The
// result, accept, reject, rerun, integrate and assemble commands move a decomposition/2 record by the checks of the flow
// on its legacy view; status prints the contract hash its documents carry.
//
// preview, approve, budget raise and close run with the trusted services of .ai/bin/lib/decompose-services.cjs: the
// facts of the base commit, the committed intake of the parent, the selection of every role from the shared selection
// layer (advise mode: the operator names a rank of each printed list; assign mode: rank 1) and the owner act check.
// preview prints the decompose-preview/1 on stdout and its hash on stderr; approve takes that hash with --expect.
//
// children: the launch of the children through the seams of the kernel (TD-84..TD-89). plan prints one row per child
// (its seat, its class on both axes, the route rule, the advised models of its class with the routes that serve each model
// now as information, and what is unknown) and starts nothing. start launches the readied children the operator names (or every readied one), at most 4 running at
// once, each through the kernel launch entry (.ai/bin/ops-tools/author-launch.cjs) on the route the operator names, and
// records each launch in the ledger; a child that cannot start is refused by name and stays as it is. status shows the
// children and the end of each seat, records a seat that ended without its marker as lost, and returns when no seat of
// the record runs. children never readies a child, never accepts a result and never chooses a route.
//
// A command that moves the record checks the record, its ledger and the evidence first, then writes the record once
// through the guarded atomic writer; the contract hash stays and the counters only grow. Facts about a child commit
// or the assembled head come from the git objects of the repository; a refusal writes nothing.
//
// The acceptance runner: rerun, and accept or reject with --run, run every command of the contract themselves, on a
// clean tree of the child commit and (the negative commands) of its start, each checked out outside the repository and
// removed afterwards, under a closed allow list of environment variables (no NODE_OPTIONS, NODE_PATH or GIT_ variable).
// rerun prints what the run saw; with --run the acceptance document must record exactly that, and the ledger entry
// names the digest of the environment of the run.
//
// The facts about the tree come from the git objects of one base commit only (REF, default HEAD): the file list
// with its modes, protocol-manifest.json, docs/ops/selection-policy.json, the host list of protected names and the other
// records under docs/ops/decompositions/. No clock and no environment value enters the answer.
// validate writes nothing. render writes the two files of the child as a pair (both or neither), and only in the folder
// named after the parent id under docs/ops/decompositions/, through the guarded atomic writer; a refused record writes nothing.
// Exit: 0 accepted (or rendered); 1 refused, every refusal on stderr as DECOMPOSE-REFUSED CODE WHERE: DETAIL;
// 2 usage error, unreadable or damaged base facts, or an internal error named by its class (never a stack or a path).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const decompose = require('./lib/decompose.cjs');
const flow = require('./lib/decompose-flow.cjs');
const launch = require('./lib/decompose-launch.cjs');
const plannerIO = require('./lib/decompose-planner-io.cjs');
const textSafe = require('./lib/text-safe.cjs');
const pathSafe = require('./lib/path-safe.cjs');
const protectedPaths = require('./lib/protected-paths.cjs');
const { BASE_PROTECTED_PREFIXES } = require('./protocol-verdict.cjs');
const { STANDING_DEFAULT_FORBIDDEN } = require('./protocol-scope.cjs');

const MAX_RECORD = 1024 * 1024;
const REF = /^[A-Za-z0-9][A-Za-z0-9._/~^-]{0,199}$/;
const MODES = { 100644: 'blob', 100755: 'exec', 120000: 'link', 160000: 'gitlink' };

class UsageError extends Error {}
const usage = detail => { throw new UsageError(detail); };

function git(root, args) {
  // Hooks are switched off and no inherited GIT_ variable redirects the repository: the answer is a function of the objects.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['-c', 'core.hooksPath=disabled', '-C', root, ...args], { env: require('./repo-paths.cjs').closedGitEnv(env), maxBuffer: 256 * 1024 * 1024, windowsHide: true });
  return { ok: r.status === 0, out: r.stdout || Buffer.alloc(0) };
}
function show(root, base, file) {
  const r = git(root, ['cat-file', 'blob', `${base}:${file}`]);
  return r.ok ? r.out.toString('utf8') : null;
}
const parse = text => textSafe.parseJsonUnique(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);

// The kernel set (protocol prefixes plus the managed and source files of the manifest) and the protected set (the
// standing default forbidden list), both as they stand at the base commit.
function pathSets(root, base) {
  const kernel = { prefixes: [...BASE_PROTECTED_PREFIXES], paths: [] };
  const text = show(root, base, 'protocol-manifest.json');
  if (text !== null) {
    let manifest;
    try { manifest = parse(text); } catch { usage('protocol-manifest.json at the base commit is not valid JSON'); }
    const lists = [manifest.managed, manifest.role === 'installed' ? [] : manifest.source].filter(Array.isArray);
    for (const entry of lists.flat()) if (typeof entry === 'string' && entry.trim()) {
      const e = entry.trim().replace(/\\/g, '/').replace(/^(\.\/)+/, '');
      (e.endsWith('/') ? kernel.prefixes : kernel.paths).push(e);
    }
  }
  const protectedSet = { prefixes: STANDING_DEFAULT_FORBIDDEN.filter(p => p.endsWith('/')), paths: STANDING_DEFAULT_FORBIDDEN.filter(p => !p.endsWith('/')) };
  return { kernel, protected: protectedSet };
}

function facts(root, ref, recordRel) {
  if (!REF.test(ref)) usage('--base is a commit name of letters, digits and . _ / ~ ^ -');
  const rev = git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!rev.ok) usage(`--base ${ref} is not a commit of the repository`);
  const base = rev.out.toString('utf8').trim();
  const tree = git(root, ['ls-tree', '-r', '-z', '--full-tree', base]);
  if (!tree.ok) usage('the tree of the base commit cannot be read');
  const files = {};
  for (const row of tree.out.toString('utf8').split('\0')) {
    if (!row) continue;
    const m = /^(\d{6}) \w+ [0-9a-f]+\t(.+)$/s.exec(row);
    if (!m || !MODES[m[1]]) usage('the tree of the base commit holds an entry of an unknown mode');
    files[m[2]] = MODES[m[1]];
  }
  const policyText = show(root, base, 'docs/ops/selection-policy.json');
  let policy;
  try { policy = parse(policyText).taskPolicy; } catch { usage('docs/ops/selection-policy.json at the base commit is missing or not valid JSON'); }
  if (!policy || !policy.hardFloors) usage('docs/ops/selection-policy.json at the base commit has no taskPolicy.hardFloors');
  const namesText = show(root, base, protectedPaths.CONFIG_REL);
  let protectedNames = [];
  if (namesText !== null) {
    try { protectedNames = protectedPaths.namesFromConfigText(namesText); } catch { usage(`${protectedPaths.CONFIG_REL} at the base commit is damaged`); }
  }
  const records = [];
  for (const file of Object.keys(files).sort()) {
    if (!file.startsWith(decompose.DECOMPOSITIONS_DIR) || !/^[^/]+\.json$/.test(file.slice(decompose.DECOMPOSITIONS_DIR.length))) continue;
    try {
      const rec = parse(show(root, base, file));
      records.push({ path: file, parentId: rec.parent.id, childIds: rec.children.map(c => c.id) });
    } catch { records.push({ path: file, unreadable: true }); }
  }
  let previous = null;
  if (recordRel && Object.hasOwn(files, recordRel)) {
    try { previous = parse(show(root, base, recordRel)); } catch { previous = { unreadable: true }; }
  }
  const sets = pathSets(root, base);
  const out = {
    base, files, kernel: sets.kernel, protected: sets.protected,
    policy: { ...(Object.hasOwn(policy, 'childSumTiers') ? { childSumTiers: policy.childSumTiers } : { sumTiers: policy.sumTiers }),
      floors: { kernel: policy.hardFloors.kernel ?? policy.hardFloors.protected, protected: policy.hardFloors.protected } },
    protectedNames, records, previous, recordPath: recordRel,
  };
  // Damaged facts of the base commit (a policy without its tier table, say) are a usage error, never a crash.
  const problem = decompose.factsProblem(out);
  if (problem) usage(`the facts of the base commit are damaged: ${problem}`);
  return out;
}

function readRecord(root, file, what = 'the record') {
  const g = pathSafe.realInside(root, file, { refuseHardlinks: true });
  if (!g.ok) usage(`${what} path is refused (${g.reason})`);
  if (!g.exists || g.type !== 'file') usage(`${what} is not a file`);
  const bytes = fs.readFileSync(g.real);
  if (bytes.length > MAX_RECORD) return { rel: g.rel, text: null, problem: `larger than ${MAX_RECORD} bytes` };
  const d = textSafe.decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse' });
  if (!d.ok) return { rel: g.rel, text: null, problem: `not clean UTF-8 text (${d.problems[0].code})` };
  return { rel: g.rel.split(path.sep).join('/'), text: d.text };
}

// ---------- facts about a child commit and the assembled head ----------

const SHA1 = /^[0-9a-f]{40}$/;
function commitOf(root, sha) {
  if (typeof sha !== 'string' || !SHA1.test(sha)) return null;
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`]);
  return r.ok ? r.out.toString('utf8').trim() : null;
}
function treeOf(root, commit) {
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${commit}^{tree}`]);
  return r.ok ? r.out.toString('utf8').trim() : null;
}
// true, false, or null when git cannot tell (null is never an ancestor).
function isAncestor(root, a, b) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['-c', 'core.hooksPath=disabled', '-C', root, 'merge-base', '--is-ancestor', a, b], { env: require('./repo-paths.cjs').closedGitEnv(env), windowsHide: true });
  return r.status === 0 ? true : r.status === 1 ? false : null;
}
// The changed paths from a to b; a rename or a copy names its old path in from.
function diffOf(root, a, b) {
  const r = git(root, ['diff', '--no-ext-diff', '--no-textconv', '--no-relative', '--name-status', '-z', '-M', a, b, '--']);
  if (!r.ok) usage('git cannot compare two commits of the evidence');
  const parts = r.out.toString('utf8').split('\0');
  const out = [];
  for (let i = 0; i < parts.length && parts[i];) {
    const status = parts[i++];
    if (/^[RC]/.test(status)) { out.push({ status: status[0], from: parts[i], path: parts[i + 1] }); i += 2; } else out.push({ status, path: parts[i++] });
  }
  return out;
}
// The kind and blob of each named path at a commit; an absent path has no entry.
function entriesOf(root, commit, paths) {
  const entries = {};
  if (!paths.length) return entries;
  const r = git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', commit, '--', ...paths]);
  if (!r.ok) usage('git cannot list the tree of a commit of the evidence');
  for (const row of r.out.toString('utf8').split('\0')) {
    const m = /^(\d{6}) \w+ ([0-9a-f]+)\t(.+)$/s.exec(row);
    if (m) entries[m[3]] = { kind: MODES[m[1]] || 'other', blob: m[2] };
  }
  return entries;
}

function resultTree(root, record, result) {
  const base = record.parent.base;
  const commit = commitOf(root, result.commit);
  const start = commitOf(root, result.start);
  const tree = { commit, tree: commit ? treeOf(root, commit) : null, start, startFromBase: false, commitFromStart: false, dependencyAncestors: {}, startChanges: [], changes: [], entries: {} };
  if (start) {
    tree.startFromBase = isAncestor(root, base, start) === true;
    tree.startChanges = flow.changedPaths(diffOf(root, base, start));
    for (const d of result.dependencies) { const c = commitOf(root, d.commit); tree.dependencyAncestors[d.commit] = c !== null && isAncestor(root, c, start) === true; }
  }
  if (start && commit) {
    tree.commitFromStart = isAncestor(root, start, commit) === true;
    tree.changes = diffOf(root, start, commit);
    tree.entries = entriesOf(root, commit, flow.changedPaths(tree.changes));
  }
  return tree;
}

function assemblyTree(root, record, assembly, results) {
  const head = commitOf(root, assembly.head);
  const tree = { head, tree: head ? treeOf(root, head) : null, headFromBase: false, merged: {}, changes: [], entries: {} };
  if (!head) return tree;
  tree.headFromBase = isAncestor(root, record.parent.base, head) === true;
  for (const m of assembly.merges) { const c = commitOf(root, m.commit); tree.merged[m.commit] = c !== null && isAncestor(root, c, head) === true; }
  tree.changes = diffOf(root, record.parent.base, head);
  const accepted = Object.values(results).flatMap(e => e.changed);
  tree.entries = entriesOf(root, head, [...new Set([...flow.changedPaths(tree.changes), ...accepted])]);
  return tree;
}

// ---------- commands ----------

// The positional arguments of each command after its name.
const COMMANDS = Object.freeze({
  validate: ['RECORD'], render: ['RECORD', 'CHILD'], ready: ['RECORD', 'CHILD'], start: ['RECORD', 'CHILD'],
  result: ['RECORD', 'CHILD', 'RESULT-FILE'], rerun: ['RECORD', 'CHILD'], accept: ['RECORD', 'CHILD', 'ACCEPT-FILE'], reject: ['RECORD', 'CHILD', 'ACCEPT-FILE'],
  integrate: ['RECORD'], assemble: ['RECORD', 'ASSEMBLY-FILE'], status: ['RECORD'],
});
// The usage of every command the tool has, one line each (row A3 of HOST-FIXES-2.0.3); --help prints it. The names and
// the options of these lines are checked against commandTable() below, which reads the tables the parsers use.
const PROPOSE_OPTIONS = Object.freeze(['--task-file', '--quota-request', '--choice-rank', '--root']);
const USAGE_LINES = Object.freeze([
  ['validate', 'validate RECORD [--base REF] [--root DIR]'],
  ['render', 'render RECORD CHILD [--base REF] [--root DIR]'],
  ['ready', 'ready RECORD CHILD [--base REF] [--root DIR]'],
  ['start', 'start RECORD CHILD [--base REF] [--root DIR]'],
  ['result', 'result RECORD CHILD RESULT-FILE [--base REF] [--root DIR]'],
  ['rerun', 'rerun RECORD CHILD [--base REF] [--root DIR]'],
  ['accept', 'accept RECORD CHILD ACCEPT-FILE [--run] [--base REF] [--root DIR]'],
  ['reject', 'reject RECORD CHILD ACCEPT-FILE [--run] [--base REF] [--root DIR]'],
  ['integrate', 'integrate RECORD [--base REF] [--root DIR]'],
  ['assemble', 'assemble RECORD ASSEMBLY-FILE [--base REF] [--root DIR]'],
  ['status', 'status RECORD [--base REF] [--root DIR]'],
  ['children plan', 'children plan RECORD [--base REF] [--root DIR]'],
  ['children start', 'children start RECORD [CHILD ...] --route CHILD=CLIENT:MODEL[:EFFORT] ... --worktree-root DIR --owner OWNER [--dry-run] [--base REF] [--root DIR]'],
  ['children status', 'children status RECORD [--once] [--poll SEC] [--runtime DIR] [--base REF] [--root DIR]'],
  ['children run', 'children run RECORD --assign advise|auto --worktree-root DIR --owner OWNER --quota-request QUOTA-FILE [--choice CHILD:ROLE=RANK ...] --root DIR'],
  ['propose', 'propose --task-file TASK --quota-request Q [--choice-rank N] --root DIR'],
  ['preview', 'preview RECORD --quota-request Q [--choice CHILD:ROLE=RANK ...] [--save] --root DIR'],
  ['approve', 'approve RECORD --expect HASH --owner OWNER --act PROTO-DEC-NNNN|DEC-NNNN --quota-request Q [--choice CHILD:ROLE=RANK ...] [--preview FILE] --root DIR'],
  ['budget raise', 'budget raise RECORD --attempts N --rounds N --total-attempts N --total-rounds N --approval FILE --root DIR'],
  ['migrate', 'migrate RECORD --expect HASH --approval FILE --root DIR'],
  ['close', 'close RECORD --reason TEXT --disposition abandoned|external-assembly --approval FILE --root DIR'],
  ['mode advise', 'mode advise --by NAME [--days N]'],
]);
const USAGE_TEXT = require('./lib/command-help.cjs').usageHeading(__filename) + '\n' +
  `usage: node .ai/bin/protocol-decompose.cjs COMMAND ...\n${USAGE_LINES.map(([, line]) => `  node .ai/bin/protocol-decompose.cjs ${line}\n`).join('')}` +
  '  node .ai/bin/protocol-decompose.cjs --help\nQUOTA-FILE is the absolute path of an assign-quota file, Q a plain name.\nThe whole way of a decomposition, its limits and its refusals: docs/ops/DECOMPOSE-PLANNER-GUIDE.md\n';
const TOP_COMMANDS = [...new Set(USAGE_LINES.map(([name]) => name.split(' ')[0]))];

function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(COMMANDS, command || '')) usage(`the command is one of ${TOP_COMMANDS.join(', ')} (--help prints the usage)`);
  const opts = { command, base: 'HEAD', root: '.', run: false, positional: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--base' || a === '--root') {
      if (i + 1 >= rest.length) usage(`${a} needs a value`);
      opts[a.slice(2)] = rest[++i];
    } else if (a === '--run') {
      if (command !== 'accept' && command !== 'reject') usage('--run goes with accept or reject');
      opts.run = true;
    } else if (a.startsWith('-')) usage(`unknown option ${a}`);
    else opts.positional.push(a);
  }
  if (opts.positional.length !== COMMANDS[command].length) usage(`${command} ${COMMANDS[command].join(' ')}`);
  return opts;
}

// ---------- the acceptance runner ----------

// The environment of every command the tool runs: a closed allow list, so no NODE_OPTIONS, NODE_PATH, GIT_ or other
// variable makes node or git load code beside the file of the command. The digest names the environment of the run.
const RUN_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LANG', 'TZ']);
const RUN_TIMEOUT = 10 * 60 * 1000;
function runEnvironment(env) {
  const kept = Object.entries(env).filter(([k, v]) => RUN_ENV.has(k.toUpperCase()) && typeof v === 'string').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const out = Object.fromEntries(kept);
  return { env: out, digest: decompose.sha256(`run-environment/1\n${decompose.canonical(out)}`) };
}

// A clean tree of one commit, checked out outside the repository and removed when the action ends.
function withCleanTree(root, commit, action) {
  const holder = fs.mkdtempSync(path.join(os.tmpdir(), 'decompose-run-'));
  const dir = path.join(holder, 'tree');
  try {
    if (!git(root, ['worktree', 'add', '--detach', '--quiet', dir, commit]).ok) usage('git cannot check out a clean tree of a commit of the evidence');
    const head = git(dir, ['rev-parse', 'HEAD']);
    const status = git(dir, ['status', '--porcelain', '--untracked-files=all']);
    return action(dir, head.ok && head.out.toString('utf8').trim() === commit && status.ok && status.out.length === 0);
  } finally {
    git(root, ['worktree', 'remove', '--force', dir]);
    fs.rmSync(holder, { recursive: true, force: true });
    git(root, ['worktree', 'prune']);
  }
}

// One command of the contract under the environment of the run: node runs the words after node, nothing else.
function runCommand(dir, command, env) {
  const r = spawnSync(process.execPath, command.split(' ').slice(1), { cwd: dir, env, stdio: 'ignore', windowsHide: true, timeout: RUN_TIMEOUT });
  if (Number.isInteger(r.status)) return r.status;
  return { value: null, reason: r.error && r.error.code === 'ETIMEDOUT' ? 'the command did not finish in time' : 'the command ended without an exit code' };
}

// The rerun of a submitted child by the tool: every command of the contract on a clean tree of the child commit, and
// every negative command on a clean tree of the start, where it must fail (TD-67, TD-81).
function runAcceptance(root, record, childId, resultEntry) {
  const child = record.children.find(c => c.id === childId);
  const { env, digest } = runEnvironment(process.env);
  const commands = [];
  let clean = true;
  withCleanTree(root, resultEntry.commit, (dir, ok) => {
    clean = clean && ok;
    for (const kind of ['positive', 'negative']) for (const x of child.acceptance[kind]) commands.push({ kind, command: x.command, at: 'commit', exit: runCommand(dir, x.command, env) });
  });
  withCleanTree(root, resultEntry.start, (dir, ok) => {
    clean = clean && ok;
    for (const x of child.acceptance.negative) commands.push({ kind: 'negative', command: x.command, at: 'start', exit: runCommand(dir, x.command, env) });
  });
  return { commit: resultEntry.commit, tree: resultEntry.tree, clean, commands, environment: digest };
}

// The evidence document of a command: guarded read, clean UTF-8 text, unique keys, its own form.
function readEvidence(root, file, kind) {
  const ev = readRecord(root, file, `the ${kind} document`);
  if (ev.text === null) return { refusals: [{ code: 'SCHEMA', where: kind, detail: ev.problem }] };
  const parsed = flow.parseText(ev.text);
  if (!parsed.ok) return parsed;
  const formed = flow.checkForm(parsed.doc, kind);
  return formed.ok ? { ok: true, doc: parsed.doc } : formed;
}

// The pulse of one record; a count that cannot be shown is unknown, never 0 (TD-79).
function pulse(record) {
  if (!record) return 'DECOMP parents=unknown children=unknown accepted=unknown assembled=unknown reason=refused\n';
  const accepted = record.children.filter(c => c.state === 'accepted' || c.state === 'integrated').length;
  const assembled = ['assembled', 'certified', 'landed', 'activated'].includes(record.parent.state) ? 1 : 0;
  return `DECOMP parents=1 children=${record.children.length} accepted=${accepted} assembled=${assembled}\n`;
}

// The rerun of the commands of a submitted child, written nowhere.
function rerun(root, record, opts, io) {
  const childId = opts.positional[1];
  const child = record.children.find(c => c.id === childId);
  if (!child) usage(`the record has no child ${childId}`);
  const last = flow.latestResult(record, childId);
  if (child.state !== 'submitted' || !last) return refuse([{ code: 'STATE', where: 'child', detail: `${childId} is ${child.state}; the commands of a submitted child are rerun` }], io.err);
  const run = runAcceptance(root, record, childId, last);
  io.out(`DECOMPOSE-RERUN ${JSON.stringify({ commit: run.commit, tree: run.tree, clean: run.clean, commands: run.commands })}\n`);
  io.out(`DECOMPOSE-RUN-ENVIRONMENT ${run.environment}\n`);
  return 0;
}

// Check the evidence of a moving command and the move it allows: { ok, moved, hash, childId } or { refusals }.
function checkMove(root, record, opts, doc = null) {
  const command = opts.command;
  const names = COMMANDS[command];
  const childId = names[1] === 'CHILD' ? opts.positional[1] : undefined;
  const file = names.length > 1 && names[names.length - 1].endsWith('-FILE') ? opts.positional[names.length - 1] : undefined;
  if (childId !== undefined && !record.children.some(c => c.id === childId)) usage(`the record has no child ${childId}`);
  let event = { type: command, child: childId };
  let hash = null;
  if (file !== undefined) {
    const kind = command === 'result' ? 'result' : command === 'assemble' ? 'assembly' : 'acceptance';
    const ev = doc ? { ok: true, doc } : readEvidence(root, file, kind);
    if (!ev.ok) return ev;
    let checked;
    if (command === 'result') checked = flow.checkResult(record, childId, ev.doc, resultTree(root, record, ev.doc));
    else if (command === 'assemble') {
      const { results, acceptances } = flow.acceptedOf(record);
      checked = flow.checkAssembly(record, results, acceptances, ev.doc, assemblyTree(root, record, ev.doc, results));
      event = { type: 'assemble' };
    } else {
      const last = flow.latestResult(record, childId);
      // With --run the tool reruns the commands itself; the document must record exactly what the tool saw (TD-81).
      const run = opts.run && last && flow.checkForm(ev.doc, 'acceptance').ok ? runAcceptance(root, record, childId, last) : null;
      checked = flow.checkAcceptance(record, childId, last, ev.doc, { reject: command === 'reject', run });
    }
    if (!checked.ok) return checked;
    event.entry = checked.entry;
    hash = checked.hash;
  }
  if (command === 'integrate') event = { type: 'integrate' };
  const moved = flow.nextState(record, event);
  return moved.ok ? { ok: true, moved: moved.record, hash, childId } : moved;
}

// Check the evidence of a moving command, move the record, check the next record whole, write it once.
function move(root, rec, f, record, opts, io) {
  const step = checkMove(root, record, opts);
  if (!step.ok) return refuse(step.refusals, io.err);
  const { hash, childId } = step, command = opts.command, moved = { record: step.moved };
  // The next record passes the whole check before it is written: no event leaves a record the validator refuses.
  const text = `${JSON.stringify(moved.record, null, 2)}\n`;
  const again = decompose.validateText(text, f);
  if (!again.ok) return refuse(again.refusals, io.err);
  const ledger = flow.checkLedger(moved.record, f.previous);
  if (!ledger.ok) return refuse(ledger.refusals, io.err);
  // One writer: a record that changed while this command ran is never overwritten (a second writer's move would be lost).
  const w = commitRecord(root, rec.rel, rec.text, moved.record, f);
  if (!w.ok) { io.err(`DECOMPOSE-WRITE-FAILED ${rec.rel}: ${w.reason || 'record validation refused'}; run it again\n`); return 1; }
  const subject = childId === undefined ? null : moved.record.children.find(c => c.id === childId);
  const where = subject
    ? `child=${subject.id} state=${subject.state} attempts=${subject.counters.attempts} rounds=${subject.counters.rounds}`
    : `parent=${moved.record.parent.id} state=${moved.record.parent.state}`;
  io.out(`DECOMPOSE-MOVED ${rec.rel} ${command} ${where}${hash ? ` hash=${hash}` : ''}\n`);
  return 0;
}

// A version 2 plan moves by the checks of the flow on its legacy view (the view inspectRuntime replays): the new legacy
// events are bound to the work hash, the next version 2 record is checked whole and written once by compare-and-swap.
// The assembly names its parties from trusted sources only: the integrator is a family of the lineage of the intake
// (the operator integrates on the approved branch), the certifier families are the reader families the engine chose for
// the children, and the planner family is the one of the planner run of propose.
function moveRuntime(root, rec, f, runtime, opts, io) {
  const planner = require('./lib/decompose-planner.cjs');
  const view = planner.legacyView(runtime);
  let doc = null;
  if (opts.command === 'assemble') {
    const ev = readEvidence(root, opts.positional[1], 'assembly');
    if (!ev.ok) return refuse(ev.refusals, io.err);
    doc = ev.doc;
    const parties = require('./lib/decompose-services.cjs').create(root, { file: rec.rel, baseFacts: (r, ref, rel) => facts(r, ref, rel) }).assemblyFacts(runtime);
    if (!parties.ok) return refuse(parties.refusals, io.err);
    if (!parties.lineage.includes(doc.integrator.family)) return refuse([{ code: 'CERT_FAMILY', where: 'assembly.integrator.family', detail: 'the integrator is not a family of the lineage of the intake' }], io.err);
    if (doc.planner.family !== parties.planner) return refuse([{ code: 'CERT_FAMILY', where: 'assembly.planner.family', detail: 'is not the family of the planner run' }], io.err);
    view.assembly.integrator.family = doc.integrator.family;
    const readers = view.children.map(c => c.reviewer.family);
    if (readers.every(x => typeof x === 'string')) view.parent.certifierFamilies = [...new Set(readers)];
  }
  const step = checkMove(root, view, opts, doc);
  if (!step.ok) return refuse(step.refusals, io.err);
  const moved = step.moved;
  if (moved.revision !== runtime.revision) return refuse([{ code: 'STATE', where: 'record', detail: 'a flow move cannot change the revision of a version 2 plan' }], io.err);
  const next = JSON.parse(JSON.stringify(runtime));
  next.children = moved.children;
  Object.assign(next.parent, { state: moved.parent.state, counters: moved.parent.counters, certifierFamilies: moved.parent.certifierFamilies });
  next.assembly.integrator = moved.assembly.integrator;
  next.ledger.push(...moved.ledger.slice(view.ledger.length).map(e => ({ ...e, contract: runtime.control.workHash })));
  const checked = planner.validateRuntime(next, f, plannerIO.originOf(root, rec.rel, next));
  if (!checked.ok) return refuse(checked.refusals, io.err);
  const w = plannerIO.compareAndSwap(root, rec.rel, plannerIO.rawHash(Buffer.from(rec.text, 'utf8')), current =>
    (planner.canonical(current) === planner.canonical(runtime) ? { ok: true, value: next } : { ok: false, refusals: [{ code: 'DPF_WRITE_CONFLICT', where: 'record', detail: 'the record changed while the command ran' }] }));
  if (!w.ok) return refuse(w.refusals, io.err);
  const subject = step.childId === undefined ? null : next.children.find(c => c.id === step.childId);
  const where = subject ? `child=${subject.id} state=${subject.state} attempts=${subject.counters.attempts} rounds=${subject.counters.rounds}`
    : `parent=${next.parent.id} state=${next.parent.state}`;
  io.out(`DECOMPOSE-MOVED ${rec.rel} ${opts.command} ${where}${step.hash ? ` hash=${step.hash}` : ''}\n`);
  return 0;
}

function refuse(refusals, err) {
  for (const r of refusals) err(`DECOMPOSE-REFUSED ${r.code} ${r.where}: ${r.detail}\n`);
  return 1;
}

const errName = e => (e && typeof e.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code : 'failed');

// The files of one render are written as a pair: both or neither (TD-43). Each file is first staged next to its target
// through the guarded atomic writer, then the staged files are renamed onto their targets; when a later rename fails,
// every target already renamed gets its earlier bytes back (or is removed when it did not exist) and the staged files go.
function writePair(root, files) {
  const staged = [];
  const drop = () => { for (const s of staged) if (!s.done) { try { fs.unlinkSync(s.temp); } catch { /* already gone */ } } };
  for (const [rel, text] of files) {
    let dir = root;
    for (const seg of path.posix.dirname(rel).split('/')) {
      dir = path.join(dir, seg);
      const made = pathSafe.mkdirGuarded(root, dir);
      if (!made.ok) { drop(); return `${path.posix.dirname(rel)}: ${made.reason}`; }
    }
    const g = pathSafe.realInside(root, rel, { refuseHardlinks: true });
    if (!g.ok) { drop(); return `${rel}: ${g.reason}`; }
    const before = g.exists && g.type === 'file' ? fs.readFileSync(g.real) : null;
    const tempRel = `${rel}.render-${process.pid}.tmp`;
    const w = pathSafe.writeAtomicGuarded(path.join(root, ...tempRel.split('/')), Buffer.from(text, 'utf8'), { root });
    if (!w.ok) { drop(); return `${rel}: ${w.reason}`; }
    staged.push({ rel, target: path.join(root, ...rel.split('/')), temp: path.join(root, ...tempRel.split('/')), before, done: false });
  }
  for (const s of staged) {
    try { fs.renameSync(s.temp, s.target); s.done = true; } catch (e) {
      let undone = true;
      for (const back of staged.filter(x => x.done)) {
        if (back.before === null) { try { fs.unlinkSync(back.target); } catch { undone = false; } } else if (!pathSafe.writeAtomicGuarded(back.target, back.before, { root }).ok) undone = false;
      }
      drop();
      return `${s.rel}: ${errName(e)}; ${undone ? 'no file of the pair was changed' : `${staged[0].rel} could not be given back its earlier bytes`}`;
    }
  }
  return null;
}

// ---------- the children of a record: plan, start, status ----------

const CHILDREN_USAGE = 'children plan RECORD | children start RECORD [CHILD ...] --route CHILD=CLIENT:MODEL[:EFFORT] --worktree-root DIR --owner OWNER [--dry-run] | children status RECORD [--once] [--poll SEC] [--runtime DIR] | children run RECORD --assign advise|auto --worktree-root DIR --owner OWNER --quota-request QUOTA-FILE [--choice CHILD:ROLE=RANK ...]';
const CHILD_OPTIONS = Object.freeze({
  plan: [],
  start: ['--route', '--worktree-root', '--owner', '--dry-run'],
  status: ['--once', '--poll', '--runtime'],
});

function parseChildren(argv) {
  const [action, ...rest] = argv;
  if (!Object.hasOwn(CHILD_OPTIONS, action || '')) usage(`children takes one of ${Object.keys(CHILD_OPTIONS).join(', ')}, run`);
  const opts = { command: `children ${action}`, action, base: 'HEAD', root: '.', positional: [], routes: {}, worktreeRoot: null, owner: null, dryRun: false, once: false, pollMs: 60000, runtime: null };
  const value = (a, i) => { if (i + 1 >= rest.length) usage(`${a} needs a value`); return rest[i + 1]; };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith('-') && a !== '--base' && a !== '--root' && !CHILD_OPTIONS[action].includes(a)) usage(`children ${action} takes no option ${a}`);
    if (a === '--base' || a === '--root') opts[a.slice(2)] = value(a, i++);
    else if (a === '--route') {
      const m = /^([a-z0-9][a-z0-9-]{2,47})=(.+)$/.exec(value(a, i++));
      if (!m) usage('--route takes CHILD=CLIENT:MODEL[:EFFORT]');
      if (Object.hasOwn(opts.routes, m[1])) usage(`--route names ${m[1]} twice`);
      opts.routes[m[1]] = m[2];
    } else if (a === '--worktree-root') opts.worktreeRoot = path.resolve(value(a, i++));
    else if (a === '--owner') opts.owner = value(a, i++);
    else if (a === '--runtime') opts.runtime = path.resolve(value(a, i++));
    else if (a === '--poll') {
      const n = Number(value(a, i++));
      if (!Number.isInteger(n) || n < 1 || n > 3600) usage('--poll takes whole seconds from 1 to 3600');
      opts.pollMs = n * 1000;
    } else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--once') opts.once = true;
    else opts.positional.push(a);
  }
  if (!opts.positional.length || (action !== 'start' && opts.positional.length !== 1)) usage(`children ${action} RECORD${action === 'start' ? ' [CHILD ...]' : ''}`);
  if (action === 'start') {
    if (!opts.worktreeRoot) usage('children start needs --worktree-root DIR');
    if (!opts.owner) usage('children start needs --owner OWNER');
    const ids = opts.positional.slice(1);
    if (new Set(ids).size !== ids.length) usage('children start names a child twice');
    opts.children = ids.length ? ids : null;
  }
  return opts;
}

// The seams of the line the children command uses. The classifier, the rubric, the advice and the role rules belong to the
// tree of this tool; the record and its worktrees to the repository the command works on. A seam that is not installed
// gives an unknown value with its reason, never a default class or route. Each module is loaded by a literal relative
// path, so the runtime closure of the product proves that a shipped command carries every module it loads.
const TOOL_ROOT = path.resolve(__dirname, '..', '..');
function lineSeams(root) {
  let policy = null;
  const loadPolicy = () => policy || (policy = require('../../tools/assign/selection-policy.cjs').loadPolicy().obj);
  let authorRule;
  try {
    const roles = require('../../tools/assign/role-rules.cjs');
    const doc = roles.load(TOOL_ROOT);
    if (!doc) throw new Error('role-rules-missing');
    authorRule = route => roles.childAuthor(doc, route);
  } catch (e) {
    const reason = e.message === 'role-rules-missing' ? 'role-rules-missing' : 'role-rules-invalid';
    authorRule = () => ({ state: reason, strength: 'unavailable' });
  }
  return {
    reason: e => (e && typeof e.code === 'string' && /^[A-Za-z0-9_-]{1,40}$/.test(e.code) ? e.code : e && typeof e.message === 'string' && /^[a-z0-9-]{1,60}$/.test(e.message) ? e.message : 'failed'),
    rubricTier: scores => {
      const t = loadPolicy().taskPolicy;
      return `T${Math.max(decompose.childScore(scores, t), scores.protectedPaths > 0 ? t.hardFloors.protected : 1)}`;
    },
    classify: input => require('../../tools/assign/task-classifier.cjs').classifyTask({ ...input, manifestCtx: { manifest: new Set(loadPolicy().manifestOwned.map(p => p.toLowerCase())) } }),
    advise: (text, base) => {
      // The advice of the selection layer for the facts of the child; with the assignment mode off there is none. The
      // frame sees the child as a fresh worktree at the base sees it: no change yet, the scope from its launch task. The
      // advice is the model top of a launch of that class and the live routes of each model; it never chooses a route.
      const mode = require('../../tools/assign/host-mode.cjs').read(undefined, Date.now(), { worktree: root });
      if (mode.mode === 'off') return { value: null, reason: 'the assignment mode of the host is off' };
      const fresh = { head: base, base, paths: [], special: false, changes: [], lines: 0 };
      const out = require('../../tools/assign/launch-intake.cjs').capture({ role: 'author', worktree: root, text, say: () => {} }, { repository: fresh });
      const a = out && out.selectionShadow && out.selectionShadow.advice;
      return a && a.models ? { models: a.models.ranked, status: a.status, reason: a.models.reason, unknown: a.unknown } : { value: null, reason: 'the selection layer gave no advice' };
    },
    authorRule,
    join: (dir, name) => path.join(dir, name),
    isWorktree: dir => fs.existsSync(path.join(dir, '.git')),
    launch: options => require('./lib/decompose-supervisor.cjs').launchAuthor(options),
    runtimeDir: () => require('./ops-tools/lib/config.cjs').load({ root, env: process.env }).runtimeDir,
    terminalOf: (runtimeDir, seat) => {
      try {
        const bytes = fs.readFileSync(path.join(runtimeDir, `${seat}.terminal.json`));
        return bytes.length > 4 * 1024 * 1024 ? false : JSON.parse(bytes.toString('utf8'));
      } catch (e) { return e && e.code === 'ENOENT' ? undefined : false; }
    },
    sleep: ms => new Promise(resolve => { setTimeout(resolve, ms); }),
  };
}

// Write the next record once: it passes the whole check and its ledger first, and a record that changed since the
// command read it is never overwritten (one writer).
function commitRecord(root, rel, expected, next, f) {
  const { withJournalLock } = require('./accounting/lib/journal-lock.cjs');
  // A held append lock is a named write refusal, never an internal error: the command reports it and is run again.
  try { return withJournalLock(path.dirname(path.join(root, ...rel.split('/'))), () => commitRecordLocked(root, rel, expected, next, f)); }
  catch (e) { if (e && e.code === 'JOURNAL-BUSY') return { ok: false, reason: 'another writer holds the append lock of the record' }; throw e; }
}
function commitRecordLocked(root, rel, expected, next, f) {
  const text = `${JSON.stringify(next, null, 2)}\n`;
  const again = decompose.validateText(text, f);
  if (!again.ok) return { ok: false, refusals: again.refusals };
  const ledger = flow.checkLedger(next, f.previous);
  if (!ledger.ok) return { ok: false, refusals: ledger.refusals };
  if (readRecord(root, rel).text !== expected) return { ok: false, reason: 'the record changed while the command ran' };
  const w = pathSafe.writeAtomicGuarded(path.join(root, ...rel.split('/')), Buffer.from(text, 'utf8'), { root });
  return w.ok ? { ok: true, text } : { ok: false, reason: w.reason };
}

// The seat of the running attempt of a child: the last start entry of the current contract.
function runningStart(record, childId) {
  const starts = (record.ledger || []).filter(e => e.type === 'start' && e.child === childId && e.contract === record.parent.contractHash);
  return starts.length ? starts[starts.length - 1] : null;
}

function childrenPlan(rec, f, record, io, seams) {
  const running = record.children.filter(c => c.state === 'running').length;
  io.out(`DECOMP-PLAN-PARENT ${record.parent.id} revision=${record.revision} children=${record.children.length} running=${running} limit=${decompose.MAX_RUNNING} record=${rec.rel}\n`);
  for (const c of record.children) io.out(`DECOMP-PLAN ${JSON.stringify(launch.planChild(record, c.id, f, seams))}\n`);
  return 0;
}

async function childrenStart(root, rec, f, record, opts, io, seams) {
  const installRefusal = require('./lib/install-route.cjs').launchCheck();
  if (installRefusal) { io.err(`${installRefusal}\n`); return 2; }
  for (const id of opts.children || []) if (!record.children.some(c => c.id === id)) usage(`the record has no child ${id}`);
  for (const id of Object.keys(opts.routes)) if (!record.children.some(c => c.id === id)) usage(`--route names ${id}, which is not a child of the record`);
  const plan = launch.startPlan(record, opts, f, seams);
  let code = plan.refusals.length ? 1 : 0;
  for (const r of plan.refusals) io.err(`DECOMP-LAUNCH-REFUSED ${r.child} ${r.code}: ${r.detail}\n`);
  let current = record; let text = rec.text;
  for (const s of plan.starts) {
    const refused = (codeName, detail) => { io.err(`DECOMP-LAUNCH-REFUSED ${s.child} ${codeName}: ${detail}\n`); code = 1; };
    // The start is checked before the seat exists: a start the ledger refuses (a spent budget, a stop) launches nothing.
    const moved = flow.nextState(current, { type: 'start', child: s.child, launch: { seat: s.seat, route: s.route } });
    if (!moved.ok) { for (const x of moved.refusals) refused(x.code, `${x.where}: ${x.detail}`); continue; }
    const task = launch.launchTask(current, s.child, f);
    if (!task.ok) { for (const x of task.refusals) refused(x.code, `${x.where}: ${x.detail}`); continue; }
    let holder = null; let taskFile;
    if (opts.dryRun) {
      holder = fs.mkdtempSync(path.join(os.tmpdir(), 'decompose-launch-'));
      taskFile = path.join(holder, `${s.child}.launch.md`);
      fs.writeFileSync(taskFile, task.text, 'utf8');
    } else {
      const problem = writePair(root, [[task.path, task.text]]);
      if (problem) { refused('LAUNCH_REFUSED', `the launch task cannot be written (${problem})`); continue; }
      taskFile = path.join(root, ...task.path.split('/'));
    }
    let out;
    try {
      out = await seams.launch({ root, name: s.seat, worktree: s.worktree, taskFile, stream: s.seat, client: s.routeParts.client,
        model: s.routeParts.model, effort: s.routeParts.effort || undefined, owner: opts.owner, selectionBase: current.parent.base, dryRun: opts.dryRun,
        decomposition: { recordRoot: root, record: rec.rel, base: f.base, child: s.child, route: s.route, contract: current.parent.contractHash, revision: current.revision } });
    } catch (e) { out = { ok: false, lines: [`the launch entry stopped on an internal error (${errName(e)})`] }; } finally { if (holder) fs.rmSync(holder, { recursive: true, force: true }); }
    const lines = Array.isArray(out && out.lines) ? out.lines : [];
    for (const line of lines) io.out(`DECOMP-LAUNCH ${s.child} ${line}\n`);
    let durable = false;
    if (!opts.dryRun) {
      const again = readRecord(root, rec.rel);
      if (again.text !== text) {
        const checked = again.text === null ? { ok: false } : decompose.validateText(again.text, f);
        if (!checked.ok) { refused('LAUNCH_REFUSED', 'the record changed to an invalid state'); return 1; }
        const changed = JSON.parse(again.text);
        if (!flow.checkLedger(changed, f.previous).ok) { refused('LAUNCH_REFUSED', 'the record ledger changed to an invalid state'); return 1; }
        current = changed; text = again.text;
        // Only a start that carries the identity this launch returned is its own: a start without one never matches.
        const launchId = out?.decomposition?.launchId;
        const started = typeof launchId === 'string' ? (current.ledger || []).find(e => e.type === 'start' && e.launchId === launchId && e.child === s.child) : undefined;
        durable = Boolean(started);
        if (!durable) { refused('LAUNCH_REFUSED', 'the record changed without this launch identity; no earlier state was written over it'); return 1; }
        const returned = started && current.ledger.find(e => e.type === 'launch-preclient-refused' && e.launchId === started.launchId);
        if (returned) {
          io.out(`DECOMP-PRECLIENT-REFUSED ${s.child} launchId=${returned.launchId} code=${returned.refusalCode} receiptDigest=${returned.receiptDigest} state=ready\n`);
          refused('LAUNCH_REFUSED', 'supervisor refused before the client; the attempt was returned once');
          continue;
        }
      }
    }
    if (!out || !out.ok) {
      const why = lines.filter(l => /REFUSED|SEAT CAP|_BLOCKED/.test(l)).pop() || lines[lines.length - 1] || 'the launch entry started nothing';
      refused('LAUNCH_REFUSED', `${why}${opts.dryRun ? '' : `; launch task retained at ${task.path}`}`);
      continue;
    }
    if (opts.dryRun) { io.out(`DECOMP-LAUNCH-DRY-RUN ${s.child} seat=${s.seat} route=${s.route} worktree=${s.worktree}\n`); continue; }
    const w = durable ? { ok: true, text } : commitRecord(root, rec.rel, text, moved.record, f);
    if (!w.ok) {
      io.err(`DECOMPOSE-WRITE-FAILED ${rec.rel}: the seat ${s.seat} runs and its start is not recorded (${w.reason || w.refusals.map(x => x.code).join(' ')}); record it with: start ${rec.rel} ${s.child}\n`);
      return 1;
    }
    if (!durable) current = moved.record;
    text = w.text;
    const started = current.children.find(c => c.id === s.child);
    io.out(`DECOMP-STARTED ${s.child} seat=${s.seat} route=${s.route} attempt=${started.counters.attempts} parent=${current.parent.id}\n`);
  }
  return code;
}

async function childrenStatus(root, rec, f, record, opts, io, seams) {
  const runtimeDir = opts.runtime || seams.runtimeDir();
  let current = record; let text = rec.text;
  for (;;) {
    let live = 0;
    for (const c of current.children) {
      let line = `DECOMP-CHILD ${c.id} state=${c.state} attempts=${c.counters.attempts} rounds=${c.counters.rounds}`;
      const start = c.state === 'running' ? runningStart(current, c.id) : null;
      if (c.state === 'running' && (!start || !start.seat)) line += ' seat=none (started without the launch entry; its end is not observed)';
      else if (start) {
        const end = launch.seatEnd(start.seat, seams.terminalOf(runtimeDir, start.seat));
        line += ` seat=${start.seat} seat-state=${end.state}`;
        if (end.state === 'running') live++;
        if (end.state === 'marker') line += ' next=the operator submits its result';
        if (end.state === 'unknown') line += ` (${end.detail})`;
        if (end.state === 'lost') {
          const moved = flow.nextState(current, { type: 'lost', child: c.id, seat: start.seat, cause: 'SEAT_NO_MARKER' });
          const w = moved.ok ? commitRecord(root, rec.rel, text, moved.record, f) : { ok: false, refusals: moved.refusals };
          if (!w.ok) { io.err(`DECOMPOSE-WRITE-FAILED ${rec.rel}: the lost seat ${start.seat} is not recorded (${w.reason || w.refusals.map(x => x.code).join(' ')})\n`); return 1; }
          current = moved.record; text = w.text;
          line = `DECOMP-CHILD ${c.id} state=rejected seat=${start.seat} seat-state=lost cause=SEAT_NO_MARKER (${end.detail})`;
        }
      }
      io.out(`${line}\n`);
    }
    io.out(pulse(current));
    if (!live || opts.once) return 0;
    await seams.sleep(opts.pollMs);
    // Other commands move the record while seats run (a result, an acceptance): read it again and check it whole.
    const again = readRecord(root, rec.rel);
    const checked = again.text === null ? { ok: false, refusals: [{ code: 'SCHEMA', where: 'record', detail: again.problem }] } : decompose.validateText(again.text, f);
    if (!checked.ok) return refuse(checked.refusals, io.err);
    current = JSON.parse(again.text); text = again.text;
    const ledger = flow.checkLedger(current, f.previous);
    if (!ledger.ok) return refuse(ledger.refusals, io.err);
  }
}

async function childrenMain(argv, io, seams) {
  try {
    if (argv[0] === 'start') {
      const installRefusal = require('./lib/install-route.cjs').launchCheck();
      if (installRefusal) { io.err(`${installRefusal}\n`); return 2; }
    }
    const opts = parseChildren(argv);
    const root = path.resolve(opts.root);
    const rec = readRecord(root, opts.positional[0]);
    const f = facts(root, opts.base, rec.rel);
    if (rec.text === null) return refuse([{ code: 'SCHEMA', where: 'record', detail: rec.problem }], io.err);
    // Depth 1 and at most 8 children are checks of the record: a record that fails them starts nothing (TD-14, TD-15).
    const result = decompose.validateText(rec.text, f);
    if (!result.ok) return refuse(result.refusals, io.err);
    const record = JSON.parse(rec.text);
    const ledger = flow.checkLedger(record, f.previous);
    if (!ledger.ok) return refuse(ledger.refusals, io.err);
    const s = seams || lineSeams(root);
    if (opts.action === 'plan') return childrenPlan(rec, f, record, io, s);
    if (opts.action === 'start') return await childrenStart(root, rec, f, record, opts, io, s);
    return await childrenStatus(root, rec, f, record, opts, io, s);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`DECOMPOSE-USAGE ${e.message}\n`);
      io.err(`usage: protocol-decompose.cjs ${CHILDREN_USAGE} [--base REF] [--root DIR]\n`);
      return 2;
    }
    io.err(`DECOMPOSE-USAGE the command stopped on an internal error (${internalName(e)})\n`);
    return 2;
  }
}

// One argument of a printed command, ready to paste into bash, PowerShell or cmd: as is when it holds only plain path
// characters, in double quotes when it holds a space, a backslash (bash drops a bare one) or another separator, and the
// placeholder when it holds a character that one of these shells expands inside double quotes, two backslashes in a row
// (bash keeps one of them inside double quotes) or a character outside printable ASCII (a console code page of cmd or
// PowerShell can change it); the operator then types the value. A trailing backslash is doubled, so neither bash nor the
// Windows argument rules read it as an escaped closing quote.
function shellArg(value, placeholder) {
  if (/^[A-Za-z0-9._/:@+,=-]+$/.test(value)) return value;
  if (/["$`%!\r\n]|\\\\|[^\x20-\x7e]/.test(value)) return placeholder;
  return `"${value.replace(/\\$/, '\\\\')}"`;
}

// preview, approve, budget raise and close with the production trusted services (.ai/bin/lib/decompose-services.cjs):
// facts of the base commit, the selection of every role from the shared selection layer, the owner act check. The
// options of the services are taken out of the argv first; the planner I/O reads the rest with its closed grammar.
// The lists of the advice and the operator choices go to stderr, so the preview on stdout stays one canonical JSON line.
function wiredPlanner(argv, io, selection) {
  const services = require('./lib/decompose-services.cjs');
  // The preview file (row A5): preview --save also writes the bytes of stdout beside the record; approve --preview FILE
  // checks that file against --expect before anything else runs. Both are taken out before the services read the argv.
  const own = previewFileArgs(argv);
  if (own.problem) { io.err(`DECOMPOSE-USAGE ${own.problem}\n`); return 2; }
  const split = services.splitArgs(own.argv);
  if (split.problem) { io.err(`DECOMPOSE-USAGE ${split.problem}
`); return 2; }
  const rest = split.argv, at = rest.indexOf('--root');
  const file = rest[argv[0] === 'budget' ? 2 : 1];
  if (at === -1 || !rest[at + 1] || !file || file.startsWith('--')) return plannerIO.main(rest, io, null);
  const root = path.resolve(rest[at + 1]);
  // The time the preview is prepared at: a saved preview records it, approve --preview rebuilds at it.
  let previewAt = own.save ? Date.now() : null;
  if (own.previewFile !== null) {
    const expect = rest[rest.indexOf('--expect') + 1];
    const checked = previewFileCheck(root, own.previewFile, expect, Date.now());
    if (!checked.ok) return refuse(checked.refusals, io.err);
    previewAt = checked.at;
  }
  const svc = services.create(root, { file, quotaRequest: split.quotaRequest, choices: split.choices, selection,
    baseFacts: (r, ref, rel) => facts(r, ref, rel), ...(previewAt === null ? {} : { previewAt }) });
  let shown = '';
  const code = plannerIO.main(rest, { out: s => { shown += s; io.out(s); }, err: io.err }, svc);
  for (const line of svc.report()) io.err(`${line}
`);
  if (code === 0 && argv[0] === 'preview') {
    const hash = (() => { try { return JSON.parse(shown).preview.hash; } catch { return null; } })();
    if (hash) {
      const choices = Object.entries(split.choices).map(([k, v]) => ` --choice ${k}=${v}`).join('');
      io.err(`DECOMPOSE-PREVIEW hash=${hash}
`);
      let saved = '';
      if (own.save) {
        const written = savePreview(root, file, hash, shown, previewAt);
        if (!written.ok) { io.err(`DECOMPOSE-WRITE-FAILED the preview file: ${written.reason}\n`); return 1; }
        io.err(`DECOMPOSE-PREVIEW-FILE ${written.rel}\n`);
        saved = ` --preview ${shellArg(written.rel, 'PREVIEW-FILE')}`;
      }
      io.err(`DECOMPOSE-APPROVE-COMMAND node .ai/bin/protocol-decompose.cjs approve ${shellArg(file, 'RECORD')} --expect ${hash} --owner OWNER --act OWNER-ACT --quota-request ${split.quotaRequest}${choices}${saved} --root ${shellArg(rest[at + 1], 'ROOT')}
`);
    }
  }
  return code;
}

// --save goes with preview and --preview FILE with approve, each once.
function previewFileArgs(argv) {
  const out = [];
  let save = false, previewFile = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--save') {
      if (argv[0] !== 'preview' || save) return { problem: '--save goes with preview, once' };
      save = true;
    } else if (argv[i] === '--preview') {
      const value = argv[++i];
      if (argv[0] !== 'approve' || previewFile !== null || value === undefined || value.startsWith('--')) return { problem: '--preview FILE goes with approve, once' };
      previewFile = value;
    } else out.push(argv[i]);
  }
  return { argv: out, save, previewFile };
}

// The preview file: inside the folder of the artifacts of the record, named by the preview hash, byte-equal to stdout;
// beside it the time the preview was prepared at (its descriptors and its hash bind that time).
const timeRel = previewRel => previewRel.replace(/\.json$/, '.time.json');
function savePreview(root, file, hash, bytes, at) {
  const g = pathSafe.realInside(root, file, { refuseHardlinks: true });
  if (!g.ok) return { ok: false, reason: g.reason };
  const rel = `${g.rel.split(path.sep).join('/')}.artifacts/preview-${hash}.json`;
  const made = pathSafe.mkdirGuarded(root, path.join(root, ...path.posix.dirname(rel).split('/')));
  if (!made.ok) return { ok: false, reason: made.reason };
  const time = `${JSON.stringify({ schema: 'decompose-preview-time/1', previewHash: hash, at })}\n`;
  for (const [target, text] of [[timeRel(rel), time], [rel, bytes]]) {
    const w = pathSafe.writeAtomicGuarded(path.join(root, ...target.split('/')), Buffer.from(text, 'utf8'), { root });
    if (!w.ok) return { ok: false, reason: w.reason };
  }
  return { ok: true, rel };
}

// The preview file the owner read: clean exact JSON as preview printed it, whose preview hashes to its own hash and
// names the hash given with --expect, with the time it was prepared at, not older than the life of its descriptors.
// approve then builds the preview again at that time and compares it with the hash: another time is another hash.
function previewFileCheck(root, rel, expect, now) {
  const stale = detail => ({ ok: false, refusals: [{ code: 'DPF_APPROVAL_STALE', where: 'approve.preview', detail }] });
  const got = pathSafe.readFileGuarded(root, rel, { maxBytes: MAX_RECORD });
  if (!got.ok) return stale('the preview file cannot be read inside the root');
  const planner = require('./lib/decompose-planner.cjs');
  const parsed = planner.readAnswer(got.bytes);
  const preview = parsed.ok && parsed.value && typeof parsed.value === 'object' ? parsed.value.preview : null;
  if (!preview || typeof preview.hash !== 'string') return stale('the preview file is not the output of preview');
  if (!got.bytes.equals(Buffer.from(`${planner.canonical(parsed.value)}\n`, 'utf8'))) return stale('the preview file is not byte-equal to the output of preview');
  const { hash, ...body } = preview;
  if (planner.hash(body) !== hash) return stale('the preview in the file does not hash to its own hash');
  if (hash !== expect) return stale('the preview file names another hash than --expect');
  const timeFile = pathSafe.readFileGuarded(root, timeRel(rel), { maxBytes: 4096 });
  const time = timeFile.ok ? planner.readAnswer(timeFile.bytes) : { ok: false };
  const t = time.ok ? time.value : null;
  if (!t || Object.keys(t).length !== 3 || t.schema !== 'decompose-preview-time/1' || t.previewHash !== hash || !Number.isSafeInteger(t.at))
    return stale('the time of the preview is not beside its file (preview --save writes both)');
  const { TTL_MS } = require('./lib/decompose-services.cjs');
  if (t.at > now || now - t.at >= TTL_MS) return stale(`the preview is older than ${TTL_MS / 60000} minutes and its descriptors expired; run preview --save again`);
  return { ok: true, at: t.at };
}

// propose with the production services: the planner seat from the advice of the selection layer, planner-run/1.
function wiredPropose(argv, io, selection) {
  const opts = {};
  const bad = () => { io.err('DECOMPOSE-USAGE propose --task-file TASK --quota-request Q [--choice-rank N] --root DIR\n'); return 2; };
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i], v = argv[i + 1];
    if (!PROPOSE_OPTIONS.includes(k) || Object.hasOwn(opts, k) || v === undefined || v.startsWith('--')) return bad();
    opts[k] = v;
  }
  if (!opts['--task-file'] || !opts['--quota-request'] || !opts['--root'] || !/^[A-Za-z0-9._/-]{1,240}$/.test(opts['--task-file']) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(opts['--quota-request']) || (opts['--choice-rank'] !== undefined && !/^[1-9]$/.test(opts['--choice-rank']))) return bad();
  try {
    const root = path.resolve(opts['--root']);
    const svc = require('./lib/decompose-services.cjs').create(root, { quotaRequest: opts['--quota-request'], selection, baseFacts: (r, ref, rel) => facts(r, ref, rel) });
    const out = svc.propose(opts['--task-file'], opts['--choice-rank'] ? Number(opts['--choice-rank']) : null);
    for (const line of svc.report()) io.err(`${line}\n`);
    if (!out.ok) return refuse(out.refusals, io.err);
    const run = out.value, a = run.plannerAssignment;
    // An operator-named planner never counts for N_DPF; an engine-named one counts only when the whole chain is assembled.
    io.out(`DECOMPOSE-PROPOSE parent=${run.parentId} run=${run.id} status=${run.status} planner=${a.client}:${a.model}:${a.effort} family=${a.family} rank=${a.rank} named=${a.named} resumed=${out.resumed ? 'yes' : 'no'} ndpf=${a.named === 'engine' ? 'pending' : 'excluded-operator-named'}\n`);
    io.err(`DECOMPOSE-PLANNER-LAUNCH node .ai/bin/ops-tools/author-launch.cjs ${run.parentId}-planner WORKTREE ${opts['--task-file']} ${run.parentId} ${a.client} ${a.model} --effort ${a.effort} --owner OWNER --quota-request QUOTA-FILE --no-wait\n`);
    return 0;
  } catch (e) {
    io.err(`DECOMPOSE-USAGE ${e instanceof UsageError ? e.message : `the command stopped on an internal error (${internalName(e)})`}\n`);
    return 2;
  }
}

// children run with the production controller services (.ai/bin/lib/decompose-services.cjs controller): the operator
// choices are taken out of the argv; the controller I/O reads the rest with its closed grammar.
function wiredRun(argv, io, selection) {
  const services = require('./lib/decompose-services.cjs');
  const rest = [], choices = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] !== '--choice') { rest.push(argv[i]); continue; }
    const m = services.CHOICE.exec(argv[++i] || '');
    if (!m || Object.hasOwn(choices, `${m[1]}:${m[2]}`)) { io.err('DECOMPOSE-USAGE --choice takes CHILD:ROLE=RANK once per role\n'); return 2; }
    choices[`${m[1]}:${m[2]}`] = Number(m[3]);
  }
  const value = k => { const at = rest.indexOf(k); return at > 1 && rest[at + 1] && !rest[at + 1].startsWith('--') ? rest[at + 1] : null; };
  const root = value('--root'), file = rest[1];
  if (!root || !file || file.startsWith('--')) return plannerIO.controllerMain(rest, io, null);
  if (value('--assign') === 'auto' && Object.keys(choices).length) { io.err('DECOMPOSE-REFUSED DPF_ASSIGN_OVERRIDE controller: assign mode takes the engine rank; an operator choice is an override\n'); return 1; }
  const svc = services.create(path.resolve(root), { file, quotaRequest: value('--quota-request'), choices, selection,
    baseFacts: (r, ref, rel) => facts(r, ref, rel) }).controller({ owner: value('--owner') });
  const code = plannerIO.controllerMain(rest, io, svc);
  for (const line of svc.report()) io.err(`${line}\n`);
  return code;
}

// An internal failure is named by its class and code only: never a stack, a message or a path of this machine.
function internalName(e) {
  const name = e && typeof e.name === 'string' && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'Error';
  const code = e && typeof e.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? ` ${e.code}` : '';
  return `${name}${code}`;
}

// The command table of the code: each command the dispatcher below takes, with the options its parser takes, read from
// the tables those parsers use. A test of the guide compares USAGE_LINES with it.
function commandTable() {
  const table = {};
  for (const name of Object.keys(COMMANDS)) table[name] = ['--base', '--root', ...(name === 'accept' || name === 'reject' ? ['--run'] : [])];
  for (const [action, options] of Object.entries(CHILD_OPTIONS)) table[`children ${action}`] = ['--base', '--root', ...options];
  table['children run'] = [...plannerIO.CONTROLLER_OPTIONS.map(k => `--${k}`), '--choice'];
  table.propose = [...PROPOSE_OPTIONS];
  for (const [command, options] of Object.entries(plannerIO.ALLOWED)) {
    table[command === 'budget' ? 'budget raise' : command] = [...options.map(k => `--${k}`),
      ...(['preview', 'approve'].includes(command) ? ['--quota-request', '--choice'] : []), ...(command === 'preview' ? ['--save'] : []), ...(command === 'approve' ? ['--preview'] : [])];
  }
  table['mode advise'] = [...require('./lib/decompose-mode.cjs').OPTIONS];
  return table;
}

function main(argv, io = { out: s => process.stdout.write(s), err: s => process.stderr.write(s) }, seams = null) {
  if (argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0])) { io.out(USAGE_TEXT); return 0; }
  if (argv[0] === 'mode') return require('./lib/decompose-mode.cjs').main(argv.slice(1), io);
  if (argv[0] === 'plan') return require('./lib/decompose-plan-run.cjs').main(argv.slice(1), io, seams?.plan);
  if (argv[0] === 'children' && argv[1] === 'run') {
    // Injected services (a test) replace the production ones whole; null stays the absent API it was.
    if (seams && Object.hasOwn(seams, 'planner')) return plannerIO.controllerMain(argv.slice(1), io, seams.planner);
    return wiredRun(argv.slice(1), io, seams?.selection);
  }
  if (argv[0] === 'propose') return wiredPropose(argv.slice(1), io, seams?.selection);
  if (['preview', 'approve', 'budget', 'migrate', 'close'].includes(argv[0])) {
    // Injected services (a test) replace the production ones whole; null stays the absent API it was.
    if (seams && Object.hasOwn(seams, 'planner')) return plannerIO.main(argv, io, seams.planner);
    return wiredPlanner(argv, io, seams?.selection);
  }
  if (argv[0] === 'children') return childrenMain(argv.slice(1), io, seams);
  let opts;
  try {
    opts = parseArgs(argv);
    const root = path.resolve(opts.root);
    const rec = readRecord(root, opts.positional[0]);
    const f = facts(root, opts.base, rec.rel);
    const refused = refusals => { const code = refuse(refusals, io.err); if (opts.command === 'status') io.out(pulse(null)); return code; };
    if (rec.text === null) return refused([{ code: 'SCHEMA', where: 'record', detail: rec.problem }]);
    // A version probe must not turn duplicate keys into last-key-wins before validation.
    const decodedRuntime = require('./lib/decompose-planner.cjs').readAnswer(Buffer.from(rec.text, 'utf8'));
    if (!decodedRuntime.ok) return refused(decodedRuntime.refusals);
    const runtime = decodedRuntime.value;
    if (runtime?.schema === 'decomposition/2') {
      const planner = require('./lib/decompose-planner.cjs');
      const checked = planner.validateRuntime(runtime, f, plannerIO.originOf(root, rec.rel, runtime));
      if (!checked.ok) return refused(checked.refusals);
      if (runtime.control.approval.envelope.rootDigest !== plannerIO.rootDigest(root)) return refused([{ code: 'DPF_APPROVAL_STALE', where: 'root', detail: 'approval belongs to another target root' }]);
      if (['result', 'accept', 'reject', 'integrate', 'assemble'].includes(opts.command)) return moveRuntime(root, rec, f, runtime, opts, io);
      if (opts.command === 'rerun') return rerun(root, planner.legacyView(runtime), opts, io);
      // ready, start and render stay the controller's: children run starts a version 2 child.
      if (!['validate', 'status'].includes(opts.command)) return refused([{ code: 'STATE', where: 'record', detail: 'children run starts the children of a version 2 plan; ready, start and render cannot move it' }]);
      if (opts.command === 'status') {
        for (const child of planner.controllerState(runtime)) io.out(`DECOMP-CHILD ${child.child} state=${child.state} launchId=${child.launchId || 'none'}\n`);
        io.out(`DECOMP-DOCUMENT-CONTRACT ${planner.legacyView(runtime).parent.contractHash}\n`);
      }
      io.out(`DECOMPOSE-OK ${opts.command} parent=${runtime.parent.id} state=${runtime.parent.state} revision=${runtime.revision} workHash=${runtime.control.workHash}\n`);
      return 0;
    }
    const result = decompose.validateText(rec.text, f);
    if (!result.ok) return refused(result.refusals);
    const record = JSON.parse(rec.text);
    // The states of the record are the states its ledger gives; a hand-moved state is refused by every command (TD-71).
    const ledger = flow.checkLedger(record, f.previous);
    if (!ledger.ok) return refused(ledger.refusals);
    if (opts.command === 'status') {
      for (const c of record.children) io.out(`DECOMP-CHILD ${c.id} state=${c.state} attempts=${c.counters.attempts} rounds=${c.counters.rounds}\n`);
      io.out(`DECOMP-PARENT ${record.parent.id} state=${record.parent.state} revision=${record.revision} contractHash=${result.contractHash}\n`);
      io.out(pulse(record));
      return 0;
    }
    if (opts.command === 'rerun') return rerun(root, record, opts, io);
    if (opts.command !== 'validate' && opts.command !== 'render') return move(root, rec, f, record, opts, io);
    if (opts.command === 'validate') {
      io.out(`DECOMPOSE-OK ${rec.rel} parent=${record.parent.id} revision=${record.revision} children=${record.children.length} contractHash=${result.contractHash}\n`);
      for (const u of result.unknowns) io.out(`DECOMPOSE-UNKNOWN ${u}\n`);
      return 0;
    }
    const childId = opts.positional[1];
    if (!record.children.some(c => c.id === childId)) usage(`the record has no child ${childId}`);
    const out = decompose.render(record, childId, f);
    if (!out.ok) return refuse(out.refusals, io.err);
    const problem = writePair(root, [[out.taskPath, out.task], [out.framePath, out.frame]]);
    if (problem) { io.err(`DECOMPOSE-WRITE-FAILED ${problem}\n`); return 1; }
    io.out(`DECOMPOSE-RENDERED ${out.taskPath} ${out.framePath}\n`);
    return 0;
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`DECOMPOSE-USAGE ${e.message}\n`);
      io.err(USAGE_TEXT);
      return 2;
    }
    // Any other failure is named by its class only: never a stack, a message or a path of this machine in the output.
    io.err(`DECOMPOSE-USAGE the command stopped on an internal error (${internalName(e)})\n`);
    return 2;
  }
}

module.exports = { main, facts, parseArgs, parseChildren, runEnvironment, lineSeams, shellArg, commandTable, USAGE_LINES, USAGE_TEXT };
if (require.main === module && !require('./lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2), USAGE_TEXT)) {
  // children start and status wait for the launch entry and the seats; every other command returns at once.
  const code = main(process.argv.slice(2));
  if (code && typeof code.then === 'function') code.then(c => { process.exitCode = c; });
  else process.exitCode = code;
}

//   node .ai/bin/protocol-decompose.cjs plan validate|preview|approve|run PLAN --root DIR
// plan run uses the shared attempt ledger (--ledger FILE); route configuration is
// registry data (--ladder/--budgets/--endpoints), never per-card assignments.
// Repeating the same approved plan resumes immutable Git checkpoints. Low-risk
// acceptance does not wait for sampling readers; mandatory reading follows risk.
//        [--max-tokens N --max-minutes N] [--yes sha256:HASH --owner OWNER]
//        [--approval FILE] [--ledger FILE] [--ladder FILE --budgets FILE --endpoints FILE] [--output FILE]
// plan/1 uses hash-bound approval, isolated candidates and a separate assembly checkpoint writer;
// the legacy intake and decomposition commands retain their existing grammar.
