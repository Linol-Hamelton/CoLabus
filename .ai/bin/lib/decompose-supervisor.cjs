'use strict';
// The wrapper owns the receipt key. The anonymous pipe carries only launch context;
// neither the key nor the pipe is passed to a child launcher or client.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const safe = require('./path-safe.cjs');
const receipt = require('./decompose-refusal.cjs');
const flow = require('./decompose-flow.cjs');
const decompose = require('./decompose.cjs');
const { sha256 } = require('../accounting/lib/canon.cjs');
const { withJournalLock } = require('../accounting/lib/journal-lock.cjs');
const CONTROL = 'COLABUS_DECOMPOSE_CONTROL_FD';
const normalized = p => fs.realpathSync(p).split(path.sep).join('/');
function fail(message) { throw Object.assign(new Error(message), { code: 'SUPERVISOR_REFUSED' }); }
function read(file) {
  const got = safe.readFileGuarded(path.parse(file).root, file, { maxBytes: 8 * 1024 * 1024 });
  if (!got.ok) fail(`unsafe input: ${got.reason}`);
  return got.bytes;
}
function capture(worktree, route, taskFiles) {
  const root = normalized(worktree);
  const head = require('./exact-head.cjs').readHead(args => spawnSync('git', args, { cwd: worktree, encoding: 'utf8', windowsHide: true, env: require('../repo-paths.cjs').closedGitEnv() }));
  if (!head.ok) fail('HEAD_UNREADABLE');
  const registry = require('./registry-snapshot.cjs');
  const selected = registry.identity(registry.take(worktree));
  const input = { head: head.head, root, route,
    registry: { file: normalized(selected.file), sha256: selected.sha256 },
    taskPins: taskFiles.map(file => ({ file: normalized(file), sha256: sha256(read(file)) })) };
  receipt.snapshot(input);
  return input;
}
function recheck(input) {
  const now = capture(input.root, input.route, input.taskPins.map(p => p.file));
  if (receipt.snapshot(now) !== receipt.snapshot(input)) fail('preflight inputs changed');
  return now;
}
// Every record writer uses this same append lock. Read/validate/consume/counters/write
// form one transaction; a concurrent consumer sees the already-consumed launchId.
function append(recordRoot, rel, base, make) {
  const recordFile = path.resolve(recordRoot, rel);
  const checked = safe.realInside(recordRoot, recordFile, { refuseHardlinks: true });
  if (!checked.ok || !checked.exists || checked.type !== 'file') fail('record path');
  return withJournalLock(path.dirname(checked.real), () => {
    const before = receipt.parse(read(checked.real).toString('utf8'));
    const cli = require('../protocol-decompose.cjs');
    const facts = cli.facts(recordRoot, base, rel);
    const held = decompose.validate(before, facts);
    if (!held.ok || !flow.checkLedger(before, facts.previous).ok) fail('invalid current record');
    const result = make(before);
    if (!result.ok) fail('record transition refused');
    if (!decompose.validate(result.record, facts).ok || !flow.checkLedger(result.record, facts.previous).ok) fail('invalid next record');
    const write = safe.writeAtomicGuarded(checked.real, Buffer.from(`${JSON.stringify(result.record, null, 2)}\n`), { root: recordRoot });
    if (!write.ok) fail(`record write: ${write.reason}`);
    return result.record;
  });
}
function eventOf(type, start, extra = {}) { return { type, ...Object.fromEntries(receipt.IDENTITY.map(k => [k, start[k]])), ...extra }; }
function storeReceipt(store, value, worktree, recordRoot) {
  const base = normalized(os.tmpdir());
  const dir = path.resolve(store);
  if (safe.sameFileOrNested(worktree, dir) || safe.sameFileOrNested(recordRoot, dir)) fail('receipt store is client writable output');
  // One dedicated directory under the OS temp root; no caller-selected output tree.
  if (path.resolve(dir) !== path.resolve(base, 'colabus-decompose-receipts')) fail('receipt store root');
  const made = safe.mkdirGuarded(base, dir);
  if (!made.ok) fail('receipt store unavailable');
  const file = path.join(made.real, `${value.launchId}.json`);
  const g = safe.realInside(made.real, file, { refuseHardlinks: true });
  if (!g.ok || g.exists) fail('immutable receipt already exists or unsafe');
  const stored = safe.withDirectoryPinned(made.real, () => {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    try { fs.writeFileSync(fd, receipt.bytes(value)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return { ok: true };
  });
  if (!stored?.ok) fail('receipt publication failed');
  return file;
}
async function control(fd) {
  if (fd !== '3') fail('control descriptor');
  const net = require('node:net');
  return new Promise((resolve, reject) => {
    const socket = new net.Socket({ fd: 3, readable: true, writable: false });
    let data = Buffer.alloc(0);
    const timer = setTimeout(() => { socket.destroy(); reject(Error('control timeout')); }, 10000);
    socket.on('data', chunk => { data = Buffer.concat([data, chunk]); if (data.length > 65536) socket.destroy(Error('control size')); });
    socket.once('error', reject);
    socket.once('close', () => clearTimeout(timer));
    socket.once('end', () => { try { resolve(receipt.parse(new TextDecoder('utf-8', { fatal: true }).decode(data))); } catch (e) { reject(e); } finally { socket.destroy(); } });
  });
}
function contextCheck(c, o) {
  receipt.closed(c, ['recordRoot', 'record', 'base', 'start', 'snapshot', 'store']);
  receipt.identity(c.start);
  if (!/^[a-f0-9]{40}$/.test(c.base) || !receipt.absolute(c.recordRoot)
      || c.start.seat !== o.name || c.start.root !== normalized(o.worktree)
      || c.snapshot.root !== c.start.root || c.snapshot.route !== c.start.route
      || receipt.snapshot(c.snapshot) !== c.start.preflightInputDigest) fail('control identity');
  const at = (o.command || []).indexOf('--effort');
  const effort = o.effort || (at >= 0 ? o.command[at + 1] : undefined);
  if (`${o.client}:${o.model}${effort ? `:${effort}` : ''}` !== c.start.route) fail('control route');
  const pins = [o['task-file'], ...(o['pin-files'] || '').split(',').filter(Boolean)].filter(Boolean).map(normalized);
  if (!pins.length || pins.some(file => !c.snapshot.taskPins.some(p => p.file === file))) fail('control task pins');
}
async function supervise(o, deps, trace, run, injected) {
  const fd = (deps.env || process.env)[CONTROL];
  if (fd === undefined && !injected) return run(o, deps, trace);
  const c = injected || await control(fd);
  if (!injected) delete process.env[CONTROL];
  contextCheck(c, o);
  const key = crypto.randomBytes(32);
  let phase = 'pre-client';
  const transition = (type, extra = {}, proof) => append(c.recordRoot, c.record, c.base, record => {
    if (record.revision !== c.start.revision || record.parent.contractHash !== c.start.contract) fail('contract changed');
    recheck(c.snapshot);
    return flow.nextState(record, { type, child: c.start.child, entry: eventOf(type, c.start, extra), proof });
  });
  const cleanEnv = { ...(deps.env || process.env) };
  delete cleanEnv[CONTROL];
  const guarded = { ...deps, env: cleanEnv, spawn: (file, args, opts) => {
    if (phase !== 'pre-client') fail('spawn already requested');
    recheck(c.snapshot);
    transition('spawn-authorized');
    phase = 'spawn-authorized';
    const env = { ...opts.env }; delete env[CONTROL];
    return (deps.spawn || spawn)(file, args, { ...opts, env, stdio: ['ignore', 'pipe', 'pipe'] });
  } };
  try {
    // The dispatch executor owns a separate spawn seam. Refuse it conservatively
    // until it can acknowledge authorization through this supervisor.
    let code;
    if (o.engine === 'dispatch') { trace.refusal = 'SUPERVISOR_ENGINE_UNSUPPORTED'; code = 3; }
    else code = await run(o, guarded, trace);
    if (phase === 'pre-client' && code !== 0 && typeof trace.refusal === 'string' && /^[A-Z][A-Z0-9_-]{0,79}$/.test(trace.refusal)) {
      const input = recheck(c.snapshot);
      const value = receipt.sign(c.start, trace.refusal, key);
      const proof = receipt.authenticate(value, c.start, input, key, phase);
      storeReceipt(c.store, value, c.start.root, c.recordRoot);
      transition('launch-preclient-refused', { receiptDigest: value.receiptDigest, refusalCode: value.refusalCode, receipt: value }, proof);
      trace.decomposition = { state: 'ready', launchId: value.launchId, receiptDigest: value.receiptDigest, refusalCode: value.refusalCode };
    }
    return code;
  } finally { key.fill(0); }
}
async function launchAuthor(options, launch = o => require('../ops-tools/author-launch.cjs').launch(o)) {
  const d = options.decomposition;
  if (!d || options.dryRun) return launch(options);
  let identity = null;
  let wrapperDone = null;
  const out = await launch({ ...options, spawn: (file, args, opts) => {
    if (identity) fail('wrapper already requested');
    const at = args.indexOf('--pin-files');
    const pins = at >= 0 ? String(args[at + 1]).split(',').filter(Boolean) : [];
    const input = capture(options.worktree, d.route, [...new Set([options.taskFile, ...pins].map(normalized))].sort());
    const started = append(d.recordRoot, d.record, d.base, record => {
      if (record.revision !== d.revision || record.parent.contractHash !== d.contract) fail('contract changed before wrapper');
      const ordinal = Math.max(0, ...(record.ledger || []).filter(e => e.type === 'start').map(e => e.ordinal || 0)) + 1;
      identity = { launchId: crypto.randomUUID(), supervisorId: crypto.randomUUID(), child: d.child, contract: record.parent.contractHash,
        revision: record.revision, seat: options.name, ordinal, root: input.root, route: d.route, preflightInputDigest: receipt.snapshot(input) };
      return flow.nextState(record, { type: 'start', child: d.child, launch: identity });
    });
    const start = started.ledger[started.ledger.length - 1];
    const context = { recordRoot: normalized(d.recordRoot), record: d.record, base: d.base, start,
      snapshot: input, store: path.join(os.tmpdir(), 'colabus-decompose-receipts') };
    const child = spawn(file, args, { ...opts, stdio: [...opts.stdio.slice(0, 3), 'pipe'], env: { ...opts.env, [CONTROL]: '3' } });
    wrapperDone = new Promise(resolve => { child.once('error', resolve); child.once('close', resolve); });
    child.stdio[3].on('error', () => { /* lost control is unknown; no refund */ });
    child.stdio[3].end(receipt.bytes(context));
    return child;
  } });
  if (wrapperDone && !out.ok) {
    let timer;
    try { await Promise.race([wrapperDone, new Promise(resolve => { timer = setTimeout(resolve, 5000); })]); }
    finally { clearTimeout(timer); }
  }
  let outcome = null;
  if (identity) {
    const record = receipt.parse(read(path.resolve(d.recordRoot, d.record)).toString('utf8'));
    if (!flow.checkLedger(record).ok) fail('invalid returned ledger');
    const event = record.ledger.find(e => e.type === 'launch-preclient-refused' && e.launchId === identity.launchId);
    outcome = { launchId: identity.launchId, state: event ? 'ready' : 'running',
      ...(event ? { receiptDigest: event.receiptDigest, refusalCode: event.refusalCode } : {}) };
  }
  return { ...out, ...(outcome ? { decomposition: outcome, ...(outcome.state === 'ready' ? { ok: false, exit: 1 } : {}) } : {}) };
}
module.exports = { CONTROL, capture, recheck, append, eventOf, contextCheck, storeReceipt, supervise, launchAuthor };
