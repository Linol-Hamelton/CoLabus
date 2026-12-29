'use strict';
// Successful real work supplies bounded advisory proof, never spawn authority or a renewed owner declaration.
const live = require('../operator-knowledge/launch-evidence.cjs');
const rs = require('../operator-knowledge/route-state.cjs');
const paths = require('../../.ai/bin/repo-paths.cjs');
const path = require('node:path');
const MAX_AGE_MS = require('./policy.json').adviceLaunchMaxAgeMs;
function newest(launches, route, now) {
  // Pending source rows and unproved seat isolation never become usable advice.
  if (route?.client === 'mcode') return null;
  const candidates = launches.map(l => {
    // Only clients whose launcher pins the served backend may use a launcher-model proof.
    // Keep this advisory projection out of certification and spawn-time evidence.
    const tuple = l.start?.tuple;
    const pinned = r => r?.servedModelSource === 'launcher-model' && r.servedModelConfidence === 'derived'
      && ['kimi', 'opencode'].includes(route.client) && tuple?.client === route.client && tuple?.model === route.model;
    let e = live.evidenceOf(l, route, { purpose: 'advice', requireSuccess: true });
    const proof = live.proofOf(l.fin, l.start) || [l.fin, l.start].find(r => r && pinned(r));
    if (e?.ok && ['kimi', 'mimo', 'kilo', 'opencode'].includes(route.client) && !proof) {
      return { ...e, ok: false, servedModel: null, identityProblem: 'SERVED_UNPROVEN', reason: 'LAUNCH_SERVED_UNPROVEN' };
    }
    if (e && !e.unknown && proof && pinned(proof)) {
      const matched = require('../operator-knowledge/launch-identity.cjs').servedMatch(route, proof.servedModel) === true;
      // A seat that did not finish proves nothing by a pin that matches; a pin of another model is its fact of the route all the same.
      e = e.ok ? { ...e, basis: 'launcher-pin', servedModel: matched ? route.model : null, identityProblem: matched ? null : 'SERVED_MODEL_MISMATCH' }
        : matched ? e : { ...e, identityProblem: 'SERVED_MODEL_MISMATCH' };
    }
    return e ? { ...e, proofRecord: l.id || l.start?.launchId || null, wrapperLaunchId: l.start?.wrapperLaunchId || null } : null;
  }).filter(e => e && Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) <= Date.parse(now)
    && Date.parse(now) - Date.parse(e.at) <= MAX_AGE_MS).sort(live.newestFirst);
  // The newest evidence that states a fact of the route: a finished seat, a provider or identity failure (launch-evidence
  // FAILURES, an identity problem) or a non-zero exit without a class. A seat that did not finish for a reason of the work
  // (no verdict, a partial end, a turn limit, a stall: any other failure class) is no proof, so a failed seat never revives
  // a route; it states nothing of the route either, so it does not take the proof of an earlier finished seat away. The one
  // thing such a seat can state is the identity: its evidence keeps the problem of a proven other model (launch-evidence
  // evidenceOf, the launcher pin above), and that is a fact of the route like the identity problem of a finished seat.
  const routeFact = e => !e.unknown && (e.ok || Boolean(e.identityProblem) || live.FAILURES.includes(e.reason) || e.reason === 'LAUNCH_EXIT_NONZERO');
  return candidates.find(routeFact) || null;
}
function recordFor(root, execution) {
  const file = path.join(root, 'docs/ops/route-state.json');
  const seed = rs.loadRecord(file, { schemaFile: path.join(root, 'docs/ops/route-state.schema.json') });
  if (execution) return seed;
  const main = paths.mainRoot(root, {});
  if (path.resolve(main) === path.resolve(root)) return seed;
  // Only field overlays for identical declared route tuples cross a linked worktree boundary.
  const local = rs.localRecordFile(path.join(main, 'docs/ops/route-state.json'));
  if (!require('node:fs').existsSync(local)) return seed;
  return rs.mergeLocal(seed, rs.loadCommittedRecord(local, { schemaFile: path.join(root, 'docs/ops/route-state.schema.json') }));
}
// With economicAdvisory a seat's proof stands without a fresh economic declaration (balance, limit, plan): the
// selection reads those as marks; every other required declaration must still be fresh.
function project(record, launches, now, { economicAdvisory = false } = {}) {
  const near = live.launchesNear(launches, Date.parse(now), MAX_AGE_MS);
  return record.routes.map(route => {
    const e = newest(near, route, now);
    const declared = route.requiredDeclared.filter(k => !(economicAdvisory && rs.ECONOMIC_DECLARED.includes(k))).every(k => {
      const f = route.fields[k];
      return f?.tag === 'declared' && Date.parse(f.declaredAt) <= Date.parse(now) && Date.parse(now) < Date.parse(f.expiresAt);
    });
    return { route, evidence: e, usable: Boolean(declared && e?.ok && e.servedModel && !e.identityProblem && e.proofRecord) };
  });
}
module.exports = { MAX_AGE_MS, newest, recordFor, project };
