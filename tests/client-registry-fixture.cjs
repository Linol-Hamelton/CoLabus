'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Authored portable contracts, independent of workstation availability/config.
function registry() {
  const flags = { codex: ['-c', 'model_reasoning_effort={effort}'], claude: ['--effort', '{effort}'],
    kilo: ['--variant', '{effort}'], mimo: ['--variant', '{effort}'], cline: ['--thinking', '{effort}'], copilot: ['--reasoning-effort', '{effort}'] };
  const clients = {};
  for (const name of ['codex', 'claude', 'kilo', 'mimo', 'cline', 'copilot', 'vibe', 'kimi', 'opencode', 'qwen', 'goose', 'webbee', 'dahl', 'ollama', 'cloudflare']) {
    const values = flags[name] ? (['kilo', 'mimo'].includes(name) ? ['high', 'max', 'minimal'] : ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']) : null;
    clients[name] = { binary: name, present: true, version: null, verifiedOn: null, source: 'synthetic-fixture',
      command: [name, ...(flags[name] ? [{ if: 'effort', args: flags[name] }] : [])],
      model: { how: 'flag' }, effort: { how: values ? 'flag' : 'unknown', values },
      env: {}, resume: {}, usage: 'none', failureModes: [], capabilities: { fileRead: true, fileWrite: true, noCommit: 'detect-only' }, models: ['synthetic-model', 'model-x'] };
  }
  clients.codex.effort.values = ['none', 'low', 'medium', 'high', 'xhigh'];
  clients.claude.effort.values = ['low', 'medium', 'high', 'xhigh', 'max'];
  clients.cline.effort.values = ['none', 'low', 'medium', 'high', 'xhigh'];
  clients.copilot.command = ['copilot', '--no-ask-user', '--allow-all-tools', '--allow-all-paths', '--model', '{model}', '-p', '{message}', { if: 'effort', args: flags.copilot }];
  for (const client of Object.values(clients)) client.resume = { command: [client.binary, 'resume', '{sessionId}'], sessionId: 'printed' };
  clients.kilo.contextLevel = 'C2';
  clients.kimi.capabilities.fileRead = false;
  clients.kimi.capabilities.fileWrite = false;
  // Model names replayed by the fake clients, never a workstation roster.
  clients.codex.models.push('gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra');
  clients.vibe.models.push('zai-glm-5-3', 'glm-5-3', 'mistral-medium-3.5');
  return { schema: 'clients/1', clients };
}
// The same contracts for a launch that must be admitted on any host: every client starts the declared fixture
// executable (the running Node binary, an absolute path) instead of a name found on PATH, so a launch test runs the
// same on a host with no model client installed. extra.models adds models to a client; extra.clients adds clients
// of the shape of vibe, each with its own models.
function hostRegistry(extra = {}) {
  const value = registry();
  for (const name of extra.clients || []) value.clients[name] = { ...structuredClone(value.clients.vibe), command: [name], models: [] };
  for (const [name, models] of Object.entries(extra.models || {})) value.clients[name].models.push(...models);
  for (const client of Object.values(value.clients)) client.binary = process.execPath;
  return value;
}
// The declared fixture resolver of a launcher child: a bare name resolves to the running Node binary.
const fixtureResolver = () => ({ ok: true, path: process.execPath });
// A launched tree has one exact head: a folder that is no repository yet gets one empty fixture commit.
function committed(root) {
  if (fs.existsSync(path.join(root, '.git'))) return root;
  const git = (...args) => {
    const r = require('node:child_process').spawnSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=no-hooks', ...args], { cwd: root, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
  };
  git('init', '-q'); git('commit', '--allow-empty', '-q', '-m', 'fixture');
  return root;
}
function seed(root, value = registry()) {
  const file = path.join(root, '.ai/docs/clients.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return value;
}
// Explicit test route for author rounds. Invalid and partial options supplied by a case stay intact.
function fixerArgs(argv) {
  const has = key => argv.some(a => a === '--' + key || a.startsWith('--' + key + '='));
  return [...argv,
    ...(!has('client') && !has('model') ? ['--client', 'claude', '--model', 'claude-sonnet-5-5'] : []),
    ...(!has('launch-role') ? ['--launch-role', 'author'] : []),
    ...(!has('packet-role') && !has('packet-stage') ? ['--packet-role', 'fixer', '--packet-stage', 'execute', '--allow-executor-packet'] : [])];
}
function fixerOptions(o) {
  return { client: 'claude', model: 'claude-sonnet-5-5', launchRole: 'author', packetRole: 'fixer', packetStage: 'execute', ...o };
}

module.exports = { fixerArgs, fixerOptions, registry, hostRegistry, fixtureResolver, committed, seed };
