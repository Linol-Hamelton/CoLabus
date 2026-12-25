'use strict';
// Replay a card against two immutable Git snapshots; never execute the working tree.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const safe = require('./path-safe.cjs');
const contract = require('./plan-contract.cjs');
const executors = require('./check-executors.cjs');
const protectedPaths = require('./protected-paths.cjs');
const { closedGitEnv } = require('../repo-paths.cjs');
const SHA = /^[0-9a-f]{40}$/;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024 * 1024;
const BATCH_BYTES = 16 * 1024 * 1024;
const LIMIT = MAX_FILE_BYTES + 1024 * 1024;
const digest = value => 'sha256:' + crypto.createHash('sha256').update(value).digest('hex');
const refuse = code => { throw Object.assign(Error(code), { code }); };
function filePath(value) {
  if (typeof value !== 'string' || value.length > 240 || value.includes('\\') || value.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git' || safe.segmentProblem(s))) refuse('PATH_INVALID');
  return value;
}
function paths(value) {
  if (!Array.isArray(value) || !value.length || value.length > 100) refuse('CARD_PATHS');
  const result = value.map(filePath);
  if (new Set(result.map(p => p.toLowerCase())).size !== result.length) refuse('CARD_PATHS');
  return result;
}
function git(root, args, input, nonzeroCode) {
  const result = spawnSync('git', ['-C', root, ...args], { input, encoding: null, maxBuffer: LIMIT, timeout: 60000, windowsHide: true, env: closedGitEnv() });
  if (!result.error && !result.signal && result.status === 1 && nonzeroCode) refuse(nonzeroCode);
  if (result.error || result.signal || result.status !== 0) refuse('GIT_UNAVAILABLE');
  return result.stdout;
}
function tree(root, commit) {
  const entries = git(root, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit]).toString('utf8').split('\0').filter(Boolean);
  if (!entries.length || entries.length > 20000) refuse('SNAPSHOT_LIMIT');
  const files = new Map(), folded = new Set(); let total = 0;
  for (const entry of entries) {
    const match = /^(100644|100755) blob ([a-f0-9]{40}) +([0-9]+)\t(.+)$/.exec(entry);
    if (!match) refuse('SNAPSHOT_NONREGULAR');
    const size = Number(match[3]); total += size;
    if (!Number.isSafeInteger(size) || size > MAX_FILE_BYTES || total > MAX_SNAPSHOT_BYTES) refuse('SNAPSHOT_LIMIT');
    const name = filePath(match[4]), lower = name.toLowerCase();
    if (folded.has(lower)) refuse('SNAPSHOT_COLLISION');
    folded.add(lower); files.set(name, { mode: match[1], oid: match[2], size });
  }
  return files;
}
function materialize(root, files, dest) {
  fs.mkdirSync(dest);
  const objects = new Map();
  for (const [name, file] of files) {
    if (!objects.has(file.oid)) objects.set(file.oid, { size: file.size, names: [] });
    objects.get(file.oid).names.push([name, file.mode]);
  }
  const flush = ids => {
    const bytes = git(root, ['cat-file', '--batch'], Buffer.from(ids.join('\n') + '\n'));
    let at = 0;
    for (const id of ids) {
      const end = bytes.indexOf(10, at);
      if (end < 0) refuse('SNAPSHOT_BYTES');
      const header = /^([a-f0-9]{40}) blob ([0-9]+)$/.exec(bytes.subarray(at, end).toString('ascii'));
      const size = header ? Number(header[2]) : NaN;
      if (!header || header[1] !== id || size !== objects.get(id).size || end + size + 1 >= bytes.length || bytes[end + size + 1] !== 10) refuse('SNAPSHOT_BYTES');
      for (const [name, mode] of objects.get(id).names) {
        const target = path.join(dest, name);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, bytes.subarray(end + 1, end + size + 1), { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
      }
      at = end + size + 2;
    }
    if (at !== bytes.length) refuse('SNAPSHOT_BYTES');
  };
  let batch = [], size = 0;
  for (const [id, object] of objects) {
    if (batch.length && size + object.size > BATCH_BYTES) { flush(batch); batch = []; size = 0; }
    batch.push(id); size += object.size;
  }
  if (batch.length) flush(batch);
}
function changedFiles(before, after) {
  return [...new Set([...before.keys(), ...after.keys()])].filter(name => before.get(name)?.oid !== after.get(name)?.oid || before.get(name)?.mode !== after.get(name)?.mode).sort();
}
function unchangedCopy(root, files) {
  const inspect = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) inspect(path.join(dir, entry.name), name + '/');
      else if (!entry.isFile() || !files.has(name)) refuse('SNAPSHOT_RUNTIME_CHANGED');
    }
  };
  inspect(root);
  for (const [name, file] of files) {
    const guarded = safe.realInside(root, name, { refuseHardlinks: true });
    if (!guarded.ok || guarded.type !== 'file') refuse('SNAPSHOT_RUNTIME_CHANGED');
    if (process.platform !== 'win32' && Boolean(fs.statSync(guarded.real).mode & 0o111) !== (file.mode === '100755')) refuse('SNAPSHOT_RUNTIME_CHANGED');
    const bytes = fs.readFileSync(guarded.real);
    const oid = crypto.createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
    if (oid !== file.oid) refuse('SNAPSHOT_RUNTIME_CHANGED');
  }
}
function execute(dir, command, timeoutMs, writeRoot = dir) {
  const child = path.join(__dirname, 'accept-run-child.cjs');
  const key = crypto.randomBytes(32);
  const env = { PATH: path.dirname(process.execPath), SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || '',
    TEMP: dir, TMP: dir, HOME: dir, USERPROFILE: dir, LANG: 'C.UTF-8', TZ: 'UTC' };
  const result = spawnSync(process.execPath, ['--permission', `--allow-fs-read=${dir}`, `--allow-fs-write=${writeRoot}`, `--allow-fs-read=${child}`, child, JSON.stringify(command)],
    { cwd: dir, env, input: key, windowsHide: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  let report;
  try {
    const packet = JSON.parse(result.output?.[3]);
    const mac = crypto.createHmac('sha256', key).update(packet.payload).digest('hex');
    const valid = typeof packet.mac === 'string' && /^[a-f0-9]{64}$/.test(packet.mac) && crypto.timingSafeEqual(Buffer.from(mac, 'hex'), Buffer.from(packet.mac, 'hex'));
    if (!valid) throw Error('observer authentication failed');
    report = JSON.parse(packet.payload);
  } catch { report = null; }
  key.fill(0);
  const infra = result.error?.code === 'ETIMEDOUT' ? 'TIMEOUT' : result.error || result.signal ? 'PROCESS_FAILED'
    : !report || report.schema !== 'accept-observation/1' || !Array.isArray(report.errors) || !Array.isArray(report.assertions) ? 'OBSERVER_MISSING'
      : executors.observationProblem({ ...result, report });
  return { status: result.status, infra, report, logHash: digest((result.stdout || '') + '\n' + (result.stderr || '')) };
}
function executeCheck(dir, check, { executor, argv = check.argv, writeRoot = dir, subjects, writable = subjects || [], inputs = [] } = {}) {
  const protectedHashes = { ...check.protectedHashes };
  for (const input of inputs) {
    if (writable.some(name => name.toLowerCase() === input.ref.toLowerCase())) continue;
    if (Object.hasOwn(protectedHashes,input.ref) && protectedHashes[input.ref] !== input.hash) refuse('CONTROL_DEPENDENCY_UNPINNED');
    protectedHashes[input.ref] = input.hash;
  }
  // Declared material inputs are immutable by their observed hash, never additional mutable subjects.
  check = { ...check, protectedHashes };
  const profile = executors.profileOf(check);
  const run = profile.isolation === 'external'
    ? executors.externalRun({ dir, check, argv, timeoutMs: Math.ceil(check.timeoutS * 1000), executor })
    : execute(dir, argv, Math.ceil(check.timeoutS * 1000), writeRoot);
  if (!run.infra && subjects !== undefined) {
    const inputs = run.report?.codeInputs;
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 20000) refuse('CONTROL_OBSERVER_MISSING');
    for (const input of inputs) {
      if (!input || typeof input.path !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(input.hash || '') ||
        (!subjects.includes(input.path) && check.protectedHashes[input.path] !== input.hash)) refuse('CONTROL_DEPENDENCY_UNPINNED');
    }
  }
  return run;
}
function redProblem(red, expected) {
  if (red.infra) return 'BASE_' + red.infra;
  if (red.report.explicitExit) return 'BASE_ASSERTION_REQUIRED';
  if (red.status !== 1 || !red.report.assertions.length) return 'BASE_ASSERTION_REQUIRED';
  if (expected !== undefined && !red.report.assertions.some(a => a.message.includes(expected))) return 'BASE_ASSERTION_MISMATCH';
  return null;
}
function greenProblem(green) {
  if (green.infra) return 'RESULT_' + green.infra;
  if (green.status !== 0 || green.report.assertions.length || green.report.failed || !green.report.completed || green.report.explicitExit) return 'RESULT_NOT_GREEN';
  return null;
}
function acceptRun({ root, card, result, executor }) {
  let runDir, baseRun, resultRun;
  try {
    if (protectedPaths.isProtectedPath(root, { mode: 'segment' })) refuse('ROOT_REFUSED');
    root = fs.realpathSync(root);
    if (!card || !SHA.test(card.base) || !SHA.test(result)) refuse('REVISION_REQUIRED');
    contract.assertExecutableCard(card, undefined, { extended: true });
    const checks = [...card.acceptance, ...card.holdout];
    if (checks.some(c => executors.profileOf(c).isolation === 'node-permission') && !process.allowedNodeEnvironmentFlags.has('--permission')) refuse('SANDBOX_UNAVAILABLE');
    const targets = card.writeScope.length ? paths(card.writeScope) : [];
    const artifacts = card.outputKind === 'patch' ? [] : card.outputs.map(o => filePath(o.ref));
    if (card.outputKind !== 'patch' && !artifacts.length) refuse('MODE_OUTPUT_REQUIRED');
    const protectedFiles = paths(card.protected);
    for (const check of checks) if (executors.commandErrors(check, protectedFiles).length) refuse('COMMAND_UNSUPPORTED');
    git(root, ['merge-base', '--is-ancestor', card.base, result], undefined, 'BASE_NOT_ANCESTOR');
    const before = tree(root, card.base), after = tree(root, result);
    for (const name of protectedFiles) {
      if (!before.has(name)) refuse('PROTECTED_CHANGED');
      const bytes = git(root, ['cat-file', 'blob', before.get(name).oid]);
      if (checks.some(c => contract.digest(bytes) !== c.protectedHashes[name])) refuse('PROTECTED_CHANGED');
    }
    const changed = changedFiles(before, after);
    if (!changed.length) refuse('RESULT_EMPTY');
    if (changed.some(p => !targets.includes(p) && !artifacts.includes(p))) refuse('RESULT_SCOPE');
    for (const p of protectedFiles) if (!before.has(p) || before.get(p).oid !== after.get(p)?.oid || before.get(p).mode !== after.get(p)?.mode) refuse('PROTECTED_CHANGED');
    // Permission boundaries must not contain links, even in the retained run directory.
    const scratch = '.ai/runtime/accept-runs';
    for (const rel of ['.ai', '.ai/runtime', scratch]) {
      const guarded = safe.realInside(root, rel, { refuseHardlinks: true });
      if (!guarded.ok) refuse('SCRATCH_PATH');
      if (!fs.existsSync(guarded.real)) fs.mkdirSync(guarded.real);
      if (!fs.lstatSync(guarded.real).isDirectory()) refuse('SCRATCH_PATH');
    }
    runDir = fs.mkdtempSync(path.join(root, scratch, 'run-'));
    const baseDir = path.join(runDir, 'base'), resultDir = path.join(runDir, 'result');
    materialize(root, before, baseDir); materialize(root, after, resultDir);
    // The returned tree digest names exactly the bytes that produced the green result.
    const treeHash = digest(JSON.stringify([...after].map(([p, f]) => [p, f.mode, f.oid])));
    const observations = [];
    const subjects = [...targets, ...artifacts].filter(name => before.has(name));
    for (const check of checks) {
      const run = (dir, argv = check.argv) => executeCheck(dir, check, { executor, argv, subjects, writable:[...targets,...artifacts], inputs:card.inputs });
      if (check.mode !== 'fix' && check.mode !== 'invariant') {
        const positiveRed = redProblem(run(baseDir));
        if (positiveRed) refuse(positiveRed);
      }
      baseRun = run(baseDir, check.mode === 'fix' ? check.argv : check.negativeControl.argv);
      const red = redProblem(baseRun, check.negativeControl.message);
      if (red) refuse(red);
      if (check.mode === 'invariant') {
        const positive = greenProblem(run(baseDir));
        if (positive) refuse('BASE_' + positive);
      }
      resultRun = run(resultDir);
      const green = greenProblem(resultRun);
      if (green) refuse(green);
      if (check.mode !== 'fix') {
        const control = redProblem(run(resultDir, check.negativeControl.argv), check.negativeControl.message);
        if (control) refuse('CONTROL_' + control);
      }
      if (check.mode === 'generate') {
        unchangedCopy(resultDir, after);
        const replay = greenProblem(run(resultDir));
        if (replay) refuse(replay);
        unchangedCopy(resultDir, after);
      }
      observations.push({ id: check.id, mode: check.mode, executor: executors.profileOf(check).id,
        codeInputsHash: digest(JSON.stringify(resultRun.report.codeInputs)),
        assertionHash: digest(JSON.stringify(baseRun.report.assertions)), baseLogHash: baseRun.logHash, resultLogHash: resultRun.logHash });
    }
    unchangedCopy(baseDir, before); unchangedCopy(resultDir, after);
    // Protected tests may not rewrite themselves, even inside their isolated copy.
    for (const p of protectedFiles) for (const dir of [baseDir, resultDir]) {
      const bytes = fs.readFileSync(path.join(dir, p));
      const oid = crypto.createHash('sha1').update(Buffer.from(`blob ${bytes.length}\0`)).update(bytes).digest('hex');
      if (oid !== before.get(p).oid) refuse('PROTECTED_RUNTIME_CHANGED');
    }
    return { verdict: 'PASS', gateVerdict: 'pass', reason: 'ASSERTION_RED_RESULT_GREEN', base: card.base, result, treeHash, changed, observations,
      oraclePlanned: 'O2', oracleObserved: 'O2', nextAction: executors.remedy('pass'),
      assertionHash: digest(JSON.stringify(baseRun.report.assertions)), baseLogHash: baseRun.logHash, resultLogHash: resultRun.logHash, runDir };
  } catch (error) {
    const reason = error.code === 'invalid-card' ? error.errors.some(e => e.field === 'card.protected') ? 'PROTECTED_SCOPE' : 'CARD_INVALID'
      : /^[A-Z_]+$/.test(error.code || '') ? error.code : 'INPUT_OR_RUNTIME';
    const gateVerdict = executors.gateVerdict(reason);
    return { verdict: gateVerdict.toUpperCase(), gateVerdict, reason, nextAction: executors.remedy(gateVerdict), runDir };
  }
}
function verdictLine(result) { return `ACCEPT-RUN ${result.verdict} reason=${result.reason}`; }
function main(argv) {
  let result;
  try {
    if (argv.length !== 3) refuse('USAGE');
    result = acceptRun({ root: argv[0], card: JSON.parse(fs.readFileSync(argv[1], 'utf8')), result: argv[2] });
  } catch { result = { verdict: 'FAIL', reason: 'INPUT' }; }
  process.stdout.write(verdictLine(result) + '\n');
  return result.verdict === 'PASS' ? 0 : 1;
}
module.exports = { acceptRun, verdictLine, main, redProblem, greenProblem, executeCheck, validateCard: contract.assertCard };
if (require.main === module && !require('./command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
