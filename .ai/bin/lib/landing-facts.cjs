'use strict';
// Canonical inputs: full lower-case Git commit/tree ids; committed regular blobs;
// bounded, unique-key UTF-8 JSON farm records in the installation's declared root.
// Farm JSON may use CRLF; links, duplicate keys, undecodable or moving records
// refuse. Hashes establish repeatability, never the identity of a farm writer.
// Candidate code is never executed. Source tooling is loaded from this installation.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const safe = require('./path-safe.cjs');
const text = require('./text-safe.cjs');
const { secretIn } = require('./secrets.cjs');
const quarantine = require('./flake-quarantine.cjs');
const HOME = path.resolve(__dirname, '../../..');
const load = file => require(file);
const farmAggregator = () => load(path.join(HOME, 'tools/farm/shard-aggregate.cjs'));
const SHA = /^[0-9a-f]{40}$/;
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const BOUNDARY = 'FARM_WRITER_BOUNDARY: procedural; record digests do not authenticate writers';
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// The refusals that prove nothing about the run, because a read did not answer or the reading history moved meanwhile. The mark
// is for the reader of a launch receipt, which asks once more (farm-author-receipt.cjs); a landing refuses as before.
const REPEATS = Object.freeze(['HISTORY_MOVED', 'SHARE_UNREAD', 'GIT_NO_ANSWER']);
const fail = (code, detail, repeat) => { throw Object.assign(Error(detail), { code, repeat }); };
const farmCode = suffix => `LANDING_FARM_${suffix}`;
const json = bytes => {
  const decoded = text.decode(bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
  if (!decoded.ok) fail(farmCode('RESULT_INVALID'), 'record encoding');
  return text.parseJsonUnique(decoded.text);
};

function gitReader(root, env = process.env) {
  const cleanEnv = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const k of Object.keys(cleanEnv)) if (/^GIT_/i.test(k) && !['GIT_OPTIONAL_LOCKS', 'GIT_TERMINAL_PROMPT'].includes(k)) delete cleanEnv[k];
  return { strict(args, unused, options = {}) {
    const r = spawnSync('git', args, { cwd: root, env: require('../repo-paths.cjs').closedGitEnv(cleanEnv), encoding: options.buffer ? undefined : 'utf8',
      input: options.input, windowsHide: true, timeout: 30000, maxBuffer: 128 * 1024 * 1024 });
    if (r.error) fail('LANDING_REPOSITORY_INVALID', `git ${args[0]} failed without an answer (${KNOWN_CODES.has(r.error.code) ? r.error.code : 'error'})`, 'GIT_NO_ANSWER');
    if (!(options.accepted || [0]).includes(r.status)) fail('LANDING_REPOSITORY_INVALID', `git ${args[0]} failed`);
    return r.stdout;
  } };
}

// No checkout or candidate script is needed for an exact-tree reader.
function snapshot(git, head) {
  const entries = new Map(git.strict(['ls-tree', '-r', '-z', head]).split('\0').filter(Boolean).map(line => {
    const m = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40})\t(.+)$/.exec(line);
    if (!m) fail('LANDING_REPOSITORY_INVALID', 'tree inventory');
    return [m[4], { mode: m[1], type: m[2], oid: m[3] }];
  }));
  const cache = new Map();
  const bytes = (_, name) => {
    const e = entries.get(name);
    if (!e) return null;
    if (e.type !== 'blob' || !['100644', '100755'].includes(e.mode)) fail('LANDING_REPOSITORY_INVALID', `non-regular blob ${name}`);
    if (!cache.has(name)) cache.set(name, Buffer.from(git.strict(['cat-file', 'blob', e.oid], undefined, { buffer: true })));
    return cache.get(name);
  };
  const query = (_, args) => {
    if (args[0] === 'ls-files') return ''; // committed snapshots have no untracked input
    if (args[0] !== 'grep') fail('LANDING_REPOSITORY_INVALID', 'snapshot query');
    // git grep exit 1 means an empty inventory, not an unavailable repository.
    const output = git.strict(['grep', '-l', '-I', '-E', 'worklog|journals-archive', head, '--', 'tests', 'tools', 'docs/ops'],
      undefined, { accepted: [0, 1] });
    return output.split('\n').filter(Boolean).map(n => n.slice(head.length + 1))
      .filter(n => /\.(cjs|mjs|js|ts|tsx|jsx|py|ps1|sh)$/.test(n) && !n.startsWith('docs/ops/journals-archive/')).sort().join('\n');
  };
  return { bytes, git: query, entries, cache };
}

// Reader pins that wait are no refusal: the landing rebuilds them with their generator and the archive step judges the
// corpus once per release. A source contract pin that waits still refuses; a malformed inventory refuses.
function readerFacts(root, source, corpus, derived) {
  const findings = derived.pins(root, source);
  if (findings.length) fail('LANDING_READER_PINS', findings.join('\n'));
}

function quarantineFacts({ root, source, base, head, git, rows, now }) {
  if (!rows.length) return rows; // the aggregate names missing/pending shards
  const raw = source.bytes(root, quarantine.FILE);
  const text = (_, name, cap) => { const b = source.bytes(root, name); return b && b.length <= cap ? b.toString('utf8') : null; };
  const register = raw === null ? { state: 'absent', rows: [], closed: new Map(), problems: [] } : quarantine.parseRegister(raw.toString('utf8'));
  if (raw !== null) {
    register.problems.push(...quarantine.treeProblems(root, register.rows, register.closed, text));
    register.state = register.problems.length ? 'invalid' : 'ok';
  }
  // The non-blocking list of the same head, by the same rules as the runner: a listed failure is not a red here either.
  const listRaw = source.bytes(root, quarantine.LIST_FILE);
  const list = listRaw === null ? null : quarantine.parseList(listRaw.toString('utf8'));
  const listProblems = list === null ? [] : list.problems.length ? list.problems : quarantine.listTreeProblems(root, list.files, text);
  register.list = list === null ? { state: 'absent', files: new Map(), problems: [] }
    : listProblems.length ? { state: 'invalid', files: new Map(), problems: listProblems } : { state: 'ok', files: list.files, problems: [] };
  const changed = new Set(git.strict(['diff', '--name-only', '--no-renames', '-z', base, head, '--']).split('\0').filter(Boolean));
  const verdict = quarantine.suiteVerdict({ summaries: rows.filter(r => r.summary).map(r => ({ name: r.dir, data: r.summary })),
    register, nowMs: now, changed });
  if (!verdict.ok) fail(farmCode('RED'), verdict.lines.join('\n'));
  // Only a proven quarantine lowering may normalize the raw fail counters for
  // the strict aggregator. Unknown status is never normalized.
  return rows.map(r => {
    const s = r.summary;
    if (!s || !(s.counts?.fail > 0 || s.files.some(f => f.status === 'fail'))) return r;
    const failures = s.failures;
    if (s.exit !== 0 || !s.quarantine?.lowered || s.quarantine.red !== 0 ||
      !Array.isArray(failures) || !failures.length || failures.length !== s.counts.fail ||
      failures.some(f => f.covered !== true) || s.files.some(f => f.status === 'fail' &&
        (f.quarantined !== true || !failures.some(q => (q.entry || q.file) === f.name)))) return r;
    const summary = { ...s, counts: { ...s.counts, fail: 0, skip: s.counts.skip + s.counts.fail },
      files: s.files.map(f => f.status === 'fail' ? { ...f, status: 'skip' } : f) };
    // The original raw hash was checked before normalization. Preserve it in
    // the raw digest inventory; these in-memory rows have their own hash.
    const summarySha256 = hash(`${JSON.stringify(summary, null, 1)}\n`);
    return { ...r, summary, summarySha256, shard: r.shard && { ...r.shard, summarySha256 } };
  });
}

function isSourceInstallation(trusted = json(fs.readFileSync(path.join(HOME, 'protocol-manifest.json')))) {
  return trusted.role === 'source' || fs.existsSync(path.join(HOME, 'tools/farm/share-records.cjs'));
}

// Collect the path identities from the same raw diff that packageContent validates and hashes.
function packageSide(git, generated, train, head) {
  let raw;
  const content = generated.packageContent({ strict(args, ...rest) {
    const result = git.strict(args, ...rest);
    if (args.includes('--raw')) raw = result.split('\0');
    return result;
  } }, train, head);
  const entries = new Map();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const name = raw[i + 1];
    if (generated.PATHS.has(name) && name !== generated.PINS_PATH && name !== generated.CITATIONS_PATH) continue;
    // Both endpoints matter even if a merge kept the entire branch copy.
    entries.set(name, raw[i]);
  }
  if (entries.size !== content.paths) fail('LANDING_REPOSITORY_INVALID', 'package path inventory');
  return { ...content, head, entries };
}

// Compare the additions, removals and changed classifications of this branch only.
function inventoryDelta(git, side, name, pins) {
  const rows = ref => {
    const line = git.strict(['ls-tree', '-z', ref, '--', name]);
    const result = new Map();
    if (!line) return result;
    if (!line.startsWith('100644 blob ')) fail('LANDING_REPOSITORY_INVALID', 'inventory mode');
    const doc = json(git.strict(['cat-file', 'blob', ref + ':' + name], undefined, { buffer: true }));
    if (!pins) {
      const { consumers, exclusions, ...fields } = doc;
      for (const [field, value] of Object.entries(fields)) result.set('field:' + field, { value });
    }
    for (const section of pins ? ['pins'] : ['consumers', 'exclusions']) {
      const list = pins ? doc : doc[section];
      if (!Array.isArray(list)) fail('LANDING_REPOSITORY_INVALID', 'inventory shape');
      for (const { sha256, digest, ...row } of list) {
        const key = section + ':' + row.path;
        if (!row.path || typeof row.path !== 'string' || result.has(key)) fail('LANDING_REPOSITORY_INVALID', 'inventory path');
        result.set(key, row);
      }
    }
    return result;
  };
  const before = rows(side.fork), after = rows(side.head);
  for (const [key, row] of before) {
    if (require('node:util').isDeepStrictEqual(row, after.get(key))) after.delete(key);
    else after.set(key, [row, after.get(key)]);
  }
  return after;
}

function comparePackage(git, train, earlier, head, reading = false) {
  const generated = load(path.join(HOME, '.ai/bin/ops-tools/lib/generated.cjs'));
  const bound = packageSide(git, generated, train, earlier), own = packageSide(git, generated, train, head);
  const differing = [...new Set([...bound.entries.keys(), ...own.entries.keys()])].filter(name => {
    const pins = name === generated.PINS_PATH;
    if (reading && (pins || name === generated.CITATIONS_PATH)) {
      const current = inventoryDelta(git, own, name, pins);
      try {
        return !require('node:util').isDeepStrictEqual(inventoryDelta(git, bound, name, pins), current);
      } catch (error) {
        if (error.repeat) throw error;
        return true; // An unreadable earlier inventory cannot carry this reading.
      }
    }
    return bound.entries.get(name) !== own.entries.get(name);
  }).sort();
  return { equal: differing.length === 0, differing, digest: own.digest, paths: own.paths };
}

// Only an own ancestor with the same package delta can count. Journal entries and
// review records are inert, except for the prompt that defines the review.
function readingRule(git, train, head, ownHeads) {
  const cache = new Map();
  return earlier => {
    if (earlier === head) return { accepted: true, differing: [] };
    if (!SHA.test(earlier) || !SHA.test(train) || !SHA.test(head)) return { accepted: false, differing: [] };
    if (!cache.has(earlier)) {
      ownHeads ??= new Set(git.strict(['rev-list', head, '--not', train]).trim().split('\n'));
      if (!ownHeads.has(earlier)) return { accepted: false, differing: [] };
      const { differing } = comparePackage(git, train, earlier, head, true);
      const { isRecord } = load(path.join(HOME, '.ai/bin/ops-tools/lib/generated.cjs'));
      const accepted = differing.every(name => (isRecord(name) ||
        (/^\.ai\/worklog\/[A-Za-z0-9_-][A-Za-z0-9_.-]*\.md$/.test(name) && name !== '.ai/worklog/README.md')) && !/audit-prompt/i.test(name));
      cache.set(earlier, { accepted, differing });
    }
    return cache.get(earlier);
  };
}

function landingFacts(options = {}) {
  const root = path.resolve(options.root || process.cwd()), recordsRead = new Map(), listings = new Map(), proofs = [];
  const answer = { schema: 'landing-facts/1', head: SHA.test(options.head || '') ? options.head : null,
    tree: SHA.test(options.tree || '') ? options.tree : null, ok: false, verdict: 'REFUSED',
    applicable: true, writerBoundary: BOUNDARY, reasons: [], records: [] };
  const git = options.git || gitReader(root, options.env);
  // A reader launch only (lib/farm-author-receipt.cjs): the finding facts a further reading settles are collected here.
  const readerOpen = options.readerLaunch === true ? [] : undefined;
  let farmRoot, readingHistory;
  const bytesOf = name => {
    const got = safe.realInside(farmRoot, path.join(farmRoot, name), { refuseHardlinks: true });
    if (!got.ok || !got.exists || got.type !== 'file') fail(farmCode('RESULT_INVALID'), `unsafe or missing ${name}`);
    const file = path.join(farmRoot, name), st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 16 * 1024 * 1024 || st.nlink !== 1) fail(farmCode('RESULT_INVALID'), `record bounds ${name}`);
    return fs.readFileSync(file);
  };
  const read = (name, isJson = true) => {
    const bytes = bytesOf(name), digest = hash(bytes);
    const previous = recordsRead.get(name);
    if (previous && previous !== digest) fail(farmCode('UNSETTLED'), `record changed ${name}`);
    recordsRead.set(name, digest);
    return isJson ? json(bytes) : bytes;
  };
  let site;
  try {
    site = 'manifest.read';
    const manifest = fs.readFileSync(path.join(root, 'protocol-manifest.json'));
    site = 'manifest.parse';
    const installation = json(manifest);
    site = 'installation.read';
    const trusted = json(fs.readFileSync(path.join(HOME, 'protocol-manifest.json')));
    const sourceInstallation = isSourceInstallation(trusted);
    if (sourceInstallation && installation.role === 'installed') fail(farmCode('REQUIRED'), 'source installation cannot skip landing verification through an installed-role manifest');
    // The process environment is not a declaration of a trusted farm root.
    const policy = sourceInstallation ? trusted : installation;
    const workRoot = policy.workRoot;
    const declared = options.farmRoot || policy.landingFarmRoot ||
      (installation.role !== 'installed' && workRoot ? path.join(workRoot, 'farm') : null);
    if (installation.role === 'installed' && !declared) {
      Object.assign(answer, { ok: true, verdict: 'NOT_APPLICABLE', applicable: false, reasons: [{ code: 'LANDING_NOT_APPLICABLE', detail: 'installed project without declared farm root; existing host checks decide' }] });
      return answer;
    }
    if (!declared) fail(farmCode('REQUIRED'), 'installation has no declared farm root');
    site = 'farm-root.check';
    const checkedRoot = safe.realInside(declared, declared, { allowRoot: true });
    if (readerOpen && checkedRoot.reason === 'root-missing') answer.planError = 'ENOENT';
    if (!path.isAbsolute(declared) || !checkedRoot.ok) fail(farmCode('RESULT_INVALID'), 'farm root refused');
    farmRoot = path.resolve(declared);
    site = 'git.rev-parse';
    if (!SHA.test(options.head || '') || !SHA.test(options.tree || '') ||
      git.strict(['rev-parse', '--verify', '--end-of-options', `${options.head}^{commit}`]).trim() !== options.head ||
      git.strict(['rev-parse', '--verify', '--end-of-options', `${options.head}^{tree}`]).trim() !== options.tree) fail(farmCode('HEAD_TREE_MISMATCH'), 'candidate must name its full exact commit and tree');
    site = 'git.ls-tree';
    const source = snapshot(git, options.head);
    site = 'tooling.load';
    // Source helpers belong to this trusted installation, not to the candidate.
    const records = load(path.join(HOME, 'tools/farm/share-records.cjs'));
    const aggregate = farmAggregator();
    const productShard = load(path.join(HOME, 'tools/farm/product-shard.cjs'));
    const corpus = load(path.join(HOME, 'tools/archive/required-corpus.cjs'));
    const derived = load(path.join(HOME, '.ai/bin/ops-tools/source/derived.cjs'));
    const pb = load(path.join(HOME, 'tools/product/product-build.cjs'));
    const trainDocs = load(path.join(HOME, '.ai/bin/ops-tools/lib/train-docs.cjs'));
    site = 'git.merge-base';
    const base = options.base || git.strict(['merge-base', options.head,
      `refs/remotes/origin/${installation.integrationBranch}`]).trim();
    if (!SHA.test(base)) fail('LANDING_REPOSITORY_INVALID', 'candidate base unavailable');
    site = 'publication.check';
    const content = pb.earlyContentCheck({ root, base, source: options.head, publication: true, typedDeferral: true });
    if (!content.ok) fail('LANDING_PUBLICATION_REFUSED', 'publication provenance findings remain');
    const needsProduct = content.nonCopy?.length > 0;
    site = 'farm.plans.list';
    const names = fs.readdirSync(path.join(farmRoot, 'shard-plans')).filter(n => /^[A-Za-z0-9._-]+\.json$/.test(n)).sort();
    listings.set('shard-plans', names);
    site = 'farm.plan.read';
    const all = names.map(n => {
      const name = `shard-plans/${n}`;
      try { return { name, plan: read(name) }; }
      catch (error) {
        if (readerOpen) answer.unreadPlan = n;
        throw error;
      }
    });
    let plans = all.filter(r => r.plan.head === options.head);
    // The run proves the package content, not the head hash: without a run of the candidate itself, the run of its
    // nearest matching earlier head (a commit of the branch the train does not hold) counts when both heads carry the same
    // package content against the train they land on. Generated files are rebuilt by the landing and do not count.
    const ran = { head: options.head, tree: options.tree, source };
    const skipped = [];
    let journalGap = false;
    const bindEarlier = () => {
      if (!SHA.test(options.train || '')) return false;
      site = 'content.bind';
      const earlier = git.strict(['rev-list', options.head, '--not', options.train]).split('\n').filter(h => SHA.test(h) && h !== options.head);
      let changed;
      for (const head of earlier) {
        if (!all.some(r => r.plan.head === head && !skipped.some(s => s.name === r.name))) continue;
        const own = comparePackage(git, options.train, head, options.head);
        journalGap = !own.equal;
        if (journalGap && (!own.differing.every(name => name.startsWith('.ai/worklog/')) ||
          !git.strict(['diff', '--name-only', '-z', '--no-renames', head, options.head])
            .split('\0').filter(Boolean).every(name => name.startsWith('.ai/worklog/')))) {
          changed ??= head;
          continue;
        }
        Object.assign(ran, { head, tree: git.strict(['rev-parse', '--verify', '--end-of-options', `${head}^{tree}`]).trim(), source: snapshot(git, head) });
        answer.contentBound = { head, digest: own.digest, paths: own.paths };
        plans = all.filter(r => r.plan.head === head);
        return true;
      }
      if (changed) fail(farmCode('REQUIRED'), `no raw plan of the candidate; the package content changed after the run of ${changed}; run the full farm suite on ${options.head}`);
      return false;
    };
    const readCandidates = () => plans.map(({ name, plan }) => {
      site = 'farm.plan.verify';
      records.verifyPlan(plan);
      if (plan.tree !== ran.tree) fail(farmCode('HEAD_TREE_MISMATCH'), 'plan tree differs');
      site = 'farm.collect';
      const collected = aggregate.collectShare(farmRoot, plan, options.now || Date.now());
      site = 'farm.record.read';
      for (const d of collected.digests) {
        if (d.file.endsWith('/')) continue; // checked again through collectShare below
        if (/^[0-9a-f]{64}$/.test(d.sha256)) {
          read(d.file);
          if (recordsRead.get(d.file) !== d.sha256) fail(farmCode('UNSETTLED'), `collector changed ${d.file}`);
        }
      }
      if (cancelledPlan(plan, collected, plans, aggregate.attemptOf)) {
        skipped.push({ name, plan, collected });
        return null;
      }
      if (plan.selection !== undefined) fail(farmCode('NOT_FULL'), 'selection plan is not a full run');
      site = 'suite.read';
      let suite = trainDocs.suiteAt(git, ran.head, plan.withMutations).map(name => ({ name, blob: ran.source.entries.get(name)?.oid }));
      // A plan that left the product build out covers the suite less the product-real files only when the delta of the
      // candidate from this landing's own base has no shipped path (tools/farm/product-shard.cjs).
      if (plan.product?.mode === 'skipped') {
        const delta = productShard.shippedDelta(root, base, options.head, pb);
        if (delta.refused) fail(farmCode('COVERAGE_INVALID'), `the plan left the product build out: ${delta.refused}`);
        if (delta.shipped.length) fail(farmCode('COVERAGE_INVALID'), `the plan left the product build out, but ${delta.shipped.length} shipped paths changed from the landing base: ${delta.shipped.slice(0, 5).join(', ')}`);
        const left = suite.filter(f => productShard.isProductReal(f.name)).map(f => f.name).sort();
        if (JSON.stringify(left) !== JSON.stringify(plan.product.files)) fail(farmCode('COVERAGE_INVALID'), 'the product-real files the plan left out are not those of the suite');
        suite = suite.filter(f => !productShard.isProductReal(f.name));
      }
      site = 'suite.coverage';
      // Git says it without any farm record: an empty test file proves nothing, whatever a result file states about it.
      const empty = suite.find(f => f.blob === EMPTY_BLOB);
      if (empty) fail(farmCode('COVERAGE_INVALID'), `the test file ${empty.name} is empty`);
      const coverage = aggregate.suiteProblem(plan, suite);
      if (coverage) fail(farmCode('COVERAGE_INVALID'), coverage);
      site = 'farm.select';
      const times = collected.jobs.filter(r => r.job.plan?.sha256 === plan.planSha256).map(r => Date.parse(r.job.submittedAt));
      return { name, plan, suite, collected, stamp: times.length ? Math.max(...times) : -1 };
    }).filter(Boolean);
    let candidates = readCandidates();
    while (candidates.length === 0 && bindEarlier()) candidates = readCandidates();
    if (candidates.length && journalGap && !skipped.length && !readerOpen) {
      fail(farmCode('REQUIRED'), `no raw plan of the candidate; the package content changed after the run of ${ran.head}`);
    }
    if (!candidates.length) {
      skipped.forEach(reread);
      if (skipped.length) fail(farmCode('CANCELLED'), 'every attempt of each plan was cancelled');
      fail(farmCode('REQUIRED'), 'no raw plan of the candidate');
    }
    // A newer incomplete run of the same candidate cannot hide behind an older green.
    candidates.sort((a, b) => b.stamp - a.stamp);
    const chosen = candidates[0], { plan, suite, collected } = chosen;
    if (candidates.length > 1 && candidates[1].stamp === chosen.stamp) fail(farmCode('RESULT_INVALID'), 'ambiguous deciding plans');
    for (const { job } of collected.jobs) {
      if (job.kind === 'shard' && job.verifies === undefined && job.sha === ran.head && job.tree === ran.tree &&
        job.plan?.sha256 !== plan.planSha256 && !plans.some(p => p.plan.planSha256 === job.plan?.sha256)) fail(farmCode('COVERAGE_INVALID'), 'rerun names another or missing plan digest');
      if (job.plan?.sha256 === plan.planSha256 && (job.sha !== ran.head || job.tree !== ran.tree)) fail(farmCode('HEAD_TREE_MISMATCH'), 'job head/tree differs from plan');
    }
    // Validate raw summaries before allowing quarantine to normalize proven failures.
    let unreadShard = false;
    for (const r of collected.results) {
      // An unread shard has no digest to compare. A proven mismatch in any row still decides immediately.
      if (r.summary && r.shard === undefined) unreadShard = true;
      else if (r.summary && r.shard?.summarySha256 !== r.summarySha256) fail(farmCode('RESULT_INVALID'), 'raw summary hash differs');
      if (r.done?.attempt !== undefined && r.done.attempt !== (r.job.attempt || 0)) fail(farmCode('RESULT_INVALID'), 'done attempt differs from job');
    }
    if (unreadShard) fail(farmCode('RESULT_INVALID'), 'cannot read shard for raw summary', 'SHARE_UNREAD');
    site = 'farm.rank';
    if (collected.results.some(r => !Number.isFinite(Date.parse(r.job.submittedAt))) ||
      collected.attempts.some(a => !Number.isFinite(Date.parse(a.submittedAt)))) fail(farmCode('RESULT_INVALID'), 'attempt submission time unavailable');
    site = 'farm.aggregate';
    const selecting = aggregate.aggregate({ plan, suite, ...collected });
    if (selecting.pending.length) fail(farmCode('UNSETTLED'), selecting.reasons.join('; '));
    const selected = collected.results.filter(r => selecting.shards.some(s => s.jobId === r.job.id &&
      s.host === r.done?.host && s.attempt === aggregate.attemptOf(r.job)));
    const finished = r => Math.max(...[r.shard?.finishedAt, r.done?.at].map(Date.parse).filter(Number.isFinite));
    answer.decidingAttempts = selected.map(r => {
      const raw = collected.results.find(row => row.dir === r.dir);
      return { index: r.job.plan.index, jobId: r.job.id, host: r.done.host, attempt: raw.job.attempt || 0,
        submittedAt: r.job.submittedAt, finishedAt: r.shard?.finishedAt, doneAt: r.done.at, nodeVersion: r.summary?.nodeVersion ?? null };
    });
    site = 'quarantine.check';
    const normalized = quarantineFacts({ root, source: ran.source, base, head: ran.head, git, rows: selected, now: options.now || Date.now() });
    // At the same attempt number, a backdated submission cannot conceal a
    // red result completed later or in the same millisecond. An explicitly superseded attempt stays superseded.
    site = 'farm.later';
    for (const deciding of selected) for (const later of collected.results.filter(r => r.job.plan.index === deciding.job.plan.index &&
      aggregate.attemptOf(r.job) === aggregate.attemptOf(deciding.job) &&
      r.dir !== deciding.dir && finished(r) >= finished(deciding))) {
      const checked = quarantineFacts({ root, source: ran.source, base, head: ran.head, git, rows: [later], now: options.now || Date.now() });
      const probe = aggregate.aggregate({ plan, suite, results: [...normalized.filter(r => r.job.plan.index !== later.job.plan.index), ...checked],
        attempts: [], unsettled: [], unread: [] });
      if (probe.verdict !== 'green') fail(farmCode('RED'), `later finished result ${later.dir} supersedes the deciding proof: ${probe.reasons.join('; ')}`);
    }
    site = 'farm.receipt';
    const replacements = new Map(normalized.map(r => [r.dir, r]));
    const receipt = aggregate.aggregate({ plan, suite, ...collected, results: collected.results.map(r => replacements.get(r.dir) || r) });
    answer.farm = { plan: chosen.name, planSha256: plan.planSha256, receiptSha256: receipt.receiptSha256,
      shards: receipt.shards, files: receipt.files.length, counts: receipt.counts };
    if (!receipt.ready || receipt.unsettled.length || receipt.unread.length || receipt.pending.length) fail(farmCode('UNSETTLED'), receipt.reasons.join('; '), receipt.unread.length ? 'SHARE_UNREAD' : undefined);
    if (!receipt.complete || receipt.shards.length !== plan.count || receipt.unproven !== 0) fail(farmCode('RESULT_INVALID'), receipt.reasons.join('; ') || 'incomplete results');
    if (receipt.verdict !== 'green' || receipt.counts.fail !== 0) {
      const mismatch = selected.some(r => r.shard && (r.shard.head !== ran.head || r.shard.tree !== ran.tree) || r.summary?.head !== ran.head);
      fail(farmCode(mismatch ? 'HEAD_TREE_MISMATCH' : 'RED'), receipt.reasons.join('; '));
    }
    if (needsProduct) {
      for (const row of selected) {
        site = 'product.list';
        const dir = `results/${row.dir}/product-gates`;
        let files;
        try { files = fs.readdirSync(path.join(farmRoot, dir)).sort(); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
        listings.set(dir, files);
        if (!Array.isArray(row.shard?.productGates) || JSON.stringify(files) !== JSON.stringify(row.shard.productGates.map(r => r.file))) fail('LANDING_PRODUCT_REQUIRED', 'product inventory is not bound by shard.json');
        for (const n of files) {
          site = 'product.read';
          if (!/^[A-Za-z0-9._-]+\.json$/.test(n)) fail('LANDING_PRODUCT_REQUIRED', 'product gate inventory invalid');
          const proof = read(`${dir}/${n}`);
          if (row.shard.productGates.find(r => r.file === n)?.sha256 !== recordsRead.get(`${dir}/${n}`)) fail('LANDING_PRODUCT_REQUIRED', 'product inventory digest differs from shard.json');
          if (proof.schema !== 'farm-suite-product-gates/1' || proof.head !== ran.head || proof.tree !== ran.tree ||
            proof.jobId !== row.job.id || proof.manifestHash !== content.manifestHash || proof.exit !== 0 || !SHA.test(proof.commit || '') ||
            !Array.isArray(proof.gates) || proof.gates.length !== pb.GATES.length ||
            pb.GATES.some(g => proof.gates.filter(r => r.gate === g && r.status === 'PASS').length !== 1) ||
            !row.summary.files.some(f => f.name.startsWith('tests/') && /^product(?:-real|-build)/.test(f.name.slice('tests/'.length)) && f.status === 'pass')) fail('LANDING_PRODUCT_REQUIRED', 'product gate inventory is not an exact green build of this shard');
          proofs.push(`${dir}/${n}`);
        }
      }
      if (!proofs.length) fail('LANDING_PRODUCT_REQUIRED', 'non-copy projection requires exported gates of a passing product-building test in this run');
    }
    site = 'reader.pins';
    readerFacts(root, source, corpus, derived);
    const train = options.train || base;
    site = 'findings.check';
    const findings = sourceInstallation ? load(path.join(HOME, '.ai/bin/lib/finding-to-test.cjs')) : null;
    if (findings && findings.active(git.strict(['ls-tree', '-z', train, '--', findings.EXPERIENCE]))) {
      const { stream, streams, unknown } = load(path.join(HOME, 'tools/assign/launch-facts.cjs'))
        .names({ worktree: root, head: options.head, branch: options.branch, stream: options.stream });
      if (unknown.length || !stream) findings.refuse('reading history: register the canonical package stream for this candidate');
      const ownHeads = new Set(git.strict(['rev-list', options.head, '--not', train]).trim().split('\n').filter(Boolean));
      const history = findings.readHistory(git, { streams: new Set([stream, ...streams]), ownHeads }, readerOpen);
      readingHistory = history;
      const proofHead = readerOpen && journalGap ? ran.head : options.head;
      const reading = readingRule(git, train, options.head, ownHeads);
      answer.findingTests = findings.checkFindings({ records: history.records, head: proofHead, source, git, open: readerOpen,
        acceptsVote: h => reading(h).accepted,
        landedProofs: history.records.some(record => record.rows.length) ? landedFindingProofs(git, train) : undefined,
        farmFiles: receipt.files.filter(file => ran.source.entries.get(file.name)?.oid === source.entries.get(file.name)?.oid),
        loadProofTools: () => ({ hardening: load(path.join(HOME, 'tools/hardening/release.cjs')), schema: load(path.join(HOME, 'tools/hardening/receipt.cjs')),
          recipes: load(path.join(HOME, 'tools/hardening/run.cjs')) }),
        loadReceipts: () => load(path.join(HOME, 'tools/open-register/hardening.cjs')).readShareReceipts(farmRoot)
          .filter(row => row.body.probeFrom === proofHead).map(row => {
            const dir = path.posix.dirname(row.name), job = read(`${dir}/job.json`), done = read(`${dir}/done.json`), body = read(row.name);
            if (body.receiptSha256 !== row.body.receiptSha256 || job.id !== body.jobId || job.sha !== body.head || job.tree !== body.tree ||
                job.recipe !== body.recipe || job.mode !== body.mode || (job.mode === 'before-fix' && job.probeFrom !== body.probeFrom) || done.exit !== 0) {
              findings.refuse('farm reproduction records changed or disagree: settle the job and rerun its proof');
            }
            return { name: row.name, body };
          }) });
      answer.findingTests.history = { streams: [...new Set([stream, ...streams])].sort(), stamp: history.stamp };
    }
    // Repeat the farm readers after product, pin and finding checks.
    // No cached green result crosses a landing effect. The chosen plan and every skipped cancelled plan are
    // collected again; a skipped plan is read here too when no candidate is left.
    function reread({ name, plan, collected }) {
      site = 'farm.recollect';
      const after = aggregate.collectShare(farmRoot, plan, options.now || Date.now());
      if (JSON.stringify(after.digests) !== JSON.stringify(collected.digests) || after.unsettled.length || after.unread.length) {
        const moved = [...after.unsettled, ...after.unread][0] || after.digests.find((d, i) => JSON.stringify(d) !== JSON.stringify(collected.digests[i]))?.file || collected.digests[after.digests.length]?.file;
        fail(farmCode('UNSETTLED'), `farm changed during landing check: ${moved} of run ${name} head ${plan.head}`, after.unread.length ? 'SHARE_UNREAD' : undefined);
      }
    }
    // A verified plan of another head is a record of another run; every other record read here is this head's own (an
    // unknown identity stays own).
    const foreign = new Set();
    for (const row of all) {
      if (row.plan.head === ran.head || skipped.some(s => s.name === row.name) || !SHA.test(row.plan.head || '')) continue;
      try { records.verifyPlan(row.plan); foreign.add(row.name); } catch { /* not proven foreign: keep in the pin */ }
    }
    // rff1 R3: the farm keeps writing other runs during this check (a submit, a requeue, a result). A change of the records of
    // another run (a plan of another head that changed, left or appeared, and is still a verified plan of another head or gone)
    // refuses nothing: the check of this head's own records is repeated once and passes when they are unchanged. A change of this
    // head's own records, or a plan file whose run is not proven another, still refuses and names the file and the run it belongs to.
    const runOf = file => { const row = all.find(r => r.name === file); return row ? `run ${file} head ${row.plan.head}` : `run ${chosen.name} head ${ran.head}`; };
    const planHead = name => { try { const p = json(bytesOf(name)); records.verifyPlan(p); return SHA.test(p.head || '') ? p.head : null; } catch { return null; } };
    const otherRun = name => {
      try { fs.lstatSync(path.join(farmRoot, name)); } catch (e) { return e.code === 'ENOENT'; }
      const head = planHead(name);
      return head !== null && head !== ran.head && head !== options.head;
    };
    const planRun = name => `run ${name} head ${planHead(name) || 'unproven'}`;
    const recheck = () => {
      let others = false;
      reread(chosen);
      skipped.forEach(reread);
      site = 'farm.reread';
      for (const [file, digest] of recordsRead) {
        if (!foreign.has(file)) { if (!fs.existsSync(path.join(farmRoot, file)) || hash(bytesOf(file)) !== digest) fail(farmCode('UNSETTLED'), `record changed ${file} of ${runOf(file)}`); continue; }
        let now = null;
        try { now = hash(bytesOf(file)); } catch { /* left or unsafe: otherRun decides */ }
        if (now === digest) continue;
        if (!otherRun(file)) fail(farmCode('UNSETTLED'), `record changed ${file} of ${planRun(file)}`);
        others = true;
      }
      site = 'farm.relist';
      for (const [dir, names] of listings) {
        const current = fs.readdirSync(path.join(farmRoot, dir)).filter(n => dir !== 'shard-plans' || /^[A-Za-z0-9._-]+\.json$/.test(n)).sort();
        if (JSON.stringify(current) === JSON.stringify(names)) continue;
        if (dir !== 'shard-plans') fail(farmCode('UNSETTLED'), `inventory changed ${dir} of ${runOf(dir)}`);
        // every listed plan was read, so the reread above already refused an own plan that left; this stays fail-closed
        for (const n of names.filter(n => !current.includes(n))) if (!foreign.has(`shard-plans/${n}`)) fail(farmCode('UNSETTLED'), `inventory changed shard-plans: shard-plans/${n} left, of ${runOf(`shard-plans/${n}`)}`);
        for (const n of current.filter(n => !names.includes(n))) if (!otherRun(`shard-plans/${n}`)) fail(farmCode('UNSETTLED'), `inventory changed shard-plans: shard-plans/${n} appeared, of ${planRun(`shard-plans/${n}`)}`);
        others = true;
      }
      return others;
    };
    // the own records are checked a second time only after a change of another run, never a third time
    if (recheck()) recheck();
    if (readingHistory && !readingHistory.unchanged()) fail('LANDING_FINDING_TO_TEST', 'reading history changed during the check: repeat landing against the new reading inventory', 'HISTORY_MOVED');
    // A launch rechecks all landing facts, but pins only candidate dependencies.
    // Exclude only schema/digest-verified foreign plans. Unknown identity stays
    // bound. Keep every same-head plan and every collected attempt/result, even
    // those that did not decide. The full audit inventory below is unchanged.
    if (readerOpen && skipped.length) answer.cancelledHeads = [...new Map(skipped
      .filter(s => s.plan.head !== ran.head).map(s => [s.plan.head, s.plan.tree]))];
    answer.launchIdentity = { schema: 'farm-launch-identity/1', head: ran.head, tree: ran.tree, plan: chosen.name,
      records: [...recordsRead].filter(([file]) => !foreign.has(file)).sort(([a], [b]) => a.localeCompare(b))
        .map(([file, sha256]) => ({ file, sha256 })),
      listings: [...listings].filter(([directory]) => directory !== 'shard-plans')
        .map(([directory, names]) => ({ directory, sha256: hash(JSON.stringify(names)) })),
      decidingAttempts: answer.decidingAttempts, productProof: proofs };
    answer.productProof = proofs;
    // Every other fact held; the answer to a reader launch stays refused and names each open finding fact by its closed
    // reason, so no landing can rest on it.
    if (readerOpen?.length) {
      answer.reasons.push(...readerOpen.map(({ reason, detail }) => ({ code: 'LANDING_FINDING_TO_TEST', reason,
        detail: secretIn(detail) ? '[REDACTED]' : String(detail).slice(0, 12000) })));
    } else Object.assign(answer, { ok: true, verdict: 'PASS' });
  } catch (e) {
    let code;
    try { code = e?.code; } catch { /* a throwing code getter is an internal error */ }
    const own = typeof code === 'string' && /^LANDING_[A-Z_]+$/.test(code);
    if (readerOpen && (site === 'farm.plans.list' || site === 'farm-root.check') && !own) {
      answer.planError = KNOWN_CODES.has(code) ? code : 'error';
    }
    const detail = own ? String(e.message).slice(0, 12000) : internalDetail(site, e, code);
    answer.reasons.push({ code: own ? code : farmCode('RESULT_INVALID'), detail: secretIn(detail) ? '[REDACTED]' : detail,
      ...(own && REPEATS.includes(e.repeat) ? { repeat: e.repeat } : {}) });
  } finally {
    answer.records = [...recordsRead].sort(([a], [b]) => a.localeCompare(b)).map(([file, sha256]) => ({ file, sha256 }));
    answer.recordsSha256 = hash(JSON.stringify(answer.records));
    answer.listings = [...listings].map(([directory, names]) => ({ directory, sha256: hash(JSON.stringify(names)) }));
  }
  return answer;
}

function cancelledPlan(plan, { attempts, results, unsettled, unread, jobs }, plans, attemptOf) {
  if (!results.length || !results.every(r => r?.done?.exit === 'cancelled') || attempts.length || unsettled.length || unread.length) return false;
  if (jobs.some(({ job }) => job.kind === 'shard' && job.verifies === undefined && job.sha === plan.head &&
      !plans.some(row => row.plan.planSha256 === job.plan?.sha256))) return false;
  return plan.shards.every(s => results.some(r => r.job.plan.index === s.index)) && results.every(r =>
    r.job.sha === plan.head && r.job.tree === plan.tree && Number.isFinite(Date.parse(r.job.submittedAt)) &&
    r.job.withMutations === plan.withMutations && JSON.stringify(r.job.files) === JSON.stringify(plan.shards[r.job.plan.index]?.files) &&
    (r.done.attempt === undefined || r.done.attempt === attemptOf(r.job)) &&
    r.requeues.every(attempt => results.some(next => next.job.plan.index === r.job.plan.index && attemptOf(next.job) === attempt + 1)));
}

// An internal error (a throw that is not one of the LANDING_ codes) keeps the fixed code and the fixed text and adds only
// words this file owns: the site label of the step that failed, the class when a built-in error prototype is on the chain of
// the thrown value (a bounded walk compared by identity, never a name read), and the system code when it is one of a fixed
// set. No text, name, path or stack of the thrown value is copied, so nothing of it can leak and the cost does not grow
// with it. LANDING_FACTS_DEBUG=1 writes only the site and error class to the standard error of this process only,
// for a human at their own terminal; the answer is the same with the switch on or off.
const SITES = Object.freeze(['manifest.read', 'manifest.parse', 'installation.read', 'farm-root.check', 'git.rev-parse',
  'git.ls-tree', 'tooling.load', 'git.merge-base', 'publication.check', 'farm.plans.list', 'farm.plan.read', 'content.bind',
  'farm.plan.verify', 'farm.collect', 'farm.record.read', 'suite.read', 'suite.coverage', 'farm.select', 'farm.rank',
  'farm.aggregate', 'quarantine.check', 'farm.later', 'farm.receipt', 'product.list', 'product.read', 'reader.pins',
  'findings.check', 'farm.recollect', 'farm.reread', 'farm.relist']);
const CLASSES = new Map([[Error.prototype, 'Error'], [TypeError.prototype, 'TypeError'], [RangeError.prototype, 'RangeError'],
  [SyntaxError.prototype, 'SyntaxError'], [ReferenceError.prototype, 'ReferenceError'], [URIError.prototype, 'URIError'],
  [EvalError.prototype, 'EvalError'], [AggregateError.prototype, 'AggregateError']]);
const CODES = Object.freeze(['ENOENT', 'EACCES', 'EPERM', 'EBUSY', 'EISDIR', 'ENOTDIR', 'EMFILE', 'ENFILE', 'ETIMEDOUT',
  'EEXIST', 'ENOTEMPTY', 'ELOOP', 'ENAMETOOLONG', 'EIO', 'ENOSPC', 'EROFS', 'EAGAIN', 'ENOBUFS', 'EINVAL', 'EXDEV']);
const KNOWN_CODES = new Set(CODES);
const DEBUG = 'LANDING_FACTS_DEBUG';
const CHAIN = 8;
function errorClass(e) {
  try {
    for (let p = e, i = 0; i < CHAIN && p !== null && (typeof p === 'object' || typeof p === 'function'); i++) {
      p = Object.getPrototypeOf(p);
      if (CLASSES.has(p)) return CLASSES.get(p);
    }
  } catch { /* a throwing prototype trap is an Error */ }
  return 'Error';
}
function internalDetail(site, e, code) {
  const kind = errorClass(e);
  if (process.env[DEBUG] === '1') {
    try { process.stderr.write(`landing-facts internal error at ${site}: ${kind}\n`); } catch { /* the door never changes the answer */ }
  }
  const known = typeof code === 'string' && code.length <= 16 && KNOWN_CODES.has(code) ? ` code=${code}` : '';
  return `invalid or unavailable required input (internal site=${site} class=${kind}${known})`;
}

// Committed receipts freeze admission facts. Historical readers never reopen
// farm files or evaluate quarantine against today's clock.
function receipt(result, { head, tree, parent }) {
  if (!result.ok || !SHA.test(head) || !SHA.test(tree) || !SHA.test(parent)) fail('LANDING_RECEIPT_INVALID', 'cannot record refused admission');
  const body = { schema: 'landing-receipt/1', head, tree, parent, facts: result };
  return Buffer.from(JSON.stringify(body)).toString('base64url');
}
const LEGACY_RECEIPT = Symbol('legacy landing');

function parseHistoricalReceipt(message) {
  const lines = message.split('\n').filter(l => /landing-facts\s*:/i.test(l));
  // Pre-receipt landings remain structural history. Their integration seals
  // predate this writer and cannot be retroactively given farm evidence.
  if (!lines.length) return LEGACY_RECEIPT;
  if (lines.length !== 1 || !/^Landing-Facts: [A-Za-z0-9_-]+$/.test(lines[0]) || lines[0].length > 1024 * 1024) fail('LANDING_RECEIPT_INVALID', 'invalid Landing-Facts trailer; re-land with train-land.cjs squash');
  try { return json(Buffer.from(lines[0].slice(15), 'base64url')); } catch { fail('LANDING_RECEIPT_INVALID', 'unreadable Landing-Facts trailer; re-land with train-land.cjs squash'); }
}

function bindHistoricalReceipt(r, { head, tree }) {
  // The original train parent is provenance. Replaying a landing changes that
  // parent without changing the exact candidate whose admission was checked.
  if (!r || r.schema !== 'landing-receipt/1' || r.head !== head || r.tree !== tree || !SHA.test(r.parent || '') ||
      r.facts?.ok !== true || !['PASS', 'NOT_APPLICABLE'].includes(r.facts.verdict) || r.facts.head !== head ||
      r.facts.tree !== tree) fail('LANDING_RECEIPT_INVALID', 'Landing-Facts binding mismatch; re-land with train-land.cjs squash');
  return r;
}

function historicalReceipt(message, binding) {
  const parsed = parseHistoricalReceipt(message);
  return parsed === LEGACY_RECEIPT ? { legacy: true } : bindHistoricalReceipt(parsed, binding);
}

// Landing-Facts in the train is the discharge ledger. An unattached squash
// object, a reader ref and the bounded class projection carry no discharge.
function landedFindingProofs(git, train) {
  const { readLanding } = require('../operator/landed-proof.cjs');
  const fields = git.strict(['log', '--first-parent', '--no-merges', '--no-show-signature', '--no-notes',
    '--grep=^Landing-Facts:', '--format=%H%x00%B', '-z', train, '--']).split('\0');
  const proofs = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const landing = fields[i], message = fields[i + 1];
    const { form, tip } = readLanding(message);
    if (form !== 'TRAILER') continue;
    const recorded = parseHistoricalReceipt(message);
    const proved = recorded?.facts?.findingTests?.proved;
    if (recorded?.facts?.verdict !== 'PASS' || !Array.isArray(proved) || !proved.length) continue;
    const tree = git.strict(['rev-parse', '--verify', `${tip}^{tree}`]).trim();
    bindHistoricalReceipt(recorded, { head: tip, tree });
    for (const proof of proved) {
      if (typeof proof?.id !== 'string') continue;
      if (!proofs.has(proof.id)) proofs.set(proof.id, []);
      proofs.get(proof.id).push({ ...proof, landing });
    }
  }
  return proofs;
}

function assertLanding(options) {
  const result = landingFacts(options);
  if (options.say) options.say(`${result.writerBoundary}\n${JSON.stringify(result)}`);
  if (!result.ok) fail(result.reasons[0].code, result.reasons.map(r => `${r.code}: ${r.detail}`).join('; '));
  return result;
}
module.exports = { BOUNDARY, SITES, CODES, gitReader, snapshot, readerFacts, quarantineFacts, isSourceInstallation, landingFacts,
  assertLanding, receipt, historicalReceipt, landedFindingProofs, farmAggregator, comparePackage, readingRule };
