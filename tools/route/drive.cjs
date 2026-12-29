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
// A busy ledger is null, and the caller hears through seen what the lock was. Nothing here keeps a paid result:
// finish puts it on disk before the first look at the lock, so every answer of this function finds it there.
const foreign=root=>require('../../.ai/bin/lib/protected-paths.cjs').isProtectedPath(root,{mode:'segment'}) || root.startsWith('\\\\');
function transaction(file,fn,seen=()=>{}) {
  const root=path.dirname(path.resolve(file)), lock=path.basename(file)+'.dispatch-lock';
  const guard=safe.realInside(root,lock,{refuseHardlinks:true});
  // A lock that its run is removing right now reads as gone or as moved out of its folder: the ledger is busy, the path is not refused.
  const leaving=!guard.ok && ['unreadable','reparse'].includes(guard.reason) && !guard.detail.startsWith('root:');
  if(!guard.ok && !leaving || foreign(root))throw Error('ledger-path; use a local coordinator ledger');
  if(leaving){seen(guard.reason+' ('+guard.detail+')');return null;}
  let fd;
  try {fd=fs.openSync(path.join(root,lock),'wx');}catch(e){
    if(!L.LOCKED.includes(e.code))throw e;
    seen(e.code!=='EEXIST'?'not opened ('+e.code+')':guard.type==='dir'?'a folder':'held');return null;
  }
  const held=fs.fstatSync(fd,{bigint:true});
  try{return fn(L.read(file));}finally{
    const named=fs.lstatSync(path.join(root,lock),{bigint:true});fs.closeSync(fd);
    if(named.ino!==held.ino||named.dev!==held.dev||named.isSymbolicLink())throw Error('lock-changed; operator must reconcile');
    fs.unlinkSync(path.join(root,lock));
  }
}
const SETTLE_WAIT_MS=15000;
// The lock of another run is held for one short write. Repeat the action until it is done or the bound is over (null).
// Every repeated action is a set of ledger rows with their own keys, so a second delivery writes nothing.
function patiently(action,waitMs=SETTLE_WAIT_MS,seen=()=>{}) {
  const end=performance.now()+waitMs;
  for(;;) {
    try{const done=action();if(done!==null)return done;}
    catch(e){if(e.message!=='ledger-busy'&&!L.LOCKED.includes(e.code))throw e;seen(e.message==='ledger-busy'?'held by a writer':'not opened ('+e.code+')');}
    const left=end-performance.now();
    if(left<=0)return null;
    L.pause(left);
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
    const {attempt:a,gate,result,budgetRefusal}=L.attemptState(events,d.attemptId);
    return {route:d.routeKey,attemptId:d.attemptId,result,...(budgetRefusal?{budgetRefusal}:{}),evidence:d.input.evidence||'initial',workHash:exactReceipt?d.workHash:card.workHash,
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
function answer(card,now,state) {
  const {attempt,gate,action,reason}=state;
  const binding=attempt?{attemptId:attempt.attemptId,outputTree:attempt.outputTree}:{attemptId:state.attemptId};
  if(state.budgetRefusal)return {...wait(card,now,reason,
    'ask the budget owner for a recorded resolution; retain the paid attempt and its charge','owner'),...binding};
  if(action==='accepted')return {action,reason,...binding};
  if(action==='shadow-recorded')return {action,...binding,verdict:reason,actor:'auditor',
    resumeAction:'independently audit the retained tree and append settle/1; never merge a shadow candidate'};
  if(action==='continue')return {action,...binding,evidence:C.digest(gate||attempt)};
  const resume=reason==='invalid-criterion'?'return the pinned check to its author, reseal it, then retry':
    reason==='settlement-conflict'?'ask the operator to reconcile the existing settlement with the exact passing gate':
    reason==='audit-rejected'?'replan with the recorded audit; the retained result was taken back after its check':
    state.next==='settle'?'repeat the command; it writes the settlement of the recorded passing gate':
    state.next==='check'?'repeat the command; it runs the check of the retained candidate again and never calls the client twice':
    state.next==='reading'?'repeat the command with an independent reading in --readings; the retained candidate is never dispatched again':
    state.result==='pending'?'reconcile the reservation: its run has not recorded a result tree':
    'repeat the command for the next lawful route';
  return {...wait(card,now,reason,resume),...binding};
}
// The records of a card speak before its checkout is read, and once more under the lock that reserves a call.
// Refused by the records alone: a dispatch of this work outside the admission of its pilot parent, and a call over its envelope.
function refusedByRecords(events,{card,now,shadow=false,authorization={},pilot}) {
  if(pilot) {
    const bound=proof=>B.boundPilotAdmission(events,{parentId:card.parent,now:Math.max(now,Date.now()),...proof});
    // Only an author call carries the admission; a record without a role is one.
    const mine=events.filter(e=>e.schema==='decision/1'&&e.routeKey&&Boolean(e.shadow)===shadow&&(e.input.role??'author')==='author'&&
      e.input.card.parent===card.parent&&identity(e.input.card)===identity(card));
    if(!bound({admissionHash:authorization.pilotAdmissionHash??null,planHash:authorization.pilotPlanHash??null}) ||
        mine.some(decision=>!bound({decision})))return pilotWait(card,now);
  }
  const refused=history(events,card,shadow,{admission:pilot}).find(a=>a.budgetRefusal);
  return refused?answer(card,now,L.attemptState(events,refused.attemptId)):null;
}
// The attempt that speaks for the card: an accepted one, else the last that still waits.
function standing(events,card,shadow,pilot) {
  const states=history(events,card,shadow,{admission:pilot}).map(a=>L.attemptState(events,a.attemptId));
  return states.findLast(s=>s.action==='accepted')||states.findLast(s=>s.result==='pending');
}
function reserve({root,card,ledger,pilotPlan,ladder=R.DEFAULT_LADDER,budgets=R.DEFAULT_BUDGETS,now=Date.now(),live={},registryFile,taskSeconds,
    contextTokens=0,requiredTools=['write'],role='author',authors=[],authorization={},evidence='initial',killSwitch=false,parentBudget=card.budget,shadow=false}) {
  ladder=require(HOST_ROUTES_MODULE).forRoot(ladder,root);
  C.assertCard(card,{root});R.config(ladder,budgets);
  if(taskSeconds!==undefined) {
    if(taskSeconds<1)return wait(card,now,'task-budget','reconcile the spent time before another attempt','owner');
    budgets={...budgets,maxTaskSeconds:Math.min(budgets.maxTaskSeconds,Math.floor(taskSeconds))};
  }
  if(typeof shadow!=='boolean')throw Error('shadow-input; operator must pass a boolean shadow flag');
  let lockRead='free';
  const result=transaction(ledger,events=>{
    const pilot = X.pilotManifest(root);
    const dispatch = {root,pilot,card,pilotPlan,authorization,now};
    const {required,admission} = role==='author' ? B.pilotDispatch(events,dispatch) : {};
    if (required && !admission) return pilotWait(card,now);
    if (admission) authorization = {...authorization,pilotPlanBase:admission.base,pilotCardBase:card.base,
      pilotAuthorFamily:require('../../.ai/bin/lib/lineage-family.cjs').modelFamily(admission.author)};
    const inPilot = Boolean(R.pilotTask(budgets.pilot,card.workHash,role,shadow));
    const attempts=history(events,card,shadow,{exactReceipt:inPilot,admission}),pending=events.filter(e=>e.schema==='decision/1'&&e.routeKey&&!events.some(a=>a.schema==='attempt/1'&&a.attemptId===e.attemptId));
    const refusal=refusedByRecords(events,{card,now,shadow,authorization,pilot:role==='author'&&B.isPilotParent(events,{parentId:card.parent})});
    if(refusal)return refusal;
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
    // Waiting for a route is not work: an ended attempt counts its own seconds, one without a recorded end the wall clock since its start.
    const startedAt=pending.find(e=>identity(e.input.card)===identity(card))?.input.now??now;
    const windowUsage = inPilot ? {pilotUsage:pilotUsage(events,budgets.pilot,now)} : {};
    const record=R.decisionRecord({card,now,startedAt,live:state,outcomes,attempts,evidence,ladder:eligibleLadder,budgets,quota,shadow,...windowUsage,
      contextTokens,requiredTools,role,authors,authorization,killSwitch});
    record.shadow=shadow;
    if(record.routeKey) {
      const route=ladder.routes.find(r=>r.id===record.routeKey),parent=card.parent;
      const familyReservations=events.filter(d=>d.schema==='decision/1'&&d.routeKey&&d.parent===parent);
      // The router requires one call to start. Reserve the actual local turn allowance under the same ledger lock.
      let turns=route.billing==='local' && card.budget.calls!==undefined ?
        Math.min(12,card.budget.calls-attempts.reduce((n,a)=>n+a.calls,0)) : 1;
      for(const unit of ['calls','tokens','minutes']) if(parentBudget[unit]!==undefined) {
        const spent=familyReservations.reduce((total,d)=>{
          const a=events.find(a=>a.schema==='attempt/1'&&a.attemptId===d.attemptId);
          return total+(a?(unit==='minutes'?a.secondsWork/60:a.usage[unit]??d.budgetLease[unit]):d.budgetLease[unit]);
        },0);
        if(spent+record.budgetLease[unit]>parentBudget[unit])return wait(card,now,'parent-budget',
          'redistribute the declared parent envelope with --parent-budget or ask owner to reduce the work','owner');
        if(unit==='calls')turns=Math.min(turns,parentBudget.calls-spent);
      }
      const prior=events.filter(d=>d.schema==='decision/1'&&d.routeKey&&d.parent===parent&&d.strength==='strong');
      const used=prior.reduce((n,d)=>n+(events.find(a=>a.schema==='attempt/1'&&a.attemptId===d.attemptId)?.usage.calls??d.budgetLease.calls),0);
      const limit=(budgets.parentStrongCalls??2)-(role==='author'?Math.ceil((budgets.parentStrongCalls??2)*(budgets.reserveFraction??0)):0);
      if(route.strength==='strong' && used+record.budgetLease.calls>limit)
        return wait(card,now,'parent-reserve','redistribute the parent verification/assembly reserve with the owner','owner');
      if(route.strength==='strong')turns=Math.min(turns,limit-used);
      record.budgetLease.calls=Math.min(turns,quota[route.limitGroup]?.remaining??turns);
      const endpoint=route.billing==='local'?E.load(registryFile).endpoints.find(e=>e.id===route.id):null;
      record.slotLease={root,resources:endpoint?E.resources(endpoint):['client:'+route.limitGroup],expiresAt:now+record.budgetLease.minutes*60000};
      record.budgetLease={...record.budgetLease,parent,window:route.limitGroup,reservedAt:now};
      record.parent=parent;record.parentBudget=parentBudget;record.limitGroup=route.limitGroup;record.strength=route.strength;
    }
    L.append(ledger,record, current=>{
      if (admission && !B.pilotDispatch(current,dispatch).admission) throw Error('pilot-admission-required');
    });
    return record;
  },state=>{lockRead=state;});
  return result||wait(card,now,'coordinator-busy','retry the atomic ledger reservation; the ledger lock read as '+lockRead);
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
// The rows of one paid call: its attempt, its gate and, when it was accepted, its settlement.
// The caller has the whole set on disk before this is called, so no state of a lock and no death between two rows loses one of them.
function settlePaid(ledger,rows,record,waitMs,seen) {
  const [paid,proposed]=rows;
  return patiently(()=>transaction(ledger,events=>{
    const binding=record.input.authorization,card=record.input.card;
    if ((binding?.pilotAdmissionHash!==undefined || B.isPilotParent(events,{parentId:card.parent})) &&
        !B.boundPilotAdmission(events,{parentId:card.parent,decision:record})) throw Error('pilot-admission-required');
    const append=row=>L.append(ledger,row,undefined,undefined,{waitMs});
    const previous=L.attemptState(events,paid.attemptId);
    const attempt=previous.attempt||paid;
    if(attempt.decisionId!==paid.decisionId||attempt.outputTree!==paid.outputTree)throw Error('attempt-binding');
    if(!previous.attempt)append(attempt);
    const {gate,rejected}=previous;
    if(proposed && !rejected && proposed.after===attempt.outputTree &&
        L.GATE_ORDER[proposed.verdict] > (gate ? L.GATE_ORDER[gate.verdict] : -1)) {
      append(gate?{...proposed,supersedes:C.digest(gate)}:proposed);
    }
    const written=L.attemptState(L.read(ledger),attempt.attemptId);
    if(written.next==='settle')append(held(written.gate));
    return L.attemptState(L.read(ledger),paid.attemptId);
  },seen),waitMs,seen);
}
const held=gate=>({schema:'settle/1',attemptId:gate.attemptId,lateResult:'held',cause:'executor',
  source:{gate:gate.checkedHash,gateRef:C.digest(gate)},confidence:1,supersedes:null});
// The gate of a paid call whose check has started and has not answered.
const UNFINISHED=Object.freeze({gateVerdict:'infra',reason:'acceptance-unfinished',oracleObserved:'O0'});
const EARLY='.unfinished-';
const keptPrefix=(ledger,kind='.unsettled-')=>path.basename(ledger)+kind;
const keptDoc=(ledger,rows)=>C.canonical({schema:'unsettled/1',ledger:path.basename(ledger),events:rows});
// Before the first look at a lock. A folder that is refused or takes no file gives null: the caller carries the document in its answer.
function keepPaid(ledger,rows,kind) {
  const folder=path.dirname(path.resolve(ledger)),name=keptPrefix(ledger,kind)+rows[0].attemptId+'.json';
  if(foreign(folder))return null;
  try {
    const saved=safe.writeAtomicGuarded(path.join(folder,name),Buffer.from(JSON.stringify(keptDoc(ledger,rows))+'\n'),{root:folder});
    return saved.ok&&!saved.closeError?{folder,name,place:name+' beside the ledger'}:null;
  }catch{return null;}
}
function retireKept(folder,name) {
  try{fs.unlinkSync(path.join(folder,name));}catch{/* The rows are in the ledger; the next run retires the file. */}
}
function readKept(ledger,folder,name,kind) {
  const read=safe.readFileGuarded(folder,name,{maxBytes:32*1024*1024});
  if(!read.ok)throw Error('unreadable');
  const kept=X.parsePilotJson(read.bytes.toString('utf8')),rows=kept.events;
  if(kept.schema!=='unsettled/1'||kept.ledger!==path.basename(ledger)||!Array.isArray(rows)||!rows.length||rows.length>3)throw Error('shape');
  rows.forEach((row,i)=>{
    C.assertEvent(row);
    if(row.schema!==['attempt/1','gate/1','settle/1'][i]||name!==keptPrefix(ledger,kind)+row.attemptId+'.json')throw Error('rows');
  });
  const record=L.read(ledger).find(e=>e.schema==='decision/1'&&e.attemptId===rows[0].attemptId);
  if(!record||record.decisionId!==rows[0].decisionId||record.routeKey!==rows[0].actualRouteKey||rows[1]&&(rows[1].base!==record.input.card.base||rows[1].oracleHash!==record.gatePolicyHash))throw Error('reservation');
  return {rows,record};
}
// Settle first what an earlier run paid for and could not write. The file goes only after its rows are in the ledger.
// The early file of a call whose check did not finish is taken only by a run of the same card: that run reruns the check.
function recover(ledger,waitMs,card) {
  const folder=path.dirname(path.resolve(ledger));
  // Another run that writes a row holds the folder for that moment, and no listing of it is answered meanwhile.
  let listing='free';
  const all=patiently(()=>fs.existsSync(folder)?fs.readdirSync(folder).filter(n=>n.endsWith('.json')).sort():[],waitMs,state=>{listing=state;});
  if(!all)return {reason:'settlement-busy',actor:'coordinator',
    resumeAction:'run again; the folder of the ledger was '+listing+', and one that stays so is a fault of the folder for the operator to repair'};
  const of=kind=>all.filter(n=>n.startsWith(keptPrefix(ledger,kind))).map(name=>({name,kind}));
  for(const {name,kind} of [...of(),...(card?of(EARLY):[])]) {
    let settled,lockRead='free';
    try{
      const {rows,record}=readKept(ledger,folder,name,kind);
      if(kind&&identity(record.input.card)!==identity(card))continue;
      settled=settlePaid(ledger,rows,record,waitMs,state=>{lockRead=state;});
    }
    catch(e) {
      if(!fs.existsSync(path.join(folder,name)))continue; // Another run settled it.
      return {reason:'settlement-recovery-invalid',actor:'operator',
        resumeAction:'compare '+name+' beside the ledger with its reserved decision ('+e.message+'); it holds a paid result, so repair it, or for pilot-admission-required '+
          'restore the admission row that the decision names in the ledger, then run again; moving the file away gives that result up'};
    }
    if(!settled)return {reason:'settlement-busy',actor:'coordinator',
      resumeAction:'wait for the run that holds the ledger lock, then run again: '+name+' beside the ledger is settled first; the lock read as '+lockRead+
        ', and a lock that cannot be read or opened is a fault of the ledger folder for the operator to repair, not a run to wait for; '+
        'when the run that made the lock is confirmed dead, the operator removes its lock file '+path.basename(ledger)+'.dispatch-lock and, when it is there, '+path.basename(ledger)+'.lock'};
    retireKept(folder,name);
  }
  return null;
}
// What one paid call used. The envelope of the card is judged by the readers of the row and never before the row exists:
// a call over its envelope, or one whose numbers cannot be read, still gets its row, charged at what it used or at its lease.
function paidUsage(result,raw,record) {
  const budget=record.input.card.budget,lease=record.budgetLease;
  try{
    const {usage}=C.usageOf({...result,exitReason:raw},budget);
    const previous=record.input.attempts?.reduce((n,a)=>n+a.calls,0)??0;
    if(previous+usage.calls>(budget.calls??Infinity) || record.parentBudget && usage.calls>lease.calls)
      throw Error('budget-exhausted');
    return {usage,seconds:result.seconds,refused:null};
  }
  catch(refusal) {
    const whole=n=>Number.isSafeInteger(n)&&n>=0,seconds=Number.isFinite(result.seconds)&&result.seconds>=0?result.seconds:lease.minutes*60;
    const calls=whole(result.calls??1)?result.calls??1:lease.calls,tokens=whole(result.tokens?.total)?result.tokens.total:null;
    const unit=tokens!==null&&budget.tokens!==undefined||budget.calls===undefined?'tokens':'calls';
    return {usage:{observed:unit==='calls'?calls:tokens,bound:budget[unit]??lease[unit],unit,calls,tokens,minutes:seconds/60},seconds,refused:refusal.message};
  }
}
// The gate row of one check of a result tree, for the run that paid for the tree and for a run that checks it again.
function gateRow({record,outputTree,execution,checkedHash,authors,readings=[]}) {
  const card=record.input.card;
  const gate=execution.gateVerdict==='pass'?X.resultGate({execution,checkedHash,authors,readings,risk:card.risk}):{verdict:execution.gateVerdict,reason:execution.reason};
  return {schema:'gate/1',attemptId:record.attemptId,base:card.base,checkedHash,oracleHash:record.gatePolicyHash,
    scope:card.writeScope,before:card.base,after:outputTree,verdict:gate.verdict,reason:gate.reason,oracleObserved:execution.oracleObserved||'O0',
    readerIdentity:readings.map(r=>r.model),findings:[],execution};
}
// The rows of one paid call: its attempt, its gate when a check answered or started, its settlement when the gate passed.
function paidRows({record,result,execution,outputTree=null,readings=[]}) {
  const card=record.input.card,raw=result.rawOutcome||result.exitReason;
  C.outcomeOf(raw);
  const actualModel=Object.hasOwn(result,'actualModel')?result.actualModel:record.billing==='local'?result.model:null;
  const writerLineage=[actualModel||'unknown'],{usage,seconds,refused}=paidUsage(result,raw,record);
  const gate=execution&&gateRow({record,outputTree,execution,checkedHash:execution.treeHash||C.digest({outputTree,diff:result.diff||''}),authors:writerLineage,readings});
  // The row repeats the verdict its own check gave, for whoever reads the ledger; every decision takes the gate row instead.
  const judged=refused?undefined:{pass:'accepted',fail:'acceptance-fail'}[gate?.verdict];
  const a={schema:'attempt/1',attemptId:record.attemptId,decisionId:record.decisionId,actualRouteKey:record.routeKey,
    actualModel,observedEffort:result.observedEffort||'unknown',inputHashes:{workHash:card.workHash,inputsHash:card.inputsHash},
    outputTree,rawOutcome:judged||(raw==='accepted'?'pending':raw),
    secondsToFirst:result.secondsToFirst??null,secondsWork:seconds,usage,infrastructure:{shadow:Boolean(record.shadow),quotaRefused:raw==='endpoint-http-429',retryAt:record.input.now+60000,
      ...(refused?{budgetRefusal:refused}:{}),
      ...(result.servedProof?{servedProof:result.servedProof}:{})},
    writerLineage};
  return {rows:[a,...(gate?[gate]:[]),...(gate?.verdict==='pass'&&!record.shadow&&!refused?[held(gate)]:[])],attempt:a};
}
function finish({ledger,waitMs,...paid}) {
  const {rows,attempt:a}=paidRows(paid),{record}=paid;
  // The paid rows are on disk before the first look at a lock: a run that dies while it waits and a lock that refuses
  // leave a file the next run settles once. A folder that takes no file: the document of that file leaves in the answer itself.
  const kept=keepPaid(ledger,rows);
  // The early file of the same call is replaced by this one, or by the rows themselves.
  const early=()=>retireKept(path.dirname(path.resolve(ledger)),keptPrefix(ledger,EARLY)+a.attemptId+'.json');
  if(kept)early();
  const unsaved=cause=>Object.assign(Error('settlement-unsaved; the folder of the ledger took no recovery file and the ledger took no rows ('+cause+
    '); the paid result is the field unsettled of this answer: restore the folder, write that field as '+keptPrefix(ledger)+a.attemptId+'.json beside the ledger and run again'),
    {unsettled:keptDoc(ledger,rows)});
  let settled,lockRead='free';
  try{settled=settlePaid(ledger,rows,record,waitMs,state=>{lockRead=state;});}
  catch(e) {
    if(!kept)throw unsaved(e?.message);
    // The refusal leaves as it came; the place of the file travels on it, and the step that answers puts it into words.
    throw e&&typeof e==='object'?Object.assign(e,{paidKept:kept.name,paidPlace:kept.place}):e;
  }
  if(!settled) {
    if(!kept)throw unsaved('the ledger lock read as '+lockRead);
    throw Object.assign(Error('settlement-busy; the paid result is kept in '+kept.place+' and the next run settles it first; the ledger lock read as '+lockRead),{kept:kept.name});
  }
  if(kept)retireKept(kept.folder,kept.name);else early();
  return {attempt:settled.attempt,gate:settled.gate,refused:settled.budgetRefusal??null,state:settled};
}
async function step(options) {
  const root=fs.realpathSync(options.root),card=options.card,now=options.now??Date.now();
  if(!options.ledger)throw Error('ledger-required; operator must name the shared host coordinator ledger');
  if(options.role&&options.role!=='author')return wait(card,now,'role-executor-required',
    'use the independent reading executor and resume the retained candidate with --readings');
  C.assertCard(card);
  const unsettled=recover(options.ledger,options.settleWaitMs,card);
  if(unsettled)return wait(card,now,unsettled.reason,unsettled.resumeAction,unsettled.actor);
  const events=patiently(()=>transaction(options.ledger,current=>current),options.settleWaitMs);
  if(!events)return wait(card,now,'coordinator-busy','retry after the shared ledger lock is released');
  // Whatever the records alone refuse is answered before the first file of the checkout is read.
  const shadow=Boolean(options.shadow),pilot=B.isPilotParent(events,{parentId:card.parent});
  const refusal=refusedByRecords(events,{card,now,shadow,authorization:options.authorization,pilot});
  if(refusal)return refusal;
  const prior=standing(events,card,shadow,pilot);
  const again=prior?.next==='check'||prior?.next==='reading'&&Boolean(options.readings?.length||options.checkExecutor);
  if(prior&&prior.action!=='accepted'&&prior.next!=='settle'&&!again)return answer(card,now,prior);
  const dispatch={...options,root,card,now,pilot:X.pilotManifest(root)};
  const {required,admission}=B.pilotDispatch(events,dispatch);
  if (required && !admission) return pilotWait(card,now);
  if(prior?.action==='accepted')return answer(card,now,prior);
  const recorded=prior&&events.find(e=>e.schema==='decision/1'&&e.attemptId===prior.attempt.attemptId);
  const resettled=rows=>{
    const saved=settlePaid(options.ledger,rows,recorded,options.settleWaitMs);
    return saved?answer(card,now,saved):wait(card,now,'settlement-busy','repeat the command after the ledger lock is released; never redispatch this attempt');
  };
  if(prior?.next==='settle')return resettled([prior.attempt]);
  C.assertCard(card,{root});
  if(git(root,['rev-parse','HEAD'])!==card.base || git(root,['status','--porcelain','--untracked-files=no']))
    return wait(card,now,'baseline-dirty','provide an isolated clean checkout at the sealed card base');
  if(prior) {
    const {attempt,gate}=prior;
    const execution=require('../../.ai/bin/lib/accept-run.cjs').acceptRun({root,card,result:attempt.outputTree,executor:options.checkExecutor});
    return resettled([attempt,gateRow({record:recorded,outputTree:attempt.outputTree,execution,authors:attempt.writerLineage,readings:options.readings,
      checkedHash:execution.treeHash||gate?.checkedHash||C.digest({outputTree:attempt.outputTree,diff:''})})]);
  }
  const readiness=preflight(root,card,options.checkExecutor);
  if(!readiness.ok)return {...wait(card,now,readiness.verdict||'invalid-criterion',
    'return the pinned check to its author or provide its trusted isolated executor before dispatch','check-author'),details:readiness.errors};
  const before=F.snapshot(root,C.writablePaths(card));
  const record=reserve({...options,root,now});
  if(record.schema!=='decision/1')return record;
  if(record.nextAction==='stop'&&record.decision.reason==='accepted') {
    // Another run accepted the work between the reading of the records and the reservation.
    const id=record.input.attempts.findLast(a=>a.result==='accepted').attemptId;
    const proven=current=>!required||B.boundPilotAdmission(current,{parentId:card.parent,card,decision:current.find(e=>e.schema==='decision/1'&&e.attemptId===id)});
    return patiently(()=>transaction(options.ledger,current=>proven(current)
      ?answer(card,now,L.attemptState(current,id)):pilotWait(card,now)),options.settleWaitMs) ||
      wait(card,now,'settlement-busy','retry the retained attempt after the ledger lock is released');
  }
  if(record.nextAction!=='try')return record.decision;
  const route=record.input.ladder.routes.find(r=>r.id===record.routeKey),decision=record.decision;
  let result,execution,outputTree=null,proposal;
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
        turns:record.budgetLease.calls},clientContext:options.clientContext});
    proposal=F.snapshot(root,C.writablePaths(card));
    if(['pending','accepted','acceptance-fail'].includes(result.rawOutcome)) {
      outputTree=candidate(root,card);
      // The check may run for minutes. A run that stops meanwhile leaves the attempt, its tree and an unfinished gate for the next run.
      keepPaid(options.ledger,paidRows({record,result,execution:UNFINISHED,outputTree}).rows,EARLY);
      execution=require('../../.ai/bin/lib/accept-run.cjs').acceptRun({root,card,result:outputTree,executor:options.checkExecutor});
    }
  }catch(e){
    const raw=Object.hasOwn(C.OUTCOMES,e.message)?e.message:'infra-fail';
    // A dispatched native call with unknown termination retains its full call bound.
    result=result||{exitReason:raw,rawOutcome:raw,model:route.model,tokens:{total:0},calls:0,turns:0,seconds:0,diff:''};
    execution={gateVerdict:'infra',reason:e.message,oracleObserved:'O0'};
  }
  let completed,busy;
  try{completed=finish({ledger:options.ledger,record,result,execution,outputTree,readings:options.readings,waitMs:options.settleWaitMs});}
  catch(e) {
    if(e.paidPlace)e.message+='; the paid result is kept in '+e.paidPlace+' and the next run settles it first';
    if(!e.kept&&!e.unsettled)throw e;
    busy=e;
  }
  // Retain every proposal in Git objects; restore only files whose exact bytes we observed.
  let after=null;
  try{after=F.snapshot(root,C.writablePaths(card));}catch{/* The answer below says that the bytes changed. */}
  if(!after || proposal && JSON.stringify(after)!==JSON.stringify(proposal))
    return {...wait(card,Date.now(),'concurrent-change','retain the candidate and reconcile changed checkout bytes; do not restore over another writer'+(busy?'; '+busy.message:'')),
      ...(busy?.unsettled?{unsettled:busy.unsettled}:{})};
  for(const [name,text] of Object.entries(before)) {
    if(text===null&&after[name]!==null)continue; // Creation is retained for explicit operator cleanup, never deleted here.
    if(text!==null&&after[name]!==text)F.write(root,name,text);
  }
  if(busy)return {...wait(card,Date.now(),busy.unsettled?'settlement-unsaved':'settlement-busy',busy.message,busy.unsettled?'operator':'coordinator'),
    attemptId:record.attemptId,outputTree,...(busy.unsettled?{unsettled:busy.unsettled}:{})};
  return answer(card,now,completed.state);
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
module.exports={drive,step,reserve,finish,recover,history,windowState,transaction,candidate,preflight,main};
