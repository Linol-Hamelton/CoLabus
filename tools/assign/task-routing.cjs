'use strict';
// Task routing by class: a task estimated over the bound of a turn-limited
// route never goes there, and a task of a content class a route's provider
// refuses never goes there either. The facts are host data (the route policy
// section taskRouting); an absent file or section means no such rule. An
// unknown estimate never proves that a task fits a turn-limited route.
const path = require('node:path');
const io = require('./io.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const { taskRole, taskMinutes } = require('../../.ai/bin/lib/selection-owner.cjs');

const FILE = 'docs/ops/routes/POLICY.json';
const ROLES = ['author', 'fixer', 'pre-reviewer', 'certifier', 'operator'];
const invalid = () => io.fail('task-routing-invalid');
const list = (v, ok) => Array.isArray(v) && v.length > 0 && v.length <= 50 && v.every(ok) && new Set(v).size === v.length;
const text = v => typeof v === 'string' && v.length > 0 && v.length <= 600;
const fields = (v, allowed, required) => { try { io.fields(v, allowed, required); } catch { invalid(); } };

function validate(section) {
  fields(section, ['rule', 'maxTaskMinutesOnTurnLimited', 'turnLimited', 'contentRefusal'], ['rule', 'maxTaskMinutesOnTurnLimited', 'turnLimited', 'contentRefusal']);
  if (!text(section.rule) || !Number.isSafeInteger(section.maxTaskMinutesOnTurnLimited)
      || section.maxTaskMinutesOnTurnLimited < 1 || section.maxTaskMinutesOnTurnLimited > 10080
      || !Array.isArray(section.turnLimited) || !Array.isArray(section.contentRefusal)) invalid();
  // A turn-limited entry may name the models and the roles it holds for and its own bound (maxMinutes); the first entry that
  // matches a route and a role decides, so a narrower entry stands before the client's general one.
  for (const r of section.turnLimited) {
    fields(r, ['client', 'families', 'models', 'roles', 'maxMinutes', 'reason', 'source'], ['client', 'reason', 'source']);
    if (!io.id(r.client) || r.families !== undefined && !list(r.families, io.id) || r.models !== undefined && !list(r.models, io.id)
        || r.roles !== undefined && !list(r.roles, x => ROLES.includes(x))
        || r.maxMinutes !== undefined && (!Number.isSafeInteger(r.maxMinutes) || r.maxMinutes < 1 || r.maxMinutes > 10080)
        || !text(r.reason) || !text(r.source)) invalid();
  }
  for (const r of section.contentRefusal) {
    fields(r, ['client', 'providers', 'families', 'dimensions', 'roles', 'reason', 'source'], ['client', 'families', 'dimensions', 'reason', 'source']);
    if (!io.id(r.client) || r.providers !== undefined && !list(r.providers, io.id) || !list(r.families, io.id)
        || !list(r.dimensions, io.id) || r.roles !== undefined && !list(r.roles, x => ROLES.includes(x))
        || !text(r.reason) || !text(r.source)) invalid();
  }
  return section;
}

// The route policy of a tree: null when the file or its taskRouting section is
// absent; a present but malformed section refuses (never a silent no-rule).
function load(root) {
  let guarded, doc;
  root = path.resolve(root);
  try { guarded = io.guard(root, FILE); } catch { invalid(); }
  if (!guarded.exists) return null;
  try { doc = io.readJson(root, FILE); } catch { invalid(); }
  if (!io.object(doc)) invalid();
  return Object.hasOwn(doc, 'taskRouting') ? validate(doc.taskRouting) : null;
}

const familiesOf = route => new Set([route.family, route.maker, route.modelId, route.model]
  .filter(v => typeof v === 'string').map(v => identity.canonicalFamily(v)).concat(
    [route.family, route.maker].filter(v => typeof v === 'string').map(v => identity.declaredFamily(v)))
  .filter(f => f && f !== 'UNKNOWN'));
const familyMatch = (want, route) => !want || want.some(f => familiesOf(route).has(identity.declaredFamily(f)));

// The refusal reasons of one route for one task: route-turn-limited when the
// estimate is unknown or over the bound, route-content-refusal for a refused class.
// For a task that states no minutes an advising caller may answer with the measured time of the seats of the same client,
// model and role (task.measured: { minutes, seats, longest, stopped }). The route passes only when the measured seats show
// that the work fits (measuredFits); the second reason names what was measured, or how many seats there were when the duration
// stays unknown.
// An unknown provider never proves a route outside a rule that names providers.
function reasons(section, route, task = {}) {
  if (!section) return [];
  const out = [];
  const minutes = taskMinutes(task.minutes), role = taskRole(task.role);
  const dims = Array.isArray(task.dimensions) ? task.dimensions : [];
  const limited = section.turnLimited.find(r => r.client === route.client && familyMatch(r.families, route)
    && (!r.models || r.models.includes(route.model)) && (!r.roles || r.roles.includes(role)));
  const bound = limited?.maxMinutes ?? section.maxTaskMinutesOnTurnLimited;
  const measured = limited && minutes === null && typeof task.measured === 'function' ? task.measured(route) : null;
  const fits = minutes === null ? measuredFits(measured, bound) : minutes <= bound;
  if (limited && !fits) {
    out.push('route-turn-limited');
    if (measured) out.push(durationNote(measured));
  }
  for (const r of section.contentRefusal) {
    if (r.client !== route.client || r.providers && io.id(route.provider) && !r.providers.includes(route.provider)
        || !familyMatch(r.families, route)) continue;
    if (r.roles && !r.roles.includes(role)) continue;
    if (r.dimensions.some(d => dims.includes(d))) out.push('route-content-refusal');
  }
  return [...new Set(out)];
}

// The measured seats show that the work fits only when all of them do: the 90th percentile is under the bound, and so is the tail,
// which is the longest seat of any outcome with no seat stopped by the limit of the route. A percentile under the bound with a
// seat over it, a seat the limit cut, or an answer that names no tail is no such proof, and the route stays refused.
const measuredFits = (m, bound) => Number.isFinite(m?.minutes) && m.minutes < bound && tailFits(m, bound);
const tailFits = (m, bound) => Number.isFinite(m.longest) && m.longest < bound && m.stopped === 0;
const durationNote = m => m.minutes === null || m.minutes === undefined ? `duration-unknown-${m.seats}-measured-seats`
  : `duration-measured-p90-${Math.ceil(m.minutes)}m-max-${Number.isFinite(m.longest) ? `${Math.ceil(m.longest)}m` : 'unknown'}-${m.stopped ? `${m.stopped}-stopped-` : ''}${m.seats}-seats`;

// A provider refusal answer: the provider's own opening statement refuses the
// task on content grounds. It is NO_VERDICT, never a pass, beside any verdict
// line. Only the first non-empty line is the provider's position, and only the
// provider's voice counts there (I refuse; your or this request was flagged; our
// policy): a report that describes a checked fixture, or quotes a refusal deeper
// in its body, is not one.
const REFUSAL = [
  /^(?:i['\u2019]m sorry|sorry)[,.]? (?:but )?i (?:can(?:no|['\u2019])t|won['\u2019]t|am unable to) /i,
  /^i (?:can(?:no|['\u2019])t|won['\u2019]t|am unable to) (?:help|assist|comply|provide|review|do|perform)\b/i,
  /^(?:your|this) (?:request|message|prompt|input|content|query|conversation) (?:was|has been|is|may be|might be) flagged (?:as|for) (?:potentially )?(?:harmful|violating|unsafe)/i,
  /^[^\n]{0,200}\bviolat\w* our (?:usage|content) polic/i,
];
function providerRefusal(input) {
  const text = typeof input === 'string' ? input : input instanceof Uint8Array ? Buffer.from(input).toString('utf8') : '';
  const opening = text.replace(/^\uFEFF/, '').trimStart().split('\n', 1)[0].slice(0, 400);
  return REFUSAL.some(r => r.test(opening));
}

function durationEstimate(rows) {
  const times = new Map();
  for (const {seconds, censored} of rows) {
    if (!Number.isFinite(seconds) || seconds < 0 || typeof censored !== 'boolean') continue;
    const time = times.get(seconds) || {completed:0, censored:0};
    time[censored ? 'censored' : 'completed']++;
    times.set(seconds,time);
  }
  const n = [...times.values()].reduce((total, t) => total+t.completed+t.censored,0);
  let atRisk = n, segmentRisk = n, segmentSurvival = 1, p50 = null, p90 = null, censored = 0;
  for (const [seconds,t] of [...times.entries()].sort(([a],[b]) => a-b)) {
    // At a tie, completions still include all the seats censored at that time in the risk set.
    // Between censorings the product telescopes, so exact uncensored ranks use one division.
    const survival = segmentSurvival * ((atRisk-t.completed)/segmentRisk);
    if (survival <= 0.5+Number.EPSILON) p50 ??= seconds;
    if (survival <= 0.1+Number.EPSILON) p90 ??= seconds;
    atRisk -= t.completed+t.censored;
    censored += t.censored;
    if (t.censored) {
      segmentRisk = atRisk;
      segmentSurvival = survival;
    }
  }
  return {method:'kaplan-meier/1', n, censored, p50, p90};
}

const MIN_DURATION_SAMPLES = 5;
module.exports = { FILE, load, validate, reasons, durationNote, providerRefusal, durationEstimate, MIN_DURATION_SAMPLES };
