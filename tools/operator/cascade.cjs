'use strict';
// Package advice uses the native card, forecast and router. It grants no launch.
const path = require('node:path');
// Keep host route tooling behind the same runtime boundary as the launch gate.
const HOST_ROUTES_MODULE = path.join(__dirname, '..', 'operator-knowledge', 'host-routes.cjs');
const C = require('../../.ai/bin/lib/plan-contract.cjs');
const R = require('../route/router.cjs');
const L = require('../route/attempt-ledger.cjs');
const runtime = require('../../.ai/bin/lib/decompose-plan-runtime.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const fail = (code, fix) => { throw Object.assign(Error(code), { code, fix }); };
const roleOf = c => ['reviewer','certifier'].includes(c.role) ? 'reader' : 'author';
const repositoryKey = ctx => C.digest(ctx.git(['rev-parse','--path-format=absolute','--git-common-dir']).trim());
function shadow({card, contract, facts, events = [], ladder, budgets = R.DEFAULT_BUDGETS, live, repository, now, qualify, hostRegistry}) {
  C.assertCard(card);
  if (card.base !== contract.sha || card.role !== 'whole' || !Number.isSafeInteger(now) || now < 0 || !repository || typeof qualify !== 'function')
    fail('CASCADE_INPUT', 'operator: seal a whole mt/1 card on the seat SHA and supply the native seat preflight');
  if (hostRegistry) ladder = require(HOST_ROUTES_MODULE).overlay(ladder, hostRegistry);
  R.config(ladder, budgets);
  const states = {}, role = roleOf(contract), lineage = contract.lineage || {};
  const authors = [lineage.author, lineage.operator, ...(lineage.fixers || []), ...(lineage.preReviewers || [])].filter(Boolean)
    .flatMap(token => { const held = identity.lineageHeldModels(token); return held.length ? held : [token]; });
  const variants = new Map();
  for (const route of ladder.routes) {
    // Unknown, stale and non-native declarations never become a launchable recommendation.
    const observed = live?.[route.id];
    let allowed = route.billing === 'subscription' && route.contract?.route && observed?.status === 'ok' &&
      Number.isSafeInteger(observed.observedAt) && observed.observedAt <= now && now - observed.observedAt <= 3600000;
    if (allowed) {
      for (const effort of route.efforts) {
        const family = identity.canonicalFamily(route.model);
        const draft = {...structuredClone(contract), route: {...route.contract.route}, family: family === 'UNKNOWN' ? 'unknown' : family};
        if (effort !== 'unknown') draft.route.effort = effort;
        else delete draft.route.effort;
        try { qualify(draft); variants.set(route.id + '/' + effort, draft); } catch { /* the existing seat gate owns the refusal */ }
      }
    }
    states[route.id] = {status: allowed && route.efforts.some(e => variants.has(route.id + '/' + e)) ? 'ok' : 'disabled'};
  }
  const quota = Object.fromEntries(Object.entries(budgets.windows || {}).map(([group, policy]) =>
    [group, require('../route/drive.cjs').windowState(events, group, policy, now)]));
  const forecast = require('../route/forecast.cjs').forecast(card, facts, {events, subjectKind:'child', routes:ladder.routes, oraclePlanned:'O2'});
  const eligible = {...ladder, routes:ladder.routes.map(r => ({...r, efforts:states[r.id].status === 'ok' ? r.efforts.filter(e => variants.has(r.id + '/' + e)) : r.efforts}))};
  // The advice follows the window rule of the entries that write a decision.
  const recommendation = R.decisionRecord({card, now, ladder:eligible, budgets, live:R.closeWindows(states, ladder, budgets, role, card.risk), role, authors, quota,
    contextTokens:facts.contextTokens || forecast.features.contextTokens, requiredTools:role === 'reader' ? ['read'] : ['write'],
    outcomes:require('../route/outcome-bank.cjs').outcomes(events), evidence:'package-shadow:' + C.digest({repository, contract}).slice(7)});
  // A forecast annotation is advisory. No orphan reservation/attempt or fake gate enters the ledger.
  // Only fully preflighted route/effort variants may be recommended.
  if (recommendation.routeKey && !variants.has(recommendation.routeKey + '/' + recommendation.effort))
    fail('CASCADE_EFFORT', 'operator: declare separate native routes for the supported efforts, then repeat shadow advice');
  forecast.packageSeat = {repository, seat:contract.id, contractHash:C.digest(contract), registryHash:C.digest(ladder), at:now,
    role:contract.role, recommendation};
  return forecast;
}
function recordShadow(ctx, contract, opts, now = Date.now()) {
  if (!opts['cascade-card']) return null;
  try {
  const root = runtime.localRoot(ctx.repo), card = runtime.read(root, opts['cascade-card']);
  C.assertCard(card, {root});
  const task = {schema:'task/1', id:card.id, baseTree:card.base, goal:card.goal, outputKind:card.outputKind,
    declaredPaths:C.writablePaths(card), requirements:card.requirementIds.map(id => ({id, behaviour:card.goal, example:card.acceptance[0].positiveControl})), controls:[card]};
  const ledger = path.resolve(ctx.workspace, opts['cascade-ledger']);
  if (/^[\\/]{2}/.test(ledger) || require('../../.ai/bin/lib/protected-paths.cjs').isProtectedPath(ledger, {mode:'segment'}))
    fail('CASCADE_LEDGER', 'operator: choose a local unprotected shared attempt ledger');
  const forecast = shadow({card, contract, now, repository:repositoryKey(ctx), events:L.read(ledger),
    facts:require('../../.ai/bin/lib/plan-facts.cjs').collectFacts(task, {root}),
    ladder:require(HOST_ROUTES_MODULE).forRoot(runtime.read(root, opts['cascade-ladder']), root), live:runtime.read(root, opts['cascade-live']),
    ...(opts['cascade-budgets'] ? {budgets:runtime.read(root, opts['cascade-budgets'])} : {}),
    qualify:draft => require('./seats.cjs').preflightLaunch(ctx, draft, true)});
  L.append(ledger, forecast);
  return forecast.packageSeat.recommendation;
  } catch (e) {
    if (e.fix) throw e;
    fail('CASCADE_INPUT', 'operator: restore the sealed whole card on the seat SHA, declared native routes, fresh traffic state and a regular local ledger; rerun the same seat contract');
  }
}
function measure({events, seats, repository, now, days = 7}) {
  if (!Number.isSafeInteger(now) || now < 0 || ![1,7,30].includes(days) || !Array.isArray(events) || !Array.isArray(seats))
    fail('CASCADE_WINDOW', 'operator: use a 1, 7 or 30 day window and integer UTC milliseconds');
  events.forEach(C.assertEvent);
  const since = now - days * 86400000;
  let launched = 0, advised = 0, matched = 0, unverified = 0;
  for (const seat of seats) {
    const at = Date.parse(seat.startedAt);
    if (!Number.isFinite(at) || at < since || at > now) continue;
    launched++;
    const advice = events.filter(e => e.schema === 'forecast/1' && e.packageSeat?.repository === repository &&
      e.packageSeat.seat === seat.contract?.id && e.packageSeat.contractHash === C.digest(seat.contract) &&
      Number.isSafeInteger(e.packageSeat.at) && e.packageSeat.at >= 0 && e.packageSeat.at <= at &&
      at - e.packageSeat.at <= 3600000).map(e => e.packageSeat).sort((a,b) => b.at-a.at)[0];
    const decision = advice?.recommendation;
    if (!decision?.routeKey) continue;
    advised++;
    const route = decision.input?.ladder?.routes.find(r => r.id === decision.routeKey)?.contract?.route;
    const actual = seat.contract.route;
    if (seat.served?.match !== true || !['client-banner','client-log','agent-result','launcher-model'].includes(seat.served?.source) ||
      !seat.served?.servedModel) { unverified++; continue; }
    if (identity.canonicalModel(actual.model) !== 'UNKNOWN' && route?.client === actual.client && route?.transport === actual.transport &&
      identity.canonicalModel(decision.requestedModel) === identity.canonicalModel(actual.model) &&
      identity.canonicalModel(seat.served.servedModel) === identity.canonicalModel(actual.model) &&
      decision.effort === (actual.effort || 'unknown')) matched++;
  }
  return {windowDays:days, since, asOf:now, launched, advised, matched, unverified,
    fraction:launched ? matched/launched : null, firstDayAboveZero:days === 1 ? matched > 0 : null,
    proposedSevenDayThreshold:days === 7 ? launched > 0 && matched/launched >= 0.5 : null,
    legacyRetirement:'pending: retain the legacy readers until 30 days of shadow, consumer parity and an independently reviewed rollback rehearsal'};
}
async function main(argv, emit = line => process.stdout.write(line + '\n')) {
  const [action, ...rest] = argv;
  if (action === 'plan') return require('../../.ai/bin/protocol-plan.cjs').main(rest, emit);
  if (action === 'run') return require('../../.ai/bin/lib/decompose-plan-run.cjs').main(['run', ...rest], {out:s => emit(s.trimEnd()), err:s => emit(s.trimEnd())});
  if (action === 'routes') {
    try { return require('../route/routes-table.cjs').main(rest); }
    catch { fail('CASCADE_ROUTES', 'operator: restore the native ledger, route/budget files and local output paths; use routes --ledger FILE --ladder FILE --budgets FILE --now MS --output FILE --json-output FILE'); }
  }
  if (action !== 'measure') fail('CASCADE_USAGE', 'operator: use cascade plan, run, routes or measure; see docs/product/CASCADE.md');
  const opts = {};
  for (let i=0; i<rest.length; i+=2) {
    if (!['--repo','--workspace','--ledger','--days','--now'].includes(rest[i]) || Object.hasOwn(opts,rest[i]) || !rest[i+1])
      fail('CASCADE_USAGE', 'operator: use cascade measure --repo ROOT --workspace ROOT --ledger FILE [--days 1|7|30] [--now MS]');
    opts[rest[i]] = rest[i+1];
  }
  if (!opts['--ledger']) fail('CASCADE_LEDGER', 'operator: supply --ledger FILE naming the shared local attempt ledger');
  try {
  const ctx = require('./state.cjs').createContext({repo:opts['--repo'], workspace:opts['--workspace']});
  const result = measure({events:L.read(path.resolve(ctx.workspace,opts['--ledger'])), seats:Object.values(ctx.load().seats),
    repository:repositoryKey(ctx), now:opts['--now'] === undefined ? Date.now() : Number(opts['--now']), days:opts['--days'] === undefined ? 7 : Number(opts['--days'])});
  emit(JSON.stringify(result)); return 0;
  } catch (e) {
    if (e.fix) throw e;
    fail('CASCADE_INPUT', 'operator: restore the local operator state and complete native ledger; repeat measure from the project root with --days 1, 7 or 30');
  }
}
module.exports = {shadow, recordShadow, measure, main};
