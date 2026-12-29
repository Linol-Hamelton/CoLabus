'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const root = path.resolve(__dirname, '..');
if (process.env.PRODSEL_MUTATION) {
  const m = JSON.parse(fs.readFileSync(process.env.PRODSEL_MUTATION, 'utf8'));
  const native = Module._extensions['.cjs'] || Module._extensions['.js'];
  Module._extensions['.cjs'] = (mod, file) => {
    if (file !== path.join(root, m.file)) return native(mod, file);
    const source = fs.readFileSync(file, 'utf8');
    if (m.entry) mod._compile(source + `\nmodule.exports.${m.entry} = undefined;\n`, file);
    else { assert.ok(source.includes(m.from)); mod._compile(source.replace(m.from, m.to), file); }
  };
}
const shipped = fs.existsSync(path.join(root, 'PRODUCT-VERSION.json'));
const modules = [
  ['tools/assign/io.cjs', 'readJson'], ['tools/assign/complexity.cjs', 'complexity'],
  ['tools/assign/selection-policy.cjs', 'loadPolicy'],
  ['tools/assign/feedback.cjs', 'read'], ['tools/assign/route-order.cjs', 'routeOrder'],
  ['tools/assign/assign.cjs', 'assign'], ['tools/operator/state.cjs', 'id'],
  ['tools/operator/seats.cjs', 'validateContract'], ['tools/operator/landing.cjs', 'mergeManifest'],
  ['tools/operator/assign-bridge.cjs', 'loadLayer'], ['tools/outcomes/outcomes.cjs', 'validateRow'],
];
for (const [file, entry] of modules) test(`runtime closure loads ${file}`, () => {
  assert.equal(typeof require(path.join(root, file))[entry], 'function');
});
test('canonical policy loads and its byte pin matches the shipped projection', () => {
  const policy = require('../tools/assign/selection-policy.cjs');
  const doc = policy.loadPolicy();
  assert.equal(doc.sha256, policy.CANONICAL_SHA256);
  assert.equal(policy.validatePolicySource(doc), doc);
});

// The client registry is host-owned: the product ships none, a launch without it refuses with the name of the owner's
// init command, and the file that command creates at the host root loads through the same strict loader.
function ownedHost(t) {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'plr-host-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // Its own repository, so the host root is this folder wherever the temporary directory lies.
  const made = require('node:child_process').spawnSync('git', ['init', '-q', dir], { env: require('../.ai/bin/repo-paths.cjs').closedGitEnv(), encoding: 'utf8', windowsHide: true });
  assert.equal(made.status, 0, made.stderr);
  return fs.realpathSync(dir);
}
test('portable registry loads through the strict shipped loader', t => {
  const registry = require('../.ai/bin/protocol-dispatch/registry.cjs');
  if (!shipped) { assert.equal(registry.loadRegistry().schema, 'clients/1'); return; }
  assert.equal(fs.existsSync(path.join(root, '.ai/docs/clients.json')), false, 'the product ships no host registry');
  assert.throws(() => registry.loadRegistry(), e => e.code === 'CLIENT_REGISTRY_MISSING' && e.message.includes('registry init'));
  const host = ownedHost(t);
  assert.throws(() => registry.loadRegistry(undefined, host), e => e.code === 'CLIENT_REGISTRY_MISSING' && e.message.includes('registry init'));
  const file = require('../.ai/bin/lib/client-registry.cjs').init(host);
  assert.equal(path.resolve(file), path.join(host, '.ai', 'docs', 'clients.json'));
  const r = registry.loadRegistry(undefined, host);
  assert.equal(r.schema, 'clients/1');
  assert.deepEqual(r.clients, {}, 'the init command registers no client for the owner');
});
test('operator explicit route contract and invocation stay usable without a catalog', () => {
  const seats = require('../tools/operator/seats.cjs');
  const contract = { id: 'seat-one', stream: 'stream-one', branch: 'ops-sample', sha: 'a'.repeat(40),
    worktree: 'seat-one', report: 'docs/reviews/seat-one.md', role: 'certifier',
    identity: 'reviewer-one', family: 'reviewer-family', sealed: true,
    route: { client: 'codex', model: 'gpt-5.6-sol', transport: 'sample', executable: process.execPath, effort: 'high' },
    instructions: 'Read the assigned files.',
    lineage: { author: 'author-one', operator: 'operator-one', fixers: [], preReviewers: [] } };
  assert.equal(seats.validateContract(contract), contract);
  if (shipped) assert.throws(() => seats.invocation(contract, 'prompt.md', root), e => e.code === 'CLIENT_REGISTRY_MISSING' && e.message.includes('registry init'));
  // The host owner's registry, never a catalog, is what the launch needs.
  const call = seats.invocation(contract, 'prompt.md', root, { registry: require('./client-registry-fixture.cjs').registry() });
  assert.ok(JSON.stringify(call).includes('gpt-5.6-sol'));
});
// A fresh product has no host client registry (HOST-REGISTRY: it is the owner's state, and the adapter refuses without it).
// The catalog cases take the documented first step on a copy of the shipped tree, never on the tree under test:
// registry init, then the pinned default bank.
let hostDir = null;
if (shipped) test.after(() => { if (hostDir) fs.rmSync(hostDir, { recursive: true, force: true }); });
function initializedHost() {
  if (hostDir) return path.join(hostDir, 'host');
  hostDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'product-host-'));
  const host = path.join(hostDir, 'host');
  fs.cpSync(root, host, { recursive: true, filter: src => !/[\\/](?:\.git|node_modules)$/.test(src) });
  const r = require('node:child_process').spawnSync(process.execPath, [path.join(host, '.ai/bin/protocol.cjs'), 'registry', 'init', '--root', host],
    { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  return host;
}
test('product catalog-dependent flow reads the pinned default without a development corpus', { skip: !shipped }, () => {
  const bridge = require('../tools/operator/assign-bridge.cjs');
  assert.throws(() => bridge.loadLayer(root), /catalog-unavailable/, 'without the owner registry the catalog refuses');
  const host = initializedHost();
  const c = bridge.loadLayer(host);
  assert.equal(c.ok, true);
  assert.equal(c.bank.origin, 'default');
  assert.ok(c.classes.models.length > 0);
  assert.deepEqual(c.scores, []);
  assert.deepEqual(c.bankRoutes, []);
  const q = { task: { packageId: 'sample' }, role: 'author', tokens: null,
    lineage: { author: [], fixer: [], preReviewer: [], operator: [], certifiers: [] }, activeSeats: [], routeStates: [] };
  const r = require('../tools/assign/assign.cjs').assign(q, { repoRoot: host });
  assert.equal(r.status, 'BLOCKED');
  assert.notEqual(r.selectionFallback?.reason, 'selection-not-shipped');
});
test('stale bank cannot authorize assignment in the product', { skip: !shipped }, () => {
  const q = { task: { packageId: 'sample' }, role: 'author', tokens: null,
    lineage: { author: [], fixer: [], preReviewer: [], operator: [], certifiers: [] }, activeSeats: [], routeStates: [] };
  const host = initializedHost();
  const catalog = { ...require('../tools/operator/assign-bridge.cjs').loadLayer(host), bank: { state: 'stale' } };
  for (const role of ['author', 'fixer', 'pre-reviewer', 'certifier', 'operator']) {
    for (const tokens of [null, { input: 1000, output: 1000 }]) {
      const r = require('../tools/assign/assign.cjs').assign({ ...q, role, tokens }, { repoRoot: host, catalog });
      assert.equal(r.status, 'BLOCKED', role);
      assert.equal(r.selectionFallback.reason, 'bank-stale', role);
    }
  }
});

test('snapshot writer output validates and loads through its own schema', () => {
  const base = shipped ? 'docs/product/launch-records/' : 'docs/launch-records/';
  const snapshot = require(path.join(root, base, 'tools/lib/price-snapshot.cjs'));
  const schema = JSON.parse(fs.readFileSync(path.join(root, base, 'schema/price-snapshot.json')));
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'snapshot-contract-'));
  for (let n = 0; n < 10; n++) {
    const text = '{"data":[]}';
    const snap = snapshot.buildSnapshot({ mode: n % 2 ? 'live' : 'replay', userAgent: n % 2 ? 'sample' : null,
      lists: [{ platform: n % 2 ? 'vercel' : 'openrouter', text,
        url: snapshot.SOURCES[n % 2 ? 'vercel' : 'openrouter'].url,
        fetchedAt: `2026-10-${String(n + 1).padStart(2, '0')}T00:00:00.000Z`, status: 200,
        bytes: text.length, rawSha256: 'a'.repeat(64) }], endpoints: [], endpointCap: n, endpointWanted: 0 });
    assert.equal(snap.tool, 'price-snapshot');
    assert.ok(schema.properties.tool.enum.includes(snap.tool));
    assert.ok(schema.properties.tool.enum.includes('route-price.cjs'), 'existing snapshots remain readable');
    assert.deepEqual(snapshot.schemaProblems(snap), []);
    const file = path.join(dir, `${n}.json`); fs.writeFileSync(file, JSON.stringify(snap));
    assert.deepEqual(snapshot.loadSnapshot(file), snap);
    const legacy = { ...snap, tool: 'route-price.cjs' }; delete legacy.hash;
    legacy.hash = require(path.join(root, base, 'tools/lib/canon.cjs')).hashOf(legacy);
    fs.writeFileSync(file, JSON.stringify(legacy)); assert.deepEqual(snapshot.loadSnapshot(file), legacy);
  }
});
