'use strict';
// Launch intake: off/shadow or one assign-bridge advisory source. No argv changes.
const dry = require('../../docs/ops/lib/dry-run.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { taskLines } = require('../../.ai/bin/lib/task-lint.cjs');
const { session: operational } = require('./round-kind.cjs');
const policyApi = require('./selection-policy.cjs');
const ownerFilter = require('../../.ai/bin/lib/selection-owner.cjs');
const bankReader = require('./bank-snapshot.cjs');
const risk = require('../../docs/ops/risk-class.cjs');
const { normalisePath } = require('../../.ai/bin/lib/package-risk.cjs');
const { complexity } = require('./complexity.cjs');
const classifier = require('./task-classifier.cjs');
const roundClassifier = require('./round-class.cjs');
const dimensionRegistry = require('./dimension-registry.cjs').load();
const hash = v => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex');
// A launch domain is a task-scope ID of the dimension registry; a layer ID or a removed ID is never one.
const DOMAINS = dimensionRegistry.taskIds;
const ROLE_ALIASES = { author: 'implementer', 'certifier-strong': 'certifier', 'certifier-medium': 'certifier', 'pre-review': 'reviewer', 'procedure-author': 'architect' };
function registeredRole(role) {
  const name = Object.hasOwn(ROLE_ALIASES, role) ? ROLE_ALIASES[role] : role;
  return dimensionRegistry.roleDimension(name) ? name : null;
}
// Reader independence reads the lineage of earlier rounds; for these roles a missing lineage stays unknown.
const READERS = ['certifier', 'reviewer', 'critic'];
const plain = v => v && typeof v === 'object' && !Array.isArray(v);
const code = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(v) ? v : 'unknown';

// An explicit descriptor may be the whole JSON task or a fenced selection-intake block.
// Plain Markdown can supply individual rubric scores. Prose is never executed or stored.
function descriptor(text) {
  const typed = [];
  const prose = taskLines(text, typed).join('\n');
  const blocks = typed.filter(b => b.name === 'selection-intake');
  if (text.includes('```selection-intake') && blocks.length !== 1) throw new Error('task-block-invalid');
  const block = blocks[0];
  if (block || text.trimStart().startsWith('{')) {
    const obj = require('../../.ai/bin/lib/text-safe.cjs').parseJsonUnique(block ? block.body : text);
    const d = obj.schema === 'selection-task/1' ? obj.task : obj;
    if (!plain(d)) throw new Error('task-descriptor-invalid');
    if (Object.hasOwn(d, 'authorFamilies')) d.authorFamilies = require('./reader-lineage.cjs').families(d.authorFamilies);
    return d;
  }
  const complexity = {};
  for (const key of policyApi.FACTORS) {
    const re = new RegExp(`^[ \\t]*(?:-[ \\t]*)?${key}:[ \\t]*([^\\r\\n]*)$`, 'gm');
    const hits = [...prose.matchAll(re)];
    if (hits.length > 1) throw new Error('task-score-duplicate');
    if (hits.length) {
      const value = hits[0][1].trim();
      if (!/^[012]$/.test(value)) throw new Error('task-score-invalid');
      complexity[key] = Number(value);
    }
  }
  const domains = [...prose.matchAll(/^[ \t]*(?:-[ \t]*)?domain:[ \t]*(D-[A-Z]+)[ \t]*$/gm)];
  if (domains.length > 1) throw new Error('task-domain-duplicate');
  // One plain scope line declares the write scope as exact repository paths separated by commas; the frame
  // checks every path as it checks the paths of a block, so an empty or invalid entry is a named unknown.
  const scopes = [...prose.matchAll(/^[ \t]*(?:-[ \t]*)?(?:scope|Paths):[ \t]*([^\r\n]*)$/gm)];
  if (scopes.length > 1) throw new Error('task-scope-duplicate');
  const specs = typed.filter(b => b.name === 'task-spec');
  if (text.includes('```task-spec') && specs.length !== 1) throw new Error('task-spec-invalid');
  const authorFamilies = require('./reader-lineage.cjs').declaration(prose);
  return { complexity, ...(authorFamilies ? { authorFamilies } : {}), ...(domains.length ? { domain: domains[0][1] } : {}),
    ...(scopes.length ? { paths: scopes[0][1].split(',').map(p => p.trim().replace(/^`|`$/g, '')) } : {}),
    ...(specs.length ? { spec: classifier.validateSpec(require('../../.ai/bin/lib/text-safe.cjs').parseJsonUnique(specs[0].body)) } : {}) };
}

// The sign of a dry run, received here once for the whole intake (rule 1 of docs/ops/lib/dry-run.cjs): under it the tree is
// compared in the reading form, no index of the runtime is saved by the intake or by the bridge it asks, and no record of the
// resolver is made. A caller may state readOnly itself; no caller has to.
const NO_RECORD = Object.freeze({ record: () => ({}) });
function underSign(deps) {
  if (!dry.active()) return deps;
  return { ...deps, readOnly: true, roundIndexDir: undefined, resolverShadow: NO_RECORD, bridgeDeps: { ...deps.bridgeDeps, readOnly: true, wrapperIndexDir: undefined } };
}
// Pass the same Git policy to the shared round readers, including injected runners.
// An explicit readOnly request outside a dry run must also keep status from refreshing the index.
function treeRunner(run = spawnSync, readOnly = false) {
  return (file, args, options) => {
    if (file !== 'git') return run(file, args, options);
    if (readOnly && !dry.active()) {
      if (args.includes('--write-tree')) throw new Error('intake-merge-unavailable');
      options = { ...options, env: { ...options.env, GIT_OPTIONAL_LOCKS: '0' } };
    }
    return dry.git(run, args, options);
  };
}
// readOnly (the dry run of a launch): git diff rewrites the index file when a tracked file has a new time and the same bytes,
// also under GIT_OPTIONAL_LOCKS=0. With that refresh switched off --raw lists such a file as modified, and --numstat, which
// compares content, does not name it: a modified row of the working tree with unchanged modes and without a content row is
// dropped, so both forms answer alike. Rows of the staged comparison never depend on file times and stay.
function repository(worktree, statedBase, run = spawnSync, readOnly = false) {
  const diff = readOnly ? ['-c', 'diff.autoRefreshIndex=false', 'diff'] : ['diff'];
  const treeRun = treeRunner(run, readOnly);
  const git = args => {
    const r = treeRun('git', ['-C', worktree, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
    if (r.error || r.status !== 0) throw new Error('intake-git-unavailable');
    return String(r.stdout || '');
  };
  // Every path list of git is asked in its NUL form and cut by the one function for it (round-kind.cjs gitFields).
  const fields = args => require('./round-kind.cjs').gitFields(git(args));
  const head = git(['rev-parse', 'HEAD']).trim();
  if (!/^[a-f0-9]{40}$/.test(head)) throw new Error('intake-head-invalid');
  let base;
  if (statedBase) base = git(['rev-parse', '--verify', '--end-of-options', `${statedBase}^{commit}`]).trim();
  else base = head; // A launch measures this task, never the inherited train.
  if (!/^[a-f0-9]{40}$/.test(base || '')) throw new Error('intake-base-unknown');
  // The paths are the measured change of the round, the one list of them (round-kind.cjs measuredChange). The rows below add
  // the modes: no rename detection, so both ends have a row; raw modes also preserve symlinks/gitlinks.
  let changes = [], treeRows = 0;
  for (const index of [false, true]) {
    const parts = fields([...diff, ...(index ? ['--cached'] : []), '--raw', '--no-renames', '--no-ext-diff', '-z', base, '--']);
    for (let i = 0; i < parts.length; i += 2) {
      const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]$/.exec(parts[i]);
      if (!m || !parts[i + 1]) throw new Error('intake-diff-invalid');
      changes.push({ status: parts[i].slice(-1), oldMode: m[1], newMode: m[2], paths: [parts[i + 1]] });
    }
    if (!index) treeRows = changes.length;
  }
  const measured = require('./round-kind.cjs').measuredChange(worktree, [base], treeRun);
  if (!measured.whole) throw new Error('intake-git-unavailable');
  const paths = measured.paths, untracked = measured.records.filter(r => r.code === '??').flatMap(r => r.paths);
  for (const p of untracked) changes.push({ status: 'A', oldMode: '000000', newMode: '100644', paths: [p] });
  const stats = fields([...diff, '--numstat', '--no-renames', '--no-ext-diff', '-z', base, '--']).filter(Boolean);
  if (readOnly) {
    const differs = new Set(stats.map(row => row.replace(/^[^\t]*\t[^\t]*\t/, '')));
    changes = changes.filter((c, i) => i >= treeRows || c.status !== 'M' || c.oldMode !== c.newMode || differs.has(c.paths[0]));
  }
  const special = changes.some(c => [c.oldMode, c.newMode].some(v => v === '120000' || v === '160000'));
  let lines = 0;
  for (const row of stats) {
    const m = /^(\d+)\t(\d+)\t/.exec(row);
    if (!m) { lines = null; break; }
    lines += Number(m[1]) + Number(m[2]);
  }
  if (untracked.length) lines = null;
  const pairs = measured.records.filter(r => r.paths.length > 1).map(r => r.paths);
  return { head, base, paths, special, changes: [...new Map(changes.map(c => [JSON.stringify(c), c])).values()], lines, pairs };
}

// Enrich the measured paths only. A replay has no checkout and must not consult the host.
function changeOf(worktree, repo, scope, ownerWord) {
  if (!repo?.paths?.length) return undefined;
  try {
    const safe = require('../../.ai/bin/lib/path-safe.cjs');
    const rules = require('./change-path.json');
    const files = [];
    for (const name of repo.paths) {
      const rows = repo.changes.filter(c => c.paths.includes(name));
      if (!rules.some(rule => rule.file === name || Object.hasOwn(rule.readers || {}, name)))
        return { files: [{ path: name, after: '' }] };
      if (rows.length !== 1 || rows[0].newMode !== '100644' || !['000000', '100644'].includes(rows[0].oldMode) ||
          repo.pairs.some(ps => ps.includes(name))) return { whole: false };
      const after = safe.readFileGuarded(worktree, name);
      if (!after.ok) return { whole: false };
      const before = rows[0].oldMode === '000000' ? null : require('node:child_process').execFileSync('git',
        ['-C', worktree, 'cat-file', 'blob', repo.base + ':' + name], { windowsHide: true, timeout: 5000,
          env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
      files.push({ path: name, mode: rows[0].newMode, before, after: after.bytes });
    }
    return { files, scope, ownerWord };
  } catch { return { whole: false }; }
}

// Replay snapshots may contain unfiltered paths. Preserve both ends of a
// mixed move even when the mode rows describe the ends separately.
function snapshotScope(repo) {
  if (!Array.isArray(repo.paths) || !repo.paths.some(operational)) return repo;
  const pairs = repo.pairs ?? (repo.changes || []).map(c => c.paths);
  const mixed = new Set(pairs.filter(ps => ps.length > 1 && !ps.every(operational)).flat());
  return { ...repo, paths: repo.paths.filter(p => !operational(p) || mixed.has(p)) };
}

// The BEFORE rubric guess. Novelty and ambiguity come from constants (partial precedent,
// one open question), not from the text; only reversibility and judgement read it.
function inferredSpec(text, role) {
  text = taskLines(text).join('\n');
  if (!text.trim() || !/\b(?:fix|update|edit|implement|add|build|review|audit|author|document|test)\b/i.test(text)) return null;
  return { schema: 'task-spec/1', openQuestions: 1, precedent: 'partial',
    requiresMigration: /\b(?:migrat\w*|schema)\b/i.test(text),
    externalEffect: /\b(?:deploy|publish|upload|production|database)\b/i.test(text),
    specPrecision: ['certifier', 'reviewer'].includes(role) ? 'review' : role === 'architect' ? 'open' : 'exact' };
}
function prosePaths(text, role, tracked = []) {
  const textSafe = require('../../.ai/bin/lib/text-safe.cjs');
  // Hidden Markdown/HTML and link destinations cannot declare a write scope.
  // Resolve references on the intact document before hiding example lines.
  text = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const masked = textSafe.maskMarkdown(text, { prose: true });
  const lines = taskLines(text);
  for (const span of masked.spans.filter(s => s.kind.startsWith('html-') || ['link-definition', 'link-marker', 'link-destination', 'autolink'].includes(s.kind))) {
    for (let i = span.startLine - 1; i < span.endLine; i++) {
      const start = i === span.startLine - 1 ? span.startCol : 0, end = i === span.endLine - 1 ? span.endCol : lines[i].length;
      lines[i] = lines[i].slice(0, start) + ' '.repeat(end - start) + lines[i].slice(end);
    }
  }
  text = lines.join('\n').replace(/&#(?:x([0-9a-f]{1,6})|([0-9]{1,7}));/gi, (s, hex, dec) => {
      const n = parseInt(hex || dec, hex ? 16 : 10); return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : s;
    }).replace(/&(?:nbsp|amp|quot|apos|sol|lt|gt);/g, s => ({ '&nbsp;': ' ', '&amp;': '&', '&quot;': '"', '&apos;': "'", '&sol;': '/', '&lt;': '<', '&gt;': '>' })[s]);
  // Git's NUL-delimited inventory is the allow-list, including spaces and Unicode.
  const matches = [];
  for (const p of new Set(tracked)) {
    if (typeof p !== 'string' || p.includes('\\') || !normalisePath(p).ok || normalisePath(p).path !== p) continue;
    let at = text.indexOf(p);
    while (at !== -1) {
      const before = at === 0 || /[\s`("']/.test(text[at - 1]);
      const rest = text.slice(at + p.length);
      const after = !rest || /^[\s`"'),:;]/.test(rest) || /^[.!?](?:\s|$)/.test(rest);
      if (before && after) matches.push(Object.assign([p, p], { index: at }));
      at = text.indexOf(p, at + p.length);
    }
  }
  return [...new Set(matches.filter(m => {
    const start = Math.max(text.lastIndexOf('\n', m.index), text.lastIndexOf('. ', m.index), text.lastIndexOf('; ', m.index)) + 1;
    const prefix = text.slice(start, m.index).trim().replace(/[`("']+$/, '').trim();
    const intent = /\b(?:update|edit|modify|change|fix|add|create|write|implement|save|produce)\b/i.test(prefix)
      || ['certifier', 'reviewer'].includes(role) && /\b(?:review|audit|inspect)\b/i.test(prefix);
    const command = /\b(?:node|npm|npx|python|pwsh|powershell)(?:\.exe)?(?:\s+--[A-Za-z-]+)*\s*$/i.test(prefix);
    return intent && !command && !/\b(?:do not|don't|never)\b/i.test(prefix);
  }).map(m => m[1]).filter(p => !operational(p) && normalisePath(p).ok))].sort();
}
// Tracked files a declared glob is matched against. A listing git did not give is no empty tree: the glob then names its region
// only, and the caller that hands in its list of unknown facts gets tracked-paths-unknown, since the floor of the files the glob
// matches could not be read.
function trackedPaths(input, deps, unknown) {
  if (Array.isArray(deps.trackedPaths)) return deps.trackedPaths;
  if (!input.worktree) return [];
  const r = treeRunner(deps.run, deps.readOnly)('git', ['-C', input.worktree, 'ls-files', '-z'], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 16 * 1024 * 1024, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
  if (r && !r.error && r.status === 0) {
    try { return require('./round-kind.cjs').gitFields(r.stdout).filter(Boolean); }
    catch { /* An incomplete inventory has no known matches. */ }
  }
  if (unknown) unknown.push('tracked-paths-unknown');
  return [];
}
function inferredRole(text) {
  text = taskLines(text).join('\n');
  const found = [...text.matchAll(/\byou are (?:the |an? )?([a-z][a-z-]*)\b/gi)]
    .map(m => registeredRole(m[1].toLowerCase())).filter(Boolean);
  return new Set(found).size === 1 ? found[0] : 'unknown';
}
// Reuse the launch adapters' declaration switch. It governs the version 2 paths and whether an off host prints the
// descriptor line (AAR5); it never decides whether the package's descriptor is read.
const ASSIGN_ALL_LAUNCH_MODULE = path.join(__dirname, 'assign-all-launch.cjs');
function descriptorMode(input, deps) {
  if (!fs.existsSync(ASSIGN_ALL_LAUNCH_MODULE)) return null;
  const api = require(ASSIGN_ALL_LAUNCH_MODULE);
  return api.hostMode(Object.hasOwn(deps, 'modeFile') ? deps.modeFile : api.modeFileOf(input.worktree, deps.env));
}
// Round tfm3: the descriptor is read on every host, declared version 2 or not, whenever one can exist: the closed
// descriptor of the task in the named worktree, or a descriptor the caller prepared. A text-only intake names
// neither, so its source stays worktree-unavailable. consume() still returns null when nothing was prepared.
const readsDescriptor = (input, deps) => Boolean(input.worktree) || Object.hasOwn(deps, 'preparedDescriptor');
function frame(input, given = {}) {
  const deps = underSign(given);
  const policy = deps.policy || policyApi.loadPolicy().obj;
  let text = '', d = {}, repo = null;
  const unknown = [];
  try {
    if (typeof input.text === 'string') text = input.text;
    else {
      const file = path.resolve(input.worktree, input.taskFile || '');
      const g = require('../../.ai/bin/lib/path-safe.cjs').readFileGuarded(path.parse(file).root, file);
      if (!g.ok || g.bytes.length > 200 * 1024) throw new Error('task-unreadable');
      const decoded = require('../../.ai/bin/lib/text-safe.cjs').decode(g.bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
      if (!decoded.ok) throw new Error('task-encoding');
      text = decoded.text;
    }
    d = descriptor(text);
  } catch (e) { unknown.push('task-input-unknown', code(e.message)); }
  // A refused Task-Facts line is a named unknown; it never falls back to a default.
  const taskFacts = require('../../.ai/bin/lib/task-lint.cjs').parseTaskFacts(text);
  if (taskFacts.status === 'refused') unknown.push(taskFacts.code);
  const parsedTask = d;
  const statedDuration = taskFacts.facts?.estimatedMinutes !== undefined;
  const durationStream = input.stream || (statedDuration ? input.name : null);
  const notes = [], gaps = [];
  // Round tfa8: a declared Task-Facts scope is the scope of the task, never the inherited package diff.
  // A plain scope line or a write set beside it is a conflict; without a declaration the old scope stays, named
  // (scope-undeclared beside a line without scope=; with no line at all the bytes stay as before and the linter
  // names it TASK_FACTS_ABSENT).
  const declaredScope = taskFacts.status === 'declared' && taskFacts.facts.scope ? taskFacts.facts.scope : null;
  if (declaredScope && (d.paths !== undefined || d.spec?.writeSet)) unknown.push('task-scope-duplicate');
  else if (declaredScope) {
    const expanded = require('./declared-scope.cjs').expand(declaredScope, declaredScope.some(e => /[*?]/.test(e)) ? trackedPaths(input, deps, unknown) : []);
    d = { ...d, paths: expanded.paths };
    if (expanded.unmatched.length) notes.push('scope-glob-unmatched');
  }
  if (taskFacts.status === 'declared') notes.push(declaredScope ? 'scope-declared' : 'scope-undeclared');
  const statedRole = registeredRole(input.role);
  const role = statedRole || inferredRole(text);
  if (!statedRole && role !== 'unknown') unknown.push('role-from-task-text');
  try { repo = deps.repository ? snapshotScope(deps.repository) : repository(input.worktree, input.base, deps.run, deps.readOnly === true); }
  catch (e) { unknown.push('diff-unknown', code(e.message)); }
  let prepared = null, descriptorFacts = { status: 'missing', source: 'worktree-unavailable' };
  try { if (readsDescriptor(input, deps)) {
    descriptorFacts = { status: 'missing', source: 'task-text-fallback' };
    const api = require('./task-descriptor.cjs');
    prepared = api.consume(input, text, repo, deps);
    if (!prepared && repo && input.launcher && /^[a-z0-9][a-z0-9-]{0,63}$/.test(durationStream || '')
        && role !== 'unknown' && !unknown.includes('task-input-unknown')
        && taskFacts.status !== 'refused' && (statedDuration || deps.runtimeDir)) {
      prepared = api.prepare({ ...input, stream: durationStream, role, text, preparedAt: typeof deps.now === 'function' ? deps.now() : deps.now },
        { ...deps, repository: repo, parsedTask, taskFactsDeclaration: taskFacts, requireDuration: true,
          durationRuntimeDir: input.stream ? deps.runtimeDir : undefined });
    }
    if (prepared) {
      const projected = api.projection(prepared);
      d = { ...d, ...projected, ...(projected.spec ? { spec: { ...d.spec, ...projected.spec } } : {}) };
      gaps.push(...api.unknowns(prepared));
      notes.push(...api.notes(prepared));
      descriptorFacts = { status: 'loaded', source: prepared.schema,
        ...(prepared.digest ? { digest: prepared.digest } : {}),
        facts: Object.fromEntries(Object.entries(prepared.facts).map(([k, v]) => [k, v.source])) };
      if (deps.context) deps.context.preparedDuration = { minutes: prepared.facts.minutes.value,
        provenance: prepared.facts.minutes.source, taskHash: prepared.taskHash };
    }
  }
  } catch (e) {
    // A corrupt/stale descriptor is not an invitation to infer a replacement.
    d = { ...d, estimatedMinutes: null, minutesSource: 'unavailable' };
    unknown.push('task-input-unknown', 'descriptor-refused', code(e.message));
    descriptorFacts = { status: 'refused', source: code(e.message) };
  }
  if (deps.context) deps.context.descriptorFacts = descriptorFacts;
  const declared = Array.isArray(d.paths) && d.paths.length && d.paths.every(p => typeof p === 'string' && normalisePath(p).ok) ? d.paths : [];
  // A prepared scope that is unknown is already named by the descriptor; it is not an invalid declaration.
  if (d.paths !== undefined && declared !== d.paths && !(prepared && prepared.facts.paths.value === null)) unknown.push('declared-paths-invalid');
  const writeSet = d.spec?.writeSet;
  const poisonedScope = unknown.includes('task-scope-duplicate') || unknown.includes('task-input-unknown')
    && /"(?:paths|writeSet)"|^[ \t]*(?:-[ \t]*)?(?:scope|Paths):/m.test(taskLines(text).join('\n'));
  const mayRecover = d.paths === undefined && !writeSet && !poisonedScope;
  const prose = mayRecover && !repo?.paths?.length ? prosePaths(text, role, trackedPaths(input, deps)) : [];
  let structured = null;
  if (mayRecover && !prose.length) {
    try {
      const api = require('./launch-facts.cjs');
      if (repo && !input.base && !deps.repository) {
        const base = api.branchBase(input, deps);
        if (!base) unknown.push('diff-unknown', 'intake-base-unknown');
        else if (base !== repo.base) { repo = repository(input.worktree, base, deps.run, deps.readOnly === true); unknown.push('scope-from-branch-base'); }
      }
      structured = api.coupled(input, repo?.paths || [], deps);
      if (structured.count) unknown.push('scope-from-coupled-set');
    } catch { unknown.push('structured-scope-unknown'); }
  }
  let facts = { paths: null, priorRounds: null, openQuestions: d.spec?.openQuestions ?? null };
  try { facts = prepared ? { paths: d.paths.length ? d.paths : null, priorRounds: prepared.facts.priorRounds.value, openQuestions: prepared.facts.openQuestions.value }
    : require('./launch-facts.cjs').round(input, poisonedScope ? { ...d, paths: [] } : prose.length ? { ...d, paths: prose } : d, repo, role, deps); }
  catch { unknown.push('round-facts-unknown'); }
  if (!prepared && taskFacts.status === 'declared') facts.openQuestions = Math.max(taskFacts.facts.openQuestions, facts.openQuestions ?? 0);
  let scope = null;
  let coupledScope = false;
  if (!facts.paths && mayRecover && !prose.length && repo && !unknown.includes('diff-unknown')) {
    // Exact paths of a matching registry row are declarations; masks never become paths.
    const recovered = [...new Set([...(repo.paths || []), ...(structured?.paths || []).filter(p => !operational(p))].map(p => normalisePath(p).ok ? normalisePath(p).path : p))].sort();
    if (recovered.length && recovered.every(p => normalisePath(p).ok)) {
      facts.paths = recovered;
      coupledScope = Boolean(structured?.paths?.length);
      if (repo.paths?.length) scope = { source: 'branch-diff', conditional: true, reason: 'conditional: the scope is taken from the branch diff' };
    }
  }
  const paths = facts.paths || [];
  if (prepared) { /* Provenance is printed separately from missing facts. */ }
  else if (declaredScope && declared.length) { /* The Task-Facts scope is the writer's declaration; the seat end checks it. */ }
  else if (declared.length || writeSet) unknown.push('scope-from-task-declaration');
  else if (prose.length) unknown.push('scope-from-task-text');
  else if (paths.length && !scope) unknown.push(coupledScope ? 'scope-from-coupled-set' : 'scope-from-round-history');
  // Preserve real modes when known; planned paths carry an explicit estimate.
  const changes = repo?.changes?.filter(c => c.paths.some(p => paths.includes(p))) || [];
  const covered = new Set(changes.flatMap(c => c.paths));
  for (const p of paths) if (!covered.has(p)) changes.push({ status: 'M', oldMode: '100644', newMode: '100644', paths: [p] });
  let spec = d.spec;
  const explicitRubric = policyApi.FACTORS.every(k => Number.isInteger(d.complexity?.[k]) && d.complexity[k] >= 0 && d.complexity[k] <= 2);
  // Ordinary prose can close a bounded advisory rubric. The inference is named
  // in unknown, so it never authorizes assign. Missing/poisoned prose stays unknown.
  // A Task-Facts declaration replaces the guess; reversibility and judgement then come from their rules.
  const guess = !prepared && taskFacts.status !== 'declared' && spec === undefined && !explicitRubric && paths.length
    && !unknown.includes('task-input-unknown') ? inferredSpec(text, role) : null;
  if (guess) {
    spec = guess;
    unknown.push('rubric-inferred-from-task-text');
  }
  let classified = null;
  // A prepared descriptor without a scope already names it; the classifier has nothing to read.
  if (prepared ? changes.length : spec !== undefined || changes.length) {
    try {
      if (spec !== undefined) classifier.validateSpec(spec);
      const classifierRole = { implementer: 'author', fixer: 'fixer', reviewer: 'pre-reviewer', certifier: 'certifier', architect: 'operator' }[role];
      const history = d.history || { failedRounds: 0, verdicts: [], defectClasses: [], unknowns: 0 };
      // The classifier receives actual modes and both staged and unstaged paths.
      // Missing launch history is explicit in the context, never represented as observed.
      classified = classifier.classifyTask({ packageId: 'launch-intake', role: classifierRole || 'author',
        changes, lines: repo?.lines ?? null, spec, history,
        manifestCtx: { manifest: new Set(policy.manifestOwned) } });
      if (!d.history) unknown.push('history-unknown');
      if (!prepared && spec === undefined && !explicitRubric && classified.complexity) unknown.push('rubric-inferred-from-scope');
    } catch (e) { unknown.push('classifier-input-invalid', code(e.code || e.message)); }
  }
  const ctx = { manifest: new Set(policy.manifestOwned.map(p => p.toLowerCase())) };
  const rows = paths.map(p => risk.classifyPath(p, ctx));
  const supplied = d.complexity;
  if (supplied !== undefined && (!plain(supplied) || Object.keys(supplied).some(k => !policyApi.FACTORS.includes(k)))) unknown.push('rubric-invalid');
  else if (supplied) for (const k of policyApi.FACTORS) if (supplied[k] !== undefined && (!Number.isInteger(supplied[k]) || supplied[k] < 0 || supplied[k] > 2)) unknown.push(`score-invalid-${k}`);
  if (role === 'unknown') unknown.push('role-unknown');
  const documentation = paths.length > 0 && paths.every(p => /\.(?:md|txt|rst)$/i.test(p));
  const domain = DOMAINS.includes(d.domain) ? d.domain : documentation && ['implementer', 'fixer'].includes(role) ? 'D-DOC' : dimensionRegistry.roleDimension(role);
  const computed = roundClassifier.classify({ role, domain, unknown }, facts, { manifestCtx: ctx, policy,
    declaredFactors: explicitRubric ? d.complexity : prepared ? undefined : classified?.complexity, coupled: structured?.count > 0 });
  if (prepared) for (const k of policyApi.FACTORS) {
    const declaredScore = prepared.facts.complexity.value[k].value;
    // The descriptor already weighed a declared, inferred or stream value of novelty and ambiguity.
    if (declaredScore !== null && ['novelty', 'ambiguity'].includes(k)) computed.factors[k] = declaredScore;
    else if (declaredScore !== null && computed.factors[k] !== null) computed.factors[k] = Math.max(computed.factors[k], declaredScore);
  }
  // Without a prepared descriptor a declaration still sets novelty and ambiguity, under the same text guard.
  const lateDeclaration = !prepared && taskFacts.status === 'declared';
  if (lateDeclaration) {
    const raised = require('./task-descriptor.cjs').guarded(taskFacts.facts, d);
    for (const k of ['novelty', 'ambiguity']) {
      computed.factors[k] = raised[k].value;
      if (raised[k].raised) notes.push(`${k}-declared-below-task-text`);
    }
  }
  if (prepared || lateDeclaration) {
    const api = require('./complexity.cjs');
    computed.tier = api.rubricTier(computed.factors, {}, prepared?.child ? api.childPolicy(policy) : policy);
  }
  // A decomposition plan states the minimum tier of a child (input.minTier); it raises the round tier, never lowers it.
  const statedFloor = prepared?.child?.tier ?? input.minTier;
  const planFloor = /^T[1-9]$/.test(statedFloor || '') ? Number(statedFloor.slice(1)) : 0;
  if (prepared?.child) {
    // The child scale uses all six factors. Plan facts can raise a measured score, while unread path facts stay unknown.
    computed.unknown = computed.unknown.filter(item => (computed.factors[item.split(':', 1)[0]] ?? null) === null);
    if (prepared.child.risk === 'A') computed.riskClass = 'A';
  }
  if (planFloor > (/^T[1-9]$/.test(computed.tier || '') ? Number(computed.tier.slice(1)) : 0)) computed.tier = `T${planFloor}`;
  const round = { facts, riskClass: computed.riskClass, factors: computed.factors, unknown: computed.unknown };
  const riskClass = round.riskClass;
  const riskKnown = Boolean(repo && paths.length && !unknown.includes('declared-paths-invalid') && !unknown.includes('diff-unknown'));
  // The frame and the advice share the same neutral numeric rubric. The
  // round keeps nulls and their reasons so an estimate never becomes an observation.
  const scores = Object.fromEntries(policyApi.FACTORS.map(k => [k, round.factors[k] ?? 0]));
  for (const k of policyApi.FACTORS) if (round.factors[k] === null) unknown.push(`score-unknown-${k}`);
  // One label per missing fact. A descriptor gap that leaves a tier factor unknown is already named by
  // that score label, a missing history by history-unknown; a gap that enters neither the tier nor the
  // reader independence of this role is reported beside the frame, never dropped.
  const outsideTier = [];
  // A lineage seen only in part cannot prove reader independence.
  if (READERS.includes(role) && prepared?.facts.lineage.source === 'stream-lower-bound') unknown.push('descriptor-lineage-lower-bound');
  for (const label of gaps) {
    const field = /^descriptor-([A-Za-z]+)-/.exec(label)?.[1];
    const covers = { paths: ['protectedPaths', 'reversibility', 'coupling'], priorRounds: ['novelty'], openQuestions: ['ambiguity'] }[field]
      || (policyApi.FACTORS.includes(field) ? [field] : null);
    if (covers?.some(k => round.factors[k] === null)) continue;
    // History enters the tier only through the classifier, as before; otherwise it is outside the tier.
    if (field === 'history' && classified) unknown.push('history-unknown');
    else if (field === 'lineage' && READERS.includes(role) || !field) unknown.push(label);
    else outsideTier.push(label);
  }
  // Keep the module count separate from the 0..2 score.
  if (classified) classified = { ...classified, paths, files: paths.length, riskClass, complexity: scores, coupling: classified.coupling,
    classifier: { ...classified.classifier, proposed: { ...classified.classifier.proposed, complexity: scores, coupling: classified.coupling } } };
  // The round kind: declared by the launcher or by the first line of the task file (its one fixed place), checked
  // against the tree and the merge before the launch; undeclared it stays out of the frame (unknown: treated as work). Every
  // other line of the task that names Round-Kind is ignored and reported by its line number.
  const kinds = require('./round-kind.cjs');
  const declaredKind = kinds.declared(input.roundKind ?? (deps.env || process.env).SELECTION_ROUND_KIND, text);
  // The facts of a claim that has a discount or a rule of its own. The measured change is counted from the base of the branch, and
  // from a stated base as well: a stated base can only add paths. A base that is not known leaves the change unknown.
  const claim = () => {
    let own = null;
    try { own = require('./launch-facts.cjs').branchBase(input, deps); } catch { /* git did not answer: the base stays unknown */ }
    const treeRun = treeRunner(deps.run, deps.readOnly);
    const tree = (deps.treeFacts || kinds.treeFacts)(input.worktree, input.mergeRef, treeRun, [own, ...(input.base ? [repo?.base || null] : [])]);
    // The scope the task text itself states, as written: its Task-Facts scope, else its plain scope; two scopes in one task state
    // nothing. Its write set and the paths a plan gave a child are stated too and only add paths. A path taken from the prose
    // of the task or from the diff is no statement.
    const stated = unknown.includes('task-scope-duplicate') ? null : declaredScope || (parsedTask.paths ?? null);
    const further = [...(Array.isArray(parsedTask.spec?.writeSet) ? parsedTask.spec.writeSet.flatMap(c => c?.paths ?? null) : []), ...(prepared?.child?.paths || [])];
    const valid = list => list.every(p => typeof p === 'string' && (normalisePath(p).ok || Boolean(declaredScope?.includes(p))));
    const all = [...(Array.isArray(stated) ? stated : []), ...further];
    return { ...tree, statedPaths: stated, declaredPaths: all.length && valid(all) ? all : null,
      refused: descriptorFacts.status === 'refused' || taskFacts.status === 'refused' || !valid(further) || ['task-input-unknown', 'task-scope-duplicate'].some(u => unknown.includes(u)) };
  };
  // fix and work have no discount: the scope of the frame is a note of their record. The path that refused a kind is printed beside
  // the reason; the record of a launch is closed and holds the reason alone.
  const { path: refusedPath, ...checkedKind } = declaredKind === null ? {}
    : kinds.check(declaredKind, kinds.PROOFS[declaredKind]?.changed ? claim() : { declaredPaths: declared.length ? declared : null });
  const roundKind = declaredKind === null ? null : checkedKind;
  const task = require('./launch-task.cjs').taskOf({ role, domain, riskClass, pathCount: paths.length, complexity: scores, unknown, ...(roundKind ? { roundKind } : {}) },
    { classified, descriptor: d, descriptorFacts, paths, roundTier: computed.tier });
  const change = deps.repository ? undefined : changeOf(input.worktree, repo,
    poisonedScope ? [] : declaredScope || (declared.length ? declared : undefined), input.ownerWord);
  // Apply uncertainty once across all missing facts, including the raw round scores.
  if (!prepared?.child && policy.taskPolicy.tierFactors.some(k => round.factors[k] === null)) {
    task.complexity = round.factors;
    task.tierFloor = planFloor || 1;
  }
  const { tier, changePath } = complexity(task, policy, change);
  if (deps.context) {
    if (change) deps.context.changePath = changePath;
    Object.assign(deps.context, { paths, descriptor: d, classified, roundKindIgnored: kinds.declaration(text).ignored, roundKindPath: refusedPath });
    // Kept beside the closed launch-task-frame/1: notes are known values with a caveat.
    deps.context.taskFacts = { declaration: taskFacts.status, notes: [...new Set(notes)].sort(), outsideTier: [...new Set(outsideTier)].sort() };
  }
  return { schema: 'launch-task-frame/1', role, domain, riskClass, riskKnown, round,
    ...(d.authorFamilies ? { authorFamilies: d.authorFamilies } : {}),
    ...(roundKind ? { roundKind } : {}),
    tier,
    complexity: scores, unknown: [...new Set(unknown)].sort(), policyHash: hash(policy),
    taskHash: text ? hash(text) : null, base: repo?.base || null, head: repo?.head || null,
    pathsHash: hash(paths), pathCount: paths.length, riskRules: [...new Set(rows.map(r => r.rule))].sort(), ...(scope ? { scope } : {}) };
}

function recommendation(shadow, context = {}) {
  const r = shadow?.resolver || {};
  const route = r.choice;
  const pool = ownerFilter.filterRoutes(route ? [route] : [], { ...context, alternativeRoutes: r.candidates || [] });
  const choice = pool.allowed.length && route && typeof route.client === 'string' && typeof route.model === 'string'
    ? { client: route.client, model: route.model, effort: route.effort || null } : null;
  return { schema: 'launch-selection-shadow/2', bank: context.bank || null, mode: 'shadow', launchAuthority: false,
    choice, source: code(r.source), reason: code(r.error || (route && !choice && pool.reason) || r.reason || r.terminal),
    status: r.error ? 'error' : choice ? 'recommended' : 'no-recommendation' };
}

// Single seam for author, certifier, wrapper and future operator queue callers.
// Runtime host extension: portable launchers do not acquire the operator kit's
// route-state dependencies merely by being installed or required.
const launchBridge = (moduleFile = path.resolve(__dirname, '../operator/assign-bridge.cjs')) => require(moduleFile);
function durationOf(context, taskFrame) {
  const fact = context.preparedDuration;
  const known = { status: 'known', ...fact };
  const { validAdmissionDuration } = require('../../.ai/bin/accounting/launch-record-validate.cjs').admissionSchema;
  if (fact?.taskHash === taskFrame.taskHash && !taskFrame.unknown.includes('task-input-unknown') && validAdmissionDuration(known)) return known;
  return { status: context.descriptorFacts?.status === 'refused' ? 'unknown' : 'missing', minutes: null, provenance: null, taskHash: null };
}
function intakeAdmission(input, mode, duration, reason, trace = {}, top = {}) {
  const { tupleKey, tupleOf } = ownerFilter;
  const keyOf = row => tupleKey(tupleOf(row));
  const extra = new Map();
  const exclude = (route, reasons) => {
    const k = keyOf(route);
    extra.set(k, [...(extra.get(k) || []), ...reasons]);
  };
  for (const { route, reasons } of top.excluded || []) exclude(route, reasons);
  for (const row of trace.raw?.pairExcluded || []) exclude(row, row.reasons || []);
  const proved = new Map((trace.advisoryCandidates || []).map(r => [keyOf(r), r]));
  const band = trace.inBand && new Set(trace.inBand.map(keyOf));
  const observed = trace.lineageKnown === true && trace.scopeKnown === true;
  const rows = new Map();
  for (const [pool, allowed] of [[trace.decision?.candidates || trace.raw?.candidates, true],
    [trace.decision?.excluded || trace.raw?.excluded, false]]) {
    for (const r of pool || []) {
      const k = keyOf(r);
      // The advice layer can resolve a proof condition for this exact route.
      const proof = proved.get(k);
      const row = { ...r, ...(proof && !allowed ? proof : {}), reasons: [...new Set([
        ...((proof && !allowed ? proof : r).reasons || []),
        ...(trace.lineageKnown === false ? ['certifier-lineage-unknown'] : []),
        ...(trace.scopeKnown === false ? ['task-frame-unusable'] : []),
      ])] };
      if (proof) {
        row.admissionBefore = r;
        row.admissionFacts = { ...row.admissionFacts, proof: true, ...(band ? { tier: band.has(k) } : {}) };
      }
      if (band && proof && !band.has(k)) exclude(row, ['no-proved-route-in-strength-band']);
      if (rows.has(k)) trace.complete = false;
      rows.set(k, { row, allowed: extra.has(k) ? false : observed ? allowed || Boolean(proof) : null, observed });
    }
  }
  for (const observation of trace.choiceRows || []) {
    const { row, reasons, refused } = observation;
    const previous = rows.get(keyOf(row));
    if (!previous) rows.set(keyOf(row), { row: { ...row, reasons: [...reasons, ...refused] }, allowed: refused.length ? false : null, observed: false });
    else if (refused.length) {
      exclude(row, refused);
      previous.allowed = false;
    }
  }
  const operator = input.advisoryOperator || input.operator;
  const launcher = input.launcher === 'cert-launch' ? input.launcher : input.admissionLauncher || null;
  return ownerFilter.admissionSnapshot({ launchId: input.launchId ?? null, launcher, mode: mode.mode, reason,
    candidates: [...rows.values()], exclusions: extra, ranked: top.ranked,
    recommended: top.selected, operator, chooser: input.ownerExplicit === true ? 'operator' : null,
    complete: trace.complete === true && observed, duration });
}
function capture(input, given = {}) {
  const deps = underSign(given);
  const modeApi = require('./host-mode.cjs');
  // Read host authority for every launch, including one missing its task file.
  const modeFile = Object.hasOwn(deps, 'modeFile') ? deps.modeFile : undefined;
  const mode = modeApi.read(modeFile, deps.now ? Date.parse(deps.now()) : Date.now(), { worktree: input.worktree, env: deps.env });
  const say = deps.say || input.say || (s => process.stderr.write(`${s}\n`));
  if (mode.mode !== 'off') say(`SELECTION mode=${mode.mode} reason=${mode.reason} expires=${mode.expiresAt || 'unknown'}`);
  // A host declaration that exists but is not in force is never a silent off.
  else if (['mode-expired', 'mode-missing-or-invalid'].includes(mode.reason)) say(`SELECTION mode=off reason=${mode.reason}`);
  const context = {};
  const admissionTrace = input.launchId || input.execution === true ? {} : null;
  const bankRoot = path.resolve(input.worktree || deps.bridgeDeps?.repoRoot || bankReader.ROOT);
  let bankSnapshot = null, bankError = null;
  try { bankSnapshot = (deps.loadBank || bankReader.load)(bankRoot, { now: deps.now ? deps.now() : undefined }); }
  catch (error) { bankError = error instanceof bankReader.BankError ? error.code.toLowerCase().replace(/_/g, '-') : 'bank-unavailable'; }
  if (bankSnapshot) context.bankSnapshot = bankSnapshot;
  // Off keeps the pre-aar3 intake output; the shadow still records the receipt (or the named bank refusal).
  if (mode.mode !== 'off') say(bankSnapshot ? bankReader.receiptLine(bankSnapshot.receipt, bankSnapshot.routes).trimEnd() : `BANK unavailable reason=${bankError}`);
  // In the last five days before the bank expires its WARN line follows the receipt; off prints neither.
  if (mode.mode !== 'off' && bankSnapshot?.warning) say(bankReader.warningLine(bankSnapshot.warning).trimEnd());
  // The model lists renew themselves in the background when they are due; a launch asks for it and never waits.
  const renewal = deps.readOnly === true ? null : (deps.startRefresh || require('./bank-update.cjs').startIfDue)(bankRoot);
  if (mode.mode !== 'off' && renewal) say(renewal);
  let taskFrame;
  try { taskFrame = frame(input, { ...deps, context }); }
  catch {
    const role = registeredRole(input.role) || 'unknown';
    const factors = Object.fromEntries(policyApi.FACTORS.map(k => [k, null]));
    taskFrame = { schema: 'launch-task-frame/1', role, domain: dimensionRegistry.roleDimension(role), riskClass: 'A', riskKnown: false, tier: require('./complexity.cjs').rubricTier(factors),
      round: { facts: { paths: null, priorRounds: null, openQuestions: null }, riskClass: 'A', factors,
        unknown: policyApi.FACTORS.map(k => `${k}:intake-unavailable`) },
      complexity: Object.fromEntries(policyApi.FACTORS.map(k => [k, 0])), unknown: ['intake-unavailable'],
      policyHash: hash('unavailable'), taskHash: null, base: null, head: null, pathsHash: hash([]), pathCount: 0, riskRules: [] };
  }
  const descriptorFacts = context.descriptorFacts || { status: 'refused', source: 'intake-unavailable' };
  const duration = durationOf(context, taskFrame);
  const taskDuration = duration.status === 'known'
    ? { minutes: duration.minutes, source: duration.provenance,
      ...(descriptorFacts.digest ? { descriptorDigest: descriptorFacts.digest } : {}) } : null;
  const rk = taskFrame.roundKind;
  if (context.roundKindIgnored?.length) say(`SELECTION round-kind-ignored lines=${context.roundKindIgnored.slice(0, 20).join(',')} place=line-1`);
  if (rk) say(`SELECTION round-kind declared=${rk.declared} kind=${rk.kind} check=${rk.check} reason=${rk.reason || 'none'} volume=${rk.volume ? `${rk.volume.files}:${rk.volume.basis}` : 'unknown'} tier=${taskFrame.tier}`
    + (context.roundKindPath === undefined ? '' : ` path=${JSON.stringify(context.roundKindPath)}`));
  // Off keeps the pre-aar3 intake output (AAR5) unless a declared version 2 descriptor mode is in force; the frame still
  // carries the descriptor facts and their unknowns.
  if (mode.mode !== 'off' || descriptorMode(input, deps)) say(`SELECTION descriptor=${descriptorFacts.status} source=${descriptorFacts.source}`
    + (descriptorFacts.facts ? ` facts=${Object.entries(descriptorFacts.facts).map(([k, v]) => `${k}:${v}`).join(',')}` : '')
    + (context.taskFacts && (context.taskFacts.declaration !== 'absent' || context.taskFacts.notes.length || context.taskFacts.outsideTier.length) ? ` declaration=${context.taskFacts.declaration} notes=${context.taskFacts.notes.join(',') || 'none'} outside-tier=${context.taskFacts.outsideTier.join(',') || 'none'}` : ''));
  if (mode.mode !== 'off') {
    let result;
    const operator = input.advisoryOperator || input.operator;
    const env = deps.env || process.env;
    // The eligibility request is a key of the decomposition for this capture only; the bridge never receives it.
    const { eligibilityProbe: ignoredProbe, ...bridgeInput } = input;
    const confirmModel = typeof input.confirmModel === 'string' && input.confirmModel ? input.confirmModel
      : typeof env.SELECTION_CONFIRM_MODEL === 'string' && env.SELECTION_CONFIRM_MODEL ? env.SELECTION_CONFIRM_MODEL : null;
    try { result = bankError ? { decision: null, unknown: [bankError], reason: bankError }
      : (deps.assignBridge || launchBridge()).recommendLaunch({ ...bridgeInput, operator, assignmentMode: mode.mode, confirmModel, lineageRuntimeDir: deps.runtimeDir }, taskFrame, context,
        { repoRoot: bankRoot, ...deps.bridgeDeps, ...(admissionTrace ? { admission: admissionTrace } : {}) }); }
    catch { result = { decision: null, unknown: ['assign-bridge-unavailable'], reason: 'assign-bridge-unavailable' }; }
    const decision = result.decision;
    // Fallback from assign is diagnostic only, never a second recommendation.
    const layerDecision = decision?.source === 'selection' && !decision.selectionFallback ? decision : null;
    const filterContext = { repoRoot: deps.bridgeDeps?.repoRoot, role: taskFrame.role, mode: mode.mode, tier: taskFrame.tier,
      ownerContext: { ...deps.bridgeDeps?.ownerContext, now: deps.bridgeDeps?.now || (deps.now ? deps.now() : new Date().toISOString()),
        activeSeats: deps.bridgeDeps?.activeSeats, taskFacts: result.taskFacts },
      independence: lineageIndependence(context.descriptor) };
    const selectedPool = ownerFilter.filterRoutes(layerDecision?.assignments || [], { ...filterContext, alternativeRoutes: layerDecision?.candidates || [] });
    const provedPool = mode.mode === 'advise' && result.advisoryRecommendation
      ? ownerFilter.filterRoutes([result.advisoryRecommendation], filterContext) : { allowed: [] };
    const selected = provedPool.allowed[0] || selectedPool.allowed[0];
    const rankedPool = ownerFilter.filterRoutes(layerDecision?.candidates || [], filterContext);
    if (provedPool.allowed.length && !rankedPool.allowed.some(r => r.client === selected.client && bankReader.sameModel(r.model, selected.model))) rankedPool.allowed.unshift(selected);
    const choice = selected ? { client: selected.client, model: selected.model, effort: selected.effort || null } : null;
    const actual = { client: operator?.client || null, model: operator?.model || null, effort: operator?.effort || null };
    const match = require('../../.ai/bin/lib/selection-metrics.cjs').compareRoutes(choice, actual);
    const differs = match === null ? null : !match;
    const ownerExplicit = input.ownerExplicit === true;
    const deviation = input.deviationReason || context.descriptor?.deviationReason || env.SELECTION_DEVIATION_REASON;
    const deviationCode = code(deviation) !== 'unknown' && !require('../../.ai/bin/lib/secrets.cjs').secretIn(deviation) ? code(deviation) : 'unknown';
    // The owner's classes are read only while the host mode is assign; an off declaration passes no class.
    const ownerClassesApi = require('./owner-classes.cjs');
    const ownerDeclaration = mode.mode === 'assign' ? ownerClassesApi.read(deps.ownerClassesFile) : { on: false, reason: 'mode-not-assign', classes: [] };
    const ownerAdmission = ownerClassesApi.admit(ownerDeclaration, taskFrame,
      { descriptor: context.descriptor, repositoryRole: repositoryRole(input.worktree) }, deps.assignState || {});
    const eligibility = modeApi.eligibility(mode, taskFrame, decision, ownerExplicit, ownerAdmission.ownerClass);
    const advice = { schema: 'launch-advice/1', mode: mode.mode, modeReason: mode.reason,
      ...(result.warnings?.length ? { warnings: result.warnings } : {}),
      ...(taskFrame.scope ? { scope: taskFrame.scope } : {}),
      taskClass: modeApi.taskClass(taskFrame), recommended: choice, actual, handOverride: ownerExplicit,
      ...(selected?.proofRecord ? { routeProof: { record: selected.proofRecord, client: selected.client, model: selected.model,
        condition: 'recheck-route-and-quota', launchAuthority: false } } : {}),
      deviationReason: deviationCode !== 'unknown' ? deviationCode
        : differs === false ? 'recommendation-followed'
        : differs === true ? 'operator-choice-reason-not-provided' : choice ? 'operator-choice-partial' : 'no-recommendation',
      ranked: rankedPool.allowed.slice(0, 3).map((r, i) => ({ rank: i + 1,
        client: r.client, model: r.model, effort: r.effort || null,
        costClass: code(r.billing || r.routeKind), estimatedCost: r.estimatedCost ?? null, priceBasis: r.priceBasis ?? null,
        reasons: [...new Set([...(r.reasons || []), ...(r.class ? [`class-${code(r.class)}`] : []),
          r.routeOrderReason || 'selection-ranked'])].map(code),
        unknown: (r.reasons || []).filter(s => /unknown|unproven|unverified/.test(s)).map(code) })),
      excluded: [...(layerDecision?.excluded || []), ...selectedPool.excluded.map(e => ({ ...e.route, reasons: e.reasons })),
        ...rankedPool.excluded.map(e => ({ ...e.route, reasons: e.reasons }))].map(r => ({
          client: r.client, model: r.model, effort: r.effort || null, reasons: (r.reasons || []).map(code) })),
      unknown: [...new Set([...taskFrame.unknown, ...(result.unknown || [])])].map(code).sort(),
      status: eligibility.status, reason: eligibility.reason };
    if (ownerExplicit && !(actual.client && actual.model)) advice.unknown.push('operator-choice-partial');
    // The one list of five (tools/assign/choice-list.cjs) and the operator's choice from it (an owner rule of the assignment layer): the rank the
    // operator took (--choice-rank, 0 when none fitted) and why, beside the rank the launched route really has in the list.
    if (result.choices) {
      advice.choices = { role: result.choices.role, kind: result.choices.kind || null, rules: result.choices.rules || null, reason: result.choices.reason || null,
        routes: (result.choices.choices || []).map(c => ({ rank: c.rank, client: c.client, model: c.model, payment: c.payment, bar: c.bar.state })),
        removed: (result.choices.removed || []).length };
      const rawRank = input.choiceRank ?? env.SELECTION_CHOICE_RANK;
      const rank = /^[0-5]$/.test(String(rawRank ?? '')) ? Number(rawRank) : null;
      const why = code(input.choiceReason || env.SELECTION_CHOICE_REASON);
      const at = advice.choices.routes.find(c => c.client === actual.client && bankReader.sameModel(c.model, actual.model));
      advice.operatorChoice = { rank, reason: why !== 'unknown' && !require('../../.ai/bin/lib/secrets.cjs').secretIn(String(input.choiceReason || env.SELECTION_CHOICE_REASON)) ? why : 'unknown',
        actualRank: at ? at.rank : 0, followed: rank !== null && rank > 0 && at?.rank === rank };
    }
    if (!choice && mode.mode === 'advise') advice.reason = code((selectedPool.excluded.length && selectedPool.reason) || result.reason || decision?.reason || 'no-eligible-route');
    if (mode.reason === 'mode-expiring') advice.unknown.push('mode-expiring');
    if (advice.status === 'requires-route-recheck' && advice.unknown.length) {
      advice.status = 'needs-operator-choice'; advice.reason = 'selection-facts-unknown';
    }
    // The eligibility of this launch as the fenced execution path would see it, before the advice-only refusal below:
    // a decomposition child is judged by it (.ai/bin/lib/decompose-services.cjs), and it is returned only when asked.
    const judged = { status: advice.status, reason: advice.reason, taskClass: advice.taskClass, ownerClass: ownerAdmission.ownerClass || null };
    // Only the fenced execution path supplies an execution policy. Advice
    // alone never authorizes a spawn or represents old argv as an assignment.
    if (advice.status === 'requires-route-recheck' && !(input.execution === true && deps.executionPolicy?.ok === true)) { advice.status = 'needs-operator-choice'; advice.reason = 'assign-execution-not-enabled'; }
    const models = { ...(result.modelAdvice || { schema: 'model-advice/1', dimension: null, reason: code(result.reason || 'model-advice-unavailable'), ranked: [], excluded: [] }),
      ...(taskFrame.scope ? { scope: taskFrame.scope } : {}) };
    const modelAdvice = require('./model-advice.cjs');
    if (context.changePath) Object.assign(models, modelAdvice.routing(context.changePath, models.conditions));
    if (mode.mode === 'assign') for (const passed of passOver(models, decision, result.choices)) say(`SELECTION assign-passed-over model=${passed.model} reasons=${passed.barred.map(code).join(',')}`);
    advice.models = modelAdvice.brief(models);
    // Assign mode names the top model; the operator confirms each launch by naming the launched model, and a launch
    // of another model needs a deviation reason. The fenced execution path keeps its own checks.
    if (mode.mode === 'assign' && input.execution !== true) {
      // Without a catalog the identities stay the names the operator gave, so an explicit deviation is still possible.
      const named = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/.test(s) ? s : null;
      const identities = models.confirm ? models
        : { ...models, actual: { modelId: named(actual.model) }, confirm: { given: confirmModel !== null, modelId: named(confirmModel) } };
      const refusals = pairRefusals(identities, actual, decision, result);
      advice.assignment = modelAssignment(identities, actual, deviationCode, refusals);
      if (refusals.length) say(`SELECTION launched-route-refused=${actual.client || 'unknown'}:${actual.model || 'unknown'} reasons=${refusals.map(code).join(',')}`);
      // A refused assignment needs the operator; an eligibility reason that already asks for the operator stays the
      // reason of the advice, and the assignment keeps its own reason.
      if (advice.assignment.status === 'refused' && advice.status !== 'needs-operator-choice') { advice.status = 'needs-operator-choice'; advice.reason = advice.assignment.reason; }
    }
    const selectionShadow = { schema: 'launch-selection-shadow/2', bank: bankSnapshot?.receipt || null, mode: 'shadow', launchAuthority: false,
      ...(taskDuration ? { taskDuration } : {}),
      choice, source: 'assign-bridge', reason: code(!choice ? (selectedPool.excluded.length && selectedPool.reason) || advice.reason : result.reason || decision?.reason),
      status: choice ? 'recommended' : 'no-recommendation', advice };
    const admission = admissionTrace && intakeAdmission(input, mode, duration, selectionShadow.reason, admissionTrace, {
      ranked: rankedPool.allowed, selected, excluded: [...selectedPool.excluded, ...rankedPool.excluded, ...(provedPool.excluded || [])],
    });
    if (admission?.launchId && ownerFilter.validAdmission(admission)) selectionShadow.admission = admission;
    const shadow = { resolver: { choice, source: 'assign-bridge', reason: selectionShadow.reason,
      catalogVersion: decision?.catalogVersion || null, hashes: decision?.catalogHashes || {}, exclusionSummary: decision?.exclusionSummary || {} },
      taskClass: taskFrame.tier, role: taskFrame.role, operator };
    const lines = [`SELECTION ${mode.mode} class=${advice.taskClass} status=${advice.status} reason=${advice.reason}${result.routeStateCounts ? ` route-state-stale=${result.routeStateCounts.stale} route-state-unknown=${result.routeStateCounts.unknown}` : ''} unknown=${advice.unknown.join(',') || 'none'}`,
      ...advice.ranked.map(r => `SELECTION rank=${r.rank} route=${r.client}:${r.model}:${r.effort || 'unknown'} cost=${r.costClass} estimatedCost=${r.estimatedCost ?? 'unknown'} priceBasis=${r.priceBasis ? JSON.stringify(r.priceBasis) : 'unknown'} reasons=${r.reasons.join(',')} unknown=${r.unknown.join(',') || 'none'}`),
      ...(advice.ranked.length < 3 ? [`SELECTION eligible=${advice.ranked.length} wanted=3 reason=${choice ? 'fewer-eligible-routes' : advice.reason}`,
        ...advice.excluded.map(r => `SELECTION excluded=${r.client}:${r.model} reasons=${r.reasons.join(',') || 'route-ineligible'}`)] : []),
      `SELECTION recommended=${choice ? `${choice.client}:${choice.model}` : 'none'} actual=${actual.client || 'unknown'}:${actual.model || 'unknown'} handOverride=${ownerExplicit} deviation=${advice.deviationReason}`];
    for (const line of lines) say(line);
    for (const warning of advice.warnings || []) say(`SELECTION WARN ${warning.code} seat=${JSON.stringify(warning.seat)} fix=${JSON.stringify(warning.fix)}`);
    if (advice.reason === 'task-frame-unusable') say('SELECTION recovery=declare-task-scope action="Add scope: <repo-relative-path>, ... to the pinned task file; repair invalid declarations named in unknown, then retry."');
    if (result.choices) {
      if (result.choices.reason) say(`SELECTION choices=0 wanted=5 role=${taskFrame.role} reason=${code(result.choices.reason)}`);
      else for (const line of require('./choice-list.cjs').lines(result.choices)) say(line);
      say(`SELECTION operator-choice rank=${advice.operatorChoice.rank ?? 'unknown'} actual-rank=${advice.operatorChoice.actualRank} reason=${advice.operatorChoice.reason} followed=${advice.operatorChoice.followed}`);
    }
    if (models.band) say(`SELECTION strength-band=${models.band.target} selected=${models.band.selected || 'none'} conditions=${(models.conditions || []).join(',') || 'none'}`);
    if (advice.routeProof) say(`SELECTION route-proof route=${advice.routeProof.client}:${advice.routeProof.model} record=${advice.routeProof.record} condition=recheck-route-and-quota launchAuthority=false`);
    for (const line of modelLines(models, advice.assignment)) say(line);
    if (result.shortlist) {
      say(`SELECTION shortlist=advice-only eligible=${result.shortlist.length} wanted=3-5 reason=${code(result.reason)} launchAuthority=false`);
      for (const r of result.shortlist) say(`SELECTION shortlist-rank=${r.rank} route=${r.client}:${r.model}:${r.effort || 'unknown'} client=${r.client} model=${r.model} family=${r.family} role=${r.role} score=${r.score ?? 'unknown'} scoreBasis=${JSON.stringify(r.scoreBasis)} reasons=${r.reasons.join(',') || 'selection-ranked'} unknown=${r.unknown.join(',') || 'none'} confirm=${r.confirm.join(',')}`);
    }
    // The full list of five for a reader that asks for it (deps.onChoices, the decomposition path): the recorded advice
    // names each choice without its effort, and that reader needs the effort the selection row carries. The result of
    // the capture and the record keep their form.
    if (typeof deps.onChoices === 'function' && result.choices && !result.choices.reason) deps.onChoices(result.choices);
    return { taskFrame, selectionShadow, shadow, ...(result.shortlist ? { shortlist: result.shortlist } : {}), ...(input.eligibilityProbe === true ? { eligibility: judged } : {}), ...(input.execution === true ? { admission, execution: { request: result.request, decision: layerDecision,
      taskFacts: result.taskFacts, bankPin: bankSnapshot?.pin || null, bankRoot, bankReceipt: bankSnapshot?.receipt || null } } : {}) };
  }
  let shadow, resolverAdmission;
  try {
    // Fields introduced for advice must not leak into the legacy shadow seam.
    const { advisoryOperator, ownerExplicit, launchOwner, say, eligibilityProbe, ...shadowInput } = input;
    const descriptorIndependence = lineageIndependence(context.descriptor);
    const independence = descriptorIndependence !== undefined ? descriptorIndependence : input.independence;
    const resolver = deps.shadowDeps?.resolver || require('../../.ai/bin/protocol-dispatch/resolver.cjs');
    // The selection reads the owner's registry of the host root, as the advice does (live-context.cjs registry).
    const hostRegistry = deps.shadowDeps?.resolverOpts?.hostRegistry || (deps.hostRegistry || require('./live-context.cjs').registry)(bankRoot);
    const shadowDeps = { ...(deps.shadowDeps || {}), ...(hostRegistry ? { resolverOpts: { ...deps.shadowDeps?.resolverOpts, hostRegistry } } : {}) };
    shadow = (deps.resolverShadow || require('../../docs/ops/resolver-shadow.cjs')).record({
      ...shadowInput, role: taskFrame.role, tier: taskFrame.tier, dimension: taskFrame.domain, taskFrame,
      ...(independence !== undefined ? { independence } : {}),
      stageKind: taskFrame.role === 'certifier' ? 'certification' : input.stageKind || 'other',
    }, { runtimeDir: deps.runtimeDir, ...shadowDeps, resolver: { shadowResolve: (i, o) => resolver.shadowResolve(i, {
      ...o, ...(input.launchId ? { observeAdmission: (rows, selected) => { resolverAdmission = { rows, selected }; } } : {}),
    }) } });
  } catch { shadow = { resolver: { error: 'resolver-error' } }; }
  if (bankError) shadow = { ...shadow, resolver: { choice: null, source: 'selection', reason: bankError } };
  const descriptorIndependence = lineageIndependence(context.descriptor);
  const selectionShadow = recommendation(shadow, { bank: bankSnapshot?.receipt || null, repoRoot: deps.shadowDeps?.resolverOpts?.repoRoot,
    tier: taskFrame.tier, ownerContext: deps.shadowDeps?.resolverOpts?.ownerContext,
    role: taskFrame.role, independence: descriptorIndependence !== undefined ? descriptorIndependence : input.independence });
  if (taskDuration) selectionShadow.taskDuration = taskDuration;
  if (input.launchId) {
    const resolved = resolverAdmission?.selected;
    const candidates = resolved?.admissible || [];
    const excluded = (resolverAdmission?.rows || []).filter(r => !candidates.includes(r)).map(r => ({
      ...r, reasons: [...(r.reasons || []), ...(r.excluded || []), ...(resolved?.excluded.find(e => e.id === r.id)?.excluded || [])],
    }));
    const admission = intakeAdmission(input, mode, duration, selectionShadow.reason, {
      raw: { candidates, excluded }, complete: false,
    }, { ranked: candidates, selected: selectionShadow.choice && resolved?.primary || selectionShadow.choice });
    if (ownerFilter.validAdmission(admission)) selectionShadow.admission = admission;
  }
  return { taskFrame, selectionShadow, shadow };
}

// The codes of the facts the selection only does not know: the conditions and the proof rule of the list of five (a route that answered a
// probe alone included), a missing effort, a missing aggregator price and the cautions of the money order.
function unknownFacts() {
  const { CONDITION, PROOF } = require('./choice-list.cjs'), { KINDS, PRICE_UNKNOWN } = require('./route-order.cjs');
  return new Set([...CONDITION, ...PROOF, 'route-probe-only', 'effort-unknown', PRICE_UNKNOWN, ...KINDS.flatMap(kind => KINDS.map(cheaper => `${kind}-while-${cheaper}-unknown`))]);
}

// The reasons that refuse the launched pair of client and model, empty when none does: its mark of a bad own record, the role rule that
// keeps it out of the list of five, its row among the exclusions of the decision, its absence from the routes the ranking allows, and a
// used up seat total. The pair is read by every name its client accepts (models.actual.launch is the launch spelling of a listed name).
// A fact the selection only does not know (a proof, a price) keeps a route out of the candidates and refuses no launch the operator
// confirms: the assignment of a model never asked for it. The role rule is read from the list, which judges a route with a proof and
// without one alike. Any code outside unknownFacts refuses, whatever its word: an unknown payment kind is a rule of assign mode
// (PROTO-DEC-0266 item 5), and a model whose client lost its list is offered nowhere.
// route-unavailable has two grounds: a measured refusal, and a route without a proof or with one older than the clock of the selection.
// The ranking has told them apart by the unknown proofs of the bridge (model-advice.cjs routeInfo), so the code refuses no route it calls
// live or unproven. The selection stops at a missing proof, before the balance and the quota of a route: those come from the launch check
// of the list of five.
function pairRefusals(models, actual, decision, { choices, reason } = {}) {
  const names = [actual.model, models.actual?.launch].filter(Boolean);
  const own = rows => (rows || []).filter(r => r.client === actual.client && names.some(name => bankReader.sameModel(r.model, name)));
  const routes = own((models.strengthRanked || models.ranked || []).flatMap(r => r.routes || []));
  const removed = own(choices?.removed).flatMap(r => r.reasons || []);
  const byRole = removed.filter(s => s.startsWith('role-rule-')).map(s => s.split(':')[0]);
  const facts = unknownFacts();
  if (routes.length && routes.every(r => ['live', 'unproven'].includes(r.state))) facts.add('route-unavailable');
  const excluded = own(decision?.candidates).length ? [] : [...own(decision?.excluded).flatMap(r => r.reasons || []),
    ...removed.filter(s => /^not-(?:launchable|allowed):/.test(s)).map(s => s.slice(s.indexOf(':') + 1))].filter(s => !facts.has(s));
  const reasons = [...new Set([...(routes.some(r => r.ownRecord) ? ['own-record-below-bar'] : []), ...byRole, ...excluded])];
  if (!reasons.length && !routes.length) reasons.push('launched-route-not-allowed');
  return reason === 'total-seat-cap-reached' ? [...reasons, reason] : reasons;
}
// The models no launch of this role may take now: pairRefusals refuses each of their routes. Such a model is marked with the reasons
// (barred) and the assignment goes to the next one; the marked models that stood before it are returned. A used up seat total bars no
// single model. A ranking without an own result keeps the recommendation it has.
function passOver(models, decision, choices) {
  const strength = models.strengthRanked || [], state = require('./own-rating.cjs').STATE;
  if (!models.launchRecommendation || !strength.some(r => r.scoreBasis?.state === state)) return [];
  for (const model of strength) {
    const refused = model.routes.map(route => pairRefusals({ strengthRanked: strength }, route, decision, { choices }));
    if (refused.length && refused.every(r => r.length)) model.barred = [...new Set(refused.flat())];
  }
  models.launchRecommendation = strength.find(r => r.routes.length && !r.barred) || null;
  return strength.slice(0, models.launchRecommendation ? strength.indexOf(models.launchRecommendation) : undefined).filter(r => r.barred);
}
// The assignment of one launch in assign mode: the route-row recommendation, its alternatives, the model the operator confirmed, the
// model and route that will run, and the deviation reason when the launched model is not the assigned one. A route with a bad own
// record (ownRecord, marked by the bridge) is neither assigned nor confirmed, and a barred model (passOver) is neither assigned nor an
// alternative: its launch is refused by its own reason. A model that stands on its own rating is confirmed at
// the measured setting alone: a launch at another one, or one that names none, needs a deviation reason. The launched pair of client and
// model is confirmed only when nothing refuses it (refusals, of pairRefusals): another open route of the model answers for itself alone.
function modelAssignment(models, actual, deviationCode, refusals = pairRefusals(models, actual, null)) {
  const strength = models.strengthRanked || models.ranked || [];
  const open = r => !r.barred && r.routes?.some(x => !x.ownRecord);
  const proposed = Object.hasOwn(models, 'launchRecommendation') ? models.launchRecommendation : strength.find(open);
  const top = proposed && open(proposed) && proposed.routeState !== 'no-route' ? proposed : null;
  const out = { schema: 'launch-model-assign/1', assigned: top ? top.model : null,
    alternatives: strength.filter(r => r.model !== top?.model && open(r)).slice(0, 4).map(r => r.model),
    confirmed: models.confirm?.modelId || null, actualModel: models.actual?.modelId || null,
    route: actual.client && actual.model ? { client: actual.client, model: actual.model } : null, deviation: null, status: 'refused', reason: null };
  const refuse = reason => Object.assign(out, { status: 'refused', reason });
  // An empty top assigns nothing, so it never lets a launch through by itself: only the operator's explicit deviation
  // (a confirmation naming the launched model and a reason code) starts a seat, and the record keeps both.
  if (!top) {
    if (!models.confirm?.given || !out.actualModel || !out.route || out.confirmed !== out.actualModel || deviationCode === 'unknown') return refuse('assignment-empty');
    return Object.assign(out, { status: 'deviation', reason: 'assignment-empty-deviation', deviation: deviationCode });
  }
  if (!models.confirm?.given) return refuse('model-confirmation-required');
  if (!out.actualModel || !out.route) return refuse('launched-model-unknown');
  if (out.confirmed !== out.actualModel) return refuse('confirmation-names-another-model');
  const ownRating = require('./own-rating.cjs'), basis = top.scoreBasis, atSetting = basis?.state !== ownRating.STATE || ownRating.runsAt(actual.effort, basis.setting);
  const barred = strength.some(r => r.barred && r.model === out.actualModel);
  const problem = refusals.includes('own-record-below-bar') ? 'own-record-below-bar' : out.actualModel !== top.model && !(barred && refusals.length) ? 'deviation-reason-required'
    : refusals.length ? code(refusals[0]) : atSetting ? null : actual.effort ? 'own-rating-at-another-setting' : 'own-rating-setting-not-named';
  if (!problem) return Object.assign(out, { status: 'confirmed', reason: 'assigned-model-confirmed' });
  if (deviationCode === 'unknown') return refuse(problem);
  return Object.assign(out, { status: 'deviation', reason: 'operator-deviation', deviation: deviationCode });
}
function modelLines(models, assignment) {
  const lines = [];
  if (models.selection) lines.push(`SELECTION work-kind=${models.selection.kind || 'unknown'} profile=${(models.profile || []).map(r => `${r.id}:${r.weight}`).join('+') || 'none'} source=${models.selection.source} role-dimension=${models.selection.roleDimension || 'none'}`);
  for (const row of models.selection?.fallbacks || []) lines.push(`SELECTION dimension-fallback=${row.from}:${row.to} models=${row.models} reason=${row.reason}`);
  if (models.scope) lines.push(`SELECTION ${models.scope.reason}`);
  const recommendation = models.launchRecommendation;
  lines.push(`SELECTION launch-recommendation model=${recommendation?.model || 'none'} strength-rank=${recommendation?.rank || 'none'} route-state=${recommendation?.routeState || 'no-route'}`
    + (recommendation?.proofRecord ? ` route=${recommendation.provedRoute.client}:${recommendation.provedRoute.model} proof=${recommendation.proofRecord}` : ''));
  for (const condition of models.conditions || []) lines.push(`SELECTION model-condition=${code(condition)}`);
  if (!models.ranked?.length) lines.push(`SELECTION model-top=empty reason=${code(models.reason)}`);
  for (const r of models.strengthRanked || models.ranked || []) {
    lines.push(`SELECTION model-rank=${r.rank} model=${r.model} family=${r.family} score=${r.score ?? 'unknown'} effort=${r.effort || 'basis'}`
      + ` benchmark=${r.scoreBasis.by || 'none'}:${r.scoreBasis.benchmarks.join('/') || 'none'} dimension=${models.dimension}`
      + ` price=${r.price ? `${r.price.inputPerM}/${r.price.outputPerM}@${r.price.basis.platform}` : 'unknown'} conditional=${r.conditional}`
      + ` route-now=${r.routeNow} route-state=${r.routeState || 'no-route'} reasons=${r.reasons.join(',')} unknown=${r.unknown.join(',') || 'none'} confirm=${r.confirm.join(',') || 'none'}`);
    for (const x of r.routes.slice(0, 4)) lines.push(`SELECTION model-route model=${r.model} route=${x.client}:${x.model} state=${x.state} proved=${x.provedAt || 'unknown'} cap=client:${x.clientCap ?? 'none'},route:${x.routeCap ?? 'none'}`);
  }
  if (assignment) lines.push(`SELECTION assign assigned=${assignment.assigned || 'none'} alternatives=${assignment.alternatives.join(',') || 'none'}`
    + ` confirmed=${assignment.confirmed || 'none'} actual=${assignment.actualModel || 'unknown'} route=${assignment.route ? `${assignment.route.client}:${assignment.route.model}` : 'unknown'}`
    + ` status=${assignment.status} reason=${assignment.reason} deviation=${assignment.deviation || 'none'}`);
  return lines;
}

// The role the repository of the task worktree declares (source or installed); unreadable is unknown, never installed.
function repositoryRole(worktree) {
  try {
    const role = require('../../.ai/bin/lib/text-safe.cjs').parseJsonUnique(fs.readFileSync(path.join(path.resolve(worktree), 'protocol-manifest.json'), 'utf8')).role;
    return ['source', 'installed'].includes(role) ? role : null;
  } catch { return null; }
}

function lineageIndependence(descriptor) {
  if (descriptor?.independence !== undefined) return descriptor.independence;
  const lineage = descriptor?.lineage;
  if (lineage === undefined || lineage === null) return undefined;
  if (!plain(lineage) || !['author', 'fixer', 'preReviewer', 'operator', 'certifiers'].every(k => Array.isArray(lineage[k]))) return null;
  return { lineage: ['author', 'fixer', 'preReviewer', 'operator', 'certifiers'].flatMap(k => lineage[k]) };
}
module.exports = { frame, capture, repository, descriptor, inferredSpec, prosePaths, trackedPaths, recommendation, modelAssignment, pairRefusals, DOMAINS, operational };
