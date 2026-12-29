'use strict';
// The seat events of the seat watcher, beside its pure library seat-watch.cjs in this folder
// (PROTO-DEC-0337 item 2): the events of the operator's ops-events stream moved into the kernel stream. Pure: records in, keyed events out;
// nothing here reads, writes, waits or lists a process. The watcher prints an event only when its key is not in its handled list.
//   IDLE      a live seat that wrote nothing for a while: a direct seat (started by a launcher outside the wrapper) by the newest write of its
//             session transcript, a wrapper seat by the newest of its runtime files. A seat can get a tool result and
//             never take another turn for hours. Keyed by the seat, its last write and the repeat interval: told once when the silence
//             passes its limit and once more per repeat interval; a new write is a new silence.
//   CAPACITY  free seats seen on two checks in a row (checks at least checkMinutes apart), told at most once per repeat interval
//   HEARTBEAT the first look and then once per interval with the counts, so silence is never health
//   tail      the new lines of the launch outputs and logs of the operator folders: a file present at the first look starts at its end, a
//             file that appears later is read from its first byte (a seat launched after the stream began is never missed); a file is
//             known by its full path and its file identity, and its offset moves only past the lines that were relayed. A line is whole
//             only when its line feed has been read: a pause of the writer, a short read or a held size never makes a prefix a line
const path = require('node:path');

const MIN = 60e3;
const iso = ms => new Date(ms).toISOString();
const clean = (v, n = 160) => String(v === undefined || v === null ? '' : v).replace(/[^\x20-\x7e]+/g, ' ').trim().slice(0, n);
// a relayed line keeps its text in any script; only the control characters (C0, DEL, C1) and the line and direction marks are blanked
const relay = (v, n) => Array.from(String(v === undefined || v === null ? '' : v).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ')
  .replace(/ {2,}/g, ' ').trim()).slice(0, n).join('');

// records: [{ name, running, terminal, terminalUnknown, files: [mtimeMs] | null, client }] -> [{ name, client, role, newestMs, live, why }] of the
// wrapper seats that are live (live true) or whose liveness is unknown (live null and newestMs null: no IDLE, and every count is unknown):
// a wrapper pid whose liveness is unknown, a terminal of the seat that could not be read, a record without a readable start (its age is
// unknown). alive(pid) -> 'live' | 'gone' | 'unknown' (true and false are live and gone).
function liveWrapperSeats(records, nowMs, alive, o) {
  const out = [];
  for (const { name, running: r, terminal: t, terminalUnknown, files, client } of records) {
    if (!r || typeof r !== 'object' || r.ended || (t && t.wrapperPid === r.wrapperPid && t.startedAt === r.startedAt)) continue;
    const a = alive(r.wrapperPid), state = a === true ? 'live' : a === false ? 'gone' : a;
    if (state === 'gone') continue;
    const started = Date.parse(r.startedAt);
    // an old record whose pid now names another process is not live
    if (Number.isFinite(started) && nowMs - started > o.recordMaxHours * 3600e3) continue;
    // why: the read that makes the liveness unknown (the wrapper pid, the terminal of the seat, the start of the record)
    const why = state !== 'live' ? 'liveness' : terminalUnknown ? 'terminal' : !Number.isFinite(started) ? 'start' : null;
    const newest = Math.max(0, ...(files || []).filter(Number.isFinite));
    out.push({ name: name || r.name, client: clean(client || r.client || '?', 24), role: clean(r.launchRole || (r.certifier ? 'certifier' : '?'), 24),
      newestMs: why ? null : newest || null, live: why ? null : true, ...(why ? { why } : {}), ...(silentMark(r) ? { silent: silentMark(r) } : {}), ...(r.readerReplacement ? { replacement: r.readerReplacement } : {}) });
  }
  return out;
}
// the arguments of one command line by its real quoting, the Windows rules (CommandLineToArgvW): blanks outside quotes split, a double
// quote opens or closes a quoted part ("" inside one is a quote), 2n backslashes before a quote are n backslashes and the quote opens or
// closes, 2n+1 are n and a literal quote, other backslashes are themselves. A ps line of another system has no quotes and splits at blanks.
function argvOf(line) {
  const out = [], s = String(line);
  let cur = '', has = false, q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      let n = 0;
      while (s[i] === '\\') { n++; i++; }
      if (s[i] === '"') { cur += '\\'.repeat(n >> 1); if (n & 1) cur += '"'; else q = !q; } else { cur += '\\'.repeat(n); i--; }
      has = true;
    } else if (c === '"') { if (q && s[i + 1] === '"') { cur += '"'; i++; } else q = !q; has = true; }
    else if (!q && (c === ' ' || c === '\t')) { if (has) out.push(cur); cur = ''; has = false; }
    else { cur += c; has = true; }
  }
  if (has) out.push(cur);
  return out;
}
// command lines of the processes -> [{ name, worktree }] of the direct seats: a line of the launcher with --worktree W and --name N
// (or --worktree=W, --name=N), each value one argument by its quoting, so a worktree with a blank is whole. Of an option given twice the
// last counts (the parser of a command line keeps the last); a name that two processes give with two worktrees has an unknown worktree
// (null: no IDLE), never the first one listed.
function directSeats(commandLines, pattern) {
  const re = new RegExp(pattern), byName = new Map();
  for (const l of commandLines) {
    if (!re.test(l)) continue;
    const a = argvOf(l);
    const opt = k => { let v; for (let i = 0; i < a.length; i++) { if (a[i] === k) v = a[i + 1]; else if (a[i].startsWith(`${k}=`)) v = a[i].slice(k.length + 1); } return v; };
    const w = opt('--worktree'), n = opt('--name');
    if (!w || !n || w.startsWith('--') || n.startsWith('--')) continue;
    byName.set(n, byName.has(n) && byName.get(n) !== w ? null : w);
  }
  return [...byName].map(([name, worktree]) => ({ name, worktree }));
}
// the session transcripts of a Claude seat: its worktree path with every character that is not an ASCII letter or digit made a dash (the
// folder names Claude Code writes: an underscore, a blank or a dot is a dash too, not only a drive colon or a slash)
const transcriptDir = (home, worktree) => path.join(home, '.claude', 'projects', String(worktree).replace(/[^A-Za-z0-9]/g, '-'));

// { direct: [{ name, newestMs }], wrapper: [{ name, client, role, newestMs }] } -> [{ key, line }]
function idleEvents({ direct, wrapper }, nowMs, o) {
  const out = [];
  const one = (s, kind, min, max, why) => {
    if (!s.newestMs) return;
    const m = Math.round((nowMs - s.newestMs) / MIN);
    if (m < min || (max && m >= max)) return;
    out.push({ key: `idle:${s.name}@${iso(s.newestMs)}#${Math.floor((m - min) / o.repeatMinutes)}`, line: `IDLE ${clean(s.name, 64)} ${m}min kind=${kind} (${why})` });
  };
  for (const s of direct) one(s, 'direct', o.directMinutes, null, 'no transcript write: check the seat');
  for (const s of wrapper) one(s, `${s.client}-${s.role}`, o.wrapperMinutes, o.wrapperMaxMinutes, 'no runtime file write');
  return out;
}
// groups: [{ name, live, cap }] (a group is free while live < cap; live null is an unknown count, never free and never zero, printed as
// the word unknown); mem carries
// the previous check -> { key, line } | null
function capacityEvent(groups, nowMs, mem, o) {
  if (mem.at !== undefined && nowMs - mem.at < o.checkMinutes * MIN) return null;
  mem.at = nowMs;
  const known = groups.filter(g => g.live !== null);
  const free = known.some(g => g.live < g.cap);
  const was = mem.lastFree;
  mem.lastFree = free;
  if (!free || !was) return null;
  if (mem.toldAt !== undefined && nowMs - mem.toldAt < o.repeatMinutes * MIN) return null;
  mem.toldAt = nowMs;
  return { key: `capacity@${iso(nowMs)}`, line: `CAPACITY free author seats: ${groups.map(g => `${clean(g.name, 24)}=${g.live === null ? 'unknown' : g.live}/${g.cap}`).join(' ')}` };
}
function heartbeatEvent(nowMs, mem, o, summary) {
  if (mem.lastBeat !== undefined && nowMs - mem.lastBeat < o.heartbeatMinutes * MIN) return null;
  mem.lastBeat = nowMs;
  return { key: `heartbeat@${iso(nowMs)}`, line: `HEARTBEAT ${iso(nowMs).slice(11, 16)}Z ${summary}` };
}

// offsets: Map key (the full path) -> { at: bytes already taken (null: a file of a first look whose size could not be read; it starts at
// its end once read), skip: the taken bytes end inside a dropped line, id: the file identity }; files: [{ key, size, id, first }] (first:
// its folder is read for the first time; without it the argument first) -> the ranges to read now, at most maxBytes from the end of each
// (cut: the range starts inside a line). A file that shrank or whose identity changed (a new file under the old name) is read from 0.
// The plan moves no offset: the caller moves it past each line it relayed, so a read that failed or a line still being written is planned
// again on the next look.
function tailPlan(offsets, files, first, maxBytes) {
  const out = [];
  for (const f of files) {
    let t = offsets.get(f.key);
    if (!t) { t = { at: (f.first === undefined ? first : f.first) ? f.size : 0, skip: false, id: f.id }; offsets.set(f.key, t); }
    if (t.at === null) t.at = f.size;
    if (f.size < t.at || (t.id !== undefined && f.id !== undefined && t.id !== f.id)) { t.at = 0; t.skip = false; }
    if (f.id !== undefined) t.id = f.id;
    if (f.size === t.at) continue;
    const from = Math.max(t.at, f.size - maxBytes);
    out.push({ key: f.key, from, to: f.size, cut: from > t.at || t.skip });
  }
  return out;
}
// the lines of one read that match the pattern and not the noise, tagged with the file (a launch output by its seat name)
function tailLines(name, text, o) {
  const pattern = new RegExp(o.pattern), noise = o.noise ? new RegExp(o.noise) : null;
  const tag = o.suffix && name.endsWith(o.suffix) ? name.slice(0, -o.suffix.length) : name;
  return String(text).split(/\r?\n/).map(l => l.trim()).filter(l => l && pattern.test(l) && !(noise && noise.test(l))).map(l => relay(`${tag}: ${l}`, 300));
}
// the relayed lines of one read (a Buffer), the byte after each (ends) and the bytes it took (used): a line is whole only when its line
// feed was read, so the rest (a line still being written, a read that came back short, half of a character) is not taken and is read
// again on the next look; a held size never makes it a line. A cut read drops its first, partial line; a rest that fills a whole read (a
// line longer than any read) is dropped and the next read drops up to its line feed (skip).
function tailTake(name, buf, o, { maxBytes, cut }) {
  let p = 0;
  if (cut) { const nl = buf.indexOf(0x0a); if (nl < 0) return { lines: [], ends: [], used: buf.length, skip: true }; p = nl + 1; }
  const lines = [], ends = [];
  for (let nl = buf.indexOf(0x0a, p); nl >= 0; p = nl + 1, nl = buf.indexOf(0x0a, p)) {
    for (const l of tailLines(name, buf.subarray(p, nl).toString('utf8'), o)) { lines.push(l); ends.push(nl + 1); }
  }
  return buf.length - p >= maxBytes ? { lines, ends, used: buf.length, skip: true } : { lines, ends, used: p, skip: false };
}
// READER-SILENT (READINGS-BY-VERDICT, measure A2 of PROTO-DEC-0351 item 2: a silent route is replaced after 15 minutes). The launch
// wrapper marks a reader seat that stayed silent for its limit in the running record (idle.reason READER_SILENT, with the time of the
// mark); this event is the consumer of that mark. A live wrapper seat that carries the mark gives one event, keyed by the seat and the
// time of the mark (a seat that spoke and fell silent again is marked anew and told anew). The wrapper owns the stop and one gated
// replacement; the watcher only relays its decision. Unknown liveness or an unreadable mark time gives no event.
function silentMark(running) {
  const idle = running && running.idle;
  if (!idle || typeof idle !== 'object' || idle.reason !== 'READER_SILENT' || !Number.isFinite(Date.parse(idle.flaggedAt))) return null;
  return { flaggedAt: iso(Date.parse(idle.flaggedAt)), minutes: Number.isFinite(idle.minutes) ? idle.minutes : null, model: clean(running.model || '?', 64) };
}
// wrapper: the seats of liveWrapperSeats -> [{ key, line }]
function readerSilentEvents(wrapper) {
  return wrapper.filter(s => s.live === true && s.silent).map(s => ({ key: `reader-silent:${s.name}@${s.silent.flaggedAt}`,
    line: `READER-SILENT ${clean(s.name, 64)} client=${s.client} model=${s.silent.model} after=${s.silent.minutes === null ? '?' : s.silent.minutes}min marked=${s.silent.flaggedAt} (replacement is owned by the wrapper; ordinal=1 state=${clean(s.replacement?.state || 'pending', 24)}${s.replacement?.refusal ? ` refusal=${clean(s.replacement.refusal, 120)}` : ''})` }));
}

module.exports = { liveWrapperSeats, argvOf, directSeats, transcriptDir, idleEvents, capacityEvent, heartbeatEvent, tailPlan, tailLines, tailTake, readerSilentEvents };
