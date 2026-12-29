'use strict';
// Host effects for seat-queue. No farm submission and no receipt writer.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const queue = require('./seat-queue.cjs');
const safe = require('./path-safe.cjs');
const slots = require('./seat-slots.cjs');
const counts = require('../ops-tools/seat-count.cjs');
const configApi = require('../ops-tools/lib/config.cjs');
const { readRetry } = require('../ops-tools/lib/seat-watch.cjs');

function attemptFile(name, calledMs, suffix) {
  return `${name}.${calledMs}.${suffix}`;
}

function readJson(file, io = fs, absent = undefined) {
  try { return JSON.parse(io.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' && absent !== undefined) return absent; throw Object.assign(queue.fail('READ', `${path.basename(file)} ${e.code || 'PARSE'}`), { unparsed: !e.code }); }
}
// The argv parse of the process table's owner (.ai/bin/operator/auto-retire.cjs); an unbalanced line is a counter failure here.
function windowsArgv(line) {
  try { return require('../operator/auto-retire.cjs').windowsArgv(line); }
  catch (e) { if (e && e.code === 'ARGV_UNBALANCED') throw queue.fail('COUNTER', 'unbalanced process argv'); throw e; }
}
function processes({ collect, io = fs, platform = process.platform } = {}) {
  if (platform === 'win32') {
    // Reuse the kernel's existing Windows integration; no new OS shell caller.
    const table = (collect || require('../operator/auto-retire.cjs').processes)();
    if (!Array.isArray(table) || table.filter(r => r?.rootMarker === 'complete').length !== 1 ||
      !table.some(r => r?.pid === process.pid)) throw queue.fail('COUNTER', 'incomplete process query');
    return table.filter(r => !r.rootMarker && r.state !== 'denied').map(r => {
      if (!r || !Number.isSafeInteger(r.pid) || r.pid <= 0 || typeof r.cmd !== 'string') throw queue.fail('COUNTER', 'unreadable process row');
      return { pid: r.pid, argv: windowsArgv(r.cmd) };
    });
  }
  if (platform !== 'linux') throw queue.fail('COUNTER', 'unsupported process snapshot platform');
  const rows = [], linuxArgv = require('../operator/auto-retire.cjs').linuxArgv; // every NUL boundary and empty argument kept (dip7x F7)
  for (const pid of io.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    let argv; try { argv = linuxArgv(io.readFileSync(`/proc/${pid}/cmdline`)); } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw queue.fail('COUNTER', 'incomplete process query'); continue; }
    if (argv) rows.push({ pid: Number(pid), argv }); else throw queue.fail('COUNTER', 'unreadable process row');
  }
  if (!rows.some(r => r.pid === process.pid)) throw queue.fail('COUNTER', 'self missing');
  return rows;
}

// The lines of the two locks of the queue state folder (the lock rules of .ai/bin/ops-tools/seat-watch.cjs takeLock: the holder is its
// pid and creation time; only a holder proven gone is moved aside, kept and named; a live or unknown holder is never moved).
const lockWords = (label, live, recovered) => ({
  refused: why => `SEAT-QUEUE-${label}-REFUSED ${why}; next step: repeat; nothing was started`,
  left: why => `SEAT-QUEUE-${label}-LEFT ${why}`,
  writing: () => live('unknown'),
  live: (file, holder) => live(holder && Number.isSafeInteger(holder.pid) ? holder.pid : 'unknown'),
  recovered: (holder, aside) => `${recovered} the holder pid=${holder.pid} created=${holder.created} is gone or its pid is reused; kept as ${aside}`,
  taken: 'another process took the lock meanwhile',
});
const RUNNER_WORDS = lockWords('RUNNER', pid => `SEAT-QUEUE-RUNNER-LIVE pid=${pid}: one runner per host; next step: edit the entries file (write a new file and rename it over the old one), or stop pid ${pid} and start again`, 'SEAT-QUEUE-RUNNER-RECOVERED');
const QUEUE_WORDS = lockWords('LOCK', pid => `SEAT-QUEUE-BUSY: pid=${pid} holds the host lock of the queue; next step: repeat when its tick ended`, 'SEAT-QUEUE-LOCK-RECOVERED');
// The runner lock of a queue state folder for the whole life of a run. -> release function; throws SEAT-QUEUE-RUNNER-LIVE (or REFUSED)
function runnerLock(dir, deps = {}, say = () => {}) {
  const said = [];
  const release = require('../ops-tools/seat-watch.cjs').takeLock({ state: path.resolve(dir), lock: 'runner.lock' }, deps, line => { said.push(line); say(line); }, RUNNER_WORDS);
  if (release) return release;
  const line = said.filter(l => !/RECOVERED/.test(l)).pop() || 'SEAT-QUEUE-RUNNER-REFUSED';
  throw Object.assign(new Error(line), { code: /^SEAT-QUEUE-RUNNER-LIVE/.test(line) ? 'SEAT-QUEUE-RUNNER-LIVE' : 'SEAT-QUEUE-RUNNER-REFUSED' });
}

// One global state/lock for all input files of this host family. The lock names its holder by pid and creation time (lockDeps.self
// of this process, known to a runner; lockDeps.createdOf, alive and now stand in for the OS in a test); a lock of a holder proven gone is moved aside and kept, a live or unknown holder answers BUSY.
class Store {
  constructor(dir, io = fs, lockDeps = {}) { this.dir = path.resolve(dir); this.io = io; this.lockDeps = lockDeps; this.left = null; }
  // STATE ends the runner, so it names proven faults only: a path that cannot be looked at now, a read or a write that failed now is READ or
  // SAVE; nothing was started on it and the next tick looks again.
  file(name) {
    const got = safe.realInside(this.dir, name, { refuseHardlinks: true });
    if (!got.ok) throw queue.fail(got.reason === 'unreadable' ? 'READ' : 'STATE', `unsafe ${name}: ${got.reason} ${got.detail}`);
    return got.real;
  }
  // Only a folder proven absent is a queue that never ran; one that cannot be looked at is unread, never an empty state.
  absent() {
    try { this.io.statSync(this.dir); return false; }
    catch (error) { if (error.code === 'ENOENT') return true; throw queue.fail('READ', `state folder ${error.code || error.message}`); }
  }
  read() {
    if (this.absent()) return queue.newState();
    let state;
    try { state = readJson(this.file('state.json'), this.io, queue.newState()); }
    catch (error) { throw error.unparsed ? queue.fail('STATE', error.message) : error; }
    if (!state || state.schema !== 'seat-queue/1' || !state.entries || typeof state.entries !== 'object' || Array.isArray(state.entries)) throw queue.fail('STATE', 'invalid saved state');
    return state;
  }
  hold() {
    try { return this.absent() ? null : this.io.readFileSync(this.file('hold'), 'utf8').split(/\r?\n/, 1)[0]; }
    catch (error) { return error.code === 'ENOENT' ? null : `hold unreadable: ${/^SEAT-QUEUE-/.test(error.code) ? error.message : error.code || error.message}`; }
  }
  save(state) {
    const r = safe.writeAtomicGuarded(this.file('state.json'), Buffer.from(JSON.stringify(state) + '\n'), { root: this.dir });
    if (!r.ok) throw queue.fail('SAVE', `state.json ${r.reason} ${r.detail || ''}`.trim());
  }
  // Removes the queue lock while it holds exactly this holder. -> false when it holds another one or none; a failed step throws.
  removeLock(file, holder) {
    const now = readJson(file, this.io, null);
    if (!now || now.pid !== holder.pid || now.created !== holder.created || now.at !== holder.at) return false;
    const sleep = this.lockDeps.sleepSync || (ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
    readRetry(() => this.io.unlinkSync(file), { sleep });
    return true;
  }
  async locked(fn) {
    this.io.mkdirSync(this.dir, { recursive: true });
    const file = this.file('queue.lock');
    // A lock this store could not remove when its own tick ended is no live holder: it is removed here first, and only while it is that lock.
    if (this.left) { this.removeLock(file, this.left); this.left = null; }
    // Without a creation time of its own (status, release) the holder is named by its pid and judged by its liveness alone.
    const pid = this.lockDeps.pid || process.pid, own = this.lockDeps.self;
    const other = typeof this.lockDeps.createdOf === 'function' ? this.lockDeps.createdOf : p => require('../ops-tools/seat-watch.cjs').createdOf(p, {});
    const deps = { ...this.lockDeps, fs: this.io, pid, created: p => p === pid ? (Number.isSafeInteger(own) ? own : null) : other(p) };
    const said = [];
    const taken = require('../ops-tools/seat-watch.cjs').takeLock({ state: this.dir, lock: 'queue.lock' }, deps, line => said.push(line), QUEUE_WORDS);
    for (const line of said.filter(l => /RECOVERED/.test(l))) (this.lockDeps.say || (v => process.stdout.write(`${v}\n`)))(line);
    if (!taken) throw Object.assign(new Error(said.filter(l => !/RECOVERED/.test(l)).pop() || 'SEAT-QUEUE-BUSY'), { code: 'SEAT-QUEUE-BUSY' });
    try {
      return await fn(this.read());
    } finally {
      this.left = taken.holder;
      const removed = this.removeLock(file, taken.holder);
      this.left = null;
      if (!removed) throw queue.fail('STATE', 'lock changed');
    }
  }
}
function tail(file, settings, io = fs) {
  let fd;
  try {
    fd = io.openSync(file, 'r'); const st = io.fstatSync(fd);
    if (!st.isFile()) throw Object.assign(Error('not a file'), { code: 'NOT_FILE' });
    const n = Math.min(st.size, settings.maxOutputBytes), start = st.size - n;
    const buffer = Buffer.alloc(n); const got = io.readSync(fd, buffer, 0, n, start);
    let text = buffer.subarray(0, got).toString('utf8');
    if (start) text = text.slice(text.indexOf('\n') + 1);
    return { text, mtimeMs: st.mtimeMs };
  } catch (e) { if (e.code === 'ENOENT') return null; throw queue.fail('READ', `${path.basename(file)} ${e.code || e.message}`); }
  finally { if (fd !== undefined) io.closeSync(fd); }
}
// The gate lines of the kernel's own launch wrapper, the one every seat runs under. The queue
// keeps no copy of its spawn line, of its refusal classes or of its rule for a refusal line.
function kernelLines() {
  const wrapper = require('../../../docs/ops/launch-wrapper.cjs');
  return queue.vocabulary({ spawnLine: wrapper.SPAWN_LINE, refusalOf: wrapper.refusalOf, refusalRule: wrapper.refusalRule });
}
const clientPatterns = () => configApi.loadSeatCaps().clients;
function adapter({ cfg, store, owner, backendPath, settings = queue.config(), deps = {} }) {
  const io = deps.io || fs, run = deps.run || cp.spawnSync, spawn = deps.spawn || cp.spawn;
  const now = deps.now || Date.now;
  const backend = backendPath ? loadBackend(cfg.root, backendPath) : null;
  const processReader = deps.processes || (() => processes({ io, run, settings }));
  const roots = deps.roots || slots.domainRoots({ repo: cfg.main, runtimeDir: cfg.runtimeDir }).roots;
  const checkRuntime = () => {
    // runningSeats intentionally tolerates an absent root; it must not turn a
    // permission error or corrupt marker into spare client/route capacity.
    for (const root of roots) {
      let names; try { names = io.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') continue; throw queue.fail('COUNTER', 'runtime unreadable'); }
      for (const name of names.filter(n => n.endsWith('.running.json'))) {
        if (!slots.attemptOf(readJson(path.join(root, name), io))) throw queue.fail('COUNTER', 'running record has no attempt identity');
      }
    }
  };
  return {
    now, hold: () => store.hold(), save: state => store.save(state), processes: processReader, lines: deps.lines || kernelLines(), patterns: deps.patterns || clientPatterns,
    policy() {
      const read = configApi.loadSeatPolicy({ main: cfg.main, env: process.env });
      if (!read.ok || !read.policy) throw queue.fail('POLICY', 'host seat-policy unavailable');
      return read.policy;
    },
    seats() { checkRuntime(); return counts.runningSeats({ repo: cfg.main, runtimeDir: cfg.runtimeDir, caps: configApi.loadSeatCaps() }); },
    readOutput(name, calledMs) {
      const launch = tail(path.join(cfg.runtimeDir, `${name}.launch.out`), settings, io);
      const wrapper = tail(store.file(attemptFile(name, calledMs, 'worker.out')), settings, io);
      // Only a gate refusal from the launcher itself is usable as fallback.
      // Its successful return/VERIFY-OK is deliberately not a success answer.
      // The launch output answers first; the worker output of the attempt goes with it for the tick that finds no answer there.
      if (launch && launch.mtimeMs > calledMs) return { ...launch, worker: wrapper };
      // Older reservations used one worker file per name.
      return wrapper || tail(store.file(`${name}.worker.out`), settings, io);
    },
    ended(row) {
      const finished = readJson(store.file(attemptFile(row.name, row.calledMs, 'result.json')), io, null)
        || readJson(store.file(`${row.name}.result.json`), io, null);
      if (!finished || finished.calledMs !== row.calledMs) return false;
      const live = processReader();
      if (live.some(p => p.pid === row.launcherPid) || queue.processSeats(live).some(p => queue.nameKey(p.name) === queue.nameKey(row.name))) return false;
      for (const root of roots) {
        const marker = readJson(path.join(root, `${row.name}.running.json`), io, null);
        if (!marker || Date.parse(marker.startedAt) < row.calledMs) continue;
        const terminal = readJson(path.join(root, `${row.name}.terminal.json`), io, null);
        return Boolean(marker.ended || slots.sameAttempt(marker, terminal));
      }
      return finished.ok === false; // a completed refused preflight never held a wrapper
    },
    readPlan(file) {
      if (!backend) throw queue.fail('SOURCE-ONLY', 'a source backend is required for farm artifacts');
      return backend.readFarm('plan', file, io);
    },
    readReceipt(file) {
      if (!backend) throw queue.fail('SOURCE-ONLY', 'a source backend is required for farm artifacts');
      return backend.readFarm('shard-receipt', file, io);
    },
    head(worktree) {
      const r = run('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: settings.processTimeoutMs,
        windowsHide: true, env: require('../repo-paths.cjs').closedGitEnv() });
      if (!r || r.error || r.status !== 0) throw queue.fail('HEAD', 'git failed');
      return String(r.stdout || '').trim();
    },
    async start(entry, row) {
      if (entry.kind === 'reader' && !backend) throw queue.fail('SOURCE-ONLY', 'a source backend is required for readers');
      const request = store.file(attemptFile(entry.name, row.calledMs, 'request.json'));
      io.writeFileSync(request, JSON.stringify({ entry, owner, backendPath, settings, calledMs: row.calledMs, expectedHead: row.expectedHead, root: cfg.root, stateDir: store.dir }) + '\n', { flag: 'wx' });
      const out = io.openSync(store.file(attemptFile(entry.name, row.calledMs, 'worker.out')), 'wx');
      // Contract with tick: a throw means no worker exists, so the reservation is released.
      // Nothing after a spawn with a pid may throw.
      let child;
      try {
        child = spawn(process.execPath, [path.join(__dirname, '../ops-tools/seat-queue-worker.cjs'), request, '--name', entry.name, '--worktree', entry.worktree], {
          cwd: cfg.root, detached: true, shell: false, windowsHide: true, stdio: ['ignore', out, out],
          // A queue never inherits a broad precert override from an operator shell.
          env: cleanEnv(process.env),
        });
      } finally { try { io.closeSync(out); } catch { /* the worker holds its own handle */ } }
      try { child?.on?.('error', () => {}); } catch { /* a failed spawn reports through the pid check */ }
      if (!child || !child.pid) throw queue.fail('START', 'worker did not spawn');
      try { child.unref?.(); } catch { /* detached either way */ }
      return { pid: child.pid };
    },
  };
}
function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^PRECERT_(?:OVERRIDE|FACTS)(?:_|$)/i.test(k)));
}
function loadBackend(root, file) {
  // Source extensions are explicit operator configuration, like a launch engine.
  // Installed hosts cannot activate a source extension through an external path.
  const manifest = readJson(path.join(root, 'protocol-manifest.json'));
  if (manifest.role !== 'source') throw queue.fail('SOURCE-ONLY', 'extensions require a source checkout');
  const sourceRoot = path.join(root, '.ai', 'bin', 'ops-tools', 'source');
  const target = safe.realInside(sourceRoot, path.resolve(root, file), { refuseHardlinks: true });
  if (!target.ok || !target.exists || target.type !== 'file') throw queue.fail('SOURCE-ONLY', 'backend must be a regular source extension');
  const backend = require(target.real);
  if (typeof backend.launchReader !== 'function' || typeof backend.readFarm !== 'function') throw queue.fail('SOURCE-ONLY', 'invalid backend interface');
  return backend;
}
function resumeRows({ cfg, io = fs, now = Date.now(), maxAgeMs = queue.config().resumeMaxAgeMs, patterns = clientPatterns() }) {
  const roots = slots.domainRoots({ repo: cfg.main, runtimeDir: cfg.runtimeDir }).roots, rows = [];
  for (const root of roots) {
    let names; try { names = io.readdirSync(root); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
    for (const file of names.filter(n => n.endsWith('.running.json'))) {
      const marker = readJson(path.join(root, file), io);
      if (!slots.attemptOf(marker)) throw queue.fail('RESUME', 'corrupt running record');
      const name = file.slice(0, -'.running.json'.length);
      const terminal = readJson(path.join(root, `${name}.terminal.json`), io, null);
      const live = slots.seatState(root, name, { io }).live;
      rows.push({ name, kind: marker.launchRole === 'certifier' || marker.certifier && marker.launchRole !== 'author' ? 'reader' : 'author',
        stream: marker.stream, model: marker.model, client: marker.client, worktree: marker.worktree, startedAt: marker.startedAt,
        ended: Boolean(marker.ended || slots.sameAttempt(marker, terminal) || live) });
    }
  }
  return queue.resumePlan(rows, { now, maxAgeMs, patterns });
}
module.exports = { attemptFile, readJson, windowsArgv, processes, Store, runnerLock, RUNNER_WORDS, QUEUE_WORDS, tail, kernelLines, adapter, cleanEnv, loadBackend, resumeRows };
