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
const PAYMENT = roleRules.PAYMENT_OF;
const PAYMENT_RANK = { free: 0, local: 0, subscription: 1, api: 2, unknown: 3 };
const BAR_RANK = { met: 0, unknown: 1, below: 2 };
const key = r => `${r.client}:${r.model}`;
const priceSum = p => p && p.inputPerM != null && p.outputPerM != null ? Number(p.inputPerM) + Number(p.outputPerM) : null;

// rows: the route rows of the selection (assign candidates and excluded, each with reasons); ctx: { role, kind, tier,
// rules (the role rules document or null for rules OFF), authorFamilies, lineageKnown, alive(client, model), stateOf(client, model)
// -> the live route state or null, outcomes (Map client:model -> { seats, finished }), priceOf(row), launchCheck(row) -> reasons,
// wanted }; for the owner list also list: 'owner', proofUnknown(client, model) -> true when the route's proof is unknown, not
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
  const byKey = new Map();
  for (const row of rows || []) {
    if (!row || typeof row.client !== 'string' || typeof row.model !== 'string') continue;
    const prior = byKey.get(key(row));
    if (!prior || removing(row).length < removing(prior).length) byKey.set(key(row), row);
  }
  // A route the starting rules name with its full identity is never silently dropped: absent from the selection rows it is
  // still judged, with unknown strength, by the one check list of every row (launchReasons).
  for (const e of rules ? roleRules.namedRoutes(rules, role, kind) : []) {
    if (byKey.has(`${e.client}:${e.model}`)) continue;
    byKey.set(`${e.client}:${e.model}`, { client: e.client, model: e.model, effort: null, family: e.family, billing: e.payment || null, score: null,
      origin: 'role-rule', reasons: ['no-route-row', 'score-unknown', 'effort-unknown'] });
  }
  const kept = [], removed = [];
  for (const row of byKey.values()) {
    const family = roleRules.familyOf(row);
    const v = roleRules.verdict(rules, { role, kind }, row);
    const reasons = [...new Set([...(row.reasons || []), ...launchReasons(row, ctx)])];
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
    ctx.observe?.(row, reasons, out);
    if (out.length) { removed.push({ client: row.client, model: row.model, family, named: v.state === 'named', reasons: [...new Set(out)] }); continue; }
    const payment = PAYMENT[row.billing] || (v.entry?.payment) || 'unknown';
    const price = typeof ctx.priceOf === 'function' ? ctx.priceOf(row) : null;
    const outcome = ctx.outcomes?.get(key(row)) || null;
    const score = typeof row.score === 'number' ? row.score : null;
    kept.push({ client: row.client, model: row.model, effort: row.effort || null, family, payment, price: price || null,
      score, outcome, bar: roleRules.judge(bar, outcome, score), ownerRank: v.state === 'named' ? v.rank : null, rule: v.rule || null,
      // A free or Go route the owner named by class (verified: bank) stays marked unmeasured until it has measured outcomes.
      conditions: [...new Set([...reasons.filter(r => CONDITION.has(r) || STRENGTH.has(r)),
        ...(v.entry?.verified === 'bank' && !(outcome?.seats > 0) ? ['unmeasured'] : []),
        // An owner route kept without the kernel proof says so.
        ...(reasons.some(proofOnly) ? ['route-proof-unknown'] : [])])].sort() });
  }
  const measured = rules?.measuredOrder?.enabled === true;
  const share = c => c.outcome && c.outcome.seats ? c.outcome.finished / c.outcome.seats : -1;
  const order = [
    ['bar', (a, b) => BAR_RANK[a.bar.state] - BAR_RANK[b.bar.state]],
    ['payment', (a, b) => PAYMENT_RANK[a.payment] - PAYMENT_RANK[b.payment]],
    ['price', (a, b) => { const x = priceSum(a.price), y = priceSum(b.price); return x === null || y === null ? Number(x === null) - Number(y === null) : x - y; }],
    ['measured', (a, b) => measured ? share(b) - share(a) : 0],
    ['owner-order', (a, b) => (a.ownerRank ?? 99) - (b.ownerRank ?? 99)],
    ['strength', (a, b) => (b.score ?? -1) - (a.score ?? -1)],
    ['name', (a, b) => key(a).localeCompare(key(b), 'en')]];
  kept.sort((a, b) => { for (const [, f] of order) { const d = f(a, b); if (d) return d; } return 0; });
  const wanted = ctx.wanted || WANTED;
  const list = kept.slice(0, wanted).map((c, i, all) => ({ rank: i + 1, ...c,
    below: i === 0 ? 'first' : belowReason(order, all[i - 1], c) }));
  // Beyond the five: the rest of the kept routes are named as removed by the list size.
  for (const c of kept.slice(wanted)) removed.push({ client: c.client, model: c.model, family: c.family, named: c.ownerRank !== null, reasons: ['beyond-five'] });
  return { schema: 'launch-choices/1', role, kind, tier, rules: rules ? 'on' : 'off', measuredOrder: measured, bar: bar ? bar.id : null,
    wanted, choices: list, removed };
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
function removing(row) { return (row.reasons || []).filter(r => !CONDITION.has(r)); }
// A question to the caller: only the boolean true is a yes; a missing or failing answer is a no.
function asked(f, row) { try { return typeof f === 'function' && f(row.client, row.model) === true; } catch { return false; } }
// The advice of a launch from its two lists: it names the first route of the primary list that routePriority names (default
// owner, the owner word), or of the other list when the primary holds no route, so it never names nothing while either list
// has a route. The advice is the kernel list as it was (its fields unchanged, the list that holds the decision and the record)
// with the toggle, the name of the list it took, the route it names (null when both lists are empty) and both lists.
function advise(kernel, owner, priority) {
  const primary = PRIORITIES.includes(priority) ? priority : 'owner';
  const lists = { owner, kernel }, other = primary === 'owner' ? 'kernel' : 'owner';
  const named = lists[primary].choices.length || !lists[other].choices.length ? primary : other;
  return { ...kernel, routePriority: primary, named, advice: lists[named].choices[0] || null, lists };
}
function belowReason(order, above, c) {
  for (const [name, f] of order) if (f(above, c) < 0) {
    if (name === 'bar') return `bar-${c.bar.state}`;
    if (name === 'payment') return `payment-${c.payment}-after-${above.payment}`;
    return name === 'price' ? 'price-higher-or-unknown' : name === 'strength' ? 'strength-lower' : name;
  }
  return 'equal';
}
const fmt = p => p ? `${p.inputPerM}/${p.outputPerM}` : 'unknown';
// The printed lines of the list: one SELECTION choice-rank line per choice, a summary, and the removed routes the owner named
// or the strongest others (at most `limit`), each with what removed it.
function lines(list, limit = 8) {
  if (!list) return [];
  const out = [`SELECTION choices=${list.choices.length} wanted=${list.wanted} role=${list.role} kind=${list.kind} tier=T${list.tier} role-rules=${list.rules} bar=${list.bar || 'none'} measured-order=${list.measuredOrder ? 'on' : 'off'}`];
  for (const c of list.choices) out.push(`SELECTION ${rankLine(c)}`);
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
    const named = owner.removed.filter(r => r.named);
    for (const r of named.slice(0, limit)) out.push(`SELECTION list=owner choice-removed route=${r.client}:${r.model} family=${r.family} reasons=${r.reasons.join(',')}`);
    if (named.length > limit) out.push(`SELECTION list=owner choice-removed more=${named.length - limit}`);
  }
  return out;
}
function rankLine(c) {
  return `choice-rank=${c.rank} route=${c.client}:${c.model}:${c.effort || 'unknown'} family=${c.family} payment=${c.payment} price=${fmt(c.price)}`
    + ` bar=${c.bar.state}:${c.bar.basis} measured=${c.outcome ? `${c.outcome.finished}/${c.outcome.seats}` : 'unknown'} score=${c.score ?? 'unknown'}`
    + ` owner-rule=${c.rule || 'none'} below=${c.below} conditions=${c.conditions.join(',') || 'none'}`;
}
module.exports = { choices, advise, launchReasons, lines, WANTED, NOT_LAUNCHABLE, STRENGTH, CONDITION, PROOF, PRIORITIES, PAYMENT };
