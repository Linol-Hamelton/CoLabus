'use strict';
// The result counter of the automatic assignment: N_AA, the number of accepted results of automatically assigned and
// really started works in a window of requests pinned before it opened. It joins the stored records by id only and never
// recomputes today's advice. A missing record is a failed row, never a skipped one: every pinned request stays in the
// denominator. The output is a report, never Evidence.
//
//   validateWindow(w)                 assignment-window/1: the pinned requests, one full threshold per contour
//   count(input)                      assignment-result/2 from stored records and fresh host controls; /1 remains readable
//   gate(result, window, policy)       close after the last stage and the threshold in both contours, never by expiry
//   stageOf(result, policy)            measured counts AND elapsed stage time AND host declarations; never time alone
// No model is launched and no network is used here.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const S = require('./assign-all-schema.cjs');
const O = require('./assign-all-outcome.cjs');
const state = require('./assign-state.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { refuse } = S;

const ROLES_OF_REPO = Object.freeze(['source', 'installed']);
// The least accepted rows of each contour (source, installed) by role, and both risk classes in each.
const CONTOUR_MIN = Object.freeze({ implementer: 3, fixer: 3, reviewer: 3, certifier: 3, architect: 1 });
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SHA = /^[a-f0-9]{64}$/;
const GIT = /^[a-f0-9]{40}$/;
const MAX_FILE = 4 * 1024 * 1024;
const VERDICT = /^Verdict:\s*(PASS|RECOMMENDATION)\b/m;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const closed = (v, keys) => plain(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const stamp = s => typeof s === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const shape = (ok, what) => { if (!ok) refuse('AA-SCHEMA', `${what}-invalid`); };

// assignment-window/1. A certifier pair is two pinned requests of one launch request, seats 1 and 2.
const WINDOW_KEYS = ['schema', 'packageHead', 'startedAt', 'requests'];
const REQUEST_KEYS = ['requestId', 'launchRequest', 'seat', 'taskHash', 'repositoryRole', 'role', 'riskClass', 'tier'];
function validateWindow(w) {
  shape(closed(w, WINDOW_KEYS) && w.schema === 'assignment-window/1' && typeof w.packageHead === 'string' && GIT.test(w.packageHead) && stamp(w.startedAt)
    && Array.isArray(w.requests) && w.requests.length >= 1 && w.requests.length <= 1000
    && w.requests.every(r => closed(r, REQUEST_KEYS) && ID.test(r.requestId) && ID.test(r.launchRequest) && [null, 1, 2].includes(r.seat)
      && typeof r.taskHash === 'string' && SHA.test(r.taskHash) && ROLES_OF_REPO.includes(r.repositoryRole) && S.ROLES.includes(r.role)
      && ['A', 'B'].includes(r.riskClass) && typeof r.tier === 'string' && /^T[1-9]$/.test(r.tier))
    && new Set(w.requests.map(r => r.requestId)).size === w.requests.length
    && new Set(w.requests.map(r => `${r.repositoryRole}\n${r.launchRequest}\n${r.seat}`)).size === w.requests.length, 'window');
  return w;
}

// One host: its role, its intent store and its runtime of terminal and launch records.
function readJson(dir, name, hashes) {
  const g = safe.readFileGuarded(dir, name, { maxBytes: MAX_FILE });
  if (!g.ok) return null;
  hashes.add(sha(g.bytes));
  try { return S.parse(g.bytes); } catch { return null; }
}
function hostIndex(host, hashes) {
  const store = require('./assign-all-launch.cjs').intentStore(host.intents);
  const intents = [];
  for (const id of store.ids()) {
    const bytes = fs.readFileSync(path.join(host.intents, `${id}.intent.json`));
    hashes.add(sha(bytes));
    let body = null; try { body = S.parse(bytes); } catch { /* an unreadable intent is a failed row of its request */ }
    intents.push({ id, body, store, role: host.role });
  }
  const terminals = new Map();
  let names = [];
  try { names = fs.readdirSync(host.runtime).filter(n => n.endsWith('.terminal.json')).sort(); } catch { names = []; }
  for (const name of names) {
    const t = readJson(host.runtime, name, hashes);
    const id = t?.assignLaunch?.schema === 'launch-assign/2' ? t.assignLaunch.assignmentId : null;
    if (typeof id !== 'string') continue;
    const launch = readJson(host.runtime, `${name.slice(0, -'.terminal.json'.length)}.launch.json`, hashes);
    terminals.set(id, [...(terminals.get(id) || []), { terminal: t, launch: launch?.schema === 'launch-record/1' ? launch : launch?.record || null }]);
  }
  return { intents, terminals };
}

// Host controls are read fresh from its runtime, never from an in-memory counter. A missing, expired or narrowed
// declaration cannot certify a completed stage. The hashes travel with the report for a reproducible snapshot.
function controlOf(host, window, hashes, now) {
  const control = { repositoryRole: host.role, stage: 0, effective: 'advise' };
  try {
    const mode = S.validateMode2(readJson(host.runtime, 'assignment-mode.json', hashes));
    const st = state.validateState(readJson(host.runtime, 'assign-state.json', hashes));
    const required = window.requests.filter(q => q.repositoryRole === host.role).map(q => `${q.role}:${q.riskClass}:${q.tier}`);
    const valid = mode.mode === 'assign' && mode.packageHead === window.packageHead
      && Date.parse(mode.declaredAt) <= now && Date.parse(mode.expiresAt) > now
      && !st.hold && !Object.keys(st.demoted).length
      && !Object.values(st.quarantinedRoutes).some(q => Date.parse(q.until) > now)
      && required.every(cls => mode.assignClasses.includes(cls));
    if (valid) Object.assign(control, { stage: mode.stage, effective: 'assign' });
  } catch { /* an unreadable control is advice, never permission to close */ }
  return control;
}
const seatOf = id => { const m = /\.([12])$/.exec(id); return m ? Number(m[1]) : null; };

// The acceptance of one row: a report under the root that names the assignment, carries a passing verdict and was
// written by a reader outside the family of the model that did the work. Each report accepts one row.
function acceptanceOf(entries, row, route, root, hashes, used) {
  const mine = entries.filter(e => e.requestId === row.requestId);
  if (!mine.length) return { status: 'missing', reason: 'acceptance-missing' };
  if (mine.length > 1) return { status: 'failed', reason: 'acceptance-duplicate' };
  const e = mine[0];
  if (!closed(e, ['requestId', 'assignmentId', 'report', 'readerModel']) || e.assignmentId !== row.assignmentId) return { status: 'failed', reason: 'acceptance-forged' };
  const g = typeof e.report === 'string' ? safe.readFileGuarded(root, e.report, { maxBytes: MAX_FILE }) : { ok: false };
  if (!g.ok) return { status: 'failed', reason: 'acceptance-unreadable' };
  const text = g.bytes.toString('utf8'), digest = sha(g.bytes);
  hashes.add(digest);
  if (!text.includes(row.assignmentId) || !VERDICT.test(text)) return { status: 'failed', reason: 'acceptance-forged' };
  const family = typeof e.readerModel === 'string' ? identity.canonicalFamily(e.readerModel) : 'UNKNOWN';
  if (family === 'UNKNOWN' || family === identity.canonicalFamily(route.model)) return { status: 'failed', reason: 'acceptance-not-independent' };
  if (used.has(digest)) return { status: 'failed', reason: 'acceptance-reused' };
  used.add(digest);
  return { status: 'accepted', sha256: digest };
}

// The rows of the window, in its order. input: { window, hosts: [{ role, intents, runtime }], acceptance: [...], root }.
function count(input) {
  const window = validateWindow(input.window);
  const now = input.now === undefined ? Date.now() : input.now;
  shape(Number.isSafeInteger(now) && stamp(new Date(now).toISOString()), 'observation');
  const hashes = new Set(input.sourceHashes || []);
  shape(Array.isArray(input.hosts) && input.hosts.length === 2
    && ROLES_OF_REPO.every(role => input.hosts.filter(h => h.role === role).length === 1), 'hosts');
  const controls = input.hosts.map(h => controlOf(h, window, hashes, now));
  const hosts = (input.hosts || []).map(h => { if (!ROLES_OF_REPO.includes(h.role)) refuse('AA-SCHEMA', 'host-invalid'); return hostIndex(h, hashes); });
  const entries = Array.isArray(input.acceptance) ? input.acceptance : [];
  const usedIds = new Set(), usedReports = new Set(), closings = [];
  const rows = window.requests.map(req => {
    const row = { requestId: req.requestId, assignmentId: null, launchId: null, repositoryRole: req.repositoryRole, role: req.role, riskClass: req.riskClass,
      tier: req.tier, modelId: null, family: null, servedModel: null, exitCode: null, acceptanceSha256: null, status: 'missing', reason: 'intent-missing' };
    const rowStatus = (status, reason) => Object.assign(row, { status, reason });
    // The latest attempt of the request's seat, on any host: the second attempt replaces a closed first one.
    const found = hosts.flatMap(h => h.intents.filter(x => x.body?.requestId === req.launchRequest && seatOf(x.id) === req.seat).map(x => ({ ...x, host: h })));
    if (!found.length) return row;
    const latest = Math.max(...found.map(x => x.body.attempt === 2 ? 2 : 1));
    const mine = found.filter(x => (x.body.attempt === 2 ? 2 : 1) === latest);
    if (mine.length > 1) return rowStatus('failed', 'intent-duplicate');
    const x = mine[0];
    row.assignmentId = x.id;
    if (usedIds.has(x.id)) return rowStatus('failed', 'row-duplicate');
    usedIds.add(x.id);
    if (x.role !== req.repositoryRole) return rowStatus('failed', 'repository-role-mismatch');
    let record;
    try { const { parentPid, head, ...r } = x.body.record || {}; record = S.validateLaunch2(r); } catch { return rowStatus('failed', 'launch-record-invalid'); }
    Object.assign(row, { modelId: record.route.model, family: identity.canonicalFamily(record.route.model) });
    if (record.assignmentId !== x.id) return rowStatus('failed', 'launch-record-invalid');
    if (record.packageHead !== window.packageHead) return rowStatus('failed', 'package-mismatch');
    if (record.taskHash !== req.taskHash) return rowStatus('failed', 'task-mismatch');
    if (record.taskClass !== `${req.role}:${req.riskClass}:${req.tier}`) return rowStatus('failed', 'class-mismatch');
    let phase;
    try { phase = O.phaseOf(x.store, x.id); } catch { return rowStatus('failed', 'outcome-invalid'); }
    if (phase !== 'closed:done') return rowStatus('failed', `outcome-${phase.replace(':', '-')}`);
    const closing = O.readOutcome(x.store, x.id).outcome.closedAt;
    if (Date.parse(record.decidedAt) < Date.parse(window.startedAt) || Date.parse(closing) < Date.parse(record.decidedAt)
      || Date.parse(closing) > now) return rowStatus('failed', 'outcome-outside-window');
    closings.push(closing);
    const launches = x.host.terminals.get(x.id) || [];
    if (!launches.length) return rowStatus('missing', 'terminal-missing');
    if (launches.length > 1) return rowStatus('failed', 'terminal-duplicate');
    const { terminal, launch } = launches[0];
    Object.assign(row, { exitCode: Number.isSafeInteger(terminal.exitCode) ? terminal.exitCode : null, launchId: launch?.launchId || null,
      servedModel: launch?.servedModel || null });
    // A clean exit is no acceptance, but an unclean one is no success either.
    if (terminal.exitCode !== 0) return rowStatus('failed', 'exit-nonzero');
    if (row.servedModel !== record.route.model) return rowStatus('failed', 'served-model-unproven');
    const a = acceptanceOf(entries, row, record.route, input.root, hashes, usedReports);
    if (a.status !== 'accepted') return rowStatus(a.status, a.reason);
    return Object.assign(row, { acceptanceSha256: a.sha256, status: 'accepted', reason: 'accepted' });
  });
  const accepted = rows.filter(r => r.status === 'accepted').length;
  const closedAt = closings.length ? closings.sort().at(-1) : window.startedAt;
  return validateResult({ schema: 'assignment-result/2', packageHead: window.packageHead, startedAt: window.startedAt, closedAt, requests: rows.length,
    accepted, rows, sourceHashes: [...hashes].sort(), observedAt: new Date(now).toISOString(), controls });
}

const ROW_KEYS = ['requestId', 'assignmentId', 'launchId', 'repositoryRole', 'role', 'riskClass', 'tier', 'modelId', 'family', 'servedModel', 'exitCode',
  'acceptanceSha256', 'status', 'reason'];
function validateResult(r) {
  const v2 = r?.schema === 'assignment-result/2';
  shape(closed(r, ['schema', 'packageHead', 'startedAt', 'closedAt', 'requests', 'accepted', 'rows', 'sourceHashes', ...(v2 ? ['observedAt', 'controls'] : [])])
    && (v2 || r.schema === 'assignment-result/1')
    && GIT.test(r.packageHead) && stamp(r.startedAt) && stamp(r.closedAt) && Number.isSafeInteger(r.requests) && r.requests >= 0
    && Number.isSafeInteger(r.accepted) && r.accepted >= 0 && r.accepted <= r.requests && Array.isArray(r.rows) && r.rows.length === r.requests
    && r.rows.every(x => closed(x, ROW_KEYS) && ['accepted', 'failed', 'missing'].includes(x.status) && (x.status === 'accepted') === (x.acceptanceSha256 !== null))
    && r.rows.filter(x => x.status === 'accepted').length === r.accepted
    && Array.isArray(r.sourceHashes) && new Set(r.sourceHashes).size === r.sourceHashes.length && r.sourceHashes.every(h => SHA.test(h)), 'result');
  if (v2) shape(stamp(r.observedAt) && Array.isArray(r.controls) && r.controls.length === 2
    && ROLES_OF_REPO.every(role => r.controls.filter(c => c.repositoryRole === role).length === 1)
    && r.controls.every(c => closed(c, ['repositoryRole', 'stage', 'effective']) && Number.isInteger(c.stage) && c.stage >= 0 && c.stage <= 3
      && ['assign', 'advise'].includes(c.effective)), 'result-control');
  return r;
}

// A declaration alone is no measurement; elapsed time alone is no passed stage. Both hosts must reach each gate.
function stageOf(result, policy) {
  if (policy.rollout.version === 2) return 0; // Historical counts cannot open a cascade stage.
  const counts = policy.rollout.stageCounts, hours = policy.rollout.stageHours;
  const elapsed = Date.parse(result.observedAt) - Date.parse(result.startedAt);
  let stage = 0;
  for (let k = 1; k < counts.length; k++) if (elapsed >= hours[k] * 3600000
    && ROLES_OF_REPO.every(role => result.controls?.some(c => c.repositoryRole === role && c.effective === 'assign' && c.stage >= k)
      && result.rows.filter(x => x.repositoryRole === role && x.status === 'accepted').length >= counts[k])) stage = k;
  return stage;
}
// The activation closes as soon as the last measured stage passes and BOTH contours reach the full threshold.
// At the deadline a missing condition is still missing. A legacy report has no observation/control proof and cannot close.
function gate(result, window, policy) {
  validateWindow(window); validateResult(result);
  if (policy.rollout.version === 2) return { gate: 'BLOCKED', reasons: ['cascade-metrics-required'], accepted: result.accepted,
    threshold: null, stage: 0, window: 'superseded' };
  const r = policy.rollout, reasons = [];
  const half = r.threshold;
  if (result.schema !== 'assignment-result/2') reasons.push('observation-missing');
  if (result.packageHead !== window.packageHead || result.startedAt !== window.startedAt) reasons.push('window-mismatch');
  if (result.requests !== r.threshold * 2) reasons.push('window-size');
  for (const role of ROLES_OF_REPO) if (window.requests.filter(q => q.repositoryRole === role).length !== half) reasons.push(`window-split-${role}`);
  if (result.accepted < r.threshold * 2) reasons.push('accepted-short');
  const ok = result.rows.filter(x => x.status === 'accepted');
  for (const role of ROLES_OF_REPO) {
    const mine = ok.filter(x => x.repositoryRole === role);
    if (mine.length < half) reasons.push(`accepted-short-${role}`);
    for (const [k, n] of Object.entries(CONTOUR_MIN)) if (mine.filter(x => x.role === k).length < n) reasons.push(`coverage-${role}-${k}`);
    for (const risk of ['A', 'B']) if (!mine.some(x => x.riskClass === risk)) reasons.push(`coverage-${role}-risk-${risk}`);
  }
  for (const role of ROLES_OF_REPO) if (!result.controls?.some(c => c.repositoryRole === role && c.effective === 'assign')) reasons.push(`control-${role}`);
  const stage = stageOf(result, policy);
  if (stage !== r.stages.length - 1) reasons.push('last-stage-pending');
  const elapsed = Date.parse(result.observedAt) - Date.parse(result.startedAt);
  if (elapsed < 0) reasons.push('window-not-started');
  if (elapsed > r.maxHours * 3600000) reasons.push('window-expired');
  if (Date.parse(result.closedAt) - Date.parse(result.startedAt) > r.maxHours * 3600000) reasons.push('window-expired');
  return { gate: reasons.length ? 'BLOCKED' : 'PASS', reasons: [...new Set(reasons)], accepted: result.accepted, threshold: r.threshold, stage,
    window: reasons.includes('window-expired') ? 'expired' : reasons.length ? 'open' : 'closed' };
}

// count --window F --acceptance F --root DIR --source-intents DIR --source-runtime DIR --installed-intents DIR --installed-runtime DIR [--out F]
// Exit 0 the gate passes; 4 it is blocked; 2 usage or unreadable input. The line and the file are reports, not Evidence.
function main(argv, out = console.log) {
  const want = ['--window', '--acceptance', '--root', '--source-intents', '--source-runtime', '--installed-intents', '--installed-runtime'];
  const o = {};
  const usage = () => { out('ASSIGN-RESULT-ERROR reason=usage'); return 2; };
  if (argv[0] !== 'count') return usage();
  for (let i = 1; i < argv.length; i += 2) {
    if (![...want, '--out'].includes(argv[i]) || argv[i + 1] === undefined || Object.hasOwn(o, argv[i])) return usage();
    o[argv[i]] = argv[i + 1];
  }
  if (!want.every(k => Object.hasOwn(o, k))) return usage();
  try {
    const windowBytes = fs.readFileSync(o['--window']), acceptanceBytes = fs.readFileSync(o['--acceptance']);
    const window = S.parse(windowBytes);
    const policy = S.readPolicy(S.parse(fs.readFileSync(require('./assign-all.cjs').POLICY_FILE)));
    const result = count({ window, acceptance: S.parse(acceptanceBytes), root: path.resolve(o['--root']), sourceHashes: [sha(windowBytes), sha(acceptanceBytes)],
      hosts: ROLES_OF_REPO.map(role => ({ role, intents: path.resolve(o[`--${role}-intents`]), runtime: path.resolve(o[`--${role}-runtime`]) })) });
    const g = gate(result, window, policy);
    if (o['--out']) fs.writeFileSync(o['--out'], `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
    if (g.window === 'superseded') { out(`ASSIGN-RESULT accepted=${result.accepted} requests=${result.requests} gate=BLOCKED reason=cascade-metrics-required evidence=no`); return 4; }
    const of = role => `${result.rows.filter(x => x.repositoryRole === role && x.status === 'accepted').length}/${g.threshold}`;
    out(`ASSIGN-RESULT N_AA=${result.accepted}/${g.threshold * 2} requests=${result.requests} source=${of('source')} installed=${of('installed')} stage=${g.stage} gate=${g.gate} window=${g.window} reasons=${g.reasons.join(',') || 'none'} evidence=no`);
    return g.gate === 'PASS' ? 0 : 4;
  } catch (e) {
    if (e instanceof S.Refusal) { out(`ASSIGN-RESULT-ERROR reason=${e.code} diagnostic=${e.diagnostic}`); return 2; }
    out(`ASSIGN-RESULT-ERROR reason=${e.code === 'EEXIST' ? 'out-exists' : 'input-unreadable'}`); return 2;
  }
}

module.exports = { CONTOUR_MIN, validateWindow, count, validateResult, stageOf, gate, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
