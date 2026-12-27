'use strict';
// Pure planner boundary: no filesystem, clock, environment, assignment or child launch.
// The caller supplies base-tree facts; this module never discovers a host input.
const crypto = require('node:crypto');
const textSafe = require('./text-safe.cjs');
const decompose = require('./decompose.cjs');
const pathSafe = require('./path-safe.cjs');
const schemas = require('./decompose-planner-schema.cjs');
const LIMITS = Object.freeze({ minChildren: 2, maxChildren: 8, depth: 1, maxRunning: 4,
  childTaskBytes: 65536, sourceBytes: 100000, perChildMinutes: 240, perChildTokens: 32000 });
const REFUSALS = Object.freeze([...decompose.CODES, 'DPF_PLAN_SIZE', 'DPF_PARENT_DRIFT', 'DPF_FACTS', 'DPF_PLAN_INVALID']);
const clone = value => JSON.parse(JSON.stringify(value));
const same = (a, b) => canonical(a) === canonical(b);

function chooseCompletion(whole, split) {
  const cost = arm => arm.eligible && Number.isFinite(arm.expectedSeconds) && arm.expectedSeconds >= 0;
  // The only feasible plan needs no comparison: a fresh project has no measured parents to estimate it from.
  if (split.eligible && !whole.eligible) {
    return {mode:'split', reason:cost(split) ? 'only-estimated-feasible-plan' : 'only-feasible-plan'};
  }
  if (cost(split) && cost(whole) && split.expectedSeconds < whole.expectedSeconds) {
    return {mode:'split', reason:'lower-expected-parent-seconds'};
  }
  return {mode:'whole', reason:!split.eligible ? 'split-ineligible' :
    cost(whole) && cost(split) ? 'whole-no-slower' : 'split-benefit-unknown'};
}

// Sorted UTF-16 keys, unchanged array order, exact Unicode. Refuse values JSON would erase.
function canonical(value) {
  const seen = new Set();
  function emit(v, depth) {
    if (depth > 32) throw new TypeError('JSON depth');
    if (v === null || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'string') {
      for (let i = 0; i < v.length; i++) {
        const n = v.charCodeAt(i);
        if (n >= 0xd800 && n <= 0xdbff) { const low = v.charCodeAt(++i); if (!(low >= 0xdc00 && low <= 0xdfff)) throw new TypeError('JSON unicode'); }
        else if (n >= 0xdc00 && n <= 0xdfff) throw new TypeError('JSON unicode');
      }
      return JSON.stringify(v);
    }
    if (typeof v === 'number') { if (!Number.isSafeInteger(v)) throw new TypeError('JSON integer'); return JSON.stringify(v); }
    if (!v || typeof v !== 'object' || seen.has(v) || (!Array.isArray(v) && ![null, Object.prototype].includes(Object.getPrototypeOf(v)))) throw new TypeError('JSON type');
    seen.add(v);
    const keys = Object.keys(v);
    for (const k of keys) if (!Object.hasOwn(Object.getOwnPropertyDescriptor(v, k), 'value')) throw new TypeError('JSON accessor');
    if (Array.isArray(v) && (keys.length !== v.length || keys.some((k, i) => k !== String(i)))) throw new TypeError('JSON array');
    const out = Array.isArray(v) ? '[' + v.map(x => emit(x, depth + 1)).join(',') + ']'
      : '{' + keys.sort().map(k => emit(k, depth + 1) + ':' + emit(v[k], depth + 1)).join(',') + '}';
    seen.delete(v);
    return out;
  }
  return emit(value, 0);
}
const hash = value => crypto.createHash('sha256').update(canonical(value), 'utf8').digest('hex');
const refusal = (code, where, detail) => ({ code, where, detail });
function result(refusals, skipped = [], value = null) {
  const sorted = [...refusals].sort((a, b) => a.code < b.code ? -1 : a.code > b.code ? 1 : a.where < b.where ? -1 : a.where > b.where ? 1 : a.detail < b.detail ? -1 : a.detail > b.detail ? 1 : 0);
  return { ok: sorted.length === 0, refusals: sorted, skipped, value: sorted.length ? null : value };
}

// Only the keywords used by the closed wire forms above; no permissive schema fallback.
function shape(value, schema, where = 'record') {
  const out = [];
  const add = detail => out.push(refusal('SCHEMA', where, detail));
  if (schema.anyOf) return schema.anyOf.some(s => shape(value, s, where).length === 0) ? [] : [refusal('SCHEMA', where, 'does not match a permitted form')];
  if (Object.hasOwn(schema, 'const')) { if (!same(value, schema.const)) add('is not the fixed value'); return out; }
  if (schema.enum && !schema.enum.includes(value)) add('is not a permitted value');
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { add('is not an object'); return out; }
    for (const k of Object.keys(value)) if (!Object.hasOwn(schema.properties, k)) out.push(refusal('SCHEMA', `${where}.${k}`, 'is not a field of this form'));
    for (const k of schema.required) if (!Object.hasOwn(value, k)) out.push(refusal('SCHEMA', `${where}.${k}`, 'is missing'));
    for (const k of Object.keys(schema.properties)) if (Object.hasOwn(value, k)) out.push(...shape(value[k], schema.properties[k], `${where}.${k}`));
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) { add('is not an array'); return out; }
    if (value.length < schema.minItems || value.length > schema.maxItems) add('array length is outside the allowed interval');
    value.forEach((x, i) => out.push(...shape(x, schema.items, `${where}[${i}]`)));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') add('is not text');
    else if (value.length < schema.minLength || value.length > schema.maxLength || (schema.pattern && !new RegExp(schema.pattern).test(value))) add('text is outside its grammar');
  } else if (schema.type === 'integer' && (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum)) add('is not an integer within its bounds');
  return out;
}

function pathProblem(p, facts) {
  if (typeof p !== 'string' || p.length > 240 || !/^[A-Za-z0-9._/-]+$/.test(p) || p.startsWith('/')) return 'not a repository path';
  const parts = p.replace(/\/$/, '').split('/');
  if (parts.some(x => pathSafe.segmentProblem(x))) return 'unsafe path segment';
  const entries = Object.entries(facts.files);
  // Every directory prefix has one spelling even when the leaf is a new file.
  for (const [name] of entries) {
    const tracked = name.split('/');
    for (let i = 0; i < Math.min(parts.length, tracked.length); i++) {
      if (parts[i].toLowerCase() !== tracked[i].toLowerCase()) break;
      if (parts[i] !== tracked[i]) return 'directory case alias';
    }
  }
  for (let i = 1; i <= parts.length; i++) {
    const part = parts.slice(0, i).join('/');
    for (const [name, kind] of entries) if (name.toLowerCase() === part.toLowerCase()) {
      if (name !== part || !['blob', 'exec'].includes(kind)) return 'case alias, link or submodule';
    }
  }
  if (facts.protectedNames.some(n => p.toLowerCase().includes(n.toLowerCase()))) return 'protected host location';
  return null;
}

function checkPacket(packet, facts) {
  try { canonical(packet); } catch { return result([refusal('SCHEMA', 'packet', 'is not exact JSON')], ['facts', 'proposal']); }
  const errors = shape(packet, schemas.packetSchema, 'packet');
  if (errors.length) return result(errors, ['facts', 'proposal']);
  const problem = decompose.factsProblem(facts);
  if (problem) return result([refusal('DPF_FACTS', 'facts', problem)], ['paths', 'proposal']);
  if (!Array.isArray(facts.plannerSources) || !facts.plannerSources.length || facts.plannerSources.some(s =>
    !s || typeof s.path !== 'string' || !/^[0-9a-f]{40}$/.test(s.blob))) return result([refusal('DPF_FACTS', 'facts.plannerSources', 'trusted admitted source pins are required')], ['paths', 'proposal']);
  if (packet.factsDigest !== hash(facts) || packet.base !== facts.base) errors.push(refusal('DPF_FACTS', 'packet.factsDigest', 'facts do not match their pinned base and digest'));
  if (packet.taskHash !== decompose.sha256(packet.taskText)) errors.push(refusal('DPF_PARENT_DRIFT', 'packet.taskHash', 'task bytes do not match their pin'));
  if (packet.envelope.scopeDigest !== hash({ scope: packet.scope, forbidden: packet.forbidden })) errors.push(refusal('DPF_PARENT_DRIFT', 'packet.envelope.scopeDigest', 'scope differs from the envelope'));
  if (Buffer.byteLength(canonical(packet), 'utf8') > packet.limits.sourceBytes) errors.push(refusal('DPF_PLAN_SIZE', 'packet', 'source packet exceeds its byte cap'));
  const b = packet.budget, l = packet.limits;
  if (b.perChildMinutes > l.perChildMinutes || b.perChildTokens > l.perChildTokens || b.concurrency > l.maxRunning) errors.push(refusal('DPF_PLAN_SIZE', 'packet.budget', 'budget exceeds child or running limits'));
  const paths = [...packet.scope, ...packet.forbidden, ...packet.sources.map(s => s.path)];
  paths.forEach((p, i) => { const why = pathProblem(p, facts); if (why) errors.push(refusal('PATH_UNSAFE', `packet.paths[${i}]`, why)); });
  const names = new Set();
  packet.sources.forEach((s, i) => {
    if (names.has(s.path.toLowerCase())) errors.push(refusal('PATH_UNSAFE', `packet.sources[${i}]`, 'duplicate source path'));
    names.add(s.path.toLowerCase());
    if (!facts.plannerSources.some(pin => pin.path === s.path && pin.blob === s.blob)) errors.push(refusal('DPF_FACTS', `packet.sources[${i}].blob`, 'source is outside the admitted pins'));
    if (!['blob', 'exec'].includes(facts.files[s.path]) || /(?:^|\/)(?:runtime|credentials?|secrets?|\.env)(?:[./-]|$)/i.test(s.path)) errors.push(refusal('PATH_UNSAFE', `packet.sources[${i}]`, 'source is not an admitted tracked blob'));
  });
  packet.requirements.forEach((q, i) => { if (q.hash !== decompose.sha256(q.text)) errors.push(refusal('DPF_PARENT_DRIFT', `packet.requirements[${i}]`, 'requirement text differs from its hash')); });
  return result(errors, errors.length ? ['proposal'] : [], clone(packet));
}

function buildPacket(input, facts) {
  try {
    canonical(input);
    const packet = { ...clone(input), schema: 'planner-packet/1', outputSchema: clone(schemas.proposalSchema) };
    return checkPacket(packet, facts);
  } catch { return result([refusal('SCHEMA', 'packet', 'is not exact JSON')], ['proposal']); }
}

// Accept bytes only: BOM, invalid UTF-8, CRLF and duplicate keys must survive until checked.
function readAnswer(bytes) {
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) return result([refusal('SCHEMA', 'record', 'answer must be bytes')]);
  if (bytes.byteLength > 1048576) return result([refusal('DPF_PLAN_SIZE', 'record', 'answer exceeds one MiB')]);
  const decoded = textSafe.decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse' });
  if (!decoded.ok) return result([refusal('SCHEMA', 'record', 'answer must be UTF-8 without BOM or CRLF')]);
  try {
    const value = textSafe.parseJsonUnique(decoded.text);
    canonical(value);
    return result([], [], value);
  } catch (e) {
    return result([refusal(e.code === 'JSON_DUPLICATE_KEY' ? 'DUPLICATE_KEY' : 'SCHEMA', 'record',
      e.code === 'JSON_DUPLICATE_KEY' ? 'a key appears twice in one object' : 'answer is not exact JSON')]);
  }
}

function checkContext(context) {
  if (!context || typeof context !== 'object') return result([refusal('DPF_FACTS', 'context', 'trusted intake is required')]);
  const checked = checkPacket(context.packet, context.facts);
  if (!checked.ok) return checked;
  try {
    canonical(context.parent);
    if (shape(context.parent, schemas.proposalSchema.properties.parent, 'intake.parent').length) return result([refusal('DPF_FACTS', 'intake.parent', 'parent intake is malformed')]);
    const p = context.parent, packet = context.packet;
    for (const [key, value] of [['id', packet.parentId], ['base', packet.base], ['scope', packet.scope],
      ['forbidden', packet.forbidden], ['requirements', packet.requirements]]) {
      if (!same(p[key], value)) return result([refusal('DPF_PARENT_DRIFT', `intake.parent.${key}`, 'parent differs from the pinned packet')]);
    }
    const expectedBudget = { writerAttempts: p.budget.attempts, writerRounds: p.budget.rounds,
      totalWriterAttempts: p.budget.total.attempts, totalWriterRounds: p.budget.total.rounds };
    if (Object.entries(expectedBudget).some(([key, value]) => packet.budget[key] !== value)) return result([refusal('DPF_PARENT_DRIFT', 'packet.budget', 'writer budget differs from the parent intake')]);
    return result([]);
  } catch { return result([refusal('DPF_FACTS', 'intake.parent', 'parent intake is not exact JSON')]); }
}

function validateProposal(bytes, context) {
  const intake = checkContext(context);
  if (!intake.ok) return result(intake.refusals, ['proposal', 'child-facts', 'assignment', 'approval']);
  const parsed = readAnswer(bytes);
  if (!parsed.ok) return result(parsed.refusals, ['shape', 'pins', 'semantics', 'estimates', 'assignment', 'approval']);
  const record = parsed.value;
  const errors = [];
  // Reuse the record validator for named refusals and the existing safety/floor policy.
  const legacy = decompose.validate(record, context.facts);
  errors.push(...legacy.refusals);
  const closed = shape(record, schemas.proposalSchema);
  errors.push(...closed);
  if (closed.length || legacy.refusals.some(r => ['SCHEMA', 'UNKNOWN_AS_VALUE', 'DEPTH'].includes(r.code))) {
    return result(errors, ['pins', 'semantics', 'estimates', 'assignment', 'approval']);
  }
  const p = record.parent, packet = context.packet;
  // contractHash depends on the proposed children; all other intake parent fields are fixed.
  for (const key of Object.keys(context.parent).filter(k => k !== 'contractHash')) {
    if (!same(p[key], context.parent[key])) errors.push(refusal('DPF_PARENT_DRIFT', `parent.${key}`, 'planner changed the immutable parent intake'));
  }
  if (new Set(record.children.map(c => c.id)).size !== record.children.length) errors.push(refusal('DUPLICATE_RECORD', 'children', 'two children share one id and seat'));
  // No executor identity is chosen by the planner. Preview fills these after assignment.
  const parties = [[p.certifierFamilies, 'parent.certifierFamilies'], [record.assembly.integrator.family, 'assembly.integrator.family']];
  record.children.forEach((c, i) => parties.push([c.author.family, `children[${i}].author.family`], [c.reviewer.family, `children[${i}].reviewer.family`]));
  for (const [family, where] of parties) if (!decompose.isUnknown(family)) errors.push(refusal('FAMILY', where, 'draft executor families must be unknown with a reason'));
  // Match spelling as well as containment: a case alias is not a second file.
  const declaredPaths = [...p.scope, ...p.forbidden, ...record.assembly.integratorPaths,
    ...record.assembly.checks.map(c => c.file), ...record.children.flatMap(c => [...c.readSet, ...c.writeSet, ...c.forbidden,
      ...c.acceptance.positive.map(a => a.file), ...c.acceptance.negative.map(a => a.file)])];
  const spelling = new Map();
  declaredPaths.forEach((path, i) => {
    const why = pathProblem(path, context.facts), folded = path.toLowerCase();
    if (why || (spelling.has(folded) && spelling.get(folded) !== path)) errors.push(refusal('PATH_UNSAFE', `record.paths[${i}]`, why || 'case alias between declared paths'));
    spelling.set(folded, path);
  });
  if (errors.length) return result(errors, ['estimates', 'assignment', 'approval']);
  const estimates = context.estimates;
  const estimateSchema = { type: 'object', properties: { child: schemas.proposalSchema.properties.children.items.properties.id,
    tokens: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, minutes: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } },
  required: ['child', 'tokens', 'minutes'], additionalProperties: false };
  if (!Array.isArray(estimates) || estimates.length !== record.children.length ||
    estimates.some(e => shape(e, estimateSchema).length) || new Set(estimates.map(e => e.child)).size !== estimates.length ||
    record.children.some(c => !estimates.some(e => e.child === c.id))) {
    return result([refusal('DPF_FACTS', 'estimates', 'each child requires its own positive token and minute estimates; unknown is advice')], ['assignment', 'approval']);
  }
  const reserved = context.reserved;
  if (!reserved || !Number.isSafeInteger(reserved.tokens) || reserved.tokens < 1 || !Number.isSafeInteger(reserved.minutes) || reserved.minutes < 1) {
    return result([refusal('DPF_FACTS', 'reserved', 'planner, repairs, fixers and readers require explicit resource reservations')], ['assignment', 'approval']);
  }
  let tokens = reserved.tokens, minutes = reserved.minutes;
  record.children.forEach((c, i) => {
    const estimate = estimates.find(e => e.child === c.id);
    if (estimate.tokens > packet.budget.perChildTokens || estimate.minutes > packet.budget.perChildMinutes) errors.push(refusal('DPF_PLAN_SIZE', `children[${i}]`, 'child exceeds its token or minute budget'));
    tokens += estimate.tokens; minutes += estimate.minutes;
    const rendered = decompose.render(record, c.id, context.facts);
    if (!rendered.ok) errors.push(...rendered.refusals);
    else if (Buffer.byteLength(rendered.task, 'utf8') > packet.limits.childTaskBytes) errors.push(refusal('DPF_PLAN_SIZE', `children[${i}].task`, 'rendered child task exceeds its byte cap'));
  });
  if (!Number.isSafeInteger(tokens) || !Number.isSafeInteger(minutes) || tokens > packet.budget.totalTokens || minutes > packet.budget.totalMinutes) errors.push(refusal('DPF_PLAN_SIZE', 'budget.total', 'children and other role reservations exceed the total budget'));
  return result(errors, ['child-facts', 'assignment', 'approval'], clone(record));
}

// Pure replay of supervisor-owned attempts. Persistence/CAS and launch receipts belong to the caller.
// Replaying the same prefix gives the same repair; it never means a second launch is allowed.
function plannerAnswers(context, answers) {
  const packetCheck = checkContext(context);
  const out = (status, refusals, attempts = [], proposal = null, repair = null) => ({
    status, refusals: result(refusals).refusals, attempts, proposal,
    proposalHash: proposal ? hash(proposal) : null, repair,
  });
  if (!packetCheck.ok) return out('advice', packetCheck.refusals);
  if (!Array.isArray(answers) || answers.length > 2) return out('blocked', [refusal('DPF_PLAN_INVALID', 'attempts', 'at most two planner answers are permitted')]);
  if (!answers.length) return out('planning', []);
  const attempts = [];
  let tokens = 0, minutes = 0;
  for (let i = 0; i < answers.length; i++) {
    const a = answers[i], usage = a && a.usage;
    if (!a || Object.keys(a).some(k => !['output', 'usage'].includes(k)) || !Buffer.isBuffer(a.output) || !usage ||
      Object.keys(usage).some(k => !['tokens', 'minutes'].includes(k)) || !Number.isSafeInteger(usage.tokens) || usage.tokens < 1 || !Number.isSafeInteger(usage.minutes) || usage.minutes < 1) {
      return out('advice', [refusal('DPF_FACTS', `attempts[${i}]`, 'supervisor output and known resource usage are required')], attempts);
    }
    tokens += usage.tokens; minutes += usage.minutes;
    const b = context.packet.budget;
    if (!Number.isSafeInteger(tokens) || !Number.isSafeInteger(minutes) || tokens >= b.totalTokens || minutes >= b.totalMinutes) return out('advice', [refusal('DPF_PLAN_SIZE', 'attempts', 'planner exhausted the resource budget')], attempts);
    const validation = validateProposal(a.output, { ...context, reserved: {
      tokens: context.reserved?.tokens + tokens, minutes: context.reserved?.minutes + minutes,
    } });
    attempts.push({ ordinal: i + 1, outputDigest: decompose.sha256(a.output), refusals: validation.refusals });
    if (validation.ok) {
      if (i !== answers.length - 1) return out('blocked', [refusal('DPF_PLAN_INVALID', 'attempts', 'an accepted draft cannot request a repair')], attempts);
      return out('awaiting-approval', [], attempts, validation.value);
    }
    if (validation.refusals.some(r => r.code === 'DPF_FACTS')) return out('advice', validation.refusals, attempts);
    if (i === 0 && answers.length === 1) {
      const p = context.packet;
      const repair = { schema: 'planner-repair/1', parentId: p.parentId, base: p.base, taskHash: p.taskHash,
        factsDigest: p.factsDigest, policyDigest: p.policyDigest, packetDigest: hash(p),
        rejectedDigest: attempts[0].outputDigest,
        remainingBudget: { ...clone(b), plannerStarts: 1, totalTokens: b.totalTokens - tokens, totalMinutes: b.totalMinutes - minutes },
        refusals: clone(validation.refusals) };
      if (shape(repair, schemas.repairSchema).length) return out('blocked', [refusal('DPF_PLAN_INVALID', 'repair', 'repair packet cannot be represented within its bounds')], attempts);
      return out('repairing', validation.refusals, attempts, null, repair);
    }
  }
  return out('blocked', [refusal('DPF_PLAN_INVALID', 'attempts', 'both planner answers were invalid'), ...attempts[1].refusals], attempts);
}

// The work identity deliberately differs from the immutable legacy contract identity.
// Keep the schema in the projection; never feed this hash to the legacy replay engine.
function workHash(record) {
  const omit = (v, keys) => Object.fromEntries(Object.entries(v).filter(([k]) => !keys.includes(k)));
  return hash({ schema: 'decomposition/2',
    parent: omit(record.parent, ['budget', 'state', 'counters', 'contractHash', 'certifierFamilies']),
    children: record.children.map(c => ({ ...omit(c, ['state', 'counters', 'author', 'reviewer']),
      author: omit(c.author, ['family']), reviewer: omit(c.reviewer, ['family']) })),
    assembly: { ...omit(record.assembly, ['integrator']), integrator: omit(record.assembly.integrator, ['family']) } });
}

function envelopeProblem(e, protectedNames = []) {
  if (shape(e, schemas.envelopeSchema).length) return 'malformed envelope';
  const root = e.worktreeRoot;
  if (!/^(?:[A-Za-z]:\/|\/)[A-Za-z0-9._/-]+$/.test(root) || /(?:^|\/)\.\.?(?:\/|$)/.test(root) ||
    root.startsWith('//') || root.split('/').slice(/^[A-Za-z]:/.test(root) ? 1 : 1).some(s => !s || pathSafe.segmentProblem(s))) return 'unsafe worktree root';
  if (protectedNames.some(n => root.toLowerCase().includes(n.toLowerCase()))) return 'protected worktree location';
  const branch = e.integrationBranch;
  if (/^(?:refs\/|main$|master$|v2\.0\.0$|HEAD$)/i.test(branch) || branch.includes('..') || branch.includes('//') ||
    branch.split('/').some(s => !s || s.startsWith('.') || s.endsWith('.') || s.endsWith('.lock'))) return 'protected or unsafe integration branch';
  for (const key of ['roles', 'risks', 'tiers', 'billing']) if (new Set(e[key]).size !== e[key].length) return 'duplicate envelope member';
  return null;
}

// Rows, family identities and lineage are trusted assignment/facts output supplied by the supervisor,
// never fields accepted from a planner answer. This does not reserve quota or start a role.
const issuedPreviews = new WeakMap();
function buildPreview(bytes, context, selection) {
  const checked = validateProposal(bytes, context);
  if (!checked.ok) return checked;
  const record = checked.value, p = context.packet;
  if (!selection || !Array.isArray(selection.rows) || !selection.families || !Array.isArray(selection.lineage))
    return result([refusal('DPF_ASSIGN_API', 'preview', 'trusted assignment previews and lineage are required')]);
  const preview = { schema: 'decompose-preview/1', parentId: p.parentId, proposalHash: hash(record),
    taskHash: p.taskHash, base: p.base, factsDigest: p.factsDigest, policyDigest: p.policyDigest,
    budget: clone(p.budget), envelope: clone(p.envelope), rows: clone(selection.rows), hash: '0'.repeat(64) };
  const errors = shape(preview, schemas.previewSchema, 'preview');
  if (errors.length) return result(errors);
  const why = envelopeProblem(p.envelope, context.facts.protectedNames);
  if (why) errors.push(refusal('PATH_UNSAFE', 'preview.envelope', why));
  const seen = new Set(), lineage = selection.lineage;
  if (lineage.some(f => typeof f !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(f))) errors.push(refusal('FAMILY', 'preview.lineage', 'unknown lineage family'));
  for (const row of preview.rows) {
    const child = record.children.find(c => c.id === row.child), key = row.child + ':' + row.role + ':' + (selection.families[row.assignment.model] || '');
    if (!child || seen.has(key)) { errors.push(refusal('DPF_ASSIGN_REFUSED', 'preview.rows', 'unknown child or repeated role family')); continue; }
    seen.add(key);
    const family = selection.families[row.assignment.model];
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(family || '')) errors.push(refusal('FAMILY', key, 'executor family is unknown'));
    if (row.assignment.policyDigest !== p.policyDigest || !p.envelope.roles.includes(row.role) || !p.envelope.risks.includes(row.risk) ||
      !p.envelope.tiers.includes(row.tier) || Number(row.tier.slice(1)) < Number(child.author.minTier.slice(1)) ||
      (record.parent.risk === 'A' && row.risk !== 'A') || !same(row.factors, child.complexity)) errors.push(refusal('DPF_ASSIGN_REFUSED', key, 'assignment differs from the facts or policy envelope'));
    if (['reviewer', 'certifier'].includes(row.role) && (lineage.includes(family) || preview.rows.some(r =>
      ['author', 'fixer'].includes(r.role) && selection.families[r.assignment.model] === family))) errors.push(refusal('FAMILY', key, 'reader belongs to the execution lineage'));
  }
  for (const child of record.children) {
    const rows = preview.rows.filter(r => r.child === child.id);
    if (rows.filter(r => r.role === 'author').length !== 1 || rows.filter(r => r.role === 'fixer').length !== 1 ||
      rows.filter(r => ['reviewer', 'certifier'].includes(r.role)).length !== (child.workClass === 'kernel' || record.parent.risk === 'A' ? 2 : 1))
      errors.push(refusal('DPF_ASSIGN_REFUSED', child.id, 'author, conditional fixer and independent readers are required'));
    const readers = rows.filter(r => ['reviewer', 'certifier'].includes(r.role)).map(r => selection.families[r.assignment.model]);
    if (new Set(readers).size !== readers.length) errors.push(refusal('FAMILY', child.id, 'readers must have independent families'));
  }
  const { hash: ignored, ...body } = preview;
  preview.hash = hash(body);
  if (!errors.length) issuedPreviews.set(preview, { proposal: hash(record), preview: preview.hash });
  return result(errors, [], preview);
}

// Authority is an already verified owner act supplied by the supervisor, bound to this record.
// Neither a syntactically valid decision id nor a preview file grants that authority.
function approvePlan(record, preview, expect, authority) {
  if (record.schema !== 'decomposition/1' || record.control || record.revision !== 1 || record.ledger.length ||
    record.parent.state !== 'planned' || record.children.some(c => c.state !== 'planned')) return result([refusal('STATE', 'approve', 'only a fresh validated draft can be approved once')]);
  if (!authority) return result([refusal('DPF_APPROVAL_MISSING', 'approve', 'verified owner act is required')]);
  const issued = issuedPreviews.get(preview);
  if (!issued || issued.proposal !== hash(record) || issued.preview !== preview.hash)
    return result([refusal('DPF_APPROVAL_STALE', 'approve', 'a freshly validated preview token is required')]);
  const errors = shape(preview, schemas.previewSchema, 'preview');
  if (errors.length) return result(errors);
  const { hash: previewHash, ...body } = preview;
  if (expect !== previewHash || hash(body) !== previewHash || preview.proposalHash !== hash(record) ||
    authority.action !== 'approve' || authority.expectedRecordHash !== hash(record) || authority.previewHash !== previewHash)
    return result([refusal('DPF_APPROVAL_STALE', 'approve', 'preview or owner act no longer matches the draft')]);
  const approval = { schema: 'decompose-approval/1', parentId: record.parent.id, proposalHash: hash(record),
    previewHash, taskHash: preview.taskHash, base: preview.base, policyDigest: preview.policyDigest,
    budget: clone(preview.budget), envelope: clone(preview.envelope), owner: authority.owner,
    ownerAct: authority.ownerAct, approvedAt: authority.at };
  const shaped = shape(approval, schemas.approvalSchema, 'approval');
  if (shaped.length) return result(shaped);
  if (preview.parentId !== record.parent.id || preview.base !== record.parent.base || envelopeProblem(preview.envelope))
    return result([refusal('DPF_APPROVAL_STALE', 'approve', 'preview parent or envelope differs')]);
  const next = clone(record), identity = workHash(record);
  next.schema = 'decomposition/2'; next.parent.contractHash = identity;
  next.control = { schema: 'decompose-control/1', proposalHash: hash(record), approvalHash: hash(approval),
    approval, workHash: identity, origin: null };
  next.ledger.push({ type: 'plan-approved', revision: next.revision, contract: identity, approvalHash: hash(approval) });
  return result([], [], next);
}

const flow = require('./decompose-flow.cjs');
const ownEvent = e => Object.hasOwn(schemas.lifecycleEvents, e.type);
const budgetOf = record => clone(record.ledger.filter(e => e.type === 'budget-raised').at(-1)?.budget || record.control.approval.budget);
const writerBudget = b => ({ attempts: b.writerAttempts, rounds: b.writerRounds,
  total: { attempts: b.totalWriterAttempts, rounds: b.totalWriterRounds } });
function budgetProblem(b, ceiling = b) {
  if (shape(b, schemas.budgetSchema).length) return 'malformed execution budget';
  if (b.perChildMinutes > LIMITS.perChildMinutes || b.perChildTokens > LIMITS.perChildTokens || b.concurrency > LIMITS.maxRunning ||
    ['perChildMinutes', 'perChildTokens', 'totalMinutes', 'totalTokens', 'concurrency'].some(k => b[k] > ceiling[k]) ||
    b.writerAttempts > 99 || b.writerRounds > 99 || b.totalWriterAttempts > 999 || b.totalWriterRounds > 999 ||
    b.totalWriterAttempts < b.writerAttempts || b.totalWriterRounds < b.writerRounds) return 'budget exceeds its approved limits';
  return null;
}

// Adapt only for the unchanged legacy semantic checker. Stored events and origin bytes are untouched.
// Current work events stay current after a budget-only revision; historical contracts remain historical.
function legacyView(record) {
  const v = clone(record), origin = record.control.origin;
  v.schema = 'decomposition/1'; delete v.control;
  if (v.parent.state === 'closed') v.parent.state = 'planned';
  const identity = decompose.contractHash(v);
  v.parent.contractHash = identity;
  v.ledger = v.ledger.filter(e => !ownEvent(e)).map(e => ({ ...e,
    contract: e.contract === record.control.workHash || (origin && e.contract === origin.contractHash) ? identity : e.contract }));
  return v;
}
function acceptedPins(record) {
  const a = flow.acceptedOf(record);
  return record.children.filter(c => Object.hasOwn(a.results, c.id)).map(c => ({ child: c.id,
    result: a.results[c.id].hash, acceptance: a.acceptances[c.id].hash, commit: a.results[c.id].commit }));
}
function actionCheck(record, action, kind) {
  const code = kind === 'budget-raise' ? 'DPF_BUDGET_AUTH' : 'DPF_APPROVAL_STALE';
  if (!action) return result([refusal(kind === 'budget-raise' ? code : 'DPF_APPROVAL_MISSING', kind, 'a separate verified owner action is required')]);
  if (shape(action, schemas.ownerActions[kind], 'action').length || action.action !== kind ||
    action.parentId !== record.parent.id || action.workHash !== workHash(record) || action.expectedRecordHash !== hash(record))
    return result([refusal(code, kind, 'action is malformed, stale or belongs to another plan')]);
  return result([]);
}

// Validation is structural/replay validation, not a substitute for the supervisor's owner-act verification.
// A migrated record always requires the pinned original bytes to recheck its preserved prefix.
function inspectRuntime(record, facts, { originBytes = null, actions = {}, assignments = {}, observations = {} } = {}) {
  try { canonical(record); } catch { return result([refusal('SCHEMA', 'record', 'is not exact JSON')]); }
  if (!record || record.schema !== 'decomposition/2' || !record.control || !Array.isArray(record.ledger))
    return result([refusal('SCHEMA', 'record', 'an explicit decomposition/2 record is required')]);
  const errors = shape(record.control, schemas.controlSchema, 'control');
  if (errors.length) return result(errors);
  const c = record.control, a = c.approval;
  if (c.workHash !== workHash(record) || record.parent.contractHash !== c.workHash || c.approvalHash !== hash(a) ||
    c.proposalHash !== a.proposalHash || a.parentId !== record.parent.id || a.base !== record.parent.base ||
    a.envelope.scopeDigest !== hash({ scope: record.parent.scope, forbidden: record.parent.forbidden }) || envelopeProblem(a.envelope, facts.protectedNames))
    errors.push(refusal('DPF_APPROVAL_STALE', 'control', 'work, scope or approval pin differs'));
  const ceiling = a.budget;
  if (budgetProblem(ceiling)) errors.push(refusal('DPF_PLAN_SIZE', 'approval.budget', 'budget exceeds limits'));
  let prefix = 0;
  if (c.origin) {
    const parsed = readAnswer(originBytes);
    if (!parsed.ok || parsed.value.schema !== 'decomposition/1' || decompose.sha256(originBytes) !== c.origin.recordDigest ||
      parsed.value.parent.contractHash !== c.origin.contractHash || parsed.value.ledger.length !== c.origin.prefixLength ||
      hash(parsed.value.ledger) !== c.origin.prefixDigest || !same(record.ledger.slice(0, c.origin.prefixLength), parsed.value.ledger) ||
      workHash(parsed.value) !== c.workHash) return result([refusal('DPF_MIGRATION', 'control.origin', 'immutable origin or ledger prefix does not match')]);
    prefix = c.origin.prefixLength;
  }
  let budget = clone(ceiling), closed = false, initial = false, lastRevision = c.origin ? record.ledger[prefix]?.revision : 1;
  for (let i = prefix; i < record.ledger.length; i++) {
    const e = record.ledger[i], where = `ledger[${i}]`;
    if (!e || typeof e !== 'object') { errors.push(refusal('SCHEMA', where, 'event must be an object')); continue; }
    if (closed) errors.push(refusal('STATE', where, 'closed plan is terminal'));
    if (e.contract !== c.workHash || e.revision < lastRevision || e.revision > record.revision) errors.push(refusal('STATE', where, 'event work or revision differs'));
    if (!ownEvent(e)) { lastRevision = e.revision; continue; } // legacy union is checked below
    errors.push(...shape(e, schemas.lifecycleEvents[e.type], where));
    if (['budget-raised', 'close', 'migrate', 'recovery-approved'].includes(e.type)) {
      const action = actions[e.approvalHash], kind = { 'budget-raised': 'budget-raise', 'recovery-approved': 'recover' }[e.type] || e.type;
      if (!action || shape(action, schemas.ownerActions[kind]).length || hash(action) !== e.approvalHash ||
        action.parentId !== record.parent.id || action.workHash !== c.workHash ||
        (kind === 'budget-raise' && !same(action.payload.budget, e.budget)) ||
        (kind === 'close' && (action.payload.reason !== e.reason || action.payload.disposition !== e.disposition)) ||
        (kind === 'migrate' && action.payload.originDigest !== e.originDigest) ||
        (kind === 'recover' && action.payload.cause !== e.cause))
        errors.push(refusal('DPF_APPROVAL_MISSING', where, 'immutable owner action is missing or differs from its pin'));
    }
    if (i === prefix) {
      if (e.type !== (c.origin ? 'migrate' : 'plan-approved')) errors.push(refusal('STATE', where, 'initial approval or migration is required'));
      initial = true;
    } else if (['migrate', 'plan-approved'].includes(e.type)) errors.push(refusal('REPLAY', where, 'approval and migration occur only once'));
    if (e.type === 'plan-approved' && e.approvalHash !== c.approvalHash) errors.push(refusal('DPF_APPROVAL_STALE', where, 'initial approval hash differs'));
    if (e.type === 'migrate' && (!c.origin || e.originDigest !== c.origin.recordDigest || e.prefixDigest !== c.origin.prefixDigest ||
      e.prefixLength !== prefix || e.originContract !== c.origin.contractHash)) errors.push(refusal('DPF_MIGRATION', where, 'migration pins differ'));
    if (e.type === 'migrate' && !same(e.accepted, acceptedPins(legacyView({ ...record, ledger: record.ledger.slice(0, i) })))) errors.push(refusal('DPF_MIGRATION', where, 'migration accepted pins differ'));
    if (e.type === 'budget-raised') {
      if (shape(e.budget, schemas.budgetSchema).length) return result([refusal('SCHEMA', where, 'malformed budget event')]);
      if (e.previousBudgetHash !== hash(budget) || budgetProblem(e.budget, ceiling) ||
        Object.keys(budget).some(k => typeof budget[k] === 'number' && e.budget[k] < budget[k]) ||
        same(e.budget, budget) || e.revision !== lastRevision + 1) errors.push(refusal('DPF_BUDGET_AUTH', where, 'budget chain, monotonicity or ceiling differs'));
      budget = clone(e.budget);
    }
    if (e.type === 'close') {
      closed = true;
      if (e.revision !== lastRevision + 1) errors.push(refusal('STATE', where, 'close must increment the revision once'));
      if (!same(e.accepted, acceptedPins(legacyView({ ...record, ledger: record.ledger.slice(0, i) })))) errors.push(refusal('REPLAY', where, 'close changed the accepted pins'));
    }
    lastRevision = e.revision;
  }
  if (!initial || closed !== (record.parent.state === 'closed') || lastRevision !== record.revision) errors.push(refusal('STATE', 'parent.state', 'state or revision differs from lifecycle replay'));
  if (!same(writerBudget(budget), { attempts: record.parent.budget.attempts, rounds: record.parent.budget.rounds, total: record.parent.budget.total }))
    errors.push(refusal('COUNTER', 'parent.budget', 'writer limits differ from execution budget replay'));
  const v = legacyView(record), f = { ...facts, previous: null };
  if (closed) {
    // Parent phase before close may be integrating; replay, rather than trusting the mutable parent field.
    v.parent.state = v.ledger.some(e => e.type === 'integrate' && e.contract === v.parent.contractHash) ? 'integrating' : 'planned';
  }
  try { errors.push(...decompose.validate(v, f).refusals, ...flow.checkLedger(v, null).refusals); }
  catch { errors.push(refusal('SCHEMA', 'record', 'runtime cannot be checked against the base facts')); }
  errors.push(...dispatchReplay(record, { assignments, observations }).refusals);
  return result(errors, [], clone(record));
}
function validateRuntime(record, facts, artifacts) {
  try { return inspectRuntime(record, facts, artifacts); }
  catch { return result([refusal('SCHEMA', 'record', 'runtime cannot be represented or replayed')]); }
}

function raiseBudget(record, action, facts, artifacts) {
  const valid = validateRuntime(record, facts, artifacts); if (!valid.ok) return valid;
  if (record.parent.state === 'closed') return result([refusal('STATE', 'budget', 'closed plan is terminal')]);
  const auth = actionCheck(record, action, 'budget-raise'); if (!auth.ok) return auth;
  const before = budgetOf(record), budget = action.payload.budget;
  if (budgetProblem(budget, record.control.approval.budget) || Object.keys(before).some(k => typeof before[k] === 'number' && budget[k] < before[k]) || same(before, budget))
    return result([refusal('DPF_BUDGET_AUTH', 'budget', 'raise must be monotone and stay within approved resource limits')]);
  const next = clone(record); next.revision++;
  const w = writerBudget(budget);
  Object.assign(next.parent.budget, w);
  // Keep the legacy writer-limit history, while the resource limits live only in closed /2 events.
  if (before.totalWriterAttempts !== budget.totalWriterAttempts || before.totalWriterRounds !== budget.totalWriterRounds)
    next.parent.budget.raises.push({ revision: next.revision, attempts: w.total.attempts, rounds: w.total.rounds,
      reason: 'Owner-authorized execution budget raise', approval: action.ownerAct });
  next.ledger.push({ type: 'budget-raised', revision: next.revision, contract: next.control.workHash,
    previousBudgetHash: hash(before), budget: clone(budget), approvalHash: hash(action) });
  const saved = withAction(artifacts, action), checked = validateRuntime(next, facts, saved);
  return checked.ok ? { ...result([], [], next), artifacts: saved } : checked;
}

function closePlan(record, action, facts, artifacts) {
  const valid = validateRuntime(record, facts, artifacts); if (!valid.ok) return valid;
  if (!['planned', 'integrating'].includes(record.parent.state)) return result([refusal('STATE', 'close', 'only an open plan can close')]);
  const auth = actionCheck(record, action, 'close'); if (!auth.ok) return auth;
  // A child recorded as not started (dae8) has no launch: the owner may close the plan around it.
  const idle = new Set(record.ledger.filter(e => e.type === 'dispatch-intent' && notStarted(record, e)).map(e => e.launchId));
  if (record.children.some(c => c.state === 'running' && !idle.has(record.ledger.findLast(e => e.type === 'dispatch-intent' && e.child === c.id)?.launchId)) ||
    unresolvedLaunch(record, idle))
    return result([refusal('DPF_CLOSE_RUNNING', 'close', 'live or unknown launches prevent close')]);
  if (decompose.textProblem(action.payload.reason)) return result([refusal('SCHEMA', 'close.reason', 'unsafe reason text')]);
  const next = clone(record); next.revision++; next.parent.state = 'closed';
  next.ledger.push({ type: 'close', revision: next.revision, contract: next.control.workHash,
    ...clone(action.payload), accepted: acceptedPins(legacyView(record)), approvalHash: hash(action) });
  return { ...result([], [], next), artifacts: withAction(artifacts, action) };
}
function withAction(artifacts, action) {
  return { ...artifacts, actions: { ...artifacts?.actions, [hash(action)]: clone(action) } };
}
function unresolvedLaunch(record, idle = new Set()) {
  const live = new Set();
  for (const e of record.ledger) {
    if ((e.type === 'start' || e.type === 'review-start') && !idle.has(e.launchId)) live.add(e.launchId || e.child);
    else if (['result', 'lost', 'review-end', 'launch-preclient-refused'].includes(e.type)) {
      if (e.status === 'unknown') continue;
      live.delete(e.launchId || e.child);
    }
  }
  return live.size > 0;
}

// Preserve legacy replay rules while checking every transferable current result and verdict.
// Proofs are supervisor-owned Git facts and independent rerun observations, never planner output.
function checkMigrationProofs(record, proofs) {
  if (!proofs || typeof proofs !== 'object') return false;
  const prefix = clone(record); prefix.ledger = [];
  prefix.children.forEach(c => { c.state = 'planned'; }); prefix.parent.state = 'planned';
  const states = { ready: 'ready', start: 'running', result: 'submitted', accept: 'accepted', reject: 'rejected', lost: 'rejected' };
  for (const e of record.ledger) {
    if (e.contract === record.parent.contractHash) {
      const child = prefix.children.find(c => c.id === e.child);
      if (e.type === 'result') {
        const proof = proofs[e.hash];
        if (!proof || flow.hashOf(proof.document) !== e.hash || !flow.checkResult(prefix, e.child, proof.document, proof.tree).ok) return false;
      }
      if (e.type === 'accept' || e.type === 'reject') {
        const proof = proofs[e.hash], res = flow.latestResult(prefix, e.child);
        if (!proof || flow.hashOf(proof.document) !== e.hash || !proof.run ||
          !flow.checkAcceptance(prefix, e.child, res, proof.document, { reject: e.type === 'reject', run: proof.run }).ok) return false;
      }
      if (child && states[e.type]) child.state = states[e.type];
      if (e.type === 'integrate') prefix.parent.state = 'integrating';
    }
    prefix.ledger.push(clone(e));
  }
  return true;
}

function migratePlan(originBytes, expect, action, approval, facts, proofs) {
  const fail = detail => result([refusal('DPF_MIGRATION', 'migrate', detail)]);
  const parsed = readAnswer(originBytes); if (!parsed.ok) return fail('origin bytes are invalid');
  const record = parsed.value, digest = decompose.sha256(originBytes);
  try {
    if (record.schema !== 'decomposition/1' || expect !== digest || !decompose.validate(record, facts).ok ||
      !flow.checkLedger(record, facts.previous).ok || !['planned', 'integrating'].includes(record.parent.state) ||
      record.children.some(c => c.state === 'running') || unresolvedLaunch(record)) return fail('legacy record, expected digest or offline state is invalid');
    const auth = actionCheck(record, action, 'migrate'); if (!auth.ok) return auth;
    if (action.payload.originDigest !== digest || !checkMigrationProofs(record, proofs)) return fail('origin or transferable result and acceptance proof is missing');
    if (shape(approval, schemas.approvalSchema).length || approval.parentId !== record.parent.id || approval.proposalHash !== hash(record) ||
      approval.base !== record.parent.base || approval.owner !== action.owner || approval.ownerAct !== action.ownerAct || budgetProblem(approval.budget) ||
      !same(writerBudget(approval.budget), { attempts: record.parent.budget.attempts, rounds: record.parent.budget.rounds, total: record.parent.budget.total })) return fail('migration requires a bound execution approval');
    const next = clone(record), identity = workHash(record);
    next.schema = 'decomposition/2'; next.revision++; next.parent.contractHash = identity;
    next.control = { schema: 'decompose-control/1', proposalHash: hash(record), approvalHash: hash(approval), approval: clone(approval), workHash: identity,
      origin: { schema: 'decomposition/1', recordDigest: digest, contractHash: record.parent.contractHash,
        prefixLength: record.ledger.length, prefixDigest: hash(record.ledger) } };
    next.ledger.push({ type: 'migrate', revision: next.revision, contract: identity, originDigest: digest,
      originContract: record.parent.contractHash, prefixLength: record.ledger.length, prefixDigest: hash(record.ledger),
      accepted: acceptedPins(record), approvalHash: hash(action) });
    const artifacts = withAction({ originBytes }, action), valid = validateRuntime(next, facts, artifacts);
    return valid.ok ? { ...result([], [], next), artifacts } : valid;
  } catch { return fail('legacy proof cannot be checked'); }
}

// A closed topological order covers the entire graph, including disconnected roots.
function planGraph(record) {
  const errors = [], ids = record.children.map(c => c.id), order = record.assembly.order;
  const byId = new Map(record.children.map(c => [c.id, c]));
  if (new Set(ids).size !== ids.length) errors.push(refusal('DUPLICATE_RECORD', 'children', 'duplicate child id'));
  if (order.length !== ids.length || new Set(order).size !== order.length || ids.some(id => !order.includes(id)))
    errors.push(refusal('ASSEMBLY_ORDER', 'assembly.order', 'order must contain every child exactly once'));
  for (const c of record.children) {
    if (new Set(c.dependsOn).size !== c.dependsOn.length) errors.push(refusal('DANGLING_DEP', c.id, 'duplicate dependency'));
    for (const id of c.dependsOn) if (!byId.has(id)) errors.push(refusal('DANGLING_DEP', c.id, 'dependency does not exist'));
  }
  const visiting = new Set(), done = new Set();
  function visit(id) {
    if (visiting.has(id)) { errors.push(refusal('CYCLE', id, 'dependency cycle')); return; }
    if (done.has(id) || !byId.has(id)) return;
    visiting.add(id); for (const dep of byId.get(id).dependsOn) visit(dep);
    visiting.delete(id); done.add(id);
  }
  ids.forEach(visit);
  for (const c of record.children) if (c.dependsOn.some(id => order.indexOf(id) >= order.indexOf(c.id)))
    errors.push(refusal('ASSEMBLY_ORDER', c.id, 'a dependency must precede its consumer'));
  return result(errors, [], order.map(id => ({ child: id, dependsOn: [...(byId.get(id)?.dependsOn || [])] })));
}

// The task-facts producer and the shared assignment engine are injected trusted services.
// No planner field, argv option or fallback route can supply either service.
const issuedAssignments = new WeakMap();
function prepareChildren(bytes, context, services) {
  const valid = validateProposal(bytes, context); if (!valid.ok) return valid;
  const record = valid.value, graph = planGraph(record); if (!graph.ok) return graph;
  if (!services?.engine || typeof services.engine.preview !== 'function')
    return result([refusal('DPF_ASSIGN_API', 'assignment', 'shared preview engine is unavailable')]);
  if (!services.taskFacts || ['prepare', 'publish', 'consume'].some(k => typeof services.taskFacts[k] !== 'function'))
    return result([refusal('DPF_FACTS', 'child-facts', 'trusted prepare/publish/consume API is unavailable')]);
  try {
    const now = services.now(), head = services.head(), lineage = services.lineage();
    if (!Number.isSafeInteger(now) || !/^[a-f0-9]{40}$/.test(head) || !Array.isArray(lineage) ||
      lineage.some(f => !/^[a-z][a-z0-9-]{1,31}$/.test(f || '')) || typeof services.quotaRequest !== 'string' || !services.quotaRequest)
      return result([refusal('DPF_FACTS', 'child-facts', 'head, time and complete lineage must be known')]);
    const rows = [], families = {}, descriptors = {}, inputs = {}, writers = new Set(), readers = {}, p = context.packet;
    let tokens = context.reserved.tokens, minutes = context.reserved.minutes;
    // All writers enter the exclusion set before any reader is assigned.
    const jobs = record.children.flatMap(c => ['author', 'fixer'].map(role => ({ c, role })))
      .concat(record.children.flatMap(c => (c.workClass === 'kernel' || record.parent.risk === 'A'
        ? ['reviewer', 'certifier'] : ['reviewer']).map(role => ({ c, role }))));
    for (const { c, role } of jobs) {
      const task = require('./decompose-launch.cjs').launchTask(record, c.id, context.facts);
      if (!task.ok) return task;
      const taskText = task.text;
      const scope = { readSet: c.readSet, writeSet: c.writeSet, forbidden: [...new Set([...record.parent.forbidden, ...c.forbidden])] };
      const pins = { parentId: record.parent.id, child: c.id, role, taskHash: decompose.sha256(taskText),
        base: p.base, head, rootDigest: p.envelope.rootDigest, scopeDigest: hash(scope), policyDigest: p.policyDigest,
        paths: clone(c.writeSet), forbidden: scope.forbidden, factors: clone(c.complexity),
        estimate: clone(context.estimates.find(e => e.child === c.id)) };
      delete pins.estimate.child;
      const input = { ...clone(pins), taskText, readSet: clone(c.readSet) };
      const prepared = services.taskFacts.prepare(input);
      const digest = services.taskFacts.publish(prepared);
      const descriptor = services.taskFacts.consume({ ...clone(pins), descriptorDigest: digest });
      if (shape(descriptor, schemas.childFactsSchema).length || hash(descriptor) !== digest || !same(prepared, descriptor) ||
        Object.entries(pins).some(([k, v]) => !same(descriptor[k], v)) || descriptor.expiresAt <= now ||
        (record.parent.risk === 'A' && descriptor.risk !== 'A') || Number(descriptor.tier.slice(1)) < Number(c.author.minTier.slice(1)))
        return result([refusal('DPF_FACTS', c.id + ':' + role, 'child descriptor is stale, unbound or below its floor')]);
      const reader = ['reviewer', 'certifier'].includes(role);
      const excludedFamilies = [...new Set([...lineage, ...(reader ? [...writers, ...(readers[c.id] || [])] : [])])];
      const engineInput = { rootDigest: p.envelope.rootDigest, taskText, descriptor: clone(descriptor), descriptorDigest: digest,
        role, base: p.base, lineage: clone(lineage), excludedFamilies, policyDigest: p.policyDigest,
        quotaRequest: services.quotaRequest, mode: typeof services.mode === 'function' ? services.mode() : 'advise' };
      const assignment = services.engine.preview(engineInput);
      if (shape(assignment, schemas.previewSchema.properties.rows.items.properties.assignment).length)
        return result([refusal('DPF_ASSIGN_REFUSED', c.id + ':' + role, 'engine refused: ' +
          (Array.isArray(assignment?.reasons) ? assignment.reasons.filter(x => /^[A-Za-z0-9_.:-]{1,100}$/.test(x)).join(',') : 'unknown'))]);
      const family = services.familyOf(assignment.model), proof = services.proof(assignment, engineInput);
      if (!/^[a-z][a-z0-9-]{1,31}$/.test(family || '') || (reader && excludedFamilies.includes(family)))
        return result([refusal('FAMILY', c.id + ':' + role, 'executor family is unknown or belongs to the lineage')]);
      if (Object.hasOwn(families, assignment.model) && families[assignment.model] !== family)
        return result([refusal('FAMILY', c.id + ':' + role, 'model family changed during the preview')]);
      if (reader) (readers[c.id] ||= []).push(family); else writers.add(family);
      if (assignment.policyDigest !== p.policyDigest || !proof || proof.digest !== assignment.proofDigest ||
        !p.envelope.billing.includes(proof.billing) || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= now || proof.quotaAvailable !== true)
        return result([refusal('DPF_ASSIGN_REFUSED', c.id + ':' + role, 'billing, proof, quota or policy is unavailable')]);
      const row = { child: c.id, role, kind: descriptor.kind, risk: descriptor.risk, tier: descriptor.tier,
        factors: clone(descriptor.factors), descriptorDigest: digest, assignment: clone(assignment) };
      rows.push(row); families[assignment.model] = family; descriptors[digest] = clone(descriptor);
      inputs[c.id + ':' + role] = engineInput;
      tokens += descriptor.estimate.tokens; minutes += descriptor.estimate.minutes;
    }
    if (!Number.isSafeInteger(tokens) || !Number.isSafeInteger(minutes) || tokens > p.budget.totalTokens || minutes > p.budget.totalMinutes ||
      rows.filter(r => ['reviewer', 'certifier'].includes(r.role)).length > p.budget.readerStarts)
      return result([refusal('DPF_PLAN_SIZE', 'budget.total', 'all role reservations must fit the approved budget')]);
    const selection = { rows, families, lineage }, preview = buildPreview(bytes, context, selection);
    if (!preview.ok) return preview;
    const value = { preview: preview.value, selection, descriptors, inputs };
    issuedAssignments.set(value, { workHash: workHash(record), digest: hash(value) });
    return result([], [], value);
  } catch { return result([refusal('DPF_FACTS', 'child-facts', 'trusted facts or assignment service failed')]); }
}

function dispatchReplay(record, { assignments = {}, observations = {} } = {}) {
  const errors = [], intents = new Map(), latest = new Map(), authors = new Map(); let ordinal = 0;
  for (const e of record.ledger) {
    if (e.type === 'dispatch-intent') {
      const a = assignments[e.assignmentId];
      if (intents.has(e.launchId) || e.ordinal <= ordinal || e.approvalHash !== record.control.approvalHash)
        errors.push(refusal('REPLAY', e.child, 'dispatch identity is duplicate, stale or not monotone'));
      if (!a || shape(a, schemas.assignmentArtifactSchema).length || hash(a) !== e.assignmentId ||
        a.row.child !== e.child || a.row.role !== e.role || a.row.descriptorDigest !== e.descriptorDigest ||
        hash(a.descriptor) !== e.descriptorDigest || a.descriptor.child !== e.child || a.descriptor.role !== e.role ||
        a.descriptor.base !== record.parent.base || a.descriptor.rootDigest !== record.control.approval.envelope.rootDigest ||
        a.descriptor.policyDigest !== record.control.approval.policyDigest)
        errors.push(refusal('DPF_FACTS', e.child, 'immutable assignment and child descriptor pins are missing or differ'));
      const start = record.ledger.filter(s => s.type === 'start' && s.launchId === e.launchId);
      const route = a && [a.row.assignment.client, a.row.assignment.model, a.row.assignment.effort].filter(x => x !== null).join(':');
      if (start.length !== 1 || start[0].child !== e.child || start[0].ordinal !== e.ordinal || start[0].contract !== e.contract || start[0].route !== route)
        errors.push(refusal('REPLAY', e.child, 'dispatch must have exactly one bound writer start'));
      intents.set(e.launchId, e); ordinal = e.ordinal;
      if (a && !shape(a, schemas.assignmentArtifactSchema).length) authors.set(e.child, a.family);
    } else if (e.type === 'dispatch-observed') {
      const intent = intents.get(e.launchId), receipt = observations[e.receiptDigest], before = latest.get(e.launchId);
      if (!intent || intent.child !== e.child || !receipt || shape(receipt, schemas.observationSchema).length || hash(receipt) !== e.receiptDigest ||
        receipt.launchId !== e.launchId || receipt.child !== e.child || receipt.assignmentId !== intent.assignmentId ||
        receipt.rootDigest !== record.control.approval.envelope.rootDigest || receipt.workHash !== record.control.workHash || receipt.status !== e.status ||
        (receipt.status === 'terminal' ? !Number.isInteger(receipt.childExitCode) : receipt.childExitCode !== null) ||
        (before && ['terminal', 'lost'].includes(before.status) && before.receiptDigest !== e.receiptDigest))
        errors.push(refusal('REPLAY', e.child, 'observation is unbound or changes a terminal launch'));
      latest.set(e.launchId, e);
    } else if (saysNotStarted(e)) {
      // dae14 (reading dae13x F1): the record is bound to the last dispatch intent of its child, and that launch has no
      // other record. A contradiction is refused here, so it never validates, never reads not started and never closes.
      const intent = record.ledger.findLast(x => x.type === 'dispatch-intent' && x.child === e.child);
      if (!intent || record.ledger.indexOf(intent) > record.ledger.indexOf(e) || !notStarted(record, intent))
        errors.push(refusal('REPLAY', e.child, 'a not-started record contradicts another record of the same launch'));
    }
  }
  for (const [child, family] of authors) if (record.children.find(c => c.id === child)?.author.family !== family)
    errors.push(refusal('FAMILY', child, 'runtime author family differs from its latest assignment'));
  return result(errors);
}

// A dispatch intent the controller refused before execute (controller-advice NOT_STARTED of its child after it, dae8):
// no launch exists for it, so it is never observed and never executed. The claim holds only for a launch with no other
// record (dae14, reading dae13x F1): after the intent the ledger names the child or the launch only by the ready and the
// start of that dispatch and by NOT_STARTED itself. An observation, another controller advice (EXECUTION_UNKNOWN), a spawn
// authorization, a result or any other record of the attempt means the launch is live or unknown, and no record, earlier
// or later, turns it into not started.
const saysNotStarted = e => e.type === 'controller-advice' && e.cause === 'NOT_STARTED';
function notStarted(record, intent) {
  const at = record.ledger.indexOf(intent), last = record.ledger.findLastIndex(e => e.type === 'dispatch-intent' && e.child === intent.child);
  if (at < 0 || at !== last) return false;
  const own = record.ledger.slice(at + 1).filter(e => e.child === intent.child || e.launchId === intent.launchId);
  return own.some(saysNotStarted) && own.every(e => saysNotStarted(e) || e.type === 'ready' || (e.type === 'start' && e.launchId === intent.launchId));
}
// Every child always has a named state. A terminal marker is still awaiting a checked result.
function controllerState(record) {
  return record.assembly.order.map(id => {
    const c = record.children.find(c => c.id === id), intent = record.ledger.findLast(e => e.type === 'dispatch-intent' && e.child === id);
    const observed = intent && record.ledger.findLast(e => e.type === 'dispatch-observed' && e.launchId === intent.launchId);
    let state = c.state;
    if (c.state === 'running') state = !intent ? 'unknown' : !observed ? (notStarted(record, intent) ? 'not-started' : 'starting') : observed.status === 'terminal' ? 'awaiting-result' : observed.status;
    if (c.state === 'planned') state = c.dependsOn.every(dep => record.children.find(d => d.id === dep)?.state === 'accepted') ? 'ready' : 'dependencies';
    return { child: id, state, launchId: intent?.launchId || null };
  });
}

function beginDispatch(record, childId, prepared, identity, facts, artifacts) {
  const valid = validateRuntime(record, facts, artifacts); if (!valid.ok) return valid;
  const issued = issuedAssignments.get(prepared);
  if (!issued || issued.workHash !== record.control.workHash || issued.digest !== hash(prepared))
    return result([refusal('DPF_FACTS', childId, 'freshly prepared assignment token is required')]);
  if (record.parent.state !== 'planned' || record.ledger.some(e => e.type === 'controller-advice'))
    return result([refusal('STATE', 'controller', 'closed, integrating or advice plan cannot start another child')]);
  const child = record.children.find(c => c.id === childId);
  if (!child || !['planned', 'ready'].includes(child.state) || child.dependsOn.some(id => record.children.find(c => c.id === id)?.state !== 'accepted'))
    return result([refusal('STATE', childId, 'only a ready child with accepted dependencies can start')]);
  const budget = budgetOf(record);
  if (record.children.filter(c => c.state === 'running').length >= budget.concurrency)
    return result([refusal('RUNNING_LIMIT', childId, 'approved concurrency is exhausted')]);
  const row = prepared.selection.rows.find(r => r.child === childId && r.role === 'author');
  const descriptor = row && prepared.descriptors[row.descriptorDigest];
  if (!row || !descriptor) return result([refusal('DPF_FACTS', childId, 'own assignment and descriptor are required')]);
  const assignment = { schema: 'decompose-assignment/1', row: clone(row), descriptor: clone(descriptor),
    family: prepared.selection.families[row.assignment.model], previewHash: prepared.preview.hash };
  if (shape(assignment, schemas.assignmentArtifactSchema).length) return result([refusal('DPF_FACTS', childId, 'invalid assignment artifact')]);
  const intent = { type: 'dispatch-intent', revision: record.revision, contract: record.control.workHash, child: childId,
    role: 'author', launchId: identity.launchId, ordinal: identity.ordinal, assignmentId: hash(assignment),
    descriptorDigest: row.descriptorDigest, approvalHash: record.control.approvalHash };
  if (shape(intent, schemas.lifecycleEvents['dispatch-intent']).length) return result([refusal('STATE', childId, 'invalid dispatch identity')]);
  const next = clone(record), target = next.children.find(c => c.id === childId);
  target.author.family = assignment.family;
  const reader = prepared.selection.rows.find(r => r.child === childId && ['reviewer', 'certifier'].includes(r.role));
  target.reviewer.family = prepared.selection.families[reader.assignment.model];
  let view = legacyView(next), count = view.ledger.length;
  if (target.state === 'planned') {
    const ready = flow.nextState(view, { type: 'ready', child: childId }); if (!ready.ok) return ready;
    view = ready.record;
  }
  const started = flow.nextState(view, { type: 'start', child: childId, launch: identity });
  if (!started.ok) return started;
  next.children = started.record.children; next.parent.counters = started.record.parent.counters;
  next.ledger.push(intent, ...started.record.ledger.slice(count).map(e => ({ ...e, contract: record.control.workHash })));
  const saved = { ...artifacts, assignments: { ...artifacts?.assignments, [intent.assignmentId]: assignment } };
  const checked = validateRuntime(next, facts, saved);
  return checked.ok ? { ...result([], [], next), artifacts: saved, intent, assignment } : checked;
}

module.exports = { ...schemas, LIMITS, REFUSALS, chooseCompletion, canonical, hash, shape, checkPacket, buildPacket, readAnswer,
  validateProposal, plannerAnswers, workHash, envelopeProblem, buildPreview, approvePlan,
  budgetOf, validateRuntime, raiseBudget, closePlan, migratePlan, planGraph, prepareChildren,
  controllerState, notStarted, beginDispatch, legacyView };
