'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const paths = require('../../.ai/bin/lib/path-safe.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const { closedGitEnv } = require('../../.ai/bin/repo-paths.cjs');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function fail(code, facts) { const e = new Error(code); e.code = code; throw Object.assign(e, facts); }
// What a path guard answered, as one token: its reason and the system code it met (unreadable-EBUSY). The path itself stays out.
const because = r => ({ because: [r.reason, /(?:^|: )([A-Z][A-Z0-9_]*)$/.exec(r.detail || '')?.[1]].filter(Boolean).join('-') });
function id(value) { if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value)) fail('invalid-id'); return value; }
// One closed filesystem identity grammar. Non-ASCII names are deliberately
// refused: NFC is applied, but Unicode confusables are not guessed as aliases.
function seatKey(value, relative = false) {
  if (!relative && (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(value))) fail('invalid-id');
  if (typeof value !== 'string') fail('unsafe-path');
  const key = value.normalize('NFC');
  const parts = relative ? key.split('/') : [key];
  if (!key || key.length > 120 || parts.some(p => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p) || paths.segmentProblem(p))) fail('unsafe-path');
  return process.platform === 'win32' ? key.toLowerCase() : key;
}
// Decode JSON first, then check every string (including keys). Buffer.from
// replaces lone surrogates, so reject those before the shared byte decoder.
function inputText(value) {
  if (typeof value === 'string') {
    if (!value.isWellFormed()) fail('invalid-text');
    const decoded = text.decode(Buffer.from(value,'utf8'), {bom:'refuse',crlf:'refuse',invisible:'refuse',finalNewline:'report'});
    if (!decoded.ok || decoded.notes.some(n => n.code === 'NOT_NFC')) fail('invalid-text');
  } else if (Array.isArray(value)) value.forEach(inputText);
  else if (value && typeof value === 'object') for (const [k,v] of Object.entries(value)) { inputText(k); inputText(v); }
  return value;
}
function isMiMoContract(c) {
  const policy = require('../assign/policy.json').singleSeat;
  const r = c.route || c;
  const fold = v => typeof v === 'string' ? v.toLowerCase() : '';
  // The safety classification comes from the one model identity source and
  // the explicit contract family. A transport name never negates a model match.
  const { canonicalModel } = require('../../.ai/bin/lib/model-identity.cjs');
  const values = [r.model,r.modelId,c.family].map(fold);
  if (!r.model || !c.family) return true; // unknown never removes the lease
  // cline serves a closed table of models (cline-route.cjs): a table model that does not name MiMo never holds the lease
  if (fold(r.client) === 'cline') return require('../../.ai/bin/lib/cline-route.cjs').holdsMimoLease(r.model);
  if (policy.clients.includes(fold(r.client)) || values.some(v => v.startsWith(fold(policy.modelPrefix)) || v === 'mimo')) return true;
  // A free-form family label is not proof of a different served family. Only
  // a coherent identity of the closed alias data can lift the lease: a model
  // the identity source does not know, or one of the MiMo prefix, keeps it.
  const model = canonicalModel(r.model);
  if (model === 'UNKNOWN' || model.startsWith(fold(policy.modelPrefix).split('/').at(-1))) return true;
  if (r.modelId && canonicalModel(r.modelId) !== model) return true;
  return false;
}
function sha(value) { if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) fail('invalid-sha'); return value; }
function keys(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k)) || required.some(k => !Object.hasOwn(value, k))) fail('invalid-contract');
}
function guard(root, rel, opts = {}) {
  const p = paths.realInside(root, rel, { refuseHardlinks: true, ...opts });
  if (!p.ok) fail('unsafe-path', because(p));
  return p.real;
}
function read(root, rel) {
  const file = guard(root, rel);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024) fail('invalid-file');
  const decoded = text.decode(fs.readFileSync(file), { bom: 'strip', crlf: 'normalise', invisible: 'refuse', finalNewline: 'refuse' });
  if (!decoded.ok) fail('invalid-text');
  if (guard(root, rel) !== file) fail('path-changed');
  return decoded.text;
}
function json(root, rel) { return text.parseJsonUnique(read(root, rel)); }
function mkdir(root, rel) {
  const p = guard(root, rel);
  fs.mkdirSync(p, { recursive: true });
  return guard(root, rel);
}
// A guarded write of another seat holds the state directory with an exclusive handle. path-safe waits for it about four seconds,
// which several seats writing at once outlast: such a busy pin or busy rename (nothing published, no temp file left) is tried
// again, whole, for up to a minute, as the launch wrapper does for its records: no try starts after the minute, also when a
// pause ended past it. Every other refusal stands at once.
const BUSY_WRITE_MS = 60000;
const busyWait = { now: () => performance.now(), sleep: ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) };
const busyWrite = r => process.platform === 'win32' && r.ok === false && ['directory-pin-failed', 'rename-failed'].includes(r.reason)
  && ['EBUSY', 'EPERM', 'EACCES'].includes(r.detail) && !r.tempLeft && !r.remains?.length;
function write(root, rel, value, expected) {
  const target = guard(root, rel);
  const parent = path.dirname(target);
  if (parent !== root) mkdir(root, path.relative(root, parent));
  const bytes = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n');
  const unchanged = () => expected === undefined || (expected === null ? !fs.existsSync(guard(root, rel))
    : fs.existsSync(guard(root, rel)) && fs.readFileSync(guard(root, rel)).equals(expected));
  if (!unchanged()) fail('invalid-registry');
  let conflict = false, result;
  for (const until = busyWait.now() + BUSY_WRITE_MS; ;) {
    result = paths.writeAtomicGuarded(target, bytes, { root, mode: 0o600, onTempWritten: () => {
      if (!unchanged()) { conflict = true; throw Error('content-changed'); }
    } });
    if (conflict || !busyWrite(result) || busyWait.now() >= until) break;
    busyWait.sleep(50 + Math.random() * 200);
    if (busyWait.now() >= until) break;
  }
  if (conflict) fail('invalid-registry');
  if (!result.ok || result.closeError) fail('atomic-write-failed', because(result));
}
function git(args, cwd, bytes = false) {
  const env = closedGitEnv();
  const r = spawnSync('git', args, { cwd, encoding: bytes ? 'buffer' : 'utf8', windowsHide: true, env, maxBuffer: 4 * 1024 * 1024 });
  if (r.status !== 0) fail('git-operation-failed');
  // A caller that validates encoding gets the object bytes: a decoded string has lost them.
  if (bytes) return r.stdout || Buffer.alloc(0);
  // Object contents keep exact whitespace; callers resolving refs get a scalar.
  return args[0] === 'show' || args.includes('-z') ? (r.stdout || '') : (r.stdout || '').trim();
}
function branch(value) { if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/.test(value) || value.includes('..') || value.endsWith('.lock') || value.endsWith('/') || value.includes('//')) fail('invalid-branch'); return value; }
function freshState() { return { schema: 1, candidates: {}, seats: {}, pairs: {}, landings: {} }; }
// One lease owns the complete launch, including every seat of a pair. No
// blocking wait is used: a failed acquisition unwinds the nested finallys.
// The private WeakMap prevents a caller-supplied flag from claiming ownership.
const launchLeases = new WeakMap();
function launchLocksHeld(ctx) { return launchLeases.has(ctx); }
function launchLockKeys(contracts, pair) {
  const streams = contracts.map(c => pair ? `pair-${hash(c.stream + ':' + c.id).slice(0,24)}` : c.stream);
  return ['operator', ...[...new Set(streams.map(s => `stream-${hash(s).slice(0,20)}`))].sort(), 'registry'];
}
async function acquireAll(ctx, request, fn) {
  const keys = launchLockKeys(request.contracts, request.pair);
  const needsMiMo = request.contracts.some(isMiMoContract);
  if (needsMiMo) keys.push('family-mimo');
  const held = new Set();
  const locked = Object.create(ctx);
  let registryQueue = Promise.resolve();
  locked.transaction = (key, work) => {
    if (!held.has(key)) fail('lock-not-acquired');
    if (key !== 'registry') return work();
    const next = registryQueue.then(work);
    registryQueue = next.catch(() => {});
    return next;
  };
  locked.mimoTransaction = work => {
    if (!held.has('mimo')) fail('lock-not-acquired');
    return work();
  };
  const take = async index => {
    if (index === keys.length) {
      const execute = async () => {
        launchLeases.set(locked, held);
        try { return await fn(locked); } finally { launchLeases.delete(locked); }
      };
      return execute();
    }
    const key = keys[index];
    return ctx.transaction(key, async () => {
      held.add(key);
      try { return await take(index + 1); } finally { held.delete(key); }
    });
  };
  const withHost = async () => {
    held.add('mimo');
    try { return await take(0); } finally { held.delete('mimo'); }
  };
  return needsMiMo ? ctx.mimoTransaction(withHost) : take(0);
}
async function transaction(root, key, fn) {
  id(key);
  const parent = fs.realpathSync(path.dirname(root));
  if (!fs.existsSync(root)) mkdir(parent, path.basename(root));
  const lock = guard(root, `${key}.lock`);
  try { fs.mkdirSync(lock); } catch { fail('operator-busy'); }
  const inode = fs.statSync(lock, { bigint: true }), token = crypto.randomUUID();
  try {
    write(root, `${key}.lock/owner.json`, { token, machine:hash(os.hostname()).slice(0,16), pid:process.pid, startedAt:new Date().toISOString() });
    return await fn();
  } finally {
    const now = fs.statSync(guard(root, `${key}.lock`), { bigint: true });
    const owner = json(root, `${key}.lock/owner.json`);
    if(now.ino !== inode.ino || now.dev !== inode.dev || owner.token !== token) fail('lock-ownership-lost');
    fs.renameSync(lock,guard(root,`${key}-${token}.released`));
  }
}
function createContext({ repo, workspace, stateRoot } = {}) {
  repo = fs.realpathSync(path.resolve(repo || process.cwd()));
  workspace = fs.realpathSync(path.resolve(workspace || path.dirname(repo)));
  const common = git(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo);
  stateRoot = stateRoot || path.join(common, 'operator-kit');
  const stateParent = fs.realpathSync(path.dirname(stateRoot));
  stateRoot = guard(stateParent, path.basename(stateRoot));
  // Lock parents already exist. Refusal must never publish the data directory.
  const lockRoot = stateParent;
  const machine = hash(os.hostname()).slice(0, 16);
  const file = `state-${machine}.json`;
  const ctx = { repo, workspace, stateRoot, lockRoot, fail, guard, read, json, write, mkdir, git: (args, cwd = repo) => git(args, cwd) };
  ctx.write = (root, rel, value) => {
    if (root === stateRoot && !fs.existsSync(root)) mkdir(stateParent, path.basename(root));
    return write(root, rel, value);
  };
  ctx.load = () => {
    if (!fs.existsSync(stateRoot)) return freshState();
    if (!fs.existsSync(guard(stateRoot, file))) return freshState();
    const s = json(stateRoot, file);
    keys(s, ['schema', 'candidates', 'seats', 'pairs', 'landings'], ['schema','candidates','seats','pairs','landings']);
    if (s.schema !== 1 || ['candidates','seats','pairs','landings'].some(k => !s[k] || typeof s[k] !== 'object' || Array.isArray(s[k]))) fail('invalid-state');
    return s;
  };
  ctx.save = s => ctx.write(stateRoot, file, s);
  // One common operation lock across worktrees; host lease ignores private TEMP.
  let registryQueue = Promise.resolve();
  ctx.transaction = (key,fn) => {
    if(key !== 'registry') return transaction(lockRoot,key,fn);
    const next = registryQueue.then(()=>transaction(lockRoot,key,fn));
    registryQueue = next.catch(()=>{});
    return next;
  };
  ctx.mimoTransaction = fn => {
    const hostRoot = path.resolve(process.env.COLABUS_OPERATOR_HOST_DIR || path.join(os.homedir(), '.colabus-operator-host'));
    return transaction(hostRoot, 'mimo', fn);
  };
  return ctx;
}
module.exports = { busyWait, createContext, transaction, fail, id, sha, branch, keys, guard, read, json, write, mkdir, git, hash, freshState, acquireAll, launchLocksHeld, launchLockKeys, seatKey, inputText, isMiMoContract };
