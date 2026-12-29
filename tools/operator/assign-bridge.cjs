'use strict';
// The assignment bridge: the only module that knows both the operator kit and
// the assignment layer. It never launches anything itself: it verifies an assignment
// against the hard constraints AGAIN (the hard floors, independence, one MiMo seat,
// route availability, staleness), fills seat contracts with an EXPLICIT route
// (client and model are always named) and records feedback.
// Nothing in an assignment file is trusted: every row is re-derived from the
// selection layer and every route state is re-verified against the clock.
const dry = require('../../docs/ops/lib/dry-run.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const S = require('./state.cjs');
const seatsApi = require('./seats.cjs');
const { closedInteger } = require('./closed-number.cjs');
const io = require('../assign/io.cjs');
const { providerExcluded, seatInPool, routeLimit } = require('../assign/route-limits.cjs');
const ownerFilter = require('../../.ai/bin/lib/selection-owner.cjs');
const { assign, sameId, excludesId, securityWork, quotaContext, quotaPreview, loadOwnerRules, ownerRuleReasons } = require('../assign/assign.cjs');
const { complexity, KINDS } = require('../assign/complexity.cjs');
const tc = require('../assign/task-classifier.cjs');
const selectionPolicy = require('../assign/selection-policy.cjs');
let cachedPolicies;
function policies() {
  if (!cachedPolicies) {
    const canonicalPolicy = selectionPolicy.loadPolicy().obj;
    cachedPolicies = { canonicalPolicy, policy: selectionPolicy.assignPolicy(canonicalPolicy) };
  }
  return cachedPolicies;
}
const feedback = require('../assign/feedback.cjs');
const adapter = require('../assign/selection-adapter.cjs');
const { ModelMap, sameModel } = require('../assign/bank-snapshot.cjs');
const { independenceOf } = require('../../.ai/bin/lib/selection-constraints.cjs');
const { maskMarkdown } = require('../../.ai/bin/lib/text-safe.cjs');
const { sameFileOrNested } = require('../../.ai/bin/lib/path-safe.cjs');
const { readVerdict } = require('../../.ai/bin/lib/verdict-read.cjs');
const routeStateReader = require('../operator-knowledge/route-state.cjs');
const ASSIGN_ROLES = { author:'author', fixer:'fixer', reviewer:'pre-reviewer', certifier:'certifier' };
const CONTROL_KEYS = ['author','fixer','preReviewer','operator','certifiers'];
const ASSIGN_ROOT = path.resolve(__dirname, '../..');
const LAUNCH_CONFIG_MODULE = path.join(__dirname, '..', 'operator-knowledge', 'launch-config.cjs');

function machineId() { return 'm-' + io.hash(os.hostname()).slice(0, 24); }

// An operator-provided file anywhere on the machine: real file, no links, no
// hardlinks, strict UTF-8 (BOM refused), unique JSON keys, closed by the
// assign io guards. The content never reaches output unscanned.
function readOperatorJson(file, maxBytes = 4 * 1024 * 1024) {
  const abs = path.resolve(file);
  const dir = path.dirname(abs);
  const g = io.guard(dir, path.basename(abs));
  if (!g.exists || g.type !== 'file') S.fail('input-file-missing');
  const value = io.readJson(dir, path.basename(abs), maxBytes);
  // JSON escapes are decoded only after the file text guard has run. Check
  // every resulting key and value before any caller can publish it.
  S.inputText(value);
  return value;
}

function isMiMo(row) {
  const { policy } = policies();
  // cline serves a closed model table since 2026-10-30 (cline-route.cjs): the singleSeat client rule holds only for a model outside it or one that names MiMo
  if (row.client === 'cline') return require('../../.ai/bin/lib/cline-route.cjs').holdsMimoLease(row.model) || [row.model, row.modelId].some(m => typeof m === 'string' && /(?:^|[/:])mimo(?:$|[-/])/i.test(m));
  return policy.singleSeat.clients.includes(row.client)
    || [row.model, row.modelId].some(m => typeof m === 'string' && /(?:^|[/:])mimo(?:$|[-/])/i.test(m));
}

// Seats of this repository that may still be running hold their route.
function kitActiveSeats(ctx) {
  const s = ctx.load();
  return Object.values(s.seats)
    .filter(r => r.endedAt === null && r.contract && r.contract.route && r.contract.route.client && r.contract.route.model)
    .map(r => ({ client: r.contract.route.client, model: r.contract.route.model }));
}

// The catalog is read at the clock of the caller; without one, at the present time.
function loadLayer(catalogRoot, now) {
  const root = catalogRoot ? path.resolve(catalogRoot) : ASSIGN_ROOT;
  const catalog = adapter.loadCatalog({ repoRoot: root, now });
  if (!catalog.ok) S.fail('catalog-unavailable');
  return catalog;
}

// Route identity re-derived from the selection layer (the positive grammar:
// a route exists only when the clients registry positively lists the model).
function layerIndex(catalog) {
  let rows;
  try { rows = adapter.routes(catalog); } catch { S.fail('catalog-unavailable'); }
  const map = new Map();
  for (const r of rows) {
    // Neither an advisory choice nor a manual override can resurrect a closed
    // client, a non-text model or a provider the owner has excluded. A closed
    // client (cap 0) and a closed route (route cap 0) both close the row.
    if (r.closed || r.withdrawn || r.kind !== 'text' || providerExcluded(catalog.ownerRules, r)) continue;
    const key = `${r.client}\u0000${r.model}`;
    const identity = { modelId: r.modelId, maker: r.maker, transport: r.cfg.transport || r.client, family: (r.alias && r.alias.family) || r.modelId,
      provider: r.provider, billing: r.billing,
      clientCap: r.clientCap === undefined ? null : r.clientCap, routeCap: r.routeCap === undefined ? null : r.routeCap, groups: r.groups || [],
      capProvider: r.capProvider || null, capExcludedProviders: r.capExcludedProviders || [] };
    const found = map.get(key);
    if (found) {
      const { efforts, ...foundIdentity } = found;
      if (io.canonical(foundIdentity) !== io.canonical(identity)) S.fail('route-identity-conflict');
      efforts.add(r.effort);
    }
    else map.set(key, { ...identity, efforts: new Set([r.effort]) });
  }
  return map;
}

// The nested pools of the seat policy (item 5.9): a seat on a sub-route takes one unit of
// the CLIENT pool and one unit of the ROUTE pool. The check is pure over the given seats; a seat is in the
// route pool by the one pool rule of the selection (seatInPool), so every spelling of one model takes the same unit.
function poolReached(row, seats) {
  if (require('../../.ai/bin/lib/seat-policy.cjs').groupsReached(row.groups, seats)) return true;
  const client = seats.filter(s => s.client === row.client);
  if (row.clientCap !== null && row.clientCap !== undefined && client.length >= row.clientCap) return true;
  if (row.routeCap !== null && row.routeCap !== undefined) {
    const route = seats.filter(s => seatInPool(s, row));
    if (route.length >= row.routeCap) return true;
  }
  return false;
}

// The seat contract's own lineage is a second source the operator file
// controls. For a reviewing seat the author, operator, fixer and pre-reviewer
// it names must not be the very model about to review: the kit checks that
// against the contract's self-declared labels, the bridge re-checks it against
// the layer-derived route identity.
function seatLineage(request, drafts, role) {
  const tokens = CONTROL_KEYS.flatMap(k => request.lineage[k]);
  if (!['certifier', 'pre-reviewer'].includes(role)) return tokens;
  for (const d of drafts) tokens.push(d.lineage.author, d.lineage.operator, ...d.lineage.fixers, ...d.lineage.preReviewers);
  return tokens;
}

// One rule of a spawn's route proof, shared with assign.cjs stateOf: a fresh finished seat of the route (exit 0, no failure
// class) proves it for the live window of the route gate (live-policy LIVE_TTL_MS, policy adviceRouteMaxAgeMs), as the gate
// lets it stand for the route and, on a scarce route, for its limit (K9); a probe keeps the strict spawn window.
function proofMaxAge(st) {
  const { policy } = policies();
  return st.proofBasis === 'launch' ? policy.adviceRouteMaxAgeMs : policy.routeProofMaxAgeMs;
}

// The re-checks the task demands. Runs on every chosen row and every override,
// regardless of what the file claims.
function checkRoute({ index, request, row, role, tier, riskClass, lineage, chosen, activeSeats, now, ownerContext, eligibleRoutes = [], policyRoot = ASSIGN_ROOT }) {
  const warnings = require('../../.ai/bin/lib/seat-slots.cjs').identityWarnings([...request.activeSeats, ...activeSeats]);
  if (warnings.length) throw Object.assign(Error('live-seat-client-unknown'), { code: 'live-seat-client-unknown', warnings, fix: warnings[0].fix });
  const { policy } = policies();
  const route = index.get(`${row.client}\u0000${row.model}`);
  if (!route || route.modelId === null) S.fail('route-unknown');
  if (row.modelId !== route.modelId || row.maker !== route.maker
      || row.transport !== route.transport || row.family !== route.family) S.fail('route-identity-conflict');
  if (row.effort !== null && row.effort !== undefined && !route.efforts.has(row.effort)) S.fail('route-effort-conflict');
  // The closed set of reviewing roles in BOTH spellings: the kit role reviewer
  // arrives here as the assign role pre-reviewer, so both must be listed or the
  // check is a dead branch. The maker comes from the
  // catalog entry, never from the model name, and folds to one case on both
  // sides: a loadable layer that spells the excluded maker differently is
  // still refused.
  if (['certifier','reviewer','pre-reviewer'].includes(role)
      && policy.reviewExcludedMakers.some(m => String(m).toLowerCase() === String(route.maker || '').toLowerCase())) S.fail('add60-route-forbidden');
  // The spending guard is a hard constraint, re-derived here for the chosen and
  // the override row alike: an excluded row may never launch through the
  // override path. Same semantics as the assign layer's exclusion,
  // including the risk class: the bridge uses the highest DERIVED risk of the
  // task, never the operator's declared spelling, so it can never be stricter
  // or looser than the layer that made the decision.
  if (policy.topModel.modelIds.some(m => m === row.model || m === route.modelId)
      && (policy.topModel.forbiddenKinds.includes(request.task.kind)
        || Number(String(tier).slice(1)) < policy.topModel.minTier
        || !(riskClass === 'A' && io.count(request.task.failedRounds) && request.task.failedRounds >= policy.topModel.minFailedRounds
          || request.task.superImportant === true || request.task.kind === 'design'))) S.fail('top-model-policy');
  // The owner rules hold for the chosen and the override row alike, read from
  // the same data file as the assign layer; the identity comes from the catalog
  // entry, the effort from the row.
  let ownerRules;
  try { ownerRules = loadOwnerRules(ASSIGN_ROOT); } catch { S.fail('owner-rules-invalid'); }
  const ownerReasons = ownerRuleReasons(ownerRules, { model: row.model, modelId: route.modelId, maker: route.maker, effort: row.effort ?? null });
  if (ownerReasons.includes('owner-model-excluded')) S.fail('owner-model-excluded');
  if (ownerReasons.includes('owner-effort-range')) S.fail('owner-effort-range');
  let ind;
  try { ind = independenceOf({ lineage }); }
  catch { S.fail('independence-violation'); }
  if (excludesId(ind, { model: row.model, modelId: route.modelId, maker: route.maker, client: row.client, transport: route.transport, family: route.family })) S.fail('independence-violation');
  const taskFacts = { ...ownerContext?.taskFacts, ...request.taskContext, riskClass };
  const tuple = { ...row, ...route, model: row.model, client: row.client, effort: row.effort ?? null };
  const ownerPool = ownerFilter.filterRoutes([tuple], { ownerRules, role, mode: 'assign', tier, requireOwnerRules: true,
    ownerContext: { ...ownerContext, taskFacts, now, activeSeats: [...request.activeSeats, ...activeSeats, ...chosen] },
    alternativeRoutes: eligibleRoutes, independence: { lineage } });
  if (!ownerPool.allowed.length) S.fail(ownerPool.reason === 'independence' ? 'independence-violation' : ownerPool.reason);
  const routing = require('../assign/task-routing.cjs');
  const reasons = routing.reasons(routing.load(policyRoot), tuple, { role, minutes: taskFacts.minutes, dimensions: taskFacts.dimensions || [] });
  if (reasons.length) S.fail(reasons[0]);
  if (isMiMo(row) && (request.activeSeats.some(isMiMo) || activeSeats.some(isMiMo) || chosen.some(isMiMo))) S.fail('mimo-busy');
  if (chosen.some(c => sameId(c.transport, row.transport))) S.fail('duplicate-transport');
  if (chosen.some(c => sameId(c.modelId, row.modelId) || sameId(c.family, row.family))) S.fail('same-model-family');
  const st = (request.routeStates || []).find(s => s.client === row.client && s.model === row.model);
  if (!st) S.fail('route-state-missing');
  const at = Date.parse(st.at);
  if (typeof st.at !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d[:]\d\d[:]\d\d\.\d{3}Z$/.test(st.at)
      || !Number.isFinite(at) || at > now || now - at > proofMaxAge(st)) S.fail('route-proof-stale');
  if (st.available !== true) S.fail('route-unavailable');
  if (st.servedModel !== row.model || !/^[a-f0-9]{64}$/.test(st.proofSha256 || '')) S.fail('served-model-unproven');
  // The remaining balance is no condition (an owner rule of the assignment layer; the remaining limit of a
  // subscription is treated the same): an absent balance never refuses, as in the selection; a declared balance of zero or
  // less is a known lack of money and refuses, as the selection's route-no-balance does. A measured refusal for money has
  // already made the route unavailable above.
  if (typeof st.balanceUsd === 'number' && (!Number.isFinite(st.balanceUsd) || st.balanceUsd <= 0)) S.fail('route-no-balance');
}

// A stale assignment is refused: the tier and the policy hash recorded in the
// file must match a fresh recomputation, and the whole file must reproduce.
function verifyDecision(file, decision) {
  const { canonicalPolicy } = policies();
  if (!io.object(file) || file.schema !== 'assignment/1') S.fail('assignment-schema');
  io.publicValue(file);
  if (file.status !== 'ASSIGNED') S.fail(`assign-blocked:${/^[a-z0-9-]{1,60}$/.test(file.reason || '') ? file.reason : 'reason-unknown'}`);
  if (file.role !== decision.role) S.fail('assignment-stale');
  if (!io.object(file.classification) || file.classification.policyHash !== io.hash(canonicalPolicy.taskPolicy)) S.fail('policy-stale');
  if (file.tier !== decision.tier) S.fail('assignment-stale');
  if (io.canonical(file) !== io.canonical(decision)) S.fail('assignment-not-reproducible');
}

// Draft contract grammar for the assignment modes: the route names the local
// executable; client/model/transport/effort are optional constraints. Everything
// else is checked by the strict contract validator on a completed probe.
function validateDraft(draft) {
  if (!io.object(draft) || !io.object(draft.route)) S.fail('invalid-contract');
  S.keys(draft.route, ['client','model','transport','effort','executable','entry'], ['executable']);
  const r = draft.route;
  if (r.client !== undefined && !seatsApi.CLIENTS.includes(r.client)) S.fail('explicit-route-required');
  if (r.model !== undefined && (typeof r.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(r.model))) S.fail('explicit-route-required');
  if (r.transport !== undefined) S.id(r.transport);
  if (r.effort !== undefined && !/^[a-z][a-z0-9-]{0,24}$/.test(r.effort)) S.fail('invalid-effort');
  // The probe completes the route so the landed validator checks every other
  // field; the filled contract is validated again in full before launch.
  const canonical = seatsApi.validateDraftContract({ ...draft, route: { client:'codex', model:'probe-model', transport:'probe-transport', executable:r.executable, ...(r.entry !== undefined ? { entry:r.entry } : {}) } });
  return { ...draft, id:canonical.id, worktree:canonical.worktree, report:canonical.report };
}

// Fill a draft with the explicit route row; a present constraint that the row
// violates is a refusal, never a silent deviation. A declared family that
// names a layer route's family must name THIS route's family: a label
// borrowed from another model would move the kit's family-based checks off
// the route that actually runs. A free-form family label that
// names no layer family stays the kit's own grammar.
function fillContract(draft, row, layerFamilies, riskClass) {
  const r = draft.route;
  // The contract carries the DERIVED risk class, never the operator's spelling
  // (PROTO-DEC-0186 item 3 reads it): a draft that names another class refuses.
  if (draft.riskClass !== undefined && draft.riskClass !== riskClass) S.fail('invalid-contract');
  if (r.client !== undefined && r.client !== row.client) S.fail('route-client-conflict');
  if (r.model !== undefined && r.model !== row.model) S.fail('route-model-conflict');
  if (r.transport !== undefined && r.transport !== row.transport) S.fail('route-transport-conflict');
  if (r.effort !== undefined && r.effort !== row.effort) S.fail('route-effort-conflict');
if (layerFamilies.has(draft.family) && draft.family !== row.family) S.fail('route-family-conflict');
  return seatsApi.validateContract({ ...draft, ...(riskClass ? { riskClass } : {}), route: { client: row.client, model: row.model, transport: row.transport,
    ...(row.effort ? { effort: row.effort } : {}), executable: r.executable, ...(r.entry !== undefined ? { entry: r.entry } : {}) } });
}

// Pair rows come from the ordered qualified candidates with the same pairwise
// rules the assign layer uses; one greedy pass, no hidden second ranking.
function choosePairRows(decision, drafts) {
  const rows = [];
  for (const draft of drafts) {
    const row = decision.candidates.find(cand => !rows.includes(cand)
      && (draft.route.client === undefined || cand.client === draft.route.client)
      && (draft.route.model === undefined || cand.model === draft.route.model)
      && (draft.route.transport === undefined || cand.transport === draft.route.transport)
      && (draft.route.effort === undefined || cand.effort === draft.route.effort)
      && rows.every(x => !sameId(x.transport, cand.transport) && !sameId(x.modelId, cand.modelId) && !sameId(x.family, cand.family))
      && !(isMiMo(cand) && rows.some(isMiMo)));
    if (!row) S.fail('no-independent-qualified-seats');
    rows.push(row);
  }
  return rows;
}

// The whole ancestor chain is walked BEFORE anything is created: a link
// anywhere on the way out of the real tree refuses with no side effect.
// The created root is guarded again immediately after, so a
// swap between the two checks still cannot reach the write. The disposable
// `.ai/runtime` decision comes FIRST, from the resolved path string alone,
// so a refused root never creates itself or any parent.
function ensureFeedbackRoot(root) {
  const abs = path.resolve(root);
  feedback.refuseDisposableRoot(abs);
  io.guard(path.parse(abs).root, abs, true);
  fs.mkdirSync(abs, { recursive: true });
  return io.guard(abs, abs, true).real;
}

// The deterministic launch refusals of the executing seats, re-run here
// read-only BEFORE the feedback root exists: a stale candidate, a used seat
// id, an occupied worktree or a report that already exists in the worktree
// (or in the commit a fresh worktree will check out) refuses while the tree
// still holds no new directory and no recorded event.
// runSeat keeps its own checks under the lock as the authority for races.
function preflightSeat(ctx, c) {
  seatsApi.validateContract(c);
  seatsApi.requireCommit(ctx, c);
  if (ctx.git(['rev-parse','--verify',`refs/heads/${c.branch}^{commit}`]) !== c.sha) S.fail('stale-candidate');
  const wt = ctx.guard(ctx.workspace, c.worktree);
  if (wt === ctx.repo) S.fail('author-checkout-forbidden');
  seatsApi.checkWorktree(ctx, c, wt);
  const s = ctx.load();
  if (s.seats[c.id]) S.fail('seat-id-already-used');
  if (fs.existsSync(wt)) { if (fs.existsSync(ctx.guard(wt, c.report))) S.fail('report-already-exists'); }
  else if (seatsApi.reportInCommit(ctx,c)) S.fail('report-already-exists');
  if (Object.values(s.seats).some(x => sameFileOrNested(ctx.guard(ctx.workspace, S.seatKey(x.worktree, true)), wt) && !seatsApi.reportStatus(ctx, x).done)) S.fail('seat-already-active');
  // The chained-seat refusals (PROTO-DEC-0252) are deterministic registry reads: they refuse here too, before
  // the feedback root exists; runSeat re-runs them under the stream lock as the authority for races.
  seatsApi.preflightChain(ctx, c);
  seatsApi.preflightRegistry(ctx);
  seatsApi.preflightNative(c);
  // The client registry of the host (seats.cjs hostRegistry): never the seat worktree, never the candidate commit.
  seatsApi.invocation(c, path.join(wt, '.ai/runtime/opkit-preflight.md'), wt, { registry: seatsApi.hostRegistry(ctx), repo: ctx.repo });
}

// A second writer holds the exclusive lock for milliseconds; the append is
// retried so a line is never lost to a busy refusal. Idempotence is by
// eventId, so a retry after a partial failure writes nothing twice.
function appendWithRetry(fn, attempts = 6, waitMs = 200) {
  for (let i = 0; ; i++) {
    try { return fn(); }
    catch (e) {
      if (e.code !== 'feedback-busy' || i + 1 >= attempts) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs * (i + 1));
    }
  }
}

function recordAssignmentSeats(root, decision, rows, machine, ids) {
  appendWithRetry(() => feedback.recordAssignment(root, { ...decision, assignments: rows }, machine, ids));
}

// The deviation record, written at launch time: what was recommended, what
// will actually run, and the operator reason. Metrics stay null until the seat
// ends; a crash between the two leaves the deviation itself on record.
function recordDeviation(root, seatAssignmentId, tier, role, machine, recommended, actual, reason) {
  appendWithRetry(() => feedback.append(root, { schema:'assign-feedback/1', eventId:`deviation-${seatAssignmentId}`,
    assignmentId: seatAssignmentId, machine, tier, role, event:'outcome',
    assigned:{ client:recommended.client, model:recommended.model, effort:recommended.effort },
    actual:{ client:actual.client, model:actual.model, effort:actual.effort },
    rounds:null, verdicts:[], wallSeconds:null, tokens:null, costUsd:null, handOverride:true, reason }));
}

function recordSeatOutcome(ctx, seatRecord, result, meta) {
  const start = Date.parse(seatRecord.startedAt), end = Date.parse(seatRecord.endedAt);
  const wallSeconds = Number.isFinite(start) && Number.isFinite(end) && end >= start ? (end - start) / 1000 : null;
  // The failure reason of a FAILED seat belongs in the ledger record too,
  // bounded and through the shared free-text decision: it must not live only
  // in the seat registry. A reason that somehow fails the
  // decision degrades to no key, never to a lost outcome.
  const failed = !result.done || !result.verdict;
  let failureReason = null;
  if (failed && typeof result.reason === 'string' && result.reason.length <= 60 && !/[\u0000-\u001f\u007f]/.test(result.reason)) {
    try { failureReason = io.operatorText(result.reason); } catch { failureReason = null; }
  }
  appendWithRetry(() => feedback.recordOutcome(meta.feedbackRoot, meta.assignmentId, meta.machine, {
    actual: meta.actual, rounds: result.verdict ? 1 : null, verdicts: result.verdict ? [result.verdict] : [],
    wallSeconds, tokens: null, costUsd: null, handOverride: Boolean(meta.handOverride),
    ...(failureReason ? { failureReason } : {}), ...(meta.reason ? { reason: meta.reason } : {}) }));
}

function assignmentLines(decision, rows, metas) {
  const lines = [];
  for (const [i, row] of rows.entries()) {
    lines.push(`ASSIGNMENT seat=${metas[i].seat} assignmentId=${metas[i].assignmentId} tier=${decision.tier} role=${decision.role}`
      + ` client=${row.client} model=${row.model} effort=${row.effort === null || row.effort === undefined ? 'unknown' : row.effort}`
      + ` transport=${row.transport} family=${row.family} class=${row.class === null || row.class === undefined ? 'unknown' : row.class}`
      + ` cost=${row.estimatedCost === null || row.estimatedCost === undefined ? 'unknown' : row.estimatedCost}`
      + ` quota=${row.quota && row.quota.status ? row.quota.status : 'unverified'}`);
  }
  for (const f of decision.classification.decidedBy) lines.push(`ASSIGN-REASON feature=${f.feature} tier=T${f.tier} reason=${f.reason} value=${JSON.stringify(f.value)}`);
  for (const meta of metas) if (meta.deviation) lines.push(`DEVIATION seat=${meta.seat} recommended=${meta.deviation.recommended.client}/${meta.deviation.recommended.model} actual=${meta.deviation.actual.client}/${meta.deviation.actual.model} reason=${meta.reason}`);
  return lines;
}

// One prepare path for --auto and --assignment: the decision is always
// recomputed in-process now (never taken from the file), the file only has to
// reproduce it. Returns the filled contracts, the feedback metadata and the
// lines to print before launching.
function prepareLaunch(ctx, opts) {
  for (const field of ['requestFile','assignmentFile','catalogRoot','feedbackRoot']) S.inputText(opts[field]);
  // Operator-supplied free text is decided AND validated BEFORE anything is
  // created or launched: an invisible, bidi or non-NFC deviation reason can
  // never reach a record, the feedback root or the client, so no half-written
  // feedback can exist. The closed reason grammar
  // - non-blank, at most 300 characters, no control characters - and the
  // private-shape check run at the same place, before the request is even
  // read, so a refused reason leaves no new directory and no new file behind
  // UTF-8 encoding replaces lone surrogates; refuse that loss before the
  // established operatorText guard receives the original reason.
  if (typeof opts.reason === 'string' && Buffer.from(opts.reason, 'utf8').toString('utf8') !== opts.reason) S.inputText(opts.reason);
  const reasonText = opts.reason === undefined || opts.reason === null ? null : io.operatorText(opts.reason);
  if (reasonText !== null && (!reasonText.trim() || reasonText.length > 300 || /[\u0000-\u001f\u007f]/.test(reasonText))) S.fail('deviation-reason-required');
  if (reasonText !== null) io.publicValue(reasonText);
  const request = readOperatorJson(opts.requestFile);
  const catalog = loadLayer(opts.catalogRoot);
  const nowIso = new Date().toISOString();
  const decision = assign(request, { catalog, now: nowIso, repoRoot: ASSIGN_ROOT, mode: 'assign', ownerContext: ctx.ownerContext });
  const derivedRisk = decision.classification.riskClass;
  if (opts.assignmentFile) verifyDecision(readOperatorJson(opts.assignmentFile), decision);
  if (decision.status !== 'ASSIGNED') S.fail(`assign-blocked:${/^[a-z0-9-]{1,60}$/.test(decision.reason || '') ? decision.reason : 'reason-unknown'}`);
  // Keep the canonical result: metadata, hashes and contracts must consume
  // the same key, including the ask-owner diagnostic path.
  const drafts = opts.drafts.map(validateDraft);
  const role = ASSIGN_ROLES[drafts[0].role];
  if (!role || drafts.some(d => ASSIGN_ROLES[d.role] !== role)) S.fail('role-unsupported');
  if (role !== request.role) S.fail('role-mismatch');
  if (opts.pair && (role !== 'certifier' || request.seats !== 2)) S.fail('pair-request-invalid');
  const index = layerIndex(catalog);
  const activeSeats = kitActiveSeats(ctx);
  const lineage = seatLineage(request, drafts, role);
  const chosen = [];
  let rows;
  if (opts.pair) rows = choosePairRows(decision, drafts);
  else {
    rows = [decision.assignments[0]];
    if (!rows[0]) S.fail('assign-blocked:no-recommendation');
  }
  // PROTO-DEC-0182 item 1: an executing seat
  // runs only on an EXPLICIT route named by the operator's tool - both client
  // AND model on the command line or in the seat draft - or on a row named by
  // the validated assignment file. A recommendation alone never starts a
  // client: the recommended rows are printed and the dispatch stops with
  // ask-owner before anything is created or launched.
  // A dry run executes nothing, so it stays the advisory print of the
  // recommendation and asks nothing.
  if (!opts.dryRun) {
    const namedByDraft = d => d.route.client !== undefined && d.route.model !== undefined;
    const authoritative = Boolean(opts.assignmentFile)
      || (!opts.pair && opts.override && opts.override.client && opts.override.model)
      || drafts.every(namedByDraft);
    if (!authoritative) {
      const e = new Error('ask-owner-explicit-route');
      e.code = 'ask-owner-explicit-route';
      e.lines = assignmentLines(decision, rows, rows.map((row, i) => ({ seat: drafts[i].id,
        assignmentId: `${decision.assignmentId}-${i}-${io.hash(drafts[i].id).slice(0, 10)}` })));
      throw e;
    }
    // The hard checks of a real dispatch run against the REAL selection layer,
    // the repository's own catalog: a caller-supplied catalog root can plant
    // any entry (makers, classes, prices), so it can never validate an
    // executing launch - not even for an explicitly named route, and an
    // assignment file does not change that. The
    // repository's offline test suite declares its fixture layer through
    // OPAUTO_TEST_FIXTURES=1; a dry run keeps any root because it is advisory.
    const realLayer = opts.catalogRoot === undefined || path.resolve(opts.catalogRoot) === ASSIGN_ROOT;
    if (!realLayer && process.env.OPAUTO_TEST_FIXTURES !== '1') S.fail('real-layer-required');
  }
  for (const row of rows) { checkRoute({ index, request, row, role, tier: decision.tier, riskClass: derivedRisk, lineage, chosen, activeSeats, now: Date.parse(nowIso), ownerContext: ctx.ownerContext, eligibleRoutes: decision.candidates }); chosen.push(row); }
  const machine = machineId();
  // The deviation is resolved BEFORE anything is created: the wanted row, its
  // hard re-checks and the reason an actual deviation requires are all
  // decided while the tree still holds no new directory and no new file, so a
  // refused override is a refusal with no side effect either.
  let finalRows = rows;
  let deviation = null;
  if (!opts.pair && (opts.override && (opts.override.client || opts.override.model))) {
    const recommended = rows[0];
    const wanted = { client: opts.override.client || recommended.client, model: opts.override.model || recommended.model };
    if (wanted.client !== recommended.client || wanted.model !== recommended.model) {
      const pool = [...decision.candidates, ...decision.excluded];
      const actual = pool.find(r => r.client === wanted.client && r.model === wanted.model);
      if (!actual) S.fail('override-route-unknown');
      checkRoute({ index, request, row: actual, role, tier: decision.tier, riskClass: derivedRisk, lineage, chosen: [], activeSeats, now: Date.parse(nowIso), ownerContext: ctx.ownerContext, eligibleRoutes: decision.candidates });
      if (!reasonText) S.fail('deviation-reason-required');
      finalRows = [actual];
      deviation = { recommended, actual };
    }
  }
  // Quota: with a reservation context the preflight must allow every seat
  // that will actually launch, and the budget is SHARED across all of them:
  // each allowed preflight commits its reservation into the same context, so
  // the next seat sees the spent budget and a refusing seat fails the whole
  // launch before anything is created. Without a context the quota
  // stays unverified and the explicit operator launch proceeds
  // (an explicit route, never a model choice).
  const quota = request.reservationContext !== undefined ? quotaContext(request.reservationContext) : null;
  if (quota) for (const row of finalRows) if (quotaPreview(quota, row, request.tokens, Date.parse(nowIso), true).status !== 'allow') S.fail('quota-refused');
  const layerFamilies = new Set([...index.values()].map(v => v.family));
  let filled = drafts.map((d, i) => fillContract(d, finalRows[i], layerFamilies, derivedRisk));
  // PROTO-DEC-0252: the blind/chained decision is fixed HERE, at contract build time (F6 of the design): a
  // certifier seat is blind iff no finished qualifying earlier report of its candidate exists now; a chained
  // contract names ALL of them. A seat built blind stays blind even when a parallel seat finishes first.
  if (role === 'certifier') filled = filled.map(c => seatsApi.chainEnrichment(ctx, c));
  if (opts.pair) seatsApi.validatePair({ ...opts.pairContract, seats: filled });
  // The deterministic launch refusals of the seats
  // that will run are decided here as well, read-only, BEFORE the feedback
  // root exists - a stale candidate, a used seat or pair id, an occupied
  // worktree, a report that already exists. After this point a refusal is a
  // genuine concurrent or environmental failure, never an input the command
  // could have known in advance. A dry run is advisory and changes nothing,
  // so it keeps printing the plan and leaves the refusal to runSeat.
  if (!opts.dryRun) {
    for (const c of filled) preflightSeat(ctx, c);
    if (opts.pair && ctx.load().pairs[opts.pairContract.id]) S.fail('pair-id-already-used');
    if (fs.existsSync(ctx.lockRoot) && fs.existsSync(ctx.guard(ctx.lockRoot, 'operator.lock'))) S.fail('operator-busy');
  }
  // Every refusal above leaves the tree untouched: the feedback root is the
  // FIRST thing this path creates. A dry run creates
  // nothing: no feedback directory is made and no event is written.
  const feedbackRoot = path.resolve(opts.feedbackRoot || path.join(ctx.stateRoot, 'assign-feedback'));
  // Feedback publication must never create or modify any prospective seat
  // worktree (nor its parent). Use the shared real-path comparison: it handles
  // missing tails, aliases and Windows case folding, and fails closed when
  // the relationship cannot be established. Both seats and dry runs agree.
  if (filled.some(c => sameFileOrNested(feedbackRoot, ctx.guard(ctx.workspace, c.worktree)))) S.fail('feedback-worktree-overlap');
  if (!opts.dryRun) {
    feedback.refuseDisposableRoot(feedbackRoot);
    io.guard(path.parse(feedbackRoot).root, feedbackRoot, true);
    if (fs.existsSync(path.join(feedbackRoot, 'feedback.lock'))) S.fail('feedback-busy');
  }
  const metas = [];
  for (const [i, row] of rows.entries()) {
    // Per-seat identity: two different seats launched from one attempt record
    // two assignment events. The contract id makes the identity of
    // the recorded assignment the SEAT's; the hash keeps it deterministic.
    const assignmentId = `${decision.assignmentId}-${i}-${io.hash(drafts[i].id).slice(0, 10)}`;
    const meta = { seat: drafts[i].id, assignmentId, feedbackRoot, machine,
      actual: { client: row.client, model: row.model, effort: row.effort === null || row.effort === undefined ? 'none' : row.effort },
      handOverride: false, reason: null, deviation: null };
    metas.push(meta);
  }
  if (deviation) {
    metas[0].actual = { client: deviation.actual.client, model: deviation.actual.model, effort: deviation.actual.effort === null || deviation.actual.effort === undefined ? 'none' : deviation.actual.effort };
    metas[0].handOverride = true;
    metas[0].reason = reasonText.trim();
    metas[0].deviation = deviation;
  }
  // The recommendation is what the log records as assigned; a deviated seat
  // keeps the recommended row in its assignment event and the override in the
  // deviation and outcome events.
  const recordedRows = (!opts.pair && metas[0].deviation) ? rows : finalRows;
  const dimMeta = decision.classification && decision.classification.dimension !== undefined
    ? { dimension: decision.classification.dimension, dimensionSource: decision.classification.dimensionSource }
    : undefined;
  // The caps of the rows that will really launch, so the dispatch can re-check them
  // against the FRESH active seats (a seat that started in the meantime takes one unit
  // of the client pool and one of the route pool).
  const capRows = finalRows.map(r => ({ client: r.client, model: r.model,
    clientCap: r.clientCap === undefined ? null : r.clientCap, routeCap: r.routeCap === undefined ? null : r.routeCap, groups: r.groups || [],
    capProvider: r.capProvider || null, capExcludedProviders: r.capExcludedProviders || [] }));
  const events = feedback.assignmentEvents({...decision, assignments:recordedRows}, machine, metas.map(m => m.assignmentId));
  if (!opts.pair && metas[0].deviation) events.push(feedback.deviationEvent(metas[0].assignmentId, decision.tier, decision.role, machine, metas[0].deviation.recommended, metas[0].deviation.actual, metas[0].reason, dimMeta));
  if (!opts.dryRun) feedback.preflightBatch(feedbackRoot, events);
  return { contracts: filled, metas, decision, lines: assignmentLines(decision, rows, metas), events, feedbackRoot, dryRun:opts.dryRun, pair:opts.pair ? opts.pairContract.id : null, capRows };
}

async function executePrepared(ctx, prepared, launch) {
  if (prepared.dryRun) return launch(ctx);
  return S.acquireAll(ctx, {contracts:prepared.contracts,pair:prepared.pair}, async locked => {
    for (const c of prepared.contracts) preflightSeat(locked,c);
    if (prepared.pair && locked.load().pairs[prepared.pair]) S.fail('pair-id-already-used');
    // The caps are re-checked against the FRESH active seats and the chosen set right
    // before the dispatch: the prepare step ran earlier, and a seat that started in the
    // meantime takes one unit of the client pool and one of the route pool.
    const fresh = kitActiveSeats(locked);
    const chosen = [];
    for (const row of prepared.capRows || []) {
      if (poolReached(row, [...fresh, ...chosen])) S.fail('seat-cap-reached');
      chosen.push({ client: row.client, model: row.model });
    }
    feedback.preflightBatch(prepared.feedbackRoot, prepared.events);
    // One atomic publication includes all assignments AND any deviation.
    ensureFeedbackRoot(prepared.feedbackRoot);
    appendWithRetry(() => feedback.appendBatch(prepared.feedbackRoot, prepared.events));
    return launch(locked);
  });
}

// A class number is a whole token: it is never followed by a letter or a
// decimal tail, so "defect class 1.5" and "defect class 3x" are garbage, not
// classes 1 and 3. Both boundaries are Unicode-aware: a letter of
// any script, a digit, an underscore or a combining mark on either side of the
// token means no token at all, exactly like the round-token grammar (its left
// boundary).
const DEFECT_RE = () => /(?:^|[^a-z0-9\p{L}\p{Nd}\p{M}_])defect class(?:es)?\s*:?\s*([0-9]{1,2}(?![0-9a-z\p{L}\p{Nd}\p{M}_])(?!\.\p{Nd})(?:\s*[,;]\s*[0-9]{1,2}(?![0-9a-z\p{L}\p{Nd}\p{M}_])(?!\.\p{Nd}))*)/giu;

// Round identity for failedRounds: a FAIL verdict counts the ROUND it belongs
// to, not the file that carries it, so two certifier reports of one round are
// one failed round. The token grammar is closed (round/rnd/r plus
// one or two bounded digits, so "round 123" is never round 12) and a fenced or
// quoted line is not the document's own statement. A filename token and a
// content token that disagree leave the round unknown, so the file keeps its
// own identity; no token at all is the file's own identity too (fail-safe).
// A round number is a whole bounded token: it is never followed by a letter,
// another digit or a decimal tail, so "round 1x" and "round 1.5" are not round
// 1. Every round token of one text is read, not only the first per
// line: a line that carries two tokens names its round twice, so a body whose
// tokens disagree is a conflict, never a silent first-token win.
function roundTokensOf(text) {
  const out = [];
  // The LEFT boundary is Unicode-aware exactly like the right one: a letter of
  // any script, a digit of any script, an underscore or a combining mark
  // before the token means no token, so "\u044fr1", "_r1" and "2r1" are never
  // a round. The right boundary stays closed: a garbage tail
  // after the number is not a number either.
  const re = /(?:^|[^a-z0-9\p{L}\p{Nd}\p{M}_])(?:round|rnd|r)[ \t-]*([0-9]{1,2})(?![0-9a-z\p{L}\p{Nd}\p{M}_])(?!\.\p{Nd})/giu;
  let m;
  while ((m = re.exec(text))) out.push(Number(m[1]));
  return out;
}
function roundTokenOf(text) {
  const all = roundTokensOf(text);
  return all.length ? all[0] : null;
}
// Two round tokens that disagree inside one body are disagreeing sources of
// the same report: the body's round stays unknown and the file keeps its own
// identity; the first token never silently wins. A conflict is
// reported separately from "no token at all", so the caller can tell an
// unknown body from a conflicting one.
function contentRoundToken(content) {
  const seen = new Set();
  for (const line of maskMarkdown(content).lines) {
    if (line.masked || line.partial) continue;
    for (const t of roundTokensOf(line.text)) seen.add(t);
  }
  return { round: seen.size === 1 ? [...seen][0] : null, conflict: seen.size > 1 };
}
function roundIdentity(name, content) {
  // The filename is a source like the body: EVERY round token it carries is
  // read, and tokens that disagree inside the filename itself leave the
  // report's round unknown, so the file keeps its own identity and two
  // `round1-round2-*` files never collapse into one failed round.
  const body = contentRoundToken(content);
  const fileTokens = roundTokensOf(name);
  const fileSeen = new Set(fileTokens);
  // The agreed filename token and the conflict flag derive from the same
  // computation: a filename that disagrees with itself has no agreed token,
  // so the guard that keeps a conflicting filename unknown sits ON the token
  // the identity would otherwise use, and a test that reaches a conflicting
  // filename always exercises it.
  const fn = fileSeen.size === 1 ? [...fileSeen][0] : null;
  const fileConflict = fn === null && fileTokens.length > 1;
  // A body with conflicting round tokens stays UNKNOWN: the filename token is
  // another source of the same report, never an override of a conflict
  // A conflicting filename identity stays UNKNOWN too: the body
  // round is another source of the same report, never a rescue of a
  // self-conflicting filename, so `round1-round2-*` with a body naming one of
  // them still keeps the file identity.
  if (body.conflict || fileConflict) return `file:${name}`;
  if (fn !== null && body.round !== null && fn !== body.round) return `file:${name}`;
  const r = fn !== null ? fn : body.round;
  return r === null ? `file:${name}` : `round:${r}`;
}

// A report belongs to the package only under the repository's own naming
// convention: the date, then the package id as one whole segment. A loose
// substring match pulls sibling packages' reports into the history.
// A sibling package's report belongs to that package alone.
function packageReportRe(id) {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${escaped}(?:[-.][^/]*)?$`);
}

// When the operator gives no --route-states file, project route availability
// from docs/ops/route-state.json through its strict reader.
// Advisory selection uses the same fresh declarations and measured state as
// the route gate, but accepts measured evidence for three hours independently
// of the live probe expiry. Balance, price and proof digest stay unknown.
// A latest failed probe sets available false (route-unavailable). A
// missing record is an empty projection (the pre-fix behaviour); an unreadable
// or refused record is a loud refusal, never a silent empty list.
function projectRouteStates(ctx, nowIso, counts = {}, execution = false, adviceUnknown = new Set()) {
  if (typeof counts === 'boolean') { execution = counts; counts = {}; }
  Object.assign(counts, { stale: 0, unknown: 0 });
  const recordFile = path.join(ctx.repo, 'docs', 'ops', 'route-state.json');
  const schemaFile = path.join(ctx.repo, 'docs', 'ops', 'route-state.schema.json');
  // An installed project ships no route record: its advice reads the routes of the host registry (ctx.hostClients) through
  // their loader, and the evidence rules below stay the same. A start still finds no route there.
  const hosted = !execution && Boolean(ctx.hostClients) && !fs.existsSync(recordFile);
  if (!hosted && !fs.existsSync(recordFile)) return [];
  if (!fs.existsSync(schemaFile)) S.fail('route-state-unreadable');
  let record;
  try {
    record = hosted ? adapter.hostRecord(ctx.repo, ctx.hostClients) : require('../assign/launch-route-proof.cjs').recordFor(ctx.repo, execution);
  } catch (e) {
    S.fail('route-state-unreadable');
  }
  // Only this advice view extends evidence usability; the stored probe and the
  // live route gate keep their own expiry. Required declarations use nowIso.
  const adviceRecord = { ...record, routes: record.routes.map(route => {
    const probe = route.fields.probe;
    if (probe?.tag !== 'measured') return route;
    const at = Math.min(Date.parse(probe.measuredAt), Date.parse(probe.value.at));
    if (!Number.isFinite(at)) return route;
    return { ...route, fields: { ...route.fields, probe: { ...probe,
      expiresAt: new Date(at + policies().policy.adviceRouteMaxAgeMs + 1).toISOString() } } };
  }) };
  // Real seats are primary evidence. The advice view can observe an author
  // answer inside the live window even when the work did not finish. The
  // spawn-time view and the longer advisory proof require finished work.
  const launches = Array.isArray(ctx.launches) ? ctx.launches : [];
  // Both views read an absent or expired economic declaration (balance, limit, plan) as a mark of the route, never as
  // unknown: the spawn of the assign mode has the softness of the selection. A measured refusal for money still fails the
  // route, and every other required declaration (price) stays fresh before a spawn.
  // Scope the purpose to launch evidence so the projection keeps its probe expiry.
  const routeState = execution ? routeStateReader : {
    stateAt(view, at, opts) {
      return routeStateReader.stateAt(view, at, { ...opts, launchEvidence: { purpose: 'advice', allowAnsweredWorkEnd: true } });
    },
  };
  const proofs = execution ? [] : require('../assign/launch-route-proof.cjs').project(record, launches, nowIso, { economicAdvisory: true });
  const state = routeState.stateAt(adviceRecord, nowIso, { launches, economicAdvisory: true, requireSuccess: true });
  return state.routes.map((row, i) => {
    const route = record.routes[i];
    const probe = route.fields.probe;
    const real = proofs[i];
    const blockedByProbe = real?.usable && probe?.tag === 'measured' && probe.value.ok === false
      && Date.parse(probe.measuredAt) >= Date.parse(real.evidence.at) && Date.parse(probe.measuredAt) <= Date.parse(nowIso);
    if (blockedByProbe) real.usable = false;
    // The record of an installed project names routes only: there a route is proved by a finished seat of real work and by nothing
    // else. A probe shows that the route answers, and a seat that answered without finishing shows no finished work, so neither
    // makes the route available; a probe that failed still refuses it. The caller's set ctx.probeOnly names the routes that hold
    // an answered probe and no finished seat, so the advice can say which of the two a route has.
    const seat = real?.usable ? real.evidence : !hosted && row.evidence?.source === 'launch' ? row.evidence : null;
    const probed = probe?.tag === 'measured' ? probe.value : null;
    const value = seat ? { at: seat.at, ok: seat.ok, served: seat.servedModel, servedSource: seat.servedModel ? seat.basis : 'none' }
      : hosted && probed?.ok === true ? null : probed;
    if (hosted && !seat && probed?.ok === true) ctx.probeOnly?.add(`${route.client}:${route.model}`);
    const age = value ? Date.parse(nowIso) - Date.parse(value.at) : NaN;
    // The live reader permits unproven author probes; assignment advice keeps
    // its own served-model requirement even when that broader state is ok.
    const proven = typeof value?.served === 'string' && value.served.length > 0
      && typeof value.servedSource === 'string' && value.servedSource !== 'none';
    const proofBasis = seat ? 'launch' : 'probe';
    const maxAge = execution ? proofMaxAge({ proofBasis }) : real?.usable ? require('../assign/launch-route-proof.cjs').MAX_AGE_MS : policies().policy.adviceRouteMaxAgeMs;
    const effective = Boolean((row.state === 'ok' || real?.usable) && Number.isFinite(age) && age >= 0 && age <= maxAge && proven);
    if (real?.usable && ctx.proofs) ctx.proofs.set(`${route.client}:${route.model}`, { record: seat.proofRecord, at: seat.at, wrapperLaunchId: seat.wrapperLaunchId });
    const stale = !effective && (row.state === 'stale' || Object.values(row.fields || {}).some(f => f.expired === true)
      || (row.state === 'ok' && proven));
    if (stale) counts.stale++;
    else if (row.state === 'unknown' || !proven) counts.unknown++;
    if (execution) {
      const age = Date.parse(nowIso) - Date.parse(value?.at);
      const declared = route.requiredDeclared.filter(k => !routeState.ECONOMIC_DECLARED.includes(k))
        .every(k => row.fields[k]?.value !== null && row.fields[k]?.value !== undefined);
      const available = effective && value.ok === true && age <= proofMaxAge({ proofBasis }) && declared;
      const balance = row.fields.balance?.value;
      // A bare numeric declaration can be a balance; narrative text is not parsed into money.
      const balanceUsd = typeof balance === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(balance) ? Number(balance) : null;
      return { client: route.client, model: route.model, available, probeOk: effective && value.ok === true,
        at: effective ? new Date(Date.parse(value.at)).toISOString() : null, servedModel: effective ? value.served ?? null : null,
        proofSha256: available && value.servedSource && value.servedSource !== 'none' ? io.hash(route) : null,
        balanceUsd, billingKnown: available && (route.billing === 'free' || route.billing === 'subscription'
          ? route.requiredDeclared.length > 0 : balanceUsd !== null && balanceUsd > 0), priceRoute: null, proofBasis };
    }
    // A stale successful proof or a missing proof is unknown for advice. A
    // measured failure stays an exclusion even after its proof has expired, and
    // so does a subscription measured as ended, whatever seat finished before.
    if (!effective && !['failed', 'ended'].includes(row.state) && value?.ok !== false) adviceUnknown.add(`${route.client}:${route.model}`);
    return {
      client: route.client,
      model: route.model,
      available: Boolean(effective && value.ok === true),
      probeOk: Boolean(effective && value.ok === true),
      at: effective && typeof value.at === 'string' ? value.at : null,
      balanceUsd: null,
      servedModel: effective ? value.served ?? null : null,
      proofSha256: null,
      priceRoute: null,
    };
  });
}

// The task descriptor helper: every feature is derived from the repository
// (diff against the base branch, PRE risk classifier) and the reviews folder
// (shared verdict reader, masked Markdown for the defect-class scan). The
// operator judgments the repository cannot know stay null (unknown), never
// invented defaults.
function buildTaskRequest(ctx, opts) {
  const { canonicalPolicy } = policies();
  for (const field of ['out','lineageFile','routeStatesFile','complexityFile','taskSpecFile']) S.inputText(opts[field]);
  S.id(opts.packageId);
  if (opts.kind !== undefined && !KINDS.includes(opts.kind)) S.fail('kind-invalid');
  if (opts.verification !== undefined && !Object.hasOwn(canonicalPolicy.taskPolicy.verification, opts.verification)) S.fail('verification-invalid');
  if (opts.dimension !== undefined) tc.validateDimensionPair(opts.dimension, 'operator-override');
  // A numeric operator flag is a closed whole token: every one of them goes
  // through the ONE shared decimal grammar, so blank or garbage is refused,
  // never silently coerced to a number, and the assign layer's own
  // feature-number-invalid code names the refusal. The value is decided here,
  // before any repository command runs.
  const coupling = opts.coupling === undefined ? null : closedInteger(opts.coupling, 'feature-number-invalid');
  if (opts.role === undefined || !Object.values(ASSIGN_ROLES).includes(opts.role) && opts.role !== 'operator') S.fail('role-invalid');
  let baseName = opts.base;
  if (baseName === undefined) {
    let hasV2 = false;
    try { ctx.git(['rev-parse', '--verify', 'v2.0.0']); hasV2 = true; } catch { hasV2 = false; }
    baseName = hasV2 ? 'v2.0.0' : 'main';
  }
  const base = S.branch(baseName);
  const mergeBase = ctx.git(['merge-base', base, 'HEAD']);
  const spec = opts.taskSpecFile === undefined ? undefined : tc.validateSpec(readOperatorJson(opts.taskSpecFile, 64 * 1024));
  const verdicts = [], defectClasses = new Set();
  const failedRoundIds = new Set();
  let unknowns = 0;
  const reviewsReal = path.join(ctx.repo, 'docs', 'reviews');
  if (fs.existsSync(reviewsReal)) {
    for (const name of fs.readdirSync(reviewsReal).filter(n => n.endsWith('.md') && packageReportRe(opts.packageId).test(n)).sort()) {
      const rel = `docs/reviews/${name}`;
      let content;
      try { content = ctx.read(ctx.repo, rel); } catch { unknowns++; continue; }
      const v = readVerdict(content);
      if (v.token && ['closing', 'both'].includes(v.source)) { verdicts.push(v.token); if (v.token === 'FAIL') failedRoundIds.add(roundIdentity(name, content)); }
      else unknowns++;
      for (const line of maskMarkdown(content).lines) {
        if (line.masked || line.partial) continue;
        const re = DEFECT_RE();
        let m;
        while ((m = re.exec(line.text))) {
          for (const tok of m[1].split(/\s*[,;]\s*/)) { const n = Number(tok); if (n >= 1 && n <= 14) defectClasses.add(n); }
        }
      }
    }
  }
  const history = { failedRounds: failedRoundIds.size, verdicts: verdicts.slice().sort(), defectClasses: [...defectClasses].sort((a, b) => a - b), unknowns };
  const proposed = tc.classifyFromRepo({ repo: ctx.repo, base: mergeBase, packageId: opts.packageId, role: opts.role, spec, history,
    git: args => ctx.git(args), readUtf8: (root, rel) => ctx.read(root, rel) });
  const task = { ...proposed, superImportant: Boolean(opts.superImportant) };
  for (const [field, value] of Object.entries({ kind: opts.kind, verification: opts.verification,
    coupling: opts.coupling === undefined ? undefined : coupling,
    complexity: opts.complexityFile === undefined ? undefined : readOperatorJson(opts.complexityFile) })) {
    if (value === undefined) continue;
    if (field === 'complexity') {
      const factors = canonicalPolicy.taskPolicy.factors;
      if (!io.object(value) || Object.keys(value).length !== factors.length || factors.some(f => !Object.hasOwn(value, f))) S.fail('complexity-invalid');
      for (const f of factors) if (!Number.isInteger(value[f]) || value[f] < 0 || value[f] > 2) S.fail('complexity-score-invalid');
    }
    if (io.canonical(value) !== io.canonical(proposed[field])) task.classifierDisagreements.push({ field, proposed: proposed[field], operator: value });
    task[field] = value;
  }
  if (opts.dimension !== undefined) { task.dimension = opts.dimension; task.dimensionSource = 'operator-override'; }
  const paths = task.paths;
  if (!paths.length) S.fail('no-changes');
  const classification = complexity(task, canonicalPolicy);
  let tokens = null;
  if (opts.tokens !== undefined) {
    // The documented NxM form: each side is the same closed decimal integer
    // the single numeric grammar accepts, and both sides must be at least
    // one token, exactly what the assign layer's own count guard demands.
    const parts = opts.tokens.split('x');
    if (parts.length !== 2) S.fail('tokens-invalid');
    tokens = { input: closedInteger(parts[0], 'tokens-invalid'), output: closedInteger(parts[1], 'tokens-invalid') };
    if (tokens.input < 1 || tokens.output < 1) S.fail('tokens-invalid');
  }
  const lineage = opts.lineageFile ? readOperatorJson(opts.lineageFile) : { author: [], fixer: [], preReviewer: [], operator: [], certifiers: [] };
  io.fields(lineage, CONTROL_KEYS, CONTROL_KEYS);
  for (const k of CONTROL_KEYS) if (!Array.isArray(lineage[k])) S.fail('lineage-invalid');
  const nowIso = new Date().toISOString();
  const routeStates = opts.routeStatesFile ? readOperatorJson(opts.routeStatesFile) : projectRouteStates(ctx, nowIso);
  if (!Array.isArray(routeStates)) S.fail('route-states-invalid');
  const seats = opts.seats === undefined ? 1 : closedInteger(opts.seats, 'seats-invalid');
  if (![1, 2].includes(seats) || seats === 2 && opts.role !== 'certifier') S.fail('seats-invalid');
  // An absent attempt id stays ABSENT: null is an invalid attemptId value for
  // the assign layer, so the default descriptor must not carry the key at all
  // A provided one is validated here, fail closed.
  const request = { task, role: opts.role, tokens, lineage,
    activeSeats: kitActiveSeats(ctx), routeStates, seats,
    ...(opts.attemptId !== undefined ? { attemptId: opts.attemptId } : {}) };
  if (opts.attemptId !== undefined && !io.id(opts.attemptId)) S.fail('attempt-id-invalid');
  io.publicValue(request);
  const out = path.resolve(opts.out);
  const outDir = path.dirname(out);
  if (!fs.existsSync(outDir)) S.fail('output-dir-missing');
  if (require('../../.ai/bin/lib/path-safe.cjs').sameFileOrNested(out, ctx.repo)) S.fail('output-inside-repo');
  io.writeJson(outDir, path.basename(out), request);
  // The exclusion summary (SELECTION-DATA item 1): run the selection layer on
  // the exact request and count every refusal reason, so one `task PACKAGE`
  // prints the exclusion counts per reason without a separate assign run. The
  // catalog is the repository's own; a refused catalog degrades to no summary,
  // never to a broken descriptor.
  let exclusionSummary = null;
  try {
    const assignment = assign(request, { now: nowIso, repoRoot: ASSIGN_ROOT });
    exclusionSummary = assignment.exclusionSummary || {};
  } catch { exclusionSummary = null; }
  const excludedLine = exclusionSummary === null
    ? 'TASK-EXCLUDED unavailable'
    : `TASK-EXCLUDED ${Object.entries(exclusionSummary).sort((a, b) => a[0].localeCompare(b[0])).map(([r, n]) => `${r}=${n}`).join(' ') || 'none'}`;
  const unknown = Object.entries({ verification: task.verification, coupling: task.coupling, superImportant: opts.superImportant ? true : null, ...(tokens === null ? {} : { tokens }) })
    .filter(([, v]) => v === null || v === undefined).map(([k]) => k);
  const outLines = [
    `TASK package=${task.packageId} base=${base} paths=${task.files} lines=${task.lines === null ? 'unknown' : task.lines} class=${task.riskClass} kind=${task.kind}`,
    `TASK-REVIEWS verdicts=${JSON.stringify(task.verdicts)} failedRounds=${task.failedRounds} defectClasses=${JSON.stringify(task.defectClasses)} unknowns=${task.unknowns}`,
    `TASK-TIER tier=${classification.tier} decidedBy=${classification.decidedBy.map(f => `${f.feature}(T${f.tier})`).join(',')}`,
    excludedLine,
    `TASK-CLASSIFIER-DIFF ${JSON.stringify(task.classifierDisagreements)}`,
    `TASK-OUT written=1 unknownEdit=${unknown.length ? unknown.join(',') : 'none'} dimension=${task.dimension} source=${task.dimensionSource}`
  ];
  return { request, classification, exclusionSummary, lines: outLines };
}

// The launch journal this tool reads is the journal of its repository (repo-paths: the main checkout of the git common
// dir), so it describes the routes of every checkout of that repository: the tool's own checkout and each linked
// worktree of it (a launch from a package worktree is such a root). Another repository root, or a folder git does not
// place in this repository, brings its own launches or none. The repository is its git common dir itself, never the
// folder above it: two repositories whose metadata sit side by side in one folder (git init --separate-git-dir) share
// that folder and nothing else.
function ownsLaunchJournal(root, toolRoot = ASSIGN_ROOT) {
  if (path.resolve(root) === path.resolve(toolRoot)) return true;
  const paths = require('../../.ai/bin/repo-paths.cjs');
  const launched = paths.commonDir(path.resolve(root)), own = paths.commonDir(path.resolve(toolRoot));
  if (!launched.ok || !own.ok || !launched.dir || !own.dir) return false;
  // the kernel real path (real-path.cjs: native first, the walk on a volume without a Mount Manager name such as the
  // RAM disk of a farm host); the identity is where the common dir leads, so a link is followed as the native answer does
  const realPath = require('../../.ai/bin/lib/real-path.cjs');
  const identity = dir => {
    let real;
    try { real = realPath.followedPathSync(dir); } catch { return null; }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  const a = identity(launched.dir), b = identity(own.dir);
  return a !== null && a === b;
}

// The assignment role and the task kind of a launch frame role.
const launchRole = frame => ({ implementer: 'author', fixer: 'fixer', reviewer: 'pre-reviewer', certifier: 'certifier', architect: 'operator' })[frame.role];
const launchKind = frame => ({ implementer: frame.domain === 'D-DOC' ? 'document' : 'author', fixer: 'fix-round', reviewer: 'pre-review', certifier: 'certify', architect: 'design' })[frame.role];

// Read-only intake adapter. The engine owns ranking; unknown history, quota and
// route facts stay unknown. No invented history or parallel resolver ladder.
// The end record of the wrapper of one launch, read from the runtime the launch names (else the runtime of this repository)
// through its wrapper end index, which this read never saves. Unreadable is no record.
function liveWrapperEnd(runtimeDir) {
  const evidence = require('../operator-knowledge/launch-evidence.cjs'), dir = runtimeDir || require('../../.ai/bin/repo-paths.cjs').runtimeDir();
  let read = null;
  return launch => {
    try { read ||= evidence.wrapperEndReader(dir, { write: false }).read; return evidence.withWrapperEnds([launch], dir, read)[0].wrapperEnd; }
    catch { return undefined; }
  };
}
// The journal arrives at exit. Until then only the live attempt of this wrapper can supply elapsed time.
function runningMarkers(dir, now) {
  const slots = require('../../.ai/bin/lib/seat-slots.cjs'), markers = [];
  let files;
  try { files = fs.readdirSync(dir); } catch { return markers; }
  for (const file of files) {
    if (!file.endsWith(slots.RUNNING)) continue;
    const name = file.slice(0, -slots.RUNNING.length);
    const { live, marker, attempt } = slots.seatState(dir, name, { now });
    if (live && attempt && marker.wrapperLaunchId === `${name}@${attempt.startedAt}`) {
      markers.push({ ...marker, client: slots.recordedClient(marker, name), model: slots.recordedModel(marker) });
    }
  }
  return markers;
}
// The bridge receives the sign of a dry run itself (rule 1 of docs/ops/lib/dry-run.cjs): under it, as for a caller that states
// readOnly, the indexes of the launch journal are read and saved nowhere.
function recommendLaunch(input, frame, context, given = {}) {
  const deps = dry.active() && given.readOnly !== true ? { ...given, readOnly: true } : given;
  const result = recommendFrame(input, frame, context, deps);
  // Every outcome retains the frame's missing facts, including early refusals
  // for seats, lineage or route configuration. A route result cannot erase them.
  return { ...result, unknown: [...new Set([...frame.unknown, ...(result.unknown || [])])].sort() };
}
function recommendFrame(input, frame, context, deps = {}) {
  const now = deps.now || new Date().toISOString();
  const root = deps.repoRoot || input.worktree || ASSIGN_ROOT;
  const hostRegistry = deps.catalog ? undefined : (deps.hostRegistry || require('../assign/live-context.cjs').registry)(root);
  deps = { ...deps, catalog: deps.catalog || adapter.loadCatalog({ repoRoot: root, now, bankSnapshot: context.bankSnapshot, ...(hostRegistry ? { hostRegistry } : {}) }) };
  const d = context.descriptor || {};
  // Advice can classify a known task scope without repository metadata. A Git
  // timeout does not erase those paths (PROTO-DEC-0327 item 1). Execution keeps
  // its original requirement for a readable repository.
  const advisoryScope = input.assignmentMode === 'advise' && input.execution !== true && deps.execution !== true
    && Array.isArray(frame.round?.facts?.paths) && frame.round.facts.paths.length > 0
    && frame.round.facts.paths.every(p => require('../../.ai/bin/lib/package-risk.cjs').normalisePath(p).ok);
  const unusable = !(frame.riskKnown || advisoryScope)
    || frame.unknown.some(s => /invalid|input-unknown|intake-unavailable/.test(s) || s === 'diff-unknown' && !advisoryScope);
  const role = launchRole(frame);
  if (!role) return { decision: null, unknown: ['assignment-role-unknown'], reason: 'assignment-role-unknown' };
  const proposed = context.classified || {};
  const task = require('../assign/launch-task.cjs').taskOf(frame, context);
  // A frame and its selection always use the same full feature set. The intake
  // names inferred/history facts; the engine must not silently replace T2 by T9.
  const engineTier = complexity(task, policies().canonicalPolicy).tier;
  const conflict = engineTier !== frame.tier;
  if (conflict && (input.assignmentMode !== 'advise' || input.execution === true || deps.execution === true)) {
    return { decision: null, unknown: ['task-class-conflict'], reason: 'task-class-conflict' };
  }
  if (conflict) frame = { ...frame, tier: `T${Math.max(Number(engineTier.slice(1)), Number(frame.tier.slice(1)))}` };
  task.tierFloor = Number(frame.tier.slice(1));
  // Explicitly copy the closed descriptor subset; do not persist prose/paths.
  if (task.paths === undefined) delete task.paths;
  const unknown = [...(unusable ? ['task-frame-unusable', ...frame.unknown] : []), ...(conflict ? ['task-class-conflict'] : [])];
  let inherited;
  try { inherited = independenceOf(input.independence); }
  catch { return { decision: null, unknown: ['lineage-invalid'], reason: 'lineage-invalid' }; }
  // The launch journal of this repository describes the routes of its checkouts only (ownsLaunchJournal): the tool's
  // own checkout and its linked worktrees; another repository root brings its own launches or none. No evidence older
  // than the advisory proof window is read below, so only launches that ended inside it get their wrapper end.
  let launches = [], durationRuntime;
  const pathIdentity = deps.pathIdentity || require('../assign/path-identity.cjs').pathIdentities();
  if (deps.launches !== undefined) launches = deps.launches;
  else if (!deps.projectRouteStates && ownsLaunchJournal(root, deps.toolRoot)) {
    // The runtime the launch names keeps the wrapper end index (launch-evidence wrapperEndReader); deps.wrapperIndexDir keeps it elsewhere.
    const runtimeDir = deps.runtimeDir || input.lineageRuntimeDir;
    try {
      const journal = deps.readLaunches ? { readLiveLaunches: deps.readLaunches } : require('../operator-knowledge/launch-evidence.cjs');
      launches = journal.readLiveLaunches(undefined, { runtimeDir, pathIdentity, writeIndex: Boolean(runtimeDir) && !deps.wrapperIndexDir && deps.readOnly !== true, indexDir: deps.readOnly === true ? undefined : deps.wrapperIndexDir,
        wrapperEndsSince: Date.parse(now) - require('../assign/launch-route-proof.cjs').MAX_AGE_MS });
      durationRuntime = runtimeDir || require('../../.ai/bin/repo-paths.cjs').runtimeDir();
    } catch { unknown.push('launch-evidence-unreadable'); }
  }
  let lineage = d.lineage;
  const declaredAuthors = [...lineage?.author || [], ...lineage?.fixer || []];
  if (!lineage && input.independence) {
    lineage = { author: inherited.lineage, fixer: [], preReviewer: [], operator: [], certifiers: [] };
  }
  // Observed author families always supplement declarations: a task cannot erase
  // a known author. Missing history remains conditional advice, never authority.
  // Both reading roles, the certifier and the reviewer, prove the lineage by one rule.
  const reading = role === 'certifier' || role === 'pre-reviewer';
  let observed = [];
  if (reading && input.worktree) {
    // The seat records live in the launcher's runtime folder, not in the reviewing worktree; a direct author seat leaves
    // only its launch record in the journal read above, so the lineage reads both.
    try { observed = (deps.authorLineage || require('../assign/launch-facts.cjs').lineage)({ ...input, readerHead: frame.head }, { ...deps, runtimeDir: deps.runtimeDir || input.lineageRuntimeDir, launches, launchEntries: deps.launchEntries ?? (deps.launches === undefined && !deps.readLaunches && !deps.projectRouteStates && ownsLaunchJournal(root, deps.toolRoot) ? require('../operator-knowledge/launch-evidence.cjs').readLiveEntries({ runtimeDir: deps.runtimeDir || input.lineageRuntimeDir, pathIdentity }) : undefined) }); }
    catch (e) {
      unknown.push('lineage-records-unknown');
      if (['candidate-registry-invalid', 'lineage-family-unknown'].includes(e?.message)) unknown.push(e.message);
      if (e?.code === 'lineage-record-unjoinable') unknown.push(e.code);
      if (e?.code === 'lineage-role-unknown') {
        unknown.push(e.code);
        observed = e.authors || [];
      }
    }
  }
  const partial = reading && !declaredAuthors.length;
  if (observed.length) {
    lineage = { author: [], fixer: [], preReviewer: [], operator: [], certifiers: [], ...lineage };
    lineage = { ...lineage, author: [...lineage.author, ...observed] };
    unknown.push('lineage-from-structured-records');
  }
  if (!lineage) unknown.push('lineage-unknown');
  // Author families read from the structured run records of the stream are the lineage of the round; a round
  // without any record stays unknown. The advice still asks the operator to confirm no unrecorded author.
  let uncertainLineage = partial && !observed.length || unknown.includes('lineage-records-unknown');
  if (reading && (d.authorFamilies !== undefined || frame.authorFamilies !== undefined)) {
    const source = d.authorFamilies ?? frame.authorFamilies;
    const families = require('../assign/reader-lineage.cjs').reconcile(source, observed.map(a => a.family));
    unknown.push(families.reason);
    if (families.families.length && !unknown.includes('lineage-records-unknown')) {
      lineage = { author: [], fixer: [], preReviewer: [], operator: [], certifiers: [], ...lineage };
      // Explicit control lineage still supplements the declared package authors.
      lineage.author = [...lineage.author, ...families.families.map(family => ({ family }))];
      uncertainLineage = false;
      const missing = unknown.indexOf('lineage-unknown');
      if (missing !== -1) unknown.splice(missing, 1);
    } else {
      uncertainLineage = true;
      if (unknown.includes('lineage-records-unknown')) unknown.push('author-families-observation-unavailable');
    }
  }
  lineage ||= { author: [], fixer: [], preReviewer: [], operator: [], certifiers: [] };
  if (role === 'certifier') {
    if (input.launchOwner !== undefined) {
      const family = input.launchOwner === null ? null : require('../assign/reader-lineage.cjs').operatorFamily(input.launchOwner);
      if (family && family !== 'UNKNOWN') lineage = { ...lineage, operator: [...lineage.operator, { family }] };
      else if (family || !lineage.operator.length || lineage.operator.some(a => lineageFamilyOf(a) === 'UNKNOWN')) {
        uncertainLineage = true;
        unknown.push('operator-family-unknown');
      }
    }
  }
  // An author or fixer record the kernel table cannot resolve (an opaque author), even beside a known coauthor, or one whose
  // family field and model family disagree (a disputed author, rrd12x F-1) leaves the lineage unknown for both reading roles.
  if (reading && [...lineage.author, ...lineage.fixer].some(a => lineageFamilyOf(a) === 'UNKNOWN')) {
    uncertainLineage = true;
    unknown.push('lineage-family-unknown');
    if ([...lineage.author, ...lineage.fixer].some(a => authorIdentityOf(a).state === 'disputed')) unknown.push('lineage-family-disputed');
  }
  if (uncertainLineage && !unknown.includes('lineage-unknown')) unknown.push('lineage-unknown');
  if (uncertainLineage && !input.worktree) {
    return { decision: null, unknown, reason: unusable ? 'task-frame-unusable' : 'certifier-lineage-unknown' };
  }
  // The reader independence table (round rrd11, rrd10x F-1): the author families of a reading role are computed once here,
  // from the declared and recorded authors with a model resolved to its family, and one filter reads them on every path:
  // the choice list, the decision candidates and assignments, the proved recommendation and the conditional shortlist,
  // its rows from the selection's exclusions included. An author role reads no family here.
  const readerFamilies = new Set(readerFamiliesOf(lineage, role));
  const independent = r => !readerFamilies.has(routeFamilyOf(r));
  if (!d.tokens) unknown.push('tokens-unknown');
  let live, seatsUnconfigured = false;
  try { live = deps.activeSeats ? { activeSeats: deps.activeSeats, totalCap: deps.totalCap ?? null }
    : (deps.seatSnapshot || require('../assign/live-context.cjs').snapshot)(root, { now: Date.parse(now), env: deps.env, runtimeDir: deps.runtimeDir }); }
  // A frame that cannot be used is named first: no seat count makes it usable.
  catch (e) {
    if (unusable) return { decision: null, unknown: [...unknown, 'active-seats-unknown'], reason: 'task-frame-unusable' };
    // An installed host without a seat policy file (live-context: unconfigured) still gets the model top of its bank as
    // advice; the seats stay unknown, so nothing below is selected, assigned or recommended as a route (HOST-FIXES-2.0.3 C2).
    seatsUnconfigured = e?.unconfigured === true && input.assignmentMode === 'advise' && input.execution !== true && deps.execution !== true;
    if (!seatsUnconfigured) return { decision: null, unknown: ['active-seats-unknown'], reason: 'active-seats-unknown' };
    live = { activeSeats: [], totalCap: null };
  }
  const warnings = live.warnings?.length ? live.warnings : require('../../.ai/bin/lib/seat-slots.cjs').identityWarnings(live.activeSeats);
  const warningFacts = warnings.length ? { warnings } : {};
  // Advice (including an assign-mode eligibility probe) remains available. Only execution refuses legacy unknowns.
  if (warnings.length && (input.execution === true || deps.execution === true)) {
    return { decision: null, unknown: ['live-seat-client-unknown'], reason: 'live-seat-client-unknown',
      ...warningFacts, fix: warnings[0].fix };
  }
  live = { ...live, activeSeats: require('../assign/live-context.cjs').advisorySeats(live.activeSeats) };
  const capReached = live.totalCap !== null && live.activeSeats.length >= live.totalCap;
  const capUnknown = [...unknown];
  const routeStateCounts = { stale: 0, unknown: 0 };
  const adviceUnknown = new Set();
  const proofs = new Map(), probeOnly = new Set();
  const request = { task, role, tokens: d.tokens || null, lineage,
    activeSeats: live.activeSeats, routeStates: (deps.projectRouteStates || projectRouteStates)({ repo: root, launches, proofs, probeOnly, hostClients: deps.catalog.installed ? deps.catalog.registry : undefined }, now, routeStateCounts, deps.execution === true, adviceUnknown),
    ...(deps.reservationContext || input.reservationContext || d.reservationContext ? { reservationContext: deps.reservationContext || input.reservationContext || d.reservationContext } : {}) };
  for (const state of request.routeStates) {
    const at = Date.parse(state.at);
    if (!proofs.has(`${state.client}:${state.model}`) && state.available !== false && (!Number.isFinite(at) || at > Date.parse(now)
        || Date.parse(now) - at > policies().policy.adviceRouteMaxAgeMs)) adviceUnknown.add(`${state.client}:${state.model}`);
  }
  // The proofs and the unproven routes of this decision, in the container of model ids like the rows they are asked for.
  const proofOf = ModelMap.ofRoutes(proofs), unproven = ModelMap.ofRoutes([...adviceUnknown].map(route => [route, true]));
  const dimensions = (proposed.dimensions || []).map(x => x.id);
  if (securityWork(context.paths, policies().canonicalPolicy.manifestOwned)) dimensions.push('D-SEC');
  if (d.domain === 'D-SEC') dimensions.push('D-SEC');
  const minutes = ownerFilter.taskMinutes(d.estimatedMinutes);
  const reviewScope = ['full', 'merge-delta'].includes(d.reviewScope) ? d.reviewScope : null;
  if (minutes === null) unknown.push('task-duration-unknown');
  if (role === 'certifier' && reviewScope === null) unknown.push('review-scope-unknown');
  request.taskContext = { minutes, reviewScope };
  const taskFacts = { riskClass: frame.riskClass, dimensions, ...request.taskContext };
  // A task without minutes is judged by the measured time of the route's own finished seats (task-routing reasons). Advice only:
  // a start keeps the rule that an unknown duration refuses.
  const measuredRoutes = new ModelMap();
  let running;
  // The read of the live journal attaches the end record of the wrapper to author rounds only. A reader seat may name the stop
  // by the limit of its route in that record alone, so the seats of a measured route get theirs here (liveWrapperEnd).
  const wrapperEndOf = deps.wrapperEndOf || (deps.launches === undefined ? liveWrapperEnd(deps.runtimeDir || input.lineageRuntimeDir) : undefined);
  const measuredDuration = input.execution === true || deps.execution === true ? undefined : route => {
    // Duration evidence belongs to the exact launch tuple, even within a group of spelling variants.
    let group = measuredRoutes.get(route.model, route.client);
    if (!group) measuredRoutes.set(route.model, group = [], route.client);
    const prior = group.find(entry => entry.route.model === route.model);
    if (prior) return prior.measured;
    running ??= durationRuntime ? runningMarkers(durationRuntime, Date.parse(now)) : [];
    group.push({ route, measured: require('../assign/task-descriptor-sources.cjs').measuredDuration(launches,
      { client: route.client, model: route.model, role: frame.role, running }, Date.parse(now), l => require('../operator-knowledge/launch-evidence.cjs').seatOutcome(l, pathIdentity), wrapperEndOf) });
    return group.at(-1).measured;
  };
  // The model top needs the role and the class only: an unclear scope keeps its conservative class and names it.
  const modelAdvice = adviseModels({ root, now, deps, role, frame, task, taskFacts, dimensions, lineage,
    lineageKnown: !uncertainLineage,
    routeStates: request.routeStates, adviceUnknown, operator: input.operator, confirmModel: input.confirmModel });
  // A route whose own record in real work stands under the bar is neither assigned nor recommended by its rating (PROTO-DEC-0371
  // item 3). The mark goes with the route, so the confirmation of a launch reads it too; other routes of the model stay.
  const records = ownRecordsOf({ root, now, deps, frame, launches });
  for (const model of modelAdvice.strengthRanked || []) for (const route of model.routes) if (records.bad(route)) route.ownRecord = 'below-bar';
  if (modelAdvice.launchRecommendation) modelAdvice.launchRecommendation = modelAdvice.strengthRanked.find(m => m.routes.some(r => !r.ownRecord)) || null;
  if (conflict) modelAdvice.conditions = ['task-class-conflict'];
  if (uncertainLineage) {
    modelAdvice.conditions = [...(modelAdvice.conditions || []), 'confirm-authors-outside-this-family'];
    modelAdvice.launchRecommendation = null;
    for (const model of modelAdvice.strengthRanked || []) model.conditional = true;
    if (unknown.includes('lineage-role-unknown')) modelAdvice.confirm = { ...modelAdvice.confirm, given: false };
  }
  if (advisoryScope && !frame.riskKnown) modelAdvice.conditions = [...(modelAdvice.conditions || []), 'repository-metadata-unavailable-advisory'];
  for (const model of modelAdvice.strengthRanked || []) for (const route of model.routes) {
    const proof = proofOf.get(route.model, route.client);
    if (proof && ['live', 'unverified'].includes(route.state)) {
      route.proofRecord = proof.record;
      route.state = 'live'; route.provedAt = proof.at;
      model.routeNow = 'live'; model.routeState = 'launchable-route';
    }
  }
  // The strength-ordered proved route is advisory only. The legacy engine and spawn recheck keep their strict clocks.
  const launchRecommendation = (modelAdvice.strengthRanked || []).flatMap(model => model.routes
    .filter(r => r.state === 'live' && r.proofRecord && !r.ownRecord).map(route => ({ model: model.model, rank: model.rank, route,
      proofRecord: route.proofRecord, at: route.provedAt })))[0] || null;
  if (launchRecommendation && !uncertainLineage) modelAdvice.provedRecommendation = launchRecommendation;
  const admission = deps.admission;
  if (seatsUnconfigured) {
    modelAdvice.launchRecommendation = null;
    delete modelAdvice.provedRecommendation;
    return { decision: null, ...warningFacts, modelAdvice, unknown: [...new Set([...unknown, ...frame.unknown, 'active-seats-unknown'])].sort(), taskFacts, routeStateCounts, reason: 'active-seats-unknown' };
  }
  if (capReached) {
    if (admission && !unusable) Object.assign(admission, { complete: true, scopeKnown: true, lineageKnown: true });
    return unusable ? { decision: null, ...warningFacts, unknown: capUnknown, reason: 'task-frame-unusable', modelAdvice }
      : { decision: null, ...warningFacts, unknown: [], reason: 'total-seat-cap-reached', modelAdvice };
  }
  const ownerContext = { ...deps.ownerContext, now, activeSeats: live.activeSeats, taskFacts };
  // The selection refuses such a route wherever its rows may start a seat and takes the next one; in plain advice the list of five shows it.
  const catalog = input.assignmentMode === 'assign' || input.execution === true || deps.execution === true ? { ...deps.catalog, badRecord: records.bad } : deps.catalog;
  const rawDecision = (deps.assign || assign)(request, { repoRoot: root, catalog, now, mode: input.assignmentMode, ownerContext, seatPolicy: live.policy, measuredDuration,
    ...(admission ? { admission: true } : {}) });
  if (admission) {
    admission.raw = rawDecision;
    admission.complete = rawDecision.admissionComplete === true;
  }
  const choices = choiceListOf({ root, now, deps, frame, role, lineage, readerFamilies, uncertainLineage, rawDecision, routeStates: request.routeStates, proofs, probeOnly, adviceUnknown, records,
    live, ownerContext, mode: input.assignmentMode, request, modelAdvice, measuredDuration });
  // The printed advice names each measured time a route was judged by, beside the task's own unknown duration.
  for (const { route, measured } of measuredRoutes.values().flat()) if (measured.minutes !== null)
    unknown.push(`${require('../assign/task-routing.cjs').durationNote(measured)}-${route.client}-${route.model}`.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80));
  // Broken role rules refuse the advice: the file missing beside its module, unreadable or invalid gives no
  // candidate, no assignment and no recommendation of any route, never the selection's own decision without the rules.
  if (choices.reason) {
    modelAdvice.launchRecommendation = null;
    delete modelAdvice.provedRecommendation;
    modelAdvice.conditions = [...(modelAdvice.conditions || []), choices.reason];
    return { decision: null, ...warningFacts, shortlist: [], choices, modelAdvice, advisoryRecommendation: null, unknown: [...new Set([...unknown, ...frame.unknown, choices.reason])].sort(),
      taskFacts, routeStateCounts, reason: choices.reason };
  }
  // The owner filter of a reading role reads the author and fixer records with the families the one resolver gives them, so
  // the pre-reviewer filter, which compares exact fields, excludes the family of an author named by its model too.
  const resolved = k => reading && ['author', 'fixer'].includes(k)
    ? lineage[k].flatMap(a => [a, ...authorIdentityOf(a).families.map(family => ({ family }))]) : lineage[k];
  const filterContext = { repoRoot: root, role, mode: input.assignmentMode, tier: frame.tier, ownerContext,
    requireOwnerRules: input.assignmentMode === 'assign',
    independence: { ...inherited, lineage: [...inherited.lineage, ...CONTROL_KEYS.flatMap(resolved)] } };
  const pool = ownerFilter.filterRoutes(rawDecision.candidates || [], filterContext);
  const selected = ownerFilter.filterRoutes(rawDecision.assignments || [], { ...filterContext, alternativeRoutes: rawDecision.candidates || [] });
  // A reading route whose model id names no family is still read by its maker: an author family excluded by the
  // canonical family of the route never reaches the recommendation, as in the conditional shortlist. Both reading roles,
  // the certifier and the reviewer, resolve an author named by its model to its family (rrd8x F-1).
  for (const view of [pool, selected]) {
    const kept = [];
    for (const r of view.allowed) {
      if (independent(r)) kept.push(r); else view.excluded.push({ route: r, reasons: ['independence'] });
    }
    view.allowed = kept;
  }
  // The list of five is the advice: with the starting role rules of the host, a route the list does not hold
  // (a role the rules do not give it, an author family, beyond five) is never a candidate, an assignment or the proved
  // recommendation of this decision, nor the proved route of the model top or a row of the conditional shortlist.
  // A host without role rules keeps the selection's own decision, except that a reading role with an unknown lineage
  // is held to the list too: the list is empty and so is its conditional shortlist (certifier-lineage-unknown).
  const listed = choices && !choices.reason && (choices.rules === 'on' || reading && uncertainLineage) ? ModelMap.of(choices.choices || [], c => c.model, c => c.client) : null;
  const inList = r => listed === null || listed.has(r.model, r.client);
  if (listed) {
    for (const view of [pool, selected]) {
      for (const r of view.allowed.filter(r => !inList(r))) view.excluded.push({ route: r, reasons: ['outside-choice-list'] });
      view.allowed = view.allowed.filter(inList);
    }
    if (modelAdvice.provedRecommendation && !inList(modelAdvice.provedRecommendation.route)) delete modelAdvice.provedRecommendation;
  }
  const assignments = selected.allowed.length === rawDecision.assignments?.length ? selected.allowed : [];
  const decision = { ...rawDecision, candidates: pool.allowed, assignments,
    excluded: [...rawDecision.excluded || [], ...pool.excluded.map(e => ({ ...e.route, reasons: e.reasons }))],
    ...(!assignments.length && rawDecision.assignments?.length ? { status: 'BLOCKED', reason: selected.reason } : {}) };
  const proofConditions = new Set(['route-unavailable', 'route-proof-unknown', 'route-availability-unknown', 'launchable-false', 'unverified',
    'route-balance-unknown', ...require('../assign/route-order.cjs').ADVISORY]);
  const proofCatalog = deps.catalog || adapter.loadCatalog({ repoRoot: root, now });
  const declaredProofRoutes = proofCatalog.ok ? adapter.routes(proofCatalog).filter(r => !r.closed && !r.withdrawn && r.cfg.present !== false && r.kind === 'text') : [];
  const provedCandidates = input.assignmentMode === 'advise' && !unusable && !uncertainLineage
    ? ownerFilter.filterRoutes([...(rawDecision.candidates || []), ...(rawDecision.excluded || [])]
      .filter(r => proofOf.has(r.model, r.client) && (r.reasons || []).every(reason => proofConditions.has(reason))
        && declaredProofRoutes.some(d => d.client === r.client && sameModel(d.model, r.model))), filterContext).allowed.filter(independent) : [];
  const advisoryCandidates = (modelAdvice.strengthRanked || []).flatMap(m => m.routes.flatMap(r => {
    const candidate = provedCandidates.find(c => c.client === r.client && sameModel(c.model, r.model));
    return candidate && r.state === 'live' ? [{ ...candidate, reasons: (candidate.reasons || []).filter(s => !proofConditions.has(s)),
      proofRecord: r.proofRecord, strengthRank: m.rank }] : [];
  }));
  // The bands search among the routes of the list, so a cheaper route outside it hides none of them; without one the search stays what it was.
  const inside = advisoryCandidates.filter(inList), searched = inside.length ? inside : advisoryCandidates;
  const band = require('../assign/model-advice.cjs').bandSelection(proofCatalog,
    { tier: frame.tier, policy: policies().canonicalPolicy.selection,
      choices: searched.map(c => ({ client: c.client, model: c.model, bar: records.barOf(c) })) }, modelAdvice, searched,
    admission && input.assignmentMode === 'advise' ? passed => { admission.inBand = passed; } : undefined);
  const advisoryRecommendation = band.candidate && inList(band.candidate) ? band.candidate : null;
  if (admission) {
    admission.decision = decision;
    admission.lineageKnown = !uncertainLineage;
    admission.scopeKnown = !unusable && !conflict;
    admission.advisoryCandidates = advisoryCandidates;
  }
  modelAdvice.band = band.band;
  if (band.conditions.length) modelAdvice.conditions = [...(modelAdvice.conditions || []), ...band.conditions];
  if (input.assignmentMode === 'advise') {
    // The legacy assignment must not bypass the advisory strength band or its route proof.
    decision.assignments = advisoryRecommendation ? [advisoryRecommendation] : [];
    if (!advisoryRecommendation && advisoryCandidates.length) decision.reason = 'no-proved-route-in-strength-band';
    modelAdvice.launchRecommendation = null;
  }
  if (advisoryRecommendation) {
    modelAdvice.launchRecommendation = { ...(modelAdvice.strengthRanked || []).find(m => m.rank === advisoryRecommendation.strengthRank),
      proofRecord: advisoryRecommendation.proofRecord,
      provedRoute: { client: advisoryRecommendation.client, model: advisoryRecommendation.model } };
  }
  const staleOnly = !decision.assignments?.length && request.routeStates.length > 0
    && request.routeStates.every(r => r.available !== true) && routeStateCounts.stale > 0;
  for (const feature of decision.classification?.features || []) if (feature.reason === 'unknown-caution') unknown.push(`assignment-unknown-${feature.feature}`);
  // A money-order caution is a named unknown of the advice; it keeps assign with the operator.
  for (const caution of decision.routeOrder?.cautions || []) unknown.push(`route-order-${caution}`);
  if (unusable || uncertainLineage || !decision.assignments?.length) {
    const missing = [...new Set([...unknown, ...frame.unknown])].sort();
    // A closed list of missing facts may be confirmed by the operator. Every
    // other exclusion (including a measured failure, a cap or an author family)
    // remains excluded. Unknown scores are never changed into numeric scores.
    const conditionalReasons = new Set(['score-unknown', 'effort-unknown', 'route-proof-unknown',
      'route-availability-unknown', 'route-balance-unknown', ...require('../assign/route-order.cjs').ADVISORY]);
    let declared = [];
    try {
      const catalog = deps.catalog || adapter.loadCatalog({ repoRoot: root, now });
      if (catalog.ok) declared = adapter.routes(catalog);
    } catch { /* no readable route declaration means no conditional route */ }
    const conditional = (rawDecision.excluded || []).filter(r => (r.reasons || []).length && (r.reasons || []).every(reason =>
      conditionalReasons.has(reason)
      || reason === 'route-unavailable' && unproven.has(r.model, r.client))
      && declared.some(d => d.client === r.client && sameModel(d.model, r.model) && d.effort === r.effort
        && !d.closed && !d.withdrawn && d.cfg.present !== false && d.kind === 'text'));
    // The selection's exclusions are read again here, so the one family filter of the table holds this pool too (rrd10x F-1).
    const conditionalPool = ownerFilter.filterRoutes(conditional, filterContext).allowed.filter(independent);
    conditionalPool.sort((a, b) => (b.score ?? -1) - (a.score ?? -1)
      || ownerFilter.billingRank(a) - ownerFilter.billingRank(b)
      || `${a.client}:${a.model}:${a.effort || ''}`.localeCompare(`${b.client}:${b.model}:${b.effort || ''}`));
    const shortlistPool = ownerFilter.filterRoutes([...pool.allowed, ...conditionalPool].map(r => ({ ...r, family: routeFamilyOf(r) })), filterContext).allowed.filter(inList);
    const seen = new ModelMap();
    const shortlist = shortlistPool.filter(r => {
      if (seen.has(r.model, r.client)) return false;
      seen.set(r.model, r, r.client); return true;
    }).slice(0, 5).map((r, i) => ({ rank: i + 1, client: r.client, model: r.model, effort: r.effort || null,
      family: r.family, role,
      score: r.score ?? null, scoreBasis: r.scoreBasis ?? { kind: 'unknown', reason: 'score-unknown' }, reasons: r.reasons || [],
      unknown: [...new Set([...missing, ...(r.reasons || []).filter(s => /unknown|unproven|unverified/.test(s)),
        ...(r.family === 'UNKNOWN' ? ['candidate-family-unknown'] : []),
        ...(unproven.has(r.model, r.client) ? ['route-proof-unknown'] : [])])].sort(),
      confirm: [...(unusable || frame.unknown.some(s => s.startsWith('score-unknown-')) ? ['confirm-task-scope-and-class'] : []),
        ...(r.family === 'UNKNOWN' ? ['confirm-model-family'] : []),
        ...(r.score == null ? ['confirm-model-suitability'] : []), 'recheck-route-and-quota'] }));
    return { decision: unusable || uncertainLineage ? null : decision, ...warningFacts, shortlist, choices, modelAdvice, advisoryRecommendation, unknown: missing, taskFacts, routeStateCounts,
      reason: unusable ? 'task-frame-unusable' : uncertainLineage ? 'certifier-lineage-unknown' : advisoryRecommendation ? 'successful-launch-route-advisory' : staleOnly ? 'route-state-stale' : decision.reason };
  }
  return { decision, ...warningFacts, choices, modelAdvice, advisoryRecommendation, unknown, taskFacts, routeStateCounts, ...(input.execution === true ? { request } : {}), reason: advisoryRecommendation ? 'successful-launch-route-advisory' : staleOnly ? 'route-state-stale' : decision.reason };
}

// The starting role rules and the measured outcomes of the routes in the window of their bars, with the judgement of one route
// as the list of five judges it, for the routes the list leaves out too. Unreadable rules judge nothing and carry their reason.
function ownRecordsOf({ root, now, deps, frame, launches }) {
  const api = require('../assign/role-rules.cjs');
  let rules;
  try { rules = Object.hasOwn(deps, 'roleRules') ? deps.roleRules : api.load(root); }
  catch (e) { return { reason: e?.code === 'role-rules-missing' ? 'role-rules-missing' : 'role-rules-invalid', barOf: () => null, bad: () => false }; }
  const windowMs = (rules?.bars.windowDays ?? 7) * 86400000;
  const history = deps.outcomes || require('../operator-knowledge/launch-evidence.cjs').routeOutcomes(launches, frame.role, Date.parse(now) - windowMs, Date.parse(now));
  // A route written in two letter cases is one route: its counts are joined here, before the bar and the list of five judge them.
  const outcomes = new Map(), measured = new ModelMap();
  for (const [route, counted] of history) {
    const at = route.indexOf(':'), client = route.slice(0, at), model = route.slice(at + 1), held = measured.get(model, client);
    if (held) { held.seats += counted.seats; held.finished += counted.finished; continue; }
    const own = { ...counted };
    measured.set(model, own, client); outcomes.set(route, own);
  }
  const bar = api.barFor(rules, frame.role, Number(String(frame.tier).slice(1)));
  const barOf = r => api.judge(bar, measured.get(r.model, r.client), null);
  return { rules, outcomes, barOf, bad: r => barOf(r).basis === 'measured' && barOf(r).state === 'below' };
}

// The one list of up to five executors of a launch (tools/assign/choice-list.cjs): every route row of the selection, the
// routes the starting role rules name, the live route state and proofs of this decision, the author families of the
// lineage and the measured outcomes of the routes in this project. deps.roleRules (null: the rules OFF) and deps.outcomes
// replace the files and the launch journal for a replay. Unreadable role rules give no list and a named reason.
// The same rows give two lists, the kernel list (unchanged: it still holds the decision, the
// record and the operator's rank) and the owner list (the owner's declared pool without the kernel proof rule); the advice names
// the first route of the list routePriority puts first (choice-list advise).
function choiceListOf({ root, now, deps, frame, role, lineage, readerFamilies, uncertainLineage, rawDecision, routeStates, proofs, probeOnly = new Set(), adviceUnknown, records, live, ownerContext, mode, request = {}, modelAdvice = null, measuredDuration }) {
  const api = require('../assign/role-rules.cjs'), { rules, outcomes } = records;
  if (records.reason) return { schema: 'launch-choices/1', role: frame.role, reason: records.reason, choices: [], removed: [] };
  // What this decision knows of a route by its client and model, each in the container of model ids.
  const states = ModelMap.of(routeStates, s => s.model, s => s.client), proofOf = ModelMap.ofRoutes(proofs), unknownProof = ModelMap.ofRoutes([...adviceUnknown].map(route => [route, true]));
  const alive = (client, model) => {
    const state = states.get(model, client);
    return state?.available === true && (proofOf.has(model, client) || state.probeOk === true) && !unknownProof.has(model, client);
  };
  let declared = [];
  try { declared = deps.catalog?.ok ? adapter.routes(deps.catalog) : []; } catch { declared = []; }
  const priceOf = row => {
    const r = declared.find(d => d.client === row.client && sameModel(d.model, row.model));
    const p = r ? adapter.priceFor(deps.catalog, r.alias, null) : null;
    return p && p.inputPerM !== null ? { inputPerM: p.inputPerM, outputPerM: p.outputPerM } : null;
  };
  // The launch checks of every row of the list, whatever made it (one check per row, so no
  // source of a row skips one): the checks assign.cjs puts on every selection row: the caps of the seat policy over the live seats
  // (a closed pool, the client, route and group pools, by the one pool rule), a withdrawn client, the seat total, the owner's
  // provider exclusion and owner rules, the makers no reviewer may be (add60), the owner's task routing, MiMo's one seat, the
  // route state's refusal or declared balance of zero, and the S5 quota preview when the request carries a reservation context
  // (a route without its request is refused there, whether or not the selection qualified it). The served identity and the live
  // proof are checked by choice-list launchReasons. A check that cannot run is a named reason, never a pass.
  let limits = null, files = null, quota;
  const stateOf = (client, model) => states.get(model, client) || null;
  // One launch check per row answers both lists of the advice (the kernel list and the owner list).
  const once = f => { const seen = new Map(); return row => { if (!seen.has(row)) seen.set(row, f(row)); return seen.get(row); }; };
  const launchCheck = once(row => {
    try {
      limits ||= deps.catalog?.ok ? deps.catalog : adapter.loadCatalog({ repoRoot: root, now });
      if (!limits?.ok || !live || !Array.isArray(live.activeSeats)) return ['route-launch-check-unknown'];
      files ||= { ownerRules: loadOwnerRules(root), routing: require('../assign/task-routing.cjs').load(root) };
      if (quota === undefined) quota = request.reservationContext === undefined ? null : quotaContext(request.reservationContext);
      const seats = live.activeSeats, policy = live.policy || limits.seatPolicy || null;
      // A selection row keeps the identity the selection gave it; a row from a role rule derives it from its name.
      const route = { ...row, provider: row.provider || (row.model.includes('/') ? row.model.split('/')[0] : row.client), bankRoute: null,
        transport: row.transport || row.client, maker: row.maker || row.family, modelId: row.modelId || null };
      const limit = routeLimit(limits.routeLimits, route, policy, Date.parse(now));
      const pooled = { ...route, clientCap: limit.clientCap, routeCap: limit.routeCap, groups: limit.groups,
        capProvider: limit.capProvider, capExcludedProviders: limit.capExcludedProviders };
      const reasons = [];
      if (adapter.clientMissing(limits, row.client)) reasons.push('client-not-installed');
      if (limit.clientCap === 0 || limit.routeCap === 0 || limit.groups.some(g => g.cap === 0) || poolReached(pooled, seats)) reasons.push('route-cap-reached');
      if (limit.withdrawn) reasons.push('owner-client-withdrawn');
      // A route a role rule names has no selection row to carry the refusal of the lists: it is asked here like every other row.
      const refusal = adapter.listingRefusal(limits, row.client, row.model);
      if (refusal) reasons.push(refusal);
      const total = live.totalCap ?? policy?.total;
      if (Number.isInteger(total) && seats.length + 1 > total) reasons.push('total-seat-cap-reached');
      if (providerExcluded(limits.ownerRules, pooled)) reasons.push('owner-provider-excluded');
      reasons.push(...ownerFilter.filterRoutes([pooled], { ownerRules: files.ownerRules, role, mode, tier: frame.tier,
        ownerContext: { ...ownerContext, now, activeSeats: seats }, deferAlternatives: true,
        independence: { lineage: CONTROL_KEYS.flatMap(k => lineage[k] || []) } }).excluded.flatMap(e => e.reasons));
      if (['certifier', 'pre-reviewer'].includes(role) && policies().policy.reviewExcludedMakers.some(m => String(m).toLowerCase() === String(route.maker || '').toLowerCase())) reasons.push('add60');
      reasons.push(...require('../assign/task-routing.cjs').reasons(files.routing, pooled, { role, minutes: ownerContext?.taskFacts?.minutes, dimensions: ownerContext?.taskFacts?.dimensions || [], measured: measuredDuration }));
      if (isMiMo(pooled) && seats.some(isMiMo)) reasons.push('mimo-busy');
      const state = states.get(row.model, row.client);
      if (state?.available === false) reasons.push('route-unavailable');
      if (typeof state?.balanceUsd === 'number' && !(Number.isFinite(state.balanceUsd) && state.balanceUsd > 0)) reasons.push('route-no-balance');
      const preview = quota ? quotaPreview(quota, row, request.tokens, Date.parse(now)) : null;
      if (preview && !['allow', 'unverified'].includes(preview.status)) reasons.push(preview.reason);
      return [...new Set(reasons)];
    } catch { return ['route-launch-check-unknown']; }
  });
  // A selection row carries the availability reason of the engine's own clock (assign.cjs stateOf reads a state older than
  // its clock as unavailable: routeProofMaxAgeMs in assign mode, adviceRouteMaxAgeMs in advice), while a finished seat proves its
  // route to this decision for the longer advisory window (launch-route-proof MAX_AGE_MS) and a served probe for adviceRouteMaxAgeMs.
  // For a route this decision holds a proof of, the proof answers those reasons (a probe answers the clock alone),
  // as it does for the proved recommendation (proofConditions in recommendLaunch); the list still judges the route by the
  // live state of this decision (alive, stateOf, launchCheck), where a measured failure after the proof leaves no proof.
  const answeredByProof = new Set(['route-unavailable', 'route-proof-unknown', 'route-availability-unknown']);
  const proved = r => alive(r.client, r.model)
    ? { ...r, reasons: (r.reasons || []).filter(reason => reason !== 'route-unavailable' && !(proofOf.has(r.model, r.client) && answeredByProof.has(reason))) } : r;
  // The owner list asks two more questions. Is the route's proof unknown rather than failed: the projection puts a route without
  // a fresh proof, and with no measured failure, in adviceUnknown, and its client is one the registry declares (a client the
  // registry lacks is unavailable for that reason). Does an owner act declare the route: a plan or limit of the route record (with
  // the local overlay of the main checkout) tagged declared and fresh now; every declared field names its owner act by the record's
  // own grammar. No readable record declares nothing.
  const proofUnknown = (client, model) => {
    if (!adviceUnknown.has(`${client}:${model}`)) return false;
    limits ||= deps.catalog?.ok ? deps.catalog : adapter.loadCatalog({ repoRoot: root, now });
    const cfg = limits?.ok ? limits.registry?.clients?.[client] : undefined;
    return Boolean(cfg) && cfg.present !== false;
  };
  let pool = null;
  const ownerDeclared = (client, model) => {
    if (!pool) {
      pool = new ModelMap();
      try {
        const at = Date.parse(now), fresh = f => f?.tag === 'declared' && Date.parse(f.declaredAt) <= at && at < Date.parse(f.expiresAt);
        for (const r of require('../assign/launch-route-proof.cjs').recordFor(root, false).routes) if (fresh(r.fields.plan) || fresh(r.fields.limit)) pool.set(r.model, true, r.client);
      } catch { /* no readable route record */ }
    }
    return pool.has(model, client);
  };
  const list = require('../assign/choice-list.cjs');
  const rows = [...rawDecision.candidates || [], ...rawDecision.excluded || []].map(proved);
  const ctx = { role: frame.role, kind: frame.roundKind?.kind || 'work', tier: Number(String(frame.tier).slice(1)), rules,
    authorFamilies: [...readerFamilies], lineageKnown: !uncertainLineage, stateOf, alive, outcomes, priceOf, launchCheck,
    // The risk class and the provisional places of this decision: what a model without a benchmark score may be advised for.
    riskClass: frame.riskClass, placeOf: require('../assign/model-advice.cjs').placeLookup(modelAdvice),
    observe: deps.admission ? (row, reasons, refused) => {
      (deps.admission.choiceRows ||= []).push({ row, reasons, refused });
    } : undefined };
  // A route of an installed project that answered a probe and holds no finished seat (projectRouteStates, probeOnly) is refused by
  // the kernel proof rule like a route with nothing; the kernel list names the difference, so its reader sees which of the two it is.
  const probed = ModelMap.ofRoutes([...probeOnly].map(route => [route, true]));
  const kernelCheck = row => probed.has(row.model, row.client) ? [...launchCheck(row), 'route-probe-only'] : launchCheck(row);
  return list.advise(list.choices(rows, { ...ctx, launchCheck: kernelCheck }), list.choices(rows, { ...ctx, observe: undefined, list: 'owner', proofUnknown, ownerDeclared }), api.routePriority(rules));
}

// The route-independent model top of one launch. The author families come from the declared and the observed
// lineage; an unreadable catalog is a named reason with an empty top, never a launch failure.
// The identity of one author record (round rrd13, rrd12x F-1), the one resolver of every path: a model always resolves to
// its family; a family field and a model family that both resolve and disagree make the identity disputed, and a record
// with neither part resolvable is unresolvable. A part that is absent or names no known family gives nothing. A disputed
// or unresolvable author leaves the lineage of a reading role unknown; a disputed record still excludes both its families.
function authorIdentityOf(entry) {
  const ids = require('../../.ai/bin/lib/model-identity.cjs');
  const declared = typeof entry === 'string' ? 'UNKNOWN' : ids.declaredFamily(entry?.family);
  const model = ids.canonicalFamily(typeof entry === 'string' ? entry : entry?.model);
  if (declared !== 'UNKNOWN' && model !== 'UNKNOWN' && declared !== model) return { state: 'disputed', family: 'UNKNOWN', families: [declared, model] };
  const family = declared !== 'UNKNOWN' ? declared : model;
  return family === 'UNKNOWN' ? { state: 'unresolvable', family, families: [] } : { state: 'family', family, families: [family] };
}
function lineageFamilyOf(entry) {
  return authorIdentityOf(entry).family;
}
function authorFamiliesOf(lineage, { includeOperator = false } = {}) {
  return [...new Set([...lineage.author, ...lineage.fixer, ...(includeOperator ? lineage.operator || [] : [])]
    .flatMap(a => authorIdentityOf(a).families))];
}
// The author families a reading role must be independent of: the certifier also of the operator, the reviewer
// (assign role pre-reviewer) of the authors and fixers; an author role reads none here.
function readerFamiliesOf(lineage, role) {
  return ['certifier', 'pre-reviewer'].includes(role) ? authorFamiliesOf(lineage, { includeOperator: role === 'certifier' }) : [];
}
function routeFamilyOf(r) {
  const ids = require('../../.ai/bin/lib/model-identity.cjs');
  return [r.family, r.maker, r.modelId, r.model].map(v => ids.declaredFamily(v)).find(v => v !== 'UNKNOWN') || 'UNKNOWN';
}
// The name a client launches a listed model by. A pilot layer without the launch configuration keeps the listed name.
function launchName({ client, model }, catalog) {
  return fs.existsSync(LAUNCH_CONFIG_MODULE) ? require(LAUNCH_CONFIG_MODULE).launchModel(client, model, catalog) : model;
}
function adviseModels({ root, now, deps, role, frame, task, taskFacts, dimensions, lineage, lineageKnown, routeStates, adviceUnknown, operator, confirmModel }) {
  try {
    const catalog = deps.catalog || adapter.loadCatalog({ repoRoot: root, now });
    if (!catalog.ok) return { schema: 'model-advice/1', dimension: null, reason: catalog.reason || 'catalog-unavailable', ranked: [], excluded: [] };
    let ownerRules = null;
    try { ownerRules = loadOwnerRules(root); } catch { ownerRules = null; }
    const api = require('../assign/model-advice.cjs');
    const advice = api.rank(catalog, { role, frameRole: frame.role, dimension: frame.domain, tier: frame.tier,
      task: { kind: task.kind, ...(task.dimensions !== undefined ? { dimensions: task.dimensions } : {}), riskClass: frame.riskClass, failedRounds: task.failedRounds, superImportant: task.superImportant },
      taskFacts, taskDimensions: dimensions, authorFamilies: authorFamiliesOf(lineage, { includeOperator: role === 'certifier' }),
      lineageKnown, routeStates, adviceUnknown, ownerRules, now, policy: policies().policy });
    // The launched model and the confirmed one are read as canonical model identities of the catalog.
    const launched = operator?.client && operator?.model ? api.modelOf(catalog, operator.model, operator.client) : null;
    return { ...advice, ...(frame.scope ? { scope: frame.scope } : {}), actual: { client: operator?.client || null, model: operator?.model || null, modelId: launched,
        launch: launched && launchName(operator, catalog) },
      confirm: { given: typeof confirmModel === 'string' && confirmModel.length > 0, modelId: typeof confirmModel === 'string' && confirmModel ? api.modelOf(catalog, confirmModel, operator?.client) : null } };
  } catch { return { schema: 'model-advice/1', dimension: null, reason: 'model-advice-unavailable', ranked: [], excluded: [] }; }
}
// The model top of one recorded launch class: the frame (role, risk class, tier, dimension) and the author families of
// its stream give the top a launch of that class gets from the advice. Route states are only what the caller passes, so a
// reader of launch history replays the ranking without any route fact of today.
function modelTopForFrame(frame, facts = {}, deps = {}) {
  facts ??= {};
  const role = launchRole(frame);
  if (!role) return { schema: 'model-advice/1', dimension: null, reason: 'assignment-role-unknown', ranked: [], excluded: [] };
  const families = (facts.authorFamilies || []).map(family => ({ family }));
  return adviseModels({ root: deps.repoRoot || ASSIGN_ROOT, now: deps.now, deps, role, frame, taskFacts: facts,
    task: { kind: facts.kind || frame.kind || launchKind(frame), ...((facts.profile || frame.dimensions) ? { dimensions: facts.profile || frame.dimensions } : {}) }, dimensions: facts.dimensions || [], lineage: { author: families, fixer: [] },
    lineageKnown: facts.lineageKnown === true, routeStates: facts.routeStates || [], adviceUnknown: new Set(), operator: facts.operator || null, confirmModel: null });
}

// Spawn-time verification uses the catalog identity, current host slots, fresh
// route evidence and the same owner/lineage/quota constraints as selection.
function recheckLaunch(row, execution, deps = {}) {
  const now = deps.now ?? Date.now(), root = deps.repoRoot || execution.bankRoot || ASSIGN_ROOT;
  if (execution.bankPin) require('../assign/bank-snapshot.cjs').recheck(execution.bankRoot || root, execution.bankPin);
  // The spawn reads the launch journal the route gate reads (the journal of this repository, for its own checkout and
  // its linked worktrees: ownsLaunchJournal), so a fresh finished seat proves the route here as it does there.
  const launches = deps.launches !== undefined ? deps.launches : ownsLaunchJournal(root, deps.toolRoot)
    ? (deps.readLaunches || require('../operator-knowledge/launch-evidence.cjs').readLiveLaunches)() : [];
  const request = { ...execution.request, activeSeats: deps.activeSeats,
    routeStates: (deps.projectRouteStates || projectRouteStates)({ repo: root, launches }, new Date(now).toISOString(), true) };
  if (!request.task || !Array.isArray(request.activeSeats)) S.fail('execution-facts-unavailable');
  const index = layerIndex(loadLayer(root, new Date(now).toISOString()));
  const identity = index.get(`${row.client}\u0000${row.model}`);
  if (!identity) S.fail('route-unknown');
  const canonical = { ...row, ...identity };
  const lineage = CONTROL_KEYS.flatMap(k => request.lineage[k]);
  checkRoute({ index, request, row: canonical, role: execution.decision.role, tier: execution.decision.tier,
    riskClass: request.task.riskClass, lineage, chosen: [], activeSeats: [], now,
    ownerContext: { ...deps.ownerContext, taskFacts: { ...deps.ownerContext?.taskFacts, ...execution.taskFacts } },
    eligibleRoutes: execution.decision.candidates || [], policyRoot: root });
  if (poolReached(canonical, request.activeSeats)) S.fail('route-cap-reached');
  const quota = quotaPreview(quotaContext(request.reservationContext), canonical, request.tokens, now);
  if (quota.status !== 'allow') S.fail(quota.reason || 'quota-unverified');
  const proof = request.routeStates.find(s => s.client === row.client && s.model === row.model);
  return { ok: true, routeRecheck: { recordSha256: proof.proofSha256, at: new Date(now).toISOString(), servedModelProof: true } };
}

module.exports = { machineId, readOperatorJson, loadLayer, layerIndex, poolReached, checkRoute, verifyDecision, validateDraft, recommendLaunch, recheckLaunch, liveWrapperEnd, modelTopForFrame, ownsLaunchJournal,
  fillContract, choosePairRows, ensureFeedbackRoot, preflightSeat, appendWithRetry, recordAssignmentSeats, recordDeviation,
  recordSeatOutcome, assignmentLines, prepareLaunch, executePrepared, buildTaskRequest, projectRouteStates, kitActiveSeats, isMiMo, ASSIGN_ROLES, KINDS };
