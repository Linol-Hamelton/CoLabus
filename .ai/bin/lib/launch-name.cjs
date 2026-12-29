'use strict';
// One filename grammar for wrapper launches and their persisted identity.
const MAX_NAME_LENGTH = 64;
function launchNameProblem(name) {
  if (typeof name !== 'string' || !name) return '--name must not be empty';
  if (name.length > MAX_NAME_LENGTH) return `--name is longer than ${MAX_NAME_LENGTH} characters`;
  // Require the whole field: a line separator or a trailing control is never part of a filename.
  if (!/^[A-Za-z0-9._-]+(?![\s\S])/.test(name)) return '--name may contain letters, digits, dot, dash and underscore only';
  if (name.startsWith('.')) return '--name must not start with a dot';
  if (name.endsWith('.')) return '--name must not end with a dot';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(name)) return '--name must not be a reserved Windows device name (con, prn, aux, nul, com1-9, lpt1-9)';
  return null;
}
// The outcome line of a launch: one whole line LAUNCH-RESULT started|refused NAME DETAIL. The last such line naming exactly this
// launch decides, so an outcome of another name, a prose mention or a frame without its detail never ends a wait (lot6p F1, F3).
// A line longer than MAX_OUTCOME_LINE characters is no frame for any reader (lot11x F3); the wrapper's own line stays under 200.
const MAX_OUTCOME_LINE = 4096;
function launchOutcome(text, name) {
  let found = null;
  for (const line of String(text).replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (line.length > MAX_OUTCOME_LINE) continue;
    // Only the canonical filename and detail tokens emitted by the wrapper: whitespace, controls, markup and Unicode are not fields.
    const m = /^LAUNCH-RESULT (started|refused) ([A-Za-z0-9._-]+) ([A-Za-z0-9._:/=-]+)(?![\s\S])/.exec(line);
    if (m && m[2] === name && !launchNameProblem(m[2])) found = { state: m[1], detail: m[3], line };
  }
  return found;
}
// The readers refuse a launch output "from the future" by its file time, and a file time and the process clock are two clock sources
// of one host: a file written just now may carry a time ahead of Date.now() (measured on Windows: up to 2 ms; one clock tick is 16 ms).
// This much lead is still "now" for them (lot11x F2).
const FILE_CLOCK_SLACK_MS = 50;

// The lines a launcher writes before or instead of a wrapper record. A refusal of the shared launch preflight (the host registry or
// the child admission) is one of them; the LAUNCH-RESULT outcome line counts only as one whole frame naming the launch (launchOutcome).
const REFUSAL = /^(LAUNCH REFUSED.*|PROBLEM .*|SEAT-FAILOVER REFUSED.*|ROUTE-GATE REFUSED.*|CHILD PREFLIGHT REFUSED.*|CLIENT REGISTRY REFUSED.*|FA-CERT_ROUTE_REFUSED.*|PROXY_DOWN.*)$/m;
// The class of a launch output that holds such a line; call is the text of the client call beside it, when there is one.
function classify(text, call) {
  if (text.includes('PROXY_DOWN')) return 'PROXY_DOWN';
  if (text.includes('no live claim')) return 'NO-CLAIM';
  if (text.includes('PIN_HTML_REFUSED')) return 'HTML-IN-TASK';
  if (text.includes('invalid-route-or-family') || (text.toLowerCase().includes('independence') && text.toLowerCase().includes('refus'))) return 'INDEPENDENCE';
  if (text.includes('PREFLIGHT_FAIL') || String(call).includes('PREFLIGHT_FAIL')) return 'PREFLIGHT-HEAD';
  if (/at capacity|Eligibility check failed|EOF|ECONNRESET|ETIMEDOUT|ENOTFOUND|429|quota|exhausted/i.test(`${call || ''}${text || ''}`)) return 'PROVIDER';
  return 'GATE';
}

const FIXES = Object.freeze({
  MISSING_FOOTER: 'Add the required Task-End footer to the task file',
  INVALID_FOOTER: 'Use the required Task-End footer format and completion token',
  DUPLICATE_FOOTER: 'Keep one Task-End footer at the end of the task file',
  // The value sits on its own line: a key ending in TOKEN followed by a quoted text has the shape of a secret for product gate b.
  WRONG_FOOTER_TOKEN:
    'Correct the Task-End footer to match the seat completion token',
  ANGLE_BRACKET: 'Remove angle brackets flagged by task lint',
  'HTML-IN-TASK': 'Remove angle brackets flagged by task lint',
  AMPERSAND_ENTITY: 'Remove the entity flagged by task lint',
  'P-DECISIONS': 'Deliver the approved decisions channel to the reader',
  'P-JOURNAL': 'Record and commit the author journal and its evidence',
  'P-AUTHOR-RECEIPT': 'Obtain the author receipt for the exact candidate head',
  'VERIFY-TIMEOUT': 'Check the wrapper process and spawn proof before relaunching',
  'VERIFY-DEAD': 'Check the wrapper terminal and launcher output before relaunching',
  SPAWN_FAILED: 'Check the configured launcher executable and its permissions',
  NO_SEAT_SPAWN: 'Check the launcher output and restore seat spawn proof before relaunching',
  PROXY_DOWN: 'Restore the local proxy and repeat the launch admission checks',
  SLOT_TIMEOUT: 'Wait for a seat slot and repeat the launch admission checks',
  PRECERT: 'Resolve the refusing precert facts on the exact candidate head',
  HEAD_MOVED: 'Repin the launch to the agreed candidate head',
  CLIENT_REGISTRY_CHANGED: 'Repeat preflight with the current client registry',
  ROUTE_REFUSED: 'Resolve the route gate refusal before launching again',
});
const TRANSIENT = new Set(['PROXY_DOWN', 'SLOT_TIMEOUT']);
const CLASS = /^[A-Z][A-Z0-9_-]{1,63}$/;
const REFUSAL_SUFFIX = '.launch-refusal.json';

function refusalDetails(code, text = '') {
  const classes = Object.keys(FIXES).filter(key => new RegExp(`(?:^|[^A-Z0-9_-])${key}(?=$|[^A-Z0-9_-])`).test(text));
  const specific = classes.filter(key => !TRANSIENT.has(key) && key !== 'PRECERT');
  const reason = specific[0] || (CLASS.test(code || '') ? code : 'LAUNCH_REFUSED');
  const named = specific.length ? specific : [reason];
  return { class: reason, classes: named, fix: named.map(key => Object.hasOwn(FIXES, key) ? FIXES[key] : 'Resolve the named launch refusal and recheck admission').join('. '), retryable: TRANSIENT.has(reason) };
}

function launchOutputRefusal(text, name) {
  const outcome = launchOutcome(text, name);
  if (outcome?.state === 'started') return null;
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const verifyPrefix = `VERIFY-REFUSED ${name} `;
  const last = lines.findLast(line => line.startsWith(`VERIFY-TIMEOUT ${name} `) || line.startsWith(`VERIFY-TIMEOUT ${name}:`)
    || line.startsWith(`VERIFY-DEAD ${name} `) || line.startsWith(verifyPrefix) || line.startsWith(`${name.toUpperCase()}_PRECERT_REFUSED `)
    || /^(?:ROUTE-GATE REFUSED\b|(?:AUTHOR|READER)-LAUNCH REFUSED:|LAUNCH REFUSED:|SEAT-FAILOVER REFUSED\b|PROXY_DOWN(?:\s|$))/.test(line));
  if (!outcome && !last) return null;
  // Both forms of the start check name the class: NAME class=CLASS, as the launch wrapper prints it, and the older NAME CLASS:
  const verified = last?.startsWith(verifyPrefix) ? /^(?:class=)?([A-Z][A-Z0-9_-]+):?(?:\s|$)/.exec(last.slice(verifyPrefix.length))?.[1] : null;
  const code = outcome?.detail || verified || (last.startsWith('VERIFY-TIMEOUT') ? 'VERIFY-TIMEOUT' : last.startsWith('VERIFY-DEAD') ? 'VERIFY-DEAD'
    : last.includes('_PRECERT_REFUSED ') ? 'PRECERT' : last.startsWith('ROUTE-GATE REFUSED') ? 'ROUTE_REFUSED'
    : last.startsWith('PROXY_DOWN') ? 'PROXY_DOWN' : 'LAUNCH_REFUSED');
  return refusalDetails(code, text);
}

// Admission can fail before the wrapper owns a running record. Keep a separate, per-attempt
// terminal so a failed admission cannot replace the terminal of a live or earlier seat.
function recordRefusal({ runtime, name, startedMs, wrapperPid, source, code, lines = [], exitCode }) {
  if (launchNameProblem(name) || !runtime || !Number.isSafeInteger(startedMs)) return null;
  const fs = require('node:fs');
  const path = require('node:path');
  if (wrapperPid) {
    try {
      const current = JSON.parse(fs.readFileSync(path.join(runtime, `${name}.terminal.json`), 'utf8'));
      if (current.name === name && current.wrapperPid === wrapperPid && Date.parse(current.startedAt) >= startedMs) return null;
    } catch { /* the admission record has its own file */ }
  }
  const output = lines.join('\n');
  const detail = code ? refusalDetails(code, output) : launchOutputRefusal(output, name) || refusalDetails(null, output);
  const record = { name, status: 'REFUSED', startedAt: new Date(startedMs).toISOString(), endedAt: new Date().toISOString(),
    wrapperPid: wrapperPid || null, source, exitCode, failureClass: detail.class, refusal: detail };
  const attempt = `${name}-${startedMs}-${require('node:crypto').randomUUID()}`;
  const file = path.join(runtime, `${attempt}${REFUSAL_SUFFIX}`);
  try {
    const written = require('./path-safe.cjs').writeAtomicGuarded(file, Buffer.from(`${JSON.stringify(record)}\n`), { root: runtime });
    if (!written.ok) throw Error(written.reason || 'write refused');
    return null;
  } catch { return `LAUNCH-REFUSAL-RECORD-FAILED ${name} class=${detail.class}`; }
}

module.exports = { launchNameProblem, launchOutcome, launchOutputRefusal, REFUSAL, classify, MAX_NAME_LENGTH, MAX_OUTCOME_LINE, FILE_CLOCK_SLACK_MS, REFUSAL_SUFFIX, refusalDetails, recordRefusal };
