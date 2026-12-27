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

// seat: [{ name, terminal }] -> [{ key, line }]
function seatEvents(seats) {
  const out = [];
  for (const { name, terminal: t } of seats) {
    if (!t || typeof t !== 'object' || typeof t.startedAt !== 'string' || !t.startedAt) continue;
    const event = launchRefusalEvent(name, t, `seat:${name}@${t.startedAt}`);
    if (event) { out.push(event); continue; }
    const cls = t.failureClass || '-';
    out.push({ key: `seat:${name}@${t.startedAt}`, line: `SEAT-END ${clean(name, 64)} status=${clean(t.status || 'UNKNOWN', 20)} class=${clean(cls, 40)} exit=${t.exitCode === undefined || t.exitCode === null ? 'none' : clean(t.exitCode, 12)} marker=${clean(t.completionMarker || t.marker || '-', 64)} started=${clean(t.startedAt, 30)}${t.readerReplacement ? ` READER-REPLACEMENT ordinal=1 state=${clean(t.readerReplacement.state, 24)} reason=READER_SILENT${t.readerReplacement.refusal ? ` refusal=${clean(t.readerReplacement.refusal, 120)}` : ''}` : ''}` });
    if (t.readerReplacement) out.push({ key: `reader-replacement:${name}@${t.startedAt}:${clean(t.readerReplacement.state, 24)}`,
      line: `READER-REPLACEMENT ${clean(name, 64)} ordinal=1 state=${clean(t.readerReplacement.state, 24)} reason=READER_SILENT${t.readerReplacement.refusal ? ` refusal=${clean(t.readerReplacement.refusal, 120)}` : ''}` });
  }
  return out;
}

function launchRefusalEvent(name, record, key) {
  if (launchNameProblem(name) || record.name !== name || !['FAILED', 'REFUSED'].includes(record.status)) return null;
  const refusal = terminalRefusal(record);
  if (!refusal) return null;
  const r = record.launchRefusal || refusal;
  const detail = refusalDetails(r.class || r.code, Array.isArray(r.classes) ? r.classes.join(' ') : r.line || '');
  return { key, terminal: { name, status: 'REFUSED', startedAt: record.startedAt, failureClass: detail.class, refusal: detail },
    line: `LAUNCH-REFUSED ${name} class=${detail.class} retryable=${detail.retryable} fix=${detail.fix}` };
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
// The hosts that beat: a beat no older than staleMs. A host whose beat file is stale is not a host that beats for the queue check.
function beatingHosts(beats, now, staleMs) {
  return beats.filter(b => { const t = Date.parse(b.at || ''); return Number.isFinite(t) && now - t >= 0 && now - t <= staleMs; }).map(b => b.host);
}
// beat: [{ host, at }] -> [{ key, line }] for every beat older than staleMs
function beatEvents(beats, now, staleMs) {
  const out = [];
  for (const b of beats) {
    const t = Date.parse(b.at || '');
    if (!Number.isFinite(t) || now < t) continue;
    if (now - t > staleMs) {
      out.push({ key: `stale:${b.host}@${b.at}`, line: `STALE-BEAT ${clean(b.host, 64)} last=${clean(b.at, 30)} age=${Math.round((now - t) / 60000)}min` });
      continue;
    }
    const sample = b.resourceSample;
    if (!sample || !Array.isArray(sample.external)) continue;
    for (const p of sample.external) {
      if (!Number.isSafeInteger(p?.pid) || p.pid <= 0 || !Number.isFinite(Date.parse(p.startedAt)) || !Number.isSafeInteger(p.ageSeconds) || p.ageSeconds < 0) continue;
      out.push({ key: `farm-resource:${b.host}:${p.pid}:${p.startedAt}`, line: `FARM-EXTERNAL-PROCESS host=${clean(b.host, 64)} pid=${p.pid} name=${clean(p.name, 64)} ageSeconds=${p.ageSeconds} gpu=${p.gpu === true} ramBytes=${Number.isSafeInteger(p.ramBytes) ? p.ramBytes : 'unknown'}` });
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

module.exports = { refusalRule, seatOf, terminalRefusal, SHARD_TAIL, seatEvents, launchRefusalEvent, shardOutcome, shardEvents, runEvents, queueEvents, beatingHosts, beatEvents, lockVerdict, readRetry,
  ABSENT_CODES, codeOf, readOutcome, liveState, targetRefusal };
