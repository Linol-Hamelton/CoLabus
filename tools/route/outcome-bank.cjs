'use strict';
// Projections only. The native append-only attempt ledger owns all persisted data.
const C = require('../../.ai/bin/lib/plan-contract.cjs');
const L = require('./attempt-ledger.cjs');
const confirmed = s => s && (s.confidence === 'confirmed' || s.confidence === 1) &&
  (typeof s.source === 'string' ? s.source.trim().length > 0 : s.source && Object.keys(s.source).length > 0);
const independent = s => confirmed(s) && (typeof s.source === 'string' ? /audit|holdout|independent/.test(s.source) :
  Boolean(s.source.audit || s.source.holdout || s.source.independent));
function settlement(events, attemptId) {
  return events.filter(e => e.schema === 'settle/1' && e.attemptId === attemptId && confirmed(e)).at(-1) || null;
}
function defect(events, attemptId) {
  const s = settlement(events, attemptId);
  return s && s.lateResult !== 'held' ? s : null;
}
function rechecks(events) {
  const invalid = new Set();
  for (const g of events.filter(e => e.schema === 'gate/1')) {
    const s = defect(events, g.attemptId);
    if (s) invalid.add(g.oracleHash);
  }
  return [...new Set(events.filter(e => e.schema === 'gate/1' && e.verdict === 'pass' && invalid.has(e.oracleHash)).map(g => g.attemptId))];
}
function outcomes(events) {
  const quarantine = new Set(rechecks(events));
  return events.filter(e => e.schema === 'attempt/1').flatMap(a => {
    if (!a.actualModel || a.infrastructure?.shadow) return [];
    const d = events.find(e => e.schema === 'decision/1' && e.attemptId === a.attemptId);
    const g = events.filter(e => e.schema === 'gate/1' && e.attemptId === a.attemptId).at(-1);
    if (!d?.input?.card || !g || !['pass','fail'].includes(g.verdict)) return [];
    const s = defect(events, a.attemptId);
    if (quarantine.has(a.attemptId) && !s) return [];
    // Unknown attribution and environment failures never train executor quality.
    if (s && s.cause !== 'executor') return [];
    return [{model:a.actualModel, routeKey:a.actualRouteKey, kind:d.input.card.kind,
      sizeBucket:d.input.card.writeScope.length <= 1 ? 'S' : 'M',
      result:g.verdict === 'pass' && !s ? 'accepted' : 'acceptance-fail', observedEffort:a.observedEffort}];
  });
}
function settle(file, event) {
  C.assertEvent(event);
  if (event.schema !== 'settle/1' || !confirmed(event)) throw Error('settlement-unconfirmed; auditor must supply confirmed evidence and attribution');
  const events = L.read(file);
  if (events.some(e => e.schema === 'settle/1' && C.digest(e) === C.digest(event))) return L.append(file,event);
  if (event.attemptId && !events.some(e => e.schema === 'attempt/1' && e.attemptId === event.attemptId))
    throw Error('settlement-unknown-attempt; auditor must restore the original attempt ledger');
  if (event.parentId && !events.some(e => e.schema === 'parent/1' && (e.parentId === event.parentId || e.planHash === event.parentId)))
    throw Error('settlement-unknown-parent; auditor must retain the parent receipt in the original ledger');
  const prior = events.filter(e => e.schema === 'settle/1' && (event.attemptId ? e.attemptId === event.attemptId : e.parentId === event.parentId)).at(-1);
  if ((event.supersedes || null) !== (prior ? C.digest(prior) : null))
    throw Error('settlement-chain; auditor must supersede the current settlement digest');
  return L.append(file, event);
}
function writeAdmission(events, {routeKey, model, kind='code-fix', effort='unknown'}) {
  const attempts = events.filter(e => e.schema === 'attempt/1' && e.actualRouteKey === routeKey && e.actualModel === model && e.observedEffort === effort);
  const first = new Map();
  for (const a of attempts) {
    const d = events.find(e => e.schema === 'decision/1' && e.attemptId === a.attemptId);
    if (!d?.input?.card || d.input.card.outputKind !== 'patch' || d.input.card.kind !== kind) continue;
    const key = d.workHash + ':' + a.inputHashes?.inputsHash;
    if (!first.has(key)) first.set(key, a);
  }
  const rows = [...first.values()].slice(0,10), quarantined = new Set(rechecks(events));
  const gates = a => events.filter(e => e.schema === 'gate/1' && e.attemptId === a.attemptId).at(-1);
  const pass = rows.filter(a => gates(a)?.verdict === 'pass' && ['O2','O3'].includes(gates(a).oracleObserved) && !quarantined.has(a.attemptId));
  const audited = pass.filter(a => independent(settlement(events,a.attemptId)));
  const falseAccepts = [...first.values()].filter(a => gates(a)?.verdict === 'pass' && independent(settlement(events,a.attemptId)) &&
    settlement(events,a.attemptId).lateResult !== 'held').length;
  return {n:rows.length, passed:pass.length, audited:audited.length, falseAccepts,
    allowed:rows.length === 10 && pass.length >= 5 && audited.length === pass.length && falseAccepts === 0,
    actor:'operator', resumeAction:'complete ten first-pass behavioural trials and independently audit every accepted result for this exact route and model'};
}
function calibrationTable(rows) {
  const buckets = Array.from({length:10}, (_,i) => ({low:i/10, high:(i+1)/10, n:0, predicted:0, observed:0}));
  for (const r of rows) {
    const p = r.forecast.perRoute.find(p => p.routeKey === r.routeKey && p.effort === r.effort)?.pGate;
    if (!Number.isFinite(p) || p < 0 || p > 1 || r.shadow) continue;
    const b = buckets[Math.min(9,Math.floor(p*10))]; b.n++; b.predicted+=p; b.observed+=Number(r.pass);
  }
  return buckets.map(b => ({...b,predicted:b.n ? b.predicted/b.n : null,observed:b.n ? b.observed/b.n : null}));
}
function evaluate(events, holdoutParents) {
  if (!Array.isArray(holdoutParents) || !holdoutParents.length || holdoutParents.some(p => typeof p !== 'string' || !p))
    throw Error('holdout-parents-required; evaluator must freeze a later parent cohort before comparing policy versions');
  const parents = new Map(events.filter(e => e.schema === 'decision/1' && e.input?.card).map(d => [d.nodeId,d.input.card.parent]));
  const held = row => {
    let node = row.decision.nodeId; const seen = new Set();
    while (node) {
      if (holdoutParents.includes(node)) return true;
      if (seen.has(node)) throw Error('parent-cycle; planner must repair the recorded parent graph');
      seen.add(node); node = parents.get(node);
    }
    return false;
  };
  const F = require('./forecast.cjs'), rows = F.observations(events), test = rows.filter(held);
  return {holdoutParents:[...holdoutParents],trainingN:rows.filter(r => !held(r)).length,holdoutN:test.length,
    quality:F.calibration(test),table:calibrationTable(test)};
}
module.exports = {confirmed, independent, settlement, defect, rechecks, outcomes, settle, writeAdmission, calibrationTable, evaluate};
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  try {
    const [command,file] = process.argv.slice(2);
    if (command !== 'calibration' || !file) throw Error('usage; operator must pass calibration LEDGER');
    const F = require('./forecast.cjs'), rows = F.observations(L.read(file));
    console.log(JSON.stringify({quality:F.calibration(rows),table:calibrationTable(rows)},null,2));
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
