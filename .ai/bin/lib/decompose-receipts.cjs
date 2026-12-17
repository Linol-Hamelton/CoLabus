'use strict';
// Pure receipt checks. Git, measured usage, reruns and verified handoff bindings are
// supervisor observations, never a document's claims. No launcher or Evidence writer.
const planner = require('./decompose-planner.cjs');
const flow = require('./decompose-flow.cjs');
const schema = require('./decompose-receipt-schema.cjs');
const clone = v => JSON.parse(JSON.stringify(v));
const equal = (a, b) => planner.canonical(a) === planner.canonical(b);
const fail = (code, where, detail) => ({ ok: false, refusals: [{ code, where, detail }] });
const ok = extra => ({ ok: true, refusals: [], ...extra });
const hashOf = flow.hashOf;
function view(record) {
  const v = clone(record), origin = record.control.origin;
  v.ledger = v.ledger.filter(e => !Object.hasOwn(planner.lifecycleEvents, e.type)).map(e => ({ ...e,
    contract: origin && e.contract === origin.contractHash ? record.control.workHash : e.contract }));
  return v;
}
function form(document, kind) {
  if (!document || document.schema !== ({ result: 'child-result/2', acceptance: 'child-acceptance/2', assembly: 'assembly/2' })[kind])
    return fail('SCHEMA', kind, 'an explicit version 2 receipt is required');
  return flow.checkForm({ ...document, schema: flow.SCHEMAS[kind] }, kind);
}
function pins(document, evidence, services) {
  if (planner.shape(evidence, schema.evidence).length || evidence.documentHash !== hashOf(document))
    return fail('ACCEPT_NOT_RERUN', 'evidence', 'closed Evidence pins must name this exact document');
  const session = document.reviewer?.session || document.integrator?.session;
  if (!evidence.receipts.some(r => r.owner === session))
    return fail('ACCEPT_NOT_RERUN', 'evidence', 'receipt owner must include the document reviewer or integrator');
  const seen = new Set();
  for (const receipt of evidence.receipts) {
    if (receipt.journal !== '.ai/worklog/' + receipt.owner + '.md' || receipt.reviewPath.split('/').includes('..') || seen.has(receipt.owner))
      return fail('ACCEPT_NOT_RERUN', 'evidence', 'journal, owner or review path differs');
    seen.add(receipt.owner);
    if (!services || typeof services.verifyEvidence !== 'function' || services.verifyEvidence(document, receipt) !== true)
      return fail('ACCEPT_NOT_RERUN', 'evidence', 'handoff, exact tree, review, capability and lineage must be verified');
  }
  return ok();
}
// Adapt only the schema tag for the unchanged closed-form semantic checker.
// Document hashes always retain the explicit /2 schema.
function checked(record, document, kind, invoke) {
  const shaped = form(document, kind); if (!shaped.ok) return shaped;
  const out = invoke(view(record), { ...document, schema: flow.SCHEMAS[kind] });
  if (!out.ok) return out;
  return ok({ hash: hashOf(document), entry: { ...out.entry, hash: hashOf(document) } });
}
function checkResult(record, child, document, tree) {
  return checked(record, document, 'result', (v, d) => flow.checkResult(v, child, d, tree));
}
function checkAcceptance(record, child, document, proof, services) {
  if (!proof || !proof.run) return fail('ACCEPT_NOT_RERUN', 'acceptance', 'trusted independent rerun observations are required');
  const bound = pins(document, proof.evidence, services); if (!bound.ok) return bound;
  const shaped = form(document, 'acceptance'); if (!shaped.ok) return shaped;
  const v = view(record), last = flow.latestResult(v, child);
  return checked(record, document, 'acceptance', (r, d) => flow.checkAcceptance(r, child, last, d, { run: proof.run }));
}
function checkBudget(record, receipt, measured) {
  if (planner.shape(receipt, schema.budget).length) return fail('DPF_BUDGET_AUTH', 'budget', 'closed budget receipt version 2 is required');
  if (receipt.parent !== record.parent.id || receipt.workHash !== record.control.workHash || receipt.approvalHash !== record.control.approvalHash ||
    receipt.recordHash !== planner.hash(record) || receipt.budgetHash !== planner.hash(planner.budgetOf(record)))
    return fail('DPF_BUDGET_AUTH', 'budget', 'budget receipt belongs to another snapshot or plan');
  if (!measured || !equal(receipt.usage, measured)) return fail('DPF_BUDGET_AUTH', 'budget', 'usage must equal reconciled supervisor measurements');
  const b = planner.budgetOf(record), u = receipt.usage;
  const cap = { plannerStarts: b.plannerStarts, writerAttempts: b.totalWriterAttempts, writerRounds: b.totalWriterRounds,
    readerStarts: b.readerStarts, fixerStarts: b.fixerStarts, tokens: b.totalTokens, minutes: b.totalMinutes,
    peakConcurrency: Math.min(4, b.concurrency) };
  if (Object.entries(cap).some(([k, limit]) => u[k] > limit) || record.children.length < 2 || record.children.length > 8 ||
    b.perChildTokens > 32000 || b.perChildMinutes > 240 || b.concurrency > 4)
    return fail('DPF_BUDGET_AUTH', 'budget', 'owner resource limits exceeded');
  const ids = record.children.map(c => c.id).sort();
  if (!equal(u.children.map(c => c.child).sort(), ids) || u.children.some(c => c.tokens > b.perChildTokens || c.minutes > b.perChildMinutes) ||
    u.children.reduce((n, c) => n + c.tokens, 0) > u.tokens || u.children.reduce((n, c) => n + c.minutes, 0) > u.minutes)
    return fail('DPF_BUDGET_AUTH', 'budget.children', 'every child requires bounded reconciled usage');
  if (u.plannerStarts < 1 || u.writerAttempts < record.parent.counters.attempts || u.writerRounds < record.parent.counters.rounds ||
    u.readerStarts < record.children.length || u.peakConcurrency < 1)
    return fail('DPF_BUDGET_AUTH', 'budget.usage', 'usage cannot omit recorded execution or independent readers');
  return ok({ hash: hashOf(receipt) });
}


// Recheck accepted documents at their original ledger position, not at today's state.
function checkTask(record, facts, artifacts, proofs, budget, measured, services) {
  const valid = planner.validateRuntime(record, facts, artifacts); if (!valid.ok) return valid;
  if (!['planned', 'integrating'].includes(record.parent.state) || record.children.some(c => c.state !== 'accepted'))
    return fail('STATE', 'parent', 'every child must be accepted before assembly');
  const bounded = checkBudget(record, budget, measured); if (!bounded.ok) return bounded;
  const v = view(record), accepted = flow.acceptedOf(v), pinsOut = [];
  for (const child of record.children) {
    const result = accepted.results[child.id], acceptance = accepted.acceptances[child.id];
    if (!result || !acceptance || !proofs?.[result.hash] || !proofs?.[acceptance.hash])
      return fail('ACCEPT_NOT_RERUN', child.id, 'accepted child requires its result and acceptance proof');
    for (const [entry, kind] of [[result, 'result'], [acceptance, 'acceptance']]) {
      const proof = proofs[entry.hash], index = record.ledger.findIndex(e => e.hash === entry.hash);
      if (index < 0 || hashOf(proof.document) !== entry.hash) return fail('RESULT_UNBOUND', child.id, 'document differs from accepted ledger pin');
      const prefix = clone(record); prefix.ledger = prefix.ledger.slice(0, index); prefix.revision = entry.revision;
      const out = kind === 'result' ? checkResult(prefix, child.id, proof.document, proof.tree)
        : checkAcceptance(prefix, child.id, proof.document, proof, services);
      if (!out.ok) return out;
      if (!equal(out.entry, entry)) return fail('RESULT_UNBOUND', child.id, 'checked receipt differs from stored event');
    }
    pinsOut.push({ child: child.id, result: result.hash, acceptance: acceptance.hash, commit: result.commit });
  }
  const receipt = { schema: 'decompose-task-acceptance/2', parent: record.parent.id, workHash: record.control.workHash,
    recordHash: planner.hash(record), approvalHash: record.control.approvalHash, budgetReceipt: bounded.hash, accepted: pinsOut };
  return ok({ value: receipt, hash: hashOf(receipt), results: accepted.results, acceptances: accepted.acceptances });
}
function checkAssembly(record, facts, artifacts, proofs, budget, measured, document, tree, observedChecks, evidence, services) {
  const task = checkTask(record, facts, artifacts, proofs, budget, measured, services); if (!task.ok) return task;
  const bound = pins(document, evidence, services); if (!bound.ok) return bound;
  if (!Array.isArray(observedChecks) || !equal(document.checks, observedChecks))
    return fail('ASSEMBLY_COVERAGE', 'assembly.checks', 'checks must equal observations on the exact candidate');
  const out = checked(record, document, 'assembly', (v, d) => flow.checkAssembly(v, task.results, task.acceptances, d, tree));
  return out.ok ? { ...out, taskAcceptance: task.value } : out;
}
const guarded = fn => (...args) => {
  try { return fn(...args); }
  catch { return fail('SCHEMA', 'receipt', 'receipt or trusted observations cannot be represented'); }
};
module.exports = { schema, hashOf, ...Object.fromEntries(Object.entries({ form, checkResult, checkAcceptance,
  checkBudget, checkTask, checkAssembly }).map(([name, fn]) => [name, guarded(fn)])) };
