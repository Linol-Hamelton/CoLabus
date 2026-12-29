'use strict';

const crypto = require('node:crypto');
const { isUtf8 } = require('node:buffer');
const { decode, parseJsonUnique } = require('./text-safe.cjs');
const { secretIn } = require('./secrets.cjs');
const { readFileGuarded } = require('./path-safe.cjs');
const { findingRows, FINDING_CLASS, FINDING_SEAT, FINDING_REASONS, reviewedSha, reviewFacts, blockKinds, progressOf,
  headerOf, visibleText } = require('./review-facts.cjs');

const EXPERIENCE = '.ai/core/negative-experience.json';
const PREFIX = 'refs/finding-to-test/readings';
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;
const STREAM = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ID = /^[a-z0-9_][a-z0-9._-]{0,63}(?:@[a-f0-9]{64})?:F-(?:[A-Z]{1,12})?[1-9][0-9]{0,5}$/;
const REPORT = /^docs\/reviews\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}\.md$/;
const BLOCKING = new Set(['FAIL', 'BLOCKED']);
// The farm runner transports the synthetic input in a bounded Node argv value.
const MAX_INPUT = 8 * 1024;
const MAX_REPORT = 200 * 1024;
const MAX_FINDINGS = 64;
const MAX_CLASSES = 64;
const TEST = /^tests\/(ftt-[a-z0-9][a-z0-9-]{0,58})\.test\.cjs$/;
const RECIPE = /^docs\/ops\/hardening\/repros\/[a-z0-9][a-z0-9-]{0,63}\.json$/;
const CASE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,95}$/;
const FAMILY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,59}$/;
const knownFamily = name => typeof name === 'string' && FAMILY.test(name) && name !== 'UNKNOWN';
const PII = /(?:[\w.%+-]+@[\w.-]+\.[a-z]{2,}|(?:^|[^\d])(?:\+\d[ .()-]*)?(?:\d[ .()-]*){10}|(?:^|[\\/])(?:users|home)[\\/])/i;
const sha = bytes => `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`;
const refuse = (message, reason) => { throw Object.assign(Error(message), { code: 'LANDING_FINDING_TO_TEST', ...(reason ? { reason } : {}) }); };
// The two refusals only a further reading can settle: a reading still open, and a disposition that no reader of another
// family has accepted yet. A reader launch passes `open` and collects them instead (lib/farm-author-receipt.cjs); without
// `open`, as at every landing, they refuse like any other fact.
const READING_SETTLES = Object.freeze(['open-reading', 'awaiting-acceptance']);
const settle = (open, reason, message) => {
  if (!Array.isArray(open)) refuse(message, reason);
  open.push({ reason, detail: message });
};

function active(treeLine) {
  return /^100644 blob [a-f0-9]{40}\t\.ai\/core\/negative-experience\.json\0$/.test(treeLine);
}

function parseBytes(bytes, limit, label) {
  if (!Buffer.isBuffer(bytes) || bytes.length > limit) refuse(`${label}: supply a bounded UTF-8 file`);
  const parsed = decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse' });
  if (!parsed.ok) refuse(`${label}: supply UTF-8 with LF line endings`);
  return parsed.text;
}

function encodedSecretIn(text) {
  const decoded = text.replace(/(?:%[0-9a-f]{2})+/gi, escapes =>
    Buffer.from(escapes.replaceAll('%', ''), 'hex').toString('utf8'));
  if (decoded !== text && secretIn(decoded)) return true;
  for (const [word] of decoded.matchAll(/[A-Za-z0-9+/_-]{8,}={0,2}/g)) {
    const bytes = Buffer.from(word, 'base64');
    if (isUtf8(bytes) && secretIn(bytes.toString('utf8'))) return true;
  }
  return false;
}

function fixture(bytes) {
  const text = parseBytes(bytes, MAX_INPUT, 'reproduction fixture');
  let value;
  try { value = parseJsonUnique(text); } catch { refuse('reproduction fixture: supply JSON with unique keys'); }
  // Inspect decoded strings as well, so JSON escaping cannot hide sensitive data from the scanner.
  const visible = JSON.stringify(value);
  if (secretIn(text) || secretIn(visible) || PII.test(visible) || encodedSecretIn(visible)) {
    refuse('reproduction fixture: replace sensitive data with synthetic values');
  }
  if (!value || Array.isArray(value) || Object.keys(value).length !== 2 || value.schema !== 'finding-fixture/1' || !Object.hasOwn(value, 'input')) {
    refuse('reproduction fixture: use finding-fixture/1 with an input field');
  }
  return { input: value.input, sha256: sha(bytes) };
}

function reportRows(bytes, { seat, head, verdict, readFixture, reportSha, observe = () => {} }) {
  const text = parseBytes(bytes, MAX_REPORT, 'reader report');
  if (reportSha && reportSha !== sha(bytes)) refuse('reader report changed after the launch checked it; recover the preserved report');
  const facts = reviewFacts(text, { expectedSha: head });
  if (facts.some(fact => fact.code === 'R-ADVISORY' && !fact.ok)) return [];
  const draft = verdict === 'BLOCKED' && progressOf(text).statusPartial;
  if (reviewedSha(text) !== head) {
    // Collapse only exact repeats in an unfinished capture. The strict reader
    // still sees the first field and every malformed or conflicting field.
    let seen = false;
    const header = draft && headerOf(visibleText(text)).split('\n').filter(line => {
      if (reviewedSha(line) !== head) return true;
      if (seen) return false;
      seen = true;
      return true;
    }).join('\n');
    if (!seen || reviewedSha(header) !== head) refuse('reader report: use the full reviewed commit in the header');
  }
  const required = verdict === 'FAIL' || (verdict === 'BLOCKED' && !draft);
  const { rows, problems } = findingRows(text, seat, { optionalSection: !required });
  const blocking = rows.filter(row => BLOCKING.has(row.verdict));
  observe(blocking.slice(0, MAX_FINDINGS));
  if (problems.length || rows.length > MAX_FINDINGS || (required && blocking.length === 0)) {
    refuse(`reader report: use canonical Finding rows (${problems.join('; ') || 'missing blocking row or too many rows'})`);
  }
  return blocking.map(row => ({ ...row,
    inputSha256: row.reproduction ? fixture(readFixture(row.reproduction)).sha256 : null }));
}

function decisionsFrom(bytes) {
  const text = parseBytes(bytes, MAX_REPORT, 'reader report');
  const decisions = [];
  for (const { line, kind, html } of blockKinds(text)) {
    if (kind !== 'text' || html || !line.startsWith('- Finding-Decision:')) continue;
    const match = /^- Finding-Decision: (\S+) \| (ACCEPT|REFUSE) \| (\S+)$/.exec(line);
    if (!match || !ID.test(match[1]) || !FINDING_REASONS.includes(match[3]) || decisions.some(row => row.id === match[1])) {
      refuse('reader report: use one canonical Finding-Decision row per disposition');
    }
    decisions.push({ id: match[1], verdict: match[2], reason: match[3] });
  }
  return decisions;
}

function refFor({ stream, seat, head }) {
  if (!STREAM.test(stream) || !FINDING_SEAT.test(seat) || require('./launch-name.cjs').launchNameProblem(seat) || !SHA.test(head)) refuse('reading identity: register the canonical package stream, seat and full head');
  return `${PREFIX}/${sha(stream).slice(7)}/${head}/${sha(seat).slice(7)}`;
}

// One seat has one key, whatever the case its launch name was typed in: the reading is recorded under it, and the end of the launch,
// which its wrapper records under the typed name, is found by it.
const seatKey = name => String(name).toLowerCase();

function beginReading({ git, stream, seat, head }) {
  const identity = { schema: 'finding-reading/1', stream, seat, head, startedAt: new Date().toISOString() };
  const ref = refFor(identity);
  const occupied = () => git(['for-each-ref', '--format=%(objectname)', ref]);
  const duplicate = () => refuse(`${seat} already has a reading of ${head} in ${stream}; use a new --name for another attempt`);
  if (occupied()) duplicate();
  pin(git, `refs/finding-to-test/heads/${head}`, head);
  const oid = writeReading(git, { ...identity, state: 'open' });
  try { git(['update-ref', ref, oid, '']); }
  catch (error) { if (occupied()) duplicate(); throw error; }
  let last = null;
  return {
    finish(fields = {}) {
      const { record, problem } = captureReport({ git, identity, ...fields });
      const written = writeReading(git, record);
      git(['update-ref', ref, written, oid]);
      last = { record, oid: written };
      return problem;
    },
    // The attempt ended without a counted verdict after its report was recorded. The text stands beside `problem`, which names a refused
    // capture and stops the whole stream until a recovery; a blocking reading stays as it is, so no finding is lost.
    uncounted(outcome) {
      if (last?.record.state !== 'report' || BLOCKING.has(last.record.verdict)) return;
      const attemptProblem = `its attempt ended ${outcome} after the report was recorded`;
      git(['update-ref', ref, writeReading(git, { ...last.record, attemptProblem }), last.oid]);
    },
  };
}

const writeReading = (git, record) => git(['hash-object', '-w', '--stdin'], `${JSON.stringify(record)}\n`);

function pin(git, ref, oid) {
  const at = () => git(['for-each-ref', '--format=%(objectname)', ref]);
  const old = at();
  if (old === oid) return;
  if (old) refuse('reading history: restore the original recorded content');
  try { git(['update-ref', ref, oid, '']); }
  catch (error) { if (at() !== oid) throw error; }
}

function recoverReading({ git, root, stream, seat, head, report, verdict }) {
  const ref = refFor({ stream, seat, head });
  const old = git(['for-each-ref', '--format=%(objectname)', ref]);
  if (!SHA.test(old) || !report) refuse('recovery requires the original reading identity and a preserved report');
  const prior = parseJsonUnique(git(['cat-file', 'blob', old]));
  if (refFor(prior) !== ref || (prior.state !== 'open' && !(prior.state === 'report' && prior.problem))) {
    refuse('recovery applies to an open reading or a refused capture');
  }
  if ((prior.verdict === 'FAIL' && verdict !== 'FAIL') || (prior.verdict === 'BLOCKED' && !BLOCKING.has(verdict))) {
    refuse(`recovery must preserve the original ${prior.verdict} verdict; supply the corrected blocking report`);
  }
  const identity = { schema: 'finding-reading/1', stream, seat, head, startedAt: prior.startedAt };
  const { record, problem } = captureReport({ git, root, identity, report, verdict, family: prior.family || 'UNKNOWN' });
  if (problem || (prior.verdict === 'FAIL' && record.rows.length === 0) ||
      (prior.verdict === 'BLOCKED' && record.rows.length === 0 && prior.reportSha256 !== record.reportSha256) ||
      (prior.rows || []).some(row => !record.rows.some(next => JSON.stringify(next) === JSON.stringify(row))) ||
      (prior.observedRows || []).some(row => !record.rows.some(({ inputSha256, ...next }) => JSON.stringify(next) === JSON.stringify(row)))) {
    refuse(problem || 'recovery must preserve every original parsed finding');
  }
  const archived = `${PREFIX.replace(/\/readings$/, '/recovered')}/${old}`;
  const next = writeReading(git, record);
  git(['update-ref', '--stdin'], `create ${archived} ${old}\nupdate ${ref} ${next} ${old}\n`);
}

function captureReport({ git, root, identity, report, verdict, family, reportSha }) {
  const guarded = (file, maxBytes) => {
    const read = readFileGuarded(root, file, { maxBytes });
    if (!read.ok) refuse('reader report: use contained regular files within the size cap');
    return read.bytes;
  };
  if (!report) return { record: { ...identity, state: 'no-report' }, problem: null };
  let bytes = null, rows = [], decisions = [], observedRows = [], problem = null;
  try {
    if (!REPORT.test(report)) refuse('reader report: supply a canonical review path');
    bytes = guarded(report, MAX_REPORT);
    const fixtures = new Map();
    rows = reportRows(bytes, { ...identity, verdict, reportSha, observe: known => { observedRows = known; }, readFixture: p => {
      const data = guarded(p, MAX_INPUT); fixtures.set(p, data); return data;
    } });
    if (!BLOCKING.has(verdict) && !reviewFacts(bytes.toString('utf8')).some(fact => fact.code === 'R-ADVISORY' && !fact.ok)) decisions = decisionsFrom(bytes);
    for (const row of rows.filter(finding => finding.reproduction)) {
      const data = fixtures.get(row.reproduction);
      const oid = git(['hash-object', '-w', '--stdin'], data);
      pin(git, `refs/finding-to-test/fixtures/${row.inputSha256.slice(7)}`, oid);
    }
  } catch (error) {
    if (error.code !== 'LANDING_FINDING_TO_TEST') throw error;
    problem = error.message;
  }
  return { record: { ...identity, state: 'report', finishedAt: new Date().toISOString(), report: REPORT.test(report) ? report : null,
    verdict, family, reportSha256: bytes ? sha(bytes) : null, rows, decisions, problem,
    ...(problem && observedRows.length ? { observedRows } : {}) }, problem };
}

function selectedRefs(git, { streams, ownHeads }) {
  const streamKeys = new Set([...streams].map(stream => sha(stream).slice(7)));
  const refs = git.strict(['for-each-ref', '--format=%(refname) %(objectname) %(objecttype)', PREFIX]).trim();
  return refs.split('\n').filter(line => {
    if (!line) return false;
    const [stream, head] = line.slice(PREFIX.length + 1).split('/');
    return streamKeys.has(stream) || ownHeads.has(head);
  });
}

function historyStamp(git, streams, head, train) {
  const ownHeads = new Set(git.strict(['rev-list', head, '--not', train]).trim().split('\n').filter(Boolean));
  return sha(selectedRefs(git, { streams: new Set(streams), ownHeads }).join('\n'));
}

function readHistory(git, filter, open) {
  const refs = selectedRefs(git, filter);
  const records = [];
  for (const line of refs) {
    const [ref, object, type] = line.split(' ');
    if (type !== 'blob' || !SHA.test(object)) refuse('reading history: restore the recorded reading object');
    const raw = git.strict(['cat-file', 'blob', object], undefined, { buffer: true });
    const record = parseJsonUnique(parseBytes(raw, MAX_REPORT, 'reading history'));
    if (record?.schema !== 'finding-reading/1' || ref !== refFor(record) || !['open', 'no-report', 'report'].includes(record.state)) {
      refuse('reading history: restore the original recorded report');
    }
    if (record.state === 'open') {
      settle(open, 'open-reading', `${record.seat}: preserve its report and use cert-verdict.cjs recover-finding-reading before landing`);
      continue;
    }
    if (record.state === 'no-report') continue;
    if ((!record.problem && (!REPORT.test(record.report) || !DIGEST.test(record.reportSha256))) || !Array.isArray(record.rows) ||
        record.rows.length > MAX_FINDINGS || !Array.isArray(record.decisions)) refuse('reading history: restore the original recorded report');
    records.push(record);
  }
  const stamp = sha(refs.join('\n'));
  return { records, stamp, unchanged: () => sha(selectedRefs(git, filter).join('\n')) === stamp };
}

function bindings(source) {
  const bound = new Map();
  for (const file of source.entries.keys()) {
    const probe = TEST.exec(file)?.[1];
    if (!probe) continue;
    const bytes = source.bytes(null, file);
    const text = parseBytes(bytes, MAX_REPORT, 'class test');
    for (const line of text.split('\n').slice(0, MAX_FINDINGS + 8)) {
      if (!/^(?:#!.*|['"]use strict['"];?|\/\/.*|[ \t]*)$/.test(line)) break;
      if (!line.startsWith('// Finding:')) continue;
      const m = /^\/\/ Finding: (\S+) (\S+) (\S+)$/.exec(line);
      if (!m || !ID.test(m[1]) || !RECIPE.test(m[2]) || !CASE.test(m[3]) || bound.has(m[1])) refuse('class test: use one unambiguous Finding header per id');
      bound.set(m[1], { file, probe, recipe: m[2], caseId: m[3], testSha256: sha(bytes) });
    }
  }
  return bound;
}

function sameProof({ binding, finding, oldHead, head, source, git, receipts, proofTools }) {
  const { hardening, schema, recipes } = proofTools;
  const recipe = source.bytes(null, binding.recipe);
  if (!recipe) return false;
  const c = recipes.parse(recipe).cases.find(row => row.id === binding.caseId);
  if (c?.handler !== 'farm-probe' || c.input.probe !== binding.probe || c.expected.outcome !== 'finding-reproduced' || !c.expected.defect ||
      typeof c.input.args?.fixture !== 'string' || sha(c.input.args.fixture) !== finding.inputSha256 ||
      !Number.isSafeInteger(c.input.args.seed) || c.input.args.seed < 0) return false;
  const platformBytes = source.bytes(null, schema.PLATFORM);
  const platform = parseJsonUnique(parseBytes(platformBytes, MAX_REPORT, 'farm reproduction platform'));
  const runnerFiles = schema.RUNNER_FILES.map(path => ({ path, sha256: sha(source.bytes(null, path)) }));
  const expectedCase = hardening.digest({ id: c.id, handler: c.handler, input: c.input, expected: c.expected });
  const candidates = ({ runHead, mode, state, outcome, reproduced }) => {
    const tree = git.strict(['rev-parse', '--verify', `${runHead}^{tree}`]).trim();
    const want = receipts.filter(({ body: row }) => row.head === runHead && row.mode === mode && row.probeFrom === head && row.recipe === binding.recipe);
    return want.length > 0 && want.every(({ body: row }) => {
      if (schema.problems(row).length || row.dirty || row.refused || row.tree !== tree || row.recipeSha256 !== sha(recipe) ||
          schema.platformReason(row, platform) || runnerFiles.some((file, i) => file.sha256 !== row.runnerFiles[i]?.sha256)) return false;
      const cases = row.cases.filter(proof => proof.caseId === c.id);
      if (cases.length !== 1) return false;
      const [proof] = cases;
      return proof.inputSha256 === expectedCase && proof.probeSha256 === binding.testSha256 && proof.runs === hardening.RACE_RUNS &&
        proof.reproducedRuns === reproduced && proof.state === state && proof.outcome === outcome && proof.outputSha256 !== null;
    });
  };
  return candidates({ runHead: oldHead, mode: 'before-fix', state: 'reproduced', outcome: 'finding-reproduced', reproduced: hardening.RACE_RUNS }) &&
    candidates({ runHead: head, mode: 'at-cut', state: 'not-reproduced', outcome: 'finding-fixed', reproduced: 0 });
}

function qualifiedId(record, id) {
  return record.stream ? `${record.seat}@${sha(refFor(record)).slice(7)}${id.slice(record.seat.length)}` : id;
}

function checkFindings({ records, head, source, git, farmFiles, loadReceipts, loadProofTools, landedProofs = new Map(), open,
  acceptsVote = h => h === head }) {
  if (landedProofs.size) {
    records = records.map(record => ({ ...record, rows: record.rows.filter(row => {
      // Only a proved, fully qualified finding can close a reading obligation.
      if (!record.stream || !row.id.startsWith(`${record.seat}:`) || !BLOCKING.has(row.verdict)) return true;
      const proofs = landedProofs.get(qualifiedId(record, row.id)) || [];
      return !proofs.some(proof => proof.class === row.defectClass && (row.disposition
        ? FINDING_REASONS.includes(row.disposition) && proof.disposition === row.disposition
        : DIGEST.test(row.inputSha256) && proof.readHead === record.head && proof.inputSha256 === row.inputSha256));
    }) }));
  }
  const testsByClass = new Map(), ids = new Set(), aliases = new Map(), classes = new Set(), proved = [], greenFiles = new Map();
  const ancestors = new Set();
  for (const { rows } of records) for (const { id } of rows) aliases.set(id, (aliases.get(id) || 0) + 1);
  let tests = null, receipts = null, proofTools = null;
  for (const record of records) {
    if (record.problem) refuse(`${record.seat}: correct the report or fixture and use cert-verdict.cjs recover-finding-reading: ${record.problem}`);
    for (const captured of record.rows) {
      const legacy = captured.id;
      const row = { ...captured, id: qualifiedId(record, legacy) };
      if (!ID.test(row.id) || !legacy.startsWith(`${record.seat}:`) || ids.has(row.id) || !BLOCKING.has(row.verdict) ||
          typeof row.defectClass !== 'string' || row.defectClass.length > 64 || !FINDING_CLASS.test(row.defectClass)) {
        refuse('reading history: resolve the ambiguous finding identity before landing');
      }
      ids.add(row.id);
      classes.add(row.defectClass);
      const uniqueAlias = aliases.get(legacy) === 1;
      if (row.disposition) {
        const familyKnown = knownFamily(record.family);
        const otherHeads = [];
        const voters = records.filter(r => r.seat !== record.seat && knownFamily(r.family) && r.family !== record.family &&
            Date.parse(r.startedAt) >= Date.parse(record.finishedAt))
          .flatMap(r => r.decisions.filter(d => d.id === row.id || (uniqueAlias && d.id === legacy))
            .filter(() => {
              if (acceptsVote(r.head)) return true;
              otherHeads.push(`${r.seat} at ${r.head}`);
              return false;
            })
            .map(d => ({ ...d, seat: r.seat, family: r.family })));
        const skipped = otherHeads.length ? `; other head: ${otherHeads.join(', ')}` : '';
        if (!FINDING_REASONS.includes(row.disposition) || voters.some(v => v.verdict !== 'ACCEPT' || v.reason !== row.disposition)) {
          refuse(`${row.id}: disposition refused; address the refusal and obtain fresh decisions on a head with changed package content`);
        }
        if (!familyKnown && (new Set(voters.map(v => v.family)).size < 2 || new Set(voters.map(v => v.seat)).size < 2)) {
          refuse(`${row.id}: obtain acceptance from two distinct verified reader families and seats on the landing head${skipped}`);
        }
        if (!voters.length) {
          settle(open, 'awaiting-acceptance', `${row.id}: obtain an independent acceptance from a different verified reader family on the landing head${skipped}`);
          continue;
        }
        proved.push({ id: row.id, class: row.defectClass, disposition: row.disposition });
        continue;
      }
      if (!row.reproduction || !DIGEST.test(row.inputSha256)) refuse(`${row.id}: supply the reader fixture and its digest`);
      if (record.head === head) refuse(`${row.id}: before-fix and at-cut proofs cannot use the same head; make the fix on a descendant of the reviewed head`);
      if (!ancestors.has(record.head)) {
        const base = git.strict(['merge-base', record.head, head], undefined, { accepted: [0, 1] }).trim();
        if (base !== record.head) refuse(`${row.id}: the reviewed head must be an ancestor of the landing head; include the reviewed history before rerunning proofs`);
        ancestors.add(record.head);
      }
      tests ??= bindings(source);
      const exact = tests.get(row.id);
      const alias = uniqueAlias && legacy !== row.id ? tests.get(legacy) : null;
      if (exact && alias) refuse(`${row.id}: keep only the class test binding for the qualified finding id`);
      const binding = exact || alias;
      const green = binding && farmFiles.find(file => file.name === binding.file && file.status === 'pass');
      if (!green || !binding) refuse(`${row.id}: enroll a class test naming this id and run it on the landing head`);
      const ownTest = testsByClass.get(row.defectClass);
      if (ownTest && ownTest !== binding.file) refuse(`${row.id}: combine tests of ${row.defectClass} in one class test`);
      testsByClass.set(row.defectClass, binding.file);
      receipts ??= loadReceipts();
      proofTools ??= loadProofTools();
      if (!sameProof({ binding, finding: row, oldHead: record.head, head, source, git, receipts, proofTools })) {
        refuse(`${row.id}: run the same seeded test and reader fixture red on the reviewed head and green on the landing head`);
      }
      greenFiles.set(binding.file, green.seconds);
      proved.push({ id: row.id, class: row.defectClass, test: binding.file, recipe: binding.recipe, testSha256: binding.testSha256,
        recipeSha256: sha(source.bytes(null, binding.recipe)), inputSha256: row.inputSha256, readHead: record.head });
    }
  }
  return { classes: [...classes].sort(), proved, farmSeconds: [...greenFiles.values()].reduce((sum, seconds) => sum + (seconds || 0), 0) };
}

function verifyLandedTests(proved, source) {
  for (const proof of proved) {
    if (!proof.test) continue;
    const test = source.bytes(null, proof.test), recipe = source.bytes(null, proof.recipe);
    if (!test || !recipe || proof.testSha256 !== sha(test) || proof.recipeSha256 !== sha(recipe)) {
      refuse(`${proof.id}: squash changed the tested file or recipe; merge the train into the candidate and rerun its proofs`);
    }
  }
}

function experience(bytes, classes = []) {
  const prior = parseJsonUnique(parseBytes(bytes, MAX_REPORT, 'negative experience'));
  if (prior?.schema !== 'finding-experience/1' || !Array.isArray(prior.classes) || prior.classes.length > MAX_CLASSES ||
      [...prior.classes, ...classes].some(c => typeof c !== 'string' || !FINDING_CLASS.test(c) || c.length > 64) || new Set(prior.classes).size !== prior.classes.length) {
    refuse('negative experience: restore the projection from the landing history');
  }
  const recent = [...new Set([...classes, ...prior.classes])].slice(0, MAX_CLASSES);
  return { classes: recent, bytes: Buffer.from(`${JSON.stringify({ schema: prior.schema, classes: recent }, null, 2)}\n`) };
}

module.exports = { EXPERIENCE, READING_SETTLES, active, sha, fixture, reportRows, seatKey, beginReading, recoverReading, readHistory, historyStamp, checkFindings, verifyLandedTests, experience, refuse };
