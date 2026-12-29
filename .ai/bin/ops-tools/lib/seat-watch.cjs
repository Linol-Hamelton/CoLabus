'use strict';
// The decisions of the seat watcher (.ai/bin/ops-tools/seat-watch.cjs), pure: records in, events and lock verdicts out. Nothing here
// reads, writes or waits, except readRetry, readOutcome and liveState, which only call the read or the probe they are given (targetRefusal
// judges the identity of a write target from the lstat and the real paths its caller read). Every event has a key; the watcher prints an event
// only when its key is not in its list of handled events, so one event is told once and a new attempt is a new event.
//   seat     the name and the startedAt of a terminal record: a seat restarted under the same name is a new event, never hidden by the old one
//   shard    the results folder ID.HOST with its done record: exit 1 is RED at once, exit 2 (a refused job, malformed-job among them) and
//            any word exit (cancelled, lease-expired) are REFUSED, never done; a green shard is silent
//   run      one line per run name when every shard of the run has ended and none is queued or running, keyed by the folders it sums;
//            the newest attempt of a shard is the one whose job id names the latest time, then the one with the latest done.at; a newest
//            attempt the watcher marks undated (no usable done.at) counts as running, so the run waits instead of ending on an older one
//   queue    a queued job pinned to a host outside its allow list, or whose allow list (less its avoided hosts) names no host that beats
//            (a beat no older than the stale limit), is UNCLAIMABLE: no worker will ever take it
//   beat     a host whose beat is older than the stale limit is STALE-BEAT (a line only; the watcher acts on nothing)
const path = require('node:path');

const SHARD_TAIL = /^(\d{8}T\d{6})-shard-(.+)-([1-9]\d*)of([1-9]\d*)$/;
const same = (a, b) => String(a || '').toUpperCase() === String(b || '').toUpperCase();
const clean = (v, n = 160) => String(v === undefined || v === null ? '' : v).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, n);

const { launchNameProblem, refusalDetails } = require('../../lib/launch-name.cjs');

// THE MEANING OF A REFUSAL LINE, one rule set for every record and every reader of a launch. A launch prints lines; four facts decide what
// a refusal line among them means: the kind of the command (spawnProof), whether its seat is proven (seatOf), whether the launch has ended,
// and whether it ended DONE.
//   rule 1  a refusal line begins with a frame of the wrapper (refusalOf); a line that quotes a frame further in is text
//   rule 2  a proven seat ends the meaning of a refusal line, printed before the seat or after it: the end of the seat decides the launch,
//           and no record of the launch keeps a refusal
//   rule 3  a kernel seat launcher (spawnProof seat-spawn-line) with no proven seat is refused by its line, while it runs and whatever its
//           exit; a record of the older format, which names no spawn proof, is read the same way
//   rule 4  any other command: the line is text while the command runs and when it ended DONE, and the cause of an end that is not DONE
// -> 'void' (no record keeps the line as a refusal) | 'pending' (the running record keeps it, no reader acts on it) | 'stands'
// The end of a launch (record), the running record of both engines, the verifier, the watcher of a silent death and the seat queue (over the
// output of a launch, through the line vocabulary of its host) ask here and nowhere else.
function refusalRule(f) {
  if (f.seat) return 'void';
  if (f.ended && f.done) return 'void';
  if (f.spawnProof !== 'none') return 'stands';
  return !f.ended ? 'pending' : 'stands';
}
// The seat fact of the rule set, read from a launch or from a record of one: an admitted SEAT-SPAWN line, or an author seat that counts as
// started (its end frame, or a command with no spawn proof, which the wrapper started itself and whose end the seat end decides).
const seatOf = r => Boolean(r.seatSpawn) || (r.launchRole === 'author' && (r.seatEnd ? r.seatEnd.seatStarted !== false : r.seatStarted === true));
// A proven start has a seat end, even when the end itself is refused. Apply the same decision to
// old records with both fields, new results and a running record being closed after a silent death.
function terminalRefusal(r) {
  if (refusalRule({ spawnProof: r.spawnProof, seat: seatOf(r), ended: true, done: r.status === 'DONE' }) !== 'stands') return null;
  if (r.refusal || r.launchRefusal) return r.refusal || r.launchRefusal;
  const end = r.seatEnd;
  if (end?.seatStarted !== false) return null;
  if (end.refusal?.code) return end.refusal;
  return end.class === 'no-work' && end.clientFailureClass !== 'INTERRUPTED' ? refusalDetails('NO_SEAT_SPAWN') : null;
}

// seat: [{ name, terminal }] -> [{ key, seat, line }]; refusal(name, record, key, proof): the event of a refused attempt as the boundary
// of the pass stamps it (attemptBoundary refusal); without a boundary no attempt followed
function seatEvents(seats, refusal = (name, record, key) => launchRefusalEvent(name, record, key)) {
  const out = [];
  for (const { name, terminal: t } of seats) {
    if (!t || typeof t !== 'object' || typeof t.startedAt !== 'string' || !t.startedAt) continue;
    const event = refusal(name, t, `seat:${name}@${t.startedAt}`, { written: Date.parse(t.endedAt), pid: t.wrapperPid });
    if (event) { out.push(event); continue; }
    const cls = t.failureClass || '-';
    out.push({ key: `seat:${name}@${t.startedAt}`, seat: name, line: `SEAT-END ${clean(name, 64)} status=${clean(t.status || 'UNKNOWN', 20)} class=${clean(cls, 40)} exit=${t.exitCode === undefined || t.exitCode === null ? 'none' : clean(t.exitCode, 12)} marker=${clean(t.completionMarker || t.marker || '-', 64)} started=${clean(t.startedAt, 30)}${t.readerReplacement ? ` READER-REPLACEMENT ordinal=1 state=${clean(t.readerReplacement.state, 24)} reason=READER_SILENT${t.readerReplacement.refusal ? ` refusal=${clean(t.readerReplacement.refusal, 120)}` : ''}` : ''}` });
    if (t.readerReplacement) out.push({ key: `reader-replacement:${name}@${t.startedAt}:${clean(t.readerReplacement.state, 24)}`, seat: name,
      line: `READER-REPLACEMENT ${clean(name, 64)} ordinal=1 state=${clean(t.readerReplacement.state, 24)} reason=READER_SILENT${t.readerReplacement.refusal ? ` refusal=${clean(t.readerReplacement.refusal, 120)}` : ''}` });
  }
  return out;
}

// next: the start of the attempt that followed the refused one; a refusal told after it never reads like the answer of the present attempt.
// The event keeps its seat, the start of its attempt and its record, so the boundary of a later pass can stamp it again (attemptBoundary settle).
function launchRefusalEvent(name, record, key, next = Infinity) {
  if (launchNameProblem(name) || record.name !== name || !['FAILED', 'REFUSED'].includes(record.status)) return null;
  const refusal = terminalRefusal(record);
  if (!refusal) return null;
  const r = record.launchRefusal || refusal;
  const detail = refusalDetails(r.class || r.code, Array.isArray(r.classes) ? r.classes.join(' ') : r.line || '');
  if (Number.isFinite(next)) Object.assign(detail, { retryable: false, fix: `none, the attempt was repeated at ${new Date(next).toISOString()}; read the answer of that attempt` });
  return { key, seat: name, start: Date.parse(record.startedAt), record, terminal: { name, status: 'REFUSED', startedAt: record.startedAt, failureClass: detail.class, refusal: detail },
    line: `LAUNCH-REFUSED ${name} class=${detail.class} retryable=${detail.retryable} fix=${detail.fix}` };
}

// attemptFile in .ai/bin/lib/seat-queue-host.cjs appends calledMs after the full seat name.
function queueAttemptOf(stem) {
  const match = /^(.+)\.(\d{1,16})$/.exec(stem);
  if (!match) return null;
  const calledMs = Number(match[2]);
  return Number.isSafeInteger(calledMs) ? { name: match[1], calledMs } : null;
}

// What was told of each seat, from the handled list and the events a run still owes: name -> [{ start, at }] (start: the start the event
// names, at: when it was told). The files that proved an attempt move away when the seat is started again; this proof stays.
function toldAttempts(text, handled, pending = []) {
  const out = new Map();
  const add = r => {
    const seat = /^seat:(.+)@([^@]+)$/.exec(r.key);
    const name = r.terminal?.name ?? seat?.[1], start = Date.parse(r.terminal?.startedAt ?? seat?.[2] ?? '');
    if (typeof name === 'string' && Number.isFinite(start)) out.set(name, [...(out.get(name) || []), { start, at: r.at === undefined ? Infinity : Date.parse(r.at) }]);
  };
  for (const l of String(text).split('\n')) {
    let r = null; try { r = JSON.parse(l); } catch { continue; }
    if (r && typeof r.key === 'string' && handled.has(r.key)) add(r);
  }
  for (const e of pending) add(e);
  return out;
}

// The seat a launch refusal record belongs to, by its file name (NAME-STARTMS-UUID and the suffix of lib/launch-name.cjs recordRefusal), so
// a record that cannot be read still names its seat; null for a name of another form.
function refusalSeatOf(file) {
  const match = /^(.+)-\d{1,16}-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.launch-refusal\.json$/i.exec(file);
  return match ? match[1] : null;
}

// A queue state the watcher can read attempts from: the schema of the queue, and every row an object under its own name (the rule by which
// the queue itself calls a saved state invalid). A value of another form is unknown (SHAPE), never an empty queue.
const plainObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
function queueState(v) {
  return plainObject(v) && v.schema === 'seat-queue/1' && plainObject(v.entries) && Object.entries(v.entries).every(([name, row]) => plainObject(row) && row.name === name);
}
// The start a row of the queue state names: its calledMs; null for a row that never reached a start (no calledMs, nothing reserved,
// no start under way); undefined for a row that holds or begins a start without a readable time: unknown, never "no later attempt".
function rowStart(row) {
  if (Number.isSafeInteger(row.calledMs)) return row.calledMs;
  return row.calledMs === undefined && !row.reserved && !['STARTING', 'PENDING'].includes(row.status) ? null : undefined;
}
// The two sources of the queue attempts as one pass read them: list (the listing of the queue folder) and state (the queue state), each
// an outcome of readOutcome; folder and file name them in a line. -> { names, rows, unread: [{ what, file, code }] }.
// Unknown stays unknown. Absent is an empty queue only where the queue provably wrote nothing the watcher could miss: a folder that is
// not there together with a state that is not there (the queue never ran), or a state that is not there while the folder holds no file
// of an attempt called since `since` (the start of the window). A state that is not there beside such a file is a state on its way (a
// move, a rename): ENOENT, unknown, and it carries the step that ends it when it lasts (the operator moved the state aside and no
// tick of the queue has saved one since). A folder that is not there while its state was read or failed is the same.
const STATE_STEP = 'run the seat queue (seat-queue.cjs run): a tick that ends without an error saves the state again';
function queueSources({ list, state, since, folder, file }) {
  const unread = [], names = list.value || [];
  const called = n => { const m = /^.+\.(\d{1,16})\.(?:request\.json|worker\.out|result\.json)$/.exec(n); return m ? Number(m[1]) : NaN; };
  if (list.unknown) unread.push({ what: 'seat queue output', file: folder, code: list.unknown });
  else if (list.absent && !state.absent) unread.push({ what: 'seat queue output', file: folder, code: 'ENOENT' });
  if (state.unknown) unread.push({ what: 'seat queue state', file, code: state.unknown });
  else if (state.absent && names.some(n => called(n) >= since)) unread.push({ what: 'seat queue state', file, code: 'ENOENT', step: STATE_STEP });
  return { names, rows: state.value ? state.value.entries : {}, unread };
}

// The attempt boundary of the seats in one pass: the one rule of attribution. An event of a seat (its end, the refusal of one of its
// attempts) is attributed to an attempt, told and committed only while the boundary of that seat is known in this pass: every source it
// is computed from was read and parsed in this pass (the listing of the runtime, the queue folder and the queue state with the row of
// the seat, the running record of the seat, and each record, output and file time of the seat those listings name). A source that was
// not is kept here, for its seat or (seat null: it names none) for every seat; the starts of the seat are kept here too.
//   unread(source, seat)  source: { what, file, code }
//   start(name, ms)       a start of a queue attempt of that seat
//   running(name, ms, pid) the start of the wrapper the running record of that seat names (a seat started by a launcher, in the queue or not)
//   nextOf(name, at)      the start of the next queue attempt after at, Infinity without one; a decision only: what an unknown seat decides is never told
//   laterOf(name, at, proof) the start of the attempt that followed the attempt started at whose refusal has this proof: the next queue
//                         start, or the wrapper start, unless that wrapper is the one of the refused attempt itself: one that started
//                         before the refusal was written (proof.written; without one, the start of the attempt) and that the refusal
//                         does not name as another process (proof.pid)
//   refusal(name, record, key, proof)  the event of a refused attempt (launchRefusalEvent) stamped by laterOf; it keeps its proof
//   unknownOf(name)       the first unread source of that seat, null when its boundary is known
//   sources()             every unread source of the pass
//   settle(owed, found)   the one way of an event into the list of a pass, see below
// An unknown is never "no later attempt": the events of its seat wait for the next pass.
function attemptBoundary() {
  const every = [], bySeat = new Map(), starts = new Map(), wrappers = new Map();
  const unknownOf = name => every[0] || (bySeat.get(name) || [])[0] || null;
  const nextOf = (name, at) => Math.min(Infinity, ...(starts.get(name) || []).filter(ms => ms > at));
  const laterOf = (name, at, { written, pid } = {}) => {
    const w = wrappers.get(name), since = Number.isFinite(written) ? written : at;
    return Math.min(nextOf(name, at), w && w.ms > at && (w.ms > since || Boolean(pid && w.pid && w.pid !== pid)) ? w.ms : Infinity);
  };
  const refusal = (name, record, key, proof = {}) => {
    const event = launchRefusalEvent(name, record, key, laterOf(name, Date.parse(record.startedAt), proof));
    return event && { ...event, proof };
  };
  return { starts, nextOf, laterOf, refusal, unknownOf,
    unread(source, seat = null) { if (seat === null) every.push(source); else bySeat.set(seat, [...(bySeat.get(seat) || []), source]); },
    start(name, ms) { starts.set(name, [...(starts.get(name) || []), ms]); },
    running(name, ms, pid) { wrappers.set(name, { ms, pid }); },
    sources: () => [...every, ...[...bySeat.values()].flat()],
    // owed: the events a run could not commit in an earlier pass; found: the events of this pass. An event that names no seat passes.
    // An event of a seat whose boundary is unknown is not told: one found in this pass is dropped (the next pass finds it again from
    // its sources), an owed one stays owed (waits: its source). An owed refusal is stamped again with the boundary of this pass (a found
    // one carries it already), so it names the attempt that followed it since it was found. -> the events in order, the waiting ones marked
    settle(owed, found) {
      const out = [];
      for (const [list, kept] of [[owed, true], [found, false]]) for (const e of list) {
        const { waits, ...event } = e;
        const why = typeof event.seat === 'string' ? unknownOf(event.seat) : null;
        if (why) { if (kept) out.push({ ...event, waits: why }); continue; }
        out.push((kept && event.record && refusal(event.seat, event.record, event.key, event.proof)) || event);
      }
      return out;
    } };
}

// The outcome of one ended shard: green | red | refused (with its reason).
function shardOutcome(done, shard) {
  if (!done || typeof done !== 'object') return null;
  if (done.exit === 0) return { kind: 'green' };
  if (done.exit === 1) return { kind: 'red' };
  const reason = done.exit === 2 ? (shard && shard.refused) || done.error || 'refused' : `${done.exit}`;
  return { kind: 'refused', reason: clean(reason, 120) };
}
// shard: [{ folder, id, host, done, shard }] (done null while it runs) -> [{ key, line }]
function shardEvents(entries) {
  const out = [];
  for (const e of entries) {
    const o = shardOutcome(e.done, e.shard);
    if (!o || o.kind === 'green') continue;
    out.push(e.done.exit === 'progress-stalled'
      ? { key: `shard:${e.folder}`, line: `SHARD-STALLED ${e.id} host=${clean(e.host, 64)}` }
      : o.kind === 'red'
      ? { key: `shard:${e.folder}`, line: `SHARD-RED ${e.id} host=${clean(e.host, 64)}` }
      : { key: `shard:${e.folder}`, line: `SHARD-REFUSED ${e.id} host=${clean(e.host, 64)} reason=${o.reason}` });
  }
  return out;
}
// run: the newest attempt of each shard of a run, by the time its job id names, then by its end as a time (an attempt that has not ended,
// or whose end the watcher marks undated, is the newer of two of the same time); one summary when the newest attempt of every shard has
// ended with a usable done.at and none is queued. An older attempt that never ended does not hold back a newer one that did; a newest
// attempt that ended undated keeps its run open, so an older attempt never decides the run in its place
const endAt = e => (e.done && !e.undated && Number.isFinite(Date.parse(e.done.at)) ? Date.parse(e.done.at) : Infinity);
const newerAttempt = (e, was) => {
  const at = SHARD_TAIL.exec(e.id)[1], wasAt = SHARD_TAIL.exec(was.id)[1];
  return at !== wasAt ? at > wasAt : endAt(e) > endAt(was);
};
function runEvents(entries, queuedIds = []) {
  const runs = new Map();
  const add = (id, e) => {
    const m = SHARD_TAIL.exec(id); if (!m) return;
    const r = runs.get(m[2]) || { count: Number(m[4]), tails: new Map(), open: false };
    if (Number(m[4]) !== r.count) r.mixed = true;
    if (!e) { r.open = true; runs.set(m[2], r); return; }
    const tail = m[3], was = r.tails.get(tail);
    if (!was || newerAttempt(e, was)) r.tails.set(tail, e);
    runs.set(m[2], r);
  };
  for (const e of entries) add(e.id, e);
  for (const id of queuedIds) add(id, null);
  const out = [];
  for (const [name, r] of runs) {
    if (r.open || r.mixed || r.tails.size !== r.count || [...r.tails.values()].some(e => endAt(e) === Infinity)) continue;
    const ends = [...r.tails.values()];
    const n = k => ends.filter(e => shardOutcome(e.done, e.shard).kind === k).length;
    out.push({ key: `run:${name}:${ends.map(e => e.folder).sort().join(',')}`, line: `RUN-END ${name} shards=${r.count} green=${n('green')} red=${n('red')} refused=${n('refused')}` });
  }
  return out;
}
// queue: [{ id, job }] and the hosts that beat -> [{ key, line }]
function queueEvents(queued, beatingHosts) {
  const out = [];
  for (const { id, job } of queued) {
    if (!job || typeof job !== 'object') continue;
    const allow = Array.isArray(job.allowHosts) ? job.allowHosts : [];
    const avoid = Array.isArray(job.avoidHosts) ? job.avoidHosts : [];
    if (job.host && !allow.some(h => same(h, job.host))) { out.push({ key: `unclaimable:${id}`, line: `UNCLAIMABLE ${id} host=${clean(job.host, 64)} is outside its allowHosts` }); continue; }
    const usable = (job.host ? [job.host] : allow).filter(h => !avoid.some(a => same(a, h)));
    if (!usable.some(h => beatingHosts.some(b => same(b, h)))) out.push({ key: `unclaimable:${id}`, line: `UNCLAIMABLE ${id} no host of ${job.host ? 'its pin' : 'its allowHosts'} beats on the farm` });
  }
  return out;
}
// The one reader of a farm beat (beatState of the farm lease module) stands only in a tree that holds the farm tools: it is loaded from the
// root of this repository when it is there, else null.
const HOME = path.resolve(__dirname, '../../../..');
const load = file => require(file);
function farmBeatState() {
  const file = path.join(HOME, 'tools/farm/farm-lease.cjs');
  try { return load(file).beatState; } catch (e) { if (e && e.code === 'MODULE_NOT_FOUND' && String(e.message).includes(file)) return null; throw e; }
}
// beats: [{ host, beat }], host the name of the beat file. -> the hosts not known to be silent (a beat no older than staleMs, or one that
// says nothing: a job is never called unclaimable on it), or null without the farm tools
function beatingHosts(beats, now, staleMs, beatState = farmBeatState()) {
  return beatState && beats.filter(b => beatState(b.beat, b.host, now, staleMs) !== 'silent').map(b => b.host);
}
// -> [{ key, line }] for every beat older than staleMs, and the external processes a fresh beat names; an unknown beat gives no line. Without
// the farm tools one line says so, once
function beatEvents(beats, now, staleMs, beatState = farmBeatState()) {
  const out = [];
  if (!beatState) return beats.length ? [{ key: 'farm-tools-missing', line: 'FARM-TOOLS-MISSING the farm tools are not installed here: no farm beat is judged' }] : out;
  for (const { host, beat } of beats) {
    const state = beatState(beat, host, now, staleMs);
    if (state === 'silent') out.push({ key: `stale:${host}@${beat.at}`, line: `STALE-BEAT ${clean(host, 64)} last=${clean(beat.at, 30)} age=${Math.round((now - Date.parse(beat.at)) / 60000)}min` });
    if (state !== 'fresh') continue;
    const sample = beat.resourceSample;
    if (!sample || !Array.isArray(sample.external)) continue;
    for (const p of sample.external) {
      if (!Number.isSafeInteger(p?.pid) || p.pid <= 0 || !Number.isFinite(Date.parse(p.startedAt)) || !Number.isSafeInteger(p.ageSeconds) || p.ageSeconds < 0) continue;
      out.push({ key: `farm-resource:${host}:${p.pid}:${p.startedAt}`, line: `FARM-EXTERNAL-PROCESS host=${clean(host, 64)} pid=${p.pid} name=${clean(p.name, 64)} ageSeconds=${p.ageSeconds} gpu=${p.gpu === true} ramBytes=${Number.isSafeInteger(p.ramBytes) ? p.ramBytes : 'unknown'}` });
    }
  }
  return out;
}

// The lock of one watcher: the holder is { pid, created } (created: the creation time of the process in epoch ms). A holder is live only
// when its pid runs AND that process was created at the time the lock names; a pid that runs with another creation time is a reused pid
// and the holder is gone. A creation time that cannot be read is never guessed: the holder stays live (one watcher too few beats two).
// -> 'free' (no holder) | 'live' | 'stale' (gone, the lock may be moved aside)
function lockVerdict(holder, { alive, created }) {
  if (!holder) return 'free';
  if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0 || !Number.isSafeInteger(holder.created)) return 'stale';
  if (!alive(holder.pid)) return 'stale';
  const now = created(holder.pid);
  if (now === null || now === undefined) return 'live';
  return now === holder.created ? 'live' : 'stale';
}

// A read that may meet a transient lock of the folder (EBUSY, EPERM): retried three times, 200 ms apart; then the error goes to the caller.
function readRetry(fn, { tries = 4, waitMs = 200, sleep }) {
  for (let i = 1; ; i++) {
    try { return fn(); }
    catch (e) {
      if (!e || !['EBUSY', 'EPERM'].includes(e.code) || i >= tries) throw e;
      sleep(waitMs);
    }
  }
}

// The one read path of the watcher and of the operator loop: a read has exactly one of three outcomes.
//   { value }         the read returned (and its value has the shape asked, when a shape is given)
//   { absent: true }  the thing provably is not there: ENOENT, ENOTDIR
//   { unknown: CODE } any other failure, with its code: busy or denied after readRetry, EACCES, EIO, EMFILE, a text that does not parse
//                     (PARSE), a value of another shape (SHAPE)
// No caller turns unknown into a value, a zero, an empty list or absent: a count it would give prints unknown, and a decision that needs
// it is not taken in that pass.
const ABSENT_CODES = new Set(['ENOENT', 'ENOTDIR']);
const codeOf = e => (e instanceof SyntaxError ? 'PARSE' : String((e && e.code) || 'ERROR').replace(/[^A-Z0-9_]/g, '').slice(0, 32) || 'ERROR');
function readOutcome(fn, { sleep, shape } = {}) {
  let value;
  try { value = readRetry(fn, { sleep }); } catch (e) { return e && ABSENT_CODES.has(e.code) ? { absent: true } : { unknown: codeOf(e) }; }
  return shape && !shape(value) ? { unknown: 'SHAPE' } : { value };
}
// The liveness of a process by its pid: 'live' | 'gone' | 'unknown'. probe(pid) is a signal 0 (process.kill) or a stand-in that returns
// true or false. A probe that returns true, or throws EPERM (a process of another user), is live; ESRCH or false is gone; no pid named
// (undefined or null) is gone (nothing is named); a pid that is not a positive whole number, any other error or any other answer is unknown.
function liveState(pid, probe) {
  if (pid === undefined || pid === null) return 'gone';
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  let v;
  try { v = probe(pid); } catch (e) { return e && e.code === 'EPERM' ? 'live' : e && e.code === 'ESRCH' ? 'gone' : 'unknown'; }
  return v === true || v === 'live' ? 'live' : v === false || v === 'gone' ? 'gone' : 'unknown';
}

// The identity of a write target: the watcher and the operator loop write only into a regular
// file of the folder that holds it, so a write never reaches bytes that are also a file elsewhere. st: the lstat of the target, null when it
// is not there (a write creates a new file); real, home: the real paths of the target and of its folder, read for a regular file only.
// -> null (not there, or a regular file of its folder with one link) | the refusal: SYMLINK (a symbolic link or a junction), NOT_FILE (a
// folder or any other kind), HARD_LINK (more than one link: the same bytes are a file under another name, maybe outside the folder),
// OUTSIDE (the real path of the target is not a name in the real folder)
function targetRefusal(st, real, home) {
  if (!st) return null;
  if (st.isSymbolicLink()) return 'SYMLINK';
  if (!st.isFile()) return 'NOT_FILE';
  if (Number(st.nlink) !== 1) return 'HARD_LINK';
  const rel = typeof real === 'string' && typeof home === 'string' ? path.relative(home, real) : '';
  return rel && rel === path.basename(rel) && !rel.startsWith('..') && !path.isAbsolute(rel) ? null : 'OUTSIDE';
}

module.exports = { refusalRule, seatOf, terminalRefusal, SHARD_TAIL, seatEvents, launchRefusalEvent, queueAttemptOf, toldAttempts, refusalSeatOf, queueState, rowStart, queueSources, attemptBoundary, shardOutcome, shardEvents, runEvents, queueEvents, farmBeatState, beatingHosts, beatEvents, lockVerdict, readRetry,
  ABSENT_CODES, codeOf, readOutcome, liveState, targetRefusal };
