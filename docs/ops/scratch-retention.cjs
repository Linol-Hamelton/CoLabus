'use strict';
// Finished-seat scratch only. Dry by default; no scheduler is installed.
// A live/unknown stream protects all its earlier scratch, including partial reports.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const realPath = require('../../.ai/bin/lib/real-path.cjs');
const owned = require('../../.ai/bin/lib/owned-temp.cjs');
const slots = require('../../.ai/bin/lib/seat-slots.cjs');
const { decode, parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const { readVerdict } = require('../../.ai/bin/lib/verdict-read.cjs');
const marker = require('./lib/launch-marker.cjs');
const DAY = 86400000;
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
  return bad ? { days: 14, reason: 'cut-failed-FAIL-BLOCKED-or-partial' } :
    { days: 7, reason: t.seatEnd?.class === 'counted' ? 'counted' : 'done' };
}
// A report/journal/launch record misplaced inside scratch is preserved with the
// whole directory. No text archival or record removal is performed by this rule.
function protectedTree(dir, prefix = '') {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (/(?:^|\/)(?:worklog|reviews|reports|journals)(?:\/|$)/i.test(rel) ||
        /(?:report|journal)[^/]*\.(?:md|json|jsonl|txt)$/i.test(e.name) ||
        /(?:^|\.)(?:launch|terminal|running)\.json$|\.marker\.txt$|^(?:RUNS|LAUNCHES)\.jsonl$|^worklog\.md$/i.test(e.name)) return rel;
    if (e.isDirectory() && !e.isSymbolicLink()) { const hit = protectedTree(path.join(dir, e.name), rel); if (hit) return hit; }
  }
  return null;
}

function sweep({ root, runtimes, apply = false, now = Date.now() }, deps = {}) {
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
    const candidateId = id(fs.lstatSync(dir, { bigint: true }));
    const ended = snapshot.all.filter(t => t.kind === 'terminal' && t.name === m.fields.name && t.wrapperPid === owner.pid &&
      typeof t.stream === 'string' && t.stream && slots.attemptOf(t) &&
      Date.parse(t.startedAt) >= Date.parse(owner.createdAt) && Number.isFinite(Date.parse(t.endedAt)) &&
      Date.parse(t.endedAt) >= Date.parse(t.startedAt) &&
      typeof (t.tempDir?.path || t.tempDir) === 'string' && same(path.resolve(t.tempDir.path || t.tempDir), dir));
    if (ended.length !== 1) { keep('finished-seat-unproven'); continue; }
    const t = ended[0];
    if (alive(t, deps, now) || !owned.ownerState(owner, { ...deps, now }).dead) { keep('seat-alive-or-unknown'); continue; }
    if (live.some(r => !r.stream || r.stream === t.stream || (r.worktree && r.worktree === t.worktree))) { keep('stream-has-live-or-unknown-reader'); continue; }
    const policy = retention(t);
    row.ageDays = (now - Date.parse(t.endedAt)) / DAY; row.retentionDays = policy.days;
    if (row.ageDays < policy.days) { keep(`retention:${policy.reason}`); continue; }
    const protectedPath = protectedTree(dir);
    if (protectedPath) { keep(`protected-artifact:${protectedPath}`); continue; }
    // Test seam is before every final recheck; it grants no filesystem authority.
    if (deps.beforeRemove) deps.beforeRemove(dir);
    try {
      const fresh = plainRoot(root);
      const current = fs.lstatSync(dir, { bigint: true });
      const markerNow = marker.markerState(dir);
      if (!same(fresh.real, managed.real) || fresh.identity !== managed.identity || id(current) !== candidateId ||
          current.isSymbolicLink() || !markerNow.ok || JSON.stringify(markerNow.fields) !== JSON.stringify(m.fields) ||
          records(runtimes).fingerprint !== snapshot.fingerprint || protectedTree(dir)) { keep('state-or-identity-changed'); continue; }
      // The exact same dead-owner/containment primitive as the probe/temp rule.
      const result = owned.removeOwnedRoot(dir, { roots: [managed.real], owner: { ...owner,
        keepUntil: new Date(Math.max(Date.parse(t.endedAt) + policy.days * DAY, Date.parse(owner.keepUntil) || 0)).toISOString() },
      now, dry: !apply, isAlive: deps.isAlive, startMs: deps.startMs });
      rows.push({ ...row, action: result.action, reason: `${policy.reason}:${result.reason}` });
    } catch (e) { keep(`recheck-unproven:${e.code || e.message}`); }
  }
  return { dry: !apply, rows };
}

function main(argv) {
  const o = { repo: path.resolve(__dirname, '../..'), runtimes: [], apply: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help') { console.log('scratch-retention [--repo REPO] [--root WORK_ROOT] [--runtime STATE_DIR]... [--apply|--dry-run]. Dry by default; only finished-seat scratch, 7/14 days. Reports and records are kept.'); return 0; }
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
    for (const root of allowed) {
      const result = sweep({ root: root.dir, runtimes, apply: o.apply && !o.dry });
      for (const row of result.rows) { console.log(JSON.stringify({ mode: result.dry ? 'dry' : 'apply', ...row })); if (['failed', 'refused'].includes(row.action)) failed = true; }
    }
    return failed ? 1 : 0;
  } catch (e) { console.error(`SCRATCH_REFUSED ${e.message}`); return 2; }
}
module.exports = { sweep, retention, records, protectedTree, DAY, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
