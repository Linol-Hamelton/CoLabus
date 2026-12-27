'use strict';
// The decision of one automatic assignment of any role: the checks run in one fixed order and the first failed
// check names the refusal. The hard filters (independence, coverage, billing, route proof) run on the whole pool
// BEFORE the ranking; the ranking only orders what passed them, and at most three ranked candidates are walked.
// A refusal starts nothing: it prints one ASSIGN-DEFERRED line, the effective mode is advise, spawn=0.
//
//   decide(request, ctx)       pure; returns the selection or throws a Refusal
//   attempt(request, ctx)      decide, with a refusal turned into the deferred result and its line
//   checkControl / leaseSeats / checkQuota / intentJournal / verifyChild
//                              the later checks between the selection and a spawn, each with its own code
// No model is launched and no network is used here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const S = require('./assign-all-schema.cjs');
const descriptorSchema = require('./task-descriptor-schema.cjs');
const assignState = require('./assign-state.cjs');
const { complexity, rubricTier } = require('./complexity.cjs');
const selection = require('./selection-policy.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const { billingRank } = require('../../.ai/bin/lib/selection-owner.cjs');
const PROOF_MAX_AGE_MS = require('./policy.json').routeProofMaxAgeMs;
const POLICY_FILE = path.join(__dirname, 'assign-all-policy.json');
const HOUR = 3600000;
const { refuse } = S;

// Descriptor reasons map onto the closed unknown list; a reason without a mapping is a refusal of its own.
const DESCRIPTOR_UNKNOWN = Object.freeze({ 'history-unavailable': 'history-unknown', 'stream-usage-missing': 'tokens-unknown',
  'stream-duration-missing': 'task-duration-unknown' });
const routeKey = r => `${r.client}:${r.model}`;
const familyOf = r => identity.canonicalFamily(r.model);

function modeStep(request, ctx, now) {
  if (!ctx.mode) refuse('AA-MODE', 'mode-absent');
  const policy = S.readPolicy(ctx.policy);
  if (policy.version !== 2) refuse('AA-SCHEMA', 'policy-version');
  const mode = S.readMode(ctx.mode, now);
  // A version 1 declaration lists narrow classes only; it is no delegation of every role.
  if (mode.version !== 2) refuse('AA-AUTHORITY', 'mode-without-delegation');
  if (!(ctx.approvedActs instanceof Set) || !ctx.approvedActs.has(mode.ownerAct)) refuse('AA-AUTHORITY', 'owner-act-unapproved');
  if (mode.packageHead !== ctx.packageHead || mode.gateReportSha256 !== ctx.gateReportSha256) refuse('AA-AUTHORITY', 'candidate-mismatch');
  if (Date.parse(mode.declaredAt) > now) refuse('AA-MODE', 'mode-future');
  if (Date.parse(mode.expiresAt) <= now) refuse('AA-MODE', 'mode-expired');
  if (mode.mode !== 'assign') refuse('AA-MODE', 'mode-not-assign');
  // A lost or unreadable state is advise, never "no restriction"; a hold stops every class.
  const eff = assignState.effective(mode, ctx.state, { now, env: ctx.env || {} });
  if (!eff.enabled) refuse('AA-MODE', eff.reason);
  const client = Boolean(request.client), model = Boolean(request.model);
  if (client !== model) refuse('AA-ROUTE-PARTIAL', 'route-partial');
  if (request.childTuple && client && (request.childTuple.client !== request.client || request.childTuple.model !== request.model)) {
    refuse('AA-ROUTE-PARTIAL', 'child-argv-differs');
  }
  return { mode, policy, eff, explicit: client ? { client: request.client, model: request.model, effort: request.effort || null } : null };
}

function inputStep(request, now) {
  for (const k of ['taskHash', 'head', 'base', 'stream']) if (typeof request[k] !== 'string' || !request[k]) refuse('AA-INPUT', `${k}-missing`);
  if (!request.descriptor) refuse('AA-INPUT', 'descriptor-missing');
  if (!request.quotaContext || typeof request.quotaContext !== 'object') refuse('AA-INPUT', 'quota-context-missing');
  let d;
  try { d = descriptorSchema.validate(request.descriptor); } catch { refuse('AA-INPUT', 'descriptor-invalid'); }
  if (d.taskHash !== request.taskHash) refuse('AA-INPUT', 'task-stale');
  if (d.head !== request.head) refuse('AA-INPUT', 'head-stale');
  if (d.base !== request.base) refuse('AA-INPUT', 'base-stale');
  if (d.stream !== request.stream) refuse('AA-INPUT', 'stream-stale');
  if (Date.parse(d.preparedAt) > now) refuse('AA-INPUT', 'descriptor-future');
  let role = null;
  try { role = S.roleOf(request.role, request.contract || {}); } catch { role = null; }
  if (role !== null && d.role !== role) refuse('AA-INPUT', 'role-stale');
  const observed = request.observedPaths || [];
  if (!Array.isArray(observed)) refuse('AA-INPUT', 'scope-drift');
  for (const p of observed) {
    if (typeof p !== 'string' || !p || p.includes('\\') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.split('/').includes('..')) refuse('AA-INPUT', 'path-escape');
  }
  const paths = d.facts.paths.value;
  if (paths && !observed.every(p => paths.includes(p))) refuse('AA-INPUT', 'scope-drift');
  return d;
}

// The floor of class A is the one of the launch frame, read from its formula (complexity.cjs): class A that the known paths show
// takes the path floor, and the declared risk floor binds class A that they do not show. Without paths the declared floor stands.
function taskTierFloor(scores, { role, kernel, riskClass, historyUnknownTier, paths }, policy = selection.loadPolicy().obj) {
  const classFloor = paths && riskClass === 'A' ? Math.max(...complexity({ packageId: 'task-floor', paths, riskClass }, policy).features
    .filter(f => ['paths', 'riskClass'].includes(f.feature)).map(f => f.tier)) : policy.taskPolicy.riskFloor[riskClass];
  return Math.max(Number(rubricTier(scores, { certification: role === 'certifier', kernel }, policy).slice(1)), classFloor, historyUnknownTier);
}

// The unknown policy: only the closed list, each under its own condition, with a marked conservative bound.
function factsStep(request, d, mode, policy, now) {
  const role = S.roleOf(request.role, request.contract || {});
  const u = policy.unknownPolicy, labels = new Set(), f = d.facts;
  if (!['A', 'B'].includes(request.riskClass)) refuse('AA-FACTS', 'risk-unknown');
  const factors = f.complexity.value, scores = {};
  for (const [k, v] of Object.entries(factors)) {
    if (v.value === null) refuse('AA-FACTS', 'factor-unknown');
    scores[k] = v.value;
  }
  if (f.paths.value === null) refuse('AA-FACTS', 'scope-unknown');
  if (f.paths.source === 'task-declaration') {
    if (request.writeSetPinned !== true || request.observedDiffComplete !== true) refuse('AA-FACTS', 'scope-declaration-unverified');
    labels.add('scope-from-task-declaration');
  }
  if (f.openQuestions.value === null) refuse('AA-FACTS', 'open-questions-unknown');
  for (const k of ['history', 'priorRounds', 'tokens', 'minutes']) {
    if (f[k].value === null) labels.add(DESCRIPTOR_UNKNOWN[f[k].reason] || refuse('AA-FACTS', 'unknown-forbidden'));
  }
  // A zero estimate is no estimate.
  if (f.tokens.value !== null && (f.tokens.value.input === 0 || f.tokens.value.output === 0)) refuse('AA-FACTS', 'zero-estimate');
  if (f.minutes.value === 0) refuse('AA-FACTS', 'zero-estimate');
  if (Date.parse(mode.expiresAt) - now <= policy.expiry.warnHours * HOUR) labels.add('mode-expiring');
  if (request.unknown !== undefined && !Array.isArray(request.unknown)) refuse('AA-FACTS', 'unknown-forbidden');
  for (const x of request.unknown || []) labels.add(x);
  for (const x of labels) if (!u.allowed.includes(x)) refuse('AA-FACTS', 'unknown-forbidden');
  const tokens = f.tokens.value || { ...u.tokenUpper, bound: 'policy-upper-bound' };
  const minutes = f.minutes.value === null ? { value: u.minutesUpper, bound: 'policy-upper-bound' } : { value: f.minutes.value, bound: 'measured' };
  const floor = taskTierFloor(scores, { role, kernel: request.kernel === true, riskClass: request.riskClass, paths: f.paths.value,
    historyUnknownTier: labels.has('history-unknown') ? u.historyUnknownTier : 1 });
  let tier = floor;
  if (request.tier !== undefined) {
    if (typeof request.tier !== 'string' || !/^T[1-9]$/.test(request.tier)) refuse('AA-FACTS', 'tier-unknown');
    if (Number(request.tier.slice(1)) < floor) refuse('AA-FACTS', 'tier-below-floor');
    tier = Number(request.tier.slice(1));
  }
  return { role, tier, taskClass: `${role}:${request.riskClass}:T${tier}`, labels, bounds: { tokens, minutes } };
}

// Independence of a reader is decided by the canonical model family, never by a client, an alias or an effort.
function excludedFamilies(role, lineage) {
  if (!S.READING.includes(role)) return new Set();
  const keys = role === 'certifier' ? ['author', 'fixer', 'preReviewer', 'operator'] : ['author', 'fixer'];
  return new Set(keys.flatMap(k => lineage[k].map(x => x.family)));
}
function lineageStep(request, d, role) {
  const lineage = d.facts.lineage.value;
  if (lineage === null) refuse('AA-LINEAGE', 'lineage-unrecorded');
  if (S.READING.includes(role) && !lineage.author.length && !lineage.fixer.length) refuse('AA-LINEAGE', 'author-unrecorded');
  for (const [k, families] of Object.entries(request.observedLineage || {})) {
    if (!Object.hasOwn(lineage, k) || !Array.isArray(families)) refuse('AA-LINEAGE', 'lineage-mismatch');
    const declared = new Set(lineage[k].map(x => x.family));
    if (!families.every(x => declared.has(x))) refuse('AA-LINEAGE', 'lineage-mismatch');
  }
  return excludedFamilies(role, lineage);
}

const covered = c => typeof c.score === 'number' && Number.isFinite(c.score) && c.score >= 0 && c.score <= 1
  && Array.isArray(c.dimensionGaps) && c.dimensionGaps.length === 0 && c.provisional === false;
function proved(c, now, quarantined) {
  const p = c.proof, at = Date.parse(p?.at);
  return Boolean(p && p.status === 'proved' && p.servedModelProof === true && Number.isFinite(at) && at <= now
    && now - at <= PROOF_MAX_AGE_MS && !quarantined.includes(routeKey(c)));
}
function contextFits(c, bounds) {
  const need = bounds.tokens.input + bounds.tokens.output;
  return Number.isSafeInteger(c.contextTokens) && c.contextTokens >= need;
}
// The hard filters, in order, on the whole pool. The stage that empties the pool names the refusal.
function hardFilter(candidates, { role, excluded, bounds, now, quarantined, explicit }) {
  const skipped = [];
  let pool = Array.isArray(candidates) ? candidates.slice() : [];
  // An empty pool is missing coverage; it never turns into a default route.
  if (!pool.length) refuse('AA-COVERAGE', 'pool-empty');
  if (explicit) {
    const own = pool.find(c => c.client === explicit.client && c.model === explicit.model);
    if (!own) refuse('AA-COVERAGE', 'explicit-not-covered');
    pool = [own];
  }
  const stage = (code, reason, keep) => {
    const next = [];
    for (const c of pool) if (keep(c)) next.push(c); else skipped.push({ route: routeKey(c), reason });
    if (!next.length) refuse(code, explicit ? `explicit-${reason}` : reason);
    pool = next;
  };
  if (S.READING.includes(role)) {
    stage('AA-LINEAGE', 'family-unknown', c => familyOf(c) !== 'UNKNOWN');
    stage('AA-INDEPENDENCE', 'independence', c => !excluded.has(familyOf(c)));
  }
  stage('AA-COVERAGE', 'coverage-gap', covered);
  stage('AA-FACTS', 'upper-bound-inapplicable', c => contextFits(c, bounds));
  stage('AA-BILLING', 'billing', c => S.ALLOWED_BILLING.includes(c.billing));
  stage('AA-PROOF', 'route-proof', c => proved(c, now, quarantined));
  return { pool, skipped };
}
const rank = pool => pool.slice().sort((a, b) => b.score - a.score || billingRank(a) - billingRank(b)
  || routeKey(a).localeCompare(routeKey(b)));

function decide(request, ctx) {
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  if (!request || typeof request !== 'object' || typeof request.requestId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(request.requestId)) {
    refuse('AA-INPUT', 'request-id-missing');
  }
  const { mode, policy, eff, explicit } = modeStep(request, ctx, now);
  const d = inputStep(request, now);
  const facts = factsStep(request, d, mode, policy, now);
  if (!S.stageAllows(policy, mode, facts.taskClass)) refuse('AA-MODE', 'class-closed');
  if (!eff.classes.includes(facts.taskClass)) refuse('AA-MODE', 'class-demoted');
  const measured = require('./assign-all-metrics.cjs').check(ctx.cascade, mode, policy);
  if (!measured.ok) refuse('AA-MODE', measured.reason);
  const excluded = lineageStep(request, d, facts.role);
  const { pool, skipped } = hardFilter(request.candidates, { role: facts.role, excluded, bounds: facts.bounds, now, quarantined: eff.quarantined, explicit });
  // Only the top three of the admissible pool are ever walked; a fourth is never drawn.
  const ranked = rank(pool).slice(0, 3);
  const available = typeof ctx.available === 'function' ? ctx.available : () => null;
  const pair = facts.role === 'certifier' && request.riskClass === 'A';
  const chosen = [], skippedRanks = [];
  let lastRank = 0, sameFamily = false;
  for (let i = 0; i < ranked.length && chosen.length < (pair ? 2 : 1); i++) {
    const c = ranked[i], why = available(c);
    if (why) { skippedRanks.push({ rank: i + 1, route: routeKey(c), reason: String(why) }); continue; }
    if (pair && chosen.length && familyOf(chosen[0]) === familyOf(c)) { sameFamily = true; skippedRanks.push({ rank: i + 1, route: routeKey(c), reason: 'certifier-pair-family' }); continue; }
    chosen.push(c); lastRank = i + 1;
  }
  if (chosen.length < (pair ? 2 : 1)) refuse(sameFamily ? 'AA-INDEPENDENCE' : 'AA-NONE', sameFamily ? 'certifier-pair-not-independent' : 'no-available-candidate');
  const diagnostics = [...facts.labels];
  if (chosen.some(c => c.price === null || c.price === undefined)) diagnostics.push('price-unknown');
  return { status: 'selected', requestId: request.requestId, role: facts.role, executionRole: S.EXECUTION[facts.role], taskClass: facts.taskClass,
    tier: `T${facts.tier}`, stage: mode.stage, routes: chosen.map(c => ({ client: c.client, model: c.model, effort: c.effort })),
    chosenRank: lastRank, skippedRanks, ranked: ranked.map(routeKey), filtered: skipped, injected: explicit ? [] : ['client', 'model', 'effort'],
    diagnostics: [...new Set(diagnostics)].sort(), bounds: facts.bounds };
}
const deferredLine = (code, requestId) => `ASSIGN-DEFERRED reason=${code} effective=advise request=${/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(String(requestId)) ? requestId : 'unknown'}`;
function attempt(request, ctx) {
  try { return decide(request, ctx); } catch (e) {
    if (!(e instanceof S.Refusal)) throw e;
    return { status: 'deferred', code: e.code, diagnostic: e.diagnostic, effective: 'advise', spawn: 0, exit: 4, line: deferredLine(e.code, request?.requestId) };
  }
}

// ---- the later checks between a selection and its spawn
const CONTROL_PINS = ['policy', 'mode', 'state', 'task', 'lineage', 'proof'];
function checkControl(pinned, current, lock, policy) {
  if (!lock || lock.held !== true) refuse('AA-CONTROL', 'lock-lost');
  if (!Number.isFinite(lock.ageSeconds) || lock.ageSeconds > policy.lock.sectionMaxSeconds) refuse('AA-CONTROL', 'section-expired');
  for (const k of CONTROL_PINS) if (!pinned || !current || typeof pinned[k] !== 'string' || pinned[k] !== current[k]) refuse('AA-CONTROL', `${k}-changed`);
  return true;
}
// All seats of a request or none: a pair is never leased by halves, and a full pool refuses the whole request.
function leaseSeats(ledger, requestId, need, now) {
  if (!ledger || !Number.isSafeInteger(ledger.cap) || ledger.cap <= 0) refuse('AA-SEAT', 'cap-zero');
  if (Number.isFinite(ledger.expiresAt) && ledger.expiresAt <= now) refuse('AA-SEAT', 'cap-expired');
  if (!(ledger.leases instanceof Map)) refuse('AA-SEAT', 'ledger-invalid');
  if (ledger.leases.has(requestId)) refuse('AA-SEAT', 'lease-duplicate');
  const used = [...ledger.leases.values()].reduce((n, x) => n + x, 0) + (ledger.running || 0);
  if (!Number.isSafeInteger(need) || need < 1 || used + need > ledger.cap) refuse('AA-SEAT', 'pool-full');
  ledger.leases.set(requestId, need);
  return { requestId, seats: need };
}
function releaseSeats(ledger, requestId) { ledger.leases.delete(requestId); }
function checkQuota(reservation, route, bounds) {
  if (!reservation || typeof reservation !== 'object') refuse('AA-QUOTA', 'quota-missing');
  if (reservation.ledger !== 'ok') refuse('AA-QUOTA', 'ledger-unavailable');
  if (reservation.status !== 'allow') refuse('AA-QUOTA', 'quota-refused');
  if (reservation.route?.client !== route.client || reservation.route?.model !== route.model) refuse('AA-QUOTA', 'quota-route-mismatch');
  const t = reservation.tokens;
  if (!t || !(t.input >= bounds.tokens.input) || !(t.output >= bounds.tokens.output)) refuse('AA-QUOTA', 'quota-bound-short');
  return true;
}
// The durable intent: written once before a spawn, consumed once by the child; a crash without a spawn proof leaves
// the attempt not-started, and that id is never started again by itself.
function intentJournal() { return { entries: new Map() }; }
function writeIntent(journal, assignmentId, launchId) {
  const prev = journal.entries.get(assignmentId);
  if (prev) refuse('AA-INTENT', prev.launchId === launchId ? 'intent-duplicate' : 'intent-conflict');
  journal.entries.set(assignmentId, { launchId, state: 'intent-written' });
}
function consumeIntent(journal, assignmentId) {
  const e = journal.entries.get(assignmentId);
  if (!e) refuse('AA-INTENT', 'intent-missing');
  if (e.state === 'not-started') refuse('AA-INTENT', 'crash-ambiguity');
  if (e.state !== 'intent-written') refuse('AA-INTENT', 'intent-consumed');
  e.state = 'spawned';
}
function reconcile(journal, assignmentId, spawnProof) {
  const e = journal.entries.get(assignmentId);
  if (!e) refuse('AA-INTENT', 'intent-missing');
  if (e.state === 'intent-written' && !spawnProof) e.state = 'not-started';
  return e.state;
}
const canonical = v => Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object'
  ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v);
const digest = record => crypto.createHash('sha256').update(canonical(record)).digest('hex');
const LAUNCHERS = ['author-launch', 'fix-launch', 'reader-launch', 'cert-launch', 'operator-seat'];
// A child trusts an automatic assignment only through the wrapper's record: its id, digest, parent, tuple and pins.
function verifyChild(record, child, journal) {
  if (!child || !child.assignmentId || !child.digest) refuse('AA-CHILD', 'direct-auto');
  if (!record || child.assignmentId !== record.assignmentId) refuse('AA-CHILD', 'assignment-id');
  if (child.digest !== digest(record)) refuse('AA-CHILD', 'digest');
  if (child.parentPid !== record.parentPid) refuse('AA-CHILD', 'parent');
  if (!LAUNCHERS.includes(child.launcher) || child.routeOverride) refuse('AA-CHILD', 'launcher-unsupported');
  const t = child.tuple || {};
  if (t.client !== record.route.client || t.model !== record.route.model || t.effort !== record.route.effort) refuse('AA-CHILD', 'tuple');
  for (const k of ['taskHash', 'head', 'lineageSha256']) if (child[k] !== record[k]) refuse('AA-CHILD', 'pins');
  // A durable journal consumes on disk; the in-memory one keeps the same states.
  if (typeof journal?.consume === 'function') journal.consume(record.assignmentId); else consumeIntent(journal, record.assignmentId);
  return true;
}

const readFile = file => fs.readFileSync(file);
// decide --mode FILE --state FILE --request FILE --decisions FILE --package-head SHA --gate-report SHA [--now ISO]
// The policy is always the tracked data file. Usage or JSON faults exit 2; a refusal exits 4; a selection exits 0.
// This command decides only: it never spawns, so every line carries spawn=0.
function main(argv, out = console.log, deps = {}) {
  const want = ['--mode', '--state', '--request', '--decisions', '--package-head', '--gate-report'];
  const o = {};
  if (argv[0] !== 'decide') { out('ASSIGN-ERROR reason=usage'); return 2; }
  for (let i = 1; i < argv.length; i += 2) {
    if (![...want, '--now'].includes(argv[i]) || argv[i + 1] === undefined || Object.hasOwn(o, argv[i])) { out('ASSIGN-ERROR reason=usage'); return 2; }
    o[argv[i]] = argv[i + 1];
  }
  if (!want.every(k => Object.hasOwn(o, k))) { out('ASSIGN-ERROR reason=usage'); return 2; }
  let request = null;
  try {
    request = S.parse(readFile(o['--request']));
    const stateBytes = fs.existsSync(o['--state']) ? readFile(o['--state']) : null;
    let state = { status: 'absent', state: null };
    if (stateBytes) {
      try { state = { status: 'ok', state: assignState.validateState(S.parse(stateBytes)) }; } catch { state = { status: 'invalid', state: null }; }
    }
    const ctx = { mode: fs.existsSync(o['--mode']) ? S.parse(readFile(o['--mode'])) : null, state, policy: S.parse(readFile(POLICY_FILE)),
      approvedActs: S.approvedActs(readFile(o['--decisions']).toString('utf8')), packageHead: o['--package-head'],
      gateReportSha256: o['--gate-report'], now: o['--now'] ? Date.parse(o['--now']) : Date.now(), env: process.env };
    ctx.cascade = (deps.metrics || require('./assign-all-metrics.cjs').read)(path.dirname(path.dirname(path.resolve(o['--decisions']))), ctx.mode);
    const r = attempt(request, ctx);
    if (r.status === 'deferred') { out(`${r.line} diagnostic=${r.diagnostic} spawn=0`); return 4; }
    out(`ASSIGN-SELECTED request=${r.requestId} class=${r.taskClass} routes=${r.routes.map(routeKey).join(',')} rank=${r.chosenRank} effective=assign spawn=0`);
    return 0;
  } catch (e) {
    if (e instanceof S.Refusal) { out(`${deferredLine(e.code, request?.requestId)} diagnostic=${e.diagnostic} spawn=0`); return e.diagnostic === 'json-invalid' ? 2 : 4; }
    out('ASSIGN-ERROR reason=input-unreadable'); return 2;
  }
}
module.exports = { POLICY_FILE, PROOF_MAX_AGE_MS, decide, attempt, taskTierFloor, hardFilter, rank, excludedFamilies, deferredLine, checkControl,
  leaseSeats, releaseSeats, checkQuota, intentJournal, writeIntent, consumeIntent, reconcile, digest, verifyChild, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
