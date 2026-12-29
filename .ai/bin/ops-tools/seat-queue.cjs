#!/usr/bin/env node
'use strict';
// run is a bounded, restartable queue loop; status/resume are read only; release frees
// one reservation that holds no live seat (a failed or abandoned start).
// One runner per host (finding 11.598): run holds runner.lock of the state folder for its whole life, rereads the entries file at
// every tick (the operator reorders by renaming a new file over it, never by a second runner) and with --stay keeps ticking when
// nothing waits, so entries added later start.
const fs = require('node:fs');
const path = require('node:path');
const queue = require('../lib/seat-queue.cjs');
const host = require('../lib/seat-queue-host.cjs');
const { load } = require('./lib/config.cjs');
async function main(argv, deps = {}) {
  const [command, ...args] = argv, options = {};
  if (!['run', 'status', 'resume', 'release'].includes(command)) throw queue.fail('USAGE', 'run|status|resume|release [--entries FILE] [--owner OWNER] [--name SEAT] [--config FILE] [--once | --stay]');
  for (let i = 0; i < args.length; i++) {
    const k = args[i];
    if (k === '--once' && command === 'run' && !options.once && !options.stay) { options.once = true; continue; }
    if (k === '--stay' && command === 'run' && !options.stay && !options.once) { options.stay = true; continue; }
    if (!['--entries', '--owner', '--config', '--backend', '--name'].includes(k) || !args[i + 1] || args[i + 1].startsWith('--') || Object.hasOwn(options, k)) throw queue.fail('USAGE', 'unknown or duplicate argument');
    options[k] = args[++i];
  }
  const cfg = deps.cfg || load({ root: path.resolve(__dirname, '../../..') });
  const settings = queue.config(options['--config'] ? host.readJson(options['--config']) : cfg.config.seatQueue || {});
  const store = deps.store || new host.Store(path.join(cfg.runtimeDir, 'seat-queue'));
  const say = deps.say || (v => process.stdout.write(JSON.stringify(v) + '\n'));
  if (command === 'status') { say(queue.status(store.read(), undefined, store.hold())); return 0; }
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
  const backendPath = options['--backend'] || cfg.config.seatQueueBackend;
  // The entries of this tick, or the line that says why none are read; a file that does not parse starts nothing and ends no runner.
  const read = () => {
    let entries;
    try { entries = queue.parseEntries((deps.io || fs).readFileSync(options['--entries'], 'utf8')); }
    catch (e) {
      const where = e && Number.isInteger(e.line) ? `line ${e.line}` : `code ${(e && e.code) || 'READ'}`;
      return { line: `SEAT-QUEUE-ENTRIES-UNREADABLE ${where}: ${String(e && e.message).slice(0, 200)}; next step: write a corrected entries file and rename it over the old one; nothing was started this tick` };
    }
    if (entries.some(e => e.kind === 'reader') && !backendPath && !deps.effects) return { line: 'SEAT-QUEUE-SOURCE-ONLY a reader entry requires --backend or seatQueueBackend; next step: remove the reader entry or name the backend; nothing was started this tick' };
    return { entries };
  };
  const sleep = deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  // The runner lock is the first act of a run: a second run of the host is refused before it reads or starts anything.
  const releaseRunner = host.runnerLock(store.dir, deps.lock || {}, say);
  try {
    // the queue lock of each tick names this runner by its pid and creation time too
    const lock = deps.lock || {}, pid = lock.pid || process.pid;
    store.lockDeps = { ...store.lockDeps, pid, self: require('./seat-watch.cjs').createdOf(pid, lock), ...(lock.alive ? { alive: lock.alive } : {}),
      ...(lock.created ? { createdOf: lock.created } : {}), ...(lock.now ? { now: lock.now } : {}), say };
    const effects = deps.effects || host.adapter({ cfg, store, owner: options['--owner'], backendPath, settings });
    for (;;) {
      const got = read();
      let view;
      try {
        if (got.line) { say(got.line); view = queue.status(store.read()); }
        else { view = await store.locked(state => queue.tick({ entries: got.entries, state, deps: effects, settings })); say(view); }
        if (options.once) return got.line ? 2 : view.waiting ? 0 : view.ok ? 0 : 1;
        if (!options.stay && !view.waiting) return got.line ? 2 : view.ok ? 0 : 1;
      } catch (error) {
        if (!options.stay || ['SEAT-QUEUE-STATE', 'SEAT-QUEUE-CONFIG'].includes(error.code)) throw error;
        const detail = `${error.code || 'ERROR'} ${error.message || error}`.replace(/[\r\n]+/g, ' ');
        say(`SEAT-QUEUE-TICK-FAILED ${detail}; next step: check the cause and the queue status; the runner will poll again`);
      }
      await sleep(settings.pollMs);
    }
  } finally { releaseRunner(); }
}
module.exports = { main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) main(process.argv.slice(2)).then(n => { process.exitCode = n; }, e => { process.stderr.write(`${e.message}\n`); process.exitCode = 2; });
