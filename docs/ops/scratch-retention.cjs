'use strict';
// Finished-seat scratch only. Dry by default; no scheduler is installed.
// A live/unknown stream protects all its earlier scratch, including partial reports.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { spawnSync } = require('node:child_process');
const { closedGitEnv } = require('../../.ai/bin/repo-paths.cjs');
const realPath = require('../../.ai/bin/lib/real-path.cjs');
const owned = require('../../.ai/bin/lib/owned-temp.cjs');
const slots = require('../../.ai/bin/lib/seat-slots.cjs');
const { decode, parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const { readVerdict } = require('../../.ai/bin/lib/verdict-read.cjs');
const marker = require('./lib/launch-marker.cjs');
const DAY = 86400000;
const LONGEST = 14;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const fail = code => { throw Error(code); };
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const id = st => `${st.dev}:${st.ino}`;

function plainRoot(root) {
  const resolved = path.resolve(root);
  const g = safe.realInside(path.parse(resolved).root, resolved, { allowRoot: true });
  if (!g.ok || g.type !== 'dir' || same(g.real, path.parse(g.real).root)) fail('SCRATCH_ROOT_UNPROVEN');
  return { path: resolved, real: g.real, identity: id(fs.lstatSync(g.real, { bigint: true })) };
}
function record(root, name) {
  const g = safe.realInside(root, name, { refuseHardlinks: true });
  if (!g.ok || g.type !== 'file') fail('SCRATCH_RECORD_UNPROVEN');
  const first = fs.lstatSync(g.real, { bigint: true });
  if (first.size > 2n * 1024n * 1024n) fail('SCRATCH_RECORD_TOO_LARGE');
  const fd = fs.openSync(g.real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let bytes;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (id(opened) !== id(first) || opened.nlink !== 1n) fail('SCRATCH_RECORD_CHANGED');
    bytes = fs.readFileSync(fd);
    const after = fs.lstatSync(g.real, { bigint: true });
    if (id(after) !== id(first) || after.size !== first.size || after.mtimeNs !== first.mtimeNs ||
        after.ctimeNs !== first.ctimeNs) fail('SCRATCH_RECORD_CHANGED');
  } finally { fs.closeSync(fd); }
  const text = decode(bytes, { invisible: 'refuse' });
  if (!text.ok) fail('SCRATCH_RECORD_ENCODING');
  return { value: parseJsonUnique(text.text), digest: hash(bytes) };
}
function records(runtimes) {
  const all = [], fingerprints = [];
  for (const raw of runtimes) {
    const root = plainRoot(raw);
    for (const name of fs.readdirSync(root.real).filter(n => /\.(running|terminal)\.json$/.test(n)).sort()) {
      const read = record(root.real, name);
      if (!read.value || typeof read.value !== 'object' || Array.isArray(read.value)) fail('SCRATCH_RECORD_INVALID');
      if (!slots.attemptOf(read.value) || marker.identityProblem(read.value.name) ||
          typeof read.value.stream !== 'string' || !read.value.stream ||
          (read.value.lastLines !== undefined && (!Array.isArray(read.value.lastLines) ||
            !read.value.lastLines.every(line => typeof line === 'string')))) fail('SCRATCH_RECORD_INVALID');
      all.push({ ...read.value, kind: name.endsWith('.terminal.json') ? 'terminal' : 'running' });
      fingerprints.push([root.real, root.identity, name, read.digest]);
    }
  }
  return { all, fingerprint: hash(JSON.stringify(fingerprints)) };
}
function alive(r, deps, now) {
  if (!slots.attemptOf(r)) return true;
  const state = pid => owned.ownerState({ pid, host: r.host, createdAt: r.startedAt }, { ...deps, now }).dead;
  return !state(r.wrapperPid) || (r.childPid !== undefined && r.childPid !== null && !state(r.childPid));
}
function retention(t) {
  const verdict = readVerdict((t.lastLines || []).join('\n')).token;
  const bad = ['FAIL', 'BLOCKED'].includes(verdict) || (t.lastLines || []).some(l => /\b(?:FAIL|BLOCKED)\b/.test(l)) ||
    ['blocked', 'partial', 'no-work', 'refused', 'failed', 'cut'].includes(t.seatEnd?.class) ||
    t.status !== 'DONE' || t.signal || t.failureClass || t.exitCode !== 0;
  return bad ? { days: LONGEST, reason: 'cut-failed-FAIL-BLOCKED-or-partial' } :
    { days: 7, reason: t.seatEnd?.class === 'counted' ? 'counted' : 'done' };
}
function recordedDir(r) {
  const p = r.tempDir?.path || r.tempDir;
  return typeof p === 'string' && path.isAbsolute(p) ? path.resolve(p) : null;
}
function knownEnd(r, now) {
  const end = r.kind === 'running' ? r.ended : r.endedAt;
  return typeof end === 'string' && Date.parse(r.startedAt) <= Date.parse(end) && Date.parse(end) <= now;
}

// Include directories and the marker in the age proof. Bind the Git check to
// the same files at the final walk, including replacements with a restored mtime.
function inspectTree(dir) {
  const files = [], digest = crypto.createHash('sha256');
  let newest = -Infinity;
  function visit(file, rel, protectedBy) {
    const st = fs.lstatSync(file, { bigint: true });
    if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1n))) fail('non-plain-entry');
    newest = Math.max(newest, Number(st.mtimeNs) / 1e6);
    digest.update(JSON.stringify([rel, id(st), String(st.size), String(st.mtimeNs), String(st.ctimeNs)]));
    if (st.isFile()) {
      if (protectedBy) files.push({ file, protectedBy, size: String(st.size) });
      return;
    }
    for (const name of fs.readdirSync(file).sort()) {
      const child = rel ? `${rel}/${name}` : name;
      const protect = /^(?:worklog|reviews|reports|journals)$/i.test(name) ||
        /(?:report|journal)[^/]*\.(?:md|json|jsonl|txt)$/i.test(name) ||
        /(?:^|\.)(?:launch|terminal|running)\.json$|\.marker\.txt$|^(?:RUNS|LAUNCHES)\.jsonl$|^worklog\.md$/i.test(name);
      visit(path.join(file, name), child, protectedBy || (protect && child));
    }
  }
  visit(dir, '', null);
  if (!Number.isFinite(newest)) fail('mtime-unknown');
  return { files, newest, fingerprint: digest.digest('hex') };
}

// Never write objects, apply clean filters or ask a remote for missing blobs.
function protectedTree(dir, repo, tree = inspectTree(dir)) {
  const files = tree.files;
  if (!files.length) return null;
  const keep = files[0].protectedBy;
  if (!repo || files.some(f => /[\r\n\uFFFD]/.test(f.file))) return keep;
  const env = closedGitEnv(process.env, { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' });
  function git(args, input) {
    const r = spawnSync('git', ['--git-dir=.git', ...args], { cwd: repo, env, encoding: 'utf8',
      input: input.join('\n') + '\n', timeout: 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    if (r.error || r.status !== 0 || r.stderr) return null;
    const lines = r.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
    return lines.length === files.length ? lines : null;
  }
  const ids = git(['hash-object', '--no-filters', '--stdin-paths'], files.map(f => f.file));
  if (!ids || ids.some(oid => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid))) return keep;
  const rows = git(['cat-file', '--batch-check'], ids);
  if (!rows) return keep;
  return files.find((f, i) => rows[i] !== `${ids[i]} blob ${f.size}`)?.protectedBy || null;
}

function sweep({ root, runtimes, repo, apply = false, now = Date.now() }, deps = {}) {
  if (!Number.isFinite(now) || !Array.isArray(runtimes) || !runtimes.length) fail('SCRATCH_INPUT_INVALID');
  const managed = plainRoot(root);
  let snapshot;
  try { snapshot = records(runtimes); } catch (e) {
    return { dry: !apply, rows: [{ action: 'kept', reason: `records-unproven:${e.message}`, path: managed.real }] };
  }
  const rows = [];
  const live = snapshot.all.filter(r => alive(r, deps, now));
  for (const entry of fs.readdirSync(managed.real, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = path.join(managed.real, entry.name);
    const row = { path: dir, action: 'kept', reason: null, ageDays: null, retentionDays: null };
    const keep = reason => { rows.push({ ...row, reason }); };
    if (!entry.isDirectory() || entry.isSymbolicLink()) { keep('not-a-plain-scratch-directory'); continue; }
    const m = marker.markerState(dir);
    if (!m.ok || !m.fields.host) { keep(m.present ? 'owner-marker-refused-or-host-unknown' : 'unowned'); continue; }
    const owner = { pid: m.fields.wrapperPid, host: m.fields.host, createdAt: m.fields.createdAt, keepUntil: m.fields.keepUntil };
    const created = Date.parse(owner.createdAt);
    const related = r => same(r.name, m.fields.name) || same(recordedDir(r) || '', dir);
    const ended = snapshot.all.filter(t => t.kind === 'terminal' && t.name === m.fields.name && t.wrapperPid === owner.pid &&
      same(recordedDir(t) || '', dir) && Date.parse(t.startedAt) <= created &&
      typeof t.endedAt === 'string' && created <= Date.parse(t.endedAt));
    if (ended.length > 1) { keep('finished-seat-unproven'); continue; }
    const t = ended[0];
    if (!owned.ownerState(owner, { ...deps, now }).dead || (t && live.includes(t))) { keep('seat-alive-or-unknown'); continue; }
    if (live.some(r => related(r) || (t && (r.stream === t.stream || (r.worktree && r.worktree === t.worktree))))) {
      keep('stream-has-live-or-unknown-reader'); continue;
    }
    if (!t && snapshot.all.some(r => related(r) && !knownEnd(r, now))) {
      keep('finished-seat-unproven'); continue;
    }
    const policy = t ? retention(t) : { days: LONGEST, reason: 'orphan' };
    row.retentionDays = policy.days;
    if (!t && !(Date.parse(owner.keepUntil) < now)) { keep('keep-deadline-unproven-or-active'); continue; }
    if (t) {
      row.ageDays = (now - Date.parse(t.endedAt)) / DAY;
      if (row.ageDays < policy.days) { keep(`retention:${policy.reason}`); continue; }
    }
    try {
      const candidateId = id(fs.lstatSync(dir, { bigint: true }));
      if (repo) {
        const source = realPath.physicalPathSync(repo);
        if (same(source, dir) || same(source.slice(0, dir.length + 1), dir + path.sep)) {
          keep('repository-inside-scratch'); continue;
        }
      }
      const tree = inspectTree(dir);
      if (!t) {
        row.ageDays = (now - Math.max(created, tree.newest)) / DAY;
        if (!(row.ageDays > policy.days)) { keep('retention:orphan'); continue; }
      }
      const protectedPath = protectedTree(dir, repo, tree);
      if (protectedPath) { keep(`protected-artifact:${protectedPath}`); continue; }
      if (deps.beforeRemove) deps.beforeRemove(dir);
      const fresh = plainRoot(root);
      const current = fs.lstatSync(dir, { bigint: true });
      const markerNow = marker.markerState(dir);
      if (!same(fresh.real, managed.real) || fresh.identity !== managed.identity || id(current) !== candidateId ||
          current.isSymbolicLink() || !markerNow.ok || JSON.stringify(markerNow.fields) !== JSON.stringify(m.fields) ||
          inspectTree(dir).fingerprint !== tree.fingerprint ||
          (apply && records(runtimes).fingerprint !== snapshot.fingerprint)) { keep('state-or-identity-changed'); continue; }
      // The exact same dead-owner/containment primitive as the probe/temp rule.
      const result = owned.removeOwnedRoot(dir, { roots: [managed.real], owner,
        now, dry: !apply, isAlive: deps.isAlive, startMs: deps.startMs });
      rows.push({ ...row, action: result.action, reason: `${policy.reason}:${result.reason}` });
    } catch (e) { keep(`recheck-unproven:${e.code || e.message}`); }
  }
  // A dry run has no effects between rows. Check its single snapshot once
  // before publishing any positive result. Apply always checks per directory.
  if (!apply && rows.some(row => row.action === 'would-remove')) {
    let unchanged = false;
    try { unchanged = records(runtimes).fingerprint === snapshot.fingerprint; } catch { /* unknown */ }
    if (!unchanged) {
      for (const row of rows) if (row.action === 'would-remove') {
        row.action = 'kept'; row.reason = 'state-or-identity-changed';
      }
    }
  }
  return { dry: !apply, rows };
}

function main(argv) {
  const o = { repo: path.resolve(__dirname, '../..'), runtimes: [], apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help') { console.log('scratch-retention [--repo REPO] [--root WORK_ROOT] [--runtime STATE_DIR]... [--apply|--dry-run]. Dry by default. Finished seats: 7/14 days. Orphans: over 14 days. Unique artifacts are kept.'); return 0; }
    if (a === '--apply') o.apply = true;
    else if (a === '--dry-run') o.dry = true;
    else if (['--repo', '--root', '--runtime'].includes(a) && argv[i + 1]) {
      const value = path.resolve(argv[++i]);
      if (a === '--runtime') o.runtimes.push(value); else o[a.slice(2)] = value;
    } else { console.error('SCRATCH_USAGE'); return 2; }
  }
  try {
    const allowed = require('./temp-retention.cjs').resolveRoots(o.root ? [o.root] : [], process.env, o.repo);
    for (const runtime of o.runtimes) if (!fs.existsSync(runtime)) fail('SCRATCH_RUNTIME_UNPROVEN');
    const runtimes = slots.domainRoots({ repo: o.repo, domain: o.runtimes }).roots.filter(p => fs.existsSync(p));
    if (!runtimes.length) fail('SCRATCH_RUNTIME_REQUIRED');
    let failed = false;
    const counts = {};
    for (const root of allowed) {
      const result = sweep({ root: root.dir, runtimes, repo: o.repo, apply: o.apply && !o.dry });
      for (const row of result.rows) {
        console.log(JSON.stringify({ mode: result.dry ? 'dry' : 'apply', ...row }));
        const reasons = counts[row.action] ||= {};
        const reason = row.reason.replace(/^(protected-artifact|recheck-unproven|records-unproven):.*/, '$1');
        reasons[reason] = (reasons[reason] || 0) + 1;
        if (['failed', 'refused'].includes(row.action)) failed = true;
      }
    }
    console.log(`SUMMARY ${JSON.stringify(counts)}`);
    return failed ? 1 : 0;
  } catch (e) { console.error(`SCRATCH_REFUSED ${e.message}`); return 2; }
}
module.exports = { sweep, retention, records, protectedTree, DAY, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
