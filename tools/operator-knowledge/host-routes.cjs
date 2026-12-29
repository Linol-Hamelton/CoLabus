'use strict';
// Host registry identities share the existing probe writer and strict state reader.
// No machine inventory, authentication, client execution or persistent seed here.
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const rs = require('./route-state.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const registryReader = require('../../.ai/bin/lib/client-registry.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const HOST_PROBE_SOURCE = 'host-registry-explicit-probe';
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const rootKey = root => process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
const routeId = (client, model, root) => 'host-' + digest([rootKey(root), client, model]).slice(0, 40);
const proofCommand = (client, model, root) => `node tools/operator-knowledge/refresh.cjs --host-registry --probe --route ${routeId(client, model, root)}`
  + (require('./live-policy.cjs').SCARCE_CLIENTS.includes(client) ? ' --force-scarce' : '');
// Installed hosts have no source bank economics. Host billing remains unknown.
function billingFor() { return () => 'unknown'; }
const billing = (client, model, root = path.resolve(__dirname, '../..')) => billingFor(root)(client, model);
function registry(root) {
  return registryReader.read(undefined, root, registryReader.validateRegistry);
}
function seed(record, clients, root) {
  const result = structuredClone(record);
  const economics = billingFor(root);
  for (const [client, cfg] of Object.entries(clients.clients)) {
    if (cfg.present !== true) continue;
    for (const model of cfg.models || []) {
      const id = routeId(client, model, root);
      const existing = result.routes.find(r => r.id === id);
      if (existing) {
        if (existing.client !== client || existing.model !== model)
          throw new rs.Refusal('ROUTE_CHANGED', 'repair the mismatched host ID row in the route-state seed from .ai/docs/clients.json, then rerun the same refresh command');
        if (existing.billing !== economics(client, model)) {
          existing.billing = economics(client, model);
          // A measurement of the former economic identity cannot renew a plan.
          delete existing.fields.probe;
        }
        continue;
      }
      result.routes.push({ id, client, model, billing: economics(client, model), concurrencyCap: 1,
        roles: ['author', 'certifier'], rules: [], requiredDeclared: ['plan'], fields: {} });
    }
  }
  return rs.assertRecord(result, rs.loadSchema());
}
function load(root, clients, file = path.join(root, 'docs/ops/route-state.json')) {
  const schemaFile = path.join(root, 'docs/ops/route-state.schema.json');
  const guard = safe.realInside(root, file, { refuseHardlinks: true });
  if (!guard.ok) throw Error('host-route-state-path');
  const base = guard.exists ? rs.loadCommittedRecord(file, { schemaFile })
    : { schema: 'route-state/1', generatedAt: '2026-12-15T00:00:00.000Z', routes: [] };
  const result = seed(base, clients, root);
  const local = rs.localRecordFile(file);
  const localGuard = safe.realInside(root, local, { refuseHardlinks: true });
  if (!localGuard.ok) throw Error('host-route-state-path');
  if (!localGuard.exists) return result;
  const saved = rs.loadCommittedRecord(local, { schemaFile });
  for (const old of saved.routes) {
    const current = result.routes.find(r => r.id === old.id && r.client === old.client && r.model === old.model
      && r.id === routeId(r.client, r.model, root));
    if (current && old.billing !== current.billing) {
      // Repair our generated label while keeping owner declarations and their
      // original times. Only the probe of the former billing is invalidated.
      old.billing = current.billing;
      delete old.fields.probe;
    }
  }
  return rs.mergeLocal(result, saved);
}
function states(root, clients, now, role) {
  const record = load(root, clients);
  const live = require('./launch-evidence.cjs');
  const paths = require('../../.ai/bin/repo-paths.cjs');
  const launchDir = path.join(root, ...paths.CATALOG_LAUNCHES), runtimeDir = path.join(root, '.ai/runtime');
  const files = [];
  for (const dir of [launchDir, path.join(launchDir, 'pending'), path.join(runtimeDir, 'launch-record-pending')]) {
    if (!fs.existsSync(dir)) continue;
    const g = safe.realInside(root, dir, { refuseHardlinks: true });
    if (!g.ok) throw Error('host-launch-path');
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.jsonl'))) files.push(path.join(dir, name));
  }
  const launches = files.length ? live.readLiveLaunches(files, { runtimeDir, dropFixtures: true }) : [];
  const views = rs.stateAt(record, rs.isoOf(now), { launches, economicAdvisory: true,
    ...(role === 'certifier' ? { purpose: 'certification' } : {}) });
  return r => {
    const stored = record.routes.find(s => s.id === routeId(r.client, r.model, root));
    const view = views.routes.find(s => s.id === stored?.id);
    // Explicit, single-route host bootstrap can measure a scarce client before
    // its first work launch. Existing launches always retain their precedence.
    const probe = stored?.fields.probe;
    // The seeded-route writer's cached launch marker is not a host bootstrap.
    // A real joined launch has source=launch and retains its normal precedence.
    if (view?.evidence?.source === 'probe' && probe?.source === 'launch-journal'
        && require('./live-policy.cjs').SCARCE_CLIENTS.includes(stored.client)) return undefined;
    if (!view?.evidence && view?.reasons.every(reason => reason === 'LAUNCH_MISSING') &&
        probe?.source === HOST_PROBE_SOURCE && view.fields.probe?.effective) {
      const mismatch = require('./launch-identity.cjs').certificationProblem(stored, probe.value);
      return { available: probe.value.ok === true && !mismatch, probeOk: probe.value.ok === true,
        at: probe.measuredAt, servedModel: probe.value.served, balanceUsd: null };
    }
    if (!view?.evidence) return undefined;
    return { available: view.state === 'ok', probeOk: view.evidence.ok === true,
      at: view.evidence.at, servedModel: view.evidence.servedModel, balanceUsd: null };
  };
}
function overlay(ladder, clients) {
  return { ...ladder, routes: ladder.routes.map(r => {
    if (r.contract || r.billing !== 'subscription') return r;
    const client = r.limitGroup, cfg = clients.clients[client];
    if (cfg?.present !== true || !cfg.models?.includes(r.model)) return r;
    const values = cfg.effort?.values;
    const efforts = Array.isArray(values) ? (r.efforts.every(e => e === 'unknown')
      ? EFFORT_ORDER.filter(e => values.includes(e)).reverse() : r.efforts.filter(e => values.includes(e)))
      : r.efforts.filter(e => e === 'unknown');
    if (!efforts.length) return r;
    let native;
    try {
      native = typeof cfg.path === 'string' && path.isAbsolute(cfg.path) &&
        (/\.exe$/i.test(cfg.path) || process.platform !== 'win32' && path.extname(cfg.path) === '')
        ? { file: cfg.path, prefix: [] }
        : require('../operator/routes.cjs').resolveClient(client, process.env);
    } catch { native = null; }
    if (!native || !Array.isArray(native.prefix) || native.prefix.length > 1)
      return { ...r, advisory: `install the registered ${client} native CLI, then rerun the cascade` };
    return { ...r, efforts, contract: { route: { client, transport: cfg.transport || client, model: r.model,
      executable: native.file, ...(native.prefix.length ? { entry: native.prefix[0] } : {}),
      ...(efforts[0] !== 'unknown' ? { effort: efforts[0] } : {}) } } };
  }) };
}
function forRoot(ladder, root) {
  try { return overlay(ladder, registry(root)); }
  catch { return ladder; } // Advice stays unbound when the host registry is absent or refused.
}
module.exports = { HOST_PROBE_SOURCE, routeId, proofCommand, billing, billingFor, registry, seed, load, states, overlay, forRoot };
