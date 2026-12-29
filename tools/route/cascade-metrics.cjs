#!/usr/bin/env node
'use strict';
// PROTO-DEC-0348 item 5 and PROTO-DEC-0350 item 3: the cascade against the GPT Sol baseline. Read only; a missing side is UNKNOWN.
const fs=require('node:fs');
const path=require('node:path');
const L=require('./attempt-ledger.cjs');
const B=require('./outcome-bank.cjs');
const R=require('./router.cjs');
const C=require('../../.ai/bin/lib/plan-contract.cjs');
const {spawnSync}=require('node:child_process');
const {closedGitEnv}=require('../../.ai/bin/repo-paths.cjs');
const {parseJsonUnique}=require('../../.ai/bin/lib/text-safe.cjs');
const MIN_TASKS=10,STRONG_SHARE=0.4,MEDIAN_X=3,P90_X=5,MAX_TIME=8640000000000000;
const RULES={
  baseline:'baseline model = the model id with the most author launches of the codex client in the window whose id names sol; '+
    'baseline tasks = task streams whose author launches in the window all ran that model (provider prefix ignored)',
  comparable:'comparable kinds = code-writing work: cascade parents of cards with outputKind patch (shadow attempts excluded), '+
    'baseline author launches (launchRole author)',
  accepted:'cascade parent accepted = every node has its exact passing gate and an executor settlement within its budget; '+
    'baseline task accepted = a landing commit "land TASK as one commit" in the history of the data root (readers and farm passed), '+
    'or, when that history holds no landing commit, its last author launch ended with status DONE',
  falseAccept:'false acceptance = a cascade parent with a passing gate later settled by a confirmed settlement other than held '+
    '(audit-reject, holdout-fail, integration-fault, farm-red, reverted), or an accepted parent with such a parent settlement; confirmed = '+
    'confidence confirmed or 1 with a non-empty source (outcome-bank.cjs), so a settlement of a lower numeric confidence settles nothing; a baseline task '+
    'with a DONE author launch followed by another author launch on the same task (a fix round after a reader or the farm failed it); '+
    'share = false acceptances / tasks accepted at least once',
  strong:'strong calls = cascade calls of strong routes in every role (ladder strength of the route that actually ran; a route outside the ladder makes it UNKNOWN); baseline author launches of the baseline model, '+
    'one call each (baseline readers are not counted, which only makes the cascade bar harder); compared per task; '+
    'a cascade decision whose attempt is not in the ledger has unknown calls, minutes, cost and end, never zero; '+
    'a deferred or stopped decision took no route and started nothing, so it adds none',
  cost:'cost = subscription seat minutes per task (cascade attempt secondsWork of subscription routes, baseline author wallSeconds) and '+
    'paid USD per task (baseline cost.usd of priced launches; a cascade pay-per-use attempt has no recorded price and makes cost UNKNOWN); '+
    'local GPU minutes are reported and not charged; an unknown seconds value, cost basis or price makes cost UNKNOWN',
  time:'time to an accepted parent = first decision to the end of the last attempt (cascade), first author start to the landing commit '+
    'or to the end of the accepted author launch (baseline); nearest-rank median and p90 over accepted tasks; '+
    'one accepted task without a known duration (an accepted launch without a valid end or ending before its start, an accepted parent '+
    'with an unknown seconds value or a decision without its attempt) makes time UNKNOWN; a launch without a valid start or a decision without '+
    'a valid input.now makes every bar UNKNOWN',
  records:'launch records = *.terminal.json with the paired *.launch.json of the live runtime and of each --archive directory, '+
    'one grammar for both; a record name in two sets counts once when the files are byte-identical and is unreadable otherwise',
  identity:'every field is read in its exact allowed form or is unknown, and a placeholder (unknown, TBD, n/a, none, -, ? and the like, any letter case) is never an identity: launch task, role (author, certifier, pre-review, unknown; '+
    'the declared role unknown is not an author launch, but such a launch of an unknown or sol model, or of an unknown task or a task '+
    'with an author launch in the window, may be one and makes every bar UNKNOWN; a record of the status REFUSED is a launch the gate '+
    'refused before its client ran and no launch of the baseline), client, model, status (DONE or FAILED); cascade card parent, node and outputKind '+
    'of the card contract, a boolean shadow flag, settlement target, confidence and source, ladder strength and billing; '+
    'an unknown identity, kind or shadow flag makes every bar UNKNOWN, an unknown status, strength or billing makes its bars UNKNOWN',
};
// Exact allowed forms of the fields that identify or classify a record; anything else is unknown (null).
// P-L9-002 R-L9-002.4: a placeholder is never an identity, in any letter case, even where the grammar would admit it.
const PLACEHOLDER=/^(?:unknown|tbd|tba|todo|n\/a|na|n\.a\.?|none|null|nil|undefined|unset|missing|-+|\?+|\s*)$/i;
const isObject=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const given=(...vs)=>vs.find(v=>v!==undefined&&v!==null)??null;
const form=(v,re)=>typeof v==='string'&&re.test(v)&&!PLACEHOLDER.test(v)?v:null;
// The provider prefix is ignored, so the placeholder test runs on the whole value and on the key: n/a would otherwise become the model a.
const modelKey=m=>{if(typeof m!=='string'||PLACEHOLDER.test(m.trim()))return null;const k=m.trim().toLowerCase().replace(/^[a-z0-9._-]+\//,'');
  return /^[a-z0-9][a-z0-9._:+\/-]{0,127}$/.test(k)&&!PLACEHOLDER.test(k)?k:null;};
const TASK=/^[A-Za-z0-9][A-Za-z0-9._@:+\/-]{0,199}$/,CLIENT=/^[a-z0-9][a-z0-9._-]{0,39}$/,ATTEMPT=/^[a-z0-9][a-z0-9._-]{0,159}$/;
const CARD_ID=new RegExp(C.CARD_SCHEMA.properties.parent.pattern),OUTPUT_KINDS=C.CARD_SCHEMA.properties.outputKind.enum;
const LAUNCH_ROLES=['author','certifier','pre-review','unknown'],STATUSES=['DONE','FAILED'];
const oneOf=(v,list)=>list.includes(v)?v:null;
// A shadow flag is absent or false (not shadow), true (shadow), or unknown.
const flag=v=>v===undefined||v===false?false:v===true?true:null;
const SOL=m=>/(^|[-_.])sol($|[-_.])/.test(m);
const quantile=(values,q)=>values.length?[...values].sort((a,b)=>a-b)[Math.ceil(values.length*q)-1]:null;
const share=(a,b)=>b?a/b:null;
const round=v=>v===null||v===undefined?null:Math.round(v*1000)/1000;
// Missing data is never a number: each reader returns a value of an explicit allowed form, or null (unknown).
const amount=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const ISO_AT=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
// A calendar day exists only when it survives the UTC round trip: 2026-02-30 is refused, never moved into March.
const realDay=(y,m,d)=>{const t=Date.UTC(+y,+m-1,+d);return Number.isFinite(t)&&new Date(t).toISOString().slice(0,10)===`${y}-${m}-${d}`;};
function day(s) {
  const m=typeof s==='string'&&/^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  return m&&realDay(m[1],m[2],m[3])?Date.parse(s+'T00:00:00Z'):null;
}
function instant(s) {
  const m=typeof s==='string'&&ISO_AT.exec(s);
  if(!m||!realDay(m[1],m[2],m[3])||+m[4]>23||+m[5]>59||+m[6]>59)return null;
  const t=Date.parse(s);return Number.isFinite(t)?t:null;
}
// Calls of one attempt: the recorded count, else the observed or bound count of a calls budget, else one call per attempt.
function callsOf(u) {
  if(!u||typeof u!=='object')return null;
  if(u.calls!==undefined&&u.calls!==null)return count(u.calls);
  if(u.unit!=='calls')return 1;
  return count(u.observed??u.bound);
}
// A sum with one unknown term is unknown.
const add=(a,b)=>a===null||b===null?null:a+b;
function refuse(reason,fix){const e=Error(reason+'; '+fix);e.refusal=true;throw e;}
function localPath(p,what) {
  if(typeof p!=='string'||!p||/^[\\/]{2}/.test(p)||/^[\\/]{2}/.test(path.resolve(p)))refuse(what+'-path','operator: name a local '+what+' path, never a network share');
  return path.resolve(p);
}
function cascadeSide(events,{since,now,ladder}) {
  // Strength and billing belong to the route that actually ran, read from the ladder; a label on the event never overrides them.
  const routes=new Map(ladder.routes.map(r=>[r.id,r]));
  const attempts=new Map(events.filter(e=>e.schema==='attempt/1').map(e=>[e.attemptId,e]));
  const decisions=events.filter(e=>e.schema==='decision/1'),decided=new Set(decisions.map(d=>d.attemptId));
  // An attempt without its decision, or a decision whose card, kind or shadow flag is unknown, may be a patch parent of the window.
  let unknown=[...attempts.keys()].filter(id=>!decided.has(id)).length;
  const parents=new Map();let orphans=0;
  for(const d of decisions) {
    const card=isObject(d.input)&&isObject(d.input.card)?d.input.card:null,a=attempts.get(d.attemptId);
    const kind=oneOf(card?.outputKind,OUTPUT_KINDS),infra=a?(isObject(a.infrastructure)?flag(a.infrastructure.shadow):null):false;
    const shadow=flag(d.shadow)===true||infra===true?true:flag(d.shadow)===null||infra===null?null:false;
    if(kind!==null&&kind!=='patch'||shadow===true)continue;
    const parentId=form(card?.parent,CARD_ID),node=form(d.nodeId,CARD_ID);
    if(kind===null||shadow===null||parentId===null||node===null){unknown++;continue;}
    const p=parents.get(parentId)||{id:parentId,nodes:new Map(),start:Infinity,end:-Infinity,undated:false,timed:true,
      strong:0,subMinutes:0,localMinutes:0,paidUsd:0,passed:[]};
    const at=count(d.input.now);
    // A deferred or stopped decision took no route, so it started nothing: no call, no minute, no cost and no end.
    const idle=!a&&['deferred','stop'].includes(d.nextAction)&&d.routeKey===null;
    if(at===null)p.undated=true;else{p.start=Math.min(p.start,at);if(!idle)p.end=Math.max(p.end,at);}
    if(a) {
      const work=amount(a.secondsWork),calls=callsOf(a.usage),route=routes.get(a.actualRouteKey);
      const strength=oneOf(route?.strength,['ordinary','strong']),billing=oneOf(route?.billing,['subscription','local','pay-per-use']);
      if(at===null||work===null)p.timed=false;else p.end=Math.max(p.end,at+work*1000);
      p.strong=add(p.strong,strength===null||calls===null?null:strength==='strong'?calls:0);
      const minutes=work===null?null:work/60;
      if(billing==='subscription')p.subMinutes=add(p.subMinutes,minutes);
      else if(billing==='local')p.localMinutes=add(p.localMinutes,minutes);
      // A pay-per-use attempt has no recorded price; an unknown billing or an unknown route has no known cost at all.
      else{p.paidUsd=null;if(billing!=='pay-per-use')p.subMinutes=null;}
      const {acceptedOnce}=L.attemptState(events,a.attemptId);
      // The last attempt of a node in ledger order decides the node.
      p.nodes.set(node,acceptedOnce?'pass':'open');
      if(acceptedOnce)p.passed.push(a.attemptId);
    } else if(idle) {
      if(!p.nodes.has(node))p.nodes.set(node,'open');
    } else {
      // tools/route/drive.cjs appends the decision before the execution and the attempt after it: a decision without its
      // attempt spent unknown calls, seat minutes and money and ended at an unknown time, never zero.
      orphans++;p.strong=p.subMinutes=p.localMinutes=p.paidUsd=null;p.timed=false;
      if(!p.nodes.has(node))p.nodes.set(node,'open');
    }
    parents.set(parentId,p);
  }
  // A settlement without a valid target, confidence or source may settle any parent: its defect is unknown.
  const targets=B.parentTargets(events),settlements=B.parentSettlements(targets,B.confirmed);
  const rejectedParents=new Set([...settlements.values()].filter(s=>s.event.lateResult!=='held').map(s=>s.parentId));
  const target=(v,re)=>v===undefined||v===null||form(v,re)!==null;
  const badSettle=events.filter(e=>e.schema==='settle/1'&&!(target(e.attemptId,ATTEMPT)&&
    (e.parentId==null||form(targets.rows.get(e)?.parentId,CARD_ID)!==null)&&
    (e.confidence==='confirmed'||typeof e.confidence==='number'&&e.confidence>=0&&e.confidence<=1)&&(typeof e.source==='string'||isObject(e.source)))).length;
  // A parent with an undated decision is outside the window only when a dated decision already starts it before the window.
  const all=[...parents.values()],undated=all.filter(p=>p.undated&&!(p.start<since));
  const tasks=all.filter(p=>!p.undated&&p.start>=since&&p.start<=now);
  const rows=tasks.map(p=>{
    if (B.isPilotParent(events,{parentId:p.id})) {
      const evidence=B.parentOutcome(events,p.id,now);
      return {id:p.id,accepted:evidence.accepted,falseAccept:evidence.accepted?evidence.falseAccept:false,
        strong:p.strong,subMinutes:p.subMinutes,localMinutes:p.localMinutes,paidUsd:p.paidUsd,
        seconds:evidence.accepted&&p.timed?(evidence.receipt.acceptedAt-p.start)/1000:null};
    }
    const accepted=p.nodes.size>0&&[...p.nodes.values()].every(v=>v==='pass');
    // A passing gate later settled as a defect is a false acceptance even when a repair passed afterwards.
    const falseAccept=p.passed.some(id=>B.defect(events,id))||accepted&&rejectedParents.has(p.id);
    return {id:p.id,accepted,falseAccept,strong:p.strong,subMinutes:p.subMinutes,localMinutes:p.localMinutes,
      paidUsd:p.paidUsd,seconds:accepted&&p.timed?(p.end-p.start)/1000:null};
  });
  return summarize(rows,{source:'cascade',incomplete:[undated.length&&`cascade has ${undated.length} parents with a decision without a valid input.now; their window is unknown`,
    unknown&&`cascade has ${unknown} decisions or attempts without a valid card, parent, node, outputKind, shadow flag or decision; their parent is unknown`,
    badSettle&&`cascade has ${badSettle} settlements without a valid target, confidence or source`].filter(Boolean),
    notes:[orphans&&`cascade has ${orphans} decisions without their attempt in the ledger; their calls, minutes, cost and end are unknown`].filter(Boolean)});
}
function readRecords(dir) {
  const out=[];let unreadable=0;
  for(const name of fs.readdirSync(dir).filter(n=>/\.terminal\.json$/i.test(n)).sort()) {
    // A record whose name is outside the allowed form is counted unreadable, never silently skipped.
    if(!/^[A-Za-z0-9._@-]+\.terminal\.json$/.test(name)){unreadable++;continue;}
    try {
      const file=path.join(dir,name),st=fs.lstatSync(file);
      if(!st.isFile()||st.size>4*1024*1024){unreadable++;continue;}
      const text=fs.readFileSync(file,'utf8'),t=parseJsonUnique(text);
      if(!isObject(t)){unreadable++;continue;}
      let launch={},launchText='';
      const lf=path.join(dir,name.replace(/\.terminal\.json$/,'.launch.json'));
      // Only a missing launch record is passed over; one that is there and cannot be read makes the pair unreadable.
      const ls=fs.lstatSync(lf,{throwIfNoEntry:false});
      if(ls){
        if(!ls.isFile()||ls.size>4*1024*1024){unreadable++;continue;}
        launchText=fs.readFileSync(lf,'utf8');launch=parseJsonUnique(launchText);
        if(!isObject(launch)){unreadable++;continue;}
      }
      const tuple=isObject(launch.tuple)?launch.tuple:{},cost=isObject(t.cost)?t.cost:{};
      // An end before its own start is not a duration: the end is unknown. The first given value of a field decides; a wrong form is unknown.
      const start=instant(t.startedAt),end=instant(t.endedAt),client=form(given(t.client,tuple.client),CLIENT);
      out.push({name,bytes:JSON.stringify([text,launchText]),task:form(given(t.task,t.stream),TASK),role:oneOf(given(t.launchRole,launch.launchRole,launch.role),LAUNCH_ROLES),
        client,model:modelKey(given(t.model,tuple.model)),
        status:oneOf(t.status,STATUSES),refused:t.status==='REFUSED',start,end:end!==null&&start!==null&&end<start?null:end,wall:amount(t.wallSeconds),
        basis:oneOf(cost.basis,['subscription','priced']),usd:amount(cost.usd)});
    } catch { unreadable++; }
  }
  return {records:out,unreadable};
}
// The live runtime and each archived set are read with the same grammar. A record name in two sets counts once when both
// files are byte-identical; different contents under one name are a contradiction, so the record is unreadable.
function readSets(sets) {
  const read=sets.map(s=>({...s,...readRecords(s.dir)})),byName=new Map();
  let unreadable=read.reduce((n,s)=>n+s.unreadable,0),shared=0,conflicting=0;
  for(const s of read)for(const r of s.records) {
    const seen=byName.get(r.name);
    if(!seen){byName.set(r.name,r);continue;}
    if(seen===null)continue;
    if(seen.bytes===r.bytes){shared++;continue;}
    conflicting++;byName.set(r.name,null);
  }
  unreadable+=conflicting;
  return {sets:read,records:[...byName.values()].filter(Boolean),unreadable,shared,conflicting};
}
// Each set is also reported alone, so a window that shrank when records moved to an archive is visible.
function windowOf(s,opts) {
  const starts=s.records.map(r=>r.start).filter(v=>v!==null),b=baselineSide(s.records,{...opts,unreadable:s.unreadable});
  const at=pick=>starts.length?new Date(starts.reduce(pick)).toISOString():null;
  return {source:s.source,dir:s.dir,records:s.records.length,unreadable:s.unreadable,firstStart:at((a,v)=>Math.min(a,v)),
    lastStart:at((a,v)=>Math.max(a,v)),baselineModel:b.model,baselineTasks:b.tasks,baselineAccepted:b.accepted};
}
// Landings are read from the data root's own history only, never from a repository that merely contains it.
function landings(root) {
  const git=args=>spawnSync('git',['-C',root,...args],{encoding:'utf8',timeout:60000,windowsHide:true,maxBuffer:64*1024*1024,env:closedGitEnv()});
  const top=git(['rev-parse','--show-toplevel']);
  if(top.status!==0||path.resolve(top.stdout.trim()).toLowerCase()!==path.resolve(root).toLowerCase())return null;
  const log=git(['log','--format=%cI%x09%s','--grep=^land ','HEAD']);
  if(log.status!==0)return null;
  const out=new Map();
  for(const line of log.stdout.split('\n')) {
    const m=/^(\S+)\t+land (\S+) as one commit/.exec(line);
    if(!m)continue;
    const at=instant(m[1]);
    // A landing with an unreadable date makes the landing of that task unknown, not absent.
    if(at===null||out.get(m[2])===null)out.set(m[2],null);
    else if(!out.has(m[2])||at<out.get(m[2]))out.set(m[2],at);
  }
  return out.size?out:null;
}
function baselineSide(all,{since,now,landed=null,unreadable=0}) {
  // A launch the gate refused ran no client, whatever its record lacks: it is no launch of the baseline.
  const records=all.filter(r=>!r.refused);
  // A record that may be an author launch of the window but lacks its role, start, task or model, or a Sol author launch
  // without its client, makes the baseline incomplete.
  const maybe=records.filter(r=>(r.role==='author'||r.role===null)&&(r.start===null||r.start>=since&&r.start<=now));
  const unknown=maybe.filter(r=>r.role===null||r.start===null||!r.task||!r.model||r.client===null&&SOL(r.model)).length;
  // The declared role unknown is not an author launch, but one of an unknown or Sol model, or of an unknown task or a task
  // with an author launch in the window, may be an author launch of the baseline: the baseline is incomplete.
  const authorTasks=new Set(maybe.filter(r=>r.role==='author'&&r.task).map(r=>r.task));
  const undeclared=records.filter(r=>r.role==='unknown'&&(r.start===null||r.start>=since&&r.start<=now)&&
    (!r.model||SOL(r.model)||!r.task||authorTasks.has(r.task))).length;
  const incomplete=[unknown&&`baseline has ${unknown} launch records without a valid role, start, task or model, or a sol model without its client`,
    undeclared&&`baseline has ${undeclared} launch records of the declared role unknown that may be author launches (an unknown or sol model, an unknown task or a task with an author launch)`,
    unreadable&&`baseline has ${unreadable} unreadable launch records`].filter(Boolean);
  const window=maybe.filter(r=>r.role==='author'&&r.start!==null&&r.task&&r.model);
  const counts=new Map();
  for(const r of window)if(r.client==='codex'&&SOL(r.model))counts.set(r.model,(counts.get(r.model)||0)+1);
  const ranked=[...counts.entries()].sort((a,b)=>b[1]-a[1]||(a[0]<b[0]?-1:1));
  if(!ranked.length)return {...summarize([],{source:'baseline',incomplete}),model:null,reason:'no codex author launch of a sol model in the window'};
  const model=ranked[0][0],byTask=new Map();
  for(const r of window)byTask.set(r.task,[...(byTask.get(r.task)||[]),r]);
  const rows=[];
  for(const [task,list] of byTask) {
    if(list.some(r=>r.model!==model))continue;
    list.sort((a,b)=>a.start-b.start||(a.name<b.name?-1:1));
    const last=list.at(-1),landedAt=landed?.get(task);
    // Unknown status, landing date, wall time, cost basis or price stays unknown in the row; summarize never reads it as zero.
    const accepted=landed?landedAt===null?null:landedAt!==undefined&&landedAt>=list[0].start&&landedAt<=now:last.status===null?null:last.status==='DONE';
    const earlier=list.slice(0,-1),falseAccept=earlier.some(r=>r.status==='DONE')?true:earlier.some(r=>r.status===null)?null:false;
    const end=landed?landedAt:last.end;
    rows.push({id:task,accepted,falseAccept,strong:list.length,localMinutes:0,
      subMinutes:list.reduce((s,r)=>add(s,r.basis==='subscription'?r.wall===null?null:r.wall/60:r.basis==='priced'?0:null),0),
      paidUsd:list.reduce((s,r)=>add(s,r.basis==='priced'?r.usd:r.basis==='subscription'?0:null),0),
      seconds:accepted!==true||end===null||end===undefined||end<list[0].start?null:(end-list[0].start)/1000});
  }
  return {...summarize(rows,{source:'baseline',incomplete}),acceptedBy:landed?'landing':'done-status',model,codexSolLaunches:ranked.reduce((s,[,n])=>s+n,0),selectedLaunches:ranked[0][1]};
}
// Every aggregate is null when one of its terms is unknown: an unknown row is never dropped, filtered out or read as zero.
function summarize(rows,{source,incomplete=[],notes=[]}) {
  const known=k=>rows.every(r=>r[k]!==null),sum=k=>rows.reduce((s,r)=>add(s,r[k]),0),per=k=>{const v=sum(k);return v===null?null:share(v,rows.length);};
  const accepted=rows.filter(r=>r.accepted===true),ever=rows.filter(r=>r.accepted===true||r.falseAccept===true),falses=ever.filter(r=>r.falseAccept===true);
  const acceptKnown=known('accepted'),everKnown=acceptKnown&&known('falseAccept');
  const times=acceptKnown&&accepted.every(r=>r.seconds!==null)?accepted.map(r=>r.seconds):null,q=x=>times===null?null:quantile(times,x);
  return {source,incomplete,notes,tasks:rows.length,accepted:acceptKnown?accepted.length:null,acceptedShare:acceptKnown?share(accepted.length,rows.length):null,
    everAccepted:everKnown?ever.length:null,falseAccepts:everKnown?falses.length:null,falseAcceptShare:everKnown?share(falses.length,ever.length):null,
    strongCalls:sum('strong'),strongPerTask:per('strong'),subscriptionMinutes:sum('subMinutes'),
    subscriptionMinutesPerTask:per('subMinutes'),localMinutes:sum('localMinutes'),paidUsd:sum('paidUsd'),
    paidUsdPerTask:per('paidUsd'),medianSeconds:q(0.5),p90Seconds:q(0.9)};
}
// The ladder is the one each launch recorded in its decision: a route the shipped ladder never named keeps its strength.
// A launch without a proof of its model, or a reader of unknown strength, is charged as strong, the upper bound of
// drive.cjs pilotUsage; an attempt that called no model is left out. The row counts both, so no window looks better than it was.
function scorePilot({pilot,root,events,now}) {
  if (!pilot) refuse('pilot-unregistered','apply the frozen pilot manifest to this installed host');
  const {canonicalModel}=require('../../.ai/bin/lib/model-identity.cjs');
  const same=(route,model)=>typeof model==='string'&&(route.model===model||canonicalModel(model)!=='UNKNOWN'&&canonicalModel(route.model)===canonicalModel(model));
  const recorded=decision=>{const routes=decision.input?.ladder?.routes;return Array.isArray(routes)?routes.filter(isObject):[];};
  const rows=pilot.manifest.tasks.map(task=>{
    const id=task.id, admission=B.boundPilotAdmission(events,{parentId:id,pilot,root,now});
    const unknown={id,status:'unknown',strong:null,falseAccept:null,unproven:null,withoutCall:null};
    if (!admission) return unknown;
    const start=events.indexOf(admission);
    const decisions=events.filter(e=>e.schema==='decision/1'&&e.input?.card?.parent===id&&e.shadow!==true&&e.routeKey);
    const launches=decisions.map(decision=>({decision,attempt:events.find(e=>e.schema==='attempt/1'&&e.attemptId===decision.attemptId)}));
    if (launches.some(({decision,attempt})=>!B.boundPilotAdmission(events,{parentId:id,decision,now}) ||
        !attempt || events.indexOf(attempt)<=events.indexOf(decision) || attempt.infrastructure?.shadow===true)) return unknown;
    const result=B.parentOutcome(events,id,now);
    const closed=events.filter(e=>e.schema==='pilot-close/1'&&e.parentId===id);
    if (closed.length>1 || closed.length && (result.accepted || events.indexOf(closed[0])<=start ||
        closed[0].at>now || closed[0].at<admission.at || closed[0].admissionHash!==C.digest(admission) ||
        !['failed','abandoned'].includes(closed[0].reason) || launches.some(({attempt})=>events.indexOf(attempt)>=events.indexOf(closed[0])))) return unknown;
    if (!result.accepted && !closed.length) return unknown;
    const called=launches.filter(({attempt})=>callsOf(attempt.usage)!==0||attempt.outputTree);
    const charges=called.map(({decision,attempt})=>{
      const route=recorded(decision).find(r=>r.id===attempt.actualRouteKey);
      const proven=route&&oneOf(route.strength,['ordinary','strong'])&&attempt.rawOutcome!=='model-mismatch'&&same(route,attempt.actualModel);
      return {proven,strong:proven ? route.strength==='strong' : true};
    });
    for(const reader of result.receipt?.certifiedBy||[]) {
      const strengths=new Set(launches.flatMap(({decision})=>recorded(decision)).filter(r=>same(r,reader)).map(r=>r.strength));
      const proven=strengths.size===1&&oneOf([...strengths][0],['ordinary','strong']);
      charges.push({proven,strong:!proven||proven==='strong'});
    }
    return {id,status:result.accepted?'accepted':'failed',strong:charges.some(c=>c.strong),
      falseAccept:result.accepted?result.falseAccept:false,unproven:charges.filter(c=>!c.proven).length,withoutCall:launches.length-called.length};
  });
  // Use contiguous intake positions. An open task ends the measured prefix.
  const gap=rows.findIndex(row=>row.status==='unknown');
  const prefix=gap<0?rows:rows.slice(0,gap);
  const {consecutive,minAccepted,maxFalseAccepts,maxStrongShare}=pilot.manifest.stop;
  const windows=[];
  for(let offset=0;offset+consecutive<=prefix.length;offset++) {
    const window=prefix.slice(offset,offset+consecutive);
    const accepted=window.filter(row=>row.status==='accepted').length;
    const falseAccepts=window.some(row=>row.falseAccept===null)?null:window.filter(row=>row.falseAccept).length;
    const strongShare=window.some(row=>row.strong===null)?null:window.filter(row=>row.strong).length/consecutive;
    const result=accepted<minAccepted || falseAccepts!==null&&falseAccepts>maxFalseAccepts || strongShare!==null&&strongShare>maxStrongShare?'FAIL':
      falseAccepts===null || strongShare===null?'UNKNOWN':'PASS';
    windows.push({first:window[0].id,last:window.at(-1).id,accepted,falseAccepts,strongShare,result});
    if (result==='PASS') break;
  }
  return {schema:'pilot-metrics/1',manifestHash:C.digest(pilot.manifest),project:pilot.manifest.project,rows,windows,
    result:windows.some(row=>row.result==='PASS')?'PASS':prefix.length===rows.length&&windows.every(row=>row.result==='FAIL')?'FAIL':'UNKNOWN'};
}
function bars(c,b,minTasks) {
  const few=[...c.incomplete,...b.incomplete,c.tasks<minTasks&&`cascade has ${c.tasks} tasks, fewer than ${minTasks}`,
    b.tasks<minTasks&&`baseline has ${b.tasks} tasks, fewer than ${minTasks}`].filter(Boolean);
  const out=[];
  const bar=(name,need,test,numbers)=>{
    if(few.length)return out.push({bar:name,verdict:'UNKNOWN',reason:few.join('; '),numbers});
    const missing=need.filter(v=>v===null||v===undefined||!Number.isFinite(v));
    out.push(missing.length?{bar:name,verdict:'UNKNOWN',reason:'a value is missing on one side',numbers}:{bar:name,verdict:test()?'PASS':'FAIL',numbers});
  };
  bar('accepted-share',[c.acceptedShare,b.acceptedShare],()=>c.acceptedShare>=b.acceptedShare,
    `cascade ${round(c.acceptedShare)} >= baseline ${round(b.acceptedShare)}`);
  bar('false-accept-share',[c.falseAcceptShare,b.falseAcceptShare],()=>c.falseAcceptShare<=b.falseAcceptShare,
    `cascade ${round(c.falseAcceptShare)} <= baseline ${round(b.falseAcceptShare)}`);
  bar('strong-calls',[c.strongPerTask,b.strongPerTask],()=>c.strongPerTask<=STRONG_SHARE*b.strongPerTask,
    `cascade ${round(c.strongPerTask)} per task <= ${STRONG_SHARE} x baseline ${round(b.strongPerTask)} per task`);
  bar('cost',[c.subscriptionMinutesPerTask,b.subscriptionMinutesPerTask,c.paidUsdPerTask,b.paidUsdPerTask],
    ()=>c.subscriptionMinutesPerTask<=b.subscriptionMinutesPerTask&&c.paidUsdPerTask<=b.paidUsdPerTask,
    `subscription minutes per task cascade ${round(c.subscriptionMinutesPerTask)} <= baseline ${round(b.subscriptionMinutesPerTask)}; `+
    `paid USD per task cascade ${round(c.paidUsdPerTask)} <= baseline ${round(b.paidUsdPerTask)}`);
  bar('time',[c.medianSeconds,b.medianSeconds,c.p90Seconds,b.p90Seconds],
    ()=>c.medianSeconds<=MEDIAN_X*b.medianSeconds&&c.p90Seconds<=P90_X*b.p90Seconds,
    `median cascade ${round(c.medianSeconds)} s <= ${MEDIAN_X} x baseline ${round(b.medianSeconds)} s; p90 cascade ${round(c.p90Seconds)} s <= ${P90_X} x baseline ${round(b.p90Seconds)} s`);
  return out;
}
function measure({dataRoot,ledger,runtime,archives=[],since,now,minTasks=MIN_TASKS,ladder=R.DEFAULT_LADDER}) {
  const ms=v=>Number.isSafeInteger(v)&&Math.abs(v)<=MAX_TIME;
  if(!ms(since)||!ms(now)||now<since)refuse('window',`operator: pass since and now as integer UTC milliseconds, since <= now <= ${MAX_TIME}`);
  const reasons=[];
  let events=[];
  if(!fs.existsSync(ledger))reasons.push(`no cascade ledger at ${ledger}`);
  else try{events=L.read(ledger);}catch(e){refuse('ledger-unreadable '+e.message,'operator: name the complete native attempt ledger (UTF-8, LF, one event per line) with --ledger');}
  const cascade=cascadeSide(events,{since,now,ladder});
  if(fs.existsSync(ledger)&&!cascade.tasks)reasons.push('the cascade ledger holds no patch parent in the window');
  let baseline,unreadable=0,windows=[],shared=0;
  const isDir=d=>fs.existsSync(d)&&fs.lstatSync(d).isDirectory();
  // An archive named by the operator must exist: a typo never shrinks the window silently.
  for(const d of archives)if(!isDir(d))refuse('archive',`operator: name an existing directory of archived launch records with --archive (${d})`);
  const sets=[...isDir(runtime)?[{source:'live',dir:runtime}]:[],...archives.map(dir=>({source:'archive',dir}))];
  if(!isDir(runtime))reasons.push(`no launch records at ${runtime}`);
  if(!sets.length)baseline={...summarize([],{source:'baseline'}),model:null};
  else {
    const read=readSets(sets),landed=landings(dataRoot);unreadable=read.unreadable;shared=read.shared;
    baseline=baselineSide(read.records,{since,now,landed,unreadable});
    if(baseline.reason)reasons.push(baseline.reason);
    windows=read.sets.map(s=>windowOf(s,{since,now,landed}));
  }
  reasons.push(...cascade.incomplete,...cascade.notes,...baseline.incomplete);
  const rows=bars(cascade,baseline,minTasks);
  const result=rows.some(r=>r.verdict==='FAIL')?'FAIL':rows.every(r=>r.verdict==='PASS')?'PASS':'UNKNOWN';
  return {schema:'cascade-metrics/1',dataRoot,ledger,runtime,archives,since:new Date(since).toISOString(),asOf:new Date(now).toISOString(),
    minTasks,rules:RULES,reasons,unreadableRecords:unreadable,sharedRecords:shared,windows,cascade,baseline,bars:rows,result};
}
function render(r) {
  const side=(name,s)=>`${name}: tasks=${s.tasks} accepted=${s.accepted} share=${round(s.acceptedShare)} falseAccepts=${s.falseAccepts} `+
    `share=${round(s.falseAcceptShare)} strongCalls=${s.strongCalls} perTask=${round(s.strongPerTask)} subscriptionMinutes=${round(s.subscriptionMinutes)} `+
    `paidUsd=${round(s.paidUsd)} localMinutes=${round(s.localMinutes)} medianSeconds=${round(s.medianSeconds)} p90Seconds=${round(s.p90Seconds)}`;
  return [`CASCADE-METRICS since=${r.since} asOf=${r.asOf} dataRoot=${r.dataRoot} minTasks=${r.minTasks}`,
    `ledger=${r.ledger}`,`runtime=${r.runtime} archives=${r.archives.length?r.archives.join(','):'none'} unreadableRecords=${r.unreadableRecords} sharedRecords=${r.sharedRecords}`,
    ...r.windows.map(w=>`window ${w.source} ${w.dir}: records=${w.records} unreadable=${w.unreadable} starts=${w.firstStart??'none'}..${w.lastStart??'none'} `+
      `baseline model=${w.baselineModel??'none'} tasks=${w.baselineTasks} accepted=${w.baselineAccepted}`),
    `baseline model=${r.baseline.model??'none'}${r.baseline.model?` (${r.baseline.selectedLaunches} of ${r.baseline.codexSolLaunches} codex sol author launches) acceptedBy=${r.baseline.acceptedBy}`:''}`,
    ...Object.entries(r.rules).map(([k,v])=>`rule ${k}: ${v}`),
    side('cascade',r.cascade),side('baseline',r.baseline),
    ...r.reasons.map(x=>`reason: ${x}`),
    ...r.bars.map(b=>`BAR ${b.bar} ${b.verdict} ${b.numbers}${b.reason?' ('+b.reason+')':''}`),
    `RESULT ${r.result}`].join('\n');
}
function main(argv,say=s=>console.log(s)) {
  const opts={},archives=[],allowed=['--since','--host-root','--root','--ledger','--runtime','--archive','--now','--min-tasks','--json','--pilot'];
  for(let i=0;i<argv.length;i++) {
    if(!allowed.includes(argv[i])||Object.hasOwn(opts,argv[i]))refuse('usage','operator: node tools/route/cascade-metrics.cjs --since YYYY-MM-DD [--host-root DIR] [--ledger FILE] [--runtime DIR] [--archive DIR]... [--now MS] [--min-tasks N] [--json]');
    if(['--json','--pilot'].includes(argv[i])){opts[argv[i]]=true;continue;}
    if(!argv[i+1]||argv[i+1].startsWith('--'))refuse('usage','operator: give a value to '+argv[i]);
    // --archive may be repeated, one directory of archived launch records each; every other option is given once.
    if(argv[i]==='--archive'){archives.push(argv[++i]);continue;}
    opts[argv[i]]=argv[++i];
  }
  if (opts['--pilot']) {
    if (opts['--since'] || archives.length || opts['--min-tasks'] || opts['--runtime'] || opts['--host-root']&&opts['--root']) refuse('pilot-options','use one host root, a ledger and optionally --now');
    const root=localPath(opts['--host-root']||opts['--root']||process.cwd(),'root');
    const now=opts['--now']===undefined?Date.now():/^(0|[1-9]\d{0,15})$/.test(opts['--now'])?Number(opts['--now']):NaN;
    if (!Number.isSafeInteger(now)||now<0||now>MAX_TIME) refuse('now','supply integer UTC milliseconds');
    const pilot=require('../../.ai/bin/lib/check-executors.cjs').pilotManifest(root);
    const ledger=localPath(path.resolve(root,opts['--ledger']||'events.jsonl'),'ledger');
    const result=scorePilot({pilot,root,events:L.read(ledger),now});
    say(JSON.stringify(result,null,2));
    return {PASS:0,FAIL:1,UNKNOWN:3}[result.result];
  }
  // Exact allowed forms: a real calendar day, decimal digits only for --now and --min-tasks.
  const since=day(opts['--since']);
  if(since===null)refuse('since','operator: pass --since YYYY-MM-DD, a real calendar day');
  const digits=(v,re)=>typeof v==='string'&&re.test(v)?Number(v):NaN;
  const now=opts['--now']===undefined?Date.now():digits(opts['--now'],/^(0|[1-9]\d{0,15})$/);
  if(!Number.isSafeInteger(now)||now<since||now>MAX_TIME)refuse('now',`operator: pass --now as integer UTC milliseconds (decimal digits) from --since to ${MAX_TIME}, the last instant a date can hold`);
  const minTasks=opts['--min-tasks']===undefined?MIN_TASKS:digits(opts['--min-tasks'],/^[1-9]\d{0,8}$/);
  if(!Number.isSafeInteger(minTasks))refuse('min-tasks','operator: pass a positive integer --min-tasks (decimal digits)');
  if(opts['--host-root']&&opts['--root'])refuse('usage','operator: name either --host-root or --root');
  const dataRoot=localPath(opts['--host-root']||opts['--root']||process.cwd(),'root');
  const result=measure({dataRoot,since,now,minTasks,
    ledger:localPath(opts['--ledger']?path.resolve(dataRoot,opts['--ledger']):path.join(dataRoot,'events.jsonl'),'ledger'),
    runtime:localPath(opts['--runtime']?path.resolve(dataRoot,opts['--runtime']):path.join(dataRoot,'.ai','runtime'),'runtime'),
    archives:archives.map(a=>localPath(path.resolve(dataRoot,a),'archive'))});
  say(opts['--json']?JSON.stringify(result,null,2):render(result));
  return {PASS:0,FAIL:1,UNKNOWN:3}[result.result];
}
module.exports={measure,cascadeSide,baselineSide,bars,render,main,day,instant,scorePilot,RULES,MIN_TASKS};
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2)))try{process.exitCode=main(process.argv.slice(2));}catch(e){console.error('cascade-metrics-refused: '+e.message);process.exitCode=2;}
