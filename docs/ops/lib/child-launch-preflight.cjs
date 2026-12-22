'use strict';
// Admission reads files and the supplied environment only. Client probes,
// private configuration and processes belong to execution.
const fs = require('node:fs');
const path = require('node:path');
const clientPath = require('./client-path.cjs');
const OPS = path.resolve(__dirname, '..');
const ROOT = path.resolve(OPS, '../..');
const LAUNCHERS = { 'cert-launch.cjs': path.join(OPS, 'cert-launch.cjs'),
  'fix-launch.cjs': path.join(OPS, 'fix-launch.cjs'),
  'run-client.cjs': path.join(ROOT, 'tools/operator/run-client.cjs') };
const refusal = (code, reason) => reason ? { code, reason } : { code };
const same = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
function regular(file) { try { return fs.statSync(file).isFile(); } catch { return false; } }
function option(argv, key) {
  const at = argv.indexOf('--' + key);
  return at >= 0 ? argv[at + 1] : argv.find(x => x.startsWith('--' + key + '='))?.slice(key.length + 3);
}
function launcher(o, cwd) {
  const command = o.command;
  // Check the Node entry form before the route gate can run a live probe.
  // Launcher options use their own reader; file refusals have stable diagnoses.
  let at = -1;
  const node = /^node(?:\.exe)?$/i.test(path.basename(command[0])) || same(command[0], process.execPath);
  if (node) for (let i = 1; i < command.length; i++) {
    const token = command[i];
    if (token === '--no-warnings' || token.startsWith('--require=')) continue;
    if (['--require', '-r'].includes(token)) { if (!command[++i]) return refusal('ENTRY_FORM_REFUSED'); continue; }
    if (['-e', '--eval', '-p', '--print'].includes(token) || /^--(?:eval|print)=/.test(token)) break;
    if (token === '--') { at = i + 1; break; }
    if (token.startsWith('-')) return refusal('ENTRY_FORM_REFUSED');
    at = i; break;
  }
  if (command.some((token, i) => i !== at && Object.keys(LAUNCHERS).some(n => token.toLowerCase().includes(n)))) return refusal('ENTRY_FORM_REFUSED');
  for (const token of command.slice(1)) {
    const name = path.basename(token.replace(/\\/g, '/')).toLowerCase();
    if (!Object.hasOwn(LAUNCHERS, name)) continue;
    const file = path.resolve(cwd, token);
    if (!regular(file)) return refusal('CHILD_LAUNCHER_MISSING');
    if (!same(fs.realpathSync(file), fs.realpathSync(LAUNCHERS[name]))) return refusal('CHILD_LAUNCHER_UNEXPECTED');
  }
  if (node && at >= 0 && !regular(path.resolve(cwd, command[at] || ''))) return refusal('ENTRY_FORM_REFUSED');
  const name = at >= 0 ? path.basename(command[at] || '').toLowerCase() : '';
  const kind = name === 'cert-launch.cjs' ? 'cert' : name === 'fix-launch.cjs' ? 'fix' : name === 'run-client.cjs' ? 'run-client' : null;
  let entry = { launcher: kind };
  if (kind === 'cert' || kind === 'fix') {
    try {
      const seat = require('../seat-failover.cjs');
      const split = kind === 'cert' ? seat.splitPrecert(command.slice(at + 1)) : { rest: command.slice(at + 1) };
      if (split.problem) return refusal('ENTRY_FORM_REFUSED');
      seat.normalize(split.rest, kind);
      entry = { ...seat.intendedPair(split.rest, kind), launcher: kind };
      if (entry.problem) return refusal('ENTRY_FORM_REFUSED');
    }
    catch { return refusal('ENTRY_FORM_REFUSED'); }
  }
  let contract = null;
  if (kind === 'run-client') {
    if (command.length !== at + 3) return refusal('ENTRY_FORM_REFUSED');
    // an input the command cannot read is outside the closed grammar, as the route gate reads it
    try { contract = require(path.join(ROOT, 'tools/operator/state.cjs')).json(path.resolve(cwd, command[at + 1]), command[at + 2]).contract; }
    catch { return refusal('ENTRY_FORM_REFUSED'); }
    entry = { ...entry, ...contract?.route };
  }
  // Any other command is admitted on the pair of the wrapper. The pair the command states, read by the one reader of the
  // seat launchers that the route gate reads too, completes the model the wrapper leaves out; a malformed statement is the
  // route gate's refusal. A wrapper value that contradicts the child command is refused here, so no phase admits one pair
  // and starts another.
  if (!kind && (o.client || o.model)) {
    const stated = require('../seat-failover.cjs').identity(command);
    if (!stated.problem) entry = { ...entry, client: stated.client, model: stated.model };
  }
  if (['client', 'model'].some(k => o[k] && entry[k] && o[k] !== entry[k])) return refusal('CHILD_PAIR_MISMATCH');
  return { entry, client: o.client || entry.client || '', model: o.model || entry.model || '',
    effort: o.effort || option(command, 'effort'), contract };
}
function resolve(name, env, cwd, worktree, runtime, deps) {
  if (path.isAbsolute(name)) return regular(name) ? { ok: true, path: fs.realpathSync(name) } : { ok: false };
  return (deps.resolveClient || clientPath.resolveClient)(name, { env, cwd, refuseInside: [worktree, runtime] });
}
function executable(o, c, deps) {
  // The wrapper inherits the process environment for execution. Its injected
  // policy/configuration environment does not replace the child's search path.
  const env = c.executionEnv || process.env;
  const cwd = c.executionCwd || process.cwd();
  const command = resolve(o.command[0], env, cwd, o.worktree, c.runtime, deps);
  if (!command?.ok) return refusal('CHILD_EXECUTABLE_UNAVAILABLE', command?.reason);
  if (!c.child.client) return {};
  // A seat runner starts the executable its contract route names; every other child starts the registry binary.
  const binary = c.child.contract?.route?.executable || c.registry.clients[c.child.client].binary;
  const client = resolve(binary, env, o.worktree, o.worktree, c.runtime, deps);
  if (!client?.ok) return refusal('CLIENT_EXECUTABLE_UNAVAILABLE', client?.reason);
  return {};
}
function launchModel(cfg, model) {
  return Array.isArray(cfg.models) && cfg.models.includes(model) && Object.hasOwn(cfg.launchAliases || {}, model) ? cfg.launchAliases[model] : model;
}
function provider(c) {
  const { client, model } = c.child;
  if (!client) return {};
  if (!model) return refusal('CHILD_MODEL_MISSING');
  const cfg = c.registry.clients[client];
  // A listed name or the launch spelling the client's own launchAliases gives a listed name (kimi: kimi-code-k3 -> kimi-code/k3).
  if (Array.isArray(cfg.models) && !cfg.models.includes(model) && !cfg.models.some(name => Object.hasOwn(cfg.launchAliases || {}, name) && cfg.launchAliases[name] === model)) return refusal('CHILD_MODEL_UNKNOWN');
  if (client === 'cline' || client === 'opencode') {
    const route = client === 'cline' ? require('../../../.ai/bin/lib/cline-route.cjs') : require('../../../.ai/bin/lib/opencode-route.cjs');
    const description = route.describe(model);
    if (!description) return refusal('CHILD_PROVIDER_REFUSED');
    if (client === 'opencode' && route.isGo(model) && !['certifier', 'pre-review'].includes(c.roleOf.role)) return refusal('CHILD_PROVIDER_REFUSED');
  }
  if (client === 'kimi') {
    const route = require('../kimi-route.cjs');
    const alias = launchModel(cfg, model);
    if (!route.SUBSCRIPTION_ALIAS.test(alias) || !route.MODELS.includes(alias.slice('kimi-code/'.length))) return refusal('CHILD_PROVIDER_REFUSED');
  }
  if (client === 'qwen' && !require('../qwen-client.cjs').resolveModel(model).ok) return refusal('CHILD_PROVIDER_REFUSED');
  if (client === 'vibe' && !require('../served-model.cjs').vibeAlias(model).known) return refusal('CHILD_PROVIDER_REFUSED');
  if (client === 'kilo' && !model.includes('/')) return refusal('CHILD_PROVIDER_REFUSED');
  return {};
}
function configuration(o, c, deps) {
  const { client, model } = c.child;
  if (!client) return {};
  const cfg = c.registry.clients[client];
  // A declared environment overlay is configuration, never a request to read
  // credentials from the client or invoke a helper to discover them.
  if (cfg.env && Object.values(cfg.env).some(v => typeof v !== 'string')) return refusal('CHILD_CONFIG_UNAVAILABLE');
  if (client === 'kilo') {
    if (model.startsWith('external/')) {
      const read = require('./external-provider.cjs').readRoute({ routeId: model.slice(9), role: c.roleOf.role, env: c.env, table: deps.externalRoutes });
      if (!read.ok) return refusal('CHILD_CONFIG_UNAVAILABLE');
    } else if (!require('../cert-launch.cjs').kiloSeatConfig(c.env).ok) return refusal('CHILD_CONFIG_UNAVAILABLE');
  }
  if (client === 'kimi' && !require('../kimi-route.cjs').check({ model: launchModel(cfg, model), env: c.env, osHome: deps.kimiOsHome }).ok) return refusal('CHILD_CONFIG_UNAVAILABLE');
  // A child contract must already exist, never be generated during admission.
  for (const key of ['prompt-file', 'config', 'config-file']) {
    const file = option(o.command, key);
    if (file !== undefined && !regular(path.resolve(c.cwd, file))) return refusal('CHILD_CONFIG_UNAVAILABLE');
  }
  if (client === 'qwen' && fs.existsSync(path.join(o.worktree, '.qwen/settings.json'))) return refusal('CHILD_CONFIG_UNAVAILABLE');
  return {};
}
module.exports = { launcher, executable, provider, configuration, launchModel };
