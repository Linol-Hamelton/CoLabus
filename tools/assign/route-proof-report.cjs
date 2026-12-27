'use strict';
// Read-only inventory of the registered working pool and its advisory route proofs.
const fs = require('node:fs');
const path = require('node:path');
const paths = require('../../.ai/bin/repo-paths.cjs');
const live = require('../operator-knowledge/launch-evidence.cjs');
const proof = require('./launch-route-proof.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const key = model => { const k = identity.canonicalModel(model); return k === 'UNKNOWN' ? model : k; };
function report({ registry, record, launches, now }) {
  const time = Date.parse(now);
  if (!Number.isFinite(time)) throw Error('invalid-report-time');
  const models = new Map();
  const tuples = Object.entries(registry.clients).flatMap(([client, entry]) => (entry.models || []).map(model => ({ client, model })));
  // A declared alternate transport is visible even when the client registry
  // lists the model only on its native route. Inventory is never permission.
  for (const { client, model } of record.routes) {
    if (!tuples.some(r => r.client === client && r.model === model)) tuples.push({ client, model });
  }
  for (const { client, model } of tuples) {
    const id = key(model);
    if (!models.has(id)) models.set(id, { model: id, routes: [] });
    const routes = record.routes.filter(r => r.client === client && key(r.model) === id);
    if (!routes.length) models.get(id).routes.push({ client, model, state: 'missing', ageMs: null, reason: 'route-row-missing' });
    for (const route of routes) {
      if (models.get(id).routes.some(r => r.client === client && r.model === route.model && r.routeId === route.id)) continue;
      const projection = proof.project({ routes: [route] }, launches, now)[0];
      const history = launches.map(l => live.evidenceOf(l, route, { purpose: 'advice', requireSuccess: true }))
        .filter(e => e && Date.parse(e.at) <= time).sort(live.newestFirst);
      const evidence = projection.evidence || history.find(e => !e.unknown) || history[0];
      const probe = route.fields.probe;
      const knownProbe = probe?.tag === 'measured' && Date.parse(probe.measuredAt) <= time && Date.parse(probe.value.at) <= time;
      const blockedByProbe = knownProbe && probe.value.ok === false && (!evidence || Date.parse(probe.measuredAt) >= Date.parse(evidence.at));
      const at = blockedByProbe ? probe.measuredAt : evidence?.at || (knownProbe ? probe.value.at : null);
      const ageMs = at ? time - Date.parse(at) : null;
      const state = blockedByProbe ? 'failed' : projection.usable ? 'proved' : evidence && !evidence.ok && !evidence.unknown ? 'failed'
        : ageMs !== null && ageMs > proof.MAX_AGE_MS ? 'stale' : 'unproved';
      models.get(id).routes.push({ client, model: route.model, routeId: route.id, state, at, ageMs,
        servedModel: evidence?.servedModel || null,
        reason: blockedByProbe ? 'PROBE_FAILED' : projection.usable ? null : evidence?.reason || evidence?.identityProblem || 'proof-or-declaration-unavailable' });
    }
  }
  return { schema: 'model-route-proof-report/1', generatedAt: new Date(time).toISOString(),
    models: [...models.values()].sort((a, b) => a.model.localeCompare(b.model)) };
}
function load(root, now) {
  const journal = paths.launchesDir(root, {}), runtime = paths.runtimeDir({}, root);
  const files = [];
  if (fs.existsSync(journal)) {
    const names = fs.readdirSync(journal).filter(n => /^LAUNCHES-.*\.jsonl$/.test(n)).sort();
    if (!names.length && fs.existsSync(path.join(journal, 'LAUNCHES.jsonl'))) names.push('LAUNCHES.jsonl');
    files.push(...names.map(n => path.join(journal, n)));
  }
  for (const dir of [paths.pendingDir({}, root), path.join(runtime, 'launch-record-pending')]) {
    if (fs.existsSync(dir)) files.push(...fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort().map(n => path.join(dir, n)));
  }
  return { registry: JSON.parse(fs.readFileSync(path.join(root, '.ai/docs/clients.json'), 'utf8')),
    record: proof.recordFor(root, false), launches: live.readLiveLaunches([...new Set(files)], { runtimeDir: runtime }), now };
}
function main(argv, deps = {}) {
  try {
    let root = path.resolve(__dirname, '../..'), now = new Date().toISOString(), json = false;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--json') json = true;
      else if (['--root', '--at'].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
        if (argv[i] === '--root') root = path.resolve(argv[++i]); else now = argv[++i];
      } else throw Error('usage: route-proof-report.cjs [--json] [--root PATH] [--at ISO]');
    }
    const result = report((deps.load || load)(root, now));
    const out = deps.say || console.log;
    if (json) out(JSON.stringify(result, null, 2));
    else for (const m of result.models) {
      out(`MODEL ${m.model}`);
      for (const r of m.routes) out(`  ${r.client}:${r.model} state=${r.state} ageMs=${r.ageMs ?? 'unknown'} reason=${r.reason || 'none'}`);
    }
    return 0;
  } catch (e) { (deps.error || console.error)(e.message); return 2; }
}
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
module.exports = { report, load, main };
