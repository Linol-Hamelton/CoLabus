'use strict';
// The runtime reader of the assignment bank: one reader for the kernel and for an installed project. It reads the
// bank a host applied (the pointer .ai/model-bank/current.json and its snapshot) or else the default bank of the
// product, checks it whole before any use (closed schemas, canonical bytes, hash, kernel dimensions), and gives a
// receipt of what was read and how old it is. A bank older than the freshness window is stale: advice only, never
// an automatic start. A refusal is one named code; a broken host bank never falls back to the default one.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decode, parseJsonUnique, IGNORABLE_FORMAT_RE } = require('../../.ai/bin/lib/text-safe.cjs');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const { validate } = require('../../.ai/bin/accounting/lib/schema-check.cjs');
const { sortKeys } = require('../../.ai/bin/accounting/lib/canon.cjs');
const registryReader = require('./dimension-registry.cjs');
const BANK_SCHEMA_DOC = require('../../docs/product/assignment-bank/bank.schema.json');
const MANIFEST_SCHEMA_DOC = require('../../docs/product/assignment-bank/manifest.schema.json');

const ROOT = path.resolve(__dirname, '../..');
const BANK = 'assignment-bank/1';
const MANIFEST = 'assignment-bank-manifest/1';
const RECEIPT = 'assignment-bank-receipt/1';
const POINTER = 'assignment-bank-pointer/1';
const DEFAULT_BANK = 'docs/product/assignment-bank/default.json';
const DEFAULT_MANIFEST = 'docs/product/assignment-bank/manifest.json';
const CURRENT = '.ai/model-bank/current.json';
const SNAPSHOTS = '.ai/model-bank/snapshots';
// The kernel files whose bytes the dimensionsHash binds, in this order; the task dimensions join at the end with their schema.
const DIMENSION_FILES = Object.freeze(['dimensions', 'dimensions.schema', 'benchmark-crosswalk', 'benchmark-crosswalk.schema',
  'dimension-adjacency', 'dimension-adjacency.schema'].map(b => `docs/ops/model-bank/${b}.json`));
const TASK_DIMENSION_FILES = Object.freeze(['task-dimensions', 'task-dimensions.schema'].map(b => `docs/ops/model-bank/${b}.json`));
// Byte limits are read from the file size before any buffer is allocated; row limits right after the parse.
// The bank has one cap wherever it lives (the default bank of the product or a bundle a host applies): the one
// exception of the product file limit, 4 MiB; a larger bank waits for the owner, never a wider cap here.
const LIMITS = Object.freeze({ bank: 4194304, manifest: 16 * 1024, models: 4096, aliases: 16384, slices: 65536, priceRecords: 16384, depth: 16 });
// A bank is fresh up to this many days after it was generated, both ends included; its prices by their own times.
const FRESH_DAYS = 30;
// Every read warns when this many days or fewer of the window remain.
const WARN_DAYS = 5;
const DAY_MS = 86400000;
const PRICE = Object.freeze(['platform', 'canonicalId', 'priceKind', 'variant', 'inputPerM', 'outputPerM', 'fetchedAt']);
const ID_RE = /^([0-9]{4}-[0-9]{2}-[0-9]{2})\.[1-9][0-9]{0,5}$/;
const HEX_RE = /^[0-9a-f]{64}$/;
// A control character, a lone surrogate or an invisible format character inside any key or string.
const HIDDEN_RE = new RegExp(`[\\u0000-\\u001f\\u007f]|[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]|${IGNORABLE_FORMAT_RE.source}`, 'u');
const ISO_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$';
const HEX_PATTERN = '^[0-9a-f]{64}$';
const ID_PATTERN = '^[0-9]{4}-[0-9]{2}-[0-9]{2}\\.[1-9][0-9]{0,5}$';
// The pointer of a host: which snapshot is current; the snapshot path is derived from sha256, never read from it.
const POINTER_SCHEMA = Object.freeze({ type: 'object', additionalProperties: false, required: ['schema', 'id', 'sha256', 'bytes', 'declaredBy', 'declaredAt'],
  properties: { schema: { type: 'string', enum: [POINTER] }, id: { type: 'string', pattern: ID_PATTERN }, sha256: { type: 'string', pattern: HEX_PATTERN },
    bytes: { type: 'integer', minimum: 1, maximum: LIMITS.bank }, declaredBy: { type: 'string', minLength: 1, maxLength: 128 },
    declaredAt: { type: 'string', pattern: ISO_PATTERN } } });
// The receipt a launch keeps: exactly what was read, its age in whole days and its state.
const RECEIPT_SCHEMA = Object.freeze({ type: 'object', additionalProperties: false, required: ['schema', 'id', 'sha256', 'bytes', 'generatedAt', 'ageDays', 'state', 'origin'],
  properties: { schema: { type: 'string', enum: [RECEIPT] }, id: { type: 'string', pattern: ID_PATTERN }, sha256: { type: 'string', pattern: HEX_PATTERN },
    bytes: { type: 'integer', minimum: 1, maximum: LIMITS.bank }, generatedAt: { type: 'string', pattern: ISO_PATTERN },
    ageDays: { type: 'integer', minimum: -36500, maximum: 36500 }, state: { type: 'string', enum: ['fresh', 'stale'] }, origin: { type: 'string', enum: ['default', 'host'] } } });

class BankError extends Error {
  constructor(code, detail) { super(`${code}: ${detail}`); this.code = code; this.detail = detail; }
}
const fail = (code, detail) => { throw new BankError(code, detail); };
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const day = s => typeof s === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00.000Z`))
  && new Date(`${s}T00:00:00.000Z`).toISOString().slice(0, 10) === s;
const isoExact = s => typeof s === 'string' && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s;

// A dot of a pattern outside a character class must be escaped: a bare one matches any character, so a decimal
// point or a date separator written that way admits 1X5 or 007.
function bareDot(pattern) {
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') i++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '.' && !inClass) return true;
  }
  return false;
}

// The schema files keep one copy of a repeated part under $defs; the checker has no $ref, so a reference is
// replaced by its part here. Only the local form #/$defs/NAME exists, and a cycle is refused.
function expand(schema) {
  const defs = schema.$defs || {};
  const walk = (node, seen) => {
    if (Array.isArray(node)) return node.map(n => walk(n, seen));
    if (!node || typeof node !== 'object') return node;
    if (typeof node.pattern === 'string' && bareDot(node.pattern)) throw new Error(`bank schema pattern ${node.pattern} has an unescaped dot`);
    if (Object.hasOwn(node, '$ref')) {
      const name = /^#\/\$defs\/([A-Za-z]+)$/.exec(node.$ref)?.[1];
      if (Object.keys(node).length !== 1 || !name || !Object.hasOwn(defs, name) || seen.includes(name)) throw new Error(`bank schema reference ${node.$ref} is unresolved`);
      return walk(defs[name], [...seen, name]);
    }
    return Object.fromEntries(Object.entries(node).filter(([k]) => k !== '$defs' && k !== '$comment').map(([k, v]) => [k, walk(v, seen)]));
  };
  return walk(schema, []);
}
const BANK_SCHEMA = expand(BANK_SCHEMA_DOC);
const MANIFEST_SCHEMA = expand(MANIFEST_SCHEMA_DOC);
// The wire schema declares a common cell shape and the original required keys.
// Bind the allowed keys to the checked registry before validating any payload.
const dimensionCells = BANK_SCHEMA.properties.models.items.properties.public.properties.dimensions;
const requiredDimensions = Object.freeze([...dimensionCells.required]);
const dimensionIds = registryReader.load().ids;
if (requiredDimensions.some(id => !dimensionIds.includes(id))) throw new Error('bank schema requires an unknown dimension');
dimensionCells.properties = Object.fromEntries(dimensionIds.map(id => [id, dimensionCells.additionalProperties]));
dimensionCells.additionalProperties = false;

// One regular file, read whole within the limit: never a link, a hard link or a file replaced between the
// look and the read. `io` is the file system (a test passes a wrapper to swap the file under the reader).
function readBounded(file, limit, io = fs) {
  let st;
  try { st = io.lstatSync(file, { bigint: true }); } catch (error) { fail(error.code === 'ENOENT' ? 'BANK_MISSING' : 'BANK_PATH_UNSAFE', `${path.basename(file)} cannot be read (${error.code || 'error'})`); }
  if (st.isSymbolicLink()) fail('BANK_PATH_UNSAFE', `${path.basename(file)} is a link`);
  if (!st.isFile()) fail('BANK_PATH_UNSAFE', `${path.basename(file)} is not a regular file`);
  if (st.nlink !== 1n) fail('BANK_PATH_UNSAFE', `${path.basename(file)} has ${st.nlink} hard links`);
  if (st.size > limit) fail('BANK_TOO_LARGE', `${path.basename(file)} has ${st.size} bytes, over ${limit}`);
  const fd = io.openSync(file, 'r');
  try {
    const now = io.fstatSync(fd, { bigint: true });
    if (now.ino !== st.ino || now.dev !== st.dev || !now.isFile()) fail('BANK_PATH_UNSAFE', `${path.basename(file)} was swapped during the read`);
    if (now.size > limit) fail('BANK_TOO_LARGE', `${path.basename(file)} has ${now.size} bytes, over ${limit}`);
    const buf = Buffer.alloc(Number(now.size));
    let at = 0;
    while (at < buf.length) {
      const got = io.readSync(fd, buf, at, buf.length - at, at);
      if (!got) fail('BANK_PATH_UNSAFE', `${path.basename(file)} changed during the read`);
      at += got;
    }
    if (io.readSync(fd, Buffer.alloc(1), 0, 1, at)) fail('BANK_PATH_UNSAFE', `${path.basename(file)} changed during the read`);
    return buf;
  } finally { io.closeSync(fd); }
}

// A file of the host root by its fixed relative path: every segment below the root is a real directory or file of
// that root (no link, junction or mount leading elsewhere, no hard link). Absent: null.
function rootFile(root, rel, limit, io = fs) {
  const where = pathSafe.realInside(root, rel, { refuseHardlinks: true });
  if (!where.ok) fail('BANK_PATH_UNSAFE', `${rel} is outside the host root (${where.reason || 'unsafe'})`);
  if (!where.exists) return null;
  return readBounded(where.real, limit, io);
}

// Strict JSON: UTF-8 without BOM, LF only, one final LF, no duplicate key, no hidden character in any key or
// string, every number finite and every integer safe, at most LIMITS.depth levels.
function strictJson(bytes, label, code = 'BANK_INPUT_INVALID') {
  const text = decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'refuse' });
  if (!text.ok) fail(code, `${label}: ${text.problems[0].code}`);
  let value;
  try { value = parseJsonUnique(text.text); } catch (error) { fail(code, `${label}: ${error.code || 'JSON_SYNTAX'}`); }
  const walk = (v, depth) => {
    if (depth > LIMITS.depth) fail(code, `${label}: nested deeper than ${LIMITS.depth}`);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) fail(code, `${label}: a number is not finite`);
      if (Number.isInteger(v) && !Number.isSafeInteger(v)) fail(code, `${label}: an integer is outside the safe range`);
    } else if (typeof v === 'string') {
      if (HIDDEN_RE.test(v)) fail(code, `${label}: a string holds a control or invisible character`);
    } else if (Array.isArray(v)) v.forEach(x => walk(x, depth + 1));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) {
      if (HIDDEN_RE.test(k)) fail(code, `${label}: a key holds a control or invisible character`);
      walk(x, depth + 1);
    }
  };
  walk(value, 0);
  return value;
}

// Canonical bytes: object keys sorted at every depth, no whitespace, one LF. Arrays keep the order project() gave.
const encode = value => JSON.stringify(sortKeys(value)) + '\n';
const priceKey = r => JSON.stringify(PRICE.map(k => r[k]));
const inOrder = (rows, key, label, strict = true) => {
  for (let i = 1; i < rows.length; i++) {
    const a = key(rows[i - 1]), b = key(rows[i]);
    if (a > b || strict && a === b) fail('BANK_INPUT_INVALID', `${label} ${String(b).slice(0, 80)} is ${a === b ? 'repeated' : 'out of order'}`);
  }
};

// The hash of the kernel dimension files of a root (the host's own kernel files on a host), each read like every
// other file of the root: a linked directory or file on the way is refused, never followed out of the root.
function dimensionsHash(root = ROOT, code = 'BANK_INCOMPATIBLE') {
  const read = rel => rootFile(root, rel, LIMITS.manifest * 64);
  return kernelHash(read, code);
}
// The same hash over the kernel files as `read` gives them (a relative path to bytes, or null when absent): a product
// gate reads them from the tree it checks, the exporter through the product projection.
function kernelHash(read, code = 'BANK_INCOMPATIBLE') {
  const kernel = DIMENSION_FILES.map(rel => read(rel) || fail('BANK_MISSING', `${rel} is absent`));
  const task = TASK_DIMENSION_FILES.map(read).filter(Boolean);
  if (task.length === 1) fail(code, 'the task dimensions come with their schema or not at all');
  return sha256(Buffer.concat([...kernel, ...task]));
}

// The rules the closed schema cannot state.
function rules(bank) {
  if (!day(ID_RE.exec(bank.id)[1])) fail('BANK_INPUT_INVALID', `bank id ${bank.id} names no real date`);
  if (!day(bank.prices.id)) fail('BANK_INPUT_INVALID', `price snapshot ${bank.prices.id} names no real date`);
  for (const [label, at] of [['generatedAt', bank.generatedAt], ['prices.capturedAt', bank.prices.capturedAt]]) {
    if (!isoExact(at)) fail('BANK_INPUT_INVALID', `${label} is not an exact UTC time`);
  }
  inOrder(bank.models, x => x.id, 'model');
  for (const model of bank.models) for (const [d, cell] of Object.entries(model.public.dimensions)) {
    const where = `model ${model.id} ${d}`;
    if (cell.groups !== cell.groupsDetail.length) fail('BANK_INPUT_INVALID', `${where}: groups ${cell.groups} for ${cell.groupsDetail.length} group records`);
    if (cell.strength !== null && (cell.groups === 0 || !['thin', 'ok'].includes(cell.state))) fail('BANK_INPUT_INVALID', `${where}: a strength without a scored state`);
    if (cell.strength === null && ['thin', 'ok'].includes(cell.state)) fail('BANK_INPUT_INVALID', `${where}: a scored state without a strength`);
    for (const g of cell.groupsDetail) {
      if (g.rank > g.n || g.weight <= 0 || !g.rowIds.length || !g.dates.length) fail('BANK_INPUT_INVALID', `${where}: group ${g.benchmarkId} is out of range`);
      if (g.dates.some(x => x !== null && !day(x))) fail('BANK_INPUT_INVALID', `${where}: group ${g.benchmarkId} names no real date`);
    }
  }
  inOrder(bank.aliases, a => a.key, 'alias');
  const known = new Set(bank.models.map(x => x.id));
  for (const a of bank.aliases) if (!known.has(a.modelId)) fail('BANK_INPUT_INVALID', `alias ${a.key} names no model of the bank`);
  // The price snapshot travels with the bank: a bank without a price is not a bundle.
  if (!bank.prices.records.length) fail('BANK_INPUT_INVALID', 'the bank carries no price record');
  inOrder(bank.prices.records, priceKey, 'price record', false);
  for (const r of bank.prices.records) if (!day(r.fetchedAt.slice(0, 10)) || Number.isNaN(Date.parse(r.fetchedAt))) fail('BANK_INPUT_INVALID', `price ${r.canonicalId} has no real fetch time`);
  inOrder(bank.slices, s => s.rowId, 'slice');
  for (const s of bank.slices) if (s.date !== null && !day(s.date)) fail('BANK_INPUT_INVALID', `slice ${s.rowId} names no real date`);
}

function manifestOf(bank, bytes) {
  return { schema: MANIFEST, id: bank.id, generatedAt: bank.generatedAt, readerSchema: BANK, dimensionsHash: bank.dimensionsHash, bytes: bytes.length, sha256: sha256(bytes) };
}

// The check of one bundle: the manifest first (its reader schema, then the byte count and the hash of the
// bank), then the bank itself. opts.manifest is the manifest bytes; opts.expectSha256 the hash the host owner
// took from the publication; opts.dimensionsHash the kernel's.
function check(bytes, opts = {}) {
  const limit = LIMITS.bank;
  if (!Buffer.isBuffer(bytes)) fail('BANK_INPUT_INVALID', 'the bank is not bytes');
  if (bytes.length > limit) fail('BANK_TOO_LARGE', `the bank has ${bytes.length} bytes, over ${limit}`);
  const sha = sha256(bytes);
  let manifest = null;
  if (opts.manifest !== undefined) {
    if (!Buffer.isBuffer(opts.manifest)) fail('BANK_INPUT_INVALID', 'the manifest is not bytes');
    if (opts.manifest.length > LIMITS.manifest) fail('BANK_TOO_LARGE', `the manifest has ${opts.manifest.length} bytes, over ${LIMITS.manifest}`);
    manifest = strictJson(opts.manifest, 'manifest');
    const problems = validate(MANIFEST_SCHEMA, manifest);
    if (problems.length) fail('BANK_INPUT_INVALID', `manifest ${problems[0]}`);
    if (manifest.readerSchema !== BANK) fail('BANK_INCOMPATIBLE', `the manifest needs reader ${manifest.readerSchema}; this reader is ${BANK}`);
    if (!opts.manifest.equals(Buffer.from(encode(manifest)))) fail('BANK_INPUT_INVALID', 'the manifest bytes are not its canonical encoding');
    if (manifest.bytes !== bytes.length) fail('BANK_HASH_MISMATCH', `the manifest names ${manifest.bytes} bytes; the bank has ${bytes.length}`);
    if (manifest.sha256 !== sha) fail('BANK_HASH_MISMATCH', `the manifest names sha256 ${manifest.sha256}; the bank has ${sha}`);
  }
  if (opts.expectSha256 !== undefined && opts.expectSha256 !== sha) fail('BANK_HASH_MISMATCH', `expected sha256 ${opts.expectSha256}; the bank has ${sha}`);
  const bank = strictJson(bytes, 'bank');
  if (!bank || typeof bank !== 'object' || Array.isArray(bank)) fail('BANK_INPUT_INVALID', 'the bank is not an object');
  // Row limits before the schema walk, so an oversized list is never walked.
  const lists = [['models', bank.models, LIMITS.models], ['aliases', bank.aliases, LIMITS.aliases], ['slices', bank.slices, LIMITS.slices],
    ['price records', bank.prices?.records, LIMITS.priceRecords]];
  for (const [label, rows, max] of lists) if (Array.isArray(rows) && rows.length > max) fail('BANK_INPUT_INVALID', `${rows.length} ${label}, over ${max}`);
  const problems = validate(BANK_SCHEMA, bank);
  if (problems.length) fail('BANK_INPUT_INVALID', problems[0]);
  rules(bank);
  if (!bytes.equals(Buffer.from(encode(bank)))) fail('BANK_INPUT_INVALID', 'the bank bytes are not its canonical encoding');
  if (manifest && (manifest.id !== bank.id || manifest.generatedAt !== bank.generatedAt || manifest.dimensionsHash !== bank.dimensionsHash)) {
    fail('BANK_INPUT_INVALID', 'the manifest describes another bank');
  }
  if (opts.dimensionsHash !== undefined && bank.dimensionsHash !== opts.dimensionsHash) fail('BANK_INCOMPATIBLE', 'the bank was built for other kernel dimensions');
  return { bank, bytes: bytes.length, sha256: sha };
}

// The age of a bank at `now`: fresh while now is not before generatedAt and at most FRESH_DAYS after it (exactly
// FRESH_DAYS is fresh), and every price time likewise. A bank from the future or with a price outside the window is
// stale. Reasons name what made it stale. The bank and its prices expire on one date: FRESH_DAYS after the oldest
// of generatedAt, the price capture and every price fetch; daysLeft counts whole days to it, a part day as one.
function freshness(bank, now) {
  const reasons = [];
  const old = at => { const t = Date.parse(at); return !(t <= now) || now - t > FRESH_DAYS * DAY_MS; };
  const generated = Date.parse(bank.generatedAt);
  if (generated > now) reasons.push('generated-in-the-future');
  else if (now - generated > FRESH_DAYS * DAY_MS) reasons.push(`older-than-${FRESH_DAYS}-days`);
  if (old(bank.prices.capturedAt) || bank.prices.records.some(r => old(r.fetchedAt))) reasons.push('price-outside-window');
  const start = bank.prices.records.reduce((m, r) => Math.min(m, Date.parse(r.fetchedAt)), Math.min(generated, Date.parse(bank.prices.capturedAt)));
  const expires = start + FRESH_DAYS * DAY_MS;
  return { ageDays: Math.floor((now - generated) / DAY_MS), state: reasons.length ? 'stale' : 'fresh', reasons,
    expiresAt: new Date(expires).toISOString(), daysLeft: Math.ceil((expires - now) / DAY_MS) };
}

// The warning of a fresh bank with WARN_DAYS or fewer days left; null otherwise (a stale bank is advice only instead).
const warningOf = (id, age) => (age.state === 'fresh' && age.daysLeft <= WARN_DAYS ? { id, daysLeft: age.daysLeft, expiresAt: age.expiresAt } : null);
const warningLine = w => `WARN BANK_EXPIRES_SOON id=${w.id} daysLeft=${w.daysLeft} expiresAt=${w.expiresAt}\n`;

function pointerOf(bytes) {
  if (bytes.length > LIMITS.manifest) fail('BANK_TOO_LARGE', `the pointer has ${bytes.length} bytes, over ${LIMITS.manifest}`);
  const pointer = strictJson(bytes, 'pointer');
  const problems = validate(POINTER_SCHEMA, pointer);
  if (problems.length) fail('BANK_INPUT_INVALID', `pointer ${problems[0]}`);
  if (!bytes.equals(Buffer.from(encode(pointer)))) fail('BANK_INPUT_INVALID', 'the pointer bytes are not its canonical encoding');
  if (!isoExact(pointer.declaredAt)) fail('BANK_INPUT_INVALID', 'the pointer declaredAt is not an exact UTC time');
  return pointer;
}

// The bank of a host root. The host pointer wins when it exists, and then only its snapshot is read: a pointer
// without its snapshot, or a snapshot that fails its check, is refused, never replaced by the default bank. Without
// a pointer the default bank and its manifest are read. opts.now is the clock (ms or ISO); opts.io the file system.
// Returns { bank, receipt, pin, reasons, warning }; the pin is what a recheck compares before a launch.
function load(root = ROOT, opts = {}) {
  const now = typeof opts.now === 'number' ? opts.now : Date.parse(opts.now || new Date().toISOString());
  if (!Number.isFinite(now)) fail('BANK_INPUT_INVALID', 'the clock is not a time');
  const io = opts.io || fs;
  const kernel = dimensionsHash(root);
  const pointerBytes = rootFile(root, CURRENT, LIMITS.manifest, io);
  let checked, origin, pointer = null;
  if (pointerBytes) {
    pointer = pointerOf(pointerBytes);
    const bytes = rootFile(root, `${SNAPSHOTS}/${pointer.sha256}.json`, LIMITS.bank, io);
    if (!bytes) fail('BANK_MISSING', `the current pointer names snapshot ${pointer.sha256.slice(0, 12)}, which is absent`);
    if (bytes.length !== pointer.bytes) fail('BANK_HASH_MISMATCH', `the pointer names ${pointer.bytes} bytes; the snapshot has ${bytes.length}`);
    checked = check(bytes, { expectSha256: pointer.sha256, dimensionsHash: kernel });
    if (checked.bank.id !== pointer.id) fail('BANK_INPUT_INVALID', `the pointer names bank ${pointer.id}; the snapshot is ${checked.bank.id}`);
    origin = 'host';
  } else {
    const bytes = rootFile(root, DEFAULT_BANK, LIMITS.bank, io);
    if (!bytes) fail('BANK_MISSING', 'no host bank and no default bank');
    const manifest = rootFile(root, DEFAULT_MANIFEST, LIMITS.manifest, io);
    if (!manifest) fail('BANK_MISSING', 'the default bank has no manifest');
    checked = check(bytes, { manifest, dimensionsHash: kernel });
    origin = 'default';
  }
  const age = freshness(checked.bank, now);
  const receipt = { schema: RECEIPT, id: checked.bank.id, sha256: checked.sha256, bytes: checked.bytes, generatedAt: checked.bank.generatedAt,
    ageDays: age.ageDays, state: age.state, origin };
  return { bank: checked.bank, receipt, reasons: age.reasons, warning: warningOf(checked.bank.id, age),
    pin: { sha256: checked.sha256, pointer: pointerBytes ? sha256(pointerBytes) : null } };
}

// Before a launch: the pointer and the bank bytes are still the ones the selection read. Anything else is BANK_CHANGED.
function recheck(root, pin, opts = {}) {
  const io = opts.io || fs;
  let now;
  try {
    const pointerBytes = rootFile(root, CURRENT, LIMITS.manifest, io);
    const pointerSha = pointerBytes ? sha256(pointerBytes) : null;
    const rel = pointerBytes ? `${SNAPSHOTS}/${pointerOf(pointerBytes).sha256}.json` : DEFAULT_BANK;
    const bytes = rootFile(root, rel, LIMITS.bank, io);
    now = { pointer: pointerSha, sha256: bytes ? sha256(bytes) : null };
  } catch (error) {
    if (!(error instanceof BankError)) throw error;
    fail('BANK_CHANGED', `the bank cannot be read again (${error.code})`);
  }
  if (!pin || now.pointer !== pin.pointer || now.sha256 !== pin.sha256) fail('BANK_CHANGED', 'the bank changed after the selection read it');
  return true;
}

function checkReceipt(receipt) {
  const problems = validate(RECEIPT_SCHEMA, receipt);
  if (problems.length) fail('BANK_INPUT_INVALID', `receipt ${problems[0]}`);
  return receipt;
}

const receiptLine = r => `BANK id=${r.id} sha256=${r.sha256} ageDays=${r.ageDays} state=${r.state} origin=${r.origin}\n`;
const USAGE = 'Usage: bank-snapshot.cjs read [--root DIR]\n';

function main(argv, out = process.stdout, err = process.stderr) {
  let root = ROOT;
  const rest = [...argv];
  const at = rest.indexOf('--root');
  if (at !== -1) {
    if (at + 1 >= rest.length) { err.write(USAGE); return 2; }
    root = path.resolve(rest[at + 1]);
    rest.splice(at, 2);
  }
  if (rest.length !== 1 || rest[0] !== 'read') { err.write(USAGE); return 2; }
  try {
    const loaded = load(root);
    out.write(receiptLine(loaded.receipt));
    if (loaded.warning) out.write(warningLine(loaded.warning));
    return 0;
  } catch (error) {
    if (error instanceof BankError) { err.write(`BANK REFUSED ${error.message}\n`); return 2; }
    err.write(`BANK FAILED ${String(error && error.message || error).split('\n')[0]}\n`);
    return 2;
  }
}

if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
module.exports = { ROOT, BANK, MANIFEST, RECEIPT, POINTER, DEFAULT_BANK, DEFAULT_MANIFEST, CURRENT, SNAPSHOTS, DIMENSION_FILES, TASK_DIMENSION_FILES, requiredDimensions,
  LIMITS, FRESH_DAYS, WARN_DAYS, PRICE, ID_RE, HEX_RE, POINTER_SCHEMA, RECEIPT_SCHEMA, BankError, fail, sha256, day, isoExact,
  bareDot, expand, readBounded, rootFile, strictJson, encode, priceKey, inOrder, dimensionsHash, kernelHash, rules, manifestOf, check, freshness, pointerOf, load, recheck,
  checkReceipt, receiptLine, warningOf, warningLine, main };
