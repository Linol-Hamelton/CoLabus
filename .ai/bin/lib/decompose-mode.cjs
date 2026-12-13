'use strict';
// decompose-mode.cjs - the host assignment mode for the decomposition path (row A4 of HOST-FIXES-2.0.3).
// propose, preview, approve and children run refuse DPF_ASSIGN_DISABLED while the host declares no assignment mode: an
// absent, expired or damaged .ai/runtime/assignment-mode.json is off (tools/assign/host-mode.cjs), and off stays the
// default. declareAdvise writes the smallest declaration that lets the selection layer advise: assignment-mode/1 with
// mode advise, no assign class and a bounded expiry. It never writes mode assign, never overwrites a file that exists
// (expired or damaged included: the owner edits or removes it) and writes only where the reader of the host mode reads
// (the main checkout of the host, or the file COLABUS_ASSIGNMENT_MODE_FILE names).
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

// { ok, file, value } or { ok: false, code, detail }. env is the environment the reader of the host mode resolves with.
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
    return { ok: false, code: 'MODE_EXISTS', detail: `a declaration exists (mode ${seen.mode}, ${seen.reason}); it is never overwritten: the owner edits or removes it` };
  }
  // wx: a file that appeared since the check is never written over.
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch { return { ok: false, code: 'MODE_EXISTS', detail: 'a declaration appeared while the command ran; it is never overwritten' }; }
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
  io.out(`DECOMPOSE-MODE-DECLARED mode=advise expiresAt=${out.value.expiresAt} declaredBy=${out.value.declaredBy} assignClasses=0\n`);
  return 0;
}

module.exports = { declareAdvise, adviseDeclaration, main, HINT, MODE_REL, GUIDE, MAX_DAYS, OPTIONS: Object.freeze(['--by', '--days']) };
