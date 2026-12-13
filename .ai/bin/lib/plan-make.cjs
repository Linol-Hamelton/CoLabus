'use strict';
const C = require('./plan-contract.cjs');
const G = require('./plan-graph.cjs');
const fs = require('node:fs');
const path = require('node:path');
function forecastBackend() {
  const file = path.resolve(__dirname, '../../../tools/route/forecast.cjs');
  if (!fs.existsSync(file)) throw Error('planner-source-required; run make/forecast from a protocol source checkout');
  return require(file);
}
const same = (a,b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
function makePlan(task, facts, {root, routes, events = [], assembly = {}, replans = 0, schemaReturns = 0, now = Date.now(), executor} = {}) {
  const F = forecastBackend();
  if (facts.baseTree !== task.baseTree || facts.id !== task.id) throw Error('facts-mismatch; coordinator must collect facts for this task and base');
  const alternatives = [{mode:'whole', eligible:true, reason:'one author preserves the parent behaviour'},
    {mode:'split', eligible:false, reason:'independent behavioural controls and assembly readiness are required'}];
  let rootForecast = F.forecast(task, facts, {routes, events});
  const finish = (mode, reason, extra = {}) => {
    rootForecast.decision = {mode, reason, alternatives};
    return {ok:false, decision:rootForecast.decision, forecasts:[rootForecast], ...extra};
  };
  const deferred = (reason, action, actor = 'planner') => ({action:'deferred', actor, reason, resumeAction:action,
    retryAt:new Date(now+60000).toISOString(), deadline:task.deadline || null});
  if (!Number.isSafeInteger(replans) || replans < 0 || !Number.isSafeInteger(schemaReturns) || schemaReturns < 0)
    throw Error('invalid-planning-counter; coordinator must restore the parent attempt counters');
  if (replans > 2) return finish('whole','replanning-budget-exhausted', {nextAction:deferred('replanning-budget-exhausted','owner must choose a whole-task envelope or close the task','owner')});
  const owned = new Set(facts.generated), paths = task.declaredPaths.filter(p => !owned.has(p));
  const controls = facts.controls;
  const canCheck = c => c && c.acceptance.length > 0 && c.acceptance.every(G.behaviouralCheck) &&
    c.protected.every(p => c.acceptance.every(a => Object.hasOwn(a.protectedHashes,p)));
  const groups = facts.groups.map(g => g.filter(p => !owned.has(p))).filter(g => g.length);
  let children = groups.map(group => controls.find(c => ['leaf','check'].includes(c.role) && same(c.writeScope,group) && canCheck(c)));
  const covered = new Set(children.filter(Boolean).flatMap(c => c.requirementIds));
  let splitOK = groups.length >= 2 && groups.every(g => g.length <= 3) && children.every(Boolean) &&
    task.requirements.every(r => covered.has(r.id)) && schemaReturns <= 2;
  const integrationTemplate = controls.find(c => c.role === 'integration' && canCheck(c));
  const readyAssembly = assembly.rights === true && assembly.generators === true && assembly.readers === true && assembly.trialMerge === true;
  splitOK = splitOK && !!integrationTemplate && readyAssembly;
  alternatives[1] = {mode:'split', eligible:splitOK, groups, reason:splitOK ? 'each component has its own behavioural control; assembly is ready' :
    'supply per-component controls, parent acceptance and assembly rights/generators/readers/trial merge'};
  const fits = rootForecast.perRoute.some(r => r.contextFits);
  const wholeFirst = paths.length <= 3 && fits;
  const mode = wholeFirst || !splitOK ? 'whole' : 'split';
  const reason = wholeFirst ? 'at-most-three-files-and-context-fits' : splitOK ? 'independently-checkable-components' : 'split-not-independently-checkable';
  if (mode === 'whole') {
    const whole = controls.find(c => ['whole','leaf'].includes(c.role) && same(c.writeScope,paths) && canCheck(c) && task.requirements.every(r => c.requirementIds.includes(r.id)));
    if (!whole) {
      const checkCard = controls.find(c => c.role === 'check' && canCheck(c));
      return finish(mode, reason, {nextAction:deferred('behavioural-control-required',
        'check author must seal a role:check card with an independent error example and positive control, then remake the whole plan','check-author'),
        ...(checkCard ? {checkCard} : {})});
    }
    children = [whole];
  }
  if (!integrationTemplate) return finish(mode,reason, {nextAction:deferred('parent-acceptance-required','check author must provide the protected parent acceptance in an integration card','check-author')});
  if (children.some(c => !c)) return finish('whole','invalid-cut', {nextAction:deferred('invalid-cut','planner must supply every component card or seal a whole card')});
  const id = task.id, byPath = new Map(), nodes = children.map(c => ({...structuredClone(c), parent:id, base:facts.baseTree, role:mode === 'whole' ? 'whole' : c.role, deps:[]}));
  for (const c of nodes) for (const p of c.writeScope) byPath.set(p,c);
  const edges = [];
  for (const e of facts.dependencies) {
    const producer = byPath.get(e.producer), consumer = byPath.get(e.consumer);
    if (!producer || !consumer || producer === consumer) continue;
    const output = producer.outputs.find(o => o.ref === e.artifact);
    if (!output) return finish('whole','missing-interface-contract', {nextAction:deferred('missing-interface-contract','planner must declare the provider output and consumer input contract, or seal a whole card')});
    if (!consumer.deps.includes(producer.id)) consumer.deps.push(producer.id);
    const input = consumer.inputs.find(i => i.ref === e.artifact);
    if (!input || input.contract !== output.contract) return finish('whole','missing-interface-contract', {nextAction:deferred('missing-interface-contract','planner must pin the same interface contract at both endpoints, or seal a whole card')});
    const edge = {producer:producer.id, consumer:consumer.id, artifact:e.artifact, schemaHash:C.digest(output.contract)};
    if (!edges.some(x => JSON.stringify(x) === JSON.stringify(edge))) edges.push(edge);
  }
  const sealed = nodes.map(C.sealCard);
  const integrationNode = C.sealCard({...structuredClone(integrationTemplate), parent:id, base:facts.baseTree,
    writeScope:[...new Set([...paths,...facts.generated,...integrationTemplate.writeScope])].sort(), deps:sealed.map(c => c.id).sort(),
    requirementIds:task.requirements.map(r => r.id)});
  const sums = sealed.reduce((a,c) => { a.minutes += c.budget.minutes; for (const u of ['tokens','calls']) if (c.budget[u] !== undefined) a[u] = (a[u] || 0)+c.budget[u]; return a; }, {minutes:0});
  const budget = task.budget || {children:sums, verification:{calls:1,minutes:1}, assembly:{...integrationNode.budget}, repair:{calls:1,minutes:1}};
  let plan = {schema:'plan/1', id, parent:task.parent || 'root', baseTree:facts.baseTree, mode,
    wholeAlternative:JSON.stringify(alternatives[0]), splitReason:JSON.stringify({reason,alternative:alternatives[1]}),
    requirements:task.requirements.map(r => r.id), nodes:sealed, edges,
    coverage:sealed.flatMap(c => c.requirementIds.map(r => ({requirement:r,node:c.id,check:c.acceptance[0].id}))),
    waves:[['pending']], generated:facts.generated, integrationNode, budget, approval:null};
  const draft = G.validatePlan({...plan, workHash:C.digest('draft'),planHash:C.digest('draft')}, {root});
  if (!draft.ok) return finish('whole','invalid-skeleton', {errors:draft.errors,
    nextAction:deferred('invalid-skeleton','planner must correct the exact reported fields; after two returns supply a whole card')});
  plan.waves = draft.levels;
  plan = C.sealPlan(plan);
  const validation = G.validateReady(plan, {root});
  if (!validation.ok) return finish(mode,reason, {errors:validation.errors,
    nextAction:deferred('plan-not-ready','planner must repair the reported checks, interface edges or verification/assembly/repair reserves and remake the plan')});
  const controlReceipts = [];
  for (const card of [...plan.nodes,plan.integrationNode]) {
    // The existing gate reads nodes: include assembly after its providers without changing its identity.
    const controlPlan = card.role !== 'integration' ? plan : C.sealPlan({...plan,nodes:[...plan.nodes,card]});
    const observed = require('./plan-gate.cjs').gate(controlPlan,card.id,{root,executor});
    if (!observed.ok) return finish('whole','behavioural-control-not-established', {errors:observed.errors,
      nextAction:deferred('behavioural-control-not-established','check author must repair the reported base control or restore its isolated executor, then remake the plan','check-author')});
    controlReceipts.push(observed.receipt);
  }
  rootForecast = F.forecast(task,facts,{routes,events,oraclePlanned:'O2'});
  rootForecast.decision = {mode,reason,alternatives};
  const forecasts = [rootForecast, ...[...plan.nodes,plan.integrationNode].map(c => F.forecast(c, facts,
    {routes, events, subjectKind:c.role === 'integration' ? 'integration' : 'child', oraclePlanned:'O2'}))];
  return {ok:true,plan,decision:rootForecast.decision,forecasts,controlReceipts,assemblyPreflight:readyAssembly,
    nextAction:{actor:mode === 'split' ? 'coordinator' : 'author',resumeAction:'approve the exact plan hash, execute controls, then forecast each card again on its wave base'}};
}
module.exports = { makePlan };
