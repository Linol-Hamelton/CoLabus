'use strict';
// Host adapter shared by author/fixer/reader launches through launch-wrapper.
// Existing readers own the facts. This projection supplies neither default
// routes nor default quotas and never writes an owner declaration or a descriptor.
const path = require('node:path');
const A = require('./assign-all.cjs');
const S = require('./assign-all-schema.cjs');
const L = require('./assign-all-launch.cjs');
const intake = require('./launch-intake.cjs');
const descriptor = require('./task-descriptor.cjs');
const execution = require('./assign-execute.cjs');
const state = require('./assign-state.cjs');
const modeApi = require('./host-mode.cjs');
const selection = require('./selection-policy.cjs');
const metrics = require('./assign-all-metrics.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const key = r => `${r.client}:${r.model}`;
const refusal = (code, reason) => S.refuse(code, reason);
function readText(file) {
  const g = safe.readFileGuarded(path.parse(path.resolve(file)).root, path.resolve(file), { maxBytes: 4 * 1024 * 1024 });
  if (!g.ok) refusal('AA-INPUT', 'host-file-unreadable');
  return g.bytes.toString('utf8');
}
function projectCandidates(decision, request, ladder) {
  if (!Array.isArray(decision?.candidates)) refusal('AA-INPUT', 'routes-missing');
  if (!Array.isArray(request?.routeStates)) refusal('AA-INPUT', 'route-proofs-missing');
  return decision.candidates.map(c => {
    const proof = request.routeStates.find(r => key(r) === key(c));
    // Exact catalog identity only. Missing context capacity stays null and the
    // existing upper-bound filter refuses it; aliases are never guessed here.
    const rows = (ladder?.routes || []).filter(r => r.model === c.model && r.billing === c.billing);
    const contextTokens = rows.length === 1 && rows[0].contextProven !== false ? rows[0].contextTokens : null;
    return { ...c, contextTokens, price: c.estimatedCost ?? null,
      proof: proof && { at: proof.at, status: proof.available === true ? 'proved' : 'unknown',
        servedModelProof: proof.servedModel === c.model && /^[a-f0-9]{64}$/.test(proof.proofSha256 || ''), sha256: proof.proofSha256 } };
  });
}
function snapshot(o, mode, services) {
  const now = services.now || Date.now, env = services.env || process.env;
  const role = services.launcher === 'fix' ? 'fixer' : services.role;
  const normalRole = S.roleOf(role === 'pre-review' ? 'reviewer' : role, { certifying: role === 'certifier' });
  const taskFile = o['task-file'] || childOption(o.command, 'task-file') || childOption(o.command, 'prompt-file');
  if (!taskFile) refusal('AA-INPUT', 'task-file-missing');
  if (!o.stream) refusal('AA-INPUT', 'stream-missing');
  if (!o['quota-request']) refusal('AA-INPUT', 'quota-context-missing');
  const input = { launcher: 'launch-wrapper', admissionLauncher: ['cert', 'fix'].includes(services.launcher) ? `${services.launcher}-launch` : null, name: o.name, stream: o.stream, worktree: o.worktree,
    taskFile, base: o['selection-base'], role: normalRole, execution: true, operator: { client: null, model: null, effort: null } };
  // The declared kind of the round and its merge ref are facts of the frame: this is its first capture, and the wrapper keeps
  // the result, so a fact that is absent here never reaches the tier.
  for (const [field, option] of [['roundKind', 'round-kind'], ['mergeRef', 'merge-ref']]) {
    const stated = o[option] || childOption(o.command, option);
    if (stated) input[field] = stated;
  }
  const text = readText(path.resolve(o.worktree, taskFile));
  const repo = (services.repository || intake.repository)(o.worktree, input.base);
  const d = (services.consume || descriptor.consume)(input, text, repo, { ...services.intake, now: () => new Date(now()).toISOString() });
  if (!d) refusal('AA-INPUT', 'descriptor-missing');
  const budget = (services.quotaContext || execution.quotaContext)(o['quota-request'], services);
  input.reservationContext = budget.context || budget;
  const activeSeats = services.activeSeats();
  const captured = (services.capture || intake.capture)(input, { ...(services.intake || {}),
    preparedDescriptor: d, modeFile: services.modeFile, env, now: () => new Date(now()).toISOString(), say: services.say,
    bridgeDeps: { ...services.intake?.bridgeDeps, execution: true, activeSeats, reservationContext: input.reservationContext } });
  const f = captured.taskFrame;
  if (!f?.riskKnown) refusal('AA-INPUT', 'risk-missing');
  if (!/^T[1-9]$/.test(f.tier || '')) refusal('AA-INPUT', 'tier-missing');
  if (!captured.execution?.request) refusal('AA-INPUT', 'selection-request-missing');
  const ladder = services.ladder || selection.readInput(path.resolve(__dirname, '../../docs/ops/route/ladder.json'), 'route-ladder').obj;
  const candidates = projectCandidates(captured.execution.decision, captured.execution.request, ladder);
  const files = services.locate ? services.locate() : state.locate({ modeFile: services.modeFile, worktree: o.worktree, env });
  if (!files.mode || !files.state || !files.lock) refusal('AA-CONTROL', 'control-path-missing');
  const modeDoc = selection.readInput(files.mode, 'assignment-mode');
  if (A.digest(modeDoc.obj) !== A.digest(mode)) refusal('AA-CONTROL', 'mode-changed');
  const stateRead = state.read(files.state, now());
  const policyDoc = selection.readInput(A.POLICY_FILE, 'assign-all-policy');
  const host = services.hostRoot || modeApi.hostRoot();
  const cascade = (services.metrics || metrics.read)(host, mode);
  const measured = metrics.check(cascade, mode, policyDoc.obj);
  if (!measured.ok) refusal('AA-MODE', measured.reason);
  const decisions = (services.readDecisions || (() => readText(path.join(host, '.ai/DECISIONS.md'))))();
  const quotaFile = r => budget.files?.find(f => key(f) === key(r))?.file || (!budget.files ? o['quota-request'] : null);
  const request = { requestId: o.name, role: normalRole, taskHash: descriptor.hash(text), head: repo.head, base: repo.base,
    stream: o.stream, descriptor: d, riskClass: f.riskClass, tier: f.tier, quotaContext: input.reservationContext,
    observedPaths: repo.paths, candidates,
    writeSetPinned: d.facts.paths.value !== null, observedDiffComplete: Array.isArray(repo.paths) };
  const pins = { policy: policyDoc.sha256, mode: modeDoc.sha256, state: stateRead.sha256,
    task: A.digest({ text, head: repo.head, base: repo.base, descriptor: d }), lineage: A.digest(d.facts.lineage.value),
    proof: A.digest({ candidates, bank: captured.execution.bankPin, cascade,
      quotas: candidates.map(r => quotaFile(r) ? selection.readInput(quotaFile(r), 'assign-quota').sha256 : null) }) };
  return { request, captured, budget, files, quotaFile, pins, ctx: { mode, state: stateRead, policy: policyDoc.obj, cascade,
    approvedActs: S.approvedActs(decisions), packageHead: cascade.packageHead, gateReportSha256: cascade.gateReportSha256, now: now(), env } };
}
function childOption(command = [], name) {
  const at = command.indexOf(`--${name}`);
  return at >= 0 ? command[at + 1] : command.find(s => s.startsWith(`--${name}=`))?.slice(name.length + 3);
}
function create(services) {
  let held, selected, o, reservations = [], facts = new Map(), spawned = false;
  const clock = services.now || Date.now;
  const release = () => { if (held?.ok) { state.release(selected.files.lock, held.token); held = null; } };
  const lock = () => {
    if (!held?.ok) refusal('AA-CONTROL', 'lock-lost');
    state.fence(selected.files.lock, held.token, 'spawn');
    return { held: true, ageSeconds: (clock() - held.acquiredAtMs) / 1000, tokenSha256: execution.hash(held.token) };
  };
  const check = r => {
    if (services.launcher === 'fix' && !execution.FIXER_CLIENTS.includes(r.client)) refusal('AA-CHILD', 'launcher-route-unsupported');
    const checked = services.recheck(r, { intake: selected.captured, reservationContext: selected.request.quotaContext, now: clock(), phase: 'select' });
    if (!checked?.ok) refusal('AA-PROOF', checked?.reason || 'route-recheck-missing');
    facts.set(key(r), checked);
    return checked;
  };
  const heldQuota = q => {
    const doc = selection.readInput(q.file, 'assign-quota').obj;
    const api = require('../../docs/ops/quota-preflight.cjs');
    const identity = api.routeIdentity(doc.request?.route);
    if (!identity || doc.request?.route?.client !== q.route.client || doc.request?.route?.model !== q.route.model) refusal('AA-QUOTA', 'quota-route-mismatch');
    const result = (services.checkQuota || api.checkFile)(q.file, { assertPath: services.assertPath || execution.pathGuard,
      expectedRoute: { ...identity, client: q.route.client, model: q.route.model }, now: clock(), readOnly: true, heldReservation: q.raw.reservationId });
    if (result?.status !== 'allow' || result.reason !== 'reservation-held' || result.reservationId !== q.raw.reservationId) refusal('AA-QUOTA', 'reservation-lost');
  };
  const cancel = () => {
    try { if (!spawned) for (const q of reservations) (services.refund || execution.refund)(q.route, q.file, q.raw, services); }
    finally { reservations = []; release(); }
  };
  return { modeFile: services.modeFile,
    intake: () => selected?.captured,
    inputs(options, mode) {
      o = options;
      try {
        // Existing unsupported-launch refusals remain closed on the new path.
        if (o['route-override'] || childOption(o.command, 'route-override')) refusal('AA-CHILD', 'route-override-forbidden');
        if (o.engine === 'dispatch' || o['proxy-continue'] || childOption(o.command, 'fallback')) refusal('AA-CHILD', 'launcher-unsupported');
        if (services.readOnly) refusal('AA-CHILD', 'read-only-launch');
        S.validateMode2(mode);
        if (mode.mode !== 'assign') refusal('AA-MODE', 'mode-not-assign');
        selected = (services.snapshot || snapshot)(o, mode, services);
        selected.ctx.available = r => {
          try {
            if (!selected.quotaFile(r)) return 'quota-request-missing';
            check(r); return null;
          } catch (e) { return /^[A-Za-z0-9._:-]{1,119}$/.test(e.diagnostic || e.code || e.message || '')
            ? e.diagnostic || e.code || e.message : 'route-recheck-unavailable'; }
        };
        const early = A.attempt({ ...selected.request, client: o.client, model: o.model }, selected.ctx);
        if (early.status !== 'selected') refusal(early.code, early.diagnostic);
        // One wrapper starts one child. A high-risk pair must use the paired seat
        // entry, never reserve two intents and silently launch the first one.
        if (early.routes.length !== 1) refusal('AA-SEAT', 'paired-launch-required');
        held = state.acquire(selected.files.lock, { now: clock(), ttlMs: selected.ctx.policy.lock.ttlSeconds * 1000 });
        if (!held.ok) refusal('AA-CONTROL', 'lock-busy');
        const caps = check(early.routes[0]).caps;
        if (!Number.isSafeInteger(caps?.total) || !Number.isSafeInteger(caps?.running)) refusal('AA-SEAT', 'seat-facts-missing');
        const seats = { cap: caps.total, running: caps.running, clientCap: caps.clientCap, leases: new Map() };
        const deps = { seats, policy: selected.ctx.policy, store: L.intentStore(path.join(path.dirname(selected.files.mode), 'assign-all-intents')),
          parentPid: process.pid, reserve(r, bounds) {
            check(r);
            const file = selected.quotaFile(r);
            if (!file) refusal('AA-QUOTA', 'quota-request-missing');
            const doc = selection.readInput(file, 'assign-quota').obj;
            const identity = require('../../docs/ops/quota-preflight.cjs').routeIdentity(doc.request?.route);
            if (!identity || doc.request.route.client !== r.client || doc.request.route.model !== r.model) refusal('AA-QUOTA', 'quota-route-mismatch');
            const tokens = doc.request?.maxTokens;
            // Check the *declared* S5 request bound before spending/reserving.
            if (!tokens || !Number.isSafeInteger(tokens.input) || !Number.isSafeInteger(tokens.output)
              || tokens.input < bounds.tokens.input || tokens.output < bounds.tokens.output) refusal('AA-QUOTA', 'quota-bound-short');
            const raw = services.reserve(r, file);
            if (raw?.status !== 'allow') refusal('AA-QUOTA', raw?.reason || 'quota-refused');
            const reservation = { id: raw.reservationId, ledger: 'ok', status: 'allow', route: r, tokens };
            reservations.push({ route: r, routeId: identity.routeId, file, raw, reservation });
            if (!/^[a-f0-9]{64}$/.test(raw.reservationId || '') || raw.reservationId !== doc.request?.reservationId) refusal('AA-QUOTA', 'quota-reservation-mismatch');
            return reservation;
          } };
        return { input: { request: selected.request }, ctx: { ...selected.ctx, pins: selected.pins, lock: lock() }, deps };
      } catch (e) {
        cancel();
        if (e instanceof S.Refusal) throw e;
        const reason = e.code || e.message;
        refusal('AA-INPUT', /^(?:descriptor|quota|bank|route|assign)-[a-z0-9-]{1,80}$/.test(reason || '') ? reason : 'host-input-unavailable');
      }
    },
    current() {
      // The selection snapshot is pinned. Re-running selection after reserving
      // would count our own reservation as new demand. Re-read its control
      // sources, then check live route/seat facts and the held S5 reservation.
      const current = (services.snapshot || snapshot)(o, selected.ctx.mode, { ...services, say() {},
        capture: () => selected.captured, quotaContext: () => selected.budget });
      const admission = A.attempt(current.request, current.ctx);
      if (admission.status !== 'selected') refusal(admission.code, admission.diagnostic);
      if (selected.captured.execution.bankPin) require('./bank-snapshot.cjs').recheck(selected.captured.execution.bankRoot || o.worktree, selected.captured.execution.bankPin);
      for (const q of reservations) {
        const before = facts.get(key(q.route))?.routeRecheck;
        const after = check(q.route).routeRecheck;
        if (before && (!after || after.recordSha256 !== before.recordSha256)) refusal('AA-CONTROL', 'proof-changed');
        heldQuota(q);
      }
      return { pins: current.pins, lock: lock(), reservations: reservations.map(q => q.reservation) };
    },
    cancel, published: release, markSpawned() { spawned = true; },
    heldReservation() { return reservations.length === 1 ? reservations[0].raw.reservationId : null; },
    options(route) {
      const q = reservations.find(q => key(q.route) === key(route));
      if (!q) refusal('AA-QUOTA', 'reservation-missing');
      return { route: q.routeId, 'quota-request': q.file, 'slot-wait-min': '0', 'proxy-wait-min': '0' };
    },
    facts(route) { return facts.get(key(route)) || {}; },
  };
}
module.exports = { create, snapshot, projectCandidates, childOption };
