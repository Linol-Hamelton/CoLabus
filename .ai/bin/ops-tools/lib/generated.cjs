'use strict';
// Closed generated-output inventory; only named owning generators are invoked.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual: equal } = require('node:util');
const { parseJsonUnique } = require('../../lib/text-safe.cjs');
const safe = require('../../lib/path-safe.cjs');
const { createRunTemp, settleRunTemp, runTempEnv } = require('../../lib/run-temp.cjs');

const POLICY_PATH = '.ai/bin/ops-tools/lib/generated.cjs';
const { PINS_PATH } = require('../../lib/reader-pins-path.cjs');
const CITATIONS_PATH = 'docs/ops/register-fragments/citation-consumers.json';
// Input-bearing classification fields in PINS_PATH are merged separately.
// Order matters: consumers sees the complete final inventory, and runs last.
const OUTPUTS = Object.freeze([
  { path: '.ai/core/CATALOG.md', tool: '.ai/bin/protocol-core.cjs', args: ['catalog'] },
  { path: 'docs/ops/OPEN-REGISTER-TABLE.md', tool: 'tools/open-register/table.cjs', args: ['--write'] },
  { path: PINS_PATH, tool: 'tools/archive/refresh-reader-pins.cjs', api: 'refresh' },
  { path: 'docs/ops/routes/cli-routes.json', tool: 'docs/ops/routes/generate.cjs', args: [] },
  // Document rows follow the tracked tree; consumers and reviewed non-reader rows are hand-written input.
  // A tree that predates the tool holds the inventory as plain data; it is an output only where its generator is tracked.
  { path: CITATIONS_PATH, tool: 'tools/open-register/citation-rows.cjs', args: ['add'], needsTool: true },
  // The require graph of the installed selection closure follows the tree; its declarations stay in the product manifest.
  // A tree that predates the tool holds the graph as plain data; it is an output only where its generator is tracked.
  { path: 'docs/ops/product/MODEL-INFRA-REQUIRE-GRAPH.json', tool: 'tools/product/selection-graph.cjs', args: ['write'], needsTool: true },
  // Keep the tracked index until the shadow removal criterion is satisfied.
  { path: 'docs/ops/test-consumers.json', tool: 'tools/suite-consumers.cjs', api: 'refresh' },
]);
const PATHS = new Set(OUTPUTS.map(x => x.path));
const fail = detail => { throw Object.assign(Error(detail), { code: 'TRAIN-LAND-GENERATED', detail }); };
// The fix a refused conflict names: the one lawful path when the landing cannot resolve it by itself.
const FIX = 'merge the train into the branch (git merge <train>), resolve the file by hand and give the merged head to its readers again';

// The derived registry names the owning generator of every derived file. An output outside OUTPUTS is
// rebuilt at a landing only where both sides changed it. The registry is source tooling loaded from this
// installation; a kernel without it rebuilds OUTPUTS only.
const REGISTRY = path.join(__dirname, '../source/derived.cjs');
function registry() {
  if (!fs.existsSync(REGISTRY)) return [];
  return require(REGISTRY).STAGES;
}
function derivedStage(name) {
  return PATHS.has(name) ? null : registry().find(stage => stage.outputs.includes(name)) || null;
}
// Every file a generator owns: what a landing rebuilds instead of taking a side.
function generatedPaths() {
  return new Set([...PATHS, ...registry().flatMap(stage => stage.outputs)]);
}

// A review record is immutable and never generated. Two packages that wrote a record of the same name keep
// both: the train copy stays, the branch copy moves byte for byte to a name that carries its seat.
const RECORD = /^docs\/reviews\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:json|md)$/;
const isRecord = name => RECORD.test(name);
function seatOf(name, bytes) {
  const text = bytes.toString('utf8');
  let seat = null;
  if (name.endsWith('.json')) {
    try { const doc = parseJsonUnique(text); if (typeof doc?.reviewer === 'string') seat = doc.reviewer.trim(); } catch { /* no seat */ }
  } else {
    seat = /^\s*(?:[-*]\s*)?(?:\*\*)?Receipt-Owner(?:\*\*)?:\s*`?([^\s`]+)/m.exec(text)?.[1] || null;
  }
  return seat && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}/.exec(seat)?.[0] || null;
}
function recordTarget(name, bytes, oid) {
  if (!isRecord(name) || !/^[a-f0-9]{40,64}$/.test(oid)) fail(`unsafe record move ${name}`);
  const at = name.lastIndexOf('.');
  return `${name.slice(0, at)}--${seatOf(name, bytes) || `blob-${oid.slice(0, 12)}`}${name.slice(at)}`;
}

// The package content of a head: what its branch changed against its fork point with the train, without the
// pure projections every landing rebuilds from empty bytes (OUTPUTS without the two inventories that carry
// hand-written rows; a registry output is rebuilt only on a conflict, so it counts as content too).
// Readers read it and the farm ran it; a head with the same digest carries the same package onto a newer train.
function packageContent(git, train, head) {
  const fork = git.strict(['merge-base', train, head]).trim();
  if (!/^[a-f0-9]{40,64}$/.test(fork)) fail('package content needs a fork point with the train');
  const skip = new Set([...PATHS].filter(name => name !== PINS_PATH && name !== CITATIONS_PATH)), rows = [];
  const raw = git.strict(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', fork, head, '--']).split('\0');
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const m = /^:[0-7]{6} ([0-7]{6}) [a-f0-9]{40,64} ([a-f0-9]{40,64}) [ADMT]$/.exec(raw[i]);
    if (!m) fail('package content diff is not readable');
    if (!skip.has(raw[i + 1])) rows.push(`${m[1]} ${m[2]} ${raw[i + 1]}`);
  }
  rows.sort();
  return { fork, paths: rows.length, digest: require('node:crypto').createHash('sha256').update(rows.join('\n')).digest('hex') };
}

function pinMetadata(bytes) {
  let rows;
  try { rows = parseJsonUnique(bytes.toString('utf8')); } catch { fail('reader inventory is invalid JSON'); }
  if (!Array.isArray(rows)) fail('reader inventory must be an array');
  const result = new Map();
  for (const row of rows) {
    if (!row || typeof row.path !== 'string' || result.has(row.path) ||
        !['owner-assertions', 'fixture', 'path-policy', 'adaptive', 'preflight', 'pending'].includes(row.mode) ||
        typeof row.corpus !== 'string' || !row.corpus || typeof row.property !== 'string' || !row.property) {
      fail('reader inventory has duplicate or unclassified rows');
    }
    const { sha256, ...metadata } = row;
    result.set(row.path, metadata);
  }
  return result;
}

function mergePins(base, ours, theirs) {
  const b = pinMetadata(base), o = pinMetadata(ours), t = pinMetadata(theirs);
  const rows = [];
  for (const name of [...new Set([...b.keys(), ...o.keys(), ...t.keys()])].sort()) {
    const bv = b.get(name), ov = o.get(name), tv = t.get(name);
    let row;
    if (equal(ov, tv)) row = ov;
    else if (equal(ov, bv)) row = tv;
    else if (equal(tv, bv)) row = ov;
    else fail(`hand-written reader classification conflict in ${name}`);
    if (row) rows.push({ ...row, sha256: '0'.repeat(64) });
  }
  return Buffer.from(JSON.stringify(rows, null, 2) + '\n');
}

// The citation inventory mixes derived document rows with hand-written consumers and reviewed
// non-reader rows. Each row merges by its own path, so two packages that add neighbouring rows
// never conflict textually; the owning tool then regenerates the document rows from the tree.
function citationDocument(bytes) {
  let doc;
  try { doc = parseJsonUnique(bytes.toString('utf8')); } catch { fail('citation inventory is invalid JSON'); }
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.consumers) || !Array.isArray(doc.exclusions)) fail('citation inventory has an unexpected shape');
  const rows = {};
  for (const section of ['consumers', 'exclusions']) {
    rows[section] = new Map();
    for (const row of doc[section]) {
      if (!row || typeof row.path !== 'string' || rows[section].has(row.path)) fail('citation inventory has an invalid row');
      rows[section].set(row.path, row);
    }
  }
  return { doc, rows };
}

function mergeCitations(base, ours, theirs) {
  const b = citationDocument(base), o = citationDocument(ours), t = citationDocument(theirs);
  const pick = (bv, ov, tv, what) => {
    if (equal(ov, tv)) return ov;
    if (equal(ov, bv)) return tv;
    if (equal(tv, bv)) return ov;
    return fail(`hand-written citation inventory conflict in ${what}`);
  };
  // Keys come from JSON text: a plain object would turn an own "__proto__" key into its prototype.
  const merged = Object.create(null);
  for (const key of new Set([...Object.keys(o.doc), ...Object.keys(t.doc)])) {
    if (key === 'consumers' || key === 'exclusions') {
      const rows = [];
      for (const path of new Set([...b.rows[key].keys(), ...o.rows[key].keys(), ...t.rows[key].keys()])) {
        const row = pick(b.rows[key].get(path), o.rows[key].get(path), t.rows[key].get(path), path);
        if (row) rows.push(row);
      }
      merged[key] = rows.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
    } else {
      const own = d => (Object.hasOwn(d, key) ? d[key] : undefined);
      const value = pick(own(b.doc), own(o.doc), own(t.doc), key);
      if (value !== undefined) merged[key] = value;
    }
  }
  return Buffer.from(JSON.stringify(merged, null, 2) + '\n');
}

function inventory(git, tree) {
  const rows = git.strict(['ls-tree', '-rz', tree]).split('\0').filter(Boolean);
  const result = new Map();
  for (const row of rows) {
    const m = /^([0-7]{6}) blob ([a-f0-9]{40,64})\t([^\0]+)$/.exec(row);
    if (!m) fail('unsupported generated-input tree entry');
    result.set(m[3], { mode: m[1], oid: m[2] });
  }
  return result;
}

function active(git, parent, tip) {
  // Old train receipts remain verifiable under their original tree contract.
  const has = ref => git.strict(['ls-tree', '-z', ref, '--', POLICY_PATH]).length > 0;
  return has(parent) || has(tip);
}

function rebuild(git, tree, parent, options = {}) {
  const entries = inventory(git, tree);
  if (!entries.has(POLICY_PATH)) fail('generated-merge policy cannot be removed during a merge');
  const outputs = OUTPUTS.filter(x => entries.has(x.path) && (!x.needsTool || entries.has(x.tool)));
  // Conflicted outputs of the derived registry outside OUTPUTS, by stage in registry order (upstream first).
  const conflicted = new Map((options.conflicted || []).map(c => [c.path, c]));
  const stages = registry().filter(stage => stage.outputs.some(name => conflicted.has(name)));
  for (const name of conflicted.keys()) if (!derivedStage(name)) fail(`no owning generator in the derived registry: ${name}`);
  if (!outputs.length && !options.union && !options.checkRegister && !stages.length && !options.release) return { treeOid: tree, generated: [] };
  for (const [name, entry] of entries) {
    if (!['100644', '100755'].includes(entry.mode) || name.includes('\\') || name.startsWith('/') ||
        name.split('/').some(s => safe.segmentProblem(s) || /^\.git$/i.test(s)) || /^[A-Za-z]:/.test(name)) {
      fail(`unsafe generated-input entry ${name}`);
    }
  }
  for (const output of outputs) {
    if (entries.get(output.path).mode !== '100644') fail(`non-regular generated output ${output.path}`);
  }
  // A private repository has its own index, HEAD and config; source objects are
  // read through alternates. Generators cannot stage or alter the caller's tree.
  const runtime = path.join(git.cwd, '.ai/runtime');
  const guarded = safe.realInside(git.cwd, runtime);
  if (!guarded.ok) fail('unsafe generated-merge runtime path');
  fs.mkdirSync(runtime, { recursive: true });
  const temp = createRunTemp({ root: runtime, prefix: 'generated-merge-' });
  if (!temp.ok) fail('cannot create generated-merge scratch repository');
  const repo = path.join(temp.dir, 'repo');
  fs.mkdirSync(repo);
  const call = args => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=disabled-hooks', '-c', 'core.autocrlf=false', ...args], {
      cwd: repo, env: require('../../repo-paths.cjs').closedGitEnv(runTempEnv(git.safeEnv, temp.dir)), encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 256 * 1024 * 1024,
    });
    if (r.error || r.status !== 0) fail(`scratch Git ${args[0]} failed`);
    return r.stdout;
  };
  const errorToken = value => typeof value === 'string' && /^E[A-Z]{3,11}$/.test(value) ? value : '-';
  const diagnostic = (r, attempts) => {
    const dir = path.join(runtime, 'generated-diag');
    if (!safe.realInside(git.cwd, dir).ok) return { file: '-', error: 'UNSAFE_PATH' };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${require('node:crypto').randomUUID()}.log`);
      const capped = value => Buffer.from(value || '').subarray(0, 64 * 1024);
      const stdout = capped(r.stdout), stderr = capped(r.stderr);
      // One JSON header gives byte boundaries; the two streams follow verbatim.
      const bytes = Buffer.concat([Buffer.from(JSON.stringify({ attempts, stdoutBytes: stdout.length, stderrBytes: stderr.length }) + '\n'), stdout, stderr]);
      const written = safe.writeAtomicGuarded(file, bytes, { root: git.cwd });
      return written.ok && !written.closeError
        ? { file: path.relative(git.cwd, file).split(path.sep).join('/'), error: null }
        : { file: '-', error: 'DIAG_WRITE_FAILED' };
    } catch (e) { return { file: '-', error: errorToken(e.code) }; }
  };
  const run = (args, label, restore = null, owned = []) => {
    // Pin the bytes this invocation sees. A failed tool may only dirty its own
    // outputs before a retry; otherwise the next invocation would see new input.
    let retryBase;
    if (restore) { call(['add', '-A']); retryBase = call(['write-tree']).trim(); }
    for (let attempts = 1; ; attempts++) {
      const r = spawnSync(process.execPath, args, {
        cwd: repo, env: runTempEnv(git.safeEnv, temp.dir), windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
      });
      if (!r.error && r.status === 0) return String(r.stdout || '');
      // Tool output is diagnostic and may contain private data. Expose only a
      // closed family of register refusal codes, never stdout or a stack trace.
      const reason = `${r.stdout || ''}\n${r.stderr || ''}`.match(/\b(?:ITEM_CONFLICT|ITEM_REMOVED|PROCESS_CONFLICT|PROCESS_REMOVED|PROCESS_DUPLICATE|PROCESS_COVERAGE|PROCESS_EXHAUSTED|METADATA_CONFLICT|METADATA_REMOVED|FILE_CONFLICT|LOCAL_CHANGE|BASE_NOT_ANCESTOR|UNSAFE_PATH|CHECK_FAILED|CITATION_REFUSED)\b/);
      const diag = diagnostic(r, attempts);
      const exit = Number.isInteger(r.status) ? r.status : '-';
      const signal = typeof r.signal === 'string' && /^SIG[A-Z0-9]{1,16}$/.test(r.signal) ? r.signal : '-';
      const errno = [...new Set(String(r.stderr || '').match(/\bE[A-Z]{3,11}\b/g) || [])].slice(0, 4).join(',') || '-';
      const detail = `${label} failed${reason ? `: ${reason[0]}` : ''}; exit=${exit} signal=${signal} error=${errorToken(r.error?.code)} errno=${errno} attempts=${attempts} diag=${diag.file}${diag.error ? ` diag_error=${diag.error}` : ''}`;
      if (restore && !reason && attempts < 2) {
        try { assertChanges(retryBase, new Set(owned)); }
        catch { fail(`${detail}; RETRY_INPUT_CHANGED`); }
        try { restore(); }
        catch (e) { fail(`${detail}; RESTORE_FAILED restore_error=${errorToken(e.code)}`); }
        continue;
      }
      fail(detail);
    }
  };
  const assertChanges = (baseline, allowed) => {
    const changed = call(['diff', '--name-only', '-z', baseline, '--']) + call(['ls-files', '--others', '-z']);
    for (const name of changed.split('\0').filter(Boolean)) {
      if (!allowed.has(name)) fail('generator changed a hand-written input');
    }
  };
  const restoreBytes = (name, bytes) => {
    const file = path.join(repo, name);
    if (!safe.realInside(repo, file, { refuseHardlinks: true }).ok) fail('unsafe retry output');
    if (bytes === null) fs.rmSync(file, { force: true });
    else {
      const written = safe.writeAtomicGuarded(file, bytes, { root: repo });
      if (!written.ok || written.closeError) fail('cannot restore retry output');
    }
  };
  let originalError;
  try {
    // A fixed branch name that is never a package branch (ops-NAME): an inherited init.defaultBranch must not make the
    // release rebuild and check skip an output that only a landing writes.
    call(['init', '-q', '--template=', '-b', 'generated']);
    const objects = path.resolve(git.cwd, git.strict(['rev-parse', '--git-path', 'objects']).trim());
    fs.writeFileSync(path.join(repo, '.git/objects/info/alternates'), objects.split(path.sep).join('/') + '\n');
    call(['read-tree', tree]);
    call(['checkout-index', '--all', '--force']);
    call(['update-ref', 'HEAD', parent]);
    if (options.release) {
      // The release uses the same owning maintenance command and validator as a hand-written patch.
      // All work stays in the private repository; the caller checks out only a verified tree.
      run([path.join(repo, '.ai/bin/ops-tools/source/derived.cjs'), 'rebuild'], 'release derived rebuild');
      run([path.join(repo, '.ai/bin/ops-tools/source/derived.cjs'), 'check'], 'release derived check');
      run([path.join(repo, '.ai/bin/protocol-validate.cjs'), '--root', '.'], 'release validator');
      call(['diff', '--check', parent]);
      const allowed = new Set(registry().flatMap(stage => stage.outputs));
      assertChanges(tree, allowed);
      const names = (call(['diff', '--name-only', '-z', tree, '--']) + call(['ls-files', '--others', '-z'])).split('\0').filter(Boolean);
      const updates = names.map(name => {
        const got = safe.readFileGuarded(repo, name);
        if (!got.ok) fail('unsafe release derived output');
        const oid = git.strict(['hash-object', '-w', '--stdin'], 'TRAIN-LAND-GENERATED', { input: got.bytes }).trim();
        return { path: name, mode: entries.get(name)?.mode || '100644', oid };
      });
      return { updates, generated: names };
    }
    let unionPaths = [], notRewritten = [], packages = [], generatorBase = tree;
    if (options.union) {
      if (!entries.has('docs/ops/OPEN-REGISTER-TABLE.md')) fail('register union requires its tracked generated table');
      const { base, tip } = options.union;
      const code = "const p=require(process.argv[1]).prepare(process.cwd(),process.argv[2],[process.argv[3],process.argv[4]],{canonical:process.argv[3],scratchRoot:process.argv[5],regeneratedPaths:new Set(JSON.parse(process.argv[6]))});p.write();console.log(JSON.stringify({files:[...p.outputs.keys()],notRewritten:p.notRewritten,packages:p.packages}));";
      const regeneratedPaths = [...new Set([...outputs.map(x => x.path), ...stages.flatMap(x => x.outputs)])];
      const plan = JSON.parse(run(['-e', code, path.join(repo, 'tools/open-register/merge.cjs'), base, parent, tip, temp.dir, JSON.stringify(regeneratedPaths)], 'register union'));
      unionPaths = plan.files; notRewritten = plan.notRewritten; packages = plan.packages;
      const packagePaths = new Set(git.strict(['diff', '--name-only', '-z', '--no-renames', base, tip, '--']).split('\0'));
      const primary = new Set(['docs/ops/OPEN-REGISTER.json', 'docs/ops/PROCESS-REGISTER.md', 'docs/ops/OPEN-REGISTER-TABLE.md']);
      for (const name of unionPaths) {
        if (typeof name !== 'string' || (!primary.has(name) && !packagePaths.has(name)) ||
            /^(?:\.ai\/worklog\/|docs\/(?:reviews|archive)\/)|(?:^|\/)ARCHIVE\.md$/.test(name) ||
            !safe.realInside(repo, path.join(repo, name), { refuseHardlinks: true }).ok) fail('unsafe register union output');
      }
      assertChanges(tree, new Set(unionPaths));
      call(['add', '--', ...unionPaths]);
      generatorBase = call(['write-tree']).trim();
    } else if (options.checkRegister) {
      run([path.join(repo, 'tools/open-register/check.cjs')], 'merged register check');
    }
    const fresh = new Map(), derivedAllowed = new Set(stages.flatMap(stage => stage.outputs)), proofs = [];
    // A worker stage runs through the derived registry of the merged tree; any other stage runs its own tool.
    const stageArgs = (stage, mode) => stage.worker
      ? [path.join(repo, '.ai/bin/ops-tools/source/derived.cjs'), '--worker', stage.name, mode]
      : [path.join(repo, stage.tool), ...stage[mode]];
    for (const stage of stages) {
      const [script] = stageArgs(stage, 'rebuild');
      if (!fs.existsSync(script)) fail(`owning generator unavailable: ${stage.tool}`);
      // The rebuilt file may not depend on the side it started from: the generator runs once from the train
      // bytes and once from the branch bytes of every conflicted output, and both runs must agree byte for byte.
      // A generator that keeps text outside its generated part disagrees exactly when that text conflicts.
      const results = [];
      for (const side of ['ours', 'theirs']) {
        for (const name of stage.outputs) {
          const c = conflicted.get(name);
          if (c) fs.writeFileSync(path.join(repo, name), git.strict(['cat-file', 'blob', c[side]], 'TRAIN-LAND-GENERATED', { buffer: true }));
        }
        const inputs = stage.outputs.map(name => [name, fs.existsSync(path.join(repo, name)) ? fs.readFileSync(path.join(repo, name)) : null]);
        run(stageArgs(stage, 'rebuild'), `owning generator ${stage.tool}`, () => {
          for (const [name, bytes] of inputs) restoreBytes(name, bytes);
        }, stage.outputs);
        results.push(stage.outputs.map(name => fs.existsSync(path.join(repo, name)) ? fs.readFileSync(path.join(repo, name)) : null));
      }
      stage.outputs.forEach((name, i) => {
        const [a, b] = [results[0][i], results[1][i]];
        if (a === null || b === null) fail(`owning generator wrote no output: ${name} (${stage.tool})`);
        if (!a.equals(b)) fail(`generated output depends on the side it was rebuilt from: ${name} (${stage.tool}); its text outside the generated part conflicts: ${FIX}`);
        fresh.set(name, a);
      });
      run(stageArgs(stage, 'check'), `freshness check of ${stage.tool}`);
      proofs.push(stage.name);
    }
    for (const output of outputs) {
      // This is the owning tool FROM THE MERGED TREE, including its merged
      // dependencies. Landing already-authorized local candidates runs their
      // generators; this is not a sandbox for arbitrary untrusted branches.
      const tool = path.join(repo, output.tool);
      if (!fs.existsSync(tool)) fail(`owning generator unavailable: ${output.tool}`);
      // Never let temporary ours bytes masquerade as a successful rebuild.
      // Keep the path in the inventory (consumers needs it), but regenerate
      // pure projections from empty bytes. Pins also carry hand-written input:
      // preserve every metadata field and invalidate only the derived hashes.
      const file = path.join(repo, output.path);
      // The citation inventory is also hand-written input, and its tool keeps what it did not derive.
      const seed = output.path === PINS_PATH ? Buffer.from(JSON.stringify(
        [...pinMetadata(fs.readFileSync(file)).values()].map(row => ({ ...row, sha256: '0'.repeat(64) })), null, 2) + '\n\n')
        : output.path === CITATIONS_PATH ? Buffer.concat([fs.readFileSync(file), Buffer.from('\n')]) : Buffer.alloc(0);
      fs.writeFileSync(file, seed);
      const args = output.api ? ['-e', 'require(process.argv[1]).refresh(process.cwd())', tool] : [tool, ...output.args];
      run(args, `owning generator ${output.tool}`, () => restoreBytes(output.path, seed), [output.path]);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) fail('generator output is not a regular private file');
      if (fs.readFileSync(file).equals(seed)) fail(`owning generator wrote no output: ${output.path} (${output.tool})`);
      fresh.set(output.path, fs.readFileSync(file));
    }
    // The proof of a resolved conflict: the owning check of each rebuilt conflicted output finds it fresh on the merged tree.
    // A tree that predates the derived registry proves OUTPUTS by the rebuild from empty bytes alone, and so does a
    // stage without a check of its own (the reader pins: rebuilt at every landing, a drift is pending, never stale).
    for (const name of options.prove || []) {
      const stage = registry().find(row => row.outputs.includes(name));
      if (!stage || !(stage.worker || stage.check) || proofs.includes(stage.name) || !fs.existsSync(stageArgs(stage, 'check')[0])) continue;
      run(stageArgs(stage, 'check'), `freshness check of ${stage.tool}`);
      proofs.push(stage.name);
    }
    assertChanges(generatorBase, new Set([...PATHS, ...derivedAllowed]));
    // Anchor the checked generator result before the train-owned writer runs.
    // Its only permitted delta is the observation stream, never a generator input.
    call(['add', '-A']);
    const shadowBase = call(['write-tree']).trim();
    // Only train squashes append; author line merges never impersonate a train.
    // The stream already exists in the inventory, so appending cannot change
    // the consumer graph (JSON contents are not graph inputs).
    let shadow = null;
    const shadowPath = 'docs/ops/INDEX-SHADOW.jsonl';
    const shadowMode = JSON.parse(fs.readFileSync(path.join(repo, 'protocol-manifest.json'), 'utf8')).consumerIndex?.mode || 'off';
    if (!['off', 'shadow'].includes(shadowMode)) fail('invalid index shadow mode');
    if (shadowMode === 'shadow' && (!entries.has('.ai/bin/ops-tools/lib/index-shadow.cjs') ||
        !entries.has(shadowPath) || !entries.has('docs/ops/test-consumers.json'))) fail('index shadow inputs unavailable');
    if (options.shadow && shadowMode === 'shadow') {
      const tool = path.join(repo, '.ai/bin/ops-tools/lib/index-shadow.cjs');
      shadow = JSON.parse(run(['-e', 'console.log(JSON.stringify(require(process.argv[1]).record(process.cwd(),process.argv[2],process.argv[3])))',
        tool, parent, options.shadow.tip], 'index shadow; repair the stream in the main integration checkout under its lock: node .ai/bin/ops-tools/lib/index-shadow.cjs repair --plan, then repair --owner <owner>, then train-land.cjs integration'));
    }
    // The observation writer may change only the train-owned stream.
    assertChanges(shadowBase, new Set(shadow?.active ? [shadowPath] : []));
    const updates = [];
    for (const name of new Set([...unionPaths, ...derivedAllowed, ...outputs.map(x => x.path), ...(shadow?.active ? [shadowPath] : [])])) {
      const file = path.join(repo, name), st = fs.lstatSync(file);
      if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) fail('generator output is not a regular private file');
      const bytes = fs.readFileSync(file);
      if (fresh.has(name) && !bytes.equals(fresh.get(name))) fail(`output changed after owning generator: ${name} (${(outputs.find(output => output.path === name) || derivedStage(name)).tool})`);
      const oid = git.strict(['hash-object', '-w', '--stdin'], 'TRAIN-LAND-GENERATED', { input: bytes }).trim();
      updates.push({ path: name, mode: entries.get(name)?.mode || '100644', oid });
    }
    return { updates, generated: [...derivedAllowed, ...outputs.map(x => x.path)], proofs, notRewritten, packages, shadow };
  } catch (e) {
    originalError = e;
    throw e;
  } finally {
    let result;
    try { result = settleRunTemp(temp); }
    catch (e) { result = { action: 'failed', reason: e.code }; }
    if (!['removed', 'gone'].includes(result.action)) {
      const detail = `CLEANUP_FAILED cleanup_error=${errorToken(result.reason)}`;
      if (originalError) originalError.detail = `${originalError.detail || originalError.message}; ${detail}`;
      else fail(`generated-merge scratch cleanup failed; ${detail}`);
    }
  }
}

module.exports = { POLICY_PATH, PINS_PATH, CITATIONS_PATH, OUTPUTS, PATHS, FIX, mergePins, mergeCitations, active, rebuild,
  derivedStage, generatedPaths, isRecord, recordTarget, packageContent };
