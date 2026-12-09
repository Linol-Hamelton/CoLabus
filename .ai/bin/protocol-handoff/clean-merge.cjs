'use strict';

// A machine receipt covers only an automatic merge, never the author changes or certification.
// Notes keep the receipt outside the tree it measures. Transfer this ref with the repository.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const candidate = require('./candidate.cjs');
const entry = require('../lib/entry-text.cjs');
const { parseJsonUnique } = require('../lib/text-safe.cjs');
const { anchor, runCheck } = require('./snapshot.cjs');
const REF = 'refs/notes/protocol-clean-merges';
const SHA = /^[a-f0-9]{40}$/;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const hash = value => 'sha256:' + crypto.createHash('sha256').update(value).digest('hex');

function run(root, args, input) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true,
    timeout: 60000, maxBuffer: 16 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
    env: require('../repo-paths.cjs').closedGitEnv({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_NO_REPLACE_OBJECTS: '1' }) });
  if (r.error || !Number.isInteger(r.status)) fail('MERGE-GIT-UNKNOWN');
  return r;
}
function git(root, args) {
  const r = run(root, args);
  if (r.status !== 0) fail('MERGE-GIT-REFUSED');
  return r.stdout.trim();
}
function derivedCheck(root) {
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(root, '.ai/bin/ops-tools/source/derived.cjs'), 'check'], {
    cwd: root, shell: false, encoding: 'utf8', windowsHide: true, timeout: 900000, maxBuffer: 16 * 1024 * 1024,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
      GIT_NO_REPLACE_OBJECTS: '1', PROTOCOL_NO_FULL_SUITE: '1', PROTOCOL_SKIP_GATE: '1' },
  });
  if (result.error || !Number.isInteger(result.status)) fail('MERGE-CHECKS-UNKNOWN');
  return { name: 'derived-check', code: result.status, seconds: Math.round((Date.now() - started) / 1000) };
}
function geometry(root, sha, lineRef, lineSha) {
  if (!SHA.test(sha) || !SHA.test(lineSha) || typeof lineRef !== 'string' ||
      !/^refs\/(heads|remotes)\/[A-Za-z0-9._/-]+$/.test(lineRef) || lineRef.includes('..')) fail('MERGE-LINE-INVALID');
  const parents = git(root, ['show', '-s', '--format=%P', sha]).split(' ');
  if (parents.length !== 2 || parents.some(p => !SHA.test(p))) fail('MERGE-PARENTS');
  // The captured ref may advance, but may not be substituted with an unrelated line.
  if (parents[1] !== lineSha || run(root, ['merge-base', '--is-ancestor', lineSha, lineRef]).status !== 0) fail('MERGE-LINE-MISMATCH');
  // Recompute with replace objects disabled; do not inherit a renormalizing merge mode.
  const automatic = run(root, ['--no-replace-objects', '-c', 'merge.renormalize=false', 'merge-tree', '--write-tree', parents[0], parents[1]]);
  if (automatic.status === 1) fail('MERGE-CONFLICT');
  if (automatic.status !== 0) fail('MERGE-AUTOMATIC-UNKNOWN');
  const tree = git(root, ['rev-parse', `${sha}^{tree}`]);
  if (automatic.stdout.trim() !== tree) fail('MERGE-TREE-MISMATCH');
  return { parents, tree };
}
function assertSource(root, sha) {
  let manifest;
  try { manifest = parseJsonUnique(git(root, ['show', `${sha}:protocol-manifest.json`])); }
  catch { fail('MERGE-MANIFEST-INVALID'); }
  if (manifest?.role !== 'source') fail('MERGE-SOURCE-ONLY');
}
function defaultAuthorChecks() {
  // Configuration belongs to the loaded verifier, never to a checked Git object.
  try {
    const config = parseJsonUnique(fs.readFileSync(path.resolve(__dirname, '../../..', 'protocol-manifest.json'), 'utf8'));
    return config.ruleGates?.precert?.authorChecks;
  } catch { return undefined; }
}

// Read author Evidence from immutable Git bytes, not from a journal rewritten after the merge.
function authorProof(root, sha, journal, own = false, deep = false, authorChecks) {
  const state = candidate.candidateState(root, sha, sha);
  const parent = own ? git(root, ['show', '-s', '--format=%P', sha]) : null;
  const names = journal ? [journal] : git(root, ['log', '--first-parent', '--max-count=40', '--format=', '--name-only', sha, '--', '.ai/worklog/'])
    .split('\n').filter(n => n && !n.endsWith('/README.md'));
  for (const name of new Set(names)) {
    if (!/^\.ai\/worklog\/[A-Za-z0-9_-]+\.md$/.test(name) || name.includes('/machine-clean-merge-')) continue;
    const got = run(root, ['show', `${sha}:${name}`]);
    if (got.status !== 0) continue;
    const text = got.stdout.replace(/\r\n/g, '\n');
    const section = entry.datedSections(text)[0];
    if (!section || !entry.entryState(section).ok || !entry.journalChain(text).ok) continue;
    if (deep && !require('./chain.cjs').verifyArchivedChain(root, entry.findArchivedParent(text)).ok) continue;
    const ev = entry.parseEvidenceBlock(entry.evidenceField(section));
    const owner = path.basename(name, '.md');
    if (!ev || !ev.authenticated || ev.format !== state.format || ev.digest !== state.digest ||
        ev.entry !== entry.entryDigest(section) || ev.recordedBy.length !== 1 || ev.recordedBy[0] !== owner ||
        !/^- protocol-validate\.cjs: exit 0 in \d+s$/m.test(ev.body)) continue;
    if (own && !ev.candidate && ev.commit !== parent) continue;
    if (ev.candidate) {
      try { if (candidate.candidateReceipt(ev.body).sha !== sha) continue; } catch { continue; }
    }
    if (/exit [^0]/.test(ev.body)) {
      const facts = require('../lib/precert-facts.cjs');
      if (facts.noFullSuiteForm(ev.body)) continue;
      const receiptRoot = authorChecks === undefined ? defaultAuthorChecks() : authorChecks;
      const result = facts.authorReceipt(receiptRoot, sha, args => run(root, args));
      if (result.problem) continue;
    }
    return { journal: name, blob: git(root, ['rev-parse', `${sha}:${name}`]), entry: ev.entry };
  }
  fail('MERGE-AUTHOR-EVIDENCE-MISSING');
}
function read(root, sha) {
  const r = run(root, ['notes', `--ref=${REF}`, 'show', sha]);
  if (r.status === 1 && /no note found/i.test(r.stderr || '')) return null;
  if (r.status !== 0 || Buffer.byteLength(r.stdout) > 65536) fail('MERGE-RECORD-UNREADABLE');
  try { return parseJsonUnique(r.stdout); } catch { fail('MERGE-RECORD-INVALID'); }
}
function verify(root, sha, options = {}) {
  const receipt = read(root, sha);
  if (!receipt) fail('MERGE-RECORD-MISSING');
  if (typeof receipt !== 'object' || Array.isArray(receipt)) fail('MERGE-RECORD-INVALID');
  const { digest, ...body } = receipt;
  if (body.kind !== 'clean-merge/1' || body.merge !== sha || body.owner !== `machine-clean-merge-${sha}` ||
      !Number.isFinite(Date.parse(body.recorded)) || digest !== hash(JSON.stringify(body))) fail('MERGE-RECORD-INVALID');
  const actual = geometry(root, sha, body.lineRef, body.lineSha);
  if (JSON.stringify(actual.parents) !== JSON.stringify(body.parents) || actual.tree !== body.tree) fail('MERGE-RECORD-GEOMETRY');
  if (!Array.isArray(body.checks) || body.checks.length !== 2 ||
      body.checks[0].name !== 'derived-check' || body.checks[1].name !== 'protocol-validate.cjs' ||
      body.checks.some(c => c.code !== 0 || !Number.isInteger(c.seconds) || c.seconds < 0)) fail('MERGE-CHECKS-FAILED');
  const proof = authorProof(root, actual.parents[0], body.producer?.journal, false, Boolean(options.deep), options.authorChecks);
  if (JSON.stringify(proof) !== JSON.stringify(body.producer)) fail('MERGE-AUTHOR-EVIDENCE-CHANGED');
  return receipt;
}

// Follow the first parent: a later author receipt cannot silently cover an intermediate commit.
function forHead(root, head, requested, options = {}) {
  try {
    const noted = new Set(git(root, ['notes', `--ref=${REF}`, 'list']).split('\n')
      .map(line => line.split(' ')[1]).filter(sha => SHA.test(sha || '')));
    if (requested && !noted.has(requested)) fail('MERGE-RECORD-MISSING');
    if (!noted.size) return { found: false, ok: false };
    const commits = git(root, ['rev-list', '--first-parent', '--max-count=200', head]).split('\n');
    for (let i = 0; i < commits.length; i++) {
      const sha = commits[i];
      if (requested && sha !== requested) continue;
      if (!noted.has(sha)) continue;
      const receipt = verify(root, sha, options);
      for (const later of commits.slice(0, i).reverse()) {
        if (git(root, ['show', '-s', '--format=%P', later]).split(' ').length !== 1) fail('MERGE-AFTER-NON-AUTHOR-COMMIT');
        try { authorProof(root, later, undefined, true, Boolean(options.deep), options.authorChecks); } catch { fail('MERGE-AFTER-EVIDENCE-MISSING'); }
      }
      const state = candidate.candidateState(root, head, head);
      if (git(root, ['rev-parse', 'HEAD']) !== head || anchor(root).digest !== state.digest ||
          git(root, ['diff', '--name-only', 'HEAD'])) fail('MERGE-WORKTREE-CHANGED');
      return { found: true, ok: true, receipt };
    }
    if (requested) fail('MERGE-NOT-FIRST-PARENT');
    return { found: false, ok: false };
  } catch (error) { return { found: true, ok: false, code: error.code || 'MERGE-VERIFY-UNKNOWN' }; }
}

function record(root, lineRef, options = {}) {
  const sha = git(root, ['rev-parse', 'HEAD']);
  assertSource(root, sha);
  if (typeof lineRef !== 'string' || !lineRef.startsWith('refs/')) fail('MERGE-LINE-INVALID');
  const lineSha = git(root, ['rev-parse', '--verify', `${lineRef}^{commit}`]);
  const actual = geometry(root, sha, lineRef, lineSha);
  const state = candidate.candidateState(root, sha, sha);
  if (anchor(root).digest !== state.digest || git(root, ['diff', '--name-only', 'HEAD'])) fail('MERGE-WORKTREE-CHANGED');
  const producer = authorProof(root, actual.parents[0], undefined, false, false, options.authorChecks);
  if (read(root, sha)) fail('MERGE-RECORD-EXISTS');
  const before = anchor(root);
  const checks = [derivedCheck(root),
    runCheck(root, { name: 'protocol-validate.cjs', quick: true })];
  if (git(root, ['rev-parse', 'HEAD']) !== sha || anchor(root).digest !== before.digest ||
      git(root, ['diff', '--name-only', 'HEAD'])) fail('MERGE-CHANGED-DURING-CHECKS');
  const body = { kind: 'clean-merge/1', owner: `machine-clean-merge-${sha}`, recorded: new Date().toISOString(),
    merge: sha, lineRef, lineSha, ...actual, producer, checks };
  const receipt = { ...body, digest: hash(JSON.stringify(body)) };
  // No force: an existing record is immutable. The note's own commit is separate from the package branch.
  const put = run(root, ['-c', `user.name=${body.owner}`, '-c', 'user.email=clean-merge@protocol.invalid',
    'notes', `--ref=${REF}`, 'add', '-F', '-', sha], JSON.stringify(receipt, null, 2) + '\n');
  if (put.status !== 0) fail('MERGE-RECORD-PUBLICATION-REFUSED');
  verify(root, sha, options);
  return receipt;
}
module.exports = { REF, geometry, assertSource, authorProof, read, verify, forHead, record };
