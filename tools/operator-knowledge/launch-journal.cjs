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

// A journal is appended to by the wrapper of every seat while other launches read it. An append during a read is not a
// damaged journal (farm run adv30f: the route gate of a launch refused LAUNCH_EVIDENCE_UNREADABLE while a seat appended
// its record): a read the file changed under (read-unverified of the guarded read) and a last line that is still being
// written (no line end, and not valid UTF-8 or JSON) are read again after a short wait, each time by the full guarded
// read. Any other refusal, and a state still there after the last wait, is refused as before.
const READ_WAITS_MS = Object.freeze([25, 50, 100, 200, 400]);
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
// One guarded read -> { entries } or { refusal, inFlight }.
function readJournalOnce(abs, read) {
  const guarded = read(path.parse(abs).root, abs);
  if (!guarded.ok) return { refusal: new rs.Refusal('JOURNAL_UNREADABLE', `${guarded.reason}: ${guarded.detail}`), inFlight: guarded.reason === 'read-unverified' };
  const open = guarded.bytes.length > 0 && guarded.bytes[guarded.bytes.length - 1] !== 0x0a;
  const decoded = textSafe.decode(guarded.bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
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
  for (let attempt = 0; ; attempt++) {
    const got = readJournalOnce(abs, read);
    if (got.entries) return got.entries;
    if (!got.inFlight || attempt >= READ_WAITS_MS.length) throw got.refusal;
    sleep(READ_WAITS_MS[attempt]);
  }
}

function readJournals(files) {
  const entries = [];
  for (const file of files) entries.push(...readJournal(file));
  return entries;
}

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


module.exports = { READ_WAITS_MS, defaultJournals, readJournal, readJournals, launchRecordProblem };
