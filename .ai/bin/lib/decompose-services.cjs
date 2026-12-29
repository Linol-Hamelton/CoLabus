'use strict';
// decompose-services.cjs - the trusted controller services of the main decomposition CLI (frame sections 1, 3 and 4)
// for preview, approve, budget raise and close. The contract is the one the tests inject into decompose-planner-io:
//   facts(root, file, record)   the facts of the base commit of the record, with the source pins of its trusted intake;
//   prepare(root, record)       the planner context from the committed intake and the selection of every role
//                               from the shared selection layer: the advice of each role with the plan's minimum tier,
//                               filtered by the lineage and the writers before a reader is chosen;
//   authorize(root, authority)  true only for an owner act (PROTO-DEC-NNNN or DEC-NNNN) that is an accepted block with a
//                               human approval line in .ai/DECISIONS.md of the committed head, read by the decision
//                               reader of the validator and the owner act check of the assignment engine;
//   propose(input)              the planner seat of a committed intake from the same selection layer (role architect),
//                               recorded as planner-run/1 with engine-named or operator-named; nothing is launched;
//   controller(opts)            the services of children run on an approved decomposition/2 record: the context from
//                               the preserved proposal, the selection of every role as for preview, a route and quota
//                               re-check before the intent of a spawn, the isolated worktree in the approved directory,
//                               the launch entry and the observations of the seat.
// Advise mode: the operator names one rank of each printed list (--choice CHILD:ROLE=RANK) and every choice is recorded
// as operator-named; assign mode takes rank 1 of each list and records it as engine-named, and an operator choice is an
// override. In assign mode each role is judged as a direct launch of the same role, class, risk, tier and route would be
// (assignVerdict below); a refused role falls back to advise for that role alone, with its reason. A part that cannot be known is a named refusal, never a default route or a pass. preview and approve launch
// no seat, reserve no quota and write no file; propose writes only its planner-run/1 record; the controller services
// launch a child seat only through the launch entry, after the re-check, inside the approved worktree directory.
const crypto = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const planner = require('./decompose-planner.cjs');
const decompose = require('./decompose.cjs');
const pathSafe = require('./path-safe.cjs');
// The assign launcher is loaded at run time from a resolved path: it is operator tooling with its own operator-knowledge
// dependencies, not part of the module closure the pilot kit ships with the launch wrapper (docs/ops/pilot-install.cjs follows
// literal relative requires only). A copy without it judges no role eligible (assign-launcher-unavailable), never a pass.
const ASSIGN_EXECUTE_MODULE = path.join(__dirname, '..', '..', '..', 'tools', 'assign', 'assign-execute.cjs');

const POLICY_REL = 'docs/ops/selection-policy.json';
const DECISIONS_REL = '.ai/DECISIONS.md';
// A prepared descriptor and an advice proof live as long as one owner reading of the preview, never longer.
const TTL_MS = 30 * 60 * 1000;
const CAPTURE_ROLE = Object.freeze({ author: 'author', fixer: 'fixer', reviewer: 'reviewer', certifier: 'certifier' });
const KIND = Object.freeze({ author: 'author', fixer: 'fix-round', reviewer: 'pre-review', certifier: 'certify' });
const BILLING = Object.freeze({ subscription: 'subscription', 'subscription-pool': 'subscription', 'token-plan': 'subscription',
  local: 'local', free: 'free', 'free-nim': 'free', api: 'api', 'api-key': 'api', paid: 'api' });
const CHOICE = /^([a-z0-9][a-z0-9-]{2,47}):(author|fixer|reviewer|certifier)=([1-9])$/;
const FAMILY = /^[a-z][a-z0-9-]{1,31}$/;
const fail = (code, where, detail) => ({ ok: false, refusals: [{ code, where, detail }], value: null });
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const tierOf = t => (/^T[1-9]$/.test(t || '') ? Number(t.slice(1)) : 0);
const code = v => (typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(v) ? v : 'unknown');

function assemblyCapacity(assembly) {
  const ready = ['rights','generators','readers','trialMerge'].every(key => assembly?.[key] === true);
  const {integrationSeconds, verificationSeconds, verificationSlots, source} = assembly?.completion || {};
  const measured = Number.isFinite(integrationSeconds) && integrationSeconds >= 0 &&
    Number.isFinite(verificationSeconds) && verificationSeconds > 0 &&
    Number.isSafeInteger(verificationSlots) && verificationSlots > 0 &&
    typeof source === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(source);
  return {ready, completion:measured ? {integrationSeconds,verificationSeconds,verificationSlots,source} : null};
}

// The trusted intake of a parent: everything the planner packet needs that the base facts do not hold. It names its base,
// so it cannot be a file of that commit: it is read from the committed head of the root, never from the working tree.
const parentSchema = (() => {
  const p = planner.proposalSchema.properties.parent;
  const properties = Object.fromEntries(Object.entries(p.properties).filter(([k]) => k !== 'contractHash'));
  return { ...p, properties, required: p.required.filter(k => k !== 'contractHash') };
})();
const envelope = planner.envelopeSchema;
const intakeSchema = { type: 'object', additionalProperties: false,
  required: ['schema', 'taskFile', 'parent', 'sources', 'budget', 'envelope', 'estimates', 'reserved', 'lineage'],
  properties: {
    schema: { const: 'decompose-intake/1' },
    taskFile: { type: 'string', minLength: 1, maxLength: 240 },
    parent: parentSchema,
    sources: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 240 }, minItems: 1, maxItems: 256 },
    budget: planner.budgetSchema,
    envelope: { type: 'object', additionalProperties: false,
      required: ['roles', 'risks', 'tiers', 'billing', 'worktreeRoot', 'integrationBranch'],
      properties: Object.fromEntries(['roles', 'risks', 'tiers', 'billing', 'worktreeRoot', 'integrationBranch'].map(k => [k, envelope.properties[k]])) },
    estimates: { type: 'array', minItems: 2, maxItems: 8, items: { type: 'object', additionalProperties: false, required: ['child', 'tokens', 'minutes'],
      properties: { child: planner.proposalSchema.properties.children.items.properties.id,
        tokens: { type: 'integer', minimum: 1, maximum: 32000 }, minutes: { type: 'integer', minimum: 1, maximum: 240 } } } },
    reserved: { type: 'object', additionalProperties: false, required: ['tokens', 'minutes'],
      properties: { tokens: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, minutes: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } } },
    // The families of the planner seat and of the operator: every reader stays outside them.
    lineage: { type: 'array', items: { type: 'string', pattern: FAMILY.source, minLength: 2, maxLength: 32 }, minItems: 1, maxItems: 8 },
  } };

// planner-run/1 (frame section 4) with the planner seat of propose: who named it is part of the record, so a planner
// the operator named never counts as an engine assignment (N_DPF).
const str = (max, pattern) => ({ type: 'string', minLength: 1, maxLength: max, ...(pattern ? { pattern } : {}) });
const HEX64 = '^[0-9a-f]{64}$';
const refusalSchema = { type: 'object', additionalProperties: false, required: ['code', 'where', 'detail'],
  properties: { code: str(40), where: str(300), detail: str(1000) } };
const plannerAssignmentSchema = { type: 'object', additionalProperties: false,
  required: ['client', 'model', 'effort', 'family', 'billing', 'taskClass', 'rank', 'adviceRank', 'named', 'proofDigest'],
  properties: { client: str(64), model: str(128), effort: str(64), family: str(32, FAMILY.source), billing: { enum: ['subscription', 'local', 'free', 'api', 'unknown'] },
    taskClass: str(128), rank: { type: 'integer', minimum: 1, maximum: 9 }, adviceRank: { type: 'integer', minimum: 1, maximum: 99 },
    named: { enum: ['engine', 'operator'] }, proofDigest: str(64, HEX64) } };
const plannerRunSchema = { type: 'object', additionalProperties: false,
  required: ['schema', 'id', 'parentId', 'rootDigest', 'taskHash', 'base', 'packetDigest', 'policyDigest', 'plannerAssignment', 'attempts', 'status', 'proposalHash', 'refusals'],
  properties: { schema: { const: 'planner-run/1' }, id: str(64, HEX64), parentId: planner.proposalSchema.properties.parent.properties.id,
    rootDigest: str(64, HEX64), taskHash: str(64, HEX64), base: str(40, '^[0-9a-f]{40}$'), packetDigest: str(64, HEX64), policyDigest: str(64, HEX64),
    plannerAssignment: plannerAssignmentSchema,
    attempts: { type: 'array', minItems: 0, maxItems: 2, items: { type: 'object', additionalProperties: false, required: ['ordinal', 'launchId', 'outputDigest', 'refusals'],
      properties: { ordinal: { type: 'integer', minimum: 1, maximum: 2 }, launchId: str(64), outputDigest: str(64, HEX64), refusals: { type: 'array', minItems: 0, maxItems: 4096, items: refusalSchema } } } },
    status: { enum: ['planning', 'repairing', 'awaiting-approval', 'approved', 'blocked'] },
    proposalHash: { anyOf: [{ const: null }, str(64, HEX64)] }, refusals: { type: 'array', minItems: 0, maxItems: 4096, items: refusalSchema } } };
const plannerRunRel = parentId => `${decompose.DECOMPOSITIONS_DIR}${parentId}/planner-run.json`;

// The advice proof of a planner seat covers what the run is read for later; an engine name is covered too, so nobody turns an
// operator choice into one by hand. It is a content hash, no signature: it finds an edited run, not a rebuilt one.
const plannerProof = (parentId, a, packetDigest, policyDigest) => planner.hash({ schema: 'decompose-advice-proof/1', key: `${parentId}:planner`,
  client: a.client, model: a.model, effort: a.effort, billing: a.billing, adviceRank: a.adviceRank, taskClass: a.taskClass,
  packetDigest, policyDigest, ...(a.named === 'engine' ? { named: a.named } : {}) });

function git(root, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  const r = spawnSync('git', ['-c', 'core.hooksPath=disabled', '-C', root, ...args], { env: require('../repo-paths.cjs').closedGitEnv(env), maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return r.status === 0 ? r.stdout : null;
}
const show = (root, rev, rel) => git(root, ['cat-file', 'blob', `${rev}:${rel}`]);
const intakeRel = parentId => `${decompose.DECOMPOSITIONS_DIR}${parentId}/intake.json`;

// The owner act of an approval, a budget raise or a close (row A1 of HOST-FIXES-2.0.3): a decision id in either form
// the decision reader of the validator accepts, PROTO-DEC-NNNN of the protocol or DEC-NNNN of a host project.
const ACT = /^(?:PROTO-)?DEC-[0-9]{4}$/;
// An act is a block of the committed decision log that the validator reads (governance.cjs, CM-30 and CM-31) with no
// failure of its own (present once, a valid status and date, a non-placeholder approver, no dangling supersedes), and
// that the owner act check of the assignment engine reads as Accepted with an Approved by line. The validator reads the
// file of a root, so the committed bytes are given to it in a folder of their own, outside the repository.
function actAccepted(bytes, id) {
  if (!require('../../../tools/assign/assign-all-schema.cjs').approvedActs(bytes.toString('utf8')).has(id)) return false;
  const fs = require('node:fs');
  const holder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'decompose-act-'));
  try {
    fs.mkdirSync(path.join(holder, '.ai'));
    fs.writeFileSync(path.join(holder, ...DECISIONS_REL.split('/')), bytes);
    const failed = [];
    const read = require('../validator/governance.cjs').checkDecisionBlocks(holder, (cm, level, message) => {
      if (level === 'FAIL') failed.push(String(message));
    });
    if (!read || !read.seen.has(id)) return false;
    return !failed.some(m => m.startsWith(`${id} `) || m === `duplicate decision: ${id}`);
  } finally { fs.rmSync(holder, { recursive: true, force: true }); }
}

// The candidates of one advice: the list of five of the selection layer when it gives one, otherwise the ranked advice.
// The recorded list names no effort, so the effort of a route comes from the ranked advice of the same route, else from
// the full list of the same capture (the list it hands to deps.onChoices, launch-choices/1: each row keeps the effort
// of its selection row). The
// ranked advice holds at most three recommended routes and is empty when nothing is recommended, so it alone loses the
// effort of every other route of the list. Order is the advice order.
function candidatesOf(advice, familyOf, choices) {
  const ranked = Array.isArray(advice.ranked) ? advice.ranked : [];
  const listed = Array.isArray(choices?.choices) ? choices.choices : [];
  const effortOf = r => [ranked, listed].map(rows => rows.find(x => x?.client === r.client && x?.model === r.model)?.effort)
    .find(e => typeof e === 'string' && e) || null;
  const rows = Array.isArray(advice.choices?.routes) && advice.choices.routes.length
    ? advice.choices.routes.map(r => ({ client: r.client, model: r.model, effort: r.effort || effortOf(r), payment: r.payment, adviceRank: r.rank, source: 'choice-list' }))
    : ranked.map(r => ({ client: r.client, model: r.model, effort: r.effort || null, payment: r.costClass, adviceRank: r.rank, source: 'ranked' }));
  return rows.filter(r => typeof r.client === 'string' && typeof r.model === 'string')
    .map(r => ({ ...r, billing: BILLING[r.payment] || 'unknown', family: familyOf(r.model) }));
}

// The quota of a spawn: the quota request is an assign-quota file (an absolute path) and the launch hook checks it read
// only, for the route of the spawn. Anything else is a named refusal, never an allowance.
function productionQuota(route, request) {
  if (typeof request !== 'string' || !path.isAbsolute(request)) return { ok: false, reason: 'request-is-not-a-quota-file' };
  try {
    const q = require('../../../docs/ops/quota-preflight.cjs');
    const doc = JSON.parse(require('node:fs').readFileSync(request, 'utf8'));
    const identity = q.routeIdentity(doc.request?.route);
    if (!identity) return { ok: false, reason: 'route-invalid' };
    const out = require('../../../docs/ops/quota-launch-hook.cjs').beforeLaunch({ client: route.client, model: route.model,
      route: identity.routeId, 'quota-request': request }, {}, { readOnly: true });
    return out?.status === 'allow' ? { ok: true } : { ok: false, reason: code(out?.reason || out?.status) };
  } catch { return { ok: false, reason: 'input-unavailable' }; }
}

// opts: { file, baseFacts(root, ref, rel), quotaRequest, choices: { 'child:role': rank },
//   selection: { capture, mode, now, quota(route, request), seatCap(), supervisor: { execute(input), observe(intent, record) } } }
function create(root, opts) {
  const lines = [];
  const say = line => { lines.push(line); };
  const selection = opts.selection || {};
  const capture = selection.capture || ((input, deps) => require('../../../tools/assign/launch-intake.cjs').capture(input, deps));
  const modeOf = selection.mode || (() => require('../../../tools/assign/host-mode.cjs').read(undefined, Date.now(), { worktree: root }).mode);
  // The gate of the assign launcher for one task class: the host declaration narrowed by the machine state (hold, demoted).
  const gateOf = selection.gate || (taskClass => require('../../../tools/assign/assign-state.cjs').gate(taskClass, { worktree: root, now: Date.now() }));
  // The descriptors of a preview expire TTL_MS after the time they were prepared at, and that expiry is part of the
  // preview hash: approve rebuilds the preview at the time the saved preview names (previewAt), never at a later one,
  // and the caller refuses a preview older than TTL_MS (row A5 of HOST-FIXES-2.0.3).
  const clock = Number.isSafeInteger(opts.previewAt) ? () => opts.previewAt : selection.now || (() => Date.now());
  const familyOf = model => {
    const f = require('./model-identity.cjs').canonicalFamily(model);
    return FAMILY.test(f || '') ? f : null;
  };
  const recordRel = () => {
    const g = pathSafe.realInside(root, opts.file, { refuseHardlinks: true });
    return g.ok ? g.rel.split(path.sep).join('/') : null;
  };
  function approvedArtifact(digest) {
    if (!/^[0-9a-f]{64}$/.test(digest || '')) return null;
    const got = pathSafe.readFileGuarded(root, `${opts.file}.artifacts/${digest}.json`, { maxBytes: 1048576 });
    const parsed = got.ok ? planner.readAnswer(got.bytes) : { ok: false };
    return parsed.ok && planner.hash(parsed.value) === digest ? parsed.value : null;
  }
  function intakeAt(rel) {
    const bytes = show(root, 'HEAD', rel);
    if (bytes === null) return fail('DPF_FACTS', 'intake', `the trusted intake ${rel} is not in the committed head`);
    const parsed = planner.readAnswer(bytes);
    if (!parsed.ok) return fail('DPF_FACTS', 'intake', 'the trusted intake is not clean exact JSON');
    const problems = planner.shape(parsed.value, intakeSchema, 'intake');
    if (problems.length) return fail('DPF_FACTS', problems[0].where, `the trusted intake is malformed: ${problems[0].detail}`);
    return { ok: true, value: parsed.value };
  }
  function readIntake(record) {
    const base = record?.parent?.base;
    if (typeof base !== 'string' || !/^[0-9a-f]{40}$/.test(base)) return fail('DPF_FACTS', 'intake', 'the record names no base commit');
    const got = intakeAt(intakeRel(record.parent.id));
    if (!got.ok) return got;
    if (got.value.parent.id !== record.parent.id || got.value.parent.base !== base) return fail('DPF_PARENT_DRIFT', 'intake.parent', 'the intake belongs to another parent or base');
    return got;
  }
  // The planner run of a parent, written by propose beside its record; absent is no run, a damaged one is a refusal.
  function plannerRun(parentId) {
    const rel = plannerRunRel(parentId), g = pathSafe.realInside(root, rel, { refuseHardlinks: true });
    if (!g.ok) return fail('PATH_UNSAFE', 'planner-run', 'the planner run path is refused');
    if (!g.exists) return { ok: true, value: null };
    const got = g.type === 'file' ? pathSafe.readFileGuarded(root, rel, { maxBytes: 1048576 }) : { ok: false };
    const parsed = got.ok ? planner.readAnswer(got.bytes) : { ok: false };
    if (!parsed.ok) return fail('DPF_FACTS', 'planner-run', 'the planner run is not clean exact JSON');
    const wrong = planner.shape(parsed.value, plannerRunSchema, 'planner-run');
    if (wrong.length) return fail('DPF_FACTS', wrong[0].where, `the planner run is malformed: ${wrong[0].detail}`);
    if (parsed.value.parentId !== parentId) return fail('DPF_PARENT_DRIFT', 'planner-run', 'the planner run belongs to another parent');
    const { plannerAssignment: a, packetDigest, policyDigest } = parsed.value;
    const proves = v => plannerProof(parentId, v, packetDigest, policyDigest) === a.proofDigest && familyOf(a.model) === a.family;
    if (proves(a)) return { ok: true, value: parsed.value };
    // An earlier version left the name out of its proof, so the proof of its engine run is the one of an operator run: who
    // named the planner cannot be told. No reader takes such a run; propose records the same planner again as operator-named.
    const unnamed = { ...a, named: 'operator' };
    if (proves(unnamed)) return { ...fail('DPF_FACTS', 'planner-run', 'the planner run was written by an earlier version whose proof does not cover who named the planner; run propose again without --choice-rank: it keeps the planner and records it as operator-named'),
      earlier: { ...parsed.value, plannerAssignment: unnamed } };
    return fail('DPF_FACTS', 'planner-run', 'the planner run is not the one propose wrote; restore that file');
  }
  // The families every reader stays outside: the lineage of the intake and the family of the planner seat (frame section 3).
  function lineageOf(intake) {
    const run = plannerRun(intake.parent.id);
    if (!run.ok) return run;
    const families = [...intake.lineage];
    if (run.value && run.value.base !== intake.parent.base) return fail('DPF_PARENT_DRIFT', 'planner-run', 'the planner run belongs to another base');
    if (run.value && !families.includes(run.value.plannerAssignment.family)) families.push(run.value.plannerAssignment.family);
    return { ok: true, value: families };
  }
  function factsFor(base, rel, intake) {
    const f = opts.baseFacts(root, base, rel);
    // Without an intake the facts carry no source pins; prepare names the missing intake.
    if (intake) f.plannerSources = intake.sources.map(p => {
      const blob = git(root, ['rev-parse', '--verify', '--quiet', `${f.base}:${p}`]);
      return { path: p, blob: blob ? blob.toString('utf8').trim() : null };
    });
    return f;
  }
  function facts(_root, _file, record) {
    const intake = readIntake(record);
    return factsFor(record.parent.base, recordRel(), intake.ok ? intake.value : null);
  }
  // The one writer of a planner run: a new one, and the one of an earlier version that propose records again.
  function writePlannerRun(run) {
    const rel = plannerRunRel(run.parentId).split('/');
    let dir = root;
    for (const seg of rel.slice(0, -1)) {
      dir = path.join(dir, seg);
      if (!pathSafe.mkdirGuarded(root, dir).ok) return fail('PATH_UNSAFE', 'planner-run', 'the folder of the planner run is refused');
    }
    const w = pathSafe.writeAtomicGuarded(path.join(root, ...rel), Buffer.from(`${planner.canonical(run)}\n`, 'utf8'), { root });
    return w.ok ? { ok: true, value: run } : fail('DPF_WRITE_CONFLICT', 'planner-run', 'the planner run could not be written');
  }
  // The planner packet of an intake at its base, with the policy of this tool pinned to the policy of the base.
  function packetOf(i, rel) {
    const base = i.parent.base, f = factsFor(base, rel, i);
    const task = show(root, base, i.taskFile);
    const policy = show(root, base, POLICY_REL);
    if (task === null || policy === null) return fail('DPF_FACTS', 'intake.taskFile', 'the task file or the selection policy is not in the base commit');
    const policyDigest = sha256(policy);
    let live = null;
    try { live = sha256(require('node:fs').readFileSync(path.resolve(__dirname, '..', '..', '..', POLICY_REL))); } catch { /* named below */ }
    if (live !== policyDigest) return fail('DPF_ASSIGN_REFUSED', 'policy', 'the selection policy of this tool differs from the policy at the base commit');
    const p = i.parent, taskText = task.toString('utf8');
    const built = planner.buildPacket({ parentId: p.id, base, taskHash: decompose.sha256(taskText), taskText, scope: p.scope,
      forbidden: p.forbidden, requirements: p.requirements, sources: f.plannerSources, factsDigest: planner.hash(f), policyDigest,
      budget: i.budget, limits: { ...planner.LIMITS }, envelope: { ...i.envelope, rootDigest: require('./decompose-planner-io.cjs').rootDigest(root),
        scopeDigest: planner.hash({ scope: p.scope, forbidden: p.forbidden }) } }, f);
    if (!built.ok) return built;
    return { ok: true, packet: built.value, facts: f, taskText };
  }
  // The advice of the selection layer for one role at one tier as the list the operator ranks: routes of a known family
  // and effort outside the excluded families, in the advice order. Each removed route is said with its reason.
  function adviceOf(key, role, tier, text, base, excludedFamilies, mode, quiet = false, childInput) {
    let out = null, full = null;
    try {
      const child = childInput?.descriptor;
      const childArgs = child ? { name: decompose.seatOf(child.parentId, child.child), stream: child.parentId, base,
        selectionChild: childInput.descriptorDigest } : {};
      const childDeps = child ? { preparedDescriptor: require('../../../tools/assign/task-descriptor.cjs')
        .childDescriptor(child, childInput.descriptorDigest, base), now: () => new Date(quiet ? (selection.now || Date.now)() : clock()).toISOString() } : {};
      out = capture({ ...childArgs, role, worktree: root, text, ...(tier ? { minTier: tier } : {}), ...(mode === 'assign' ? { eligibilityProbe: true } : {}), say: () => {} },
        { ...childDeps, repository: { head: base, base, paths: [], special: false, changes: [], lines: 0 }, onChoices: list => { full = list; } });
    } catch { return { reason: 'selection-capture-failed' }; }
    const advice = out?.selectionShadow?.advice;
    if (!advice) return { reason: 'selection-gave-no-advice' };
    for (const warning of advice.warnings || []) say(`DECOMPOSE WARN ${code(warning.code)} seat=${JSON.stringify(warning.seat)} fix=${JSON.stringify(warning.fix)}`);
    const all = candidatesOf(advice, familyOf, full), excluded = new Set(excludedFamilies);
    const why = c => (!c.family ? 'family-unknown' : excluded.has(c.family) ? 'outside-lineage-required' : !c.effort ? 'effort-unknown' : null);
    const list = all.filter(c => !why(c));
    if (!quiet) {
      say(`DECOMPOSE-CHOICE-LIST ${key} class=${code(advice.taskClass)} tier=${tier || 'engine'} mode=${mode} source=${list[0]?.source || all[0]?.source || 'none'} eligible=${list.length} excluded-families=${[...excluded].join(',') || 'none'}`);
      list.forEach((c, n) => say(`DECOMPOSE-CHOICE ${key} rank=${n + 1} route=${c.client}:${c.model}:${c.effort} family=${c.family} billing=${c.billing} advice-rank=${c.adviceRank}`));
      for (const c of all.filter(why)) say(`DECOMPOSE-CHOICE-REMOVED ${key} route=${c.client}:${c.model}:${c.effort || 'unknown'} family=${c.family || 'unknown'} reason=${why(c)}`);
    }
    return { list, taskClass: code(advice.taskClass), out };
  }
  // Preview and start use the child's paths and plan descriptor. The descriptor selects the six-factor child scale.
  function childFrame(child, text, now) {
    const digest = planner.hash(child), head = child.base;
    const frame = require('../../../tools/assign/launch-intake.cjs').frame({ name: decompose.seatOf(child.parentId, child.child), stream: child.parentId,
      base: head, selectionChild: digest, role: CAPTURE_ROLE[child.role], worktree: root, text },
    { preparedDescriptor: require('../../../tools/assign/task-descriptor.cjs').childDescriptor(child, digest, head), now: () => new Date(now).toISOString(),
      repository: { head, base: head, paths: [], special: false, changes: [], lines: 0 } });
    if (!frame.riskKnown || !tierOf(frame.tier) || frame.unknown.includes('descriptor-refused')) throw new Error('child-class-unavailable');
    return frame;
  }
  // Assign mode: the reason a role of a child is not assigned automatically, or null. The judgement is the one of a direct
  // launch, by the same functions: the eligibility of the host mode the launch intake computed (host-mode.cjs eligibility,
  // the owner classes included), the class of the child facts, the route that eligibility judged (client, model and
  // effort), the role, risk and tier limits (assign-execute.cjs frameLimit), the gate (assign-state.cjs gate) and its
  // quarantined routes of the assign launcher. An owner class passes no limit: the assign launcher, the only automatic
  // launch, applies them to every launch (dae5). Direct and decomposed fixer rounds use the same primary author
  // clients of cert-launch (assign-execute.cjs FIXER_CLIENTS). Missing information always blocks assignment.
  function assignVerdict(out, descriptor, route) {
    const e = out?.eligibility, frame = out?.taskFrame;
    if (!e || typeof e.status !== 'string' || !frame) return 'eligibility-unavailable';
    if (e.status !== 'requires-route-recheck') return code(e.reason);
    if (e.taskClass !== `${frame.role}:${descriptor.risk}:${descriptor.tier}`) return 'class-differs-from-child-facts';
    const judged = out.selectionShadow?.advice?.recommended;
    if (!judged || judged.client !== route.client || judged.model !== route.model) return 'route-differs-from-eligible-route';
    if ((judged.effort || null) !== (route.effort || null)) return 'route-differs-from-eligible-route';
    let launcher;
    try { launcher = require(ASSIGN_EXECUTE_MODULE); } catch (err) { if (err?.code === 'MODULE_NOT_FOUND') return 'assign-launcher-unavailable'; throw err; }
    if (typeof launcher.frameLimit !== 'function' || !Array.isArray(launcher.FIXER_CLIENTS)) return 'assign-launcher-unavailable';
    const limit = launcher.frameLimit(frame);
    if (limit) return limit;
    const gate = gateOf(e.taskClass);
    if (!gate || gate.effective !== true) return code(gate?.reason || 'gate-unavailable');
    if (!Array.isArray(gate.quarantined)) return 'gate-unavailable';
    if (frame.role === 'fixer' && !launcher.FIXER_CLIENTS.includes(route.client)) return 'launcher-route-unsupported';
    return gate.quarantined.includes(`${route.client}:${route.model}`) ? 'route-quarantined' : null;
  }
  // The selection services of prepareChildren for one plan: child facts with the plan's minimum tier and the choice of
  // every role from its advice list (advise: the operator rank; assign: rank 1).
  function selectionFor(record, lineage, mode, given, approvedRows) {
    const now = clock(), head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const published = new Map(), proofs = new Map(), chosen = [], classes = [];
    const childOf = id => record.children.find(c => c.id === id);
    const services = {
      now: () => now, head: () => (head ? head.toString('utf8').trim() : null), lineage: () => [...lineage],
      quotaRequest: opts.quotaRequest, mode: () => mode, familyOf,
      proof: assignment => proofs.get(assignment?.proofDigest) || null,
      taskFacts: {
        prepare(input) {
          if (approvedRows) {
            const row = approvedRows.find(row => row.child === input.child && row.role === input.role);
            return row ? approvedArtifact(row.descriptorDigest) : null;
          }
          const child = childOf(input.child);
          const { taskText, readSet: ignoredRead, ...pins } = input;
          const facts = { schema: 'decompose-child-facts/1', ...pins, kind: KIND[input.role],
            risk: record.parent.risk === 'A' || child.workClass === 'kernel' ? 'A' : 'B', tier: 'T1', expiresAt: now + TTL_MS };
          // The plan's minimum tier raises the tier of the frame; nothing here lowers a floor.
          const frame = childFrame(facts, taskText, now);
          const tier = Math.max(tierOf(frame.tier), tierOf(child.author.minTier));
          classes.push({ key: `${input.child}:${input.role}`, risk: frame.riskClass, tier: `T${tier}` });
          return { ...facts, risk: frame.riskClass, tier: `T${tier}` };
        },
        publish(descriptor) { const digest = planner.hash(descriptor); published.set(digest, JSON.parse(JSON.stringify(descriptor))); return digest; },
        consume(input) { const d = published.get(input.descriptorDigest); return d ? JSON.parse(JSON.stringify(d)) : null; },
      },
      engine: { preview(input) {
        const key = `${input.descriptor.child}:${input.role}`;
        const refused = reason => ({ status: 'advice', reasons: [reason] });
        const got = adviceOf(key, CAPTURE_ROLE[input.role], input.descriptor.tier, input.taskText, input.base, input.excludedFamilies, mode, false, input);
        if (!got.list) return refused(got.reason);
        const list = got.list;
        if (!list.length) return refused(['reviewer', 'certifier'].includes(input.role) ? 'no-advised-route-outside-the-lineage-and-writers' : 'no-advised-route-with-known-family-and-effort');
        const asked = given[key];
        if (asked !== undefined && asked > list.length) return refused('choice-rank-outside-the-list');
        // Assign mode names rank 1 only where a direct launch would be assigned; elsewhere the role is advised.
        const fallback = mode === 'assign' ? assignVerdict(got.out, input.descriptor, list[0]) : null;
        if (fallback) say(`DECOMPOSE-ASSIGN-FALLBACK ${key} mode=advise reason=${fallback}`);
        // Advise mode without an operator word keeps rank 1 only to show the lists of the later readers; prepare refuses it.
        const engine = mode === 'assign' && !fallback;
        const rank = engine ? 1 : asked || 1, named = engine ? 'engine' : asked ? 'operator' : 'pending', c = list[rank - 1];
        const proofDigest = planner.hash({ schema: 'decompose-advice-proof/1', key, client: c.client, model: c.model, effort: c.effort,
          billing: c.billing, adviceRank: c.adviceRank, taskClass: got.taskClass, descriptorDigest: input.descriptorDigest, policyDigest: input.policyDigest });
        proofs.set(proofDigest, { digest: proofDigest, billing: c.billing, expiresAt: now + TTL_MS, quotaAvailable: true });
        chosen.push({ child: input.descriptor.child, role: input.role, rank, route: `${c.client}:${c.model}:${c.effort}`, family: c.family, named, adviceRank: c.adviceRank, ...(fallback ? { fallback } : {}) });
        say(`DECOMPOSE-CHOSEN ${key} rank=${rank} route=${c.client}:${c.model}:${c.effort} family=${c.family} named=${named}`);
        return { status: 'ready', taskClass: got.taskClass, model: c.model, client: c.client, effort: c.effort, proofDigest,
          policyDigest: input.policyDigest, reasons: [`${named}-choice`, `rank-${rank}`, `advice-rank-${c.adviceRank}`] };
      } },
    };
    return { services, chosen, classes };
  }
  function authorize(_root, authority) {
    if (!authority || typeof authority.ownerAct !== 'string' || !ACT.test(authority.ownerAct)) return false;
    if (typeof authority.owner !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$/.test(authority.owner)) return false;
    const text = show(root, 'HEAD', DECISIONS_REL);
    if (text === null) return false;
    return actAccepted(text, authority.ownerAct);
  }
  function prepare(_root, record) {
    const intake = readIntake(record);
    if (!intake.ok) return intake;
    const mode = modeOf();
    const given = opts.choices || {};
    if (!['advise', 'assign'].includes(mode)) return fail('DPF_ASSIGN_DISABLED', 'mode', `the assignment mode of the host is ${code(mode)}; no assignment advice exists; ${require('./decompose-mode.cjs').HINT}`);
    const i = intake.value;
    const lineage = lineageOf(i);
    if (!lineage.ok) return lineage;
    const built = packetOf(i, recordRel());
    if (!built.ok) return built;
    const context = { packet: built.packet, facts: built.facts, parent: { ...i.parent, contractHash: record.parent.contractHash }, estimates: i.estimates, reserved: i.reserved };
    const keys = new Set(record.children.flatMap(c => ['author', 'fixer', 'reviewer', ...(c.workClass === 'kernel' || record.parent.risk === 'A' ? ['certifier'] : [])].map(r => `${c.id}:${r}`)));
    const stray = Object.keys(given).filter(k => !keys.has(k));
    if (stray.length) return fail('DPF_ASSIGN_REFUSED', 'choices', `--choice names no role of the plan: ${stray.join(',')}`);
    const sel = selectionFor(record, lineage.value, mode, given);
    const ready = planner.prepareChildren(Buffer.from(planner.canonical(record), 'utf8'), context, sel.services);
    // A class outside the envelope is named with its cure: the owner approves the envelope, so the operator writes it there.
    const outside = sel.classes.filter(c => !i.envelope.risks.includes(c.risk) || !i.envelope.tiers.includes(c.tier));
    if (outside.length) return fail('DPF_ASSIGN_REFUSED', 'envelope', `the envelope of the intake does not name the class of ${outside.map(c => `${c.key}(${c.risk}:${c.tier})`).join(',')}; add the risk and the tier to envelope.risks and envelope.tiers and commit the intake`);
    if (!ready.ok) return ready;
    // Assign mode takes an operator choice only for a role that falls back to advise; any other is an override.
    const engineNamed = new Set(sel.chosen.filter(c => c.named === 'engine').map(c => `${c.child}:${c.role}`));
    if (mode === 'assign' && Object.keys(given).some(k => engineNamed.has(k))) return fail('DPF_ASSIGN_OVERRIDE', 'choices', 'assign mode takes the engine rank; an operator choice is an override');
    // A role that falls back from assign names its reason; advise mode has none, so its message is unchanged.
    const pending = sel.chosen.filter(c => c.named === 'pending').map(c => `${c.child}:${c.role}${c.fallback ? `(${c.fallback})` : ''}`);
    if (pending.length) return fail('DPF_ASSIGN_REFUSED', 'choices', `advise mode: the operator names a rank of each printed list with --choice CHILD:ROLE=RANK (missing: ${pending.join(',')})`);
    return { ok: true, context, selection: ready.value.selection, descriptors: ready.value.descriptors, choices: sel.chosen };
  }

  // propose: the planner seat of the one committed intake that names the task file, from the advice of the same
  // selection layer (role architect, kind design). Advise mode takes the operator rank (--choice-rank) and records the
  // planner as operator-named, which never counts for N_DPF; assign mode takes rank 1 as engine-named. The record is
  // planner-run/1 beside the record of the parent; a repeated propose of the same run resumes it and never resets it.
  // Nothing is launched: the operator launches the planner by its route, as the owner ordered.
  function propose(taskFile, choiceRank) {
    const mode = modeOf();
    if (mode === 'assign' && choiceRank) return fail('DPF_ASSIGN_OVERRIDE', 'planner', 'assign mode takes the engine rank; an operator choice is an override');
    if (mode !== 'advise' && mode !== 'assign') return fail('DPF_ASSIGN_DISABLED', 'mode', `the assignment mode of the host is ${code(mode)}; no assignment advice exists; ${require('./decompose-mode.cjs').HINT}`);
    const listed = git(root, ['ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', decompose.DECOMPOSITIONS_DIR]);
    if (listed === null) return fail('DPF_FACTS', 'intake', 'git did not list the committed head, so the committed intakes are unknown');
    let files;
    try { files = require('../../../tools/assign/round-kind.cjs').gitFields(listed); }
    catch { return fail('DPF_FACTS', 'intake', 'git returned an incomplete list of committed intakes'); }
    const found = [];
    for (const rel of files.filter(r => /^docs\/ops\/decompositions\/[^/]+\/intake\.json$/.test(r))) {
      const got = intakeAt(rel);
      if (got.ok && got.value.taskFile === taskFile && rel === intakeRel(got.value.parent.id)) found.push(got.value);
    }
    if (found.length !== 1) return fail('DPF_FACTS', 'intake', found.length ? 'more than one committed intake names the task file' : 'no committed intake names the task file');
    const i = found[0], parentId = i.parent.id;
    const built = packetOf(i, `${decompose.DECOMPOSITIONS_DIR}${parentId}.json`);
    if (!built.ok) return built;
    const packet = built.packet, key = `${parentId}:planner`;
    const rootDigest = require('./decompose-planner-io.cjs').rootDigest(root);
    const id = planner.hash({ schema: 'planner-run-key/1', rootDigest, parentId, taskHash: packet.taskHash, base: packet.base });
    const kept = plannerRun(parentId), existing = kept.earlier ? { ok: true, value: kept.earlier } : kept;
    if (!existing.ok) return existing;
    if (existing.value) {
      if (existing.value.id !== id) return fail('DPF_PARENT_DRIFT', 'planner-run', 'a planner run of another root, task or base exists; it is never reset');
      const again = kept.earlier ? writePlannerRun(existing.value) : existing;
      return again.ok ? { ...again, resumed: true } : again;
    }
    const got = adviceOf(key, 'architect', null, built.taskText, packet.base, [], mode);
    if (!got.list) return fail('DPF_ASSIGN_REFUSED', 'planner', `engine refused: ${got.reason}`);
    if (!got.list.length) return fail('DPF_ASSIGN_REFUSED', 'planner', 'engine refused: no-advised-route-with-known-family-and-effort');
    if (mode === 'advise' && !choiceRank) return fail('DPF_ASSIGN_REFUSED', 'planner', 'advise mode: the operator names a rank of the printed list with --choice-rank N');
    const rank = choiceRank || 1;
    if (rank > got.list.length) return fail('DPF_ASSIGN_REFUSED', 'planner', 'engine refused: choice-rank-outside-the-list');
    const c = got.list[rank - 1], named = mode === 'assign' ? 'engine' : 'operator';
    const packetDigest = planner.hash(packet), plannerAssignment = { client: c.client, model: c.model, effort: c.effort, family: c.family, billing: c.billing,
      taskClass: got.taskClass, rank, adviceRank: c.adviceRank, named };
    plannerAssignment.proofDigest = plannerProof(parentId, plannerAssignment, packetDigest, packet.policyDigest);
    const run = { schema: 'planner-run/1', id, parentId, rootDigest, taskHash: packet.taskHash, base: packet.base, packetDigest,
      policyDigest: packet.policyDigest, plannerAssignment, attempts: [], status: 'planning', proposalHash: null, refusals: [] };
    const unfit = planner.shape(run, plannerRunSchema, 'planner-run');
    if (unfit.length) return fail('DPF_FACTS', unfit[0].where, `the planner run cannot be represented: ${unfit[0].detail}`);
    const written = writePlannerRun(run);
    return written.ok ? { ...written, resumed: false } : written;
  }

  // The services of children run on an approved decomposition/2 record (planner-io runController). The context is the
  // approved proposal preserved by approve; the selection is the one of preview; recheck asks the selection layer and the
  // quota again right before the intent of a spawn; the seat starts only through the launch entry.
  function controller(run) {
    const live = { sel: null, proposal: null, facts: null };
    const issued = new WeakSet();
    const given = opts.choices || {};
    const sel = () => { if (!live.sel) throw Object.assign(new Error('context'), { code: 'NO_CONTEXT' }); return live.sel.services; };
    function proposalOf(record) {
      const digest = record?.control?.proposalHash;
      if (!/^[0-9a-f]{64}$/.test(digest || '')) return fail('DPF_FACTS', 'control.proposalHash', 'the record names no approved proposal');
      const value = approvedArtifact(digest);
      return value ? { ok: true, value } : fail('DPF_FACTS', 'proposal', 'the approved proposal is absent or differs from its pin');
    }
    function seatObservation(intent, record) {
      const seat = decompose.seatOf(record.parent.id, intent.child);
      let terminal;
      try {
        const dir = require('../ops-tools/lib/config.cjs').load({ root, env: process.env }).runtimeDir;
        const bytes = require('node:fs').readFileSync(path.join(dir, `${seat}.terminal.json`));
        terminal = bytes.length > 4 * 1024 * 1024 ? false : JSON.parse(bytes.toString('utf8'));
      } catch (e) { terminal = e && e.code === 'ENOENT' ? undefined : false; }
      // No terminal record yet: the seat runs (the rule of children status); a damaged one is unknown.
      const end = require('./decompose-launch.cjs').seatEnd(seat, terminal);
      if (end.state === 'marker') return { status: 'terminal', childExitCode: 0 };
      return { status: end.state === 'lost' ? 'lost' : end.state === 'running' ? 'running' : 'unknown', childExitCode: null };
    }
    // The task every executor of a child seat gets is the launch task of the approved child (decompose-launch launchTask,
    // the one every author launch of a child takes): the task lint of the launch entry needs its seat marker and its
    // Task-End footer. The descriptor pins the same task bytes the preview presented.
    function launchText(input) {
      const launch = require('./decompose-launch.cjs').launchTask(live.proposal, input.descriptor.child, live.facts);
      if (!launch.ok || decompose.sha256(launch.text) !== input.descriptor.taskHash
        || planner.hash(input.descriptor) !== input.descriptorDigest || input.descriptor.expiresAt <= clock())
        throw Object.assign(new Error('task'), { code: 'LAUNCH_TASK' });
      return launch.text;
    }
    // The seat of a child keeps its name over every attempt (decompose.seatOf), so the author launcher would refuse a later attempt as
    // ROUND_ENDED. The ledger of the run decides each attempt within its budget; the reason names that launch, and the launcher writes it
    // beside the ended round it relaunches (DISPATCH-IDEMPOTENCE-2.0.3).
    const rerunReason = id => `decompose run attempt of seat ${id.seat} launch ${id.launchId || 'unnamed'} ordinal ${id.ordinal === undefined ? 'none' : id.ordinal}`;
    // selection.launchEntry replaces only the spawn of the entry, for a test; the written task is the production one.
    function launchSeat(input) {
      const id = input.identity, a = input.assignment, directory = path.dirname(input.worktree);
      const taskFile = path.join(directory, `${id.seat}.task.md`);
      if (!pathSafe.writeAtomicGuarded(taskFile, Buffer.from(input.taskText, 'utf8'), { root: directory }).ok) throw Object.assign(new Error('task'), { code: 'LAUNCH_TASK' });
      const intake = require('../../../tools/assign/task-descriptor.cjs');
      const head = git(input.worktree, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
      intake.publish(input.worktree, intake.childDescriptor(input.descriptor, input.descriptorDigest, head?.toString('utf8').trim()));
      const entry = selection.launchEntry || (args => spawnSync(process.execPath, args, { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 15 * 60 * 1000 }));
      const r = entry([path.resolve(__dirname, '..', 'ops-tools', 'author-launch.cjs'), id.seat, input.worktree, taskFile,
        input.descriptor.parentId, a.client, a.model, '--effort', a.effort, '--owner', run.owner, '--quota-request', opts.quotaRequest,
        '--selection-base', input.base, '--selection-child', input.descriptorDigest, '--no-wait', '--rerun-reason', rerunReason(id)]);
      if (!r || r.status !== 0) throw Object.assign(new Error('launch'), { code: 'LAUNCH_REFUSED' });
      return { ok: true };
    }
    return {
      facts, authorize, familyOf, quotaRequest: opts.quotaRequest, mode: () => modeOf(),
      now: () => sel().now(), head: () => sel().head(), lineage: () => sel().lineage(), proof: (a, i) => (live.sel ? sel().proof(a, i) : null),
      taskFacts: { prepare: x => sel().taskFacts.prepare(x), publish: x => sel().taskFacts.publish(x), consume: x => sel().taskFacts.consume(x) },
      context(_root, record) {
        const proposal = proposalOf(record);
        if (!proposal.ok) return proposal;
        const intake = readIntake(proposal.value);
        if (!intake.ok) return intake;
        const lineage = lineageOf(intake.value);
        if (!lineage.ok) return lineage;
        const built = packetOf(intake.value, recordRel());
        if (!built.ok) return built;
        const i = intake.value;
        // The run takes only the resources the owner approved: a committed intake with another budget, other estimates,
        // other reservations or another planner packet (sources, scope, requirements, envelope) is a stale approval.
        const kept = planner.hash(require('./decompose-planner-io.cjs').resourcesOf(record.control.proposalHash, { packet: built.packet, estimates: i.estimates, reserved: i.reserved }));
        const got = pathSafe.readFileGuarded(root, `${opts.file}.artifacts/${kept}.json`, { maxBytes: 1048576 });
        const parsed = got.ok ? planner.readAnswer(got.bytes) : { ok: false };
        if (!parsed.ok || planner.hash(parsed.value) !== kept)
          return fail('DPF_APPROVAL_STALE', 'intake', 'the budget, estimates, reservations or planner packet of the committed intake differ from the approved ones; a changed intake needs a new approval');
        const approved = approvedArtifact(record.control.approval.previewHash);
        if (!approved || planner.shape({ ...approved, hash: record.control.approval.previewHash }, planner.previewSchema).length
          || approved.proposalHash !== record.control.proposalHash)
          return fail('DPF_APPROVAL_STALE', 'preview', 'approved child facts require a fresh preview and approval');
        live.sel = selectionFor(proposal.value, lineage.value, modeOf(), given, approved.rows);
        live.proposal = proposal.value;
        live.facts = built.facts;
        return { record: proposal.value, packet: built.packet, facts: built.facts, parent: { ...i.parent, contractHash: proposal.value.parent.contractHash },
          estimates: i.estimates, reserved: i.reserved };
      },
      // Who named the executor of a role in the last selection: operator, engine or pending (advise without a word).
      named: (child, role) => live.sel?.chosen.findLast(c => c.child === child && c.role === role)?.named || null,
      // Why the role of a child falls back to advise in assign mode (assignVerdict), or null.
      fallback: (child, role) => live.sel?.chosen.findLast(c => c.child === child && c.role === role)?.fallback || null,
      given: () => Object.keys(given),
      // The route of a spawn is still in the advice list of its role and the quota of the request still allows it. An
      // engine-named route is judged again as a direct launch would be (assignVerdict): a fresh refusal starts nothing.
      recheck(row, input) {
        const mode = modeOf(), engine = mode === 'assign' || live.sel?.chosen.findLast(c => c.child === row.child && c.role === row.role)?.named === 'engine';
        const got = adviceOf(`${row.child}:${row.role}`, CAPTURE_ROLE[row.role], input.descriptor.tier, input.taskText, input.base, input.excludedFamilies, engine ? 'assign' : mode, true, input);
        const a = row.assignment;
        if (!got.list || !got.list.some(c => c.client === a.client && c.model === a.model && c.effort === a.effort)) return { ok: false, reason: 'route-no-longer-advised' };
        const refused = engine ? assignVerdict(got.out, input.descriptor, a) : null;
        if (refused) return { ok: false, reason: refused };
        const quota = (selection.quota || productionQuota)({ client: a.client, model: a.model, effort: a.effort }, opts.quotaRequest);
        return quota && quota.ok === true ? { ok: true } : { ok: false, reason: `quota-${code(quota?.reason)}` };
      },
      seatCap: () => (selection.seatCap ? selection.seatCap() : decompose.MAX_RUNNING),
      // The isolated worktree of a child seat: inside the approved directory only, on its own branch from the base.
      worktree(_root, directory, seat) {
        const target = path.join(directory, seat), g = pathSafe.realInside(directory, target, { refuseHardlinks: true });
        if (!g.ok) return null;
        if (g.exists) return g.type === 'dir' && require('node:fs').existsSync(path.join(target, '.git')) ? g.real : null;
        if (!live.proposal || git(root, ['worktree', 'add', '-q', '-b', `decompose/${seat}`, target, live.proposal.parent.base]) === null) return null;
        const made = pathSafe.realInside(directory, target);
        return made.ok && made.exists ? made.real : null;
      },
      engine: {
        preview: x => sel().engine.preview(x),
        execute: input => (selection.supervisor?.execute || launchSeat)({ ...input, taskText: launchText(input) }),
      },
      // The observation of a seat, bound by these services to the intent and the record; only these are verified.
      observe(_root, intent) {
        const got = require('./decompose-planner-io.cjs').read(root, opts.file);
        if (!got.ok) return null;
        const seen = (selection.supervisor?.observe || seatObservation)(intent, got.value);
        if (!seen || typeof seen.status !== 'string') return null;
        const observation = { schema: 'decompose-observation/1', launchId: intent.launchId, child: intent.child, assignmentId: intent.assignmentId,
          rootDigest: got.value.control.approval.envelope.rootDigest, workHash: got.value.control.workHash, status: seen.status,
          childExitCode: seen.status === 'terminal' ? seen.childExitCode : null };
        issued.add(observation);
        return observation;
      },
      verifyObservation: observation => issued.has(observation),
      report: () => [...lines],
    };
  }
  // The parties of an assembly of a version 2 plan: the lineage of its intake and the family of its planner run.
  function assemblyFacts(record) {
    const intake = readIntake(record);
    if (!intake.ok) return intake;
    const run = plannerRun(record.parent.id);
    if (!run.ok) return run;
    if (!run.value) return fail('CERT_FAMILY', 'planner-run', 'the plan has no planner run of propose; the planner family is unknown');
    return { ok: true, lineage: [...intake.value.lineage], planner: run.value.plannerAssignment.family };
  }
  return { facts, prepare, authorize, propose, controller, assemblyFacts, quotaRequest: opts.quotaRequest, report: () => [...lines] };
}

// The options of the production services in the argv of preview and approve: --choice CHILD:ROLE=RANK (repeated) and
// --quota-request Q. They are taken out before the planner I/O reads its own closed options.
function splitArgs(argv) {
  const rest = [], choices = {};
  let quotaRequest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a !== '--choice' && a !== '--quota-request') { rest.push(a); continue; }
    if (!['preview', 'approve'].includes(argv[0])) return { problem: `${a} goes with preview or approve` };
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) return { problem: `${a} needs a value` };
    if (a === '--quota-request') {
      if (quotaRequest !== null || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value)) return { problem: '--quota-request is given once, as letters, digits and . _ -' };
      quotaRequest = value;
      continue;
    }
    const m = CHOICE.exec(value);
    if (!m) return { problem: '--choice takes CHILD:ROLE=RANK with ROLE author, fixer, reviewer or certifier and RANK 1-9' };
    if (Object.hasOwn(choices, `${m[1]}:${m[2]}`)) return { problem: `--choice names ${m[1]}:${m[2]} twice` };
    choices[`${m[1]}:${m[2]}`] = Number(m[3]);
  }
  if (['preview', 'approve'].includes(argv[0]) && quotaRequest === null) return { problem: `${argv[0]} needs --quota-request Q` };
  return { argv: rest, choices, quotaRequest };
}

module.exports = { create, splitArgs, candidatesOf, CHOICE, ACT, actAccepted, intakeSchema, intakeRel, plannerRunSchema, plannerRunRel, productionQuota, TTL_MS, BILLING, assemblyCapacity };
