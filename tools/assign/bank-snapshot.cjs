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

// ---- the layer of route models of a host ----
// What the clients of this machine list right now: written by bank-update.cjs refresh, read here by the advice and the
// launch. It lives beside the bank and never inside it: the bank holds measured strength, the layer holds which models a
// route serves, their price, window and efforts. One pointer names the current state and the one before it, so a single
// atomic write of the pointer is the whole step, forward and back.
const ROUTES = 'assignment-routes/3';
const ROUTES_POINTER = 'assignment-routes-pointer/1';
const ROUTES_DIR = '.ai/model-bank/routes';
const ROUTES_CURRENT = `${ROUTES_DIR}/current.json`;
const ROUTES_SNAPSHOTS = `${ROUTES_DIR}/snapshots`;
const NAME = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$' };
const WORD = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$' };
const TIME = { type: 'string', pattern: ISO_PATTERN };
const orNull = schema => ({ ...schema, type: [schema.type, 'null'] });
const COUNT = { type: 'integer', minimum: 0, maximum: 1e9 };
const closed = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const PRICE_PAIR = closed({ in: { type: ['number', 'null'], minimum: 0, maximum: 1e6 }, out: { type: ['number', 'null'], minimum: 0, maximum: 1e6 } });
// What the refresh of this layer heard of a model: its provider answered and named it, was silent in an answer of the client,
// or the client gave no answer (failed). The refresh writes it when the answer is there; every reader reads it, and no
// reader compares two times to find out what the last answer named.
const ANSWERS = Object.freeze(['answered', 'silent', 'failed']);
// One listed model, facts only. pricePerM and window are the listing's own; public holds what a named public source gave for
// a model whose listing is silent. listedAt is the last whole answer of its provider that named the model: a provider the
// client leaves out of a later answer keeps its models here, each with its own date.
const REMEMBERED = { output: { type: ['array', 'null'], items: WORD }, kindAt: orNull(TIME), window: orNull(COUNT), windowAt: orNull(TIME) };
const LISTED_MODEL = closed({ id: NAME, provider: WORD, answer: { type: 'string', enum: ANSWERS }, efforts: { type: 'array', items: WORD }, ...REMEMBERED, maxOutput: orNull(COUNT),
  pricePerM: orNull(PRICE_PAIR), free: { type: 'boolean' }, billing: WORD, since: orNull(TIME), listedAt: TIME,
  public: orNull(closed({ pricePerM: orNull(PRICE_PAIR), window: orNull(COUNT), priceSource: orNull(WORD), windowSource: orNull(WORD), priceAt: orNull(TIME), windowAt: orNull(TIME) })) });
// One client: its state at the last refresh, and the models of its last listing that worked, dated listedAt. lost is the
// refresh that could not read what this client had listed before: until the client answers, nothing is known of its models.
const GONE = { type: 'array', items: { ...closed({ id: NAME, at: TIME, last: closed(REMEMBERED) }), required: ['id', 'at'] } };
const LISTED_CLIENT = closed({ client: WORD, state: { type: 'string', enum: ['listed', 'listing-unavailable', 'no-listing-command'] },
  errorClass: orNull(WORD), command: orNull({ type: 'string', pattern: '^[a-z][a-z0-9-]* [a-z0-9 -]+$' }), refused: COUNT, listedAt: orNull(TIME), lost: orNull(TIME),
  models: { type: 'array', items: LISTED_MODEL }, gone: GONE });
const ROUTES_SCHEMA = Object.freeze(closed({ schema: { type: 'string', enum: [ROUTES] }, at: TIME, clients: { type: 'array', items: LISTED_CLIENT },
  sources: { type: 'array', items: closed({ id: WORD, state: { type: 'string', enum: ['read', 'unavailable', 'not-needed'] } }) } }));
// What every build of the layer writes alike, whatever fields it has beside: the clients by name and their gone marks.
const open = properties => ({ type: 'object', required: Object.keys(properties), properties });
const OTHER_FORM = Object.freeze(open({ schema: { type: 'string', pattern: '^assignment-routes/[1-9][0-9]*$' }, at: TIME, clients: { type: 'array', items: open({ client: WORD, gone: GONE }) } }));
const ROUTES_STATE = closed({ at: TIME, sha256: { type: 'string', pattern: HEX_PATTERN }, bytes: { type: 'integer', minimum: 1, maximum: LIMITS.bank } });
const ROUTES_POINTER_SCHEMA = Object.freeze(closed({ schema: { type: 'string', enum: [ROUTES_POINTER] }, current: ROUTES_STATE, previous: orNull(ROUTES_STATE),
  rolledBackAt: orNull(TIME), bankExpiresAt: orNull(TIME) }));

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
// Returns { bank, receipt, pin, reasons, warning } and routes (loadRoutes) where the host holds a layer of route models;
// the pin is what a recheck compares before a launch. The layer is outside the pin: a refresh that ends during a launch
// moves facts of the lists only, and the live route state alone decides whether a route launches.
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
  const routes = loadRoutes(root, { now, env: opts.env, io, layerRoot: opts.layerRoot });
  return { bank: checked.bank, receipt, reasons: age.reasons, warning: warningOf(checked.bank.id, age), ...(routes ? { routes } : {}),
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

// The names of a route row: one set of rules for the tracked bank of the source repository, the layer of a host and the advice.
const claudeId = id => id.replace(/^claude-(opus|sonnet|haiku|fable)-(\d)-(\d)$/, 'claude-$1-$2.$3');
// The billing word of a route row by its route and provider (the vocabulary of model-bank-route.schema.json).
function billingOf(route, named, id) {
  const provider = modelKey(named);
  if (/(^|[:/-])free$|:free$|-free\b/i.test(id) || provider === 'cline') return 'free';
  if (provider === 'nvidia') return 'free-nim';
  if (provider === 'deepseek') return 'api';
  if (provider === 'openai-compatible') return 'subscription-pool';
  if (/^cloudflare/.test(provider)) return 'disabled';
  return { codex: 'subscription', kimi: 'subscription', vibe: 'subscription', mimo: 'token-plan', opencode: 'token-plan', claude: 'subscription', cline: 'subscription-pool',
    mcode: 'token-plan' }[route] || 'unknown';
}
// The canonical model id (model first) of a route spelling, with the effort and the free mark the spelling carries.
const EFFORT_RE = /-(minimal|low|medium|high|xhigh|max|tiered)$/i;
function canon(routeModel) {
  let s = String(routeModel).trim();
  let free = /:free$|-free$/i.test(s);
  s = s.replace(/:free$/i, '');
  let seg = s.split('/').pop().toLowerCase();
  if (/-free$/.test(seg)) { free = true; seg = seg.replace(/-free$/, ''); }
  let effort = null;
  const m = EFFORT_RE.exec(seg);
  if (m && /^(gemini|gpt|claude|o\d)/.test(seg)) { effort = m[1].toLowerCase(); seg = seg.replace(EFFORT_RE, ''); }
  seg = claudeId(seg.replace(/^glm-(\d)-(\d)$/, 'glm-$1.$2'));
  if (seg === 'k3') seg = 'kimi-k3';
  return { id: seg, effort, free };
}
// One identity: the comparison key of a model id. Two spellings that differ by their letter case alone are one model, so every
// comparison of a listed, held, declared, gone or tracked id goes through this key, and so does every word read out of an id.
const modelKey = id => String(id).toLowerCase();
const sameModel = (a, b) => modelKey(a) === modelKey(b);
// Whatever is held by a model id stands in this container: the marks and the rows of a client, the declared models of a
// registry, the rows of the bank and its canonical models. get, has, set and delete take the id in any spelling and apply
// the comparison key themselves, so a lookup by the text of an id cannot be written. client separates the lists of several
// clients in one container; a list of one client, and the canonical models, need none.
class ModelMap {
  #held = new Map();
  // The rows by their ids. The first row of a model stands for it, as the first match of a search would.
  static of(rows, idOf = r => r.id, clientOf = () => '') {
    const map = new ModelMap();
    for (const row of rows) if (!map.has(idOf(row), clientOf(row))) map.set(idOf(row), row, clientOf(row));
    return map;
  }
  // The same of [route, value] entries whose route is written "client:model".
  static ofRoutes(entries) {
    const map = new ModelMap();
    for (const [route, value] of entries) map.set(route.slice(route.indexOf(':') + 1), value, route.slice(0, route.indexOf(':')));
    return map;
  }
  static #at(id, client) { return `${client}\0${modelKey(id)}`; }
  get(id, client = '') { return this.#held.get(ModelMap.#at(id, client)); }
  has(id, client = '') { return this.#held.has(ModelMap.#at(id, client)); }
  set(id, value, client = '') { this.#held.set(ModelMap.#at(id, client), value); return this; }
  delete(id, client = '') { return this.#held.delete(ModelMap.#at(id, client)); }
  get size() { return this.#held.size; }
  values() { return [...this.#held.values()]; }
}
// Three states: what one whole answer of a client says of a model id. The answer is everything the client named, also the
// models the project leaves out of its rows. Listed: the answer names it. Gone: the answer names another model of its
// provider (another bare name, for a bare name) and not this one, or an earlier whole answer said so and its mark stands
// (marks): a mark ends only when an answer names the model again. Unknown is everything else: a provider the answer leaves
// out was not read, a name the guard refuses is never looked for, and a client that did not answer (models null) says
// nothing beyond the marks that stand. Only gone takes a row or a mark away, on every path that writes one: the next layer,
// the rows of the advice and the tracked rows of the build. modelName is the name guard of the clients.
function presence(models, modelName, marks = [], kept = []) {
  const all = models || [], marked = ModelMap.of(marks), named = ModelMap.of([...all, ...kept]), providers = new Set(all.map(m => modelKey(m.provider)));
  const bare = all.length > 0 && all.every(m => !m.id.includes('/'));
  return id => (named.has(id) ? 'listed'
    : marked.has(id) || modelName(id) !== null && (id.includes('/') ? providers.has(modelKey(id.split('/')[0])) : bare) ? 'gone' : 'unknown');
}
// The kind of a model by the words of its name; the first row that matches wins, and a name without any is text.
const KINDS = Object.entries({ embedding: 'embed|retriever', rerank: 'rerank', safety: 'guard|safety', speech: 'tts|whisper|asr|studiovoice|speaker|voicechat|speech',
  video: 'video|cosmos|bevformer|streampetr', image: 'image|diffusion|flux', vision: 'ocr|vision-instruct|parse|clip|paligemma', router: '/free$|router|/auto$' })
  .map(([kind, words]) => [kind, new RegExp(words, 'i')]);
const modelKind = model => KINDS.find(([, re]) => re.test(model))?.[0] || 'text';
const KILO_PROVIDERS = ['openai-compatible', 'kilo', 'deepseek', 'nvidia'];
const routeClient = route => route === 'kilo-deepseek' ? 'kilo' : route;
const routeOfListed = (client, id) => client === 'kilo' && /deepseek/i.test(id) ? 'kilo-deepseek' : client;
function liveModelId(route, routeModel) {
  if (route !== 'kimi') return canon(routeModel).id;
  const k = modelKey(routeModel).replace(/^kimi-code\//, '');
  return /^k\d/.test(k) ? `kimi-${k.replace(/-256k$/, '')}` : k;
}
// Why a listed model gets no row. Excluded transports never enter any projection. The tracked bank of the source
// repository also keeps the owner's kilo providers and its free rows only; another project keeps what its client lists.
function liveSkip(client, m, source = true) {
  if (/cloudflare/i.test(`${m.provider} ${m.id}`)) return 'excluded-transport';
  if (source && client === 'kilo' && !KILO_PROVIDERS.includes(modelKey(m.provider))) return 'kilo-provider-outside-the-bank';
  if (source && client === 'kilo' && modelKey(m.provider) === 'kilo' && !/[:/-]free$/i.test(m.id)) return 'kilo-paid-catalog';
  return null;
}
// Both projections use the same answer. A plain access listing has no separate field dates.
function modelFacts(m, at = m.listedAt) {
  const stated = m.output && !m.output.includes('text') ? { image: 'image', video: 'video', audio: 'speech' }[m.output[0]] : null;
  return { kind: stated || modelKind(m.id), window: m.window ?? m.public?.window ?? null,
    maxOutput: m.maxOutput, pricePerM: m.pricePerM ?? m.public?.pricePerM ?? null, inventory: 'live', listedAt: at,
    ...(m.kindAt !== undefined && { kindAt: m.kindAt, windowAt: m.window === null ? m.public?.windowAt ?? null : m.windowAt }) };
}
// The route row of one listed model: listed, never proven. The caller adds the cap, the kernel identity and the probe.
function listedRow(client, m, command, at, facts = modelFacts(m, at)) {
  const route = routeOfListed(client, m.id), c = canon(m.id);
  return { schema: 'model-bank-route/1', generatedAt: at, route, routeModel: m.id, provider: m.provider, model: liveModelId(route, m.id),
    effort: c.effort, efforts: m.efforts, free: c.free || m.free || route === 'opencode' && /^opencode\//i.test(m.id),
    window: facts.window, maxOutput: facts.maxOutput, pricePerM: facts.pricePerM, billing: billingOf(route, m.provider, m.id),
    source: command, kind: facts.kind, cap: null, probe: null, unverified: true, launchable: false, kernelId: null, ...facts };
}

// A run of the protocol tests neither reads the layer of the machine it runs on nor starts a refresh there.
const testRun = env => ['PROTOCOL_TEST_ANCESTRY', 'NODE_TEST_CONTEXT'].some(k => env[k] !== undefined);
// The folder whose layer a tree reads: a linked worktree reads the main checkout of its project (host-mode hostRoot, from
// Git's files, no process), like the client registry; any other folder reads its own. The main checkout is shared only
// when it holds this very reader, byte for byte: the form of the layer is written here, so a worktree of another build
// neither reads the layer of the main checkout nor writes a layer there, and keeps its own. The reader alone decides: a
// layer the tree wrote while its build was another one is left behind as soon as both trees hold one build.
const READER = path.relative(ROOT, __filename), shared = new Map();
function sameReader(host) {
  if (!shared.has(host)) shared.set(host, (() => { try { return fs.readFileSync(path.join(host, READER)).equals(fs.readFileSync(__filename)); } catch { return false; } })());
  return shared.get(host);
}
function layerRoot(root, env = process.env) {
  if (testRun(env)) return root;
  try { const host = require('./host-mode.cjs').hostRoot(root); return sameReader(host) ? host : root; } catch { return root; }
}
// No fact from the future: a layer speaks for a moment only when its own time and every time inside it (the last answer of
// a client and of a model, a first day, a gone mark, a public fact) is not later than that moment; otherwise the answer
// is null. Every reader asks here and the refresh takes the layer that stands from the same reader, so nothing of a later
// day reaches a reader or a file of an earlier one, whichever order the refreshes ran in.
function asOf(layer, at) {
  const times = [layer.at, ...layer.clients.flatMap(c => [c.listedAt, c.lost, ...c.gone.flatMap(g => [g.at, g.last?.kindAt, g.last?.windowAt]),
    ...c.models.flatMap(m => [m.listedAt, m.since, m.kindAt, m.windowAt, m.public?.priceAt, m.public?.windowAt])])];
  return times.some(time => time != null && Date.parse(time) > at) ? null : layer;
}
function routesPointerOf(bytes) {
  const pointer = strictJson(bytes, 'routes pointer'), problems = validate(ROUTES_POINTER_SCHEMA, pointer);
  if (problems.length) fail('BANK_INPUT_INVALID', `routes pointer ${problems[0]}`);
  return pointer;
}
// A snapshot in the form of another build, as this one reads it: its gone marks stand, and so do the models of a client whose
// record holds every fact this form asks for but the word about the last answer (null: not known). Of a client with any
// other record nothing but its marks is known (lost). Such a layer is read and never written: it is due at once (older), it
// is no listing for the tracked bank and no state to step back to.
function otherForm(doc) {
  if (validate(OTHER_FORM, doc).length) return null;
  const word = { ...LISTED_MODEL.properties.answer, type: ['string', 'null'], enum: [...ANSWERS, null] };
  const readable = { ...LISTED_CLIENT, properties: { ...LISTED_CLIENT.properties, models: { type: 'array', items: { ...LISTED_MODEL, properties: { ...LISTED_MODEL.properties, answer: word } } } } };
  return { schema: doc.schema, at: doc.at, sources: [], older: true, clients: doc.clients.map(c => {
    // The build before the dates of single models dated them by their client, and gave a public fact no time: it is read again.
    const models = Array.isArray(c.models) && c.models.map(m => ({ answer: null, listedAt: c.listedAt, kindAt: null, windowAt: null, ...m, public: m?.public?.priceAt === undefined ? null : m.public }));
    const own = { lost: null, ...c, models };
    return validate(readable, own).length ? { client: c.client, state: 'listing-unavailable', errorClass: 'PARSE_FAILED', command: null, refused: 0, listedAt: null, lost: doc.at, models: [], gone: c.gone } : own;
  }) };
}
// The snapshot one side of the pointer names, held to its byte count, its hash and its closed form, or read as the form of
// another build.
function routesSnapshot(root, state, io = fs) {
  const name = `route snapshot ${state.sha256.slice(0, 12)}`;
  const bytes = rootFile(root, `${ROUTES_SNAPSHOTS}/${state.sha256}.json`, LIMITS.bank, io);
  if (!bytes) fail('BANK_MISSING', `${name} is absent`);
  if (bytes.length !== state.bytes || sha256(bytes) !== state.sha256) fail('BANK_HASH_MISMATCH', `${name} holds other bytes`);
  const doc = strictJson(bytes, name), problems = validate(ROUTES_SCHEMA, doc), layer = problems.length ? otherForm(doc) : doc;
  if (!layer) fail('BANK_INPUT_INVALID', `${name}: ${problems[0]}`);
  if (layer.at !== state.at) fail('BANK_INPUT_INVALID', `${name} has another date than its pointer`);
  if (!asOf(layer, Date.parse(layer.at))) fail('BANK_INPUT_INVALID', `${name} holds a time later than its own`);
  return layer;
}
// The layer of a tree: null without one, so everything reads as before. The age counts from the refresh; `FRESH_DAYS` days
// or more is stale: still read, and due for a refresh. A layer in the form of another build is read as far as it says what
// this one asks (otherForm) and due at once. A layer that does not read is named and due at once; the advice then has the
// rows it had without a layer, and offers none of a client with a listing (selection-adapter.cjs listingRefusal).
// A layer written after the asked moment (opts.now) says nothing about that moment: it is named stale and not read (asOf).
// opts.pointer holds the bytes of a pointer to read in place of the current one: the check before a pointer is written.
// The pointer and its snapshot are two reads: a refresh that ends between them may have removed the snapshot the old
// pointer named, so a reader that finds it absent reads the pointer again, once, and gets the new layer.
function loadRoutes(root, opts = {}) {
  const now = opts.now ?? Date.now(), where = opts.layerRoot || layerRoot(root, opts.env), io = opts.io || fs;
  const read = () => { const bytes = opts.pointer || rootFile(where, ROUTES_CURRENT, LIMITS.manifest, io), pointer = bytes && routesPointerOf(bytes); return pointer && { pointer, layer: routesSnapshot(where, pointer.current, io) }; };
  try {
    let held;
    try { held = read(); } catch (error) { if (error.code !== 'BANK_MISSING' || opts.pointer) throw error; held = read(); }
    if (!held) return null;
    const { pointer, layer } = held, age = now - Date.parse(layer.at);
    return { root: where, pointer, layer: asOf(layer, now), ageDays: Math.floor(age / DAY_MS), state: layer.older ? 'older-form' : age >= 0 && age < FRESH_DAYS * DAY_MS ? 'fresh' : 'stale', reason: null };
  } catch (error) {
    if (!(error instanceof BankError)) throw error;
    return { root: where, pointer: null, layer: null, ageDays: null, state: 'unreadable', reason: error.code };
  }
}
// Apply only the facts of the layer. A later tracked listing stands. A lost list leaves only its marks.
// ctx.cap(client) gives the seat cap of a new row, ctx.identity(id) its kernel model id.
function overlayRoutes(rows, layer, ctx) {
  const out = rows.map(r => ({ ...r })), marks = new ModelMap(), unknown = new Set();
  for (const c of layer.clients) {
    const spoke = c.lost ?? c.listedAt, own = out.filter(r => routeClient(r.route) === c.client);
    if (spoke === null || own.some(r => r.inventory === 'live' && r.listedAt > spoke)) continue;
    if (c.lost !== null) unknown.add(c.client);
    for (const m of c.models) {
      const facts = modelFacts(m), held = own.filter(r => sameModel(r.routeModel, m.id) && r.route === routeOfListed(c.client, m.id));
      for (const r of held) Object.assign(r, { ...facts, efforts: r.effort || !m.efforts.length ? r.efforts : m.efforts });
      if (!held.length) out.push({ ...listedRow(c.client, m, c.command, m.listedAt, facts), cap: ctx.cap(c.client), kernelId: ctx.identity(m.id, liveModelId(c.client, m.id)) });
      marks.set(m.id, { state: 'listed', at: facts.listedAt, since: m.since }, c.client);
    }
    for (const g of c.gone) marks.set(g.id, { state: 'gone', at: g.at, since: null }, c.client);
  }
  return { rows: out, marks, unknown };
}
// The layer as the listing document of the tracked bank (access-listing/1), for the package that carries it there: the
// models the last answer of a client named, by the word the refresh wrote on each (answer). A model kept from an earlier
// answer is not in it, so the build reads its provider as not read and leaves its row in place.
function listingOf(layer) {
  const own = ['id', 'provider', 'efforts', 'window', 'maxOutput', 'pricePerM', 'free', 'output'];
  return { schema: 'access-listing/1', at: layer.at, listings: layer.clients.map(c => ({ client: c.client, state: c.state, command: c.command, errorClass: c.errorClass,
    refused: c.refused, models: c.models.filter(m => m.answer === 'answered').map(m => Object.fromEntries(own.map(k => [k, m[k]]))) })) };
}
// What that document cannot say, per client, for the same build: the models kept from an earlier answer, each with the date
// of that answer, and the gone marks. The document and this together are the whole layer, so the tracked rows follow from
// the layer alone, whichever refreshes a build followed.
const heldOf = layer => Object.fromEntries(layer.clients.map(c => [c.client, { kept: c.models.filter(m => m.answer !== 'answered'), gone: c.gone,
  answered: c.models.filter(m => m.answer === 'answered') }]));

function checkReceipt(receipt) {
  const problems = validate(RECEIPT_SCHEMA, receipt);
  if (problems.length) fail('BANK_INPUT_INVALID', `receipt ${problems[0]}`);
  return receipt;
}

// With a layer of route models the line also names where the routes come from and how old they are.
const routesPart = l => (!l ? '' : l.state === 'unreadable' ? ` routes=unreadable routesReason=${l.reason}` : ` routes=host routesAgeDays=${l.ageDays} routesState=${l.state}`);
const receiptLine = (r, routes = null) => `BANK id=${r.id} sha256=${r.sha256} ageDays=${r.ageDays} state=${r.state} origin=${r.origin}${routesPart(routes)}\n`;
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
    out.write(receiptLine(loaded.receipt, loaded.routes));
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
  checkReceipt, receiptLine, warningOf, warningLine, ROUTES, ROUTES_POINTER, ROUTES_DIR, ROUTES_CURRENT, ROUTES_SNAPSHOTS, ROUTES_SCHEMA, ROUTES_POINTER_SCHEMA,
  claudeId, billingOf, canon, sameModel, ModelMap, presence, modelKind, routeClient, routeOfListed, liveModelId, liveSkip, listedRow, testRun, layerRoot, routesPointerOf, routesSnapshot,
  asOf, loadRoutes, overlayRoutes, listingOf, heldOf, modelFacts, main };
