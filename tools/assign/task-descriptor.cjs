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
const CHILD_SCHEMA = 'selection-intake-child/1';
// dtc4x F-1: the role of a descriptor against the role a consumer states. The launch role author (the wrapper of every author launch,
// an engine without a packet, the role a decomposition plans for a child) names the launch and not its round, so it holds for either
// round role of an author launch, implementer or fixer, on either side; a round role holds only for itself, and every other pair
// compares as before.
const AUTHOR_ROUNDS = ['implementer', 'fixer'];
function sameRole(prepared, stated) {
  const [p, s] = [sources.normalRole(prepared), sources.normalRole(stated)];
  return p === s || (prepared === 'author' && AUTHOR_ROUNDS.includes(s)) || (stated === 'author' && AUTHOR_ROUNDS.includes(p));
}
function childDescriptor(descriptor, digest, head) {
  const planner = require('../../.ai/bin/lib/decompose-planner.cjs');
  S.check(!planner.shape(descriptor, planner.childFactsSchema).length && planner.hash(descriptor) === digest
    && /^[a-f0-9]{40}$/.test(head || '') && !require('../../.ai/bin/lib/secrets.cjs').secretIn(JSON.stringify(descriptor)), 'descriptor-child-invalid');
  return { schema: CHILD_SCHEMA, descriptor, digest, head };
}
function validateChild(value) {
  S.check(S.exact(value, ['schema', 'descriptor', 'digest', 'head']) && value.schema === CHILD_SCHEMA, 'descriptor-child-invalid');
  return childDescriptor(value.descriptor, value.digest, value.head);
}
function childProjection(value, input, text, repo, now) {
  const { descriptor: child, digest, head } = validateChild(value);
  const seat = require('../../.ai/bin/lib/decompose.cjs').seatOf(child.parentId, child.child);
  S.check(input.selectionChild === digest && hash(text) === child.taskHash
    && repo?.head === head && repo.base === child.base && child.parentId === input.stream && seat === input.name
    && sameRole(child.role, input.role), 'descriptor-child-stale');
  S.check(Number.isFinite(Date.parse(now)) && Date.parse(now) < child.expiresAt, 'descriptor-child-expired');
  S.check(require('./selection-policy.cjs').loadPolicy().sha256 === child.policyDigest, 'descriptor-child-policy-drift');
  S.check(repo.paths.every(p => child.paths.includes(p)), 'descriptor-scope-drift');
  return { schema: CHILD_SCHEMA, child, digest, taskHash: child.taskHash, facts: {
    paths: S.fact(child.paths, 'decompose-plan'),
    complexity: S.fact(Object.fromEntries(Object.entries(child.factors).map(([k, v]) => [k, S.fact(v, 'decompose-plan')])), 'decompose-plan'),
    minutes: S.fact(child.estimate.minutes, 'decompose-plan'),
    tokens: S.missing('stream-usage-missing'), history: S.missing('history-unavailable'),
    priorRounds: S.missing('history-unavailable'), openQuestions: S.missing('open-questions-unrecorded'),
    lineage: S.missing('lineage-unrecorded'),
  } };
}
function taskText(input) {
  if (typeof input.text === 'string') return input.text;
  const file = path.resolve(input.worktree, input.taskFile || '');
  return sources.read(path.parse(file).root, file);
}
function prepare(input, deps = {}) {
  const intake = require('./launch-intake.cjs');
  const text = taskText(input), d = deps.parsedTask || intake.descriptor(text);
  S.check(d.complexity === undefined || d.complexity !== null && typeof d.complexity === 'object' && !Array.isArray(d.complexity)
    && Object.keys(d.complexity).every(k => classifier.COMPLEXITY_FACTORS.includes(k))
    && Object.values(d.complexity).every(v => Number.isInteger(v) && v >= 0 && v <= 2), 'descriptor-task-factors');
  const role = sources.normalRole(input.role);
  const repo = deps.repository || intake.repository(input.worktree, input.base || require('./launch-facts.cjs').branchBase(input, deps), deps.run);
  const at = new Date(input.preparedAt || Date.now()).toISOString();
  const commits = Object.hasOwn(deps, 'commits') ? deps.commits : sources.branchCommits(input.worktree, repo.base, repo.head, deps.run);
  const observed = sources.collect(input.factsRoot || input.worktree, input.stream, role, Date.parse(at), { ...deps, commits });
  // The Task-Facts line is the writer's declaration; a refused line declares nothing (the frame names it).
  const line = deps.taskFactsDeclaration || require('../../.ai/bin/lib/task-lint.cjs').parseTaskFacts(text);
  const declaredMinutes = line.facts?.estimatedMinutes;
  const minutes = declaredMinutes ?? d.estimatedMinutes ?? observed.minutes;
  if (deps.requireDuration && (line.status === 'refused' || minutes == null)) return null;
  // Round tfa8: a declared Task-Facts scope is the scope of the task; beside another scope it is a conflict.
  const scope = line.status === 'declared' && line.facts.scope ? line.facts.scope : null;
  S.check(!scope || !d.spec?.writeSet && d.paths === undefined, 'descriptor-scope-duplicate');
  // The frame measures the work: a glob of the scope is one floor path, and the branch diff is kept beside the entries.
  // The measured set already excludes session-only records. Preserve both ends
  // of a mixed move even when the scope projection would omit one of them.
  const diff = [...new Set(repo.paths)].sort();
  let declared = d.spec?.writeSet ? d.spec.writeSet.flatMap(c => c.paths) : d.paths;
  if (scope) {
    const tracked = scope.some(e => /[*?]/.test(e)) ? intake.trackedPaths(input, deps) : [];
    const floor = require('./declared-scope.cjs').tierScope(scope, repo.paths, tracked);
    declared = [...new Set([...floor.paths, ...diff])].sort();
  }
  // Explicit empty/invalid scope stays unknown; it never falls back to a diff.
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
  // The launcher may hand the author families of its contract; the task text, when it declares them, wins.
  const authorFamilies = d.authorFamilies ?? (input.authorFamilies === undefined ? undefined : require('./reader-lineage.cjs').families(input.authorFamilies));
  if (lineage === undefined && authorFamilies) lineage = { author: authorFamilies.map(family => ({ family })), fixer: [], preReviewer: [], operator: [], certifiers: [] };
  if (lineage && observed.lineage) for (const k of S.LINEAGE) {
    if (Array.isArray(lineage[k])) lineage[k] = [...new Map([...lineage[k], ...observed.lineage[k]].map(v => [v.family, v])).values()];
  }
  const result = { schema: S.SCHEMA, taskHash: hash(text), head: repo.head, base: repo.base,
    stream: input.stream, streamHash: observed.streamHash, role, preparedAt: at, facts: {
      paths: paths.length ? S.fact(paths, scope ? 'declared-by-task' : declared !== undefined ? 'task-declaration' : diff.length ? 'git-diff' : 'task-text-inference') : S.missing('paths-unrecorded'),
      complexity: S.fact(factors, S.factorSource(factors)),
      tokens: fact(d.tokens ?? observed.tokens, d.tokens != null ? 'task-declaration' : 'stream-usage-upper-bound', 'stream-usage-missing'),
      minutes: fact(minutes, declaredMinutes !== undefined ? 'declared-by-task'
        : d.estimatedMinutes != null ? 'task-declaration' : 'stream-duration-p90', 'stream-duration-missing'),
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
  const taskHash = descriptor?.schema === CHILD_SCHEMA ? validateChild(descriptor).descriptor.taskHash : S.validate(descriptor).taskHash;
  for (const rel of ['.ai', '.ai/runtime', '.ai/runtime/selection-intake']) {
    const made = safe.mkdirGuarded(root, rel);
    S.check(made.ok, 'descriptor-directory-refused');
  }
  const file = location(root, taskHash);
  const wrote = safe.writeAtomicGuarded(file, Buffer.from(`${JSON.stringify(descriptor, null, 2)}\n`), { root });
  S.check(wrote.ok && !wrote.closeError, 'descriptor-write-refused');
  return file;
}
function consume(input, text, repo, deps = {}) {
  S.check(!input.selectionChild || input.worktree, 'descriptor-worktree-required');
  // A text-only intake names no worktree: no prepared descriptor exists for it, and the task text alone decides.
  // An explicit descriptor without the worktree it was prepared in is a named refusal.
  if (!input.worktree) {
    S.check(!Object.hasOwn(deps, 'preparedDescriptor'), 'descriptor-worktree-required');
    return null;
  }
  const file = location(input.worktree, hash(text));
  const g = safe.realInside(path.parse(path.resolve(input.worktree)).root, file, { refuseHardlinks: true });
  S.check(g.ok, 'descriptor-read-refused');
  if (!g.exists && !Object.hasOwn(deps, 'preparedDescriptor')) {
    S.check(!input.selectionChild, 'descriptor-child-missing');
    return null;
  }
  const value = Object.hasOwn(deps, 'preparedDescriptor') ? deps.preparedDescriptor : parseJsonUnique(sources.read(input.worktree, file));
  const now = typeof deps.now === 'function' ? deps.now() : deps.now || new Date().toISOString();
  if (value?.schema === CHILD_SCHEMA) return childProjection(value, input, text, repo, now);
  S.check(!input.selectionChild, 'descriptor-child-required');
  const d = S.validate(value);
  S.check(d.taskHash === hash(text) && d.head === repo?.head && (!input.base || d.base === repo?.base)
    && (!input.stream || d.stream === input.stream) && sameRole(d.role, input.role), 'descriptor-stale');
  S.check(Date.parse(d.preparedAt) <= Date.parse(now), 'descriptor-future');
  // The same commit count as prepare, so the stream view and its hash are computed alike.
  const commits = Object.hasOwn(deps, 'commits') ? deps.commits : sources.branchCommits(input.worktree, d.base, d.head, deps.run);
  const observed = sources.collect(input.factsRoot || input.worktree, d.stream, d.role, Date.parse(now), { ...deps, commits });
  S.check(d.streamHash === observed.streamHash, 'descriptor-stream-drift');
  // A new working edit outside the prepared scope invalidates the snapshot. A declared Task-Facts scope is
  // not a snapshot of the diff: the seat end compares what the launch changed with it.
  const paths = d.facts.paths.value;
  S.check(!paths || d.facts.paths.source === 'declared-by-task' || (repo?.paths || []).every(p => paths.includes(p)), 'descriptor-scope-drift');
  return d;
}
// dtc2x F-1: the approved child descriptor published for this task text, { file, digest, minutes } (a damaged one has a null digest),
// else null; a launcher keeps it and never prepares a plain descriptor over it.
function publishedChild(input) {
  const file = location(input.worktree, hash(taskText(input)));
  const g = safe.realInside(path.parse(path.resolve(input.worktree)).root, file, { refuseHardlinks: true });
  if (!g.ok || !g.exists) return null;
  const value = parseJsonUnique(sources.read(input.worktree, file));
  if (value?.schema !== CHILD_SCHEMA) return null;
  try { const child = validateChild(value); return { file, digest: child.digest, minutes: child.descriptor.estimate.minutes }; }
  catch { return { file, digest: null, minutes: null }; }
}
function recheckChild(input) {
  try {
    const repo = require('./launch-intake.cjs').repository(input.worktree, input.base);
    return consume(input, taskText(input), repo)?.digest === input.selectionChild;
  } catch { return false; }
}
function projection(d) {
  const v = k => d.facts[k].value;
  const factors = v('complexity');
  const complexity = Object.fromEntries(classifier.COMPLEXITY_FACTORS.filter(k => factors[k].value !== null).map(k => [k, factors[k].value]));
  return { paths: v('paths') || [], complexity, history: v('history'), tokens: v('tokens'), estimatedMinutes: v('minutes'),
    minutesSource: d.facts.minutes.source, lineage: v('lineage'),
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
module.exports = { prepare, publish, consume, projection, unknowns, notes, guarded, location, hash, main, childDescriptor, recheckChild, publishedChild };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) { try { main(process.argv.slice(2)); } catch (e) { console.error(`SELECTION descriptor=refused reason=${/^descriptor-[a-z-]+$/.test(e.message) ? e.message : 'descriptor-input-invalid'}`); process.exitCode = 2; } }
