'use strict';
const path = require('node:path');
const fs = require('node:fs');
const realPath = require('../lib/real-path.cjs');
const temp = require('../lib/run-temp.cjs');
const base = require('../../../tools/operator-knowledge/probe.cjs');
const clients = require('./clients.cjs');
const served = require('../../../docs/ops/served-model.cjs');
const launchConfig = require('../../../tools/operator-knowledge/launch-config.cjs');
// The reasons the base chain names before a known account error, in its order (reduceOutput): the error replaces only
// a success or a later reason, so a recognised quota keeps its class and resetAt.
const BEFORE_KNOWN = Object.freeze(['TIMEOUT', 'SPAWN_FAILED', 'QUOTA_EXHAUSTED', 'PLAN_EXPIRED', 'ACCOUNT_ERROR', 'PAYMENT_OVERDUE', 'NO_CREDITS']);

// The answer grammar, Kimi decorations and the Kimi stream-json form included, belongs to
// tools/operator-knowledge/probe.cjs; this wrapper only adds the served-model proof.
function reduce(route, result, log = '', proof = null) {
  const raw = `${result.stdout || ''}\n${result.stderr || ''}\n${log}`;
  const fallback = route.client === 'vibe' && /(?:active[_ ]model|model).{0,180}(?:not configured|not found|unknown|does not exist).{0,240}(?:fall(?:ing)? back|fallback|default)/is.test(raw);
  let reduced = base.reduceOutput(result, false, route.client);
  if (route.client === 'mimo' && reduced.ok) {
    const lines = String(result.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.some(s => s !== 'OK' && !/^> build - [A-Za-z0-9._:/-]+$/.test(s)) || lines.filter(s => s === 'OK').length !== 1) reduced = { ok: false, reason: 'NO_ANSWER' };
  }
  // The measured account errors (one table in the base) exit zero; one in stdout, stderr or this call's log is never a success.
  const known = base.knownAccountError(raw);
  if (known && !BEFORE_KNOWN.includes(reduced.reason)) reduced = { ok: false, reason: known };
  let servedModel = null, source = 'none', match = 'unknown';
  // The shared reader enforces strict UTF-8, guarded file identity, unique JSON keys and
  // the client model allow-list (PROTO-DEC-0209/0215). No second positive proof parser.
  if (proof?.servedModel && ['codex', 'vibe'].includes(route.client)) {
    servedModel = proof.servedModel;
    source = route.client === 'vibe' ? 'client-export' : 'client-banner';
    match = proof.match;
  }
  if (fallback) { source = 'vibe-fallback-warning'; match = false; }
  if (match === false) reduced = { ok: false, reason: 'WRONG_SERVED_MODEL' };
  return { ...reduced, servedModel, source, match };
}

function run(route, resolved, env, home, deps = {}) {
  const at = new Date(deps.now ?? Date.now()).toISOString();
  // A scarce route (claude, codex) is launch-only: a probe would spend its limit, so this entry never starts one.
  if (route && base.isScarce(route.client)) return { ok: null, reason: 'SCARCE_LIMIT', at, servedModel: null, source: 'none', match: 'unknown' };
  let config;
  try {
    config = deps.launchConfig || (deps.execute || deps.spawn ? { policy: {}, registry: {} } : launchConfig.load(deps.repoRoot));
    if (route) route = launchConfig.resolve(route, config);
  } catch { return { ok: false, reason: 'ROUTE_INVALID', at, servedModel: null, source: 'none', match: 'unknown' }; }
  const cmd = base.probeCommand(route, base.TIMEOUT_MS, config);
  if (!cmd) return { ok: null, reason: 'NO_PROBE_COMMAND', at, servedModel: null, source: 'none', match: 'unknown' };
  if (!resolved) return { ok: false, reason: 'SPAWN_FAILED', at, servedModel: null, source: 'none', match: 'unknown' };
  const root = base.resolveProbeTemp(env);
  const dir = (deps.makeDir || base.makeProbeDir)(root);
  if (!dir) return { ok: false, reason: 'temp-unavailable', at, servedModel: null, source: 'none', match: 'unknown' };
  let rootReal = null, original = null, answer;
  try { rootReal = realPath.realPathSync(root); original = fs.lstatSync(dir, { bigint: true }); } catch { /* cleanup refuses unknown identity */ }
  try {
    const logPath = path.join(home, '.vibe/logs/vibe.log');
    // Read only bytes appended during this call, never a prior launch's warning.
    const read = deps.read || clients.read;
    const before = route.client === 'vibe' ? read(logPath) : '';
    const args = route.client === 'vibe' ? [...cmd.args, '--output-dir', dir] : cmd.args;
    const childEnv = { ...env, TEMP: dir, TMP: dir };
    const result = (deps.execute || clients.execute)(resolved, args, childEnv, dir, deps.spawn, base.TIMEOUT_MS, true);
    const after = route.client === 'vibe' ? read(logPath) : '';
    // Rotation or truncation is not attributable to this call.
    const log = after.startsWith(before) ? after.slice(before.length) : '';
    const proof = ['vibe', 'codex'].includes(route.client) ? (deps.derive || served.deriveForLaunch)({ client: route.client, model: route.model, args,
      env: childEnv, stdout: result.stdout, stderr: result.stderr, exportDir: dir, workdir: dir }) : null;
    answer = { ...reduce(route, result, log, proof), at };
    return answer;
  } finally {
    const cleanup = settleProbe(dir, root, rootReal, original);
    if (!['removed', 'gone'].includes(cleanup.action)) {
      if (answer) answer.cleanup = cleanup;
      else process.emitWarning(`probe temp cleanup ${cleanup.action}: ${cleanup.reason}`, { code: 'PROBE_TEMP_CLEANUP' });
    }
  }
}

function settleProbe(dir, root, rootReal, original) {
  const refuse = reason => ({ action: 'refused', reason });
  try {
    const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
    try {
      if (!rootReal || !original || !same(rootReal, realPath.realPathSync(root))) return refuse('probe-root-changed-or-unproven');
    } catch {
      return refuse('probe-root-changed-or-unproven');
    }
    const current = fs.lstatSync(dir, { bigint: true });
    if (current.dev !== original.dev || current.ino !== original.ino) return refuse('probe-directory-changed');
    // settleRunTemp checks the prefix, plain directory and real containment again;
    // its tree walker unlinks nested junctions without entering their targets.
    const result = temp.settleRunTemp({ ok: true, dir, root: rootReal, prefix: 'ok-probe-' });
    return { action: result.action, reason: result.reason };
  } catch (error) {
    return error.code === 'ENOENT' ? { action: 'gone', reason: null } : refuse(`probe-path-unproven:${error.code || 'unknown'}`);
  }
}
module.exports = { BEFORE_KNOWN, reduce, run, isScarce: base.isScarce, QUESTION: base.QUESTION };
