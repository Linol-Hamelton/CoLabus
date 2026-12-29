'use strict';
// Facts come from Git objects at the named base, never from a mutable checkout.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const C = require('./plan-contract.cjs');
const { closedGitEnv } = require('../repo-paths.cjs');
const fail = reason => { throw Error(`${reason}; coordinator must correct the task and collect facts again`); };
function git(root, args, allowed = [0], raw = false) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: raw ? null : 'utf8', env: closedGitEnv(),
    windowsHide: true, timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.signal || !allowed.includes(r.status)) fail('pinned-tree-unavailable');
  return r.stdout;
}
function taskErrors(task) {
  const errors = [];
  if (task?.schema !== 'task/1' || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(task.id || '') ||
      !/^[a-f0-9]{40}$/.test(task.baseTree || '') || !task.goal?.trim() ||
      !['patch', 'answer', 'artifact'].includes(task.outputKind) || !Array.isArray(task.declaredPaths) ||
      !Array.isArray(task.requirements) || !task.requirements.length) errors.push('task identity, full base, goal, outputKind, declaredPaths and requirements are required');
  const ids = new Set();
  for (const r of task?.requirements || []) {
    if (!r || !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(r.id || '') || ids.has(r.id) ||
        typeof r.behaviour !== 'string' || !r.behaviour.trim() || typeof r.example !== 'string' || !r.example.trim()) errors.push('requirements need unique IDs, behaviour and an example');
    ids.add(r?.id);
  }
  for (const p of task?.declaredPaths || []) { try { C.fileName(p); } catch { errors.push('declaredPaths need canonical non-secret repository files'); } }
  if (new Set(task?.declaredPaths || []).size !== task?.declaredPaths?.length) errors.push('declaredPaths contain duplicates');
  return errors;
}
function components(files, edges) {
  let next = 0;
  const indexes = new Map(), lows = new Map(), stack = [], active = new Set(), result = [];
  const adjacent = new Map(files.map(f => [f, []]));
  for (const e of edges) if (adjacent.has(e.producer) && adjacent.has(e.consumer)) adjacent.get(e.producer).push(e.consumer);
  function visit(v) {
    indexes.set(v, next); lows.set(v, next++); stack.push(v); active.add(v);
    for (const w of adjacent.get(v)) {
      if (!indexes.has(w)) { visit(w); lows.set(v, Math.min(lows.get(v), lows.get(w))); }
      else if (active.has(w)) lows.set(v, Math.min(lows.get(v), indexes.get(w)));
    }
    if (lows.get(v) === indexes.get(v)) {
      const group = []; let w;
      do { w = stack.pop(); active.delete(w); group.push(w); } while (w !== v);
      result.push(group.sort());
    }
  }
  for (const f of [...files].sort()) if (!indexes.has(f)) visit(f);
  return result.sort((a,b) => a[0].localeCompare(b[0], 'en'));
}
function collectFacts(task, { root = process.cwd() } = {}) {
  if (taskErrors(task).length) fail('invalid-task');
  const baseTree = git(root, ['rev-parse', '--verify', task.baseTree + '^{commit}']).trim();
  if (baseTree !== task.baseTree) fail('base-mismatch');
  const rows = git(root, ['ls-tree', '-r', '-z', baseTree]).split('\0').filter(Boolean);
  const inventory = new Map(rows.map(row => { const m = /^(\d+) blob ([a-f0-9]{40})\t(.+)$/s.exec(row); return m ? [m[3], { mode:m[1], blob:m[2] }] : [row.split('\t')[1], {mode:'unsupported'}]; }));
  const blob = name => {
    C.fileName(name);
    const entry = inventory.get(name);
    if (!entry || !['100644','100755'].includes(entry.mode)) fail('base-file-missing-or-linked');
    return git(root, ['show', `${baseTree}:${name}`], [0], true);
  };
  const unknowns = ['contextTokens is a conservative UTF-8 byte upper bound, not an observed tokenizer count',
    'dynamic imports and runtime schema consumers require declared dependency inputs'];
  const candidates = [...task.declaredPaths].sort().map(p => {
    const entry = inventory.get(p);
    if (entry && !['100644','100755'].includes(entry.mode)) fail('candidate-is-not-a-regular-file');
    const bytes = entry ? Buffer.from(blob(p), 'utf8') : null;
    return {path:p, evidence:{source:'task.declaredPaths', baseTree, blob:entry?.blob || null},
      bytes:bytes?.length || 0, hash:C.digest(bytes || Buffer.alloc(0)), exists:!!entry};
  });
  const edges = [], seen = new Set(), unresolved = [];
  const imports = git(root, ['grep', '-n', '-I', '-e', 'require[(]', '-e', 'from ', '-e', 'import ', baseTree, '--', '*.cjs', '*.js', '*.mjs', '*.ts', '*.tsx'], [0,1]);
  for (const line of imports.split('\n')) {
    const m = /^[a-f0-9]{40}:(.+?):(\d+):(.*)$/.exec(line);
    if (!m) continue;
    const consumer = m[1];
    try { C.fileName(consumer); } catch { continue; }
    for (const match of m[3].matchAll(/(?:require\(\s*|from\s+|import\s+)["'](\.[^"']+)["']/g)) {
      const stem = path.posix.normalize(path.posix.join(path.posix.dirname(consumer), match[1]));
      const producer = [stem, ...['.cjs','.js','.mjs','.ts','.tsx','.json','/index.cjs','/index.js'].map(ext => stem + ext)].find(p => inventory.has(p));
      if (!producer) { if (task.declaredPaths.includes(consumer)) unresolved.push({consumer, ref:match[1], line:Number(m[2])}); continue; }
      const id = producer + '\0' + consumer;
      if (!seen.has(id)) { seen.add(id); edges.push({producer, consumer, artifact:producer, evidence:{baseTree, line:Number(m[2]), kind:'static-import'}}); }
    }
  }
  // Schema dependencies are explicit, pinned interfaces; verify both endpoints in the tree.
  for (const e of task.dependencies || []) {
    if (!task.declaredPaths.includes(e.producer) || !task.declaredPaths.includes(e.consumer)) fail('dependency-outside-candidates');
    const bytes = blob(e.artifact);
    if (C.digest(Buffer.from(bytes)) !== e.hash) fail('dependency-interface-hash-mismatch');
    if (!seen.has(e.producer + '\0' + e.consumer)) edges.push({producer:e.producer, consumer:e.consumer, artifact:e.artifact, evidence:{baseTree, kind:'declared-interface', hash:e.hash}});
    seen.add(e.producer + '\0' + e.consumer);
  }
  edges.sort((a,b) => (a.producer + ':' + a.consumer).localeCompare(b.producer + ':' + b.consumer, 'en'));
  const selected = new Set(task.declaredPaths), internal = edges.filter(e => selected.has(e.producer) && selected.has(e.consumer));
  const groups = components(task.declaredPaths, internal);
  if (unresolved.length) unknowns.push('unresolved static imports need coordinator investigation');
  const generated = C.owningOutputs().filter(p => selected.has(p));
  if (selected.has('protocol-manifest.json')) generated.push('protocol-manifest.json');
  const controls = [];
  for (const card of task.controls || []) {
    C.assertCard(card, {base:baseTree});
    if (C.writablePaths(card).some(p => !task.declaredPaths.includes(p))) fail('control-write-outside-declared-paths');
    for (const check of [...card.acceptance, ...card.holdout]) for (const p of card.protected) {
      if (C.digest(Buffer.from(blob(p))) !== check.protectedHashes[p]) fail('control-not-pinned-on-base');
    }
    controls.push(card);
  }
  if (!controls.length) unknowns.push('no sealed behavioural control is available; create a check card before implementation');
  const risk = require('../../../docs/ops/risk-class.cjs').classifyMicroPaths(task.declaredPaths, {root});
  const facts = {schema:'task/1', id:task.id, project:task.project || 'repository', baseTree, goal:task.goal,
    requirements:task.requirements, outputKind:task.outputKind, declaredPaths:task.declaredPaths,
    candidatePaths:candidates, consumers:edges.filter(e => selected.has(e.producer)), dependencies:internal,
    cycles:groups.filter(g => g.length > 1 || internal.some(e => e.producer === g[0] && e.consumer === g[0])), groups,
    generated:[...new Set(generated)].sort(), contextTokens:candidates.reduce((n,c) => n + c.bytes, 0),
    runner:[...new Set(controls.flatMap(c => c.acceptance.map(a => a.executor || a.runner)))], controls,
    precedents:[], unknowns, unresolved, risk, filesEst:candidates.length, indexVersion:C.digest(rows),
    deadline:task.deadline || null, urgent:task.urgent === true, budgetRef:task.budgetRef || null};
  return facts;
}
module.exports = { collectFacts, taskErrors, components };
