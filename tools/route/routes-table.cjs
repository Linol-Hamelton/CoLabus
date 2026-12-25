#!/usr/bin/env node
'use strict';
// Render only recorded observations; an unlabelled success is never pRight.
const fs=require('node:fs');
const path=require('node:path');
const C=require('../../.ai/bin/lib/plan-contract.cjs');
const R=require('./router.cjs');
const L=require('./attempt-ledger.cjs');
const B=require('./outcome-bank.cjs');
const quantile=(values,q)=>values.length?[...values].sort((a,b)=>a-b)[Math.ceil(values.length*q)-1]:null;
const cell=v=>String(v??'unknown').replace(/\|/g,'\\|').replace(/[\r\n]/g,' ');
function build({events=[],ladder=R.DEFAULT_LADDER,budgets=R.DEFAULT_BUDGETS,now=0}={}) {
  for(const e of events)C.assertEvent(e);
  const rows=[];
  for(const route of ladder.routes) for(const effort of route.efforts) {
    const decisions=events.filter(e=>e.schema==='decision/1'&&e.routeKey===route.id&&e.effort===effort);
    const attempts=decisions.flatMap(d=>events.filter(a=>a.schema==='attempt/1'&&a.attemptId===d.attemptId));
    const roles={};let falseAccepts=0,defects=0;
    for(const a of attempts) {
      const d=decisions.find(d=>d.attemptId===a.attemptId),gates=events.filter(g=>g.schema==='gate/1'&&g.attemptId===a.attemptId);
      const g=gates.at(-1),settle=B.settlement(events,a.attemptId);
      const key=[d.role,d.input.card.kind,g?.oracleObserved||'O0',a.observedEffort,a.infrastructure?.shadow?'shadow':'ordinary'].join('/');
      const s=roles[key]||{attempts:0,passed:0,labelled:0,right:0};s.attempts++;
      if(g?.verdict==='pass')s.passed++;
      // held is the immediate gate settlement, not independent later evidence.
      if(settle?.source?.independent===true && B.confirmed(settle) || B.independent(settle)){s.labelled++;if(settle.lateResult==='held')s.right++;}
      if(settle&&settle.lateResult!=='held'&&g?.verdict==='pass')falseAccepts++;
      if(C.outcomeOf(a.rawOutcome).updates==='route-defect')defects++;
      roles[key]=s;
    }
    for(const s of Object.values(roles)) {
      const p=(s.passed+1)/(s.attempts+2),radius=1.96*Math.sqrt(p*(1-p)/(s.attempts+2));
      s.interval=[Math.max(0,p-radius),Math.min(1,p+radius)];
    }
    const last=attempts.at(-1),health=last?R.noteHealth(null,{result:last.rawOutcome},decisions.at(-1).input.now):{status:'unknown',cooldownUntil:0};
    rows.push({routeKey:route.id,endpoint:route.endpoint||route.id,model:route.model,
      family:require('../../.ai/bin/lib/lineage-family.cjs').modelFamily(route.model),wrapper:route.contract?.route.client||route.billing,
      hardware:route.hardware||'unknown',effort,billing:route.billing,limitGroup:route.limitGroup,
      contextTokens:route.contextTokens,tools:route.tools,status:R.liveAt({r:health},now).r.status,
      observedAt:decisions.at(-1)?.input.now??null,retryAt:health.cooldownUntil||null,
      quota:require('./drive.cjs').windowState(events,route.limitGroup,budgets.windows?.[route.limitGroup],now),
      roles,p50:quantile(attempts.map(a=>a.secondsWork),0.5),p90:quantile(attempts.map(a=>a.secondsWork),0.9),
      timeoutCensored:attempts.some(a=>a.rawOutcome==='timeout'),falseAccepts,defects,
      recheckAttempts:B.rechecks(events).filter(id=>attempts.some(a=>a.attemptId===id)),
      skipped:route.billing==='pay-per-use'?'billing-not-permitted':route.billing==='local'&&
        (!route.writeAllowed||!B.writeAdmission(events,{routeKey:route.id,model:route.model,effort}).allowed)?'write: local-write-unmeasured':null});
  }
  const data={schema:'routes-table/1',registryVersion:C.digest(ladder),ledgerHash:C.digest(events),asOf:now,rows};
  const header=['# Маршруты и наблюдения','',
    'Производный файл. Генератор: `node tools/route/routes-table.cjs --ledger FILE --output FILE --json-output FILE --now MS`.',
    'Пустые наблюдения означают unknown. Приоры среза не выдаются за новые попытки; held без независимой метки не входит в pRight.','',
    '| Маршрут / endpoint / усилие | Модель / семейство / обвязка | Оплата / лимит / расход | Контекст / инструменты / оборудование | Состояние / наблюдение / повтор | Роль / вид / O / наблюдённое усилие: ворота; независимо верен; интервал | p50 / p90 / обрезано | Ложные приёмки / дефекты / пропуск |',
    '|---|---|---|---|---|---|---|---|'];
  for(const row of rows)header.push('| '+[
    `${row.routeKey} / ${row.endpoint} / ${row.effort}`,`${row.model} / ${row.family} / ${row.wrapper}`,
    `${row.billing} / ${row.limitGroup} / ${row.quota.used??'unknown'} из ${row.quota.limit??'unknown'}`,
    `${row.contextTokens} / ${row.tools.join(',')} / ${row.hardware}`,
    `${row.status} / ${row.observedAt??'unknown'} / ${row.retryAt??'unknown'}`,
    Object.entries(row.roles).map(([k,s])=>`${k}: ${s.passed}/${s.attempts}; ${s.right}/${s.labelled}; ${s.interval.map(x=>x.toFixed(3)).join('..')}`).join('; ')||'unknown',
    `${row.p50??'unknown'} / ${row.p90??'unknown'} / ${row.timeoutCensored}`,
    `${row.falseAccepts} / ${row.defects} / ${row.skipped??'unknown'}`].map(cell).join(' | ')+' |');
  header.push('',`ledgerHash: ${data.ledgerHash}`,'');
  return {data,json:JSON.stringify(C.canonical(data),null,2)+'\n',markdown:header.join('\n')};
}
function main(argv) {
  const check=argv[0]==='--check';
  if(check)argv=argv.slice(1);
  const opts={};
  for(let i=0;i<argv.length;i+=2){if(!['--ledger','--output','--json-output','--now','--ladder','--budgets'].includes(argv[i])||opts[argv[i]]||!argv[i+1])throw Error('usage; name ledger, output, json-output, native ladder/budgets and explicit now');opts[argv[i]]=argv[i+1];}
  const config=file=>{
    const full=path.resolve(file),safe=require('../../.ai/bin/lib/path-safe.cjs');
    if(/^[\\/]{2}/.test(full)||require('../../.ai/bin/lib/protected-paths.cjs').isProtectedPath(full,{mode:'segment'}))throw Error('config-path; operator: use a local regular native configuration file');
    const read=safe.readFileGuarded(path.dirname(full),path.basename(full),{maxBytes:2000000});
    if(!read.ok)throw Error('config-read; operator: restore a local regular native configuration file');
    const text=require('../../.ai/bin/lib/text-safe.cjs'),decoded=text.decode(read.bytes,{bom:'refuse',crlf:'refuse',invisible:'refuse'});
    if(!decoded.ok)throw Error('config-encoding; operator: restore UTF-8 without BOM and LF');
    return text.parseJsonUnique(decoded.text);
  };
  const ladder=opts['--ladder']?config(opts['--ladder']):R.DEFAULT_LADDER;
  const budgets=opts['--budgets']?config(opts['--budgets']):R.DEFAULT_BUDGETS;
  R.config(ladder,budgets);
  const events=opts['--ledger']?L.read(opts['--ledger']):[];
  const now=opts['--now']===undefined?Math.max(0,...events.filter(e=>e.schema==='decision/1').map(e=>e.input.now)):Number(opts['--now']);
  if(!Number.isSafeInteger(now)||now<0)throw Error('invalid-now; provide integer UTC milliseconds');
  const out=build({events,now,ladder,budgets});
  if(check) {
    const markdown=opts['--output']||path.resolve(__dirname,'../../docs/ops/route/ROUTES.md');
    const json=opts['--json-output']||path.resolve(__dirname,'../../docs/ops/route/routes.json');
    return fs.existsSync(markdown)&&fs.existsSync(json)&&fs.readFileSync(markdown,'utf8')===out.markdown&&fs.readFileSync(json,'utf8')===out.json?0:1;
  }
  const write=(file,text)=>{
    const full=path.resolve(file);
    if(/(?:^|[\\/])(?:\.git|\.aws|\.ssh|\.codex)(?:[\\/]|$)/i.test(full)||require('../../.ai/bin/lib/protected-paths.cjs').isProtectedPath(full,{mode:'segment'})||full.startsWith('\\\\'))throw Error('output-path; choose a safe local regular file');
    if(!require('../../.ai/bin/lib/path-safe.cjs').writeAtomicGuarded(full,Buffer.from(text),{root:path.dirname(full)}).ok)throw Error('output-path; choose a safe local regular file');
  };
  if(opts['--output'])write(opts['--output'],out.markdown);else process.stdout.write(out.markdown);
  if(opts['--json-output'])write(opts['--json-output'],out.json);
  return 0;
}
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2)))try{process.exitCode=main(process.argv.slice(2));}catch(e){console.error('routes-refused: '+e.message);process.exitCode=2;}
module.exports={build,main};
