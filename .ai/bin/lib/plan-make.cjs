'use strict';
const C = require('./plan-contract.cjs');
const G = require('./plan-graph.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { chooseCompletion, LIMITS } = require('./decompose-planner.cjs');
const { assemblyCapacity } = require('./decompose-services.cjs');
function forecastBackend() {
  const file = path.resolve(__dirname, '../../../tools/route/forecast.cjs');
  if (!fs.existsSync(file)) throw Error('planner-source-required; run make/forecast from a protocol source checkout');
  return require(file);
}
const same = (a,b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
function makePlan(task, facts, {root, routes, events = [], assembly = {}, replans = 0, schemaReturns = 0, now = Date.now(), executor} = {}) {
  const F = forecastBackend();
  if (facts.baseTree !== task.baseTree || facts.id !== task.id) throw Error('facts-mismatch; coordinator must collect facts for this task and base');
  const alternatives = [{mode:'whole', eligible:true, reason:'whole-control-required'},
    {mode:'split', eligible:false, reason:'split-controls-or-assembly-missing'}];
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
  const children = groups.map(group => controls.find(c => ['leaf','check'].includes(c.role) && same(c.writeScope,group) && canCheck(c)));
  const covered = new Set(children.filter(Boolean).flatMap(c => c.requirementIds));
  const splitOK = groups.length >= LIMITS.minChildren && groups.length <= LIMITS.maxChildren &&
    groups.every(g => g.length <= 3) && children.every(Boolean) &&
    children.every(c => c.budget.minutes <= LIMITS.perChildMinutes && (c.budget.tokens ?? 0) <= LIMITS.perChildTokens) &&
    task.requirements.every(r => covered.has(r.id)) && schemaReturns <= 2;
  const integrationTemplate = controls.find(c => c.role === 'integration' && canCheck(c));
  const {ready:readyAssembly,completion} = assemblyCapacity(assembly);
  const whole = controls.find(c => ['whole','leaf'].includes(c.role) && same(c.writeScope,paths) && canCheck(c) && task.requirements.every(r => c.requirementIds.includes(r.id)));
  const contextFits = rootForecast.perRoute.some(route => route.contextFits);
  const wholeArm = alternatives[0];
  wholeArm.eligible = paths.length <= 3 && contextFits;
  if (paths.length > 3) wholeArm.reason = 'whole-card-scope-exceeded';
  else if (!contextFits) wholeArm.reason = 'whole-card-context-exceeded';
  if (!integrationTemplate) return finish('whole','parent-acceptance-required',
    {nextAction:deferred('parent-acceptance-required',
      'check author must seal a role:check card with an independent error example and pin the protected parent acceptance in an integration card','check-author')});

  function candidate(mode, cards) {
    const id = task.id, byPath = new Map();
    const nodes = cards.map(c => ({...structuredClone(c), parent:id, base:facts.baseTree, role:mode === 'whole' ? 'whole' : c.role, deps:[]}));
    for (const c of nodes) for (const p of c.writeScope) byPath.set(p,c);
    const edges = [];
    for (const e of facts.dependencies) {
      const producer = byPath.get(e.producer), consumer = byPath.get(e.consumer);
      if (!producer || !consumer || producer === consumer) continue;
      const output = producer.outputs.find(o => o.ref === e.artifact);
      if (!output) return {reason:'missing-interface-contract'};
      if (!consumer.deps.includes(producer.id)) consumer.deps.push(producer.id);
      const input = consumer.inputs.find(i => i.ref === e.artifact);
      if (!input || input.contract !== output.contract) return {reason:'missing-interface-contract'};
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
      wholeAlternative:'Whole candidate', splitReason:'Split candidate',
      requirements:task.requirements.map(r => r.id), nodes:sealed, edges,
      coverage:sealed.flatMap(c => c.requirementIds.map(r => ({requirement:r,node:c.id,check:c.acceptance[0].id}))),
      waves:[['pending']], generated:facts.generated, integrationNode, budget, approval:null};
    const draft = G.validatePlan({...plan, workHash:C.digest('draft'),planHash:C.digest('draft')}, {root});
    if (!draft.ok) return {reason:'invalid-skeleton', errors:draft.errors};
    plan.waves = draft.levels;
    plan = C.sealPlan(plan);
    const validation = G.validateReady(plan, {root});
    if (!validation.ok) return {reason:'plan-not-ready', errors:validation.errors};
    const forecasts = [...plan.nodes,plan.integrationNode].map(c => F.forecast(c, facts,
      {routes, events, subjectKind:c.role === 'integration' ? 'integration' : 'child', oraclePlanned:'O2'}));
    const cost = completion ? F.completionCost(plan,forecasts,completion,{now,routes,events}) : null;
    return {plan, forecasts, cost, reason:cost ? 'estimated' : 'completion-estimate-unavailable'};
  }

  const candidates = [
    whole && alternatives[0].eligible ? candidate('whole',[whole]) : null,
    splitOK && readyAssembly ? candidate('split',children) : null,
  ];
  for (const [i,c] of candidates.entries()) {
    if (!c) continue;
    Object.assign(alternatives[i], {reason:c.reason, expectedSeconds:c.cost?.expectedSeconds ?? null,
      cost:c.cost ?? null});
    // A malformed whole candidate still requires repair. It cannot authorize a split.
    if (i === 1) alternatives[i].eligible = Boolean(c.plan);
  }
  const {mode,reason} = chooseCompletion(...alternatives);
  const selected = candidates[mode === 'whole' ? 0 : 1];
  if (!selected?.plan) {
    const checkCard = controls.find(c => c.role === 'check' && canCheck(c));
    const blockedOnEstimate = alternatives[1].eligible && !wholeArm.eligible;
    return finish(mode,reason,{errors:selected?.errors,
      nextAction:blockedOnEstimate ? deferred('parent-completion-estimate-required',
        'supply measured route, verification and integration outcomes for the feasible split') :
        wholeArm.reason === 'whole-card-context-exceeded' ? deferred(wholeArm.reason,
          'supply a route that can carry the whole context or establish a ready estimated split') :
        deferred(selected?.reason || 'behavioural-control-required',
          'check author must seal the missing whole behavioural control or repair the indicated plan fields','check-author'),
      ...(checkCard ? {checkCard} : {})});
  }
  const {complexity} = require('../../../tools/assign/complexity.cjs');
  const kind = {'code-fix':'author', 'code-new':'feature', docs:'document', test:'test',
    check:'test', review:'review', plan:'design'}[task.kind];
  const {tier} = complexity({packageId:task.id, kind, paths:paths.length ? paths : undefined});
  const plan = C.sealPlan({...selected.plan, completion:{class:rootForecast.features.class,project:rootForecast.features.project,tier,reason,
    wholeSeconds:alternatives[0].expectedSeconds ?? null,splitSeconds:alternatives[1].expectedSeconds ?? null}});
  const controlReceipts = [];
  for (const card of [...plan.nodes,plan.integrationNode]) {
    // The existing gate reads nodes: include assembly after its providers without changing its identity.
    const controlPlan = card.role !== 'integration' ? plan : C.sealPlan({...plan,nodes:[...plan.nodes,card]});
    const observed = require('./plan-gate.cjs').gate(controlPlan,card.id,{root,executor});
    if (!observed.ok) return finish(mode,'behavioural-control-not-established', {errors:observed.errors,
      nextAction:deferred('behavioural-control-not-established','check author must repair the reported base control or restore its isolated executor, then remake the plan','check-author')});
    controlReceipts.push(observed.receipt);
  }
  rootForecast = F.forecast(task,facts,{routes,events,oraclePlanned:'O2'});
  rootForecast.decision = {mode,reason,alternatives,planHash:plan.planHash};
  const forecasts = [rootForecast, ...selected.forecasts];
  return {ok:true,plan,decision:rootForecast.decision,forecasts,controlReceipts,assemblyPreflight:readyAssembly,
    nextAction:{actor:mode === 'split' ? 'coordinator' : 'author',resumeAction:'approve the exact plan hash, execute controls, then forecast each card again on its wave base'}};
}
module.exports = { makePlan };
