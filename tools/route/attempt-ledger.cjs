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
const GATE_ORDER = Object.freeze({ infra:0, inconclusive:1, 'invalid-criterion':2, fail:3, pass:4 });

function envelopeRefusal(rows, attempt) {
  if (Object.hasOwn(attempt.infrastructure ?? {}, 'budgetRefusal')) return attempt.infrastructure.budgetRefusal;
  const budget = rows.find(row => row.schema === 'decision/1' && row.decisionId === attempt.decisionId)?.input?.card?.budget;
  if (!budget || attempt.usage?.tokens === undefined) return null;
  // Older rows recorded the original usage without naming the refusal.
  try {
    C.usageOf({ exitReason:attempt.rawOutcome, seconds:attempt.secondsWork,
      tokens:{total:attempt.usage.tokens}, calls:attempt.usage.calls }, budget);
    return null;
  } catch (error) {
    return error.message;
  }
}

// The gate that stands for a result tree is its strongest row, in whatever order the rows were written.
// Only a failure that names the passing gate takes it back: a recorded rejection, as a late settlement is.
function standingGate(rows, outputTree) {
  const gates = rows.filter(row => row.schema === 'gate/1' && row.after === outputTree);
  const gate = gates.reduce((best,row) => GATE_ORDER[row.verdict] > (best ? GATE_ORDER[best.verdict] : -1) ? row : best, null);
  const rejection = gate?.verdict === 'pass' && gates.find(row => row.verdict === 'fail' && row.supersedes === C.digest(gate));
  return { gate:rejection || gate, rejected:Boolean(rejection) };
}

// The one answer about a paid attempt, from its rows alone. next names what a repeated command does by itself:
// settle writes the missing settlement, check runs the check on the kept tree again, reading does so once a reading is supplied.
// Without it the attempt waits for an act from outside, or its card is free for the next route (result is not pending).
function attemptState(events, attemptId) {
  const rows = events.filter(row => row.attemptId === attemptId);
  const attempt = rows.find(row => row.schema === 'attempt/1');
  if (!attempt) return { attemptId, action:'deferred', reason:'pending-acceptance', result:'pending', next:null };
  const { gate, rejected } = standingGate(rows, attempt.outputTree);
  const settles = rows.filter(row => row.schema === 'settle/1');
  const settled = settles.filter(row => row.confidence === 1 || row.confidence === 'confirmed');
  const settlement = gate && /^sha256:[a-f0-9]{64}$/.test(gate.checkedHash) && settled.find(row => row.lateResult === 'held' &&
    (row.source?.gateRef ? row.source.gateRef === C.digest(gate) : row.source?.gate === gate.checkedHash));
  const base = { attempt, gate, rejected, settlement };
  const state = (action, reason, result = reason, next = null) => ({ ...base, action, reason, result, next });
  const refusal = envelopeRefusal(rows, attempt);
  if (refusal) return { ...state('deferred', refusal, 'budget-exhausted'), budgetRefusal:refusal };
  if (attempt.infrastructure?.shadow) {
    const verdict = gate?.verdict || 'infra';
    return state('shadow-recorded', verdict, { fail:'acceptance-fail', 'invalid-criterion':'invalid-criterion' }[verdict] || 'pending');
  }
  base.acceptedOnce = Boolean(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(attempt.outputTree) && gate?.verdict === 'pass' && settlement);
  if (settled.at(-1)?.lateResult && settled.at(-1).lateResult !== 'held') {
    return state('deferred', 'audit-rejected', 'pending');
  }
  if (gate?.verdict === 'pass') {
    if (base.acceptedOnce) return state('accepted', 'accepted');
    return settles.length ? state('deferred', 'settlement-conflict', 'pending') : state('deferred', 'settlement-pending', 'pending', 'settle');
  }
  if (gate?.verdict === 'fail') return state('continue', 'acceptance-fail');
  if (gate?.verdict === 'invalid-criterion') return state('deferred', 'invalid-criterion');
  // A verdict that only the attempt row names is no gate: the kept tree still waits for its check.
  const raw = attempt.rawOutcome, unjudged = raw === 'pending' || C.outcomeOf(raw).updates === 'gate';
  if (attempt.outputTree && (gate || unjudged)) {
    return state('deferred', gate?.verdict || 'pending-acceptance', 'pending', gate?.verdict === 'inconclusive' ? 'reading' : 'check');
  }
  // No tree was kept and the gate says why: nothing is left to check, so the call ends as a failure of the infrastructure.
  if (gate?.verdict === 'infra' && unjudged) return state('deferred', 'infra', 'infra-fail');
  if (unjudged) return state('deferred', 'pending-acceptance', 'pending');
  if (!gate && ['cooldown','next-route','retry-peer'].includes(C.outcomeOf(raw).action)) return state('continue', raw);
  return state('deferred', gate?.verdict || raw, raw);
}
const LOCK_WAIT_MS = 10000;
// Windows answers a lock whose removal is still pending with an access error, never with EEXIST.
const LOCKED = ['EEXIST','EPERM','EACCES','EBUSY'];
const pause = leftMs => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,Math.max(1,Math.min(leftMs,15+Math.random()*60))); };
// Another writer holds the lock for one append. Wait for it in jittered steps on a monotonic clock, never past the bound.
function writerLock(root, lock, waitMs) {
  const end = performance.now()+waitMs;
  for (;;) {
    let refused = null;
    const guarded = safe.realInside(root,path.basename(lock),{refuseHardlinks:true});
    if (guarded.ok && !guarded.exists) {
      try { return fs.openSync(lock,'wx'); }
      catch (e) { if (!LOCKED.includes(e.code)) throw e; refused = e; }
    }
    const left = end-performance.now();
    if (left <= 0) throw refused && refused.code !== 'EEXIST' && !fs.existsSync(lock) ? refused : Error('ledger-busy');
    pause(left);
  }
}
function append(file, event, validate, prepare, {waitMs = LOCK_WAIT_MS} = {}) {
  C.assertEvent(event);
  const parse=pilotRecord(event) ? parsePilotJson : parseJsonUnique;
  event=parse(JSON.stringify(C.canonical(event)));
  C.assertEvent(event);
  const full = path.resolve(file), root = path.dirname(full), name = path.basename(full);
  if (protectedPaths.isProtectedPath(full,{mode:'segment'})) throw Error('ledger-path; use a local unprotected coordinator ledger');
  // Resolve the complete path, including every parent, before acquiring the writer lock.
  const g = safe.realInside(root,name,{refuseHardlinks:true});
  if (!g.ok) throw Error('ledger-path; restore a safe local ledger path');
  const lock = full + '.lock', fd = writerLock(root,lock,waitMs), identity = fs.fstatSync(fd,{bigint:true});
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
module.exports = { read, append, attemptState, GATE_ORDER, charges, keyOf, pause, LOCKED };
