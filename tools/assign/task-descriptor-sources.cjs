'use strict';
// Only launcher-owned terminal records and in-repository registries are read.
// No client stores, configuration, message logs, or network shares are inputs.
const fs = require('node:fs');
const path = require('node:path');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const schema = require('./task-descriptor-schema.cjs');
const {durationEstimate, MIN_DURATION_SAMPLES} = require('./task-routing.cjs');
// Canonical JSON keys and sorted seat records make the stream snapshot order independent.
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
function read(root, file, cap = 200 * 1024, crlf = 'normalise') {
  const r = safe.readFileGuarded(root, file, { maxBytes: cap, refuseHardlinks: true });
  schema.check(r.ok && r.bytes.length <= cap, 'descriptor-source-unreadable');
  const d = text.decode(r.bytes, { bom: 'refuse', crlf, invisible: 'refuse' });
  schema.check(d.ok, 'descriptor-source-encoding');
  return d.text;
}
function json(root, file) { return text.parseJsonUnique(read(root, file)); }
function records(root, runtimeDir) {
  const dir = runtimeDir ? path.resolve(runtimeDir) : '.ai/runtime';
  const g = safe.realInside(runtimeDir ? path.parse(dir).root : root, dir);
  if (!g.ok) return null;
  if (!g.exists) return [];
  if (g.type !== 'dir') return null;
  try {
    const files = fs.readdirSync(g.real).filter(f => f.endsWith('.terminal.json')).sort();
    if (files.length > 10000) return null;
    return files.map(file => json(g.real, file));
  } catch { return null; }
}
function registry(root, stream) {
  try {
    const rows = require('../../.ai/bin/lib/candidate-registry.cjs').parseRegistry(read(root, '.ai/runtime/CANDIDATES.md')).rows;
    return rows.some(r => r.cells[0] === stream);
  } catch { return false; }
}
function landings(root, stream) {
  try {
    const file = 'docs/ops/register/LANDING.jsonl';
    const raw = Buffer.from(read(root, file, 32 * 1024 * 1024, 'refuse'));
    const rows = require('../../.ai/bin/lib/register-landing.cjs').readEntries(new Map([[file, { mode: '100644', bytes: raw }]])).map(e => e.record);
    return rows.filter(r => r.packageId === stream).map(r => r.tipSha);
  } catch { return null; }
}
function collect(root, stream, role, at, deps = {}) {
  const all = Object.hasOwn(deps, 'records') ? deps.records : records(root, deps.durationRuntimeDir);
  const registered = Object.hasOwn(deps, 'registered') ? deps.registered : registry(root, stream);
  const landed = Object.hasOwn(deps, 'landings') ? deps.landings : landings(root, stream);
  let matching = Array.isArray(all) ? all.filter(r => r && r.stream === stream).filter(r => r.status !== 'REFUSED') : null; // a REFUSED launch ran nothing
  // A malformed matching record cannot disappear from the history denominator.
  const valid = r => typeof r.name === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(r.name)
    && ['DONE', 'FAILED'].includes(r.status) && Number.isFinite(Date.parse(r.startedAt)) && Number.isFinite(Date.parse(r.endedAt))
    && Date.parse(r.endedAt) >= Date.parse(r.startedAt) && schema.ROLES.includes(normalRole(r.taskFrame?.role || r.launchRole || r.role));
  if (!matching || matching.some(r => !valid(r))) matching = null;
  const unique = new Map();
  for (const r of matching || []) {
    if (Date.parse(r.endedAt) >= at) continue;
    const id = `${r.name}@${r.startedAt}`;
    if (unique.has(id) && JSON.stringify(unique.get(id)) !== JSON.stringify(r)) { matching = null; break; }
    unique.set(id, r);
  }
  const earlier = matching === null ? null : [...unique.values()];
  const same = earlier?.filter(r => normalRole(r.taskFrame?.role || r.launchRole || r.role) === role) || [];
  const usages = same.map(usageOf);
  const usage = same.length && usages.every(u => u && schema.count(u.input + u.cacheRead + u.cacheWrite));
  const tokens = usage ? { input: Math.max(...usages.map(u => u.input + u.cacheRead + u.cacheWrite)), output: Math.max(...usages.map(u => u.output)) } : null;
  const duration = durationEstimate(same.flatMap(r => {
    const elapsed = (Date.parse(r.endedAt) - Date.parse(r.startedAt))/1000;
    if (elapsed < 0 || elapsed > 604800) return [];
    if (r.status === 'DONE' && (r.exitCode === 0 || r.exitCode === undefined)) return [{seconds:elapsed,censored:false}];
    const timeout = r.status === 'FAILED' && r.failureClass === 'INTERRUPTED' && typeof r.reason === 'string' &&
      /^engine BLOCKED class=TIMEOUT: elapsed time reached hardMin limit of ([1-9][0-9]*) seconds$/.exec(r.reason);
    const limit = timeout ? Number(timeout[1]) : null;
    return limit !== null && limit <= elapsed ? [{seconds:limit,censored:true}] : [];
  }));
  const minutes = duration.n >= MIN_DURATION_SAMPLES && duration.p90 !== null ? duration.p90/60 : null;
  // Review summaries are read only once the two stream registries and a prior
  // terminal seat establish an observable history. Missing is never zero.
  // Without the registries the view needs both stream sources: the earlier seats and the
  // count of branch commits since the package base. No seat and no commit is a first round;
  // anything else seen is a lower bound, never a complete history.
  const commits = Number.isSafeInteger(deps.commits) && deps.commits >= 0 ? deps.commits : null;
  const scan = () => {
    try { return deps.history || require('./task-classifier.cjs').scanPackageReviews(root, stream, (repo, file) => read(repo, file)); }
    catch { return null; }
  };
  const implementing = earlier?.filter(r => ['implementer', 'fixer'].includes(normalRole(r.taskFrame?.role || r.launchRole || r.role))).length ?? 0;
  let history = null, priorRounds = null, view = null;
  if (registered && Array.isArray(landed) && earlier?.length) {
    history = scan();
    if (history) { view = 'exact'; priorRounds = implementing; }
  } else if (earlier && commits !== null && !earlier.length && commits === 0) {
    view = 'first-round'; priorRounds = 0;
    history = { failedRounds: 0, verdicts: [], defectClasses: [], unknowns: 0 };
  } else if (commits !== null && (earlier || commits > 0)) {
    // Without a seat census a branch commit still proves one earlier round; the rest stays unseen.
    view = 'lower-bound';
    priorRounds = schema.LOWER_BOUNDS.priorRounds ? Math.max(implementing, commits > 0 ? 1 : 0) : null;
    history = schema.LOWER_BOUNDS.history ? scan() : null;
  }
  const identity = require('../../.ai/bin/lib/model-identity.cjs');
  const lineage = Object.fromEntries(schema.LINEAGE.map(k => [k, []]));
  let lineageKnown = Boolean(earlier?.length) || view === 'first-round';
  for (const r of earlier || []) {
    const key = { implementer: 'author', fixer: 'fixer', reviewer: 'preReviewer', certifier: 'certifiers' }[normalRole(r.taskFrame?.role || r.launchRole || r.role)];
    const family = identity.canonicalFamily(r.model);
    if (!key || family === 'UNKNOWN') { lineageKnown = false; continue; }
    if (!lineage[key].some(v => v.family === family)) lineage[key].push({ family });
  }
  const snapshot = Array.isArray(all) ? all.filter(r => r && r.stream === stream
    && (!Number.isFinite(Date.parse(r.endedAt)) || Date.parse(r.endedAt) < at)).map(canonical)
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : null;
  const streamHash = require('node:crypto').createHash('sha256')
    .update(JSON.stringify(canonical({ records: snapshot, registered, landed, history }))).digest('hex');
  return { tokens, minutes, history, priorRounds, lineage: lineageKnown ? lineage : null, streamHash, view };
}
// A seat that kept no token object still printed the launcher's own usage line.
const USAGE = /^USAGE source=[a-z0-9-]+ input=([0-9]+) output=([0-9]+) cacheRead=([0-9]+) cacheWrite=([0-9]+)(?: |$)/;
function usageOf(r) {
  if (r.tokens && ['input', 'output', 'cacheRead', 'cacheWrite'].every(k => schema.count(r.tokens[k]))) return r.tokens;
  const m = typeof r.usage === 'string' ? USAGE.exec(r.usage) : null;
  return m && m.slice(1).every(v => Number.isSafeInteger(Number(v)))
    ? { input: Number(m[1]), output: Number(m[2]), cacheRead: Number(m[3]), cacheWrite: Number(m[4]) } : null;
}
// Non-merge commits since the package base; a failed or partial query is unknown, never zero.
function branchCommits(worktree, base, head, run = require('node:child_process').spawnSync) {
  if (![base, head].every(v => /^[a-f0-9]{40}$/.test(v || ''))) return null;
  try {
    const r = run('git', ['-C', worktree, 'rev-list', '--count', '--no-merges', `${base}..${head}`],
      { encoding: 'utf8', windowsHide: true, timeout: 5000, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
    const n = r.error || r.status !== 0 ? NaN : Number(String(r.stdout).trim());
    return Number.isSafeInteger(n) && n >= 0 && /^[0-9]+\s*$/.test(String(r.stdout)) ? n : null;
  } catch { return null; }
}
function normalRole(r) { return { author: 'implementer', 'pre-review': 'reviewer' }[r] || r; }
module.exports = { read, json, records, registry, landings, collect, normalRole, usageOf, branchCommits };
