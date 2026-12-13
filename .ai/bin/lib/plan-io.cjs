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
// Archive extraction accepts regular files only. No checkout filters, links,
// submodules, hooks or repository metadata enter the executable copy.
function snapshot(root, base, dest, env) {
  if (!/^[a-f0-9]{40}$/.test(base)) bad('base-must-be-full-commit');
  const archive = path.join(path.dirname(dest), 'base.tar');
  const g = spawnSync('git', ['-c', 'core.hooksPath=', 'archive', '--format=tar', `--output=${archive}`, base],
    { cwd: root, env: closedGitEnv(env), encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 });
  if (g.error || g.signal || g.status !== 0) bad('base-snapshot-cannot-run');
  const fd = fs.openSync(archive, 'r');
  const total = fs.fstatSync(fd).size;
  if (total > 1024 * 1024 * 1024) { fs.closeSync(fd); bad('base-snapshot-too-large'); }
  let at = 0, pax = {}, global = {}, seen = new Set();
  const str = b => b.toString('utf8').replace(/\0.*$/s, '');
  const chunk = (size, offset) => {
    const bytes = Buffer.alloc(size);
    if (fs.readSync(fd, bytes, 0, size, offset) !== size) bad('truncated-base-archive');
    return bytes;
  };
  try {
    while (at + 512 <= total) {
      const h = chunk(512, at); at += 512;
      if (h.every(b => b === 0)) break;
      const octal = (from, to) => { const s = str(h.subarray(from, to)).trim(); if (!/^[0-7]+$/.test(s)) bad('invalid-base-archive'); return parseInt(s, 8); };
      const size = octal(124, 136), expected = octal(148, 156);
      if (h.reduce((n, b, i) => n + (i >= 148 && i < 156 ? 32 : b), 0) !== expected || at + size > total) bad('invalid-base-archive');
      const type = String.fromCharCode(h[156]);
      if (type === 'x' || type === 'g') {
        if (size > 65536) bad('oversized-base-metadata');
        const b = chunk(size, at); const props = {};
        for (let pos = 0; pos < b.length;) {
          const end = b.indexOf(32, pos), length = Number(b.subarray(pos, end).toString());
          if (end < pos || !Number.isSafeInteger(length) || length < 4 || pos + length > b.length) bad('invalid-base-metadata');
          const row = b.subarray(end + 1, pos + length - 1).toString('utf8'), eq = row.indexOf('=');
          if (eq < 1) bad('invalid-base-metadata');
          props[row.slice(0, eq)] = row.slice(eq + 1); pos += length;
        }
        if (type === 'g') global = { ...global, ...props }; else pax = props;
      } else {
        const prefix = str(h.subarray(345, 500));
        let name = pax.path || global.path || (prefix ? prefix + '/' : '') + str(h.subarray(0, 100));
        if (type === '5') name = name.replace(/\/$/, '');
        if (pathProblem(name) || !['0', '\0', '5'].includes(type)) bad('unsafe-base-entry');
        const k = name.toLowerCase();
        if (seen.has(k)) bad('aliased-base-entry');
        seen.add(k);
        const target = safe.realInside(dest, name, { refuseHardlinks: true });
        if (!target.ok) bad('unsafe-base-entry');
        if (type === '5') fs.mkdirSync(target.real, { recursive: true });
        else {
          fs.mkdirSync(path.dirname(target.real), { recursive: true });
          const out = fs.openSync(target.real, 'wx', octal(100, 108) & 0o777);
          try { for (let n = 0; n < size;) { const bytes = chunk(Math.min(65536, size - n), at + n); fs.writeSync(out, bytes); n += bytes.length; } }
          finally { fs.closeSync(out); }
        }
        pax = {};
      }
      at += Math.ceil(size / 512) * 512;
    }
  } finally { fs.closeSync(fd); }
  // git archive skips submodules; refuse rather than pretending they were copied.
  const tree = spawnSync('git', ['ls-tree', '-r', '-z', base], { cwd: root, env: closedGitEnv(env), encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
  if (tree.error || tree.status !== 0 || tree.stdout.split('\0').some(row => /^(120000|160000) /.test(row))) bad('unsupported-base-link-or-submodule');
  for (const row of tree.stdout.split('\0').filter(Boolean)) {
    const m = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/s.exec(row);
    if (!m) bad('unsupported-base-object');
    const bytes = read(dest, m[3], 128 * 1024 * 1024);
    const blob = crypto.createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (blob !== m[2]) bad('archive-is-not-exact-base');
  }
}
module.exports = { read, readJson, writeJson, cleanEnv, snapshot, digest };
