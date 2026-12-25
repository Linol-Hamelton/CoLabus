'use strict';
// The registry snapshot of a launch. A launch reads the client registry ONCE: the owner's file at the host root of the
// launched worktree (client-registry.cjs: the main checkout of the repository that worktree belongs to). Every reader
// of that launch (the presence of the client, the effort, the invocation, the command timeout, the fallback route)
// is handed this one object, so two readers never see two states of the file and no reader stands in the registry
// of the kernel's own checkout, of the working directory or of a sample for the one of the target host.
// The snapshot remembers where it came from: the file, the host root and the sha256 of the bytes it was parsed from.
// A real launch compares those bytes again before it starts the client (changed), and the identity is the registry
// part of what a launch was checked against.
const crypto = require('node:crypto');
const path = require('node:path');
const clientRegistry = require('./client-registry.cjs');
const safe = require('./path-safe.cjs');

const origin = new WeakMap(); // the registry object of a snapshot -> { file, root, sha256 }
const selection = new WeakMap(); // an explicit file override; undefined keeps host-root resolution
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

// The guarded bytes of the registry of the host root of `worktree`. A missing worktree argument is refused by name:
// the default root of client-registry.cjs (the module's own checkout) is the standalone default of that module and
// never the root of a launch.
function bytesOf(worktree, file) {
  if (typeof worktree !== 'string' || !worktree.trim()) throw Object.assign(new Error('CLIENT_REGISTRY_ROOT_UNNAMED a launch names the worktree whose host registry it reads; no other registry stands in for it'), { code: 'CLIENT_REGISTRY_ROOT_UNNAMED' });
  const r = clientRegistry.resolve(file, path.resolve(worktree));
  if (!r.guard.exists) throw clientRegistry.failure('CLIENT_REGISTRY_MISSING', r.file, r.root);
  const got = safe.readFileGuarded(r.boundary, r.file, { maxBytes: clientRegistry.MAX_BYTES });
  if (!got.ok) throw clientRegistry.failure('CLIENT_REGISTRY_UNSAFE', r.file, r.root);
  return { bytes: got.bytes, file: r.file, root: r.root };
}

// -> the registry of the target host, parsed and validated from one read. Throws the typed failure of
// client-registry.cjs (CLIENT_REGISTRY_MISSING with the init command of that host, _UNSAFE, _JSON, _SCHEMA).
function take(worktree, validate, file) {
  const read = bytesOf(worktree, file);
  const registry = clientRegistry.parse(read.bytes, read.file, read.root, validate);
  origin.set(registry, Object.freeze({ file: read.file, root: read.root, sha256: sha256(read.bytes) }));
  selection.set(registry, file === undefined || file === null ? undefined : read.file);
  return registry;
}

// Where a snapshot came from, or null for a registry object that was handed in (a caller that injects its own
// registry object is its own source; nothing is read for it).
const identity = registry => (registry && typeof registry === 'object' && origin.get(registry)) || null;

// The file of a snapshot as it is now, against the bytes the snapshot was parsed from.
// -> null when the bytes are the same (or the registry was handed in), else { code, file, was, now }.
function changed(registry) {
  const id = identity(registry);
  if (!id) return null;
  let now = null;
  try { now = sha256(bytesOf(id.root, selection.get(registry)).bytes); } catch (error) { now = String((error && error.code) || 'CLIENT_REGISTRY_UNSAFE'); }
  return now === id.sha256 ? null : { code: 'CLIENT_REGISTRY_CHANGED', file: id.file, was: id.sha256, now };
}

function assertCurrent(registry) {
  const difference = changed(registry);
  if (difference) throw Object.assign(new Error(`CLIENT_REGISTRY_CHANGED file=${JSON.stringify(difference.file)}; repeat the launch preflight`), difference);
}

module.exports = { take, identity, changed, assertCurrent };
