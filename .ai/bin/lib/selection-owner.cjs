'use strict';
// One fail-closed owner boundary for catalog, ladder and launch projections.
// Host data is read on demand; requiring this module performs no IO.
const path = require('node:path');
const safe = require('./path-safe.cjs');
const text = require('./text-safe.cjs');
const identity = require('./model-identity.cjs');
const { makerMatches } = require('./maker-fold.cjs');
const billingSchema = require('./model-bank-route.schema.json').properties.billing;
const requiredPolicy = require('./selection-owner-requirements.json');
const billingOrder = new Map(billingSchema['x-cost-order'].flatMap((group, rank) => group.map(value => [value, rank])));
const knownBilling = value => billingSchema.enum.includes(value) && billingOrder.has(value);
const { independenceOf, excludesRoute } = require('./selection-constraints.cjs');
const CERTIFYING_ROLE = new RegExp('^(?:' + ['certifier', 'certifier-strong', 'certifier-medium', 'shadow-certifier', 'auditor'].join('|') + ')$');
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const id = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/.test(v);
const denyKey = value => value.split('/').at(-1).toLowerCase().replace(/\./g, '-');
const knownModel = value => id(value) && value.toLowerCase() !== 'unknown';
const TASK_ROLES = { implementer: 'author', reviewer: 'pre-reviewer', architect: 'operator',
  'pre-review': 'pre-reviewer', 'procedure-author': 'operator', 'certifier-strong': 'certifier', 'certifier-medium': 'certifier',
  'shadow-certifier': 'certifier', auditor: 'certifier', reader: 'pre-reviewer',
  critic: 'pre-reviewer', researcher: 'author', drafter: 'author', synthesiser: 'author' };
const taskRole = role => Object.hasOwn(TASK_ROLES, role) ? TASK_ROLES[role] : role;
const taskMinutes = value => Number.isFinite(value) && value >= 0 && value <= 10080 ? value : null;
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d[:]\d\d[:]\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const fail = () => { throw Object.assign(Error('owner-rules-invalid'), { code: 'owner-rules-invalid', selectionReason: 'owner-rules-invalid' }); };
const OWNER_RULE_KINDS = { 'task-route': 'owner-task-route', 'exclude-model': 'owner-model-excluded', 'conditional-model': 'owner-model-excluded', 'effort-range': 'owner-effort-range', 'exclude-provider': 'owner-provider-excluded', 'prefer-last-provider': null };
function validateOwnerRules(doc) {
  const prose = v => typeof v === 'string' && v.trim().length > 0;
  const list = v => Array.isArray(v) && v.length > 0 && v.every(prose) && new Set(v).size === v.length;
  if (!object(doc) || Object.keys(doc).length !== 3 || doc.schema !== 'assign-owner-rules/1' || !prose(doc.reason) || !Array.isArray(doc.rules)) fail();
  const ids = new Set();
  for (const rule of doc.rules) {
    if (!object(rule) || !id(rule.id) || ids.has(rule.id) || typeof rule.enabled !== 'boolean' || !prose(rule.reason) || !Object.hasOwn(OWNER_RULE_KINDS, rule.kind)) fail();
    ids.add(rule.id);
    if (rule.kind === 'task-route') {
      const allowed = ['id', 'enabled', 'kind', 'families', 'modelIds', 'modelLines', 'exceptModelIds', 'exclusiveRoute', 'roles', 'action', 'reason', 'dimensions', 'clients', 'providers', 'maxMinutes', 'riskClasses', 'reviewScopes', 'minMinutes', 'notBefore'];
      // A row names its models in exactly one way: by family, by id or by line. Only a row of lines may except single ids of them.
      if (Object.keys(rule).some(k => !allowed.includes(k)) || ['families', 'modelIds', 'modelLines'].filter(k => rule[k] !== undefined).length !== 1 || !list(rule.families ?? rule.modelIds ?? rule.modelLines) || !list(rule.roles)
          || rule.modelLines?.some(l => !MODEL_LINE.test(l)) || rule.exceptModelIds !== undefined && (!rule.modelLines || !list(rule.exceptModelIds))
          || !['exclude', 'require-route', 'max-duration', 'prefer'].includes(rule.action)) fail();
      for (const k of ['dimensions', 'clients', 'providers', 'riskClasses', 'reviewScopes']) if (rule[k] !== undefined && !list(rule[k])) fail();
      if (rule.families?.some(f => !/^[a-z][a-z0-9-]*$/.test(f))) fail();
      for (const k of ['maxMinutes', 'minMinutes']) if (rule[k] !== undefined && (!Number.isFinite(rule[k]) || rule[k] < 0 || rule[k] > 10080)) fail();
      if (rule.notBefore !== undefined && !timestamp(rule.notBefore)) fail();
      const x = rule.exclusiveRoute;
      if (x !== undefined && (!object(x) || Object.keys(x).length !== 4 || !id(x.client) || !list(x.efforts)
          || !list(x.roles) || x.roles.some(role => !rule.roles.includes(role)) || typeof x.andLater !== 'boolean'
          || rule.action !== 'exclude' || rule.modelLines?.length !== 1 || rule.exceptModelIds?.length !== 1
          || !inLine(rule.modelLines[0], rule.exceptModelIds[0]))) fail();
      if (rule.action === 'require-route' && !rule.clients || rule.action === 'max-duration' && rule.maxMinutes === undefined) fail();
      continue;
    }
    const provider = ['exclude-provider', 'prefer-last-provider'].includes(rule.kind);
    const model = ['exclude-model', 'conditional-model'].includes(rule.kind);
    const keys = model ? ['id', 'enabled', 'kind', 'modelIds', 'reason'] : provider ? ['id', 'enabled', 'kind', 'providers', 'reason'] : ['id', 'enabled', 'kind', 'makers', 'efforts', 'reason'];
    if (rule.kind === 'conditional-model') keys.push('tier', 'maxSeats', 'maxLaunchShare', 'windowDays', 'route');
    if (provider) for (const k of ['clients', 'billings']) if (Object.hasOwn(rule, k)) keys.push(k);
    if (Object.keys(rule).length !== keys.length || keys.some(k => !Object.hasOwn(rule, k))) fail();
    if (model ? !list(rule.modelIds) : provider ? !list(rule.providers) || ['clients', 'billings'].some(k => Object.hasOwn(rule, k) && !list(rule[k])) : !list(rule.makers) || !list(rule.efforts)) fail();
    if (rule.kind === 'conditional-model' && (rule.tier !== 9 || rule.maxSeats !== 1 || rule.maxLaunchShare !== 0.05 || rule.windowDays !== 7 || rule.route !== 'claude')) fail();
  }
  try { identity.refuseCleanData(doc, 'owner-rules'); } catch { fail(); }
  return doc;
}
function loadOwnerRules(root) {
  try {
    const rel = 'tools/assign/owner-rules.json';
    const abs = path.resolve(root);
    const base = safe.realInside(path.parse(abs).root, abs, { allowRoot: true, refuseHardlinks: true });
    if (!base.ok || base.type !== 'dir') fail();
    const g = safe.realInside(base.real, rel, { refuseHardlinks: true });
    if (!g.ok) fail();
    if (!g.exists) return null;
    if (g.type !== 'file') fail();
    const read = safe.readFileGuarded(base.real, rel);
    if (!read.ok || read.bytes.length > 64 * 1024) fail();
    const decoded = text.decode(read.bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
    if (!decoded.ok || decoded.notes.some(n => n.code === 'NOT_NFC')) fail();
    return validateOwnerRules(text.parseJsonUnique(decoded.text));
  } catch { fail(); }
}
// An owner rule names a provider by the one pool rule of the seat policy (inPool): case and every documented spelling of
// one model fold to one key, so each reader of the rule excludes the same routes. The rule reads no file: a plan reads only
// the inputs its caller declared.
const { inPool } = require('./seat-policy.cjs');
const declaredModels = route => [route.model, route.modelId, route.makerModel, route.routeModel].filter(v => typeof v === 'string');
function modelIds(route, ids = identity) {
  const values = declaredModels(route);
  return [...new Set(values.flatMap(v => [v, ids.canonicalModel(v)]).filter(v => v !== 'UNKNOWN'))];
}
// The line of a model is its name without the version: the words of its last path segment that are no version number, so
// name-word-5-2 and a later name-word-6 are both of the line name-word, and a version between the words leaves the same line.
// A row of lines names every version of them, one the registry does not know yet included. Like denyKey, the match may deny a
// spelling and never establishes an identity: a variant suffix or a maker prefix around the words of the line is still the line.
const MODEL_LINE = /^[a-z]+(?:-[a-z]+)*$/;
const lineWords = value => denyKey(value).split(/[^a-z0-9]+/).filter(t => /^[a-z]/.test(t) && !/^v\d/.test(t)).map(t => t.replace(/\d+$/, ''));
function inLine(line, value) {
  const want = line.split('-'), have = lineWords(value);
  return have.some((_, i) => want.every((w, j) => have[i + j] === w));
}
// Whether a rule row names the model of a route, in any spelling the route declares. A row of lines leaves out a route only when
// every spelling of it that is of the line is one of the excepted ids.
function matchesModel(rule, route, ids = identity, role) {
  const models = modelIds(route, ids);
  if (!rule.modelLines) return rule.modelIds.some(m => models.some(v => denyKey(v) === denyKey(m)));
  const named = models.filter(v => rule.modelLines.some(line => inLine(line, v)));
  const x = rule.exclusiveRoute;
  if (x) {
    if (!x.roles.includes(role) || route.client !== x.client) return named.length > 0;
    // A line spelling can deny. Only a single registered identity across all declarations can grant an exception.
    const declared = new Set(declaredModels(route).map(v => ids.canonicalModel(v)));
    const [model] = declared;
    return declared.size !== 1 || !x.efforts.includes(route.effort) || !registeredException(model, rule, ids);
  }
  return named.some(v => !(rule.exceptModelIds || []).some(m => denyKey(v) === denyKey(m)));
}
function registeredException(model, rule, ids) {
  const base = ids.canonicalModel(rule.exceptModelIds[0]);
  if (!base || base === 'UNKNOWN' || !model || model === 'UNKNOWN') return false;
  if (model === base) return true;
  if (!rule.exclusiveRoute.andLater) return false;
  // Compare numeric components only within the exact canonical name pattern. Variants have a different suffix.
  const version = /^([a-z-]*)(\d+)(?:\.(\d+))?(-[a-z-]+)?$/;
  const a = version.exec(model), b = version.exec(base);
  return Boolean(a && b && a[1] === b[1] && a[4] === b[4]
    && (+a[2] > +b[2] || +a[2] === +b[2] && Number(a[3] || 0) > Number(b[3] || 0)));
}
// Facts are supplied by the host, never inferred from prose or missing history.
// A prospective launch participates in the seven-day share, including cold start.
function conditionalReasons(rule, route, context) {
  const ids = context.identity || identity;
  if (!matchesModel(rule, route, ids)) return [];
  const facts = context.ownerContext || context;
  const now = typeof facts.now === 'number' ? facts.now : Date.parse(facts.now);
  const seats = facts.activeSeats, records = facts.launchRecords;
  const limits = facts.claudeLimits || (facts.claudeLimit ? [facts.claudeLimit] : []);
  if (context.tier !== `T${rule.tier}` && context.tier !== rule.tier) return ['owner-model-excluded'];
  if (!Array.isArray(seats) || seats.some(s => !object(s) || !knownModel(s.model))) return ['owner-model-excluded', 'owner-fallback-facts-unknown'];
  if (seats.filter(s => matchesModel(rule, s, ids)).length >= rule.maxSeats) return ['owner-model-excluded', 'owner-fallback-seat-cap'];
  if (!Array.isArray(limits) || !limits.length || limits.some(limit => !object(limit) || limit.route !== rule.route || !['declared', 'measured'].includes(limit.source)
      || !['ok', 'low'].includes(limit.state) || !Number.isFinite(now) || !timestamp(limit.at)
      || Date.parse(limit.at) > now || now - Date.parse(limit.at) > 86400000)) return ['owner-model-excluded', 'owner-fallback-facts-unknown'];
  if (limits.some(limit => limit.state === 'low')) return ['owner-model-excluded', 'owner-fallback-low-limit'];
  if (!Array.isArray(records)) return ['owner-model-excluded', 'owner-fallback-facts-unknown'];
  const launches = new Map();
  for (const row of records) {
    if (!object(row) || row.schema !== 'launch-record/1' || !id(row.launchId) || !timestamp(row.startedAt)
        || !object(row.tuple) || !knownModel(row.tuple.model) || Date.parse(row.startedAt) > now) return ['owner-model-excluded', 'owner-fallback-facts-unknown'];
    if (row.servedModel != null && !knownModel(row.servedModel)) return ['owner-model-excluded', 'owner-fallback-facts-unknown'];
    const key = JSON.stringify([row.startedAt, denyKey(row.tuple.model), row.servedModel == null ? null : denyKey(row.servedModel)]);
    if (launches.has(row.launchId) && launches.get(row.launchId).key !== key) return ['owner-model-excluded', 'owner-fallback-facts-unknown'];
    launches.set(row.launchId, { key, row });
  }
  const recent = [...launches.values()].map(v => v.row).filter(r => Date.parse(r.startedAt) >= now - rule.windowDays * 86400000);
  if ((recent.filter(r => matchesModel(rule, { ...r.tuple, modelId: r.servedModel }, ids)).length + 1) / (recent.length + 1) > rule.maxLaunchShare) return ['owner-model-excluded', 'owner-fallback-launch-share'];
  return [];
}
function ownerRuleReasons(doc, route, ids = identity) {
  if (!doc) return [];
  return declaredRuleReasons(validateOwnerRules(doc).rules, route, ids);
}
function declaredRuleReasons(rules, route, ids = identity) {
  const reasons = [];
  const models = modelIds(route, ids);
  // Denial is conservative across a provider prefix and dotted version syntax.
  // This key may deny a spelling; it never establishes served-model identity.
  for (const rule of rules) {
    if (!rule.enabled) continue;
    if (rule.kind === 'exclude-model' && rule.modelIds.some(m => models.includes(m) || models.includes(ids.canonicalModel(m))
        || models.some(v => denyKey(v) === denyKey(m)))) reasons.push(OWNER_RULE_KINDS[rule.kind]);
    if (rule.kind === 'exclude-provider' && (!rule.clients || rule.clients.includes(route.client))
        && (!rule.billings || rule.billings.includes(route.billing))
        && rule.providers.some(p => [route.provider, ...models].some(v => inPool(p, v)))) reasons.push(OWNER_RULE_KINDS[rule.kind]);
    if (rule.kind === 'effort-range' && rule.makers.some(m => makerMatches(m, String(route.maker || ids.canonicalFamily(route.model))))
        && !rule.efforts.includes(route.effort)) reasons.push(OWNER_RULE_KINDS[rule.kind]);
  }
  return reasons;
}
function exclusionReasons(doc, route, context = {}) {
  try {
    const ids = context.identity || identity;
    const reasons = ownerRuleReasons(doc, route, ids);
    reasons.push(...taskRouteRules(doc, route, context).reasons);
    const certifying = CERTIFYING_ROLE.test(context.role || '') || context.stageKind === 'certification';
    const models = certifying ? modelIds(route, ids) : [];
    if (context.mode === 'assign' && !knownBilling(route.billing)) reasons.push('assign-unknown-billing');
    for (const rule of doc?.rules || []) if (rule.enabled && rule.kind === 'conditional-model') reasons.push(...conditionalReasons(rule, route, context));
    const ind = independenceOf(context.independence);
    if (excludesRoute(ind, route)) reasons.push('independence');
    if (certifying) {
      const routeFamilies = new Set([...models.map(m => ids.canonicalFamily(m)), ids.declaredFamily(route.family)].filter(f => f !== 'UNKNOWN'));
      if (ind.excludeFamilies.some(f => routeFamilies.has(ids.declaredFamily(f)))) reasons.push('independence');
      for (const entry of ind.lineage) {
        if (entry.family && routeFamilies.has(ids.declaredFamily(entry.family))) reasons.push('independence');
        if (!entry.model) continue;
        const family = ids.canonicalFamily(entry.model);
        if (models.some(m => ids.canonicalModel(m) === ids.canonicalModel(entry.model) && ids.canonicalModel(m) !== 'UNKNOWN'
            || family !== 'UNKNOWN' && family === ids.canonicalFamily(m))) reasons.push('independence');
      }
    }
    return [...new Set(reasons)];
  } catch (e) { return [e.code === 'INDEPENDENCE_MALFORMED' ? 'independence-malformed' : 'owner-rules-invalid']; }
}
// Only the request can supply the clock for a dated decision.
function begun(rule, context) {
  if (rule.notBefore === undefined) return true;
  const now = context.ownerContext?.now ?? context.now;
  // The selector also accepts UTC seconds without a fractional part.
  const utc = typeof now === 'string' && now.length === 20 ? now.replace(/Z$/, '.000Z') : now;
  const at = typeof now === 'number' ? now : timestamp(utc) ? Date.parse(utc) : NaN;
  return Number.isFinite(at) ? at >= Date.parse(rule.notBefore) : null;
}
// Task constraints live in the owner's data. Unknown duration cannot prove that
// a bounded route fits. Preferences only reorder already eligible candidates.
function taskRouteRules(doc, route, context = {}) {
  if (!doc?.rules?.some(r => r.enabled && r.kind === 'task-route')) return { reasons: [], preference: 0 };
  const ids = context.identity || identity;
  const facts = context.ownerContext?.taskFacts || context.taskFacts || {};
  // Intake aliases keep the same owner constraints at each filtering boundary.
  const role = taskRole(context.role), minutes = taskMinutes(facts.minutes);
  const reasons = []; let preference = 0;
  const families = new Set([ids.declaredFamily(route.family), ...modelIds(route, ids).map(m => ids.canonicalFamily(m))].filter(f => f !== 'UNKNOWN'));
  for (const rule of doc?.rules || []) {
    if (!rule.enabled || rule.kind !== 'task-route' || !rule.roles.includes(role)
        || !(rule.families ? rule.families.some(f => families.has(ids.declaredFamily(f))) : matchesModel(rule, route, ids, role))
        || rule.dimensions && !rule.dimensions.some(d => facts.dimensions?.includes(d))
        || rule.riskClasses && !rule.riskClasses.includes(facts.riskClass)
        || rule.reviewScopes && !rule.reviewScopes.includes(facts.reviewScope)
        || rule.minMinutes !== undefined && (minutes === null || minutes < rule.minMinutes)) continue;
    const active = begun(rule, context);
    if (active === null) { reasons.push('owner-clock-required'); continue; }
    if (!active) continue;
    if (rule.action === 'exclude') reasons.push(rule.families ? 'owner-task-excluded' : 'owner-model-excluded');
    if (rule.action === 'require-route' && (!rule.clients.includes(route.client) || rule.providers && !rule.providers.some(p => inPool(p, route.provider)))) reasons.push('owner-task-route');
    if (rule.action === 'max-duration' && (minutes === null || minutes > rule.maxMinutes)) reasons.push('owner-task-duration');
    if (rule.action === 'prefer') preference--;
  }
  return { reasons: [...new Set(reasons)], preference };
}
function filterRoutes(rows, context = {}) {
  let doc, unavailable = false;
  try {
    doc = Object.hasOwn(context, 'ownerRules') ? context.ownerRules : loadOwnerRules(context.repoRoot || path.resolve(__dirname, '../../..'));
    if (context.requireOwnerRules && doc === null) unavailable = true;
    if (doc !== null) validateOwnerRules(doc);
  }
  catch {
    // Invalid explicit policy data still refuses. At a dispatch boundary a host
    // read failure blocks only decisions that need policy, not unrelated work.
    if (Object.hasOwn(context, 'ownerRules') || !context.requireOwnerRules) return { allowed: [], excluded: rows.map(route => ({ route, reasons: ['owner-rules-invalid'] })), reason: 'owner-rules-invalid' };
    doc = null; unavailable = true;
  }
  const allowed = [], excluded = [];
  for (const route of rows) {
    const reasons = exclusionReasons(doc, route, context);
    // Denial scope uses declared spellings only: missing host policy must not
    // turn an ordinary dispatch into a read of the optional benchmark catalog.
    if (unavailable && (requiredPolicy.modelIds.some(m => declaredModels(route).some(v => denyKey(v) === denyKey(m)))
        || context.mode === 'assign' && knownBilling(route.billing) && billingRank(route) > 0)) reasons.unshift('owner-rules-invalid');
    if (reasons.length) excluded.push({ route, reasons }); else allowed.push(route);
  }
  // Call this after ordinary qualification as well: an unavailable alternative
  // cannot suppress the last eligible model. Early passes defer only this step.
  if (!context.deferAlternatives) for (const rule of doc?.rules || []) {
    if (!rule.enabled || rule.kind !== 'conditional-model') continue;
    const alternativePool = context.alternativeRoutes ? filterRoutes(context.alternativeRoutes, { ...context, ownerRules: doc, alternativeRoutes: undefined, deferAlternatives: true }).allowed : [];
    const ids = context.identity || identity;
    const alternatives = [...allowed, ...alternativePool].some(r => !matchesModel(rule, r, ids) && r.qualified !== false
      && !(Array.isArray(r.excluded) && r.excluded.length));
    if (alternatives) for (let i = allowed.length - 1; i >= 0; i--) if (matchesModel(rule, allowed[i], ids)) {
      excluded.push({ route: allowed[i], reasons: ['owner-model-excluded', 'owner-fallback-alternative'] }); allowed.splice(i, 1);
    }
  }
  return { allowed, excluded, reason: allowed.length ? null : excluded[0]?.reasons[0] || 'no-owner-allowed-route' };
}
const billingRank = route => billingOrder.get(route.billing) ?? 4;

// Keep the full set or explicitly record that it could not be retained.
// The daily launch journal owns retention along with the terminal record.
const { ADMISSION_ROWS, ADMISSION_BYTES, check, exactTuple, launchKey, overrideOf, reasonOf, tupleOf, tupleKey, validAdmission } =
  require('../accounting/launch-record-validate.cjs').admissionSchema;
const resultOf = (reasons, refusing, uncertain, fallback) => {
  const found = reasons.find(r => refusing.includes(r));
  if (found) return check('refuse', reasonOf(found));
  const unknown = reasons.find(r => uncertain.includes(r));
  return unknown ? check('unknown', reasonOf(unknown)) : fallback;
};
function admissionChecks(row, reasons, observed) {
  const pass = check('pass'), unknown = check('unknown', 'check-unavailable');
  const route = row.admissionFacts;
  const quota = row.quota;
  return {
    quota: quota?.status === 'refuse' ? check('refuse', reasonOf(quota.reason))
      : quota?.status === 'allow' || route?.declaredQuota === true ? pass
      : check('unknown', quota ? reasonOf(quota.reason) : 'quota-not-checked'),
    seat: resultOf(reasons, ['route-cap-reached', 'total-seat-cap-reached', 'mimo-busy', 'owner-fallback-seat-cap'],
      ['route-launch-check-unknown', 'active-seats-unknown'], observed ? pass : unknown),
    proof: resultOf(reasons, ['route-unavailable', 'route-served-mismatch', 'launchable-false', 'route-probe-failed'],
      ['route-proof-unknown', 'route-availability-unknown', 'route-balance-unknown', 'unverified'], route?.proof === true ? pass : unknown),
    lineage: route?.readerMakerExcluded ? check('refuse', 'reader-maker-excluded')
      : resultOf(reasons, ['independence', 'independence-malformed', 'same-model-family', 'same-transport'],
        ['certifier-lineage-unknown', 'lineage-family-unknown', 'lineage-invalid'], observed ? pass : unknown),
    identity: resultOf(reasons, ['route-served-mismatch', 'no-route-row', 'model-kind-not-text'],
      ['route-identity-unknown', 'alias-unknown', 'effort-unknown', 'probe-served-model-unknown-advisory'],
      exactTuple(tupleOf(row)) && route?.identity === true ? pass : unknown),
    tier: resultOf(reasons, ['below-classifier-median', 'top-model-policy', 'no-proved-route-in-strength-band'],
      ['score-unknown', 'task-class-conflict'], route?.tier === true ? pass : unknown),
    price: resultOf(reasons, ['route-no-balance', 'route-budget-insufficient', 'assign-unknown-billing', 'owner-provider-excluded'],
      route?.price === 'not-applicable' ? [] : ['price-unknown-advisory', 'route-price-unknown', 'route-balance-unknown'],
      route?.price === 'not-applicable' ? check('not-applicable', 'no-per-task-charge') : route?.price === true ? pass : unknown),
  };
}
function admissionSnapshot({ launchId, launcher, mode, candidates = [], exclusions = [], ranked = [], recommended, operator,
  chooser, reason, complete, duration }) {
  if (launchId !== null && !launchKey(launchId)) return null;
  const snapshot = { schema: 'launch-admission/1', launchId, mode, reason: reasonOf(reason),
    complete: complete === true, candidates: [], ranked: [], recommended: null,
    choice: null, override: null, propensity: null, duration, recheck: null };
  const byKey = new Map();
  for (const { row, allowed, observed } of candidates) {
    const tuple = tupleOf(row), key = tupleKey(tuple);
    if (!tuple.client || !tuple.model || byKey.has(key)) snapshot.complete = false;
    if (!tuple.client || !tuple.model || byKey.has(key)) continue;
    const reasons = [...new Set([...(row.reasons || []), ...(exclusions.get?.(key) || [])].map(reasonOf))].sort();
    const checks = admissionChecks(row, reasons, observed);
    const admission = allowed === false || Object.values(checks).some(c => c.status === 'refuse') ? 'refuse'
      : allowed === true && Object.values(checks).every(c => ['pass', 'not-applicable'].includes(c.status)) ? 'pass' : 'unknown';
    if (admission === 'refuse' && !reasons.length && !Object.values(checks).some(c => c.status === 'refuse')) reasons.push('selection-refused');
    const initial = row.admissionBefore ? admissionChecks(row.admissionBefore, row.admissionBefore.reasons || [], observed) : null;
    const item = { tuple, checks, initial, reasons, admission };
    byKey.set(key, item);
  }
  snapshot.candidates = [...byKey.values()];
  snapshot.ranked = [...new Set(ranked.map(r => tupleKey(tupleOf(r))).filter(k => byKey.has(k)))].map(k => byKey.get(k).tuple);
  if (recommended) {
    const key = tupleKey(tupleOf(recommended));
    const candidate = byKey.get(key);
    snapshot.recommended = { tuple: tupleOf(recommended), launcher,
      applicable: candidate?.admission === 'pass' && exactTuple(candidate.tuple) && launcher !== null ? true
        : candidate?.admission === 'refuse' ? false : null };
  }
  if (snapshot.candidates.length > ADMISSION_ROWS || snapshot.candidates.some(r => r.reasons.length > 64)
      || Buffer.byteLength(JSON.stringify(snapshot)) > ADMISSION_BYTES - 1024) {
    const recommended = snapshot.recommended && { ...snapshot.recommended, applicable: null };
    return bindAdmission({ ...snapshot, complete: false, reason: 'snapshot-size-limit', candidates: [], ranked: [], recommended },
      launchId, operator, chooser);
  }
  return bindAdmission(snapshot, launchId, operator, chooser);
}
function bindAdmission(snapshot, launchId, route, chooser) {
  const result = { ...snapshot, launchId };
  if (route && chooser) {
    const tuple = tupleOf(route);
    if (tuple.client && tuple.model) {
      const matching = snapshot.candidates.filter(c => c.tuple.client === tuple.client && c.tuple.model === tuple.model &&
        (!tuple.provider || c.tuple.provider === tuple.provider) && (!tuple.effort || c.tuple.effort === tuple.effort));
      if (matching.length === 1) {
        tuple.provider ||= matching[0].tuple.provider;
        if (tuple.effort === null && matching[0].tuple.effort === 'none') tuple.effort = 'none';
      }
      result.choice = { chooser, tuple };
      result.propensity = chooser === 'kernel' && exactTuple(tuple) ? 1 : null;
      result.override = overrideOf(tuple, snapshot.recommended?.tuple);
    }
  }
  return result;
}
function admissionRecheck(snapshot, assignment, refused = null) {
  const skipped = (assignment?.skippedRanks || []).slice(0, 3).map(s => {
    let route = s.route;
    if (typeof route === 'string') {
      const ranked = snapshot.ranked[s.rank - 1];
      route = ranked && route === `${ranked.client}:${ranked.model}` ? ranked : null;
    }
    return { rank: s.rank, tuple: route ? tupleOf(route) : null, reason: reasonOf(s.reason) };
  });
  return { ...snapshot, recheck: { status: refused ? 'refused' : 'passed', reason: refused ? reasonOf(refused) : null, skipped } };
}
module.exports = { loadOwnerRules, validateOwnerRules, ownerRuleReasons, declaredRuleReasons, exclusionReasons, filterRoutes, billingRank, taskRouteRules, matchesModel, begun, taskRole, taskMinutes,
  admissionSnapshot, bindAdmission, admissionRecheck, validAdmission, tupleOf, tupleKey };
