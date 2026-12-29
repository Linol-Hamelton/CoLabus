'use strict';
const path = require('node:path');
const { PLAN_SCHEMA, schemaErrors, writablePaths } = require('./plan-contract.cjs');
const risk = require('../../../docs/ops/risk-class.cjs');
const { normalisePath } = require('./package-risk.cjs');
const safe = require('./path-safe.cjs');
const protectedPaths = require('./protected-paths.cjs');
// Generator ownership is read from the existing owning inventory, never copied.
const generated = () => require('./plan-contract.cjs').owningOutputs();
const key = p => p.toLowerCase(); // Portable plans may later execute on Windows.
function normalizeFile(p) {
  if (typeof p !== 'string' || /^(?:[a-z]:|[\\/])/i.test(p) || /[*?[\]{}]/.test(p)) return null;
  const raw = p.replace(/\\/g, '/');
  // Validate every real name, including a segment later removed by '..'.
  for (const segment of raw.split('/')) {
    if (['', '.', '..'].includes(segment)) continue;
    if (segment.toLowerCase() === '.git' || protectedPaths.hasProtectedName(segment,{mode:'segment'}) || !normalisePath(segment).ok) return null;
  }
  const n = path.posix.normalize(raw).replace(/\/$/, '');
  return normalisePath(n).ok ? n : null;
}
function pathProblem(p) {
  return normalizeFile(p) === p ? null : 'canonical repository file path required';
}
function validatePlan(plan, { root } = {}) {
  const errors = schemaErrors(plan, PLAN_SCHEMA);
  const invalid = () => ({ ok: false, errors, levels: [] });
  if (!plan || !Array.isArray(plan.nodes) || !Array.isArray(plan.requirements) || !Array.isArray(plan.generated)) return invalid();
  const add = (rule, card, field, reason) => errors.push({ rule, card, field, reason });
  // Identity/reference diagnostics remain available even with duplicate schema items.
  const identities = new Map();
  plan.nodes.forEach((c, i) => {
    if (!c || typeof c !== 'object' || typeof c.id !== 'string') return;
    if (identities.has(c.id)) add('card_id', c.id, `plan.nodes[${i}].id`, 'duplicate card id');
    else identities.set(c.id, c);
  });
  plan.nodes.forEach((c, i) => {
    if (!c || !Array.isArray(c.deps)) return;
    const seen = new Set();
    c.deps.forEach((dep, j) => {
      const field = `plan.nodes[${i}].deps[${j}]`;
      if (seen.has(dep)) add('deps', c.id, field, `duplicate dependency ${dep}`);
      seen.add(dep);
      if (dep === c.id || !identities.has(dep)) add('deps', c.id, field, `self or unknown dependency ${dep}`);
    });
  });
  // Do not inspect malformed fields as though they were executable card data.
  if (errors.some(e => e.rule === 'schema')) return invalid();
  const files = [...plan.generated.map(p => [p, 'plan', 'generated']),
    ...plan.nodes.flatMap(c => [...writablePaths(c).map(p => [p, c.id, 'writeScope']), ...c.protected.map(p => [p, c.id, 'protected'])])];
  for (const [p, card, field] of files) {
    if(root && protectedPaths.isProtectedPath(p,{root,mode:'segment'})) { add('file_path',card,field,`${p}: protected repository path`); continue; }
    const normalized = normalizeFile(p), problem = normalized ? null : 'unsafe repository file path';
    if (problem) add('file_path', card, field, `${p}: ${problem}`);
    else if (root) {
      const g = safe.realInside(root, normalized, { refuseHardlinks: true });
      if (!g.ok || (g.exists && g.type !== 'file')) add('file_path', card, field, `${p}: unsafe or not a file`);
    }
  }
  if (errors.some(e => e.rule === 'file_path')) return invalid();
  const owned = new Set([...generated(), ...plan.generated].map(p => key(normalizeFile(p))));
  const allTargets = plan.nodes.flatMap(writablePaths).map(p => key(normalizeFile(p)));
  const nodes = new Map();
  for (const c of plan.nodes) {
    if (c.role !== 'integration' && c.writeScope.length > 3 || c.outputKind === 'patch' && !c.writeScope.length) add('schema', c.id, 'writeScope', 'patch needs writable files; non-integration cards allow at most three; split by independent checks or ask the owner to resolve an indivisible scope');
    if(c.role !== 'integration' && writablePaths(c).length>3) add('schema',c.id,'outputs','at most three writable paths including artifacts; split by independent checks or ask the owner to resolve an indivisible scope');
    nodes.set(c.id, c);
    if (c.parent !== plan.id) add('reachable', c.id, 'parent', 'card does not belong to this parent');
    const targets = writablePaths(c).map(p => key(normalizeFile(p)));
    if (new Set(targets).size !== targets.length) add('file_path', c.id, 'writeScope', 'aliases name the same file');
    writablePaths(c).forEach((p, i) => {
      const k = key(normalizeFile(p));
      if (c.role !== 'integration' && [...owned].some(g => g === k || g.startsWith(k + '/') || k.startsWith(g + '/'))) add('generated_owner', c.id, `writeScope[${i}]`, `${p} belongs to the integration writer; move it to integrationNode`);
    });
    for (const p of c.protected) if (allTargets.includes(key(normalizeFile(p)))) add('protected', c.id, 'protected', `${p} is writable by a card`);
    const computed = risk.classifyMicroPaths(writablePaths(c).map(normalizeFile), { root });
    if (Number(c.risk[1]) < Number(computed.risk[1])) add('risk_class', c.id, 'risk', `declared ${c.risk} below path risk ${computed.risk}: ${computed.paths.filter(p => p.risk === computed.risk).map(p => p.path).join(',')}`);
    c.requirementIds.forEach((r, i) => { if (!plan.requirements.includes(r)) add('coverage', c.id, `requirementIds[${i}]`, `unknown parent requirement ${r}`); });
  }
  // Kahn waves: nodes become ready only after all their providers have left a wave.
  const done = new Set(), levels = [];
  while (done.size < nodes.size) {
    const ready = [...nodes.values()].filter(c => c.parent === plan.id && !done.has(c.id) && c.deps.every(d => done.has(d))).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (!ready.length) break;
    const locks = new Map();
    for (const c of ready) for (const [i, p] of writablePaths(c).entries()) {
      const k = key(normalizeFile(p));
      // Prefix conflicts also prevent a file/directory collision during execution.
      for (const [held, owner] of locks) if (k === held || k.startsWith(held + '/') || held.startsWith(k + '/')) add('file_lock_disjoint', c.id, `plan.nodes[${plan.nodes.indexOf(c)}].writeScope[${i}]`, `${normalizeFile(p)} also owned by ${owner} at level ${levels.length}`);
      locks.set(k, c.id);
    }
    levels.push(ready.map(c => c.id));
    ready.forEach(c => done.add(c.id));
  }
  const visiting = new Set(), visited = new Set(), stack = [];
  function visit(id) {
    if (visiting.has(id)) { add('dag', 'plan', 'deps', `cycle ${[...stack.slice(stack.indexOf(id)), id].join(' -> ')}`); return; }
    if (visited.has(id) || !nodes.has(id)) return;
    visiting.add(id); stack.push(id);
    for (const dep of nodes.get(id).deps) visit(dep);
    stack.pop(); visiting.delete(id); visited.add(id);
  }
  for (const id of [...nodes.keys()].sort()) visit(id);
  for (const c of nodes.values()) if (!done.has(c.id)) add('reachable', c.id, 'deps', 'card is not reachable in parent DAG levels');
  for (const r of plan.requirements) if (![...nodes.values()].some(c => done.has(c.id) && c.requirementIds.includes(r))) add('coverage', 'plan', 'requirements', `uncovered requirement ${r}`);
  return { ok: !errors.length, errors, levels: errors.length ? [] : levels };
}
function behaviouralCheck(check) {
  return !!check && !check.argv.includes('--check') && !check.argv.includes('-c') &&
    !!check.negativeControl?.message && !!check.positiveControl &&
    Object.keys(check.protectedHashes || {}).length > 0 &&
    (check.mode === 'fix' || Array.isArray(check.negativeControl.argv));
}
// Draft expansion remains readable. Approval and execution preparation require readiness.
function validateReady(plan, options = {}) {
  const valid = validatePlan(plan, options);
  if (!valid.ok) return valid;
  const withIntegration = validatePlan({...plan,nodes:[...plan.nodes,plan.integrationNode]},options);
  if (!withIntegration.ok) return withIntegration;
  const errors = [], C = require('./plan-contract.cjs');
  const add = (field,reason) => errors.push({rule:'plan_readiness',card:'plan',field,reason});
  const cards = [...plan.nodes,plan.integrationNode], ids = new Map(cards.map(c => [c.id,c]));
  if (ids.size !== cards.length) add('integrationNode.id','integration must have a distinct ID; rename and reseal it');
  if (plan.integrationNode.parent !== plan.id || plan.integrationNode.base !== plan.baseTree)
    add('integrationNode','parent and base must match; reseal the integration card on the plan base');
  for (const c of cards) {
    if (c.base !== plan.baseTree) add(`${c.id}.base`,'collect facts on the actual wave base and reseal the card');
    if (c.verification_pending || !c.acceptance.every(behaviouralCheck)) add(`${c.id}.acceptance`,'supply protected behavioural checks with negative and positive controls; syntax is insufficient');
  }
  const graph = new Map(plan.nodes.map(c => [c.id,c]));
  if (plan.mode === 'whole' && plan.nodes.length !== 1) add('mode','a whole plan needs one author card; use split mode and reserve assembly for independent leaves');
  for (const edge of plan.edges) {
    const producer = graph.get(edge.producer), consumer = graph.get(edge.consumer);
    const output = producer?.outputs.find(o => o.ref === edge.artifact);
    const input = consumer?.inputs.find(i => i.ref === edge.artifact);
    if (!producer || !consumer || !consumer.deps.includes(producer.id) || !output || !input ||
        input.contract !== output.contract || edge.schemaHash !== C.digest(output.contract))
      add('edges','restore the provider, dependency and matching pinned interface contract, then reseal');
  }
  for (const consumer of plan.nodes) for (const input of consumer.inputs) {
    for (const producer of plan.nodes.filter(c => c.id !== consumer.id && c.outputs.some(o => o.ref === input.ref))) {
      if (!plan.edges.some(e => e.producer === producer.id && e.consumer === consumer.id && e.artifact === input.ref))
        add('edges','restore the edge for each materialized provider input, then reseal the affected subgraph');
    }
  }
  for (const r of plan.requirements) if (!plan.coverage.some(c => c.requirement === r && graph.get(c.node)?.requirementIds.includes(r) &&
      graph.get(c.node)?.acceptance.some(a => a.id === c.check))) add('coverage','map every requirement to a real behavioural check before approval');
  if (JSON.stringify(plan.waves) !== JSON.stringify(valid.levels)) add('waves','regenerate waves from the dependency graph before approval');
  if (plan.mode === 'split' && plan.nodes.length > 1) {
    if (plan.nodes.some(c => !plan.integrationNode.deps.includes(c.id)) || plan.integrationNode.deps.some(id => !graph.has(id)))
      add('integrationNode.deps','make assembly depend on every leaf and check card');
    for (const name of ['verification','assembly','repair']) if (plan.budget[name].minutes <= 0)
      add(`budget.${name}`,'reserve positive minutes for verification, assembly and repair before the first wave');
    for (const unit of ['tokens','calls','minutes']) if ((plan.integrationNode.budget[unit] || 0) > (plan.budget.assembly[unit] || 0))
      add('budget.assembly','fund the integration card in the separate assembly row before dispatch');
  }
  const scope = new Set([...plan.nodes.flatMap(writablePaths),...plan.generated]);
  if ([...scope].some(p => !writablePaths(plan.integrationNode).includes(p))) add('integrationNode.writeScope','include accepted paths and declared generated files in the assembly scope');
  const integrationRisk = risk.classifyMicroPaths(writablePaths(plan.integrationNode), {root:options.root});
  if (Number(plan.integrationNode.risk[1]) < Number(integrationRisk.risk[1])) add('integrationNode.risk','raise assembly risk to the project path policy and obtain the required approval');
  return {ok:errors.length === 0,errors,levels:errors.length ? [] : valid.levels};
}
// Draft expansion only: keep semantic fields visible for the planner to specialize.
// Conservative chains never infer that two parts of one requirement are independent.
function splitPlan(input, options = {}) {
  const schema = { ...PLAN_SCHEMA, properties: { ...PLAN_SCHEMA.properties, nodes: { ...PLAN_SCHEMA.properties.nodes,
    items: { ...PLAN_SCHEMA.properties.nodes.items, allOf:PLAN_SCHEMA.properties.nodes.items.allOf.slice(0,1), properties: { ...PLAN_SCHEMA.properties.nodes.items.properties,
      writeScope: { ...PLAN_SCHEMA.properties.nodes.items.properties.writeScope, maxItems: 3000 } } } } } };
  const errors = schemaErrors(input, schema);
  if (errors.length) return { ok: false, errors };
  const p = structuredClone(input), last = new Map(), expanded = [], needs_verification_review = [];
  for (const c of p.nodes) {
    c.writeScope = c.writeScope.map(name => normalizeFile(name) || name).sort();
    const count = Math.max(1, Math.ceil(c.writeScope.length / 3)), parts = [];
    for (let i = 0; i < count; i++) {
      const id = count === 1 ? c.id : `${c.id}-part-${i + 1}`;
      parts.push({ ...structuredClone(c), id, writeScope: c.writeScope.slice(i * 3, (i + 1) * 3),
        budget: Object.fromEntries(Object.entries(c.budget).map(([k,v])=>[k,Math.max(1,Math.floor(v/count)+(i<v%count?1:0))])) });
      if (count > 1) { parts.at(-1).verification_pending = true; needs_verification_review.push(id); }
    }
    last.set(c.id, parts.at(-1).id); expanded.push({ original: c, parts });
  }
  p.nodes = expanded.flatMap(({ original, parts }) => parts.map((part, i) => ({ ...part,
    deps: i ? [parts[i - 1].id] : original.deps.map(d => last.get(d) || d) })));
  for(const k of ['tokens','calls','minutes']) if(p.nodes.some(c=>c.budget[k]!==undefined)) p.budget.children[k]=Math.max(p.budget.children[k]??0,p.nodes.reduce((n,c)=>n+(c.budget[k]??0),0));
  const valid = validatePlan(p, options);
  return valid.ok ? { ...valid, plan: p, needs_verification_review } : valid;
}
function refusal(e) {
  const clean = s => String(s).replace(/[\x00-\x1f\x7f\u2028\u2029]/g, ' ');
  return `[${clean(e.rule)}] refused ${clean(e.card || 'plan')} on ${clean(e.field)}: ${clean(e.reason)}`;
}
module.exports = { validatePlan, validateReady, behaviouralCheck, validateCard:require('./plan-contract.cjs').assertCard, splitPlan, normalizeFile, pathProblem, refusal };
