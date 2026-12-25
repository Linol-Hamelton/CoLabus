'use strict';
// launch-record-validate.cjs - checks and merges launch records (PROTO-DEC-0145).
// Spec: launches/LAUNCH-RECORD-EXT.md. Class B tool: outside .ai/, writes nothing under .ai/
// and never touches docs/ops/model-ladder.json (PROTO-DEC-0143 item 3). Reads files only, except `merge --apply`.
//   node launch-record-validate.cjs check <file-or-dir> [--journal <LAUNCHES.jsonl>]
//   node launch-record-validate.cjs merge <buffer-dir> --journal <LAUNCHES.jsonl> [--apply]
// Exit: 0 valid / merged; 1 invalid records or a refused merge; 2 unusable input.
// A line is one of: a full record (has startedAt, no event), event "started" (has startedAt), event "finished" or "review"
// (no startedAt). launchId repeats across events. The journal is append-only: a merge never rewrites an existing line.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { writeFileAtomic } = require('./lib/atomic.cjs');
const { secretIn } = require('../lib/secrets.cjs');
const { launchNameProblem } = require('../lib/launch-name.cjs');

const SCHEMA = 'launch-record/1';
const EVENTS = new Set(['started', 'finished', 'review']);
const OUTCOMES = new Set(['PASS', 'RECOMMENDATION', 'FAIL', 'BLOCKED', 'NONE']);
// LAUNCH-RELIABILITY: TRANSPORT_EXHAUSTED: the bounded transport retry of seat-failover ran out; WAKEUP_TOOL: the client called its wakeup or pause
// tool and its run ended there; IDLE: no output and no worktree change past the idle limit of launch-wrapper (a waiting permission prompt looks the same).
// APPROVAL_STALL: a failed launch whose output ends on a permission prompt (AUTO-APPROVE, docs/ops/approval-stall.cjs).
// SERVED_FAMILY_MISMATCH: the same, and the maker families of the requested and the proven model are both known and differ (PROBE-SERVED-MODEL; the free Nemotron route that answered as DeepSeek, 2026-10-28).
// PARTIAL: the certifier report keeps an audit item open that could block (certifier budget); it never certifies.
// PROXY_DROP: the proxied launch ended on a proxy transport drop (PROXY-HEALTH; the proxy tracker of .ai/bin/ops-tools/proxy-health.cjs).
const FAILURE_CLASSES = new Set(['STALL', 'TRANSPORT', 'QUOTA', 'AUTH', 'CONTENT', 'ORPHAN', 'INTERRUPTED', 'UNKNOWN', 'NO_VERDICT', 'TURN_LIMIT', 'APPROVAL_STALL', 'SERVED_MODEL_MISMATCH', 'SERVED_FAMILY_MISMATCH', 'TRANSPORT_EXHAUSTED', 'WAKEUP_TOOL', 'IDLE', 'PARTIAL', 'PROXY_DROP', 'seat-end-no-work', 'seat-end-partial', 'seat-end-blocked', 'seat-end-refused']);
const VARIANTS = new Set(['A', 'B', 'none', 'inline', 'pointer']);
const PAIRS = new Set(['implementer-execute', 'reviewer-accept', 'coordinator-dispatch']);
const CONFIDENCE = new Set(['exact', 'derived', 'inferred', 'unknown']);
// PROTO-DEC-0169 item 4: the served model comes from a source outside the report; see LAUNCH-RECORD-EXT.md.
const SERVED_SOURCES = new Set(['agent-result', 'client-banner', 'client-log', 'launcher-model', 'none']);
const SERVED_CONFIDENCE = new Set(['exact', 'derived', 'none']);
// Launch record extension: how the requested model reached the client, the launch's role, and the source of its cost (derived from cost.basis).
const REQUEST_VIA = new Set(['flag', 'alias-env', 'not-passed']);
const LAUNCH_ROLES = new Set(['author', 'certifier', 'pre-review', 'unknown']);
const COST_SOURCES = new Set(['api-price-table', 'subscription', 'unknown']);
const COST_SOURCE_OF_BASIS = { priced: 'api-price-table', subscription: 'subscription', unknown: 'unknown' };
const STAGES = new Set(['intake', 'frame', 'triage', 'dispatch', 'execute', 'accept', 'freeze', 'close', 'session', 'research', 'any', 'unknown']);

const isStr = v => typeof v === 'string' && v.length > 0;
const isInt = (v, min = 0) => Number.isInteger(v) && v >= min;
const isTime = v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
const isHash = v => typeof v === 'string' && /^(sha256:)?[0-9a-f]{64}$/.test(v);
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// tokens / cost objects (cost-record; docs/product/launch-records/launches/LAUNCH-RECORD-EXT.md). The plain legacy values
// (null, an integer tokens, a number cost) stay valid; an OBJECT must have the exact shape, so a typo or a zero for an unknown cannot be data.
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total', 'source', 'note'];
const COST_KEYS = ['usd', 'basis', 'priceSnapshot', 'formula', 'note', 'reason', 'model', 'clientReportedUsd', 'clientCostBasis', 'listEquivalentUsd'];
const COST_BASIS = ['priced', 'subscription', 'unknown'];
function tokensProblems(v) {
  if (!isObj(v)) return [];
  const p = Object.keys(v).filter(k => !TOKEN_KEYS.includes(k)).map(k => `unknown tokens field "${k}"`);
  for (const k of TOKEN_KEYS.slice(0, 6)) if (Object.hasOwn(v, k) && v[k] !== null && !isInt(v[k])) p.push(`tokens.${k} must be a non-negative integer or null`);
  if (!isStr(v.source)) p.push('tokens.source must name where the numbers came from');
  if (Object.hasOwn(v, 'note') && !isStr(v.note)) p.push('tokens.note must be a string');
  return p;
}
function costProblems(v) {
  if (!isObj(v)) return [];
  const p = Object.keys(v).filter(k => !COST_KEYS.includes(k)).map(k => `unknown cost field "${k}"`);
  if (!COST_BASIS.includes(v.basis)) { p.push('cost.basis must be priced | subscription | unknown'); return p; }
  if (v.usd !== null && !(typeof v.usd === 'number' && Number.isFinite(v.usd) && v.usd >= 0)) p.push('cost.usd must be null or a number >= 0');
  for (const k of ['clientReportedUsd', 'listEquivalentUsd']) if (Object.hasOwn(v, k) && !(typeof v[k] === 'number' && Number.isFinite(v[k]) && v[k] >= 0)) p.push(`cost.${k} must be a number >= 0`);
  if (v.basis === 'priced') {
    if (typeof v.usd !== 'number') p.push('a priced cost needs a number usd');
    if (!isObj(v.priceSnapshot) || !isStr(v.priceSnapshot.id) || !isStr(v.priceSnapshot.hash)) p.push('a priced cost needs priceSnapshot {id, hash}');
    if (!isStr(v.formula)) p.push('a priced cost needs its formula');
  } else {
    if (v.usd !== null) p.push(`cost basis ${v.basis} has usd null: an unknown or flat-fee cost is never written as a number (never zero)`);
    if (v.basis === 'unknown' && !isStr(v.reason)) p.push('an unknown cost says why (reason)');
  }
  return p;
}

// Secret shapes: a provider key, a bearer token, a private key block, an assignment of a secret-looking variable.
const NOTE_MAX = 240;
const NOTE_FIELDS = ['note', 'costNote', 'startedAtNote', 'endedAtNote', 'exitCodeNote', 'logNote'];
const PERSONAL_PATH = /(?:\b[A-Za-z]:)?(?:\\\\|\\|\/)(?:Users|home)(?:\\\\|\\|\/)(?!<)(?:[^\\/\s"'<>]|'+(?![',.;:!?)\]}]*(?:[\s"<>]|$)))/iu;
// A redacted profile segment is the whole segment. The note rule of an earlier release stopped at whitespace and at a quote, so its records may hold `<user>` and
// then prose (`<user> due to timeout`) or a closing quote with closing punctuation (`'<user>', see`), and a host that upgrades keeps them valid. Refused, whatever
// the name holds: text glued to `<user>`; apostrophes glued to it and then anything but closing punctuation before a space, a quote or the end (`<user>'Arcy`,
// `<user>'_Alice`, `<user>'` and a separator); a spaced tail, apostrophes included, that runs on to a separator in the same segment and ends there in a name
// character and any apostrophes (`<user> O'Brien'` and a separator); a home segment that starts with apostrophes the same way (PERSONAL_PATH). Each is the rest
// of a profile name. A name never holds a colon, so a drive path stops a tail; a separator after a space, or after a quote that follows one, is no name.
const PARTIAL_PROFILE = /(?:\\\\|\\|\/)(?:Users|home)(?:\\\\|\\|\/)<user>(?:[^\s\\/"'<>]|'+(?![',.;:!?)\]}]*(?:[\s"<>]|$))|\s+[^\\/"<>:\r\n]*[^\s\\/"'<>:]'*[\\/])/iu;
function personalPathIn(value) { return PERSONAL_PATH.test(String(value)) || PARTIAL_PROFILE.test(String(value)); }

// field -> [check, description]; each is optional unless marked in `required` below.
const BASE = {
  schema: [v => v === SCHEMA, `"${SCHEMA}"`],
  launchId: [v => isStr(v) && /^L-\d{8}T\d{6}Z-[a-z0-9-]+$/.test(v), 'L-<YYYYMMDDTHHMMSSZ>-<slug>'],
  wrapperLaunchId: [v => isStr(v) && /^[A-Za-z0-9._-]+@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v)
    && launchNameProblem(v.slice(0, v.indexOf('@'))) === null && isTime(v.slice(v.indexOf('@') + 1)), 'wrapper name joined to UTC start time'],
  event: [v => EVENTS.has(v), 'started | finished | review'],
  startedAt: [isTime, 'UTC time'],
  endedAt: [isTime, 'UTC time'],
  endedAtNote: [isStr, 'string'],
  startedAtNote: [isStr, 'string'],
  callerSession: [isStr, 'string'],
  channel: [v => v === 'catalog-layer', '"catalog-layer"'],
  task: [isStr, 'string'],
  promptPath: [isStr, 'repo path'],
  promptSha256: [isHash, 'sha256 hex'],
  tuple: [v => v && typeof v === 'object' && !Array.isArray(v) && isStr(v.client) && (v.model === null || isStr(v.model)) && (v.effort === null || isStr(v.effort))
    && Object.keys(v).every(k => ['client', 'model', 'effort'].includes(k)), '{client, model|null, effort|null}'],
  workdir: [isStr, 'string'],
  head: [v => isStr(v) && /^[0-9a-f]{7,40}$/.test(v), 'git sha'],
  treeState: [v => v === 'clean' || v === 'dirty', 'clean | dirty'],
  sandbox: [isStr, 'string'],
  calleeSession: [isStr, 'string'],
  exitCode: [v => v === null || Number.isInteger(v), 'integer | null'],
  exitCodeNote: [isStr, 'string'],
  outputs: [v => Array.isArray(v) && v.every(o => o && isStr(o.path) && (o.sha256 === undefined || isHash(o.sha256))), '[{path, sha256}]'],
  tokens: [v => v === null || isInt(v) || isObj(v), 'integer | object | null (an object is checked in detail below)'],
  cost: [v => v === null || (typeof v === 'number' && v >= 0) || isObj(v), 'number | object | null (an object is checked in detail below)'],
  costNote: [isStr, 'string'],
  logPath: [isStr, 'string'],
  logSha256: [isHash, 'sha256 hex'],
  logNote: [isStr, 'string'],
  viaDispatch: [v => typeof v === 'boolean', 'boolean'],
  backfilled: [v => typeof v === 'boolean', 'boolean'],
  verdict: [v => OUTCOMES.has(v), 'PASS | RECOMMENDATION | FAIL | BLOCKED | NONE'],
  note: [v => isStr(v) && v.length <= NOTE_MAX, `string of at most ${NOTE_MAX} characters`],
};
const closed = (v, keys) => isObj(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const FACTORS = ['protectedPaths', 'novelty', 'reversibility', 'ambiguity', 'coupling', 'independentJudgement'];
const conditionalScope = v => closed(v, ['source', 'conditional', 'reason']) && v.source === 'branch-diff'
  && v.conditional === true && v.reason === 'conditional: the scope is taken from the branch diff';
function launchRound(v, frame) {
  const count = n => n === null || Number.isSafeInteger(n) && n >= 0;
  const score = n => n === null || Number.isInteger(n) && n >= 0 && n <= 2;
  const roundPath = p => typeof p === 'string' && p.length > 0 && p.length <= 240
    && !/[\\:\u0000-\u001f\u007f\p{Cs}\p{Cf}]/u.test(p)
    && p.split('/').every(s => s && s !== '.' && s !== '..' && !/[. ]$/.test(s) && !/~\d/.test(s)
      && !require('../lib/path-safe.cjs').segmentProblem(s));
  return closed(v, ['facts', 'riskClass', 'factors', 'unknown'])
    && closed(v.facts, ['paths', 'priorRounds', 'openQuestions'])
    && (v.facts.paths === null || Array.isArray(v.facts.paths) && v.facts.paths.length > 0 && v.facts.paths.length <= 10000
      && v.facts.paths.every(roundPath) && new Set(v.facts.paths.map(p => p.toLowerCase())).size === v.facts.paths.length)
    && count(v.facts.priorRounds) && count(v.facts.openQuestions)
    && ['A', 'B'].includes(v.riskClass) && v.riskClass === frame.riskClass
    && (v.facts.paths !== null || v.riskClass === 'A')
    && frame.pathCount === (v.facts.paths || []).length
    && frame.pathsHash === crypto.createHash('sha256').update(JSON.stringify(v.facts.paths || [])).digest('hex')
    && closed(v.factors, FACTORS) && Object.values(v.factors).every(score)
    && Array.isArray(v.unknown) && v.unknown.length <= 100
    && v.unknown.every(s => typeof s === 'string' && /^[A-Za-z0-9:-]{1,160}$/.test(s))
    && FACTORS.every(k => v.factors[k] !== null || v.unknown.some(s => s.startsWith(`${k}:`)))
    // Historical unknowns used 2. Current producers use neutral 0 for every unknown factor.
    && FACTORS.every(k => frame.complexity[k] === (v.factors[k] ?? 2)
      || v.factors[k] === null && frame.complexity[k] === 0);
}
// The declared kind of a round and its check before the launch (tools/assign/round-kind.cjs): closed list, one estimate.
const ROUND_KINDS = ['evidence', 'merge-data', 'merge-docs', 'docs', 'pin-review', 'fix', 'work'];
function launchRoundKind(v) {
  return closed(v, ['declared', 'kind', 'check', 'reason', 'volume']) && [...ROUND_KINDS, 'invalid'].includes(v.declared) && ROUND_KINDS.includes(v.kind)
    && ['ok', 'mismatch', 'unchecked'].includes(v.check) && (v.reason === null || typeof v.reason === 'string' && /^[a-z-]{1,80}$/.test(v.reason))
    && (v.check === 'ok') === (v.reason === null) && (v.check === 'ok' || v.kind === 'work')
    && (v.volume === null || closed(v.volume, ['files', 'basis']) && Number.isSafeInteger(v.volume.files) && v.volume.files >= 0
      && ['worktree-status', 'merge-tree-conflicts', 'declared-paths'].includes(v.volume.basis));
}
function launchTaskFrame(v) {
  const keys = ['schema', 'role', 'domain', 'riskClass', 'riskKnown', 'tier', 'complexity', 'unknown', 'policyHash', 'taskHash', 'base', 'head', 'pathsHash', 'pathCount', 'riskRules'];
  return closed(v, [...keys, ...['round', 'scope', 'authorFamilies', 'roundKind'].filter(k => Object.hasOwn(v || {}, k))])
    && (!Object.hasOwn(v, 'roundKind') || launchRoundKind(v.roundKind))
    && (!Object.hasOwn(v, 'authorFamilies') || Array.isArray(v.authorFamilies) && v.authorFamilies.length > 0 && v.authorFamilies.length <= 32
      && new Set(v.authorFamilies).size === v.authorFamilies.length
      && v.authorFamilies.every(f => require('../lib/model-identity.cjs').declaredFamily(f) === f))
    && (!Object.hasOwn(v, 'scope') || conditionalScope(v.scope) && v.pathCount > 0)
    && v.schema === 'launch-task-frame/1' && /^[a-z-]{1,41}$/.test(v.role)
    && (v.domain === null || /^D-[A-Z]{2,12}$/.test(v.domain)) && ['A', 'B'].includes(v.riskClass) && typeof v.riskKnown === 'boolean'
    && /^T[1-9]$/.test(v.tier) && closed(v.complexity, FACTORS)
    && Object.values(v.complexity).every(n => n === null || Number.isInteger(n) && n >= 0 && n <= 2)
    && [v.unknown, v.riskRules].every(a => Array.isArray(a) && a.length <= 100 && a.every(s => typeof s === 'string' && /^[A-Za-z0-9-]{1,80}$/.test(s)))
    && [v.policyHash, v.pathsHash].every(s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s))
    && (v.taskHash === null || typeof v.taskHash === 'string' && /^[a-f0-9]{64}$/.test(v.taskHash))
    && [v.base, v.head].every(s => s === null || typeof s === 'string' && /^[a-f0-9]{40}$/.test(s)) && isInt(v.pathCount)
    && (!Object.hasOwn(v, 'round') || launchRound(v.round, v));
}
const ADMISSION_ROWS = 4096;
const ADMISSION_BYTES = 768 * 1024;
const ADMISSION_CHECKS = ['quota', 'seat', 'proof', 'lineage', 'identity', 'tier', 'price'];
const safeId = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/.test(v) && !secretIn(v) && !/^[a-z]:\//i.test(v) && !/(?:^|\/)(?:home|users|\.\.)\//i.test(v);
const reasonCode = v => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,119}$/.test(v) && !secretIn(v);
const reasonOf = v => reasonCode(v) ? v : 'reason-unavailable';
const launchKey = v => {
  if (typeof v !== 'string' || secretIn(v)) return false;
  if (/^L-\d{8}T\d{6}Z-[a-z0-9-]{1,60}$/.test(v)) return true;
  const [name, at, extra] = v.split('@');
  return extra === undefined && launchNameProblem(name) === null && isTime(at) && new Date(at).toISOString() === at;
};
const tupleFields = ['client', 'provider', 'model', 'effort'];
const tupleOf = r => {
  const tuple = Object.fromEntries(tupleFields.map(k => [k, safeId(r?.[k]) && r[k].toLowerCase() !== 'unknown' ? r[k] : null]));
  if (tuple.effort === null && r?.effort === null && r.admissionFacts?.noEffort === true) tuple.effort = 'none';
  return tuple;
};
const validTuple = t => closed(t, tupleFields) && tupleFields.every(k => t[k] === null || safeId(t[k]) && t[k].toLowerCase() !== 'unknown');
const tupleKey = t => JSON.stringify(tupleFields.map(k => t[k]));
const exactTuple = t => validTuple(t) && tupleFields.every(k => t[k] !== null);
function overrideOf(choice, advice) {
  if (!choice || !advice) return null;
  if (tupleFields.some(k => choice[k] !== null && advice[k] !== null && choice[k] !== advice[k])) return true;
  return exactTuple(choice) && exactTuple(advice) ? false : null;
}
const check = (status, reason = null) => ({ status, reason });
const validCheck = v => closed(v, ['status', 'reason']) && (v.status === 'pass' ? v.reason === null :
  ['refuse', 'unknown', 'not-applicable'].includes(v.status) && reasonCode(v.reason));
function validAdmission(v) {
  if (!closed(v, ['schema', 'launchId', 'mode', 'reason', 'complete', 'candidates', 'ranked', 'recommended', 'choice', 'override', 'propensity', 'duration', 'recheck'])
      || v.schema !== 'launch-admission/1' || !launchKey(v.launchId) || !['off', 'advise', 'assign'].includes(v.mode)
      || !reasonCode(v.reason) || typeof v.complete !== 'boolean' || !Array.isArray(v.candidates) || v.candidates.length > ADMISSION_ROWS ||
      !Array.isArray(v.ranked) || v.ranked.length > v.candidates.length) return false;
  const candidateKeys = new Set();
  for (const c of v.candidates) {
    if (!closed(c, ['tuple', 'checks', 'initial', 'reasons', 'admission']) || !validTuple(c.tuple) || !c.tuple.client || !c.tuple.model
        || !closed(c.checks, ADMISSION_CHECKS) || !Object.values(c.checks).every(validCheck)
        || c.initial !== null && (!closed(c.initial, ADMISSION_CHECKS) || !Object.values(c.initial).every(validCheck))
        || !Array.isArray(c.reasons) || c.reasons.length > 64 || !c.reasons.every(reasonCode)
        || !['pass', 'refuse', 'unknown'].includes(c.admission)) return false;
    const key = tupleKey(c.tuple);
    if (candidateKeys.has(key)) return false;
    candidateKeys.add(key);
    const statuses = Object.values(c.checks).map(x => x.status);
    if (c.admission === 'pass' && (!exactTuple(c.tuple) || statuses.some(s => s === 'unknown' || s === 'refuse')) ||
        c.admission !== 'refuse' && statuses.includes('refuse') || c.admission === 'refuse' && !statuses.includes('refuse') && !c.reasons.length) return false;
  }
  const rankedKeys = new Set();
  for (const tuple of v.ranked) {
    if (!validTuple(tuple)) return false;
    const key = tupleKey(tuple);
    if (!candidateKeys.has(key) || rankedKeys.has(key)) return false;
    rankedKeys.add(key);
  }
  const r = v.recommended, c = v.choice, d = v.duration;
  if (r !== null && (!closed(r, ['tuple', 'launcher', 'applicable']) || !validTuple(r.tuple)
      || ![null, 'launch-wrapper', 'cert-launch', 'fix-launch'].includes(r.launcher) || ![null, true, false].includes(r.applicable))) return false;
  if (r?.applicable === true && (!r.launcher || !v.candidates.some(x => tupleKey(x.tuple) === tupleKey(r.tuple) && x.admission === 'pass'))) return false;
  if (c !== null && (!closed(c, ['chooser', 'tuple']) || !validTuple(c.tuple) || !c.tuple.client || !c.tuple.model ||
      !['operator', 'kernel'].includes(c.chooser))) return false;
  if (v.override !== overrideOf(c?.tuple, r?.tuple)) return false;
  if (v.propensity !== (c?.chooser === 'kernel' && exactTuple(c.tuple) ? 1 : null)) return false;
  const recheck = v.recheck;
  if (recheck !== null && (!closed(recheck, ['status', 'reason', 'skipped'])
      || (recheck.status === 'passed' ? recheck.reason !== null || c?.chooser !== 'kernel'
        : recheck.status !== 'refused' || !reasonCode(recheck.reason))
      || !Array.isArray(recheck.skipped) || recheck.skipped.length > 3 || !recheck.skipped.every((s, i) =>
        closed(s, ['rank', 'tuple', 'reason']) && s.rank === i + 1 && (s.tuple === null || validTuple(s.tuple)) && reasonCode(s.reason)))) return false;
  if (!validAdmissionDuration(d)) return false;
  return Buffer.byteLength(JSON.stringify(v)) <= ADMISSION_BYTES;
}

function launchSelectionShadow(v) {
  const base = ['schema', 'mode', 'launchAuthority', 'choice', 'source', 'reason', 'status'];
  if (v?.schema === 'launch-selection-shadow/2') base.push('bank');
  if (Object.hasOwn(v || {}, 'taskDuration')) base.push('taskDuration');
  if (Object.hasOwn(v || {}, 'admission')) base.push('admission');
  return closed(v, Object.hasOwn(v || {}, 'advice') ? [...base, 'advice'] : base)
    && ['launch-selection-shadow/1', 'launch-selection-shadow/2'].includes(v.schema) && v.mode === 'shadow' && v.launchAuthority === false
    && (v.schema !== 'launch-selection-shadow/2' || v.bank === null && v.choice === null && /^bank-/.test(v.reason) || assignmentBankReceipt(v.bank))
    && (v.choice === null || closed(v.choice, ['client', 'model', 'effort']) && isStr(v.choice.client) && isStr(v.choice.model) && (v.choice.effort === null || isStr(v.choice.effort)))
    && [v.source, v.reason].every(s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(s))
    && ['recommended', 'no-recommendation', 'error'].includes(v.status)
    && (!Object.hasOwn(v, 'advice') || launchAdvice(v.advice))
    && (!Object.hasOwn(v, 'admission') || validAdmission(v.admission))
    && (!Object.hasOwn(v, 'taskDuration') || v.schema === 'launch-selection-shadow/2' && launchTaskDuration(v.taskDuration));
}
function validDurationSource(source) {
  return ['declared-by-task', 'task-declaration', 'stream-usage-upper-bound', 'stream-duration-p90', 'stream-records', 'decompose-plan'].includes(source);
}
function validAdmissionDuration(d) {
  if (!closed(d, ['status', 'minutes', 'provenance', 'taskHash'])) return false;
  if (d.status === 'known') {
    return Number.isFinite(d.minutes) && d.minutes >= 0 && d.minutes <= 10080 && validDurationSource(d.provenance)
      && (d.provenance !== 'decompose-plan' || d.minutes >= 1 && d.minutes <= 240)
      && typeof d.taskHash === 'string' && /^[a-f0-9]{64}$/.test(d.taskHash);
  }
  return ['missing', 'unknown'].includes(d.status) && d.minutes === null && d.provenance === null && d.taskHash === null;
}
function launchTaskDuration(v) {
  const child = v?.source === 'decompose-plan';
  return closed(v, child ? ['minutes', 'source', 'descriptorDigest'] : ['minutes', 'source'])
    && Number.isFinite(v.minutes) && v.minutes >= 0 && v.minutes <= 10080
    && validDurationSource(v.source)
    && (!child || v.minutes >= 1 && v.minutes <= 240 && /^[a-f0-9]{64}$/.test(v.descriptorDigest));
}
function assignmentBankReceipt(v) {
  return closed(v, ['schema', 'id', 'sha256', 'bytes', 'generatedAt', 'ageDays', 'state', 'origin'])
    && v.schema === 'assignment-bank-receipt/1' && typeof v.id === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[1-9][0-9]*$/.test(v.id)
    && typeof v.sha256 === 'string' && /^[a-f0-9]{64}$/.test(v.sha256) && Number.isInteger(v.bytes) && v.bytes > 0 && v.bytes <= 4194304
    && typeof v.generatedAt === 'string' && Number.isFinite(Date.parse(v.generatedAt)) && new Date(v.generatedAt).toISOString() === v.generatedAt
    && Number.isInteger(v.ageDays) && v.ageDays >= -36500 && v.ageDays <= 36500
    && ['fresh', 'stale'].includes(v.state) && ['default', 'host'].includes(v.origin);
}
// The model top of an advice: canonical model ids with their score, benchmark rows, list price index and the live
// routes named as information; closed and bounded like the route rows.
const modelId = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/.test(s);
const unitOrNull = n => n === null || typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
function adviceBand(v) {
  const token = s => typeof s === 'string' && /^[a-z-]{1,80}$/.test(s);
  return closed(v, ['target', 'selected', ...['median', 'maximum', 'lower', 'upper'].filter(k => Object.hasOwn(v || {}, k))])
    && token(v.target) && (v.selected === null || token(v.selected))
    && ['median', 'maximum', 'lower', 'upper'].every(k => !Object.hasOwn(v, k) || v[k] !== null && unitOrNull(v[k]));
}
function adviceModels(v) {
  const token = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(s);
  const routeState = s => ['launchable-route', 'route-row-without-launch-proof', 'no-route'].includes(s);
  const route = s => typeof s === 'string' && /^[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/.test(s);
  const recommendation = r => r === null || closed(r, ['model', 'rank', 'routeState', 'routes', ...['proofRecord', 'provedRoute'].filter(k => Object.hasOwn(r || {}, k))]) && modelId(r.model)
    && (!Object.hasOwn(r, 'proofRecord') || isStr(r.proofRecord))
    && (!Object.hasOwn(r, 'provedRoute') || closed(r.provedRoute, ['client', 'model']) && isStr(r.provedRoute.client) && modelId(r.provedRoute.model))
    && Number.isInteger(r.rank) && r.rank > 0 && routeState(r.routeState) && r.routeState !== 'no-route'
    && Array.isArray(r.routes) && r.routes.length > 0 && r.routes.length <= 8 && r.routes.every(route);
  return closed(v, ['schema', 'dimension', 'reason', 'tieMargin', 'ranked', ...['launchRecommendation', 'scope', 'band', 'conditions'].filter(k => Object.hasOwn(v || {}, k))]) && v.schema === 'model-advice/1'
    && (!Object.hasOwn(v, 'band') || adviceBand(v.band))
    && (!Object.hasOwn(v, 'conditions') || Array.isArray(v.conditions) && v.conditions.length <= 10 && v.conditions.every(token))
    && (!Object.hasOwn(v, 'scope') || conditionalScope(v.scope))
    && (!Object.hasOwn(v, 'launchRecommendation') || recommendation(v.launchRecommendation))
    && (v.dimension === null || token(v.dimension)) && token(v.reason) && (v.tieMargin === null || unitOrNull(v.tieMargin))
    && Array.isArray(v.ranked) && v.ranked.length <= 5 && v.ranked.every((r, i) => closed(r, ['rank', 'model', 'family', 'score', 'effort', 'benchmarks', 'by', 'priceIndex', 'conditional', 'routeNow', 'routes', ...['routeState', 'outcomeOnly', 'outcomeN'].filter(k => Object.hasOwn(r || {}, k))])
      && (Object.hasOwn(r, 'outcomeOnly') || Object.hasOwn(r, 'outcomeN')
        ? r.outcomeOnly === true && Number.isSafeInteger(r.outcomeN) && r.outcomeN >= 10 && r.by === 'D-OUTCOME' && Array.isArray(r.benchmarks) && r.benchmarks.length === 0
        : r.by !== 'D-OUTCOME')
      && r.rank === i + 1 && modelId(r.model) && token(r.family) && unitOrNull(r.score) && (r.effort === null || token(r.effort))
      && Array.isArray(r.benchmarks) && r.benchmarks.length <= 20 && r.benchmarks.every(modelId) && (r.by === null || token(r.by))
      && (r.priceIndex === null || typeof r.priceIndex === 'number' && Number.isFinite(r.priceIndex) && r.priceIndex >= 0)
      && typeof r.conditional === 'boolean' && ['live', 'no-route-now'].includes(r.routeNow)
      && (!Object.hasOwn(r, 'routeState') || routeState(r.routeState))
      && Array.isArray(r.routes) && r.routes.length <= 8 && r.routes.every(route));
}
function adviceAssignment(v) {
  const token = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(s);
  return closed(v, ['schema', 'assigned', 'alternatives', 'confirmed', 'actualModel', 'route', 'deviation', 'status', 'reason']) && v.schema === 'launch-model-assign/1'
    && [v.assigned, v.confirmed, v.actualModel].every(s => s === null || modelId(s))
    && Array.isArray(v.alternatives) && v.alternatives.length <= 4 && v.alternatives.every(modelId)
    && (v.route === null || closed(v.route, ['client', 'model']) && isStr(v.route.client) && isStr(v.route.model))
    && (v.deviation === null || token(v.deviation)) && ['confirmed', 'deviation', 'refused'].includes(v.status) && token(v.reason)
    && (v.status === 'deviation') === (v.deviation !== null);
}
// The one list of up to five executors of a launch (tools/assign/choice-list.cjs) as the record keeps it.
function adviceChoices(v) {
  const token = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(s);
  return closed(v, ['role', 'kind', 'rules', 'reason', 'routes', 'removed']) && token(v.role) && (v.kind === null || token(v.kind))
    && [null, 'on', 'off'].includes(v.rules) && (v.reason === null || token(v.reason)) && Number.isSafeInteger(v.removed) && v.removed >= 0
    && Array.isArray(v.routes) && v.routes.length <= 5 && v.routes.every((r, i) => closed(r, ['rank', 'client', 'model', 'payment', 'bar'])
      && r.rank === i + 1 && isStr(r.client) && modelId(r.model) && ['free', 'local', 'subscription', 'api', 'unknown'].includes(r.payment)
      && ['met', 'unknown', 'below'].includes(r.bar));
}
function launchAdvice(v) {
  const token = s => typeof s === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(s);
  const route = (r, nullable = false) => closed(r, ['client', 'model', 'effort'])
    && ['client', 'model'].every(k => nullable && r[k] === null || isStr(r[k])) && (r.effort === null || isStr(r.effort));
  const codes = a => Array.isArray(a) && a.length <= 100 && a.every(token);
  const price = p => p === null || closed(p, ['platform', 'model', 'provider', 'snapshot'])
    && ['platform', 'model', 'snapshot'].every(k => isStr(p[k])) && (p.provider === null || isStr(p.provider));
  const rankedKeys = r => ['rank', 'client', 'model', 'effort', 'reasons', 'unknown',
    ...['costClass', 'estimatedCost', 'priceBasis'].filter(k => Object.hasOwn(r || {}, k))];
  const keys = ['schema', 'mode', 'modeReason', 'taskClass', 'recommended', 'actual', 'handOverride', 'deviationReason', 'ranked', 'unknown', 'status', 'reason',
    ...['excluded', 'models', 'assignment', 'scope', 'routeProof', 'choices', 'operatorChoice', 'warnings'].filter(k => Object.hasOwn(v || {}, k))];
  return closed(v, keys)
    && (!Object.hasOwn(v, 'warnings') || Array.isArray(v.warnings) && v.warnings.length <= 10000 && v.warnings.every(w =>
      closed(w, ['level', 'code', 'seat', 'fix', ...['root'].filter(k => Object.hasOwn(w || {}, k))])
      && w.level === 'WARN' && w.code === 'live-seat-client-unknown' && isStr(w.seat)
      && w.fix === 'Restart the named seat with docs/ops/launch-wrapper.cjs --client CLIENT.'
      && (!Object.hasOwn(w, 'root') || isStr(w.root))))
    && (!Object.hasOwn(v, 'choices') || adviceChoices(v.choices))
    && (!Object.hasOwn(v, 'operatorChoice') || closed(v.operatorChoice, ['rank', 'reason', 'actualRank', 'followed'])
      && (v.operatorChoice.rank === null || Number.isInteger(v.operatorChoice.rank) && v.operatorChoice.rank >= 0 && v.operatorChoice.rank <= 5)
      && token(v.operatorChoice.reason) && Number.isInteger(v.operatorChoice.actualRank) && v.operatorChoice.actualRank >= 0 && v.operatorChoice.actualRank <= 5
      && typeof v.operatorChoice.followed === 'boolean')
    && (!Object.hasOwn(v, 'routeProof') || closed(v.routeProof, ['record', 'client', 'model', 'condition', 'launchAuthority'])
      && isStr(v.routeProof.record) && isStr(v.routeProof.client) && modelId(v.routeProof.model)
      && v.routeProof.condition === 'recheck-route-and-quota' && v.routeProof.launchAuthority === false)
    && (!Object.hasOwn(v, 'scope') || conditionalScope(v.scope))
    && (!Object.hasOwn(v, 'models') || adviceModels(v.models)) && (!Object.hasOwn(v, 'assignment') || adviceAssignment(v.assignment))
    && v.schema === 'launch-advice/1' && ['advise', 'assign'].includes(v.mode) && token(v.modeReason)
    && typeof v.taskClass === 'string' && /^[a-z-]+:[AB]:T[1-9]$/.test(v.taskClass)
    && (v.recommended === null || route(v.recommended)) && route(v.actual, true) && typeof v.handOverride === 'boolean'
    && token(v.deviationReason) && codes(v.unknown) && ['owner-choice', 'needs-operator-choice', 'requires-route-recheck'].includes(v.status) && token(v.reason)
    && (!Object.hasOwn(v, 'excluded') || Array.isArray(v.excluded) && v.excluded.length <= 10000 && v.excluded.every(r =>
      closed(r, ['client', 'model', 'effort', 'reasons']) && route({ client: r.client, model: r.model, effort: r.effort }) && codes(r.reasons)))
    && Array.isArray(v.ranked) && v.ranked.length <= 3 && v.ranked.every((r, i) => closed(r, rankedKeys(r))
      && r.rank === i + 1 && isStr(r.client) && isStr(r.model) && (r.effort === null || isStr(r.effort)) && codes(r.reasons) && codes(r.unknown)
      && (!Object.hasOwn(r, 'costClass') || token(r.costClass)) && (!Object.hasOwn(r, 'priceBasis') || price(r.priceBasis))
      && (!Object.hasOwn(r, 'estimatedCost') || r.estimatedCost === null || typeof r.estimatedCost === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(r.estimatedCost)));
}
// ASSIGN-EXECUTION (design of the development line, section 5): the authority of an assigned launch lives in this
// field only; selectionShadow stays non-authoritative. Closed schema in two shapes: a launch that was not assigned says why (skipped), an assigned one
// carries the whole decision. Historical records without the field stay unchanged. The raw lock token is never
// recorded, only its hash.
const ASSIGN_SKIPPED = new Set(['owner-explicit', 'class-not-enabled', 'hold', 'launcher-unsupported']);
const ASSIGN_STATUS = new Set(['running', 'done', 'failed', 'not-started']);
// launch-assign/2 (the decision of every role) is read by its own closed validator, loaded from its resolved path; a
// copy without it refuses the field.
const ASSIGN_ALL_SCHEMA_MODULE = path.join(__dirname, '..', '..', '..', 'tools', 'assign', 'assign-all-schema.cjs');
function launchAssign2(v) {
  try { require(ASSIGN_ALL_SCHEMA_MODULE).validateLaunch2(v); return true; } catch { return false; }
}
function launchAssign(v) {
  if (isObj(v) && v.schema === 'launch-assign/2') return launchAssign2(v);
  const token = s => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}$/.test(s);
  const sha = s => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
  const nonNeg = n => Number.isInteger(n) && n >= 0;
  if (!isObj(v) || v.schema !== 'launch-assign/1' || !token(v.assignmentId) || typeof v.taskClass !== 'string' || !/^[a-z-]+:[AB]:T[1-9]$/.test(v.taskClass)) return false;
  if (Object.hasOwn(v, 'skipped')) return closed(v, ['schema', 'assignmentId', 'taskClass', 'skipped']) && ASSIGN_SKIPPED.has(v.skipped);
  const o = v.outcome;
  const ranking = Object.hasOwn(v, 'chosenRank');
  return closed(v, ['schema', 'assignmentId', 'taskClass', 'mode', 'modeSha256', 'stateSha256', 'policySha256', 'decidedAt', 'route', 'injected', 'source',
      'routeRecheck', 'caps', 'quota', 'intent', 'lock', 'outcome', ...(ranking ? ['chosenRank', 'skippedRanks'] : [])])
    && (!ranking || Number.isInteger(v.chosenRank) && v.chosenRank >= 1 && v.chosenRank <= 3 && Array.isArray(v.skippedRanks)
      && v.skippedRanks.length === v.chosenRank - 1 && v.skippedRanks.every((r, i) => closed(r, ['rank', 'route', 'reason']) && r.rank === i + 1
        && typeof r.route === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,299}$/.test(r.route) && token(r.reason)))
    && v.mode === 'assign' && v.source === 'assign' && [v.modeSha256, v.stateSha256, v.policySha256].every(sha) && isTime(v.decidedAt)
    && closed(v.route, ['client', 'model', 'effort']) && isStr(v.route.client) && isStr(v.route.model) && (v.route.effort === null || isStr(v.route.effort))
    && Array.isArray(v.injected) && v.injected.length <= 3 && v.injected.every(k => ['client', 'model', 'effort'].includes(k)) && new Set(v.injected).size === v.injected.length
    && closed(v.routeRecheck, ['recordSha256', 'at', 'servedModelProof']) && sha(v.routeRecheck.recordSha256) && isTime(v.routeRecheck.at) && typeof v.routeRecheck.servedModelProof === 'boolean'
    && closed(v.caps, ['client', 'clientCap', 'running', 'total']) && isStr(v.caps.client) && nonNeg(v.caps.running) && [v.caps.clientCap, v.caps.total].every(n => n === null || nonNeg(n))
    && closed(v.quota, ['status']) && token(v.quota.status)
    && closed(v.intent, ['eventId', 'writtenAt']) && token(v.intent.eventId) && isTime(v.intent.writtenAt)
    && closed(v.lock, ['heldMs', 'tokenSha256']) && nonNeg(v.lock.heldMs) && sha(v.lock.tokenSha256)
    && closed(o, ['status', 'failureClass', 'wallSeconds', 'verdicts', 'closedAt']) && ASSIGN_STATUS.has(o.status)
    && (o.failureClass === null || FAILURE_CLASSES.has(o.failureClass)) && (o.wallSeconds === null || typeof o.wallSeconds === 'number' && o.wallSeconds >= 0)
    && Array.isArray(o.verdicts) && o.verdicts.length <= 10 && o.verdicts.every(x => OUTCOMES.has(x)) && (o.closedAt === null || isTime(o.closedAt));
}
const EXT = {
  taskFrame: [launchTaskFrame, 'launch-task-frame/1'],
  selectionShadow: [launchSelectionShadow, 'launch-selection-shadow/1, no launch authority'],
  assignLaunch: [launchAssign, 'launch-assign/1 (closed: skipped, or the whole assigned decision) or launch-assign/2'],
  // Additive for historical catalog rows. RUNS.jsonl is a separate channel.
  selection: [v => ['owner', 'resolver', 'layer'].includes(v), 'owner | resolver | layer'],
  role: [isStr, 'string'],
  stage: [v => STAGES.has(v), 'a stage id'],
  taskClass: [isStr, 'string'],
  packetHash: [v => v === '' || isHash(v), 'sha256 hex or empty'],
  // Intake pins of the launchers (launch-record.cjs): the report path of the launch gate, the task file digest, the author-check receipt digest and head.
  reportPath: [v => isStr(v) && /^docs\/reviews\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(v), 'docs/reviews/<name>.md'],
  taskSha256: [isHash, 'sha256 hex'],
  receiptSha256: [isHash, 'sha256 hex'],
  receiptHead: [v => isStr(v) && /^[0-9a-f]{40}$/.test(v), 'full git sha'],
  packetProfile: [v => ['auto', '1', '2', '3', '4', 'full'].includes(v), 'auto | 1 | 2 | 3 | 4 | full'],
  reviewOutcome: [v => v === null || OUTCOMES.has(v), 'PASS | RECOMMENDATION | FAIL | BLOCKED | NONE | null'],
  route: [isStr, 'string'],
  // Launch isolation: the per-launch directory of the child's temp and caches (cert-launch.cjs, fix-launch.cjs; the wrapper records its own tempDir).
  workRootDir: [isStr, 'string'],
  riskClass: [v => v === 'A' || v === 'B', 'A | B'],
  tier: [v => /^T[1-9]$/.test(v), 'T1..T9'],
  attempt: [v => isInt(v, 1), 'integer >= 1'],
  attemptClass: [v => ['SUCCESS', 'AUTH', 'QUOTA', 'TRANSIENT', 'OTHER'].includes(v), 'SUCCESS | AUTH | QUOTA | TRANSIENT | OTHER'],
  retryOf: [v => isStr(v) && /^L-\d{8}T\d{6}Z-[a-z0-9-]+$/.test(v), 'launchId'],
  failureClass: [v => FAILURE_CLASSES.has(v), [...FAILURE_CLASSES].join(' | ')],
  // The quota end of a seat (lib/quota-reset.cjs): the closed format of the client text and the reset time it names (null: none named).
  quotaReset: [v => require('./lib/quota-reset.cjs').validField(v), '{format: one of the closed quota formats, resetAt: UTC time or null}'],
  reviewRounds: [v => isInt(v, 0), 'integer >= 0'],
  reviewerLaunchId: [v => isStr(v) && /^L-\d{8}T\d{6}Z-[a-z0-9-]+$/.test(v), 'launchId'],
  variant: [v => VARIANTS.has(v), [...VARIANTS].join(' | ')],
  pairId: [v => PAIRS.has(v), [...PAIRS].join(' | ')],
  packetBytes: [v => isInt(v, 0), 'integer >= 0'],
  packetEstTokens: [v => isInt(v, 0), 'integer >= 0'],
  findingsCount: [v => isInt(v, 0), 'integer >= 0'],
  wallSeconds: [v => typeof v === 'number' && v >= 0, 'number >= 0'],
  confidence: [v => v && typeof v === 'object' && !Array.isArray(v) && Object.values(v).every(x => CONFIDENCE.has(x)), 'object of exact | derived | inferred | unknown'],
  source: [isStr, 'string'],
  servedModel: [isStr, 'string'],
  servedModelSource: [v => SERVED_SOURCES.has(v), [...SERVED_SOURCES].join(' | ')],
  servedModelConfidence: [v => SERVED_CONFIDENCE.has(v), [...SERVED_CONFIDENCE].join(' | ')],
  requestedModelVia: [v => REQUEST_VIA.has(v), [...REQUEST_VIA].join(' | ')],
  launchRole: [v => LAUNCH_ROLES.has(v), [...LAUNCH_ROLES].join(' | ')],
  // The stream (the branch) a launch with the architecture context of its task ran for, so the rounds of one stream can be counted.
  stream: [v => isStr(v) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(v) && v !== 'HEAD', 'stream name (letters, digits, dot, underscore, dash; at most 100)'],
  costSource: [v => COST_SOURCES.has(v), [...COST_SOURCES].join(' | ')],
  // Certifier budget and scope of a certifier launch (docs/ops/cert-economy.cjs recordFields): numbers, codes and short reasons only.
  certBudget: [v => isObj(v) && isStr(v.formula) && isInt(v.turns, 1) && isInt(v.tokens, 1) && (v.riskClass === 'A' || v.riskClass === 'B'), '{formula, turns, tokens, riskClass, ...}'],
  certScope: [v => isObj(v) && ['economy', 'full'].includes(v.mode) && Array.isArray(v.fallbacks) && v.fallbacks.every(f => isObj(f) && ['a', 'b', 'c', 'd'].includes(f.code)), '{mode: economy | full, fallbacks: [{code: a | b | c | d, ...}], ...}'],
};
const FIELDS = { ...BASE, ...EXT };

function kindOf(rec) {
  if (rec.event === 'finished' || rec.event === 'review') return rec.event;
  if (rec.event === 'started') return 'started';
  return 'full';
}

// A recovered record (backfilled true, or a flag that is not exactly false) was rebuilt after the fact: it never proves an answer, a launch
// or a served model, on any event; its values stay unknown. An absent flag is a live record (an event line carries none); anything that is
// not an object proves nothing either. The one rule of launch-evidence, seat-check, certifier-rating and cert-count.
function recovered(rec) { return !rec || typeof rec !== 'object' || (rec.backfilled !== undefined && rec.backfilled !== false); }

function validateRecord(rec) {
  const errors = [];
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) return ['not a JSON object'];
  // Privacy applies to every string, including nested tokens/cost and path
  // fields. Old append-only journals are not rewritten by this validation.
  if (personalPathIn(JSON.stringify(rec))) errors.push('record holds a personal path (a user home folder is never recorded)');
  for (const key of Object.keys(rec)) if (!Object.hasOwn(FIELDS, key)) errors.push(`unknown field "${key}"`);
  const kind = kindOf(rec);
  const need = { full: ['schema', 'launchId', 'startedAt', 'callerSession', 'channel', 'tuple', 'viaDispatch', 'backfilled'],
    started: ['schema', 'launchId', 'startedAt', 'callerSession', 'channel', 'tuple'],
    finished: ['schema', 'launchId', 'endedAt'],
    review: ['schema', 'launchId', 'endedAt'] }[kind];
  for (const [key, [check, desc]] of Object.entries(FIELDS)) {
    if (!Object.hasOwn(rec, key)) continue;
    // The 29 records written before the extension fields existed mark an unknown value with null (and an empty head): that stays valid for the base
    // fields that are not required of this kind of line. Extension fields never use null except reviewOutcome.
    const legacyUnknown = Object.hasOwn(BASE, key) && !need.includes(key) && (rec[key] === null || (key === 'head' && rec[key] === ''));
    if (legacyUnknown) continue;
    if (!check(rec[key])) errors.push(`field "${key}" must be ${desc}`);
  }
  for (const key of need) if (!Object.hasOwn(rec, key)) errors.push(`${kind} record needs "${key}"`);
  if (kind === 'finished' || kind === 'review') if (Object.hasOwn(rec, 'startedAt')) errors.push(`${kind} record must not carry startedAt`);
  if (kind === 'full' || kind === 'started') if (!Object.hasOwn(rec, 'startedAt')) errors.push('start record needs startedAt');
  if (rec.viaDispatch === true) errors.push('viaDispatch must be false in this journal: a dispatched run is logged only in RUNS.jsonl (PROTO-DEC-0145 item 1)');
  if (Object.hasOwn(rec, 'failureClass') && (rec.exitCode === 0)) errors.push('failureClass with exitCode 0');
  if (Object.hasOwn(rec, 'quotaReset') && rec.failureClass !== 'QUOTA') errors.push('quotaReset without failureClass QUOTA');
  if (rec.startedAt && rec.endedAt && Date.parse(rec.endedAt) < Date.parse(rec.startedAt)) errors.push('endedAt is before startedAt');
  if (launchTaskFrame(rec.taskFrame)) for (const key of ['tier', 'riskClass']) {
    if (Object.hasOwn(rec, key) && rec[key] !== rec.taskFrame[key]) errors.push(`${key} conflicts with taskFrame`);
  }
  if (rec.selectionShadow?.admission && !admissionBinding(rec)) errors.push('selection admission does not match launch identity');
  if (Object.hasOwn(rec, 'retryOf') && rec.retryOf === rec.launchId) errors.push('retryOf points at the record itself');
  // A backfilled record that carries any extension field must say how sure each value is (records backfilled before
  // the extension fields existed have none and stay valid without it).
  const hasExtension = Object.keys(rec).some(k => Object.hasOwn(EXT, k) && k !== 'confidence' && k !== 'source');
  if (rec.backfilled === true && hasExtension && !Object.hasOwn(rec, 'confidence')) errors.push('a backfilled record with extension fields must carry "confidence"');
  // Served model: a value needs a real source; "none" means no value and no confidence beyond none.
  if (Object.hasOwn(rec, 'servedModel') && (!Object.hasOwn(rec, 'servedModelSource') || rec.servedModelSource === 'none')) errors.push('servedModel needs a servedModelSource other than "none"');
  if (rec.servedModelSource === 'none' && Object.hasOwn(rec, 'servedModelConfidence') && rec.servedModelConfidence !== 'none') errors.push('servedModelSource "none" goes with servedModelConfidence "none"');
  if (Object.hasOwn(rec, 'servedModelSource') && rec.servedModelSource !== 'none' && !Object.hasOwn(rec, 'servedModel')) errors.push(`servedModelSource "${rec.servedModelSource}" needs a servedModel`);
  if (Object.hasOwn(rec, 'servedModelConfidence') && rec.servedModelConfidence !== 'none' && rec.servedModelSource === undefined) errors.push('servedModelConfidence needs a servedModelSource');
  // Cost source: it restates cost.basis and needs a cost; the two never disagree. A cost that is not an object (null, a legacy number) is unknown.
  if (Object.hasOwn(rec, 'costSource')) {
    if (!Object.hasOwn(rec, 'cost')) errors.push('costSource needs a cost');
    else {
      const expected = isObj(rec.cost) && Object.hasOwn(COST_SOURCE_OF_BASIS, rec.cost.basis) ? COST_SOURCE_OF_BASIS[rec.cost.basis] : 'unknown';
      if (COST_SOURCES.has(rec.costSource) && rec.costSource !== expected) errors.push(`costSource "${rec.costSource}" disagrees with the cost (expected "${expected}")`);
    }
  }
  if (isObj(rec.tokens)) errors.push(...tokensProblems(rec.tokens).map(m => `field "tokens": ${m}`));
  if (isObj(rec.cost)) errors.push(...costProblems(rec.cost).map(m => `field "cost": ${m}`));
  if (secretIn(rec)) errors.push('a secret-shaped string was found (keys, tokens and env assignments are never recorded)');
  for (const key of NOTE_FIELDS) if (isStr(rec[key]) && personalPathIn(rec[key])) errors.push(`field "${key}" holds a personal path (a user's home folder is never recorded)`);
  return errors;
}

function readJsonl(file) {
  const raw = fs.readFileSync(file);
  if (raw[0] === 0xef && raw[1] === 0xbb) throw new Error(`${file}: BOM`);
  const text = raw.toString('utf8');
  if (text.includes('\r')) throw new Error(`${file}: CR found; LF only`);
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '') return;
    let rec;
    try { rec = JSON.parse(line); } catch (e) { out.push({ file, line: i + 1, parseError: e.message }); return; }
    out.push({ file, line: i + 1, rec });
  });
  return out;
}

function listFiles(target) {
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) throw new Error(`no such path: ${target}`);
  if (fs.statSync(abs).isFile()) return [abs];
  return fs.readdirSync(abs).filter(n => n.endsWith('.jsonl')).sort().map(n => path.join(abs, n));
}

// Cross-record rules over a set of lines (buffer and journal together).
function crossCheck(entries, journalEntries = []) {
  const problems = [];
  const starts = new Map();
  // A line that parses as JSON but is not an object (null, 123, a list) is already reported by validateRecord; it must not add a second, confusing "undefined launchId" problem.
  const isRecord = rec => rec && typeof rec === 'object' && !Array.isArray(rec);
  const mark = (e, set) => { if (isRecord(e.rec) && (kindOf(e.rec) === 'full' || kindOf(e.rec) === 'started')) set.set(e.rec.launchId, (set.get(e.rec.launchId) || 0) + 1); };
  const inJournal = new Map();
  for (const e of journalEntries) mark(e, inJournal);
  for (const e of entries) mark(e, starts);
  for (const [id, n] of starts) {
    if (n > 1) problems.push({ launchId: id, error: `launchId has ${n} start records in the input` });
    if (inJournal.has(id)) problems.push({ launchId: id, error: 'launchId already has a start record in the journal' });
  }
  for (const e of entries) {
    if (!isRecord(e.rec)) continue;
    const k = kindOf(e.rec);
    if ((k === 'finished' || k === 'review') && !starts.has(e.rec.launchId) && !inJournal.has(e.rec.launchId)) {
      problems.push({ launchId: e.rec.launchId, error: `${k} record without a start record (input or journal)`, where: `${path.basename(e.file)}:${e.line}` });
    }
    if (e.rec.reviewerLaunchId && !starts.has(e.rec.reviewerLaunchId) && !inJournal.has(e.rec.reviewerLaunchId)) {
      problems.push({ launchId: e.rec.launchId, error: `reviewerLaunchId ${e.rec.reviewerLaunchId} is not a known launch`, where: `${path.basename(e.file)}:${e.line}`, soft: true });
    }
    if (e.rec.retryOf && !starts.has(e.rec.retryOf) && !inJournal.has(e.rec.retryOf)) {
      problems.push({ launchId: e.rec.launchId, error: `retryOf ${e.rec.retryOf} is not a known launch`, where: `${path.basename(e.file)}:${e.line}`, soft: true });
    }
  }
  return problems;
}

// The two immutable legacy records may be read, byte-content identified after
// JSON parsing. No path, user name, date or caller flag exempts a NEW append.
const HISTORICAL_PERSONAL_RECORDS = new Set([
  '7b7dba9819ccf434d45a4f37e944bb075accc55782eee1bacbf4ab91a096b162',
  'b4f73c83b151dfffa4260ac23d79798e928f5a387ac9f87e6f6aa8fa7c244286',
]);
function checkTarget(target, journalFile, { historicalRead = false } = {}) {
  const entries = listFiles(target).flatMap(readJsonl);
  const errors = [];
  for (const e of entries) {
    const where = `${path.basename(e.file)}:${e.line}`;
    if (e.parseError) { errors.push({ where, error: `invalid JSON: ${e.parseError}` }); continue; }
    const legacy = historicalRead && HISTORICAL_PERSONAL_RECORDS.has(crypto.createHash('sha256').update(JSON.stringify(e.rec)).digest('hex'));
    for (const m of validateRecord(e.rec)) {
      if (legacy && m === 'record holds a personal path (a user home folder is never recorded)') continue;
      errors.push({ where, launchId: e.rec && e.rec.launchId, error: m });
    }
  }
  const journal = journalFile && fs.existsSync(journalFile) ? readJsonl(journalFile) : [];
  const cross = crossCheck(entries, journal);
  return { entries, errors, cross, journal };
}

function main(argv) {
  const [command, ...rest] = argv;
  const opt = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--apply') opt.apply = true;
    else if (rest[i] === '--journal') opt.journal = rest[++i];
    else if (rest[i].startsWith('--')) { process.stdout.write(`ERROR unknown option ${rest[i]}\n`); return 2; }
    else positional.push(rest[i]);
  }
  try {
    if (command !== 'check' && command !== 'merge') { process.stdout.write('ERROR usage: check <file|dir> [--journal f] | merge <dir> --journal f [--apply]\n'); return 2; }
    if (positional.length !== 1) { process.stdout.write('ERROR exactly one file or directory is required\n'); return 2; }
    if (command === 'merge' && !opt.journal) { process.stdout.write('ERROR merge needs --journal\n'); return 2; }
    const result = checkTarget(positional[0], opt.journal, { historicalRead:command === 'check' });
    for (const e of result.errors) process.stdout.write(`INVALID ${e.where} ${e.launchId || '-'} ${e.error}\n`);
    for (const p of result.cross) process.stdout.write(`${p.soft ? 'WARN' : 'INVALID'} ${p.where || '-'} ${p.launchId} ${p.error}\n`);
    const hard = result.errors.length + result.cross.filter(p => !p.soft).length;
    const total = result.entries.length;
    if (command === 'check' || hard) {
      process.stdout.write(`RESULT exit=${hard ? 1 : 0} lines=${total} invalid=${hard} warnings=${result.cross.filter(p => p.soft).length}\n`);
      return hard ? 1 : 0;
    }
    // merge: append the buffer lines, byte for byte, to the end of the journal; never rewrite an existing line.
    const lines = result.entries.map(e => JSON.stringify(e.rec));
    if (!opt.apply) { process.stdout.write(`RESULT exit=0 lines=${total} would-append=${lines.length} (dry run; add --apply)\n`); return 0; }
    const journalPath = path.resolve(opt.journal);
    const before = fs.existsSync(journalPath) ? fs.readFileSync(journalPath, 'utf8') : '';
    const base = before === '' || before.endsWith('\n') ? before : before + '\n';
    writeFileAtomic(journalPath, base + lines.join('\n') + '\n');
    const after = fs.readFileSync(journalPath, 'utf8');
    process.stdout.write(`RESULT exit=0 appended=${lines.length} journal-lines=${after.split('\n').filter(Boolean).length}\n`);
    return 0;
  } catch (error) {
    process.stdout.write(`ERROR ${error.message}\n`);
    return 2;
  }
}

function admissionBinding(rec) {
  const admission = rec.selectionShadow?.admission;
  return !admission || ((admission.launchId === rec.launchId || admission.launchId === rec.wrapperLaunchId) &&
    (admission.duration?.status !== 'known' || admission.duration.taskHash === rec.taskFrame?.taskHash));
}
module.exports = { validateRecord, checkTarget, crossCheck, kindOf, recovered, secretIn, personalPathIn, NOTE_MAX, FIELDS, admissionBinding, main,
  admissionSchema: { ADMISSION_ROWS, ADMISSION_BYTES, check, exactTuple, launchKey, overrideOf, reasonOf, tupleOf, tupleKey, validAdmission, validAdmissionDuration } };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
