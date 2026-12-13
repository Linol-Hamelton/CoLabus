'use strict';
// A descriptor contains bounded facts, never task prose or execution authority.
const { COMPLEXITY_FACTORS } = require('./task-classifier.cjs');
const risk = require('../../docs/ops/risk-class.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const SCHEMA = 'selection-intake/1';
const ROLES = ['implementer', 'fixer', 'certifier', 'reviewer', 'critic', 'researcher', 'drafter', 'synthesiser', 'architect'];
// declared-by-task: the Task-Facts line; declared-raised-by-task-text: a higher value read from the same text;
// task-text-inference: the BEFORE rubric guess, never a fact; stream-first-round and stream-lower-bound: section (B).
const SOURCES = ['task-declaration', 'git-diff', 'path-rules', 'stream-records', 'stream-usage-upper-bound', 'factor-sources', 'unavailable',
  'declared-by-task', 'declared-raised-by-task-text', 'task-text-inference', 'stream-first-round', 'stream-lower-bound'];
// Proposal of round tfa7, owner tunes: a partly seen stream fact stands for the tier as a lower bound.
// priorRounds: any bound of one or more gives the same round novelty; history: its floors only rise with more rounds.
const LOWER_BOUNDS = Object.freeze({ priorRounds: true, history: true });
const REASONS = ['paths-unrecorded', 'history-unavailable', 'open-questions-unrecorded', 'factor-unrecorded',
  'stream-usage-missing', 'stream-duration-missing', 'lineage-unrecorded'];
const FIELDS = ['paths', 'complexity', 'tokens', 'minutes', 'history', 'priorRounds', 'openQuestions', 'lineage'];
const FACT_REASONS = Object.freeze({ paths: 'paths-unrecorded', tokens: 'stream-usage-missing', minutes: 'stream-duration-missing',
  history: 'history-unavailable', priorRounds: 'history-unavailable', openQuestions: 'open-questions-unrecorded', lineage: 'lineage-unrecorded' });
const LINEAGE = ['author', 'fixer', 'preReviewer', 'operator', 'certifiers'];
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const count = v => Number.isSafeInteger(v) && v >= 0;
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
function check(valid, code) { if (!valid) throw Error(code); }
function historyValid(v) {
  return exact(v, ['failedRounds', 'verdicts', 'defectClasses', 'unknowns']) && count(v.failedRounds) && count(v.unknowns)
    && Array.isArray(v.verdicts) && v.verdicts.length <= 10000 && v.verdicts.every(x => ['PASS', 'FAIL', 'BLOCKED', 'RECOMMENDATION'].includes(x))
    && Array.isArray(v.defectClasses) && new Set(v.defectClasses).size === v.defectClasses.length
    && v.defectClasses.every(x => Number.isInteger(x) && x >= 1 && x <= 14);
}
function lineageValid(v) {
  return exact(v, LINEAGE) && LINEAGE.every(k => Array.isArray(v[k]) && v[k].length <= 32
    && v[k].every(x => exact(x, ['family']) && typeof x.family === 'string' && identity.declaredFamily(x.family) === x.family && x.family !== 'UNKNOWN'));
}
function fact(value, source, reason = null) { return { value, source, reason }; }
const missing = reason => fact(null, 'unavailable', reason);
function factorSource(factors) {
  const sources = [...new Set(Object.values(factors).map(f => f.source))];
  return sources.length === 1 && sources[0] !== 'unavailable' ? sources[0] : 'factor-sources';
}
function validate(d) {
  check(exact(d, ['schema', 'taskHash', 'head', 'base', 'stream', 'streamHash', 'role', 'preparedAt', 'facts']) && d.schema === SCHEMA, 'descriptor-shape');
  check(/^[a-f0-9]{64}$/.test(d.taskHash) && /^[a-f0-9]{40}$/.test(d.head) && /^[a-f0-9]{40}$/.test(d.base), 'descriptor-identity');
  check(/^[a-f0-9]{64}$/.test(d.streamHash), 'descriptor-stream-identity');
  check(typeof d.stream === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(d.stream) && ROLES.includes(d.role)
    && typeof d.preparedAt === 'string' && Number.isFinite(Date.parse(d.preparedAt)) && new Date(d.preparedAt).toISOString() === d.preparedAt, 'descriptor-context');
  check(exact(d.facts, FIELDS), 'descriptor-fields');
  for (const [k, f] of Object.entries(d.facts)) check(exact(f, ['value', 'source', 'reason']) && SOURCES.includes(f.source)
    && (f.value === null ? f.source === 'unavailable' && f.reason === FACT_REASONS[k] : f.source !== 'unavailable' && f.reason === null), 'descriptor-fact');
  const v = Object.fromEntries(FIELDS.map(k => [k, d.facts[k].value]));
  check(v.paths === null || Array.isArray(v.paths) && v.paths.length > 0 && v.paths.length <= 10000
    && v.paths.every(p => typeof p === 'string' && p.length <= 240 && !p.includes('\\') && risk.normalisePath(p).ok && risk.normalisePath(p).path === p)
    && new Set(v.paths.map(p => p.toLowerCase())).size === v.paths.length, 'descriptor-paths');
  check(exact(v.complexity, COMPLEXITY_FACTORS), 'descriptor-factors');
  for (const f of Object.values(v.complexity)) check(exact(f, ['value', 'source', 'reason']) && SOURCES.includes(f.source)
    && (f.value === null ? f.source === 'unavailable' && f.reason === 'factor-unrecorded' : f.reason === null && f.source !== 'unavailable' && Number.isInteger(f.value) && f.value >= 0 && f.value <= 2), 'descriptor-score');
  check(d.facts.complexity.source === factorSource(v.complexity), 'descriptor-factor-source');
  check(v.tokens === null || exact(v.tokens, ['input', 'output']) && count(v.tokens.input) && count(v.tokens.output), 'descriptor-tokens');
  check(v.minutes === null || Number.isFinite(v.minutes) && v.minutes >= 0 && v.minutes <= 10080, 'descriptor-minutes');
  check(v.history === null || historyValid(v.history), 'descriptor-history');
  check([v.priorRounds, v.openQuestions].every(x => x === null || count(x)), 'descriptor-counts');
  check(v.lineage === null || lineageValid(v.lineage), 'descriptor-lineage');
  check(!require('../../.ai/bin/lib/secrets.cjs').secretIn(JSON.stringify(d)), 'descriptor-private');
  return d;
}
module.exports = { SCHEMA, ROLES, SOURCES, LOWER_BOUNDS, REASONS, FACT_REASONS, FIELDS, LINEAGE, check, exact, count, historyValid, lineageValid, fact, missing, factorSource, validate };
