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
  const p=structuredClone(plan),{budget,approval,workHash:oldWork,planHash:oldHash,...meaning}=p;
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
  settle: ['lateResult', 'cause', 'source', 'confidence', 'supersedes'],
});
function assertEvent(event) {
  const kind = typeof event?.schema === 'string' ? event.schema.replace(/\/1$/, '') : '';
  if (!Object.hasOwn(EVENT_FIELDS, kind) || event.schema !== kind + '/1' || EVENT_FIELDS[kind].some(k => !Object.hasOwn(event,k))) throw Error('event-shape');
  if (['decision','attempt','gate'].includes(kind) && !/^[a-z0-9][a-z0-9._-]{0,159}$/.test(event.attemptId || '')) throw Error('event-attempt-id');
  if (kind === 'attempt') {
    outcomeOf(event.rawOutcome);
    if (!Number.isFinite(event.secondsWork) || event.secondsWork < 0 || !event.usage || !['calls','tokens'].includes(event.usage.unit) || !Number.isFinite(event.usage.bound) || event.usage.bound < 0 || event.usage.observed !== null && (!Number.isFinite(event.usage.observed) || event.usage.observed < 0)) throw Error('event-usage');
    if(event.usage.calls!==undefined&&(!Number.isSafeInteger(event.usage.calls)||event.usage.calls<0) || event.usage.tokens!==undefined&&event.usage.tokens!==null&&(!Number.isSafeInteger(event.usage.tokens)||event.usage.tokens<0) || event.usage.minutes!==undefined&&event.usage.minutes!==event.secondsWork/60)throw Error('event-usage');
  }
  if (kind === 'gate' && !['pass','fail','invalid-criterion','inconclusive','infra'].includes(event.verdict)) throw Error('event-verdict');
  if (kind === 'settle' && (!(event.attemptId || event.parentId) || !['held','audit-reject','holdout-fail','integration-fault','farm-red','reverted'].includes(event.lateResult) || !['executor','check','split','assembly','gate','unattributed'].includes(event.cause))) throw Error('event-settle');
  return event;
}
module.exports = { CARD_SCHEMA, PLAN_SCHEMA, KINDS, schemaErrors, canonical, digest, inputsHash, writablePaths, workHash, sealCard, sealPlan, budgetEnvelope, owningOutputs, fileName, cardErrors, assertCard, executableErrors, assertExecutableCard, OUTCOMES, outcomeOf, usageOf, EVENT_FIELDS, assertEvent };
