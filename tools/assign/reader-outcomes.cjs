'use strict';
// Finished, independent readings are a separate source, never benchmark rows.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const kernel = require('../../.ai/bin/accounting/launch-record-validate.cjs');
const FILE = 'docs/ops/model-bank/reader-outcomes.json';
const SCHEMA = require('../../docs/ops/model-bank/reader-outcomes.schema.json');
const dimension = require('../../docs/ops/model-bank/dimensions.json').outcomeDimensions.find(d => d.id === 'D-OUTCOME');
const POLICY = Object.freeze({ dimension: dimension.id, minimum: dimension.minimum, provenance: dimension.provenance });
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
// Commit to the exact launch identity without publishing development session names
// or opaque strings that have the shape of credentials.
const identifier = value => typeof value === 'string' && value.trim().length > 0 ? hash(Buffer.from(value, 'utf8')) : null;
// Corpus construction is an offline source operation. Installed advice only loads
// the corpus and must not pull the operator's live registry into the pilot kit.
const SOURCE_MODULES = Object.freeze({
  verdict: '../../.ai/bin/ops-tools/cert-verdict.cjs',
  evidence: '../operator-knowledge/launch-evidence.cjs',
  lineage: './launch-facts.cjs',
});
function sourceModule(kind) {
  if (!Object.hasOwn(SOURCE_MODULES, kind)) throw Error('reader-outcomes-source-module-invalid');
  return require(path.resolve(__dirname, SOURCE_MODULES[kind]));
}
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const utc = s => typeof s === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const fail = () => { throw Error('reader-outcomes-invalid'); };
function summaries(readings) {
  const models = [...new Set(readings.map(r => r.model))].sort();
  return models.map(model => {
    const rows = readings.filter(r => r.model === model), n = rows.length, counted = rows.filter(r => r.counted).length;
    return { model, n, counted, score: n < POLICY.minimum ? null : counted / n,
      // There is no kernel adjudication corpus yet. Absence is not zero precision.
      findings: { confirmed: null, checked: null, score: null } };
  });
}
function validate(doc) {
  if (require('../../.ai/bin/accounting/lib/schema-check.cjs').validate(SCHEMA, doc, 'outcomes').length) fail();
  if (JSON.stringify(doc.policy) !== JSON.stringify(POLICY)) fail();
  const reports = new Set(), terminals = new Set();
  for (const r of doc.readings) {
    if (identity.canonicalModel(r.model) !== r.model || !utc(r.at) || r.n !== 1
      || r.authorSource === 'frame-declaration'
      || !r.authorFamilies.length || r.authorFamilies.some(f => identity.declaredFamily(f) !== f)
      || r.authorFamilies.includes(identity.canonicalFamily(r.model))
      || reports.has(r.reportSha256) || terminals.has(r.terminal)) fail();
    reports.add(r.reportSha256); terminals.add(r.terminal);
  }
  if (JSON.stringify(doc.models) !== JSON.stringify(summaries(doc.readings))) fail();
  if (doc.excluded.some(r => r.terminal === null && r.reason !== 'terminal-identity-missing')) fail();
  return doc;
}
// Only the terminal event itself names its report. Never recover it from prose,
// a newest-report search, a different event or a launch of the same name.
function build(launches, deps = {}) {
  const readings = [], excluded = [], seen = new Map();
  const identified = [];
  // Unknown identities are separate malformed observations, never a synthetic
  // common identity. Check before sorting or touching any launch events.
  for (const l of launches) {
    const terminal = identifier(l?.id);
    if (terminal === null) { excluded.push({ terminal: null, reason: 'terminal-identity-missing' }); continue; }
    identified.push({ launch: l, terminal });
  }
  const inspect = deps.inspect || sourceModule('verdict').inspect;
  for (const { launch: l, terminal } of identified.sort((a, b) => compare(a.launch.id, b.launch.id))) {
    const s = l.start, f = l.fin || s;
    if (!['certifier', 'reviewer', 'pre-review'].includes(f?.launchRole || f?.role)) continue;
    const refuse = reason => excluded.push({ terminal, reason });
    if (!s || !f || kernel.validateRecord(s).length || kernel.validateRecord(f).length
      || kernel.recovered(s) || kernel.recovered(f) || !utc(f.endedAt) || !Number.isInteger(f.exitCode)) { refuse('terminal-identity-missing'); continue; }
    const tuple = f.tuple || s.tuple, model = identity.canonicalModel(tuple?.model);
    if (model === 'UNKNOWN' || !tuple?.client || f.launchId !== l.id
      || f.wrapperLaunchId !== s.wrapperLaunchId) { refuse('terminal-identity-missing'); continue; }
    const proof = sourceModule('evidence').evidenceOf(l, tuple, { purpose: 'certification' });
    if (!proof?.ok || proof.identityProblem || !proof.servedModel) { refuse('terminal-model-unproved'); continue; }
    const report = f.reportPath;
    if (!/^docs\/reviews\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(report || '')) { refuse('terminal-report-missing'); continue; }
    const output = f.outputs?.filter(o => o.path === report);
    if (output?.length !== 1 || !/^[a-f0-9]{64}$/.test(output[0].sha256 || '')) { refuse('terminal-report-hash-missing'); continue; }
    const root = f.workdir || s.workdir;
    const read = root && safe.readFileGuarded(root, report, { maxBytes: 200 * 1024 });
    if (!read?.ok || hash(read.bytes) !== output[0].sha256) { refuse('terminal-report-hash-mismatch'); continue; }
    let authors, authorSource;
    try {
      const observed = (deps.lineage || sourceModule('lineage').lineage)({ worktree: root, stream: f.stream || s.stream }, { runtimeDir: deps.runtimeDir });
      // A reader-controlled declaration alone cannot prove independence.
      if (!observed.length) { refuse('reading-independence-unproved'); continue; }
      const declared = f.taskFrame?.authorFamilies;
      const found = require('./reader-lineage.cjs').reconcile(declared, observed.map(a => a.family));
      authors = found.families;
      authorSource = declared ? 'declaration-and-records' : 'structured-launch-lineage';
    } catch { refuse('reading-lineage-unreadable'); continue; }
    if (!authors.length || authors.includes(identity.canonicalFamily(model))) { refuse('reading-independence-unproved'); continue; }
    const decoded = text.decode(read.bytes, { bom: 'refuse', crlf: 'normalise' });
    const sha = decoded.ok && require('../../.ai/bin/lib/review-facts.cjs').reviewedSha(decoded.text);
    if (!sha) { refuse('report-candidate-missing'); continue; }
    if (sha !== (f.head || s.head)) { refuse('report-candidate-mismatch'); continue; }
    const result = inspect({ worktree: root, report, sha });
    // The digest belongs to the very guarded read the kernel inspected. A
    // preliminary read alone cannot bind a report that changes during inspection.
    if (result.status === 'COUNTED' && result.reportSha256 !== output[0].sha256) { refuse('cert-verdict-report-mismatch'); continue; }
    const reading = { terminal, wrapper: identifier(f.wrapperLaunchId), client: tuple.client, model,
      at: f.endedAt, n: 1, report, reportSha256: output[0].sha256, candidate: sha,
      authorFamilies: [...new Set(authors)].sort(), authorSource, counted: result.status === 'COUNTED',
      reasons: [...result.reasons].sort() };
    // A copied report is one reading; conflicting identities poison the hash.
    const old = seen.get(reading.reportSha256);
    if (old) {
      if (old.model !== model || old.candidate !== sha || old.counted !== reading.counted) {
        old.conflict = true; refuse('duplicate-report-conflict');
      } else refuse('duplicate-report');
      continue;
    }
    seen.set(reading.reportSha256, reading); readings.push(reading);
  }
  const admitted = readings.filter(r => !r.conflict);
  for (const r of readings.filter(r => r.conflict)) excluded.push({ terminal: r.terminal, reason: 'duplicate-report-conflict' });
  const doc = { schema: 'reader-outcomes/1', policy: { ...POLICY }, readings: admitted,
    models: summaries(admitted), excluded: excluded.sort((a, b) => compare(a.terminal ?? '', b.terminal ?? '') || compare(a.reason, b.reason)) };
  return validate(doc);
}
let cached;
function load() {
  // Outcomes belong to this host; absence is unavailable, never a development corpus carried by the kernel.
  if (!cached) cached = validate(text.parseJsonUnique(fs.readFileSync(path.resolve(__dirname, '../..', FILE), 'utf8')));
  return cached;
}
// Benchmark existence wins even when the requested effort is not comparable.
function score(model, doc) {
  if (!model || typeof model !== 'object') return null;
  const benchmark = [model.public?.dimensions?.['D-REV'], model.public?.f02View?.['D-REV']];
  if (benchmark.some(cell => Number.isFinite(cell?.strength) && cell.groups > 0)) return null;
  if (doc === undefined) {
    try { doc = load(); }
    catch (error) {
      // The product ships no host readings. Absence contributes no outcome score;
      // malformed or unreadable local evidence still refuses the advice.
      if (error.code === 'ENOENT' && error.path === path.resolve(__dirname, '../..', FILE)) return null;
      throw error;
    }
  }
  const row = (doc === cached ? doc : validate(doc)).models.find(r => r.model === identity.canonicalModel(model.id));
  return row?.n >= POLICY.minimum && row.score !== null ? { score: row.score, n: row.n, counted: row.counted } : null;
}
function main(argv) {
  if (argv.length !== 2 || !['--write', '--check'].includes(argv[0])) throw Error('usage: reader-outcomes.cjs --write|--check RUNTIME');
  const launches = sourceModule('evidence').readLiveLaunches(undefined, { runtimeDir: path.resolve(argv[1]) });
  const doc = build(launches, { runtimeDir: path.resolve(argv[1]) }), bytes = JSON.stringify(doc, null, 2) + '\n';
  if (argv[0] === '--write') fs.writeFileSync(path.resolve(__dirname, '../..', FILE), bytes, 'utf8');
  else if (fs.readFileSync(path.resolve(__dirname, '../..', FILE), 'utf8') !== bytes) { console.log('reader-outcomes: STALE'); return 1; }
  console.log(JSON.stringify({ readings: doc.readings.length, models: doc.models, excluded: doc.excluded.length }));
  return 0;
}
module.exports = { FILE, POLICY, build, validate, score, summaries, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) { try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 2; } }
