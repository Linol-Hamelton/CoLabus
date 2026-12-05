'use strict';

// The host registry is owner state; installers ship only its sample. Its one Git question is where the host root is.
const fs = require('node:fs');
const path = require('node:path');
const safe = require('./path-safe.cjs');
const text = require('./text-safe.cjs');
const RELATIVE = '.ai/docs/clients.json';
const MODULE_ROOT = path.resolve(__dirname, '../../..');
const MAX_BYTES = 4 * 1024 * 1024;

function failure(code, file, root, git) {
  const recovery = code === 'CLIENT_UNAVAILABLE' ? 'register and verify the client in this host registry'
    : code === 'CLIENT_REGISTRY_HOST_ROOT_UNKNOWN' ? `repair the Git repository of this folder (git: ${JSON.stringify(git)}), for example git worktree repair from its main checkout`
      : `node .ai/bin/protocol.cjs registry init --root ${JSON.stringify(root)}`;
  return Object.assign(new Error(`${code} file=${JSON.stringify(file)}; recovery=${recovery}`), { code, file, root });
}

// The client registry of a project is the owner's file of this machine at its HOST ROOT: the main checkout of the
// repository the named folder belongs to (repo-paths hostRoot, from the shared Git directory). Every linked worktree of
// the project, existing or not yet created, and every subfolder therefore reads the one file the owner's init command
// created; a folder outside any repository is its own host root. A linked worktree or a commit never supplies the
// registry: the tree under review must not choose what a launch runs. Neither the environment overrides of that helper
// nor the caller's GIT_* location variables are inputs here, so the host root is a fact of the repository on this
// machine; a folder inside a repository whose host root git cannot name refuses by name instead of standing in for it.
function hostRoot(root) {
  const host = require('../repo-paths.cjs').hostRoot(root);
  if (!host.ok) throw failure('CLIENT_REGISTRY_HOST_ROOT_UNKNOWN', host.folder, host.folder, host.message);
  return path.resolve(host.root);
}

function resolve(file, root = MODULE_ROOT) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw failure('CLIENT_REGISTRY_UNSAFE', RELATIVE, String(root));
  const explicit = file !== undefined && file !== null;
  root = explicit ? path.resolve(root) : hostRoot(path.resolve(root));
  if (explicit && (typeof file !== 'string' || !file)) throw failure('CLIENT_REGISTRY_UNSAFE', RELATIVE, root);
  const absolute = path.resolve(root, explicit ? file : RELATIVE);
  // An explicit file is an override, including a file outside the project. Guard
  // its entire path from the volume root so a redirected ancestor cannot hide.
  const boundary = explicit ? path.parse(absolute).root : root;
  const guard = safe.realInside(boundary, absolute, { refuseHardlinks: true });
  if (!guard.ok || (guard.exists && guard.type !== 'file')) throw failure('CLIENT_REGISTRY_UNSAFE', absolute, root);
  return { root, file: absolute, boundary, guard };
}

function read(file, root, validate) {
  const r = resolve(file, root);
  if (!r.guard.exists) throw failure('CLIENT_REGISTRY_MISSING', r.file, r.root);
  const snapshot = safe.readFileGuarded(r.boundary, r.file, { maxBytes: MAX_BYTES });
  if (!snapshot.ok) throw failure('CLIENT_REGISTRY_UNSAFE', r.file, r.root);
  return parse(snapshot.bytes, r.file, r.root, validate);
}

// The one parser of registry bytes.
function parse(bytes, file, root, validate) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > MAX_BYTES) throw failure('CLIENT_REGISTRY_UNSAFE', file, root);
  let obj;
  try {
    const decoded = text.decode(bytes, { bom: 'refuse', crlf: 'normalise' });
    if (!decoded.ok) throw Error('encoding');
    obj = text.parseJsonUnique(decoded.text);
  } catch { throw failure('CLIENT_REGISTRY_JSON', file, root); }
  try {
    if (!obj || obj.schema !== 'clients/1' || !obj.clients || typeof obj.clients !== 'object' || Array.isArray(obj.clients)) throw Error('schema');
    if (validate) validate(obj);
  } catch { throw failure('CLIENT_REGISTRY_SCHEMA', file, root); }
  return obj;
}

function init(root) {
  // The owner must name the host. cwd and the installed module are never init inputs; the file is created at the
  // host root of the named folder, the one place every launch of the project reads.
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw failure('CLIENT_REGISTRY_UNSAFE', RELATIVE, String(root));
  let r = resolve(undefined, root);
  if (r.guard.exists) throw failure('CLIENT_REGISTRY_EXISTS', r.file, r.root);
  for (const dir of ['.ai', '.ai/docs']) {
    const made = safe.mkdirGuarded(r.root, dir);
    if (!made.ok) throw failure('CLIENT_REGISTRY_UNSAFE', r.file, r.root);
  }
  r = resolve(undefined, root);
  const created = safe.withDirectoryPinned(path.dirname(r.file), () => {
    const current = resolve(undefined, root);
    if (current.guard.exists) return { ok: false, code: 'CLIENT_REGISTRY_EXISTS' };
    let fd;
    try {
      fd = fs.openSync(current.file, 'wx', 0o600);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return { ok: false, code: 'CLIENT_REGISTRY_UNSAFE' };
      fs.writeFileSync(fd, '{\n  "schema": "clients/1",\n  "clients": {}\n}\n', 'utf8');
      fs.fsyncSync(fd);
      return { ok: true };
    } catch (error) { return { ok: false, code: error.code === 'EEXIST' ? 'CLIENT_REGISTRY_EXISTS' : 'CLIENT_REGISTRY_UNSAFE' }; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  });
  if (!created.ok) throw failure(created.code || 'CLIENT_REGISTRY_UNSAFE', r.file, r.root);
  read(undefined, root);
  return r.file;
}

// The refusal names the file of the host root the snapshot came from, whatever tree the caller launches in.
function requireClient(registry, client, root = MODULE_ROOT) {
  if (!registry?.clients || !Object.hasOwn(registry.clients, client) || registry.clients[client].present !== true) {
    const host = typeof root === 'string' && path.isAbsolute(root) ? hostRoot(root) : String(root);
    throw failure('CLIENT_UNAVAILABLE', path.join(host, RELATIVE), host);
  }
  return registry.clients[client];
}

module.exports = { RELATIVE, MODULE_ROOT, MAX_BYTES, hostRoot, resolve, read, parse, init, failure, requireClient };
