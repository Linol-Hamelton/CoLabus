'use strict';
// ONE list of up to five executors for a launch (an owner rule of the assignment layer): the strength order of the
// selection filtered by the live route state, the owner rules, the starting role rules (tools/assign/role-rules.json) and
// the independence rule. Every choice is launchable that day, allowed for the role and independent where independence is
// required; a good-enough cheaper choice comes before an expensive one; each choice names its route, payment kind, price and
// the reason it stands below the one above. A route that does not make the list is named with what removed it.
// The list is advice: nothing here launches or assigns.
// Two lists, ordered by routePriority: the kernel list (the list above, unchanged) and the owner list (ctx.list 'owner':
// the pool the owner declared, judged by every rule of the kernel list except the kernel proof rule). routePriority of the role
// rules names the primary list; the advice names the first route of the primary list, or of the other one when the primary
// holds no route (advise).
const roleRules = require('./role-rules.cjs');
const { servedMismatch } = require('./selection-adapter.cjs');
const { ModelMap } = require('./bank-snapshot.cjs');
const ownRating = require('./own-rating.cjs');
const ADVISORY = require('./route-order.cjs').ADVISORY;
const WANTED = 5;
// Not launchable that day: the live route state or a cap says so.
const NOT_LAUNCHABLE = new Set(['route-unavailable', 'route-proof-unknown', 'route-availability-unknown', 'route-served-mismatch',
  'route-no-balance', 'route-budget-insufficient', 'route-cap-reached', 'total-seat-cap-reached', 'owner-client-withdrawn', 'route-identity-unknown',
  'route-launch-check-unknown']);
// Strength floors and missing strength data: an owner statement of eligibility for the role (a starting rule that names the
// route) outranks them; the route keeps the fact as a printed condition.
const STRENGTH = new Set(['below-classifier-median', 'outside-classifier-top-5', 'no-model-at-classifier-median', 'score-unknown',
  'thin-evidence', 'effort-unknown', 'top-model-policy', 'alias-unknown', 'no-route-row']);
// Facts that never remove a route (economics left the conditions by an owner rule of the assignment layer).
const CONDITION = new Set([...ADVISORY, 'route-balance-unknown', 'route-price-unknown', 'task-tokens-unknown']);
// The kernel proof rule: no fresh proof of the route by the kernel (a finished seat or a served probe). The owner list does not
// apply it; route-unavailable is the proof rule only where the caller says the route's proof is unknown, not failed
// (ctx.proofUnknown), so a measured failure, a missing client or any other reason still removes an owner route.
const PROOF = new Set(['route-proof-unknown', 'route-availability-unknown']);
const PRIORITIES = ['owner', 'kernel'];
// The provisional place of a model without a benchmark score (ctx.placeOf, given by tools/assign/model-advice.cjs): the scored model
// it is derived from. The place answers the reasons of the missing score and nothing else; it is never a score. What it allows is
// its state, and the counted outcomes of the route decide it once the bar of the task class has enough of them:
//   untested               outside the ranked list, never the advice
//   results-required       the highest risk class or a certifier without enough own results: the place gives nothing
//   tier-above-basis       the basis is not advised for this task class: the place gives nothing
//   results-below-bar      enough results, under the bar: below its basis, in the ordinary order, never the advice
//   basis-measured-higher  results at the bar, the counted share of the basis is higher: right after its basis
//   results-above-basis    results at the bar and not under the counted share of the basis: above its basis
// The list keeps every choice it had: a provisional model takes a free room, gives its room only to its own basis, and without a
// room one of them is shown beside the list (list.beside), outside the five.
const ANSWERED = new Set(['strength:score-unknown', 'strength:outside-classifier-top-5']);
const PROVEN = new Set(['results-above-basis', 'basis-measured-higher']);
// The simple and middle tasks, where one untested model is named as the option to try: the tiers under the hard author class of the
// bars, which are the median band of the advice.
const TRY_TIER = 6;
const PAYMENT = roleRules.PAYMENT_OF;
const PAYMENT_RANK = { free: 0, local: 0, subscription: 1, api: 2, unknown: 3 };
const BAR_RANK = { met: 0, unknown: 1, below: 2 };
const key = r => `${r.client}:${r.model}`;
// A choice the owner list keeps without the kernel proof stands after every choice that has one (behind: a after b).
const unproved = c => c.conditions?.includes('route-proof-unknown') === true;
const behind = (a, b) => unproved(a) && !unproved(b);
const priceSum = p => p && p.inputPerM != null && p.outputPerM != null ? Number(p.inputPerM) + Number(p.outputPerM) : null;

// rows: the route rows of the selection (assign candidates and excluded, each with reasons); ctx: { role, kind, tier,
// rules (the role rules document or null for rules OFF), authorFamilies, lineageKnown, alive(client, model), stateOf(client, model)
// -> the live route state or null, outcomes (Map client:model -> { seats, finished }), priceOf(row), launchCheck(row) -> reasons,
// wanted, riskClass, placeOf(row) -> the provisional place of a model without a score (see above) }; for the owner list also list: 'owner', proofUnknown(client, model) -> true when the route's proof is unknown, not
// failed, and ownerDeclared(client, model) -> true when a plan or limit of the route is declared by an owner act.
function choices(rows, ctx) {
  const rules = ctx.rules || null;
  const role = ctx.role, kind = ctx.kind || 'work';
  const owner = ctx.list === 'owner';
  const tier = Number.isInteger(ctx.tier) ? ctx.tier : 9;
  const bar = roleRules.barFor(rules, role, tier);
  const authors = new Set(ctx.authorFamilies || []);
  const reader = ['certifier', 'reviewer'].includes(role);
  // One row per client:model: the row with the fewest removing reasons (the selection's order breaks ties).
  const byKey = new ModelMap(), outcomes = ModelMap.ofRoutes(ctx.outcomes || []);
  for (const row of rows || []) {
    if (!row || typeof row.client !== 'string' || typeof row.model !== 'string') continue;
    const prior = byKey.get(row.model, row.client);
    if (!prior || removing(row).length < removing(prior).length) byKey.set(row.model, row, row.client);
  }
  // A route the starting rules name with its full identity is never silently dropped: absent from the selection rows it is
  // still judged, with unknown strength, by the one check list of every row (launchReasons).
  for (const e of rules ? roleRules.namedRoutes(rules, role, kind) : []) {
    if (byKey.has(e.model, e.client)) continue;
    byKey.set(e.model, { client: e.client, model: e.model, effort: null, family: e.family, billing: e.payment || null, score: null,
      origin: 'role-rule', reasons: ['no-route-row', 'score-unknown', 'effort-unknown'] }, e.client);
  }
  const kept = [], removed = [], offered = [], facts = new Map(), fates = [];
  for (const row of byKey.values()) {
    const family = roleRules.familyOf(row);
    const v = roleRules.verdict(rules, { role, kind }, row);
    const reasons = [...new Set([...refusals(row), ...(row.reasons || []), ...launchReasons(row, ctx)])];
    const proofOnly = r => owner && (PROOF.has(r) || r === 'route-unavailable' && asked(ctx.proofUnknown, row));
    const out = [];
    if (v.state === 'off') out.push(`role-rule-off:${v.rule}`);
    if (v.state === 'not-named') out.push(`role-rule-not-named:${v.rule}`);
    // The owner pool: a route the starting rules name for the role, or, where no starting rule names routes for the role,
    // a route whose plan or limit an owner act declares.
    if (owner && v.state === 'free' && !asked(ctx.ownerDeclared, row)) out.push('owner-pool-not-declared');
    const launch = reasons.filter(r => NOT_LAUNCHABLE.has(r) && !proofOnly(r));
    if (launch.length) out.push(...launch.map(r => `not-launchable:${r}`));
    if (reader && authors.has(family) || reasons.includes('independence') || reasons.includes('independence-malformed')) out.push('independence');
    // A reader of a package whose author families cannot be proved: the independence check cannot run, so it removes the route.
    // Only the boolean true proves the lineage (as launch-intake and local-gate read it); any other value is unknown.
    if (reader && ctx.lineageKnown !== true) out.push('certifier-lineage-unknown');
    const strength = reasons.filter(r => STRENGTH.has(r));
    if (strength.length && v.state !== 'named') out.push(...strength.map(r => `strength:${r}`));
    const other = reasons.filter(r => !NOT_LAUNCHABLE.has(r) && !STRENGTH.has(r) && !CONDITION.has(r) && !['independence', 'independence-malformed'].includes(r));
    out.push(...other.map(r => `not-allowed:${r}`));
    const place = typeof row.score === 'number' || typeof ctx.placeOf !== 'function' ? undefined : ctx.placeOf(row);
    // Only the missing score keeps the route out: its place is judged beside the other choices (arrange).
    const offer = Boolean(place?.basis) && out.length > 0 && out.every(r => ANSWERED.has(r));
    const refusal = { client: row.client, model: row.model, family, named: v.state === 'named', reasons: [...new Set(out)] };
    fates.push({ modelId: row.modelId, out });
    if (!offer) ctx.observe?.(row, reasons, out);
    if (out.length) { removed.push(refusal); if (!offer) continue; }
    const payment = PAYMENT[row.billing] || (v.entry?.payment) || 'unknown';
    const price = typeof ctx.priceOf === 'function' ? ctx.priceOf(row) : null;
    // The public list price of the model, where its route has no price of its own: printed with its source, never a key of the order.
    const listed = price ? null : ctx.placeOf?.listPriceOf?.(row) || null;
    const outcome = outcomes.get(row.model, row.client) || null;
    const score = typeof row.score === 'number' ? row.score : null;
    const judged = roleRules.judge(bar, outcome, score);
    // The score of a sufficient own result is the mean of the own table; any other score is a public figure.
    if (judged.basis === 'benchmark' && ownRating.group(row.scoreBasis) === 0) judged.basis = ownRating.STATE;
    const choice = { client: row.client, model: row.model, effort: row.effort || null, family, payment, price: price || null,
      ...(listed ? { listPrice: { inputPerM: listed.inputPerM, outputPerM: listed.outputPerM, source: listed.basis.platform } } : {}),
      score, outcome, bar: judged, ownerRank: v.state === 'named' ? v.rank : null, rule: v.rule || null,
      // A free or Go route the owner named by class (verified: bank) stays marked unmeasured until it has measured outcomes.
      conditions: [...new Set([...reasons.filter(r => CONDITION.has(r) || STRENGTH.has(r)),
        ...(v.entry?.verified === 'bank' && !(outcome?.seats > 0) ? ['unmeasured'] : []),
        // An owner route kept without the kernel proof says so.
        ...(reasons.some(proofOnly) ? ['route-proof-unknown'] : [])])].sort(),
      ...(place ? { provisional: { basis: place.basis, state: null, measured: outcome ? `${outcome.finished}/${outcome.seats}` : '0/0' } } : {}) };
    facts.set(choice, { row, reasons, out, place, refusal });
    (offer ? offered : kept).push(choice);
  }
  const measured = rules?.measuredOrder?.enabled === true;
  const share = c => c.outcome && c.outcome.seats ? c.outcome.finished / c.outcome.seats : -1;
  const positions = new Map();
  const order = [
    ['route-proof-unknown', (a, b) => Number(unproved(a)) - Number(unproved(b))],
    ['provisional-place', (a, b) => positions.size ? positions.get(a) - positions.get(b) : 0],
    ['bar', (a, b) => BAR_RANK[a.bar.state] - BAR_RANK[b.bar.state]],
    ['payment', (a, b) => PAYMENT_RANK[a.payment] - PAYMENT_RANK[b.payment]],
    ['price', (a, b) => { const x = priceSum(a.price), y = priceSum(b.price); return x === null || y === null ? Number(x === null) - Number(y === null) : x - y; }],
    ['measured', (a, b) => measured ? share(b) - share(a) : 0],
    ['owner-order', (a, b) => (a.ownerRank ?? 99) - (b.ownerRank ?? 99)],
    ['strength', (a, b) => (b.score ?? -1) - (a.score ?? -1)],
    ['name', (a, b) => key(a).localeCompare(key(b), 'en')]];
  const compare = (a, b) => { for (const [, f] of order) { const d = f(a, b); if (d) return d; } return 0; };
  kept.sort(compare);
  const wanted = ctx.wanted || WANTED;
  const placed = arrange(kept, offered, { compare, positions, wanted, bar, role, tier, riskClass: ctx.riskClass, facts, fates });
  for (const [c, why] of placed.answers) {
    const { row, reasons, out, refusal } = facts.get(c);
    if (why === null) removed.splice(removed.indexOf(refusal), 1); else refusal.reasons.push(`provisional:${why}`);
    ctx.observe?.(row, reasons, why === null ? [] : out);
  }
  const list = placed.list.map((c, i, all) => ({ rank: i + 1, ...c,
    below: i === 0 ? 'first' : placeReason(c, all, placed.anchors) || belowMeasured(order, all.slice(0, i), c) }));
  const beside = placed.beside.map(c => ({ ...c, place: placeBeside(c, placed.list, placed.anchors), below: placeReason(c, placed.list, placed.anchors) }));
  // Beyond the five: the rest of the kept routes are named as removed by the list size.
  for (const c of placed.rest) removed.push({ client: c.client, model: c.model, family: c.family, named: c.ownerRank !== null, reasons: ['beyond-five'] });
  return { schema: 'launch-choices/1', role, kind, tier, rules: rules ? 'on' : 'off', measuredOrder: measured, bar: bar ? bar.id : null,
    wanted, choices: list, ...(beside.length ? { beside } : {}), removed };
}
// The places of the provisional choices. kept is in the ordinary order; offered are the routes only the missing score keeps out.
// Returns the list, the choices shown beside it, the kept rest, the basis row of each provisional choice and the answer to each
// offered route: null when it entered the order, else the reason its place does not admit it.
function arrange(kept, offered, { compare, positions, wanted, bar, role, tier, riskClass, facts, fates }) {
  const placeOf = c => facts.get(c).place, modelOf = c => facts.get(c).row.modelId;
  const isPlaced = c => Boolean(placeOf(c)?.basis), stateOf = c => c.provisional?.state, proven = c => PROVEN.has(stateOf(c));
  const base = kept.filter(c => !isPlaced(c)), had = kept.slice(0, wanted), anchors = new Map(), answers = [], entered = [];
  // Only a stated lower risk class lifts the limit of the highest one: an unknown class is read as the highest.
  const needsResults = role === 'certifier' || riskClass !== 'B';
  for (const c of [...kept.filter(isPlaced), ...offered]) {
    // The basis row a place stands by: the route of the same client, else the lowest one; the lowest of a price class.
    const place = placeOf(c), rows = base.filter(b => place.models.includes(modelOf(b)));
    const anchor = (place.basis === 'price-class' ? null : rows.find(b => b.client === c.client)) || rows.at(-1) || null;
    // A choice with a proof never waits behind a basis without one.
    if (anchor && !behind(anchor, c)) anchors.set(c, anchor);
    c.provisional.state = placeState(c, place.advised, anchor, bar, needsResults);
    c.conditions = [...c.conditions, 'provisional', ...(stateOf(c) === 'untested' ? [] : [`provisional-${stateOf(c)}`])].sort();
  }
  // A place by the line of the model goes before a place by its price class.
  const byBasis = (a, b) => Number(placeOf(a).basis === 'price-class') - Number(placeOf(b).basis === 'price-class');
  const refusalOf = c => {
    if (proven(c)) return null;
    if (stateOf(c) !== 'untested' && (needsResults || stateOf(c) !== 'results-below-bar')) return stateOf(c);
    // The basis itself is left out of this list by more than the launch state of its routes.
    const rows = fates.filter(f => placeOf(c).models.includes(f.modelId));
    if (!anchors.has(c) && rows.length && !rows.some(f => f.out.every(r => r.startsWith('not-launchable:')))) return 'basis-not-advised';
    if (!base.length) return 'no-other-choice';
    return stateOf(c) === 'untested' && [...had, ...entered].some(o => stateOf(o) === 'untested') ? 'one-untested-model' : null;
  };
  for (const c of offered.sort((a, b) => byBasis(a, b) || compare(a, b))) {
    const why = refusalOf(c);
    if (why === null) entered.push(c);
    answers.push([c, why]);
  }
  // Determine each place before ranking. Even positions are scored routes, the
  // odd positions are the gaps between them. Proof always precedes position.
  const untested = c => stateOf(c) === 'untested', simple = tier <= TRY_TIER;
  const pool = [...kept, ...entered], ranked = pool.filter(c => !untested(c));
  const trials = pool.filter(untested).sort((a, b) => byBasis(a, b) || compare(a, b));
  const places = ranked.map(c => {
    if (!isPlaced(c)) return base.indexOf(c) * 2;
    const next = base.findIndex(b => compare(c, b) < 0);
    const natural = (next < 0 ? base.length : next) * 2 - 1;
    const anchor = anchors.get(c);
    if (!anchor) return natural;
    const at = base.indexOf(anchor) * 2;
    const costlier = PAYMENT_RANK[c.payment] > PAYMENT_RANK[anchor.payment];
    if (stateOf(c) === 'results-above-basis') return costlier ? natural : Math.min(natural, at - 1);
    if (stateOf(c) === 'basis-measured-higher' && !costlier) return at + 1;
    return Math.max(natural, at + 1);
  });
  ranked.forEach((c, i) => positions.set(c, places[i]));
  const order = ranked.sort(compare);
  // Membership may reserve a room for the basis, but never changes rank.
  const inside = new Set(had.filter(c => !untested(c))), beside = [];
  for (const c of had.filter(isPlaced)) {
    if (stateOf(c) === 'results-above-basis' || !anchors.has(c) || inside.has(anchors.get(c))) continue;
    inside.delete(c); inside.add(anchors.get(c));
    if (!untested(c)) beside.push(c);
  }
  for (const c of order) if (inside.size < wanted) inside.add(c);
  const list = order.filter(c => inside.has(c));
  const more = order.find(c => proven(c) && !inside.has(c) && !list.some(l => modelOf(l) === modelOf(c)));
  if (!beside.length && more) beside.push(more);
  const option = trials[0];
  if (option && (simple || list.length < wanted || had.includes(option))) {
    if (simple) option.conditions = [...option.conditions, 'try-option'].sort();
    beside.push(option);
  }
  return { list, beside, rest: pool.filter(c => !inside.has(c) && (!beside.includes(c) || list.length >= wanted)), anchors, answers };
}
// The state of a place: what the tier, the class of the task and the counted outcomes of the route allow it now.
function placeState(c, advised, anchor, bar, needsResults) {
  if (!advised) return 'tier-above-basis';
  if (c.bar.basis !== 'measured') return needsResults ? 'results-required' : 'untested';
  if (c.bar.state !== 'met') return 'results-below-bar';
  const share = o => o.finished / o.seats;
  const basisMeasured = anchor !== null && roleRules.judge(bar, anchor.outcome, null).basis === 'measured';
  return basisMeasured && share(anchor.outcome) > share(c.outcome) ? 'basis-measured-higher' : 'results-above-basis';
}
// Why a provisional choice stands where it stands; null for any other choice.
function placeReason(c, list, anchors) {
  const state = c.provisional?.state;
  if (!state) return null;
  return state !== 'untested' ? `provisional-${state}` : list.includes(anchors.get(c)) ? 'provisional-after-basis' : 'provisional-basis-not-listed';
}
// The line of any other choice names the choice it stood below before a provisional one came between them.
function belowMeasured(order, above, c) {
  const near = above.filter(o => !o.provisional?.state).at(-1);
  return near ? belowReason(order, near, c) : 'provisional-results-above';
}
function placeBeside(c, list, anchors) {
  if (c.provisional.state === 'untested') return 'after:' + list.length;
  const rank = list.indexOf(anchors.get(c)) + 1;
  return rank && c.provisional.state === 'results-above-basis' && !behind(c, anchors.get(c)) ? `before:${rank}` : `after:${rank || list.length}`;
}
// The check list of a choice: ONE function every row passes, whatever made it
// (a selection row, a row from a role rule, any later source), so no source skips a check. The route is alive by its live proof;
// its live state names no served model other than the route's (the one served-model contract, adapter.servedMismatch); and
// ctx.launchCheck answers the checks of a launch now (caps, balance, owner rules, quota). A check that cannot run is a named
// reason that removes the route, never a pass.
function launchReasons(row, ctx) {
  const out = [];
  let alive = false, state, launch = null;
  try { alive = typeof ctx.alive === 'function' && ctx.alive(row.client, row.model) === true; } catch { alive = false; }
  if (!alive) out.push('route-proof-unknown');
  try { state = typeof ctx.stateOf === 'function' ? ctx.stateOf(row.client, row.model) : undefined; } catch { state = undefined; }
  if (state === undefined) out.push('route-launch-check-unknown');
  else if (state !== null && servedMismatch(row.model, state)) out.push('route-served-mismatch');
  try { launch = typeof ctx.launchCheck === 'function' ? ctx.launchCheck(row) : null; } catch { launch = null; }
  out.push(...(Array.isArray(launch) && launch.every(r => typeof r === 'string') ? launch : ['route-launch-check-unknown']));
  return out;
}
function removing(row) { return [...refusals(row), ...(row.reasons || [])].filter(r => !CONDITION.has(r)); }
// A row taken from the selection itself holds its refusals (a model gone from the list of its client, an owner exclusion) apart
// from its reasons; a row of an assignment holds them among the reasons. The list reads both.
function refusals(row) { return Array.isArray(row.excluded) ? row.excluded : []; }
// A question to the caller: only the boolean true is a yes; a missing or failing answer is a no.
function asked(f, row) { try { return typeof f === 'function' && f(row.client, row.model) === true; } catch { return false; } }
// The advice of a launch from its two lists: it names the first route of the primary list that routePriority names (default
// owner, the owner word), or of the other list when the primary holds no route, so it never names nothing while either list
// has a route it may choose. A route with the kernel proof is named before a route without one: a primary list whose first
// route has no proof gives the place to the other list when that one has. The advice is the kernel list as it was (its fields unchanged, the list that holds the decision and the record)
// with the toggle, the name of the list it took, the route it names (null when neither list has one to choose) and both lists.
function advise(kernel, owner, priority) {
  const primary = PRIORITIES.includes(priority) ? priority : 'owner';
  const both = { owner, kernel }, other = primary === 'owner' ? 'kernel' : 'owner';
  // A provisional model that its counted results do not carry is shown and never chosen by itself.
  const chosen = list => ({ choices: list.choices.filter(c => !c.provisional?.state || PROVEN.has(c.provisional.state)) });
  const lists = { owner: chosen(owner), kernel: chosen(kernel) };
  const first = name => lists[name].choices[0];
  const named = first(other) && (!first(primary) || behind(first(primary), first(other))) ? other : primary;
  return { ...kernel, routePriority: primary, named, advice: lists[named].choices[0] || null, lists: both };
}
function belowReason(order, above, c) {
  for (const [name, f] of order) if (name !== 'provisional-place' && f(above, c) < 0) {
    if (name === 'bar') return `bar-${c.bar.state}`;
    if (name === 'payment') return `payment-${c.payment}-after-${above.payment}`;
    return name === 'price' ? 'price-higher-or-unknown' : name === 'strength' ? 'strength-lower' : name;
  }
  return 'equal';
}
const fmt = (p, listed) => p ? `${p.inputPerM}/${p.outputPerM}` : listed ? `list:${listed.inputPerM}/${listed.outputPerM}@${listed.source}` : 'unknown';
// The printed lines of the list: one SELECTION choice-rank line per choice, a summary, and the removed routes the owner named
// or the strongest others (at most `limit`), each with what removed it.
function lines(list, limit = 8) {
  if (!list) return [];
  const out = [`SELECTION choices=${list.choices.length} wanted=${list.wanted} role=${list.role} kind=${list.kind} tier=T${list.tier} role-rules=${list.rules} bar=${list.bar || 'none'} measured-order=${list.measuredOrder ? 'on' : 'off'}`];
  for (const c of list.choices) out.push(`SELECTION ${rankLine(c)}`);
  for (const c of list.beside || []) out.push(`SELECTION ${besideLine(c)}`);
  const shown = [...list.removed.filter(r => r.named), ...list.removed.filter(r => !r.named)].slice(0, limit);
  for (const r of shown) out.push(`SELECTION choice-removed route=${r.client}:${r.model} family=${r.family} owner-named=${r.named} reasons=${r.reasons.join(',')}`);
  if (list.removed.length > shown.length) out.push(`SELECTION choice-removed more=${list.removed.length - shown.length}`);
  // An advice of two lists (the lines above are the kernel list): the toggle, the list and the route the advice names, and the
  // owner list with the routes the owner named that it removed.
  if (list.lists) {
    const a = list.advice, owner = list.lists.owner;
    out.push(`SELECTION choice-lists route-priority=${list.routePriority} named=${list.named} advice=${a ? `${a.client}:${a.model}:${a.effort || 'unknown'}` : 'none'}`
      + ` owner=${owner.choices.length} kernel=${list.lists.kernel.choices.length}`);
    for (const c of owner.choices) out.push(`SELECTION list=owner ${rankLine(c)}`);
    for (const c of owner.beside || []) out.push(`SELECTION list=owner ${besideLine(c)}`);
    const named = owner.removed.filter(r => r.named);
    for (const r of named.slice(0, limit)) out.push(`SELECTION list=owner choice-removed route=${r.client}:${r.model} family=${r.family} reasons=${r.reasons.join(',')}`);
    if (named.length > limit) out.push(`SELECTION list=owner choice-removed more=${named.length - limit}`);
  }
  return out;
}
// The line of a model without a score ends with its provisional place; the line of a model with one has no such field.
const provisionalField = p => p ? ` provisional basis=${p.basis || 'none'} measured=${p.measured}` : '';
function rankLine(c) { return `choice-rank=${c.rank} ${routeLine(c)}`; }
// A provisional model without a room in the list, by the rank of its basis there.
function besideLine(c) { return `${c.provisional.state === 'untested' ? 'choice-untested' : 'choice-try'} place=${c.place} ${routeLine(c)}`; }
function routeLine(c) {
  return `route=${c.client}:${c.model}:${c.effort || 'unknown'} family=${c.family} payment=${c.payment} price=${fmt(c.price, c.listPrice)}`
    + ` bar=${c.bar.state}:${c.bar.basis} measured=${c.outcome ? `${c.outcome.finished}/${c.outcome.seats}` : 'unknown'} score=${c.score ?? 'unknown'}`
    + ` owner-rule=${c.rule || 'none'} below=${c.below} conditions=${c.conditions.join(',') || 'none'}${provisionalField(c.provisional)}`;
}
module.exports = { choices, advise, launchReasons, lines, WANTED, NOT_LAUNCHABLE, STRENGTH, CONDITION, PROOF, PRIORITIES, PAYMENT };
