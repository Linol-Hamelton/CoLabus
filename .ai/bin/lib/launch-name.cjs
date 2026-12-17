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
module.exports = { launchNameProblem, launchOutcome, MAX_NAME_LENGTH, MAX_OUTCOME_LINE, FILE_CLOCK_SLACK_MS };
