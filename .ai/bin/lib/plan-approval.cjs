'use strict';
const { digest } = require('./plan-io.cjs');
const { validatePlan, validateReady } = require('./plan-graph.cjs');
const risk = require('../../../docs/ops/risk-class.cjs');
const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x === 'object'
  ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
// Only semantic sets are sorted. Argv and arbitrary contract arrays keep order.
const sorted = xs => [...xs].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
function normalized(plan) {
  const { normalizeFile } = require('./plan-graph.cjs');
  const p = structuredClone(plan);
  const files = xs => sorted(xs.map(n => normalizeFile(n) || n));
  for (const k of ['writeScope', 'protected']) if (Array.isArray(p[k])) p[k] = files(p[k]);
  if (Array.isArray(p.requirements)) p.requirements = sorted(p.requirements);
  if (Array.isArray(p.generated)) p.generated = files(p.generated);
  if (Array.isArray(p.nodes)) p.nodes = p.nodes.map(c => ({ ...c,
    writeScope: files(c.writeScope), protected: files(c.protected),
    deps: sorted(c.deps), requirementIds: sorted(c.requirementIds),
  })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return p;
}
const hashPlan = plan => { const p=normalized(plan); delete p.planHash; delete p.approval; return `sha256:${digest(Buffer.from(JSON.stringify(canonical(p))))}`; };
// Execution identity is separate from the approval hash. Budget changes always
// require a fresh approval, but need not invalidate already accepted work.
const { workHash } = require('./plan-contract.cjs');
function approval(plan, { maxTokens, maxCalls, maxMinutes, yes, owner, existing, now = new Date().toISOString(), planFile = 'plan.json', output = 'plan-approval.json', root } = {}) {
  const validation = validatePlan(plan, { root });
  if (!validation.ok) return validation;
  const envelope = require('./plan-contract.cjs').budgetEnvelope(plan.budget);
  const plan_hash = hashPlan(plan);
  const refuse = (field, reason) => ({ ok: false, errors: [{ rule: 'plan_approval', field, reason }] });
  if (plan.nodes.some(c => c.verification_pending)) return { ok: false, errors: [{ rule: 'verification', field: 'nodes.acceptance[0].argv', reason: 'split draft: return to planner for per-part acceptance' }] };
  if (yes !== undefined && yes !== plan_hash) return refuse('plan_hash', `expected ${plan_hash}, got ${yes}`);
  if (yes !== undefined && (typeof owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(owner))) return refuse('owner', 'explicit owner identity required');
  const readiness = validateReady(plan, {root});
  if (!readiness.ok) return readiness;
  if (existing?.schema === 'plan-approval/1' && existing.plan_hash !== plan_hash) return refuse('plan_hash', `approved ${existing.plan_hash} differs from ${plan_hash}; use a new output file`);
  const childTotal = plan.nodes.reduce((s, c) => ({ tokens: s.tokens + (c.budget.tokens ?? 0), calls: s.calls + (c.budget.calls ?? 0), minutes: s.minutes + c.budget.minutes }), { tokens: 0, calls:0, minutes: 0 });
  const total = Object.fromEntries(['tokens','calls','minutes'].map(u => [u,childTotal[u]+(plan.integrationNode.budget[u] || 0)]));
  const positive = n => Number.isSafeInteger(n) && n > 0;
  const fits = positive(maxMinutes) && total.minutes <= envelope.minutes && envelope.minutes <= maxMinutes &&
    (envelope.tokens === undefined || envelope.tokens === 0 || positive(maxTokens) && total.tokens <= envelope.tokens && envelope.tokens <= maxTokens) &&
    (envelope.calls === undefined || envelope.calls === 0 || positive(maxCalls) && total.calls <= envelope.calls && envelope.calls <= maxCalls);
  const over = childTotal.tokens > (plan.budget.children.tokens ?? 0) || childTotal.calls > (plan.budget.children.calls ?? 0) || childTotal.minutes > plan.budget.children.minutes ||
    total.tokens > (envelope.tokens ?? Infinity) || total.calls > (envelope.calls ?? Infinity) || total.minutes > envelope.minutes ||
    (maxTokens !== undefined && (!positive(maxTokens) || envelope.tokens > maxTokens)) ||
    (maxCalls !== undefined && (!positive(maxCalls) || envelope.calls > maxCalls)) ||
    (maxMinutes !== undefined && (!positive(maxMinutes) || envelope.minutes > maxMinutes));
  if (over) return { ok: false, errors: [{ rule: 'budget', field: 'budget', reason: 'total exceeds envelope; return to planner' }] };
  const { normalizeFile } = require('./plan-graph.cjs');
  const policyAutomatic = c => {
    const computed = risk.classifyMicroPaths(require('./plan-contract.cjs').writablePaths(c).map(normalizeFile), { root });
    if (['R0','R1'].includes(c.risk)) return ['R0','R1'].includes(computed.risk);
    return c.risk === 'R2' && computed.unresolved.length > 0 && !computed.approvalRequired && computed.paths.every(p => p.unresolved || ['R0','R1'].includes(p.risk));
  };
  const automatic = [...plan.nodes,plan.integrationNode].every(policyAutomatic) && fits;
  const preview = { schema: 'plan-preview/1', plan_hash, budget: plan.budget, total, envelope: { tokens: maxTokens ?? null, ...(maxCalls === undefined ? {} : {calls:maxCalls}), minutes: maxMinutes ?? null },
    nodes: plan.nodes.map(c => ({ id: c.id, risk: c.risk, writeScope: c.writeScope, budget: c.budget })), levels: validation.levels };
  const ownerCommand = ['node', '.ai/bin/protocol-plan.cjs', 'approve', '--plan', planFile, '--yes', plan_hash, '--owner', 'OWNER', '--output', output];
  if (root) ownerCommand.push('--root', root);
  const lowRisk = [...plan.nodes,plan.integrationNode].every(c => ['R0', 'R1'].includes(c.risk));
  if (lowRisk && !fits) return { ok: false, errors: [{ rule: 'budget', field: 'budget', reason: 'explicit available envelope required for R0-R1; return to planner' }] };
  if (maxTokens !== undefined) ownerCommand.push('--max-tokens', String(maxTokens));
  if (maxCalls !== undefined) ownerCommand.push('--max-calls', String(maxCalls));
  if (maxMinutes !== undefined) ownerCommand.push('--max-minutes', String(maxMinutes));
  if (!automatic && yes === undefined) {
    if (existing?.schema === 'plan-approval/1') return refuse('plan_hash', 'existing approval is preserved; use a new preview output file');
    return { ok: false, approval_required: true, errors: [{ rule: 'plan_approval', field: 'plan_hash', reason: 'owner yes required for risk; see preview and ownerCommand' }], preview, ownerCommand };
  }
  return { ok: true, errors: [], preview, receipt: { schema: 'plan-approval/1', plan_hash, mode: yes !== undefined ? 'owner' : 'automatic',
    approved_by: yes !== undefined ? owner : [...plan.nodes,plan.integrationNode].some(c=>c.risk==='R2') ? 'policy:risk-unresolved-within-budget' : 'policy:R0-R1-within-budget', approved_at: now,
    envelope: preview.envelope, total } };
}
// Reconcile accepted work by material meaning and actual dependency inputs, not planHash.
function retainedReceipts(previous, next, receipts) {
  const C = require('./plan-contract.cjs'), old = new Map(previous.nodes.map(c => [c.id,c]));
  const changed = new Set(next.nodes.filter(c => !old.has(c.id) || C.workHash(old.get(c.id)) !== C.workHash(c) || C.inputsHash(old.get(c.id)) !== C.inputsHash(c)).map(c => c.id));
  let grew;
  do {
    grew = false;
    for (const c of next.nodes) if (!changed.has(c.id) && c.deps.some(id => changed.has(id))) { changed.add(c.id); grew = true; }
  } while (grew);
  const retained = receipts.filter(r => {
    const c = next.nodes.find(c => c.id === r.card);
    return c && !changed.has(c.id) && r.verdict === 'pass' && r.workHash === C.workHash(c) && r.inputsHash === C.inputsHash(c);
  });
  return {retained, invalidated:receipts.filter(r => !retained.includes(r)), changed:[...changed].sort()};
}
module.exports = { canonical, hashPlan, workHash, approval, retainedReceipts };
