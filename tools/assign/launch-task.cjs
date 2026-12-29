'use strict';
// The intake and bridge share one closed task projection with neutral unknown factors.
const selection = require('./selection-policy.cjs');
const { CHILD } = selection;
function taskOf(frame, context = {}) {
  const proposed = context.classified || {}, d = context.descriptor || {};
  const final = frame.tier !== undefined;
  // Serialized frames can carry neutral 0 or the historical projection 2.
  // Neither is a known observation when the frame names the factor unknown.
  const scores = final ? Object.fromEntries(selection.FACTORS.map(k => [k,
    frame.round?.factors?.[k] === null || frame.unknown.includes(`score-unknown-${k}`) ? null : frame.complexity?.[k]])) : frame.complexity;
  const kind = { implementer: frame.domain === 'D-DOC' ? 'document' : 'author', fixer: 'fix-round', reviewer: 'pre-review', certifier: 'certify', architect: 'design' }[frame.role];
  const task = { ...proposed, packageId: 'launch-intake', kind: proposed.kind || kind,
    ...(context.paths?.length ? { paths: context.paths } : {}), riskClass: frame.riskClass, files: frame.pathCount,
    ...(selection.FACTORS.every(k => Number.isInteger(scores?.[k]) || final && scores?.[k] === null) ? { complexity: scores } : {}),
    ...Object.fromEntries(['failedRounds', 'verdicts', 'defectClasses', 'unknowns', 'verification', 'superImportant']
      .filter(k => Object.hasOwn(d, k)).map(k => [k, d[k]])),
    coupling: final && scores?.coupling === null ? null : proposed.coupling ?? scores?.coupling };
  if (!context.paths?.length) delete task.paths;
  // A checked round kind and its estimate (tools/assign/round-kind.cjs) reach the tier rule; an unchecked one never does.
  if (frame.roundKind?.check === 'ok') Object.assign(task, { roundKind: frame.roundKind.kind, volume: frame.roundKind.volume?.files ?? null });
  if (!task.kind) delete task.kind;
  // Intake supplies the round tier before the final frame exists. Every later
  // consumer keeps that frame's final tier and unknowns, including its penalty.
  // Neutral numeric factors cannot recover which observations were missing.
  const roundTier = frame.tier ?? context.roundTier;
  const floor = /^T[1-9]$/.test(roundTier || '') ? Number(roundTier.slice(1)) : 1;
  task.tierFloor = floor;
  if (frame.tier !== undefined) task.frameUnknown = [...frame.unknown];
  if (context.descriptorFacts?.status === 'loaded' && context.descriptorFacts.source === 'selection-intake-child/1') task[CHILD] = true;
  return task;
}
module.exports = { taskOf, CHILD };
