'use strict';
// The data update of a host: the host owner checks a local bank bundle against the hash taken from the publication,
// then applies it explicitly. Apply repeats the whole check, keeps the canonical bytes as a snapshot named by their
// hash, and swaps the current pointer only when the pointer still names the bank the owner expected (compare and
// swap under one lock). The pointer it replaced stays as the previous one, so a rollback is one explicit step. It
// writes only inside the model-bank directory of the host: the host's routes, proofs, outcomes, client registry
// and every other file are never written, and no snapshot is ever removed. No network, no archive, no automatic run.
// The second half, refresh, is the one command that renews the models of every route: it asks each installed client for
// its models and writes the layer of route models beside the bank (bank-snapshot.cjs reads it). It alone uses the network
// and starts by itself, sends no prompt to a model, and never touches the bank.
const fs = require('node:fs');
const path = require('node:path');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const snapshot = require('./bank-snapshot.cjs');
const { POINTER, CURRENT, SNAPSHOTS, LIMITS, HEX_RE, ID_RE, BankError, fail, sha256, encode, readBounded, rootFile, check, freshness,
  pointerOf, dimensionsHash, warningOf, warningLine, ROUTES, ROUTES_POINTER, ROUTES_DIR, ROUTES_CURRENT, ROUTES_SNAPSHOTS, FRESH_DAYS, WARN_DAYS } = snapshot;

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

// ---- refresh: the route models of every client ----
const ROUTES_LOCK = `${ROUTES_DIR}/refresh.lock`;
const ROUTES_AUTO = `${ROUTES_DIR}/auto.json`;
const DAY_MS = 86400000;
// The public price lists the kernel names (accounting/lib/price-snapshot.cjs SOURCES) answer within this limit or not at all.
const PUBLIC_TIMEOUT_MS = 30000;
const PUBLIC_BYTES = 32 * 1024 * 1024;
// A refresh ends within five minutes; a lock older than this belongs to no living refresh, whatever its process id names now.
const LOCK_MAX_MS = 15 * 60000;
// After a start by itself (also one that was cut) the next one waits this long.
const RETRY_MS = 6 * 3600000;
const GONE_DAYS = 180;
const SHOWN = 20;
const iso = ms => new Date(ms).toISOString();
const same = (a, b) => encode(a) === encode(b);
// Whatever is held here by a model id stands in this container (bank-snapshot.cjs): no id is compared by its text.
const { ModelMap } = snapshot;

// One refresh or rollback at a time. Unlike the lock of the bank, a lock left by a process that is gone is taken over: a
// refresh starts by itself, so nobody is there to clear it, and the pointer is compared again before it is written.
function takeRoutesLock(root, now) {
  steady(() => ensureDir(root, ROUTES_SNAPSHOTS));
  const lock = steady(() => {
    const where = pathSafe.realInside(root, ROUTES_LOCK, { refuseHardlinks: true });
    return where.ok ? where.real : fail('BANK_PATH_UNSAFE', `${ROUTES_LOCK}: ${where.reason}`);
  });
  const mine = `${JSON.stringify({ pid: process.pid, at: iso(now), token: require('node:crypto').randomBytes(8).toString('hex') })}\n`;
  const release = () => { if (rootFile(root, ROUTES_LOCK, LIMITS.manifest)?.toString('utf8') === mine) fs.rmSync(lock, { force: true }); };
  try { fs.writeFileSync(lock, mine, { flag: 'wx' }); return release; }
  catch (error) { if (error.code !== 'EEXIST') fail('BANK_WRITE_FAILED', `${ROUTES_LOCK}: ${error.code || 'error'}`); }
  const holder = routesHolder(root, ROUTES_LOCK, now);
  if (holder && !holder.live && takeOver(root, holder.bytes, mine, now)) return release;
  return fail('BANK_UPDATE_CONFLICT', `another refresh is running${holder?.live && holder.pid ? ` (process ${holder.pid})` : ''}`);
}
// Several may judge one expired lock at once, so the takeover is claimed first. The claim is a file created exclusively and
// named by the bytes of that one lock; its holder reads the lock again and replaces it by one rename, so the place is never
// empty. A claim stays until a refresh that holds the lock clears the folder: whoever claims later finds another lock. The
// claim of a process that is gone makes room for the next number.
function takeOver(root, judged, mine, now) {
  for (let n = 0; ; n++) {
    const claim = `${ROUTES_SNAPSHOTS}/${sha256(judged)}.${n}.claim`;
    try { fs.writeFileSync(path.join(root, claim), mine, { flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') fail('BANK_WRITE_FAILED', `${claim}: ${error.code || 'error'}`);
      const held = routesHolder(root, claim, now);
      if (!held || held.live) return false;
      continue;
    }
    if (!steady(() => rootFile(root, ROUTES_LOCK, LIMITS.manifest))?.equals(judged)) return false;
    writeFile(root, ROUTES_LOCK, Buffer.from(mine));
    return true;
  }
}
// A lock that is replaced while it is read gives a passing refusal: the look is repeated for a tenth of a second, and only a
// steady refusal says something about the place.
function steady(look) {
  for (let n = 0; ; n++) {
    try { return look(); } catch (error) { if (n === 10) throw error; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
function routesHolder(root, rel, now) {
  const bytes = steady(() => rootFile(root, rel, LIMITS.manifest));
  if (!bytes) return null;
  let held = {};
  try { held = JSON.parse(bytes.toString('utf8')) || {}; } catch { /* cut while it was written: its age is the age of the file */ }
  const pid = Number.isSafeInteger(held.pid) && held.pid > 0 ? held.pid : null, at = Date.parse(held.at);
  const age = Number.isFinite(at) ? now - at : Date.now() - (fs.statSync(path.join(root, rel), { throwIfNoEntry: false })?.mtimeMs ?? 0);
  return { pid, bytes, live: Math.abs(age) <= LOCK_MAX_MS && (pid === null || alive(pid)) };
}

// The rows a client offers without a layer: the tracked rows of the source repository, or the models the client registry
// of a project declares. listed says whether the row came from a listing, so that its absence now means it is gone.
function presentRows(root) {
  const read = rel => rootFile(root, rel, LIMITS.bank * 4)?.toString('utf8') ?? null;
  const json = (text, label) => { try { return JSON.parse(text); } catch { return fail('BANK_INPUT_INVALID', `${label} is not valid JSON`); } };
  const manifest = read('protocol-manifest.json'), bankFile = 'docs/ops/model-bank/route-models.jsonl';
  const tracked = manifest !== null && json(manifest, 'protocol-manifest.json').role === 'source' ? read(bankFile) : null;
  const rows = new Map(), add = (client, row) => rows.set(client, (rows.get(client) || new ModelMap()).set(row.id, row));
  if (tracked !== null) {
    for (const r of tracked.trimEnd().split('\n').map(line => json(line, bankFile))) add(snapshot.routeClient(r.route), { id: r.routeModel, listed: r.inventory === 'live',
      efforts: r.efforts, window: r.window ?? null, maxOutput: r.maxOutput ?? null, pricePerM: r.pricePerM ?? null, free: r.free });
    return { source: true, rows };
  }
  const registry = read('.ai/docs/clients.json');
  for (const [client, card] of Object.entries(registry === null ? {} : json(registry, '.ai/docs/clients.json').clients || {})) {
    for (const id of Array.isArray(card?.models) ? card.models : []) add(client, { id, listed: false });
  }
  return { source: false, rows };
}

// One public list without a name, an address, a key or a project of the user in the request: a plain GET of a fixed URL.
function getPublic(url, limit = PUBLIC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const request = require('node:https').get(url, { headers: { accept: 'application/json' }, agent: false }, response => {
      const parts = [];
      let size = 0;
      if (response.statusCode !== 200) { response.destroy(); reject(Error('status')); return; }
      response.on('data', part => { size += part.length; if (size > PUBLIC_BYTES) request.destroy(Error('size')); else parts.push(part); });
      response.on('end', () => resolve(Buffer.concat(parts).toString('utf8')));
      response.on('error', reject);
    });
    const timer = setTimeout(() => request.destroy(Error('timeout')), limit);
    request.on('close', () => clearTimeout(timer));
    request.on('error', reject);
  });
}
// The price and the window of listed models whose listing is silent, from the public lists, in the order the kernel names
// them. A model matches by its canonical name at its own maker: a record of another maker, or the price of a host that serves
// the model of somebody else, is no answer, and neither is a record whose name ends in another effort word than that of the
// listed model: a public list may sell that name as a model of its own. A source that gives one name several values, or none,
// answers unknown. A free model takes no list price.
async function publicFacts(models, get = getPublic) {
  const { SOURCES } = require('../../.ai/bin/accounting/lib/price-snapshot.cjs'), ids = require('../../.ai/bin/lib/model-identity.cjs');
  // A value of a public list passes the same boundary as a value of a client: out of range or of another type is unknown.
  const { stated } = require('../../.ai/bin/access/clients.cjs');
  const pair = r => { const p = { in: stated.price(Number(r.inputPerM)), out: stated.price(Number(r.outputPerM)) }; return r.inputPerM === null || r.outputPerM === null || p.in === null || p.out === null ? null : p; };
  // The maker of a listed model by its name, else by its provider; a public path spells the maker as a label or with "ai".
  const makerOf = m => [ids.canonicalFamily(m.name), ids.declaredFamily(m.provider)].find(f => f !== 'UNKNOWN');
  const madeBy = (r, maker) => { const vendor = r.platformModelId.split('/')[0].toLowerCase(); return maker !== undefined && [ids.declaredFamily(vendor), vendor, vendor.replace(/ai$/, '')].includes(maker); };
  const wants = models.filter(m => m.window === null || m.pricePerM === null && !m.free), sources = [];
  if (wants.length) {
    await Promise.all(Object.entries(SOURCES).map(async ([id, source], at) => {
      let records = null, timer;
      try {
        const cut = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), PUBLIC_TIMEOUT_MS + 1000); });
        records = source.parse(await Promise.race([get(source.url), cut]), {}).filter(r => r.variant === 'standard' && !r.free);
      } catch { records = null; } finally { clearTimeout(timer); }
      sources[at] = { id, records };
    }));
    const only = values => { const known = [...new Set(values.filter(v => v !== null).map(v => JSON.stringify(v)))]; return known.length === 1 ? JSON.parse(known[0]) : null; };
    const byName = sources.map(s => (s.records || []).reduce((map, r) => { const { id } = snapshot.canon(r.platformModelId); return map.set(id, [...(map.get(id) || []), r]); }, new ModelMap()));
    for (const m of wants) {
      const found = { pricePerM: null, window: null, priceSource: null, windowSource: null };
      for (const [at, map] of byName.entries()) {
        const rows = (map.get(m.name) || []).filter(r => madeBy(r, makerOf(m)) && snapshot.canon(r.platformModelId).effort === (m.effort ?? null));
        const price = m.pricePerM === null && !m.free ? only(rows.filter(r => r.provider === null).map(pair)) : null;
        const window = m.window === null ? only(rows.map(r => stated.count(r.contextLength))) : null;
        if (found.pricePerM === null && price) Object.assign(found, { pricePerM: price, priceSource: sources[at].id });
        if (found.window === null && window) Object.assign(found, { window, windowSource: sources[at].id });
      }
      if (found.pricePerM || found.window) m.set(found);
    }
  }
  return Object.keys(SOURCES).map((id, at) => ({ id, state: !wants.length ? 'not-needed' : sources[at].records ? 'read' : 'unavailable' }));
}

// The listing document, one client at a time through the checked reader: an entry it refuses becomes a failed listing of
// that client and leaves the others as they are.
function checkedListings(doc) {
  const { readListing } = require('../../.ai/bin/access/inventory.cjs'), { modelName } = require('../../.ai/bin/access/clients.cjs');
  const read = entry => readListing(Buffer.from(JSON.stringify({ schema: doc.schema, at: doc.at, listings: [entry] })), modelName).listings[0];
  return doc.listings.map(entry => {
    try { return read(entry); }
    catch { return read({ client: entry.client, state: 'listing-unavailable', command: entry.command, errorClass: 'PARSE_FAILED', refused: 0, models: [] }); }
  });
}

// What a listing changes against the rows that stand: held is the ModelMap of the client. Whether a held model is gone
// is the answer of bank-snapshot.cjs presence and of nothing else: only a whole answer that names a neighbour of the model
// and not the model says so. answer is that whole answer, with the models the project leaves out of its rows: they are
// neighbours too. A fact changed when both sides state it and differ; one that only now is known is learned, and one the
// listing leaves out is silent.
const statedOf = r => ({ price: r.pricePerM ?? r.public?.pricePerM ?? null, context: r.window ?? r.public?.window ?? null, efforts: r.efforts?.length ? [...r.efforts].sort() : null,
  output: r.maxOutput ?? null, free: r.free === true, plan: r.billing ?? null });
function compareClient(models, held, answer = models) {
  const seen = snapshot.presence(answer, require('../../.ai/bin/access/clients.cjs').modelName);
  const gone = held.values().filter(r => seen(r.id) === 'gone').map(r => r.id).sort();
  const changed = [];
  for (const m of models) {
    const old = held.get(m.id);
    if (!old?.listed) continue;
    const was = statedOf(old), is = statedOf(m), fields = Object.keys(was).filter(k => was[k] !== null && is[k] !== null && !same(was[k], is[k]));
    if (fields.length) changed.push({ id: m.id, fields });
  }
  const added = models.filter(m => !held.has(m.id)).map(m => m.id);
  return { new: added, gone, changed, unchanged: models.length - added.length - changed.length };
}

// The next layer from the listings and the present state. A client whose listing failed keeps its models, their dates and
// its gone marks, and so does a client whose listing names no model this project keeps: that is an empty listing, as when
// the client itself names none. In an answer that worked, the models of a provider it does not name stay as they stood,
// each with its own date. A model the project leaves out of its rows gets no row and is not gone: the answer names it,
// and presence is asked about the whole answer. Here the answer is known, so here it is written on every model whether its
// provider answered, was silent or failed (answer). unread says that a layer stands and does not read: what a client had
// listed is then lost until the client answers, and a client that does not answer now carries that word on; a client without
// a listing command never listed anything. Returns { clients, report }, one report per client.
function nextLayer(listings, prior, present, at, unread = false) {
  const report = [], clients = [];
  for (const l of listings) {
    const was = prior?.clients.find(c => c.client === l.client) || null;
    const base = present.rows.get(l.client) || new ModelMap(), before = ModelMap.of(was?.models ?? []);
    // The last listing and the rows of the project together; a model already marked gone counts as new when it comes back.
    const held = ModelMap.of([...before.values().map(m => ({ ...m, listed: true })), ...base.values()]);
    for (const g of was?.gone ?? []) held.delete(g.id);
    // One answer may spell a model twice: the first spelling stands for it.
    const kept = l.state === 'listed' ? ModelMap.of(l.models.filter(m => !snapshot.liveSkip(l.client, m, present.source))).values() : [];
    const entry = { client: l.client, state: l.state, errorClass: l.errorClass, command: l.command, refused: l.refused,
      ...(l.state === 'listed' && !kept.length && { state: 'listing-unavailable', errorClass: 'EMPTY_LISTING' }) };
    if (entry.state !== 'listed') {
      const lost = entry.state === 'no-listing-command' ? null : was ? was.lost : unread ? at : null;
      clients.push({ ...entry, command: l.command ?? was?.command ?? null, listedAt: was?.listedAt ?? null, lost, models: before.values().map(m => ({ ...m, answer: 'failed' })), gone: was?.gone ?? [] });
      report.push({ ...entry, models: 0, kept: was?.listedAt ? was.models.length : base.size, listedAt: was?.listedAt ?? null, lost, new: [], gone: [], changed: [], unchanged: 0 });
      continue;
    }
    const absent = ModelMap.of(was?.gone ?? []);
    const fresh = kept.map(m => {
      const row = snapshot.listedRow(l.client, m, l.command, at), old = before.get(m.id), last = old ?? absent.get(m.id)?.last;
      const output = m.output ?? last?.output ?? null;
      // since is the refresh that first saw the model; null for one that stood before the first refresh. The outputs decide
      // the kind of the model: an answer that leaves them out takes nothing from what an earlier one stated.
      return { id: m.id, provider: m.provider, answer: 'answered', efforts: [...m.efforts], maxOutput: m.maxOutput, pricePerM: m.pricePerM && { ...m.pricePerM }, free: row.free,
        window: m.window ?? last?.window ?? null, windowAt: m.window !== null ? at : last?.windowAt ?? null, kindAt: m.output ? at : last?.kindAt ?? null,
        output: output && [...output], billing: row.billing, since: old ? old.since : held.has(m.id) ? null : at, listedAt: at, public: null };
    });
    const seen = snapshot.presence(l.models, require('../../.ai/bin/access/clients.cjs').modelName);
    const stay = before.values().filter(m => held.has(m.id) && seen(m.id) === 'unknown').map(m => ({ ...m, answer: 'silent' }));
    clients.push({ ...entry, listedAt: at, lost: null, models: [...fresh, ...stay], gone: was?.gone ?? [], held, base, before, fresh, answer: l.models });
  }
  return { clients, report };
}
function closeLayer(draft, at, sources) {
  const report = [...draft.report], clients = draft.clients.map(({ held, base, before, fresh, answer, ...c }) => {
    if (!held) return c;
    const diff = compareClient(fresh, held, answer);
    const listed = ModelMap.of([...c.models, ...answer]), marks = ModelMap.of([...c.gone, ...diff.gone.map(id => {
      const m = before.get(id);
      return m ? { id, at, last: { output: m.output, kindAt: m.kindAt, window: m.window, windowAt: m.windowAt } } : { id, at };
    })]);
    // A gone mark lives while a row of the project still names the model, and otherwise GONE_DAYS days.
    const gone = marks.values().filter(g => !listed.has(g.id) && (base.has(g.id) || Date.parse(at) - Date.parse(g.at) < GONE_DAYS * DAY_MS)).sort((a, b) => a.id < b.id ? -1 : 1);
    report.push({ client: c.client, state: c.state, errorClass: null, refused: c.refused, listedAt: at, models: fresh.length, kept: c.models.length - fresh.length, ...diff });
    return { ...c, gone };
  });
  report.sort((a, b) => a.client < b.client ? -1 : 1);
  return { layer: { schema: ROUTES, at, clients, sources }, report };
}
// What two layers say without their dates: equal facts mean that a new snapshot would only repeat the old one. What the last
// refresh heard of a model (answer) is such a fact: a model that was only kept and is named again gets its new date. The
// state to step back to is the last one whose models differed, and the word of a refresh is no such difference.
const undated = c => c.models.map(({ listedAt, kindAt, windowAt, public: p, ...m }) => ({ ...m, public: p && { pricePerM: p.pricePerM, window: p.window, priceSource: p.priceSource, windowSource: p.windowSource } }));
const factsOf = layer => layer && { clients: layer.clients.map(({ listedAt, gone, ...c }) => ({ ...c, models: undated(c), listed: listedAt !== null, gone: gone.map(g => g.id) })) };
const modelsOf = layer => layer.clients.map(c => ({ client: c.client, models: undated(c).map(({ answer, ...m }) => m), gone: c.gone.map(g => g.id) }));

// The due date of the layer: no layer, one that does not read, one in the form of another build, a layer of
// FRESH_DAYS days, a client whose list is lost, or a bank that expires within WARN_DAYS days and was not followed by a
// refresh since that warning began.
// A rollback counts as a fresh start, or the next session would undo it.
function dueReason(root, now) {
  const bytes = rootFile(root, ROUTES_CURRENT, LIMITS.manifest);
  if (!bytes) return 'no-layer';
  let pointer, layer;
  try { pointer = snapshot.routesPointerOf(bytes); layer = snapshot.routesSnapshot(root, pointer.current); } catch { return 'layer-unreadable'; }
  if (layer.older) return 'layer-in-another-form';
  const at = Math.max(Date.parse(pointer.current.at), Date.parse(pointer.rolledBackAt || pointer.current.at));
  // A clock that stepped back leaves a layer of tomorrow, which its reader calls stale: it is due too.
  if (now < at) return 'layer-dated-ahead';
  if (now - at >= FRESH_DAYS * DAY_MS) return `layer-${FRESH_DAYS}-days-old`;
  // The routes of a client whose list is lost are refused until it answers, so it is asked again after the wait of a failure.
  if (now - at >= RETRY_MS && layer.clients.some(c => c.lost !== null && c.errorClass !== 'NOT_INSTALLED')) return 'client-not-read';
  const expires = Date.parse(pointer.bankExpiresAt || ''), warned = expires - WARN_DAYS * DAY_MS;
  return now >= warned && at < warned ? 'bank-expires-soon' : null;
}
// The machine as the listing commands see it; a test passes its own listings and clock.
function machineListings(now) {
  const clients = require('../../.ai/bin/access/clients.cjs'), os = require('node:os');
  return clients.collectListingsAtOnce({ env: clients.registryEnv(process.env, process.platform), platform: process.platform, home: os.homedir(), cwd: os.tmpdir(), now });
}

// One refresh of the layer under root. opts: now, collect() -> { doc, seconds }, get(url) -> text, write (the file writer),
// auto (started by itself: a layer that is no longer due ends it), present (another tree whose rows stand). Order: listings and
// public facts first, then the snapshot, last the pointer, which names the new state and the one before it in one atomic
// write, and only after the snapshot was read back (movePointer). A cut before that write leaves the old layer whole. Kept:
// the two snapshots the pointer names; every other file of the snapshot folder is a leftover and is removed.
async function refresh(root, opts = {}) {
  const now = clock(opts), at = iso(now), write = guarded(opts.write || writeFile), started = Date.now();
  const release = takeRoutesLock(root, now);
  try {
    if (opts.auto && !dueReason(root, now)) return { outcome: 'not-due', at, report: [], seconds: {}, total: 0 };
    const pointerNow = rootFile(root, ROUTES_CURRENT, LIMITS.manifest), held = snapshot.loadRoutes(root, { now, layerRoot: root });
    // The layer that stands, as the readers of this moment see it: one dated after it gives no fact to the next layer.
    const prior = held?.layer ?? null, present = presentRows(opts.present || root);
    const { doc, seconds } = await (opts.collect || machineListings)(now);
    const listings = checkedListings(doc), failing = listings.filter(l => l.state === 'listing-unavailable' && l.errorClass !== 'NOT_INSTALLED');
    if (failing.length && !listings.some(l => l.state === 'listed')) fail('NO_CLIENT_LISTED', failing.map(l => `${l.client}=${l.errorClass}`).join(','));
    const draft = nextLayer(listings, prior, present, at, held?.state === 'unreadable');
    const silent = draft.clients.filter(c => c.held).flatMap(c => c.fresh.map(m => ({ name: snapshot.liveModelId(c.client, m.id), effort: snapshot.canon(m.id).effort, provider: m.provider, window: m.window, pricePerM: m.pricePerM, free: m.free,
      set: found => { m.public = { ...found, priceAt: found.pricePerM === null ? null : at, windowAt: found.window === null ? null : at }; } })));
    const sources = await publicFacts(silent, opts.get);
    // A public source that did not answer takes nothing away: the fact it gave before stays on its model, each fact by the
    // source that gave it and with the time it was read. The fact of a source that answered now and no longer states it
    // ends, a fact read now stands before a remembered one, and a model that states the fact itself, or is free, keeps no
    // list price.
    const silentSources = new Set(sources.filter(s => s.state === 'unavailable').map(s => s.id));
    if (silentSources.size) for (const c of draft.clients.filter(x => x.held)) for (const m of c.fresh) {
      const old = c.before.get(m.id)?.public;
      const read = m.public || { pricePerM: null, window: null, priceSource: null, windowSource: null, priceAt: null, windowAt: null };
      const price = old?.pricePerM != null && m.pricePerM === null && !m.free && read.pricePerM === null && silentSources.has(old.priceSource);
      const window = old?.window != null && m.window === null && read.window === null && silentSources.has(old.windowSource);
      if (price || window) m.public = { ...read, ...(price && { pricePerM: old.pricePerM, priceSource: old.priceSource, priceAt: old.priceAt }),
        ...(window && { window: old.window, windowSource: old.windowSource, windowAt: old.windowAt }) };
    }
    const { layer, report } = closeLayer(draft, at, sources);
    let bankExpiresAt = null;
    try { bankExpiresAt = freshness(snapshot.load(opts.present || root, { now }).bank, now).expiresAt; } catch { /* a project without a bank has no expiry */ }
    const result = (outcome, date) => ({ outcome, at: date, report, seconds, sources, total: Math.round((Date.now() - started) / 100) / 10 });
    const equal = prior !== null && same(factsOf(prior), factsOf(layer)), dayOld = prior !== null && now - Date.parse(prior.at) >= DAY_MS;
    // A layer that is due is never left as it stands: only a new date ends the reason, or every start would ask again.
    if (equal && !dayOld && !held.pointer.rolledBackAt && !dueReason(root, now)) return result('unchanged', prior.at);
    const bytes = Buffer.from(encode(layer));
    if (bytes.length > LIMITS.bank) fail('BANK_TOO_LARGE', `the route layer has ${bytes.length} bytes, over ${LIMITS.bank}`);
    const current = { at, sha256: sha256(bytes), bytes: bytes.length };
    // Equal models only renew the dates and the states of the clients; the layer to roll back to stays the last one whose
    // models differed. A layer that does not speak for this moment (unreadable, or dated ahead) is no state to step back to,
    // and neither is one in the form of another build.
    const kept = prior !== null && same(modelsOf(prior), modelsOf(layer));
    const previous = prior?.older ? null : kept ? held.pointer.previous : prior ? held.pointer.current : null;
    const file = `${ROUTES_SNAPSHOTS}/${current.sha256}.json`, wrote = rootFile(root, file, LIMITS.bank) === null ? file : null;
    write(root, file, bytes);
    const again = rootFile(root, ROUTES_CURRENT, LIMITS.manifest);
    if ((again === null) !== (pointerNow === null) || again && !again.equals(pointerNow)) fail('BANK_UPDATE_CONFLICT', 'the route layer changed during the refresh');
    movePointer(root, { schema: ROUTES_POINTER, current, previous, rolledBackAt: null, bankExpiresAt }, write, now, wrote);
    pruneRoutes(root, [current, previous]);
    return result(kept ? 'renewed' : 'applied', at);
  } finally { release(); }
}
// A published snapshot is readable: the pointer moves, forward or back, only to a state that the loaders of the consumers
// read at this moment. The reader of the layer reads the bytes of the new pointer and the snapshot it names, whole, the
// public facts included (bank-snapshot.cjs loadRoutes); the rows of the advice are laid over it; the listing document of
// the tracked build is taken from it. A state that does not read is not published: the pointer that stood stays, the
// snapshot this refresh wrote for it (wrote) is removed, and the refusal names the reason.
function movePointer(root, pointer, write, now, wrote = null) {
  const bytes = Buffer.from(encode(pointer));
  let why = null;
  try {
    const read = snapshot.loadRoutes(root, { now, layerRoot: root, pointer: bytes });
    if (!read?.layer) why = read?.reason || (read ? 'DATED_AHEAD' : 'NO_LAYER');
    else if (read.layer.older) why = 'ANOTHER_FORM';
    else {
      snapshot.overlayRoutes([], read.layer, { cap: () => 1, identity: () => null });
      require('../../.ai/bin/access/inventory.cjs').readListing(Buffer.from(JSON.stringify(snapshot.listingOf(read.layer))), require('../../.ai/bin/access/clients.cjs').modelName);
    }
  } catch { why = 'CONSUMER_REFUSED'; }
  if (why !== null) {
    const left = wrote && pathSafe.realInside(root, wrote, { refuseHardlinks: true });
    if (left?.ok) fs.rmSync(left.real, { force: true });
    fail('BANK_INPUT_INVALID', `the route layer of ${pointer.current.at} does not read back (${why}); the layer that stood stays`);
  }
  write(root, ROUTES_CURRENT, bytes);
}
function pruneRoutes(root, keep) {
  const names = new Set(keep.filter(Boolean).map(s => `${s.sha256}.json`)), where = pathSafe.realInside(root, ROUTES_SNAPSHOTS);
  if (!where.ok || !where.exists) return;
  for (const entry of fs.readdirSync(where.real, { withFileTypes: true })) if (entry.isFile() && !names.has(entry.name)) fs.rmSync(path.join(where.real, entry.name), { force: true });
}
// One step back: the pointer names the previous state as current in one atomic write, and the one it replaces as previous.
function rollbackRoutes(root, opts = {}) {
  const now = clock(opts), write = guarded(opts.write || writeFile), release = takeRoutesLock(root, now);
  try {
    const bytes = rootFile(root, ROUTES_CURRENT, LIMITS.manifest);
    if (!bytes) fail('BANK_MISSING', 'this project has no route layer; there is nothing to roll back');
    const pointer = snapshot.routesPointerOf(bytes);
    if (!pointer.previous) fail('BANK_MISSING', 'the route layer has no previous state');
    movePointer(root, { ...pointer, current: pointer.previous, previous: pointer.current, rolledBackAt: iso(now) }, write, now);
    return { outcome: 'rolled-back', at: pointer.previous.at, report: [], seconds: {}, total: 0 };
  } finally { release(); }
}

// ---- the start by itself: a session start and a launch ask here, and neither waits for the refresh ----
const autoAt = root => { try { return JSON.parse(rootFile(root, ROUTES_AUTO, LIMITS.manifest)?.toString('utf8') ?? 'null'); } catch { return null; } };
const autoWrite = (root, value) => writeFile(root, ROUTES_AUTO, Buffer.from(encode({ schema: 'assignment-routes-auto/1', ...value })));
const COMMAND = 'node tools/assign/bank-update.cjs refresh';
// Returns the one line to print, or null. from is a tree of the project; a seat a launcher started never starts it (its
// launch asked already, and its client folders may be the seat's own). deps: env, now, spawn, layerRoot.
function startIfDue(from, deps = {}) {
  const env = deps.env || process.env, now = deps.now ?? Date.now();
  if (snapshot.testRun(env) || require('../../.ai/bin/lib/seat-heavy.cjs').seatEnvironment(env)) return null;
  try {
    const root = deps.layerRoot || snapshot.layerRoot(from, env);
    if (!require('../../.ai/bin/operator/layer.cjs').loadSettings(root).modelsRefresh.auto) return null;
    const why = dueReason(root, now);
    if (!why || routesHolder(root, ROUTES_LOCK, now)?.live) return null;
    const held = autoAt(root), auto = held && Date.parse(held.at) <= now ? held : null; // a record of tomorrow says nothing today
    // A start of the last minute may not hold its lock yet.
    if (auto && !auto.reason && now - Date.parse(auto.at) < 60000) return null;
    if (auto && now < Date.parse(auto.nextAt)) return `MODELS-REFRESH waits reason=${auto.reason || 'interrupted'} nextTry=${auto.nextAt} command="${COMMAND}"`;
    let release;
    try { release = takeRoutesLock(root, now); } catch (error) { if (error.code === 'BANK_UPDATE_CONFLICT') return null; throw error; }
    // The reservation comes before the start: a start that dies still leaves the wait before the next one.
    try { if (!same(autoAt(root), held)) return null; autoWrite(root, { at: iso(now), reason: null, nextAt: iso(now + RETRY_MS) }); } finally { release(); }
    const child = (deps.spawn || require('node:child_process').spawn)(process.execPath, [__filename, 'refresh', '--auto', '--root', root],
      { cwd: require('node:os').tmpdir(), env, detached: true, stdio: 'ignore', windowsHide: true });
    child.on?.('error', () => {});
    child.unref?.();
    return `MODELS-REFRESH started in the background reason=${why}`;
  } catch (error) { return `MODELS-REFRESH not started reason=${error.code || 'UNAVAILABLE'} command="${COMMAND}"`; }
}
// The end of a start by itself: a success needs no record, a failure leaves its reason and the time of the next try.
async function autoRefresh(root, opts = {}) {
  try {
    const result = await refresh(root, { ...opts, auto: true });
    const where = pathSafe.realInside(root, ROUTES_AUTO, { refuseHardlinks: true });
    if (where.ok) fs.rmSync(where.real, { force: true });
    return result;
  } catch (error) {
    // The clients and their error classes are words of the kernel; any other text of an error stays out of the record.
    const reason = error.code === 'NO_CLIENT_LISTED' ? `${error.code}(${error.detail})` : error.code || 'REFRESH_FAILED';
    if (error.code !== 'BANK_UPDATE_CONFLICT') autoWrite(root, { at: iso(clock(opts)), reason, nextAt: iso(clock(opts) + RETRY_MS) });
    throw error;
  }
}

function refreshLines(r) {
  const lines = [], few = (label, list) => { for (const x of list.slice(0, SHOWN)) lines.push(`  ${label} ${x}`); if (list.length > SHOWN) lines.push(`  ${label} and ${list.length - SHOWN} more`); };
  for (const c of r.report) {
    const time = r.seconds[c.client] === undefined ? '' : ` seconds=${r.seconds[c.client]}`;
    if (c.state !== 'listed') { lines.push(`MODELS client=${c.client} state=${c.state}${c.errorClass ? ` reason=${c.errorClass}` : ''}${time} kept=${c.kept} dated=${c.listedAt || (c.lost ? 'unknown-until-it-answers' : 'before-the-first-refresh')}`); continue; }
    lines.push(`MODELS client=${c.client} state=listed${time} models=${c.models} new=${c.new.length} gone=${c.gone.length} changed=${c.changed.length} unchanged=${c.unchanged} refusedNames=${c.refused}`);
    few('new', c.new); few('gone', c.gone); few('changed', c.changed.map(x => `${x.id} (${x.fields.join(', ')})`));
  }
  if (r.sources) lines.push(`MODELS public ${r.sources.map(x => `${x.id}=${x.state}`).join(' ')}`);
  const sum = k => r.report.reduce((n, c) => n + c[k].length, 0);
  lines.push(`MODELS-REFRESH ${r.outcome} at=${r.at} new=${sum('new')} gone=${sum('gone')} changed=${sum('changed')} seconds=${r.total}`);
  return lines;
}
// The tracked bank files of the source repository, from the layer that stands: only a package asks for this. The builder
// owns those files; it takes the listing from the layer and runs no client again.
const TRACKED_BUILDER = path.join(snapshot.ROOT, 'tools/assign/model-bank-build.cjs');
const TRACKED_LISTING = 'docs/ops/model-bank/live-listing.json';
function writeTracked(repo, deps = {}) {
  if (!fs.existsSync(TRACKED_BUILDER) || path.resolve(repo) !== snapshot.ROOT) fail('BANK_SOURCE_ONLY', 'the tracked bank files are written in the source repository of the kernel, by the command of that tree');
  const held = snapshot.loadRoutes(repo), tracked = JSON.parse(fs.readFileSync(path.join(repo, TRACKED_LISTING), 'utf8'));
  if (!held?.layer || held.layer.older) fail('BANK_MISSING', 'no route layer to write from; run refresh first');
  if (Date.parse(held.layer.at) <= Date.parse(tracked.at)) fail('BANK_VERSION_CONFLICT', `the tracked listing of ${tracked.at} is not older than the layer of ${held.layer.at}`);
  const r = (deps.spawnSync || require('node:child_process').spawnSync)(process.execPath, [TRACKED_BUILDER, '--live-inventory', '--capture', path.join(repo, TRACKED_LISTING)],
    { cwd: repo, encoding: 'utf8', windowsHide: true, timeout: 300000 });
  if (r.status !== 0) fail('BANK_WRITE_FAILED', `the tracked builder stopped: ${String(r.stderr || r.error?.code || '').trim().split('\n').find(line => /Error/.test(line)) || 'no reason given'}`);
  return r.stdout;
}

const resultLine = r => `BANK-UPDATE ${r.outcome} id=${r.id} sha256=${r.sha256} ageDays=${r.ageDays} state=${r.state}`
  + `${r.previous ? ` previous=${r.previous}` : ''}${r.state === 'stale' ? ` adviceOnly=true reasons=${r.reasons.join(',')}` : ''}\n`
  + (r.warning ? warningLine(r.warning) : '');
const USAGE = 'Usage: bank-update.cjs check BUNDLE_DIR --expect-sha256 HASH [--root DIR]\n'
  + '       bank-update.cjs apply BUNDLE_DIR --expect-sha256 HASH --expect-current HASH|none --declared-by NAME [--root DIR]\n'
  + '       bank-update.cjs apply --rollback --expect-current HASH --declared-by NAME [--root DIR]\n'
  + '       bank-update.cjs clear-lock [--force] [--root DIR]\n'
  + '       bank-update.cjs refresh [--root DIR]   renews the models of every client: new, gone, changed; sends no prompt to a model\n'
  + '       bank-update.cjs refresh --rollback [--root DIR]   one step back to the models before the last refresh\n'
  + '       bank-update.cjs refresh --write-tracked   source repository only: writes the tracked bank files from the last refresh\n';

// The layer of a linked worktree is the one of its main checkout when both hold one build of the reader, and its own
// otherwise (bank-snapshot.cjs layerRoot). A failure prints its reason and changes nothing.
async function refreshMain(tree, flags, out, err) {
  try {
    const root = snapshot.layerRoot(tree);
    if (flags.tracked) { out.write(writeTracked(tree)); return 0; }
    const result = flags.rollback ? rollbackRoutes(root) : await (flags.auto ? autoRefresh : refresh)(root);
    out.write(refreshLines(result).join('\n') + '\n');
    return 0;
  } catch (error) {
    const known = error instanceof BankError;
    err.write(`MODELS-REFRESH ${known ? 'REFUSED' : 'FAILED'} ${String(error && error.message || error).split('\n')[0]}\n`);
    return known ? 2 : 1;
  }
}

function main(argv, out = process.stdout, err = process.stderr) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (['--expect-sha256', '--expect-current', '--declared-by', '--root'].includes(argv[i])) {
      if (i + 1 >= argv.length || Object.hasOwn(flags, argv[i])) { err.write(USAGE); return 2; }
      flags[argv[i]] = argv[++i];
    } else if (argv[i] === '--rollback') flags.rollback = true;
    else if (argv[i] === '--auto') flags.auto = true;
    else if (argv[i] === '--write-tracked') flags.tracked = true;
    else if (argv[i] === '--force') flags.force = true;
    else rest.push(argv[i]);
  }
  const root = path.resolve(flags['--root'] || snapshot.ROOT);
  const only = keys => Object.keys(flags).every(k => keys.includes(k));
  if (rest[0] === 'refresh' && rest.length === 1 && only(['--root', 'rollback', 'auto', 'tracked']) && Object.keys(flags).filter(k => k !== '--root').length <= 1) return refreshMain(root, flags, out, err);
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

if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) Promise.resolve(main(process.argv.slice(2))).then(code => { process.exitCode = code; });
module.exports = { DIR, PREVIOUS, LOCK, ROLLBACK, recoverRollback, BUNDLE_BANK, BUNDLE_MANIFEST, idOrder, checkBundle, pointerAt, pointed, writeFile, ensureDir, withLock, clearLock,
  compare, apply, rollback, resultLine, ROUTES_LOCK, ROUTES_AUTO, LOCK_MAX_MS, RETRY_MS, compareClient, dueReason, movePointer, refresh, rollbackRoutes, startIfDue, autoRefresh,
  refreshLines, writeTracked, main };
