'use strict';
// One silent-reader replacement, owned by the wrapper holding the child handle.
const fs = require('node:fs');
const path = require('node:path');
const retry = require('./seat-end-retry.cjs');
const lease = require('../../../.ai/bin/protocol-dispatch/lease.cjs');
const proc = require('../../../.ai/bin/protocol-dispatch/procfs.cjs');
const { readVerdict } = require('../../../.ai/bin/lib/verdict-read.cjs');
const safe = require('../../../.ai/bin/lib/path-safe.cjs');
const ENV = 'COLABUS_READER_REPLACEMENT';
const TRANSITIONS = Object.freeze({
  stopping: ['stopped', 'refused'], stopped: ['launching', 'cancelled', 'refused'],
  launching: ['finished', 'refused'], finished: [], refused: [], cancelled: [],
});
function transition(record, state, extra = {}) {
  if (!TRANSITIONS[record.state]?.includes(state)) throw Error('replacement-transition-refused');
  return { ...record, ...extra, state };
}
const option = (o, key) => {
  const a = o.command || [], at = a.indexOf(`--${key}`);
  return at >= 0 ? a[at + 1] : a.find(s => s.startsWith(`--${key}=`))?.slice(key.length + 3);
};
const reason = e => /^[A-Za-z0-9._:-]{1,120}$/.test(e?.code || e?.message || '') ? e.code || e.message : 'replacement-failed';
// Unknown report reads prohibit replacement. All four verdicts protect the old
// reading; this check does not certify its result or its receipt.
function hasVerdict(o) {
  const pin = option(o, 'expect-report-path'), part = option(o, 'expect-report');
  const cert = require('../cert-launch.cjs');
  if (pin && !cert.reportPinName(pin)) throw Error('report-path-invalid');
  if (!pin && (!part || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part))) throw Error('report-identity-required');
  const dir = path.join(o.worktree, 'docs/reviews');
  let names;
  try { names = pin ? [path.basename(pin)] : fs.readdirSync(dir).filter(n => n.endsWith('.md') && n.includes(part)); }
  catch (e) { if (e.code === 'ENOENT') return false; throw Error('report-unreadable'); }
  let found = false;
  for (const name of names) {
    const r = safe.readFileGuarded(o.worktree, path.join(dir, name), { maxBytes: 16 * 1024 * 1024, refuseHardlinks: true });
    if (!r.ok) {
      // Only a proven absent path is an unfinished report.
      try { fs.lstatSync(path.join(dir, name)); } catch (e) { if (e.code === 'ENOENT') continue; }
      throw Error('report-unreadable');
    }
    const v = readVerdict(r.bytes);
    if (v.token) found = true;
    else if (['undecodable', 'conflicting-sources'].includes(v.reason)) throw Error('report-undecidable');
  }
  return found;
}
// Rechecked at the actual client spawn, after the child launcher's precert and
// route work. The wrapper binds this context to its new invocation, not to an
// ambient parent launch. No missing/unknown fact admits a replacement.
function clientGuard(env, seat, invocation, processApi = proc) {
  const keys = Object.keys(env).filter(k => k.toUpperCase() === ENV);
  if (!keys.length) return;
  if (keys.length !== 1) throw Error('replacement-context-ambiguous');
  let context;
  try { context = JSON.parse(env[keys[0]]); } catch { throw Error('replacement-context-invalid'); }
  if (!context || context.wrapperId !== env.LAUNCH_WRAPPER_ID || !context.wrapperId ||
      context.client !== seat.client || context.model !== seat.model ||
      typeof context.options?.worktree !== 'string' || !Array.isArray(context.options.command) ||
      !Array.isArray(context.inputs) || !context.root?.createdAt || !Array.isArray(context.recorded) ||
      path.resolve(context.options.worktree) !== path.resolve(invocation.spawnOptions?.cwd || '.')) throw Error('replacement-context-mismatch');
  const check = () => {
    if (hasVerdict(context.options)) throw Error('verdict-written');
    if (JSON.stringify(retry.inputs(context.options)) !== JSON.stringify(context.inputs)) throw Error('task-input-changed');
  };
  check();
  const stopped = lease.verifyStopped({ root: context.root, recorded: context.recorded, table: processApi.snapshotProcesses() });
  if (!stopped.verified) throw Error('previous-child-not-gone');
  check();
}
function create(o, base, child, deps) {
  const snapshot = deps.proc || proc;
  // procfs.killExact is best-effort and swallows OS errors. Recovery needs the
  // real signal error in its per-item result; its identity check stays above.
  const requestKill = pid => deps.proc ? deps.proc.killExact(pid) : process.kill(pid, 'SIGKILL');
  let root = null, recorded = [], record = null, attempted = false;
  const inputs = retry.inputs(o);
  const capture = () => {
    const table = snapshot.snapshotProcesses();
    if (!Array.isArray(table)) throw Error('process-table-unavailable');
    const live = table.find(r => r.pid === child.pid);
    if (!root) {
      if (!live || !Number.isFinite(Date.parse(live.createdAt)) || Date.parse(live.createdAt) < Date.parse(base.startedAt)) throw Error('child-identity-unavailable');
      root = { pid: live.pid, createdAt: live.createdAt };
    }
    if (live && !lease.sameProcess(root, live)) throw Error('child-identity-changed');
    if (live) for (const r of lease.descendantsOf(table, root.pid)) if (!recorded.some(x => lease.sameProcess(x, r))) recorded.push(r);
    return table;
  };
  const publish = next => { deps.publish(next); record = next; };
  const refuse = e => {
    const next = { refusal: reason(e) };
    const refused = record && TRANSITIONS[record.state]?.includes('refused') ? transition(record, 'refused', next)
      : { ...(record || {}), state: 'refused', ordinal: 1, reason: 'READER_SILENT', ...next };
    try { publish(refused); } catch {
      record = refused;
      (deps.error || console.error)('READER-REPLACEMENT-RECORD-REFUSED ordinal=1; nothing further is started');
    }
    return record;
  };
  const guard = () => {
    if (deps.attempt) throw Error('replacement-budget-exhausted');
    if (!['certifier', 'pre-review'].includes(base.launchRole)) throw Error('reader-role-unknown');
    if (deps.launcher !== 'cert') throw Error('reader-launcher-unsupported');
    if (deps.finished() || child.exitCode != null || child.signalCode) throw Error('child-ended');
    if (hasVerdict(o)) throw Error('verdict-written');
    if (!deps.silent()) throw Error('reader-progress');
    if (!inputs || JSON.stringify(retry.inputs(o)) !== JSON.stringify(inputs)) throw Error('task-input-changed');
  };
  // Capture the process identity while the own handle is still live. Failure
  // stays explicit and can never be repaired by guessing another PID later.
  let captureError;
  if (deps.launcher === 'cert') try { capture(); } catch (e) { captureError = e; }
  function tick() {
    if (attempted) return record;
    try { guard(); } catch (e) {
      if (['verdict-written', 'reader-progress', 'child-ended', 'replacement-budget-exhausted'].includes(e.message)) return null;
      attempted = true; return refuse(e);
    }
    try {
      attempted = true;
      if (captureError) throw captureError;
      const table = capture();
      guard();
      publish({ state: 'stopping', ordinal: 1, reason: 'READER_SILENT', replacementOf: `${o.name}@${base.startedAt}`, root, recorded: [...recorded] });
      const stopResults = [];
      // Publication and process queries may block: recheck progress and verdict
      // after each one, immediately before every destructive action.
      for (const step of lease.planStop({ root, recorded, table }).steps) {
        guard();
        const fresh = snapshot.snapshotProcesses();
        if (!Array.isArray(fresh)) throw Error('process-table-unavailable');
        guard();
        if (step.op === 'kill-pid') {
          const identity = recorded.find(r => r.pid === step.pid);
          try {
            if (lease.sameProcess(identity, fresh.find(r => r.pid === step.pid))) {
              requestKill(step.pid); stopResults.push({ pid: step.pid, state: 'requested' });
            } else stopResults.push({ pid: step.pid, state: 'identity-gone' });
          } catch (e) { stopResults.push({ pid: step.pid, state: 'failed', reason: reason(e) }); }
        } else {
          if (stopResults.some(r => r.state === 'failed')) {
            stopResults.push({ pid: root.pid, state: 'skipped', reason: 'descendant-stop-failed' });
            publish({ ...record, stopResults: [...stopResults] });
            throw Error('descendant-stop-failed');
          }
          if (lease.findUnrecorded({ root, recorded, table: fresh }).length) throw Error('unrecorded-process');
          try {
            if (child.kill('SIGKILL') === false) throw Error('child-stop-refused');
            stopResults.push({ pid: root.pid, state: 'requested', handle: true });
          } catch (e) {
            stopResults.push({ pid: root.pid, state: 'failed', handle: true, reason: reason(e) });
            publish({ ...record, stopResults: [...stopResults] }); throw e;
          }
        }
        publish({ ...record, stopResults: [...stopResults] });
      }
    } catch (e) {
      refuse(e);
    }
    return record;
  }
  async function recover(launch) {
    if (!record || record.state !== 'stopping') return null;
    try {
      const stopped = lease.verifyStopped({ root, recorded, table: snapshot.snapshotProcesses() });
      if (!stopped.verified) throw Error(stopped.reason);
      publish(transition(record, 'stopped'));
      const recheck = () => {
        if (hasVerdict(o)) throw Error('verdict-written');
        if (JSON.stringify(retry.inputs(o)) !== JSON.stringify(inputs)) throw Error('task-input-changed');
        if (!lease.verifyStopped({ root, recorded, table: snapshot.snapshotProcesses() }).verified) throw Error('previous-child-not-gone');
        if (hasVerdict(o)) throw Error('verdict-written');
      };
      recheck();
      const selectedOptions = { ...o, 'task-file': o['task-file'] || option(o, 'task-file') || option(o, 'prompt-file') };
      const plan = (deps.select || retry.select)(selectedOptions, base, deps);
      if (!plan.route) throw Error(plan.reason || 'no-eligible-route');
      // The existing option builder changes only the route and launch identity.
      const next = retry.options(o, base, plan.route, 'cert');
      next.name = `${o.name.slice(0, 51)}.reader1`;
      const nameAt = next.command.findIndex(s => s === '--name' || s.startsWith('--name='));
      if (next.command[nameAt] === '--name') next.command[nameAt + 1] = next.name;
      else next.command[nameAt] = `--name=${next.name}`;
      next['launch-role'] = base.launchRole;
      next['deviation-reason'] = 'reader-silent-replacement';
      if (plan.proof?.quotaFile) next['quota-request'] = plan.proof.quotaFile;
      // Never carry an author's/test caller's gate bypass into a recovery.
      delete next['no-gate'];
      recheck();
      if (['running', 'terminal'].some(k => fs.existsSync(path.join(deps.runtime, `${next.name}.${k}.json`)))) throw Error('replacement-already-recorded');
      publish(transition(record, 'launching', { name: next.name, client: next.client, model: next.model }));
      const context = { options: { worktree: o.worktree, command: o.command.slice(), 'pin-files': o['pin-files'] },
        inputs, root, recorded: [...recorded], client: next.client, model: next.model };
      const code = await launch(next, () => { recheck(); if (plan.recheck) plan.recheck(); recheck(); }, context);
      publish(transition(record, code === 0 ? 'finished' : 'refused', { exitCode: code, ...(code ? { refusal: 'replacement-launch-failed' } : {}) }));
      return code;
    } catch (e) {
      refuse(e);
      return 3;
    }
  }
  return { tick, recover, get record() { return record; } };
}
module.exports = { ENV, TRANSITIONS, transition, hasVerdict, clientGuard, create };
