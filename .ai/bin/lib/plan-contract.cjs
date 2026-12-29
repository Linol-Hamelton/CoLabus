'use strict';
// Every producer and consumer uses these identities, units and terminal outcomes.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const safe = require('./path-safe.cjs');
const protectedPaths = require('./protected-paths.cjs');
const executors = require('./check-executors.cjs');
const { CARD_SCHEMA, PLAN_SCHEMA, KINDS, schemaErrors } = require('./plan-schema.cjs');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
const digest = value => 'sha256:' + crypto.createHash('sha256').update(Buffer.isBuffer(value) ? value : JSON.stringify(canonical(value))).digest('hex');
const compare = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const inputsHash = card => digest({ base: card.base, inputs: [...card.inputs].sort((a,b) => compare(a.ref,b.ref)) });
const writablePaths = card => [...new Set([...card.writeScope, ...(card.outputKind === 'patch' ? [] : card.outputs.map(o => o.ref))])];
function owningOutputs() {
  const file=path.resolve(__dirname,'../ops-tools/source/derived.cjs');
  return fs.existsSync(file) ? require(file).STAGES.flatMap(s=>s.outputs) : [...require('../ops-tools/lib/generated.cjs').PATHS];
}
function workHash(card) {
  const { budget, workHash: ignored, inputsHash: ignoredInputs, ...work } = card;
  for(const key of ['writeScope','protected','readHints','deps','requirementIds']) if(Array.isArray(work[key])) work[key]=[...work[key]].sort(compare);
  for(const key of ['inputs','outputs']) if(Array.isArray(work[key])) work[key]=[...work[key]].sort((a,b)=>compare(a.ref,b.ref));
  return digest(work);
}
function sealCard(card) {
  const result = structuredClone(card);
  result.inputsHash = inputsHash(result);
  result.workHash = workHash(result);
  return result;
}
function fileName(value) {
  if(typeof value !== 'string' || value.length > 240 || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(value) ||
    value.split('/').some(s=>s==='.'||s==='..'||safe.segmentProblem(s)) || protectedPaths.isProtectedPath(value,{mode:'segment'}) ||
    /(?:^|\/)(?:\.git|\.aws|\.codex|\.ssh|\.env(?:\.[^/]*)?|credentials[^/]*|api[-_]key[^/]*|[^/]*\.(?:pem|key|pfx))(?=\/|$)/i.test(value)) throw Object.assign(Error('scope-violation'),{code:'scope-violation'});
  return value;
}
function budgetEnvelope(budget) {
  const rows=['children','verification','assembly','repair'].map(k=>budget[k]);
  const total={minutes:rows.reduce((n,r)=>n+r.minutes,0)};
  for(const key of ['tokens','calls']) if(rows.some(r=>r[key]!==undefined)) total[key]=rows.reduce((n,r)=>n+(r[key]??0),0);
  return total;
}
function sealPlan(plan) {
  const p=structuredClone(plan),{budget,approval,completion,workHash:oldWork,planHash:oldHash,...meaning}=p;
  meaning.nodes=meaning.nodes.map(c=>({id:c.id,workHash:workHash(c),inputsHash:inputsHash(c)}));
  meaning.nodes.sort((a,b)=>compare(a.id,b.id));
  for(const key of ['requirements','generated']) meaning[key]=[...meaning[key]].sort(compare);
  meaning.integrationNode={id:p.integrationNode.id,workHash:workHash(p.integrationNode)};
  p.workHash=digest(meaning);
  p.planHash=require('./plan-approval.cjs').hashPlan(p);
  return p;
}
function cardErrors(card, { root, base, expected } = {}) {
  const errors = schemaErrors(card, CARD_SCHEMA, 'card');
  const bad = (field, reason) => errors.push({ rule: 'contract', field: `card.${field}`, reason });
  if (errors.length) return errors;
  if (card.role !== 'integration' && card.writeScope.length > 3) bad('writeScope', 'at most three files per non-integration card; split by independent checks or ask the owner to resolve an indivisible scope');
  if (card.role !== 'integration' && writablePaths(card).length > 3) bad('outputs', 'at most three writable paths including artifacts; split by independent checks or ask the owner to resolve an indivisible scope');
  if (card.outputKind === 'patch' && !card.writeScope.length) bad('writeScope', 'patch requires a writable file');
  if (card.writeScope.some(p => card.protected.some(q => q.toLowerCase() === p.toLowerCase()))) bad('protected', 'protected files are not writable');
  if (card.verification_pending) bad('verification_pending', 'draft cannot dispatch');
  if (base !== undefined && card.base !== base) bad('base', 'does not match the authorized base');
  if (card.inputsHash !== inputsHash(card)) bad('inputsHash', 'materialized inputs changed');
  if (card.workHash !== workHash(card)) bad('workHash', 'work changed after sealing');
  if (expected && (card.workHash !== expected.workHash || card.inputsHash !== expected.inputsHash)) bad('workHash', 'does not match the authorized work');
  const allPaths = [...card.writeScope, ...card.readHints, ...card.protected, ...(card.outputKind === 'patch' ? [] : card.outputs.map(o => o.ref))];
  if (card.outputKind !== 'patch' && card.outputs.some(o => card.protected.includes(o.ref))) bad('outputs', 'an output cannot overwrite a protected check; select a separate artifact path');
  for (const name of allPaths) {
    let valid=true;try{fileName(name);}catch{valid=false;bad('paths','canonical non-secret repository file path required');}
    if(valid && root) {
      if(protectedPaths.isProtectedPath(name,{root,mode:'segment'})) bad('paths','protected repository path');
      const g = safe.realInside(root, name, { refuseHardlinks: true });
      if (!g.ok || g.exists && g.type !== 'file') bad('paths', 'unsafe repository file');
    }
  }
  if (new Set(card.writeScope.map(p => p.toLowerCase())).size !== card.writeScope.length) bad('writeScope', 'duplicate file');
  for (const check of [...card.acceptance, ...card.holdout]) {
    for (const reason of executors.commandErrors(check, card.protected)) bad('acceptance', reason);
    if (check.negativeControl.argv) for (const reason of executors.commandErrors(check, card.protected, check.negativeControl.argv)) bad('acceptance.negativeControl', reason);
    if (check.mode !== 'fix' && !check.negativeControl.argv) bad('acceptance.negativeControl', 'non-fix checks need an executable negative example; pin its script and reseal the card');
    if (Object.keys(check.protectedHashes).length !== card.protected.length || card.protected.some(p => !Object.hasOwn(check.protectedHashes,p))) bad('acceptance.protectedHashes', 'all protected files must be pinned');
    if (root && !errors.some(e => e.field === 'card.paths')) for (const name of card.protected) {
      const r = safe.readFileGuarded(root, path.join(root,name));
      if (!r.ok || digest(r.bytes) !== check.protectedHashes[name]) bad('acceptance.protectedHashes', 'protected bytes changed');
    }
  }
  return errors;
}
function assertCard(card, context) {
  const errors = cardErrors(card, context);
  if (errors.length) throw Object.assign(Error('invalid-card'), { code: 'invalid-card', errors });
  return card;
}
function executableErrors(card, context, { extended = false } = {}) {
  const errors=cardErrors(card,context);
  if(errors.length)return errors;
  if(!extended && (card.outputKind!=='patch'||card.acceptance.length!==1||card.acceptance[0].mode!=='fix'||card.holdout.length)) errors.push({rule:'capability',field:'card.acceptance',reason:'this backend requires one fix check on a patch and no unexecuted holdout; use the extended acceptance executor'});
  return errors;
}
function assertExecutableCard(card,context,capabilities) {
  const errors=executableErrors(card,context,capabilities);
  if(errors.length)throw Object.assign(Error('invalid-card'),{code:'invalid-card',errors});
  return card;
}
// Classification is intentionally closed. An unlisted code is a contract error.
const OUTCOMES = {};
function outcomes(names, action, updates, strong = false) {
  for (const name of names.split(' ')) OUTCOMES[name] = Object.freeze({ action, updates, strong });
}
outcomes('accepted', 'gate', 'gate');
outcomes('acceptance-fail review-reject', 'next-route', 'gate', true);
outcomes('timeout', 'next-route', 'time');
outcomes('empty-diff invalid-response invalid-tool model-mismatch invalid-proposal token-budget turn-budget response-budget output-budget', 'retry-peer', 'route-defect');
outcomes('scope-violation', 'repair-scope', 'unattributed');
outcomes('endpoint-unavailable auth-missing host-busy host-released schedule-unavailable profile-switch-timeout client-failed process-error process-signal termination-unknown lease-error infra-fail', 'cooldown', 'availability');
outcomes('invalid-card invalid-input invalid-budget invalid-registry route-refused registry-changed concurrent-change file-unreadable invalid-text file-budget executor-error', 'repair-input', 'none');
outcomes('pending', 'reconcile', 'none');
outcomes('budget-exhausted', 'repair-input', 'none');
outcomes('invalid-criterion', 'repair-check', 'check');
outcomes('inconclusive', 'another-reader', 'availability');
// HTTP status is observed data; enumerate its bounded vocabulary, never pass arbitrary strings through.
for (let status = 100; status <= 599; status++) outcomes(`endpoint-http-${status}`, 'cooldown', 'availability');
Object.freeze(OUTCOMES);
function outcomeOf(rawOutcome) {
  if (!Object.hasOwn(OUTCOMES, rawOutcome)) throw Error('unknown-outcome');
  return OUTCOMES[rawOutcome];
}
function usageOf(result, budget) {
  if(schemaErrors(budget,CARD_SCHEMA.properties.budget,'budget').length)throw Error('invalid-budget');
  outcomeOf(result.exitReason);
  if (!Number.isFinite(result.seconds) || result.seconds < 0) throw Error('invalid-usage');
  const observed = result.tokens?.total;
  const calls = result.calls ?? 1;
  if (!Number.isSafeInteger(calls) || calls < 0 || !Number.isSafeInteger(observed) && observed !== null || observed !== null && observed < 0) throw Error('invalid-usage');
  if (observed === null && (!Number.isSafeInteger(budget.calls) || budget.calls < 1)) throw Error('calls-envelope-required');
  if (observed !== null && budget.tokens !== undefined && observed > budget.tokens || budget.calls !== undefined && calls > budget.calls || result.seconds > budget.minutes * 60) throw Error('budget-exhausted');
  const unit=observed===null||budget.tokens===undefined?'calls':'tokens';
  return { tokens: observed, calls, minutes: result.seconds / 60,
    usage: { observed:unit==='calls'?calls:observed, bound:unit==='calls'?budget.calls:budget.tokens,
      unit, calls, tokens:observed, minutes:result.seconds/60 } };
}
const EVENT_FIELDS = Object.freeze({
  forecast: ['subject', 'subjectKind', 'baseTree', 'features', 'risk', 'oraclePlanned', 'perRoute', 'decision', 'predictor'],
  decision: ['decisionId', 'nodeId', 'attemptId', 'workHash', 'role', 'routeKey', 'requestedModel', 'servedRevision', 'effort', 'billing', 'slotLease', 'budgetLease', 'gatePolicyHash', 'evidenceRef', 'alternatives', 'exclusions', 'registryVersion', 'nextAction', 'retryAt'],
  attempt: ['attemptId', 'decisionId', 'actualRouteKey', 'actualModel', 'observedEffort', 'inputHashes', 'outputTree', 'rawOutcome', 'secondsToFirst', 'secondsWork', 'usage', 'infrastructure', 'writerLineage'],
  gate: ['attemptId', 'base', 'checkedHash', 'oracleHash', 'scope', 'before', 'after', 'verdict', 'reason', 'oracleObserved', 'readerIdentity', 'findings'],
  parent: ['parentId', 'planHash', 'requiredChildren', 'childReceipts', 'integrationReceipt', 'finalTree', 'holdoutVerdict', 'guardVerdict', 'acceptedAt', 'certifiedBy'],
  'pilot-admission': ['parentId','manifestHash','planHash','base','seed','changed','author','checkAuthor','children','clean','mutated','at'],
  'pilot-close': ['parentId','admissionHash','at','reason'],
  settle: ['lateResult', 'cause', 'source', 'confidence', 'supersedes'],
  'parent-progress': ['parentId', 'planHash', 'baseTree', 'mode', 'completion', 'outcome', 'reason'],
});
const PARENT_MEASUREMENT_FIELDS = ['baseTree', 'mode', 'completion', 'elapsedSeconds', 'fixRounds'];
const COMPACT_PARENT_FIELDS = ['parentId', 'planHash', 'finalTree', 'holdoutVerdict', 'guardVerdict', 'childReceipts',
  'integrationReceipt', ...PARENT_MEASUREMENT_FIELDS];
const PARENT_PROGRESS_BASE_DRIFT = 'BASE_DRIFT';
const PARENT_PROGRESS_OUTCOMES = ['started', 'deferred', 'blocked'];
// Keep the existing ledger vocabulary for route and gate reasons. Underscore
// codes are reserved for named refusals that can occur after tracking starts.
const PARENT_PROGRESS_REASON = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,99}$/;
// These legacy blocked events could only have been emitted before the first node.
const LEGACY_PARENT_PRE_WORK = Object.freeze([PARENT_PROGRESS_BASE_DRIFT, 'PARENT_CHECKS_REQUIRED']);
const PARENT_PROGRESS_BLOCKED_CODES = Object.freeze([
  ...LEGACY_PARENT_PRE_WORK, 'CONCURRENT_CHANGE',
  'CHECKPOINT_STALE', 'CHECKPOINT_TREE', 'LEDGER_RECONCILIATION_REQUIRED',
  'PARENT_BASE_ACCEPTANCE_FAILED', 'BASE_ACCEPTANCE_FAILED', 'RECEIPT_BINDING',
  'CALLS_ENVELOPE_REQUIRED', 'BUDGET_EXHAUSTED', 'USAGE_INVALID', 'ACCEPTANCE_FAILED',
  'ASSEMBLY_SCOPE', 'GENERATOR_NONDETERMINISTIC', 'ASSEMBLY_COMMIT', 'FINAL_TREE_BINDING',
  'GIT_FAILED', 'PROTECTED_FILE_MISSING', 'PROTECTED_CHANGED', 'EMPTY_DIFF',
  'WRITE_SCOPE', 'WRITE_PATH', 'WORKER_PATH', 'ASSEMBLY_BACKEND_MISSING', 'ASSEMBLY_FAILED',
  'PILOT_MANIFEST_CHANGED', 'PARENT_RECEIPT_CONFLICT',
]);
function isParentProgressReason(outcome, reason) {
  return PARENT_PROGRESS_OUTCOMES.includes(outcome) && typeof reason === 'string' &&
    (PARENT_PROGRESS_REASON.test(reason) || outcome === 'blocked' && PARENT_PROGRESS_BLOCKED_CODES.includes(reason));
}
function parentProgressReason(outcome, reason) {
  return isParentProgressReason(outcome, reason) ? reason : 'execution-error';
}
function isParentPreWork(event) {
  if (event.outcome !== 'blocked' && event.outcome !== 'deferred') return false;
  return event.preWork ?? (event.outcome === 'blocked' && LEGACY_PARENT_PRE_WORK.includes(event.reason));
}
function assertEvent(event) {
  const kind = typeof event?.schema === 'string' ? event.schema.replace(/\/1$/, '') : '';
  const compactParent = kind === 'parent' && typeof event.integrationReceipt === 'string';
  const fields = compactParent ? COMPACT_PARENT_FIELDS : Object.hasOwn(EVENT_FIELDS,kind) ? EVENT_FIELDS[kind] : null;
  if (!fields || event.schema !== kind + '/1' || fields.some(k => !Object.hasOwn(event,k))) throw Error('event-shape');
  if (kind === 'pilot-admission' && Object.hasOwn(event,'binding') && event.binding !== 'task/1') throw Error('pilot-admission-invalid');
  if (['decision','attempt','gate'].includes(kind) && !/^[a-z0-9][a-z0-9._-]{0,159}$/.test(event.attemptId || '')) throw Error('event-attempt-id');
  if (kind === 'attempt') {
    outcomeOf(event.rawOutcome);
    if (!Number.isFinite(event.secondsWork) || event.secondsWork < 0 || !event.usage || !['calls','tokens'].includes(event.usage.unit) || !Number.isFinite(event.usage.bound) || event.usage.bound < 0 || event.usage.observed !== null && (!Number.isFinite(event.usage.observed) || event.usage.observed < 0)) throw Error('event-usage');
    if(event.usage.calls!==undefined&&(!Number.isSafeInteger(event.usage.calls)||event.usage.calls<0) || event.usage.tokens!==undefined&&event.usage.tokens!==null&&(!Number.isSafeInteger(event.usage.tokens)||event.usage.tokens<0) || event.usage.minutes!==undefined&&event.usage.minutes!==event.secondsWork/60)throw Error('event-usage');
  }
  if (kind === 'gate' && !['pass','fail','invalid-criterion','inconclusive','infra'].includes(event.verdict)) throw Error('event-verdict');
  if (kind === 'parent' && !compactParent && (!new RegExp(CARD_SCHEMA.properties.parent.pattern).test(event.parentId || '') ||
      !/^sha256:[a-f0-9]{64}$/.test(event.planHash || '') || !/^[a-f0-9]{40,64}$/.test(event.finalTree || '') ||
      !Array.isArray(event.requiredChildren) || !event.requiredChildren.length ||
      !Array.isArray(event.childReceipts) || !Array.isArray(event.certifiedBy) ||
      !Number.isSafeInteger(event.acceptedAt) || event.acceptedAt < 0)) throw Error('event-parent');
  if (kind === 'settle' && (!(event.attemptId || event.parentId) || !['held','audit-reject','holdout-fail','integration-fault','farm-red','reverted'].includes(event.lateResult) || !['executor','check','split','assembly','gate','unattributed'].includes(event.cause))) throw Error('event-settle');
  const hasPreWork = kind === 'parent-progress' && Object.hasOwn(event,'preWork');
  const progress = kind === 'parent-progress';
  const measuredParent = kind === 'parent' && (compactParent || PARENT_MEASUREMENT_FIELDS.some(k => Object.hasOwn(event,k)));
  if ((compactParent || progress) && (Object.keys(event).length !== fields.length+1+Number(hasPreWork) ||
      typeof event.parentId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(event.parentId) ||
      !/^sha256:[a-f0-9]{64}$/.test(event.planHash || ''))) throw Error('event-parent');
  if ((progress || measuredParent) && (!/^[a-f0-9]{40}$/.test(event.baseTree || '') ||
      !['whole','split'].includes(event.mode) ||
      schemaErrors(event.completion,PLAN_SCHEMA.properties.completion,'completion').length)) throw Error('event-parent');
  if (kind === 'parent-progress' && (!isParentProgressReason(event.outcome,event.reason) ||
      hasPreWork && (event.outcome === 'started' || typeof event.preWork !== 'boolean'))) throw Error('event-parent-progress');
  if (compactParent && (!/^[a-f0-9]{40}$/.test(event.finalTree || '') ||
      event.holdoutVerdict !== 'pass' || event.guardVerdict !== 'pass' ||
      !Array.isArray(event.childReceipts) || !event.childReceipts.length ||
      event.childReceipts.some(id => typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,159}$/.test(id)) ||
      new Set(event.childReceipts).size !== event.childReceipts.length ||
      !/^sha256:[a-f0-9]{64}$/.test(event.integrationReceipt || ''))) throw Error('event-parent');
  if (measuredParent && (!compactParent && event.baseTree !== event.integrationReceipt?.base ||
      event.elapsedSeconds !== null && (!Number.isFinite(event.elapsedSeconds) || event.elapsedSeconds < 0) ||
      !Number.isSafeInteger(event.fixRounds) || event.fixRounds < 0)) throw Error('event-parent');
  return event;
}
module.exports = { CARD_SCHEMA, PLAN_SCHEMA, KINDS, schemaErrors, canonical, digest, inputsHash, writablePaths, workHash, sealCard, sealPlan, budgetEnvelope, owningOutputs, fileName, cardErrors, assertCard, executableErrors, assertExecutableCard, OUTCOMES, outcomeOf, usageOf, EVENT_FIELDS, assertEvent, PARENT_PROGRESS_BASE_DRIFT, PARENT_PROGRESS_BLOCKED_CODES, parentProgressReason, isParentPreWork };
