'use strict';

// Split smoke tests for the protocol-dispatch / protocol-handoff modularization
// (the modularization plan). One require() per leaf plus one per
// entry file: the entry-file assertions pin the exact public key sets (19/19 and
// 54/54), so a dropped public name or a leaked internal cross-leaf name both fail;
// the per-leaf assertions pin each leaf's declared export slice (public plus the
// internal cross-leaf names the plan declares), so an accidental spread or a
// missing internal binding fails too.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
require('./helpers.cjs'); // isolated native read-helper cache

const repoRoot = path.resolve(__dirname, '..');

test('handoff entry file exports exactly the 19 public names', () => {
  const handoff = require('../.ai/bin/protocol-handoff.cjs');
  assert.deepEqual(Object.keys(handoff).sort(), [
    'anchor', 'archiveEntryRecords', 'attach', 'canonicalEntryBody', 'checkOwnerReceipt',
    'DATE_HEADING_M_REGEX', 'DATE_HEADING_REGEX', 'ENTRY_HASH_FORMAT', 'entryHash',
    'findParentEntry', 'formatWithEvidence', 'gateCheck', 'hasEntryHashFormat2',
    'parseEvidenceBlock', 'readEvidence', 'renderEvidence', 'verifyArchivedChain',
    'verifyJournalChain', 'main',
  ].sort());
});

test('dispatch entry file exports exactly the 54 public names', () => {
  const dispatch = require('../.ai/bin/protocol-dispatch.cjs');
  assert.deepEqual(Object.keys(dispatch).sort(), [
    'buildClientCommand', 'checkCommand', 'checkCompletion', 'chunkIsProgress',
    'classifyErrorText', 'computePins', 'dropWorkdir', 'ERROR_PATTERNS', 'ERROR_TEXT',
    'executeAttempt', 'executorEnv', 'FAILURE_CLASSES', 'formatCommandLine', 'getRepoRoot',
    'git', 'gitEnv', 'gitIn', 'gitOpts', 'gitProcessIn', 'identityOf', 'importResults', 'isPidAlive',
    'killExact', 'loadDispatch', 'loadLadder', 'loadRegistry', 'lsRemoteSnapshot', 'main',
    'makePointer', 'mapClassForRunRecord', 'NO_PUSH', 'parsePorcelainZ', 'parseUsageFromLog',
    'prepareWorkdir', 'probeAll', 'probeClient', 'readStateRetried', 'releaseStartLock',
    'remoteAuditVerdict', 'reportDispatch', 'RETRY_TEXT', 'resolveCommand', 'resolveSlot',
    'runDispatch', 'scopeCheck', 'scopeViolations', 'snapshotProcesses', 'takeStartLock',
    'validateDispatch', 'validateRegistry', 'verifyLadderSectionSha256', 'verifyPins',
    'workdirState', 'writeRepairFile',
  ].sort());
});

test('handoff leaves export their declared slice, internal cross-leaf names included', () => {
  const snapshot = require('../.ai/bin/protocol-handoff/snapshot.cjs');
  assert.deepEqual(Object.keys(snapshot).sort(), ['anchor', 'checksFor', 'git', 'runCheck'].sort());

  const evidence = require('../.ai/bin/protocol-handoff/evidence.cjs');
  assert.deepEqual(Object.keys(evidence).sort(), [
    'archiveEntryRecords', 'assertJournalOwner', 'attach', 'canonicalEntryBody', 'DATE_HEADING_M_REGEX',
    'DATE_HEADING_REGEX', 'entryBody', 'entryHash', 'ENTRY_HASH_FORMAT', 'evidenceField', 'findArchivedParent',
    'findParentEntry', 'formatWithEvidence', 'hasEntryHashFormat2', 'newestSection',
    'OWNER_NAME', 'parseEvidenceBlock', 'readEvidence', 'renderEvidence',
  ].sort());

  const chain = require('../.ai/bin/protocol-handoff/chain.cjs');
  assert.deepEqual(Object.keys(chain).sort(),
    ['checkOwnerReceipt', 'reportOne', 'resolveJournal', 'verifyArchivedChain', 'verifyJournalChain'].sort());

  const gate = require('../.ai/bin/protocol-handoff/gate.cjs');
  // The review header model of the completion gate is exported for the validator (gate-structure.cjs), one home.
  assert.deepEqual(Object.keys(gate).sort(), ['gateCheck', 'headerRegionOf', 'advisoryReason', 'certifyingReason', 'gitBlobSha',
    'REVIEWER_FIELD', 'VERDICT_FIELD', 'TRANSCRIBED', 'PROMPT_IDENTITY'].sort());

  // The five re-exported names are the same objects protocol-hooks.cjs defines:
  // re-exported from evidence.cjs, not duplicated.
  const hooks = require('../.ai/bin/protocol-hooks.cjs');
  for (const name of ['DATE_HEADING_REGEX', 'DATE_HEADING_M_REGEX', 'ENTRY_HASH_FORMAT']) {
    assert.equal(evidence[name], hooks[name], `${name} must be the protocol-hooks value`);
  }
  assert.equal(evidence.hasEntryHashFormat2, hooks.hasEntryHashFormat2);
  assert.equal(evidence.canonicalEntryBody, hooks.canonicalEntryBody);
});

test('the one entry text model exports its declared slice; the hooks and the evidence leaf re-export its objects', () => {
  const entryText = require('../.ai/bin/lib/entry-text.cjs');
  assert.deepEqual(Object.keys(entryText).sort(), [
    'addEvidenceLine', 'bindingLines', 'canonicalEntryBody', 'checkJournalWrite', 'claimText', 'DATE_HEADING_M_REGEX', 'DATE_HEADING_REGEX',
    'CR_CLEAR', 'datedSections', 'ENTRY_AMBIGUOUS', 'ENTRY_CHAIN_BROKEN', 'ENTRY_HASH_FORMAT', 'ENTRY_INCOMPLETE', 'ENTRY_LABELS', 'ENTRY_SECRET', 'ENTRY_STALE', 'entryComplete', 'entryDigest',
    'entryField', 'entryLines', 'entryState', 'evidenceField', 'findArchivedParent', 'gluedMarkers', 'journalChain',
    'fenceMask', 'formatWithEvidence', 'hasEntryHashFormat2', 'hasEvidenceLabel', 'journalFrames', 'latestCompleteEntry',
    'newestSection', 'openQuote', 'parentMarkers', 'parseEvidenceBlock', 'preamble', 'quotedEntryLines', 'RECORDED_BLOCK', 'recordedEntryHash', 'refusalMessage', 'REQUIRED_LABELS',
    'setEntryHash', 'splitEntryTail', 'splitSections', 'unfencedLines', 'withoutSeparator', 'withoutTrailer',
    'MARKS_BLOCK_DAMAGED', 'MARKS_LEGACY_KEPT', 'marksRefusal', 'migrateMarks', 'newJournal', 'readMarks', 'renderMarks', 'writeMarks',
    // the block rules the one block reader of a review report (review-facts.cjs) takes from the model
    'FENCE_CLOSE', 'fenceOf', 'indentOf', 'LIST_MARKER', 'startsBlock', 'THEMATIC',
  ].sort());
  const hooks = require('../.ai/bin/protocol-hooks.cjs');
  for (const name of ['DATE_HEADING_REGEX', 'DATE_HEADING_M_REGEX', 'ENTRY_HASH_FORMAT', 'entryField', 'latestCompleteEntry',
    'fenceMask', 'splitSections', 'hasEntryHashFormat2', 'canonicalEntryBody']) {
    assert.equal(hooks[name], entryText[name], `${name} must be the entry text value`);
  }
  const evidence = require('../.ai/bin/protocol-handoff/evidence.cjs');
  for (const name of ['formatWithEvidence', 'newestSection', 'parseEvidenceBlock', 'evidenceField']) {
    assert.equal(evidence[name], entryText[name], `${name} must be the entry text value`);
  }
});

test('dispatch leaves export their declared slice, internal cross-leaf names included', () => {
  const procfs = require('../.ai/bin/protocol-dispatch/procfs.cjs');
  assert.deepEqual(Object.keys(procfs).sort(), [
    'checkCommand', 'executorEnv', 'getRepoRoot', 'git', 'gitEnv', 'gitIn', 'gitOpts', 'gitProcessIn',
    'identityOf', 'isPidAlive', 'JOURNAL_RE', 'killExact', 'makePointer', 'overlayClientEnv', 'parsePorcelainZ',
    'readStateRetried', 'snapshotProcesses',
  ].sort());

  const workdir = require('../.ai/bin/protocol-dispatch/workdir.cjs');
  assert.deepEqual(Object.keys(workdir).sort(), [
    'dropWorkdir', 'importResults', 'lsRemoteSnapshot', 'NO_PUSH', 'prepareWorkdir',
    'permissionAudit', 'permissionSnapshot',
    'remoteAuditVerdict', 'scopeCheck', 'scopeViolations', 'workdirState',
  ].sort());

  const registry = require('../.ai/bin/protocol-dispatch/registry.cjs');
  assert.deepEqual(Object.keys(registry).sort(),
    ['clientsProjection', 'ladderSourceDigests', 'loadDispatch', 'loadLadder', 'loadRegistry', 'validateDispatch', 'validateRegistry', 'verifyLadderSectionSha256'].sort());

  const resolver = require('../.ai/bin/protocol-dispatch/resolver.cjs');
  assert.deepEqual(Object.keys(resolver).sort(),
    ['computePins', 'launchLine', 'resolveCommand', 'resolveSlot', 'shadowResolve', 'verifyPins'].sort());

  const clients = require('../.ai/bin/protocol-dispatch/clients.cjs');
  assert.deepEqual(Object.keys(clients).sort(),
    ['buildClientCommand', 'effortArgs', 'formatCommandLine', 'parseUsageFromLog', 'probeAll', 'probeClient'].sort());

  const executor = require('../.ai/bin/protocol-dispatch/executor.cjs');
  assert.deepEqual(Object.keys(executor).sort(), [
    'attemptsNeedingAck', 'checkCompletion', 'chunkIsProgress', 'classifyErrorText', 'emitFallSignal',
    'ERROR_PATTERNS', 'ERROR_TEXT', 'executeAttempt', 'FAILURE_CLASSES', 'forceSettle',
    'leaseStartDecision', 'LeaseWriteError', 'mapClassForRunRecord', 'readLease', 'readLeaseState', 'releaseStartLock',
    'RETRY_TEXT', 'startRefusalDetail', 'startRefusalReason', 'takeStartLock', 'tickIntervalMs', 'updateUsageFile',
    'writeLease', 'writeRepairFile',
  ].sort());

  const cli = require('../.ai/bin/protocol-dispatch/cli.cjs');
  assert.deepEqual(Object.keys(cli).sort(),
    ['acceptSlot', 'addCumulativeCost', 'checkDispatch', 'reportDispatch', 'runDispatch', 'slotCost', 'statusDispatch', 'stopSlot'].sort());
});

test('registry default path still resolves .ai/docs/clients.json one level deeper', () => {
  // loadRegistry's default is anchored on the registry leaf's own __dirname, which
  // moved one directory deeper in the split; the extra '..' keeps it at .ai/docs.
  const fs = require('node:fs'), Module = require('node:module');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-module-'));
  require('./client-registry-fixture.cjs').seed(root);
  const filename = path.join(repoRoot, '.ai/bin/lib/client-registry.cjs');
  const m = new Module(filename, module); m.filename = filename; m.paths = Module._nodeModulePaths(path.dirname(filename));
  m._compile(fs.readFileSync(filename, 'utf8'), path.join(root, '.ai/bin/lib/client-registry.cjs'));
  const reg = m.exports.read();
  assert.equal(reg.schema, 'clients/1');
  assert.ok(reg.clients && reg.clients.claude, 'the live registry at .ai/docs/clients.json must load');
});

test('managed registry init requires an explicit host and never replaces existing state', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const cp = require('node:child_process');
  const host = fs.mkdtempSync(path.join(os.tmpdir(), 'client-registry-'));
  const file = path.join(host, '.ai/docs/clients.json');
  const invoke = args => cp.spawnSync(process.execPath, [path.join(repoRoot, '.ai/bin/protocol.cjs'), 'registry', 'init', ...args], { cwd: os.tmpdir(), encoding: 'utf8', windowsHide: true });
  assert.equal(invoke([]).status, 2);
  assert.equal(invoke(['--root', '.']).status, 2);
  const first = invoke(['--root', host]);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { schema: 'clients/1', clients: {} });
  assert.equal(fs.existsSync(path.join(host, '.git')), false);
  assert.equal(fs.existsSync(path.join(host, '.ai/worklog')), false);
  for (const bytes of [fs.readFileSync(file), Buffer.from('{invalid synthetic input\r\n')]) {
    fs.writeFileSync(file, bytes);
    const again = invoke(['--root', host]);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /CLIENT_REGISTRY_EXISTS/);
    assert.deepEqual(fs.readFileSync(file), bytes);
  }
});

test('registry typed failures do not echo JSON bytes and unsafe targets are preserved', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const own = require('../.ai/bin/lib/client-registry.cjs');
  const { loadRegistry } = require('../.ai/bin/protocol-dispatch/registry.cjs');
  const host = () => fs.mkdtempSync(path.join(os.tmpdir(), 'client-registry-'));
  const root = host();
  assert.throws(() => loadRegistry(undefined, root), e => e.code === 'CLIENT_REGISTRY_MISSING' && e.file === path.join(root, own.RELATIVE) && e.message.includes('protocol.cjs registry init --root'));
  const file = own.init(root);
  for (const [bytes, code] of [['{synthetic-private-input', 'CLIENT_REGISTRY_JSON'], ['{"schema":"bad","clients":{}}', 'CLIENT_REGISTRY_SCHEMA'], ['{"schema":"clients/1","clients":{},"clients":{}}', 'CLIENT_REGISTRY_JSON']]) {
    fs.writeFileSync(file, bytes);
    assert.throws(() => loadRegistry(undefined, root), e => e.code === code && !e.message.includes('synthetic-private-input'));
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  }
  for (const kind of ['directory', 'hardlink', 'junction']) {
    const root = host(), file = path.join(root, own.RELATIVE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const outside = path.join(host(), 'synthetic');
    fs.writeFileSync(outside, '{}');
    if (kind === 'directory') fs.mkdirSync(file);
    else if (kind === 'hardlink') fs.linkSync(outside, file);
    else fs.symlinkSync(path.dirname(outside), file, 'junction');
    const before = fs.lstatSync(file, { bigint: true });
    assert.throws(() => own.init(root), e => e.code === 'CLIENT_REGISTRY_UNSAFE');
    assert.throws(() => loadRegistry(undefined, root), e => e.code === 'CLIENT_REGISTRY_UNSAFE');
    assert.equal(fs.lstatSync(file, { bigint: true }).ino, before.ino);
    assert.equal(fs.readFileSync(outside, 'utf8'), '{}');
  }
});

test('exclusive init preserves a competing create at the final open', () => {
  const fs = require('node:fs');
  const own = require('../.ai/bin/lib/client-registry.cjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-race-'));
  const file = path.join(root, own.RELATIVE), original = fs.openSync;
  try {
    fs.openSync = function (target, flags, ...args) {
      if (target === file && (flags === 'wx' || flags === 'w')) {
        const fd = original.call(fs, file, 'w');
        try { fs.writeFileSync(fd, 'synthetic competing owner bytes'); } finally { fs.closeSync(fd); }
      }
      return original.call(this, target, flags, ...args);
    };
    assert.throws(() => own.init(root), e => e.code === 'CLIENT_REGISTRY_EXISTS');
  } finally { fs.openSync = original; }
  assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic competing owner bytes');
});

test('launcher effort uses the target registry and an explicit file overrides module and cwd', () => {
  const fs = require('node:fs');
  const fixture = require('./client-registry-fixture.cjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-host-'));
  const value = fixture.registry(); value.clients.codex.present = false;
  fixture.seed(root, value);
  const cert = require('../docs/ops/cert-launch.cjs');
  assert.equal(cert.effortFor({ worktree: root, client: 'codex', effort: 'high' }).code, 'CLIENT_UNAVAILABLE');
  value.clients.codex.present = true; fixture.seed(root, value);
  assert.equal(cert.effortFor({ worktree: root, client: 'codex', effort: 'high' }).ok, true);
  const other = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-other-'));
  fixture.seed(other, { schema: 'clients/1', clients: {} });
  const loader = require('../.ai/bin/protocol-dispatch/registry.cjs');
  assert.deepEqual(loader.loadRegistry(path.join(other, '.ai/docs/clients.json'), root).clients, {});
  const cwd = process.cwd();
  try {
    process.chdir(other);
    assert.equal(loader.loadRegistry(undefined, root).clients.codex.present, true);
    const result = fn => { try { return fn(); } catch (error) { return { code: error.code, file: error.file }; } };
    assert.deepEqual(result(() => loader.loadRegistry()), result(() => loader.loadRegistry(undefined, repoRoot)));
  } finally { process.chdir(cwd); }
});

test('registry guards kill adversarial in-memory mutations', () => {
  const fs = require('node:fs'), Module = require('node:module');
  const filename = path.join(repoRoot, '.ai/bin/lib/client-registry.cjs');
  const source = fs.readFileSync(filename, 'utf8');
  const fresh = () => fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-mutant-'));
  const load = change => {
    const changed = change(source); assert.notEqual(changed, source, 'mutation anchor must exist');
    const m = new Module(filename, module); m.filename = filename; m.paths = Module._nodeModulePaths(path.dirname(filename));
    m._compile(changed, filename); return m.exports;
  };
  const scenarios = [
    ['JSON', s => s.replace('obj = text.parseJsonUnique(decoded.text);', 'obj = { schema: "clients/1", clients: {} };'), own => {
      const root = fresh(); const file = own.init(root); fs.writeFileSync(file, '{bad');
      assert.throws(() => own.read(undefined, root), e => e.code === 'CLIENT_REGISTRY_JSON');
    }],
    ['schema', s => s.replace("if (!obj || obj.schema !== 'clients/1' || !obj.clients || typeof obj.clients !== 'object' || Array.isArray(obj.clients))", 'if (false)'), own => {
      const root = fresh(); const file = own.init(root); fs.writeFileSync(file, '{"schema":"wrong","clients":{}}');
      assert.throws(() => own.read(undefined, root), e => e.code === 'CLIENT_REGISTRY_SCHEMA');
    }],
    ['directory', s => s.replace("(guard.exists && guard.type !== 'file')", 'false'), own => {
      const root = fresh(); fs.mkdirSync(path.join(root, '.ai/docs/clients.json'), { recursive: true });
      assert.throws(() => own.init(root), e => e.code === 'CLIENT_REGISTRY_UNSAFE');
    }],
    ['hardlink', s => s.replace('refuseHardlinks: true', 'refuseHardlinks: false'), own => {
      const root = fresh(), file = own.init(root), other = path.join(root, 'other.json'); fs.linkSync(file, other);
      assert.throws(() => own.init(root), e => e.code === 'CLIENT_REGISTRY_UNSAFE');
    }],
    ['link', s => s.replace('if (!guard.ok ||', 'if (false ||'), own => {
      const root = fresh(); fs.mkdirSync(path.join(root, '.ai/docs'), { recursive: true });
      fs.symlinkSync(fresh(), path.join(root, '.ai/docs/clients.json'), 'junction');
      assert.throws(() => own.read(undefined, root), e => e.code === 'CLIENT_REGISTRY_UNSAFE');
    }],
    ['typed error', s => s.replace('{ code, file, root });', '{ code: "UNKNOWN", file, root });'), own => {
      assert.throws(() => own.read(undefined, fresh()), e => e.code === 'CLIENT_REGISTRY_MISSING');
    }],
    ['explicit root', s => s.replaceAll("if (typeof root !== 'string' || !path.isAbsolute(root))", 'if (false)'), own => {
      assert.throws(() => own.init(undefined), e => e.code === 'CLIENT_REGISTRY_UNSAFE');
    }],
    ['availability', s => s.replace("if (!registry?.clients || !Object.hasOwn(registry.clients, client) || registry.clients[client].present !== true)", 'if (false)'), own => {
      assert.throws(() => own.requireClient({ clients: { codex: { present: false } } }, 'codex', fresh()), e => e.code === 'CLIENT_UNAVAILABLE');
    }],
    ['exclusive create', s => s.replace("fs.openSync(current.file, 'wx',", "fs.openSync(current.file, 'w',"), own => {
      const root = fresh(), file = path.join(root, own.RELATIVE), open = fs.openSync;
      try {
        fs.openSync = function (p, flags, ...args) {
          if (p === file && (flags === 'w' || flags === 'wx')) {
            const fd = open.call(fs, file, 'w'); try { fs.writeFileSync(fd, 'synthetic owner bytes'); } finally { fs.closeSync(fd); }
          }
          return open.call(this, p, flags, ...args);
        };
        assert.throws(() => own.init(root), e => e.code === 'CLIENT_REGISTRY_EXISTS');
      } finally { fs.openSync = open; }
    }],
  ];
  for (const [name, change, probe] of scenarios) assert.throws(() => probe(load(change)), { code: 'ERR_ASSERTION' }, name + ' must be killed');
  // Removing the two existence prechecks survives: exclusive open is the final
  // preservation guard. Keep this result explicit rather than claim a kill.
  const withoutPrechecks = load(s => s.replace("if (r.guard.exists) throw failure('CLIENT_REGISTRY_EXISTS', r.file, r.root);", '')
    .replace("if (current.guard.exists) return { ok: false, code: 'CLIENT_REGISTRY_EXISTS' };", ''));
  const root = fresh(), file = path.join(root, withoutPrechecks.RELATIVE);
  fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '{broken owner bytes');
  assert.throws(() => withoutPrechecks.init(root), e => e.code === 'CLIENT_REGISTRY_EXISTS');
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken owner bytes');
});

test('served-model derivation uses the validated host snapshot', () => {
  const sm = require('../docs/ops/served-model.cjs');
  const registry = require('./client-registry-fixture.cjs').registry();
  registry.clients.codex.models = ['orion-code-1'];
  const input = { client: 'codex', model: 'orion-code-1', args: ['exec', '-m', 'orion-code-1'], env: {},
    stdout: Buffer.alloc(0), stderr: Buffer.from('OpenAI Codex v0.0.0\n--------\nmodel: orion-code-1\n--------\n'), registry };
  const accepted = sm.deriveForLaunch(input);
  assert.equal(accepted.servedModel, 'orion-code-1');
  assert.equal(accepted.match, true);
  assert.equal(sm.deriveForLaunch({ ...input, registry: { schema: 'clients/1', clients: {} } }).servedModel, null);
});

test('the new registry contract is invariant with Date.now thirty days ahead', t => {
  const fs = require('node:fs'), os = require('node:os');
  const own = require('../.ai/bin/lib/client-registry.cjs');
  const current = Date.now();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-clock-'));
  t.mock.method(Date, 'now', () => current + 30 * 24 * 3600000);
  own.init(root);
  assert.deepEqual(own.read(undefined, root), { schema: 'clients/1', clients: {} });
  assert.throws(() => own.init(root), e => e.code === 'CLIENT_REGISTRY_EXISTS');
  assert.throws(() => own.requireClient(own.read(undefined, root), 'codex', root), e => e.code === 'CLIENT_UNAVAILABLE');
});

test('registry roots use the shared volume walk through a second spelling', () => {
  const fs = require('node:fs');
  const own = require('../.ai/bin/lib/client-registry.cjs');
  const safe = require('../.ai/bin/lib/path-safe.cjs');
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-volume-'));
  const before = process.env.PROTOCOL_REAL_PATH_WALK;
  try {
    process.env.PROTOCOL_REAL_PATH_WALK = 'force';
    const spelling = process.platform === 'win32' ? root.toLowerCase() : root;
    own.init(spelling);
    assert.deepEqual(own.read(undefined, spelling), { schema: 'clients/1', clients: {} });
    assert.equal(safe.strategyOf(spelling), process.platform === 'win32' ? 'walk' : 'native');
    const missing = path.join(root, 'absent');
    assert.equal(safe.realInside(missing, path.join(missing, own.RELATIVE)).reason, 'root-missing');
    assert.throws(() => own.read(undefined, missing), { code: 'CLIENT_REGISTRY_UNSAFE' });
    const outside = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'registry-outside-'));
    fs.symlinkSync(outside, path.join(root, 'redirect'), 'junction');
    assert.throws(() => own.read(path.join(root, 'redirect', 'clients.json'), root), { code: 'CLIENT_REGISTRY_UNSAFE' });
  } finally {
    if (before === undefined) delete process.env.PROTOCOL_REAL_PATH_WALK;
    else process.env.PROTOCOL_REAL_PATH_WALK = before;
  }
});

test('quota route syntax is independent of fallback client availability', () => {
  const selector = require('../docs/ops/l3-select.cjs');
  const identity = { canonicalRouteId: model => model === 'synthetic-model' ? model : 'UNKNOWN' };
  assert.equal(selector.registryRouteProblem('codex:synthetic-model', identity), null);
  assert.match(selector.registryRouteProblem('codex:unknown-model', identity), /canonical model spelling/);
  assert.match(selector.registryRouteProblem('codex:synthetic-model,broken', identity), /canonical model spelling/);
  assert.throws(() => require('../docs/ops/seat-failover.cjs').plan(
    ['--client', 'claude', '--model', 'synthetic-primary', '--fallback', 'codex:synthetic-model'], 'cert', { registry: { clients: {} } }),
  { code: 'CLIENT_UNAVAILABLE' });
});

test('no leaf requires the entry file, protocol-session, protocol-lock or protocol-archive', () => {
  // Leaves may reach protocol-hooks.cjs directly, but never back into the entry
  // file or the lock/session/archive chain (PROTO-DEC-0039 item 3's cycle).
  const fs = require('node:fs');
  const leafDirs = ['.ai/bin/protocol-handoff', '.ai/bin/protocol-dispatch'];
  const forbidden = /require\((['"])(\.\.\/)*(\.\/)?protocol-(session|lock|archive|handoff|dispatch)\.cjs\1\)/;
  for (const dir of leafDirs) {
    for (const name of fs.readdirSync(path.join(repoRoot, dir))) {
      const text = fs.readFileSync(path.join(repoRoot, dir, name), 'utf8');
      assert.doesNotMatch(text, forbidden, `${dir}/${name} must not require a forbidden module`);
    }
  }
});
