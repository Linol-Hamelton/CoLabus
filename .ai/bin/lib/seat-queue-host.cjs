'use strict';
// Host effects for seat-queue. No farm submission and no receipt writer.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const queue = require('./seat-queue.cjs');
const safe = require('./path-safe.cjs');
const slots = require('./seat-slots.cjs');
const counts = require('../ops-tools/seat-count.cjs');
const configApi = require('../ops-tools/lib/config.cjs');

function readJson(file, io = fs, absent = undefined) {
  try { return JSON.parse(io.readFileSync(file, 'utf8')); }
  catch (e) { if (e.code === 'ENOENT' && absent !== undefined) return absent; throw queue.fail('READ', path.basename(file)); }
}
function windowsArgv(line) {
  const args = []; let arg = '', quotes = false, begun = false;
  for (let i = 0; i < line.length;) {
    let c = line[i];
    if (c === '\\') {
      let n = 0; while (line[i] === '\\') { n++; i++; }
      if (line[i] === '"') {
        arg += '\\'.repeat(Math.floor(n / 2)); begun = true;
        if (n % 2) { arg += '"'; i++; } else { quotes = !quotes; i++; }
      } else { arg += '\\'.repeat(n); begun = true; }
      continue;
    }
    if (c === '"') { quotes = !quotes; begun = true; i++; continue; }
    if (/\s/.test(c) && !quotes) {
      if (begun) { args.push(arg); arg = ''; begun = false; }
      i++; continue;
    }
    arg += c; begun = true; i++;
  }
  if (quotes) throw queue.fail('COUNTER', 'unbalanced process argv');
  if (begun) args.push(arg);
  return args;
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
  const rows = [];
  for (const pid of io.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    try { rows.push({ pid: Number(pid), argv: io.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) }); }
    catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') throw queue.fail('COUNTER', 'incomplete process query'); }
  }
  if (!rows.some(r => r.pid === process.pid)) throw queue.fail('COUNTER', 'self missing');
  return rows;
}

// One global state/lock for all input files of this host family. A dead lock is
// reported, never stolen; the operator examines an interrupted critical section.
class Store {
  constructor(dir, io = fs) { this.dir = path.resolve(dir); this.io = io; }
  file(name) {
    const got = safe.realInside(this.dir, name, { refuseHardlinks: true });
    if (!got.ok) throw queue.fail('STATE', `unsafe ${name}`);
    return got.real;
  }
  read() {
    if (!this.io.existsSync(this.dir)) return queue.newState();
    const state = readJson(this.file('state.json'), this.io, queue.newState());
    if (!state || state.schema !== 'seat-queue/1' || !state.entries || typeof state.entries !== 'object' || Array.isArray(state.entries)) throw queue.fail('STATE', 'invalid saved state');
    return state;
  }
  save(state) {
    const r = safe.writeAtomicGuarded(this.file('state.json'), Buffer.from(JSON.stringify(state) + '\n'), { root: this.dir });
    if (!r.ok) throw queue.fail('STATE', 'save failed');
  }
  async locked(fn) {
    this.io.mkdirSync(this.dir, { recursive: true });
    const file = this.file('queue.lock'); let fd;
    try { fd = this.io.openSync(file, 'wx'); }
    catch (e) { if (e.code === 'EEXIST') throw queue.fail('BUSY', 'one queue runner already holds the host lock; no reclamation'); throw e; }
    const nonce = crypto.randomUUID();
    try {
      this.io.writeFileSync(fd, JSON.stringify({ pid: process.pid, nonce }) + '\n');
      return await fn(this.read());
    } finally {
      this.io.closeSync(fd);
      if (readJson(file, this.io).nonce !== nonce) throw queue.fail('STATE', 'lock changed');
      this.io.unlinkSync(file);
    }
  }
}
function tail(file, settings, io = fs) {
  let fd;
  try {
    fd = io.openSync(file, 'r'); const st = io.fstatSync(fd);
    if (!st.isFile()) throw queue.fail('READ', 'not output file');
    const n = Math.min(st.size, settings.maxOutputBytes), start = st.size - n;
    const buffer = Buffer.alloc(n); const got = io.readSync(fd, buffer, 0, n, start);
    let text = buffer.subarray(0, got).toString('utf8');
    if (start) text = text.slice(text.indexOf('\n') + 1);
    return { text, mtimeMs: st.mtimeMs };
  } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  finally { if (fd !== undefined) io.closeSync(fd); }
}
// The gate lines of the kernel's own launch wrapper, the one every seat runs under. The queue
// keeps no copy of its spawn line or of its refusal classes.
function kernelLines() {
  const wrapper = require('../../../docs/ops/launch-wrapper.cjs');
  return queue.vocabulary({ spawnLine: wrapper.SPAWN_LINE, refusalOf: wrapper.refusalOf });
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
    now, save: state => store.save(state), processes: processReader, lines: deps.lines || kernelLines(), patterns: deps.patterns || clientPatterns,
    policy() {
      const read = configApi.loadSeatPolicy({ main: cfg.main, env: process.env });
      if (!read.ok || !read.policy) throw queue.fail('POLICY', 'host seat-policy unavailable');
      return read.policy;
    },
    seats() { checkRuntime(); return counts.runningSeats({ repo: cfg.main, runtimeDir: cfg.runtimeDir, caps: configApi.loadSeatCaps() }); },
    readOutput(name, calledMs) {
      const launch = tail(path.join(cfg.runtimeDir, `${name}.launch.out`), settings, io);
      const wrapper = tail(store.file(`${name}.worker.out`), settings, io);
      // Only a gate refusal from the launcher itself is usable as fallback.
      // Its successful return/VERIFY-OK is deliberately not a success answer.
      if (launch && launch.mtimeMs > calledMs) return launch;
      return wrapper;
    },
    ended(row) {
      const finished = readJson(store.file(`${row.name}.result.json`), io, null);
      if (!finished || finished.calledMs !== row.calledMs) return false;
      const live = processReader();
      if (live.some(p => p.pid === row.launcherPid) || queue.processSeats(live).some(p => p.name === row.name)) return false;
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
      const request = store.file(`${entry.name}.request.json`);
      io.writeFileSync(request, JSON.stringify({ entry, owner, backendPath, settings, calledMs: row.calledMs, expectedHead: row.expectedHead, root: cfg.root, stateDir: store.dir }) + '\n', { flag: 'wx' });
      const out = io.openSync(store.file(`${entry.name}.worker.out`), 'wx');
      // Contract with tick: a throw means no worker exists, so the reservation is released.
      // Nothing after a spawn with a pid may throw.
      let child;
      try {
        child = spawn(process.execPath, [path.join(__dirname, '../ops-tools/seat-queue-worker.cjs'), request], {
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
module.exports = { readJson, windowsArgv, processes, Store, tail, kernelLines, adapter, cleanEnv, loadBackend, resumeRows };
