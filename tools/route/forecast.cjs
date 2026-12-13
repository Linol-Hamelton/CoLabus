'use strict';
// Forecasts are native ledger events. A prior is never counted as a new attempt.
const C = require('../../.ai/bin/lib/plan-contract.cjs');
const B = require('./outcome-bank.cjs');
const CLASSES = ['code-fix-S','code-fix-M','code-new','check','docs','review','integrate','plan'];
const bucket = n => n <= 8192 ? 'small' : n <= 32768 ? 'medium' : 'large';
const quantile = (xs, p) => xs.length ? [...xs].sort((a,b) => a-b)[Math.ceil(xs.length*p)-1] : null;
function features(subject, facts, subjectKind = 'root') {
  const paths = subjectKind === 'root' ? facts.declaredPaths : C.writablePaths(subject);
  const selected = facts.candidatePaths.filter(c => paths.includes(c.path));
  const contextTokens = selected.reduce((n,c) => n+c.bytes, 0);
  const kind = subjectKind === 'integration' || subjectKind === 'repair' ? 'integrate' : subject.kind || 'code-fix';
  const cls = kind === 'code-fix' ? paths.length <= 1 ? 'code-fix-S' : 'code-fix-M' : kind === 'test' ? 'check' :
    CLASSES.includes(kind) ? kind : kind === 'scout' || kind === 'classify' ? 'review' : 'code-new';
  return {class:cls, filesEst:paths.length, contextTokens, contextBucket:bucket(contextTokens),
    consumers:facts.consumers.filter(e => paths.includes(e.producer)).length,
    previousFailures:0, unknowns:[...facts.unknowns],
    ...(subjectKind === 'integration' || subjectKind === 'repair' ? {leaves:subject.deps.length,
      edges:facts.dependencies.length, generators:facts.generated.length, diffBytes:null, behaviouralShare:null} : {})};
}
function observations(events) {
  const rows = [], quarantine = new Set(B.rechecks(events));
  for (const [at,a] of events.entries()) {
    if (a.schema !== 'attempt/1') continue;
    if (!a.actualModel) continue;
    if (quarantine.has(a.attemptId) && !B.defect(events,a.attemptId)) continue;
    const d = events.find(e => e.schema === 'decision/1' && e.attemptId === a.attemptId);
    const g = events.filter(e => e.schema === 'gate/1' && e.attemptId === a.attemptId).at(-1);
    const f = events.slice(0,at).filter(e => e.schema === 'forecast/1' && e.subject === d?.nodeId && e.baseTree === g?.base).at(-1);
    if (!d || !g || !f || !['pass','fail'].includes(g.verdict)) continue;
    const settle = B.settlement(events, a.attemptId);
    const labelled = B.independent(settle);
    if (settle && settle.lateResult !== 'held' && settle.cause !== 'executor') continue;
    // Unknown effort contributes to its unknown cell only, never to a requested effort.
    rows.push({class:f.features.class, bucket:f.features.contextBucket, oracle:g.oracleObserved || f.oraclePlanned,
      routeKey:a.actualRouteKey, model:a.actualModel, effort:a.observedEffort || 'unknown',
      pass:g.verdict === 'pass', right:labelled ? settle.lateResult === 'held' : null,
      seconds:a.secondsWork, censored:a.rawOutcome === 'timeout', shadow:Boolean(a.infrastructure?.shadow), forecast:f, decision:d});
  }
  return rows;
}
function calibration(rows) {
  const scored = rows.flatMap(r => {
    if (r.shadow) return [];
    const p = r.forecast.perRoute.find(p => p.routeKey === r.routeKey && p.effort === r.effort)?.pGate;
    return Number.isFinite(p) ? [{...r,p}] : [];
  });
  if (scored.length < 30) return {mode:'class-mean', n:scored.length, brier:null, baseline:null, reason:'fewer-than-30-closed-outcomes'};
  const brier = scored.reduce((n,r) => n+(r.p-Number(r.pass))**2, 0)/scored.length;
  const baseline = scored.reduce((n,r) => {
    // Use only previous frozen forecasts, never future rows or a refitted prediction.
    const prior = scored.slice(0, scored.indexOf(r)).filter(x => x.class === r.class);
    const mean = prior.length ? prior.filter(x => x.pass).length/prior.length : 0.5;
    return n+(mean-Number(r.pass))**2;
  }, 0)/scored.length;
  return {mode:brier < baseline ? 'calibrated' : 'class-mean', n:scored.length, brier, baseline,
    reason:brier < baseline ? 'better-than-prequential-class-mean' : 'predictor-disabled'};
}
function forecast(subject, facts, {routes = require('../../docs/ops/route/ladder.json').routes,
    events = [], subjectKind = 'root', oraclePlanned = 'O0', baseTree = facts.baseTree} = {}) {
  if (baseTree !== facts.baseTree || subjectKind !== 'root' && subject.base !== baseTree)
    throw Error('forecast-base-mismatch; coordinator must collect facts and reseal inputs on the actual wave base');
  if (!['O0','O1','O2'].includes(oraclePlanned)) throw Error('oracle-before-work; check author must establish O2 controls; O3 is observed after work');
  const x = features(subject, facts, subjectKind), rows = observations(events), quality = calibration(rows.filter(r => r.class === x.class));
  x.previousFailures = rows.filter(r => r.decision.nodeId === subject.id && !r.pass).length;
  const perRoute = [];
  for (const route of routes.filter(r => ['local','subscription'].includes(r.billing))) for (const effort of route.efforts) {
    const sameClass = rows.filter(r => r.class === x.class && r.oracle === oraclePlanned);
    const group = sameClass.filter(r => routes.some(p => p.id === r.routeKey && p.billing === route.billing && p.strength === route.strength));
    const prior = route.priors?.[subject.kind] || route.prior || {accepted:0,n:0};
    const mean = group.length ? group.filter(r => r.pass).length/group.length : (prior.accepted+1)/(prior.n+2);
    const cell = sameClass.filter(r => r.routeKey === route.id && r.model === route.model && r.effort === effort && r.bucket === x.contextBucket);
    const accepted = cell.filter(r => r.pass).length, n = cell.length;
    const estimate = quality.mode === 'calibrated' ? (accepted+4*mean)/(n+4) : mean;
    const labels = cell.filter(r => r.right !== null), times = cell.filter(r => !r.censored).map(r => r.seconds);
    const unknownPenalty = Math.min(0.35, x.unknowns.length*0.05), radius = Math.min(0.5, 1/Math.sqrt(n+4)+unknownPenalty);
    perRoute.push({routeKey:route.id, effort, pGate:estimate, pRight:labels.length ? labels.filter(r => r.right).length/labels.length : null,
      n, rightN:labels.length, priorN:prior.n, low:Math.max(0,estimate-radius), high:Math.min(1,estimate+radius),
      wallP50:quantile(times,0.5), wallP90:quantile(times,0.9) ?? route.wallP90,
      censored:cell.filter(r => r.censored).length, contextFits:route.contextTokens >= x.contextTokens});
  }
  const paths = subjectKind === 'root' ? facts.risk.paths : facts.risk.paths.filter(p => C.writablePaths(subject).includes(p.path));
  const risk = subjectKind === 'root' ? facts.risk : {risk:paths.reduce((r,p) => Number(p.risk[1]) > Number(r[1]) ? p.risk : r,'R0'),
    paths,unresolved:paths.filter(p=>p.unresolved)};
  const result = {schema:'forecast/1', subject:subject.id, subjectKind, baseTree, features:x,
    risk:{level:risk.risk, reasons:risk.paths || [], unresolved:risk.unresolved || []}, oraclePlanned, perRoute,
    decision:{mode:'forecast', reason:quality.reason, alternatives:perRoute.map(r => ({routeKey:r.routeKey,effort:r.effort,contextFits:r.contextFits}))},
    predictor:{version:'route-context-shrinkage/1', shrinkage:4, ...quality}};
  return C.assertEvent(result);
}
module.exports = { forecast, features, observations, calibration, bucket, quantile, CLASSES };
