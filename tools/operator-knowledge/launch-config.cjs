'use strict';
// Public repository launch data only. Never read a client's private settings or login.
const fs = require('node:fs');
const path = require('node:path');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const { modelName } = require('../../.ai/bin/access/clients.cjs');
const ROOT = path.resolve(__dirname, '../..');
const fail = code => { throw Error(code); };
function read(root, rel) {
  const file = path.join(root, rel);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  const got = safe.readFileGuarded(root, file);
  if (!got.ok || got.bytes.length > 4 * 1024 * 1024) fail('LAUNCH_CONFIG_UNREADABLE');
  const decoded = text.decode(got.bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
  if (!decoded.ok) fail('LAUNCH_CONFIG_ENCODING');
  try {
    const value = text.parseJsonUnique(decoded.text);
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('LAUNCH_CONFIG_JSON');
    return value;
  } catch { fail('LAUNCH_CONFIG_JSON'); }
}
function load(root = ROOT) {
  return { policy: read(root, 'docs/ops/routes/POLICY.json') || {}, registry: read(root, '.ai/docs/clients.json') || {} };
}
function launchModel(client, model, config) {
  const entry = Object.hasOwn(config.registry.clients || {}, client) ? config.registry.clients[client] : {};
  return Array.isArray(entry.models) && entry.models.includes(model) && Object.hasOwn(entry.launchAliases || {}, model)
    ? entry.launchAliases[model] : model;
}
// Native rows own the provider; the client table adds all other launchable spellings.
// A configured model is never inferred from another provider's catalog basename.
function models(client, config = load(), { cardOnly = false } = {}) {
  const native = (config.policy.native || []).filter(r => r.client === client);
  const entry = Object.hasOwn(config.registry.clients || {}, client) ? config.registry.clients[client] : {};
  const card = (entry.models || []).map(name => launchModel(client, name, config));
  const rows = new Map();
  const add = (name, declared) => {
    const model = launchModel(client, name, config);
    const provider = declared?.provider || (model.includes('/') ? model.split('/')[0] : config.policy.clients?.[client]?.provider || client);
    if (!modelName(model) || !modelName(provider)) fail('LAUNCH_CONFIG_MODEL_INVALID');
    if (model.includes('/') && model.split('/')[0] !== provider) fail('LAUNCH_CONFIG_PROVIDER_MISMATCH');
    const old = rows.get(model);
    if (old && old.provider !== provider) fail('LAUNCH_CONFIG_PROVIDER_MISMATCH');
    rows.set(model, { client, model, provider, reasoning: declared?.reasoning || old?.reasoning || 'default',
      ...(declared?.routeId ? { routeId: declared.routeId } : old?.routeId ? { routeId: old.routeId } : {}),
      ...(cardOnly ? { configured: Boolean(declared) } : {}) });
  };
  for (const r of native) if (!cardOnly || card.includes(launchModel(client, r.model, config))) add(r.model, r);
  for (const name of entry.models || []) if (!rows.has(launchModel(client, name, config))) add(name);
  return [...rows.values()];
}
function resolve(route, config = load()) {
  const configured = models(route.client, config);
  if (!configured.length) return { ...route }; // no launch configuration: retain the row
  const model = launchModel(route.client, route.model, config);
  const found = configured.find(r => r.model === model);
  // These clients own open provider catalogs. Their registry card is a sample,
  // while the existing client adapter validates the exact provider/model pair.
  if (!found && ['kilo', 'cline', 'opencode'].includes(route.client)) return { ...route };
  if (!found) fail('LAUNCH_MODEL_UNKNOWN');
  if (route.provider && route.provider !== found.provider) fail('LAUNCH_CONFIG_PROVIDER_MISMATCH');
  return { ...route, model: found.model, provider: found.provider };
}
function checkRows(rows, clients, config = load(), options = {}) {
  for (const client of clients) {
    const expected = models(client, config, options);
    if (!expected.length && !options.cardOnly) continue;
    const actual = rows.filter(r => r.route === client);
    const seen = new Set();
    for (const row of actual) {
      if (!expected.some(r => r.model === row.routeModel && r.provider === row.provider)) fail('LAUNCH_BANK_FOREIGN_MODEL');
      if (seen.has(row.routeModel)) fail('LAUNCH_BANK_DUPLICATE_MODEL');
      seen.add(row.routeModel);
    }
    if (seen.size !== expected.length) fail('LAUNCH_BANK_MODEL_MISSING');
  }
  return true;
}
function checkState(record, rows, clients, config = load()) {
  for (const client of clients) {
    const expected = models(client, config);
    if (!expected.length) continue;
    const routes = record.routes.filter(r => r.client === client);
    if (routes.length !== expected.length) fail('LAUNCH_STATE_IDENTITY_MISMATCH');
    for (const model of expected) {
      const found = routes.filter(r => r.model === model.model);
      const bank = rows.find(r => r.route === client && r.routeModel === model.model);
      if (found.length !== 1 || model.routeId && found[0].id !== model.routeId
          || !bank || bank.probe?.id !== found[0].id) fail('LAUNCH_STATE_IDENTITY_MISMATCH');
    }
  }
  return true;
}
// Add only exact maker declarations for spellings actually published by the
// catalog. No provider prefix or approximate model name establishes lineage.
function familyTable(table, registry, spellings) {
  const next = structuredClone(table);
  const declared = new Map();
  for (const entry of Object.values(registry.clients || {})) for (const [label, names] of Object.entries(entry.makers || {})) {
    const matches = next.families.filter(r => r.maker === label || (r.labels || []).includes(label));
    if (matches.length > 1) fail('LAUNCH_FAMILY_CONFLICT');
    const maker = matches[0]?.maker || label;
    for (const name of names) {
      if (declared.has(name) && declared.get(name) !== maker) fail('LAUNCH_FAMILY_CONFLICT');
      declared.set(name, maker);
    }
  }
  for (const spelling of [...new Set(spellings)].sort()) {
    const maker = declared.get(spelling);
    if (!maker) continue;
    const known = next.families.find(r => r.models.includes(spelling));
    if (known) { if (known.maker !== maker) fail('LAUNCH_FAMILY_CONFLICT'); continue; }
    const family = next.families.find(r => r.maker === maker);
    if (!family) fail('LAUNCH_FAMILY_UNKNOWN');
    family.models.push(spelling);
  }
  return next;
}
module.exports = { ROOT, load, launchModel, models, resolve, checkRows, checkState, familyTable };
