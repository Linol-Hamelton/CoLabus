'use strict';
// Private worker of seat-queue: fixed kernel launch functions, never an arbitrary command.
const fs = require('node:fs');
const path = require('node:path');
const queue = require('../lib/seat-queue.cjs');
const host = require('../lib/seat-queue-host.cjs');
const { launchOutcome } = require('../lib/launch-name.cjs');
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
  // An author round launches on the head it was queued for: author-launch refuses HEAD_MOVED against it before any write.
  if (entry.kind === 'author' && expectedHead !== entry.head) throw queue.fail('HEAD', 'the queue head is not the head of the entry');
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
function outputLines(result, lines = host.kernelLines(), name) {
  const out = (result.lines || []).map(String);
  if (launchOutcome(out.join('\n'), name)?.state === 'refused') return out;
  // The start check names a deferred assignment in its own words; the launch output holds the answer, and a refusal line here would hide it.
  if (out.some(line => line.startsWith(`VERIFY-REFUSED ${name} class=ASSIGN_DEFERRED `))) return out;
  if (result.ok !== true && !out.some(line => queue.refusalLine(line, lines))) {
    out.push(`LAUNCH REFUSED: exit=${result.exit} ${out.find(line => line.trim()) || 'QUEUE-WORKER'}`.slice(0, 400));
  }
  return out;
}
// The worker names its seat on its command line (REQUEST --name NAME --worktree TREE), so the process check of author-launch sees the
// worktree it holds before any running record exists; the names must be the request's own.
function argvProblem(argv, request) {
  if (argv.length !== 5 || argv[1] !== '--name' || argv[3] !== '--worktree') return 'usage: seat-queue-worker.cjs REQUEST --name NAME --worktree TREE';
  const entry = request && request.entry;
  return entry && entry.name === argv[2] && entry.worktree === argv[4] ? null : 'the --name or --worktree of the worker is not the one of its request';
}
async function main(argv, deps = {}) {
  if (!argv.length) return 2;
  const request = host.readJson(argv[0]);
  let result;
  const problem = argvProblem(argv, request);
  if (problem) result = { ok: false, exit: 2, lines: [`LAUNCH REFUSED: QUEUE-WORKER-ARGV ${problem}`] };
  else try { result = await execute(request, deps); }
  catch (e) { result = { ok: false, exit: 2, lines: [`LAUNCH REFUSED: ${e.code || 'QUEUE-WORKER'}`] }; }
  const write = deps.write || (text => process.stdout.write(text));
  for (const line of outputLines(result, undefined, request.entry.name)) write(`${line}\n`);
  const store = new host.Store(request.stateDir);
  fs.writeFileSync(store.file(host.attemptFile(request.entry.name, request.calledMs, 'result.json')), JSON.stringify({ calledMs: request.calledMs, ok: result.ok === true, exit: result.exit }) + '\n', { flag: 'wx' });
  return result.exit;
}
module.exports = { execute, reasonArgs, outputLines, argvProblem, main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) main(process.argv.slice(2)).then(n => { process.exitCode = n; }, () => { process.stderr.write('LAUNCH REFUSED: QUEUE-WORKER\n'); process.exitCode = 2; });
