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
    const pinned = r => r?.servedModelSource === 'launcher-model' && r.servedModelConfidence === 'derived'
      && ['kimi', 'opencode'].includes(route.client) && r.tuple?.client === route.client && r.tuple?.model === route.model;
    let e = live.evidenceOf(l, route, { purpose: 'advice', requireSuccess: true });
    const proof = live.proofOf(l.fin, l.start) || [l.fin, l.start].find(r => pinned({ ...r, tuple: l.start?.tuple }));
    if (e?.ok && ['kimi', 'mimo', 'kilo', 'opencode'].includes(route.client) && !proof) {
      return { ...e, ok: false, servedModel: null, identityProblem: 'SERVED_UNPROVEN', reason: 'LAUNCH_SERVED_UNPROVEN' };
    }
    if (e?.ok && proof && pinned({ ...proof, tuple: l.start?.tuple })) {
      const matched = require('../operator-knowledge/launch-identity.cjs').servedMatch(route, proof.servedModel) === true;
      e = { ...e, basis: 'launcher-pin', servedModel: matched ? route.model : null,
        identityProblem: matched ? null : 'SERVED_MODEL_MISMATCH' };
    }
    return e ? { ...e, proofRecord: l.id || l.start?.launchId || null, wrapperLaunchId: l.start?.wrapperLaunchId || null } : null;
  }).filter(e => e && Number.isFinite(Date.parse(e.at)) && Date.parse(e.at) <= Date.parse(now)
    && Date.parse(now) - Date.parse(e.at) <= MAX_AGE_MS).sort(live.newestFirst);
  const known = candidates.find(e => !e.unknown);
  return known || null;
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
  return record.routes.map(route => {
    const e = newest(launches, route, now);
    const declared = route.requiredDeclared.filter(k => !(economicAdvisory && rs.ECONOMIC_DECLARED.includes(k))).every(k => {
      const f = route.fields[k];
      return f?.tag === 'declared' && Date.parse(f.declaredAt) <= Date.parse(now) && Date.parse(now) < Date.parse(f.expiresAt);
    });
    return { route, evidence: e, usable: Boolean(declared && e?.ok && e.servedModel && !e.identityProblem && e.proofRecord) };
  });
}
module.exports = { MAX_AGE_MS, newest, recordFor, project };
