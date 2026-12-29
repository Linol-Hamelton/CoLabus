'use strict';
// decompose-mode.cjs - the host assignment mode for the decomposition path (row A4 of HOST-FIXES-2.0.3).
// propose, preview, approve and children run refuse DPF_ASSIGN_DISABLED while the host declares no assignment mode: an
// absent, expired or damaged .ai/runtime/assignment-mode.json is off (tools/assign/host-mode.cjs), and off stays the
// default. declareAdvise writes the smallest declaration that lets the selection layer advise: assignment-mode/1 with
// mode advise, no assign class and a bounded expiry. It never writes mode assign and writes only where the reader of the
// host mode reads (the main checkout of the host, or the file COLABUS_ASSIGNMENT_MODE_FILE names). An existing file is
// replaced in one case only, the renewal of PROTO-DEC-0260 item 6: it is itself a whole assignment-mode/1 declaration
// of mode advise without an assign class (in force or expired) and the new term ends later than its own. Every other
// existing file (mode assign or off, a class list, assignment-mode/2, damaged, declared in the future) is never
// overwritten: the owner edits or removes it. The renewal is a compare-and-swap on a handle that shares the file with
// nobody (path-safe swapGuarded): a declaration the owner wrote before the handle was opened is read and kept, and while
// the handle is open the operating system refuses every other writer, so no write of the owner is accepted and then lost.
//   node .ai/bin/protocol-decompose.cjs mode advise --by NAME [--days N]
const fs = require('node:fs');
const path = require('node:path');
const pathSafe = require('./path-safe.cjs');

const MODE_REL = '.ai/runtime/assignment-mode.json';
const GUIDE = 'docs/ops/DECOMPOSE-PLANNER-GUIDE.md';
const MAX_DAYS = 7;
const BY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

// What a host that meets DPF_ASSIGN_DISABLED does, in one line of the refusal.
const HINT = `declare advise mode with: node .ai/bin/protocol-decompose.cjs mode advise --by NAME (writes ${MODE_REL} of the main checkout of the host, or the file COLABUS_ASSIGNMENT_MODE_FILE names; a full kernel install or update creates the absent default file in advise mode; see ${GUIDE} section 2)`;

const hostMode = () => require('../../../tools/assign/host-mode.cjs');

// The declaration of advise mode at `now` for `days` days: the closed form the reader of the host mode validates.
function adviseDeclaration(by, days, now) {
  const declaredAt = new Date(now).toISOString();
  return { schema: 'assignment-mode/1', mode: 'advise', declaredBy: by, declaredAt, expiresAt: new Date(now + days * DAY_MS).toISOString(), assignClasses: [] };
}

// The stored declaration when it is one this tool may renew: a whole assignment-mode/1 document (the closed form of the
// reader, checked at its own declaration time so an expired term still reads) of mode advise, without an assign class,
// declared no later than now. { value, sha256 } or null; an unreadable, damaged, assign, off or version 2 file is null.
function storedAdvise(reader, file, now) {
  try {
    const doc = require('../../../tools/assign/selection-policy.cjs').readInput(file, 'assignment-mode');
    const at = Date.parse(doc.obj?.declaredAt);
    const value = reader.validate(doc.obj, at);
    return value.mode === 'advise' && value.assignClasses.length === 0 && at <= now ? { value, sha256: doc.sha256 } : null;
  } catch { return null; }
}

// { ok, file, value[, renewed] } or { ok: false, code, detail }. env is the environment the reader of the host mode
// resolves with. renewed names who declared the replaced declaration, when, and the end of its term.
function declareAdvise({ by, days = MAX_DAYS, now = Date.now(), env = process.env } = {}) {
  if (typeof by !== 'string' || !BY.test(by)) return { ok: false, code: 'USAGE', detail: '--by is a name of letters, digits and . _ - (at most 80)' };
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) return { ok: false, code: 'USAGE', detail: `--days is a whole number from 1 to ${MAX_DAYS}` };
  const reader = hostMode();
  const file = reader.resolveFile(undefined, undefined, env);
  if (!file) return { ok: false, code: 'MODE_PATH', detail: `the reader of the host mode accepts no file here (${MODE_REL} of the main checkout, or an absolute COLABUS_ASSIGNMENT_MODE_FILE outside another checkout)` };
  const value = adviseDeclaration(by, days, now);
  reader.validate(value, now);
  const dir = path.dirname(file), base = path.parse(dir).root;
  // Only the last folder (.ai/runtime of a fresh checkout) is made; a host without .ai is not a host.
  if (!fs.existsSync(dir)) {
    if (!fs.existsSync(path.dirname(dir))) return { ok: false, code: 'MODE_PATH', detail: 'the folder above the declaration does not exist' };
    const made = pathSafe.mkdirGuarded(path.dirname(dir), dir);
    if (!made.ok) return { ok: false, code: 'MODE_PATH', detail: `the folder of the declaration cannot be made (${made.reason})` };
  }
  const g = pathSafe.realInside(base, file, { refuseHardlinks: true });
  if (!g.ok) return { ok: false, code: 'MODE_PATH', detail: `the declaration path is refused (${g.reason})` };
  if (g.exists) {
    const seen = reader.read(file, now, { env });
    const prior = storedAdvise(reader, file, now);
    if (!prior) return { ok: false, code: 'MODE_EXISTS', detail: `a declaration exists (mode ${seen.mode}, ${seen.reason}); it is not a whole advise declaration without an assign class, so it is never overwritten: the owner edits or removes it` };
    if (Date.parse(prior.value.expiresAt) >= Date.parse(value.expiresAt)) return { ok: false, code: 'MODE_EXISTS', detail: `the advise declaration already lasts to ${prior.value.expiresAt}; a renewal never shortens it` };
    // The renewal replaces the bytes it judged: a file that changed since is never written over, here and again by the
    // swap on its exclusive handle (expectSha256). No file is ever renamed over the declaration.
    const changed = { ok: false, code: 'MODE_EXISTS', detail: 'the declaration changed while the command ran; it is never overwritten' };
    const again = storedAdvise(reader, file, now);
    if (!again || again.sha256 !== prior.sha256) return changed;
    const wrote = pathSafe.swapGuarded(dir, file, Buffer.from(`${JSON.stringify(value, null, 2)}\n`), { expectSha256: prior.sha256 });
    if (!wrote.ok && wrote.reason === 'target-changed') return changed;
    if (!wrote.ok && wrote.reason === 'target-busy') return { ok: false, code: 'MODE_PATH', detail: `another program holds the declaration open (${wrote.detail}); nothing was written, close it and run the command again` };
    if (!wrote.ok) return { ok: false, code: 'MODE_PATH', detail: `the renewal cannot be written (${wrote.reason})` };
    const back = reader.read(file, now, { env });
    if (back.mode !== 'advise') return { ok: false, code: 'MODE_PATH', detail: `the renewed declaration reads as ${back.mode} (${back.reason})` };
    return { ok: true, file, value, renewed: { declaredBy: prior.value.declaredBy, declaredAt: prior.value.declaredAt, expiresAt: prior.value.expiresAt } };
  }
  // wx: a file that appeared since the check is never written over. On Windows the new file is shared with nobody until
  // it is whole (UV_FS_O_EXLOCK, as in path-safe swapGuarded), so no other writer gets between the create and the write.
  let fd;
  try { fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (process.platform === 'win32' ? 0x10000000 : 0)); } catch { return { ok: false, code: 'MODE_EXISTS', detail: 'a declaration appeared while the command ran; it is never overwritten' }; }
  try { fs.writeSync(fd, `${JSON.stringify(value, null, 2)}\n`); } finally { fs.closeSync(fd); }
  const back = reader.read(file, now, { env });
  if (back.mode !== 'advise') return { ok: false, code: 'MODE_PATH', detail: `the written declaration reads as ${back.mode} (${back.reason})` };
  return { ok: true, file, value };
}

function main(argv, io) {
  const bad = detail => { io.err(`DECOMPOSE-USAGE ${detail}\n`); io.err('usage: protocol-decompose.cjs mode advise --by NAME [--days N]\n'); return 2; };
  if (argv[0] !== 'advise') return bad('mode takes advise: the decomposition tool never declares assign or off');
  const opts = {};
  for (let i = 1; i < argv.length; i += 2) {
    const k = argv[i], v = argv[i + 1];
    if (!['--by', '--days'].includes(k) || Object.hasOwn(opts, k) || v === undefined || v.startsWith('--')) return bad(`mode advise takes --by NAME and --days N once each (${k})`);
    opts[k] = v;
  }
  if (!opts['--by']) return bad('mode advise needs --by NAME');
  if (opts['--days'] !== undefined && !/^[1-9][0-9]?$/.test(opts['--days'])) return bad(`--days is a whole number from 1 to ${MAX_DAYS}`);
  const out = declareAdvise({ by: opts['--by'], days: opts['--days'] === undefined ? MAX_DAYS : Number(opts['--days']) });
  if (out.code === 'USAGE') return bad(out.detail);
  if (!out.ok) { io.err(`DECOMPOSE-REFUSED ${out.code} mode: ${out.detail}\n`); return 1; }
  if (out.renewed) io.out(`DECOMPOSE-MODE-RENEWED mode=advise expiresAt=${out.value.expiresAt} declaredBy=${out.value.declaredBy} declaredAt=${out.value.declaredAt} assignClasses=0 previousDeclaredBy=${out.renewed.declaredBy} previousDeclaredAt=${out.renewed.declaredAt} previousExpiresAt=${out.renewed.expiresAt}\n`);
  else io.out(`DECOMPOSE-MODE-DECLARED mode=advise expiresAt=${out.value.expiresAt} declaredBy=${out.value.declaredBy} assignClasses=0\n`);
  return 0;
}

module.exports = { declareAdvise, adviseDeclaration, main, HINT, MODE_REL, GUIDE, MAX_DAYS, OPTIONS: Object.freeze(['--by', '--days']) };
