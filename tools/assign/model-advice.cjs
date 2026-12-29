'use strict';
const { changePath: classifyChange } = require('./change-path.cjs');
// Model advice: a ranked top of canonical MODELS for one task class, never a client, a route or a provider.
// The rank is the benchmark strength of the model for the dimension of the task (the same profile score and
// classifier-median floor the selection uses); a reader without a review benchmark may use the separately marked,
// verified outcome source after ten independent readings. Scores that tie within the measured error go to the lowest public
// list price. A representative own result of the model for this kind and level of work (own-rating.cjs) stands before the
// benchmark: the sufficient models first, the cheapest and then the fastest of them, and a model under the bar last. Only model facts exclude a model: an author family for a reviewing role, an owner rule that withdrew
// the model, the review maker rule, the expensive-model policy. A model without an admitted score for the full profile
// is excluded with its reason. Routes never rank: after the ranking each model lists the known routes
// that can serve it now (state, proof, cap) as information for the operator; no live route is no-route-now.
// A model the ranking leaves out only for its missing score gets a provisional place beside the ranking (provisional): the
// scored model it is derived from, a marked fact with its basis. It is never a score and never a row of the ranking.
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const adapter = require('./selection-adapter.cjs');
const ownRating = require('./own-rating.cjs');
const { ModelMap, sameModel } = require('./bank-snapshot.cjs');
const registry = require('./dimension-registry.cjs').load();

const TOP = 5;
const WANTED = 3;
// The bank carries no measured error of a strength: only an exact tie is a tie.
const TIE_MARGIN = 0;
const TIE_BASIS = 'no-measured-error-in-bank';
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const REVIEWING = ['certifier', 'pre-reviewer'];
const norm = s => String(s).toLowerCase().replace(/[._]/g, '-');
// The zero-width space, non-joiner and joiner, the word joiner and the byte order mark: invisible inside a name.
const INVISIBLE = new Set([0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF]);
const visible = s => [...s].filter(c => !INVISIBLE.has(c.codePointAt(0))).join('');
const canonical = id => { const c = identity.canonicalModel(id); return c === 'UNKNOWN' ? id : c; };
function familyOf(model) {
  const declared = identity.declaredFamily(model.maker);
  return declared !== 'UNKNOWN' ? declared : identity.canonicalFamily(model.id);
}

// The best strength of a model over the efforts its benchmark groups name; an effort-free group counts at the basis.
function strength(model, profile, dimension, readerOutcomeAllowed = false) {
  const efforts = new Set([null]);
  for (const view of [model.public?.dimensions]) for (const cell of Object.values(view || {})) for (const g of cell.groupsDetail || []) if (typeof g.effort === 'string' && g.effort) efforts.add(g.effort);
  let best = null;
  for (const effort of [...efforts].sort((a, b) => EFFORTS.indexOf(a) - EFFORTS.indexOf(b))) {
    const at = effort === null ? 'basis' : effort;
    const p = adapter.profileScore(profile, { classRecord: model, readerOutcomeAllowed, effort: at, effortBasis: at, effortConvention: false }, false);
    if (p.score === null) continue;
    if (!best || p.score > best.p.score) best = { p, effort };
  }
  if (!best) return null;
  const outcome = best.p.scoreBasis.dimensions.find(d => d.source === 'outcome-only');
  if (outcome) return { score: best.p.score, effort: null, thin: false, substitute: [],
    basis: { dimension, by: 'D-OUTCOME', state: 'outcome-only', benchmarks: [], groups: 0,
      sourceKinds: ['outcome-only'], n: outcome.n, counted: outcome.counted } };
  const parts = profile.map(({ id, weight }) => {
    const by = best.p.substitute.find(s => s.for === id)?.by || id;
    return { id, weight, by, cell: model.public.dimensions[by] };
  });
  const by = parts.length === 1 ? parts[0].by : dimension;
  const cells = parts.map(p => p.cell);
  return { score: best.p.score, effort: best.effort, thin: best.p.thin, substitute: best.p.substitute,
    basis: { dimension, by, state: cells.some(c => c.state === 'thin') ? 'thin' : 'ok',
      benchmarks: [...new Set(cells.flatMap(c => c.groupsDetail.map(g => g.benchmarkId)))].sort(),
      groups: Math.min(...cells.map(c => c.groups)),
      sourceKinds: [...new Set(cells.flatMap(c => c.groupsDetail.map(g => g.sourceKind)))].sort(),
      dimensions: parts.map(({ id, weight, by }) => ({ id, weight, by })) } };
}

// The public list price of the canonical model: the cheapest standard list record of the newest price snapshot whose
// canonical id names the model. The index is input plus output dollars per million tokens.
function listPrice(catalog, model) {
  const id = norm(model.id).split('/').pop();
  let best = null;
  const dollars = v => typeof v === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(v) ? Number(v) : typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  for (const p of catalog.prices?.records || []) {
    const input = dollars(p.inputPerM), output = dollars(p.outputPerM);
    if (p.priceKind !== 'list' || p.variant !== 'standard' || input === null || output === null) continue;
    if (norm(p.canonicalId).split('/').pop() !== id) continue;
    const index = Math.round((input + output) * 1e6) / 1e6;
    if (!best || index < best.index) best = { inputPerM: input, outputPerM: output, index,
      basis: { kind: 'public-list-price', index: 'inputPerM+outputPerM', platform: p.platform, record: p.canonicalId, snapshot: catalog.prices.id } };
  }
  return best;
}

// The list prices of the bank a ranking read, asked by the canonical model id. They are kept by the provisional places of that ranking, so a
// copy of the advice still finds them and the advice itself carries no new field.
const LIST_PRICES = new WeakMap();

// The line and the version of a model by its name: the words in their order without the version, and the numbers of the
// version. A size (120b, a55b) and a variant (flash, mini, preview) are words, so a sister size, a variant or a preview is a line
// of its own; a date is no part of the name, so a dated name is the same model. The letter of a version is its prefix (v4) or a
// word of the line (k3, m3). A name without a version, or with two versions apart, has no line.
const DATE_WORD = /^(?:20[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01])|2[0-9](?:0[1-9]|1[0-2]))$/;
const VERSION_WORD = /^([a-z]*)([0-9]{1,2}(?:[.][0-9]{1,2})*)$/;
const DASHED_DATE = /-(20[0-9]{2})-([0-9]{2})-([0-9]{2})(?=-|$)/;
function lineOf(id) {
  const words = [], version = [];
  let closed = false;
  for (const part of String(id).toLowerCase().split('/').pop().replace(DASHED_DATE, '-$1$2$3').split(/[-_:]/)) {
    if (DATE_WORD.test(part)) continue;
    const m = VERSION_WORD.exec(part);
    if (!m) { closed = version.length > 0; words.push(part); continue; }
    if (closed || m[1] && version.length) return null;
    if (m[1] && m[1] !== 'v') words.push(m[1]);
    version.push(...m[2].split('.').map(Number));
  }
  return words.length && version.length ? { line: words.join(' '), version } : null;
}
function byVersion(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) - (b[i] || 0);
  return 0;
}
// The provisional place of a model without a score of the profile, by facts the bank holds: the nearest earlier scored model of
// the same maker and line, else every scored model of the maker at the same public list price, else none. scored holds measured
// models only, so a place is one step from a measurement and never a guess from another place. advised: every model of the basis
// stands in the ranking of this task class, so the place reaches no tier its basis does not reach.
function placeOf(model, scored, ranked, priceOf) {
  const id = canonical(model.id), family = familyOf(model), own = lineOf(model.id);
  const sisters = family === 'UNKNOWN' ? [] : scored.filter(m => familyOf(m) === family && canonical(m.id) !== id);
  const earlier = own ? sisters.map(m => ({ id: canonical(m.id), at: lineOf(m.id) }))
    .filter(m => m.at?.line === own.line && byVersion(m.at.version, own.version) <= 0)
    .sort((a, b) => byVersion(b.at.version, a.at.version) || a.id.length - b.id.length || a.id.localeCompare(b.id, 'en')) : [];
  const price = earlier.length || !sisters.length ? null : priceOf(model);
  const models = earlier.length ? [earlier[0].id]
    : price ? sisters.filter(m => priceOf(m)?.index === price.index).map(m => canonical(m.id)) : [];
  return { model: id, basis: earlier.length ? models[0] : models.length ? 'price-class' : null, models,
    advised: models.length > 0 && models.every(m => ranked.has(m)) };
}

// A route restriction removes a model only when it leaves no permitted route. Availability and proof never order models.
function ownerRoutes(routes, model, family, facts) {
  const { ownerRules, role, now, ownerContext, taskDimensions } = facts;
  if (!ownerRules?.rules?.length) return { routes, reasons: [] };
  const owner = require('../../.ai/bin/lib/selection-owner.cjs');
  const taskFacts = { ...facts.task, ...facts.taskFacts, dimensions: taskDimensions ?? facts.taskFacts?.dimensions ?? facts.task?.dimensions };
  const context = { role, now, ownerContext, taskFacts };
  const allowed = [], denied = new Set();
  for (const route of routes.length ? routes : [{ model: model.id }]) {
    const row = { ...route, family };
    const reasons = owner.taskRouteRules(ownerRules, row, context).reasons;
    if (routes.length) reasons.push(...owner.declaredRuleReasons(ownerRules.rules, row));
    if (reasons.length) for (const reason of reasons) denied.add(reason);
    else if (routes.length) allowed.push(route);
  }
  return { routes: allowed, reasons: allowed.length ? [] : [...denied] };
}

// The routes of a model as information: state from the projected route states, proof time, served model and caps. Both the
// states and the routes whose proof is unknown are ModelMaps by client.
function routeInfo(catalog, routeRows, routeStates, proofUnknown, modelId, modelKinds) {
  const out = new ModelMap();
  for (const r of routeRows) {
    if (canonical(r.modelId || r.model) !== modelId || out.has(r.model, r.client)) continue;
    const st = routeStates.get(r.model, r.client);
    // A route is live by its proven live state only (an ok probe, a served model or a proof digest, as the route projection
    // gives it), never by a flag of the built bank. A state that names another served model is the selection's
    // route-served-mismatch: one contract (adapter.servedMismatch), never live here and refused there.
    const proven = st?.available === true && (st.probeOk === true || typeof st.servedModel === 'string' && st.servedModel.length > 0
      || /^[0-9a-f]{64}$/.test(st.proofSha256 || ''));
    const mismatch = proven && adapter.servedMismatch(r.model, st);
    const kindRefusal = modelKinds ? (modelKinds.includes(r.kind) ? null : 'kind-mismatch') : (r.kind === 'text' ? null : 'not-text');
    // A model gone from the list of its client, or of a client whose list is lost, is no route now, whatever an earlier proof says.
    const state = r.withdrawn ? 'client-withdrawn' : r.closed ? 'closed' : adapter.listingRefusal(catalog, r.client, r.model) || kindRefusal || (mismatch ? 'served-mismatch'
      : proven && !proofUnknown.has(r.model, r.client) ? 'live'
      : st?.available === false && !proofUnknown.has(r.model, r.client) ? 'unavailable' : 'unproven');
    out.set(r.model, { client: r.client, model: r.model, state, provedAt: st?.at || null, served: st?.servedModel || null,
      clientCap: r.clientCap ?? null, routeCap: r.routeCap ?? null,
      ...(r.launchable !== undefined ? { launchable: r.launchable === true && state === 'live' } : {}) }, r.client);
  }
  const order = ['live', 'unproven', 'served-mismatch', 'unavailable', 'unverified', 'model-listing-unknown', 'model-gone', 'closed', 'client-withdrawn', 'not-text', 'kind-mismatch'];
  return out.values().sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || `${a.client}:${a.model}`.localeCompare(`${b.client}:${b.model}`));
}

// A row that stands on an own result: its number is the own mean, its effort the measured setting. benchmark keeps what the model
// stands on at every other setting, null where no benchmark lets it into the ranking.
function ownRow(row, own, { dimension, conditional, benchmark }) {
  return { ...row, score: own.mean, thin: false, effort: own.setting, scoreBasis: ownRating.basisOf(own, dimension), strengthFloor: null, benchmark,
    unknown: row.unknown.filter(u => !['score-unknown', 'thin-evidence'].includes(u) && !u.startsWith('score-substitute-')), conditional };
}

// facts: { role (assign role), frameRole, dimension, tier, task: { kind, riskClass, failedRounds, superImportant },
// taskDimensions, authorFamilies, lineageKnown, routeStates, adviceUnknown, ownerRules, policy }
function routing(changePath, conditions = []) {
  return { changePath, conditions: [...new Set([...conditions, 'change-path-' + changePath.kind])] };
}
function rank(catalog, facts) {
  const changePath = classifyChange(facts.change);
  const route = facts.change ? routing(changePath) : { changePath };
  const role = facts.role;
  const table = require('./dimension-registry.cjs').loadTaskDimensions();
  const selection = require('./dimension-registry.cjs').taskProfile(facts, table);
  const modelKinds = registry.modelKinds(facts.dimension || selection.roleDimension);
  const fallbacks = [];
  const counts = id => new Set(catalog.classes.models.filter(m => {
    const cell = m.public?.dimensions?.[id];
    return Number.isFinite(cell?.strength) && ['ok', 'thin'].includes(cell.state) && cell.groups > 0;
  }).map(m => canonical(m.id))).size;
  const combined = new Map();
  for (const component of selection.requested) {
    const row = table.fallbacks.find(r => r.from === component.id);
    const count = counts(component.id);
    const useFallback = count < table.minimumModels && row !== undefined;
    const id = useFallback ? row.to : component.id;
    if (useFallback) fallbacks.push({ from: component.id, to: id, models: count, reason: row.reason });
    combined.set(id, (combined.get(id) || 0) + Math.round(component.weight * 100));
  }
  const profile = [...combined].map(([id, units]) => ({ id, weight: units / 100 }));
  selection.fallbacks = fallbacks;
  // The compact record uses the existing bounded token grammar; integer weights
  // keep a mixed dimension unambiguous without widening the launch schema.
  const dimension = profile.length === 1 ? profile[0].id : profile.length ? profile.map(r => `${r.id}_${Math.round(r.weight * 100)}`).join('_') : null;
  if (!dimension) return { schema: 'model-advice/1', ...route, dimension: null, reason: 'dimension-unknown', ranked: [], excluded: [] };
  const tier = Number(String(facts.tier || 'T9').slice(1));
  const floor = catalog.strengthFloor || adapter.floorOf(catalog.weights || {});
  const floorOn = floor.rule === 'classifier-median' && tier >= Number(String(floor.fromTier).slice(1));
  const readerOutcomeAllowed = REVIEWING.includes(role) && dimension === 'D-REV';
  const medians = floorOn ? adapter.classifierMedians(catalog.classes.models, false) : new Map();
  const routeRows = adapter.routes(catalog);
  // An author family spelled with surrounding space or a zero-width character inside is the same family, never an unknown one
  // that silently drops the exclusion.
  const authors = new Set((facts.authorFamilies || []).map(f => identity.declaredFamily(typeof f === 'string' ? visible(f).trim() : f)).filter(f => f !== 'UNKNOWN'));
  const policy = facts.policy || {};
  const task = facts.task || {};
  const rows = new Map(), excluded = [], scored = [], unscored = [], permitted = new Map();
  for (const model of catalog.classes.models) {
    const id = canonical(model.id);
    const family = familyOf(model);
    const routes = routeRows.filter(r => canonical(r.modelId || r.model) === id);
    const kinds = routes.map(r => r.kind);
    const reasons = [], unknown = [];
    if (modelKinds && !kinds.some(k => modelKinds.includes(k))) reasons.push('model-kind-mismatch');
    if (!modelKinds && kinds.length && kinds.every(k => k !== 'text')) reasons.push('model-kind-not-text');
    if (REVIEWING.includes(role) && family !== 'UNKNOWN' && authors.has(family)) reasons.push('author-family');
    if (REVIEWING.includes(role) && (policy.reviewExcludedMakers || []).some(m => String(m).toLowerCase() === String(model.maker || '').toLowerCase())) reasons.push('role-rule');
    const pool = ownerRoutes(routes, model, family, facts);
    reasons.push(...pool.reasons);
    permitted.set(id, pool.routes);
    const top = policy.topModel;
    if (top && top.modelIds.some(m => canonical(m) === id) && ((top.forbiddenKinds || []).includes(task.kind) || tier < top.minTier
        || !(task.riskClass === 'A' && Number.isInteger(task.failedRounds) && task.failedRounds >= top.minFailedRounds || task.superImportant === true || task.kind === 'design'))) reasons.push('top-model-policy');
    const s = strength(model, profile, dimension, readerOutcomeAllowed);
    // A sufficient own result answers what only a benchmark refuses: a missing score and the classifier median, and nothing else.
    const own = modelKinds ? null : ownRating.best(ownRating.results(catalog.ownRating, id, { role, tier: `T${tier}` }), pool.routes);
    // No numeric score for the whole effective profile means no ranked row.
    if (!s && !own?.sufficient) reasons.push('task-profile-unscored');
    // The own result answers for its setting alone, so the model keeps the provisional place of its other settings.
    if (!s && kinds.length) unscored.push({ model, only: reasons.every(r => r === 'task-profile-unscored') });
    if (s && s.basis.state !== 'outcome-only') scored.push(model);
    const floorValue = s && s.basis.state !== 'outcome-only' && floorOn ? adapter.rowFloor(profile, s.substitute, medians) : null;
    const belowMedian = s !== null && floorValue !== null && s.score < floorValue;
    if (belowMedian && !own?.sufficient) reasons.push('below-classifier-median');
    if (reasons.length) { excluded.push({ model: id, family, reasons }); continue; }
    if (!s) unknown.push('score-unknown');
    if (s?.thin) unknown.push('thin-evidence');
    if (s?.substitute.length) unknown.push(`score-substitute-${s.basis.by}`);
    if (family === 'UNKNOWN') unknown.push('model-family-unknown');
    const price = listPrice(catalog, model);
    if (!price) unknown.push('price-unknown');
    let row = { model: id, family, score: s ? s.score : null, thin: s ? s.thin : true, effort: s ? s.effort : null,
      scoreBasis: s ? s.basis : { dimension, by: null, state: 'no-benchmark-row', benchmarks: [], groups: 0, sourceKinds: [] },
      strengthFloor: floorValue, price, unknown,
      conditional: !s || family === 'UNKNOWN' && REVIEWING.includes(role) };
    if (own) row = ownRow(row, own, { dimension, conditional: family === 'UNKNOWN' && REVIEWING.includes(role),
      benchmark: s && !belowMedian ? { score: s.score, effort: s.effort, scoreBasis: s.basis } : null });
    const held = rows.get(id);
    if (!held || held.thin && !row.thin || held.thin === row.thin && (row.score ?? -1) > (held.score ?? -1)) rows.set(id, row);
  }
  const byPrice = (a, b) => (a.price ? a.price.index : Infinity) - (b.price ? b.price.index : Infinity);
  const byOwn = ownRating.order([...rows.values()]);
  const sorted = [...rows.values()].sort((a, b) => Number(a.conditional) - Number(b.conditional) || byOwn(a, b)
    || (a.score === null) - (b.score === null)
    || Number(a.scoreBasis.state === 'outcome-only') - Number(b.scoreBasis.state === 'outcome-only')
    || Number(a.thin) - Number(b.thin)
    || (a.score !== null && b.score !== null && Math.abs(a.score - b.score) > TIE_MARGIN ? b.score - a.score : 0)
    || byPrice(a, b) || a.model.localeCompare(b.model, 'en'));
  const admissible = sorted.filter(r => !r.conditional);
  const ordered = admissible.length >= WANTED ? admissible : [...admissible, ...sorted.filter(r => r.conditional)];
  const states = ModelMap.of(facts.routeStates || [], s => s.model, s => s.client), proofUnknown = ModelMap.ofRoutes([...facts.adviceUnknown || []].map(route => [route, true]));
  const strengthRanked = ordered.map((r, i) => {
      const routes = routeInfo(catalog, permitted.get(r.model), states, proofUnknown, r.model, modelKinds);
      const byRating = r.scoreBasis.state === ownRating.STATE;
      const reasons = [byRating ? `own-rating-${r.scoreBasis.sufficient ? 'sufficient' : 'below-bar'}` : r.scoreBasis.state === 'outcome-only' ? 'outcome-only' : r.score === null ? 'benchmark-unknown' : `benchmark-${dimension}${r.scoreBasis.by !== dimension ? `-via-${r.scoreBasis.by}` : ''}`,
        ...(r.thin ? ['thin-evidence'] : []), ...(routes.length ? [] : ['no-route-row']),
        ...(i > 0 && r.score !== null && ordered[i - 1].score === r.score && !byRating && ordered[i - 1].scoreBasis.state !== ownRating.STATE ? ['score-tie-cheaper-first'] : []), r.price ? 'list-price-known' : 'list-price-unknown'];
      const confirm = [...(r.score === null ? ['confirm-model-suitability'] : []), ...(r.family === 'UNKNOWN' && REVIEWING.includes(role) ? ['confirm-model-family'] : []),
        ...(REVIEWING.includes(role) && !facts.lineageKnown ? ['confirm-authors-outside-this-family'] : [])];
      const live = routes.some(x => x.state === 'live');
      return { rank: i + 1, ...r, reasons, confirm, routes, routeNow: live ? 'live' : 'no-route-now',
        routeState: live ? 'launchable-route' : routes.length ? 'route-row-without-launch-proof' : 'no-route' };
    });
  // An own result says nothing of a sister model: only a model a benchmark lets into the ranking carries a provisional place.
  const standing = new Set(strengthRanked.filter(r => r.benchmark !== null).map(r => r.model)), measured = new Set(scored.map(m => canonical(m.id)));
  const prices = new Map(), priceOf = m => { if (!prices.has(m)) prices.set(m, listPrice(catalog, m)); return prices.get(m); };
  // Every routed model without a score is named; one the ranking leaves out for another reason too has no place.
  const provisional = unscored.filter(u => !measured.has(canonical(u.model.id))).map(({ model, only }) => only ? placeOf(model, scored, standing, priceOf) : { model: canonical(model.id), basis: null, models: [], advised: false });
  LIST_PRICES.set(provisional, id => { const model = catalog.classes.models.find(m => canonical(m.id) === id); return model ? priceOf(model) : null; });
  // The receipt of the bank the ranking read; a stale bank ranks as advice only, marked so; a bank near its end carries the WARN line.
  return { schema: 'model-advice/1', ...route, dimension, profile, selection, readerOutcomeAllowed, tieMargin: TIE_MARGIN, tieBasis: TIE_BASIS,
    ...(catalog.bank ? { bank: catalog.bank, adviseOnly: catalog.bank.state === 'stale' } : {}),
    ...(catalog.bankWarning ? { bankWarning: catalog.bankWarning } : {}),
    floor: { rule: floor.rule, applies: floorOn }, reason: strengthRanked.length ? 'ranked' : 'no-scored-model-for-task-profile',
    ranked: strengthRanked.slice(0, TOP), strengthRanked,
    launchRecommendation: strengthRanked.find(r => r.routes.length > 0) || null, excluded, provisional };
}

function placeIn(places) {
  return row => row.modelId ? places.get(canonical(row.modelId)) : { model: null, basis: null, models: [], advised: false };
}
// The place of a route row for the choice list: the place of its model, none for a route whose model nothing names, and
// undefined for a model with a score, whose line never changes. An advice without a ranking gives no lookup. Its question listPriceOf
// gives the public list price of the model of a route row with its source, null when the bank holds none.
function placeLookup(advice) {
  if (!Array.isArray(advice?.provisional)) return undefined;
  const places = ModelMap.of(advice.provisional, p => p.model);
  const priceOf = LIST_PRICES.get(advice.provisional);
  return Object.assign(placeIn(places), { listPriceOf: row => row.modelId && priceOf?.(canonical(row.modelId)) || null });
}

// The canonical model a name stands for: a route spelling of the given client, else any route spelling, else the
// kernel identity table, else a model id of the catalog itself. A name nothing knows is null, never a guess.
function modelOf(catalog, name, client) {
  if (typeof name !== 'string' || !name) return null;
  const rows = adapter.routes(catalog).filter(r => sameModel(r.model, name) && r.modelId);
  const own = rows.find(r => r.client === client) || rows[0];
  if (own) return canonical(own.modelId);
  const id = identity.canonicalModel(name);
  if (id !== 'UNKNOWN') return id;
  const listed = catalog.classes.models.find(m => sameModel(m.id, name) || sameModel(canonical(m.id), name));
  return listed ? canonical(listed.id) : null;
}

// Bands use percentiles of the bank's classifier scores, with the classifier median as a floor.
// A stronger band is only a fallback after the target band has no eligible proven route.
// facts.choices: the candidate routes, each with the bar it reached in real work as the choice list judges it (role-rules.cjs judge).
function bandSelection(catalog, facts, advice, candidates, observe) {
  const policy = facts.policy.adviceBands;
  const target = policy.tiers[Number(facts.tier.slice(1)) - 1];
  if (!advice.dimension || !catalog.classes?.models) return { candidate: null, band: { target, selected: null }, conditions: [] };
  const profile = advice.profile || [{ id: advice.dimension, weight: 1 }];
  const scores = catalog.classes.models.map(m => strength(m, profile, advice.dimension)?.score).filter(Number.isFinite).sort((a, b) => a - b);
  // A bad own record in real work stands before every order: neither the own rating nor a benchmark band admits a route it refuses.
  const badRecord = c => (facts.choices || []).some(x => x.client === c.client && sameModel(x.model, c.model) && x.bar?.basis === 'measured' && x.bar.state === 'below');
  candidates = candidates.filter(c => !badRecord(c));
  // A route at the measured setting answers by the own result: a sufficient one before every band, one under the bar in none.
  // At any other setting the route has no own result and keeps the benchmark of its model.
  const rowOf = c => advice.strengthRanked.find(m => m.rank === c.strengthRank);
  const rated = c => rowOf(c)?.scoreBasis.state === ownRating.STATE;
  const measured = c => rated(c) && (c.effort === undefined || ownRating.runsAt(c.effort, rowOf(c).effort));
  const benchmarkOf = c => !rated(c) ? rowOf(c) : measured(c) || !rowOf(c).benchmark ? undefined : { ...rowOf(c), ...rowOf(c).benchmark };
  const own = candidates.filter(c => measured(c) && rowOf(c).scoreBasis.sufficient && !rowOf(c).conditional);
  if (own.length) {
    observe?.(own);
    return { candidate: own[0], band: { target, selected: ownRating.STATE }, conditions: [ownRating.STATE] };
  }
  // A conformity ratio is not a strength. Only after every eligible benchmark
  // band is empty may a proved outcome-only row supply the separate fallback.
  const outcomeFallback = band => {
    const matches = advice.readerOutcomeAllowed === true ? candidates.filter(c => {
      const model = benchmarkOf(c);
      return model?.scoreBasis.state === 'outcome-only' && !model.conditional;
    }) : [];
    observe?.(matches);
    const candidate = matches[0] || null;
    return { candidate, band, conditions: candidate ? ['outcome-only'] : [] };
  };
  if (!scores.length) return outcomeFallback({ target, selected: null });
  const quantile = p => {
    const index = (scores.length - 1) * p, low = Math.floor(index);
    return scores[low] + (scores[Math.ceil(index)] - scores[low]) * (index - low);
  };
  const median = quantile(policy.bands[0].from), maximum = scores.at(-1);
  const start = policy.bands.findIndex(b => b.id === target);
  for (let i = start; i < policy.bands.length; i++) {
    const b = policy.bands[i];
    const lower = Math.max(median, quantile(b.from));
    const upper = quantile(b.to);
    const matches = candidates.filter(c => {
      const model = benchmarkOf(c);
      return model?.scoreBasis.state !== 'outcome-only' && model?.score >= lower && (b.to === policy.bands.at(-1).to ? model.score <= upper : model.score < upper);
    });
    if (matches.length) {
      observe?.(matches);
      return { candidate: matches[0], band: { target, selected: b.id, median, maximum, lower, upper },
        conditions: i === start ? [] : ['strength-band-fallback-up'] };
    }
  }
  return outcomeFallback({ target, selected: null, median, maximum });
}

// The persisted form of the advice: bounded, ids and numbers only.
function brief(advice) {
  return { schema: advice.schema, dimension: advice.dimension, reason: advice.reason, tieMargin: advice.tieMargin ?? null,
    ...(advice.conditions ? { conditions: advice.conditions } : {}),
    ...(advice.band ? { band: advice.band } : {}),
    ...(advice.scope ? { scope: advice.scope } : {}),
    launchRecommendation: advice.launchRecommendation ? { model: advice.launchRecommendation.model, rank: advice.launchRecommendation.rank,
      routeState: advice.launchRecommendation.routeState,
      ...(advice.launchRecommendation.proofRecord ? { proofRecord: advice.launchRecommendation.proofRecord,
        provedRoute: advice.launchRecommendation.provedRoute } : {}),
      routes: advice.launchRecommendation.routes.slice(0, 8).map(x => `${x.client}:${x.model}`) } : null,
    ranked: (advice.ranked || []).map(r => ({ rank: r.rank, model: r.model, family: r.family, score: r.score, effort: r.effort,
      ...(r.scoreBasis.state === 'outcome-only' ? { outcomeOnly: true, outcomeN: r.scoreBasis.n } : {}),
      benchmarks: r.scoreBasis.benchmarks.slice(0, 20), by: r.scoreBasis.by, priceIndex: r.price ? r.price.index : null,
      conditional: r.conditional, routeNow: r.routeNow, routeState: r.routeState,
      routes: r.routes.slice(0, 8).map(x => `${x.client}:${x.model}`) })) };
}
module.exports = { routing, rank, brief, modelOf, familyOf, listPrice, lineOf, placeLookup, bandSelection, TOP, WANTED, TIE_MARGIN };
