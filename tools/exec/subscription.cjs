'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const F = require('./files.cjs');
const { run } = require('./process.cjs');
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
  const contract = { ...route.contract, route: route.contract?.route, role: 'author', sealed: false };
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
  const baseline = inventory(stage);
  const r = await run(inv.command, inv.args, { cwd: inv.cwd, env: inv.env, timeoutMs: ctx.remaining(), maxBytes: 200000 });
  ctx.result.turns = 1;
  // Native CLIs do not expose a uniform token/turn meter; never invent usage.
  ctx.result.tokens = { prompt: null, completion: null, total: null };
  ctx.result.metering = 'client-unavailable';
  // Requested effort is not a measurement of what the client actually served.
  ctx.result.observedEffort = 'unknown';
  if (r.reason === 'exit' && r.exitCode !== 0 && /(?:quota|rate.?limit|usage limit|too many requests)/i.test(r.output)) return 'endpoint-http-429';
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
