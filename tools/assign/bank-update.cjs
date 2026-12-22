'use strict';
// The data update of a host: the host owner checks a local bank bundle against the hash taken from the publication,
// then applies it explicitly. Apply repeats the whole check, keeps the canonical bytes as a snapshot named by their
// hash, and swaps the current pointer only when the pointer still names the bank the owner expected (compare and
// swap under one lock). The pointer it replaced stays as the previous one, so a rollback is one explicit step. It
// writes only inside the model-bank directory of the host: the host's routes, proofs, outcomes, client registry
// and every other file are never written, and no snapshot is ever removed. No network, no archive, no automatic run.
const fs = require('node:fs');
const path = require('node:path');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const snapshot = require('./bank-snapshot.cjs');
const { POINTER, CURRENT, SNAPSHOTS, LIMITS, HEX_RE, ID_RE, BankError, fail, sha256, encode, readBounded, rootFile, check, freshness,
  pointerOf, dimensionsHash, warningOf, warningLine } = snapshot;

const DIR = '.ai/model-bank';
const PREVIOUS = `${DIR}/previous.json`;
const LOCK = `${DIR}/update.lock`;
const ROLLBACK = `${DIR}/rollback.json`;
// The two files of a bundle as the exporter writes them.
const BUNDLE_BANK = 'default.json';
const BUNDLE_MANIFEST = 'manifest.json';
const OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9._@ -]{0,127}$/;

// Bank ids order by their date, then by their number.
function idOrder(a, b) {
  const [, da] = ID_RE.exec(a), [, db] = ID_RE.exec(b);
  if (da !== db) return da < db ? -1 : 1;
  const na = Number(a.slice(da.length + 1)), nb = Number(b.slice(db.length + 1));
  return na === nb ? 0 : na < nb ? -1 : 1;
}

// The bundle in a local directory: its bank and manifest, held to the pinned hash and to the host's kernel dimensions.
function checkBundle(root, dir, expectSha256, now) {
  if (typeof expectSha256 !== 'string' || !HEX_RE.test(expectSha256)) fail('BANK_HASH_MISMATCH', 'the pinned sha256 is not a lowercase sha256');
  const bytes = readBounded(path.join(dir, BUNDLE_BANK), LIMITS.bank);
  const manifest = readBounded(path.join(dir, BUNDLE_MANIFEST), LIMITS.manifest);
  const checked = check(bytes, { manifest, expectSha256, dimensionsHash: dimensionsHash(root) });
  return { ...checked, raw: bytes, age: freshness(checked.bank, now) };
}

// A pointer of the host by itself: its bytes and its closed form. Absent: null.
function pointerAt(root, rel) {
  const bytes = rootFile(root, rel, LIMITS.manifest);
  return bytes ? { bytes, pointer: pointerOf(bytes) } : null;
}
// A pointer of the host and the snapshot it names, checked whole as the reader checks it. Absent pointer: null.
function pointed(root, rel, now) {
  const at = pointerAt(root, rel);
  if (!at) return null;
  const { bytes, pointer } = at;
  const bank = rootFile(root, `${SNAPSHOTS}/${pointer.sha256}.json`, LIMITS.bank);
  if (!bank) fail('BANK_MISSING', `${path.posix.basename(rel)} names snapshot ${pointer.sha256.slice(0, 12)}, which is absent`);
  if (bank.length !== pointer.bytes) fail('BANK_HASH_MISMATCH', `${path.posix.basename(rel)} names ${pointer.bytes} bytes; the snapshot has ${bank.length}`);
  const checked = check(bank, { expectSha256: pointer.sha256, dimensionsHash: dimensionsHash(root) });
  if (checked.bank.id !== pointer.id) fail('BANK_INPUT_INVALID', `${path.posix.basename(rel)} names bank ${pointer.id}; the snapshot is ${checked.bank.id}`);
  return { bytes, pointer, bank: checked.bank, age: freshness(checked.bank, now) };
}

// The guarded writer of one file under the root; a test passes its own to fail or interleave a write.
function writeFile(root, rel, bytes) {
  const r = pathSafe.writeAtomicGuarded(rel, bytes, { root });
  if (!r.ok) fail(r.reason === 'link' || r.reason === 'reparse' || r.reason === 'hardlink' || r.reason === 'outside-root' ? 'BANK_PATH_UNSAFE' : 'BANK_WRITE_FAILED',
    `${rel}: ${r.reason}`);
}
function ensureDir(root, rel) {
  let at = '';
  for (const seg of rel.split('/')) {
    at = at ? `${at}/${seg}` : seg;
    const r = pathSafe.mkdirGuarded(root, at);
    if (!r.ok) fail(['link', 'reparse', 'outside-root', 'not-a-directory'].includes(r.reason) ? 'BANK_PATH_UNSAFE' : 'BANK_WRITE_FAILED', `${at}: ${r.reason}`);
  }
}

// One update at a time: the lock is a file created exclusively, naming the process that holds it. A lock whose
// process is gone is abandoned; it is cleared only by an explicit clear-lock, never taken over silently.
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
function lockHolder(root) {
  const bytes = rootFile(root, LOCK, LIMITS.manifest);
  if (!bytes) return null;
  let pid = null;
  try { pid = JSON.parse(bytes.toString('utf8')).pid; } catch { /* an unreadable lock is still held */ }
  return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null };
}
function withLock(root, action) {
  ensureDir(root, SNAPSHOTS);
  const where = pathSafe.realInside(root, LOCK, { refuseHardlinks: true });
  if (!where.ok) fail('BANK_PATH_UNSAFE', `${LOCK}: ${where.reason}`);
  let fd;
  try { fd = fs.openSync(where.real, 'wx'); } catch (error) {
    if (error.code !== 'EEXIST') fail('BANK_WRITE_FAILED', `${LOCK}: ${error.code || 'error'}`);
    const holder = lockHolder(root);
    const gone = holder && holder.pid !== null && !alive(holder.pid);
    fail('BANK_UPDATE_CONFLICT', gone ? `an interrupted update left its lock (process ${holder.pid} is gone); check the bank, then run clear-lock`
      : `another update holds the lock${holder?.pid ? ` (process ${holder.pid})` : ''}`);
  }
  try {
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, at: new Date().toISOString() })}\n`);
  } finally { fs.closeSync(fd); }
  try { recoverRollback(root); return action(); } finally { fs.rmSync(where.real, { force: true }); }
}
function clearLock(root, opts = {}) {
  const holder = lockHolder(root);
  if (!holder) return false;
  if (holder.pid === null && !opts.force || holder.pid !== null && alive(holder.pid)) fail('BANK_UPDATE_CONFLICT', `the lock is held${holder.pid ? ` by the running process ${holder.pid}` : ' by an unnamed process; inspect the host, then use clear-lock --force'}`);
  const where = pathSafe.realInside(root, LOCK, { refuseHardlinks: true });
  if (!where.ok) fail('BANK_PATH_UNSAFE', `${LOCK}: ${where.reason}`);
  fs.rmSync(where.real, { force: true });
  return true;
}

// A durable intent preserves both sides of a rollback across an interrupted pointer swap. Before another
// operation under the lock, finish the previous-pointer write if current already committed, otherwise retain
// the original previous pointer. Never infer a new pointer from an unvalidated journal.
function recoverRollback(root) {
  const raw = rootFile(root, ROLLBACK, LIMITS.manifest);
  if (!raw) return;
  const intent = snapshot.strictJson(raw, 'rollback intent');
  if (!intent || intent.schema !== 'assignment-bank-rollback/1' || Object.keys(intent).sort().join(',') !== 'from,schema,to') fail('BANK_INPUT_INVALID', 'invalid rollback intent');
  const from = Buffer.from(encode(snapshot.pointerOf(Buffer.from(encode(intent.from)))));
  const to = Buffer.from(encode(snapshot.pointerOf(Buffer.from(encode(intent.to)))));
  const current = pointerAt(root, CURRENT);
  if (current?.bytes.equals(to)) writeFile(root, PREVIOUS, from);
  else if (!current?.bytes.equals(from)) fail('BANK_UPDATE_CONFLICT', 'current pointer differs from the interrupted rollback');
  const where = pathSafe.realInside(root, ROLLBACK, { refuseHardlinks: true });
  if (!where.ok) fail('BANK_PATH_UNSAFE', `${ROLLBACK}: ${where.reason}`);
  fs.unlinkSync(where.real);
}

// Any failure of a write is BANK_WRITE_FAILED with the file it was writing.
const guarded = write => (root, rel, bytes) => {
  try { write(root, rel, bytes); } catch (error) {
    if (error instanceof BankError) throw error;
    fail('BANK_WRITE_FAILED', `${rel}: ${error.code || String(error.message).split('\n')[0]}`);
  }
};
// The current pointer must name the bank the owner expected: its sha256, or none before the first apply.
function compare(current, expectCurrent) {
  const now = current ? current.pointer.sha256 : 'none';
  if (expectCurrent !== now) fail('BANK_UPDATE_CONFLICT', `the current bank is ${now === 'none' ? 'none' : now.slice(0, 12)}, not the expected ${String(expectCurrent).slice(0, 12)}`);
}
const pointerBytes = (bank, sha, size, declaredBy, at) => Buffer.from(encode({ schema: POINTER, id: bank.id, sha256: sha, bytes: size, declaredBy,
  declaredAt: new Date(at).toISOString() }));
const clock = opts => (typeof opts.now === 'number' ? opts.now : Date.parse(opts.now || new Date().toISOString()));
function owner(declaredBy) {
  if (typeof declaredBy !== 'string' || !OWNER_RE.test(declaredBy)) fail('BANK_INPUT_INVALID', 'the owner who declares the update is named by --declared-by');
  return declaredBy;
}

// Apply one checked bundle. opts: expectSha256 (the pinned hash), expectCurrent (sha256 of the current bank or
// 'none'), declaredBy, now, write (the file writer). Order: check outside the lock, then under the lock compare the
// current pointer again, keep the snapshot (an existing one must hold the same bytes), write the previous pointer,
// and last swap the current pointer. A failure before the swap leaves the old bank current.
function apply(root, dir, opts = {}) {
  const now = clock(opts);
  const write = guarded(opts.write || writeFile);
  const declaredBy = owner(opts.declaredBy);
  const bundle = checkBundle(root, dir, opts.expectSha256, now);
  return withLock(root, () => {
    // The current pointer is read by itself: a current bank that no longer reads (its snapshot lost) can still be replaced.
    const current = pointerAt(root, CURRENT);
    compare(current, opts.expectCurrent);
    const base = { id: bundle.bank.id, sha256: bundle.sha256, state: bundle.age.state, ageDays: bundle.age.ageDays, reasons: bundle.age.reasons,
      warning: warningOf(bundle.bank.id, bundle.age) };
    if (current) {
      const order = idOrder(bundle.bank.id, current.pointer.id);
      if (order === 0 && current.pointer.sha256 === bundle.sha256) return { ...base, outcome: 'unchanged', previous: null };
      if (order === 0) fail('BANK_VERSION_CONFLICT', `bank ${bundle.bank.id} is already current with other bytes`);
      if (order < 0) fail('BANK_VERSION_CONFLICT', `bank ${bundle.bank.id} is older than the current ${current.pointer.id}; a rollback is its own explicit step`);
    }
    const snap = `${SNAPSHOTS}/${bundle.sha256}.json`;
    const kept = rootFile(root, snap, LIMITS.bank);
    if (kept && sha256(kept) !== bundle.sha256) fail('BANK_WRITE_FAILED', `snapshot ${bundle.sha256.slice(0, 12)} holds other bytes; it is kept, nothing is applied`);
    if (!kept) write(root, snap, bundle.raw);
    if (current) write(root, PREVIOUS, current.bytes);
    write(root, CURRENT, pointerBytes(bundle.bank, bundle.sha256, bundle.raw.length, declaredBy, now));
    return { ...base, outcome: 'applied', previous: current ? current.pointer.sha256 : 'none' };
  });
}

// Roll back to the previous bank in one step: the previous pointer becomes current again (declared by the owner
// who rolls back) and the bank it replaces becomes the previous one. The previous bank is checked whole and its
// freshness reported; a stale one gives advice only like any other.
function rollback(root, opts = {}) {
  const now = clock(opts);
  const write = guarded(opts.write || writeFile);
  const declaredBy = owner(opts.declaredBy);
  return withLock(root, () => {
    const current = pointerAt(root, CURRENT);
    if (!current) fail('BANK_MISSING', 'no bank was applied on this host; there is nothing to roll back');
    compare(current, opts.expectCurrent);
    const previous = pointed(root, PREVIOUS, now);
    if (!previous || previous.pointer.sha256 === current.pointer.sha256) fail('BANK_MISSING', 'no previous bank to roll back to');
    const target = pointerBytes(previous.bank, previous.pointer.sha256, previous.pointer.bytes, declaredBy, now);
    write(root, ROLLBACK, Buffer.from(encode({ schema: 'assignment-bank-rollback/1', from: current.pointer, to: JSON.parse(target) })));
    write(root, CURRENT, target);
    write(root, PREVIOUS, current.bytes);
    recoverRollback(root);
    return { id: previous.bank.id, sha256: previous.pointer.sha256, state: previous.age.state, ageDays: previous.age.ageDays, reasons: previous.age.reasons,
      warning: warningOf(previous.bank.id, previous.age),
      outcome: 'rolled-back', previous: current.pointer.sha256 };
  });
}

const resultLine = r => `BANK-UPDATE ${r.outcome} id=${r.id} sha256=${r.sha256} ageDays=${r.ageDays} state=${r.state}`
  + `${r.previous ? ` previous=${r.previous}` : ''}${r.state === 'stale' ? ` adviceOnly=true reasons=${r.reasons.join(',')}` : ''}\n`
  + (r.warning ? warningLine(r.warning) : '');
const USAGE = 'Usage: bank-update.cjs check BUNDLE_DIR --expect-sha256 HASH [--root DIR]\n'
  + '       bank-update.cjs apply BUNDLE_DIR --expect-sha256 HASH --expect-current HASH|none --declared-by NAME [--root DIR]\n'
  + '       bank-update.cjs apply --rollback --expect-current HASH --declared-by NAME [--root DIR]\n'
  + '       bank-update.cjs clear-lock [--force] [--root DIR]\n';

function main(argv, out = process.stdout, err = process.stderr) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (['--expect-sha256', '--expect-current', '--declared-by', '--root'].includes(argv[i])) {
      if (i + 1 >= argv.length || Object.hasOwn(flags, argv[i])) { err.write(USAGE); return 2; }
      flags[argv[i]] = argv[++i];
    } else if (argv[i] === '--rollback') flags.rollback = true;
    else if (argv[i] === '--force') flags.force = true;
    else rest.push(argv[i]);
  }
  const root = path.resolve(flags['--root'] || snapshot.ROOT);
  const only = keys => Object.keys(flags).every(k => keys.includes(k));
  try {
    if (rest[0] === 'check' && rest.length === 2 && flags['--expect-sha256'] && only(['--expect-sha256', '--root'])) {
      const b = checkBundle(root, path.resolve(rest[1]), flags['--expect-sha256'], Date.now());
      out.write(resultLine({ outcome: 'checked', id: b.bank.id, sha256: b.sha256, ageDays: b.age.ageDays, state: b.age.state, reasons: b.age.reasons, previous: null,
        warning: warningOf(b.bank.id, b.age) }));
      return 0;
    }
    if (rest[0] === 'apply' && flags.rollback && rest.length === 1 && flags['--expect-current'] && flags['--declared-by']
      && only(['rollback', '--expect-current', '--declared-by', '--root'])) {
      out.write(resultLine(rollback(root, { expectCurrent: flags['--expect-current'], declaredBy: flags['--declared-by'] })));
      return 0;
    }
    if (rest[0] === 'apply' && !flags.rollback && rest.length === 2 && flags['--expect-sha256'] && flags['--expect-current'] && flags['--declared-by']) {
      out.write(resultLine(apply(root, path.resolve(rest[1]), { expectSha256: flags['--expect-sha256'], expectCurrent: flags['--expect-current'],
        declaredBy: flags['--declared-by'] })));
      return 0;
    }
    if (rest[0] === 'clear-lock' && rest.length === 1 && only(['--root', 'force'])) {
      out.write(clearLock(root, { force: flags.force === true }) ? 'BANK-UPDATE lock-cleared\n' : 'BANK-UPDATE no-lock\n');
      return 0;
    }
    err.write(USAGE);
    return 2;
  } catch (error) {
    if (error instanceof BankError) { err.write(`BANK-UPDATE REFUSED ${error.message}\n`); return 2; }
    err.write(`BANK-UPDATE FAILED ${String(error && error.message || error).split('\n')[0]}\n`);
    return 2;
  }
}

if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
module.exports = { DIR, PREVIOUS, LOCK, ROLLBACK, recoverRollback, BUNDLE_BANK, BUNDLE_MANIFEST, idOrder, checkBundle, pointerAt, pointed, writeFile, ensureDir, withLock, clearLock,
  compare, apply, rollback, resultLine, main };
