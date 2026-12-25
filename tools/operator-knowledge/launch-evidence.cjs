'use strict';
const fs = require('node:fs');
const path = require('node:path');
const accounting = require('../../.ai/bin/accounting/launch-stats.cjs');
const paths = require('../../.ai/bin/repo-paths.cjs');
const kernel = require('../../.ai/bin/accounting/launch-record-validate.cjs');
const { LIVE_TTL_MS, isFreshEvidence } = require('./live-policy.cjs');
// The identity of a folder where launch records are joined to worktrees (reader adv17x2 F1) lives in tools/assign/path-identity.cjs
// (round adv19: launch-facts, in the require closure of the launch wrapper, uses it without this module); re-exported below.
const { pathIdentity, pathIdentities, samePath, underPath } = require('../assign/path-identity.cjs');
const FAILURES = Object.freeze(['TRANSPORT_EXHAUSTED', 'TRANSPORT', 'PROXY_DROP', 'QUOTA', 'AUTH',
  'PROVIDER_UNAVAILABLE', 'QUOTA_EXCEEDED', 'AUTH_FAILED', 'PAYMENT_OVERDUE', 'NO_CREDITS',
  'SERVED_MODEL_MISMATCH', 'SERVED_FAMILY_MISMATCH']);
const PROOF_SOURCES = Object.freeze(['client-banner', 'client-log']);
const WORK_ENDS = Object.freeze(['seat-end-partial', 'seat-end-blocked', 'seat-end-no-work']);

// accounting.launches remains the only event join. Repeated journal/pending
// copies are deduplicated; conflicting starts or terminal exits cannot certify.
// Two terminal records conflict when they differ in anything the outcome or the proof reads: the answer signs of
// answerSigns and the recovered flag included, so the input order never picks the answer (refresh joins here too).
function joinEntries(entries) {
  const { launchRecordProblem } = require('./launch-journal.cjs');
  const seen = new Set(), starts = new Set(), terminal = new Map(), bad = new Set(), records = [];
  for (const entry of entries) {
    const r = entry.record;
    if (launchRecordProblem(r) || kernel.validateRecord(r).length) { if (r?.launchId) bad.add(r.launchId); continue; }
    const key = JSON.stringify(r);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!r.event || r.event === 'started') {
      if (starts.has(r.launchId)) bad.add(r.launchId);
      starts.add(r.launchId);
    }
    if ((!r.event || r.event === 'finished') && Object.hasOwn(r, 'exitCode')) {
      const signature = JSON.stringify([r.exitCode, r.endedAt, r.failureClass || null, r.servedModel || null,
        r.servedModelSource || null, r.servedModelConfidence || null, r.verdict || null, r.tokens?.output ?? null, r.launchRole || null, r.role || null,
        kernel.recovered(r), answerSigns(r, true), r.quotaReset || null]);
      if (terminal.has(r.launchId) && terminal.get(r.launchId) !== signature) bad.add(r.launchId);
      terminal.set(r.launchId, signature);
    }
    records.push(r);
  }
  return accounting.launches(records.filter(r => !bad.has(r.launchId)));
}

// The launch wrapper's own end of a launch (docs/ops/launch-wrapper.cjs writeTerminal): its terminal record <name>.terminal.json
// and the end marker line it appends to <name>.marker.txt, found in the runtime directory by the wrapperLaunchId of the launch
// record (the launch name, an at sign, the start time). Only facts the wrapper writes are kept. A terminal record of another launch of the same name, a name or
// an identity outside the closed grammar, a file that is not a regular file inside the directory or is larger than the cap
// gives null: no wrapper end, never an answer. read(root, file) returns the text or null (injectable for the pure contract).
const WRAPPER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WRAPPER_FILE_MAX = 1 << 20;
function readRuntimeText(root, file) {
  const guarded = require('../../.ai/bin/lib/path-safe.cjs').readFileGuarded(root, file, { maxBytes: WRAPPER_FILE_MAX });
  return guarded.ok ? Buffer.from(guarded.bytes).toString('utf8') : null;
}
function wrapperEndOf(runtimeDir, wrapperLaunchId, read = readRuntimeText) {
  if (!kernel.FIELDS.wrapperLaunchId[0](wrapperLaunchId)) return null;
  const name = wrapperLaunchId.slice(0, wrapperLaunchId.lastIndexOf('@'));
  if (!WRAPPER_NAME.test(name)) return null;
  let t;
  try { t = JSON.parse(read(runtimeDir, path.join(runtimeDir, `${name}.terminal.json`))); } catch { return null; }
  if (!t || typeof t !== 'object' || t.wrapperLaunchId !== wrapperLaunchId || typeof t.endedAt !== 'string') return null;
  const token = typeof t.completionMarker === 'string' && t.completionMarker ? t.completionMarker : name;
  const done = `${token}_DONE exit=0 end=${t.endedAt}`;
  const lines = (read(runtimeDir, path.join(runtimeDir, `${name}.marker.txt`)) || '').split('\n');
  const seatEnd = t.seatEnd;
  return { status: t.status ?? null, exitCode: t.exitCode ?? null, failureClass: t.failureClass ?? null, launchRole: t.launchRole ?? null,
    note: typeof t.note === 'string' ? t.note : null, marker: lines.some(l => l === done || l.startsWith(`${done} route=`)),
    ...(seatEnd ? { seatEnd: { commits: seatEnd.commits, clientFailureClass: seatEnd.clientFailureClass, seatStarted: seatEnd.seatStarted } } : {}) };
}
// The wrapper end index of one runtime (LAUNCH-INTAKE-SPEED lis2): a reader with the contract of readRuntimeText, served
// through the derived guarded index of tools/assign/derived-index.cjs (its header holds the trust rules), so wrapperEndOf
// itself is unchanged. What the index keeps of a file is text that gives wrapperEndOf the same answer as the file: of a
// terminal record the JSON of the fields wrapperEndOf reads (null when the file is not a JSON object; the whole text when
// those fields do not survive JSON unchanged), of an end marker the lines that hold an exit-0 end marker, in order (every
// line wrapperEndOf can match holds one). A file the guarded read refuses is null, as before, and never indexed. The index
// is written only into the runtime when the caller says so (write) or into its own directory (dir).
const WRAPPER_INDEX = 'launch-wrapper-end-index.json';
const WRAPPER_INDEX_SCHEMA = 'launch-wrapper-end-index/1';
const TERMINAL_FIELDS = ['wrapperLaunchId', 'endedAt', 'status', 'exitCode', 'failureClass', 'launchRole', 'seatEnd', 'note', 'completionMarker'];
const CACHED_WORK_END = /"failureClass"\s*:\s*"seat-end-(?:partial|blocked|no-work)"/;
const DONE_LINE = '_DONE exit=0 end=';
function wrapperEndText(file, bytes) {
  const text = Buffer.from(bytes).toString('utf8');
  if (file.endsWith('.marker.txt')) return text.split('\n').filter(l => l.includes(DONE_LINE)).join('\n');
  let t;
  try { t = JSON.parse(text); } catch { return 'null'; }
  if (!t || typeof t !== 'object') return 'null';
  const kept = Object.fromEntries(TERMINAL_FIELDS.filter(k => t[k] !== undefined).map(k => [k, t[k]]));
  if (WORK_ENDS.includes(t.failureClass)) kept.seatEnd ??= null;
  return require('node:util').isDeepStrictEqual(JSON.parse(JSON.stringify(kept)), kept) ? JSON.stringify(kept) : text;
}
function wrapperEndReader(runtimeDir, opts = {}) {
  const index = require('../assign/derived-index.cjs').open(runtimeDir, { name: WRAPPER_INDEX, schema: WRAPPER_INDEX_SCHEMA, maxBytes: WRAPPER_FILE_MAX,
    write: opts.write === true, dir: opts.dir,
    // Older indexes stripped seatEnd. Re-read only those work ends to recover the wrapper's commit facts.
    valid: v => typeof v === 'string' && (!CACHED_WORK_END.test(v) || /"seatEnd"\s*:/.test(v)),
    derive: (bytes, file) => wrapperEndText(file, bytes) });
  const read = (root, candidate) => {
    const file = path.relative(path.resolve(runtimeDir), path.resolve(candidate));
    if (path.resolve(root) !== path.resolve(runtimeDir) || !WRAPPER_FILE.test(file)) return readRuntimeText(root, candidate);
    const text = index.get(file);
    return text === undefined ? null : text;
  };
  return { read, save: () => index.save() };
}
const WRAPPER_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:terminal\.json|marker\.txt)$/;
// Each joined launch whose records name one wrapper identity carries that wrapper's end as wrapperEnd; two different identities
// on its events give none. since (ms, optional) is for a caller that reads no evidence older than its own window and passes
// the start of that window: a launch whose end is not at or after it, or whose records cannot supply author answer
// evidence, is returned as it is, without the two file reads.
function withWrapperEnds(launches, runtimeDir, read, since) {
  const authorRound = l => {
    const s = l.start, f = l.fin || s;
    return [s, f].every(r => r?.launchRole === 'author' && !kernel.recovered(r))
      && (f.exitCode === 0 || WORK_ENDS.includes(accounting.failureClassOf(l)));
  };
  return launches.map(l => {
    if (Number.isFinite(since) && !(Date.parse((l.fin || l.start)?.endedAt) >= since && authorRound(l))) return l;
    const ids = [...new Set([l.start, l.fin].map(r => r?.wrapperLaunchId).filter(id => id !== undefined))];
    const end = ids.length === 1 ? wrapperEndOf(runtimeDir, ids[0], read) : null;
    return end ? { ...l, wrapperEnd: end } : l;
  });
}

// The wrapper ends are read through the wrapper end index of the runtime (wrapperEndReader); it is written into the runtime
// only when the caller passes writeIndex: true with a named runtimeDir, or into opts.indexDir. since is the window start of
// withWrapperEnds (the live journal read of a caller with a proof window).
function withIndexedEnds(launches, runtimeDir, opts, since) {
  const reader = wrapperEndReader(runtimeDir, { write: opts.writeIndex === true && Boolean(opts.runtimeDir), dir: opts.indexDir });
  try { return withWrapperEnds(launches, runtimeDir, reader.read, since); } finally { reader.save(); }
}
function readLiveLaunches(files, opts = {}) {
  const reader = require('./launch-journal.cjs');
  if (files !== undefined) {
    const id = pathIdentities();
    const launches = joinEntries(reader.readJournals(files)).filter(l => opts.dropFixtures !== true || !fixtureLaunch(l, undefined, id));
    return opts.runtimeDir ? withIndexedEnds(launches, opts.runtimeDir, opts) : launches;
  }
  // The live journal also holds the records tests wrote: they never prove a live route.
  const id = pathIdentities();
  const withEnds = (launches, runtimeDir) => withIndexedEnds(launches, runtimeDir, opts, opts.wrapperEndsSince);
  return withEnds(joinEntries(liveJournalEntries()).filter(l => !fixtureLaunch(l, undefined, id)), opts.runtimeDir || paths.runtimeDir());
}
// The rows of the live read before any join: the journals and the canonical pending folders.
function liveJournalEntries() {
  const reader = require('./launch-journal.cjs');
  const journals = reader.defaultJournals().filter(file => fs.existsSync(file));
  // Unsynced launches are the freshest records. Read only the canonical pending
  // directories; the sync ledger and wrapper diagnostic JSON are never evidence.
  const pending = new Set();
  for (const dir of [paths.pendingDir(), path.join(paths.runtimeDir(), 'launch-record-pending')]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).sort()) {
      const file = path.join(dir, name);
      if (!journals.includes(file)) pending.add(file);
    }
  }
  return reader.readJournals(journals).concat(reader.readJournals(pending, { appendOnly: true }));
}
// The raw rows of the live read, the files readLiveLaunches reads, without the launches tests wrote (fixtureLaunch, judged on
// the live rows of a launch, author-lineage.cjs rowOrigin: a recovered row or a row without an exit code never removes a launch).
// The lineage join of tools/assign/launch-facts.cjs filters them by row origin before it joins (round lj18, reader lj16x F-1).
function readLiveEntries() {
  const { rowOrigin } = require('../assign/author-lineage.cjs'), id = pathIdentities(), entries = liveJournalEntries();
  const fixtures = new Set(entries.filter(e => rowOrigin(e.record) === 'live' && fixtureLaunch({ start: e.record }, undefined, id)).map(e => e.record.launchId));
  return entries.filter(e => !fixtures.has(e.record?.launchId));
}
// A launch of a test (an owner rule of the assignment layer): one of its records names a work directory under the system temp folder or inside
// a run temp of the test runner (a path segment that starts with one of the run-temp SWEEP_PREFIXES, in any letter case: a Windows
// path names the same folder in either case). Such a record is a fixture and never evidence of a route; a record
// without a work directory is not judged here. The temp folder is judged by underPath: a fixture written through another
// spelling of the temp folder (its 8.3 name, a junction to it) is a fixture too. A caller that
// judges many launches passes one memo (id) for all of them.
function fixtureLaunch(launch, tmp = require('node:os').tmpdir(), id = pathIdentities()) {
  const prefixes = require('../../.ai/bin/lib/run-temp.cjs').SWEEP_PREFIXES.map(p => p.toLowerCase());
  return [launch?.start, launch?.fin].some(r => typeof r?.workdir === 'string' && r.workdir
    && (underPath(r.workdir, tmp, id) || r.workdir.split(/[\\/]/).some(seg => prefixes.some(p => seg.toLowerCase().startsWith(p)))));
}
// One seat of the launch journal as the live outcomes and the replay both read it: the end record is the fin
// record, else the start record of a direct seat that carries its own end; { client, model, role, workdir, end, finished } or null
// for a recovered record, a fixture, an unnamed route or a seat without an end.
function seatOutcome(l, id = pathIdentities()) {
  const s = l?.start, f = l?.fin || (typeof s?.endedAt === 'string' ? s : null);
  if (!s || !f || recovered(s) || recovered(f) || fixtureLaunch(l, undefined, id)) return null;
  const client = s.tuple?.client ?? f.tuple?.client, model = s.tuple?.model ?? f.tuple?.model, end = Date.parse(f.endedAt);
  if (typeof client !== 'string' || !client || client === 'unknown' || typeof model !== 'string' || !model || !Number.isFinite(end)) return null;
  return { client, model, role: f.launchRole || s.launchRole || s.role, workdir: f.workdir || s.workdir, end,
    finished: f.exitCode === 0 && !accounting.failureClassOf(l) };
}
// The measured outcomes of the routes in this project for one role (the bars of tools/assign/role-rules.json): per
// client:model, the seats of the role group (readers: certifier, reviewer, pre-review; writers: author, fixer) that ended in
// [from, to) and how many of them finished (exit 0, no failure class). Recovered records, fixtures and unnamed routes are left out.
const READING = ['certifier', 'reviewer', 'pre-review', 'pre-reviewer'], WRITING = ['author', 'fixer', 'implementer'];
function routeOutcomes(launches, role, from, to) {
  const group = ['certifier', 'reviewer'].includes(role) ? READING : WRITING;
  const out = new Map(), id = pathIdentities();
  for (const l of launches || []) {
    const seat = seatOutcome(l, id);
    if (!seat || !group.includes(seat.role) || !(seat.end >= from && seat.end < to)) continue;
    const o = out.get(`${seat.client}:${seat.model}`) || { seats: 0, finished: 0 };
    o.seats++;
    if (seat.finished) o.finished++;
    out.set(`${seat.client}:${seat.model}`, o);
  }
  return out;
}

// Identity follows the launched route, never answer text. The first-party rule is
// launch-identity's one function, shared with the probe and the route record.
const { firstParty, servedMatch, certificationProblem } = require('./launch-identity.cjs');
// A proven id is one of the closed grammar the route record stores (the served pattern of route-state.schema.json, the
// grammar served-model.cjs accepts at every point a served id is read): a value outside it never proves.
const PROOF_ID = new RegExp(require('../../docs/ops/route-state.schema.json').$defs.measuredProbe.properties.value.properties.served.pattern);
// The one client-proof rule of a launch, shared with refresh. Proof keys must travel together
// in one producer record. Never combine a requested model from one event with an unrelated
// proof from another event.
function proofOf(...records) {
  return records.find(r => r && typeof r.servedModel === 'string' && PROOF_ID.test(r.servedModel) && PROOF_SOURCES.includes(r.servedModelSource)
    && ['exact', 'derived'].includes(r.servedModelConfidence)) || null;
}
function recordedRoot(value) {
  if (typeof value !== 'string') return null;
  const slashes = value.replace(/\\/g, '/');
  if (slashes.split('/').some(s => s === '.' || s === '..')) return null;
  if (/^[A-Za-z]:\//.test(slashes)) return path.win32.normalize(slashes).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  return /^\/(?!\/)/.test(slashes) ? path.posix.normalize(slashes).replace(/\/$/, '') : null;
}
// Start proof is bound to the exact completed journal seat, never just a reused name.
// The snapshot and call file are launcher-owned; arbitrary client output is not read.
function startedSeat(launch, runtimeDir, read = readRuntimeText) {
  const s = launch?.start, f = launch?.fin || s;
  if (!s || !f || fixtureLaunch(launch) || recovered(s) || recovered(f)) return false;
  if (['workdir', 'head', 'treeState', 'promptSha256', 'taskSha256', 'receiptHead', 'launchRole'].some(k =>
    s[k] !== undefined && f[k] !== undefined && (k === 'workdir' ? recordedRoot(s[k]) !== recordedRoot(f[k]) : s[k] !== f[k]))) return false;
  if (f.tuple && ['client', 'model', 'effort'].some(k => f.tuple[k] !== s.tuple?.[k])) return false;
  const startProof = proofOf(s), endProof = proofOf(f);
  if (startProof && endProof && startProof.servedModel !== endProof.servedModel) return false;
  const ids = [...new Set([s.wrapperLaunchId, f.wrapperLaunchId].filter(v => v !== undefined))];
  if (ids.length > 1) return false;
  const id = ids[0];
  if (id !== undefined && !kernel.FIELDS.wrapperLaunchId[0](id)) return false;
  const name = id ? id.slice(0, id.lastIndexOf('@')) : /^L-\d{8}T\d{6}Z-([a-z0-9-]+)$/.exec(s.launchId || '')?.[1];
  if (!WRAPPER_NAME.test(name || '')) return false;
  const raw = read(runtimeDir, path.join(runtimeDir, `${name}.launch.json`));
  let saved;
  try { saved = JSON.parse(raw); } catch { return false; }
  if (!saved || kernel.validateRecord(saved).length || recovered(saved) || saved.exitCode !== 0 || saved.failureClass
      || saved.tuple?.client !== s.tuple?.client || saved.tuple?.model !== s.tuple?.model
      || saved.wrapperLaunchId !== id) return false;
  const proof = proofOf(f, s);
  if (!proof) return false;
  const nested = saved.launchId !== s.launchId;
  if (nested) {
    // cert-launch writes the client seat inside the wrapper's interval. The
    // outer launch snapshot is an envelope, not a second client observation.
    const stamp = time => new Date(time).toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
    const recordName = require('../../.ai/bin/launch-record.cjs').slug(name);
    if (!id || id !== `${name}@${saved.startedAt}` || !Number.isFinite(Date.parse(s.startedAt))
        || !Number.isFinite(Date.parse(f.endedAt)) || !Number.isFinite(Date.parse(saved.endedAt))
        || saved.launchId !== `L-${stamp(saved.startedAt)}-${recordName}` || s.launchId !== `L-${stamp(s.startedAt)}-${recordName}`
        || !(Date.parse(saved.startedAt) < Date.parse(s.startedAt) && Date.parse(s.startedAt) <= Date.parse(f.endedAt)
          && Date.parse(f.endedAt) <= Date.parse(saved.endedAt))) return false;
    if (!recordedRoot(saved.workdir) || recordedRoot(saved.workdir) !== recordedRoot(f.workdir ?? s.workdir)
        || !saved.head || saved.head !== (f.head ?? s.head)) return false;
    if (['treeState', 'promptSha256', 'taskSha256', 'receiptHead'].some(k => saved[k] !== undefined && saved[k] !== (f[k] ?? s[k]))) return false;
    if (saved.launchRole !== (f.launchRole ?? s.launchRole) || saved.tuple.effort != null && saved.tuple.effort !== s.tuple.effort) return false;
    if (saved.servedModel !== undefined && (saved.servedModel !== proof.servedModel || saved.servedModelSource !== proof.servedModelSource
        || saved.servedModelConfidence !== proof.servedModelConfidence)) return false;
  } else {
    if (saved.startedAt !== s.startedAt || saved.endedAt !== f.endedAt) return false;
    if (['workdir', 'head', 'treeState', 'promptSha256', 'taskSha256', 'receiptHead'].some(k => saved[k] !== (f[k] ?? s[k]))) return false;
    if (saved.servedModel !== proof.servedModel || saved.servedModelSource !== proof.servedModelSource
        || saved.servedModelConfidence !== proof.servedModelConfidence) return false;
  }
  const route = `${s.tuple.client}:${s.tuple.model}`;
  const lines = (read(runtimeDir, path.join(runtimeDir, `${name}-call.txt`)) || '').split(/\r?\n/);
  return lines.some(line => line.startsWith(`SEAT-SPAWN route=${route} decision=allowed `)
    || line.startsWith(`SEAT-SPAWN route=${route} decision=transition `)
    || ['none', 'unknown', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].some(e => line === `EFFORT client=${s.tuple.client} model=${s.tuple.model} effort=${e}`));
}
const VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'RECOMMENDATION']);
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
// The answer signs one record carries, as a fixed tuple: a verdict, client output tokens, the launcher's report validation
// marker report=ok (read on the terminal record only) and a non-empty Markdown output. A recovered record (the kernel
// predicate: backfilled, or a flag that is not exactly false) carries none, on any event, a review included.
function answerSigns(r, terminal) {
  if (kernel.recovered(r)) return [false, false, false, false];
  return [VERDICTS.includes(r.verdict), Number.isSafeInteger(r.tokens?.output) && r.tokens.output > 0,
    terminal && typeof r.note === 'string' && /(?:^| )report=ok(?: |$)/.test(r.note),
    Array.isArray(r.outputs) && r.outputs.some(o => /\.md$/i.test(o?.path || '') && /^[a-f0-9]{64}$/.test(o?.sha256 || '') && o.sha256 !== EMPTY_SHA256)];
}
// The answer of an author round, proven by its wrapper end (wrapperEndOf): every event of the launch and the wrapper's terminal
// record state launchRole author; the client and the wrapper ended with exit 0 and no failure class; the wrapper wrote the end
// marker of the task with exit 0 for this very end; and the head of the round's branch moved (the wrapper's agent-committed note
// with two different heads and the branch ref). A recovered record proves nothing. A certifier answers only by its verdict.
const COMMITTED = /^agent-committed head-before=([0-9a-f]{40}|[0-9a-f]{64}) head-after=([0-9a-f]{40}|[0-9a-f]{64}) refs-changed=refs\/heads\/[^\s,]+$/;
function authorAnswered(launch) {
  const s = launch.start, f = launch.fin || s, w = launch.wrapperEnd;
  if (!w || kernel.recovered(s) || kernel.recovered(f) || ![s, f, w].every(r => r?.launchRole === 'author')) return false;
  if (f.exitCode !== 0 || accounting.failureClassOf(launch)) return false;
  if (w.status !== 'DONE' || w.exitCode !== 0 || w.failureClass !== null || w.marker !== true) return false;
  const moved = COMMITTED.exec(w.note || '');
  return Boolean(moved) && moved[1] !== moved[2];
}
// The one outcome rule of a joined launch, shared with refresh. failure: the kernel's failure class of the launch when it
// is a provider or identity failure (FAILURES), else null. failureClass: the kernel's failure class of any kind, else null.
// answered: a sign the launcher or the client owns that the model answered (answerSigns of the terminal record or the
// start, the verdict of a review that is not recovered, or the wrapper end of an author round, authorAnswered). Neither a
// start event, an exit code alone, nor the model's own words prove an answer. authorFinished: an author round that ended -
// every event of the launch states launchRole author, the client exited 0 and the launch carries no failure class at all;
// without its wrapper proof it is no answer and no failure.
function outcomeOf(launch) {
  const s = launch.start, f = launch.fin || s;
  const reason = accounting.failureClassOf(launch);
  const answered = answerSigns(f, true).includes(true) || answerSigns(s, false).includes(true)
    || (launch.reviews || []).some(r => !kernel.recovered(r) && VERDICTS.includes(r.verdict)) || authorAnswered(launch);
  const authorFinished = [s, f].every(r => r?.launchRole === 'author') && f?.exitCode === 0 && !reason;
  return { failure: FAILURES.includes(reason) ? reason : null, failureClass: reason || null, answered, authorFinished };
}
function certification(launch, opts) {
  if (opts.purpose === 'certification' || opts.role === 'certifier') return true;
  // Advice reports route availability even when an unproven certifier answered;
  // that answer still cannot qualify as certification evidence.
  if (opts.purpose === 'advice') return false;
  return [launch.start, launch.fin].some(r => r?.launchRole === 'certifier' || r?.role === 'certifier');
}
// A recovered record (backfilled true, or a flag that is not exactly false) never proves an
// answer or a served model, on either event: its values stay unknown (refresh.cjs does the same).
// The rule is the kernel's one predicate, shared with seat-check, certifier-rating and cert-count.
const { recovered } = kernel;
function evidenceOf(launch, route, opts = {}) {
  const s = launch.start, f = launch.fin || s;
  if (!s || s.tuple?.client !== route.client || s.tuple?.model !== route.model || recovered(s) || recovered(f)) return null;
  const start = Date.parse(s.startedAt), end = Date.parse(f.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || !Number.isInteger(f.exitCode)) return null;
  const base = { source: 'launch', basis: 'launch-command', at: new Date(end).toISOString(), expiresAt: new Date(end + LIVE_TTL_MS).toISOString(), servedModel: null, ok: false,
    warnings: f.exitCode !== 0 ? ['LAUNCH_EXIT_NONZERO'] : [], identityProblem: null };
  const outcome = outcomeOf(launch);
  // A quota end carries the reset time its record names (the closed format of the client text; null when the text names none).
  const quota = outcome.failure === 'QUOTA' ? [f, s].find(r => require('../../.ai/bin/accounting/lib/quota-reset.cjs').validField(r?.quotaReset)) : null;
  if (outcome.failure) return { ...base, reason: outcome.failure, ...(quota ? { quotaReset: { format: quota.quotaReset.format, resetAt: quota.quotaReset.resetAt } } : {}) };
  const reason = outcome.failureClass;
  const proof = proofOf(f, s);
  const matched = proof && servedMatch(route, proof.servedModel) === true;
  // An answered launch carries the identity problem of launch-identity's one rule (the rule of a stored probe), so the
  // state names a proven other model or an unproven proxy in every purpose, not only for certification.
  const identityProblem = certificationProblem(route, proof && { served: proof.servedModel, servedSource: proof.servedModelSource });
  // What ended the work does not unsay what the client proved of the route: the end of a seat that did not finish keeps the
  // identity problem of a proven other model. Without a client proof it states nothing of the identity and carries none.
  if (opts.requireSuccess === true && (f.exitCode !== 0 || reason)) {
    const w = launch.wrapperEnd;
    const mismatched = proof && !matched;
    const workEndOpts = opts.launchEvidence || opts;
    // The short-lived assignment view opts in explicitly. The 72-hour proof
    // also reads purpose 'advice' and still requires work to have finished.
    if (workEndOpts.purpose === 'advice' && workEndOpts.allowAnsweredWorkEnd === true
      && opts.purpose !== 'certification' && opts.role !== 'certifier'
      && WORK_ENDS.includes(reason) && !mismatched
      && [s, f].every(r => r.launchRole === 'author' && (!r.failureClass || r.failureClass === reason))
      && (!w || (w.status === 'FAILED' && w.failureClass === reason
        && w.seatEnd?.clientFailureClass === null && w.seatEnd.seatStarted !== false))) {
      const commits = w?.seatEnd?.commits;
      const answered = authorAnswered(launch) || (w?.launchRole === 'author'
        && Array.isArray(commits) && commits.some(id => typeof id === 'string' && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(id)));
      return answered
        ? { ...base, ok: true, reason: null, servedModel: ['claude', 'codex'].includes(route.client) && firstParty(route) ? route.model : null }
        : { ...base, unknown: true, reason: 'LAUNCH_NO_ANSWER' };
    }
    return { ...base, reason: reason || 'LAUNCH_EXIT_NONZERO', identityProblem: mismatched ? identityProblem : null };
  }
  // An end without a proven answer and without a provider or identity failure class is unknown evidence: never ok, never a
  // failure, never a served model. It names its reason, holds no launch window and never clears an older failure.
  if (!outcome.answered) return { ...base, unknown: true, reason: outcome.authorFinished ? 'LAUNCH_AUTHOR_FINISHED' : f.exitCode !== 0 ? 'LAUNCH_EXIT_NONZERO' : 'LAUNCH_NO_ANSWER' };
  // The launch identity of a first-party route never overrides a proof of another model.
  if (firstParty(route) && (!proof || matched)) return { ...base, servedModel: route.model, ok: true, reason: null, identityProblem };
  if (certification(launch, opts)) {
    if (!proof) return { ...base, reason: 'LAUNCH_SERVED_UNPROVEN', identityProblem };
    if (!matched) return { ...base, basis: 'client-proof', reason: 'SERVED_MODEL_MISMATCH', identityProblem };
  }
  // For authors/advice an answer proves availability even without model proof.
  // Keep servedModel null unless a client-owned proof actually matches.
  return { ...base, basis: proof ? 'client-proof' : 'launch-command', servedModel: matched ? route.model : null, ok: true, reason: null, identityProblem };
}

// The one selection order of launch evidence, shared with refresh: the newest first; a failure wins equal timestamps, then
// an identity problem (a proven other model or an unproven proxy: PUB-FIX4 pfx4g, Sol p6s940 F4), so neither reader and no
// purpose drops the restriction an equal-time launch proves; then one canonical order of the values, so input order is
// never an availability or identity policy.
function newestFirst(a, b) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  return Date.parse(b.at) - Date.parse(a.at) || Number(a.ok) - Number(b.ok)
    || Number(!a.identityProblem) - Number(!b.identityProblem) || (x < y ? -1 : x > y ? 1 : 0);
}
// An unknown end is selected when it is the newest, so the route shows it as unknown; it never clears a failure: while the
// newest evidence that is not unknown is a failure, that failure stands.
function latestEvidence(launches, route, now, opts = {}) {
  const candidates = launches.map(l => evidenceOf(l, route, opts)).filter(e => e && isFreshEvidence(e, now));
  candidates.sort(newestFirst);
  const known = candidates.find(e => !e.unknown);
  return known && !known.ok ? known : candidates[0] || null;
}
// A recent launch holds the route for its window (a probe does not replace it); a launch that ended unknown does not, since it
// says nothing about the route: the next launch or probe checks the route.
function hasRecentStart(launches, route, now, evidenceOf) {
  return launches.some(l => l.start?.tuple?.client === route.client && l.start?.tuple?.model === route.model
    && !recovered(l.start) && Number.isFinite(Date.parse(l.start.startedAt))
    && Date.parse(l.start.startedAt) <= now && now < Date.parse(l.start.startedAt) + LIVE_TTL_MS
    && !evidenceOf(l, route)?.unknown);
}
function hasRecentLaunch(launches, route, now, opts = {}) {
  const latest = latestEvidence(launches, route, now, opts);
  return hasRecentStart(launches, route, now, (launch, route) => evidenceOf(launch, route, opts))
    || (latest !== null && !latest.unknown);
}
module.exports = { FAILURES, PROOF_SOURCES, pathIdentity, pathIdentities, samePath, underPath, fixtureLaunch, seatOutcome, routeOutcomes, firstParty, proofOf, startedSeat, outcomeOf, authorAnswered, wrapperEndOf, withWrapperEnds, wrapperEndReader, newestFirst, joinEntries, readLiveLaunches, readLiveEntries, evidenceOf, latestEvidence, hasRecentLaunch };
