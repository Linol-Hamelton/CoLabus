'use strict';
// Closed version-2 records of the assignment of every role and every complexity: the owner's mode declaration,
// the execution policy, the launch decision and the feedback event. Version 1 records stay readable through their
// own validators; a version 1 mode carries no delegation and never opens the version 2 path.
// Every refusal is one of the closed AA codes; a record fault is AA-SCHEMA, never a guess or a default.
const hostMode = require('./host-mode.cjs');
const assignState = require('./assign-state.cjs');
const feedback = require('./feedback.cjs');
const { parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');

const CODES = Object.freeze(['AA-SCHEMA', 'AA-AUTHORITY', 'AA-MODE', 'AA-ROUTE-PARTIAL', 'AA-INPUT', 'AA-FACTS', 'AA-LINEAGE',
  'AA-INDEPENDENCE', 'AA-COVERAGE', 'AA-BILLING', 'AA-PROOF', 'AA-NONE', 'AA-CONTROL', 'AA-SEAT', 'AA-QUOTA', 'AA-INTENT', 'AA-CHILD']);
class Refusal extends Error {
  constructor(code, diagnostic) {
    super(code);
    if (!CODES.includes(code)) throw new Error('refusal-code-unknown');
    this.code = code; this.diagnostic = diagnostic || code.toLowerCase();
  }
}
const refuse = (code, diagnostic) => { throw new Refusal(code, diagnostic); };

// The nine normalised roles. The words of a launch request map onto them; the execution role of a launcher is
// derived from them and never carries authority of its own.
const ROLES = Object.freeze(['implementer', 'fixer', 'reviewer', 'certifier', 'critic', 'researcher', 'drafter', 'synthesiser', 'architect']);
const READING = Object.freeze(['reviewer', 'critic', 'certifier']);
const EXECUTION = Object.freeze({ implementer: 'author', researcher: 'author', drafter: 'author', synthesiser: 'author', fixer: 'fixer',
  reviewer: 'pre-reviewer', critic: 'pre-reviewer', certifier: 'certifier', architect: 'operator' });
// author = implementer; planner = architect; reader = reviewer, or certifier when the acceptance contract certifies.
function roleOf(word, contract = {}) {
  if (ROLES.includes(word)) return word;
  if (word === 'author') return 'implementer';
  if (word === 'planner') return 'architect';
  if (word === 'reader') return contract.certifying === true ? 'certifier' : contract.certifying === false ? 'reviewer' : refuse('AA-FACTS', 'role-unknown');
  return refuse('AA-FACTS', 'role-unknown');
}

// The closed list of unknowns an automatic assignment may carry; every other unknown is a refusal.
const ALLOWED_UNKNOWN = Object.freeze(['scope-from-task-declaration', 'history-unknown', 'tokens-unknown', 'task-duration-unknown',
  'price-unknown', 'mode-expiring']);
// Subscription and local routes only: a pay-per-use, free-cloud or unknown billing never starts automatically.
const ALLOWED_BILLING = Object.freeze(['local', 'subscription', 'subscription-pool', 'token-plan']);

const MAX_BYTES = 1024 * 1024;
const CLASS = /^(implementer|fixer|reviewer|certifier|critic|researcher|drafter|synthesiser|architect):[AB]:T[1-9]$/;
const WHO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/;
const ACT = /^(PROTO-DEC|DEC)-[0-9]{4}$/;
const SHA = /^[a-f0-9]{64}$/;
const GIT = /^[a-f0-9]{40}$/;
const DAY = 86400000;
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const closed = (v, keys) => plain(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const stamp = s => typeof s === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(s)
  && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const int = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const unique = a => Array.isArray(a) && new Set(a).size === a.length;
const shape = (ok, what) => { if (!ok) refuse('AA-SCHEMA', `${what}-invalid`); };

// One strict reader for every version-2 document: bounded bytes, no BOM, no repeated key.
function parse(text) {
  const bytes = Buffer.isBuffer(text) ? text : typeof text === 'string' ? Buffer.from(text, 'utf8') : null;
  shape(bytes && bytes.length <= MAX_BYTES && !(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), 'json');
  try { return parseJsonUnique(bytes.toString('utf8')); } catch { return refuse('AA-SCHEMA', 'json-invalid'); }
}

// assignment-mode/2: one delegation of every role, bound to an approved owner act, a stage, the package head and
// the hash of the gate report. The declaration lives at most seven days; an expired one is a closed mode.
const MODE_KEYS = ['schema', 'mode', 'declaredBy', 'declaredAt', 'expiresAt', 'assignClasses', 'ownerAct', 'stage', 'packageHead', 'gateReportSha256'];
function validateMode2(v) {
  shape(closed(v, MODE_KEYS) && v.schema === 'assignment-mode/2' && ['off', 'advise', 'assign'].includes(v.mode)
    && typeof v.declaredBy === 'string' && WHO.test(v.declaredBy) && stamp(v.declaredAt) && stamp(v.expiresAt)
    && Date.parse(v.expiresAt) > Date.parse(v.declaredAt) && Date.parse(v.expiresAt) - Date.parse(v.declaredAt) <= 7 * DAY
    && Array.isArray(v.assignClasses) && v.assignClasses.length <= 162 && unique(v.assignClasses)
    && v.assignClasses.every(c => typeof c === 'string' && CLASS.test(c))
    && typeof v.ownerAct === 'string' && ACT.test(v.ownerAct) && int(v.stage, 0, 3)
    && typeof v.packageHead === 'string' && GIT.test(v.packageHead) && typeof v.gateReportSha256 === 'string' && SHA.test(v.gateReportSha256), 'mode');
  return v;
}
// Either version is readable. Version 1 keeps its own narrow validator and is marked as carrying no delegation.
function readMode(value, now) {
  if (plain(value) && value.schema === 'assignment-mode/1') {
    try { return { ...hostMode.validate(value, now), version: 1 }; } catch { return refuse('AA-SCHEMA', 'mode-invalid'); }
  }
  return { ...validateMode2(value), version: 2 };
}

// assign-execution-policy/2: the version 1 keys with their thresholds unchanged, plus the unknown policy and the
// rollout of the activation window.
const POLICY_KEYS = ['schema', 'comment', 'lock', 'seat', 'killcheck', 'hold', 'expiry', 'unknownPolicy', 'rollout'];
const STAGE_KEYS = ['roles', 'risks', 'maxTier'];
function validatePolicy2(p) {
  shape(closed(p, POLICY_KEYS) && p.schema === 'assign-execution-policy/2', 'policy');
  try {
    const { unknownPolicy, rollout, ...kept } = p;
    assignState.validatePolicy({ ...kept, schema: 'assign-execution-policy/1' });
  } catch { refuse('AA-SCHEMA', 'policy-invalid'); }
  const u = p.unknownPolicy, r = p.rollout;
  shape(closed(u, ['version', 'tokenUpper', 'minutesUpper', 'historyUnknownTier', 'allowed']) && u.version === 1
    && closed(u.tokenUpper, ['input', 'output']) && int(u.tokenUpper.input, 1, 2000000) && int(u.tokenUpper.output, 1, 2000000)
    && int(u.minutesUpper, 1, 10080) && u.historyUnknownTier === 9
    && unique(u.allowed) && u.allowed.every(x => ALLOWED_UNKNOWN.includes(x)), 'unknown-policy');
  shape(closed(r, ['version', 'maxHours', 'stageHours', 'stageCounts', 'threshold', 'minSuccessRate', 'stages']) && r.version === 1
    && int(r.maxHours, 1, 720) && Array.isArray(r.stageCounts) && r.stageCounts.length === 4 && r.stageCounts[0] === 0
    && Array.isArray(r.stageHours) && r.stageHours.length === 4 && r.stageHours[0] === 0
    && r.stageHours.every((n, i) => int(n, 0, r.maxHours) && (i === 0 || n > r.stageHours[i - 1]))
    && r.stageCounts.every((n, i) => int(n, 0, 10000) && (i === 0 || n > r.stageCounts[i - 1]))
    && r.threshold === r.stageCounts[3] && r.minSuccessRate === 1
    && Array.isArray(r.stages) && r.stages.length === 4 && r.stages.every(s => closed(s, STAGE_KEYS)
      && unique(s.roles) && s.roles.every(x => ROLES.includes(x)) && unique(s.risks) && s.risks.every(x => ['A', 'B'].includes(x))
      && int(s.maxTier, 0, 9))
    && r.stages[0].roles.length === 0 && r.stages[0].maxTier === 0, 'rollout');
  return p;
}
function readPolicy(value) {
  if (plain(value) && value.schema === 'assign-execution-policy/1') {
    try { return { ...assignState.validatePolicy(value), version: 1 }; } catch { return refuse('AA-SCHEMA', 'policy-invalid'); }
  }
  return { ...validatePolicy2(value), version: 2 };
}
// A class is open at a stage only inside the stage's roles, risks and tier ceiling, and inside the declared list.
function stageAllows(policy, mode, cls) {
  const [role, risk, tier] = cls.split(':'), s = policy.rollout.stages[mode.stage];
  return s.roles.includes(role) && s.risks.includes(risk) && Number(tier.slice(1)) <= s.maxTier && mode.assignClasses.includes(cls);
}

// launch-assign/2: the whole automatic decision of one launch. No raw lock token, only its hash.
const LAUNCH_KEYS = ['schema', 'assignmentId', 'taskClass', 'mode', 'modeSha256', 'stateSha256', 'policySha256', 'decidedAt', 'route',
  'injected', 'source', 'chosenRank', 'skippedRanks', 'routeRecheck', 'caps', 'quota', 'intent', 'lock', 'outcome', 'taskHash',
  'descriptorSha256', 'lineageSha256', 'packageHead', 'stage', 'diagnostics'];
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const VERDICTS = ['PASS', 'RECOMMENDATION', 'FAIL', 'BLOCKED', 'NONE'];
const routeOk = r => closed(r, ['client', 'model', 'effort']) && TOKEN.test(r.client) && TOKEN.test(r.model) && EFFORTS.includes(r.effort);
const count = n => int(n, 0, Number.MAX_SAFE_INTEGER);
function validateLaunch2(v) {
  const o = v?.outcome;
  shape(closed(v, LAUNCH_KEYS) && v.schema === 'launch-assign/2' && TOKEN.test(v.assignmentId) && CLASS.test(v.taskClass)
    && v.mode === 'assign' && v.source === 'assign' && [v.modeSha256, v.stateSha256, v.policySha256, v.taskHash, v.descriptorSha256,
      v.lineageSha256].every(s => typeof s === 'string' && SHA.test(s)) && stamp(v.decidedAt) && routeOk(v.route)
    && unique(v.injected) && v.injected.length <= 3 && v.injected.every(k => ['client', 'model', 'effort'].includes(k))
    && int(v.chosenRank, 1, 3) && Array.isArray(v.skippedRanks) && v.skippedRanks.length === v.chosenRank - 1
    && v.skippedRanks.every((s, i) => closed(s, ['rank', 'route', 'reason']) && s.rank === i + 1 && routeOk(s.route) && TOKEN.test(s.reason))
    && closed(v.routeRecheck, ['recordSha256', 'at', 'servedModelProof']) && SHA.test(v.routeRecheck.recordSha256) && stamp(v.routeRecheck.at)
    && v.routeRecheck.servedModelProof === true
    && closed(v.caps, ['client', 'clientCap', 'running', 'total']) && TOKEN.test(v.caps.client) && count(v.caps.running)
    && [v.caps.clientCap, v.caps.total].every(n => n === null || count(n))
    && closed(v.quota, ['status']) && v.quota.status === 'allow'
    && closed(v.intent, ['eventId', 'writtenAt']) && TOKEN.test(v.intent.eventId) && stamp(v.intent.writtenAt)
    && closed(v.lock, ['heldMs', 'tokenSha256']) && count(v.lock.heldMs) && SHA.test(v.lock.tokenSha256)
    && closed(o, ['status', 'failureClass', 'wallSeconds', 'verdicts', 'closedAt']) && ['running', 'done', 'failed', 'not-started'].includes(o.status)
    && (o.failureClass === null || typeof o.failureClass === 'string' && /^[A-Z_]{2,40}$/.test(o.failureClass))
    && (o.wallSeconds === null || typeof o.wallSeconds === 'number' && Number.isFinite(o.wallSeconds) && o.wallSeconds >= 0)
    && Array.isArray(o.verdicts) && o.verdicts.length <= 10 && o.verdicts.every(x => VERDICTS.includes(x)) && (o.closedAt === null || stamp(o.closedAt))
    && typeof v.packageHead === 'string' && GIT.test(v.packageHead) && int(v.stage, 0, 3)
    && unique(v.diagnostics) && v.diagnostics.every(x => ALLOWED_UNKNOWN.includes(x)), 'launch-assign');
  return v;
}

// assign-feedback/2: the version 1 event with the role taken from the nine normalised roles; every other field,
// type and limit is the version 1 rule. A version 1 row is read as it is and never migrated in place.
function validateFeedback2(e) {
  shape(plain(e) && e.schema === 'assign-feedback/2' && ROLES.includes(e.role), 'feedback');
  try { feedback.validate({ ...e, schema: 'assign-feedback/1', role: EXECUTION[e.role] }); } catch { refuse('AA-SCHEMA', 'feedback-invalid'); }
  return e;
}
function readFeedback(e) {
  if (plain(e) && e.schema === 'assign-feedback/1') {
    try { return { ...feedback.validate(e), version: 1 }; } catch { return refuse('AA-SCHEMA', 'feedback-invalid'); }
  }
  return { ...validateFeedback2(e), version: 2 };
}

// An owner act is the id of an accepted block with a human approval line. A reference that is not such a block
// never opens the mode.
function approvedActs(decisionsText) {
  const acts = new Set();
  const blocks = String(decisionsText).split(/^### /m).slice(1);
  for (const block of blocks) {
    const id = /^((?:PROTO-DEC|DEC)-[0-9]{4})\s*$/m.exec(block.split('\n')[0]);
    if (id && /^Status: Accepted\s*$/m.test(block) && /^Approved by: \S/m.test(block)) acts.add(id[1]);
  }
  return acts;
}

module.exports = { CODES, Refusal, refuse, ROLES, READING, EXECUTION, roleOf, ALLOWED_UNKNOWN, ALLOWED_BILLING, MAX_BYTES, CLASS,
  parse, validateMode2, readMode, validatePolicy2, readPolicy, stageAllows, validateLaunch2, validateFeedback2, readFeedback, approvedActs };
