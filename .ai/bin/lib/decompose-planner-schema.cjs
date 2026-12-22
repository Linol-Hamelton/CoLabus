'use strict';
// Closed planner wire forms. These are data, not an execution or assignment API.
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const text = (maxLength = 400) => ({ type: 'string', minLength: 1, maxLength });
const integer = (minimum, maximum) => ({ type: 'integer', minimum, maximum });
const list = (items, minItems, maxItems) => ({ type: 'array', items, minItems, maxItems });
const choice = values => ({ enum: values });
const literal = value => ({ const: value });
const pattern = (value, maxLength = 240) => ({ ...text(maxLength), pattern: value });
const id = pattern('^[a-z0-9][a-z0-9-]{2,47}$', 48);
const req = pattern('^[A-Z][A-Z0-9-]{0,31}$', 32);
const sha1 = pattern('^[0-9a-f]{40}$', 40);
const sha256 = pattern('^[0-9a-f]{64}$', 64);
const path = text(240);
const unknown = object({ value: literal(null), reason: text() });
const maybe = value => ({ anyOf: [value, unknown] });
const family = maybe(pattern('^[a-z][a-z0-9-]{1,31}$', 32));
const routes = list(choice(['subscription', 'api', 'free']), 1, 3);
const party = object({ routes, family });
const counters = object({ attempts: literal(0), rounds: literal(0) });
const command = object({ command: text(300), file: path });
const factors = object(Object.fromEntries(['protectedPaths', 'novelty', 'reversibility', 'ambiguity', 'coupling', 'independentJudgement'].map(k => [k, integer(0, 2)])));
const requirement = object({ id: req, text: text(), hash: sha256 });
const parentBudget = object({ attempts: integer(1, 99), rounds: integer(1, 99),
  total: object({ attempts: integer(1, 999), rounds: integer(1, 999) }), raises: list(object({
    revision: integer(2, 9999), attempts: integer(1, 999), rounds: integer(1, 999), reason: text(), approval: text(128),
  }), 0, 0) });
const parent = object({ id, package: pattern('^[A-Z0-9][A-Z0-9._-]{1,63}$', 64),
  coupledSet: maybe(pattern('^[A-Z0-9][A-Z0-9._-]{1,63}$', 64)), ownerIntent: pattern('^[A-Za-z0-9][A-Za-z0-9._:/-]{1,127}$', 128),
  base: sha1, risk: choice(['A', 'B']), certificationTier: integer(0, 4), requirements: list(requirement, 1, 64),
  exclusions: list(text(), 0, 32), scope: list(path, 1, 256), forbidden: list(path, 0, 256), budget: parentBudget,
  certifierFamilies: maybe(list(pattern('^[a-z][a-z0-9-]{1,31}$', 32), 1, 8)), state: literal('planned'), counters, contractHash: sha256 });
const child = object({ id, goal: text(), role: choice(['change', 'collect', 'verdict']),
  workClass: choice(['kernel', 'protected', 'outside', 'mechanical']), readSet: list(path, 0, 256),
  writeSet: list(path, 1, 256), forbidden: list(path, 0, 512), dependsOn: list(id, 0, 8), covers: list(req, 0, 64),
  acceptance: object({ positive: list(command, 1, 8), negative: list(command, 1, 8) }), complexity: factors,
  author: object({ minTier: pattern('^T[1-9]$', 2), routes, family }), reviewer: party,
  marker: text(128), state: literal('planned'), counters });
const assembly = object({ order: list(id, 2, 8), integrator: party, integratorPaths: list(path, 0, 64),
  checks: list(object({ id: req, command: text(300), file: path, covers: list(req, 0, 64) }), 0, 16) });
const proposalSchema = object({ schema: literal('decomposition/1'), revision: literal(1), parent,
  children: list(child, 2, 8), assembly, ledger: list(literal(null), 0, 0) });
const budgetSchema = object({ schema: literal('execution-budget/1'), plannerStarts: literal(2),
  ...Object.fromEntries(['writerAttempts', 'writerRounds', 'totalWriterAttempts', 'totalWriterRounds', 'readerStarts',
    'perChildTokens', 'perChildMinutes', 'totalTokens', 'totalMinutes'].map(k => [k, integer(1, Number.MAX_SAFE_INTEGER)])),
  fixerStarts: integer(0, Number.MAX_SAFE_INTEGER), concurrency: integer(1, 4) });
const envelopeSchema = object({ roles: list(choice(['author', 'fixer', 'reviewer', 'certifier']), 1, 4),
  risks: list(choice(['A', 'B']), 1, 2), tiers: list(pattern('^T[1-9]$', 2), 1, 9),
  billing: list(choice(['subscription', 'local']), 1, 2), rootDigest: sha256, scopeDigest: sha256,
  worktreeRoot: text(240), integrationBranch: pattern('^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$', 128) });
const limitsSchema = object({ minChildren: literal(2), maxChildren: literal(8), depth: literal(1),
  maxRunning: integer(1, 4), childTaskBytes: literal(65536), sourceBytes: literal(100000),
  perChildMinutes: literal(240), perChildTokens: literal(32000) });
const packetSchema = object({ schema: literal('planner-packet/1'), parentId: id, base: sha1, taskHash: sha256,
  taskText: text(65536), scope: list(path, 1, 256), forbidden: list(path, 0, 256), requirements: list(requirement, 1, 64),
  sources: list(object({ path, blob: sha1 }), 1, 256), factsDigest: sha256, policyDigest: sha256,
  budget: budgetSchema, limits: limitsSchema, envelope: envelopeSchema, outputSchema: literal(proposalSchema) });
const repairSchema = object({ schema: literal('planner-repair/1'), parentId: id, base: sha1, taskHash: sha256,
  factsDigest: sha256, policyDigest: sha256, packetDigest: sha256, rejectedDigest: sha256,
  remainingBudget: object({ ...budgetSchema.properties, plannerStarts: literal(1),
    totalTokens: integer(1, Number.MAX_SAFE_INTEGER), totalMinutes: integer(1, Number.MAX_SAFE_INTEGER) }),
  refusals: list(object({ code: text(40), where: text(300), detail: text(1000) }), 1, 4096) });

const assignmentSchema = object({ status: literal('ready'), taskClass: text(128), model: text(128),
  client: text(64), effort: text(64), proofDigest: sha256, policyDigest: sha256, reasons: list(text(), 0, 64) });
const previewSchema = object({ schema: literal('decompose-preview/1'), parentId: id,
  proposalHash: sha256, taskHash: sha256, base: sha1, factsDigest: sha256, policyDigest: sha256,
  budget: budgetSchema, envelope: envelopeSchema, rows: list(object({ child: id,
    role: choice(['author', 'fixer', 'reviewer', 'certifier']), kind: text(128), risk: choice(['A', 'B']),
    tier: pattern('^T[1-9]$', 2), factors, descriptorDigest: sha256, assignment: assignmentSchema }), 6, 40), hash: sha256 });
const approvalSchema = object({ schema: literal('decompose-approval/1'), parentId: id,
  proposalHash: sha256, previewHash: sha256, taskHash: sha256, base: sha1, policyDigest: sha256,
  budget: budgetSchema, owner: pattern('^[A-Za-z0-9][A-Za-z0-9._-]{1,127}$', 128),
  ownerAct: pattern('^(?:PROTO-)?DEC-[0-9]{4}$', 14), approvedAt: pattern('^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$', 24), envelope: envelopeSchema });
const acceptedSchema = list(object({ child: id, result: sha256, acceptance: sha256, commit: sha1 }), 0, 8);
const originSchema = object({ schema: literal('decomposition/1'), recordDigest: sha256,
  contractHash: sha256, prefixLength: integer(0, 4096), prefixDigest: sha256 });
const controlSchema = object({ schema: literal('decompose-control/1'), proposalHash: sha256,
  approvalHash: sha256, approval: approvalSchema, workHash: sha256, origin: { anyOf: [literal(null), originSchema] } });
const ownerActionSchema = action => object({ schema: literal('decompose-owner-action/1'), parentId: id,
  workHash: sha256, expectedRecordHash: sha256, action: literal(action),
  payload: action === 'budget-raise' ? object({ budget: budgetSchema }) : action === 'migrate' ? object({ originDigest: sha256 })
    : action === 'close' ? object({ reason: text(), disposition: choice(['abandoned', 'external-assembly']) })
      : object({ cause: pattern('^[A-Z][A-Z0-9_]{1,63}$', 64), reason: text() }),
  owner: approvalSchema.properties.owner, ownerAct: approvalSchema.properties.ownerAct, at: approvalSchema.properties.approvedAt });
const stamp = { revision: integer(1, 9999), contract: sha256 };
const childFactsSchema = object({ schema: literal('decompose-child-facts/1'), parentId: id, child: id,
  role: choice(['author', 'fixer', 'reviewer', 'certifier']), taskHash: sha256, base: sha1, head: sha1,
  rootDigest: sha256, scopeDigest: sha256, policyDigest: sha256, paths: list(path, 1, 256),
  forbidden: list(path, 0, 512), factors, estimate: object({ tokens: integer(1, 32000), minutes: integer(1, 240) }),
  kind: text(128), risk: choice(['A', 'B']), tier: pattern('^T[1-9]$', 2), expiresAt: integer(1, Number.MAX_SAFE_INTEGER) });
const uuid = pattern('^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', 36);
const assignmentArtifactSchema = object({ schema: literal('decompose-assignment/1'),
  row: previewSchema.properties.rows.items, descriptor: childFactsSchema, family: pattern('^[a-z][a-z0-9-]{1,31}$', 32), previewHash: sha256 });
const observationSchema = object({ schema: literal('decompose-observation/1'), launchId: uuid, child: id,
  assignmentId: sha256, rootDigest: sha256, workHash: sha256, status: choice(['running', 'terminal', 'lost', 'unknown']),
  childExitCode: { anyOf: [literal(null), integer(-2147483648, 2147483647)] } });
const lifecycleEvents = {
  'plan-approved': object({ type: literal('plan-approved'), ...stamp, approvalHash: sha256 }),
  'budget-raised': object({ type: literal('budget-raised'), ...stamp, previousBudgetHash: sha256, budget: budgetSchema, approvalHash: sha256 }),
  close: object({ type: literal('close'), ...stamp, reason: text(), disposition: choice(['abandoned', 'external-assembly']), accepted: acceptedSchema, approvalHash: sha256 }),
  migrate: object({ type: literal('migrate'), ...stamp, originDigest: sha256, originContract: sha256,
    prefixLength: integer(0, 4096), prefixDigest: sha256, accepted: acceptedSchema, approvalHash: sha256 }),
  'recovery-approved': object({ type: literal('recovery-approved'), ...stamp, cause: text(64), approvalHash: sha256 }),
  'dispatch-intent': object({ type: literal('dispatch-intent'), ...stamp, child: id, role: choice(['author', 'fixer']),
    launchId: uuid, ordinal: integer(1, Number.MAX_SAFE_INTEGER), assignmentId: sha256, descriptorDigest: sha256, approvalHash: sha256 }),
  'dispatch-observed': object({ type: literal('dispatch-observed'), ...stamp, child: id, launchId: uuid,
    status: observationSchema.properties.status, receiptDigest: sha256 }),
  'controller-advice': object({ type: literal('controller-advice'), ...stamp, child: id, cause: pattern('^[A-Z][A-Z0-9_-]{1,63}$', 64) }),
};

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
}
module.exports = freeze({ proposalSchema, packetSchema, budgetSchema, envelopeSchema, limitsSchema, repairSchema,
  previewSchema, approvalSchema, controlSchema, originSchema, lifecycleEvents, childFactsSchema, assignmentArtifactSchema, observationSchema,
  ownerActions: Object.fromEntries(['budget-raise', 'close', 'migrate', 'recover'].map(a => [a, ownerActionSchema(a)])) });
