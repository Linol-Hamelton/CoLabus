#!/usr/bin/env node
'use strict';
// run is a bounded, restartable queue loop; status/resume are read only; release frees
// one reservation that holds no live seat (a failed or abandoned start).
const fs = require('node:fs');
const path = require('node:path');
const queue = require('../lib/seat-queue.cjs');
const host = require('../lib/seat-queue-host.cjs');
const { load } = require('./lib/config.cjs');
async function main(argv, deps = {}) {
  const [command, ...args] = argv, options = {};
  if (!['run', 'status', 'resume', 'release'].includes(command)) throw queue.fail('USAGE', 'run|status|resume|release [--entries FILE] [--owner OWNER] [--name SEAT] [--config FILE] [--once]');
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (k === '--once' && command === 'run' && !options.once) { options.once = true; continue; }
    if (!['--entries', '--owner', '--config', '--backend', '--name'].includes(k) || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(options, k)) throw queue.fail('USAGE', 'unknown or duplicate argument');
    options[k] = args[++i];
  }
  const cfg = deps.cfg || load({ root: path.resolve(__dirname, '../../..') });
  const settings = queue.config(options['--config'] ? host.readJson(options['--config']) : cfg.config.seatQueue || {});
  const store = deps.store || new host.Store(path.join(cfg.runtimeDir, 'seat-queue'));
  const say = deps.say || (v => process.stdout.write(JSON.stringify(v) + '\n'));
  if (command === 'status') { say(queue.status(store.read())); return 0; }
  if (command === 'resume') { say({ action: 'PLAN', entries: (deps.resumeRows || host.resumeRows)({ cfg, maxAgeMs: settings.resumeMaxAgeMs }) }); return 0; }
  if (command === 'release') {
    if (!options['--name'] || !options['--owner']) throw queue.fail('USAGE', '--name and --owner required');
    require('../lib/owner-identity.cjs').parseOwnerIdentity(options['--owner']);
    const effects = deps.effects || host.adapter({ cfg, store, owner: options['--owner'], settings });
    say(await store.locked(state => queue.release({ state, name: options['--name'], deps: effects })));
    return 0;
  }
  if (!options['--entries'] || !options['--owner']) throw queue.fail('USAGE', '--entries and --owner required');
  require('../lib/owner-identity.cjs').parseOwnerIdentity(options['--owner']);
  const entries = queue.parseEntries((deps.io || fs).readFileSync(options['--entries'], 'utf8'));
  const backendPath = options['--backend'] || cfg.config.seatQueueBackend;
  if (entries.some(e => e.kind === 'reader') && !backendPath && !deps.effects) throw queue.fail('SOURCE-ONLY', 'reader queue requires --backend or seatQueueBackend');
  const effects = deps.effects || host.adapter({ cfg, store, owner: options['--owner'], backendPath, settings });
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (;;) {
    const view = await store.locked(state => queue.tick({ entries, state, deps: effects, settings }));
    say(view);
    if (options.once || !view.waiting) return view.waiting ? 0 : view.ok ? 0 : 1;
    await sleep(settings.pollMs);
  }
}
module.exports = { main };
if (require.main === module) main(process.argv.slice(2)).then(n => { process.exitCode = n; }, e => { process.stderr.write(`${e.message}\n`); process.exitCode = 2; });
