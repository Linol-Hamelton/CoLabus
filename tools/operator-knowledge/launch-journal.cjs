'use strict';
// Shared journal reader extracted from refresh; no second JSONL parser.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const rs = require('./route-state.cjs');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const textSafe = require('../../.ai/bin/lib/text-safe.cjs');
const kernel = require('../../.ai/bin/accounting/launch-record-validate.cjs');
const paths = require('../../.ai/bin/repo-paths.cjs');
const JOURNAL_DIR = paths.launchesDir();
const JOURNAL_FILE = path.join(JOURNAL_DIR, 'LAUNCHES.jsonl');
function defaultJournals() {
  let names = [];
  try {
    names = fs.readdirSync(JOURNAL_DIR).filter(name => /^LAUNCHES-.*\.jsonl$/.test(name)).sort();
  } catch {
    names = [];
  }
  if (!names.length) return [JOURNAL_FILE];
  return names.map(name => path.join(JOURNAL_DIR, name));
}

// Published journals can be replaced during sync. Keep their strict read and
// bounded retry policy, which is also used for replacement of the route file.
const READ_WAITS_MS = Object.freeze([25, 50, 100, 200, 400]);
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
// A pending record is written whole by one call, so bytes after the last LF of a file nobody has written to for a minute are a
// record a crash cut short: no reader counts it, and the next append glues a record to it, which every reader then refuses
// (JOURNAL_JSON). It is named here once per file and process, while the file still reads.
const CUT_TAIL_MS = 60000;
const cutTails = new Set();
function nameCutTail(abs, end) {
  let st;
  try { st = fs.statSync(abs); } catch { return; }
  if (st.size <= end || Date.now() - st.mtimeMs < CUT_TAIL_MS || cutTails.has(abs)) return;
  cutTails.add(abs);
  process.stderr.write(`JOURNAL-TAIL-CUT ${path.basename(abs)}: ${st.size - end} bytes after byte ${end} are a record cut short and are not counted; before the next launch keep a copy of the file and cut it back to ${end} bytes\n`);
}
// One guarded read -> { entries } or { refusal, inFlight }.
function readJournalOnce(abs, read, appendOnly) {
  const guarded = read(path.parse(abs).root, abs, { appendOnly });
  if (!guarded.ok) return { refusal: new rs.Refusal('JOURNAL_UNREADABLE', `${guarded.reason}: ${guarded.detail}`), inFlight: guarded.reason === 'read-unverified' };
  // Pending writers end each record with LF. Exclude an unfinished suffix before
  // decoding, since the snapshot can end in the middle of a UTF-8 character.
  const bytes = appendOnly ? guarded.bytes.subarray(0, guarded.bytes.lastIndexOf(0x0a) + 1) : guarded.bytes;
  if (bytes.length < guarded.bytes.length) nameCutTail(abs, bytes.length);
  const open = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a;
  const decoded = textSafe.decode(bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
  if (!decoded.ok) return { refusal: new rs.Refusal('JOURNAL_ENCODING', decoded.problems.map(p => p.code).join(',')), inFlight: open };
  const entries = [];
  const lines = decoded.text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    try {
      entries.push({ record: textSafe.parseJsonUnique(lines[i]), where: `${path.basename(abs)}:${i + 1}` });
    } catch (e) {
      return { refusal: new rs.Refusal('JOURNAL_JSON', `${path.basename(abs)} line ${i + 1}: ${e.code === 'JSON_DUPLICATE_KEY' ? 'a key appears twice' : 'not valid JSON'}`),
        inFlight: open && i === lines.length - 1 };
    }
  }
  return { entries };
}
// Every line keeps its place (file and line number), so an invalid record is reported by name.
// io.readFileGuarded and io.sleep are test seams.
function readJournal(file, io = {}) {
  const abs = path.resolve(file);
  const read = io.readFileGuarded || pathSafe.readFileGuarded;
  const sleep = io.sleep || (ms => Atomics.wait(SLEEP_CELL, 0, 0, ms));
  const appendOnly = io.appendOnly === true;
  for (let attempt = 0; ; attempt++) {
    const got = readJournalOnce(abs, read, appendOnly);
    if (got.entries) return got.entries;
    if (appendOnly || !got.inFlight || attempt >= READ_WAITS_MS.length) throw got.refusal;
    sleep(READ_WAITS_MS[attempt]);
  }
}

function readJournals(files, { appendOnly = false } = {}) {
  const entries = [];
  for (const file of files) entries.push(...readJournal(file, { appendOnly }));
  return entries;
}

// The derived index of the live journals (LAUNCH-TIME-2.0.3). The live read parsed and validated every line of every journal on each call
// (29600 lines, 430 MB and about a minute on 2026-12-26, five to seven times in one launch, and more with every launch recorded), although
// only the file of the day changes. The index keeps, per journal file and through the guarded index of tools/assign/derived-index.cjs (its
// header holds the trust rules), what those bytes gave: of every line its number, the hash of its record, the verdict of the kernel
// validator and the record itself. The slow read stays the one definition of the answer (readJournals); the index refuses what it refuses:
// - an entry stands only while the file has the identity, size and times it was derived from. A pending file only grows: of a grown
//   file the lines of the earlier state are kept when its bytes still hash the same, and only the lines after them are read.
// - a file the decoder or the JSON reader refuses is never indexed and is read by the slow reader, which names the refusal.
// - the index holds for the rules it was derived by: its schema tag carries the hash of the source of this file, of the byte and JSON
//   reader and of the kernel validator with the modules and tables it loads (ruleFiles). Another version drops the index and rebuilds it,
//   and a process whose sources were replaced after it began (a landing under a running launch) believes no document and leaves none.
// - a field longer than HEAVY_CHARS (the selection record and the task frame, 97 percent of the bytes, which no reader of the launch
//   path asks for) stays in the journal: the record reads its line again when the field is asked, and proves the line by the hash.
// The documents go into the folder the caller names (the launch runtime), one per month of the pending files and one for the published
// journals, so a finished month is never written again. A process keeps the documents it opened and still proves every file on every call.
const HEAVY_CHARS = 1024;
const INDEX_BYTES = 512 * 1024 * 1024;
const ROOT = path.resolve(__dirname, '..', '..');
const VALIDATOR = path.join(ROOT, '.ai', 'bin', 'accounting', 'launch-record-validate.cjs');
const hashOf = data => crypto.createHash('sha256').update(data).digest('hex');
// The source files the verdict of the validator rests on: the literal relative requires of the validator and the text reader, followed to
// the end, and the client registry, which model-identity reads from its own root (MODEL_IDENTITY_ROOT or the working directory).
// launch-assign/2 has a validator of its own behind a computed path; a record that names it is left unjudged in the index and judged by
// every read.
const JUDGED_LIVE = '"launch-assign/2"';
const registryFile = () => path.join(path.resolve(process.env.MODEL_IDENTITY_ROOT || process.cwd()), '.ai', 'docs', 'clients.json');
const bytesOf = file => { try { return fs.readFileSync(file); } catch { return null; } };
function ruleFiles() {
  const files = new Set(), todo = [VALIDATOR, path.join(ROOT, '.ai', 'bin', 'lib', 'text-safe.cjs')];
  while (todo.length) {
    const file = todo.pop();
    if (files.has(file)) continue;
    files.add(file);
    if (!file.endsWith('.cjs')) continue;
    for (const m of String(bytesOf(file) || '').matchAll(/require\(\s*'(\.{1,2}\/[^']+)'\s*\)/g)) todo.push(path.resolve(path.dirname(file), m[1]));
  }
  return [...files, registryFile(), __filename];
}
// The tag names a source by its place in its checkout and the registry by its bytes alone, so two checkouts or working directories with the
// same sources share one tag.
function rulesTag() {
  const registry = registryFile(), rows = ruleFiles().map(f => { const b = bytesOf(f); return [f === registry ? 'registry' : path.relative(ROOT, f), b && hashOf(b)]; });
  return hashOf(JSON.stringify([process.version, ...rows.sort((a, b) => a[0] < b[0] ? -1 : 1)]));
}
// The rules of this process, asked once: the tag of the sources as it loaded them, or a tag of its own when one of them is newer than the
// process. model-identity builds its one identity at the first use, so it is built here, from the registry the tag names.
let rules = null;
function processRules() {
  if (rules) return rules;
  try { require('../../.ai/bin/lib/model-identity.cjs').dash('-'); } catch { /* a verdict that needs the identity refuses by itself */ }
  const replaced = ruleFiles().some(f => { try { return fs.statSync(f).mtimeMs > performance.timeOrigin; } catch { return false; } });
  return (rules = replaced ? `replaced:${process.pid}:${performance.timeOrigin}` : rulesTag());
}
const recordKey = record => hashOf(JSON.stringify(record));
// The row of one line: [line, key, invalid, record] or, with heavy fields, [line, key, invalid, record, from, to, names]; invalid is null
// when the verdict is not the index's to give, from and to are the bytes of the line in the file.
function rowOf(text, line, from, to) {
  const record = textSafe.parseJsonUnique(text), canonical = JSON.stringify(record);
  const row = [line, hashOf(canonical), canonical.includes(JUDGED_LIVE) ? null : kernel.validateRecord(record).length > 0, record];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return row;
  const heavy = Object.keys(record).filter(k => JSON.stringify(record[k]).length > HEAVY_CHARS);
  if (heavy.length) { row[3] = { ...record, ...Object.fromEntries(heavy.map(k => [k, null])) }; row.push(from, to, heavy); }
  return row;
}
const validRow = r => Array.isArray(r) && (r.length === 4 || r.length === 7 && Number.isSafeInteger(r[4]) && Number.isSafeInteger(r[5]) && Array.isArray(r[6]))
  && Number.isSafeInteger(r[0]) && typeof r[1] === 'string' && (r[2] === null || typeof r[2] === 'boolean');
const validValue = v => Boolean(v) && Number.isSafeInteger(v.bytes) && Number.isSafeInteger(v.lines) && typeof v.sha256 === 'string' && Array.isArray(v.rows) && v.rows.every(validRow);
// What the bytes of one journal give, as readJournalOnce reads them; undefined for bytes it refuses. bytes, lines and sha256 name the part
// that ends with an LF: a later state of the file that starts with those bytes keeps its rows.
function deriveJournal(bytes, previous, appendOnly) {
  const whole = bytes.lastIndexOf(0x0a) + 1, body = appendOnly ? bytes.subarray(0, whole) : bytes;
  const earlier = previous && previous.bytes > 0 && previous.bytes <= whole ? previous : null, hash = crypto.createHash('sha256').update(bytes.subarray(0, earlier ? earlier.bytes : 0));
  const kept = earlier && hash.copy().digest('hex') === earlier.sha256 ? earlier : null;
  const rest = kept ? body.subarray(kept.bytes) : body;
  if (!textSafe.decode(rest, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' }).ok) return undefined;
  const rows = kept ? kept.rows.filter(r => r[0] <= kept.lines) : [];
  let line = kept ? kept.lines : 0, from = kept ? kept.bytes : 0;
  try {
    while (from < body.length) {
      const lf = body.indexOf(0x0a, from), to = lf < 0 ? body.length : lf;
      const text = body.toString('utf8', from, to).replace(/\r$/, '');
      line++;
      if (text.trim()) rows.push(rowOf(text, line, from, to));
      from = to + 1;
    }
  } catch { return undefined; }
  return { bytes: whole, lines: whole === body.length ? line : line - 1, sha256: hash.update(bytes.subarray(earlier ? earlier.bytes : 0, whole)).digest('hex'), rows };
}
// The record of a row. The rows are shared by the calls of a process, so every caller gets a record of its own.
function recordOfRow(file, row) {
  const [, key, , record, from, to, heavy] = row;
  if (!record || typeof record !== 'object' || Array.isArray(record)) return record;
  const own = { ...record };
  let whole = null;
  const read = () => {
    if (whole) return whole;
    const bytes = Buffer.alloc(to - from), fd = fs.openSync(file, 'r');
    try { for (let at = 0, n; at < bytes.length; at += n) if (!(n = fs.readSync(fd, bytes, at, bytes.length - at, from + at))) break; } finally { fs.closeSync(fd); }
    let found;
    try { found = textSafe.parseJsonUnique(bytes.toString('utf8').replace(/\r$/, '')); } catch { found = undefined; }
    if (found === undefined || recordKey(found) !== key) throw new rs.Refusal('JOURNAL_UNREADABLE', `${path.basename(file)}: the line of an indexed record is no longer there`);
    return (whole = found);
  };
  for (const name of heavy || []) Object.defineProperty(own, name, { enumerable: true, configurable: true, get: () => read()[name] });
  return own;
}
const opened = new Map();
const segmentOf = name => /^launches-(\d{6})\d{2}(?!\d)/.exec(name)?.[1] || 'published';
// The live entries of the given journal files, in order: { record, where, key, invalid }. dir is the folder of the index documents; they
// are written there only with write. The answer and every refusal are those of readJournals over the same files.
function readIndexed(files, { appendOnly = false, dir, write = false } = {}) {
  const used = new Set(), entries = [];
  for (const file of files) {
    const abs = path.resolve(file), root = path.dirname(abs), name = `launch-journal-index-${segmentOf(path.basename(abs))}.json`;
    const at = [path.resolve(dir), root, name, appendOnly].join('\0');
    if (!opened.has(at)) opened.set(at, require('../assign/derived-index.cjs').open(root, { name, dir, schema: `launch-journal-index/1:${processRules()}`,
      maxIndexBytes: INDEX_BYTES, appendOnly, valid: validValue, derive: (bytes, _file, previous) => deriveJournal(bytes, previous, appendOnly) }));
    const index = opened.get(at);
    used.add(index);
    const value = index.get(path.basename(abs)), base = path.basename(abs);
    if (value && appendOnly) nameCutTail(abs, value.bytes);
    if (value) for (const row of value.rows) entries.push({ record: recordOfRow(abs, row), where: `${base}:${row[0]}`, key: row[1], ...(row[2] === null ? {} : { invalid: row[2] }) });
    else for (const e of readJournal(file, { appendOnly })) entries.push({ ...e, key: recordKey(e.record) });
  }
  if (write && rulesTag() === processRules()) for (const index of used) index.save();
  return entries;
}
const forgetIndexes = () => opened.clear();
// The two facts of an entry, taken from the index when it states them and from the record otherwise.
const keyOf = entry => entry.key || recordKey(entry.record);
const invalidOf = entry => typeof entry.invalid === 'boolean' ? entry.invalid : kernel.validateRecord(entry.record).length > 0;

// What a launch record IS is decided by the kernel, never by a list of this package
// (one decider). The kernel validator launch-record-validate.cjs defines four line forms: a FULL record (it
// has startedAt and NO event field) and the three event records started, finished and review. The
// schema and the event are judged by the kernel's own field predicates (kernel.FIELDS), so every form
// the kernel accepted before this package stays accepted: a record without an event is a full record,
// never an invalid one. A record is invalid only when it is not an object, carries another schema,
// carries an event outside the kernel's events, or has no launchId (the kernel reader launches() has
// always skipped those). The reason is a closed code; refresh prints it with the first line it hit.
function launchRecordProblem(rec) {
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return { code: 'NOT_OBJECT', detail: 'the line is not a JSON object' };
  const [isSchema, schemaForm] = kernel.FIELDS.schema;
  if (!isSchema(rec.schema)) return { code: 'SCHEMA', detail: `schema ${foreignTag(rec.schema)} is not ${schemaForm}` };
  if (Object.hasOwn(rec, 'event')) {
    const [isEvent, eventForm] = kernel.FIELDS.event;
    if (!isEvent(rec.event)) return { code: 'EVENT', detail: `event ${foreignTag(rec.event)} is not one of ${eventForm}` };
  }
  if (typeof rec.launchId !== 'string' || !rec.launchId) return { code: 'LAUNCH_ID', detail: 'the record names no launchId' };
  // The numbers of a record (wall time, instants, exit code, tokens) are judged in ONE place,
  // measure.cjs measureLaunch, where an invalid field makes its own measure null with a named reason.
  return null;
}

// A foreign value in an invalid line is never echoed. The output names its type,
// its length and a short hash, so two reports can be compared without the text itself leaving the journal.
function foreignTag(value) {
  const text = typeof value === 'string' ? value : String(JSON.stringify(value));
  const hash = crypto.createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12);
  const kind = typeof value === 'string' ? `text of ${value.length} characters` : `a ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value} value`;
  return `(${kind}, sha256:${hash})`;
}


module.exports = { READ_WAITS_MS, defaultJournals, readJournal, readJournals, readIndexed, forgetIndexes, ruleFiles, keyOf, invalidOf, launchRecordProblem };
