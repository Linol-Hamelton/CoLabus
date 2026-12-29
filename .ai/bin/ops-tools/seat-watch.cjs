'use strict';
// The seat watcher: one line per event of the seats and of the farm, each told once (the decisions are lib/seat-watch.cjs).
//   node .ai/bin/ops-tools/seat-watch.cjs scan|run [--runtime DIR] [--farm DIR] [--state DIR] [--interval SEC]
// scan is one pass, run repeats it every --interval seconds (watch.intervalSec of ops-tools.config.json, 60 by default). Read are the
// terminal records of the runtime (seats ended inside the window), the results, queue and beat folders of the farm (ended results by
// done.json.at inside the window; unfinished results and ended ones without a usable done.json.at keep their runs open). Events: SEAT-END,
// SHARD-RED, SHARD-REFUSED, RUN-END, UNCLAIMABLE, STALE-BEAT, READER-SILENT (the reader mark of the wrapper) and IDLE (lib/seat-events.cjs:
// a live wrapper seat by its runtime files; a direct seat by its session transcript, only when watch.directLauncherPattern names its launcher).
// run adds HEARTBEAT (watch.heartbeatMinutes), CAPACITY (watch.capacity: client -> the count below which a seat is free; none by default) and
// the tail of watch.tail (folders under the work root whose new lines of the pattern are relayed; a file that appears later is read from 0).
// One watcher at a time: the lock file seat-watch.lock of the state folder is created exclusively and names its holder by pid AND process
// creation time (lib/loop-snapshot.cjs collect, read only when the lock is disputed and once for this process); a live holder makes a
// second watcher print WATCHER-ALREADY-RUNNING and exit 0 without a write; a holder whose pid is gone or now belongs to another process
// is moved aside (seat-watch.lock.stale-TIME, never removed), the moved bytes read back against the bytes judged, and named; a lock whose
// bytes are no holder and that is younger than ten seconds is a watcher between its create and its write, so it counts as live. A lock
// that cannot be read (busy, denied, any read error), whose age cannot be read, or whose holder's liveness is unknown is never taken:
// WATCHER-LOCK-REFUSED names why (the lock has one holder).
// Every read goes through the one read path (lib/seat-watch.cjs readOutcome): value, absent (ENOENT, ENOTDIR) or unknown with its code.
// Busy and denied are retried three times, 200 ms apart; an unknown is named (WATCH-READ-FAILED WHAT CODE) and never becomes a value, a
// zero, an empty list or absent: no RUN-END when the results or the queue are unknown, no UNCLAIMABLE when a beat is unknown, no event
// when the handled list is unknown, no event of a seat while a source of its attempt boundary is unknown (lib/seat-watch.cjs attemptBoundary:
// the runtime listing, the queue folder, the queue state, a terminal, a running record, a launch refusal record, a launch or worker
// output; its line names the file (the line of the runtime listing and of a running record that cannot be read names the read alone), and WATCH-SOURCE-UNREADABLE names a source a run could not read for watch.staleBeatMinutes), and the word unknown for each count that depends on an
// unknown read (the runtime, a running record, a terminal, a liveness, the process table, the seat caps, a seat client, the farm queue),
// named in HEARTBEAT by unknown=READ:CODE.
// The handled events are a file only appended to (seat-watch-events.jsonl of the state folder). The record boundary comes before any
// append: a list that does not end with a newline has a torn tail (an append cut short), which is cut back to the last complete record by
// a guarded atomic rewrite (repairTail: the cut bytes kept beside it, WATCH-HANDLED-REPAIRED) or the pass tells no event
// (WATCH-HANDLED-REFUSED torn-tail REASON). One durable commit point per event (commitRecord): it is printed only after its record is
// appended, flushed (the fsync returned) and read back whole. A failure before that point prints nothing and marks nothing:
// WATCH-HANDLED-REFUSED names the step and the key, the list is put back to its length before the append or, when it cannot be cut, the
// record is voided by a void record after it ({"void":KEY}: no later pass reads the key as handled); WATCH-HANDLED-KEPT names a record
// that could be neither put back nor voided. The pass tells no more, and the next pass tries the event once more (a run keeps the untold
// events, at most PENDING_MAX, the ones past it dropped by name: WATCH-PENDING-OVERFLOW; a scan finds a scanned event again). A run tells
// an event of its own whose record stayed in the list once that list is flushed and the record reads back. Past the commit point an event
// is never printed again, even when its print failed. The watcher writes nothing outside its state folder, stops nothing and sends
// nothing to the owner channel: a write that is not an exclusive create is made only into a target that is not there or is a regular file
// of the state folder with one link by its real identity, looked at right before the write (ownTarget; a hard link, a symbolic link or
// junction, another kind or a real path outside the folder is refused by name, WATCH-HANDLED-REFUSED identity CODE, and the event stays
// unhandled).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const W = require('./lib/seat-watch.cjs');
const E = require('./lib/seat-events.cjs');
const slots = require('../lib/seat-slots.cjs');

const LOCK = 'seat-watch.lock';
const EVENTS = 'seat-watch-events.jsonl';
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RELATIVE = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;
const TAIL_BYTES = 1 << 20;
const WRITE_GRACE_MS = 10000;
const PENDING_MAX = 64;
const UNREAD = Object.freeze({ unread: true });
const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const tick = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = ms => Atomics.wait(tick, 0, 0, ms);

function settings(o, cfg) {
  const w = cfg && cfg.config && cfg.config.watch && typeof cfg.config.watch === 'object' ? cfg.config.watch : {};
  const seg = (v, d) => (typeof v === 'string' && SEGMENT.test(v) ? v : d);
  const num = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);
  const interval = o.interval !== undefined ? Number(o.interval) : num(w.intervalSec, 60);
  if (!Number.isFinite(interval) || interval < 1) throw Error('--interval needs whole seconds of at least 1');
  const regex = (v, what) => { if (v === undefined || v === null) return null; try { new RegExp(v); return String(v); } catch { throw Error(`watch.${what} is not a pattern`); } };
  const capacity = w.capacity && typeof w.capacity === 'object' ? Object.entries(w.capacity).filter(([k, v]) => SEGMENT.test(k) && Number.isSafeInteger(v) && v > 0) : [];
  let tail = null;
  if (w.tail && typeof w.tail === 'object') {
    const dirs = Array.isArray(w.tail.dirs) ? w.tail.dirs : [];
    if (!dirs.length || dirs.some(d => typeof d !== 'string' || !RELATIVE.test(d))) throw Error('watch.tail.dirs needs folder names under the work root');
    tail = { dirs: dirs.map(d => path.join(cfg.workRoot, d)), names: new RegExp(regex(w.tail.names, 'tail.names') || '-launch\\.out$'),
      pattern: regex(w.tail.pattern, 'tail.pattern') || '_DONE exit|_BLOCKED|_NO_VERDICT|REFUSED', noise: regex(w.tail.noise, 'tail.noise'),
      suffix: typeof w.tail.suffix === 'string' ? w.tail.suffix : '-launch.out' };
  }
  return {
    runtime: path.resolve(o.runtime || cfg.runtimeDir), farm: path.resolve(o.farm || path.join(cfg.workRoot, seg(w.farmDir, 'farm'))),
    state: path.resolve(o.state || path.join(cfg.workRoot, seg(w.stateDir, 'seat-watch'))), intervalMs: interval * 1000,
    staleMs: num(w.staleBeatMinutes, 15) * 60000, windowMs: num(w.windowHours, 48) * 3600e3,
    events: { directMinutes: num(w.idleDirectMinutes, 25), wrapperMinutes: num(w.idleWrapperMinutes, 45), wrapperMaxMinutes: num(w.idleWrapperMaxMinutes, 360),
      repeatMinutes: num(w.idleRepeatMinutes, 30), recordMaxHours: num(w.recordMaxHours, 36), heartbeatMinutes: num(w.heartbeatMinutes, 25),
      checkMinutes: num(w.capacityCheckMinutes, 5) },
    heartbeatMs: num(w.heartbeatMinutes, 25) * 60000, directPattern: regex(w.directLauncherPattern, 'directLauncherPattern'),
    directClient: seg(w.directClient, 'claude'), capacity, tail,
  };
}

// The creation time of a process in epoch ms, or null when it cannot be read (never a guess).
function createdOf(pid, deps) {
  try {
    if (deps.created) { const v = deps.created(pid); return Number.isSafeInteger(v) ? v : null; }
    const snap = require('./lib/loop-snapshot.cjs').collect({ pids: [pid], selfPid: process.pid });
    const row = snap && snap.processes.find(p => p.pid === pid);
    return row && Number.isSafeInteger(row.created) ? row.created : null;
  } catch { return null; }
}
// the liveness of a pid: 'live' | 'gone' | 'unknown' (lib/seat-watch.cjs liveState over deps.alive or a signal 0)
const aliveOf = deps => pid => W.liveState(pid, deps.alive || (p => process.kill(p, 0)));

// The lines of one lock in the words of its holder: the watcher's own by default; the seat queue names its runner and queue locks.
const WATCHER_WORDS = Object.freeze({
  refused: why => `WATCHER-LOCK-REFUSED ${why}: nothing is written`,
  left: why => `WATCHER-LOCK-LEFT ${why}`,
  writing: file => `WATCHER-ALREADY-RUNNING ${file}: its lock is being written; nothing is written`,
  live: (file, holder) => `WATCHER-ALREADY-RUNNING ${file}: another watcher holds it; nothing is written`,
  recovered: (holder, aside) => `WATCHER-LOCK-RECOVERED the holder pid=${holder.pid} created=${holder.created} is gone or its pid is reused; kept as ${aside}`,
  taken: 'another watcher took the lock meanwhile',
});
// -> release function | null (not taken: a live watcher holds the lock, or the lock is refused; the line is said here)
// s.lock names another lock file of the state folder; words the lines of its holder.
function takeLock(s, deps, say, words = WATCHER_WORDS) {
  const io = deps.fs || fs; const file = path.join(s.state, s.lock || LOCK);
  const sleep = deps.sleepSync || sleepSync, now = deps.now || Date.now;
  const pid = deps.pid || process.pid;
  const created = createdOf(pid, deps);
  // without a readable creation time the holder is named by its pid alone, and the next watcher judges it live while that pid runs
  const me = { pid, created, host: os.hostname(), at: new Date(now()).toISOString() };
  const refuse = why => { say(words.refused(why)); return null; };
  const read = fn => W.readOutcome(fn, { sleep });
  try { io.mkdirSync(s.state, { recursive: true }); } catch (e) { return refuse(`the state folder ${W.codeOf(e)}`); }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      io.writeFileSync(file, `${JSON.stringify(me)}\n`, { flag: 'wx' });
      // released only by its holder: a lock that cannot be read now is left and named, never removed on a guess; holder: the record written
      return Object.assign(() => {
        const r = read(() => JSON.parse(io.readFileSync(file, 'utf8')));
        if (r.unknown) { say(words.left(`the lock cannot be read (${r.unknown}); it is left`)); return; }
        const h = r.value;
        if (!isObject(h) || h.pid !== me.pid || h.created !== me.created || h.at !== me.at) return;
        try { io.unlinkSync(file); } catch (e) { if (!e || e.code !== 'ENOENT') say(words.left(`the lock cannot be removed (${W.codeOf(e)})`)); }
      }, { holder: me });
    } catch (e) { if (!e || e.code !== 'EEXIST') return refuse(`the lock cannot be created (${W.codeOf(e)})`); }
    const r = read(() => io.readFileSync(file));
    if (r.absent) continue;
    // a holder that cannot be read is unknown: it is never judged gone
    if (r.unknown) return refuse(`the lock cannot be read (${r.unknown}); its holder is unknown`);
    let holder = null; try { holder = JSON.parse(r.value.toString('utf8')); } catch { holder = null; }
    if (!isObject(holder)) {
      // bytes that are no holder: a watcher between its exclusive create and its write (younger than WRITE_GRACE_MS) is live; an older
      // one is a create whose write failed (that watcher refused and holds nothing)
      const t = read(() => io.statSync(file).mtimeMs);
      if (t.absent) continue;
      if (t.unknown) return refuse(`the age of the lock cannot be read (${t.unknown})`);
      if (now() - t.value < WRITE_GRACE_MS) { say(words.writing(file)); return null; }
      holder = { pid: 0 };
    }
    const live = aliveOf(deps);
    const state = (holder.created === null || holder.created === undefined) && Number.isSafeInteger(holder.pid) && holder.pid > 0 ? live(holder.pid) : null;
    // an unknown liveness is live: a holder is moved aside only when it is known to be gone
    const verdict = state !== null ? (state === 'gone' ? 'stale' : 'live')
      : W.lockVerdict(holder, { alive: p => live(p) !== 'gone', created: p => createdOf(p, deps) });
    if (verdict === 'live') { say(words.live(file, holder)); return null; }
    const aside = `${file}.stale-${now()}`;
    try { io.renameSync(file, aside); } catch (e) { if (e && W.ABSENT_CODES.has(e.code)) continue; return refuse(`the stale lock cannot be moved aside (${W.codeOf(e)})`); }
    // the bytes moved aside must be the bytes judged: a lock another watcher made in between is put back, never kept aside (H4)
    const moved = read(() => io.readFileSync(aside));
    if (moved.unknown || !moved.value || !moved.value.equals(r.value)) {
      let back = 'put back';
      try { io.renameSync(aside, file); } catch (e) { back = `not put back (${W.codeOf(e)})`; }
      return refuse(`the lock moved aside is not the lock judged (${moved.unknown || 'other bytes'}); ${back}`);
    }
    say(words.recovered(holder, path.basename(aside)));
  }
  return refuse(words.taken);
}

// The command lines of the node processes of this host, or null when they cannot be read: the process reader of heavy-gate.cjs
// (systemProbes().processes(), its inventoried Windows query, ps elsewhere); this file starts no query of its own. Read only when
// watch.directLauncherPattern is set.
function commandLinesOf(deps) {
  if (deps.commandLines) return deps.commandLines();
  const rows = require('./heavy-gate.cjs').systemProbes().processes();
  // the table holds at least this node process: an empty one is no table (unknown), never no seat
  return rows && rows.length ? rows.map(r => String((r && r.cmd) || '')).filter(Boolean) : null;
}

// The seat events of one pass (lib/seat-events.cjs). mem is the memory of a run (null for scan): CAPACITY and HEARTBEAT need it.
// ctx.get is the one read path of the pass (value, absent, unknown; an unknown is named). Unknown is never zero: names null (the runtime
// folder is unknown), a running record that is unknown (ctx.record gives UNREAD; a value that is no record is SHAPE), a terminal of a
// running seat that is unknown, a wrapper pid whose liveness is unknown, a record without a readable start, seat caps that cannot be read
// while capacity is set, or a live seat without a client make every count unknown (no CAPACITY, the word unknown in HEARTBEAT); a runtime
// file or transcript whose time is unknown makes its seat's silence unknown (no IDLE). queued is null when the farm queue is unknown
// (HEARTBEAT says queued=unknown); a HEARTBEAT with an unknown count names why (unknown=READ:CODE).
function seatEvents(s, deps, ctx, mem) {
  const { io, now, names, read, queued } = ctx;
  const get = ctx.get || ((what, fn, shape) => W.readOutcome(fn, { sleep: deps.sleepSync || sleepSync, shape }));
  const record = ctx.record || ((what, file) => { const o = get(what, () => JSON.parse(io.readFileSync(file, 'utf8')), isObject); return o.unknown ? UNREAD : o.value || null; });
  const terminal = ctx.terminal || (name => get('terminal', () => JSON.parse(io.readFileSync(path.join(s.runtime, `${name}.terminal.json`), 'utf8')), isObject));
  let patterns = deps.seatCaps, capsKnown = true;
  if (!patterns) {
    try { patterns = require('./lib/config.cjs').loadSeatCaps().clients; }
    catch (e) { patterns = []; capsKnown = false; if (s.capacity.length) read('seat caps', () => { throw e; }, null); }
  }
  const records = (names || []).filter(n => n.endsWith('.running.json')).map(n => {
    const name = n.slice(0, -'.running.json'.length), running = record('running record', path.join(s.runtime, n));
    let timesKnown = true;
    const files = names.filter(x => x !== n && (x.startsWith(`${name}.`) || x.startsWith(`${name}-`) || x === `heartbeat-${name}.txt`))
      .map(x => { const t = get('runtime file time', () => io.statSync(path.join(s.runtime, x)).mtimeMs); if (t.unknown) timesKnown = false; return 'value' in t ? t.value : NaN; });
    let client = null;
    // the client as the client registry names it; a registry that cannot be read is an unknown client (?), never the raw recorded name
    if (running && running !== UNREAD) { try { client = slots.canonicalClient(slots.recordedClient(running, name, patterns), patterns); } catch { client = '?'; } }
    const t = running && running !== UNREAD ? terminal(name) : { absent: true };
    return { name, running: running === UNREAD ? null : running, unread: running === UNREAD, terminal: t.value || null, terminalUnknown: Boolean(t.unknown),
      // a seat whose client is unknown has an unknown kind: no IDLE of it this pass (its silence is told once its kind is known)
      files: timesKnown && client !== '?' ? files : null, client };
  });
  const alive = aliveOf(deps);
  const wrapper = E.liveWrapperSeats(records, now, alive, s.events);
  const live = wrapper.filter(x => x.live);
  const unknownBy = why => wrapper.some(x => x.why === why);
  const reasons = { runtime: names === null, 'running record': records.some(r => r.unread) || unknownBy('start'), terminal: unknownBy('terminal'),
    liveness: unknownBy('liveness'), 'seat caps': !capsKnown && s.capacity.length > 0, 'seat client': live.some(x => x.client === '?') };
  const wrapperKnown = !reasons.runtime && !reasons['running record'] && !reasons.terminal && !reasons.liveness;
  const countsKnown = wrapperKnown && !reasons['seat caps'] && !reasons['seat client'];
  // direct: the direct seats, or null when the process table could not be read (an unknown count: no IDLE of a direct seat, no free seat
  // of its client, and HEARTBEAT says unknown)
  let direct = [];
  if (s.directPattern) {
    const lines = read('processes', () => { const l = commandLinesOf(deps); if (!l) throw Object.assign(Error('processes'), { code: 'UNREADABLE' }); return l; }, null);
    const home = deps.home || os.homedir();
    direct = lines === null ? null : E.directSeats(lines, s.directPattern).map(d => {
      // a seat without a known worktree, or whose transcript folder or one of its times is unknown, has an unknown silence: no IDLE
      if (d.worktree === null) return { ...d, newestMs: null };
      const dir = E.transcriptDir(home, d.worktree);
      const list = get('transcript', () => io.readdirSync(dir));
      if (list.unknown) return { ...d, newestMs: null };
      let newest = 0, timesKnown = true;
      for (const f of (list.value || []).filter(x => x.endsWith('.jsonl'))) {
        const t = get('transcript time', () => io.statSync(path.join(dir, f)).mtimeMs);
        if (t.unknown) timesKnown = false; else if ('value' in t) newest = Math.max(newest, t.value);
      }
      return { ...d, newestMs: timesKnown ? newest || null : null };
    });
  }
  const out = [...E.idleEvents({ direct: direct || [], wrapper }, now, s.events), ...E.readerSilentEvents(wrapper)];
  const m = mem || {};
  const count = client => {
    if (!countsKnown) return null;
    const n = live.filter(x => x.client === client).length;
    return client !== s.directClient ? n : direct === null ? null : n + direct.length;
  };
  const groups = s.capacity.map(([name, cap]) => ({ name, live: count(name), cap }));
  if (mem && groups.length) { const c = E.capacityEvent(groups, now, m.capacity || (m.capacity = {}), s.events); if (c) out.push(c); }
  if (mem && s.heartbeatMs) {
    const q = v => (v === null || v === undefined ? 'unknown' : v), w = wrapperKnown ? live.length : null;
    const why = Object.entries({ ...reasons, processes: direct === null, 'farm queue': queued === null }).filter(([, u]) => u)
      .map(([what]) => `${what.replace(/ /g, '-')}${ctx.failed && ctx.failed.has(what) ? `:${ctx.failed.get(what)}` : ''}`);
    const summary = `seats=${q(direct && w !== null ? w + direct.length : null)} wrapper=${q(w)} direct=${q(direct && direct.length)} queued=${q(queued && queued.length)}${groups.map(g => ` ${g.name}=${q(g.live)}/${g.cap}`).join('')}${why.length ? ` unknown=${why.join(',')}` : ''}`;
    const h = E.heartbeatEvent(now, m.beat || (m.beat = {}), s.events, summary);
    if (h) out.push(h);
  }
  return out;
}
// The new lines of the tail folders (a run only): printed at once, never written to the handled list (a relay, not events). A file is
// known by its full path and its identity; its offset moves past each line as it is printed, so a read that failed, a read that came
// back short, a line still being written and a print that failed are read again on the next look. A folder that does not exist yet is
// known and empty (its files are new); a folder read for the first time starts its files at their end. Only the listing decides that a
// file is gone: a file whose size cannot be read (busy, denied) keeps its offset and is looked at again; a busy or denied folder or file
// is retried three times, 200 ms apart, then WATCH-READ-FAILED names it. An open file whose identity cannot be read while the size had
// one is not read (IDENTITY): an unknown identity never proves the same file.
function tailPass(s, deps, say, mem) {
  if (!mem || !s.tail) return;
  const io = deps.fs || fs, sleep = deps.sleepSync || sleepSync;
  const offsets = mem.offsets || (mem.offsets = new Map()), seen = mem.tailDirs || (mem.tailDirs = new Set());
  const failed = (what, code) => say(`WATCH-READ-FAILED ${what} ${code}`);
  const read = fn => W.readOutcome(fn, { sleep });
  const files = [], present = new Set(), listed = new Set();
  for (const dir of s.tail.dirs) {
    const list = read(() => io.readdirSync(dir));
    if (list.unknown) { failed('tail', list.unknown); continue; }
    const first = !seen.has(dir);
    seen.add(dir); listed.add(dir);
    for (const n of (list.value || []).filter(x => s.tail.names.test(x))) {
      const file = path.join(dir, n);
      // bigint: the file identity of Windows is 64 bits and a number would round two files to one identity
      const st = read(() => io.statSync(file, { bigint: true }));
      if (st.absent) continue;
      present.add(file);
      if (st.unknown) { failed('tail file', st.unknown); if (first && !offsets.has(file)) offsets.set(file, { at: null, skip: false }); continue; }
      files.push({ key: file, file, name: n, size: Number(st.value.size), id: st.value.ino ? String(st.value.ino) : undefined, first });
    }
  }
  const byKey = new Map(files.map(f => [f.key, f]));
  for (const k of offsets.keys()) if (!present.has(k) && listed.has(path.dirname(k))) offsets.delete(k);
  for (const r of E.tailPlan(offsets, files, false, TAIL_BYTES)) {
    const f = byKey.get(r.key), t = offsets.get(r.key);
    const got = read(() => {
      const fd = io.openSync(f.file, 'r');
      try {
        // the open file must be the file whose size was taken: a file put in its place between the stat and the open (the producer moved
        // launch.out aside and made a new one) is not read at the old offset; the read is dropped and the next look reads it from 0 (R2)
        const open = io.fstatSync(fd, { bigint: true }).ino;
        if (f.id !== undefined && !open) throw Object.assign(Error('identity'), { code: 'IDENTITY' });
        if (f.id !== undefined && String(open) !== f.id) return null;
        const b = Buffer.alloc(r.to - r.from); return b.subarray(0, io.readSync(fd, b, 0, b.length, r.from));
      } finally { io.closeSync(fd); }
    });
    if (got.unknown || got.absent) { failed('tail file', got.unknown || 'ENOENT'); continue; }
    const buf = got.value;
    if (buf === null) continue;
    const take = E.tailTake(f.name, buf, s.tail, { maxBytes: TAIL_BYTES, cut: r.cut });
    take.lines.forEach((l, i) => { say(l); t.at = r.from + take.ends[i]; });
    t.at = r.from + take.used; t.skip = take.skip;
  }
}

const codeOf = W.codeOf;
// The written bytes reach the disk (a descriptor opened for writing: Windows flushes no read-only one).
function flush(io, file) {
  const fd = io.openSync(file, 'r+');
  try { io.fsyncSync(fd); } finally { io.closeSync(fd); }
}
// The target of a write, looked at right before it: not there, or a regular file of its folder with one link by its real
// identity (lib/seat-watch.cjs targetRefusal); anything else throws its refusal code, and a read of the identity that fails throws its own
// code: the write is not made.
function ownTarget(io, file, retry) {
  let st = null;
  try { st = retry(() => io.lstatSync(file)); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
  const real = st && st.isFile() ? [file, path.dirname(file)].map(p => retry(() => io.realpathSync(p))) : [];
  const why = W.targetRefusal(st, ...real);
  if (why) throw Object.assign(Error(`the write target ${path.basename(file)} is ${why}`), { code: why });
}
// A torn tail of the handled list (an append cut short: the list does not end with a newline) is cut back to the last complete record
// before anything is appended. The cut bytes are kept beside the list first (seat-watch-events.jsonl.torn-STAMP-OFFSET, never removed;
// one that is there already must hold the same bytes); the complete records are written to seat-watch-events.jsonl.repair, flushed, read
// back and renamed over the list only while the list still holds the bytes first read (text); the list is read back after the rename.
// A step that fails or reads back other bytes leaves the list as it was -> { complete, kept, bytes } | { refused: reason }
function repairTail(io, log, text, now, retry) {
  let step = 'identity';
  try {
    // the list is rewritten only while it is a file of the state folder of its own
    ownTarget(io, log, retry);
    step = 'read';
    const buf = retry(() => io.readFileSync(log));
    if (buf.toString('utf8') !== text) return { refused: 'changed' };
    const at = buf.lastIndexOf(0x0a) + 1, complete = buf.subarray(0, at), torn = buf.subarray(at);
    step = 'keep';
    const kept = `${log}.torn-${new Date(now).toISOString().replace(/[-:.]/g, '')}-${at}`;
    try { retry(() => io.writeFileSync(kept, torn, { flag: 'wx' })); } catch (e) { if (!e || e.code !== 'EEXIST') throw e; }
    if (!retry(() => io.readFileSync(kept)).equals(torn)) return { refused: 'kept-differs' };
    step = 'write';
    const tmp = `${log}.repair`;
    ownTarget(io, tmp, retry);
    retry(() => io.writeFileSync(tmp, complete));
    retry(() => flush(io, tmp));
    if (!retry(() => io.readFileSync(tmp)).equals(complete)) return { refused: 'written-differs' };
    step = 'guard';
    if (!retry(() => io.readFileSync(log)).equals(buf)) return { refused: 'changed' };
    step = 'rename';
    retry(() => io.renameSync(tmp, log));
    step = 'confirm';
    if (!retry(() => io.readFileSync(log)).equals(complete)) return { refused: 'renamed-differs' };
    return { complete: complete.toString('utf8'), size: complete.length, kept: path.basename(kept), bytes: torn.length };
  } catch (e) { return { refused: `${step} ${codeOf(e)}` }; }
}

// The keys the list holds as handled, in the order written: a record names its key, a void record ({"void":KEY}) takes back the record
// of KEY before it (a record that could not be put back after its commit point failed). A line that does not parse names nothing.
function handledKeys(text) {
  const keys = new Set();
  for (const l of String(text).split('\n')) {
    let r = null; try { r = JSON.parse(l); } catch { continue; }
    if (!isObject(r)) continue;
    if (typeof r.void === 'string') keys.delete(r.void); else if (typeof r.key === 'string' && r.key) keys.add(r.key);
  }
  return keys;
}
// The list put back after a record that did not reach its commit point: cut to size, its length in bytes before the
// append (the bytes past it are only that append: one watcher writes the list; a list not longer than size is never cut). When it cannot be
// cut, the record is voided: a void record after it, on a line of its own, flushed and read back. -> null (put back) | { voided: why the
// cut failed } | { kept: the reason the record stays }
function rollback(io, log, size, key, now, retry) {
  let step = 'read';
  try {
    let buf;
    try { buf = retry(() => io.readFileSync(log)); } catch (e) { if (e && e.code === 'ENOENT' && size === 0) return null; throw e; }
    // a list of size or shorter holds no byte of the record: nothing to put back
    if (buf.length <= size) return null;
    step = 'truncate';
    ownTarget(io, log, retry);
    retry(() => io.truncateSync(log, size));
    step = 'confirm';
    if (retry(() => io.readFileSync(log)).length !== size) throw Object.assign(Error('unconfirmed'), { code: 'UNCONFIRMED' });
    return null;
  } catch (e) {
    const cut = `${step} ${codeOf(e)}`;
    const v = `\n${JSON.stringify({ void: key, at: new Date(now).toISOString() })}\n`;
    try {
      ownTarget(io, log, retry);
      retry(() => io.appendFileSync(log, v));
      retry(() => flush(io, log));
      const back = retry(() => io.readFileSync(log));
      if (back.subarray(-Buffer.byteLength(v)).equals(Buffer.from(v)) && !handledKeys(back.toString('utf8')).has(key)) return { voided: cut };
      return { kept: `${cut}, void unconfirmed` };
    } catch (u) { return { kept: `${cut}, void ${codeOf(u)}` }; }
  }
}
// One event's commit point: its record appended (unless the list holds it: a record of this run that stayed), the list flushed (the
// fsync returned) and read back: its end is the whole record, or the record of the key is in it. -> { size } (committed: the new length)
// | { why, back } (not committed: nothing may be printed; back: what rollback did, null when the list was put back)
function commitRecord(io, log, e, rec, size, now, retry) {
  let step = 'append';
  try {
    if (rec) { step = 'identity'; ownTarget(io, log, retry); step = 'append'; io.appendFileSync(log, rec); }
    step = 'flush'; flush(io, log);
    step = 'confirm';
    const back = retry(() => io.readFileSync(log));
    if (rec ? back.subarray(-Buffer.byteLength(rec)).equals(Buffer.from(rec)) : handledKeys(back.toString('utf8')).has(e.key)) return { size: back.length };
    step = 'unconfirmed';
    throw Object.assign(Error('unconfirmed'), { code: '' });
  } catch (err) {
    const why = step === 'unconfirmed' ? 'unconfirmed' : `${step} ${codeOf(err)}`;
    return { why, back: rec ? rollback(io, log, size, e.key, now, retry) : null };
  }
}

// One pass: read, decide, commit each new event (commitRecord), then print it.
function pass(s, deps, say, mem = null) {
  const io = deps.fs || fs; const now = (deps.now || Date.now)();
  const sleep = deps.sleepSync || sleepSync;
  const retry = fn => W.readRetry(fn, { sleep });
  // the reads that are unknown in this pass -> their first code
  const failed = new Map();
  // the one read path (W.readOutcome): an unknown is named and kept in failed
  // step: what ends the wait, said for a source whose absence can last (lib/seat-watch.cjs queueSources)
  const named = (what, code, file, step) => { if (!failed.has(what)) failed.set(what, code); say(`WATCH-READ-FAILED ${what} ${code}${file ? ` file=${file}` : ''}${step ? `: the events of every seat are held back; next step: ${step}` : ''}`); };
  const get = (what, fn, shape, file) => {
    const o = W.readOutcome(fn, { sleep, shape });
    if (o.unknown) named(what, o.unknown, file);
    return o;
  };
  // a file of the runtime as a line names it
  const rel = file => path.relative(s.runtime, file).split(path.sep).join('/');
  const read = (what, fn, fallback) => { const o = get(what, fn); return 'value' in o ? o.value : fallback; };
  const json = (what, file, shape = isObject, show = false) => get(what, () => JSON.parse(io.readFileSync(file, 'utf8')), shape, show && rel(file));
  // each running record is read once in a pass: the attempt boundary of its seat and the liveness of that seat see one outcome
  const runnings = new Map();
  const running = file => { if (!runnings.has(file)) runnings.set(file, json('running record', file)); return runnings.get(file); };
  // a record that is there and cannot be read or parsed now (busy, denied, half written, no record) is UNREAD, never absent
  const record = (what, file) => { const o = what === 'running record' ? running(file) : json(what, file); return o.unknown ? UNREAD : o.value || null; };
  // each terminal is read once in a pass: its SEAT-END and the liveness of its seat see one outcome
  const terminals = new Map();
  const terminal = name => { if (!terminals.has(name)) terminals.set(name, json('terminal', path.join(s.runtime, `${name}.terminal.json`), isObject, true)); return terminals.get(name); };
  const log = path.join(s.state, EVENTS);
  // the handled list is read, never looked up first: absent (ENOENT) is an empty list; unknown tells no event (R3)
  const listed = get('events', () => io.readFileSync(log));
  // without the handled list every event would be told again: the pass tells no event (the tail still runs)
  if (listed.unknown) { tailPass(s, deps, say, mem); return 0; }
  const logBuf = listed.value || Buffer.alloc(0);
  // size: the length of the list in bytes, the length a failed append is put back to
  let logText = logBuf.toString('utf8'), size = logBuf.length;
  // the record boundary comes before any append: a torn tail is repaired or the pass tells no event, so a new record is
  // never appended to a torn line
  if (logText && !logText.endsWith('\n')) {
    const r = repairTail(io, log, logText, now, retry);
    if (r.refused) { say(`WATCH-HANDLED-REFUSED torn-tail ${r.refused}`); tailPass(s, deps, say, mem); return 0; }
    say(`WATCH-HANDLED-REPAIRED torn-tail bytes=${r.bytes} kept=${r.kept}`);
    logText = r.complete; size = r.size;
  }
  const handled = handledKeys(logText);
  const events = [];
  // The one rule of attribution (lib/seat-watch.cjs attemptBoundary): an event of a seat is told only while every source the attempt
  // boundary of that seat is computed from was read and parsed in this pass. B keeps each source that was not; B.settle, below, is the
  // one way of an event into the list of this pass.
  const B = W.attemptBoundary();
  // The outcome of one read of a source of the seats, kept for its seat (null: a source of every seat) when it is no value. A file a
  // listing of this pass named that is gone at its read is being moved (a launcher keeps the files of the earlier attempt aside):
  // unknown by ENOENT and named, never a file that is not there.
  const source = (what, file, seat, o) => {
    if (o.absent) named(what, 'ENOENT', rel(file));
    if (!('value' in o)) B.unread({ what, file: rel(file), code: o.unknown || 'ENOENT' }, seat);
    return o;
  };
  const rt = get('runtime', () => io.readdirSync(s.runtime));
  const names = rt.unknown ? null : rt.value || [];
  if (rt.unknown) B.unread({ what: 'runtime', file: path.basename(s.runtime), code: rt.unknown });
  const seats = (names || []).filter(n => n.endsWith('.terminal.json')).map(n => {
    const name = n.slice(0, -'.terminal.json'.length), file = path.join(s.runtime, n);
    // a terminal whose time or record is unknown is not decided in this pass (named), and its seat waits with it
    const at = source('terminal time', file, name, get('terminal time', () => io.statSync(file).mtimeMs, undefined, rel(file)));
    if (!('value' in at) || now - at.value > s.windowMs) return null;
    const t = source('terminal', file, name, terminal(name));
    return t.value ? { name, terminal: t.value } : null;
  }).filter(Boolean);
  const queueRuntime = path.join(s.runtime, 'seat-queue'), queueStateFile = path.join(queueRuntime, 'state.json');
  // the queue folder and the queue state are sources of every seat; W.queueSources says which absence is an empty queue
  const queueRead = W.queueSources({ list: get('seat queue output', () => io.readdirSync(queueRuntime), undefined, rel(queueRuntime)),
    state: json('seat queue state', queueStateFile, W.queueState, true), since: now - s.windowMs, folder: rel(queueRuntime), file: rel(queueStateFile) });
  for (const u of queueRead.unread) { if (u.code === 'ENOENT') named(u.what, u.code, u.file, u.step); B.unread(u); }
  const queueOutputs = queueRead.names, queueRows = queueRead.rows;
  // Every proof belongs to one attempt: from the start of that attempt up to the start of the next one of the same seat. A told event is a
  // proof too: the terminal and the launch output of a refused attempt move away when the seat is started again, its worker output stays.
  const workerOutputs = queueOutputs.filter(n => n.endsWith('.worker.out')).map(n => {
    const stem = n.slice(0, -'.worker.out'.length);
    return { n, stem, attempt: Object.hasOwn(queueRows, stem) ? null : W.queueAttemptOf(stem) };
  });
  const { starts, nextOf } = B;
  for (const [name, row] of Object.entries(queueRows)) {
    const start = W.rowStart(row);
    // a row that holds or begins a start without a readable time: the boundary of its seat is unknown
    if (start === undefined) { named('seat queue state', 'ROW', rel(queueStateFile)); B.unread({ what: 'seat queue state', file: rel(queueStateFile), code: 'ROW' }, name); }
    else if (start !== null) B.start(name, start);
  }
  for (const { attempt } of workerOutputs) if (attempt) B.start(attempt.name, attempt.calledMs);
  // The running record of a seat names the start of its wrapper, whoever launched it: a start the queue rows do not hold when the seat
  // was started again by a launcher alone. A record without a readable start is unknown for its seat, never "no later start".
  for (const n of (names || []).filter(x => x.endsWith('.running.json'))) {
    const name = n.slice(0, -'.running.json'.length), file = path.join(s.runtime, n), r = source('running record', file, name, running(file)).value;
    const ms = r ? Date.parse(r.startedAt) : NaN;
    if (Number.isFinite(ms)) B.running(name, ms, r.wrapperPid);
    else if (r) { named('running record', 'START', rel(file)); B.unread({ what: 'running record', file: rel(file), code: 'START' }, name); }
  }
  const tellings = W.toldAttempts(logText, handled, (mem && mem.pending) || []);
  const toldIn = (name, from, until, since = -Infinity) => (tellings.get(name) || []).some(t => t.start >= from && t.start < until && t.at >= since);
  events.push(...W.seatEvents(seats, B.refusal));
  const { REFUSAL_SUFFIX, launchNameProblem, launchOutputRefusal } = require('../lib/launch-name.cjs');
  const refusalTimes = new Map();
  for (const n of names || []) {
    if (!n.endsWith(REFUSAL_SUFFIX)) continue;
    // the seat of a record is the one its file name names, so a record that cannot be read still makes its seat wait
    const file = path.join(s.runtime, n), owner = W.refusalSeatOf(n);
    const at = source('launch refusal time', file, owner, get('launch refusal time', () => io.statSync(file).mtimeMs, undefined, rel(file)));
    if (!('value' in at) || now - at.value > s.windowMs) continue;
    const r = source('launch refusal', file, owner, json('launch refusal', file, isObject, true)).value;
    if (!r) continue;
    refusalTimes.set(r.name, [...(refusalTimes.get(r.name) || []), at.value]);
    const started = Date.parse(r.startedAt), next = nextOf(r.name, started);
    if (seats.some(({ name, terminal }) => name === r.name && r.wrapperPid && terminal.wrapperPid === r.wrapperPid
      && Date.parse(terminal.startedAt) >= started) || r.wrapperPid && toldIn(r.name, started, next)) continue;
    const event = B.refusal(r.name, r, `launch-refusal:${n}`, { written: at.value, pid: r.wrapperPid });
    if (event) events.push(event);
  }
  // Pure launch gates leave only their output. The observer retains their terminal
  // event in its own journal, without creating any files for the refused seat.
  const outputs = (names || []).filter(n => n.endsWith('.launch.out')).map(n => [s.runtime, n, n.slice(0, -'.launch.out'.length), null]);
  // Resolve both legacy sources before comparing attempts, regardless of directory order.
  const attempts = [];
  for (const { n, stem, attempt } of workerOutputs) (attempt ? attempts : outputs).push([queueRuntime, n, stem, attempt]);
  const observed = new Map();
  for (const [dir, n, stem, attempt] of [...outputs, ...attempts]) {
    const name = attempt?.name ?? stem;
    if (launchNameProblem(name) || (attempt && (observed.get(name) || []).some(ms => ms >= attempt.calledMs && ms < nextOf(name, attempt.calledMs)))) continue;
    const file = path.join(dir, n);
    // Identity Stats are always bigint in the kernel (file-id-bigint guard); only type, link count, time and size are read here.
    const raw = source('launch output', file, name, get('launch output', () => io.lstatSync(file, { bigint: true }), undefined, rel(file))).value;
    const st = raw && { file: raw.isFile() && !raw.isSymbolicLink(), nlink: Number(raw.nlink), mtimeMs: Number(raw.mtimeMs), size: Number(raw.size) };
    if (!st?.file || st.nlink !== 1 || now - st.mtimeMs > s.windowMs || st.mtimeMs > now + 50 || st.size > 200000) continue;
    const calledMs = attempt?.calledMs ?? (dir === queueRuntime && queueRows[name]?.calledMs);
    const sameQueueAttempt = Boolean(attempt) || Number.isSafeInteger(calledMs) && calledMs <= st.mtimeMs;
    const observedSince = sameQueueAttempt ? calledMs : st.mtimeMs - 50;
    const next = nextOf(name, sameQueueAttempt ? calledMs : st.mtimeMs), inside = ms => ms >= observedSince && ms < next;
    if ((refusalTimes.get(name) || []).some(inside) || seats.some(s => s.name === name && inside(Date.parse(s.terminal.endedAt || '')))) continue;
    // An output without a start of its own is of the last attempt before its last write, and only an event told after that write names it.
    const wasTold = sameQueueAttempt ? toldIn(name, calledMs, next)
      : toldIn(name, Math.max(-Infinity, ...(starts.get(name) || []).filter(ms => ms <= st.mtimeMs)), st.mtimeMs + 50, st.mtimeMs - 50);
    const body = source('launch output', file, name, get('launch output', () => io.readFileSync(file, 'utf8'), undefined, rel(file))).value;
    const refusal = body && launchOutputRefusal(body, name);
    if (refusal) {
      const observedAt = sameQueueAttempt ? calledMs : st.mtimeMs;
      const source = sameQueueAttempt ? 'seat-queue' : 'launch-output';
      const event = B.refusal(name, { name, startedAt: new Date(observedAt).toISOString(), status: 'REFUSED', refusal }, `${source}:${name}:${observedAt}`, { written: st.mtimeMs });
      if (event) {
        if (!attempt) {
          const previous = observed.get(name);
          observed.set(name, [...(previous || []), st.mtimeMs]);
          if (previous && (!sameQueueAttempt || previous.some(ms => ms >= calledMs))) continue;
        }
        if (!wasTold) events.push(event);
      }
    }
  }
  for (const [name, row] of Object.entries(queueRows)) {
    const at = row?.calledMs;
    if (row?.name !== name || !Number.isSafeInteger(at) || at > now || now - at > s.windowMs || [...(observed.get(name) || []), ...(refusalTimes.get(name) || [])].some(ms => ms >= at)
      || toldIn(name, at, Infinity) || seats.some(s => s.name === name && Date.parse(s.terminal.startedAt || '') >= at)) continue;
    const code = row.status === 'START-FAILED' ? 'SPAWN_FAILED' : row.status === 'NO-ANSWER' ? 'VERIFY-TIMEOUT' : null;
    if (!code) continue;
    const event = B.refusal(name, { name, startedAt: new Date(at).toISOString(), status: 'REFUSED', refusal: { code } }, `seat-queue:${name}:${at}`);
    if (event) events.push(event);
  }
  const results = path.join(s.farm, 'results');
  const res = get('farm results', () => io.readdirSync(results));
  const entries = (res.value || []).map(folder => {
    const m = /^(\d{8}T\d{6}-shard-.+)\.([A-Za-z0-9_-]{1,64})$/.exec(folder);
    if (!m) return null;
    // an unknown done or shard record is an end not known yet: the shard is open this pass, never ended without its reason
    const doneRead = json('farm done', path.join(results, folder, 'done.json'));
    const done = doneRead.unknown ? null : doneRead.value || null;
    // Queue clocks name folders; only completion time dates an ended shard. Running shards keep their run open. An ended shard whose
    // completion time is missing, invalid or in the future is never dropped: its red or refused line is told, and it keeps its run open
    // (undated), since an older attempt of the same shard must not decide the run in its place.
    let undated = false;
    if (done) {
      const at = Date.parse(done.at || '');
      undated = !Number.isFinite(at) || now - at < 0;
      if (!undated && now - at > s.windowMs) return null;
    }
    const shard = done && done.exit === 2 ? json('farm shard', path.join(results, folder, 'shard.json')) : { absent: true };
    const open = Boolean(doneRead.unknown || shard.unknown);
    return { folder, id: m[1], host: m[2], done: open ? null : done, undated: !open && undated, shard: open ? null : shard.value || null };
  }).filter(Boolean);
  const qr = get('farm queue', () => io.readdirSync(path.join(s.farm, 'queue')));
  // queued: null when the queue is unknown (never an empty queue); a job record that is unknown is a queued job whose pins are unknown
  const queued = qr.unknown ? null : (qr.value || []).filter(n => /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(n))
    .map(n => ({ id: n.slice(0, -5), job: json('farm job', path.join(s.farm, 'queue', n)).value || null }));
  const br = get('farm beats', () => io.readdirSync(path.join(s.farm, 'beat')));
  let beatsKnown = !br.unknown;
  const beats = (br.value || []).filter(n => n.endsWith('.json'))
    .map(n => { const b = json('farm beat', path.join(s.farm, 'beat', n)); if (b.unknown) { beatsKnown = false; return null; } return b.value ? { host: n.slice(0, -5), beat: b.value } : null; })
    .filter(Boolean);
  // a pass whose results or queue are unknown tells no RUN-END: a run that still has a queued shard is never ended
  const runEnds = res.unknown || queued === null ? [] : W.runEvents(entries, queued.map(q => q.id));
  // a pass that could not read every beat or the queue, or that has no farm tools to judge a beat, tells no UNCLAIMABLE: a host whose beat is
  // unknown is not a host that does not beat
  const beating = beatsKnown ? W.beatingHosts(beats, now, s.staleMs) : null;
  const unclaimable = beating && queued !== null ? W.queueEvents(queued, beating) : [];
  events.push(...W.shardEvents(entries), ...runEnds, ...unclaimable, ...W.beatEvents(beats, now, s.staleMs));
  events.push(...seatEvents(s, deps, { io, now, names, get, read, record, terminal, failed, queued }, mem));
  // a run keeps the events a refused pass did not tell (HEARTBEAT and CAPACITY are decided once per interval). retried: the keys of those
  // events; one whose key is in the list is a record of this run that could not be put back, flushed and read back before it prints
  const retried = new Set(mem && mem.pending ? mem.pending.map(x => x.key) : []);
  // the one way of an event into the list (B.settle): the events of a seat whose boundary is unknown are not in it, an owed one waits
  const queue = B.settle(mem ? mem.pending || [] : [], events);
  // A source of the seats that stays unread for as many passes in a row as a farm beat may stay silent (watch.staleBeatMinutes at the
  // interval of the run) is named once for the operator; a source that reads again is counted from zero.
  if (mem) {
    const before = mem.unread || new Map(), limit = Math.max(1, Math.ceil(s.staleMs / s.intervalMs));
    mem.unread = new Map();
    for (const u of B.sources()) {
      if (mem.unread.has(u.file)) continue;
      const n = (before.get(u.file) || 0) + 1;
      mem.unread.set(u.file, n);
      if (n === limit) say(`WATCH-SOURCE-UNREADABLE ${u.what} ${u.code} file=${u.file} passes=${n}: the events of the seats that need it are held back; next step: ${u.step || 'look at the file and at what holds it'}; they are told once it reads again`);
    }
  }
  let told = 0;
  try {
    for (const e of queue) {
      if (e.waits) continue;
      const own = retried.has(e.key);
      if (handled.has(e.key) && !own) continue;
      const rec = handled.has(e.key) ? null : `${JSON.stringify({ key: e.key, at: new Date(now).toISOString(), line: e.line, ...(e.terminal ? { terminal: e.terminal } : {}) })}\n`;
      const c = commitRecord(io, log, e, rec, size, now, retry);
      if (c.why) {
        say(`WATCH-HANDLED-REFUSED ${c.why} key=${e.key}`);
        // a record that could not be cut is voided (named, told again by the next pass) or, when that failed too, kept (named)
        if (c.back && c.back.voided) say(`WATCH-HANDLED-VOIDED ${c.back.voided} key=${e.key}`);
        if (c.back && c.back.kept) { say(`WATCH-HANDLED-KEPT ${c.back.kept} key=${e.key}`); handled.add(e.key); retried.add(e.key); }
        break;
      }
      size = c.size;
      handled.add(e.key);
      retried.delete(e.key);
      say(e.line);
      told++;
    }
  } finally {
    // untold: not in the list, or a record of this run not yet confirmed; one per key, the newest PENDING_MAX, the rest dropped by name
    if (mem) {
      const keys = new Set();
      const rest = queue.filter(x => (!handled.has(x.key) || retried.has(x.key)) && !keys.has(x.key) && keys.add(x.key));
      mem.pending = rest.slice(-PENDING_MAX);
      if (rest.length > PENDING_MAX) say(`WATCH-PENDING-OVERFLOW bound=${PENDING_MAX} dropped=${rest.length - PENDING_MAX} first=${rest[0].key} last=${rest[rest.length - PENDING_MAX - 1].key}`);
    }
  }
  tailPass(s, deps, say, mem);
  return told;
}

async function main(argv, deps = {}) {
  const say = deps.say || (line => process.stdout.write(`${line}\n`));
  const cmd = argv[0];
  const o = {};
  for (let i = 1; i < argv.length; i++) {
    const k = { '--runtime': 'runtime', '--farm': 'farm', '--state': 'state', '--interval': 'interval' }[argv[i]];
    if (!k || argv[i + 1] === undefined) { say(`usage: seat-watch.cjs scan|run [--runtime DIR] [--farm DIR] [--state DIR] [--interval SEC]`); return 2; }
    o[k] = argv[++i];
  }
  if (!['scan', 'run'].includes(cmd)) { say('usage: seat-watch.cjs scan|run [--runtime DIR] [--farm DIR] [--state DIR] [--interval SEC]'); return 2; }
  let s;
  try { s = settings(o, deps.cfg || require('./lib/config.cjs').load({ root: process.cwd() })); }
  catch (e) { say(`SEAT-WATCH REFUSED: ${e.message}`); return 2; }
  // not taken: takeLock said why (a live watcher, or a lock it refuses to judge); nothing is written
  const release = takeLock(s, deps, say);
  if (!release) return 0;
  try {
    if (cmd === 'scan') { pass(s, deps, say); return 0; }
    const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    const mem = {};
    for (let n = 0; deps.maxPasses === undefined || n < deps.maxPasses; n++) {
      if (n) await sleep(s.intervalMs);
      try { pass(s, deps, say, mem); } catch (e) { say(`WATCH-PASS-FAILED ${String((e && e.code) || (e && e.message) || e).slice(0, 120)}`); }
    }
    return 0;
  } finally { release(); }
}

module.exports = { LOCK, EVENTS, UNREAD, PENDING_MAX, WATCHER_WORDS, settings, takeLock, createdOf, pass, seatEvents, tailPass, handledKeys, ownTarget, commitRecord, rollback, main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
