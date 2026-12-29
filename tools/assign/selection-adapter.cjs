'use strict';
// AUTO-1 read-only boundary. Shared guards own decoding and real path checks;
// descriptor identity and source-set rereads additionally guard the snapshot.
// No Markdown/verdict parser, process spawn, write API, environment or auth reads.
const fs = require('node:fs');
const path = require('node:path');
// Host proof is a runtime extension, outside the portable pilot require closure.
const HOST_ROUTES_MODULE = path.join(__dirname, '..', 'operator-knowledge', 'host-routes.cjs');
const crypto = require('node:crypto');
const textSafe = require('../../.ai/bin/lib/text-safe.cjs');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const { independenceOf, excludesRoute } = require('../../.ai/bin/lib/selection-constraints.cjs');
const { validate } = require('../../.ai/bin/accounting/lib/schema-check.cjs');
const { hashOf } = require('../../.ai/bin/accounting/lib/canon.cjs');
const { schemaProblems } = require('../../.ai/bin/accounting/lib/price-snapshot.cjs');
const D = require('../../.ai/bin/accounting/lib/decimal.cjs');
const { privacyProblems } = require('../../.ai/bin/accounting/lib/pairs-core.cjs');
const { modelsMatch } = require('../../docs/ops/served-model.cjs');
const { validateLimits, routeLimit, providerExcluded, routePriority } = require('./route-limits.cjs');
const { PAYMENT_OF } = require('./role-rules.cjs');
const seatPolicy = require('../../.ai/bin/lib/seat-policy.cjs');
const clineRoute = require('../../.ai/bin/lib/cline-route.cjs');
const registryReader = require('./dimension-registry.cjs');
const bankSnapshot = require('./bank-snapshot.cjs');
const ownRating = require('./own-rating.cjs');
const { ModelMap, sameModel } = bankSnapshot;
const dimensionRegistry = registryReader.load();
const LAYER = null;
const DEFAULT_ROOT = path.resolve(__dirname, '../..');
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/+~-]{0,159}$/;
// The maker-relative classes of the model matrix: a diagnostic field of a row,
// never a filter and never a sort key of a selection.
const CLASSES = ['workhorse', 'second', 'flagship'];
// The models a selection may choose from: the best POOL_SIZE models by the
// profile score of the task classifiers; price and speed choose inside them.
const POOL_SIZE = 5;
const OUTSIDE_POOL = 'outside-classifier-top-5';
// The strength floor of the pool (strengthFloor of the kernel default): from its task class
// up, a model weaker than the median of the task classifiers never enters the pool; below
// it there is no floor. An absent key is the default rule, marked; rule none lifts it.
const BELOW_MEDIAN = 'below-classifier-median';
const MEDIAN_UNMET = 'no-model-at-classifier-median';
const FLOOR_RULES = ['classifier-median', 'none'];
const DEFAULT_FLOOR = { rule: 'classifier-median', fromTier: 'T4' };
const MODEL_KINDS = ['text', 'image', 'video', 'speech', 'vision', 'embedding', 'rerank', 'safety', 'router'];
// Effort vocabulary and min/middle/max projection of P-L2-002, not registry
// insertion order: kilo lists high,max,minimal and therefore needs sorting.
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const fail = (code, input) => { throw Object.assign(new Error(code), { selectionReason: code, ...(input ? { input } : {}) }); };
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const obj = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const ident = x => typeof x === 'string' && ID.test(x);
const unit = x => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1;
// A task profile names profile IDs only; a scalar slot may name any registry ID. D-DEBUG is a crosswalk
// label resolved per benchmark family, never a slot dimension.
const PROFILE_IDS = dimensionRegistry.profileIds;
const SCALAR_IDS = dimensionRegistry.ids;
const ADJACENCY = registryReader.loadAdjacency();
function validateProfile(profile) {
  if (!Array.isArray(profile) || !profile.length || profile.length > 4) fail('dimensions-invalid');
  const ids = new Set(); let sum = 0;
  for (const p of profile) {
    if (!obj(p) || Object.keys(p).sort().join(',') !== 'id,weight' || !PROFILE_IDS.includes(p.id) || ids.has(p.id)
        || !unit(p.weight) || p.weight === 0 || Math.abs(p.weight * 100 - Math.round(p.weight * 100)) > 1e-9) fail('dimensions-invalid');
    ids.add(p.id); sum += Math.round(p.weight * 100);
  }
  if (sum !== 100) fail('dimensions-invalid');
}
function validateCell(v, strictGroups = true) {
  if (!obj(v) || !(v.strength === null || unit(v.strength)) || !Number.isInteger(v.groups) || v.groups < 0
      || !['no-verified-data', 'no-benchmark', 'thin', 'ok'].includes(v.state)
      || v.strength !== null && (v.groups === 0 || !['thin', 'ok'].includes(v.state))) fail('strength-schema');
  if (strictGroups && v.strength !== null && !Array.isArray(v.groupsDetail)) fail('strength-schema');
  if (v.groupsDetail !== undefined) {
    if (!Array.isArray(v.groupsDetail) || v.groupsDetail.length !== v.groups) fail('strength-schema');
    for (const g of strictGroups ? v.groupsDetail : []) {
      if (!obj(g) || !ident(g.benchmarkId) || typeof g.metric !== 'string' || !g.metric || typeof g.scale !== 'string' || !g.scale
          || !(g.effort === null || EFFORT_ORDER.includes(g.effort)) || !(g.mode === null || typeof g.mode === 'string')
          || !Number.isInteger(g.n) || g.n < 2 || !unit(g.position) || !Number.isFinite(g.weight) || g.weight <= 0) fail('strength-schema');
    }
  }
}
// The effort at which a benchmark value without a recorded effort is read for a
// list of effort levels: high for four or more levels, the top level of three or
// fewer; no levels give no basis (unknown).
function basisOf(levels) {
  const values = [...new Set(levels.filter(e => EFFORT_ORDER.includes(e)))];
  if (!values.length) return null;
  if (values.length >= 4) return values.includes('high') ? 'high' : null;
  return values.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))[values.length - 1];
}
// The basis of a route that sets its effort by the client flag: the levels of its client card.
function effortBasis(cfg) {
  return basisOf(Array.isArray(cfg?.effort?.values) ? cfg.effort.values : []);
}
// A cell scores a route only when every benchmark group of it was measured at the
// route's effort, or recorded no effort and the route runs at its effort basis.
// The harness of a group is a mark of the cell, never a filter of a route: a
// benchmark score belongs to the model through any client.
function comparable(v, r) {
  return v && v.strength !== null && ['thin', 'ok'].includes(v.state) && v.groups > 0
    && Array.isArray(v.groupsDetail) && v.groupsDetail.length === v.groups
    && (v.adviceAggregated === true || v.groupsDetail.every(g => g.effort === r.effort || g.effort === null && r.effortBasis !== null && r.effort === r.effortBasis));
}
// A route of a client without effort control is compared at its basis.
function cellOf(id, route, withF02) {
  const r = route.effortConvention ? { ...route, effort: route.effortBasis } : route;
  const direct = r.classRecord?.public?.dimensions?.[id];
  if (comparable(direct, r)) return { cell: direct, fromF02: false };
  const f02 = withF02 ? r.classRecord?.public?.f02View?.[id] : undefined;
  return comparable(f02, r) ? { cell: f02, fromF02: true } : null;
}
// The weighted strength of a task profile. A dimension without a comparable cell
// may use the reader-only outcome source when it has no review benchmark; otherwise it
// takes the first nearest classifier of the adjacency table in which the model
// has one: marked as a substitute, counted as coverage. A dimension that stays
// uncovered leaves the score unknown (null): it never contributes a 0. A benchmark
// of a scored cell dated only by the snapshot of its source page is named in
// snapshotDated, a mark of the row like the harness.
function profileScore(profile, r, withF02 = true) {
  let coverage = 0, score = 0, provisional = false, thin = false;
  const basis = [], dimensionGaps = [], substitute = [], harness = new Set(), snapshotDated = new Set();
  for (const { id, weight } of profile) {
    let found = cellOf(id, r, withF02), by = null;
    const outcome = id === 'D-REV' && r.readerOutcomeAllowed === true
      ? require('./reader-outcomes.cjs').score(r.classRecord) : null;
    if (!found && outcome) {
      coverage += Math.round(weight * 100); score += weight * outcome.score;
      basis.push({ id, source: 'outcome-only', by: 'D-OUTCOME', n: outcome.n, counted: outcome.counted });
      continue;
    }
    for (const near of found ? [] : ADJACENCY.nearest(id)) {
      found = cellOf(near, r, withF02);
      if (found) { by = near; break; }
    }
    if (!found) { dimensionGaps.push(id); continue; }
    coverage += Math.round(weight * 100); score += weight * found.cell.strength;
    const target = r.classRecord?.public?.dimensions?.[id];
    provisional ||= found.fromF02;
    thin ||= found.cell.state === 'thin' || target?.adviceAggregated === true && target.state !== 'ok';
    if (by) substitute.push({ for: id, by });
    for (const g of found.cell.groupsDetail) if (typeof g.mode === 'string') harness.add(g.mode);
    for (const g of found.cell.groupsDetail) if (g.dateBasis === 'snapshot') snapshotDated.add(g.benchmarkId);
    basis.push({ id, source: found.fromF02 ? 'f02' : 'direct', provisional: found.fromF02, ...(by ? { substitute: by } : {}) });
  }
  return { score: dimensionGaps.length ? null : Math.round(score * 1e12) / 1e12,
    scoreBasis: { schema: 'dimension-profile/1', coverage: coverage / 100, dimensions: basis }, provisional, dimensionGaps, substitute, thin,
    harness: [...harness].sort(), snapshotDated: [...snapshotDated].sort() };
}
const outcomeScore = row => row.scoreBasis === 'outcome-only:D-OUTCOME'
  || row.scoreBasis?.dimensions?.some(d => d.source === 'outcome-only') === true;
// The pool of a selection: among the qualified rows with a score, the best
// `size` models by score (an ok cell before a thin one at an equal score, then
// the model id). Returns the model keys in rank order; class and tier never enter.
function topPool(rows, size = POOL_SIZE) {
  const best = new Map();
  for (const c of rows) {
    if (!c.qualified || typeof c.score !== 'number') continue;
    const key = c.modelId || c.id, held = best.get(key), own = held ? ownRating.group(c.scoreBasis) - ownRating.group(held.scoreBasis) : -1;
    if (own < 0 || own === 0 && (c.score > held.score || c.score === held.score && held.thin && !c.thin)) best.set(key, c);
  }
  return [...best.entries()].sort(([ka, a], [kb, b]) => ownRating.group(a.scoreBasis) - ownRating.group(b.scoreBasis) || Number(outcomeScore(a)) - Number(outcomeScore(b)) || Number(Boolean(a.thin)) - Number(Boolean(b.thin)) || b.score - a.score
    || ka.localeCompare(kb, 'en')).slice(0, size).map(([key]) => key);
}
// The floor parameter of a weights document: the default rule when the key is absent.
function floorOf(weights) {
  if (!Object.hasOwn(weights, 'strengthFloor')) return { ...DEFAULT_FLOOR, basis: 'default' };
  const f = weights.strengthFloor;
  if (!obj(f) || !FLOOR_RULES.includes(f.rule)
      || Object.keys(f).sort().join(',') !== (f.rule === 'none' ? 'rule' : 'fromTier,rule')
      || f.rule !== 'none' && !(typeof f.fromTier === 'string' && /^T[1-9]$/.test(f.fromTier))) fail('weights-schema');
  return { ...f, basis: 'weights' };
}
// The median strength of each classifier over every model of the registry with a
// strength in it (the direct cell, else the F02 view when the profile reads it).
function classifierMedians(models, withF02) {
  const values = new Map();
  const valid = v => obj(v) && unit(v.strength) && ['thin', 'ok'].includes(v.state) && v.groups > 0;
  for (const m of models) {
    const ids = new Set([...Object.keys(m.public?.dimensions || {}), ...Object.keys(withF02 ? m.public?.f02View || {} : {})]);
    for (const id of ids) {
      const direct = m.public?.dimensions?.[id], f02 = withF02 ? m.public?.f02View?.[id] : undefined;
      const cell = valid(direct) ? direct : valid(f02) ? f02 : null;
      if (cell) values.set(id, [...(values.get(id) || []), cell.strength]);
    }
  }
  const out = new Map();
  for (const [id, list] of values) {
    const s = list.sort((a, b) => a - b), mid = s.length >> 1;
    out.set(id, Math.round((s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2) * 1e12) / 1e12);
  }
  return out;
}
// The floor of one scored row: the profile weights over the medians of the classifiers
// that gave its cells (a substitute is measured against the median of its own classifier).
function rowFloor(profile, substitute, medians) {
  let value = 0;
  for (const { id, weight } of profile) {
    const median = medians.get(substitute.find(s => s.for === id)?.by || id);
    if (typeof median !== 'number') return null;
    value += weight * median;
  }
  return Math.round(value * 1e12) / 1e12;
}
// Marks every row of the pool with its rank and refuses every other qualified
// row with OUTSIDE_POOL; returns the pool. A row with a sufficient own result is always in
// the pool, before the rows a benchmark ranks; those take the rooms that are left. An own
// result places the rows of its measured setting alone.
function applyPool(rows, push, size = POOL_SIZE) {
  const sufficient = c => ownRating.group(c.scoreBasis) === 0;
  const own = topPool(rows.filter(sufficient), rows.length), others = topPool(rows.filter(c => !sufficient(c)), Math.max(0, size - own.length));
  const pool = [...new Set([...own, ...others])];
  for (const c of rows) {
    const key = c.modelId || c.id, rank = (sufficient(c) ? own : others).includes(key) ? pool.indexOf(key) : -1;
    c.poolRank = rank === -1 || typeof c.score !== 'number' ? null : rank + 1;
    if (c.qualified && c.poolRank === null) { c.qualified = false; push(c, OUTSIDE_POOL); }
  }
  return pool;
}
// Speed orders inside the pool only when both rows carry a measured value.
const bySpeed = (a, b) => typeof a.speed === 'number' && typeof b.speed === 'number' ? b.speed - a.speed : 0;

// JSON.parse validates grammar; this token walk detects duplicate decoded object
// keys (including escaped spellings), which JSON.parse alone would overwrite.
function json(text) {
  let value;
  try { value = JSON.parse(text); } catch { fail('json-malformed'); }
  const tokens = text.match(/"(?:[^"\\]|\\[\s\S])*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g) || [];
  const stack = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === '{') stack.push(new Set());
    else if (t === '[') stack.push(null);
    else if (t === '}' || t === ']') stack.pop();
    else if (t.startsWith('"') && tokens[i + 1] === ':') {
      const key = JSON.parse(t), keys = stack[stack.length - 1];
      if (keys.has(key)) fail('json-duplicate-key');
      keys.add(key);
    }
  }
  return value;
}

// The volume root is the trust boundary so a link in the caller's root or any
// of its ancestors is refused too (realInside otherwise trusts its chosen root).
function inputPath(root, rel, type) {
  const base = pathSafe.realInside(path.parse(root).root, root, { allowRoot: true });
  const checked = base.ok ? pathSafe.realInside(root, rel, { refuseHardlinks: true }) : base;
  if (!checked.ok) fail(['link', 'reparse'].includes(checked.reason) ? 'input-link' : checked.reason === 'hardlink' ? 'input-not-single-file' : 'input-path');
  if (!checked.exists || checked.type !== type) fail('input-not-single-file');
  return checked.real;
}

// An input the adapter parses is at most MAX_INPUT bytes of clean text. The files of the refresh wave are only
// compared with the hash the registry pinned: they are read as bytes (verbatim source quotes keep their
// characters) up to MAX_WAVE_INPUT, since the wave grows by appended batches.
const MAX_INPUT = 8 * 1024 * 1024;
const MAX_WAVE_INPUT = 32 * 1024 * 1024;
const WAVE_READ = Object.freeze({ limit: MAX_WAVE_INPUT, raw: true });
function readInput(root, rel, hashes, { limit = MAX_INPUT, raw = false } = {}) {
  const file = inputPath(root, rel, 'file');
  const before = fs.lstatSync(file, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n) fail('input-not-single-file');
  if (before.size > limit) fail('input-size');
  const fd = fs.openSync(file, 'r');
  let bytes;
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1n) fail('input-changed');
    bytes = fs.readFileSync(fd);
    const after = fs.fstatSync(fd, { bigint: true }), named = fs.lstatSync(file, { bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || named.isSymbolicLink() || named.ino !== before.ino || named.dev !== before.dev || named.nlink !== 1n || inputPath(root, rel, 'file') !== file) fail('input-changed');
  } finally { fs.closeSync(fd); }
  if (bytes.length > limit) fail('input-size');
  if (raw) {
    if (!bytes.length) fail('input-line-format', { path: rel, cause: 'TRUNCATED_LAST_LINE' });
    hashes[rel] = sha(bytes);
    return bytes;
  }
  const decoded = textSafe.decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'refuse' });
  if (!decoded.ok) {
    const code = decoded.problems[0]?.code;
    fail(code === 'BOM' ? 'input-bom' : code === 'INVALID_UTF8' ? 'input-encoding' : ['CRLF', 'LONE_CR', 'TRUNCATED_LAST_LINE'].includes(code) ? 'input-line-format' : 'input-invisible-character', { path: rel, cause: code });
  }
  const text = decoded.text;
  if (!text.length) fail('input-line-format', { path: rel, cause: 'TRUNCATED_LAST_LINE' });
  hashes[rel] = sha(bytes);
  return text;
}

function fresh(stamp, now, days) {
  if (typeof stamp !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(stamp)) fail('date-malformed');
  const date = Date.parse(stamp);
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== stamp.slice(0, 10)) fail('date-malformed');
  if (date > now || now - date > days * 86400000) fail('input-stale');
}

function unique(rows, key, code) {
  const seen = new Set();
  for (const row of rows) { const k = key(row); if (seen.has(k)) fail(code); seen.add(k); }
}

// A bank refusal keeps its name in the reason grammar of the selection (BANK_MISSING is bank-missing), never catalog-unreadable.
const bankReason = code => code.toLowerCase().replace(/_/g, '-');

function loadCatalog(options = {}) {
  const hashes = {};
  try {
    const root = options.repoRoot || DEFAULT_ROOT;
    const now = Date.parse(options.now || new Date().toISOString());
    if (!Number.isFinite(now)) fail('now-malformed');
    const modes = {};
    const read = (rel, mode = modes[rel]) => { if (mode !== undefined) modes[rel] = mode; return readInput(root, rel, hashes, mode); };
    // Pin only when the reader requests a bank. Both readers apply the route layer of that same snapshot.
    let pinned;
    const catalog = readCatalog(root, now, read, hashes, {
      hostRegistry: options.hostRegistry,
      get bankSnapshot() { return pinned ??= options.bankSnapshot || bankSnapshot.load(root, { now }); },
    });
    return { ...catalog, ...layered(catalog, pinned?.routes, hashes) };
  } catch (e) { return { ok: false, reason: e.selectionReason || (e instanceof bankSnapshot.BankError ? bankReason(e.code) : 'catalog-unreadable'), hashes, ...(e.input ? { input: e.input } : {}) }; }
}
// The line that names the file behind the reason input-line-format: its path, the cause and what the project does about it.
// The reader stays strict: it hashes the bytes, and a copy with other line ends is another input. No such file: null.
function lineFormatLine(options) {
  const { reason, input } = loadCatalog(options);
  if (reason !== 'input-line-format' || !input) return null;
  return `SELECTION input-line-format file=${JSON.stringify(input.path)} cause=${input.cause}; ` + (input.cause === 'TRUNCATED_LAST_LINE' ? 'the file is empty or its last line has no line end: write it again with a final LF'
    : `the checkout holds line ends the kernel does not read (core.autocrlf): give the file eol=lf in .gitattributes (an update of the kernel writes the rule of its own files), commit it, then remove the working copy and run git checkout -- ${input.path}`);
}

function readCatalog(root, now, read, hashes, opts) {
    // The pilot kit ships data/model-aliases.json, not the source score corpus.
    // Its directory alone cannot turn an installed host into a source repository.
    if (fs.existsSync(path.join(root, 'protocol-manifest.json')) && json(read('protocol-manifest.json')).role === 'installed') {
      return bankCatalog(root, now, read, hashes, opts.bankSnapshot, opts.hostRegistry);
    }
    return bankCatalog(root, now, read, hashes, opts.bankSnapshot, opts.hostRegistry);
}

// The catalog of an installed project: the models, aliases and list prices of the checked bank snapshot, the floor of
// the kernel default, no source score rows and no route aliases of the source repository. The host's own route files
// are read exactly as in the source repository. The receipt and the pin of the bank ride on the catalog; a stale bank
// still ranks (advice), and the caller refuses to assign with it.
function bankCatalog(root, now, read, hashes, pinned, hostRegistry) {
  const loaded = pinned || bankSnapshot.load(root, { now });
  const { bank, receipt } = loaded;
  const classes = { schema: bank.schema, generatedAt: bank.generatedAt, models: bank.models };
  const aliases = { aliases: bank.aliases.map(a => ({ ...a })), routeAliases: [] };
  // The client registry of an installed project is the owner's file at the HOST ROOT of the launched tree, never a copy in a
  // linked worktree (.ai/bin/lib/client-registry.cjs). This boundary spawns nothing, so the launch takes that snapshot
  // (registry-snapshot.cjs) and hands it in with the sha256 of its bytes; without one the tree's own file is read as before.
  if (hostRegistry !== undefined && (!obj(hostRegistry) || !obj(hostRegistry.registry) || !/^[a-f0-9]{64}$/.test(hostRegistry.sha256))) fail('clients-schema');
  const host = hostInputs(root, now, read, classes, aliases, false, hostRegistry?.registry);
  for (const [rel, hash] of Object.entries({ ...hashes })) if (sha(Buffer.from(read(rel), 'utf8')) !== hash) fail('catalog-changed');
  if (hostRegistry) hashes['.ai/docs/clients.json'] = hostRegistry.sha256;
  hashes[receipt.origin === 'host' ? `${bankSnapshot.SNAPSHOTS}/${receipt.sha256}.json` : bankSnapshot.DEFAULT_BANK] = receipt.sha256;
  if (loaded.pin.pointer !== null) hashes[bankSnapshot.CURRENT] = loaded.pin.pointer;
  return { ok: true, root, now, installed: true, weights: null, strengthFloor: { ...DEFAULT_FLOOR, basis: 'default' }, aliases, scores: [], classes, prices: bank.prices,
    ...host, hashes, bank: receipt, bankPin: loaded.pin, bankReasons: loaded.reasons, adviseOnly: receipt.state === 'stale', slices: bank.slices,
    ...(loaded.warning ? { bankWarning: bankSnapshot.warningLine(loaded.warning).trimEnd() } : {}),
    version: `${bank.schema}@${bank.id}/sha256@${receipt.sha256}` };
}

// The layer of route models of a host (bank-snapshot.cjs loadRoutes, written by bank-update.cjs refresh) over the rows the
// catalog had: a model its client lists now is a row, a gone one is marked. A new row is listed and nothing more: the live
// route state decides whether it launches and the bank whether it has a strength. Without a layer the catalog is unchanged.
// A layer that stands and does not read held models this catalog cannot name: of every client that lists its models nothing
// is known until a refresh reads its answer. trackedRoutes keeps the rows without the layer for a caller that builds a
// tracked file: the layer belongs to its host.
function layered(host, routes, hashes) {
  // Only a client with a listing command can have listed a model, and only such a client can answer again.
  const listing = lost => new Set(Object.keys(require('../../.ai/bin/access/clients.cjs').LISTINGS).filter(lost));
  if (routes?.state === 'unreadable') return { trackedRoutes: host.bankRoutes, routeLayer: { at: null, ageDays: null, state: routes.state, marks: new ModelMap(), unknown: listing(() => true) } };
  if (!routes?.layer) return {};
  const { canonicalModel } = require('../../.ai/bin/lib/model-identity.cjs');
  const known = id => { const found = canonicalModel(id); return found && found !== 'UNKNOWN' ? found : null; };
  const { rows, marks, unknown } = bankSnapshot.overlayRoutes(host.bankRoutes, routes.layer, { identity: (id, model) => known(id) || known(model),
    cap: client => host.seatPolicy?.clients?.[client]?.cap ?? host.seatPolicy?.defaultClient?.cap ?? 1 });
  hashes[`${bankSnapshot.ROUTES_SNAPSHOTS}/${routes.pointer.current.sha256}.json`] = routes.pointer.current.sha256;
  return { bankRoutes: rows, trackedRoutes: host.bankRoutes, routeLayer: { at: routes.layer.at, ageDays: routes.ageDays, state: routes.state, marks, unknown: listing(client => unknown.has(client)) } };
}

// The host-owned inputs of a catalog, read by the same boundary in the source repository and in an installed project:
// the client registry, the declared route catalogs, the host alias table of the route model join, the route rows of a
// built bank (source only: an installed project never reads the source repository's route rows, even a leftover
// copy), the route limits, the seat policy and the owner rules.
function hostInputs(root, now, read, classes, aliases, source, hostRegistry) {
  const ids = new Set(classes.models.map(m => m.id));
  const canonicalId = id => {
    const value = require('../../.ai/bin/lib/model-identity.cjs').canonicalModel(id);
    return value === 'UNKNOWN' ? id : value;
  };
  for (const a of aliases.routeAliases) if (a.modelId) a.modelId = canonicalId(a.modelId);
  for (const a of aliases.routeAliases) if (a.modelId !== null && !ids.has(a.modelId)) fail('route-alias-target');
  const registry = hostRegistry || json(read('.ai/docs/clients.json'));
  if (registry.schema !== 'clients/1' || !obj(registry.clients)) fail('clients-schema');
  // Optional host-owned route declarations, read by the SAME ladder boundary.
  // Absence in installed hosts means no extra candidates, never proof or price.
  const cliPath = 'docs/ops/routes/cli-routes.json';
  const cliGuard = pathSafe.realInside(root, cliPath, { refuseHardlinks: true });
  if (!cliGuard.ok) fail('cli-catalog-path');
  const cliCatalog = cliGuard.exists && !Array.isArray(classes.availability) ? json(read(cliPath)) : null;
  if (cliCatalog !== null) {
    if (cliCatalog.schema !== 'cli-route-catalog/1' || !Array.isArray(cliCatalog.routes)) fail('cli-catalog-schema');
    for (const r of cliCatalog.routes) {
      const level = r.reasoning?.level, pass = r.reasoning?.pass;
      const expectedEffort = EFFORT_ORDER.includes(level) ? level : null;
      const expectedId = 'cli-' + sha(JSON.stringify([r.client, r.provider, r.model, pass, level])).slice(0, 56);
      if (!['kilo', 'cline'].includes(r.client) || !ident(r.model) || !ident(r.provider)
          || !ident(r.family) || r.id !== expectedId
          || !obj(r.source) || !ident(r.source.path) || !Number.isInteger(r.source.line) || r.source.line < 1
          || ![...EFFORT_ORDER, 'thinking', 'tiered'].includes(level)
          || !['--variant', '--thinking', 'model-suffix'].includes(pass)
          || r.reasoning.selectionEffort !== expectedEffort || r.price !== null || r.proof !== null
          || !['free', 'local-subscription-proxy', 'direct-api'].includes(r.routeKind)
          || r.billingClass !== ({ free: 'free', 'local-subscription-proxy': 'subscription', 'direct-api': 'api-key' })[r.routeKind]
          || (r.client === 'kilo' ? !['deepseek', 'kilo', 'nvidia', 'openai-compatible'].includes(r.provider)
            : !['cline', 'openai-compatible'].includes(r.provider))
          || (['kilo', 'cline'].includes(r.provider)) !== (r.routeKind === 'free')
          || (r.provider === 'openai-compatible') !== (r.routeKind === 'local-subscription-proxy')
          || r.advisoryLevel !== (r.billingClass === 'free' ? 0 : null)
          || JSON.stringify(r.roles) !== JSON.stringify(r.billingClass === 'free' ? ['advisory'] : [])) fail('cli-catalog-route');
    }
    unique(cliCatalog.routes, r => r.id, 'cli-catalog-duplicate');
    unique(cliCatalog.routes, r => `${r.client}:${r.model}:${r.reasoning.pass}:${r.reasoning.level}`, 'cli-catalog-tuple-duplicate');
  }
  // The host route catalog of its two route lists (tools/assign/route-lists.cjs),
  // read by the SAME boundary; its routes join after the dated command list.
  const routeLists = require('./route-lists.cjs');
  const rlGuard = pathSafe.realInside(root, routeLists.CATALOG, { refuseHardlinks: true });
  if (!rlGuard.ok) fail('route-catalog-path');
  let routeCatalog = null;
  if (rlGuard.exists && !Array.isArray(classes.availability)) { const doc = json(read(routeLists.CATALOG)); try { routeCatalog = routeLists.validateCatalog(doc); } catch { fail('route-catalog-invalid'); } }
  // The host alias table of the route model join: a route row of the catalog without a
  // model id takes it here only by a row that names its evidence. Absent: no rows.
  const joinFile = 'docs/ops/model-bank/route-model-aliases.json';
  const joinGuard = pathSafe.realInside(root, joinFile, { refuseHardlinks: true });
  if (!joinGuard.ok) fail('route-model-aliases-path');
  const joinDoc = joinGuard.exists ? json(read(joinFile)) : null;
  const routeModelAliases = joinDoc === null ? [] : joinDoc.rows;
  if (joinDoc !== null) {
    if (!obj(joinDoc) || joinDoc.schema !== 'route-model-aliases/1' || !Array.isArray(joinDoc.rows)
        || Object.keys(joinDoc).some(k => !['schema', 'note', 'rows'].includes(k))) fail('route-model-aliases-schema');
    for (const a of joinDoc.rows) {
      if (!obj(a) || Object.keys(a).sort().join(',') !== 'basis,client,model,modelId' || !ident(a.client) || !ident(a.model) || !ident(a.modelId)
          || !obj(a.basis) || Object.keys(a.basis).sort().join(',') !== 'model,route,rule' || a.basis.rule !== 'exact-model-id'
          || typeof a.basis.route !== 'string' || !a.basis.route || typeof a.basis.model !== 'string' || !a.basis.model) fail('route-model-aliases-schema');
    }
    unique(joinDoc.rows, a => `${a.client}:${a.model}`, 'route-model-aliases-duplicate');
    for (const a of joinDoc.rows) {
      a.modelId = canonicalId(a.modelId);
      if (!ids.has(a.modelId)) fail('route-model-aliases-target');
    }
  }
  const bankRoutes = [];
  // A built row carries identity, efforts, billing, cap and price. Its launchable and unverified fields are the route
  // state of the build moment (history): they are still well-formed when present, and no selection gate reads them.
  for (const r of bankRoutes) {
    if (r.schema !== 'model-bank-route/1' || !ident(r.route) || !ident(r.routeModel) || !ident(r.model)
        || ['launchable', 'unverified'].some(k => r[k] !== undefined && typeof r[k] !== 'boolean') || !Number.isInteger(r.cap) || r.cap < 0
        || !Array.isArray(r.efforts) || !r.efforts.every(ident)
        || !(r.effort === null || ident(r.effort))
        || !(r.kernelId === null || ident(r.kernelId)) || !MODEL_KINDS.includes(r.kind)
        || r.provider !== undefined && !ident(r.provider)) fail('model-bank-schema');
  }
  unique(bankRoutes, r => `${r.route}:${r.routeModel}:${r.effort || ''}`, 'model-bank-duplicate');
  const limitsFile = 'tools/assign/route-limits.json';
  const routeLimits = fs.existsSync(path.join(root, limitsFile)) ? validateLimits(json(read(limitsFile))) : null;
  // The seat policy is the only operational source of a cap (item 5.9). It is host-owned
  // and read through the same reader as every other consumer; an absent file is an
  // unconfigured host (no cap), a malformed file refuses the whole catalog.
  const policyFile = 'docs/ops/seat-policy.json';
  let seatPolicyDoc = null;
  if (fs.existsSync(path.join(root, policyFile))) {
    const parsed = seatPolicy.parsePolicy(json(read(policyFile)), now);
    if (!parsed.ok) fail('seat-policy-invalid');
    seatPolicyDoc = parsed.policy;
  }
  // The own rating of the executors; a host without the table has no own result, a broken table refuses the catalog.
  let rating = null;
  if (fs.existsSync(path.join(root, ownRating.FILE))) { const doc = json(read(ownRating.FILE)); try { rating = ownRating.validate(doc); } catch { fail('own-rating-invalid'); } }
  const rulesFile = 'tools/assign/owner-rules.json';
  const ownerRules = fs.existsSync(path.join(root, rulesFile)) ? json(read(rulesFile)) : null;
  if (ownerRules !== null && (ownerRules.schema !== 'assign-owner-rules/1' || !Array.isArray(ownerRules.rules)
      || ownerRules.rules.some(r => !obj(r) || typeof r.enabled !== 'boolean' || ['exclude-provider', 'prefer-last-provider'].includes(r.kind)
        && (!Array.isArray(r.providers) || !r.providers.length || !r.providers.every(ident)
          || ['clients', 'billings'].some(k => r[k] !== undefined && (!Array.isArray(r[k]) || !r[k].length || !r[k].every(ident))))))) fail('owner-rules-invalid');
  return { registry, bankRoutes, routeModelAliases, routeLimits, seatPolicy: seatPolicyDoc, ownerRules, ...(rating ? { ownRating: rating } : {}), ...(cliCatalog ? { cliCatalog } : {}), ...(routeCatalog ? { routeCatalog } : {}) };
}

function priceFor(catalog, alias, tokens) {
  const out = { perTask: null, inputPerM: null, outputPerM: null, tokens: tokens || null, basis: null, reason: 'route-price-unknown' };
  const ref = alias?.priceRoute;
  if (!ref || !ident(ref.platform) || !ident(ref.model) || !(ref.provider === null || ident(ref.provider))) return out;
  const rows = catalog.prices.records.filter(p => p.platform === ref.platform && p.platformModelId === ref.model && p.provider === ref.provider && p.priceKind === (ref.priceKind || 'list') && p.variant === (ref.variant || 'standard'));
  if (rows.length !== 1 || rows[0].inputPerM === null || rows[0].outputPerM === null) return out;
  const p = rows[0];
  Object.assign(out, { inputPerM: p.inputPerM, outputPerM: p.outputPerM, basis: { platform: p.platform, model: p.platformModelId, provider: p.provider, snapshot: catalog.prices.id }, reason: 'task-tokens-unknown' });
  if (!tokens || !Number.isSafeInteger(tokens.input) || !Number.isSafeInteger(tokens.output) || tokens.input < 0 || tokens.output < 0) return out;
  out.perTask = D.toString(D.shift10(D.add(D.mulInt(D.parse(p.inputPerM), tokens.input), D.mulInt(D.parse(p.outputPerM), tokens.output)), -6));
  out.reason = null;
  return out;
}

// Listing facts follow a model across changes of case. An identity binding applies only to its declared spelling.
const clientOfRow = b => bankSnapshot.routeClient(b.route);
const rowsByModel = rows => ModelMap.of(rows || [], b => b.routeModel, clientOfRow);
function exactBindings(rows, idOf, clientOf, aliases = false) {
  const map = new ModelMap();
  for (const row of rows || []) {
    const id = idOf(row), client = clientOf(row);
    const group = map.get(id, client) || [];
    if (aliases && row.modelId && group.some(a => a.modelId && a.modelId !== row.modelId)) fail('route-alias-conflict');
    group.push(row);
    map.set(id, group, client);
  }
  return { get: (id, client) => map.get(id, client)?.find(row => idOf(row) === id) };
}
const aliasesByModel = rows => exactBindings(rows, a => a.model, a => a.client, true);

// The registry record of a bank row. A row names its model twice: by the kernel id and by the model name. When the two name two
// records, the one that holds a strength is the record of the model; two that both hold strengths and differ, or a scored one of
// another maker, prove no single model, so the row keeps none.
const strengths = m => Object.entries(m?.public?.dimensions || {}).filter(([, v]) => v?.strength != null).map(([id, v]) => `${id}:${v.strength}`).sort().join();
function bankRecord(records, kernelId, modelName) {
  const own = records.get(kernelId) || null, named = records.get(modelName) || null;
  if (!own || !named || own === named || !strengths(named)) return { record: own, disagree: false };
  const disagree = own.maker !== named.maker || strengths(own) !== '' && strengths(own) !== strengths(named);
  return { record: disagree ? null : strengths(own) ? own : named, disagree };
}

function routes(catalog) {
  // Only an exact joined identity can supply a missing window. Providers may
  // advertise different limits for that identity, so use the smallest one.
  const windows = new Map();
  for (const { canonicalId, contextLength } of catalog.prices?.records || []) {
    if (!canonicalId || !Number.isSafeInteger(contextLength) || contextLength <= 0) continue;
    const previous = windows.get(canonicalId);
    if (previous === undefined || contextLength < previous) windows.set(canonicalId, contextLength);
  }
  const capacity = (entry, modelId) => {
    if (Number.isSafeInteger(entry?.window) && entry.window > 0) return { window: entry.window, windowSource: 'bank' };
    const window = windows.get(modelId) ?? null;
    return { window, windowSource: window === null ? null : 'price-snapshot' };
  };
  const records = exactBindings(catalog.classes.models, m => m.id, () => '');
  const routeAlias = aliasesByModel(catalog.aliases.routeAliases), joined = aliasesByModel(catalog.routeModelAliases);
  // A built bank advice has an authoritative route inventory. Identity is independent
  // of launchability: whether a route launches is its live route state at the moment of
  // the decision (select reads it through routeStateFn), never a flag frozen in the build.
  if (Array.isArray(catalog.classes.availability)) {
    const canonical = id => {
      const value = require('../../.ai/bin/lib/model-identity.cjs').canonicalModel(id);
      return value === 'UNKNOWN' ? id : value;
    };
    const rows = catalog.bankRoutes.filter(b => b.billing !== 'disabled' && Object.hasOwn(catalog.registry.clients, clientOfRow(b))).map(b => {
      const client = clientOfRow(b);
      const { record: direct, disagree } = bankRecord(records, canonical(b.kernelId || b.model), canonical(b.model));
      const tabled = direct || disagree ? null : joined.get(b.routeModel, client);
      const modelId = direct ? direct.id : tabled?.modelId || null;
      const record = direct || records.get(modelId);
      const cfg = catalog.registry.clients[client] || { present: false };
      const known = routeAlias.get(b.routeModel, client);
      const levels = b.efforts.filter(e => EFFORT_ORDER.includes(e));
      const effort = EFFORT_ORDER.includes(b.effort) ? b.effort : basisOf(levels);
      const r = { client, model: b.routeModel, modelId: record ? modelId : null, maker: record?.maker || null,
        ...capacity(b, record ? modelId : null),
        classRecord: record || null, cfg, alias: { ...(known || {}), modelId: record ? modelId : null, family: record?.maker || null },
        effort, effortRange: levels, effortBasis: basisOf(levels), effortConvention: !Array.isArray(cfg.effort?.values),
        pinned: Boolean(b.effort), kind: b.kind, provider: b.provider || client, billing: b.billing, bankRoute: b.route, origin: 'bank',
        join: direct ? { via: 'bank-entry' } : record ? { via: 'alias-table', basis: tabled.basis } : { via: null, reason: disagree ? 'bank-records-disagree' : 'bank-model-not-in-registry' } };
      const limit = routeLimit(catalog.routeLimits, r, catalog.seatPolicy, catalog.now);
      return { ...r, clientCap: limit.clientCap, routeCap: limit.routeCap, cap: limit.clientCap,
        groups: limit.groups,
        closed: limit.clientCap === 0 || limit.routeCap === 0 || b.cap === 0 || limit.groups.some(group => group.cap === 0),
        withdrawn: limit.withdrawn, capExcludedProviders: limit.capExcludedProviders, capProvider: limit.capProvider };
    });
    // A route of a client without effort control that names no level of its own has no unknown effort: the rule of the
    // declared routes below reads it at the levels the catalog runs its model at on clients with effort control, and a
    // model the catalog runs at no named level at its maximum.
    for (const r of rows) {
      if (!r.effortConvention || r.effortBasis !== null) continue;
      const known = rows.filter(o => !o.effortConvention && o.modelId !== null && o.modelId === r.modelId)
        .flatMap(o => o.pinned ? [o.effort] : o.effortRange).filter(e => EFFORT_ORDER.includes(e));
      r.effortBasis = known.length ? basisOf(known) : 'max';
      r.effortBasisFrom = 'no-effort-control';
    }
    return rows;
  }
  const out = [];
  // A command of the route catalog joins only when the dated command list has no
  // route of the same client, model and effort: the older declaration keeps its id.
  const listed = catalog.cliCatalog?.routes || [];
  const tupleOf = r => `${r.client}:${r.model}:${r.reasoning.pass}:${r.reasoning.level}`;
  const listedTuples = new Set(listed.map(tupleOf));
  const declared = [...listed, ...(catalog.routeCatalog ? require('./route-lists.cjs').selectionRoutes(catalog.routeCatalog).filter(r => !listedTuples.has(tupleOf(r))) : [])];
  const declaredModels = ModelMap.of(declared, r => r.model, r => r.client);
  const bank = catalog.bankRoutes || [], bankRow = rowsByModel(bank);
  const openRow = exactBindings(bank.filter(b => b.billing !== 'disabled' && b.cap > 0), b => b.routeModel, clientOfRow);
  // The model join of a row: how its model id was found, or the named reason it has none.
  const tableRow = (client, model) => joined.get(model, client) || null;
  const inRegistry = id => Boolean(records.get(id));
  const bankAlias = (client, model) => {
    if (!catalog.installed) return null;
    // Bank alias keys equate hyphens and spaces only. Version, date, effort and
    // variant suffixes are retained; a near name never names a bank model.
    const id = model.split('/').pop();
    if (inRegistry(id)) return { modelId: records.get(id).id, family: records.get(id).maker };
    const key = id.toLowerCase().replace(/-/g, ' ');
    // A global spelling alias needs a binding of this exact client/model: an
    // explicit alias row or the client's existing closed native route table.
    const binding = tableRow(client, model);
    const native = client === 'opencode' ? require('../../.ai/bin/lib/opencode-route.cjs').describe(model) : null;
    const bound = a => a.modelId === binding?.modelId || native?.identity === id;
    const found = catalog.aliases.aliases.find(a => a.key === key && bound(a));
    return found ? { modelId: found.modelId, family: records.get(found.modelId)?.maker } : null;
  };
  for (const [client, cfg] of Object.entries(catalog.registry.clients)) {
    if (!ident(client) || !obj(cfg) || (cfg.models !== undefined && (!Array.isArray(cfg.models) || !cfg.models.every(ident)))) fail('clients-models');
    const models = cfg.models || [];
    unique(models, m => m, 'clients-model-duplicate');
    if (cfg.effort !== undefined && (!obj(cfg.effort) || (cfg.effort.values !== undefined && cfg.effort.values !== null && (!Array.isArray(cfg.effort.values) || !cfg.effort.values.length)))) fail('clients-efforts');
    const efforts = Array.isArray(cfg.effort?.values) ? cfg.effort.values.slice() : [null];
    if (!efforts.every(e => e === null || EFFORT_ORDER.includes(e)) || new Set(efforts).size !== efforts.length) fail('clients-efforts');
    efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    for (const model of models) {
      // The dated command list owns the row for overlapping client/model
      // tuples; do not keep an old alias that imports benchmark class/price
      // (the declared loop merges the measured identity for bank-backed ones).
      if (declaredModels.has(model, client)) continue;
      const alias = routeAlias.get(model, client) || bankAlias(client, model);
      const tabled = alias?.modelId ? null : tableRow(client, model);
      const modelId = alias?.modelId || tabled?.modelId || null;
      const join = alias?.modelId ? { via: 'route-alias' } : tabled ? { via: 'alias-table', basis: tabled.basis }
        : { via: null, reason: alias ? 'alias-names-no-model' : 'no-alias-row',
          ...(catalog.installed ? { missingAlias: { client, model, key: model.split('/').pop().toLowerCase().replace(/-/g, ' ') },
            remedy: 'add an evidenced modelId alias row to docs/ops/model-bank/route-model-aliases.json' } : {}) };
      const record = records.get(modelId);
      const pinned = alias?.effort !== undefined && alias.effort !== null;
      if (pinned && (!EFFORT_ORDER.includes(alias.effort) || (!efforts.includes(alias.effort) && !(cfg.effort?.how === 'model-id' && efforts.length === 1 && efforts[0] === null)))) fail('route-alias-effort');
      for (const effort of pinned ? [alias.effort] : efforts) out.push({ client, model, effort, modelId, maker: record?.maker || null, classRecord: record || null, alias: alias || null, cfg, effortRange: efforts, pinned, join,
        ...(catalog.installed ? { origin: 'host', kind: 'text' } : {}) });
    }
  }
  for (const r of declared) {
    const effort = r.reasoning.selectionEffort;
    const cfg = { transport: r.client, present: null };
    // A declaration whose tuple the measured bank also serves is bank-backed:
    // the command list stays authoritative for the launch identity (id, source,
    // proof method, effort pin) and the row additionally carries the measured
    // identity (modelId, class record) so the bank's scores reach selection.
    // Unbacked declarations keep unknown class/price/proof. A bank row backs a declaration by
    // its identity and an open cap; whether the route launches is its live route state.
    const entry = openRow.get(r.model, r.client);
    const known = entry ? routeAlias.get(r.model, r.client) : null;
    const modelId = entry ? known?.modelId || [entry.kernelId, entry.model].find(inRegistry) || null : null;
    if (modelId) {
      const record = records.get(modelId);
      const alias = { ...(known || {}), client: r.client, model: r.model, modelId, family: r.family, basis: known?.basis || r.source.path };
      out.push({ client: r.client, model: r.model, effort, modelId, maker: record?.maker || r.family, classRecord: record || null,
        alias, cfg, effortRange: [effort], pinned: effort !== null, declaration: r, backed: true, join: { via: known?.modelId ? 'route-alias' : 'bank-entry' } });
      continue;
    }
    // An unbacked declaration may take its model id from the alias table; it stays
    // unbacked (no route state, no proof): the join resolves identity only.
    const tabled = tableRow(r.client, r.model);
    const record = tabled ? records.get(tabled.modelId) : null;
    const any = bankRow.get(r.model, r.client);
    const join = tabled ? { via: 'alias-table', basis: tabled.basis }
      : { via: null, reason: !any ? 'declaration-not-in-bank' : !(any.billing !== 'disabled' && any.cap > 0) ? 'bank-entry-not-launchable' : 'bank-model-not-in-registry' };
    const alias = { modelId: tabled?.modelId || null, family: r.family, basis: r.source.path };
    out.push({ client: r.client, model: r.model, effort, modelId: tabled?.modelId || null, maker: record?.maker || r.family,
      classRecord: record || null, alias, cfg, effortRange: [effort], pinned: effort !== null, declaration: r, join });
  }
  for (const r of bank) {
    if (r.billing === 'disabled') continue;
    const client = clientOfRow(r);
    // Command declarations keep their identity; unbacked ones keep unknown
    // class/price/proof (see the declared loop for the bank-backed merge).
    if (declaredModels.has(r.routeModel, client)) continue;
    const cfg = catalog.registry.clients[client];
    if (!cfg) continue; // A bank entry never invents an executable client.
    if (cfg.models?.some(m => sameModel(m, r.routeModel))) continue; // Registry spelling/effort pins win on overlaps.
    const known = routeAlias.get(r.routeModel, client);
    const found = known?.modelId || [r.kernelId, r.model].find(inRegistry) || null;
    const tabled = found ? null : tableRow(client, r.routeModel);
    const modelId = found || tabled?.modelId || null;
    const join = known?.modelId ? { via: 'route-alias' } : found ? { via: 'bank-entry' } : tabled ? { via: 'alias-table', basis: tabled.basis }
      : { via: null, reason: 'bank-model-not-in-registry' };
    const record = records.get(modelId);
    const alias = { ...(known || {}), client, model: r.routeModel, modelId, family: known?.family || modelId || r.model, basis: known?.basis || 'model-bank:exact' };
    const declared = !Array.isArray(cfg.effort?.values) ? ['none'] : r.effort ? [r.effort] : r.efforts.length ? r.efforts : ['none'];
    const efforts = [...new Set(declared.filter(e => EFFORT_ORDER.includes(e)
      && (!Array.isArray(cfg.effort?.values) || cfg.effort.values.includes(e))))].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    for (const effort of efforts) {
      if (out.some(o => o.client === client && sameModel(o.model, r.routeModel) && o.effort === effort)) continue;
      out.push({ client, model: r.routeModel, effort, modelId, maker: record?.maker || null, classRecord: record || null,
        alias, cfg, effortRange: efforts, pinned: Boolean(r.effort), cap: r.cap, join, origin: 'bank' });
    }
  }
  // A client whose card names no effort values cannot set an effort at launch. Its rows
  // without an effort of their own (none declared, or the none of a bank route) run at
  // no level the catalog can name: they count as running at the level a benchmark value
  // without a recorded effort is read at, and are marked so.
  const noEffortControl = r => {
    const card = catalog.registry.clients[r.client];
    return obj(card) && !Array.isArray(card.effort?.values) && (r.effort === null || r.origin === 'bank');
  };
  // The effort levels of a model: every level a row of the catalog runs it at (a pinned
  // row its one effort, a client-flag row the levels of its card), joined over its clients.
  // A row of a client without effort control names no level.
  const levels = new ModelMap();
  const poolOf = r => (r.modelId ? [r.modelId] : [r.model, r.client]);
  const hostBilling = catalog.installed ? require(HOST_ROUTES_MODULE).billingFor(catalog.root) : null;
  for (const r of out) {
    if (noEffortControl(r)) continue;
    const [id, client] = poolOf(r), list = levels.get(id, client) || [];
    list.push(...(r.pinned ? [r.effort] : r.effortRange));
    levels.set(id, list, client);
  }
  for (const r of out) {
    const entry = bankRow.get(r.model, r.client);
    Object.assign(r, capacity(entry, r.modelId));
    r.kind = entry?.kind ?? 'text';
    // A route pinned to one effort reads the basis rule for its model: the levels the
    // catalog runs the model at, not the card of its client.
    // A route of a client without effort control reads the same rule for its model; a
    // model the catalog runs at no named level has three or fewer: its maximum.
    r.effortConvention = noEffortControl(r);
    const known = (levels.get(...poolOf(r)) || []).filter(e => EFFORT_ORDER.includes(e));
    r.effortBasis = r.effortConvention ? (known.length ? basisOf(known) : 'max')
      : r.pinned ? basisOf(known) : effortBasis(catalog.registry.clients[r.client]);
    r.effortBasisFrom = r.effortConvention ? 'no-effort-control' : r.pinned ? 'model-levels' : 'client-card';
    // The provider is the declaration's, else the measured bank entry's, else the
    // client's own: a Cline model id names no provider (its closed table does, or
    // it is unknown), any other id names it in its first segment.
    r.provider = r.declaration?.provider ?? entry?.provider
      ?? (r.client === 'cline' ? clineRoute.providerOf(r.model) : r.model.split('/')[0]);
    // The billing a host declared for its route stands before the word a listing row takes from the name.
    r.billing = (catalog.routeLayer && hostBilling?.(r.client, r.model)) ?? entry?.billing ?? hostBilling?.(r.client, r.model) ?? null;
    r.bankRoute = entry?.route ?? null;
    // The caps come from the seat policy, never from the bank. The nested pools: a seat on a
    // sub-route takes one unit of the client pool AND one unit of the route pool.
    const limit = routeLimit(catalog.routeLimits, r, catalog.seatPolicy, catalog.now);
    // A bank row with cap 0 is a closed route in both catalog branches: the availability branch closes it
    // above, and this branch reads the same field of the same row before the seat policy's caps replace it.
    const bankClosed = r.origin === 'bank' && r.cap === 0;
    r.clientCap = limit.clientCap;
    r.routeCap = limit.routeCap;
    r.cap = limit.clientCap;
    r.groups = limit.groups;
    r.closed = r.clientCap === 0 || r.routeCap === 0 || r.groups.some(group => group.cap === 0) || bankClosed;
    r.capProvider = limit.capProvider;
    r.capExcludedProviders = limit.capExcludedProviders;
    r.withdrawn = limit.withdrawn;
  }
  return out;
}

// The client registry does not mark the client present: no card, or a card that says it is absent. An installed project needs
// the mark itself. A catalog built in memory may omit the mark of a card, or carry no card at all: that one asks nothing.
function clientMissing(catalog, client) {
  const cards = catalog.registry?.clients || {}, card = Object.hasOwn(cards, client) ? cards[client] : null;
  if (catalog.installed === true) return card?.present !== true;
  return card ? card.present === false : Object.keys(cards).length > 0;
}
function select(slot, catalog, opts = {}) {
  if (!catalog.ok) return { ok: false, reason: catalog.reason, hashes: catalog.hashes };
  try {
    const role = typeof slot.role === 'string' ? slot.role.trim().toLowerCase() : '';
    const floor = slot.taskClass || slot.floor;
    if (typeof floor !== 'string' || !/^T[1-9]$/.test(floor)) fail('task-class-missing');
    const roleDimension = dimensionRegistry.roleDimension(role);
    const dimension = slot.dimension || roleDimension;
    if (!dimension || !SCALAR_IDS.includes(dimension)) fail('dimension-unknown');
    const modelKinds = dimensionRegistry.modelKinds(dimension);
    const textOnly = !modelKinds && (roleDimension || ['author', 'pre-reviewer', 'operator'].includes(role));
    if (slot.dimensions !== undefined) validateProfile(slot.dimensions);
    // In-memory callers and file-loaded catalogs obey the same strength grammar.
    for (const m of catalog.classes.models) for (const view of [m.public?.dimensions, m.public?.f02View]) {
      if (view === undefined || view === null) continue;
      if (!obj(view)) fail('strength-schema');
      for (const v of Object.values(view)) validateCell(v, view === m.public?.f02View || slot.dimensions !== undefined);
    }
    // The task class measures complexity only; it stays a diagnostic field of a row.
    const tier = Number(floor.slice(1));
    const profileIn = slot.dimensions === undefined ? [{ id: dimension, weight: 1 }] : slot.dimensions;
    // An in-memory catalog without its own floor reads it from its weights the same way.
    const strengthFloor = catalog.strengthFloor || floorOf(obj(catalog.weights) ? catalog.weights : {});
    const floorOn = strengthFloor.rule === 'classifier-median' && tier >= Number(strengthFloor.fromTier.slice(1));
    const readerOutcomeAllowed = ['certifier', 'pre-reviewer', 'reviewer'].includes(role);
    const medians = floorOn ? classifierMedians(catalog.classes.models, slot.dimensions !== undefined) : new Map();
    const independence = independenceOf(slot.independence);
    const candidates = [];
    let hostState;
    if (catalog.installed && !opts.routeStateFn) {
      try { hostState = require(HOST_ROUTES_MODULE).states(catalog.root, catalog.registry, catalog.now, role); }
      catch { /* Missing or refused host proof stays unproven, with its producer command below. */ }
    }
    const now = opts.now ?? catalog.now;
    const ownerPool = require('../../.ai/bin/lib/selection-owner.cjs').filterRoutes(routes(catalog), {
      ownerRules: catalog.ownerRules || null, role, stageKind: slot.stageKind,
      mode: opts.mode, tier: floor, now, ownerContext: opts.ownerContext, deferAlternatives: true, independence: slot.independence });
    const ownerRefusals = new Map(ownerPool.excluded.map(e => [e.route, e.reasons])), bankRow = rowsByModel(catalog.bankRoutes);
    for (const r of [...ownerPool.allowed, ...ownerPool.excluded.map(e => e.route)]) {
      const reasons = [], excluded = [];
      excluded.push(...(ownerRefusals.get(r) || []));
      if (catalog.classes.schema === 'advice-classes/1') {
        // The built row names identity only: the route state below decides launchability.
        if (!bankRow.has(r.model, r.client)) excluded.push('no-route-row');
      }
      // Diagnostic only: the least class the matrix lists for the model.
      const modelClass = (r.classRecord?.classes || []).map(c => c.class).sort((a, b) => CLASSES.indexOf(a) - CLASSES.indexOf(b))[0] || null;
      // A scalar slot is a one-dimension profile read from the direct cells only.
      const benchmark = profileScore(profileIn, { ...r, readerOutcomeAllowed }, slot.dimensions !== undefined);
      // The own result of the model at the effort of this very row. A sufficient one is the score of the row and answers the
      // benchmark floor; one under the bar leaves the row what it was and puts it behind the rows without one.
      const own = modelKinds ? null : ownRating.results(catalog.ownRating, r.modelId, { role, tier: floor }).find(o => ownRating.runsAt(r.effort, o.setting)) || null;
      const profile = own?.sufficient ? { ...benchmark, score: own.mean, provisional: false, dimensionGaps: [], substitute: [], thin: false, harness: [], snapshotDated: [] } : benchmark;
      const score = profile.score;
      const benchmarkBasis = slot.dimensions !== undefined ? profile.scoreBasis
        : score === null ? null : profile.scoreBasis.dimensions.some(d => d.source === 'outcome-only') ? 'outcome-only:D-OUTCOME'
          : profile.substitute.length ? `substitute:${profile.substitute[0].by}` : dimension;
      const scoreBasis = own ? { ...ownRating.basisOf(own, dimension), ...(own.sufficient ? {} : { benchmark: benchmarkBasis }) } : benchmarkBasis;
      const effortUnknown = r.effortConvention ? r.effortBasis === null : r.effort === null;
      if (effortUnknown) reasons.push('effort-unknown');
      if (!r.modelId) reasons.push('alias-unknown');
      if (catalog.installed && !r.modelId) excluded.push('alias-unknown');
      if (clientMissing(catalog, r.client)) excluded.push('client-not-installed');
      if (r.join?.reason === 'bank-records-disagree') excluded.push('model-records-disagree');
      if (score === null) reasons.push('score-unknown');
      if (profile.thin && score !== null) reasons.push('thin-evidence');
      const payment = PAYMENT_OF[r.billing];
      const priceNotApplicable = opts.mode === 'advise' && (payment === 'subscription' || payment === 'local');
      const price = priceFor(catalog, r.alias, slot.tokens);
      if (priceNotApplicable && price.perTask === null) price.reason = 'not-applicable';
      else if (r.declaration && !r.backed && price.reason) reasons.push(price.reason);
      else if (price.perTask === null) reasons.push('price-unknown-advisory');
      if (r.declaration?.advisoryLevel === 0 && role !== 'reviewer') excluded.push('advisory-only');
      // What the last listing of the client says of the model, where the host holds one: a gone model is never offered.
      const listing = listingMark(catalog, r.client, r.model), refusal = listingRefusal(catalog, r.client, r.model);
      if (refusal) excluded.push(refusal);
      if (r.closed) excluded.push('route-cap-reached');
      if (r.withdrawn) excluded.push('owner-client-withdrawn');
      if (modelKinds && !modelKinds.includes(r.kind)) excluded.push('model-kind-mismatch');
      if (textOnly && r.kind !== 'text') excluded.push('model-kind-not-text');
      if (providerExcluded(catalog.ownerRules, r)) excluded.push('owner-provider-excluded');
      // The caller of assign mode names the routes whose own record in real work stands under the bar.
      if (catalog.badRecord?.(r)) excluded.push('own-record-below-bar');
      if (excludesRoute(independence, { ...r, transport: r.cfg.transport || r.client, family: r.alias?.family || r.modelId })) excluded.push('independence');
      const floorValue = floorOn && score !== null && !own?.sufficient && !outcomeScore(profile) ? rowFloor(profileIn, profile.substitute, medians) : null;
      if (floorValue !== null && score < floorValue) excluded.push(BELOW_MEDIAN);
      // Route evidence is structural, never guessed from auth/quota prose.
      // Catalog notes never establish launch proof. An unbacked declaration
      // never consumes route state; a bank-backed declaration is measured by
      // the same route evidence ladder as a bank route.
      const state = r.declaration && !r.backed ? undefined : opts.routeStateFn ? opts.routeStateFn(r)
        : catalog.installed ? hostState?.(r) : ModelMap.of(Object.entries(r.cfg.selectionState || {}), ([model]) => model).get(r.model)?.[1];
      let availability = 'route-proof-unknown', budget = null;
      if (obj(state)) {
        budget = typeof state.balanceUsd === 'number' && Number.isFinite(state.balanceUsd) && state.balanceUsd >= 0 ? state.balanceUsd : null;
        const probed = state.probeOk === true && typeof state.at === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/.test(state.at)
          && Number.isFinite(Date.parse(state.at)) && Date.parse(state.at) <= catalog.now;
        const served = typeof state.servedModel === 'string' && sameModel(state.servedModel, r.model) && /^[0-9a-f]{64}$/.test(state.proofSha256 || '');
        let timely = false;
        try { fresh(state.at, catalog.now, 1); timely = true; } catch { /* unknown proof */ }
        if (state.available === false || r.cfg.present === false) availability = 'route-unavailable';
        else if (probed && servedMismatch(r.model, state)) availability = 'route-served-mismatch';
        else if (catalog.installed && probed && !timely) availability = 'route-proof-unknown';
        else if (!probed && (!served || !timely)) availability = 'route-proof-unknown';
        else if (state.available !== true) availability = 'route-availability-unknown';
        else if (budget === null && (!probed || state.balanceUsd != null)) availability = 'route-balance-unknown';
        else if (budget !== null && budget <= 0) availability = 'route-no-balance';
        else if (budget !== null && price.perTask !== null && D.cmp(D.parse(price.perTask), D.parse(String(budget))) > 0) availability = 'route-budget-insufficient';
        else availability = null;
        if (probed && budget === null && !priceNotApplicable) reasons.push('balance-unknown-advisory');
        if (probed && (state.servedModel === null || state.servedModel === undefined)) reasons.push('probe-served-model-unknown-advisory');
      }
      if (availability) reasons.push(availability);
      const qualified = !effortUnknown && !availability && !excluded.length;
      // class and tier are diagnostic fields; speed is unknown until it is measured.
      candidates.push({ window: r.window, windowSource: r.windowSource,
        client: r.client, model: r.model, effort: r.effort, modelId: r.modelId, join: r.join || null, maker: r.maker, provider: r.provider, billing: r.billing, kind: r.kind, class: modelClass, score, scoreBasis, strengthFloor: floorValue, ...(slot.dimensions !== undefined ? { dimensionGaps: profile.dimensionGaps, provisional: profile.provisional } : {}), substitute: profile.substitute, thin: profile.thin, harness: profile.harness, ...(profile.snapshotDated.length ? { snapshotDated: profile.snapshotDated } : {}), effortBasis: r.effortBasis, effortBasisFrom: r.effortBasisFrom, effortConvention: r.effortConvention, speed: null, ...(listing ? { listing } : {}), dimension, price, budget, cap: r.clientCap ?? null, clientCap: r.clientCap ?? null, routeCap: r.routeCap ?? null, groups: r.groups, capProvider: r.capProvider, capExcludedProviders: r.capExcludedProviders, qualified, reasons, excluded, tier, id: r.declaration?.id || `${r.client}:${r.model}:${r.effort || 'unknown'}` });
      if (opts.admission) candidates.at(-1).admissionFacts = { proof: availability === null,
        identity: Boolean(r.modelId && !effortUnknown && state?.servedModel && !servedMismatch(r.model, state)),
        tier: score !== null && !excluded.includes(BELOW_MEDIAN),
        price: priceNotApplicable ? 'not-applicable' : price.perTask !== null || ['subscription', 'free'].includes(r.billing),
        noEffort: r.effortConvention === true && !effortUnknown };
    }
    if (catalog.installed) for (const candidate of candidates) {
      if (candidate.reasons.some(reason => reason.startsWith('route-') && reason !== 'route-price-unknown'))
        candidate.proofRemedy = require(HOST_ROUTES_MODULE).proofCommand(candidate.client, candidate.model, catalog.root);
    }
    if (!opts.deferOwnerAlternatives) {
      const finalPool = require('../../.ai/bin/lib/selection-owner.cjs').filterRoutes(candidates.filter(r => r.qualified), {
        ownerRules: catalog.ownerRules || null, role, stageKind: slot.stageKind, mode: opts.mode, tier: floor,
        now, ownerContext: opts.ownerContext, independence: slot.independence });
      for (const { route, reasons } of finalPool.excluded) { route.qualified = false; route.excluded.push(...reasons); }
    }
    // A caller that adds refusals of its own (assign) takes the pool after them.
    const pool = opts.deferPool ? null : applyPool(candidates, (c, code) => c.excluded.push(code));
    const priced = c => c.price.perTask !== null;
    candidates.sort((a, b) => Number(b.qualified) - Number(a.qualified) || Number(Boolean(a.excluded.length)) - Number(Boolean(b.excluded.length)) || routePriority(catalog.ownerRules, a) - routePriority(catalog.ownerRules, b) || require('../../.ai/bin/lib/selection-owner.cjs').billingRank(a) - require('../../.ai/bin/lib/selection-owner.cjs').billingRank(b) || ownRating.group(a.scoreBasis) - ownRating.group(b.scoreBasis) || Number(!priced(a)) - Number(!priced(b)) || (priced(a) && priced(b) ? D.cmp(D.parse(a.price.perTask), D.parse(b.price.perTask)) : 0) || bySpeed(a, b) || Number(a.score === null) - Number(b.score === null) || (b.score ?? -1) - (a.score ?? -1) || a.id.localeCompare(b.id, 'en'));
    if (privacyProblems(candidates).length) fail('selection-output-private');
    const eligible = candidates.filter(c => c.qualified);
    const requested = slot.substitutes === undefined ? 2 : slot.substitutes;
    if (!Number.isInteger(requested) || requested < 0 || requested > 10) fail('substitutes-malformed');
    // Nobody at or above the median: scored rows exist and every one is below its floor.
    const scored = candidates.filter(c => c.strengthFloor !== null);
    const unmet = scored.length > 0 && scored.every(c => c.score < c.strengthFloor);
    // The medians the floors used: the profile classifiers and the substitutes of scored rows.
    const usedIds = new Set([...profileIn.map(p => p.id), ...scored.flatMap(c => c.substitute.map(s => s.by))]);
    const floorSummary = { rule: strengthFloor.rule, fromTier: strengthFloor.fromTier ?? null, basis: strengthFloor.basis, applies: floorOn,
      medians: floorOn ? Object.fromEntries([...usedIds].sort().filter(id => medians.has(id)).map(id => [id, medians.get(id)])) : null,
      unmet, question: unmet ? MEDIAN_UNMET : null };
    const modelExclusions = catalog.classes.models.flatMap(m => {
      const modelRoutes = candidates.filter(r => r.modelId === m.id);
      return modelRoutes.some(r => r.qualified) ? [] : [{ model: m.id,
        reasons: modelRoutes.length ? [...new Set(modelRoutes.flatMap(r => r.excluded))] : ['no-route-row'] }];
    });
    return { ok: true, source: 'selection', modelExclusions, catalogVersion: catalog.version, hashes: catalog.hashes, ...(catalog.bank ? { bank: catalog.bank } : {}), dimension, floor, strengthFloor: floorSummary, pool: pool === null ? null : { size: POOL_SIZE, models: pool }, primary: eligible[0] || null, substitutes: eligible.slice(1, 1 + requested), candidates, reason: eligible.length ? 'selection-ranked' : 'selection-no-qualified-route', terminal: eligible.length ? null : 'no-admissible-rung', excluded: candidates.filter(c => c.excluded.length), skipped: candidates.filter(c => c.reasons.some(r => r.startsWith('route-'))), unverified: candidates.filter(c => !c.qualified), admissible: eligible, selection: 'resolver', ladderVersion: null, ladderSnapshot: null, shortfall: eligible.length && eligible.length < requested + 1 ? `shortfall=${requested + 1 - eligible.length}` : null, makerOrder: null, roleRule: null, stopQuestion: null };
  } catch (e) { return { ok: false, reason: e.selectionReason || 'selection-input-invalid', hashes: catalog.hashes }; }
}

// The mark of a route in the layer of route models: listed or gone, unknown where what its client had listed cannot be read,
// null without a layer or a word about the route. The refusal is the one word of it for the selection, the launch checks of
// the choice list and the routes of the model top: what is gone, and what nobody knows to be there, is not offered.
function listingMark(catalog, client, model) {
  const layer = catalog.routeLayer;
  return layer?.marks.get(model, client) || (layer?.unknown.has(client) ? { state: 'unknown', at: null, since: null } : null);
}
function listingRefusal(catalog, client, model) { return { gone: 'model-gone', unknown: 'model-listing-unknown' }[listingMark(catalog, client, model)?.state] || null; }
function recommend(slot, opts = {}) { return select(slot, loadCatalog(opts), opts); }
// The stored slices of a model from the bank a catalog read; a catalog without bank slices (the source repository's)
// gives the named refusal of the registry, never a score file.
function slicesOf(catalog, modelId, opts = {}) { return registryReader.slicesForModel(modelId, { ...opts, rows: catalog.slices }); }
// The one served-model contract of a route state, read by the selection and by the model top: a state
// that names a served model other than the route's model never proves the route; a state that names none (null or absent) is an
// unknown served model, never a mismatch.
function servedMismatch(model, state) {
  return state.servedModel !== null && state.servedModel !== undefined && modelsMatch(model, state.servedModel) !== true;
}

// The route record of an installed project, which ships none: the routes of its host registry with the owner's local record of
// the main checkout. It names routes only; a route without evidence stays unproven. A registry whose present clients name no
// model names no route: that is a record without routes, which the loader of a stored record refuses as malformed.
const hostRecord = (root, clients) => Object.values(clients?.clients || {}).some(cfg => cfg?.present === true && (cfg.models || []).length)
  ? require(HOST_ROUTES_MODULE).load(require('../../.ai/bin/repo-paths.cjs').mainRoot(root, {}), clients) : { schema: 'route-state/1', routes: [] };

module.exports = { hostRecord, clientMissing, servedMismatch, listingMark, listingRefusal, loadCatalog, lineFormatLine, select, recommend, slicesOf, priceFor, routes, json, profileScore, topPool, applyPool, effortBasis, basisOf, bySpeed, floorOf, classifierMedians, rowFloor, LAYER, CLASSES, POOL_SIZE, OUTSIDE_POOL, BELOW_MEDIAN, MEDIAN_UNMET, DEFAULT_FLOOR };
