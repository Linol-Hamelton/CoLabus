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
function seed(root, value = registry()) {
  const file = path.join(root, '.ai/docs/clients.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
  return value;
}
module.exports = { registry, seed };
