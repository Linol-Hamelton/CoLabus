'use strict';
// Queue decisions only. OS, launch, file and clock effects are supplied by the adapter.
const crypto = require('node:crypto');
const seatCount = require('../ops-tools/seat-count.cjs');
const seatPolicy = require('./seat-policy.cjs');
const { launchOutcome, REFUSAL, classify } = require('./launch-name.cjs');
const defaults = require('../ops-tools/seat-queue.config.json');
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// The identity of a seat name (DIP12-F1, class C5), the one of author-launch.cjs: a name is one seat whatever its letter case, as NTFS
// reads its files and as its end marker reads it; SAFE names are ASCII, so the fold is exact.
const nameKey = name => String(name).toLowerCase();
const SHA = /^[a-f0-9]{40}$/;
const plain = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const text = v => typeof v === 'string' && v.trim().length > 0 && !/[\x00-\x1f]/.test(v);
const fail = (code, detail = '') => Object.assign(new Error(`SEAT-QUEUE-${code}: ${detail}`), { code: `SEAT-QUEUE-${code}` });
const sorted = v => Array.isArray(v) ? v.map(sorted) : plain(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v;
const digest = value => crypto.createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
// The statuses of a row that never reached a wrapper; REFUSED belongs to them once its reservation is released.
const NEVER_STARTED = Object.freeze(['WAIT-CAP', 'WAIT-SPACING', 'WAIT-GREEN', 'STALE', 'START-FAILED', 'RED']);
// A row that holds no seat: one of those statuses, or REFUSED or DEFERRED without its reservation.
const unstarted = row => NEVER_STARTED.includes(row.status) || ['REFUSED', 'DEFERRED'].includes(row.status) && !row.reserved;
const STALE_AUTHOR = 'next step: read the branch log, then change the entry to the current head (git rev-parse of the branch)';

function config(value = {}) {
  const c = { ...defaults, ...value };
  for (const k of Object.keys(defaults)) if (!Number.isSafeInteger(c[k]) || c[k] <= 0) throw fail('CONFIG', k);
  if (Object.keys(value).some(k => !Object.hasOwn(defaults, k))) throw fail('CONFIG', 'unknown field');
  return c;
}
function validateEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) throw fail('ENTRY', 'non-empty JSONL required');
  const names = new Set(), runs = new Map();
  const allowed = new Set(['name', 'kind', 'stream', 'worktree', 'taskFile', 'contract', 'client', 'model', 'assign', 'quotaRequest', 'effort', 'packageId',
    'secondFamily', 'after', 'precertFacts', 'precertOverride', 'extraRead', 'lineage', 'head', 'retry']);
  for (const [index, e] of entries.entries()) try {
    if (!plain(e) || Object.keys(e).some(k => !allowed.has(k)) || !SAFE.test(e.name || '') ||
      !['author', 'reader'].includes(e.kind) || !text(e.stream) || !text(e.worktree) ||
      !(e.kind === 'author' ? text(e.taskFile) : text(e.contract))) throw fail('ENTRY', 'name, kind, stream, worktree, taskFile or contract');
    // The route is named whole, or the launch gets it from the automatic assignment and the row names no part of it.
    if (e.assign === undefined ? !text(e.client) || !text(e.model) : e.assign !== 'auto' || e.client !== undefined || e.model !== undefined) {
      throw fail('ENTRY', 'client and model, or assign auto without both');
    }
    // A padded identity would take another pool than the one it names.
    if (!e.assign && (e.client !== e.client.trim() || e.model !== e.model.trim())) throw fail('ENTRY', 'client/model with surrounding space');
    // The head of the branch when the round was queued (finding 11.598): a queued author round never runs on another head.
    if (e.kind === 'author' ? !SHA.test(e.head || '') : e.head !== undefined) throw fail('ENTRY', 'an author entry requires head (40 hex: git rev-parse of the branch); a reader entry carries none');
    if (e.retry !== undefined && (!Number.isSafeInteger(e.retry) || e.retry <= 0)) throw fail('ENTRY', 'retry is a positive integer');
    if (names.has(nameKey(e.name))) throw fail('DUPLICATE', e.name);
    names.add(nameKey(e.name));
    for (const k of ['quotaRequest', 'effort', 'packageId', 'extraRead', 'lineage']) if (e[k] !== undefined && !text(e[k])) throw fail('ENTRY', k);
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
  } catch (error) { if (error && error.index === undefined) error.index = index; throw error; }
  return entries;
}
// A refusal names the line of the file it comes from (error.line).
function parseEntries(jsonl) {
  const rows = String(jsonl).split(/\r?\n/).map((l, i) => ({ l, line: i + 1 })).filter(r => r.l.trim());
  const entries = [];
  for (const r of rows) {
    try { entries.push(JSON.parse(r.l)); }
    catch { throw Object.assign(fail('ENTRY', `each line must be one JSON object (line ${r.line})`), { line: r.line }); }
  }
  try { return validateEntries(entries); }
  catch (error) { if (error && Number.isInteger(error.index) && rows[error.index]) error.line = rows[error.index].line; throw error; }
}
function newState() { return { schema: 'seat-queue/1', entries: {}, lastStart: null, lastKind: null }; }
// The row of a name (dip7x F8, class C4): only an own row of the state; a name such as constructor or toString never reads the
// prototype of the object. A saved row is accepted only as an object under its own name, the name being one the entries allow.
const rowOf = (state, name) => Object.hasOwn(state.entries, name) ? state.entries[name] : undefined;
function stateRowsProblem(state) {
  for (const [key, row] of Object.entries(state.entries)) if (!SAFE.test(key) || !plain(row) || row.name !== key) return `row ${SAFE.test(key) ? key : '(name)'}`;
  return null;
}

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
const known = client => text(client) && client !== 'unknown-client';
function occupancy(markers, processes, reservations, patterns = []) {
  const merged = new Map();
  for (const row of [...reservations, ...processSeats(processes), ...markers]) {
    if (!row || !text(row.name)) throw fail('COUNTER', 'unreadable seat');
    const s = { ...row, client: canonical(row.client, patterns) };
    const old = merged.get(s.name);
    // A launch without a route shows no client until its record names the assigned one: the unknown client is the same seat, never another one.
    if (s.client === 'unknown-client') s.client = null;
    if (known(old?.client) && s.client && old.client !== s.client) throw fail('COUNTER', 'conflicting client identity');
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
  // A row without a route counts in the total alone; the wrapper holds the caps of the route it is given.
  if (entry.assign === 'auto') return seats.length < policy.total;
  if (seats.some(s => !known(s.client) || !text(s.model))) return false;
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
// SPAWN_LINE and refusalOf (the lines it relays from its child) and its refusalRule (what a
// refusal line means beside a seat), and REFUSAL and classify of launch-name.cjs name the lines a
// launcher writes before or instead of a wrapper.
function vocabulary(lines) {
  if (!lines || !(lines.spawnLine instanceof RegExp) || typeof lines.refusalOf !== 'function' || typeof lines.refusalRule !== 'function') throw fail('CONFIG', 'kernel launch line vocabulary required');
  return lines;
}
function refusalLine(line, lines) {
  const kernel = vocabulary(lines).refusalOf(line);
  if (kernel) return { class: kernel.code, line: kernel.line };
  if (REFUSAL.test(line)) return { class: classify(line), line };
  return null;
}
// The reasons of an ASSIGN-DEFERRED line that say no route is free now, so the same launch can start later; AA-SEAT is one only for a
// full pool. The list is closed: the wrapper gives the detail ASSIGN_DEFERRED to every refusal after the assignment, to a refused
// precert, a missing task file or a cap of zero too, and waiting ends none of those.
const WAITING_REASONS = Object.freeze(['ASSIGN-NONE-AVAILABLE', 'AA-NONE', 'SLOT_TIMEOUT']);
const ASSIGN_DEFERRED = 'ASSIGN_DEFERRED';
const DEFERRED_LINE = /^ASSIGN-DEFERRED reason=([^\s;]+)(?: effective=\S+ request=\S+)?(?: diagnostic=([^\s;]+))?(?=[\s;]|$)/;
// The answer of a launch that ended as a deferred assignment: DEFERRED, or REFUSED with the reason that keeps it out. -> null for any other end
function deferral(output, name) {
  const outcome = launchOutcome(output, name);
  if (outcome?.state !== 'refused' || outcome.detail !== ASSIGN_DEFERRED) return null;
  const line = output.split(/\r?\n/).findLast(l => DEFERRED_LINE.test(l));
  if (!line) return { status: 'REFUSED', class: ASSIGN_DEFERRED, line: outcome.line };
  const [, reason, diagnostic] = DEFERRED_LINE.exec(line);
  const waits = WAITING_REASONS.includes(reason) || reason === 'AA-SEAT' && diagnostic === 'pool-full';
  return { status: waits ? 'DEFERRED' : 'REFUSED', class: reason, line: line.slice(0, 400) };
}
// A record (even a live one), EFFORT or VERIFY-OK never substitutes for the gate.
function gateAnswer(output, calledMs, now, timeoutMs, lines, name) {
  vocabulary(lines);
  if (output && output.mtimeMs > calledMs && typeof output.text === 'string') {
    const all = output.text.split(/\r?\n/);
    // One meaning of a refusal line for the queue row and for the records of the launch: the wrapper's rule set, asked with what
    // this output shows of a kernel seat launcher. A seat the gate admitted (any decision but refused, as the wrapper reads the
    // line) is not refused by a line printed before it or after it; the row then follows the admission below.
    const seat = all.some(line => { const spawn = lines.spawnLine.exec(line); return Boolean(spawn) && spawn[2] !== 'refused'; });
    // Before any refusal line is judged: such a launch started nothing, and what it printed on the way is no answer of its own.
    const deferred = seat ? null : deferral(output.text, name);
    if (deferred) return deferred;
    if (lines.refusalRule({ spawnProof: 'seat-spawn-line', seat, ended: false }) !== 'void') for (const line of all) {
      const refusal = refusalLine(line, lines);
      if (refusal) return { status: 'REFUSED', class: refusal.class, line: refusal.line.slice(0, 400) };
    }
    if (all.some(line => lines.spawnLine.exec(line)?.[2] === 'allowed')) return { status: 'ALLOWED' };
    const outcome = launchOutcome(output.text, name);
    if (outcome?.state === 'refused') return { status: 'REFUSED', class: outcome.detail, line: outcome.line };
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

function launching(state) {
  return Object.values(state.entries).filter(row => row.reserved && ['STARTING', 'PENDING'].includes(row.status)).length;
}
// A row without a route between its start and its SEAT-SPAWN line: its client is not known yet, so a second one would be a second guess.
const routePending = state => Object.values(state.entries).some(row => row.reserved && row.assign === 'auto' && row.status !== 'ALLOWED');

async function tick({ entries, state, deps, settings = {} }) {
  validateEntries(entries);
  const c = config(settings), now = deps.now(), lines = vocabulary(deps.lines);
  let hold = deps.hold?.() ?? null;
  const patterns = deps.patterns ? deps.patterns() : [];
  if (!Number.isFinite(now) || state.schema !== 'seat-queue/1' || !plain(state.entries)) throw fail('STATE', 'invalid state/clock');
  const rowsProblem = stateRowsProblem(state);
  if (rowsProblem) throw fail('STATE', `invalid saved ${rowsProblem}; next step: move the state file aside and run again`);
  const wanted = new Map(entries.map(e => [e.name, digest(e)]));
  const runs = new Map();
  for (const e of entries.filter(e => e.after)) {
    if (!runs.has(e.after.run)) {
      // One read per run per tick. The queue NEVER creates or overwrites a receipt.
      try {
        const plan = deps.readPlan(e.after.planFile), receipt = deps.readReceipt(e.after.receiptFile);
        runs.set(e.after.run, { plan, receipt });
      } catch (error) {
        runs.set(e.after.run, { error: String(error.message || error) });
      }
    }
  }
  // An uncertain start remains reserved across crashes and NO-ANSWER. Only the
  // adapter's terminal proof releases it. A counter error never releases anything.
  for (const row of Object.values(state.entries)) if (row.reserved) {
    // A file of one row that cannot be read is unknown for that row alone: its reservation stays, its error names the file, the answer
    // limit still runs, and the other rows go on.
    delete row.error;
    const read = (fn, unknown) => { try { return fn(); } catch (error) { if (error.code !== 'SEAT-QUEUE-READ') throw error; row.error = error.message; return unknown; } };
    // The end first: a worker writes its output before its result, so an output read after a proven end holds the answer.
    const ended = read(() => deps.ended(row), false);
    // A refusal can be the first part of the output, and a launch that waits for a slot can end after the answer limit. Check the final
    // gate decision before a changed entry may reuse the name. An already observed admission is permanent.
    const finalRead = ended && ['REFUSED', 'NO-ANSWER'].includes(row.status);
    if (['STARTING', 'PENDING'].includes(row.status) || finalRead) {
      const output = read(() => deps.readOutput(row.name, row.calledMs), undefined);
      let answer = gateAnswer(output, row.calledMs, now, c.answerTimeoutMs, lines, row.name);
      // An attempt whose end is proven and whose launch output holds no answer gets none there any more: its launcher refused after
      // it opened that output, and the worker wrote the refusal into its own output (output.worker), which answers in its place.
      if (ended && output && output.worker && !['REFUSED', 'ALLOWED', 'DEFERRED'].includes(answer.status)) answer = gateAnswer(output.worker, row.calledMs, now, c.answerTimeoutMs, lines, row.name);
      if (answer.status === 'ALLOWED') { delete row.class; delete row.line; }
      const deferred = answer.status === 'DEFERRED';
      if (deferred) {
        // Once for each start: the last deferral is read again when the end of its launch is proven.
        if (!(row.deferredMs >= row.calledMs)) { row.deferrals = (row.deferrals || 0) + 1; row.deferredMs = now; }
        if (row.deferrals > c.maxDeferrals) answer = { ...answer, status: 'REFUSED', class: ASSIGN_DEFERRED };
      }
      // The refusal of a launch that ended after the answer limit is its answer; a launch that says it started keeps NO-ANSWER.
      const late = row.status === 'NO-ANSWER' && answer.status === 'REFUSED' && launchOutcome(output.text, row.name)?.state !== 'started';
      if (!finalRead || deferred || late || answer.status === 'ALLOWED') Object.assign(row, answer);
      if (ended && output !== undefined) row.reserved = false;
    } else if (ended) row.reserved = false;
  }
  // A changed entry (finding 11.598: the operator reorders by a new entries file, never by a second queue). A row that never reached a
  // wrapper takes the changed entry and is judged again under its name; a started row is never started again and is only reported.
  // The comparison stands after the release of the ended launches and before the choice of the next start: a row that gives its seat back in
  // this tick takes the changed entry in it too, so no start is saved under the hash, the wait and the count of the entry before the change.
  const notes = [];
  for (const e of entries) {
    const row = rowOf(state, e.name);
    if (!row || row.inputHash === wanted.get(e.name)) continue;
    if (unstarted(row)) {
      for (const k of Object.keys(row)) if (!['name'].includes(k)) delete row[k];
      Object.assign(row, { inputHash: wanted.get(e.name), status: 'WAIT-CAP' });
    } else {
      row.changedAfterStart = true;
      notes.push(`SEAT-QUEUE CHANGED-AFTER-START ${e.name} status=${row.status}: the entry changed after its start; this start is not repeated. If it ends REFUSED, the queue takes the changed entry under the same name once the reservation clears. For an ended round, next step: queue it under a new name, or continue with author-launch --rerun-reason`);
    }
  }
  const reservations = Object.values(state.entries).filter(r => r.reserved);
  const atLimit = launching(state) >= c.maxLaunching;
  const seats = hold === null ? snapshot(deps, reservations, patterns) : [];
  const policy = hold === null ? deps.policy() : null;
  // A head that cannot be read refuses its own row with a named next step, and the other rows of the tick go on (dip10x H2, class C2):
  // a row that is REFUSED and not reserved is judged again once its entry changes. -> the head, or null for a row refused here
  const headOf = (row, worktree) => {
    let head = null, code = 'NO-SHA';
    try { head = deps.head(worktree); } catch (error) { code = String((error && (error.code || error.message)) || 'ERROR').slice(0, 200); }
    if (typeof head === 'string' && SHA.test(head)) return head;
    Object.assign(row, { status: 'REFUSED', error: `HEAD-UNREADABLE ${code}`, next: `next step: check that ${worktree} exists and that git rev-parse HEAD answers in it, then change the entry (the current head) to queue it again; nothing was started` });
    return null;
  };
  let started = false;
  for (const e of entries) {
    let row = rowOf(state, e.name);
    // A deferred row started nothing: it is judged again after its wait, and its next start is an attempt with its own files.
    if (row && row.status === 'DEFERRED' && !row.reserved && now - row.deferredMs >= c.deferredRetryMs) row.status = 'WAIT-CAP';
    if (row && !['WAIT-CAP', 'WAIT-SPACING', 'WAIT-GREEN'].includes(row.status)) continue;
    row ||= state.entries[e.name] = { name: e.name, inputHash: wanted.get(e.name), status: 'WAIT-CAP' };
    // A started row of the same seat in another letter case (DIP12-F1): its files are this seat's files, so this row is refused by name
    // and never started; the other rows of the tick go on. A row of the other case that never reached a wrapper holds nothing.
    const alias = Object.keys(state.entries).find(key => key !== e.name && nameKey(key) === nameKey(e.name) && !unstarted(state.entries[key]));
    if (alias) { Object.assign(row, { status: 'REFUSED', error: `NAME-CASE ${alias}`, next: `next step: queue the round under a new name (a name that differs only in letter case is the same seat); nothing was started` }); continue; }
    if (e.after) {
      const { plan, receipt, error } = runs.get(e.after.run);
      if (error !== undefined) {
        Object.assign(row, { status: 'WAIT-GREEN', error });
        continue;
      }
      delete row.error;
      const head = headOf(row, e.after.worktree);
      if (head === null) continue;
      const verdict = receiptDecision(plan, receipt, head);
      row.status = verdict === 'GREEN' ? 'WAIT-CAP' : verdict;
      if (verdict !== 'GREEN') continue;
    }
    // An author round runs on the head it was queued for, or not at all.
    if (e.kind === 'author') {
      const head = headOf(row, e.worktree);
      if (head === null) continue;
      if (head !== e.head) { Object.assign(row, { status: 'STALE', next: STALE_AUTHOR }); continue; }
    }
    if (hold !== null) { row.status = 'WAIT-SPACING'; continue; }
    if (!admits(e, seats, policy, deps.now(), patterns) || e.assign === 'auto' && routePending(state)) { row.status = 'WAIT-CAP'; continue; }
    const gap = Math.max(c[`${e.kind}SpacingMs`], state.lastKind ? c[`${state.lastKind}SpacingMs`] : 0);
    if (started || atLimit || state.lastStart !== null && now - state.lastStart < gap) { row.status = 'WAIT-SPACING'; continue; }
    if (e.after) {
      const head = headOf(row, e.after.worktree);
      if (head === null) continue;
      if (head !== runs.get(e.after.run).plan.head) { row.status = 'STALE'; continue; }
    }
    if ((hold = deps.hold?.() ?? null) !== null) { row.status = 'WAIT-SPACING'; continue; }
    // Persist BEFORE spawn: a crash here becomes a reserved unknown, never a retry.
    delete row.class; delete row.line;
    Object.assign(row, { status: 'STARTING', calledMs: deps.now(), reserved: true, client: e.client, model: e.model, assign: e.assign, kind: e.kind, stream: e.stream,
      ...(e.after ? { expectedHead: runs.get(e.after.run).plan.head } : {}), ...(e.kind === 'author' ? { expectedHead: e.head } : {}) });
    state.lastStart = row.calledMs; state.lastKind = e.kind;
    deps.save(state);
    let launch;
    try {
      launch = await deps.start(e, row);
      if (!launch || !Number.isSafeInteger(launch.pid) || launch.pid <= 0) throw fail('START', 'launcher returned no pid');
    } catch (error) {
      // The adapter throws only while no worker exists, so the slot returns. The entry
      // is terminal until the operator changes the entry.
      Object.assign(row, { status: 'START-FAILED', reserved: false, error: String(error.code || error.message).slice(0, 200) });
      deps.save(state);
      throw error;
    }
    row.launcherPid = launch.pid; row.status = 'PENDING';
    seats.push({ ...row }); started = true;
  }
  deps.save(state);
  // The view: the entries of the file, and every reservation whose entry left it (it holds a slot until its end is proven).
  const names = entries.map(e => e.name);
  for (const row of Object.values(state.entries)) if (row.reserved && !names.includes(row.name)) names.push(row.name);
  return { ...status(state, names, hold), ...(notes.length ? { notes } : {}) };
}
// A row shows its name, its status, the head it was started for and its start time.
function status(state, names = Object.keys(state.entries), hold = null) {
  // A named row that is missing is UNKNOWN, never dropped: an empty view is no success (dip7x F8).
  const entries = names.map(name => rowOf(state, name) ? { ...rowOf(state, name) } : { name, status: 'UNKNOWN' })
    .map(r => ({ ...r, expectedHead: r.expectedHead || null, startedAt: Number.isFinite(r.calledMs) ? new Date(r.calledMs).toISOString() : null }));
  return { schema: 'seat-queue-status/1', hold, launching: launching(state), entries, waiting: entries.some(r => /^WAIT-|^(STARTING|PENDING|DEFERRED)$/.test(r.status)),
    ok: entries.every(r => r.status === 'ALLOWED') };
}
// The operator's named release of a reservation that holds no seat: refused while the
// launcher, a wrapper of that name or its running record is live. The entry stays terminal.
function release({ state, name, deps }) {
  const row = state && plain(state.entries) ? rowOf(state, name) : null;
  if (!row || !row.reserved) throw fail('RELEASE', `${name} holds no reservation`);
  const processes = deps.processes(), markers = deps.seats();
  if (!Array.isArray(processes) || !Array.isArray(markers)) throw fail('COUNTER', 'missing counter answer');
  if (processes.some(p => p && p.pid === row.launcherPid) || processSeats(processes).some(s => nameKey(s.name) === nameKey(name)) ||
    markers.some(s => s && nameKey(s.name) === nameKey(name))) throw fail('RELEASE', `${name} is live; nothing released`);
  Object.assign(row, { status: 'RELEASED', reserved: false, releasedMs: deps.now() });
  deps.save(state);
  return status(state, [name], deps.hold?.() ?? null);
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
module.exports = { nameKey, fail, digest, config, validateEntries, parseEntries, newState, processSeats, occupancy, admits, vocabulary, refusalLine, gateAnswer, receiptDecision, tick, status, release, resumePlan };
