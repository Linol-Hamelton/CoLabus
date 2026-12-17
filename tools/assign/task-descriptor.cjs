'use strict';
// Prepare once, consume at every launch through launch-intake. Offline only.
// node tools/assign/task-descriptor.cjs prepare --task-file FILE --stream ID --role author [--worktree DIR] [--base REF] [--facts-root DIR]
const path = require('node:path');
const crypto = require('node:crypto');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const S = require('./task-descriptor-schema.cjs');
const sources = require('./task-descriptor-sources.cjs');
const classifier = require('./task-classifier.cjs');
const hash = s => crypto.createHash('sha256').update(s).digest('hex');
const location = (root, taskHash) => path.join(root, '.ai/runtime/selection-intake', `${taskHash}.json`);
function taskText(input) {
  if (typeof input.text === 'string') return input.text;
  const file = path.resolve(input.worktree, input.taskFile || '');
  return sources.read(path.parse(file).root, file);
}
function prepare(input, deps = {}) {
  const intake = require('./launch-intake.cjs');
  const text = taskText(input), d = intake.descriptor(text);
  S.check(d.complexity === undefined || d.complexity !== null && typeof d.complexity === 'object' && !Array.isArray(d.complexity)
    && Object.keys(d.complexity).every(k => classifier.COMPLEXITY_FACTORS.includes(k))
    && Object.values(d.complexity).every(v => Number.isInteger(v) && v >= 0 && v <= 2), 'descriptor-task-factors');
  const role = sources.normalRole(input.role);
  const repo = deps.repository || intake.repository(input.worktree, input.base || require('./launch-facts.cjs').branchBase(input, deps), deps.run);
  const at = new Date(input.preparedAt || Date.now()).toISOString();
  const commits = Object.hasOwn(deps, 'commits') ? deps.commits : sources.branchCommits(input.worktree, repo.base, repo.head, deps.run);
  const observed = sources.collect(input.factsRoot || input.worktree, input.stream, role, Date.parse(at), { ...deps, commits });
  // The Task-Facts line is the writer's declaration; a refused line declares nothing (the frame names it).
  const line = require('../../.ai/bin/lib/task-lint.cjs').parseTaskFacts(text);
  // Round tfa8: a declared Task-Facts scope is the scope of the task; beside another scope it is a conflict.
  const scope = line.status === 'declared' && line.facts.scope ? line.facts.scope : null;
  S.check(!scope || !d.spec?.writeSet && d.paths === undefined, 'descriptor-scope-duplicate');
  const declared = scope ? require('./declared-scope.cjs').expand(scope, scope.some(e => /[*?]/.test(e)) ? intake.trackedPaths(input, deps) : []).paths
    : d.spec?.writeSet ? d.spec.writeSet.flatMap(c => c.paths) : d.paths;
  // Explicit empty/invalid scope stays unknown; it never falls back to a diff.
  const diff = [...new Set(repo.paths.filter(p => !intake.operational(p)))].sort();
  // As before the package: with no declared scope and an empty diff, the paths the task text names
  // to change are the scope, by their own name (scope-from-task-text), never a declaration.
  const prose = declared === undefined && !diff.length ? intake.prosePaths(text, role, intake.trackedPaths(input, deps)) : [];
  const paths = declared === undefined ? diff.length ? diff : prose : declared;
  const fact = (v, src, why) => v === undefined || v === null ? S.missing(why) : S.fact(v, src);
  const history = d.history ?? observed.history;
  const priorRounds = observed.priorRounds;
  const streamSource = { exact: 'stream-records', 'first-round': 'stream-first-round', 'lower-bound': 'stream-lower-bound' }[observed.view] || 'stream-records';
  const stated = line.status === 'declared' ? line.facts : null;
  const raised = stated ? guarded(stated, d) : null;
  const openQuestions = stated ? Math.max(stated.openQuestions, d.spec?.openQuestions ?? 0) : d.spec?.openQuestions ?? null;
  const round = require('./round-class.cjs').classify({ role }, { paths: paths.length ? paths : null, priorRounds, openQuestions });
  // Without any declaration the BEFORE guess stays available, by its own name and never as a fact.
  const guess = !stated && d.spec === undefined && paths.length ? intake.inferredSpec(text, role) : null;
  const inferred = guess && round.factors.protectedPaths !== null && round.factors.coupling !== null
    ? classifier.deriveRubric({ spec: guess, protectedPaths: round.factors.protectedPaths, coupling: round.factors.coupling, role, ...(history || {}) }) : null;
  const factors = {};
  for (const k of classifier.COMPLEXITY_FACTORS) {
    // A declaration can refine a known judgement, never supply a missing rule fact.
    const supplied = d.complexity?.[k];
    const derived = round.factors[k];
    const judged = ['novelty', 'ambiguity'].includes(k);
    const source = k === 'novelty' ? streamSource : ['ambiguity', 'independentJudgement'].includes(k) ? 'task-declaration' : 'path-rules';
    // Novelty and ambiguity are the writer's judgement: a declared value is known even when the
    // stream rule is not. Weight: declared, then the stream or path rule, then the BEFORE guess.
    let score = judged && supplied !== undefined ? supplied : supplied === undefined || derived === null ? derived : Math.max(derived, supplied);
    let from = supplied !== undefined && score === supplied ? 'task-declaration' : source;
    if (raised && judged) { score = raised[k].value; from = raised[k].raised ? 'declared-raised-by-task-text' : 'declared-by-task'; }
    else if (score === null && inferred && judged) { score = inferred[k]; from = 'task-text-inference'; }
    factors[k] = fact(score, from, 'factor-unrecorded');
  }
  let lineage = d.lineage;
  if (lineage === undefined && d.authorFamilies) lineage = { author: d.authorFamilies.map(family => ({ family })), fixer: [], preReviewer: [], operator: [], certifiers: [] };
  if (lineage && observed.lineage) for (const k of S.LINEAGE) {
    if (Array.isArray(lineage[k])) lineage[k] = [...new Map([...lineage[k], ...observed.lineage[k]].map(v => [v.family, v])).values()];
  }
  const result = { schema: S.SCHEMA, taskHash: hash(text), head: repo.head, base: repo.base,
    stream: input.stream, streamHash: observed.streamHash, role, preparedAt: at, facts: {
      paths: paths.length ? S.fact(paths, scope ? 'declared-by-task' : declared !== undefined ? 'task-declaration' : diff.length ? 'git-diff' : 'task-text-inference') : S.missing('paths-unrecorded'),
      complexity: S.fact(factors, S.factorSource(factors)),
      tokens: fact(d.tokens ?? observed.tokens, d.tokens != null ? 'task-declaration' : 'stream-usage-upper-bound', 'stream-usage-missing'),
      minutes: fact(d.estimatedMinutes ?? observed.minutes, d.estimatedMinutes != null ? 'task-declaration' : 'stream-usage-upper-bound', 'stream-duration-missing'),
      history: fact(history, d.history != null ? 'task-declaration' : streamSource, 'history-unavailable'),
      priorRounds: fact(priorRounds, streamSource, 'history-unavailable'),
      openQuestions: fact(openQuestions ?? (inferred ? guess.openQuestions : null), stated ? 'declared-by-task' : openQuestions !== null ? 'task-declaration' : 'task-text-inference', 'open-questions-unrecorded'),
      lineage: fact(lineage ?? observed.lineage, lineage !== undefined ? 'task-declaration' : streamSource, 'lineage-unrecorded'),
    } };
  return S.validate(result);
}
// Guard of a Task-Facts declaration: a higher value read from the same task text wins (an explicit
// factor, the task-spec precedent, the task-spec or declared open questions) and is named. Stream
// defaults are not read from the text and never override the writer.
const BAND = n => n === 0 ? 0 : n <= 2 ? 1 : 2;
function guarded(stated, d = {}) {
  const score = v => Number.isInteger(v) && v >= 0 && v <= 2;
  const text = {
    novelty: [d.complexity?.novelty, { exists: 0, partial: 1, none: 2 }[d.spec?.precedent]],
    ambiguity: [d.complexity?.ambiguity, ...[d.spec?.openQuestions, stated.openQuestions].filter(S.count).map(BAND)],
  };
  return Object.fromEntries(['novelty', 'ambiguity'].map(k => {
    const value = Math.max(stated[k], ...text[k].filter(score));
    return [k, { value, raised: value > stated[k] }];
  }));
}
function publish(root, descriptor) {
  S.validate(descriptor);
  for (const rel of ['.ai', '.ai/runtime', '.ai/runtime/selection-intake']) {
    const made = safe.mkdirGuarded(root, rel);
    S.check(made.ok, 'descriptor-directory-refused');
  }
  const file = location(root, descriptor.taskHash);
  const wrote = safe.writeAtomicGuarded(file, Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`), { root });
  S.check(wrote.ok && !wrote.closeError, 'descriptor-write-refused');
  return file;
}
function consume(input, text, repo, deps = {}) {
  // A text-only intake names no worktree: no prepared descriptor exists for it, and the task text alone decides.
  // An explicit descriptor without the worktree it was prepared in is a named refusal.
  if (!input.worktree) {
    S.check(!Object.hasOwn(deps, 'preparedDescriptor'), 'descriptor-worktree-required');
    return null;
  }
  const file = location(input.worktree, hash(text));
  const g = safe.realInside(path.parse(path.resolve(input.worktree)).root, file, { refuseHardlinks: true });
  S.check(g.ok, 'descriptor-read-refused');
  if (!g.exists && !Object.hasOwn(deps, 'preparedDescriptor')) return null;
  const d = S.validate(Object.hasOwn(deps, 'preparedDescriptor') ? deps.preparedDescriptor : parseJsonUnique(sources.read(input.worktree, file)));
  S.check(d.taskHash === hash(text) && d.head === repo?.head && (!input.base || d.base === repo?.base)
    && (!input.stream || d.stream === input.stream) && d.role === sources.normalRole(input.role), 'descriptor-stale');
  const now = typeof deps.now === 'function' ? deps.now() : deps.now || new Date().toISOString();
  S.check(Date.parse(d.preparedAt) <= Date.parse(now), 'descriptor-future');
  // The same commit count as prepare, so the stream view and its hash are computed alike.
  const commits = Object.hasOwn(deps, 'commits') ? deps.commits : sources.branchCommits(input.worktree, d.base, d.head, deps.run);
  const observed = sources.collect(input.factsRoot || input.worktree, d.stream, d.role, Date.parse(now), { ...deps, commits });
  S.check(d.streamHash === observed.streamHash, 'descriptor-stream-drift');
  // A new working edit outside the prepared scope invalidates the snapshot. A declared Task-Facts scope is
  // not a snapshot of the diff: the seat end compares what the launch changed with it.
  const paths = d.facts.paths.value;
  S.check(!paths || d.facts.paths.source === 'declared-by-task' || (repo?.paths || []).filter(p => !require('./launch-intake.cjs').operational(p)).every(p => paths.includes(p)), 'descriptor-scope-drift');
  return d;
}
function projection(d) {
  const v = k => d.facts[k].value;
  const factors = v('complexity');
  const complexity = Object.fromEntries(classifier.COMPLEXITY_FACTORS.filter(k => factors[k].value !== null).map(k => [k, factors[k].value]));
  return { paths: v('paths') || [], complexity, history: v('history'), tokens: v('tokens'), estimatedMinutes: v('minutes'), lineage: v('lineage'),
    spec: v('openQuestions') !== null ? { schema: 'task-spec/1', openQuestions: v('openQuestions') } : undefined };
}
// An inferred value fills the tier the way BEFORE did, but stays one named unknown and never a fact.
function unknowns(d) {
  const all = [...Object.values(d.facts), ...Object.values(d.facts.complexity.value)];
  return [...S.FIELDS.filter(k => d.facts[k].value === null).map(k => `descriptor-${k}-${d.facts[k].reason}`),
    ...classifier.COMPLEXITY_FACTORS.filter(k => d.facts.complexity.value[k].value === null).map(k => `descriptor-${k}-factor-unrecorded`),
    ...(d.facts.paths.source === 'task-text-inference' ? ['scope-from-task-text'] : []),
    ...(all.some(f => f !== d.facts.paths && f.source === 'task-text-inference') ? ['rubric-inferred-from-task-text'] : [])];
}
// Named labels that are not unknown: an accepted lower bound and a declaration raised by the task text.
function notes(d) {
  return [...S.FIELDS.filter(k => d.facts[k].source === 'stream-lower-bound').map(k => `${k}-lower-bound`),
    ...classifier.COMPLEXITY_FACTORS.filter(k => d.facts.complexity.value[k].source === 'declared-raised-by-task-text').map(k => `${k}-declared-below-task-text`)];
}
function main(args) {
  S.check(args[0] === 'prepare', 'descriptor-usage');
  const opts = {};
  for (let i = 1; i < args.length; i += 2) {
    S.check(['--task-file', '--stream', '--role', '--worktree', '--base', '--facts-root'].includes(args[i]) && args[i + 1] && !Object.hasOwn(opts, args[i]), 'descriptor-usage');
    opts[args[i]] = args[i + 1];
  }
  S.check(opts['--task-file'] && opts['--stream'] && opts['--role'], 'descriptor-usage');
  const input = { taskFile: opts['--task-file'], stream: opts['--stream'], role: opts['--role'], worktree: path.resolve(opts['--worktree'] || '.'), base: opts['--base'], factsRoot: opts['--facts-root'] && path.resolve(opts['--facts-root']) };
  const d = prepare(input), file = publish(input.worktree, d);
  console.log(`SELECTION descriptor=prepared schema=${d.schema} facts=${S.FIELDS.join(',')} unknown=${unknowns(d).join(',') || 'none'} notes=${notes(d).join(',') || 'none'} file=${path.relative(input.worktree, file).replaceAll('\\', '/')}`);
}
module.exports = { prepare, publish, consume, projection, unknowns, notes, guarded, location, hash, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) { try { main(process.argv.slice(2)); } catch (e) { console.error(`SELECTION descriptor=refused reason=${/^descriptor-[a-z-]+$/.test(e.message) ? e.message : 'descriptor-input-invalid'}`); process.exitCode = 2; } }
