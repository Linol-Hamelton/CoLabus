'use strict';
// Installation provenance is the installed protocol-manifest: managed plus
// contentDigest. State/integration files are the host's, not hash-owned copies.
// No helper process, cache, lock, temp file or output file is created here.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const safe = require('./path-safe.cjs');
const text = require('./text-safe.cjs');
const { requireVersion } = require('./protocol-version.cjs');
const fail = code => { throw Object.assign(Error(code), { code }); };
const relative = p => typeof p === 'string' && p.length > 0 && !path.isAbsolute(p) &&
  !p.includes('\\') && p.split('/').every(s => !safe.segmentProblem(s));

function guarded(root, rel) {
  if (!relative(rel)) fail('KERNEL_FILES_RECORD_PATH');
  const got = safe.realInside(root, rel, { refuseHardlinks: true });
  if (!got.ok) fail('KERNEL_FILES_UNSAFE_PATH');
  return got;
}
// File identity is checked before, through and after the descriptor read.
function read(root, rel, contents = false) {
  const got = guarded(root, rel);
  if (!got.exists) return { bytes: 0, missing: true };
  if (got.type !== 'file') return { bytes: 0, wrongType: true };
  const before = fs.lstatSync(got.real, { bigint: true });
  const fd = fs.openSync(got.real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
  try {
    const first = fs.fstatSync(fd, { bigint: true });
    if (!first.isFile() || first.nlink !== 1n || !same(first, before)) fail('KERNEL_FILES_FILE_CHANGED');
    if (contents && first.size > 2n * 1024n * 1024n) fail('KERNEL_FILES_RECORD_TOO_LARGE');
    const hash = crypto.createHash('sha256'); const chunks = []; const buffer = Buffer.alloc(65536);
    let bytes = 0;
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) {
      bytes += n; hash.update(buffer.subarray(0, n));
      if (contents) chunks.push(Buffer.from(buffer.subarray(0, n)));
      if (BigInt(bytes) > first.size) fail('KERNEL_FILES_FILE_CHANGED');
    }
    const after = guarded(root, rel);
    if (!after.exists || after.real !== got.real || !same(first, fs.fstatSync(fd, { bigint: true })) ||
        !same(first, fs.lstatSync(after.real, { bigint: true })) || BigInt(bytes) !== first.size) fail('KERNEL_FILES_FILE_CHANGED');
    return { bytes, digest: `sha256:${hash.digest('hex')}`, ...(contents ? { contents: Buffer.concat(chunks) } : {}) };
  } finally { fs.closeSync(fd); }
}

function listing(root) {
  root = path.resolve(root);
  const checked = safe.realInside(path.parse(root).root, root, { allowRoot: true });
  if (!checked.ok || checked.type !== 'dir') fail('KERNEL_FILES_UNSAFE_ROOT');
  const record = read(root, 'protocol-manifest.json', true);
  if (record.missing) fail('KERNEL_FILES_NO_INSTALLATION_RECORD');
  if (!record.contents) fail('KERNEL_FILES_INVALID_INSTALLATION_RECORD');
  const decoded = text.decode(record.contents, { bom: 'refuse', crlf: 'normalise' });
  if (!decoded.ok) fail('KERNEL_FILES_INVALID_INSTALLATION_RECORD');
  let manifest;
  try { manifest = text.parseJsonUnique(decoded.text); } catch { fail('KERNEL_FILES_INVALID_INSTALLATION_RECORD'); }
  if (!manifest || manifest.role !== 'installed' || !Array.isArray(manifest.managed) ||
      !manifest.contentDigest || typeof manifest.contentDigest !== 'object' || Array.isArray(manifest.contentDigest)) fail('KERNEL_FILES_NO_INSTALLATION_RECORD');
  requireVersion(manifest.protocolVersion);
  if (!manifest.managed.every(relative) || new Set(manifest.managed).size !== manifest.managed.length ||
      Object.entries(manifest.contentDigest).some(([p, h]) => !manifest.managed.includes(p) || !/^sha256:[a-f0-9]{64}$/.test(h))) fail('KERNEL_FILES_INVALID_INSTALLATION_RECORD');
  const groups = Object.fromEntries(['unchanged', 'changed', 'project'].map(k => [k, { count: 0, bytes: 0, files: [] }]));
  const add = (group, item) => { group.files.push(item); group.count++; group.bytes += item.bytes; };
  const known = new Set(manifest.managed);
  for (const p of [...known].sort()) {
    const file = read(root, p);
    const unchanged = Boolean(file.digest && file.digest === manifest.contentDigest[p]);
    add(groups[unchanged ? 'unchanged' : 'changed'], { path: p, bytes: file.bytes,
      ...(file.missing ? { reason: 'missing' } : file.wrongType ? { reason: 'not-file' } : !manifest.contentDigest[p] ? { reason: 'no-recorded-hash' } : {}) });
  }
  // Kernel folders are taken from the recorded paths, never a scan of the host
  // root or its Git metadata. Unknown links are listed without following them.
  const folders = [...new Set([...known, ...(manifest.integration || [])]
    .filter(p => relative(p) && p.includes('/') && p.split('/')[0] !== '.git')
    .map(p => p.split('/')[0]))].sort();
  function walk(rel) {
    const g = safe.realInside(root, rel);
    if (!g.ok) fail('KERNEL_FILES_UNSAFE_PATH');
    if (!g.exists || g.type !== 'dir') return;
    for (const entry of fs.readdirSync(g.real, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = `${rel}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        if (!known.has(p)) add(groups.project, { path: p, bytes: 0, reason: 'link-not-followed' });
      } else if (entry.isDirectory()) walk(p);
      else if (!known.has(p)) { const r = read(root, p); add(groups.project, { path: p, bytes: r.bytes }); }
    }
  }
  for (const folder of folders) walk(folder);
  return { schema: 'kernel-files/1', kernelVersion: manifest.protocolVersion, groups };
}

function main(argv, log = console.log) {
  if (![2, 3].includes(argv.length) || argv[0] !== '--root' || !argv[1] ||
      (argv.length === 3 && argv[2] !== '--json')) { log('Usage: kernel-files --root HOST [--json]. Read only. Removal is planned for 2.0.4.'); return 2; }
  try {
    const result = listing(argv[1]);
    if (argv.includes('--json')) log(JSON.stringify(result));
    else {
      log(`Kernel ${result.kernelVersion}; read only; removal is planned for 2.0.4.`);
      for (const [name, group] of Object.entries(result.groups)) {
        log(`${name}: ${group.count} files, ${group.bytes} bytes`);
        for (const file of group.files) log(`  ${file.path} (${file.bytes} bytes${file.reason ? `, ${file.reason}` : ''})`);
      }
    }
    return 0;
  } catch (e) { log(e.code?.startsWith('KERNEL_FILES_') ? e.code : 'KERNEL_FILES_RECORD_UNREADABLE'); return 2; }
}
module.exports = { listing, main };
