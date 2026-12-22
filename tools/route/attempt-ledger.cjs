'use strict';
// One append-only event stream. A duplicate delivery never creates another charge.
const fs = require('node:fs');
const path = require('node:path');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const { parsePilotJson } = require('../../.ai/bin/lib/check-executors.cjs');
const C = require('../../.ai/bin/lib/plan-contract.cjs');
const protectedPaths = require('../../.ai/bin/lib/protected-paths.cjs');
const keyOf = e => e.schema === 'forecast/1' ? [e.schema,e.subject,e.baseTree,C.digest(e)].join(':')
  : e.schema === 'parent/1' ? [e.schema,e.planHash].join(':')
  : e.schema === 'parent-progress/1' ? [e.schema,e.planHash,e.outcome,e.reason,e.preWork].join(':')
  : [e.schema, e.attemptId || e.parentId, e.supersedes || ''].join(':');
const pilotRecord = event => event.schema.startsWith('pilot-') ||
  event.input?.authorization?.pilotAdmissionHash!==undefined ||
  event.integrationReceipt?.admissionHash!==undefined || event.source?.kind==='pilot-delayed-audit/1';
function readState(file) {
  const root = path.dirname(path.resolve(file)), name = path.basename(file);
  const g = safe.realInside(root,name,{refuseHardlinks:true});
  if (!g.ok || g.exists && g.type !== 'file') throw Error('ledger-path');
  if (!g.exists) return {events:[],bytes:Buffer.alloc(0)};
  const r = safe.readFileGuarded(root,name,{maxBytes:32*1024*1024});
  if (!r.ok) throw Error('ledger-unreadable');
  const text = r.bytes.toString('utf8');
  if(!Buffer.from(text,'utf8').equals(r.bytes))throw Error('ledger-encoding');
  if (text && !text.endsWith('\n') || text.includes('\r') || text.charCodeAt(0) === 0xfeff) throw Error('ledger-incomplete');
  const pilotAttempts = new Set();
  const events=text.split('\n').filter(Boolean).map(line=>{
    const event=C.assertEvent(parseJsonUnique(line));
    const pilot=pilotRecord(event);
    if (pilot && event.schema==='decision/1') pilotAttempts.add(event.attemptId);
    return pilot || pilotAttempts.has(event.attemptId) ? parsePilotJson(line) : event;
  });
  return {events,bytes:r.bytes};
}
const read = file => readState(file).events;
function append(file, event, validate, prepare) {
  C.assertEvent(event);
  const parse=pilotRecord(event) ? parsePilotJson : parseJsonUnique;
  event=parse(JSON.stringify(C.canonical(event)));
  C.assertEvent(event);
  const full = path.resolve(file), root = path.dirname(full), name = path.basename(full);
  if (protectedPaths.isProtectedPath(full,{mode:'segment'})) throw Error('ledger-path; use a local unprotected coordinator ledger');
  // Resolve the complete path, including every parent, before acquiring the writer lock.
  const g = safe.realInside(root,name,{refuseHardlinks:true});
  if (!g.ok) throw Error('ledger-path; restore a safe local ledger path');
  const lock = full + '.lock', guarded = safe.realInside(root,path.basename(lock),{refuseHardlinks:true});
  if (!guarded.ok || guarded.exists) throw Error('ledger-busy');
  const fd = fs.openSync(lock,'wx'), identity = fs.fstatSync(fd,{bigint:true});
  try {
    const {events,bytes} = readState(full);
    // Resolve aliases against the same snapshot used for deduplication and validation.
    if (prepare) event = C.assertEvent(prepare(events,event));
    const key = keyOf(event), prior = events.find(e => keyOf(e) === key);
    if (prior) {
      if (JSON.stringify(C.canonical(prior)) !== JSON.stringify(C.canonical(event))) throw Error('event-conflict');
      return { appended: false, key };
    }
    validate?.(events, event);
    const next = Buffer.concat([bytes,Buffer.from(JSON.stringify(C.canonical(event))+'\n')]);
    if(next.length>32*1024*1024)throw Error('ledger-full');
    const written = safe.writeAtomicGuarded(full,next,{root});
    if (!written.ok || written.closeError) throw Error('ledger-write');
    return { appended: true, key };
  } finally {
    const named = fs.lstatSync(lock,{bigint:true});
    fs.closeSync(fd);
    if (named.ino !== identity.ino || named.dev !== identity.dev || named.isSymbolicLink()) throw Error('ledger-lock-changed');
    fs.unlinkSync(lock);
  }
}
function charges(events) {
  const charged = new Set(), total = { calls:0, tokens:0, minutes:0, attempts:0 };
  for (const e of events) {
    C.assertEvent(e);
    if (e.schema !== 'attempt/1' || charged.has(e.attemptId)) continue;
    charged.add(e.attemptId);
    total.attempts++;
    total.calls += e.usage.calls ?? (e.usage.unit === 'calls' ? e.usage.observed ?? e.usage.bound : 1);
    const tokens=e.usage.tokens === undefined ? e.usage.unit === 'tokens' ? e.usage.observed ?? e.usage.bound : null : e.usage.tokens;
    total.tokens = total.tokens === null || tokens === null ? null : total.tokens+tokens;
    total.minutes += e.secondsWork/60;
  }
  return total;
}
module.exports = { read, append, charges, keyOf };
