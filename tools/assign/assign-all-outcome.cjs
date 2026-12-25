'use strict';
// The outcome of every automatic launch and its reading by the assignment. One intent has one named phase at any
// time, read from its exclusive files only: absent, intent-written, spawning, spawned, not-started, ambiguous or
// closed. A power loss in the middle of a launch leaves the files as they were; recover() names the phase from them
// and closes the attempt once, so an intent is never lost and never started twice.
//
//   phaseOf(store, id)                    the named phase of one intent
//   finishAttempt(store, id, outcome)     the one closing record of an attempt; a repeat of the same result is a duplicate
//   recover(store, id, probe)             the closing of an attempt whose wrapper is gone
//   retryAllowed(store, id, probe)        the second and last attempt of an intent, only after a proven close
//   runsOf(store) / killcheckRun(...)     the outcomes as the rows of killcheck, and its actions on the state
//   resumeCheck(...) / resume(...)        the operator's return of a demoted class or a hold, after two accepted advise pairs
// No model is launched and no network is used here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const S = require('./assign-all-schema.cjs');
const assignState = require('./assign-state.cjs');
const { killcheck } = require('./assign-killcheck.cjs');
const { refuse } = S;

const OUTCOME_SCHEMA = 'assign-outcome/1';
const CLOSING = Object.freeze(['done', 'failed', 'not-started']);
// The closings recovery writes. None of them is a fault of the model: killcheck does not count them as failures.
const CRASH = Object.freeze({ gone: 'CRASH_RECOVERED', unproven: 'CRASH_SPAWN_UNPROVEN', ambiguous: 'CRASH_AMBIGUOUS' });
const NOT_MODEL = Object.freeze(Object.values(CRASH));
// Two boot times closer than this are one boot; a later boot means every process of the earlier one is gone.
const BOOT_TOLERANCE_MS = 120000;
const VERDICTS = ['PASS', 'RECOMMENDATION', 'FAIL', 'BLOCKED', 'NONE'];
const SHA = /^[a-f0-9]{64}$/;
const stamp = s => typeof s === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const iso = ms => new Date(ms).toISOString();
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const closed = (v, keys) => plain(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));

// The closed outcome of launch-assign/2. A not-started attempt carries no failure class and no wall time.
function validateOutcome(o) {
  const ok = closed(o, ['status', 'failureClass', 'wallSeconds', 'verdicts', 'closedAt']) && CLOSING.includes(o.status)
    && (o.failureClass === null || typeof o.failureClass === 'string' && /^[A-Z_]{2,40}$/.test(o.failureClass))
    && (o.wallSeconds === null || typeof o.wallSeconds === 'number' && Number.isFinite(o.wallSeconds) && o.wallSeconds >= 0)
    && Array.isArray(o.verdicts) && o.verdicts.length <= 10 && o.verdicts.every(x => VERDICTS.includes(x)) && stamp(o.closedAt)
    && (o.status !== 'not-started' || o.failureClass === null && o.wallSeconds === null) && (o.status !== 'done' || o.failureClass === null);
  if (!ok) refuse('AA-SCHEMA', 'outcome-invalid');
  return o;
}
function readOutcome(store, id) {
  const doc = store.readMark(id, 'outcome.json');
  if (doc === null) return null;
  if (!closed(doc, ['schema', 'assignmentId', 'by', 'outcome']) || doc.schema !== OUTCOME_SCHEMA || doc.assignmentId !== id
    || !['wrapper', 'recovery'].includes(doc.by)) refuse('AA-SCHEMA', 'outcome-invalid');
  validateOutcome(doc.outcome);
  return doc;
}

// The phase of one intent. A spawn proof is the wrapper's pid mark or the child's consumption mark.
function phaseOf(store, id) {
  const base = store.state(id);
  if (base === 'absent') return 'absent';
  const out = readOutcome(store, id);
  if (out) return `closed:${out.outcome.status}`;
  if (base === 'ambiguous' || base === 'not-started') return base;
  if (base === 'spawned' || store.has(id, 'pid')) return 'spawned';
  return store.has(id, 'spawning') ? 'spawning' : 'intent-written';
}

const bootOf = (now = Date.now()) => Math.round(now - os.uptime() * 1000);
// The wrapper's marks around its spawn: the boot and the wrapper before it, the child pid after it.
function markSpawning(store, id, { now = Date.now(), boot = bootOf(now), pid = process.pid } = {}) {
  if (phaseOf(store, id) !== 'intent-written') refuse('AA-INTENT', 'spawn-not-intended');
  if (!store.mark(id, 'spawning', { at: iso(now), boot, wrapperPid: pid })) refuse('AA-INTENT', 'intent-consumed');
}
function markSpawned(store, id, childPid, { now = Date.now(), boot = bootOf(now) } = {}) {
  if (!Number.isSafeInteger(childPid) || childPid <= 0) return false;
  return store.mark(id, 'pid', { at: iso(now), boot, pid: childPid });
}

// The one closing record of an attempt. done and failed need a spawn proof; not-started needs its absence. The same
// result again is a duplicate (the dedup of one assignment id); another result is a conflict, never an overwrite.
function finishAttempt(store, id, outcome, by = 'wrapper') {
  validateOutcome(outcome);
  const phase = phaseOf(store, id);
  if (phase === 'absent') refuse('AA-INTENT', 'intent-missing');
  if (phase.startsWith('closed:')) {
    const prev = readOutcome(store, id).outcome;
    if (prev.status === outcome.status && prev.failureClass === outcome.failureClass) return { status: 'duplicate', outcome: prev };
    refuse('AA-INTENT', 'outcome-conflict');
  }
  // A spawning mark without a pid is no proof; only recovery may close it, and only as an unproven spawn.
  const proof = phase === 'spawned' || phase === 'ambiguous' || by === 'recovery' && phase === 'spawning' && outcome.failureClass === CRASH.unproven;
  if (outcome.status === 'not-started') {
    if (proof) refuse('AA-INTENT', 'outcome-conflict');
    store.reconcile(id, false);
  } else if (!proof) refuse('AA-INTENT', 'outcome-without-spawn');
  if (!store.mark(id, 'outcome.json', { schema: OUTCOME_SCHEMA, assignmentId: id, by, outcome })) return finishAttempt(store, id, outcome, by);
  return { status: 'closed', outcome };
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const sameBoot = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= BOOT_TOLERANCE_MS;
// The closing of an attempt whose wrapper may be gone. probe: { now, boot, alive(pid) }. A live process of this boot is
// running and gets no new attempt; a later boot proves every process of the earlier one gone.
function recover(store, id, probe = {}) {
  const now = Number.isFinite(probe.now) ? probe.now : Date.now();
  const boot = Number.isFinite(probe.boot) ? probe.boot : bootOf(now);
  const isAlive = probe.alive || alive;
  const close = (status, failureClass) => finishAttempt(store, id, { status, failureClass, wallSeconds: null, verdicts: [], closedAt: iso(now) }, 'recovery');
  const phase = phaseOf(store, id);
  if (phase === 'absent' || phase.startsWith('closed:')) return phase;
  if (phase === 'intent-written' || phase === 'not-started') { close('not-started', null); return 'closed:not-started'; }
  if (phase === 'ambiguous') { close('failed', CRASH.ambiguous); return 'closed:failed'; }
  const spawning = store.readMark(id, 'spawning');
  if (phase === 'spawning') {
    // Spawning without a pid: the client may have started. Only a gone wrapper of this boot, or a later boot, closes it.
    if (sameBoot(spawning?.boot, boot) && Number.isSafeInteger(spawning?.wrapperPid) && isAlive(spawning.wrapperPid)) return 'spawning';
    close('failed', CRASH.unproven);
    return 'closed:failed';
  }
  const mark = store.readMark(id, 'pid');
  const pid = mark?.pid ?? consumedPid(store, id);
  const markBoot = mark?.boot ?? spawning?.boot;
  if (sameBoot(markBoot, boot) && Number.isSafeInteger(pid) && isAlive(pid)) return 'running';
  close('failed', CRASH.gone);
  return 'closed:failed';
}
function consumedPid(store, id) {
  try { const n = Number(fs.readFileSync(path.join(store.dir, `${id}.consumed`), 'utf8').trim()); return Number.isSafeInteger(n) ? n : null; } catch { return null; }
}
// The second and last attempt of an intent: the first must be closed not-started or failed; an unproven spawn of this
// boot may still run, so it gets no second attempt until the boot changes.
function retryAllowed(store, firstId, probe = {}) {
  const phase = phaseOf(store, firstId);
  if (phase !== 'closed:not-started' && phase !== 'closed:failed') refuse('AA-INTENT', 'retry-before-close');
  const out = readOutcome(store, firstId).outcome;
  if (out.failureClass === CRASH.unproven) {
    const boot = Number.isFinite(probe.boot) ? probe.boot : bootOf(probe.now);
    if (sameBoot(store.readMark(firstId, 'spawning')?.boot, boot)) refuse('AA-INTENT', 'orphan-possible');
  }
  return true;
}

// The outcomes as killcheck reads them. An unreadable intent or outcome is a broken record of control: it is named,
// never skipped. A crash closing is no fault of the model: it is a stop, not a failure.
function runsOf(store) {
  const runs = [], broken = [];
  for (const id of store.ids()) {
    try {
      const intent = store.read(id), r = intent?.record;
      if (!r || typeof r.taskClass !== 'string' || !plain(r.route)) refuse('AA-SCHEMA', 'intent-invalid');
      const out = readOutcome(store, id)?.outcome;
      const phase = phaseOf(store, id);
      const status = out ? (NOT_MODEL.includes(out.failureClass) ? 'stopped' : out.status) : phase === 'not-started' ? 'not-started' : 'running';
      runs.push({ assignmentId: id, taskClass: r.taskClass, client: r.route.client, route: `${r.route.client}:${r.route.model}`, status,
        failureClass: out ? out.failureClass : null, startedAt: r.decidedAt, closedAt: out ? out.closedAt : null, silentMinutes: null,
        idleStop: out?.failureClass === 'IDLE' });
    } catch (e) { if (!(e instanceof S.Refusal)) throw e; broken.push(id); }
  }
  return { runs, broken };
}
// killcheck on the outcomes. A broken record holds everything until the operator restores it; it never clears itself.
function killcheckRun({ store, policy, state, baseline = [], now }) {
  const { runs, broken } = runsOf(store);
  if (broken.length) return { effective: 'advise', reasons: ['outcome-integrity'], actions: [{ kind: 'hold', target: 'all', rule: 'outcome-integrity', evidence: broken.slice(0, 20) }], runs };
  return { ...killcheck({ runs, baseline, state: state || {}, integrity: { feedbackWritable: true, stateReadable: true, policyReadable: true, modeLive: true } }, policy, now), runs };
}
// The actions narrow the state under its fenced lock; nothing here releases anything.
function applyActions(files, actions, now) {
  return assignState.update(files, s => assignState.applyKillcheck(s, actions, now), { now });
}

// The return of a demoted class or of a hold: the declaration and its owner act still match the candidate, the report
// is named by its hash, and two accepted advise pairs of the class closed after the demotion. The declared classes are
// never widened: only the narrowing entry goes.
function resumeCheck({ scope, target, state, mode, approvedActs, packageHead, gateReportSha256, reportSha256, pairs, now }) {
  const m = S.readMode(mode, now);
  if (m.version !== 2) refuse('AA-AUTHORITY', 'mode-without-delegation');
  if (!(approvedActs instanceof Set) || !approvedActs.has(m.ownerAct)) refuse('AA-AUTHORITY', 'owner-act-unapproved');
  if (m.packageHead !== packageHead || m.gateReportSha256 !== gateReportSha256) refuse('AA-AUTHORITY', 'candidate-mismatch');
  if (typeof reportSha256 !== 'string' || !SHA.test(reportSha256)) refuse('AA-AUTHORITY', 'report-unnamed');
  if (!state) refuse('AA-MODE', 'state-absent');
  const since = scope === 'all' ? state.hold?.at : scope === 'class' ? state.demoted[target]?.at : null;
  if (!since) refuse('AA-MODE', 'nothing-to-resume');
  const ok = new Set((Array.isArray(pairs) ? pairs : []).filter(p => plain(p) && p.outcome === 'done' && p.accepted === true
    && (scope === 'all' || p.taskClass === target) && stamp(p.at) && Date.parse(p.at) > Date.parse(since) && Date.parse(p.at) <= now
    && typeof p.requestId === 'string' && p.requestId).map(p => p.requestId));
  if (ok.size < 2) refuse('AA-MODE', 'advise-pairs-short');
  return { scope, target, since, pairs: ok.size };
}
function resume(files, args) {
  if (typeof args.reason !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(args.reason)) refuse('AA-AUTHORITY', 'reason-code-invalid');
  const r = resumeCheck(args);
  return assignState.update(files, s => assignState.applyRelease(s, { scope: r.scope, target: r.target, at: args.now, by: args.by,
    reason: `resume ${args.reason} report=${args.reportSha256}` }), { now: args.now });
}

// recover --intent-dir DIR [--now ISO]                  close every attempt whose wrapper is gone
// killcheck --intent-dir DIR --mode-file F [--apply] [--now ISO]   the actions on the outcomes; --apply writes them
// Exit 0 done; 2 usage or unreadable input; 4 refused or a hold of integrity.
function main(argv, out = console.log, deps = {}) {
  const [cmd, ...rest] = argv, o = {};
  const usage = () => { out('ASSIGN-OUTCOME-ERROR reason=usage'); return 2; };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--apply') { if (o.apply) return usage(); o.apply = true; continue; }
    if (!['--intent-dir', '--mode-file', '--now'].includes(rest[i]) || rest[i + 1] === undefined || Object.hasOwn(o, rest[i])) return usage();
    o[rest[i]] = rest[++i];
  }
  if (!['recover', 'killcheck'].includes(cmd) || !o['--intent-dir'] || (cmd === 'killcheck') !== Boolean(o['--mode-file']) || (o.apply && cmd !== 'killcheck')) return usage();
  const now = o['--now'] ? Date.parse(o['--now']) : Date.now();
  if (!Number.isFinite(now)) return usage();
  const store = require('./assign-all-launch.cjs').intentStore(path.resolve(o['--intent-dir']));
  try {
    if (cmd === 'recover') {
      const phases = store.ids().map(id => [id, recover(store, id, { now, ...deps.probe })]);
      for (const [id, phase] of phases) out(`ASSIGN-RECOVER id=${id} phase=${phase}`);
      out(`ASSIGN-RECOVER-RESULT intents=${phases.length} open=${phases.filter(([, p]) => !p.startsWith('closed:')).length}`);
      return 0;
    }
    const files = assignState.locate({ modeFile: path.resolve(o['--mode-file']), env: deps.env || process.env });
    const read = assignState.read(files.state, now);
    // An unreadable state is advise already; killcheck writes nothing over it.
    if (read.status === 'invalid') { out('ASSIGN-KILLCHECK-RESULT effective=advise reason=state-invalid applied=no'); return 4; }
    const policy = S.readPolicy(S.parse(fs.readFileSync(require('./assign-all.cjs').POLICY_FILE)));
    const r = killcheckRun({ store, policy, state: read.state, now });
    for (const a of r.actions) out(`ASSIGN-KILLCHECK action=${a.kind} target=${a.target} rule=${a.rule}`);
    if (o.apply && r.actions.length) applyActions(files, r.actions, now);
    out(`ASSIGN-KILLCHECK-RESULT effective=${r.effective} actions=${r.actions.length} runs=${r.runs.length} applied=${o.apply && r.actions.length ? 'yes' : 'no'}`);
    return r.effective === 'advise' ? 4 : 0;
  } catch (e) {
    if (e instanceof S.Refusal) { out(`ASSIGN-OUTCOME-REFUSED reason=${e.code} diagnostic=${e.diagnostic}`); return 4; }
    out(`ASSIGN-OUTCOME-ERROR reason=${e.code || 'input-unreadable'}`); return 2;
  }
}

module.exports = { OUTCOME_SCHEMA, CRASH, NOT_MODEL, BOOT_TOLERANCE_MS, validateOutcome, readOutcome, phaseOf, bootOf, markSpawning, markSpawned,
  finishAttempt, recover, retryAllowed, runsOf, killcheckRun, applyActions, resumeCheck, resume, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
