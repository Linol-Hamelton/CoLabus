'use strict';
// Private worker of seat-queue: fixed kernel launch functions, never an arbitrary command.
const fs = require('node:fs');
const path = require('node:path');
const queue = require('../lib/seat-queue.cjs');
const host = require('../lib/seat-queue-host.cjs');
async function execute(request, deps = {}) {
  const { entry, owner, root, calledMs, stateDir, expectedHead } = request;
  queue.validateEntries([entry]);
  require('../lib/owner-identity.cjs').parseOwnerIdentity(owner);
  if (!path.isAbsolute(root) || !path.isAbsolute(stateDir) || !Number.isFinite(calledMs)) throw queue.fail('WORKER', 'invalid request');
  const cfg = deps.cfg || require('./lib/config.cjs').load({ root });
  const settings = queue.config(request.settings || cfg.config.seatQueue);
  if (entry.after) {
    if (!/^[a-f0-9]{40}$/.test(expectedHead || '')) throw queue.fail('HEAD', 'missing queue head');
    const current = deps.head ? deps.head(entry.after.worktree) : (() => {
      const r = require('node:child_process').spawnSync('git', ['-C', entry.after.worktree, 'rev-parse', 'HEAD'], {
        encoding: 'utf8', windowsHide: true, timeout: settings.processTimeoutMs,
        env: require('../repo-paths.cjs').closedGitEnv(),
      });
      if (r.error || r.status !== 0) throw queue.fail('HEAD', 'git failed');
      return String(r.stdout || '').trim();
    })();
    if (current !== expectedHead) throw queue.fail('STALE', 'branch moved before worker start');
  }
  const options = { ...entry, expectedHead, owner, root, cfg, wait: false, timeoutMs: settings.answerTimeoutMs, env: host.cleanEnv(process.env) };
  let result;
  if (entry.kind === 'author') {
    options.engineArgs = reasonArgs(entry);
    result = await (deps.authorLaunch || require('./author-launch.cjs').launch)(options);
  } else {
    if (!request.backendPath && !deps.readerLaunch) throw queue.fail('SOURCE-ONLY', 'a configured source backend is required for readers');
    const launchReader = deps.readerLaunch || host.loadBackend(root, request.backendPath).launchReader;
    result = await launchReader(options);
  }
  return result;
}
function reasonArgs(entry) {
  return [...Object.entries(entry.precertFacts || {}).map(([k, v]) => `--precert-override-fact=${k}=${v}`),
    ...(entry.precertOverride ? [`--precert-override=${entry.precertOverride}`] : [])];
}
// A launcher that refused before any wrapper (AUTHOR-LAUNCH, READER-LAUNCH, SEAT CAP) gets one
// kernel refusal line, so the queue answers REFUSED at once and never waits for NO-ANSWER.
function outputLines(result, lines = host.kernelLines()) {
  const out = (result.lines || []).map(String);
  if (result.ok !== true && !out.some(line => queue.refusalLine(line, lines))) {
    out.push(`LAUNCH REFUSED: exit=${result.exit} ${out.find(line => line.trim()) || 'QUEUE-WORKER'}`.slice(0, 400));
  }
  return out;
}
async function main(argv) {
  if (argv.length !== 1) return 2;
  const request = host.readJson(argv[0]);
  let result;
  try { result = await execute(request); }
  catch (e) { result = { ok: false, exit: 2, lines: [`LAUNCH REFUSED: ${e.code || 'QUEUE-WORKER'}`] }; }
  for (const line of outputLines(result)) process.stdout.write(`${line}\n`);
  const store = new host.Store(request.stateDir);
  fs.writeFileSync(store.file(`${request.entry.name}.result.json`), JSON.stringify({ calledMs: request.calledMs, ok: result.ok === true, exit: result.exit }) + '\n', { flag: 'wx' });
  return result.exit;
}
module.exports = { execute, reasonArgs, outputLines, main };
if (require.main === module) main(process.argv.slice(2)).then(n => { process.exitCode = n; }, () => { process.stderr.write('LAUNCH REFUSED: QUEUE-WORKER\n'); process.exitCode = 2; });
