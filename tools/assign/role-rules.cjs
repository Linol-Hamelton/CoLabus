'use strict';
// The owner's STARTING role rules as data (tools/assign/role-rules.json; the owner's rules for the start of the assignment layer): which
// executor may take which role. A starting rule is an owner statement of eligibility for a role: a route it names is
// eligible for that role even where a benchmark floor would remove it, and a route it does not name is not eligible
// for that role. The permanent rules (a certifier is never of the author family; subscriptions first) stay where they
// are. After the activation window the measured outcomes move the order: measuredOrder.enabled, off until an owner act.
// The bars say when an executor is good enough for a class of task; a good-enough cheaper one is advised first.
// routePriority names the primary of the two lists of a launch, the owner list and the kernel list: owner (the default)
// or kernel (tools/assign/choice-list.cjs advise).
const fs = require('node:fs');
const path = require('node:path');
const ids = require('../../.ai/bin/lib/model-identity.cjs');
const FILE = 'tools/assign/role-rules.json';
const ROLES = ['implementer', 'fixer', 'architect', 'reviewer', 'certifier'];
const KINDS = ['all', 'evidence', 'merge-data', 'merge-docs', 'docs', 'pin-review', 'fix', 'work'];
const PAYMENTS = ['free', 'local', 'subscription', 'api'];
const ROUTE_PRIORITIES = ['owner', 'kernel'];
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
// The kind of payment of a bank billing value (read by the list of five as well).
const PAYMENT_OF = Object.freeze({ free: 'free', 'free-nim': 'free', local: 'local', subscription: 'subscription', 'subscription-pool': 'subscription',
  'token-plan': 'subscription', api: 'api', 'api-key': 'api', paid: 'api' });
const fail = () => { throw Object.assign(Error('role-rules-invalid'), { code: 'role-rules-invalid' }); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const prose = v => typeof v === 'string' && v.trim().length > 0;
const ident = v => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/+~-]{0,159}$/.test(v);
const list = (v, ok) => Array.isArray(v) && v.length > 0 && v.every(ok) && new Set(v).size === v.length;
const keys = (o, allowed, required = allowed) => object(o) && Object.keys(o).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(o, k));
const share = v => Number.isFinite(v) && v >= 0 && v <= 1;

function validate(doc) {
  if (!keys(doc, ['schema', 'source', 'phase', 'routePriority', 'kernelChildAuthors', 'measuredOrder', 'rules', 'bars', 'permanent'], ['schema', 'source', 'phase', 'measuredOrder', 'rules', 'bars', 'permanent'])
      || doc.schema !== 'assign-role-rules/1' || !prose(doc.source) || doc.phase !== 'starting' || !list(doc.permanent, prose)
      || doc.routePriority !== undefined && !ROUTE_PRIORITIES.includes(doc.routePriority)) fail();
  if (Object.hasOwn(doc, 'kernelChildAuthors')) {
    const authors = doc.kernelChildAuthors;
    if (!Array.isArray(authors) || !authors.length) fail();
    const seen = new Set();
    for (const entry of authors) {
      if (!keys(entry, ['client', 'model', 'minEffort']) || !ident(entry.client) || !ident(entry.model)
          || !EFFORTS.includes(entry.minEffort)) fail();
      const key = JSON.stringify([entry.client, entry.model]);
      if (seen.has(key)) fail();
      seen.add(key);
    }
  }
  if (!keys(doc.measuredOrder, ['enabled', 'after', 'reason']) || typeof doc.measuredOrder.enabled !== 'boolean'
      || !prose(doc.measuredOrder.after) || !prose(doc.measuredOrder.reason)) fail();
  if (!Array.isArray(doc.rules) || new Set(doc.rules.map(r => r?.id)).size !== doc.rules.length) fail();
  for (const r of doc.rules) {
    if (!keys(r, ['id', 'roles', 'kinds', 'action', 'families', 'admit', 'reason'], ['id', 'roles', 'kinds', 'action', 'reason']) || !ident(r.id) || !prose(r.reason)
        || !list(r.roles, v => ROLES.includes(v)) || !list(r.kinds, v => KINDS.includes(v)) || !['off', 'admit'].includes(r.action)) fail();
    if (r.action === 'off' && (!list(r.families, v => ids.declaredFamily(v) !== 'UNKNOWN') || r.admit !== undefined)) fail();
    if (r.action === 'admit' && (r.families !== undefined || !Array.isArray(r.admit) || !r.admit.length)) fail();
    // An entry names a family, optionally a client, a model and a payment. A class entry (verified: bank) names every
    // route of a client with that payment whose identity the bank verifies; only such an entry may name the family any.
    for (const e of r.admit || []) {
      if (!keys(e, ['family', 'client', 'model', 'payment', 'verified'], ['family'])
          || (e.family === 'any' ? e.verified !== 'bank' : ids.declaredFamily(e.family) === 'UNKNOWN')
          || e.client !== undefined && !ident(e.client) || e.model !== undefined && !(ident(e.model) && e.client !== undefined)
          || e.payment !== undefined && !PAYMENTS.includes(e.payment)
          || e.verified !== undefined && (e.verified !== 'bank' || e.client === undefined || e.payment === undefined || e.model !== undefined)) fail();
    }
  }
  const b = doc.bars;
  if (!keys(b, ['source', 'classes', 'windowDays']) || !prose(b.source) || !Number.isInteger(b.windowDays) || b.windowDays < 1 || b.windowDays > 90
      || !Array.isArray(b.classes) || !b.classes.length || new Set(b.classes.map(c => c?.id)).size !== b.classes.length) fail();
  for (const c of b.classes) {
    if (!keys(c, ['id', 'roles', 'tiers', 'minSeats', 'minFinishedShare', 'minScore', 'reason'], ['id', 'roles', 'minSeats', 'minFinishedShare', 'minScore', 'reason'])
        || !ident(c.id) || !prose(c.reason) || !list(c.roles, v => ROLES.includes(v)) || c.tiers !== undefined && !list(c.tiers, v => Number.isInteger(v) && v >= 1 && v <= 9)
        || !Number.isInteger(c.minSeats) || c.minSeats < 1 || !share(c.minFinishedShare) || !share(c.minScore)) fail();
  }
  return doc;
}
// The rules of a repository root; a host without the role rules (neither this module nor its file) has no starting rule (every
// role is free). The file missing beside this module (the product ships the two together), unreadable or malformed refuses
// with a named code: a broken rules file is never read as a host without rules.
function load(root) {
  const file = path.join(path.resolve(root), FILE);
  if (!fs.existsSync(file)) {
    if (fs.existsSync(path.join(path.resolve(root), 'tools/assign/role-rules.cjs'))) throw Object.assign(Error('role-rules-missing'), { code: 'role-rules-missing' });
    return null;
  }
  try { return validate(JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { fail(); }
}
const familyOf = r => [r.family, r.maker, r.modelId, r.model].map(v => ids.declaredFamily(v)).find(v => v !== 'UNKNOWN')
  || [r.modelId, r.model].map(v => ids.canonicalFamily(v)).find(v => v !== 'UNKNOWN') || 'UNKNOWN';
// An entry names a route by its family, and by its client and exact model spelling when it gives them; an entry with a
// model is the owner's identity of that route, so the route takes the entry's family even where the kernel table has none.
// A class entry (verified: bank) names a route only when the bank verifies it: a bank billing of that payment and a model
// identity the catalog joined (a route row of the selection carries both only from a bank row); without them it names nothing.
const verifiedIn = (e, r) => typeof r.billing === 'string' && PAYMENT_OF[r.billing] === e.payment && typeof r.modelId === 'string' && r.modelId !== '';
const names = (e, r) => (e.client === undefined || e.client === r.client) && (e.model === undefined || e.model === r.model)
  && (e.verified !== 'bank' || verifiedIn(e, r))
  && (e.model !== undefined || e.family === 'any' || ids.declaredFamily(e.family) === familyOf(r));
const applies = (rule, role, kind) => rule.roles.includes(role) && (rule.kinds.includes('all') || rule.kinds.includes(kind));
// The verdict of the starting rules on one route for one role and round kind: off (an off rule names its family),
// named (the first admit rule of the role names it; rank is its place in that rule), not-named (the role has an admit rule
// that does not name it) or free (no admit rule for the role).
function verdict(doc, { role, kind = 'work' }, route) {
  if (!doc) return { state: 'free' };
  for (const rule of doc.rules) {
    if (rule.action !== 'off' || !applies(rule, role, kind)) continue;
    if (rule.families.some(f => ids.declaredFamily(f) === familyOf(route))) return { state: 'off', rule: rule.id };
  }
  const rule = doc.rules.find(r => r.action === 'admit' && applies(r, role, kind));
  if (!rule) return { state: 'free' };
  const rank = rule.admit.findIndex(e => names(e, route));
  return rank === -1 ? { state: 'not-named', rule: rule.id } : { state: 'named', rule: rule.id, rank, entry: rule.admit[rank] };
}
// The role verdict and the exact route constraint are independent inputs to TD-86.
function childAuthor(doc, route) {
  const role = verdict(doc, { role: 'implementer', kind: 'work' }, route);
  const entry = doc?.kernelChildAuthors?.find(e => e.client === route.client && e.model === route.model);
  const strength = !doc?.kernelChildAuthors ? 'missing list'
    : !entry ? 'route not listed'
    : !route.effort ? 'missing effort'
    : EFFORTS.indexOf(route.effort) < EFFORTS.indexOf(entry.minEffort) ? `requires effort ${entry.minEffort} or higher`
    : 'listed';
  return { ...role, strength };
}
// The routes the role rules name with their full identity (client and model) for one role and kind.
function namedRoutes(doc, role, kind = 'work') {
  const rule = doc?.rules.find(r => r.action === 'admit' && applies(r, role, kind));
  return rule ? rule.admit.filter(e => e.model !== undefined).map((e, i) => ({ ...e, rank: rule.admit.indexOf(e), rule: rule.id, order: i })) : [];
}
function barFor(doc, role, tier) {
  return doc?.bars.classes.find(c => c.roles.includes(role) && (!c.tiers || c.tiers.includes(tier))) || null;
}
// Good enough for the class: the measured outcomes of the route in this project reach the bar, or, while it has fewer counted seats than
// the class asks, its benchmark strength does. Enough counted seats under the share are the answer: no benchmark heals them.
function judge(bar, outcome, score) {
  if (!bar) return { state: 'unknown', basis: 'no-bar' };
  // An impossible outcome (finished above seats, negative or fractional counts) measures nothing.
  const possible = Boolean(outcome) && Number.isInteger(outcome.seats) && Number.isInteger(outcome.finished) && outcome.finished >= 0 && outcome.finished <= outcome.seats;
  const measured = possible && outcome.seats >= bar.minSeats;
  if (measured && outcome.finished / outcome.seats >= bar.minFinishedShare) return { state: 'met', basis: 'measured' };
  if (measured) return { state: 'below', basis: 'measured' };
  if (typeof score === 'number' && score >= bar.minScore) return { state: 'met', basis: 'benchmark' };
  if (typeof score === 'number') return { state: 'below', basis: 'benchmark' };
  return { state: 'unknown', basis: 'no-measure' };
}
// The primary list of the rules: their routePriority, else owner (the owner word, also for a host without role rules).
const routePriority = doc => doc?.routePriority || 'owner';
module.exports = { FILE, ROLES, KINDS, PAYMENTS, PAYMENT_OF, ROUTE_PRIORITIES, validate, load, verdict, childAuthor, namedRoutes, barFor, judge, familyOf, routePriority };
