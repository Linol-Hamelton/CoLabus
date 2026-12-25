'use strict';
// Model advice: a ranked top of canonical MODELS for one task class, never a client, a route or a provider.
// The rank is the benchmark strength of the model for the dimension of the task (the same profile score and
// classifier-median floor the selection uses); a reader without a review benchmark may use the separately marked,
// verified outcome source after ten independent readings. Scores that tie within the measured error go to the lowest public
// list price. Only model facts exclude a model: an author family for a reviewing role, an owner rule that withdrew
// the model, the review maker rule, the expensive-model policy. A model without an admitted score for the full profile
// is excluded with its reason. Routes never rank: after the ranking each model lists the known routes
// that can serve it now (state, proof, cap) as information for the operator; no live route is no-route-now.
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const adapter = require('./selection-adapter.cjs');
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

function ownerExcluded(ownerRules, model, family, role, taskDimensions) {
  return (ownerRules?.rules || []).some(r => r.enabled === true && r.kind === 'task-route' && r.action === 'exclude'
    && (!Array.isArray(r.roles) || r.roles.includes(role))
    && (!Array.isArray(r.dimensions) || r.dimensions.some(d => taskDimensions.includes(d)))
    && ((r.modelIds || []).some(m => canonical(m) === canonical(model.id)) || (r.families || []).includes(family)));
}

// The routes of a model as information: state from the projected route states, proof time, served model and caps.
function routeInfo(routeRows, routeStates, adviceUnknown, modelId, modelKinds) {
  const out = new Map();
  for (const r of routeRows) {
    if (canonical(r.modelId || r.model) !== modelId || out.has(`${r.client}:${r.model}`)) continue;
    const st = routeStates.find(s => s.client === r.client && s.model === r.model);
    // A route is live by its proven live state only (an ok probe, a served model or a proof digest, as the route projection
    // gives it), never by a flag of the built bank. A state that names another served model is the selection's
    // route-served-mismatch: one contract (adapter.servedMismatch), never live here and refused there.
    const proven = st?.available === true && (st.probeOk === true || typeof st.servedModel === 'string' && st.servedModel.length > 0
      || /^[0-9a-f]{64}$/.test(st.proofSha256 || ''));
    const mismatch = proven && adapter.servedMismatch(r.model, st);
    const kindRefusal = modelKinds ? (modelKinds.includes(r.kind) ? null : 'kind-mismatch') : (r.kind === 'text' ? null : 'not-text');
    const state = r.withdrawn ? 'client-withdrawn' : r.closed ? 'closed' : kindRefusal || (mismatch ? 'served-mismatch'
      : proven && !adviceUnknown.has(`${r.client}:${r.model}`) ? 'live'
      : st?.available === false && !adviceUnknown.has(`${r.client}:${r.model}`) ? 'unavailable' : 'unproven');
    out.set(`${r.client}:${r.model}`, { client: r.client, model: r.model, state, provedAt: st?.at || null, served: st?.servedModel || null,
      clientCap: r.clientCap ?? null, routeCap: r.routeCap ?? null,
      ...(r.launchable !== undefined ? { launchable: r.launchable === true && state === 'live' } : {}) });
  }
  const order = ['live', 'unproven', 'served-mismatch', 'unavailable', 'unverified', 'closed', 'client-withdrawn', 'not-text', 'kind-mismatch'];
  return [...out.values()].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || `${a.client}:${a.model}`.localeCompare(`${b.client}:${b.model}`));
}

// facts: { role (assign role), frameRole, dimension, tier, task: { kind, riskClass, failedRounds, superImportant },
// taskDimensions, authorFamilies, lineageKnown, routeStates, adviceUnknown, ownerRules, policy }
function rank(catalog, facts) {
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
  if (!dimension) return { schema: 'model-advice/1', dimension: null, reason: 'dimension-unknown', ranked: [], excluded: [] };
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
  const rows = new Map(), excluded = [];
  for (const model of catalog.classes.models) {
    const id = canonical(model.id);
    const family = familyOf(model);
    const kinds = routeRows.filter(r => canonical(r.modelId || r.model) === id).map(r => r.kind);
    const reasons = [], unknown = [];
    if (modelKinds && !kinds.some(k => modelKinds.includes(k))) reasons.push('model-kind-mismatch');
    if (!modelKinds && kinds.length && kinds.every(k => k !== 'text')) reasons.push('model-kind-not-text');
    if (REVIEWING.includes(role) && family !== 'UNKNOWN' && authors.has(family)) reasons.push('author-family');
    if (REVIEWING.includes(role) && (policy.reviewExcludedMakers || []).some(m => String(m).toLowerCase() === String(model.maker || '').toLowerCase())) reasons.push('role-rule');
    if (ownerExcluded(facts.ownerRules, model, family, role, facts.taskDimensions || [])) reasons.push('owner-model-excluded');
    const top = policy.topModel;
    if (top && top.modelIds.some(m => canonical(m) === id) && ((top.forbiddenKinds || []).includes(task.kind) || tier < top.minTier
        || !(task.riskClass === 'A' && Number.isInteger(task.failedRounds) && task.failedRounds >= top.minFailedRounds || task.superImportant === true || task.kind === 'design'))) reasons.push('top-model-policy');
    const s = strength(model, profile, dimension, readerOutcomeAllowed);
    // No numeric score for the whole effective profile means no ranked row.
    if (!s) reasons.push('task-profile-unscored');
    const floorValue = s && s.basis.state !== 'outcome-only' && floorOn ? adapter.rowFloor(profile, s.substitute, medians) : null;
    if (s && floorValue !== null && s.score < floorValue) reasons.push('below-classifier-median');
    if (reasons.length) { excluded.push({ model: id, family, reasons }); continue; }
    if (!s) unknown.push('score-unknown');
    if (s?.thin) unknown.push('thin-evidence');
    if (s?.substitute.length) unknown.push(`score-substitute-${s.basis.by}`);
    if (family === 'UNKNOWN') unknown.push('model-family-unknown');
    const price = listPrice(catalog, model);
    if (!price) unknown.push('price-unknown');
    const row = { model: id, family, score: s ? s.score : null, thin: s ? s.thin : true, effort: s ? s.effort : null,
      scoreBasis: s ? s.basis : { dimension, by: null, state: 'no-benchmark-row', benchmarks: [], groups: 0, sourceKinds: [] },
      strengthFloor: floorValue, price, unknown,
      conditional: !s || family === 'UNKNOWN' && REVIEWING.includes(role) };
    const held = rows.get(id);
    if (!held || held.thin && !row.thin || held.thin === row.thin && (row.score ?? -1) > (held.score ?? -1)) rows.set(id, row);
  }
  const byPrice = (a, b) => (a.price ? a.price.index : Infinity) - (b.price ? b.price.index : Infinity);
  const sorted = [...rows.values()].sort((a, b) => Number(a.conditional) - Number(b.conditional)
    || (a.score === null) - (b.score === null)
    || Number(a.scoreBasis.state === 'outcome-only') - Number(b.scoreBasis.state === 'outcome-only')
    || Number(a.thin) - Number(b.thin)
    || (a.score !== null && b.score !== null && Math.abs(a.score - b.score) > TIE_MARGIN ? b.score - a.score : 0)
    || byPrice(a, b) || a.model.localeCompare(b.model, 'en'));
  const admissible = sorted.filter(r => !r.conditional);
  const ordered = admissible.length >= WANTED ? admissible : [...admissible, ...sorted.filter(r => r.conditional)];
  const states = facts.routeStates || [], adviceUnknown = facts.adviceUnknown || new Set();
  const strengthRanked = ordered.map((r, i) => {
      const routes = routeInfo(routeRows, states, adviceUnknown, r.model, modelKinds);
      const reasons = [r.scoreBasis.state === 'outcome-only' ? 'outcome-only' : r.score === null ? 'benchmark-unknown' : `benchmark-${dimension}${r.scoreBasis.by !== dimension ? `-via-${r.scoreBasis.by}` : ''}`,
        ...(r.thin ? ['thin-evidence'] : []), ...(routes.length ? [] : ['no-route-row']),
        ...(i > 0 && r.score !== null && ordered[i - 1].score === r.score ? ['score-tie-cheaper-first'] : []), r.price ? 'list-price-known' : 'list-price-unknown'];
      const confirm = [...(r.score === null ? ['confirm-model-suitability'] : []), ...(r.family === 'UNKNOWN' && REVIEWING.includes(role) ? ['confirm-model-family'] : []),
        ...(REVIEWING.includes(role) && !facts.lineageKnown ? ['confirm-authors-outside-this-family'] : [])];
      const live = routes.some(x => x.state === 'live');
      return { rank: i + 1, ...r, reasons, confirm, routes, routeNow: live ? 'live' : 'no-route-now',
        routeState: live ? 'launchable-route' : routes.length ? 'route-row-without-launch-proof' : 'no-route' };
    });
  // The receipt of the bank the ranking read; a stale bank ranks as advice only, marked so; a bank near its end carries the WARN line.
  return { schema: 'model-advice/1', dimension, profile, selection, readerOutcomeAllowed, tieMargin: TIE_MARGIN, tieBasis: TIE_BASIS,
    ...(catalog.bank ? { bank: catalog.bank, adviseOnly: catalog.bank.state === 'stale' } : {}),
    ...(catalog.bankWarning ? { bankWarning: catalog.bankWarning } : {}),
    floor: { rule: floor.rule, applies: floorOn }, reason: strengthRanked.length ? 'ranked' : 'no-scored-model-for-task-profile',
    ranked: strengthRanked.slice(0, TOP), strengthRanked,
    launchRecommendation: strengthRanked.find(r => r.routes.length > 0) || null, excluded };
}

// The canonical model a name stands for: a route spelling of the given client, else any route spelling, else the
// kernel identity table, else a model id of the catalog itself. A name nothing knows is null, never a guess.
function modelOf(catalog, name, client) {
  if (typeof name !== 'string' || !name) return null;
  const rows = adapter.routes(catalog).filter(r => r.model === name && r.modelId);
  const own = rows.find(r => r.client === client) || rows[0];
  if (own) return canonical(own.modelId);
  const id = identity.canonicalModel(name);
  if (id !== 'UNKNOWN') return id;
  const listed = catalog.classes.models.find(m => m.id === name || canonical(m.id) === name);
  return listed ? canonical(listed.id) : null;
}

// Bands use percentiles of the bank's classifier scores, with the classifier median as a floor.
// A stronger band is only a fallback after the target band has no eligible proven route.
function bandSelection(catalog, facts, advice, candidates, observe) {
  const policy = facts.policy.adviceBands;
  const target = policy.tiers[Number(facts.tier.slice(1)) - 1];
  if (!advice.dimension || !catalog.classes?.models) return { candidate: null, band: { target, selected: null }, conditions: [] };
  const profile = advice.profile || [{ id: advice.dimension, weight: 1 }];
  const scores = catalog.classes.models.map(m => strength(m, profile, advice.dimension)?.score).filter(Number.isFinite).sort((a, b) => a - b);
  // A conformity ratio is not a strength. Only after every eligible benchmark
  // band is empty may a proved outcome-only row supply the separate fallback.
  const outcomeFallback = band => {
    const matches = advice.readerOutcomeAllowed === true ? candidates.filter(c => {
      const model = advice.strengthRanked.find(m => m.rank === c.strengthRank);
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
      const model = advice.strengthRanked.find(m => m.rank === c.strengthRank);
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
module.exports = { rank, brief, modelOf, familyOf, listPrice, bandSelection, TOP, WANTED, TIE_MARGIN };
