'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const F = require('./files.cjs');
const { run } = require('./process.cjs');
// The client's own print is the one proof of the model that answered, and both readers of it are the shared ones.
// A launch that did not complete proves nothing, whatever its streams already name.
function servedProof(route, inv, r, launch) {
  const none = reason => ({ match: false, source: 'none', reason });
  if (r.reason !== 'exit' || r.exitCode !== 0) return none('launch did not complete: ' + (r.reason === 'exit' ? 'exit ' + r.exitCode : r.reason));
  try {
    const context = { ...launch, client: route.client, model: route.model, requestedModel: route.model, args: inv.args, env: inv.env, stdout: r.stdout, stderr: r.stderr };
    const proof = require('../operator/client-proof.cjs').derive(context);
    // The envelope reader of claude collects names; the launch derivation asks for exactly one result record. Both must agree.
    const strict = () => require('../../docs/ops/served-model.cjs').deriveForLaunch(context);
    if (proof.match === true && (route.client !== 'claude' || strict().match === true)) return { match: true, source: proof.source, reason: null };
    // A name the client printed is repeated only when the allow-list of the client accepts it; a refused id is never printed and never stored.
    if (proof.match !== true && typeof proof.servedModel === 'string') {
      return require('../../docs/ops/served-model.cjs').allowedModel(route.client, proof.servedModel, context) === null ? none('model not in allow-list')
        : { match: false, source: proof.source, reason: 'another model: ' + proof.servedModel };
    }
    // The envelope reader answers claude without a reason; the launch derivation names it.
    return none(proof.reason || strict().reason || 'conflicting client records');
  } catch { return none('derivation failed'); }
}
// A route bound by the host registry names the native client only. The seat builder also asks for the identity of the
// launch; it is the same for every card, so a complete declaration of the operator still replaces it.
const SEAT = 'micro-task';
const IDENTITY = Object.freeze({ id: SEAT, stream: SEAT, branch: SEAT, worktree: SEAT, report: `docs/reviews/${SEAT}.md`,
  identity: 'micro-task-author', family: 'unknown', instructions: 'Execute the sealed card.',
  lineage: { author: 'micro-task-author', operator: 'route-coordinator', fixers: [], preReviewers: [] } });
// A client prints its whole event stream with the files it reads. Of 1942 streams kept from real seats (2026-12-28) 1049 passed
// 200000 bytes and the largest had 23 MB. The complete streams are needed for model proof and client error records.
const CLIENT_OUTPUT_BYTES = 32 * 1024 * 1024;
function quotaFailure(client, result) {
  const { errorRecords } = require('../../.ai/bin/accounting/lib/quota-reset.cjs');
  const messages = errorRecords(client, result);
  // Some clients print only a plain terminal diagnostic. Never search the transcript for quota words.
  const stderr = result.stderr.toString('utf8').trimEnd();
  const last = stderr.slice(stderr.lastIndexOf('\n') + 1);
  return messages.some(r => r.status === 429 || /\b(?:quota|rate.?limit|usage limit|too many requests)\b/i.test(r.message)) ||
    /^(?:error:\s*)?(?:usage limit reached|quota (?:exceeded|exhausted)|rate.?limit exceeded|too many requests)\b/i.test(last);
}
async function subscription(ctx, route, context = {}) {
  // Native CLIs edit a proposal directory, not the target checkout. Only the
  // guarded publisher below can transfer a proposal to the checkout.
  const stage = F.mkdir(ctx.root, `.ai/runtime/exec-proposals/${crypto.randomUUID()}`);
  const inputs = { ...ctx.hints, ...ctx.before };
  for (const [p, text] of Object.entries(inputs)) if (text !== null) F.write(stage, p, text);
  const prompt = 'executor-task.md';
  if (Object.hasOwn(inputs, prompt)) return 'invalid-card';
  const task = `Execute this micro-task by editing ONLY writeScope files in this proposal directory. Do not commit. Do not create a report file. The harness runs the trusted acceptance after validating and publishing your proposal. No other directory is a write target. Return a short note.\n${JSON.stringify(ctx.card)}\nPrior failures: ${ctx.notes || ''}\n`;
  F.write(stage, prompt, task);
  if (Buffer.byteLength(task) > ctx.budget.tokens) return 'token-budget';
  const contract = { ...structuredClone(IDENTITY), sha: ctx.card.base, ...route.contract, route: route.contract?.route, role: 'author', sealed: false };
  if (route.effort && route.effort !== 'unknown') contract.route = { ...contract.route, effort: route.effort };
  // Reuse the public seat command builder; there is no second CLI flag table.
  const inv = require('../operator/seats.cjs').invocation(contract, path.join(stage, prompt), stage, {
    ...context, repo: ctx.root, env: ctx.env, seatMcp: { mode: 'none', list: [], notes: [] },
  });
  let visited = 0;
  function inventory(dir, prefix = '', files = Object.create(null)) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix + entry.name;
      if (++visited > 1000 || entry.isSymbolicLink()) F.fail('scope-violation');
      if (entry.isDirectory()) inventory(path.join(dir, entry.name), rel + '/', files);
      else files[rel] = F.read(stage, rel);
    }
    return files;
  }
  // The trusted builder may create native client configuration in runtime.
  // It becomes an immutable input too; client-created paths remain refused.
  const baseline = inventory(stage), startedAt = new Date().toISOString();
  const r = await run(inv.command, inv.args, { cwd: inv.cwd, env: inv.env, timeoutMs: ctx.remaining(), maxBytes: CLIENT_OUTPUT_BYTES });
  ctx.result.turns = 1;
  ctx.result.servedProof = servedProof(contract.route, inv, r, { startedAt, endedAt: new Date().toISOString(), workdir: inv.cwd, root: ctx.root, registry: context.registry });
  // The ledger keeps the model string of the route; a proof that does not name it leaves the model unknown.
  ctx.result.actualModel = ctx.result.servedProof.match ? route.contract.route.model : null;
  // Native CLIs do not expose a uniform token/turn meter; never invent usage.
  ctx.result.tokens = { prompt: null, completion: null, total: null };
  ctx.result.metering = 'client-unavailable';
  // Requested effort is not a measurement of what the client actually served.
  ctx.result.observedEffort = 'unknown';
  if (r.reason === 'exit' && r.exitCode !== 0 && quotaFailure(contract.route.client, r)) return 'endpoint-http-429';
  if (r.reason !== 'exit') return r.reason;
  if (r.exitCode !== 0) return 'client-failed';
  visited = 0;
  const after = inventory(stage);
  if (Object.keys(after).some(p => !Object.hasOwn(baseline, p) && !ctx.card.writeScope.includes(p))) F.fail('scope-violation');
  for (const [p, old] of Object.entries(baseline)) if (!ctx.card.writeScope.includes(p) && after[p] !== old) F.fail('scope-violation');
  const proposal = F.snapshot(stage, ctx.card.writeScope);
  if (Object.entries(proposal).some(([p, v]) => v === null && ctx.before[p] !== null)) return 'invalid-proposal';
  if (!F.unchanged(ctx.root, ctx.before)) return 'concurrent-change';
  for (const [p, text] of Object.entries(proposal)) if (text !== ctx.before[p]) ctx.write(p, text);
  return ctx.finish();
}
module.exports = { subscription };
