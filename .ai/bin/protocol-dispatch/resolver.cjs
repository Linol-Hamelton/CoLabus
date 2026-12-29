'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { getRepoRoot, gitIn } = require('./procfs.cjs');
const { loadRegistry, loadDispatch } = require('./registry.cjs');
const { independenceOf } = require('../lib/selection-constraints.cjs');
const ownerFilter = require('../lib/selection-owner.cjs');
const { provenanceHashes } = require('../lib/selection-metrics.cjs');

// An adapter diagnostic is not a usable recommendation. Require a closed
// positive result shape and an admitted, qualified primary before changing source.
const selectionObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const selectionId = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/+~-]{0,159}$/.test(v);
const selectionRoute = r => selectionObject(r) && r.qualified === true && selectionId(r.id)
  && selectionId(r.client) && selectionId(r.model) && selectionId(r.modelId)
  && ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(r.effort)
  && ['workhorse', 'second', 'flagship'].includes(r.class) && (r.score === null || typeof r.score === 'number' && Number.isFinite(r.score) && r.score >= 0 && r.score <= 1)
  && (r.price?.perTask === null || typeof r.price?.perTask === 'string' && /^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(r.price.perTask))
  && Array.isArray(r.excluded) && r.excluded.length === 0;
function selectionProblem(result) {
  if (!selectionObject(result) || typeof result.ok !== 'boolean') return 'selection-result-malformed';
  if (result.ok === false) return typeof result.reason === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(result.reason) ? result.reason : 'selection-result-malformed';
  // A bank older than its window gives advice only; the resolver never takes a route from it.
  if (result.bank?.state === 'stale') return 'bank-stale';
  if (result.source !== 'selection' || result.selection !== 'resolver' || !Array.isArray(result.candidates) || !Array.isArray(result.admissible) || !Array.isArray(result.substitutes)) return 'selection-result-malformed';
  if (result.primary === null && result.admissible.length === 0 && result.substitutes.length === 0 && result.reason === 'selection-no-qualified-route') return 'selection-no-qualified-route';
  if (result.reason !== 'selection-ranked' || !selectionRoute(result.primary) || !result.substitutes.every(selectionRoute)) return 'selection-result-malformed';
  const named = [result.primary, ...result.substitutes];
  if (new Set(named.map(r => r.id)).size !== named.length || !named.every(r => result.admissible.includes(r) && result.candidates.includes(r))) return 'selection-result-malformed';
  return null;
}
function selectionFallbackOf(result, reason) {
  return { reason, hashes: provenanceHashes(result?.hashes) };
}

function ownerSelection(result, slot, opts) {
  const pool = ownerFilter.filterRoutes(result.candidates, { ...opts, tier: slot.floor, role: slot.role,
    stageKind: slot.stageKind, independence: slot.independence });
  const allowed = new Set(pool.allowed);
  const admissible = result.admissible.filter(r => allowed.has(r));
  const primary = admissible[0] || null;
  return { ...result, candidates: pool.allowed, admissible, primary,
    substitutes: admissible.slice(1, 1 + (slot.substitutes ?? 2)),
    excluded: [...result.excluded || [], ...pool.excluded.map(e => ({ ...e.route, qualified: false, excluded: e.reasons, reasons: e.reasons }))],
    reason: primary ? result.reason : 'selection-no-qualified-route',
    terminal: primary ? result.terminal : 'no-admissible-rung' };
}

function computePins(slot, dispatchPath, repoRoot = getRepoRoot()) {
  let head = '';
  try {
    const r = gitIn(repoRoot, ['rev-parse', 'HEAD']);
    head = (r.stdout || '').trim();
  } catch {}
  if (!head || !/^[0-9a-f]{40}$/.test(head)) {
    head = '0000000000000000000000000000000000000000';
  }

  const launchFull = path.resolve(repoRoot, slot.launch);
  let launchSha256 = '';
  if (fs.existsSync(launchFull)) {
    launchSha256 = crypto.createHash('sha256').update(fs.readFileSync(launchFull)).digest('hex');
  }

  const dispatchFull = path.resolve(repoRoot, dispatchPath);
  let dispatchVersion = '';
  if (fs.existsSync(dispatchFull)) {
    dispatchVersion = crypto.createHash('sha256').update(fs.readFileSync(dispatchFull)).digest('hex');
  }

  const copyInHashes = {};
  if (Array.isArray(slot.copyIn)) {
    for (const c of slot.copyIn) {
      const full = path.resolve(repoRoot, c);
      if (fs.existsSync(full)) {
        copyInHashes[c] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  }

  return {
    head,
    launchFile: slot.launch.replace(/\\/g, '/'),
    launchSha256,
    roleSha256: null,
    corpusHash: null,
    dispatchVersion,
    copyInHashes
  };
}

function verifyPins(pins, slot, dispatchPath, repoRoot = getRepoRoot()) {
  if (!pins) return { ok: false, reason: 'pins-missing' };
  const current = computePins(slot, dispatchPath, repoRoot);
  if (current.launchSha256 !== pins.launchSha256) {
    return { ok: false, reason: `pin-changed ${slot.launch.replace(/\\/g, '/')}` };
  }
  if (current.dispatchVersion !== pins.dispatchVersion) {
    return { ok: false, reason: `pin-changed ${dispatchPath.replace(/\\/g, '/')}` };
  }
  if (pins.copyInHashes) {
    for (const [p, h] of Object.entries(pins.copyInHashes)) {
      if (current.copyInHashes[p] !== h) {
        return { ok: false, reason: `pin-changed ${p.replace(/\\/g, '/')}` };
      }
    }
  }
  return { ok: true };
}

// Keep the positional argument for existing callers. Only an explicit route can run.
function resolveSlot(slot, _unused, registry = {}, opts = {}) {
  if (!Object.hasOwn(opts, 'ownerRules')) opts = { ...opts, requireOwnerRules: true };
  if (opts.ownerRepoRoot) opts = { ...opts, repoRoot: opts.ownerRepoRoot };
  if (slot.route) {
    const ownerPool = ownerFilter.filterRoutes([slot.route, ...(slot.fallback || [])], { ...opts,
      tier: slot.floor, role: slot.role, stageKind: slot.stageKind, independence: slot.independence });
    const available = route => !registry.clients || (Object.hasOwn(registry.clients, route.client) && registry.clients[route.client].present === true);
    const unavailable = ownerPool.allowed.filter(route => !available(route));
    const primaryAllowed = ownerPool.allowed.includes(slot.route) && available(slot.route);
    return {
      selection: 'owner',
      ladderSnapshot: null,
      primary: primaryAllowed ? slot.route : null,
      substitutes: primaryAllowed ? (slot.fallback || []).filter(r => ownerPool.allowed.includes(r) && available(r)).slice(0, 2) : [],
      excluded: [...ownerPool.excluded.map(e => ({ client: e.route.client, model: e.route.model, reason: e.reasons[0], reasons: e.reasons })),
        ...unavailable.map(r => ({ client: r.client, model: r.model, reason: 'CLIENT_UNAVAILABLE', reasons: ['CLIENT_UNAVAILABLE'] }))],
      skipped: [],
      unverified: [],
      approval: slot.approval || null,
      shortfall: null,
      admissible: primaryAllowed ? [slot.route] : [],
      ladderVersion: null,
      candidates: [],
      reason: primaryAllowed ? 'owner-route' : !available(slot.route) ? 'CLIENT_UNAVAILABLE' : ownerPool.excluded.find(e => e.route === slot.route).reasons[0],
      makerOrder: null,
      roleRule: null,
      stopQuestion: null,
      terminal: primaryAllowed ? null : 'no-admissible-rung'
    };
  }

  independenceOf(slot.independence);
  return selectionAnswer(slot, opts);
}

function selectionAnswer(slot, opts) {
  let result, problem;
  try {
    const adapter = opts.selectionAdapter || require('../../../tools/assign/selection-adapter.cjs');
    result = adapter.recommend(slot, opts);
    problem = selectionProblem(result);
    const selected = problem === null ? ownerSelection(result, slot, opts) : null;
    if (result?.ok && Array.isArray(result.candidates)) opts.observeAdmission?.(result.candidates, selected);
    if (selected) {
      return { ...selected, ladderVersion: null, ...(selected.primary ? {} : {
        selectionFallback: selectionFallbackOf(result, selected.reason) }) };
    }
    return selectionRefusal(problem, result);
  } catch { return selectionRefusal('selection-unavailable'); }
}

function selectionRefusal(reason, result) {
  // An answered selection without a qualified route keeps the causes the adapter named; every other refusal has none to trust.
  const causes = name => reason === 'selection-no-qualified-route' && Array.isArray(result?.[name]) ? result[name].filter(selectionObject) : [];
  return { selection: 'resolver', source: 'selection', reason, primary: null, substitutes: [], candidates: [],
    admissible: [], excluded: causes('excluded'), skipped: causes('skipped'), unverified: causes('unverified'), terminal: 'no-admissible-rung', ladderVersion: null,
    selectionFallback: selectionFallbackOf(result, reason) };
}

function resolveCommand(dispatchFile, slotId, opts = {}) {
  const repoRoot = getRepoRoot(opts, true);
  const ownerRepoRoot = getRepoRoot(opts, true);
  const registry = loadRegistry(opts.registry, repoRoot);

  const dispatch = loadDispatch(dispatchFile);
  const slots = dispatch.slots || dispatch.jobs;
  const slot = slots.find(s => s.id === slotId);
  if (!slot) {
    console.log(`ERROR reason=slot-not-found slot=${slotId}`);
    return 2;
  }

  const res = resolveSlot(slot, null, registry, { ...opts, repoRoot, ownerRepoRoot });

  if (res.primary) {
    console.log(`RESOLVE slot=${slot.id} primary=${res.primary.client}:${res.primary.model || ''} effort=${res.primary.effort || '-'}`);
    for (let i = 0; i < res.substitutes.length; i++) {
      const sub = res.substitutes[i];
      console.log(`SUBSTITUTE n=${i + 1} route=${sub.client}:${sub.model || ''} effort=${sub.effort || '-'}`);
    }
  }

  const route = r => `route=${r.client || '-'}:${r.model || '-'} effort=${r.effort || '-'}`;
  for (const e of res.excluded) {
    const reasons = e.excluded?.length ? e.excluded : e.reasons?.length ? e.reasons : [e.reason || '-'];
    console.log(`EXCLUDED ${route(e)} reason=${e.reason || reasons[0]} reasons=${reasons.join(',')}`);
  }
  for (const s of res.skipped || []) {
    const reason = s.reasons?.find(r => r.startsWith('route-')) || s.reason || '-';
    console.log(`SKIPPED ${route(s)} reason=${reason}`);
  }
  for (const u of res.unverified || []) {
    const constraint = u.constraint || [...(u.excluded || []), ...(u.reasons || [])].join(',') || 'unqualified';
    console.log(`UNVERIFIED ${route(u)} constraint=${constraint}`);
  }

  if (!res.primary) {
    console.log(`ASK_OWNER reason=${res.reason}`);
    return 1;
  }

  return 0;
}

// ---- recording mode (shadow): PROTO-DEC-0143 item 3 keeps selection with the operator until the owner's switch ----
// A launcher calls shadowResolve BEFORE it starts the client, with the role and the task class (floor tier) it states and the
// operator's own choice. The result is what the resolver WOULD choose; it is recorded next to the launch and changes nothing in
// the launch. It never throws: any failure becomes resolver.error (task-class-missing, resolver-error). Liveness
// probes are skipped (probe: skipped): a shadow call starts no client process.
function routeOf(r) {
  if (!r) return null;
  return { maker: r.maker || r.provider || null, client: r.client, model: r.model || null, effort: r.effort || null, tier: r.tier || (Array.isArray(r.tiers) && r.tiers.length ? Math.max(...r.tiers) : null), id: r.rung || r.id,
    ...(Object.hasOwn(r, 'modelId') ? { modelId: r.modelId, class: r.class, score: r.score, dimension: r.dimension, price: r.price, budget: r.budget, qualified: r.qualified, reasons: r.reasons, excluded: r.excluded } : {}) };
}

function launchLine(tuple = {}) {
  return `Launch: model=${tuple.model || 'unknown'} effort=${tuple.effort || 'unknown'} client=${tuple.client || 'unknown'}`;
}

function resolverLine(shadow) {
  const r = (shadow && shadow.resolver) || {};
  const c = r.choice;
  const choice = c ? `${c.client}:${c.model} effort=${c.effort || 'unknown'}` : 'none';
  return `Resolver: choice=${choice} reason=${r.error ? `error:${r.error}` : (r.reason || r.terminal || '-')} task-class=${(shadow && shadow.taskClass) || '-'} ladder=${r.ladderVersion || '-'}${r.source === 'selection' ? ` source=${r.source}${r.catalogVersion ? ` catalog=${r.catalogVersion}` : ''}` : ''}`;
}

function shadowResolve(input = {}, opts = {}) {
  const op = input.operator || {};
  const out = {
    schema: 'resolver-shadow/1',
    role: input.role || null,
    taskClass: input.tier || null,
    stageKind: input.stageKind || 'other',
    probe: 'skipped',
    operator: { client: op.client || null, model: op.model || null, effort: op.effort || null },
    resolver: null
  };
  try {
    if (typeof input.tier !== 'string' || !/^T[1-9]$/.test(input.tier)) {
      out.resolver = { choice: null, substitutes: [], candidates: [], reason: null, ladderVersion: null, error: 'task-class-missing' };
    } else {
      const repoRoot = opts.repoRoot || path.resolve(__dirname, '..', '..', '..');
      const slot = { id: `shadow-${input.name || 'launch'}`, launch: 'shadow', role: input.role || 'unknown', floor: input.tier, stageKind: out.stageKind, substitutes: 2, ...(input.dimension ? { dimension: input.dimension } : {}), ...(input.tokens ? { tokens: input.tokens } : {}), ...(input.independence !== undefined ? { independence: input.independence } : {}) };
      independenceOf(slot.independence);
      const res = selectionAnswer(slot, { ...opts, repoRoot, ...(opts.observeAdmission ? { admission: true } : {}) });
      out.resolver = { choice: routeOf(res.primary), substitutes: res.substitutes.map(routeOf), candidates: res.candidates.map(routeOf),
        reason: res.reason, terminal: res.terminal, ladderVersion: null, source: 'selection',
        catalogVersion: res.catalogVersion || null, hashes: res.hashes || {},
        ...(res.selectionFallback ? { selectionFallback: res.selectionFallback } : {}) };
    }
  } catch (e) {
    out.resolver = { choice: null, substitutes: [], candidates: [], reason: null, ladderVersion: null, error: 'resolver-error',
      detail: /^[A-Z][A-Z0-9_]{0,39}$/.test(e?.code || '') ? e.code : 'selection-unavailable' };
  }
  Object.assign(out.resolver, { source: 'selection', catalogVersion: out.resolver.catalogVersion || null, hashes: out.resolver.hashes || {} });
  out.launchLines = [launchLine(out.operator), resolverLine(out)];
  return out;
}

module.exports = { resolveSlot, resolveCommand, computePins, verifyPins, shadowResolve, launchLine };
