'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hostLease = require('./host-lease.cjs');
const F = require('./files.cjs');
const endpoints = require('./endpoints.cjs');
const { run } = require('./process.cjs');
const contract = require('../../.ai/bin/lib/plan-contract.cjs');
const { token } = require('../route/card.cjs');
const DEFAULTS = Object.freeze({ turns: 12, tokens: 32000, outputTokens: 4096, timeoutMs: 1500000, requestMs: 120000 });
function budgetOf(value = {}) {
  if (Object.keys(value).some(k => !Object.hasOwn(DEFAULTS, k))) F.fail('invalid-budget');
  const budget = { ...DEFAULTS, ...value };
  for (const [k, max] of Object.entries({ turns: 12, tokens: 1000000, outputTokens: 32000, timeoutMs: 1800000, requestMs: 600000 })) {
    if (!Number.isSafeInteger(budget[k]) || budget[k] < 1 || budget[k] > max) F.fail('invalid-budget');
  }
  return budget;
}
async function execute({ root, card, route, registryFile, budget: limits, env = process.env, notes = '', clientContext, deferAcceptance = false } = {}) {
  const started = Date.now();
  const result = { schema: 'micro-task-result/1', task: typeof card?.id === 'string' ? card.id : null,
    route: typeof route?.id === 'string' ? route.id : null, model: null,
    tokens: { prompt: 0, completion: 0, total: 0 }, metering: 'conservative-byte-bound',
    seconds: 0, turns: 0, calls:0, exitReason: 'invalid-input', diff: '', violations: [], acceptance: [] };
  let ctx, lease = null;
  try {
    if (typeof root !== 'string' || !path.isAbsolute(root) || !token(route?.id) ||
        !['local', 'subscription'].includes(route.type) || route.billing !== route.type || typeof notes !== 'string' || notes.length > 8000 || typeof deferAcceptance !== 'boolean') F.fail('route-refused');
    root = fs.realpathSync(root);
    const budget = budgetOf(limits);
    F.validateCard(root, card);
    contract.assertExecutableCard(card, undefined, { extended: deferAcceptance });
    budget.tokens = Math.min(budget.tokens, card.budget.tokens ?? budget.tokens);
    budget.timeoutMs = Math.min(budget.timeoutMs, card.budget.minutes * 60000);
    const before = F.snapshot(root, card.writeScope);
    const expected = { ...before };
    const protectedFiles = F.snapshot(root, card.protected);
    const hints = F.snapshot(root, [...new Set([...(card.readHints || []), ...card.protected])]);
    const readable = new Set([...card.writeScope, ...Object.keys(hints)]);
    ctx = { root, card, budget, result, before, hints, env, notes,
      remaining: () => Math.max(0, budget.timeoutMs - (Date.now() - started)),
      read(p) { if (!readable.has(p)) { result.violations.push({ tool: 'read_file', path: typeof p === 'string' ? p.slice(0, 240) : null }); F.fail('scope-violation'); } return F.read(root, p); },
      write(p, content) {
        if (!card.writeScope.includes(p) || card.protected.includes(p)) {
          result.violations.push({ tool: 'write_file', path: typeof p === 'string' ? p.slice(0, 240) : null }); F.fail('scope-violation');
        }
        if (F.read(root, p) !== expected[p]) F.fail('concurrent-change');
        F.write(root, p, content);
        expected[p] = content;
      },
      async accept() {
        if (ctx.remaining() <= 0) F.fail('timeout');
        if (deferAcceptance) return { exitCode: null, reason: 'pending-immutable-gate' };
        const [cmd, ...args] = card.acceptance[0].argv;
        // The card is owner/coordinator input; the model cannot replace argv.
        const r = await run(cmd, args, { cwd: root, env, timeoutMs: Math.min(ctx.remaining(), card.acceptance[0].timeoutS * 1000) });
        const accepted = { exitCode: r.exitCode, reason: r.reason };
        result.acceptance.push(accepted);
        if (!F.unchanged(root, protectedFiles)) F.fail('scope-violation');
        if (r.reason === 'timeout') F.fail('timeout');
        return accepted;
      },
      async finish() {
        if (!F.unchanged(root, protectedFiles)) return 'scope-violation';
        if (!F.patch(before, F.snapshot(root, card.writeScope))) return 'empty-diff';
        if (deferAcceptance) return 'pending';
        const accepted = await ctx.accept();
        return accepted.reason === 'exit' && accepted.exitCode === 0 ? 'accepted' : 'acceptance-fail';
      },
    };
    if (route.type === 'local') {
      if (typeof registryFile !== 'string') F.fail('invalid-registry');
      let first;
      ctx.endpoint = () => {
        const doc = endpoints.load(registryFile);
        const e = doc.endpoints.find(e => e.id === route.id);
        if (!e) F.fail('route-refused');
        if (e.released || doc.endpoints.some(other => other.host === e.host && other.released)) F.fail('host-released');
        if (!endpoints.available(e)) F.fail('schedule-unavailable');
        if (first && JSON.stringify({ ...first, released: false }) !== JSON.stringify({ ...e, released: false })) F.fail('registry-changed');
        return e;
      };
      first = ctx.endpoint();
      result.model = first.model;
      lease = hostLease.acquire(first, {task:card.id, checkout:root});
      // Another checkout may have changed the loaded model since our last lease.
      ctx.activeProfile = undefined;
      const reason = await require('./local.cjs').local(ctx);
      result.exitReason = reason;
    } else {
      result.model = route.contract?.route?.model || null;
      result.actualModel = null;
      // Only a named subscription declaration may enter the native CLI path.
      if (!route.contract || ['deepseek', 'openrouter', 'odirouter', 'vercel', 'cloudflare'].includes(route.contract.route?.client)) F.fail('route-refused');
      result.exitReason = await require('./subscription.cjs').subscription(ctx, route, clientContext);
    }
  } catch (e) {
    const code = typeof e.code === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(e.code) ? e.code : 'executor-error';
    result.exitReason = code;
    if (['host-busy','lease-error','invalid-tool'].includes(code)) result.nextAction = {actor:'operator',
      resumeAction:code === 'invalid-tool' ? 'read the current file and supply exactly one matching edit context' :
        'wait for the physical host owner to release; explicitly reconcile crashed or changed reservations before retrying'};
    if (code === 'scope-violation' && !result.violations.length) result.violations.push({ tool: 'guard', path: null });
  } finally {
    if (lease) { try { lease.release(); } catch { result.exitReason = 'lease-error'; } }
    if (ctx) {
      try { result.diff = F.patch(ctx.before, F.snapshot(ctx.root, ctx.card.writeScope)); }
      catch { result.exitReason = 'scope-violation'; }
    }
    result.seconds = (Date.now() - started) / 1000;
  }
  contract.outcomeOf(result.exitReason);
  result.rawOutcome = result.exitReason;
  if (ctx) {
    result.calls = result.turns;
    try { result.usage = contract.usageOf(result, card.budget).usage; }
    catch { if (result.exitReason === 'accepted') result.exitReason = result.rawOutcome = 'budget-exhausted'; }
  }
  return result;
}
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  (async () => {
    const args = process.argv.slice(2), opts = {};
    if (args.length % 2) F.fail('invalid-input');
    for (let i = 0; i < args.length; i += 2) {
      if (!['--root', '--card', '--route', '--endpoints', '--budget'].includes(args[i])) F.fail('invalid-input');
      opts[args[i].slice(2)] = args[i + 1];
    }
    const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    const r = await execute({ root: path.resolve(opts.root || '.'), card: json(opts.card), route: json(opts.route),
      registryFile: opts.endpoints, budget: opts.budget ? json(opts.budget) : undefined });
    process.stdout.write(JSON.stringify(r) + '\n');
    process.exitCode = r.exitReason === 'accepted' ? 0 : 1;
  })().catch(() => { process.stderr.write('executor-input-error\n'); process.exitCode = 2; });
}
module.exports = { execute, budgetOf, DEFAULTS };
