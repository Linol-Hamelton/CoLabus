'use strict';
// One no-work recovery uses the kernel selection layer and ordinary launch gates.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { retryAllowed } = require('./seat-end.cjs');
const HOST = path.resolve(__dirname, '../../..');
const load = rel => require(path.join(HOST, rel));
const refuse = reason => { throw Error(reason); };
const safeReason = e => /^[A-Za-z0-9._:-]{1,120}$/.test(e?.message || '') ? e.message : 'retry-facts-unavailable';
function inputs(o) {
  try {
    const names = new Set([o['task-file'], ...(o['pin-files'] || '').split(',')].filter(Boolean));
    for (let i = 0; i < o.command.length; i++) {
      const m = /^--(?:task-file|prompt-file)(?:=(.*))?$/.exec(o.command[i]);
      if (m) names.add(m[1] === undefined ? o.command[++i] : m[1]);
    }
    if (!names.size) return null;
    return [...names].map(name => {
      const file = path.resolve(o.worktree, name);
      const r = load('.ai/bin/lib/path-safe.cjs').readFileGuarded(path.parse(file).root, file, { maxBytes: 16 * 1024 * 1024 });
      if (!r.ok) refuse('task-input-unreadable');
      return { file, sha256: crypto.createHash('sha256').update(r.bytes).digest('hex') };
    }).sort((a, b) => a.file.localeCompare(b.file));
  } catch { return null; }
}
function sameClass(a, b) {
  return !!a && !!b && ['role', 'domain', 'riskClass', 'tier', 'taskHash', 'pathsHash', 'policyHash'].every(k => a[k] != null && a[k] === b[k]);
}
function family(row) {
  const ids = load('.ai/bin/lib/model-identity.cjs');
  return [row?.family, row?.provider, row?.model].map(v => ids.declaredFamily(v)).find(v => v !== 'UNKNOWN') || 'UNKNOWN';
}
function choose(intake, original, check, familyOf = family) {
  const execution = intake?.execution;
  const candidates = execution?.decision?.candidates;
  const certifiers = execution?.request?.lineage?.certifiers;
  if (!Array.isArray(candidates) || !Array.isArray(certifiers)) refuse('selection-unavailable');
  const banned = certifiers.map(r => familyOf(typeof r === 'string' ? { model: r } : r));
  if (banned.includes('UNKNOWN')) refuse('certifier-family-unknown');
  const skipped = [];
  for (const row of candidates) {
    try {
      if (row.client === original.client && row.model === original.model) refuse('same-route');
      const f = familyOf(row);
      if (f === 'UNKNOWN') refuse('route-family-unknown');
      if (banned.includes(f)) refuse('certifier-family');
      const proof = check(row, execution);
      if (proof?.ok !== true || proof?.routeRecheck?.servedModelProof !== true) refuse('route-unproven');
      return { route: row, proof, skipped };
    } catch (e) { skipped.push({ client: row.client, model: row.model, reason: safeReason(e) }); }
  }
  return { route: null, skipped, reason: 'no-eligible-route' };
}
function select(o, base, deps = {}) {
  if (typeof base.client !== 'string' || !base.client.trim() || typeof base.model !== 'string' || !base.model.trim()) refuse('original-route-unknown');
  const intakeApi = deps.intakeApi || load('tools/assign/launch-intake.cjs');
  const bridge = deps.bridge || load('tools/operator/assign-bridge.cjs');
  const taskFile = o['task-file'];
  if (!taskFile || !base.taskFrame?.taskHash) refuse('task-file-required');
  const env = deps.env || process.env;
  const activeSeats = typeof deps.activeSeats === 'function' ? deps.activeSeats : (() => load('.ai/bin/lib/seat-slots.cjs').runningSeats({ repo: o.repo || o.worktree,
    inject: load('.ai/bin/lib/seat-slots.cjs').injectedRoots(env), caps: load('.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps() }).map(s => ({ client: s.client, model: s.model })));
  const budget = o['quota-request'] ? load('tools/assign/assign-execute.cjs').quotaContext(o['quota-request']) : null;
  const reservationContext = budget ? budget.context || budget : undefined;
  const input = { launcher: 'launch-wrapper', name: o.name, worktree: o.worktree, taskFile, launchOwner: o.owner ?? null,
    base: base.taskFrame.base, role: ['certifier', 'reviewer'].includes(base.taskFrame.role) ? base.launchRole : base.taskFrame.role === 'fixer' ? 'fixer' : 'author', execution: true, reservationContext, assignmentMode: 'advise',
    operator: { client: null, model: null, effort: null } };
  const context = {};
  const taskFrame = intakeApi.frame(input, { ...(deps.intake || {}), context });
  // Recovery has its own owner authorization. Asking selection in advise mode
  // neither enables nor depends on the separately gated assign mode.
  const recommendation = bridge.recommendLaunch(input, taskFrame, context, {
    ...(deps.intake?.bridgeDeps || {}), execution: true, activeSeats: activeSeats(), reservationContext });
  if ((recommendation.unknown || []).some(r => ['lineage-unknown', 'lineage-family-unknown', 'lineage-records-unknown'].includes(r))) refuse('certifier-lineage-unknown');
  const decision = recommendation.decision;
  const intake = { taskFrame, execution: { request: recommendation.request,
    decision: decision?.source === 'selection' && !decision.selectionFallback ? decision : null } };
  const ownerContext = { taskFacts: recommendation.taskFacts };
  if (!sameClass(base.taskFrame, intake.taskFrame)) refuse('task-class-changed');
  const check = (row, execution) => {
    if (deps.launcher === 'fix' && !load('tools/assign/assign-execute.cjs').FIXER_CLIENTS.includes(row.client)) refuse('launcher-route-unsupported');
    const index = bridge.layerIndex(bridge.loadLayer());
    const identity = index.get(`${row.client}\u0000${row.model}`);
    if (!identity) refuse('route-unknown');
    // On one client the catalog must prove that the model itself changed.
    // A different spelling of the same model is not another route.
    if (row.client === base.client) {
      const original = index.get(`${base.client}\u0000${base.model}`);
      if (!original?.modelId) refuse('original-route-unknown');
      if (identity.modelId === original.modelId) refuse('same-route');
    }
    // A paid route needs the existing quota path, never an implicit new spend.
    if (!o['quota-request'] && !['subscription', 'free'].includes(identity.billing)) refuse('quota-request-required');
    const now = Date.now();
    const request = { ...execution.request, activeSeats: activeSeats(),
      routeStates: bridge.projectRouteStates({ repo: HOST }, new Date(now).toISOString(), {}, true) };
    bridge.checkRoute({ index, request, row: { ...row, ...identity }, role: execution.decision.role, tier: intake.taskFrame.tier,
      riskClass: intake.taskFrame.riskClass, lineage: Object.values(request.lineage).flat(), chosen: [], activeSeats: [], now,
      ownerContext, eligibleRoutes: execution.decision.candidates });
    if (bridge.poolReached(identity, request.activeSeats)) refuse('route-cap-reached');
    if (o['quota-request']) {
      const quotaFile = budget.files ? budget.files.find(r => r.client === row.client && r.model === row.model)?.file : o['quota-request'];
      if (!quotaFile) refuse('quota-request-missing');
      return { ...bridge.recheckLaunch(row, { ...execution, request }, { now, activeSeats: request.activeSeats, ownerContext }), quotaFile };
    }
    const proof = request.routeStates.find(r => r.client === row.client && r.model === row.model);
    return { ok: true, routeRecheck: { recordSha256: proof.proofSha256, at: new Date(now).toISOString(), servedModelProof: true } };
  };
  const chosen = choose(intake, { client: base.client, model: base.model }, check, deps.familyOf);
  if (chosen.route) chosen.recheck = () => check(chosen.route, intake.execution);
  return chosen;
}
function options(o, base, route, launcher) {
  const api = load('tools/assign/assign-execute.cjs');
  const clean = { ...o, command: o.command.slice() };
  for (const key of ['assign', 'route', 'route-state', 'route-override', 'quota-request', 'confirm-model', 'proxy-attempt', 'proxy-continue']) delete clean[key];
  // A launcher fallback would select another route outside this recovery budget.
  if (clean.command.some(s => /^--(?:fallback|route|route-state|route-override|quota-request)(?:=|$)/.test(s))) refuse('child-route-options');
  let confirmed = false;
  for (let i = 0; i < clean.command.length; i++) {
    if (!/^--confirm-model(?:=|$)/.test(clean.command[i])) continue;
    const separate = clean.command[i] === '--confirm-model';
    const value = separate ? clean.command[i + 1] : clean.command[i].slice('--confirm-model='.length);
    if (confirmed || !base.model || value !== base.model) refuse('child-route-options');
    confirmed = true;
    if (separate) clean.command[++i] = route.model;
    else clean.command[i] = `--confirm-model=${route.model}`;
  }
  for (let i = 0; i < clean.command.length; i++) {
    if (!/^--assign(?:=|$)/.test(clean.command[i])) continue;
    const value = clean.command[i] === '--assign' ? clean.command[++i] : clean.command[i].slice(9);
    if (launcher !== 'fix' || value !== 'auto') refuse('child-route-options');
  }
  const next = api.inject(clean, { client: route.client, model: route.model, effort: route.effort || null });
  // The fix adapter uses its historical child flag to honor an explicit pair.
  // The wrapper's assign mode remains absent; this is one already-selected route.
  if (launcher !== 'fix' && next.command.at(-2) === '--assign' && next.command.at(-1) === 'auto') next.command.splice(-2);
  delete next.assign;
  delete next.effort;
  if (route.effort) next.effort = route.effort;
  next.name = `${o.name.slice(0, 53)}.retry`;
  const names = next.command.map((s, i) => s === '--name' || s.startsWith('--name=') ? i : -1).filter(i => i >= 0);
  if (names.length !== 1) refuse('child-name-required');
  const nameAt = names[0];
  if (next.command[nameAt] === '--name') {
    if (!next.command[nameAt + 1] || next.command[nameAt + 1].startsWith('--')) refuse('child-name-required');
    next.command[nameAt + 1] = next.name;
  } else next.command[nameAt] = `--name=${next.name}`;
  next['confirm-model'] = route.model;
  next['deviation-reason'] = 'seat-end-no-work';
  next['launch-role'] = 'author';
  return next;
}
function unchangedWorktree(o, base) {
  const opts = { encoding: 'utf8', windowsHide: true, timeout: 30000, env: require('../../../.ai/bin/repo-paths.cjs').closedGitEnv() };
  const head = spawnSync('git', ['-C', o.worktree, 'rev-parse', 'HEAD'], opts);
  if (head.error || head.status !== 0 || head.stdout.trim() !== (base.head || base.seatPersistenceBefore?.head)) refuse('head-changed');
  const r = spawnSync('git', ['-C', o.worktree, 'status', '--porcelain=v1', '-z'], opts);
  if (r.error || r.status !== 0) refuse('worktree-unreadable');
  if (r.stdout.split('\0').filter(Boolean).some(s => !/^\.ai\/worklog\/[a-z0-9-]+\.md$/.test(s.slice(3)))) refuse('worktree-has-work');
}
async function recover(o, base, outcome, deps) {
  const attempt = deps.attempt === undefined ? 0 : deps.attempt;
  if (!retryAllowed(outcome, attempt)) return { state: 'not-eligible' };
  let plan, record;
  try {
    if (!['cert', 'fix'].includes(deps.launcher)) refuse('launcher-unsupported');
    if (!base.seatEndInputs || JSON.stringify(inputs(o)) !== JSON.stringify(base.seatEndInputs)) refuse('task-input-changed');
    unchangedWorktree(o, base);
    plan = (deps.select || select)(o, base, deps);
    if (!plan.route) return { state: 'refused', reason: plan.reason, skipped: plan.skipped };
    const next = options(o, base, plan.route, deps.launcher);
    if (plan.proof.quotaFile) next['quota-request'] = plan.proof.quotaFile;
    if (JSON.stringify(inputs(o)) !== JSON.stringify(base.seatEndInputs)) refuse('task-input-changed');
    const runtime = deps.runtime;
    if (['running', 'terminal'].some(k => fs.existsSync(path.join(runtime, `${next.name}.${k}.json`)))) refuse('retry-already-recorded');
    record = { state: 'started', name: next.name, retryOf: `${o.name}@${base.startedAt}`,
      client: next.client, model: next.model, proof: plan.proof.routeRecheck, skipped: plan.skipped };
    // Persist before invoking the next launch; a crash cannot spend the budget again.
    deps.publish(record);
    const exitCode = await deps.launch(next, { retryOf: record.retryOf, parentLaunchId: deps.parentLaunchId,
      recheck: () => {
        if (JSON.stringify(inputs(o)) !== JSON.stringify(base.seatEndInputs)) refuse('task-input-changed');
        unchangedWorktree(o, base);
        if (plan.recheck) {
          const proof = plan.recheck();
          if (proof?.ok !== true || proof?.routeRecheck?.servedModelProof !== true) refuse('route-unproven');
        }
      } });
    return { ...record, state: 'finished', exitCode };
  } catch (e) { return { ...(record || {}), state: record ? 'launch-failed' : 'refused', reason: safeReason(e), ...(plan?.skipped ? { skipped: plan.skipped } : {}) }; }
}
module.exports = { inputs, sameClass, choose, select, options, recover };
