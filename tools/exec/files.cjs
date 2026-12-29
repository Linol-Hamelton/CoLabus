'use strict';
const path = require('node:path');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { decode } = require('../../.ai/bin/lib/text-safe.cjs');
const MAX_FILE = 200000;
const fail = code => { throw Object.assign(new Error(code), { code }); };
const { fileName: name } = require('../../.ai/bin/lib/plan-contract.cjs');
function file(root, rel) {
  name(rel);
  const got = safe.realInside(root, rel, { refuseHardlinks: true });
  if (!got.ok || (got.exists && got.type !== 'file')) fail('scope-violation');
  return got;
}
function read(root, rel) {
  const got = file(root, rel);
  if (!got.exists) return null;
  const r = safe.readFileGuarded(root, got.real, { maxBytes: MAX_FILE });
  if (!r.ok) fail('file-unreadable');
  const d = decode(r.bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'report' });
  if (!d.ok) fail('invalid-text');
  return r.bytes.toString('utf8');
}
function write(root, rel, content) {
  if (typeof content !== 'string' || !content.isWellFormed() || Buffer.byteLength(content) > MAX_FILE) fail('file-budget');
  const bytes = Buffer.from(content);
  if (!decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'report' }).ok) fail('invalid-text');
  file(root, rel);
  const parent = path.posix.dirname(rel);
  if (parent !== '.') mkdir(root, parent);
  const r = safe.writeAtomicGuarded(path.join(root, rel), bytes, { root });
  if (!r.ok || r.closeError) fail('scope-violation');
}
function mkdir(root, rel) {
  name(rel);
  let prefix = '';
  for (const part of rel.split('/')) {
    prefix += (prefix ? '/' : '') + part;
    if (!safe.mkdirGuarded(root, prefix).ok) fail('scope-violation');
  }
  return path.join(root, rel);
}
function validateCard(root, c, context = {}) {
  if (Array.isArray(c?.writeScope)) for (const rel of c.writeScope) file(root, rel);
  require('../../.ai/bin/lib/plan-contract.cjs').assertCard(c, { ...context, root });
  for (const rel of [...c.writeScope, ...c.readHints, ...c.protected]) file(root, rel);
  return c;
}
function snapshot(root, paths) { return Object.fromEntries(paths.map(p => [p, read(root, p)])); }
function unchanged(root, before) { return Object.entries(before).every(([p, content]) => read(root, p) === content); }
function patch(before, after) {
  let out = '';
  for (const [p, old] of Object.entries(before)) {
    const next = after[p];
    if (old === next) continue;
    const lines = s => s === null || s === '' ? [] : s.replace(/\n$/, '').split('\n');
    const a = lines(old), b = lines(next);
    out += `diff --git a/${p} b/${p}\n${old === null ? 'new file mode 100644\n' : ''}--- ${old === null ? '/dev/null' : 'a/' + p}\n+++ b/${p}\n@@ -${a.length ? 1 : 0},${a.length} +${b.length ? 1 : 0},${b.length} @@\n`;
    for (const [sign, list, raw] of [['-', a, old], ['+', b, next]]) {
      out += list.map(l => sign + l + '\n').join('');
      if (list.length && !raw.endsWith('\n')) out += '\\ No newline at end of file\n';
    }
  }
  return out;
}
module.exports = { MAX_FILE, fail, name, file, read, write, mkdir, validateCard, snapshot, unchanged, patch };
