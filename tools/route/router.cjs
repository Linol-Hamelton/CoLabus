'use strict';
// Every observation, policy and clock is explicit so a decision can be replayed.
const { readCard, token } = require('./card.cjs');
const C = require('../../.ai/bin/lib/plan-contract.cjs');
const DEFAULT_LADDER = require('../../docs/ops/route/ladder.json');
const DEFAULT_BUDGETS = require('../../docs/ops/route/budgets.json');
const finite = n => Number.isFinite(n) && n >= 0;
const positive = n => Number.isSafeInteger(n) && n > 0;
const count = n => Number.isSafeInteger(n) && n >= 0;
const workHash = value => typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value);
const routeIdentity = r => r.identity || r.model;
function pilotConfig(pilot) {
  if (!pilot || Object.keys(pilot).length !== 3 || !count(pilot.from) || !positive(pilot.until) ||
      pilot.from >= pilot.until || !pilot.tasks || Object.getPrototypeOf(pilot.tasks) !== Object.prototype ||
      !Object.keys(pilot.tasks).length || !Object.entries(pilot.tasks).every(([hash, task]) =>
        workHash(hash) && task && Object.keys(task).length === 2 && typeof task.historyKnown === 'boolean' &&
        typeof task.tier === 'string' && /^T[1-9]$/.test(task.tier))) throw Error('pilot-policy-invalid');
}
function pilotTask(pilot, hash, role='author', shadow=false) {
  if (role === 'author' && !shadow && pilot && Object.hasOwn(pilot.tasks, hash)) return pilot.tasks[hash];
  return null;
}
function config(ladder, budgets) {
  if (ladder?.schema !== 'route-ladder/1' || !Array.isArray(ladder.routes) || !ladder.routes.length) throw Error('ladder-shape');
  const ids = new Set();
  for (const r of ladder.routes) {
    if (!token(r.id) || ids.has(r.id) || typeof r.model !== 'string' || !r.model ||
        !['local','subscription','pay-per-use','unknown'].includes(r.billing) || !finite(r.cost) ||
        !positive(r.wallP90) || !positive(r.contextTokens) || !Array.isArray(r.tools) || !Array.isArray(r.efforts) ||
        !r.efforts.length || r.efforts.some(e=>!token(e)) || !['ordinary','strong'].includes(r.strength) ||
        !r.prior || !finite(r.prior.accepted) || !finite(r.prior.n) || r.prior.accepted>r.prior.n ||
        r.contract&&r.contract.route?.model!==r.model) throw Error('ladder-route');
    ids.add(r.id);
  }
  if (budgets?.schema !== 'route-budgets/1' ||
      ['maxAttempts','maxAttemptsPerRoute','maxTaskTokens','maxTaskSeconds','attemptTokens','retryS','probeTimeoutS'].some(k=>!positive(budgets[k])) ||
      !Number.isSafeInteger(budgets.maxStrongCalls) || budgets.maxStrongCalls < 0 || !budgets.health ||
      ['tripAfter','cooldownS','cooldownMaxS'].some(k=>!positive(budgets.health[k])) || budgets.health.cooldownS>budgets.health.cooldownMaxS) throw Error('budget-config');
  if (budgets.pilot !== undefined) pilotConfig(budgets.pilot);
}
function stat(route, card, outcomes, effort = 'unknown') {
  const records = outcomes.filter(o=>effort !== 'unknown' && (!o.routeKey || o.routeKey === route.id) && o.model === route.model && o.kind === card.kind && o.sizeBucket === card.sizeBucket &&
    o.observedEffort === effort && C.outcomeOf(o.result).updates === 'gate');
  const n=records.length, accepted=records.filter(o=>o.result === 'accepted').length;
  const prior=route.priors?.[card.kind] || route.prior;
  const rate=(accepted+prior.accepted+1)/(n+prior.n+2);
  return { n:n+prior.n, observed:n, accepted:accepted+prior.accepted, rate, wallP90: route.wallP90 };
}
function deferred(reason, card, now, budgets, resumeAction, actor='coordinator', retryAt=now+budgets.retryS*1000) {
  return {action:'deferred',reason,task:card.id,retryAt,deadline:null,actor,resumeAction};
}
function remedy(reason) {
  const rows={
    'billing-not-permitted':['owner','declare an existing subscription or local route; paid billing requires a separate owner grant'],
    capability:['coordinator','select a declared route with the required context and tools, or split the card'],
    'local-write-unmeasured':['operator','complete the paired behavioural write trial before enabling this profile'],
    'risk-requires-cloud':['coordinator','restore an ordinary subscription route for the R3 author'],
    'reader-family':['coordinator','assign a reader with a confirmed family outside the author lineage'],
    unavailable:['operator','probe the ordinary endpoint after cooldown or restore its schedule'],
    quota:['coordinator','retry after the declared quota reset; ask owner before changing its envelope'],
    'anti-loop':['planner','supply new diagnostic evidence within the retry cap or replan the same work'],
    'strong-budget':['owner','redistribute the declared strong-call reserve or reduce the work'],
    'strong-share-budget':['coordinator','use an eligible ordinary route or wait for the pilot window to regain headroom'],
    'pilot-strong-required':['coordinator','restore a qualified strong route within the existing task and parent budgets'],
    'strong-receipt-required':['coordinator','obtain a substantive failing gate on this exact work before requesting a strong author'],
    'pilot-strong-unauthorized':['owner','record an urgent authorization for this exact work; a pilot task of tier T9 takes no ordinary route, so no failing gate can come first'],
    'pilot-author-family':['coordinator','use a route in the qualified pilot author family'],
  };
  const [actor,resumeAction]=rows[reason];return {actor,resumeAction};
}
function decide(input) {
  const {card:rawCard, now, live={}, outcomes=[], attempts=[], evidence='initial', killSwitch=false,
    ladder=DEFAULT_LADDER,budgets=DEFAULT_BUDGETS,startedAt=now,contextTokens=0,requiredTools=['write'],
    role='author',authors=[],quota={},authorization={}}=input;
  const card=readCard(rawCard);
  config(ladder,budgets);
  if (!Number.isSafeInteger(now) || now<0 || !Number.isSafeInteger(startedAt) || startedAt<0 || startedAt>now ||
      typeof evidence !== 'string' || !evidence.trim() || evidence.length>256 || typeof killSwitch !== 'boolean' ||
      input.shadow !== undefined && typeof input.shadow !== 'boolean' ||
      !finite(contextTokens) || !Array.isArray(requiredTools) || !['author','reader','planner'].includes(role) ||
      !Array.isArray(authors) || !Array.isArray(outcomes) || !Array.isArray(attempts) || !live || typeof live!=='object') throw Error('input-shape');
  const byId=new Map(ladder.routes.map(r=>[r.id,r]));
  for(const o of outcomes) {
    if(!o || !C.KINDS.includes(o.kind) || !['S','M'].includes(o.sizeBucket) || typeof o.model!=='string') throw Error('outcome-shape');
    C.outcomeOf(o.result);
  }
  for(const a of attempts) {
    C.outcomeOf(a.result);
    if(!byId.has(a.route) || !finite(a.seconds) || a.tokens!==null&&!finite(a.tokens) || typeof a.evidence!=='string' ||
      a.tokens===null&&!positive(card.budget.calls) || a.calls!==undefined&&!finite(a.calls)) throw Error('attempt-shape');
  }
  for(const s of Object.values(live)) if(!s || !['ok','unknown','down','disabled','busy'].includes(s.status) ||
    s.cooldownUntil!==undefined&&!finite(s.cooldownUntil)) throw Error('live-shape');
  const wait=(reason,action,actor,retryAt)=>deferred(reason,card,now,budgets,action,actor,retryAt);
  if(killSwitch)return wait('kill-switch','ask owner to clear the dispatch kill switch','owner');
  const refused=attempts.find(a=>a.budgetRefusal);
  if(refused)return wait(refused.budgetRefusal,'ask the budget owner for a recorded resolution; retain the paid attempt and its charge','owner');
  if(attempts.some(a=>a.result==='accepted')) return {action:'stop',reason:'accepted',task:card.id};
  if(attempts.some(a=>a.result==='pending'))return wait('pending-acceptance','reconcile the retained attempt and rerun its unfinished gate');
  const spentCalls=attempts.reduce((n,a)=>n+(a.calls??1),0);
  const tokensLeft=Math.min(card.budget.tokens??budgets.maxTaskTokens,budgets.maxTaskTokens)-attempts.reduce((n,a)=>n+(a.tokens??0),0);
  const secondsLeft=Math.min(card.budget.minutes*60,budgets.maxTaskSeconds)-Math.max((now-startedAt)/1000,attempts.reduce((n,a)=>n+a.seconds,0));
  if(attempts.length>=Math.min(card.budget.attempts??budgets.maxAttempts,budgets.maxAttempts) || tokensLeft<=0 || secondsLeft<1 ||
      card.budget.calls!==undefined&&spentCalls>=card.budget.calls) return wait('task-budget','ask owner to redistribute the declared envelope or approve a smaller card','owner');
  if(attempts.some(a=>byId.get(a.route).strength==='strong' && C.outcomeOf(a.result).strong))
    return wait('replan-required','replan with the retained counterexample; after two replans ask owner for one concrete choice','planner');
  const receipt=attempts.findLast(a=>a.workHash===card.workHash && C.outcomeOf(a.result).strong &&
    a.gate?.verdict==='fail' && /^sha256:[a-f0-9]{64}$/.test(a.gate.checkedHash||'') && a.gate.ref);
  const pilot = pilotTask(budgets.pilot,card.workHash,role,input.shadow);
  if (pilot && (now < budgets.pilot.from || now >= budgets.pilot.until))
    return wait('pilot-window-closed', 'use the approved pilot window for this work');
  const usage = input.pilotUsage;
  if (pilot && (!usage || !count(usage.launches) || !count(usage.strong) || usage.strong > usage.launches))
    return wait('pilot-window-unknown', 'reconcile the shared coordinator ledger before choosing a route');
  const requireStrong = pilot && (pilot.tier === 'T9' || Boolean(receipt));
  const overShare = pilot && (usage.strong + 1) / (usage.launches + 1) > 0.4;
  const family=require('../../.ai/bin/lib/lineage-family.cjs').modelFamily;
  const currentLive=liveAt(live,now), alternatives=[], exclusions=[], candidates=[];
  for(const r of ladder.routes) for(const effort of r.efforts) {
    const state=Object.hasOwn(currentLive,r.id)?currentLive[r.id]:{status:'unknown'}, identity=routeIdentity(r);
    const previous=attempts.filter(a=>routeIdentity(byId.get(a.route))===identity);
    let reason=null;
    if(!['local','subscription'].includes(r.billing)) reason='billing-not-permitted';
    else if(r.contextTokens<contextTokens || requiredTools.some(t=>!r.tools.includes(t))) reason='capability';
    else if(r.billing==='local' && card.outputKind==='patch' && (!r.writeAllowed || r.writeAdmissions && !r.writeAdmissions[effort])) reason='local-write-unmeasured';
    else if(card.risk==='R3' && role==='author' && r.billing==='local')reason='risk-requires-cloud';
    else if(role==='author' && authorization.pilotAuthorFamily && family(r.model)!==authorization.pilotAuthorFamily)reason='pilot-author-family';
    else if(role==='reader' && (family(r.model)==='UNKNOWN' || !authors.length || authors.some(m=>family(m)==='UNKNOWN'||family(m)===family(r.model)))) reason='reader-family';
    else if(['disabled','busy','down'].includes(state.status) || (state.cooldownUntil||0)>now)reason='unavailable';
    else if(quota[r.limitGroup]?.remaining===0)reason='quota';
    else if(previous.length>=budgets.maxAttemptsPerRoute || previous.some(a=>a.evidence===evidence))reason='anti-loop';
    else if(r.strength==='strong' && attempts.filter(a=>byId.get(a.route).strength==='strong').length>=budgets.maxStrongCalls)reason='strong-budget';
    else if(requireStrong && r.strength!=='strong')reason='pilot-strong-required';
    else if(pilot && !pilot.historyKnown && !requireStrong && r.strength==='strong')reason='strong-receipt-required';
    else if(overShare && !requireStrong && r.strength==='strong')reason='strong-share-budget';
    else if(r.strength==='strong' && !receipt && !(role==='reader'&&card.risk==='R3') &&
      !(authorization.urgent===true&&authorization.workHash===card.workHash&&authorization.owner))reason=requireStrong?'pilot-strong-unauthorized':'strong-receipt-required';
    const stats=stat(r,card,outcomes,effort), price=r.cost+(1-stats.rate)*(r.continuationCost??10)+(r.verificationCost??0);
    const row={route:r.id,effort,price,...stats};
    alternatives.push(row);
    if(reason)exclusions.push({route:r.id,effort,reason,...remedy(reason)});
    else candidates.push({...row,r,state});
  }
  // A cheap stage is skipped only with five observations on both sides.
  const ordinary=candidates.filter(c=>c.r.strength==='ordinary');
  const measured=ordinary.filter(c=>!ordinary.some(next=>next.r.cost>c.r.cost && c.n>=5 && next.n>=5 && next.price<c.price));
  const pool=measured.length?measured:candidates.filter(c=>c.r.strength==='strong');
  pool.sort((a,b)=>(a.r.strength==='strong')-(b.r.strength==='strong') || a.r.cost-b.r.cost || a.price-b.price ||
    a.r.efforts.indexOf(a.effort)-b.r.efforts.indexOf(b.effort) || (a.route<b.route?-1:1));
  if(!pool.length) return {...wait('no-eligible-route','probe ordinary routes or restore quota; preserve the candidate for independent reading'),alternatives,exclusions};
  const selected=pool[0],r=selected.r;
  return {action:'try',reason:r.strength==='strong'?'failure-receipt':'expected-cost',task:card.id,route:r.id,model:r.model,
    effort:selected.effort,echelon:r.echelon,strength:r.strength,evidence,confidence:selected.observed?'measured':'slice-prior',
    samples:selected.n,rate:selected.rate,timeoutS:Math.floor(Math.min(secondsLeft,selected.wallP90)),
    probe: selected.state.status==='unknown'?{tokens:1,timeoutS:budgets.probeTimeoutS}:null,
    tokenLimit:Math.min(tokensLeft,budgets.attemptTokens),calls:Math.min(card.budget.calls===undefined?1:card.budget.calls-spentCalls,1),
    receiptRef:receipt?.gate.ref??null,alternatives,exclusions};
}
function noteHealth(previous,result,now,policy=DEFAULT_BUDGETS.health) {
  if(!Number.isSafeInteger(now)||now<0||!result || result.retryAfterS!==undefined&&!finite(result.retryAfterS) ||
      ['tripAfter','cooldownS','cooldownMaxS'].some(k=>!positive(policy[k])))throw Error('health-input');
  const category=C.outcomeOf(result.result),s=previous||{status:'unknown',consecutive:0,cooldownUntil:0,cooldownS:policy.cooldownS};
  if(category.updates!=='availability')return {status:'ok',consecutive:0,cooldownUntil:0,cooldownS:policy.cooldownS};
  const consecutive=s.consecutive+1,trip=s.status==='unknown'||consecutive>=policy.tripAfter||result.retryAfterS>0;
  return {status:trip?'down':'ok',consecutive,cooldownUntil:trip?now+Math.max(s.cooldownS,result.retryAfterS||0)*1000:s.cooldownUntil,
    cooldownS:trip?Math.min(policy.cooldownMaxS,s.cooldownS*2):s.cooldownS};
}
function liveAt(health,now) {return Object.fromEntries(Object.entries(health).map(([id,s])=>[id,s.status==='down'&&s.cooldownUntil<=now?{...s,status:'unknown'}:s]));}
function canonical(value) {
  if(value===null||typeof value==='string'||typeof value==='boolean'||typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
  if(Array.isArray(value))return '['+value.map(canonical).join(',')+']';
  if(value&&typeof value==='object'&&[Object.prototype,null].includes(Object.getPrototypeOf(value)))return '{'+Object.keys(value).sort().map(k=>JSON.stringify(k)+':'+canonical(value[k])).join(',')+'}';
  throw Error('non-json-input');
}
// A quota window that names one role or one risk is closed to every other card: its routes read as disabled.
function closeWindows(live, ladder, budgets, role, risk) {
  const closed = {...live};
  for (const route of Array.isArray(ladder?.routes) ? ladder.routes : []) {
    const p = budgets?.windows?.[route?.limitGroup];
    if (p && (p.onlyRole && p.onlyRole !== role || p.onlyRisk && p.onlyRisk !== risk)) closed[route.id] = {status:'disabled'};
  }
  return closed;
}
function decisionRecord(input) {
  const snapshot=JSON.parse(canonical({...input,routerVersion:'expected-cost/1',ladder:input.ladder||DEFAULT_LADDER,budgets:input.budgets||DEFAULT_BUDGETS}));
  const decision=decide(snapshot),suffix=C.digest(snapshot).slice(7);
  return {schema:'decision/1',decisionId:'decision-'+suffix,nodeId:snapshot.card.id,attemptId:'attempt-'+suffix,
    workHash:snapshot.card.workHash,role:snapshot.role||snapshot.card.role,routeKey:decision.route??null,requestedModel:decision.model??null,
    servedRevision:null,effort:decision.effort??'unknown',billing:snapshot.ladder.routes.find(r=>r.id===decision.route)?.billing??null,
    slotLease:null,budgetLease:{calls:decision.calls??0,tokens:decision.tokenLimit??0,minutes:(decision.timeoutS??0)/60},
    gatePolicyHash:C.digest([...snapshot.card.acceptance,...snapshot.card.holdout]),evidenceRef:decision.receiptRef||snapshot.evidence||'initial',
    alternatives:decision.alternatives||[],exclusions:decision.exclusions||[],registryVersion:C.digest(snapshot.ladder),
    nextAction:decision.action,retryAt:decision.retryAt??null,input:snapshot,decision};
}
module.exports={decide,decisionRecord,closeWindows,canonical,noteHealth,liveAt,stat,routeIdentity,config,pilotTask,DEFAULT_LADDER,DEFAULT_BUDGETS};
