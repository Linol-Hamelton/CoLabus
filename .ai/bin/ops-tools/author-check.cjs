'use strict';
// Author check: affected tests, the short common set and triggered heavy tests in ONE driver
// run, plus the validator, with a receipt bound to the commit and the tree. The full suite
// stays in the landing train. Selection is author-select at depth 1; the driver is the
// repository driver, never a bare `node --test` (the driver strips NODE_TEST_CONTEXT and
// sets the fast-check switch the tests expect).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const select = require('./author-select.cjs');
const { load, readJson } = require('./lib/config.cjs');
const receipt = require('./lib/receipt.cjs');
const { secretIn } = require('../lib/secrets.cjs');
const heavyChecks = require('./lib/heavy-checks.cjs');
const sharedDocs = require('./lib/shared-docs.cjs');
const productEarly = require('./product-gate-early.cjs');
const quick = require('../lib/author-quick.cjs');

const SUMMARY = /^(?:# (?:tests|pass|fail|skipped)|not ok )/;
const ATTEMPT_PREFIX = 'author-check-';
const plain = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function gitRunner(root, run, env = process.env) {
  const spawn = run || ((file, args, opts) => spawnSync(file, args, opts));
  const childEnv = require('../repo-paths.cjs').closedGitEnv(env);
  for (const key of Object.keys(childEnv)) if (key.toUpperCase() === 'PROTOCOL_HEAVY_TREE') delete childEnv[key];
  // TRAIN-PATHS: the tree root travels as the cwd, never as a -C argument, so a git line of this
  // check names no worktree path.
  return args => {
    const r = spawn('git', args, { cwd: root, env: childEnv, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    if (r.error || r.status !== 0) throw Object.assign(new Error(`AUTHOR-CHECK-GIT: git ${args[0]} failed`), { code: 'AUTHOR-CHECK-GIT' });
    return args[0] === 'status' ? (r.stdout || '') : (r.stdout || '').trim();
  };
}
const safe = (git, args) => { try { return git(args); } catch { return ''; } };

function ownerTable(root, driverFiles) {
  const file = path.join(root, 'docs/ops/suite-timing.json');
  let owners = new Map();
  try {
    const timing = JSON.parse(fs.readFileSync(file, 'utf8'));
    owners = new Map((timing.files || []).filter(row => plain(row) && row.owner).map(row => [row.name, row.owner]));
  } catch { /* no declarations: derive from the live driver graph */ }
  return driverFiles ? select.deriveOwners(root, driverFiles, owners) : owners;
}

// The exact same mapping is available to inventory audits without executing
// the check, its heavy gate, the validator or any selected test.
function mapDriverFiles(files, driverFiles, owners) {
  const unmapped = [];
  const mapped = files.map(file => driverFiles.has(file) ? file :
    driverFiles.has(owners.get(file)) ? owners.get(file) : (unmapped.push(file), null));
  return { files: [...new Set(mapped.filter(Boolean))], unmapped };
}

// R-L2-013.22: every red product file needs its own named gate diagnosis.
// SUMMARY keeps only the unindented TAP lines, so a red real-product test reached the farm
// receipts naming the failing file but not the failing product gates, and the red was then
// classified without a diagnosis. The assertion messages of the red tests sit in the indented
// `error:` scalars of the TAP stream; the shared helper that renders the real-product diagnosis
// of the source repository carries a `failing gates: ` line followed by the
// value-safe findings (the gates themselves withhold the values). The receipt keeps those
// blocks, bounded and secret-redacted, and the gate-line contract is that one literal: no other
// first-class is parsed, no product code is imported here.
const GATE_MARKER = 'failing gates: ';
const PRODUCT_REAL = /^product-real[a-z0-9.-]*\.test\.cjs$/;
const DETAIL_BLOCKS = 40;
const DETAIL_LINES = 64;
const DETAIL_LINE_CHARS = 300;
// Closed producer vocabulary: unknown names require a contract review, never classification.
const PRODUCT_GATES = new Set(['a-forbidden', 'b-secrets', 'c-personal', 'd-encoding', 'e-size',
  'f-installability', 'g-orientation', 'h-determinism', 'i-history', 'j-product-tests']);
function gateNames(line) {
  if (!line.startsWith(GATE_MARKER)) return [];
  const names = line.slice(GATE_MARKER.length).split(',').map(name => name.trim());
  return names.length && names.every(name => PRODUCT_GATES.has(name)) ? names : [];
}

// The TAP failure blocks whose error scalar carries the gate-line contract. The error belongs
// to the `not ok` line seen last (children complete before the parent line), a secret is
// redacted before the cap (never the cap before the scan), and blocks without the contract
// never enter the receipt at all, so a suite red of hundreds of ordinary failures adds nothing.
function failureDetails(rawOutput) {
  const entries = [];
  const redact = text => {
    const line = String(text);
    if (secretIn(line)) return '[REDACTED]';
    // Clipping a contract line could turn a malformed tail into a valid name.
    if (line.startsWith(GATE_MARKER) && line.length > DETAIL_LINE_CHARS) return '[TRUNCATED]';
    return line.slice(0, DETAIL_LINE_CHARS);
  };
  let name = null;
  let file = null;
  let lines = null;
  let errorIndent = null;
  const flush = () => {
    if (name !== null && lines !== null && lines.some(line => line.includes(GATE_MARKER)) && entries.length < DETAIL_BLOCKS) {
      entries.push({ name: redact(name), lines: lines.slice(0, DETAIL_LINES), ...(file ? { file } : {}) });
    }
    name = null; file = null; lines = null; errorIndent = null;
  };
  for (const rawLine of String(rawOutput || '').split(/\r?\n/)) {
    const match = /^(\s*)(.*)$/.exec(rawLine);
    const indent = match[1].length;
    const body = match[2];
    if (/^not ok \d+ - /.test(body)) { flush(); name = body.replace(/^not ok \d+ - /, ''); continue; }
    if (body === '...') { flush(); continue; }
    // Only TAP metadata identifies the file; message text cannot lend a diagnosis
    // to another failed file. Retain a basename, never the location path.
    if (name !== null && lines === null && body.startsWith('location:')) {
      const located = /(?:^|[\\/])([A-Za-z0-9._-]+\.test\.cjs):\d+:\d+['"]?$/.exec(body.slice('location:'.length).trim().replace(/^['"]/, ''));
      if (located) file = located[1];
    }
    const error = /^error:\s*(.*)$/.exec(body);
    if (error && lines === null) {
      const scalar = error[1].trim();
      if (scalar === '' || scalar === '|-' || scalar === '|') { lines = []; errorIndent = indent; }
      else {
        let text = scalar;
        if (text.startsWith('"') && text.endsWith('"')) {
          try { text = JSON.parse(text); } catch { text = ''; }
        } else if (text.startsWith("'") && text.endsWith("'")) text = text.slice(1, -1).replace(/''/g, "'");
        // Scan the complete scalar before interpreting escaped newlines or clipping.
        lines = secretIn(text) ? ['[REDACTED]'] : text.split(/\r?\n|\\n/).slice(0, DETAIL_LINES).map(redact);
        flush();
      }
      continue;
    }
    if (lines !== null && indent > errorIndent) {
      if (lines.length < DETAIL_LINES) lines.push(redact(body));
      continue;
    }
    if (lines !== null && indent <= errorIndent) flush();
  }
  flush();
  return entries;
}

function defaultGate({ root, env, spawn, farmLease }) {
  // TRAIN-PATHS: the gate is spawned with cwd=root, a script path relative to it and the tree in
  // PROTOCOL_HEAVY_TREE only, so this process line names no worktree path. The env is the one
  // explicit child env of the check, never the ambient one. The farm lease mode is one flag; the gate proves it.
  const gateEnv = { ...env, PROTOCOL_HEAVY_TREE: root };
  const r = spawn(process.execPath, ['.ai/bin/ops-tools/heavy-gate.cjs', '--defender', 'warn', ...(farmLease ? ['--farm-lease'] : [])], { cwd: root, env: gateEnv, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const lines = String(r.stdout || '').split(/\r?\n/).filter(Boolean);
  return { ok: !r.error && r.status === 0, lines };
}

// DISK-LEAKS dli1 (design L10): ONE attempt directory per check under the shared author-check-tmp, never the shared parent itself as TEMP.
// The check starts by sweeping attempt roots (and suite roots) of EARLIER checks whose process is dead (killed, power loss) and ends by settling its
// own, success or failure, so nothing a check makes outlives it. Removal goes only through .ai/bin/lib/owned-temp.cjs (owner dead, inside the root).
// A host without the helper keeps the old behavior: the shared parent is TEMP.
function openAttempt(parent, env) {
  let helper = null;
  try { helper = require('../lib/run-temp.cjs'); } catch { return { dir: parent, helper: null, run: null, sweep: null }; }
  const sweep = helper.sweepRunTemps({ root: parent, env });
  const line = helper.sweepLine(sweep);
  if (line) process.stderr.write(`${line}\n`);
  const created = helper.createRunTemp({ root: parent, prefix: ATTEMPT_PREFIX });
  return { dir: created.ok ? created.dir : parent, helper, run: created.ok ? created : null, sweep };
}
function settleAttempt(attempt) {
  if (!attempt || !attempt.run) return null;
  return attempt.helper.settleRunTemp(attempt.run, { keep: process.env.KEEP_FIXTURES === '1' });
}

// The Defender state the gate measured. Canonical form (P-L9-002): exactly one line "HEAVY-GATE FACTS node=<version> defender=<state>"
// among the gate's lines, the state one of the four words the gate's probe returns. Anything else (no line, two lines, another
// word, trailing characters) is 'unknown': the receipt never claims a state that was not measured.
const FACTS_LINE = /^HEAVY-GATE FACTS node=v\d+\.\d+\.\d+ defender=(on|off|unreadable|not-applicable)$/;
function defenderFact(gateLines) {
  const found = (gateLines || []).filter(line => typeof line === 'string' && line.startsWith('HEAVY-GATE FACTS'));
  const match = found.length === 1 ? FACTS_LINE.exec(found[0]) : null;
  return match ? match[1] : 'unknown';
}

// The farm worker's beat names this job tree: the selector of the farm lease mode (the heavy gate proves the lease).
function beatNamesTree(farmDir, root) {
  if (!farmDir) return false;
  try {
    const beat = JSON.parse(fs.readFileSync(path.join(farmDir, 'beat.json'), 'utf8'));
    return plain(beat) && plain(beat.job) && require('./heavy-gate.cjs').jobTreeNamed(beat.job.name, root);
  } catch { return false; }
}

// The author check before readers (readers read only a green head): one command of 20 to 30 minutes that a round runs
// before any reader starts. It refuses a dirty tree before anything runs, then fixes what machines own instead of refusing it:
// the derived files are rebuilt by their owning generators and the new test files of tests/ are enrolled by the pattern of the
// precert gate (P-ENROLLED). A fix leaves changed files: the author commits them and runs the same command again, so the
// receipt always binds a committed tree. A REVIEW_PIN row is the certifier's review and only a warning here.
const READERS_COMMAND = 'node .ai/bin/ops-tools/author-check.cjs WORKTREE BASE --before-readers';
const BUDGET_MINUTES = 30;
const READERS_RUN_CAP_MS = 4 * 60 * 60000;
// The generator list and the product builder are tools of the source repository; a kernel without them skips the step.
const DERIVED_TOOL = ['.ai', 'bin', 'ops-tools', 'source', 'derived.cjs'].join('/');
const BUILDER = ['tools', 'product', 'product-build.cjs'].join('/');
const ENROLLED_FILE = /^tests\/.+\.(?:cjs|mjs|js)$/;
// The product test files build the product themselves, every shard of the product build test too; before readers the one
// product build below stands for them (the train run still runs them).
const PRODUCT_HEAVY = /^product-(?:build(?:-shard-\d+)?|real[a-z0-9.-]*)\.test\.cjs$/;
function prepareTree({ root, git, spawn, env, base }) {
  const lines = [];
  let dirty;
  try { dirty = receipt.dirtyNonJournal(git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])); }
  catch { dirty = ['unreadable worktree status']; }
  if (dirty.length) {
    return { ok: false, code: 1, fixed: [], lines: [`AUTHOR-CHECK REFUSED dirty tree: ${dirty.length} uncommitted non-journal change(s) (${dirty.slice(0, 3).join(', ')}); commit them, then run ${READERS_COMMAND}; nothing was run`] };
  }
  const fixed = [];
  const warn = [];
  let derived = { exit: 0, skipped: 'the tree carries no derived generator list' };
  if (fs.existsSync(path.join(root, DERIVED_TOOL))) {
    const r = spawn(process.execPath, [DERIVED_TOOL, 'rebuild'], { cwd: root, env, encoding: 'utf8', windowsHide: true, timeout: 20 * 60000, maxBuffer: 16 * 1024 * 1024 });
    const out = String(r.stdout || '').split(/\r?\n/);
    const changed = out.filter(line => line.startsWith('CHANGED ')).map(line => line.slice('CHANGED '.length).trim()).filter(Boolean);
    const review = out.filter(line => line.startsWith('REVIEW_PIN '));
    const failed = out.filter(line => /^(?:FAILED|BLOCKED) /.test(line)).slice(0, 5);
    // The rebuild exits 1 for review rows alone and 2 for a generator that failed.
    const broken = Boolean(r.error) || !Number.isInteger(r.status) || r.status > 1;
    derived = { exit: broken ? 2 : 0, changed, review: review.length, failed };
    if (broken) lines.push(`AUTHOR-CHECK derived: exit=2 ${failed.join(' | ') || (r.error ? r.error.code || 'spawn error' : `exit ${r.status}`)}; fix: repair the input of the named generator (node ${DERIVED_TOOL} rebuild names the stage)`);
    if (review.length) warn.push(`reader pin review pending (${review.length} REVIEW_PIN row(s)): the certifier's review, not the author's`);
    for (const file of changed) lines.push(`AUTHOR-CHECK derived: rebuilt ${file} by its owning generator`);
    fixed.push(...changed);
  }
  let enrolled = { exit: 0, added: [] };
  const manifestFile = path.join(root, 'protocol-manifest.json');
  let text = null; let manifest = null;
  try { text = fs.readFileSync(manifestFile, 'utf8'); manifest = JSON.parse(text); } catch { manifest = null; }
  if (plain(manifest) && manifest.role === 'source' && Array.isArray(manifest.tests)) {
    let added = [];
    try { added = git(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${base}...HEAD`]).split('\0').filter(Boolean); }
    catch { enrolled = { exit: 2, added: [], error: `the files added since ${base} cannot be read` }; }
    const known = new Set([...(manifest.managed || []), ...(manifest.source || []), ...manifest.tests]);
    const missing = added.filter(file => ENROLLED_FILE.test(file) && !known.has(file));
    if (missing.length && `${JSON.stringify(manifest, null, 2)}\n` !== text) {
      enrolled = { exit: 2, added: [], missing };
      lines.push(`AUTHOR-CHECK enrolled: exit=2 ${missing.length} new test file(s) not enrolled and protocol-manifest.json is not in its canonical form; fix: add ${missing.slice(0, 3).join(', ')} to its tests list`);
    } else if (missing.length) {
      manifest.tests.push(...missing);
      fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      enrolled = { exit: 0, added: missing };
      lines.push(`AUTHOR-CHECK enrolled: ${missing.length} new test file(s) added to the tests list of protocol-manifest.json: ${missing.slice(0, 5).join(', ')}`);
      fixed.push('protocol-manifest.json');
    } else if (enrolled.error) lines.push(`AUTHOR-CHECK enrolled: exit=2 ${enrolled.error}`);
  }
  if (derived.exit || enrolled.exit) return { ok: false, code: 1, fixed, warn, derived, enrolled, lines };
  if (fixed.length) {
    lines.push(`AUTHOR-CHECK FIXED ${fixed.length} file(s): commit them, then run ${READERS_COMMAND} again; no test was run and no receipt was written`);
    return { ok: false, code: 1, fixed, warn, derived, enrolled, lines };
  }
  return { ok: true, fixed, warn, derived, enrolled, lines };
}

// One product build, only when the change touches shipped files: the early product gate names them (checked: the changed
// shipped files, deferred: the shipped outputs the build regenerates). The build is a test copy for f-installability, so it
// runs every product gate but the product tests, among them b-secrets and i-history that the early gate cannot judge
// without the built tree. Its directories live in the attempt directory of this check and go with it.
function productBuildStep({ early, spawn, spawnOptions, tempRoot, timeoutMs, node = { file: process.execPath, version: process.version } }) {
  if (!early || early.applicable === false) return { row: { exit: 0, skipped: 'no early product gate in this kernel' }, line: 'AUTHOR-CHECK productBuild: skipped (no early product gate in this kernel)' };
  const shipped = [...new Set([...(early.checked || []), ...(early.deferred || []).map(row => row.file)].filter(file => typeof file === 'string'))];
  if (!shipped.length) return { row: { exit: 0, skipped: 'no shipped file changed', shipped: 0 }, line: 'AUTHOR-CHECK productBuild: skipped (no shipped file changed)' };
  const plan = spawn(node.file, [BUILDER, 'plan', '--json'], { ...spawnOptions, timeout: 300000, maxBuffer: 64 * 1024 * 1024 });
  let hash = null;
  try { hash = JSON.parse(String(plan.stdout || '')).manifestHash || null; } catch { hash = null; }
  if (typeof hash !== 'string' || !hash) return { row: { exit: 2, shipped: shipped.length, error: 'the product plan gave no manifest hash' }, line: 'AUTHOR-CHECK productBuild: exit=2 the product plan gave no manifest hash' };
  const work = path.join(tempRoot, 'product-work');
  fs.mkdirSync(work, { recursive: true });
  const built = spawn(node.file, [BUILDER, 'build', '--out', path.join(tempRoot, 'product-out'), '--expect-hash', hash, '--work', work, '--copy-for', 'f-installability'],
    { ...spawnOptions, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  const out = String(built.stdout || '').split(/\r?\n/);
  const failedGates = out.map(line => /^gate ([a-z]-[a-z-]+): FAIL/.exec(line)).filter(Boolean).map(m => m[1]);
  const findings = out.filter(line => line.startsWith('  - ')).slice(0, 12).map(line => (secretIn(line) ? '[REDACTED]' : line.slice(4, 304)));
  const exit = built.error ? 2 : Number.isInteger(built.status) ? built.status : 2;
  const timedOut = built.error?.code === 'ETIMEDOUT';
  return { row: { exit, shipped: shipped.length, failedGates, findings, node: node.version, ...(timedOut ? { error: 'ETIMEDOUT' } : {}) },
    line: `AUTHOR-CHECK productBuild: exit=${exit} shipped=${shipped.length}${failedGates.length ? ` failed=${failedGates.join(',')}` : ''}${timedOut ? ' (timed out)' : ''}` };
}

// The budget of the check before readers. A check slower than its budget still states its result, and says it was slow:
// the receipt carries the minutes, the warning and PASS-WITH-WARNINGS, the ledger row carries overBudget. Never a silent pass.
function budgetOf(startedMs, endMs, limitMinutes) {
  const minutes = +((endMs - startedMs) / 60000).toFixed(1);
  return { limitMinutes, minutes, over: minutes > limitMinutes };
}

function run(options = {}) {
  const holder = {};
  try { return runChecks(options, holder); } finally { holder.settled = settleAttempt(holder.attempt); }
}

function runChecks(options, holder) {
  const root = path.resolve(options.root || '.');
  // An inherited operator base can span unrelated trains and shared policies.
  // The caller must choose the reviewed branch base for the seat-safe tier.
  if (options.light && (typeof options.base !== 'string' || !options.base.trim())) {
    return { ok: false, code: 2, light: true, partial: true,
      lines: ['AUTHOR-CHECK LIGHT REFUSED: explicit BASE required; use author-check.cjs ROOT BASE --light'] };
  }
  const inputEnv = options.env || process.env;
  const cfg = options.cfg || load({ root, env: options.env || process.env });
  const author = options.author || cfg.author;
  const base = options.base || author.baseRef;
  const spawn = options.spawn || ((file, args, opts) => spawnSync(file, args, opts));
  const git = options.git || gitRunner(root, spawn, options.env || process.env);
  const now = options.now || (() => Date.now());
  const readers = options.beforeReaders === true;
  const startedAll = now();
  const lines = [];
  const say = text => { lines.push(text); if (options.onLine) options.onLine(text); };
  const sharedWarnings = options.policy ? [] : sharedDocs.authorWarnings(git, base);
  sharedWarnings.forEach(say);

  // This tier is read-only, seat-safe and never writes an author-check receipt: it is the quick author check, the
  // same module the author command and the precert gate run. An injected content provider of a harness is the provider
  // of its early product part, and the lines of the early product gates are printed before the facts.
  if (options.light) {
    const result = (options.quickFacts || quick.quickFacts)({ root, base, ...(options.productCheck ? { productEarly: options.productCheck } : {}) });
    const refused = result.facts.filter(f => !f.ok && f.level !== 'warn');
    return { ok: refused.length === 0, ...(refused.length ? { code: 1 } : {}), light: true, partial: true, facts: result.facts, skipped: result.skipped,
      lines: [...lines, ...(result.productLines || []), ...quick.lines(result), 'AUTHOR-CHECK LIGHT: quick author check only; farm author check pending'] };
  }

  // Route before selection, gate, temp creation or any receipt. A queued job
  // is an admission, never a successful check or a green receipt.
  if (!options.list || options.policy) {
    const route = heavyChecks.route(cfg, inputEnv, options.exists);
    const policy = { mode: cfg.heavyChecks || 'local', farmSubmit: cfg.farmSubmit, ...cfg.heavyPolicy, executor: route.executor || null, refusal: route.refused ? route.lines[0] : null };
    const policyLine = `AUTHOR-CHECK POLICY ${JSON.stringify(policy)}`;
    if (options.policy) return { ok: true, policy, lines: [policyLine] };
    if (route.refused) return { ...route, policy, lines: [...lines, policyLine, ...route.lines] };
    if (readers) {
      const prepared = (options.prepare || prepareTree)({ root, git, spawn, env: inputEnv, base });
      if (!prepared.ok) return { ...prepared, policy, lines: [...lines, policyLine, ...prepared.lines] };
      holder.prepared = prepared;
      for (const line of prepared.lines) say(line);
    }
    // An injected selection and process runner describe an execution harness,
    // not a real Git repository. Its content provider must be injected too.
    // Real execution and the CLI always run the default content preflight.
    if (!options.selection || !options.spawn || options.productCheck) {
      const early = (options.productCheck || productEarly.run)({ root, base });
      if (!early.ok) return { ...early, policy, lines: [...lines, policyLine, ...early.lines] };
      holder.productEarly = early;
      for (const line of early.lines) say(line);
    }
    if (route.executor === 'farm') {
      const submitted = heavyChecks.submit({ root, cfg, git, spawn, base, env: inputEnv });
      return { ...submitted, policy, lines: [policyLine, ...sharedWarnings, ...(holder.productEarly?.lines || []), ...submitted.lines] };
    }
    say(policyLine);
  }

  // Affected-only runs are switched off unless the one switch of the selector is on: the check then asks for the
  // full plan, every enrolled test, and says so in one line. A farm author-check job switches them on for itself: when
  // the farm worker's beat names this job tree the check asks the heavy gate for the farm lease mode, and only a lease
  // the beat proves for an author-check job of this tree turns the affected scope on (the gate proves it again before
  // anything runs). The switch is the job's, never global; no environment value selects or grants it.
  const affectedSwitch = require('../protocol-affected.cjs');
  const farmDir = cfg.workRoot ? path.join(cfg.workRoot, 'farm-quiet') : null;
  const farmLease = options.farmLease === 'beat' ? beatNamesTree(farmDir, root) : options.farmLease === true;
  let leaseAffected = false;
  if (farmLease) {
    const proof = (options.leaseProof || (() => require('./heavy-gate.cjs').farmLease({ farmDir, tree: root, host: os.hostname(), now: now() })))();
    leaseAffected = proof.ok === true;
    say(proof.ok ? `AUTHOR-CHECK FARM-LEASE job=${proof.job.id}: affected scope on for this author-check job` : `AUTHOR-CHECK FARM-LEASE unproven (${proof.reason}): the heavy gate will refuse`);
  }
  // The check before readers runs the affected tests of the change; the full run stays with the train.
  const full = !readers && !options.selection && !affectedSwitch.affectedRunsOn(inputEnv) && !leaseAffected;
  if (full) say(`AUTHOR-CHECK ${affectedSwitch.AFFECTED_OFF}: every enrolled test is selected`);
  if (readers) say(`AUTHOR-CHECK BEFORE-READERS: affected tests of the change, budget ${author.budgetMinutes || BUDGET_MINUTES} minutes`);
  let selection = options.selection || select.select({ root, base, depth: author.defaultDepth, author, git, exists: options.exists, readFile: options.readFile, full });
  const productDeferred = readers ? selection.tests.filter(test => PRODUCT_HEAVY.test(path.basename(String(test)))) : [];
  if (productDeferred.length) {
    selection = { ...selection, tests: selection.tests.filter(test => !productDeferred.includes(test)) };
    say(`AUTHOR-CHECK BEFORE-READERS: ${productDeferred.length} product test file(s) left to the train run, the one product build stands for them: ${productDeferred.slice(0, 5).join(', ')}`);
  }
  // A reader pin that waits for the certifier's review (REVIEW_PIN rows of the derived step) keeps the test files that judge
  // the pins (author.pinWait of the project layer) red by construction until the pin carry; the certifier the receipt admits
  // makes that review. While the rows wait those files leave the run, named in the receipt and in a warning; the train run
  // still runs them after the carry.
  const pinWait = readers && holder.prepared && holder.prepared.derived.review > 0 ? selection.tests.filter(test => (author.pinWait || []).includes(test)) : [];
  if (pinWait.length) {
    selection = { ...selection, tests: selection.tests.filter(test => !pinWait.includes(test)) };
    say(`AUTHOR-CHECK PINS-WAIT ${holder.prepared.derived.review} review row(s): ${pinWait.join(', ')} left to the run after the pin carry`);
  }
  if (!options.list) say(select.estimateLine(selection));
  const budgetMs = (author.budgetMinutes || BUDGET_MINUTES) * 60000;
  if (readers && Number.isFinite(selection.estimateMs) && selection.estimateMs > budgetMs) {
    say(`AUTHOR-CHECK OVER-BUDGET estimate=${(selection.estimateMs / 60000).toFixed(1)} budgetMinutes=${budgetMs / 60000}: the recorded times of the selection exceed the budget; the check runs and reports its minutes`);
  }
  const capWarning = select.capLine(selection);
  if (!options.list && capWarning) say(capWarning);
  const partOf = test => { const reason = selection.reasons[test] || ''; return Object.hasOwn(author.heavy || {}, test) ? 'heavy' : reason === 'common' ? 'common' : reason.startsWith('heavy') ? 'heavy' : 'affected'; };
  const groups = { common: [], affected: [], heavy: [] };
  const trainOnly = author.trainOnly || [];
  for (const test of selection.tests) if (!trainOnly.includes(test)) groups[partOf(test)].push(test);

  if (options.list) {
    // Inventory discovery and mapping are read-only. Inspect the complete
    // enrollment as well as this selection; a quiet branch must not hide gaps.
    const driver = require('../protocol-test.cjs');
    const listed = new Set(driver.selectTierFiles(root, true));
    const owners = ownerTable(root, listed);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8'));
    const unmapped = mapDriverFiles(selection.tests, listed, owners).unmapped;
    const inventoryUnmapped = mapDriverFiles(manifest.tests, listed, owners).unmapped;
    return { ok: !unmapped.length && !inventoryUnmapped.length, list: true, selection, groups, unmapped, inventoryUnmapped,
      lines: [JSON.stringify({ base, groups, reasons: selection.reasons, estimate: { milliseconds: Number.isFinite(selection.estimateMs) ? selection.estimateMs : null, timedFiles: selection.timedFiles || 0, capWarning }, unmapped, inventoryUnmapped }, null, 2), ...lines] };
  }

  // PROTO-DEC-0249 items 2 and 3 (P-153, P-154): environment facts and at most the configured number of heavy runs at once.
  // The gate waits for a slot; a refusal ends the check before anything is run. Defender is a warning here, not a refusal.
  // TRAIN-PATHS: the one explicit child env of the check (TEMP/TMP, PROTOCOL_TEST_POWERSHELL) is built before the gate call
  // and rides every child with cwd=root, so the spawn lines of this check name no worktree path.
  const parentTemp = options.tempRoot || cfg.tempRoot;
  fs.mkdirSync(parentTemp, { recursive: true });
  holder.attempt = openAttempt(parentTemp, options.env || process.env);
  const tempRoot = holder.attempt.dir;
  const env = { ...(options.env || process.env), TEMP: tempRoot, TMP: tempRoot };
  for (const key of Object.keys(env)) if (['PROTOCOL_HEAVY_TREE', 'PROTOCOL_OPERATOR_HEAVY'].includes(key.toUpperCase())) delete env[key];
  if (!env.PROTOCOL_TEST_POWERSHELL) {
    const systemRoot = env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows';
    env.PROTOCOL_TEST_POWERSHELL = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  // Before readers the check runs with the documented Node runtime, which need not be the first node on PATH: a test that
  // starts `node` by name must meet the same runtime, so its directory leads PATH (one key, whatever its spelling).
  // The product build is no heavy test run and its gates judge content only: it runs with the first node of the PATH the
  // check received, which can be much faster than the documented runtime on large shipped sets; its row names the version.
  let buildNode = { file: process.execPath, version: process.version };
  if (readers) {
    const key = Object.keys(env).find(name => name.toUpperCase() === 'PATH') || 'PATH';
    const found = spawn('node', ['-p', 'process.execPath + "|" + process.version'], { env, encoding: 'utf8', windowsHide: true, timeout: 30000 });
    const [file, version] = String((found && found.stdout) || '').trim().split('|');
    if (found && !found.error && found.status === 0 && path.isAbsolute(file || '') && /^v\d+\.\d+\.\d+$/.test(version || '')) buildNode = { file, version };
    env[key] = [path.dirname(process.execPath), env[key]].filter(Boolean).join(path.delimiter);
  }
  const gate = (options.gate || defaultGate)({ root, env, spawn, farmLease });
  for (const line of gate.lines) say(line);
  if (!gate.ok) {
    say('AUTHOR-CHECK REFUSED by the heavy gate (PROTO-DEC-0249); nothing was run');
    return { ok: false, refused: true, code: 3, selection, groups, lines };
  }

  // The local route verified a positive operator grant before selection or I/O.
  // Preserve that grant for the driver; this starter cannot authorize itself.
  const spawnOptions = { cwd: root, env: { ...env, PROTOCOL_OPERATOR_HEAVY: inputEnv.PROTOCOL_OPERATOR_HEAVY }, encoding: 'utf8', windowsHide: true };
  // TRAIN-PATHS: the driver and the validator are reached through script paths relative to the
  // root they run in; the select summary stays under the neutral temp root (it names no worktree).
  const driverScript = path.relative(root, cfg.driver);
  const validatorScript = path.relative(root, cfg.validator);

  // The selection reaches the driver as a summary whose files are marked failed. A driver
  // that cannot list its own inventory is a red part: an empty listing must never turn into
  // a green receipt with nothing run.
  let listed = spawn(process.execPath, [driverScript, '--root', '.', '--list', '--with-mutations'], { ...spawnOptions, timeout: 300000 });
  const listingFallback = Boolean(listed.error || listed.status !== 0);
  if (listingFallback) {
    say('AUTHOR-CHECK note: mutation inventory unavailable; falling back to --list');
    listed = spawn(process.execPath, [driverScript, '--root', '.', '--list'], { ...spawnOptions, timeout: 300000 });
  }
  const listFailed = Boolean(listed.error) || listed.status !== 0;
  const driverFiles = new Set(String(listed.stdout || '').split(/\r?\n/).filter(Boolean));
  const owners = ownerTable(root, driverFiles);
  // Before readers a selected file whose driver is a product test file (a helper owned by it) leaves the run with it: the
  // one product build stands for that driver, so it never starts a product build of its own.
  // The check before readers judges the blocking set of the train run: the driver's listing without the mutation tier.
  // A selected file whose driver is only in the mutation tier leaves the run, named in the receipt (mutationTier); when that
  // listing cannot be read nothing leaves.
  const mutationTier = [];
  if (readers && !listingFallback && !listFailed) {
    const blocking = spawn(process.execPath, [driverScript, '--root', '.', '--list'], { ...spawnOptions, timeout: 300000 });
    const blockingFiles = !blocking.error && blocking.status === 0 ? new Set(String(blocking.stdout || '').split(/\r?\n/).filter(Boolean)) : null;
    const driverOf = test => (driverFiles.has(test) ? test : owners.get(test));
    for (const name of blockingFiles && blockingFiles.size ? Object.keys(groups) : []) {
      const moved = groups[name].filter(test => typeof driverOf(test) === 'string' && driverFiles.has(driverOf(test)) && !blockingFiles.has(driverOf(test)));
      if (!moved.length) continue;
      groups[name] = groups[name].filter(test => !moved.includes(test));
      mutationTier.push(...moved);
    }
    if (mutationTier.length) say(`AUTHOR-CHECK BEFORE-READERS: ${mutationTier.length} file(s) of the mutation tier left to their own tier: ${mutationTier.slice(0, 5).join(', ')}`);
  }
  // A selected file that is no driver entry and has no owner is run by no driver, the train run included; before readers it
  // is named in the receipt (noDriver) and in a warning instead of making the receipt red.
  const noDriver = [];
  if (readers && !listingFallback && !listFailed) {
    for (const name of Object.keys(groups)) {
      const moved = groups[name].filter(test => !driverFiles.has(test) && !owners.get(test));
      if (!moved.length) continue;
      groups[name] = groups[name].filter(test => !moved.includes(test));
      noDriver.push(...moved);
    }
    if (noDriver.length) say(`AUTHOR-CHECK warn: ${noDriver.length} selected file(s) no driver runs: ${noDriver.slice(0, 5).join(', ')}`);
  }
  if (readers) {
    const driverOf = test => (driverFiles.has(test) ? test : owners.get(test));
    for (const name of Object.keys(groups)) {
      const moved = groups[name].filter(test => typeof driverOf(test) === 'string' && PRODUCT_HEAVY.test(path.basename(driverOf(test))));
      if (!moved.length) continue;
      groups[name] = groups[name].filter(test => !moved.includes(test));
      for (const test of moved) if (!productDeferred.includes(test)) productDeferred.push(test);
      say(`AUTHOR-CHECK BEFORE-READERS: ${moved.length} ${name} file(s) owned by a product test file left to the train run: ${moved.slice(0, 5).join(', ')}`);
    }
  }
  const unmapped = [];
  const toDriver = files => {
    const mapped = mapDriverFiles(files, driverFiles, owners);
    unmapped.push(...mapped.unmapped);
    return mapped.files;
  };
  const byPart = Object.fromEntries(['common', 'affected', 'heavy'].map(name => [name, toDriver(groups[name])]));
  const all = [...new Set(Object.values(byPart).flat())];
  const unmappedTests = selection.tests.filter(test => unmapped.includes(test));
  // MD0 freshness runs separately and is outside the main selection groups.
  const grouped = new Set(Object.values(groups).flat());
  const coverageSelected = selection.tests.filter(test => !trainOnly.includes(test) && grouped.has(test));
  const coverageLinks = select.coverageLinks(root, coverageSelected, driverFiles, owners);

  const started = now();
  const summaryPath = path.join(tempRoot, `select-${process.pid}.json`);
  fs.writeFileSync(summaryPath, JSON.stringify({ files: all.map(name => ({ name, status: 'fail' })) }));
  // --conc bounds the files the driver runs at once (the load of the machine the check runs on); absent, the driver chooses.
  const concArgs = Number.isInteger(options.conc) && options.conc >= 1 && options.conc <= 8 ? ['--conc', String(options.conc)] : [];
  // Before readers a selection slower than the budget still runs to its end and reports its minutes: a run cut at the cap
  // would leave a red receipt that no author round can turn green on this machine (rule of no dead ends).
  const runCapMs = readers ? READERS_RUN_CAP_MS : select.CAP_MS;
  const r = all.length
    ? spawn(process.execPath, [driverScript, '--root', '.', '--rerun-failed', summaryPath, ...concArgs], { ...spawnOptions, maxBuffer: 512 * 1024 * 1024, timeout: runCapMs })
    : { status: 0, stdout: '', stderr: '' };
  const wallMs = now() - started;
  if (r.error?.code === 'ETIMEDOUT') say(`AUTHOR-CHECK TIMEOUT files=${all.length} minutes=${(wallMs / 60000).toFixed(1)} capMinutes=${runCapMs / 60000} tests=${all.join(',')}`);
  const rawOutput = `${r.stdout || ''}\n${r.stderr || ''}`;
  const output = rawOutput.split(/\r?\n/).filter(line => SUMMARY.test(line));

  let fileStatus = new Map();
  let skippedTests = [];
  let runFileTiming = new Map();
  try {
    const summary = path.join(root, '.ai/runtime/test-summaries/run-summary.json');
    const data = JSON.parse(fs.readFileSync(summary, 'utf8'));
    if (fs.statSync(summary).mtimeMs >= started) {
      fileStatus = new Map((data.files || []).map(row => [row.name, row.status]));
      skippedTests = data.skippedTests || [];
      // The long-pole pulse (finding 11.99 / R-L2-013.21): copy the per-file run results
      // (duration and start offset) out of the one summary the check and the suite runner
      // share, into the receipt - the durable record of this author-check run. Unknown
      // seconds or a start without a stamp stay null (unproven, never zero).
      runFileTiming = new Map((data.files || [])
        .filter(row => plain(row) && typeof row.name === 'string' && row.name.length > 0)
        .map(row => [row.name, {
          seconds: Number.isFinite(row.seconds) && row.seconds >= 0 ? row.seconds : null,
          startMs: Number.isSafeInteger(row.startMs) && row.startMs >= 0 ? row.startMs : null,
        }]));
    }
  } catch { /* no current summary: execution coverage must refuse by name */ }

  const results = {};
  if (holder.productEarly) results.productContent = { exit: 0, partial: true, sourceSha: holder.productEarly.sourceSha || null,
    gates: (holder.productEarly.results || []).map(row => ({ gate: row.gate, ok: row.ok })),
    checked: holder.productEarly.checked || [], deferred: holder.productEarly.deferred || [] };
  const entryFiles = all.filter(file => ['pass', 'fail'].includes(fileStatus.get(file)));
  const coverage = select.accountCoverage(coverageSelected, entryFiles, coverageLinks, unmapped);
  if (!coverage.ok) {
    const files = [...coverage.refused.map(row => row.file), ...coverage.unaccounted];
    results.coverage = { exit: 2, files };
    say(`AUTHOR-CHECK coverage: exit=2 ${files.join(',')}`);
  } else results.coverage = { exit: 0, files: [] };
  const warn = [...sharedWarnings];
  const freshnessStarted = now();
  // A separate driver owns exactly one claim. Never inspect its TAP text to
  // distinguish freshness from another assertion, or consult branch/env names.
  for (const test of trainOnly) {
    const fresh = spawn(process.execPath, [driverScript, '--root', '.', '--file', test],
      { ...spawnOptions, env: { ...spawnOptions.env, PROTOCOL_CONSUMER_FRESHNESS_STRICT: '1' }, timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    const stale = !fresh.error && fresh.status === 1 && !fresh.signal;
    results[`trainOnly:${test}`] = { exit: stale ? 0 : fresh.error || fresh.signal || !Number.isInteger(fresh.status) ? 2 : fresh.status,
      observedExit: Number.isInteger(fresh.status) ? fresh.status : null, stale };
    if (stale) {
      const warning = 'consumer-index stale (package branch; the landing train regenerates it)';
      warn.push(warning);
      say(`AUTHOR-CHECK warn: ${warning}`);
    }
  }
  const freshnessMs = now() - freshnessStarted;
  if (listFailed) {
    results.list = { exit: 2, error: listed.error ? (listed.error.code || 'spawn error') : `exit ${listed.status}` };
    say(`AUTHOR-CHECK list: exit=2 ${results.list.error}`);
  }
  if (unmappedTests.length) {
    results.unmappedTests = { exit: 2, files: unmappedTests };
    say(`AUTHOR-CHECK unmappedTests: exit=2 ${unmappedTests.slice(0, 5).join(',')}`);
  }
  for (const [name, files] of Object.entries(byPart)) {
    const skippedFiles = files.filter(file => fileStatus.get(file) === 'skip');
    const failed = files.filter(file => fileStatus.get(file) && !['pass', 'skip', 'unknown'].includes(fileStatus.get(file)));
    const unknown = files.filter(file => !fileStatus.has(file) || fileStatus.get(file) === 'unknown');
    const exit = !files.length ? 0 : failed.length ? 1 : unknown.length && r.status !== 0 ? (r.status || 2) : 0;
    results[name] = { files: files.length, exit, failedFiles: failed, skippedFiles,
      passedFiles: files.filter(file => fileStatus.get(file) === 'pass'), unknownFiles: unknown.length };
    say(`AUTHOR-CHECK ${name}: files=${files.length} exit=${exit} skipped=${skippedFiles.length}${failed.length ? ` failed=${failed.slice(0, 5).join(',')}` : ''}`);
  }
  results.run = {
    exit: r.error ? 2 : (r.status === null || r.status === undefined ? 2 : r.status),
    error: r.error ? (r.error.code || 'spawn error') : null,
    wallMs,
    failing: output.filter(line => line.startsWith('not ok')).slice(0, 40),
    tests: output.filter(line => line.startsWith('# tests ')).pop() || null,
    fail: output.filter(line => line.startsWith('# fail ')).pop() || null,
    skipped: output.filter(line => line.startsWith('# skipped ')).pop() || null,
    skippedWithReason: skippedTests.filter(row => typeof row.reason === 'string' && row.reason.trim() && row.reason !== 'unspecified').length,
    skippedTests,
  };
  say(`AUTHOR-CHECK run: files=${all.length} exit=${results.run.exit} ${results.run.fail || ''} ${(wallMs / 60000).toFixed(1)} min`);

  // R-L2-013.22: the red product-real family is named by the
  // per-file statuses, falling back to the kept failing lines when the summary was not
  // current; the receipt carries the failed product gate names and their findings (the gates
  // withhold the values themselves), and a red product-real whose gate names did not arrive
  // marks the whole receipt unclassified, so a gateless red is never read as a load class
  // (R-L2-013.22).
  const family = file => PRODUCT_REAL.test(path.basename(String(file)));
  const failedStatus = status => status && !['pass', 'skip', 'unknown'].includes(status);
  const redProductReal = [];
  const addRed = name => { if (!redProductReal.includes(name)) redProductReal.push(name); };
  for (const [name, status] of fileStatus) if (family(name) && failedStatus(status)) addRed(path.basename(String(name)));
  for (const line of results.run.failing || []) {
    const named = Array.from(line.matchAll(/[A-Za-z0-9._-]+\.test\.cjs/g), match => match[0]).filter(family);
    for (const name of named) addRed(name);
  }
  const gates = [];
  const gateFindings = [];
  const diagnosedFiles = new Set();
  for (const entry of failureDetails(rawOutput)) {
    if (!redProductReal.includes(entry.file)) continue;
    const named = entry.lines.flatMap(gateNames);
    if (!named.length) continue;
    diagnosedFiles.add(entry.file);
    for (const trimmed of named) {
      if (trimmed && !gates.includes(trimmed)) gates.push(trimmed);
    }
    for (const line of entry.lines) {
      if (gateFindings.length < DETAIL_LINES) gateFindings.push(line);
    }
  }
  const unclassifiedGateless = redProductReal.some(file => !diagnosedFiles.has(file));
  results.productGates = { exit: unclassifiedGateless ? 2 : redProductReal.length ? 1 : 0, red: redProductReal, gates, findings: gateFindings, unclassified: unclassifiedGateless };
  say(`AUTHOR-CHECK productGates: red=${redProductReal.length} gates=${gates.join(',') || '(none)'}${unclassifiedGateless ? ' (R-L2-013.22: unclassified)' : ''}`);
  if (unclassifiedGateless) warn.push('product-real red without failing product gate names in the receipt (R-L2-013.22): unclassified');

  if (readers) {
    results.derived = holder.prepared.derived;
    results.enrolled = holder.prepared.enrolled;
    warn.push(...holder.prepared.warn);
    if (noDriver.length) warn.push(`${noDriver.length} selected file(s) no driver runs: ${noDriver.slice(0, 5).join(', ')}`);
    for (const line of holder.prepared.warn) say(`AUTHOR-CHECK warn: ${line}`);
    const step = (options.productBuild || productBuildStep)({ early: holder.productEarly, spawn, spawnOptions, tempRoot, timeoutMs: 25 * 60000, node: buildNode });
    results.productBuild = step.row;
    say(step.line);
  }

  const validator = spawn(process.execPath, [validatorScript, '--root', '.'], { ...spawnOptions, timeout: 600000 });
  results.validator = { exit: validator.status === null || validator.status === undefined ? 2 : validator.status };
  say(`AUTHOR-CHECK validator: exit=${results.validator.exit}`);

  // The language contract is checked heuristically on this range:
  // WARN-only third-party step on the range this check already checks (base..HEAD).
  // Findings never fail the check; only an internal refusal of the tool does.
  const langArgs = ['.ai/bin/ops-tools/language-check.cjs', '--root', '.'];
  if (base) langArgs.push('--base', base);
  const lang = spawn(process.execPath, langArgs, { ...spawnOptions, timeout: 300000 });
  results.lang = { exit: lang.error || lang.status === null || lang.status === undefined ? 2 : lang.status };
  const langLines = String(lang.stdout || '').split(/\r?\n/).filter(Boolean);
  say(`AUTHOR-CHECK lang: exit=${results.lang.exit} findings=${langLines.filter(line => line.startsWith('LANG ') && !line.startsWith('LANG SUMMARY')).length}`);
  for (const line of langLines) if (line.startsWith('LANG ')) say(`AUTHOR-CHECK lang: ${line}`);

  const head = safe(git, ['rev-parse', 'HEAD']);
  const tree = safe(git, ['rev-parse', 'HEAD^{tree}']);
  const branch = (safe(git, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
  let dirty;
  try { dirty = receipt.dirtyNonJournal(git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])); }
  catch { dirty = ['unreadable worktree status']; }
  const baseSha = safe(git, ['rev-parse', base]);
  const budget = readers ? budgetOf(startedAll, now(), budgetMs / 60000) : null;
  if (budget && budget.over) {
    const slow = Object.entries(Object.fromEntries(runFileTiming)).filter(([, row]) => Number.isFinite(row.seconds)).sort((a, b) => b[1].seconds - a[1].seconds).slice(0, 3);
    warn.push(`over budget: the check took ${budget.minutes} minutes, its budget is ${budget.limitMinutes}`);
    say(`AUTHOR-CHECK OVER-BUDGET minutes=${budget.minutes} budgetMinutes=${budget.limitMinutes}${slow.length ? ` slowest=${slow.map(([name, row]) => `${name}:${Math.round(row.seconds)}s`).join(',')}` : ''}`);
  }
  const ok = Object.values(results).every(row => row.exit === 0) && dirty.length === 0;
  if (unmapped.length) say(`AUTHOR-CHECK note: ${unmapped.length} selected files have no driver entry or owner: ${unmapped.slice(0, 5).join(', ')}`);

  const value = {
    schema: receipt.SCHEMA, rule: readers ? 'author-check before readers (driver)' : 'author-check 2026-10-25 (driver)', worktree: root, branch, head, tree, base, unmapped,
    ...(readers ? { mode: 'before-readers', budget, productDeferred, pinWait, mutationTier, noDriver } : {}),
    baseSha, dirtyNonJournal: dirty, listingFallback, at: new Date(now()).toISOString(), ok, groups, results, warn,
    coverage,
    marked: warn.length ? (ok ? 'PASS-WITH-WARNINGS' : 'FAIL-WITH-WARNINGS') : null,
    // R-L2-013.22: the classification of a red product-real. A red
    // product-real with its gate names in the receipt is GATE-NAMED; the same red without
    // them is UNCLASSIFIED and blocks classification of the run.
    classification: redProductReal.length ? (unclassifiedGateless ? 'UNCLASSIFIED' : 'GATE-NAMED') : null,
    timing: { mainMs: wallMs, freshnessMs,
      // per-file run results of this author-check run for the long-pole pulse (finding 11.99);
      // empty when the summary was not current - the pulse then reports the run unproven.
      files: Object.fromEntries([...runFileTiming.entries()].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)), },
    tempSweep: holder.attempt.sweep,
    // the machine facts a certification scope compares: the Node of this check and the Defender state the gate measured
    environment: { node: process.version, defender: defenderFact(gate.lines) },
  };
  const dir = options.receiptRoot || cfg.receiptRoot;
  const file = receipt.writeReceipt(dir, value, fs);
  receipt.appendLedger(dir, {
    at: value.at, branch, head, ok, warn, marked: value.marked,
    wallMin: +((wallMs + freshnessMs) / 60000).toFixed(1), files: selection.tests.length,
    exits: Object.fromEntries(Object.entries(results).map(([key, row]) => [key, row.exit])),
    ...(readers ? { mode: 'before-readers', overBudget: budget.over } : {}),
  }, fs);
  say(`AUTHOR-CHECK ${ok ? warn.length ? 'PASS-WITH-WARNINGS' : 'PASS' : 'FAIL'} receipt ${file}${dirty.length ? ' (uncommitted non-journal changes: commit first, then rerun)' : ''}`);
  return { ok, receipt: value, receiptFile: file, selection, groups, results, lines, unmapped };
}

function main(argv) {
  const args = argv.slice();
  const lightIndex = args.indexOf('--light');
  const light = lightIndex >= 0;
  if (light) args.splice(lightIndex, 1);
  const policyIndex = args.indexOf('--policy');
  const policy = policyIndex >= 0;
  if (policy) args.splice(policyIndex, 1);
  const listIndex = args.indexOf('--list');
  const list = listIndex >= 0;
  if (list) args.splice(listIndex, 1);
  const readersIndex = args.indexOf('--before-readers');
  const beforeReaders = readersIndex >= 0;
  if (beforeReaders) args.splice(readersIndex, 1);
  const concIndex = args.indexOf('--conc');
  let conc;
  if (concIndex >= 0) { conc = Number(args[concIndex + 1]); args.splice(concIndex, 2); }
  const root = path.resolve(args[0] || '.');
  const base = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
  let result;
  const emitted = [];
  try {
    if (light && (list || policy)) throw new Error('--light cannot be combined with --list or --policy');
    if (beforeReaders && (light || list || policy)) throw new Error('--before-readers cannot be combined with --light, --list or --policy');
    if (concIndex >= 0 && !(Number.isInteger(conc) && conc >= 1 && conc <= 8)) throw new Error('--conc must be an integer 1..8');
    // On a farm worker the check asks for the farm lease mode when the worker's own beat names this job tree (see run).
    result = run({ root, base, list, policy, light, beforeReaders, conc, farmLease: !light && !list && !policy ? 'beat' : false, onLine: line => { emitted.push(line); process.stdout.write(`${line}\n`); } });
  }
  catch (e) { process.stderr.write(`${e.message}\n`); return 2; }
  for (const line of result.lines) if (!emitted.includes(line)) process.stdout.write(`${line}\n`);
  return result.code !== undefined ? result.code : result.ok ? 0 : 1;
}

module.exports = { run, main, SUMMARY, ownerTable, mapDriverFiles, failureDetails, prepareTree, productBuildStep, budgetOf, READERS_COMMAND, BUDGET_MINUTES };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
