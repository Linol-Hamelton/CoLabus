'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { closedGitEnv } = require('../repo-paths.cjs');
const safe = require('./path-safe.cjs');
const text = require('./text-safe.cjs');
const { pathProblem } = require('./plan-graph.cjs');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const bad = reason => { throw Error(reason); };
function read(root, name, limit = 4 * 1024 * 1024) {
  if (pathProblem(name)) bad('unsafe-file-path');
  const g = safe.realInside(root, name, { refuseHardlinks: true });
  if (!g.ok || !g.exists || g.type !== 'file' || fs.statSync(g.real).size > limit) bad('missing-unsafe-or-oversized-file');
  const r = safe.readFileGuarded(root, name);
  if (!r.ok) bad('unreadable-file');
  return r.bytes;
}
function readJson(root, name) {
  const d = text.decode(read(root, name), { bom: 'refuse', crlf: 'refuse', invisible: 'refuse' });
  if (!d.ok) bad('invalid-utf8-or-text');
  return text.parseJsonUnique(d.text);
}
function writeJson(root, name, value) {
  if (pathProblem(name)) bad('unsafe-output-path');
  const g = safe.realInside(root, name, { refuseHardlinks: true });
  if (!g.ok) bad('unsafe-output-path');
  if (g.exists) {
    const previous = readJson(root, name);
    if (!['plan-preview/1', 'plan-approval/1', 'plan-gate/1'].includes(previous?.schema)) bad('output-must-not-overwrite-source');
    if (previous.schema === 'plan-approval/1' && (value.schema !== 'plan-approval/1' || previous.plan_hash !== value.plan_hash)) bad('output-must-preserve-approval');
  }
  const r = safe.writeAtomicGuarded(path.join(root, name), Buffer.from(JSON.stringify(value, null, 2) + '\n'), { root });
  if (!r.ok || r.closeError) bad('output-write-failed');
}
function cleanEnv(tmp) {
  const env = {};
  for (const k of Object.keys(process.env)) if (/^(PATH|SystemRoot|WINDIR|COMSPEC|PATHEXT)$/i.test(k)) env[k] = process.env[k];
  return { ...env, TEMP: tmp, TMP: tmp, TMPDIR: tmp, HOME: tmp, USERPROFILE: tmp,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(tmp, 'no-git-config'), GIT_TERMINAL_PROMPT: '0', TZ: 'UTC', NODE_ENV: 'test' };
}
const MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;
const MAX_SNAPSHOT_FILE_BYTES = 128 * 1024 * 1024;
const BATCH_BYTES = 16 * 1024 * 1024;
// The snapshot holds the raw blobs of the base. Regular files only: no attribute, checkout
// filter, link, submodule, hook or repository metadata enters the executable copy.
function snapshot(root, base, dest, env) {
  if (!/^[a-f0-9]{40}$/.test(base)) bad('base-must-be-full-commit');
  const git = (args, options) => {
    const g = spawnSync('git', ['-c', 'core.hooksPath=', ...args], { ...options, cwd: root, env: closedGitEnv(env), windowsHide: true, timeout: 120000 });
    if (g.error || g.signal || g.status !== 0) bad('base-snapshot-cannot-run');
    return g.stdout;
  };
  const files = new Map(), objects = new Map(), spelled = new Map();
  let total = 0;
  // One path under a case-insensitive file system has one spelling and one kind.
  const claim = (name, kind) => {
    const key = name.toLowerCase(), value = `${kind} ${name}`;
    if (spelled.has(key) && spelled.get(key) !== value) bad('aliased-base-entry');
    spelled.set(key, value);
  };
  for (const row of git(['ls-tree', '-r', '-l', '-z', base], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0').filter(Boolean)) {
    if (/^(120000|160000) /.test(row)) bad('unsupported-base-link-or-submodule');
    const m = /^(100644|100755) blob ([a-f0-9]{40}) +([0-9]+)\t(.+)$/s.exec(row);
    if (!m) bad('unsupported-base-object');
    const [, mode, oid, , name] = m, size = Number(m[3]);
    if (pathProblem(name)) bad('unsafe-base-entry');
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) claim(parts.slice(0, i).join('/'), 'folder');
    claim(name, 'file');
    if (size > MAX_SNAPSHOT_FILE_BYTES) bad('missing-unsafe-or-oversized-file');
    if ((total += size) > MAX_SNAPSHOT_BYTES) bad('base-snapshot-too-large');
    files.set(name, oid);
    if (!objects.has(oid)) objects.set(oid, { size, names: [] });
    objects.get(oid).names.push([name, mode]);
  }
  const place = (name, mode, bytes) => {
    const target = safe.realInside(dest, name, { refuseHardlinks: true });
    if (!target.ok) bad('unsafe-base-entry');
    fs.mkdirSync(path.dirname(target.real), { recursive: true });
    fs.writeFileSync(target.real, bytes, { flag: 'wx', mode: mode === '100755' ? 0o755 : 0o644 });
  };
  const write = batch => {
    const size = batch.reduce((n, [, object]) => n + object.size + 128, 0);
    const bytes = git(['cat-file', '--batch'], { input: batch.map(([oid]) => oid + '\n').join(''), encoding: null, maxBuffer: size + 1024 });
    let at = 0;
    for (const [oid, object] of batch) {
      const header = Buffer.from(`${oid} blob ${object.size}\n`), start = at + header.length, end = start + object.size;
      if (!bytes.subarray(at, start).equals(header) || bytes[end] !== 10) bad('invalid-base-objects');
      for (const [name, mode] of object.names) place(name, mode, bytes.subarray(start, end));
      at = end + 1;
    }
    if (at !== bytes.length) bad('invalid-base-objects');
  };
  let batch = [], size = 0;
  for (const entry of objects) {
    if (batch.length && size + entry[1].size > BATCH_BYTES) { write(batch); batch = []; size = 0; }
    batch.push(entry); size += entry[1].size;
  }
  if (batch.length) write(batch);
  // Read the copy back: the files the checks will run are the objects of the base, byte for byte.
  for (const [name, oid] of files) {
    const bytes = read(dest, name, MAX_SNAPSHOT_FILE_BYTES);
    if (crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !== oid) bad('snapshot-is-not-exact-base');
  }
}
module.exports = { read, readJson, writeJson, cleanEnv, snapshot, digest };
