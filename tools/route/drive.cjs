#!/usr/bin/env node
'use strict';
// The coordinator owns one shared ledger. Never reclaim an unfinished dispatch.
const fs=require('node:fs');
const path=require('node:path');
// Host registry overlays are loaded only when reserving, never by pilot closure.
const HOST_ROUTES_MODULE=path.join(__dirname,'..','operator-knowledge','host-routes.cjs');
const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const C=require('../../.ai/bin/lib/plan-contract.cjs');
const safe=require('../../.ai/bin/lib/path-safe.cjs');
const L=require('./attempt-ledger.cjs');
const R=require('./router.cjs');
const F=require('../exec/files.cjs');
const E=require('../exec/endpoints.cjs');
const identity=require('./card.cjs').identity;
const B=require('./outcome-bank.cjs');
const X=require('../../.ai/bin/lib/check-executors.cjs');
function transaction(file,fn) {
  const root=path.dirname(path.resolve(file)), lock=path.basename(file)+'.dispatch-lock';
  if(!safe.realInside(root,lock,{refuseHardlinks:true}).ok || require('../../.ai/bin/lib/protected-paths.cjs').isProtectedPath(root,{mode:'segment'}) || root.startsWith('\\\\'))throw Error('ledger-path; use a local coordinator ledger');
  let fd;
  try {fd=fs.openSync(path.join(root,lock),'wx');}catch(e){if(e.code==='EEXIST')return null;throw e;}
  const held=fs.fstatSync(fd,{bigint:true});
  try{return fn(L.read(file));}finally{
    const named=fs.lstatSync(path.join(root,lock),{bigint:true});fs.closeSync(fd);
    if(named.ino!==held.ino||named.dev!==held.dev||named.isSymbolicLink())throw Error('lock-changed; operator must reconcile');
    fs.unlinkSync(path.join(root,lock));
  }
}
function windowState(events,group,policy,now) {
  if(!policy)return {remaining:null,limit:null,retryAt:now+60000};
  const decisions=events.filter(e=>e.schema==='decision/1'&&e.routeKey&&e.limitGroup===group);
  const attempts=new Map(events.filter(e=>e.schema==='attempt/1').map(e=>[e.attemptId,e]));
  const failures=decisions.filter(d=>attempts.get(d.attemptId)?.infrastructure?.quotaRefused);
  const start=now-policy.seconds*1000;
  let limit=policy.calls,streak=0;
  const day=86400000,days=[...new Set(decisions.map(d=>Math.floor(d.input.now/day)))].filter(n=>n<=Math.floor(now/day)).sort((a,b)=>a-b);
  let previous=null;
  for(const n of days) {
    if(previous!==null&&n!==previous+1)streak=0;
    previous=n;
    const refused=failures.filter(d=>Math.floor(d.input.now/day)===n).length;
    if(refused){limit=Math.max(0,limit-refused*(policy.quotaPenalty??0));streak=0;}
    else if(n<Math.floor(now/day) && decisions.some(d=>Math.floor(d.input.now/day)===n && attempts.has(d.attemptId))) {
      streak++;
      if(policy.cleanDays&&streak>=policy.cleanDays){limit=Math.min(policy.ceiling,limit+1);streak=0;}
    }else if(n<Math.floor(now/day))streak=0;
  }
  const counted=decisions.filter(d=>d.input.now>start || !attempts.has(d.attemptId));
  const used=counted.reduce((n,d)=>n+(attempts.get(d.attemptId)?.usage.calls??d.budgetLease.calls),0);
  return {remaining:Math.max(0,limit-used),limit,used,retryAt:counted.length?Math.max(now+1000,Math.min(...counted.map(d=>d.input.now))+policy.seconds*1000):now+60000};
}
function history(events,card,shadow=false,{exactReceipt=false,admission}={}) {
  const decisions=events.filter(e=>e.schema==='decision/1'&&Boolean(e.shadow)===shadow&&identity(e.input.card)===identity(card)&&e.routeKey &&
    (!admission || B.boundPilotAdmission(events,{parentId:card.parent,decision:e,card})));
  return decisions.map(d=>{
    const a=events.find(e=>e.schema==='attempt/1'&&e.attemptId===d.attemptId);
    const gate=events.filter(e=>e.schema==='gate/1'&&e.attemptId===d.attemptId).at(-1);
    const late=require('./outcome-bank.cjs').defect(events,d.attemptId);
    const result=!a?'pending':late?'pending':gate?.verdict==='pass'?'accepted':gate?.verdict==='fail'?'acceptance-fail':
      gate?.verdict==='inconclusive'?'pending':gate?.verdict==='invalid-criterion'?'invalid-criterion':a.rawOutcome;
    return {route:d.routeKey,attemptId:d.attemptId,result,evidence:d.input.evidence||'initial',workHash:exactReceipt?d.workHash:card.workHash,
      tokens:a?a.usage.tokens??null:d.budgetLease.tokens,calls:a?.usage.calls??d.budgetLease.calls,
      seconds:a?.secondsWork??d.budgetLease.minutes*60,gate:gate?{verdict:gate.verdict,checkedHash:gate.checkedHash,ref:C.digest(gate)}:null};
  });
}
function pilotUsage(events,pilot,now) {
  const attempts = new Map();
  for (const attempt of events.filter(e=>e.schema==='attempt/1')) {
    attempts.set(attempt.attemptId, attempts.has(attempt.attemptId) ? null : attempt);
  }
  const seen = new Set();
  const usage = {launches:0,strong:0};
  for (const decision of events) {
    // The router input carries the dispatch role and defaults to author for older records.
    if (decision.schema !== 'decision/1' || !decision.routeKey ||
        !R.pilotTask(pilot,decision.workHash,decision.input?.role,decision.shadow || decision.input?.shadow)) continue;
    const at = decision.input?.now;
    if (!Number.isSafeInteger(at) || at < 0 || at > now) return null;
    if (at < pilot.from || at >= pilot.until) continue;
    if (seen.has(decision.attemptId) || attempts.get(decision.attemptId) === null) return null;
    seen.add(decision.attemptId);
    const attempt = attempts.get(decision.attemptId);
    const routes = decision.input.ladder?.routes;
    const strength = Array.isArray(routes) ? routes.find(r=>r?.id===decision.routeKey)?.strength : null;
    if (strength !== 'strong' && strength !== 'ordinary' ||
        attempt && (attempt.decisionId !== decision.decisionId || attempt.actualRouteKey !== decision.routeKey)) return null;
    // Strong reservations retain their charge when launch status is ambiguous.
    if (strength === 'ordinary' && (!attempt || attempt.usage.calls === 0)) continue;
    if (strength === 'ordinary' && !Number.isSafeInteger(attempt.usage.calls)) return null;
    // Charge an unverified launch at the upper bound without inventing a served model.
    usage.launches++;
    if (strength === 'strong' || attempt.rawOutcome === 'model-mismatch' ||
        typeof attempt.actualModel !== 'string' || attempt.actualModel !== decision.requestedModel) usage.strong++;
  }
  return usage;
}
function wait(card,now,reason,resumeAction,actor='coordinator',retryAt=now+60000) {
  return {action:'deferred',reason,task:card.id,retryAt,deadline:null,actor,resumeAction};
}
function reserve({root,card,ledger,pilotPlan,ladder=R.DEFAULT_LADDER,budgets=R.DEFAULT_BUDGETS,now=Date.now(),live={},registryFile,
    contextTokens=0,requiredTools=['write'],role='author',authors=[],authorization={},evidence='initial',killSwitch=false,parentBudget=card.budget,shadow=false}) {
  ladder=require(HOST_ROUTES_MODULE).forRoot(ladder,root);
  C.assertCard(card,{root});R.config(ladder,budgets);
  if(typeof shadow!=='boolean')throw Error('shadow-input; operator must pass a boolean shadow flag');
  const result=transaction(ledger,events=>{
    const pilot = X.pilotManifest(root);
    const dispatch = {root,pilot,card,pilotPlan,authorization,now};
    const {required,admission} = role==='author' ? B.pilotDispatch(events,dispatch) : {};
    if (required && !admission) return pilotWait(card,now);
    if (admission) authorization = {...authorization,pilotPlanBase:admission.base,pilotCardBase:card.base,
      pilotAuthorFamily:require('../../.ai/bin/lib/lineage-family.cjs').modelFamily(admission.author)};
    const inPilot = Boolean(R.pilotTask(budgets.pilot,card.workHash,role,shadow));
    const attempts=history(events,card,shadow,{exactReceipt:inPilot,admission}),pending=events.filter(e=>e.schema==='decision/1'&&e.routeKey&&!events.some(a=>a.schema==='attempt/1'&&a.attemptId===e.attemptId));
    const quota=Object.fromEntries(Object.entries(budgets.windows||{}).map(([group,p])=>{
      const state=windowState(events,group,p,now);
      if(role==='author'&&state.limit!==null)state.remaining=Math.max(0,state.remaining-Math.ceil(state.limit*(budgets.reserveFraction??0)));
      return [group,state];
    }));
    const state=structuredClone(live);
    const observed={};
    for(const a of events.filter(e=>e.schema==='attempt/1')) {
      const d=events.find(e=>e.schema==='decision/1'&&e.attemptId===a.attemptId);
      if(d)observed[d.routeKey]=R.noteHealth(observed[d.routeKey],{result:a.rawOutcome},d.input.now,budgets.health);
    }
    for(const [id,health]of Object.entries(observed))if(health.cooldownUntil>now)state[id]=health;
    // A native command declaration is registry data, never an assignment for a card.
    for(const route of ladder.routes) {
      if(route.billing==='subscription'&&!route.contract)state[route.id]={status:'disabled'};
      if(route.billing==='local') {
        const endpoint=registryFile?E.load(registryFile).endpoints.find(e=>e.id===route.id):null;
        if(!endpoint||endpoint.model!==route.model||!E.available(endpoint,new Date(now)))state[route.id]={status:'disabled'};
        else if(pending.some(d=>d.slotLease?.resources.some(r=>E.resources(endpoint).includes(r))))state[route.id]={status:'busy'};
      }
      if(pending.some(d=>d.slotLease?.root===root))state[route.id]={status:'busy'};
      const p=budgets.windows?.[route.limitGroup];
      if(p&&(p.onlyRole&&p.onlyRole!==role||p.onlyRisk&&p.onlyRisk!==card.risk))state[route.id]={status:'disabled'};
    }
    const outcomes=B.outcomes(events);
    const eligibleLadder={...ladder,routes:ladder.routes.map(r=>({...r,
      ...(r.billing==='local'?{writeAllowed:shadow||r.writeAllowed===true,
        writeAdmissions:Object.fromEntries(r.efforts.map(e=>[e,shadow||B.writeAdmission(events,{routeKey:r.id,model:r.model,kind:card.kind,effort:e}).allowed]))}:{} )}))};
    if(shadow)for(const r of ladder.routes)if(r.billing!=='local')state[r.id]={status:'disabled'};
    const startedAt=events.find(e=>e.schema==='decision/1'&&identity(e.input.card)===identity(card))?.input.now??now;
    const windowUsage = inPilot ? {pilotUsage:pilotUsage(events,budgets.pilot,now)} : {};
    const record=R.decisionRecord({card,now,startedAt,live:state,outcomes,attempts,evidence,ladder:eligibleLadder,budgets,quota,shadow,...windowUsage,
      contextTokens,requiredTools,role,authors,authorization,killSwitch});
    record.shadow=shadow;
    if(record.routeKey) {
      const route=ladder.routes.find(r=>r.id===record.routeKey),parent=card.parent;
      const familyReservations=events.filter(d=>d.schema==='decision/1'&&d.routeKey&&d.parent===parent);
      for(const unit of ['calls','tokens','minutes']) if(parentBudget[unit]!==undefined) {
        const spent=familyReservations.reduce((total,d)=>{
          const a=events.find(a=>a.schema==='attempt/1'&&a.attemptId===d.attemptId);
          return total+(a?(unit==='minutes'?a.secondsWork/60:a.usage[unit]??d.budgetLease[unit]):d.budgetLease[unit]);
        },0);
        if(spent+record.budgetLease[unit]>parentBudget[unit])return wait(card,now,'parent-budget',
          'redistribute the declared parent envelope with --parent-budget or ask owner to reduce the work','owner');
      }
      const prior=events.filter(d=>d.schema==='decision/1'&&d.routeKey&&d.parent===parent&&d.strength==='strong');
      const used=prior.reduce((n,d)=>n+(events.find(a=>a.schema==='attempt/1'&&a.attemptId===d.attemptId)?.usage.calls??d.budgetLease.calls),0);
      const limit=(budgets.parentStrongCalls??2)-(role==='author'?Math.ceil((budgets.parentStrongCalls??2)*(budgets.reserveFraction??0)):0);
      if(route.strength==='strong' && used+record.budgetLease.calls>limit)
        return wait(card,now,'parent-reserve','redistribute the parent verification/assembly reserve with the owner','owner');
      const endpoint=route.billing==='local'?E.load(registryFile).endpoints.find(e=>e.id===route.id):null;
      record.slotLease={root,resources:endpoint?E.resources(endpoint):['client:'+route.limitGroup],expiresAt:now+record.budgetLease.minutes*60000};
      record.budgetLease={...record.budgetLease,parent,window:route.limitGroup,reservedAt:now};
      record.parent=parent;record.parentBudget=parentBudget;record.limitGroup=route.limitGroup;record.strength=route.strength;
    }
    L.append(ledger,record, current=>{
      if (admission && !B.pilotDispatch(current,dispatch).admission) throw Error('pilot-admission-required');
    });
    return record;
  });
  return result||wait(card,now,'coordinator-busy','retry the atomic ledger reservation');
}
const pilotWait = (card,now) => wait(card,now,'pilot-admission-required',
  'qualify the frozen parent plan and supply its admission hash before dispatch or recovery');
function git(root,args,input,env={}) {
  const r=spawnSync('git',['-C',root,...args],{encoding:'utf8',input,timeout:60000,maxBuffer:200000,windowsHide:true,
    env:require('../../.ai/bin/repo-paths.cjs').closedGitEnv(process.env,env)});
  if(r.error||r.status!==0)throw Error('git-unavailable; restore Git access and reconcile the retained reservation');
  return r.stdout.trim();
}
function candidate(root,card) {
  F.mkdir(root,'.ai/runtime/route-indexes');
  const index=path.join(root,'.ai/runtime/route-indexes',crypto.randomUUID()+'.index'),env={GIT_INDEX_FILE:index};
  git(root,['read-tree',card.base],undefined,env);
  git(root,['add','--',...C.writablePaths(card)],undefined,env);
  const tree=git(root,['write-tree'],undefined,env);
  return git(root,['-c','user.name=Route Coordinator','-c','user.email=route@example.invalid','commit-tree',tree,'-p',card.base],
    'Retain micro-task candidate for immutable acceptance\n',env);
}
function preflight(root,card,executor) {
  const zero={calls:0,minutes:0};
  const plan=C.sealPlan({schema:'plan/1',id:card.parent,parent:'route-root',baseTree:card.base,mode:'whole',
    wholeAlternative:'Execute the sealed card without a split',splitReason:'No split requested by this dispatch',requirements:card.requirementIds,
    nodes:[card],edges:[],coverage:card.requirementIds.map(requirement=>({requirement,node:card.id,check:card.acceptance[0].id})),
    waves:[[card.id]],integrationNode:C.sealCard({...card,id:card.id+'.integration',role:'integration'}),generated:[],
    budget:{children:card.budget,verification:zero,assembly:card.budget,repair:zero},approval:null});
  return require('../../.ai/bin/lib/plan-gate.cjs').gate(plan,card.id,{root,executor});
}
function finish({ledger,record,result,execution,outputTree=null,readings=[]}) {
  const card=record.input.card,raw=result.rawOutcome||result.exitReason;
  C.outcomeOf(raw);
  const checkedHash=execution?.treeHash||C.digest({outputTree,diff:result.diff||''});
  const actualModel=Object.hasOwn(result,'actualModel')?result.actualModel:record.billing==='local'?result.model:null;
  let gate;
  if(execution)gate=execution.gateVerdict==='pass'?require('../../.ai/bin/lib/check-executors.cjs').resultGate({execution,checkedHash,
    authors:[actualModel||'unknown'],readings,risk:card.risk}):{verdict:execution.gateVerdict,reason:execution.reason};
  const usage=result.usage||C.usageOf({...result,exitReason:raw},card.budget).usage;
  const a={schema:'attempt/1',attemptId:record.attemptId,decisionId:record.decisionId,actualRouteKey:record.routeKey,
    actualModel,observedEffort:result.observedEffort||'unknown',inputHashes:{workHash:card.workHash,inputsHash:card.inputsHash},
    outputTree,rawOutcome:gate?.verdict==='pass'?'accepted':gate?.verdict==='fail'?'acceptance-fail':raw==='accepted'?'pending':raw,
    secondsToFirst:result.secondsToFirst??null,secondsWork:result.seconds,usage,infrastructure:{shadow:Boolean(record.shadow),quotaRefused:raw==='endpoint-http-429',retryAt:record.input.now+60000},
    writerLineage:[actualModel||'unknown']};
  const done=transaction(ledger,events=>{
    const binding=record.input.authorization;
    if ((binding?.pilotAdmissionHash!==undefined || B.isPilotParent(events,{parentId:card.parent})) &&
        !B.boundPilotAdmission(events,{parentId:card.parent,decision:record})) throw Error('pilot-admission-required');
    L.append(ledger,a);
    if(gate)L.append(ledger,{schema:'gate/1',attemptId:a.attemptId,base:card.base,checkedHash,oracleHash:record.gatePolicyHash,
      scope:card.writeScope,before:card.base,after:outputTree,verdict:gate.verdict,reason:gate.reason,oracleObserved:execution.oracleObserved||'O0',
      readerIdentity:readings.map(r=>r.model),findings:[],execution});
    if(gate?.verdict==='pass'&&!record.shadow)L.append(ledger,{schema:'settle/1',attemptId:a.attemptId,lateResult:'held',cause:'executor',
      source:{gate:checkedHash},confidence:1,supersedes:null});
    return {attempt:a,gate};
  });
  if(!done)throw Error('settlement-busy; reconcile this retained attempt before dispatching again');
  return done;
}
async function step(options) {
  const root=fs.realpathSync(options.root),card=options.card,now=options.now??Date.now();
  if(!options.ledger)throw Error('ledger-required; operator must name the shared host coordinator ledger');
  if(options.role&&options.role!=='author')return wait(card,now,'role-executor-required',
    'use the independent reading executor and resume the retained candidate with --readings');
  C.assertCard(card,{root});
  if(git(root,['rev-parse','HEAD'])!==card.base || git(root,['status','--porcelain','--untracked-files=no']))
    return wait(card,now,'baseline-dirty','provide an isolated clean checkout at the sealed card base');
  const events=L.read(options.ledger);
  const dispatch={...options,root,card,now,pilot:X.pilotManifest(root)};
  const {required,admission}=B.pilotDispatch(events,dispatch);
  if (required && !admission) return pilotWait(card,now);
  const retainedProof=(current,attemptId)=>{
    const decision=current.find(e=>e.schema==='decision/1'&&e.attemptId===attemptId);
    return !required || decision && B.boundPilotAdmission(current,{parentId:card.parent,now,decision,card});
  };
  const retained=events.findLast(e=>e.schema==='attempt/1'&&!e.infrastructure?.shadow&&e.outputTree&&events.some(d=>d.schema==='decision/1'&&d.attemptId===e.attemptId&&identity(d.input.card)===identity(card)));
  const oldGate=retained&&events.filter(e=>e.schema==='gate/1'&&e.attemptId===retained.attemptId).at(-1);
  if(!options.shadow&&oldGate&&['inconclusive','infra'].includes(oldGate.verdict) && (options.readings?.length||options.checkExecutor)) {
    if (!retainedProof(events,retained.attemptId)) return pilotWait(card,now);
    const execution=require('../../.ai/bin/lib/accept-run.cjs').acceptRun({root,card,result:retained.outputTree,executor:options.checkExecutor});
    const checkedHash=execution.treeHash||oldGate.checkedHash;
    const gate=execution.gateVerdict==='pass'?require('../../.ai/bin/lib/check-executors.cjs').resultGate({execution,checkedHash,
      authors:retained.writerLineage,readings:options.readings||[],risk:card.risk}):{verdict:execution.gateVerdict,reason:execution.reason};
    const next={...oldGate,checkedHash,verdict:gate.verdict,reason:gate.reason,execution,supersedes:C.digest(oldGate),readerIdentity:(options.readings||[]).map(r=>r.model)};
    const saved=transaction(options.ledger,current=>{
      if (!retainedProof(current,retained.attemptId)) throw Error('pilot-admission-required');
      L.append(options.ledger,next,latest=>{
        if (!retainedProof(latest,retained.attemptId)) throw Error('pilot-admission-required');
      });
      if(gate.verdict==='pass')L.append(options.ledger,{schema:'settle/1',attemptId:retained.attemptId,lateResult:'held',cause:'executor',source:{gate:checkedHash},confidence:1,supersedes:null});
      return true;
    });
    if(!saved)return wait(card,now,'settlement-busy','retry the retained gate with --readings; never redispatch this attempt');
    return gate.verdict==='pass'?{action:'accepted',attemptId:retained.attemptId,outputTree:retained.outputTree}:
      wait(card,now,gate.verdict,'provide an independent reading with --readings or the trusted isolated check executor');
  }
  const readiness=preflight(root,card,options.checkExecutor);
  if(!readiness.ok)return {...wait(card,now,readiness.verdict||'invalid-criterion',
    'return the pinned check to its author or provide its trusted isolated executor before dispatch','check-author'),details:readiness.errors};
  const before=F.snapshot(root,C.writablePaths(card));
  const record=reserve({...options,root,now});
  if(record.schema!=='decision/1')return record;
  if(record.nextAction==='stop'&&record.decision.reason==='accepted') {
    const current=L.read(options.ledger);
    const prior=current.findLast(e=>e.schema==='attempt/1'&&record.input.attempts.some(a=>a.result==='accepted'&&a.attemptId===e.attemptId));
    if (required && (!prior || !retainedProof(current,prior.attemptId))) return pilotWait(card,now);
    if(record.shadow)return {action:'shadow-recorded',attemptId:prior?.attemptId,outputTree:prior?.outputTree};
    return {action:'accepted',reason:'accepted',attemptId:prior?.attemptId,outputTree:prior?.outputTree};
  }
  if(record.nextAction!=='try')return record.decision;
  const route=record.input.ladder.routes.find(r=>r.id===record.routeKey),decision=record.decision;
  let result,execution,outputTree,proposal;
  try {
    if(decision.probe) {
      if(route.billing!=='local')throw Error('native-probe-unavailable');
      const endpoint=E.load(options.registryFile).endpoints.find(e=>e.id===route.id);
      const probe=await E.probe(endpoint,{timeoutS:decision.probe.timeoutS,env:options.env||process.env});
      if(!probe.ok)throw Error(probe.reason);
    }
    result=await require('../exec/run.cjs').execute({root,card,route:{...route,type:route.billing,effort:decision.effort},
      registryFile:options.registryFile,deferAcceptance:true,env:options.env||process.env,
      notes:JSON.stringify(record.input.attempts).slice(-8000),budget:{tokens:decision.tokenLimit,timeoutMs:decision.timeoutS*1000,
        turns:route.billing==='subscription'?1:Math.min(12,card.budget.calls??1)},clientContext:options.clientContext});
    proposal=F.snapshot(root,C.writablePaths(card));
    if(['pending','accepted','acceptance-fail'].includes(result.rawOutcome)) {
      outputTree=candidate(root,card);
      execution=require('../../.ai/bin/lib/accept-run.cjs').acceptRun({root,card,result:outputTree,executor:options.checkExecutor});
    }
  }catch(e){
    const raw=Object.hasOwn(C.OUTCOMES,e.message)?e.message:'infra-fail';
    // A dispatched native call with unknown termination retains its full call bound.
    result=result||{exitReason:raw,rawOutcome:raw,model:route.model,tokens:{total:0},calls:0,turns:0,seconds:0,diff:''};
    execution={gateVerdict:'infra',reason:e.message,oracleObserved:'O0'};
  }
  const completed=finish({ledger:options.ledger,record,result,execution,outputTree,readings:options.readings});
  // Retain every proposal in Git objects; restore only files whose exact bytes we observed.
  const after=F.snapshot(root,C.writablePaths(card));
  if(proposal && JSON.stringify(after)!==JSON.stringify(proposal))
    return wait(card,Date.now(),'concurrent-change','retain the candidate and reconcile changed checkout bytes; do not restore over another writer');
  for(const [name,text] of Object.entries(before)) {
    if(text===null&&after[name]!==null)continue; // Creation is retained for explicit operator cleanup, never deleted here.
    if(text!==null&&after[name]!==text)F.write(root,name,text);
  }
  if(record.shadow)return {action:'shadow-recorded',attemptId:record.attemptId,outputTree,verdict:completed.gate?.verdict||'infra',
    actor:'auditor',resumeAction:'independently audit the retained tree and append settle/1; never merge a shadow candidate'};
  if(completed.gate?.verdict==='pass')return {action:'accepted',attemptId:record.attemptId,outputTree};
  const reason=completed.gate?.verdict||result.rawOutcome;
  if(completed.gate?.verdict==='fail' || !execution&&['cooldown','next-route','retry-peer'].includes(C.outcomeOf(result.rawOutcome).action))
    return {action:'continue',attemptId:record.attemptId,outputTree,evidence:C.digest(completed.gate||completed.attempt)};
  return {...wait(card,Date.now(),reason,completed.gate?.verdict==='invalid-criterion'?
    'return the pinned check to its author, reseal it, then retry':'resume the retained candidate gate or request the next lawful route'),attemptId:record.attemptId,outputTree};
}
async function drive(options) {
  const max=options.budgets?.maxAttempts||R.DEFAULT_BUDGETS.maxAttempts;
  let current={...options};
  for(let i=0;i<max;i++) {
    const result=await step(current);
    if(result.action!=='continue')return result;
    current={...current,evidence:result.evidence,now:undefined};
  }
  return wait(options.card,Date.now(),'attempt-budget','ask owner to redistribute the envelope or reduce the work','owner');
}
async function main(argv) {
  const opts={};
  if(argv.length%2)throw Error('usage; pass --root DIR --card FILE --ledger FILE [--ladder FILE --budgets FILE --endpoints FILE --live FILE]');
  for(let i=0;i<argv.length;i+=2){if(!['--root','--card','--ledger','--ladder','--budgets','--endpoints','--live','--readings','--parent-budget','--shadow','--pilot-plan-hash','--pilot-admission'].includes(argv[i])||opts[argv[i]])throw Error('invalid-option; use named drive options once');opts[argv[i]]=argv[i+1];}
  if(opts['--shadow']!==undefined&&opts['--shadow']!=='true')throw Error('shadow-input; operator must pass --shadow true for an isolated local trial');
  const { decode }=require('../../.ai/bin/lib/text-safe.cjs');
  const json=file=>{
    const input=decode(fs.readFileSync(file),{bom:'refuse',crlf:'normalise'});
    if (!input.ok) throw Error('invalid-input-encoding');
    return X.parsePilotJson(input.text);
  };
  const result=await drive({root:path.resolve(opts['--root']||'.'),card:json(opts['--card']),ledger:opts['--ledger'],
    ladder:opts['--ladder']?json(opts['--ladder']):undefined,budgets:opts['--budgets']?json(opts['--budgets']):undefined,
    live:opts['--live']?json(opts['--live']):undefined,readings:opts['--readings']?json(opts['--readings']):[],registryFile:opts['--endpoints'],
    parentBudget:opts['--parent-budget']?json(opts['--parent-budget']):undefined,shadow:opts['--shadow']==='true',
    authorization:{...(opts['--pilot-plan-hash'] ? {pilotPlanHash:opts['--pilot-plan-hash']} : {}),
      ...(opts['--pilot-admission'] ? {pilotAdmissionHash:opts['--pilot-admission']} : {})}});
  console.log(R.canonical(result));return ['accepted','shadow-recorded'].includes(result.action)?0:result.action==='deferred'?3:1;
}
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2)))main(process.argv.slice(2)).then(code=>{process.exitCode=code;}).catch(e=>{console.error('drive-refused: '+e.message+'; operator must repair input and reconcile any reserved attempt');process.exitCode=2;});
module.exports={drive,step,reserve,finish,history,windowState,transaction,candidate,preflight,main};
