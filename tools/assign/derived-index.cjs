'use strict';
// A derived, guarded index of the files of one runtime directory (LAUNCH-INTAKE-SPEED lis1 and lis2): each file name maps to
// the identity, size and times of the file a value was derived from (the fstat of the descriptor its bytes were read from) and
// to that value. An entry is used only while an lstat of the name shows that very file: a regular file with one link, no link
// or reparse point, inode not 0, the same device, inode, size, mtime and ctime; any other file is read guarded again
// (readFileGuarded, the read-handle helper) and its entry replaced. The index is derived data: it is itself read guarded and
// bound to the real path of its root; an unreadable, foreign or malformed index, or a malformed entry, is dropped and rebuilt,
// never a reason to call anything unknown. A file that cannot be read guarded, or whose bytes derive() refuses, is never
// indexed, so it is read again (and refused again) every time. A value that does not survive JSON unchanged (a -0, a number
// out of range) is returned but never indexed. The index is written only where the caller allows: into the root when
// opts.write is true, or into opts.dir (under a name bound to the real root), never anywhere else.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');

const KEY = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
const keyOf = st => Object.fromEntries(KEY.map(k => [k, String(st[k])]));
const INDEX_MAX = 64 * 1024 * 1024;
const jsonSafe = v => { try { return isDeepStrictEqual(JSON.parse(JSON.stringify(v)), v); } catch { return false; } };

// open(root, opts) -> { get(file), save() }
//   opts.name    the index file name in root, e.g. launch-round-index.json; in opts.dir it becomes <stem>-<sha256(real root)/16>.json
//   opts.schema  the schema tag of the index document
//   opts.maxBytes the read cap of one indexed file
//   opts.maxIndexBytes the read cap of the index itself (default 64 MB)
//   opts.appendOnly true: the files only grow (path-safe readFileGuarded appendOnly), the entry is keyed by the size read
//   opts.derive(bytes, file, previous) the value of the bytes of one file; undefined refuses the file (never indexed). previous is
//                the value the index holds of an earlier state of the file, if any: derive proves itself what of it still stands
//   opts.valid(value) the shape a stored value must have to be used
//   opts.field   the name of the value in an entry (default value; the round index of lis1 calls it fact)
//   opts.present an optional Set of the files of the root: entries of other files are dropped; without it an entry of a file
//                that was not asked and no longer exists is dropped at save
//   opts.write   true: the index may be written into the root;  opts.dir: the index is written there instead
// get(file) is the value of the file, or undefined when it cannot be read guarded or derive() refused it.
function open(root, opts) {
  const abs = path.resolve(root);
  const where = safe.realInside(path.parse(abs).root, abs, { allowRoot: true });
  const real = where.ok && where.type === 'dir' ? where.real : null;
  const field = opts.field || 'value';
  const dir = opts.dir ? path.resolve(opts.dir) : abs;
  const name = opts.dir && real ? `${opts.name.replace(/\.json$/, '')}-${crypto.createHash('sha256').update(real).digest('hex').slice(0, 16)}.json` : opts.name;
  let entries = Object.create(null);
  if (real) {
    const g = fs.existsSync(path.join(dir, name)) ? safe.readFileGuarded(dir, name, { maxBytes: opts.maxIndexBytes || INDEX_MAX }) : { ok: false };
    try {
      const doc = g.ok ? parseJsonUnique(g.bytes.toString('utf8')) : null;
      if (doc && doc.schema === opts.schema && doc.root === real && doc.entries && typeof doc.entries === 'object' && !Array.isArray(doc.entries)) {
        for (const [file, e] of Object.entries(doc.entries)) {
          if (e && typeof e === 'object' && KEY.every(k => typeof e[k] === 'string' && /^\d{1,40}$/.test(e[k])) && Object.hasOwn(e, field) && opts.valid(e[field])) entries[file] = e;
        }
      }
    } catch { entries = Object.create(null); }
  }
  const next = Object.create(null), asked = new Set();
  let changed = false;
  for (const file of Object.keys(entries)) {
    if (!opts.present || opts.present.has(file)) next[file] = entries[file];
    else changed = true;
  }
  const lstat = file => { try { return fs.lstatSync(path.join(real, file), { bigint: true }); } catch { return null; } };
  const current = file => {
    const e = next[file];
    if (!e || !real) return false;
    const st = lstat(file);
    return Boolean(st) && st.isFile() && !st.isSymbolicLink() && st.nlink === 1n && st.ino !== 0n && KEY.every(k => String(st[k]) === e[k]);
  };
  return {
    get(file) {
      asked.add(file);
      if (current(file)) return next[file][field];
      const g = safe.readFileGuarded(abs, file, { maxBytes: opts.maxBytes, ...(opts.appendOnly ? { appendOnly: true } : {}) });
      if (!g.ok) return undefined;
      const value = opts.derive(g.bytes, file, next[file]?.[field]);
      if (value === undefined) return undefined;
      if (jsonSafe(value)) { next[file] = { ...keyOf(g.st), [field]: value }; changed = true; }
      return value;
    },
    save() {
      if (!real || !(opts.write || opts.dir)) return;
      if (!opts.present) {
        for (const file of Object.keys(next)) if (!asked.has(file) && !lstat(file)) { delete next[file]; changed = true; }
      }
      if (!changed) return;
      const bytes = Buffer.from(JSON.stringify({ schema: opts.schema, root: real, entries: next }));
      try { safe.writeAtomicGuarded(path.join(dir, name), bytes, { root: dir }); } catch { /* derived data: the next run rebuilds it */ }
    },
  };
}

module.exports = { open, KEY };
