'use strict';

// The host registry is owner state; an installer may create its empty skeleton. Its one Git question is where the host root is.
const fs = require('node:fs');
const path = require('node:path');
const safe = require('./path-safe.cjs');
const text = require('./text-safe.cjs');
const RELATIVE = '.ai/docs/clients.json';
const MODULE_ROOT = path.resolve(__dirname, '../../..');
const MAX_BYTES = 4 * 1024 * 1024;

function failure(code, file, root, git) {
  const recoveryRoot = typeof root === 'string' && root.trim() ? path.resolve(root) : root;
  const recovery = code === 'CLIENT_REGISTRY_EXISTS' ? `node .ai/bin/protocol.cjs registry check --root ${JSON.stringify(recoveryRoot)}`
    : ['CLIENT_REGISTRY_JSON', 'CLIENT_REGISTRY_SCHEMA'].includes(code)
      ? `repair ${JSON.stringify(file)} using the clients/1 example in docs/product/LAUNCH.md section 2; then node .ai/bin/protocol.cjs registry check --root ${JSON.stringify(recoveryRoot)}`
    : code === 'CLIENT_UNAVAILABLE' ? 'register and verify the client in this host registry'
    : code === 'CLIENT_REGISTRY_HOST_ROOT_UNKNOWN' ? `repair the Git repository of this folder (git: ${JSON.stringify(git)}), for example git worktree repair from its main checkout`
      : `node .ai/bin/protocol.cjs registry init --root ${JSON.stringify(recoveryRoot)}`;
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

// Shared by the standalone CLI and dispatch. Base installs do not ship dispatch.
function validateRegistry(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('registry must be a JSON object');
  }
  for (const k of Object.keys(obj)) {
    if (k !== 'schema' && k !== 'clients') throw new Error(`unknown registry top-level key "${k}"`);
  }
  if (obj.schema !== 'clients/1') {
    throw new Error(`unsupported registry schema "${obj.schema}"`);
  }
  if (!obj.clients || typeof obj.clients !== 'object' || Array.isArray(obj.clients)) {
    throw new Error('registry.clients must be an object');
  }
  const requiredClientKeys = [
    'binary', 'present', 'version', 'verifiedOn', 'source',
    'command', 'model', 'effort', 'env', 'resume', 'usage', 'failureModes'
  ];
  for (const [cName, cCfg] of Object.entries(obj.clients)) {
    if (!cCfg || typeof cCfg !== 'object' || Array.isArray(cCfg)) {
      throw new Error(`client "${cName}" must be an object`);
    }
    for (const req of requiredClientKeys) {
      if (!(req in cCfg)) throw new Error(`client "${cName}" missing required key "${req}"`);
    }
    if (typeof cCfg.binary !== 'string') throw new Error(`client "${cName}".binary must be string`);
    if (typeof cCfg.present !== 'boolean') throw new Error(`client "${cName}".present must be boolean`);
    if (!Array.isArray(cCfg.command)) throw new Error(`client "${cName}".command must be array`);
    require('./client-command-timeout.cjs').forConfig(cCfg);
  }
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

// Installer bootstrap may accept its empty skeleton without rewriting it.
// The explicit owner CLI uses exclusive init so concurrent/existing state always refuses.
function ensureEmpty(root, validate) {
  try { return { file: init(root), created: true }; }
  catch (error) {
    if (error.code !== 'CLIENT_REGISTRY_EXISTS') throw error;
    const obj = read(undefined, root, validate);
    if (Object.keys(obj).length !== 2 || Object.keys(obj.clients).length !== 0) throw error;
    return { file: error.file, created: false };
  }
}

// The refusal names the file of the host root the snapshot came from, whatever tree the caller launches in.
function requireClient(registry, client, root = MODULE_ROOT) {
  if (!registry?.clients || !Object.hasOwn(registry.clients, client) || registry.clients[client].present !== true) {
    const host = typeof root === 'string' && path.isAbsolute(root) ? hostRoot(root) : String(root);
    throw failure('CLIENT_UNAVAILABLE', path.join(host, RELATIVE), host);
  }
  return registry.clients[client];
}

module.exports = { RELATIVE, MODULE_ROOT, MAX_BYTES, hostRoot, resolve, read, parse, init, ensureEmpty, validateRegistry, failure, requireClient };
