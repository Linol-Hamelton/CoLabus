'use strict';
// The launch side of the automatic assignment of every role: every launch path turns its own options into one request,
// the decision of assign-all.cjs gives the route, the seats and the quota are taken as one pair, a durable intent is
// written once, the last check compares every pin before a spawn, and the child trusts the route only through the
// intent record. A refusal at any step starts nothing and leaves the launch in advise.
//
//   requestFor(entry, input, base)        the request of one launch path; the route words come from that path only
//   prepare(entry, input, ctx, deps)      decision, seat lease, quota pair, launch record, durable intent
//   beforeSpawn(prepared, current, deps)  the last check: control pins, the seat and quota pair, the argv route
//   childGate(launcher, child, env, deps) the child proof: wrapper record, digest, parent, tuple, task and head
//   wrapperStep / seatRows / plannerRoute the adapters of the launch wrapper, the operator seat path and the planner
// Without a version 2 declaration on the host every adapter returns null and the launch path keeps its own behaviour.
// No model is launched and no network is used here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const A = require('./assign-all.cjs');
const S = require('./assign-all-schema.cjs');
const outcomes = require('./assign-all-outcome.cjs');
const { refuse } = S;

// The launch paths. A path that names its role states it here; the wrapper and the operator seat carry the role of
// their own launch. Any other path is no entry of an automatic assignment.
const ENTRIES = Object.freeze({ 'launch-wrapper': null, 'author-launch': 'author', 'fix-launch': 'fixer', 'reader-launch': 'reader',
  'cert-launch': 'reader', 'operator-seat': null, planner: 'planner' });
// The words of the wrapper's --launch-role and of a seat's role, mapped onto the request words.
const LAUNCH_ROLE_WORDS = Object.freeze({ author: 'author', fixer: 'fixer', 'pre-review': 'reader', certifier: 'reader' });
const ENV = Object.freeze({ id: 'ASSIGN_ALL_ASSIGNMENT_ID', digest: 'ASSIGN_ALL_ASSIGNMENT_DIGEST', dir: 'ASSIGN_ALL_INTENT_DIR' });
const ID = /^aa-[0-9a-f]{32}(?:\.[12])?$/;
const sha = v => crypto.createHash('sha256').update(typeof v === 'string' || Buffer.isBuffer(v) ? v : A.digest(v)).digest('hex');
const routeKey = r => `${r.client}:${r.model}`;
const iso = ms => new Date(ms).toISOString();

// Both route words empty: the decision gives the route. One of them: a partial route, never completed by a default.
function routeOf(input) {
  const client = Boolean(input.client), model = Boolean(input.model);
  if (client !== model) refuse('AA-ROUTE-PARTIAL', 'route-partial');
  return client ? { client: input.client, model: input.model, effort: input.effort || null } : null;
}
// The route of a request comes from the launch path's own options; a route hidden in the shared base is dropped.
function requestFor(entry, input, base) {
  if (!Object.hasOwn(ENTRIES, entry)) refuse('AA-CHILD', 'launcher-unsupported');
  const word = ENTRIES[entry] || input.role;
  const explicit = routeOf(input);
  const { client, model, effort, role, contract, ...rest } = base || {};
  const r = { ...rest, role: word };
  if (word === 'reader') r.contract = { certifying: input.certifying === true ? true : input.certifying === false ? false : undefined };
  if (explicit) Object.assign(r, { client: explicit.client, model: explicit.model, ...(explicit.effort ? { effort: explicit.effort } : {}) });
  return r;
}
// One intent per request, task, head, base, stream and normalised role: two launch paths or two routes of one intent
// share it. The second attempt of a closed intent is an intent of its own; there is no third.
function assignmentIdOf(request) {
  return `aa-${sha({ requestId: request.requestId, taskHash: request.taskHash, head: request.head, base: request.base, stream: request.stream,
    role: request.role, ...(request.attempt === 2 ? { attempt: 2 } : {}) }).slice(0, 32)}`;
}

// The durable intent: one file per assignment created exclusively, a consumption file created exclusively by the
// child, and a not-started file written by the crash reconciliation. Both marks present is an ambiguity, never a start.
// The wrapper adds a spawning mark before its spawn and a pid mark after it; the outcome is one more exclusive file.
const MARKS = Object.freeze(['spawning', 'pid', 'outcome.json']);
function intentStore(dir, io = fs) {
  const file = (id, kind) => {
    if (typeof id !== 'string' || !ID.test(id)) refuse('AA-INTENT', 'intent-id-invalid');
    return path.join(dir, `${id}.${kind}`);
  };
  const create = (f, text) => {
    const fd = io.openSync(f, 'wx');
    try { io.writeSync(fd, text); io.fsyncSync(fd); } finally { io.closeSync(fd); }
  };
  const has = (id, kind) => io.existsSync(file(id, kind));
  const store = {
    dir,
    has(id, kind) { if (!MARKS.includes(kind)) refuse('AA-INTENT', 'mark-unknown'); return has(id, kind); },
    readMark(id, kind) { if (!MARKS.includes(kind)) refuse('AA-INTENT', 'mark-unknown'); return has(id, kind) ? S.parse(io.readFileSync(file(id, kind))) : null; },
    // A mark is written once; a second write of the same mark is the caller's to name.
    mark(id, kind, body) {
      if (!MARKS.includes(kind)) refuse('AA-INTENT', 'mark-unknown');
      try { create(file(id, kind), `${JSON.stringify(body)}
`); return true; } catch (e) { if (e.code === 'EEXIST') return false; throw e; }
    },
    ids() {
      let names = [];
      try { names = io.readdirSync(dir); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
      return names.filter(n => n.endsWith('.intent.json')).map(n => n.slice(0, -'.intent.json'.length)).sort();
    },
    read(id) { return has(id, 'intent.json') ? S.parse(io.readFileSync(file(id, 'intent.json'))) : null; },
    state(id) {
      if (!has(id, 'intent.json')) return 'absent';
      const spawned = has(id, 'consumed'), stopped = has(id, 'not-started');
      return spawned && stopped ? 'ambiguous' : spawned ? 'spawned' : stopped ? 'not-started' : 'intent-written';
    },
    write(id, body) {
      io.mkdirSync(dir, { recursive: true });
      try { create(file(id, 'intent.json'), `${JSON.stringify(body)}\n`); } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        refuse('AA-INTENT', store.read(id)?.digest === body.digest ? 'intent-duplicate' : 'intent-conflict');
      }
    },
    consume(id) {
      const s = store.state(id);
      if (s === 'absent') refuse('AA-INTENT', 'intent-missing');
      if (s === 'not-started' || s === 'ambiguous') refuse('AA-INTENT', 'crash-ambiguity');
      try { create(file(id, 'consumed'), `${process.pid}\n`); } catch (e) { if (e.code === 'EEXIST') refuse('AA-INTENT', 'intent-consumed'); throw e; }
      // A reconciliation that ran between the check and the mark makes the start ambiguous: the child stops.
      if (has(id, 'not-started')) refuse('AA-INTENT', 'crash-ambiguity');
    },
    // A crash after the intent and without a spawn proof leaves the attempt not-started; that id never starts again.
    reconcile(id, spawnProof) {
      if (store.state(id) === 'intent-written' && !spawnProof) { try { create(file(id, 'not-started'), 'reconciled\n'); } catch (e) { if (e.code !== 'EEXIST') throw e; } }
      return store.state(id);
    },
  };
  return store;
}

// The intents of the first attempt of a request: one, or the two of a certifier pair.
function firstIds(request, routes) {
  const id = assignmentIdOf({ ...request, attempt: 1 });
  return routes === 2 ? [`${id}.1`, `${id}.2`] : [id];
}
// The seat lease and the quota reservations of a request, as one value: what the decision took is what the spawn uses.
function pairOf(assignmentId, routes, seats, reservations) {
  return sha({ assignmentId, seats: seats?.leases instanceof Map ? seats.leases.get(assignmentId) ?? null : null,
    routes: routes.map(routeKey), quota: (reservations || []).map(q => ({ id: q?.id ?? null, route: q?.route ? routeKey(q.route) : null,
      tokens: q?.tokens ?? null, status: q?.status ?? null, ledger: q?.ledger ?? null })) });
}
const deferred = (e, requestId) => ({ status: 'deferred', code: e.code, diagnostic: e.diagnostic, effective: 'advise', spawn: 0, exit: 4,
  line: A.deferredLine(e.code, requestId) });

// One launch-assign/2 record per route; the second certifier of a pair names the first as its earlier rank.
function launchRecord({ id, route, rank, decision, request, ctx, now, seats }) {
  const ranked = decision.ranked;
  const byKey = new Map((request.candidates || []).map(c => [routeKey(c), c]));
  const objectOf = key => { const c = byKey.get(key); return { client: c.client, model: c.model, effort: c.effort }; };
  const skippedBy = new Map(decision.skippedRanks.map(s => [s.rank, s.reason]));
  const proof = byKey.get(routeKey(route)).proof;
  const lineage = request.descriptor.facts.lineage.value;
  return S.validateLaunch2({ schema: 'launch-assign/2', assignmentId: id, taskClass: decision.taskClass, mode: 'assign',
    modeSha256: ctx.pins.mode, stateSha256: ctx.pins.state, policySha256: ctx.pins.policy, decidedAt: iso(now),
    route: { client: route.client, model: route.model, effort: route.effort }, injected: decision.injected, source: 'assign', chosenRank: rank,
    skippedRanks: ranked.slice(0, rank - 1).map((key, i) => ({ rank: i + 1, route: objectOf(key), reason: skippedBy.get(i + 1) || 'pair-partner' })),
    routeRecheck: { recordSha256: sha(proof), at: proof.at, servedModelProof: true },
    caps: { client: route.client, clientCap: Number.isSafeInteger(seats.clientCap) ? seats.clientCap : null, running: seats.running || 0, total: seats.cap },
    quota: { status: 'allow' }, intent: { eventId: `intent-${id}`, writtenAt: iso(now) },
    lock: { heldMs: Math.round(ctx.lock.ageSeconds * 1000), tokenSha256: ctx.lock.tokenSha256 },
    outcome: { status: 'running', failureClass: null, wallSeconds: null, verdicts: [], closedAt: null },
    taskHash: request.taskHash, descriptorSha256: sha(request.descriptor), lineageSha256: sha(lineage), packageHead: ctx.packageHead,
    stage: decision.stage, diagnostics: decision.diagnostics });
}

// The decision, then (9) the seat lease and the quota of every route as one pair, then (10) the durable intent.
// deps: { seats (the ledger of assign-all leaseSeats), reserve(route, bounds) -> reservation, store, parentPid }
function prepare(entry, input, ctx, deps) {
  let request;
  try { request = requestFor(entry, input, input.request); } catch (e) { if (e instanceof S.Refusal) return deferred(e, input.request?.requestId); throw e; }
  const decision = A.attempt(request, ctx);
  if (decision.status === 'deferred') return decision;
  const now = ctx.now;
  const id = assignmentIdOf({ ...request, role: decision.role });
  let leased = false;
  try {
    // Two attempts per intent at most; the second only after the first is closed and cannot still run.
    if (request.attempt !== undefined && request.attempt !== 1 && request.attempt !== 2) refuse('AA-INTENT', 'attempt-budget');
    if (request.attempt === 2) for (const first of firstIds({ ...request, role: decision.role }, decision.routes.length)) outcomes.retryAllowed(deps.store, first, deps.probe);
    // A second start of one intent is refused before it takes a seat; the exclusive write below stays the guard.
    if (deps.store.state(id) !== 'absent' || (decision.routes.length === 2 && deps.store.state(`${id}.1`) !== 'absent')) refuse('AA-INTENT', 'intent-duplicate');
    A.leaseSeats(deps.seats, id, decision.routes.length, now);
    leased = true;
    const reservations = decision.routes.map(r => { const q = deps.reserve(r, decision.bounds); A.checkQuota(q, r, decision.bounds); return q; });
    const pair = pairOf(id, decision.routes, deps.seats, reservations);
    const ids = decision.routes.length === 2 ? [`${id}.1`, `${id}.2`] : [id];
    const rankOf = r => decision.ranked.indexOf(routeKey(r)) + 1;
    const records = decision.routes.map((route, i) => launchRecord({ id: ids[i], route, rank: rankOf(route), decision, request, ctx, now, seats: deps.seats }));
    const intents = records.map(record => {
      // The signed intent adds what the child checks and the launch record does not carry: the parent and the head.
      const signed = { ...record, parentPid: deps.parentPid, head: request.head };
      return { id: record.assignmentId, requestId: request.requestId, attempt: request.attempt === 2 ? 2 : 1, record: signed, digest: A.digest(signed), pair,
        pins: ctx.pins };
    });
    for (const x of intents) deps.store.write(x.id, x);
    return { status: 'prepared', assignmentId: id, requestId: request.requestId, decision, records, intents, pair, pins: ctx.pins,
      routes: decision.routes, childEnv: i => ({ [ENV.id]: intents[i].id, [ENV.digest]: intents[i].digest, [ENV.dir]: deps.store.dir }) };
  } catch (e) {
    if (leased) A.releaseSeats(deps.seats, id);
    if (e instanceof S.Refusal) return deferred(e, request.requestId);
    throw e;
  }
}
// The attempt that did not spawn: both reservations are released and every intent of it is closed not-started.
function abandon(prepared, deps) {
  A.releaseSeats(deps.seats, prepared.assignmentId);
  for (const x of prepared.intents) {
    deps.store.reconcile(x.id, false);
    try { outcomes.finishAttempt(deps.store, x.id, notStarted(deps.now)); } catch (e) { if (!(e instanceof S.Refusal)) throw e; }
  }
}
const notStarted = now => ({ status: 'not-started', failureClass: null, wallSeconds: null, verdicts: [], closedAt: iso(Number.isFinite(now) ? now : Date.now()) });
// The last check between the selection and the spawn. current: { pins, lock, reservations, argvRoutes }.
function beforeSpawn(prepared, current, deps) {
  try {
    A.checkControl(prepared.pins, current.pins, current.lock, deps.policy);
    if (!(deps.seats.leases instanceof Map) || !deps.seats.leases.has(prepared.assignmentId)) refuse('AA-SEAT', 'lease-lost');
    if (pairOf(prepared.assignmentId, prepared.routes, deps.seats, current.reservations) !== prepared.pair) refuse('AA-QUOTA', 'quota-pair-changed');
    const argv = current.argvRoutes || [];
    // The child argv names exactly the route the decision gave, never another one.
    if (argv.length !== prepared.routes.length || argv.some((r, i) => !r || r.client !== prepared.routes[i].client || r.model !== prepared.routes[i].model
      || (r.effort ?? null) !== (prepared.routes[i].effort ?? null))) refuse('AA-ROUTE-PARTIAL', 'child-argv-differs');
    return { status: 'ready' };
  } catch (e) {
    abandon(prepared, deps);
    if (e instanceof S.Refusal) return deferred(e, prepared.requestId);
    throw e;
  }
}

// The child proof. child: { tuple, taskText, head } read by the child itself; env carries only the id, the digest and
// the store; the record of the store, its digest and the parent pid decide. An auto launch without them is direct-auto.
function childGate(launcher, child, env, deps = {}) {
  try {
    const id = env[ENV.id], dg = env[ENV.digest], dir = env[ENV.dir];
    if (!id || !dg || !dir || !path.isAbsolute(dir)) refuse('AA-CHILD', 'direct-auto');
    const store = deps.store || intentStore(dir, deps.fs);
    const intent = store.read(id);
    if (!intent || !intent.record) refuse('AA-INTENT', 'intent-missing');
    A.verifyChild(intent.record, { assignmentId: id, digest: dg, parentPid: deps.parentPid ?? process.ppid, launcher, tuple: child.tuple,
      taskHash: typeof child.taskText === 'string' ? sha(child.taskText) : null, head: child.head,
      // The lineage is pinned by the parent's control check; the digest covers it here.
      lineageSha256: intent.record.lineageSha256 }, store);
    return { status: 'verified', assignmentId: id, route: intent.record.route };
  } catch (e) {
    if (e instanceof S.Refusal) return deferred(e, env[ENV.id]);
    throw e;
  }
}

// The route words of a child argv, in both option forms. A repeated route word is no route of the decision.
function argvRoute(command) {
  const at = key => {
    const found = [];
    for (let i = 0; i < command.length; i++) {
      if (command[i] === `--${key}`) found.push(command[i + 1]);
      else if (typeof command[i] === 'string' && command[i].startsWith(`--${key}=`)) found.push(command[i].slice(key.length + 3));
    }
    return found.length > 1 ? '' : found[0];
  };
  return { client: at('client'), model: at('model'), effort: at('effort') ?? null };
}

// The child side of a launcher: the route words of its own argv, the task text and the head of its worktree, read
// here. -> null when the launch carries no version 2 mark (the launcher keeps its own path), else the gate result.
function childCheck(launcher, own, env, deps = {}) {
  if (![ENV.id, ENV.digest, ENV.dir].some(k => env[k] !== undefined)) return null;
  const io = deps.fs || fs;
  let taskText = null, head = null;
  try { taskText = io.readFileSync(path.resolve(own.worktree, own.taskFile), 'utf8'); } catch { /* the pins refuse */ }
  try {
    const r = (deps.run || require('node:child_process').spawnSync)('git', ['-C', own.worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
    head = r && r.status === 0 ? String(r.stdout).trim() : null;
  } catch { /* the pins refuse */ }
  return childGate(launcher, { tuple: { client: own.client, model: own.model, effort: own.effort ?? null }, taskText, head }, env, deps);
}

// ---- adapters of the launch paths
// The host declaration file of a launch: the configured file or the host default (host-mode.cjs resolveFile).
function modeFileOf(worktree, env = process.env) { return require('./host-mode.cjs').resolveFile(worktree, undefined, env); }
// The host declaration decides whether the version 2 path exists at all: no file, another schema or an unreadable
// file returns null and the launch path keeps its version 1 behaviour.
function hostMode(file, io = fs) {
  if (typeof file !== 'string' || !io.existsSync(file)) return null;
  try { const v = S.parse(io.readFileSync(file)); return v && v.schema === 'assignment-mode/2' ? v : null; } catch { return null; }
}
// The launch wrapper. deps.assignAll: { modeFile, inputs(o, mode) -> { input, ctx, deps } }. Returns null (version 1 path),
// the deferred result, or the object the wrapper drives to the spawn.
function wrapperStep(o, kind, launchRole, wrapperDeps = {}) {
  const seam = wrapperDeps.assignAll || {};
  const mode = hostMode(seam.modeFile, seam.fs);
  if (!mode) return null;
  const word = kind === 'fix' ? 'fixer' : LAUNCH_ROLE_WORDS[launchRole];
  // Direct API callers must supply their host boundary; production wrappers use
  // assign-all-inputs.cjs, shared by every wrapper-backed launch entry.
  if (typeof seam.inputs !== 'function') return { active: true, deferred: true, reason: 'AA-INPUT', diagnostic: 'host-inputs-absent', skipped: [] };
  let input, ctx, deps;
  try { ({ input, ctx, deps } = seam.inputs(o, mode)); }
  catch (e) {
    seam.cancel?.();
    if (!(e instanceof S.Refusal)) throw e;
    return { active: true, deferred: true, reason: e.code, diagnostic: e.diagnostic, skipped: [], intake: seam.intake?.() };
  }
  let prepared;
  try { prepared = prepare('launch-wrapper', { ...input, role: word, certifying: launchRole === 'certifier', client: o.client, model: o.model, effort: o.effort }, ctx, deps); }
  catch (e) { seam.cancel?.(); throw e; }
  if (prepared.status === 'deferred') { seam.cancel?.(); return { active: true, deferred: true, reason: prepared.code, diagnostic: prepared.diagnostic, line: prepared.line, skipped: [], intake: seam.intake?.() }; }
  const route = { ...prepared.routes[0], effort: prepared.routes[0].effort ?? null };
  let spawned = false, closed = false;
  const options = () => ({ ...o, client: route.client, model: route.model, ...(route.effort ? { effort: route.effort } : {}),
    command: require('./assign-execute.cjs').inject(o, route).command, ...seam.options?.(route) });
  const cancel = () => { try { if (!spawned && !closed) { abandon(prepared, deps); closed = true; } } finally { seam.cancel?.(); } };
  return { active: true, version: 2, record: prepared.records[0], prepared, options: options(), intake: seam.intake?.(),
    heldReservation: () => seam.heldReservation?.() || null,
    finalCheck: () => prepared.records[0], currentOptions: options, currentFacts: () => seam.facts?.(route) || {},
    // command: the argv the wrapper is about to spawn; its route words are compared with the decision.
    beforeSpawn(command = options().command) {
      const r = beforeSpawn(prepared, { ...(seam.current || (() => ({})))(prepared), argvRoutes: [argvRoute(command)] }, deps);
      if (r.status !== 'ready') { closed = true; throw Object.assign(Error(r.code), { code: r.code }); }
      // The spawning mark goes down before the spawn: a power loss after it is never read as "not started".
      try { outcomes.markSpawning(deps.store, prepared.intents[0].id, deps.probe); } catch (e) {
        if (!(e instanceof S.Refusal)) throw e;
        abandon(prepared, deps); closed = true; throw Object.assign(Error(e.code), { code: e.code });
      }
    },
    childEnv: () => prepared.childEnv(0), cancel, didSpawn: () => spawned,
    markSpawned(pid) { spawned = true; seam.markSpawned?.(pid); outcomes.markSpawned(deps.store, prepared.intents[0].id, pid, deps.probe); },
    // The wrapper's terminal outcome closes the attempt once; a repeat of it is a duplicate, a different one is kept out.
    finish(outcome) {
      try { return outcomes.finishAttempt(deps.store, prepared.intents[0].id, outcome); } catch (e) { if (e instanceof S.Refusal) return { status: 'refused', code: e.code, diagnostic: e.diagnostic }; throw e; }
    },
    published() { seam.published?.(); }, spawned() { spawned = true; seam.markSpawned?.(); seam.published?.(); }, release: cancel };
}

// The operator seat path: a route-less draft takes the routes of the decision, looked up in the eligible rows of the
// seat layer so every later seat check runs on them unchanged. -> null (no declaration), { rows } or { deferred }.
function seatRows(drafts, eligible, seam = {}) {
  const mode = hostMode(seam.modeFile, seam.fs);
  if (!mode) return null;
  const { input, ctx, deps } = seam.inputs(drafts, mode);
  const word = LAUNCH_ROLE_WORDS[drafts[0].role] || drafts[0].role;
  const prepared = prepare('operator-seat', { ...input, role: word, certifying: drafts[0].role === 'certifier' }, ctx, deps);
  if (prepared.status === 'deferred') return { deferred: prepared };
  if (prepared.routes.length !== drafts.length) { abandon(prepared, deps); return { deferred: deferred(new S.Refusal('AA-SEAT', 'seat-count-differs'), prepared.requestId) }; }
  const rows = prepared.routes.map(r => (eligible || []).find(x => x.client === r.client && x.model === r.model));
  if (rows.some(x => !x)) { abandon(prepared, deps); return { deferred: deferred(new S.Refusal('AA-COVERAGE', 'seat-row-absent'), prepared.requestId) }; }
  return { rows, prepared };
}
// The planner API: the planner seat itself (entry planner) and each child of its plan (entry author-launch) take the
// same decision. A child without an operator route takes the decision's route text, or the deferred line as the
// detail of its NO_ROUTE refusal; the route rule and the family rule of the plan still run on it.
function plannerRoute(child, seam = {}) {
  const mode = hostMode(seam.modeFile, seam.fs);
  if (!mode) return null;
  const { input, ctx, deps } = seam.inputs(child, mode);
  const prepared = prepare(seam.entry === 'planner' ? 'planner' : 'author-launch', input, ctx, deps);
  if (prepared.status === 'deferred') return { deferred: prepared };
  const r = prepared.routes[0];
  return { route: `${r.client}:${r.model}${r.effort ? `:${r.effort}` : ''}`, prepared };
}

module.exports = { ENTRIES, LAUNCH_ROLE_WORDS, ENV, routeOf, requestFor, assignmentIdOf, firstIds, intentStore, pairOf, prepare, abandon, beforeSpawn,
  childGate, childCheck, argvRoute, modeFileOf, hostMode, wrapperStep, seatRows, plannerRoute, sha };
