'use strict';
// Projections only. The native append-only attempt ledger owns all persisted data.
const C = require('../../.ai/bin/lib/plan-contract.cjs');
const L = require('./attempt-ledger.cjs');
const { modelFamily } = require('../../.ai/bin/lib/lineage-family.cjs');
const DAY = 86400000;
// The delayed audit of an accepted pilot parent, in days after the acceptance, both ends included.
const AUDIT_DAYS = Object.freeze({min:1, max:7});
const hash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const revision = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const pilotMarked = decision => ['pilotPlanHash','pilotAdmissionHash','pilotAuthorFamily'].some(
  key=>Object.hasOwn(decision?.input?.authorization ?? {},key));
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
// Resolve legacy bare keys against the receipts that existed when the row was appended.
function parentTargets(events) {
  const parentsByPlan = new Map(), uniquePlanByParent = new Map(), rows = new Map();
  function resolve(id) {
    if (typeof id !== 'string') return null;
    if (id.startsWith('sha256:')) {
      const parentId = parentsByPlan.get(id);
      return parentId ? {parentId,planHash:id} : null;
    }
    const planHash = uniquePlanByParent.get(id);
    return planHash === null ? null : {parentId:id,planHash};
  }
  for (const e of events) {
    if (e.schema === 'parent/1' && !parentsByPlan.has(e.planHash)) {
      parentsByPlan.set(e.planHash,e.parentId);
      uniquePlanByParent.set(e.parentId,uniquePlanByParent.has(e.parentId) ? null : e.planHash);
    } else if (e.schema === 'settle/1' && e.parentId) {
      rows.set(e,resolve(e.parentId));
    }
  }
  return {resolve,rows};
}
function parentSettlements(targets, qualifies) {
  const latest = new Map();
  for (const [event,target] of targets.rows) {
    if (!target || !qualifies(event)) continue;
    // Cascade also accepts historical task-level settlements from ledgers with no parent receipts.
    latest.set(target.planHash ?? target.parentId,{event,parentId:target.parentId});
  }
  return latest;
}
function rechecks(events) {
  const invalid = new Set();
  for (const g of events.filter(e => e.schema === 'gate/1')) {
    const s = defect(events, g.attemptId);
    if (s) invalid.add(g.oracleHash);
  }
  return [...new Set(events.filter(e => e.schema === 'gate/1' && e.verdict === 'pass' && invalid.has(e.oracleHash)).map(g => g.attemptId))];
}
function pilotTrainingCheck(events) {
  const parents = new Set(), closed = new Set(), receiptsByAttempt = new Map();
  const targets = parentTargets(events);
  for (const event of events) {
    if (event.schema === 'pilot-close/1') closed.add(event.parentId);
    if (typeof event.parentId === 'string' && (
      event.schema === 'pilot-admission/1' || event.schema === 'pilot-close/1' ||
      event.schema === 'parent/1' && (Object.hasOwn(event.integrationReceipt ?? {}, 'admissionHash') ||
        Object.hasOwn(event.integrationReceipt ?? {}, 'hostChecks'))
    )) parents.add(event.parentId);
    if (event.schema === 'settle/1' && event.source?.kind === 'pilot-delayed-audit/1')
      parents.add(targets.rows.get(event)?.parentId ?? event.parentId);
  }
  // Receipt links identify a pilot attempt even if its decision lost its parent.
  for (const event of events) {
    if (event.schema !== 'parent/1' || !parents.has(event.parentId)) continue;
    for (const rows of [event.childReceipts, event.integrationReceipt?.repairs]) {
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (typeof row?.attemptId !== 'string') continue;
        if (!receiptsByAttempt.has(row.attemptId)) receiptsByAttempt.set(row.attemptId, new Set());
        receiptsByAttempt.get(row.attemptId).add(event.parentId);
      }
    }
  }
  return (decision, attempt, gate) => {
    const card = decision?.input?.card, parentId = card?.parent;
    const dispatchParents = [decision?.parent, decision?.budgetLease?.parent].filter(id => id !== undefined);
    const receiptParents = receiptsByAttempt.get(attempt.attemptId);
    if (!parents.has(parentId) && !dispatchParents.some(id => parents.has(id)) && !receiptParents && !pilotMarked(decision)) return null;
    if (!parents.has(parentId) || dispatchParents.some(id => id !== parentId) ||
        receiptParents && (receiptParents.size !== 1 || !receiptParents.has(parentId))) return 'pilot-parent-unbound';
    if (closed.has(parentId)) return 'pilot-parent-closed';
    if (attempt.decisionId !== decision.decisionId || card.id !== decision.nodeId ||
        !C.KINDS.includes(card.kind) || !Array.isArray(card.writeScope)) return 'pilot-child-unbound';
    if (card.workHash !== undefined) {
      try {
        if (card.workHash !== decision.workHash || C.workHash(card) !== decision.workHash) return 'pilot-child-unbound';
      } catch {
        return 'pilot-child-unbound';
      }
    }
    const admission = pilotAdmission(events, parentId);
    if (!admission) return 'pilot-parent-unproven';
    if (!boundPilotAdmission(events,{parentId,decision})) return 'pilot-dispatch-unbound';
    const parent = parentOutcome(events, parentId);
    if (!parent.accepted) return 'pilot-parent-unproven';
    if (!parent.settled || parent.falseAccept) return 'pilot-settlement-unproven';
    const child = parent.receipt.childReceipts.find(row => row.attemptId === attempt.attemptId);
    if (!child) return 'pilot-child-unbound';
    if (gate?.verdict !== 'pass' || !['O2','O3'].includes(gate.oracleObserved) || gate.after !== child.commit ||
        gate.oracleHash !== child.oracleHash || gate.checkedHash !== child.acceptance?.treeHash) return 'pilot-gate-unproven';
    return null;
  };
}
function outcomes(events, { onPilotExclusion } = {}) {
  const quarantine = new Set(rechecks(events));
  const pilotExclusion = pilotTrainingCheck(events);
  return events.filter(e => e.schema === 'attempt/1').flatMap(a => {
    if (!a.actualModel || a.infrastructure?.shadow) return [];
    const d = events.find(e => e.schema === 'decision/1' && e.attemptId === a.attemptId);
    const state = L.attemptState(events, a.attemptId);
    const g = state.gate;
    const reason = pilotExclusion(d, a, g);
    if (reason) {
      onPilotExclusion?.({attemptId:a.attemptId, reason});
      return [];
    }
    if (!d?.input?.card || state.budgetRefusal || !g || !(state.acceptedOnce || g.verdict === 'fail')) return [];
    const s = defect(events, a.attemptId);
    if (quarantine.has(a.attemptId) && !s) return [];
    // Unknown attribution and environment failures never train executor quality.
    if (s && s.cause !== 'executor') return [];
    return [{model:a.actualModel, routeKey:a.actualRouteKey, kind:d.input.card.kind,
      sizeBucket:d.input.card.writeScope.length <= 1 ? 'S' : 'M',
      result:g.verdict === 'pass' && !s ? 'accepted' : 'acceptance-fail', observedEffort:a.observedEffort}];
  });
}
// The one rule for a child that a parent row names, in the full form and in the short one.
function acceptedChild(events, parent, attemptId) {
  const decision = events.find(e => e.schema === 'decision/1' && e.attemptId === attemptId);
  const state = L.attemptState(events, attemptId);
  return decision?.input?.card?.parent === parent.parentId && decision.shadow !== true && state.acceptedOnce ? {decision,...state} : null;
}
function verifiedParent(events, parent) {
  try { C.assertEvent(parent); } catch { return false; }
  const {requiredChildren, childReceipts, integrationReceipt, finalTree} = parent;
  if (parent.schema !== 'parent/1' || parent.holdoutVerdict !== 'pass' || parent.guardVerdict !== 'pass' ||
      integrationReceipt?.version !== 'deterministic-assembly/1' || !/^[a-f0-9]{40,64}$/.test(integrationReceipt.head || '') ||
      new Set(requiredChildren).size !== requiredChildren.length || childReceipts.length !== requiredChildren.length ||
      new Set(childReceipts.map(row => row?.card)).size !== requiredChildren.length || !Array.isArray(integrationReceipt.repairs)) return false;
  const checks = integrationReceipt.checks;
  const exactOutput = checks?.parent?.treeHash;
  if (!/^sha256:[a-f0-9]{64}$/.test(exactOutput || '') || !finalTree || !['parent','holdout','guard'].every(key => {
    const check = checks?.[key];
    return check?.verdict === 'PASS' && check.gateVerdict === 'pass' && check.result === integrationReceipt.head && check.treeHash === exactOutput;
  })) return false;
  if (!requiredChildren.every(id => childReceipts.some(row => row?.card === id))) return false;
  return [...childReceipts, ...integrationReceipt.repairs].every(row => {
    if (!row?.attemptId || !/^[a-f0-9]{40,64}$/.test(row.commit || '') || !/^sha256:[a-f0-9]{64}$/.test(row.oracleHash || '')) return false;
    const {decision,attempt,gate} = acceptedChild(events, parent, row.attemptId) ?? {};
    return decision && decision.nodeId === row.card &&
      Number.isSafeInteger(decision.input.now) && decision.input.now <= parent.acceptedAt &&
      attempt.outputTree === row.commit && gate.after === row.commit &&
      gate.verdict === 'pass' && ['O2','O3'].includes(gate.oracleObserved) && gate.oracleHash === row.oracleHash &&
      gate.checkedHash === row.acceptance?.treeHash && gate.oracleHash === decision.gatePolicyHash;
  });
}
function recordParent(file, receipt) {
  return L.append(file, receipt, (events, parent) => {
    const pilot = isPilotParent(events,parent);
    const short = typeof parent.integrationReceipt === 'string';
    if (short && pilot) throw Error('pilot-parent-unproven');
    if (!(short ? parent.childReceipts.every(id => acceptedChild(events, parent, id)) : verifiedParent(events, parent)))
      throw Error('parent-unproven; restore every child gate and all exact-tree integration checks');
    if (short) return;
    const admission = pilotAdmission(events,parent.parentId);
    if (pilot && (!pilotReceipt(parent,admission,events) ||
        events.some(e=>e.schema==='parent/1'&&e.parentId===parent.parentId))) throw Error('pilot-parent-unproven');
    if (events.some(e=>e.schema==='pilot-close/1'&&e.parentId===parent.parentId)) throw Error('pilot-close-conflict');
  });
}
function validAdmission(event) {
  const author = modelFamily(event.author), checker = modelFamily(event.checkAuthor);
  return event.schema === 'pilot-admission/1' && typeof event.parentId === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(event.parentId) &&
    (event.binding===undefined || event.binding==='task/1') &&
    Number.isSafeInteger(event.at) && event.at >= 0 && hash(event.manifestHash) && hash(event.planHash) &&
    revision(event.base) && revision(event.seed) && event.base !== event.seed && typeof event.changed === 'string' && Boolean(event.changed) &&
    author !== 'UNKNOWN' && checker !== 'UNKNOWN' && author !== checker &&
    Array.isArray(event.children) && event.children.length>0 && new Set(event.children).size===event.children.length &&
    event.children.every(node=>typeof node==='string'&&new RegExp(C.CARD_SCHEMA.properties.id.pattern).test(node)) &&
    Array.isArray(event.clean) && Array.isArray(event.mutated) && event.clean.length === event.mutated.length &&
    new Set(event.clean.map(row=>row?.name)).size === event.clean.length && event.clean.every((row,i)=>
      /^pilot-[a-z][a-z0-9-]{0,62}$/.test(row?.name || '') && row.code===0 && row.name===event.mutated[i]?.name && [0,1].includes(event.mutated[i].code)) &&
    event.mutated.some(row=>row.code===1);
}
function admitPilot(file, event) {
  if (!validAdmission(event) || !admittedScope(event)) throw Error('pilot-admission-invalid');
  return L.append(file,event,events=>{
    if (events.some(e=>e.schema==='decision/1' && e.input?.card?.parent===event.parentId || e.schema==='parent/1' && e.parentId===event.parentId))
      throw Error('pilot-admission-after-start');
  });
}
function pilotAdmission(events, parentId) {
  const records = events.filter(e=>e.schema==='pilot-admission/1'&&e.parentId===parentId);
  return records.length===1 && validAdmission(records[0]) ? records[0] : null;
}
const same = (left,right) => C.digest(left) === C.digest(right);
function admittedScope(admission) {
  const scopes = admission?.writeScopes;
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes) ||
      !same(Object.keys(scopes).sort(),[...admission.children].sort())) return null;
  const paths = Object.values(scopes);
  if (!paths.every(list=>Array.isArray(list) && new Set(list).size === list.length)) return null;
  const scope = [...new Set(paths.flat())].sort();
  try { scope.forEach(C.fileName); } catch { return null; }
  return scope.includes(admission.changed) ? scope : null;
}
function boundPilotAdmission(events, {parentId, now=Date.now(), root, pilot, plan, planHash, base, seed,
    admissionHash, card, decision, receipt}) {
  const admission = pilotAdmission(events,parentId);
  const scope = admittedScope(admission);
  if (!scope || !Number.isSafeInteger(now) || admission.at>now) return null;
  const X = require('../../.ai/bin/lib/check-executors.cjs');
  if (plan && (plan.id!==parentId || plan.baseTree!==admission.base ||
      require('../../.ai/bin/lib/plan-approval.cjs').hashPlan(plan)!==admission.planHash ||
      !same(X.pilotWriteScopes(plan),admission.writeScopes))) return null;
  if (planHash!==undefined && planHash!==admission.planHash ||
      base!==undefined && base!==admission.base || seed!==undefined && seed!==admission.seed ||
      admissionHash!==undefined && admissionHash!==C.digest(admission)) return null;
  if (receipt && (receipt.parentId!==parentId || receipt.planHash!==admission.planHash ||
      receipt.integrationReceipt?.base!==admission.base || receipt.integrationReceipt?.admissionHash!==C.digest(admission) ||
      !same([...receipt.requiredChildren].sort(),[...admission.children].sort()))) return null;
  if (decision) {
    const binding=decision.input?.authorization;
    const position=events.findIndex(e=>e.schema==='decision/1' && e.decisionId===decision.decisionId && e.attemptId===decision.attemptId);
    if (binding?.pilotAdmissionHash!==C.digest(admission) || binding.pilotPlanHash!==admission.planHash ||
        binding.pilotPlanBase!==admission.base || binding.pilotAuthorFamily!==modelFamily(admission.author) ||
        binding.pilotCardBase!==decision.input.card?.base || !Number.isSafeInteger(decision.input.now) ||
        decision.input.now<admission.at || decision.input.now>now || position<=events.indexOf(admission)) return null;
    if (card && (card.workHash!==decision.input.card?.workHash || card.inputsHash!==decision.input.card?.inputsHash)) return null;
    card=decision.input.card;
  }
  if (card) {
    if (card.parent!==parentId || !revision(card.base) || !Array.isArray(card.writeScope) ||
        card.outputKind!=='patch' && (!Array.isArray(card.outputs) || card.outputs.some(o=>typeof o?.ref!=='string'))) return null;
    const paths=C.writablePaths(card).sort();
    if (card.role==='repair' ? !paths.length || paths.some(p=>!scope.includes(p)) :
        !Object.hasOwn(admission.writeScopes,card.id) || !same(paths,[...admission.writeScopes[card.id]].sort())) return null;
    if (!plan && !decision && card.base!==admission.base) return null;
  }
  if (pilot) {
    const task = pilot.manifest.tasks.find(row=>row.id===parentId);
    let expected;
    try { expected=X.pilotHash(pilot,parentId,admission.binding); } catch { return null; }
    if (!task || expected!==admission.manifestHash || !same([...task.writeScope].sort(),scope) ||
        !same(task.checks.map(id=>'pilot-'+id),admission.clean.map(row=>row.name))) return null;
    if (root) {
      try {
        if (X.pilotSeedChange(root,pilot,task,admission.base,admission.seed).changed!==admission.changed) return null;
        X.pilotChecks(root,parentId,pilot,admission.base,admission.binding);
        if (card && (card.base!==admission.base || card.role==='repair')) {
          if (!plan) return null;
          const R = require('../../.ai/bin/lib/decompose-plan-runtime.cjs');
          const checkpoint=R.stateRead(root,R.stateRef(plan))?.value;
          if (!checkpoint || checkpoint.workHash!==C.sealPlan(plan).workHash) return null;
          if (card.role==='repair' ? checkpoint.head!==card.base || checkpoint.repairCard?.workHash!==card.workHash :
              checkpoint.waveBase!==card.base) return null;
          R.git(root,['merge-base','--is-ancestor',admission.base,card.base]);
        }
      } catch { return null; }
    }
  }
  return admission;
}
function pilotDispatch(events,{root,pilot,card,pilotPlan,authorization={},now}) {
  const parentId=card.parent;
  if (!pilot && !isPilotParent(events,{parentId}) && authorization.pilotAdmissionHash===undefined &&
      authorization.pilotPlanHash===undefined) return { required:false, admission:null };
  const closed=events.some(e=>['pilot-close/1','parent/1'].includes(e.schema) && e.parentId===parentId);
  const admission=pilot && !closed && (pilotPlan || card.role!=='repair') &&
    hash(authorization.pilotAdmissionHash) && hash(authorization.pilotPlanHash) ?
    boundPilotAdmission(events,{root,pilot,card,parentId,now,plan:pilotPlan,
      admissionHash:authorization.pilotAdmissionHash,planHash:authorization.pilotPlanHash}) : null;
  return { required:true, admission };
}
function isPilotParent(events, parent) {
  return parent.integrationReceipt?.admissionHash !== undefined ||
    events.some(event => ['pilot-admission/1','pilot-close/1'].includes(event.schema) && event.parentId === parent.parentId ||
      event.schema==='parent/1' && event.parentId===parent.parentId && event.integrationReceipt?.admissionHash!==undefined ||
      event.schema==='decision/1' && event.input?.card?.parent===parent.parentId && pilotMarked(event));
}
function pilotReceipt(receipt, admission, events) {
  if (!admission || !boundPilotAdmission(events,{parentId:receipt.parentId,now:receipt.acceptedAt,receipt})) return false;
  const integration = receipt.integrationReceipt;
  const host = integration?.hostChecks;
  const author = modelFamily(admission.author);
  const checker = modelFamily(admission.checkAuthor);
  const hasAuthor = [...receipt.childReceipts,...integration.repairs].every(row=>{
    const attempt=events.find(e=>e.schema==='attempt/1'&&e.attemptId===row.attemptId);
    const decision=events.find(e=>e.schema==='decision/1'&&e.attemptId===row.attemptId);
    return attempt && modelFamily(attempt.actualModel)===author && Array.isArray(attempt.writerLineage) &&
      attempt.writerLineage.every(model=>modelFamily(model)===author) &&
      decision && boundPilotAdmission(events,{parentId:receipt.parentId,now:receipt.acceptedAt,decision});
  });
  return Array.isArray(host) && host.length===admission.clean.length &&
    host.every((row,i)=>row?.name===admission.clean[i].name&&row.code===0) && hasAuthor && receipt.certifiedBy.length>0 &&
    receipt.certifiedBy.every(model=>!['UNKNOWN',author,checker].includes(modelFamily(model)));
}
function closePilot(file,event) {
  if (event.schema!=='pilot-close/1' || !['failed','abandoned'].includes(event.reason) || !Number.isSafeInteger(event.at)) throw Error('pilot-close-invalid');
  return L.append(file,event,events=>{
    const admission=boundPilotAdmission(events,{parentId:event.parentId,now:event.at,admissionHash:event.admissionHash});
    if (!admission || !hash(event.admissionHash) || events.some(e=>e.schema==='parent/1'&&e.parentId===event.parentId))
      throw Error('pilot-close-conflict');
    const active=events.some(e=>e.schema==='decision/1'&&e.input?.card?.parent===event.parentId&&e.routeKey&&e.shadow!==true&&
      (e.input.now>event.at || !events.some(a=>a.schema==='attempt/1'&&a.attemptId===e.attemptId)));
    if (active) throw Error('pilot-close-active');
  });
}
function parentAcceptance(events, parentId, now = Date.now()) {
  const target = parentTargets(events).resolve(parentId);
  if (!target?.planHash) return null;
  const receipts = events.filter(event => event.schema === 'parent/1' && event.planHash === target.planHash);
  if (receipts.length !== 1 || receipts[0].acceptedAt > now ||
      events.some(e=>e.schema==='pilot-close/1'&&e.parentId===target.parentId)) return null;
  const receipt = receipts[0];
  const prefix = events.slice(0, events.indexOf(receipt));
  return verifiedParent(prefix, receipt) && (!isPilotParent(events,receipt) ||
    events.filter(e=>e.schema==='parent/1'&&e.parentId===target.parentId).length===1 &&
    pilotReceipt(receipt,pilotAdmission(prefix,target.parentId),prefix)) ? receipt : null;
}
function delayedAudit(events, event, receipt, now) {
  const source = event.source;
  if (!confirmed(event) || event.attemptId !== undefined || !source || source.kind !== 'pilot-delayed-audit/1' ||
      !/^sha256:[a-f0-9]{64}$/.test(source.audit || '') || source.receipt !== C.digest(receipt) ||
      source.finalTree !== receipt.finalTree || !Number.isSafeInteger(source.settledAt) || source.settledAt > now ||
      source.settledAt < receipt.acceptedAt + AUDIT_DAYS.min * DAY || source.settledAt > receipt.acceptedAt + AUDIT_DAYS.max * DAY) return false;
  const children = [...receipt.childReceipts, ...receipt.integrationReceipt.repairs];
  const attempts = children.map(row => events.find(e => e.schema === 'attempt/1' && e.attemptId === row.attemptId));
  const lineages = attempts.map(a => a && [a.actualModel, ...(Array.isArray(a.writerLineage) ? a.writerLineage : [null])]);
  if (lineages.includes(undefined) || !receipt.certifiedBy.length) return false;
  const excluded = [...lineages.flat(), ...receipt.certifiedBy].map(modelFamily);
  const reader = modelFamily(source.reader);
  return reader !== 'UNKNOWN' && !excluded.includes('UNKNOWN') && !excluded.includes(reader);
}
function parentOutcome(events, parentId, now = Date.now()) {
  const receipt = parentAcceptance(events, parentId, now);
  if (!receipt) return { accepted:false, settled:false, falseAccept:null };
  const pilot = isPilotParent(events,receipt);
  const settlements = parentTargets(events).rows;
  let prior = null, falseAccept = false;
  for (const [event,target] of settlements) {
    if (target?.planHash !== receipt.planHash) continue;
    const supersedes = pilot ? event.supersedes : (event.supersedes || null);
    if (supersedes !== (prior ? C.digest(prior) : null) || !confirmed(event) ||
        pilot && (!delayedAudit(events,event,receipt,now) || prior && event.source.settledAt < prior.source.settledAt))
      return { accepted:true, settled:false, falseAccept:null };
    falseAccept = (pilot && falseAccept) || event.lateResult !== 'held';
    prior = event;
  }
  return { accepted:true, settled:Boolean(prior), falseAccept:prior ? falseAccept : null, receipt };
}
function settle(file, event) {
  C.assertEvent(event);
  if (event.schema !== 'settle/1' || !confirmed(event)) throw Error('settlement-unconfirmed; auditor must supply confirmed evidence and attribution');
  let target, targets;
  return L.append(file, event, (events, event) => {
    if (event.attemptId) {
      if (!events.some(e => e.schema === 'attempt/1' && e.attemptId === event.attemptId))
        throw Error('settlement-unknown-attempt; auditor must restore the original attempt ledger');
      const decision=events.find(e=>e.schema==='decision/1' && e.attemptId===event.attemptId);
      const parentId=decision?.input?.card?.parent;
      if ((pilotMarked(decision) || isPilotParent(events,{parentId})) &&
          !boundPilotAdmission(events,{parentId,decision})) throw Error('pilot-admission-required');
    }
    const pilot = target && isPilotParent(events,target);
    if (pilot) {
      const now = Date.now(), receipt = parentAcceptance(events,target.planHash,now);
      if (!receipt) throw Error('settlement-unknown-parent; auditor must retain the parent receipt in the original ledger');
      if (now>receipt.acceptedAt+AUDIT_DAYS.max*DAY || !delayedAudit(events,event,receipt,now))
        throw Error(`settlement-audit-refused; bind the exact parent and use an independent auditor ${AUDIT_DAYS.min} to ${AUDIT_DAYS.max} days after acceptance`);
    }
    const prior = event.attemptId ? events.findLast(e=>e.schema==='settle/1'&&e.attemptId===event.attemptId) :
      parentSettlements(targets,()=>true).get(target.planHash)?.event;
    if ((event.supersedes || null) !== (prior ? C.digest(prior) : null))
      throw Error('settlement-chain; auditor must supersede the current settlement digest');
    if (pilot && prior && event.source.settledAt < prior.source?.settledAt) throw Error('settlement-order');
  }, (events, event) => {
    if (!event.parentId) return event;
    targets = parentTargets(events);
    target = targets.resolve(event.parentId);
    if (!target && typeof event.parentId === 'string' && !event.parentId.startsWith('sha256:'))
      throw Error('settlement-ambiguous-parent; auditor must supply the original plan hash');
    if (!target?.planHash)
      throw Error('settlement-unknown-parent; auditor must retain the parent receipt in the original ledger');
    const parentId = target.planHash;
    const receipts = events.filter(e=>e.schema==='parent/1'&&e.planHash===parentId);
    if (receipts.length !== 1)
      throw Error('settlement-ambiguous-parent; auditor must reconcile duplicate receipts for the plan hash');
    const [receipt] = receipts;
    const canonical = {...event,parentId};
    const duplicate = [...targets.rows].find(([row, previous]) =>
      previous?.planHash === parentId && C.digest({...row,parentId}) === C.digest(canonical))?.[0];
    // Keep the historical key form for full receipts. Both forms share the same chain.
    return duplicate || (typeof receipt.integrationReceipt === 'string' ? canonical : event);
  });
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
  const measured = a => {
    const state = L.attemptState(events,a.attemptId);
    return ['O2','O3'].includes(state.gate?.oracleObserved) && (state.acceptedOnce ||
      state.action === 'shadow-recorded' && state.gate.verdict === 'pass');
  };
  const pass = rows.filter(a => measured(a) && !quarantined.has(a.attemptId));
  const audited = pass.filter(a => independent(settlement(events,a.attemptId)));
  const falseAccepts = [...first.values()].filter(a => measured(a) && independent(settlement(events,a.attemptId)) &&
    settlement(events,a.attemptId).lateResult !== 'held').length;
  return {n:rows.length, passed:pass.length, audited:audited.length, falseAccepts,
    allowed:rows.length === 10 && pass.length >= 5 && audited.length === pass.length && falseAccepts === 0,
    actor:'operator', resumeAction:'complete ten first-pass behavioural trials and independently audit every accepted result for this exact route and model'};
}
function calibrationTable(rows) {
  const buckets = Array.from({length:10}, (_,i) => ({low:i/10, high:(i+1)/10, n:0, predicted:0, observed:0}));
  for (const r of rows) {
    const p = r.forecast.perRoute.find(p => p.routeKey === r.routeKey && p.effort === r.effort)?.pGate;
    if (!Number.isFinite(p) || p < 0 || p > 1 || r.shadow || r.pass === null) continue;
    const b = buckets[Math.min(9,Math.floor(p*10))]; b.n++; b.predicted+=p; b.observed+=Number(r.pass);
  }
  return buckets.map(b => ({...b,predicted:b.n ? b.predicted/b.n : null,observed:b.n ? b.observed/b.n : null}));
}
function errors(values) {
  const n = values.length;
  return {n, meanSignedError:n ? values.reduce((a,b) => a+b,0)/n : null,
    meanAbsoluteError:n ? values.reduce((a,b) => a+Math.abs(b),0)/n : null};
}
function durationCalibration(rows) {
  const classes = new Map();
  for (const r of rows) {
    if (r.shadow || !Number.isFinite(r.seconds)) continue;
    const prediction = r.forecast.perRoute.find(p => p.routeKey === r.routeKey && p.model === r.model &&
      p.effort === r.effort && p.duration?.method === 'kaplan-meier/1');
    const cell = classes.get(r.class) || {observations:0,censored:0,definitelyAboveP90:0,p50:[],p90:[]};
    classes.set(r.class,cell);
    cell.observations++;
    if (r.censored) {
      cell.censored++;
      if (Number.isFinite(prediction?.wallP90) && r.seconds > prediction.wallP90) cell.definitelyAboveP90++;
      continue;
    }
    if (Number.isFinite(prediction?.wallP50)) cell.p50.push(prediction.wallP50-r.seconds);
    if (Number.isFinite(prediction?.wallP90)) cell.p90.push(prediction.wallP90-r.seconds);
  }
  return Object.fromEntries([...classes.entries()].sort().map(([cls,row]) => [cls,
    {...row,p50:errors(row.p50),p90:errors(row.p90)}]));
}
function parentCalibration(events) {
  const decisions = new Map(), pending = new Map(), attempted = new Set(), progress = new Map(), receipts = new Map();
  const preWork = new Set(), executed = new Set();
  for (const e of events) {
    if (e.schema === 'parent/1') executed.add(e.planHash);
    if (e.schema !== 'parent-progress/1' || e.outcome === 'started') continue;
    (C.isParentPreWork(e) ? preWork : executed).add(e.planHash);
  }
  const excluded = planHash => preWork.has(planHash) && !executed.has(planHash);
  const settlements = parentSettlements(parentTargets(events),independent);
  const attemptKey = (parentId,baseTree) => parentId+':'+baseTree;
  for (const e of events) {
    if (e.schema === 'forecast/1' && e.subjectKind === 'root' && e.decision?.planHash && ['whole','split'].includes(e.decision.mode)) {
      if (attempted.has(attemptKey(e.subject,e.baseTree))) continue;
      if (excluded(e.decision.planHash)) {
        pending.delete(e.subject);
        continue;
      }
      pending.set(e.subject,{parentId:e.subject,base:e.baseTree,planHash:e.decision.planHash,
        mode:e.decision.mode,reason:e.decision.reason,class:e.features.class,tier:null,
        wholeSeconds:e.decision.alternatives.find(a => a.mode === 'whole')?.expectedSeconds ?? null,
        splitSeconds:e.decision.alternatives.find(a => a.mode === 'split')?.expectedSeconds ?? null});
    } else if (e.schema === 'parent-progress/1' || e.schema === 'parent/1' && e.completion) {
      const {parentId,baseTree,planHash,mode,completion} = e;
      if (excluded(planHash)) continue;
      const key = attemptKey(parentId,baseTree);
      if (!attempted.has(key)) pending.delete(parentId);
      attempted.add(key);
      const decision = {parentId,base:baseTree,planHash,mode,reason:completion.reason,
        class:completion.class,tier:completion.tier,wholeSeconds:completion.wholeSeconds,splitSeconds:completion.splitSeconds};
      decisions.set(planHash,decision);
      if (e.schema === 'parent/1') receipts.set(planHash,e);
      else progress.set(planHash,e);
    }
  }
  for (const decision of pending.values()) {
    if (!decisions.has(decision.planHash)) decisions.set(decision.planHash,decision);
  }
  const classes = new Map(), parents = [];
  for (const d of decisions.values()) {
    const receipt = receipts.get(d.planHash);
    const later = settlements.get(d.planHash)?.event;
    const observation = progress.get(d.planHash);
    const pilot = receipt && isPilotParent(events,receipt) ? parentOutcome(events,d.planHash) : null;
    const closed = receipt && receipt.parentId === d.parentId && receipt.baseTree === d.base && receipt.mode === d.mode &&
      (!pilot || pilot.accepted);
    const rejected = pilot ? pilot.falseAccept : later && later.lateResult !== 'held';
    const outcome = closed ? rejected ? 'rejected' : 'accepted' : 'unresolved';
    const predictedSeconds = d.mode === 'whole' ? d.wholeSeconds : d.splitSeconds;
    const actualSeconds = closed ? receipt.elapsedSeconds : null;
    const tier = closed ? receipt.completion.tier : d.tier;
    const fixRounds = closed ? receipt.fixRounds : null;
    parents.push({...d,tier,predictedSeconds,actualSeconds,fixRounds,outcome,
      progress:observation?.outcome ?? null,progressReason:observation?.reason ?? null});
    const key = d.class+':'+d.mode;
    const row = classes.get(key) || {class:d.class,mode:d.mode,parents:0,accepted:0,rejected:0,unresolved:0,
      duration:[],completeDurations:[],fixRoundsByTier:{}};
    classes.set(key,row);
    row.parents++;
    row[outcome]++;
    if (outcome !== 'accepted') continue;
    if (Number.isFinite(predictedSeconds) && Number.isFinite(actualSeconds)) row.duration.push(predictedSeconds-actualSeconds);
    if (Number.isFinite(actualSeconds)) row.completeDurations.push(actualSeconds);
    const burden = row.fixRoundsByTier[tier] ||= {n:0,rounds:0};
    burden.n++;
    burden.rounds += fixRounds;
  }
  const byClass = [...classes.values()].map(({completeDurations,duration,...row}) => ({...row,
    duration:errors(duration), measuredParents:completeDurations.length,
    meanAcceptedSeconds:completeDurations.length ? completeDurations.reduce((a,b) => a+b,0)/completeDurations.length : null,
    acceptanceRate:row.accepted/row.parents}));
  const yieldByClass = [...new Set(byClass.map(row => row.class))].map(cls => {
    const whole = byClass.find(row => row.class === cls && row.mode === 'whole');
    const split = byClass.find(row => row.class === cls && row.mode === 'split');
    return {class:cls,wholeParents:whole?.parents ?? 0,splitParents:split?.parents ?? 0,
      meanAcceptedSecondsSaved:Number.isFinite(whole?.meanAcceptedSeconds) && Number.isFinite(split?.meanAcceptedSeconds) ?
        whole.meanAcceptedSeconds-split.meanAcceptedSeconds : null};
  });
  return {parents,byClass,yieldByClass};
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
    quality:F.calibration(test),table:calibrationTable(test),duration:durationCalibration(test)};
}
module.exports = {confirmed, independent, settlement, defect, parentTargets, parentSettlements, rechecks, outcomes, settle, writeAdmission, calibrationTable,
  recordParent, parentAcceptance, parentOutcome, admitPilot, pilotAdmission, boundPilotAdmission, pilotDispatch, isPilotParent, closePilot,
  durationCalibration, parentCalibration, evaluate};
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  try {
    const [command,file,report,...extra] = process.argv.slice(2);
    if (['settle','close-pilot'].includes(command) && file && report && !extra.length) {
      const input = require('../../.ai/bin/lib/decompose-plan-runtime.cjs').read(process.cwd(),report);
      console.log(JSON.stringify((command==='settle'?settle:closePilot)(file,input)));
    } else {
      if (command !== 'calibration' || !file || report) throw Error('usage; operator must pass calibration LEDGER, settle LEDGER AUDIT, or close-pilot LEDGER EVENT');
      const F = require('./forecast.cjs'), events = L.read(file), rows = F.observations(events);
      console.log(JSON.stringify({quality:F.calibration(rows),table:calibrationTable(rows),
        duration:durationCalibration(rows),parents:parentCalibration(events)},null,2));
    }
  } catch (e) { console.error(e.message); process.exitCode = 2; }
}
