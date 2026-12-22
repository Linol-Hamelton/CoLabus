'use strict';
// Host-owned declaration, shared by every launcher using launch-intake. Never cached.
const path = require('node:path');
const fs = require('node:fs');
const policy = require('./selection-policy.cjs');
const ownerClasses = require('./owner-classes.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const FILE_REPO = path.resolve(__dirname, '../..');
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel === '' || !rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel);
};
// Resolve the operator checkout from Git's on-disk topology without spawning a
// helper on absent/off launches. Never derive authority from the task worktree.
function hostRoot(repo = FILE_REPO) {
  let git = path.join(repo, '.git');
  const st = fs.lstatSync(git);
  if (st.isSymbolicLink()) throw Error('mode-host-invalid');
  if (st.isFile()) {
    if (st.size > 4096) throw Error('mode-host-invalid');
    const m = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(git, 'utf8'));
    if (!m) throw Error('mode-host-invalid');
    git = path.resolve(repo, m[1]);
    const common = path.join(git, 'commondir');
    if (fs.statSync(common).size > 4096) throw Error('mode-host-invalid');
    git = path.resolve(git, fs.readFileSync(common, 'utf8').trim());
  } else if (!st.isDirectory()) throw Error('mode-host-invalid');
  if (path.basename(git) !== '.git') throw Error('mode-host-invalid');
  return fs.realpathSync(path.dirname(git));
}
function resolveFile(worktree, configured, env = process.env) {
  try {
    const host = hostRoot();
    const file = configured ?? env.COLABUS_ASSIGNMENT_MODE_FILE ?? path.join(host, '.ai/runtime/assignment-mode.json');
    if (typeof file !== 'string' || !path.isAbsolute(file)) return null;
    const g = safe.realInside(path.parse(file).root, file, { refuseHardlinks: true });
    if (!g.ok || worktree && inside(fs.realpathSync(worktree), g.real) && fs.realpathSync(worktree) !== host) return null;
    // An explicit path may be outside Git, or in the main host's runtime. It
    // cannot borrow another package checkout's declaration either.
    for (let dir = path.dirname(g.real); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git'))) {
        if (dir !== host || !inside(path.join(host, '.ai/runtime'), g.real)) return null;
        break;
      }
      if (dir === path.dirname(dir)) break;
    }
    return g.real;
  } catch { return null; }
}
const CLASS = /^(implementer|fixer|reviewer|certifier|critic|researcher|drafter|synthesiser|architect):[AB]:T[1-9]$/;
const KEYS = ['schema', 'mode', 'declaredBy', 'declaredAt', 'expiresAt', 'assignClasses'];
function validate(value, now = Date.now()) {
  const timestamp = s => typeof s === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/.test(s)
    && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== KEYS.length
      || KEYS.some(k => !Object.hasOwn(value, k)) || value.schema !== 'assignment-mode/1'
      || !['off', 'advise', 'assign'].includes(value.mode)
      || typeof value.declaredBy !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value.declaredBy)
      || !timestamp(value.declaredAt) || !timestamp(value.expiresAt) || !Number.isFinite(now)
      || Date.parse(value.declaredAt) > now || Date.parse(value.expiresAt) <= now
      || Date.parse(value.expiresAt) <= Date.parse(value.declaredAt)
      || !Array.isArray(value.assignClasses) || value.assignClasses.length > 200
      || !value.assignClasses.every(c => typeof c === 'string' && CLASS.test(c))
      || new Set(value.assignClasses).size !== value.assignClasses.length) throw new Error('mode-invalid');
  return value;
}
function read(file, now = Date.now(), options = {}) {
  let expiry = null;
  try {
    if (file === null) throw Error('mode-disabled');
    file = resolveFile(options.worktree, file, options.env);
    // An absent host declaration must not start the guarded reader's helper.
    // Existing files still go through the full link, identity and text checks.
    if (!file || !fs.existsSync(file)) throw new Error('mode-absent');
    const doc = policy.readInput(file, 'assignment-mode');
    expiry = doc.obj?.expiresAt;
    // Advice remains a v1 view. A v2 owner act grants execution only to ASSIGN-ALL,
    // never to the legacy executor, including when its declared mode is assign.
    if (doc.obj?.schema === 'assignment-mode/2') {
      const v2 = require('./assign-all-schema.cjs').validateMode2(doc.obj);
      const projected = Object.fromEntries(KEYS.map(k => [k, v2[k]]));
      projected.schema = 'assignment-mode/1';
      projected.mode = v2.mode === 'off' ? 'off' : 'advise';
      projected.assignClasses = [];
      return { ...validate(projected, now), reason: 'mode-v2-advice', sha256: doc.sha256 };
    }
    return { ...validate(doc.obj, now), reason: Date.parse(expiry) - now <= 86400000 ? 'mode-expiring' : 'mode-declared', sha256: doc.sha256 };
  } catch (e) {
    return { schema: 'assignment-mode/1', mode: 'off', declaredBy: null, declaredAt: null,
      expiresAt: null, assignClasses: [], reason: Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) <= now ? 'mode-expired'
        : e.message === 'mode-absent' ? 'mode-absent' : e.message === 'mode-disabled' ? 'mode-disabled' : 'mode-missing-or-invalid', sha256: null };
  }
}
const taskClass = frame => `${frame.role}:${frame.riskClass}:${frame.tier}`;
// This is eligibility, not launch authority. The launcher must still reserve and
// recheck the selected route. No fallback ladder may pass this boundary.
// ownerClass: a class of the owner's declaration that owner-classes.cjs recognised for this launch while the
// declaration is on (null otherwise). It replaces only the task-class list and, for a low-risk reader, the
// certifier refusal; the factor, decision, quota, score and coverage gates below apply to it unchanged.
function eligibility(mode, frame, decision, ownerExplicit = false, ownerClass = null) {
  if (ownerExplicit) return { status: 'owner-choice', reason: 'owner-explicit-choice' };
  const refuse = reason => ({ status: 'needs-operator-choice', reason });
  const owner = typeof ownerClass === 'string' ? ownerClass : null;
  if (frame.role === 'certifier') {
    if (owner !== 'low-risk-reader') return refuse('certifier-auto-assignment-disabled');
  }
  if (mode.mode !== 'assign') return refuse('mode-not-assign');
  if (owner === null) {
    if (!mode.assignClasses.includes(taskClass(frame))) return refuse('class-not-enabled');
  }
  const known = owner === null ? frame.unknown : frame.unknown.filter(f => !ownerClasses.ALLOWED_UNKNOWN.includes(f));
  if (!frame.riskKnown || known.length || !policy.FACTORS.every(k => Number.isInteger(frame.complexity[k])
      && frame.complexity[k] >= 0 && frame.complexity[k] <= 2)) return refuse('task-factors-unknown');
  if (!decision || decision.source !== 'selection' || decision.selectionFallback || decision.status !== 'ASSIGNED'
      || decision.assignments?.length !== 1) return refuse('assignment-refused');
  if (decision.classification?.features?.some(f => f.value === null || f.reason === 'unknown-caution')) return refuse('assignment-factors-unknown');
  // An unknown cheaper route kind or task kind in the money order is an unknown, never a guess.
  if (decision.routeOrder?.cautions?.length) return refuse('route-order-caution');
  if (decision.assignments[0].quota?.status !== 'allow') return refuse('quota-unverified');
  // A paid route never takes part in an owner class without its own owner permission: only the free and the
  // subscription groups of the kernel cost order; an unknown billing ranks as paid.
  if (owner !== null && require('../../.ai/bin/lib/selection-owner.cjs').billingRank(decision.assignments[0]) > 1) return refuse('paid-or-unknown-billing');
  // Assign needs the task profile covered: a route without a strength, with a
  // profile dimension missing or served only by the class-registry view stays
  // the operator's choice (advise still recommends it). A score is a unit value
  // (a weighted strength in [0, 1]); anything else is unknown, never a number.
  const chosen = decision.assignments[0];
  if (typeof chosen.score !== 'number' || !Number.isFinite(chosen.score) || chosen.score < 0 || chosen.score > 1
      || chosen.reasons?.includes('score-unknown')) return refuse('score-unknown');
  if (!Array.isArray(chosen.dimensionGaps) || chosen.dimensionGaps.length || chosen.provisional !== false) return refuse('profile-coverage-incomplete');
  return { status: 'requires-route-recheck', reason: 'eligibility-only' };
}
module.exports = { read, validate, eligibility, taskClass, hostRoot, resolveFile,
  get DEFAULT() { return resolveFile(undefined, undefined, {}); } };
