'use strict';
const path = require('node:path');
const io = require('./io.cjs');
const selection = require('./selection-policy.cjs');
const risk = require('../../docs/ops/risk-class.cjs');
const { KINDS, validateDimensionPair, validateAnnotations, kernelPathOf } = require('./task-classifier.cjs');
const LEGACY_KINDS = ['author', 'pre-review'];
const ALL_KINDS = [...new Set([...KINDS, ...LEGACY_KINDS])];
const KEYS = ['packageId', 'kind', 'paths', 'files', 'lines', 'riskClass', 'failedRounds', 'verdicts', 'defectClasses', 'unknowns', 'verification', 'coupling', 'superImportant', 'complexity', 'dimension', 'dimensionSource', 'dimensions', 'classifier', 'classifierDisagreements', 'tierFloor', 'frameUnknown', 'roundKind', 'volume'];
const VERDICTS = ['PASS', 'FAIL', 'BLOCKED', 'RECOMMENDATION'];
function rubricScore(scores, selectionPolicy) {
  const p = selectionPolicy.taskPolicy;
  return p.sumTiers[p.factors.reduce((n, k) => n + scores[k], 0)];
}
const factorKnown = v => Number.isInteger(v) && v >= 0 && v <= 2;
// Uncertainty adds bounded steps, but cannot create T9 without known T9 facts.
function uncertainTier(base, count, policy) {
  return Math.max(base, Math.min(8, base + Math.min(count, policy.unknownPenaltyMax ?? 1)));
}
function rubric(scores, selectionPolicy) {
  const p = selectionPolicy.taskPolicy;
  if (scores != null && (typeof scores !== 'object' || Array.isArray(scores) || p.factors.some(k => scores[k] != null && !factorKnown(scores[k])))) io.fail('complexity-score-invalid');
  const unknown = p.factors.filter(k => !factorKnown(scores?.[k]));
  const neutral = Object.fromEntries(p.factors.map(k => [k, factorKnown(scores?.[k]) ? scores[k] : 0]));
  return { scores: neutral, unknown, tier: uncertainTier(rubricScore(neutral, selectionPolicy), unknown.length, p) };
}
// Shared rubric for launch intake and structured assignment. Missing is unknown.
function rubricTier(scores, flags = {}, selectionPolicy = selection.loadPolicy().obj) {
  const p = selectionPolicy.taskPolicy;
  const result = rubric(scores, selectionPolicy);
  return `T${Math.max(result.tier,
    result.scores.protectedPaths > 0 ? p.hardFloors.protected : 1,
    flags.certification ? p.hardFloors.certification ?? 1 : 1, flags.kernel ? p.hardFloors.kernel ?? 1 : 1)}`;
}
function complexity(task, selectionPolicy = selection.loadPolicy().obj) {
  const policy = selectionPolicy.taskPolicy;
  io.fields(task, KEYS, ['packageId']); io.publicValue(task);
  if (!io.id(task.packageId)) io.fail('package-id-invalid');
  validateDimensionPair(task.dimension, task.dimensionSource);
  validateAnnotations(task);
  const features = [], add = (feature, value, tier, reason) => features.push({ feature, value: value ?? null, tier, reason });
  const unknowns = [];
  const unknown = key => { unknowns.push(key); add(key, null, 1, 'unknown-neutral'); };
  if (task.tierFloor !== undefined) {
    if (!Number.isInteger(task.tierFloor) || task.tierFloor < 1 || task.tierFloor > 9) io.fail('tier-floor-invalid');
    add('tierFloor', task.tierFloor, task.tierFloor, 'launch-frame-floor');
  }
  if (task.frameUnknown !== undefined && (task.tierFloor === undefined || !Array.isArray(task.frameUnknown)
      || task.frameUnknown.length > 10000 || !task.frameUnknown.every(v => typeof v === 'string'))) io.fail('frame-unknown-invalid');
  const missing = key => task[key] === null || task[key] === undefined;
  const numeric = key => {
    if (missing(key)) { unknown(key); return false; }
    if (!io.count(task[key])) io.fail('feature-number-invalid'); return true;
  };
  if (missing('kind')) unknown('kind');
  else { if (!ALL_KINDS.includes(task.kind)) io.fail('kind-invalid'); add('kind', task.kind, task.kind === 'design' ? policy.designTier : 1, 'task-kind'); }
  // Volume is metadata only. Absence never adds uncertainty or changes a tier.
  for (const key of ['files', 'lines']) if (!missing(key) && !io.count(task[key])) io.fail('feature-number-invalid');
  if (missing('complexity')) {
    unknown('complexity');
    for (const f of policy.factors) unknown(`complexity.${f}`);
  }
  else {
    io.fields(task.complexity, policy.factors, []);
    const result = rubric(task.complexity, selectionPolicy);
    for (const f of result.unknown) unknown(`complexity.${f}`);
    add('complexity', result.scores, rubricScore(result.scores, selectionPolicy), 'six-factor-rubric');
    if (result.scores.protectedPaths > 0) add('protectedPaths', true, policy.hardFloors.protected, 'protected-floor');
  }
  if (task.kind === 'certify' && policy.hardFloors.certification !== undefined) add('certification', true, policy.hardFloors.certification, 'certification-floor');
  let pathRisk = null;
  if (missing('paths')) unknown('paths');
  else {
    if (!Array.isArray(task.paths) || !task.paths.length || task.paths.length > 10000 || new Set(task.paths.map(p => typeof p === 'string' ? p.toLowerCase() : p)).size !== task.paths.length) io.fail('paths-invalid');
    for (const p of task.paths) if (typeof p !== 'string' || p.length > 240 || !risk.normalisePath(p).ok || path.isAbsolute(p) || p.includes('\\')) io.fail('paths-invalid');
    if (!missing('files') && task.files < task.paths.length) io.fail('file-count-conflict');
    // The PRE classifier owns the path rules. Ownership is a checked manifest
    // projection inside the hashed policy, keeping the seven-input calculation pure.
    const ctx = { manifest: new Set(selectionPolicy.manifestOwned.map(p => p.toLowerCase())) };
    const rows = task.paths.map(p => risk.classifyPath(p, ctx));
    pathRisk = rows.some(r => r.cls === 'A') ? 'A' : 'B';
    // Only a kernel path takes the kernel floor; other class A paths keep the protected floor (round tfa9).
    const kernel = rows.some(r => kernelPathOf(r, policy.kernelPaths)), classFloor = policy.pathFloors[pathRisk];
    add('paths', task.paths.slice().sort(), kernel ? policy.pathFloors.kernel ?? classFloor : classFloor, kernel ? 'kernel-path-floor' : 'risk-classifier-pre');
  }
  if (missing('riskClass')) unknown('riskClass');
  else {
    if (!['A', 'B'].includes(task.riskClass)) io.fail('risk-invalid');
    // A class the known paths show already took its path floor above; the declared floor binds a class they do not show.
    // An earlier policy without kernelPaths keeps its declared floor everywhere.
    const shown = Boolean(policy.kernelPaths) && pathRisk === task.riskClass;
    add('riskClass', task.riskClass, shown ? 1 : policy.riskFloor[task.riskClass], shown ? 'risk-class-of-paths' : 'declared-risk-floor');
  }
  if (numeric('failedRounds')) add('failedRounds', task.failedRounds, Math.max(1, ...policy.failedRounds.filter(([n]) => task.failedRounds >= n).map(([, t]) => t)), 'failed-round-history');
  if (missing('verdicts')) unknown('verdicts');
  else {
    if (!Array.isArray(task.verdicts) || task.verdicts.length > 10000 || !task.verdicts.every(v => VERDICTS.includes(v))) io.fail('verdicts-invalid');
    add('verdicts', task.verdicts.slice().sort(), task.verdicts.includes('FAIL') && task.verdicts.includes('PASS') ? policy.splitTier : 1, 'verdict-split');
  }
  if (missing('defectClasses')) unknown('defectClasses');
  else {
    const ds = task.defectClasses;
    if (!Array.isArray(ds) || !ds.every(d => Number.isInteger(d) && d >= 1 && d <= 14) || new Set(ds).size !== ds.length) io.fail('defects-invalid');
    add('defectClasses', ds.slice().sort((a, b) => a - b), Math.max(1, ...policy.defects.filter(([n]) => ds.length >= n).map(([, t]) => t)), 'defect-history');
  }
  if (numeric('unknowns')) add('unknowns', task.unknowns, task.unknowns > 0 ? policy.discoveryTier : 1, 'discovery-caution');
  if (missing('verification')) unknown('verification');
  else { if (!Object.hasOwn(policy.verification, task.verification)) io.fail('verification-invalid'); add('verification', task.verification, policy.verification[task.verification], 'verification-weight'); }
  if (numeric('coupling')) add('coupling', task.coupling, Math.max(1, ...policy.coupling.filter(([n]) => task.coupling >= n).map(([, t]) => t)), 'cross-module-coupling');
  if (missing('superImportant')) unknown('superImportant');
  else { if (typeof task.superImportant !== 'boolean') io.fail('importance-invalid'); add('superImportant', task.superImportant, task.superImportant ? policy.importantTier : 1, 'owner-designation'); }
  const knownTier = Math.max(1, ...features.filter(f => f.reason !== 'unknown-neutral').map(f => f.tier));
  // A final frame already includes uncertainty. Reapplying it to the floor
  // would raise the tier on each projection. Stronger known facts still win.
  let tier = task.frameUnknown === undefined ? uncertainTier(knownTier, unknowns.length, policy) : knownTier;
  if (tier > knownTier) add('uncertainty', unknowns.slice().sort(), tier, 'unknown-penalty');
  // The round kind (an owner rule of the assignment layer): a kind of taskPolicy.roundKinds that carries its proof
  // (round-kind.cjs proven, the one rule of a discount) caps the tier at the kind's tier. No count of files, lines or bytes
  // takes part: the length of the list that proved the kind is handed to proven() and compared with nothing here, and the
  // maxFiles of the policy rows is not read, so two tasks with the same factors and the same proved kind get the same tier
  // (PROTO-DEC-0361 item 7). Certification and review keep their floors whatever the kind of the round they read; a kind
  // without a rule, or a kind whose proof is not there, changes nothing.
  if (task.roundKind !== undefined || task.volume !== undefined) {
    const kinds = require('./round-kind.cjs');
    if (!require('./round-kind.cjs').KINDS.includes(task.roundKind) || !(task.volume === null || io.count(task.volume) || task.volume === 0)) io.fail('round-kind-invalid');
    const rule = policy.roundKinds?.kinds[task.roundKind];
    if (rule && !['certify', 'review', 'pre-review', 'design'].includes(task.kind) && kinds.proven(task.roundKind, task.volume) && rule.tier < tier) {
      add('roundKind', { kind: task.roundKind, volume: task.volume }, rule.tier, 'round-kind-cap');
      tier = rule.tier;
    }
  }
  if (task.frameUnknown !== undefined) tier = Math.max(tier, task.tierFloor);
  return { schema: 'complexity/1', packageId: task.packageId, tier: `T${tier}`, riskClass: pathRisk === 'A' || task.riskClass === 'A' ? 'A' : task.riskClass ?? null,
    ...(task.dimension !== undefined ? { dimension: task.dimension, dimensionSource: task.dimensionSource } : {}),
    ...Object.fromEntries(['dimensions', 'classifier', 'classifierDisagreements'].filter(k => task[k] !== undefined).map(k => [k, task[k]])),
    unknown: [...new Set([...unknowns, ...(task.frameUnknown || [])])].sort(), features, decidedBy: features.filter(f => f.tier === tier), policyHash: io.hash(policy) };
}
module.exports = { complexity, rubricTier, KINDS: ALL_KINDS, VERDICTS };
