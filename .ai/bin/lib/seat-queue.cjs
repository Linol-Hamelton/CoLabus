'use strict';
// Queue decisions only. OS, launch, file and clock effects are supplied by the adapter.
const crypto = require('node:crypto');
const seatCount = require('../ops-tools/seat-count.cjs');
const seatPolicy = require('./seat-policy.cjs');
const seatVerify = require('../ops-tools/seat-verify.cjs');
const defaults = require('../ops-tools/seat-queue.config.json');
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SHA = /^[a-f0-9]{40}$/;
const plain = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0 && !/[\x00-\x1f]/.test(v);
const fail = (code, detail = '') => Object.assign(new Error(`SEAT-QUEUE-${code}: ${detail}`), { code: `SEAT-QUEUE-${code}` });
const sorted = v => Array.isArray(v) ? v.map(sorted) : plain(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');

function config(value = {}) {
  const c = { ...defaults, ...value };
  for (const k of Object.keys(defaults)) if (!Number.isSafeInteger(c[k]) || c[k] <= 0) throw fail('CONFIG', k);
  if (Object.keys(value).some(k => !Object.hasOwn(defaults, k))) throw fail('CONFIG', 'unknown field');
  return c;
}
function validateEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) throw fail('ENTRY', 'non-empty JSONL required');
  const names = new Set(), runs = new Map();
  const allowed = new Set(['name', 'kind', 'stream', 'worktree', 'taskFile', 'contract', 'client', 'model', 'effort', 'packageId',
    'secondFamily', 'after', 'precertFacts', 'precertOverride', 'extraRead', 'lineage']);
  for (const e of entries) {
    if (!plain(e) || Object.keys(e).some(k => !allowed.has(k)) || !SAFE.test(e.name || '') ||
      !['author', 'reader'].includes(e.kind) || !text(e.stream) || !text(e.worktree) || !text(e.client) || !text(e.model) ||
      !(e.kind === 'author' ? text(e.taskFile) : text(e.contract))) throw fail('ENTRY', 'name, kind, stream, worktree, client, model, taskFile or contract');
    // A padded identity would take another pool than the one it names.
    if (e.client !== e.client.trim() || e.model !== e.model.trim()) throw fail('ENTRY', 'client/model with surrounding space');
    if (names.has(e.name)) throw fail('DUPLICATE', e.name);
    names.add(e.name);
    for (const k of ['effort', 'packageId', 'extraRead', 'lineage']) if (e[k] !== undefined && !text(e[k])) throw fail('ENTRY', k);
    if (e.secondFamily !== undefined && typeof e.secondFamily !== 'boolean') throw fail('ENTRY', 'secondFamily');
    if (e.secondFamily && (e.kind !== 'reader' || !e.after)) throw fail('GREEN', 'a second family requires an exact-head run');
    if (e.precertFacts && e.precertOverride) throw fail('PRECERT', 'named reasons and whole-gate override are mutually exclusive');
    if (e.precertFacts !== undefined && (!plain(e.precertFacts) || !Object.keys(e.precertFacts).length ||
      Object.entries(e.precertFacts).some(([k, v]) => !/^P-[A-Z0-9:_-]+$/.test(k) || !text(v) || v.trim().length < 12))) throw fail('PRECERT', 'invalid named reason');
    if (e.precertOverride !== undefined && (!text(e.precertOverride) || e.precertOverride.trim().length < 12)) throw fail('PRECERT', 'invalid whole-gate reason');
    if (e.after) {
      const a = e.after;
      if (e.kind !== 'reader' || !plain(a) || Object.keys(a).sort().join() !== 'planFile,receiptFile,run,worktree' ||
        !SAFE.test(a.run || '') || ![a.planFile, a.receiptFile, a.worktree].every(text)) throw fail('ENTRY', 'after');
      const key = digest(a);
      if (runs.has(a.run) && runs.get(a.run) !== key) throw fail('RUN-CONFLICT', a.run);
      runs.set(a.run, key);
    }
  }
  return entries;
}
function parseEntries(jsonl) {
  let entries;
  try { entries = String(jsonl).split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)); }
  catch { throw fail('ENTRY', 'each line must be one JSON object'); }
  return validateEntries(entries);
}
function newState() { return { schema: 'seat-queue/1', entries: {}, lastStart: null, lastKind: null }; }

// A process snapshot must be complete or throw. Unknown identities consume the total
// pool and prevent a start: guessing a client could otherwise evade its nested pools.
function processSeats(rows) {
  const out = [];
  for (const row of rows) {
    if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0 || !Array.isArray(row.argv) || row.argv.some(a => typeof a !== 'string')) throw fail('COUNTER', 'invalid process row');
    const a = row.argv;
    const at = a.findIndex((v, i) => /(?:^|[\\/])launch-wrapper\.cjs$/.test(v) && a[i + 1] === 'run');
    if (at < 0) continue;
    const args = a.slice(at + 2, a.indexOf('--', at + 2) < 0 ? undefined : a.indexOf('--', at + 2));
    const get = k => { const i = args.indexOf(k); return i < 0 ? null : args[i + 1]; };
    const name = get('--name'), client = get('--client'), model = get('--model');
    if (!SAFE.test(name || '')) throw fail('COUNTER', 'wrapper without a safe name');
    out.push({ name, client: client || 'unknown-client', model, wrapperPid: row.pid });
  }
  return out;
}
// The one client identity of the cap and of the count: seat-count's canonical form.
const canonical = (client, patterns = []) => text(client) ? seatCount.canonicalClient(client, patterns) : client;
function occupancy(markers, processes, reservations, patterns = []) {
  const merged = new Map();
  for (const row of [...reservations, ...processSeats(processes), ...markers]) {
    if (!row || !text(row.name)) throw fail('COUNTER', 'unreadable seat');
    const s = { ...row, client: canonical(row.client, patterns) };
    const old = merged.get(s.name);
    if (old && old.client && s.client && old.client !== s.client) throw fail('COUNTER', 'conflicting client identity');
    if (old?.wrapperPid && s.wrapperPid && old.wrapperPid !== s.wrapperPid) throw fail('COUNTER', 'two wrappers share one name');
    merged.set(s.name, { ...old, ...s, client: s.client || old?.client || 'unknown-client', model: s.model || old?.model || null });
  }
  return [...merged.values()];
}
function snapshot(deps, reservations, patterns) {
  try {
    const markers = deps.seats(), processes = deps.processes();
    if (!Array.isArray(markers) || !Array.isArray(processes)) throw Error('missing counter answer');
    return occupancy(markers, processes, reservations, patterns);
  } catch (error) { throw fail('COUNTER', error.message); }
}
function admits(entry, seats, policy, now, patterns = []) {
  if (!policy || policy.schema !== 'seat-policy/1' || !Number.isSafeInteger(policy.total) || policy.total < 0) throw fail('POLICY', 'bounded host policy required');
  if (seats.some(s => s.client === 'unknown-client' || !text(s.client) || !text(s.model))) return false;
  // requestCaps resolves the cap of the canonical client; the count uses the same function on both sides.
  const caps = seatCount.requestCaps({ policy, client: entry.client, model: entry.model, now, patterns });
  if (caps.clientCap === null || caps.expiredReason || caps.zero) return false;
  const client = canonical(entry.client, patterns);
  const live = seats.map(s => ({ ...s, client: canonical(s.client, patterns) }));
  const withRoutes = live.map(s => ({ ...s, route: seatPolicy.routeOf(policy, s.client, s.model) || s.route }));
  return live.length < caps.totalCap &&
    live.filter(s => s.client === client).length < caps.clientCap &&
    (caps.routeCap === null || withRoutes.filter(s => s.route === caps.routeName).length < caps.routeCap) &&
    !seatPolicy.groupsReached(caps.groups, live);
}

// The vocabulary is the kernel's own, never a copy: `lines` carries the launch wrapper's
// SPAWN_LINE and refusalOf (the lines it relays from its child), and seat-verify's REFUSAL and
// classify name the lines a launcher writes before or instead of a wrapper.
function vocabulary(lines) {
  if (!lines || !(lines.spawnLine instanceof RegExp) || typeof lines.refusalOf !== 'function') throw fail('CONFIG', 'kernel launch line vocabulary required');
  return lines;
}
function refusalLine(line, lines) {
  const kernel = vocabulary(lines).refusalOf(line);
  if (kernel) return { class: kernel.code, line };
  if (seatVerify.REFUSAL.test(line)) return { class: seatVerify.classify(line), line };
  return null;
}
// A record (even a live one), EFFORT or VERIFY-OK never substitutes for the gate.
function gateAnswer(output, calledMs, now, timeoutMs, lines) {
  vocabulary(lines);
  if (output && output.mtimeMs > calledMs && typeof output.text === 'string') {
    const all = output.text.split(/\r?\n/);
    for (const line of all) {
      const refusal = refusalLine(line, lines);
      if (refusal) return { status: 'REFUSED', class: refusal.class, line: line.slice(0, 400) };
    }
    if (all.some(line => lines.spawnLine.exec(line)?.[2] === 'allowed')) return { status: 'ALLOWED' };
  }
  return { status: now - calledMs >= timeoutMs ? 'NO-ANSWER' : 'PENDING' };
}

function receiptDecision(plan, receipt, head) {
  if (!plan || plan.schema !== 'farm-shard-plan/1' || !SHA.test(plan.head || '') || !SHA.test(plan.tree || '') ||
    !Number.isSafeInteger(plan.count) || plan.count < 2 || !Array.isArray(plan.shards) || plan.shards.length !== plan.count ||
    new Set(plan.shards.map(s => s.index)).size !== plan.count || plan.shards.some(s => !Number.isInteger(s.index) || s.index < 0 || s.index >= plan.count)) return 'REFUSED';
  const { planSha256, ...planBody } = plan;
  if (digest(planBody) !== planSha256) return 'REFUSED';
  if (!SHA.test(head || '')) return 'REFUSED';
  if (head !== plan.head) return 'STALE';
  if (receipt === null) return 'WAIT-GREEN';
  if (!receipt || receipt.schema !== 'farm-shard-receipt/1') return 'REFUSED';
  const { receiptSha256, ...body } = receipt;
  if (digest(body) !== receiptSha256 || receipt.head !== plan.head || receipt.tree !== plan.tree || receipt.planSha256 !== planSha256 ||
    receipt.count !== plan.count || !Array.isArray(receipt.shards) || receipt.shards.length !== plan.count ||
    receipt.shards.some((s, i) => s.index !== i)) return 'REFUSED';
  if (!receipt.ready) return 'WAIT-GREEN';
  if (receipt.verdict !== 'green') return 'RED';
  if (receipt.complete !== true || receipt.shards.some(s => s.exit !== 0) ||
    ['pending', 'unread', 'unsettled', 'reasons'].some(k => !Array.isArray(receipt[k]) || receipt[k].length)) return 'REFUSED';
  return 'GREEN';
}

async function tick({ entries, state, deps, settings = {} }) {
  validateEntries(entries);
  const c = config(settings), now = deps.now(), lines = vocabulary(deps.lines);
  const patterns = deps.patterns ? deps.patterns() : [];
  if (!Number.isFinite(now) || state.schema !== 'seat-queue/1' || !plain(state.entries)) throw fail('STATE', 'invalid state/clock');
  const wanted = new Map(entries.map(e => [e.name, digest(e)]));
  for (const e of entries) if (state.entries[e.name] && state.entries[e.name].inputHash !== wanted.get(e.name)) throw fail('STATE', `entry changed: ${e.name}`);
  const runs = new Map();
  for (const e of entries.filter(e => e.after)) {
    if (!runs.has(e.after.run)) {
      // One read per run per tick. The queue NEVER creates or overwrites a receipt.
      const plan = deps.readPlan(e.after.planFile), receipt = deps.readReceipt(e.after.receiptFile);
      runs.set(e.after.run, { plan, receipt });
    }
  }
  // An uncertain start remains reserved across crashes and NO-ANSWER. Only the
  // adapter's terminal proof releases it. A counter error never releases anything.
  for (const row of Object.values(state.entries)) if (row.reserved) {
    if (deps.ended(row)) row.reserved = false;
    if (['STARTING', 'PENDING'].includes(row.status)) Object.assign(row, gateAnswer(deps.readOutput(row.name, row.calledMs), row.calledMs, now, c.answerTimeoutMs, lines));
  }
  const reservations = Object.values(state.entries).filter(r => r.reserved);
  const seats = snapshot(deps, reservations, patterns);
  const policy = deps.policy();
  let started = false;
  for (const e of entries) {
    let row = state.entries[e.name];
    if (row && !['WAIT-CAP', 'WAIT-SPACING', 'WAIT-GREEN'].includes(row.status)) continue;
    row ||= state.entries[e.name] = { name: e.name, inputHash: wanted.get(e.name), status: 'WAIT-CAP' };
    if (e.after) {
      const { plan, receipt } = runs.get(e.after.run);
      const verdict = receiptDecision(plan, receipt, deps.head(e.after.worktree));
      row.status = verdict === 'GREEN' ? 'WAIT-CAP' : verdict;
      if (verdict !== 'GREEN') continue;
    }
    if (!admits(e, seats, policy, deps.now(), patterns)) { row.status = 'WAIT-CAP'; continue; }
    const gap = Math.max(c[`${e.kind}SpacingMs`], state.lastKind ? c[`${state.lastKind}SpacingMs`] : 0);
    if (started || state.lastStart !== null && now - state.lastStart < gap) { row.status = 'WAIT-SPACING'; continue; }
    if (e.after && deps.head(e.after.worktree) !== runs.get(e.after.run).plan.head) { row.status = 'STALE'; continue; }
    // Persist BEFORE spawn: a crash here becomes a reserved unknown, never a retry.
    Object.assign(row, { status: 'STARTING', calledMs: deps.now(), reserved: true, client: e.client, model: e.model, kind: e.kind, stream: e.stream,
      ...(e.after ? { expectedHead: runs.get(e.after.run).plan.head } : {}) });
    state.lastStart = row.calledMs; state.lastKind = e.kind;
    deps.save(state);
    let launch;
    try {
      launch = await deps.start(e, row);
      if (!launch || !Number.isSafeInteger(launch.pid) || launch.pid <= 0) throw fail('START', 'launcher returned no pid');
    } catch (error) {
      // The adapter throws only while no worker exists, so the slot returns. The entry
      // is terminal: no automatic retry; the operator queues it again under a new name.
      Object.assign(row, { status: 'START-FAILED', reserved: false, error: String(error.code || error.message).slice(0, 200) });
      deps.save(state);
      throw error;
    }
    row.launcherPid = launch.pid; row.status = 'PENDING';
    seats.push({ ...row }); started = true;
  }
  deps.save(state);
  return status(state, entries.map(e => e.name));
}
function status(state, names = Object.keys(state.entries)) {
  const entries = names.map(name => ({ ...state.entries[name] })).filter(r => r.name);
  return { schema: 'seat-queue-status/1', entries, waiting: entries.some(r => /^WAIT-|^(STARTING|PENDING)$/.test(r.status)),
    ok: entries.every(r => r.status === 'ALLOWED') };
}
// The operator's named release of a reservation that holds no seat: refused while the
// launcher, a wrapper of that name or its running record is live. The entry stays terminal.
function release({ state, name, deps }) {
  const row = state && plain(state.entries) ? state.entries[name] : null;
  if (!row || !row.reserved) throw fail('RELEASE', `${name} holds no reservation`);
  const processes = deps.processes(), markers = deps.seats();
  if (!Array.isArray(processes) || !Array.isArray(markers)) throw fail('COUNTER', 'missing counter answer');
  if (processes.some(p => p && p.pid === row.launcherPid) || processSeats(processes).some(s => s.name === name) ||
    markers.some(s => s && s.name === name)) throw fail('RELEASE', `${name} is live; nothing released`);
  Object.assign(row, { status: 'RELEASED', reserved: false, releasedMs: deps.now() });
  deps.save(state);
  return status(state, [name]);
}
// A reader lineage is the name without its seat number when the family segment is a client
// of the seat-caps data (patterns) or the seat's own recorded client.
function readerLineage(row, patterns) {
  const match = /^(.+?)\d+-([a-z0-9]+)-claude$/.exec(row.name);
  const known = match && (seatCount.clientOf(match[2], patterns) !== 'other' ||
    text(row.client) && canonical(match[2], patterns) === canonical(row.client, patterns));
  return `reader:${known ? match[1] : row.name}`;
}
function resumePlan(rows, { now = Date.now(), maxAgeMs = defaults.resumeMaxAgeMs, patterns = [] } = {}) {
  const latest = new Map();
  for (const row of rows) {
    const at = typeof row.startedAt === 'number' ? row.startedAt : Date.parse(row.startedAt);
    if (!Number.isFinite(at)) throw fail('RESUME', 'unreadable start');
    const lineage = row.lineage || (row.kind === 'reader' ? readerLineage(row, patterns) : `author:${row.stream || row.name}`);
    const old = latest.get(lineage);
    if (!old || old.at < at || old.at === at && row.name > old.row.name) latest.set(lineage, { row, at });
  }
  return [...latest].filter(([, { row: r, at }]) => !r.ended && now >= at && now - at <= maxAgeMs)
    .map(([lineage, { row }]) => ({ ...row, lineage, action: 'PLAN' })).sort((a, b) => a.name.localeCompare(b.name));
}
module.exports = { fail, digest, config, validateEntries, parseEntries, newState, processSeats, occupancy, admits, vocabulary, refusalLine, gateAnswer, receiptDecision, tick, status, release, resumePlan };
