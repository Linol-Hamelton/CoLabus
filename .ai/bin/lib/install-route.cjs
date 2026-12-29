'use strict';
// Installation capabilities belong to the installation, never to the caller's cwd.
const path = require('node:path');
const crypto = require('node:crypto');
const safe = require('./path-safe.cjs');
const textSafe = require('./text-safe.cjs');
const ROOT = path.resolve(__dirname, '..', '..', '..');
const PROFILES = Object.freeze(['source', 'base', 'pilot', 'product']);
const ROOTS = Object.freeze(['.ai/bin/protocol-decompose.cjs', '.ai/bin/ops-tools/author-launch.cjs', '.ai/bin/launch-record.cjs', '.ai/bin/protocol-dispatch.cjs']);
const DATA = Object.freeze(['.ai/bin/ops-tools/ops-tools.config.json', '.ai/bin/ops-tools/seat-caps.json', '.ai/bin/lib/read-handle.cs']);
const REQUIRED = Object.freeze([...ROOTS, ...DATA, '.ai/bin/lib/install-route.cjs', '.ai/bin/protocol-dispatch/registry.cjs', '.ai/bin/protocol-dispatch/clients.cjs',
  '.ai/bin/protocol-dispatch/executor.cjs', '.ai/bin/protocol-failover.cjs', '.ai/bin/lib/seat-marker.cjs',
  '.ai/bin/accounting/lib/quota-reset.cjs', 'docs/ops/launch-wrapper.cjs', 'docs/ops/cert-launch.cjs']);
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const excluded = file => ['protocol-manifest.json', 'AGENTS.md', 'CLAUDE.md', '.ai/docs/clients.json'].includes(file);
const relative = file => typeof file === 'string' && /^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/.test(file) && !file.split('/').some(p => p === '.' || p === '..');
const sha256 = bytes => 'sha256:' + crypto.createHash('sha256').update(bytes).digest('hex');
function read(root, file) {
  const got = safe.readFileGuarded(root, path.join(root, file), { refuseHardlinks: true, maxBytes: 16 * 1024 * 1024 });
  if (!got.ok) throw Error('INSTALL_RUNTIME_INCOMPLETE');
  return got.bytes;
}
function rowsValid(rows) {
  return Array.isArray(rows) && rows.length > 0 && new Set(rows.map(r => r?.path)).size === rows.length
    && rows.every(r => r && Object.keys(r).sort().join(',') === 'path,sha256' && relative(r.path) && !excluded(r.path) && DIGEST.test(r.sha256));
}
function makeRuntime(files, readBytes) {
  const rows = [...new Set(files)].filter(file => !excluded(file)).sort().map(file => {
    if (!relative(file)) throw Error('INSTALL_RUNTIME_INCOMPLETE');
    const bytes = readBytes(file);
    if (bytes === null || bytes === undefined) throw Error('INSTALL_RUNTIME_INCOMPLETE');
    return { path: file, sha256: sha256(bytes) };
  });
  if (!rowsValid(rows) || REQUIRED.some(file => !rows.some(r => r.path === file))) throw Error('INSTALL_RUNTIME_INCOMPLETE');
  return { schema: 'install-runtime/1', files: rows };
}
function runtimeComplete(root, manifest) {
  const runtime = manifest.runtimeClosure;
  if (!runtime || runtime.schema !== 'install-runtime/1' || !rowsValid(runtime.files)
      || REQUIRED.some(file => !runtime.files.some(r => r.path === file))) return false;
  try {
    const bytes = new Map();
    const ownershipKey = file => process.platform === 'win32' ? file.toLowerCase() : file;
    const hostOwned = new Set((manifest.selection?.hostOwned || []).map(ownershipKey));
    for (const row of runtime.files) {
      if (hostOwned.has(ownershipKey(row.path))) return false;
      const content = read(root, row.path);
      if (sha256(content) !== row.sha256) return false;
      bytes.set(row.path, content);
    }
    return literalComplete(bytes, new Set(manifest.selection?.hostOwned || []));
  } catch { return false; }
}
// Independently walk literal import edges: editing the declaration cannot hide
// a missing transitive dependency. Computed branches have installer carriers.
function literalComplete(bytes, hostOwned) {
  const queue = [...ROOTS], seen = new Set();
  while (queue.length) {
    const file = queue.shift();
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(?:cjs|js|mjs)$/.test(file)) continue;
    for (const match of bytes.get(file).toString('utf8').matchAll(/\brequire\(\s*(['"])(\.{1,2}(?:\/[^'"]*)?)\1\s*\)/g)) {
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(file), match[2]));
      const external = file => relative(file) && file.endsWith('.json') && hostOwned.has(file);
      const target = [base, base + '.cjs', base + '.js', base + '.json', base + '/index.cjs', base + '/index.js'].find(p => bytes.has(p) || external(p));
      if (!target) return false;
      if (external(target)) continue;
      queue.push(target);
    }
  }
  return true;
}
function repair(route) {
  return route === 'pilot' ? 'restore corrupted ownership manifests from installation backups; run docs/ops/pilot-install.cjs --update --target HOST from a source checkout; see docs/ops/PILOT-INSTALL.md'
    : 'reinstall or update from the product using docs/ops/kernel-install.cjs';
}
function verifyLegacyKit(root, relativeKit = 'docs/ops/pilot-kit/KIT-MANIFEST.json') {
  try {
    const kit = textSafe.parseJsonUnique(new TextDecoder('utf-8', { fatal: true }).decode(read(root, relativeKit)));
    if (kit.schema !== 'pilot-kit-manifest/1' || !/^[a-f0-9]{40}$/.test(kit.sourceSha) || !Array.isArray(kit.layers) || !rowsValid(kit.files)) return false;
    const rows = (kit.layers || []).flatMap(layer => layer.files || []);
    const mirror = (kit.files || []).map(row => ({ path: path.posix.join(path.posix.dirname(relativeKit), row.path), sha256: row.sha256 }));
    return rowsValid(rows) && rowsValid(mirror) && [...rows, ...mirror].every(row => sha256(read(root, row.path)) === row.sha256);
  } catch { return false; }
}

function profileAt(root = ROOT) {
  let manifest;
  try { manifest = textSafe.parseJsonUnique(new TextDecoder('utf-8', { fatal: true }).decode(read(root, 'protocol-manifest.json'))); }
  catch { return { ok: false, code: 'INSTALL_PROFILE_INVALID', route: 'unknown' }; }
  if (!manifest || !['source', 'installed'].includes(manifest.role)) return { ok: false, code: 'INSTALL_PROFILE_INVALID', route: 'unknown' };
  const route = Object.hasOwn(manifest, 'installProfile') ? manifest.installProfile : manifest.role === 'source' ? 'source' : 'base';
  if (!PROFILES.includes(route) || (route === 'source' && manifest.role !== 'source') || (manifest.role === 'source' && !['source', 'product'].includes(route))) {
    return { ok: false, code: 'INSTALL_PROFILE_INVALID', route: 'unknown' };
  }
  return { ok: true, route, manifest };
}

function launchRefusal(root = ROOT) {
  const state = profileAt(root);
  if (!state.ok) return `${state.code} route=unknown operation=launch; repair=reinstall using the owning installer`;
  if (state.route === 'base') {
    return 'INSTALL_ROUTE_UNSUPPORTED route=base operation=launch; supported=pilot,product; repair=install the pilot kit from a source checkout following docs/ops/PILOT-INSTALL.md, or install the product';
  }
  if (state.route !== 'source' && !runtimeComplete(root, state.manifest)) {
    return `INSTALL_RUNTIME_INCOMPLETE route=${state.route} operation=launch; repair=${repair(state.route)}`;
  }
  return null;
}

// The base installer owns the base closure. Pilot extensions keep their separate
// provenance; a new base leaf takes ownership only of that exact path.
function baseUpdate(source, current, sourceRoot) {
  const sourceProfile = Object.hasOwn(source, 'installProfile') ? source.installProfile : source.role === 'source' ? 'source' : null;
  if (!['source', 'product'].includes(sourceProfile)) throw Error('INSTALL_PROFILE_INVALID');
  const prior = current && Object.hasOwn(current, 'installProfile') ? current.installProfile : 'base';
  if (!['base', 'pilot', 'product'].includes(prior)) throw Error('INSTALL_PROFILE_INVALID');
  if (prior === 'pilot') {
    const ext = current.runtimeExtension;
    if (!ext || ext.schema !== 'pilot-extension/1' || !rowsValid(ext.files)
        || !current.runtimeClosure || !rowsValid(current.runtimeClosure.files)) throw Error('INSTALL_RUNTIME_INCOMPLETE route=pilot; repair=' + repair('pilot'));
    const managed = new Set(source.managed || []);
    const host = new Set(source.selection?.hostOwned || []);
    const files = current.runtimeClosure.files.filter(r => !host.has(r.path)).map(r => managed.has(r.path) ? { path: r.path, sha256: sha256(read(sourceRoot, r.path)) } : r);
    for (const file of REQUIRED) if (managed.has(file) && !files.some(r => r.path === file)) files.push({ path: file, sha256: sha256(read(sourceRoot, file)) });
    return { installProfile: 'pilot', runtimeClosure: { schema: 'install-runtime/1', files: files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) },
      runtimeExtension: { schema: 'pilot-extension/1', files: ext.files.filter(r => !managed.has(r.path) && !host.has(r.path)) } };
  }
  if (sourceProfile === 'product') {
    if (!source.runtimeClosure || !rowsValid(source.runtimeClosure.files)) throw Error('INSTALL_RUNTIME_INCOMPLETE route=product; repair=' + repair('product'));
    return { installProfile: 'product', runtimeClosure: source.runtimeClosure };
  }
  if (prior === 'product') throw Error('INSTALL_RUNTIME_INCOMPLETE route=product; repair=' + repair('product'));
  return { installProfile: 'base' };
}

// The supplying installation owns the capability. A target worktree and the
// caller's cwd cannot turn a base runtime into a source, pilot or product runtime.
function launchCheck() {
  return launchRefusal();
}
function sourceRefusal(operation, root = ROOT) {
  const state = profileAt(root);
  if (!state.ok) return `${state.code} route=unknown operation=${operation}; repair=reinstall using the owning installer`;
  return state.route === 'source' ? null : `INSTALL_ROUTE_UNSUPPORTED route=${state.route} operation=${operation}; repair=run this source operation from a source checkout`;
}

module.exports = { ROOT, ROOTS, DATA, REQUIRED, PROFILES, profileAt, launchRefusal, launchCheck, sourceRefusal, makeRuntime, rowsValid, runtimeComplete, baseUpdate, verifyLegacyKit };
