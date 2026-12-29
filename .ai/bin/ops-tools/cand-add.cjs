'use strict';
// Add one building row for a stream without a live row in the candidate registry. The row is appended
// and the whole table is parsed again with the shared registry reader before anything is
// written; an existing live row for the stream is reported as `exists` and never duplicated.
//   node .ai/bin/ops-tools/cand-add.cjs STREAM "NOTE" [--branch B] [--owner O] [--sha SHA]
//        [--file REGISTRY] [--repo DIR] [--updated YYYY-MM-DD]
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseRegistry, withRegistryLock, ACTIVE_STATUSES } = require('../lib/candidate-registry.cjs');
const paths = require('../lib/path-safe.cjs');
const { load } = require('./lib/config.cjs');

const SHA = /^[0-9a-f]{40}$/;
const STREAM = /^[a-z0-9][a-z0-9-]{0,63}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function branchProblem(branch) {
  if (!BRANCH.test(branch) || branch.includes('..') || branch.endsWith('.lock') || branch.endsWith('/') || branch.includes('//')) return 'CAND-ADD-BRANCH: the branch is outside the registry grammar';
  return null;
}
function cell(value) { return String(value === undefined ? '' : value).replace(/\|/g, '/').replace(/[\r\n\t]+/g, ' ').trim(); }

function tipSha(options) {
  const run = options.run || ((file, args, opts) => spawnSync(file, args, opts));
  const remote = options.remote || 'origin';
  for (const ref of [`refs/remotes/${remote}/${options.branch}`, `refs/heads/${options.branch}`]) {
    const r = run('git', ['-C', options.repo, 'rev-parse', '--verify', ref], { encoding: 'utf8', windowsHide: true });
    if (!r.error && r.status === 0 && SHA.test((r.stdout || '').trim())) return (r.stdout || '').trim();
  }
  throw Object.assign(new Error(`CAND-ADD-SHA: neither refs/remotes/${remote}/${options.branch} nor refs/heads/${options.branch} resolves to a commit`), { code: 'CAND-ADD-SHA' });
}

// The same intake for a registry entry, a launch and the operator. A branch is
// immutable for the duration of a read. A checkout includes its unstaged files.
const generated = require('./lib/generated.cjs');
const { isDeepStrictEqual } = require('node:util');
const err = (code, detail) => Object.assign(Error(detail), { code, detail });
const MANIFEST_PATH = 'protocol-manifest.json';
function directGit(cwd, env = process.env) {
  const safeEnv = require('../repo-paths.cjs').closedGitEnv(env, { GIT_NO_REPLACE_OBJECTS: '1', GIT_TERMINAL_PROMPT: '0' });
  return { cwd, safeEnv, strict(args, code = 'CHANGE-SOURCE', options = {}) {
    const r = spawnSync('git', ['-c', 'core.hooksPath=disabled-hooks', '-c', 'core.autocrlf=false', ...args], {
      cwd, env: require('../repo-paths.cjs').closedGitEnv(safeEnv, options.env), encoding: options.buffer ? 'buffer' : 'utf8', windowsHide: true,
      input: options.input, timeout: 120000, maxBuffer: 256 * 1024 * 1024 });
    if (r.error || r.status !== 0) throw err(code, 'git ' + args[0] + ' failed');
    return r.stdout;
  } };
}
function resolveCommitOid(git, ref) {
  const oid = git.strict(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim();
  if (!SHA.test(oid)) throw err('CHANGE-SOURCE', 'invalid commit');
  return oid;
}
const DIRECT_COMPILER = '.ai/bin/ops-tools/source/derived.cjs';
function directAvailable(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, MANIFEST_PATH), 'utf8')).role === 'source' &&
    fs.existsSync(path.join(repo, DIRECT_COMPILER));
}
function readChange(git, line, source) {
  const worktree = path.isAbsolute(source) ? path.resolve(source) : null;
  if (!worktree && /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{/.test(source)) throw err('CHANGE-SOURCE', 'invalid branch');
  const local = worktree && directGit(worktree);
  const tip = worktree ? resolveCommitOid(local, 'HEAD') :
    resolveCommitOid(git, SHA.test(source) ? source : 'refs/heads/' + source);
  const base = git.strict(['merge-base', '--all', line, tip]).trim();
  if (!SHA.test(base)) throw err('CHANGE-BASE', 'unique merge base required');
  let records;
  if (worktree) {
    if (fs.realpathSync(local.strict(['rev-parse', '--show-toplevel']).trim()) !== fs.realpathSync(worktree)) throw err('CHANGE-SOURCE', 'checkout root required');
    const repo = require('../../../tools/assign/launch-intake.cjs').repository(worktree, base);
    if (repo.head !== tip) throw err('CHANGE-RACE', 'checkout HEAD moved');
    records = repo.changes;
    if (repo.paths.some(p => !records.some(r => r.paths.includes(p)))) throw err('CHANGE-SOURCE', 'working diff moved');
  } else {
    const measured = require('../../../tools/assign/round-kind.cjs').measuredChange(git.cwd, [base], spawnSync, tip);
    if (!measured.whole) throw err('CHANGE-SOURCE', 'incomplete branch diff');
    records = measured.records;
  }
  // The compiler overlays whole files. Never overwrite an intervening line edit.
  const intervening = new Set(base === line ? [] :
    git.strict(['diff-tree', '--name-only', '--no-renames', '-r', '-z', base, line]).split('\0').map(p => p.toLowerCase()));
  const names = new Map(), safe = require('../lib/path-safe.cjs');
  for (const r of records) {
    const p = r.paths[0];
    if (r.paths.length !== 1) throw err('CHANGE-SOURCE', 'rename or copy');
    if (intervening.has(p.toLowerCase())) throw err('CHANGE-BASE', 'line also changed ' + p + ', prepare the change on the current line tip');
    if (names.has(p)) {
      if (r.newMode !== '100644' || r.oldMode !== '100644') throw err('CHANGE-SOURCE', 'ambiguous index');
      continue;
    }
    const mode = r.newMode;
    if (mode !== '100644' || !['000000', '100644'].includes(r.oldMode)) {
      names.set(p, { path: p, mode }); continue;
    }
    const blob = rev => git.strict(['cat-file', 'blob', rev + ':' + p], 'CHANGE-SOURCE', { buffer: true });
    const after = worktree ? safe.readFileGuarded(worktree, p).bytes : blob(tip);
    const before = r.oldMode === '000000' ? null : blob(base);
    names.set(p, { path: p, mode, before, after });
  }
  return { tip, files: [...names.values()] };
}

// Start from the line, never from supplied generator files. The temporary
// repository borrows immutable objects only. It has its own index and refs.
function compileDirect(git, head, hand, supplied, change, publish) {
  const routeChange = require('../../../tools/assign/change-path.cjs');
  const { createRunTemp, runTempEnv, settleRunTemp } = require('../lib/run-temp.cjs');
  const safe = require('../lib/path-safe.cjs');
  const runtime = path.join(git.cwd, '.ai/runtime');
  if (!safe.realInside(git.cwd, runtime).ok) throw err('CHANGE-ROOT', 'unsafe runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const temp = createRunTemp({ root: runtime, prefix: 'direct-' });
  if (!temp.ok) throw err('CHANGE-ROOT', 'temporary repository unavailable');
  try {
    const root = path.join(temp.dir, 'repo');
    fs.mkdirSync(root);
    const env = require('../repo-paths.cjs').closedGitEnv(runTempEnv(git.safeEnv, temp.dir));
    const local = directGit(root, env);
    const call = args => local.strict(args, 'CHANGE-COMPILE', { timeout: 120000 }).trimEnd();
    call(['init', '-q', '--template=', '-b', 'direct']);
    const objects = path.resolve(git.cwd, git.strict(['rev-parse', '--git-path', 'objects']).trim());
    fs.writeFileSync(path.join(root, '.git/objects/info/alternates'), objects.split(path.sep).join('/') + '\n');
    call(['update-ref', 'HEAD', head]);
    const idx = args => git.strict(args, 'CHANGE-COMPILE', { env: { GIT_INDEX_FILE: path.join(temp.dir, 'direct-index') } });
    idx(['read-tree', head]);
    const add = (name, bytes) => {
      if (bytes === null) return idx(['update-index', '--force-remove', '--', name]);
      const oid = git.strict(['hash-object', '-w', '--stdin'], 'CHANGE-INPUT', { input: bytes }).trim();
      idx(['update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + name]);
    };
    for (const f of hand) add(f.path, f.after);
    const seed = idx(['write-tree']).trim();
    call(['read-tree', seed]);
    call(['checkout-index', '--all']);
    const run = args => {
      const r = spawnSync(process.execPath, [DIRECT_COMPILER, ...args], {
        cwd: root, env, windowsHide: true, timeout: 960000, maxBuffer: 8 * 1024 * 1024 });
      const readers = /^DIRECT_READERS \d+ other test files covered by the next full run of the tip$/m.exec(r.stdout || '');
      if (readers) console.log(readers[0]);
      if (r.error || r.status !== 0) {
        const steps = String(r.stdout || '').split(/\r?\n/).map(line =>
          /^(?:FAILED|UNFINISHED|STALE|REVIEW_PIN|DIRECT_FAILED) ([a-z0-9._/-]+)/i.exec(line)?.[1]).filter(Boolean);
        const date = /future-declaredAt=\d{4}-\d\d-\d\dT[0-9:.+-]+Z?/.exec(String(r.stdout || ''));
        const reason = r.error?.code || date?.[0] || steps.join(', ') || r.signal || 'exit ' + r.status;
        throw err('CHANGE-CHECK', args.join(' ') + ' failed: ' + reason);
      }
      return String(r.stdout || '');
    };
    run(['rebuild']);
    run(['check']);
    const read = name => {
      const got = safe.readFileGuarded(root, name);
      if (!got.ok) throw err('CHANGE-OUTPUT', name);
      return got.bytes;
    };
    const proof = new Map(supplied.map(f => [f.path, read(f.path)]));
    const answer = routeChange.changePath(change, proof);
    if (!publish || answer.kind !== 'direct') return { answer };
    const names = call(['diff', '--name-only', '--no-renames', '-z', seed, '--']).split('\0').filter(Boolean);
    const outputs = generated.generatedPaths();
    if (call(['ls-files', '--others', '--exclude-standard', '-z']) || names.some(p => !outputs.has(p))) throw err('CHANGE-OUTPUT', 'generator wrote outside inventory');
    for (const name of names) add(name, read(name));
    const tree = idx(['write-tree']).trim();
    // Read back through Git to bind the tests to exactly the tree that will land.
    const snapshot = () => {
      call(['add', '-u', '--', '.']);
      return call(['write-tree']);
    };
    if (snapshot() !== tree) throw err('CHANGE-RACE', 'generated bytes differ');
    const log = run(['--direct-check', ...answer.tests]);
    for (const [, test] of log.matchAll(/^DIRECT_PASS ([\w.-]+)$/gm)) if (!answer.tests.includes(test)) answer.tests.push(test);
    if (snapshot() !== tree || call(['ls-files', '--others', '--exclude-standard', '-z'])) throw err('CHANGE-RACE', 'checks changed the tree');
    return { answer, tree };
  } finally {
    const cleanup = settleRunTemp(temp);
    if (!['removed', 'gone'].includes(cleanup.action)) throw err('CHANGE-ROOT', 'scratch cleanup failed');
  }
}
function assessChange(git, head, source, options, publish = false) {
  const routeChange = require('../../../tools/assign/change-path.cjs');
  const undo = options.undo;
  let base = head;
  if (undo) {
    const parents = git.strict(['rev-list', '--parents', '-1', undo]).trim().split(' ');
    if (parents.length !== 2 || git.strict(['merge-base', undo, head]).trim() !== undo ||
        !/^Direct-Rows: .+$/m.test(git.strict(['log', '-1', '--format=%B', undo]))) throw err('CHANGE-UNDO', 'a direct ancestor commit is required');
    base = parents[1];
  }
  const measured = readChange(git, base, source);
  if (measured.files.some(f => f.mode !== '100644' || !f.after)) {
    const bad = measured.files.find(f => f.mode !== '100644' || !f.after);
    return { answer: routeChange.changePath({ files: [bad] }) };
  }
  const outputs = generated.generatedPaths();
  const hand = measured.files.filter(f => !outputs.has(f.path));
  const supplied = measured.files.filter(f => outputs.has(f.path));
  const ownerWord = { date: options.ownerDate, quote: options.ownerWord };
  const change = { files: hand, ownerWord, scope: options.scope?.filter(p => !supplied.some(f => f.path === p)) };
  const answer = routeChange.changePath(change);
  if (answer.kind !== 'direct') {
    if (!hand.length && supplied.length) answer.path = supplied[0].path;
    return { answer };
  }
  if (!publish && !supplied.length) return { answer, ownerWord };
  const full = { ...change, scope: options.scope, files: measured.files };
  if (undo) {
    // Reproduce the original forward step before restoring any stateful output.
    const original = compileDirect(git, base, hand, supplied, full, false);
    if (original.answer.kind !== 'direct') return original;
  }
  const inverse = hand.map(f => {
    if (!undo) return f;
    if (git.strict(['diff', '--name-only', '-z', undo, head, '--', ':(literal)' + f.path])) throw err('CHANGE-UNDO', 'later edit of ' + f.path);
    return { ...f, after: f.before };
  });
  const built = compileDirect(git, head, inverse, undo ? [] : supplied, undo ? change : full, publish);
  return { ...built, ownerWord, recheck() {
    if (!isDeepStrictEqual(readChange(git, base, source), measured)) throw err('CHANGE-RACE', 'prepared change moved');
  } };
}
function elementaryRefusal({ repo, branch, worktree, owner, scope, ownerDate, ownerWord, advise }) {
  try {
    if (!directAvailable(repo)) return null;
    const routeChange = require('../../../tools/assign/change-path.cjs');
    const git = directGit(repo);
    const line = JSON.parse(fs.readFileSync(path.join(repo, MANIFEST_PATH), 'utf8')).integrationBranch || 'v2.0.0';
    if (branchProblem(line)) throw err('CHANGE-BASE', 'invalid integration branch');
    const head = resolveCommitOid(git, 'refs/heads/' + line);
    let source = worktree;
    if (!source) {
      const records = git.strict(['worktree', 'list', '--porcelain', '-z']).split('\0\0');
      const match = records.find(r => r.split('\0').includes('branch refs/heads/' + branch));
      source = match ? match.split('\0')[0].slice('worktree '.length) : branch;
    }
    const result = assessChange(git, head, source, { scope, ownerDate, ownerWord });
    if (advise) advise(result.answer);
    return routeChange.packageRefusal(result.answer, source, owner, result.ownerWord);
  } catch (e) {
    advise?.({ kind: 'package', reason: /^CHANGE-[A-Z-]+$/.test(e.code) ? e.code : 'unmeasured' });
    // No readable measurement is never proof of a direct change.
    return null;
  }
}

function addRow(options) {
  const stream = options.stream;
  if (typeof stream !== 'string' || !STREAM.test(stream)) throw Object.assign(new Error('CAND-ADD-STREAM: the stream is outside the registry grammar'), { code: 'CAND-ADD-STREAM' });
  const branch = options.branch || stream;
  const problem = branchProblem(branch);
  if (problem) throw Object.assign(new Error(problem), { code: 'CAND-ADD-BRANCH' });
  const owner = cell(options.owner);
  if (!owner) throw Object.assign(new Error('CAND-ADD-OWNER: an owner is required (--owner or candidate.owner in the local config)'), { code: 'CAND-ADD-OWNER' });
  const updated = options.updated || new Date().toISOString().slice(0, 10);
  if (!DATE.test(updated) || !Number.isFinite(Date.parse(`${updated}T00:00:00Z`))) throw Object.assign(new Error('CAND-ADD-DATE: --updated must be YYYY-MM-DD'), { code: 'CAND-ADD-DATE' });
  const sha = options.sha || tipSha({ ...options, branch });
  if (!SHA.test(sha)) throw Object.assign(new Error('CAND-ADD-SHA: --sha must be a full 40-character commit id'), { code: 'CAND-ADD-SHA' });
  const note = cell(options.note);
  if (!note) throw Object.assign(new Error('CAND-ADD-NOTE: a note is required'), { code: 'CAND-ADD-NOTE' });

  const file = path.resolve(options.file);
  // The table is read, extended and replaced while no other tool replaces it: a row another tool adds or retires meanwhile is kept.
  const refusal = elementaryRefusal({ repo: options.repo || process.cwd(), branch, owner, scope: options.scope,
    ownerDate: options.ownerDate, ownerWord: options.ownerWord, advise: options.advise });
  const transaction = require('../../../docs/ops/ops-guard.cjs').withRegistryTransaction;
  let locked;
  try { locked = transaction(file, () => withRegistryLock(file, () => appendRow(file, { stream, branch, owner, updated, sha, note, refusal }))); } catch (e) {
    if (e.code === 'REGISTRY-BUSY') throw Object.assign(new Error(`CAND-ADD-BUSY: another tool holds ${file}.lock; run the command again`), { code: 'CAND-ADD-BUSY' });
    throw e;
  }
  return locked;
}
function appendRow(file, { stream, branch, owner, updated, sha, note, refusal }) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw Object.assign(new Error(`CAND-ADD-REGISTRY: cannot read ${file} (${e.code || 'read failed'})`), { code: 'CAND-ADD-REGISTRY' }); }
  let parsed;
  try { parsed = parseRegistry(text); } catch (e) { throw Object.assign(new Error(`CAND-ADD-REGISTRY: ${file} is not a valid registry (${e.code || 'invalid'})`), { code: 'CAND-ADD-REGISTRY' }); }
  if (parsed.rows.some(({ cells }) => cells[0] === stream && ACTIVE_STATUSES.includes(cells[4]))) return { ok: true, added: false, reason: 'exists', stream, file };
  if (refusal) throw Object.assign(Error(refusal), { code: 'CHANGE-IS-ELEMENTARY' });
  const row = `| ${stream} | ${branch} | ${sha} | ${owner} | building | ${updated} | ${note.slice(0, 400)} |`;
  const lines = text.replace(/\n+$/, '').split('\n');
  lines.push(row);
  const next = `${lines.join('\n')}\n`;
  try { parseRegistry(next); } catch (e) { throw Object.assign(new Error(`CAND-ADD-REGISTRY: the appended row would make the table invalid (${e.code || 'invalid'})`), { code: 'CAND-ADD-REGISTRY' }); }
  const written = paths.writeAtomicGuarded(file, Buffer.from(next, 'utf8'), { root: path.dirname(file) });
  if (!written.ok) throw Object.assign(new Error(`CAND-ADD-WRITE: ${written.reason || 'atomic write refused'}`), { code: 'CAND-ADD-WRITE' });
  return { ok: true, added: true, stream, sha, file, row };
}

function main(argv) {
  const args = argv.slice();
  const value = name => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const branch = value('--branch'); const owner = value('--owner'); const sha = value('--sha');
  const file = value('--file'); const repo = value('--repo'); const updated = value('--updated');
  const scope = value('--scope')?.split(','), ownerDate = value('--owner-date'), ownerWord = value('--owner-word');
  const [stream, note] = args;
  if (!stream || !note) { process.stderr.write('usage: cand-add.cjs STREAM "NOTE" [--branch B] [--owner O] [--sha SHA] [--file REGISTRY] [--repo DIR] [--updated YYYY-MM-DD] [--scope P,Q] [--owner-date YYYY-MM-DD] [--owner-word TEXT]\n'); return 2; }
  let cfg;
  try { cfg = load({ root: path.resolve(repo || process.cwd()) }); } catch (e) { process.stderr.write(`${e.message}\n`); return 2; }
  const localOwner = cfg.config.candidate && cfg.config.candidate.owner;
  try {
    let reason;
    const result = addRow({
      advise: answer => { if (answer.kind === 'package') reason = answer.reason; },
      stream, note, branch, scope, ownerDate, ownerWord, owner: owner || process.env.CANDIDATE_OWNER || localOwner, sha, updated,
      file: file || path.join(cfg.runtimeDir, 'CANDIDATES.md'), repo: path.resolve(repo || cfg.root),
    });
    if (reason && result.added) process.stderr.write('SELECTION change-path=package reason=' + reason + '\n');
    process.stdout.write(`${result.added ? 'ok' : 'exists'}${result.sha ? ` ${result.sha.slice(0, 8)}` : ''}\n`);
    return 0;
  } catch (e) { process.stderr.write(`${e.message}\n`); return 1; }
}

module.exports = { elementaryRefusal, assessChange, directAvailable, addRow, main, branchProblem };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
