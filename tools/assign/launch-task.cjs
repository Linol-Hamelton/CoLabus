'use strict';
// The intake and bridge use one closed task projection, including conservative uncertainty floors.
const selection = require('./selection-policy.cjs');
function taskOf(frame, context = {}) {
  const proposed = context.classified || {}, d = context.descriptor || {};
  const kind = { implementer: frame.domain === 'D-DOC' ? 'document' : 'author', fixer: 'fix-round', reviewer: 'pre-review', certifier: 'certify', architect: 'design' }[frame.role];
  const task = { ...proposed, packageId: 'launch-intake', kind: proposed.kind || kind,
    ...(context.paths?.length ? { paths: context.paths } : {}), riskClass: frame.riskClass, files: frame.pathCount,
    ...(selection.FACTORS.every(k => Number.isInteger(frame.complexity?.[k])) ? { complexity: frame.complexity } : {}),
    ...Object.fromEntries(['failedRounds', 'verdicts', 'defectClasses', 'unknowns', 'verification', 'superImportant']
      .filter(k => Object.hasOwn(d, k)).map(k => [k, d[k]])),
    coupling: proposed.coupling !== undefined ? proposed.coupling : frame.complexity?.coupling };
  if (!context.paths?.length) delete task.paths;
  // A checked round kind and its estimate (tools/assign/round-kind.cjs) reach the tier rule; an unchecked one never does.
  if (frame.roundKind?.check === 'ok') Object.assign(task, { roundKind: frame.roundKind.kind, volume: frame.roundKind.volume?.files ?? null });
  if (!task.kind) delete task.kind;
  const uncertain = (frame.unknown || []).some(s => s !== 'score-unknown-independentJudgement' && /invalid|input-unknown|diff-unknown|^score-unknown-/.test(s));
  // Only a kernel path of the scope takes the kernel floor (round tfa9); without a scope class A may hold it.
  const policy = selection.loadPolicy().obj, risk = require('../../docs/ops/risk-class.cjs'), { kernelPathOf } = require('./task-classifier.cjs');
  const ctx = { manifest: new Set(policy.manifestOwned) };
  const kernel = context.paths?.length ? context.paths.some(p => kernelPathOf(risk.classifyPath(p, ctx), policy.taskPolicy.kernelPaths)) : frame.riskClass === 'A';
  const roundTier = context.roundTier || require('./complexity.cjs').rubricTier(frame.complexity || {}, {
    certification: frame.role === 'certifier', kernel: ['implementer', 'fixer'].includes(frame.role) && kernel });
  const floor = /^T[1-9]$/.test(roundTier || '') ? Number(roundTier.slice(1)) : 1;
  task.tierFloor = Math.max(floor, uncertain ? selection.loadPolicy().obj.taskPolicy.unknownTier : 1);
  return task;
}
module.exports = { taskOf };
