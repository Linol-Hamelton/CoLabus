'use strict';
// Every terminal launch uses the canonical writer. Identity observations remain
// accounting facts; the advisory projection never treats a failed run as proof.
function writeCompletion(fields, options = {}) {
  const writer = options.writer || require('../../.ai/bin/launch-record.cjs');
  const failureClass = fields.failureClass || (fields.exitCode === 0 ? undefined : 'UNKNOWN');
  return writer.writeLaunchRecord({ ...fields, failureClass }, options);
}
// The word of a wrapper on the seat of its launch: the first part of the note of its row, so no cut of a long note removes it. Only the
// row of a wrapper carries one, and every row a wrapper writes at the end of a launch carries one: the word is what makes a row the row of
// the wrapper (a reader never finds that row by a time). Started: the wrapper saw a seat start. Not started: none started, and the wrapper
// would have seen a start or was told by its launcher that nothing started. Unseen: the wrapper has no way to see a start of this launch.
const SEAT_STARTED = 'seat-started', SEAT_NOT_STARTED = 'seat-not-started', SEAT_UNSEEN = 'seat-start-unseen';
const SEAT_WORD = new RegExp(`^(${SEAT_STARTED}|${SEAT_NOT_STARTED}|${SEAT_UNSEEN})(?:;|$)`);
// The route a wrapper names in its row: the last route on which it saw a client of the launch start (client:model, the closed grammar of
// a seat route). The end of the launch belongs to that route, also when the launcher was stopped before it wrote a row of that route.
const SEAT_ROUTE = /(?:^|; )seat-route=([a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._:/-]{0,127})(?:;|$)/;
// What a note says of the launch when it is the note of a wrapper row: { started: true | false | null, route: 'client:model' | null },
// or null for the note of any other row.
function wrapperSaid(note) {
  const word = SEAT_WORD.exec(typeof note === 'string' ? note : '');
  return word && { started: word[1] === SEAT_STARTED ? true : word[1] === SEAT_NOT_STARTED ? false : null, route: SEAT_ROUTE.exec(note)?.[1] || null };
}
// A frame asks which launches measure its work. A specialist producing an
// artifact uses writer outcomes. Critique and review use reader outcomes.
// Keep the narrower launch vocabulary separate: a frame is no proof of a start.
const FRAME_GROUP = Object.freeze({
  implementer: 'writing', fixer: 'writing', architect: 'writing', researcher: 'writing', drafter: 'writing', synthesiser: 'writing',
  reviewer: 'reading', certifier: 'reading', critic: 'reading',
  'code-scout': 'writing', 'invariant-checker': 'writing', prover: 'writing', structurer: 'writing',
  'text-embedder': 'writing', reranker: 'writing', 'long-context-reader': 'writing', 'ocr-reader': 'writing',
  'page-parser': 'writing', 'screen-parser': 'writing', 'image-analyst': 'writing', 'background-remover': 'writing',
  upscaler: 'writing', 'image-vectorizer': 'writing', 'image-generator': 'writing', 'video-generator': 'writing',
  'speech-recognizer': 'writing', 'speaker-diarizer': 'writing', 'speech-synthesizer': 'writing', translator: 'writing',
  author: 'writing', 'pre-review': 'reading', 'pre-reviewer': 'reading',
});
function frameGroup(role) {
  if (typeof role !== 'string' || !Object.hasOwn(FRAME_GROUP, role)) {
    throw Object.assign(Error('outcome-role-unknown'), { code: 'outcome-role-unknown' });
  }
  return FRAME_GROUP[role];
}
// The wrapper can know the accounting group without observing an author start.
// Keep it in the structured prefix, independent of the free text and the proof fields.
// Direct client records and older wrappers carry the group through their launch role.
function countGroup(record, start = record) {
  const stated = /^seat-(?:started|not-started|start-unseen); seat-group=(writing|reading)(?:;|$)/.exec(record?.note || '');
  if (stated && record.wrapperLaunchId) return stated[1];
  const role = record?.launchRole || start?.launchRole || start?.role;
  if (['author', 'fixer', 'implementer', 'certifier', 'reviewer', 'pre-review', 'pre-reviewer'].includes(role)) return frameGroup(role);
  return undefined;
}
// Preserve the observation, group, last route and end ahead of long diagnostics.
function wrapperRow({ name, startedAt, launchRole, seatStarted = null, seatRoute = null, seatEnd = null, notes = [] }) {
  const word = seatStarted === true ? SEAT_STARTED : seatStarted === false ? SEAT_NOT_STARTED : SEAT_UNSEEN;
  const group = countGroup({ launchRole });
  const prefix = group ? [word, `seat-group=${group}`] : [word];
  const clean = notes.map(require('../../.ai/bin/launch-record.cjs').noteOf);
  const route = 'seat-route=' + seatRoute;
  const whole = seatStarted === true && SEAT_ROUTE.exec(route)?.[1] === seatRoute;
  if (whole) prefix.push(route);
  if (seatEnd) prefix.push(`seat-end=${seatEnd.class}${seatEnd.refusal ? ` refusal=${seatEnd.refusal.code || seatEnd.refusal}` : ''}`);
  return { wrapperLaunchId: `${name}@${startedAt}`, note: [...prefix, ...clean.filter(Boolean)].join('; ') };
}
module.exports = { countGroup, frameGroup, writeCompletion, wrapperRow, wrapperSaid };
