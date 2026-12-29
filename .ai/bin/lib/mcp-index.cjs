'use strict';
// Advisory search indexes only. Reuses mcp-wiring's qmd update/embed and the locally cached
// codebase-memory index_repository command. No installation, collection removal, or gate input.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, spawn } = require('node:child_process');
const safe = require('./path-safe.cjs');
const repoPaths = require('../repo-paths.cjs');
const STATE = '.ai/runtime/mcp-index-state.json';
const VERSION = 1;
const IDS = ['qmd-update', 'qmd-embed', 'codebase-memory'];
const OPTIONS = 'qmd:update,embed;codebase-memory:fast';
const SHA = /^[a-f0-9]{40}$/;

function identity(root, run = spawnSync) {
  root = fs.realpathSync(root);
  const git = args => {
    const r = run('git', ['-C', root, ...args], { encoding: 'utf8', env: repoPaths.closedGitEnv(), windowsHide: true, timeout: 10000, maxBuffer: 1024 * 1024 });
    if (r.error || r.status !== 0 || r.signal) throw Error('git-unavailable');
    return String(r.stdout);
  };
  const head = git(['rev-parse', 'HEAD']).trim(), tree = git(['rev-parse', 'HEAD^{tree}']).trim();
  const headAt = Number(git(['show', '-s', '--format=%ct', 'HEAD']).trim()) * 1000;
  const dirty = Boolean(git(['status', '--porcelain=v1', '-z', '--untracked-files=normal']));
  if (!SHA.test(head) || !SHA.test(tree) || !Number.isFinite(headAt) || headAt <= 0) throw Error('identity-unavailable');
  // Detect a HEAD change during the queries themselves.
  if (git(['rev-parse', 'HEAD']).trim() !== head) throw Error('head-moved');
  return { root, head, tree, headAt, dirty, version: VERSION, options: OPTIONS };
}
function same(a, b) { return ['root', 'head', 'tree', 'headAt', 'dirty', 'version', 'options'].every(k => a?.[k] === b?.[k]); }
function assess(current, state, now = Date.now()) {
  if (!current || current.dirty) return { ok: false, reason: 'checkout-dirty-or-unknown' };
  if (!state || state.schema !== 'mcp-index/1' || !same(current, state.identity)) return { ok: false, reason: 'index-identity-stale-or-unknown' };
  if (!Number.isFinite(state.updatedAt) || state.updatedAt < current.headAt || state.updatedAt > now) return { ok: false, reason: 'index-time-before-head-or-invalid' };
  if (state.status !== 'complete' || !Array.isArray(state.items) || state.items.length !== IDS.length ||
      !IDS.every(id => state.items.filter(i => i.id === id && i.status === 'ok' && i.exitCode === 0).length === 1)) return { ok: false, reason: 'index-refresh-incomplete' };
  return { ok: true, reason: 'fresh' };
}
function readState(root) {
  const g = safe.readFileGuarded(root, path.join(root, STATE));
  if (!g.ok || g.bytes.length > 16384) return null;
  try { return JSON.parse(g.bytes.toString('utf8')); } catch { return null; }
}
function freshness(root, opts = {}) {
  try {
    if (typeof root !== 'string' || !path.isAbsolute(root)) throw Error('root-unknown');
    const main = (opts.mainRoot || repoPaths.commonDir)(root);
    if (!main.ok) throw Error('main-checkout-unknown');
    const current = (opts.identity || identity)(main.root);
    const result = assess(current, (opts.readState || readState)(current.root), opts.now?.() ?? Date.now());
    return { ...result, root: current.root, head: current.head };
  } catch { return { ok: false, reason: 'index-freshness-unavailable' }; }
}
const warning = r => r.ok ? null : `MCP_INDEX WARN ${r.reason}; refresh with node .ai/bin/mcp-wiring.cjs host refresh --root MAIN_CHECKOUT`;

// Resolve existing programs only; never execute an npm downloader or a shell-built command.
function commands(root, env = process.env) {
  const regular = file => { try { return fs.statSync(file).isFile(); } catch { return false; } };
  const candidates = [env.COLABUS_QMD_BIN, env.APPDATA && path.join(env.APPDATA, 'npm/node_modules/@tobilu/qmd/bin/qmd')].filter(Boolean);
  const qmd = candidates.find(p => path.isAbsolute(p) && regular(p));
  const cbm = require('./seat-mcp.cjs').servers({ env }).list.find(s => s.name === 'codebase-memory');
  const q = action => qmd ? { command: process.execPath, args: [qmd, action] }
    : process.platform !== 'win32' ? { command: 'qmd', args: [action] } : null;
  return [
    { id: IDS[0], ...q('update') }, { id: IDS[1], ...q('embed') },
    { id: IDS[2], ...(cbm ? { command: cbm.command, args: [...cbm.args, 'cli', '--quiet', 'index_repository', JSON.stringify({ repo_path: root, mode: 'fast' })] } : {}) },
  ];
}
// A refresh that was cut off leaves its lock behind. The lock names its process and is abandoned only when that process is proven gone
// (owned-temp.cjs). A lock that names no process is abandoned after an hour, far beyond the longest refresh the timeouts below allow.
const LOCK_UNNAMED_MS = 60 * 60 * 1000;
function lockAbandoned(lock, stat, now) {
  let owner;
  try { owner = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { owner = null; }
  return Number.isSafeInteger(owner?.pid) ? require('./owned-temp.cjs').ownerState(owner).dead : now - Number(stat.mtimeMs) > LOCK_UNNAMED_MS;
}
function openLock(lock, now) {
  try { return fs.openSync(lock, 'wx'); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const seen = fs.lstatSync(lock, { bigint: true });
    if (!seen.isFile() || !lockAbandoned(lock, seen, now)) throw e;
    const named = fs.lstatSync(lock, { bigint: true });
    if (named.ino !== seen.ino || named.dev !== seen.dev) throw e;
    fs.unlinkSync(lock);
    return fs.openSync(lock, 'wx');
  }
}
function refresh(root, opts = {}) {
  const now = opts.now || Date.now, info = opts.identity || identity;
  const result = { status: 'incomplete', items: [], updatedAt: null, identity: null, schema: 'mcp-index/1' };
  let fd, lock, lockStat;
  try {
    root = fs.realpathSync(root);
    for (const rel of ['.ai', '.ai/runtime']) {
      const made = safe.mkdirGuarded(root, path.join(root, rel));
      if (!made.ok && safe.realInside(root, path.join(root, rel)).type !== 'dir') throw Error('runtime-unavailable');
    }
    lock = path.join(root, '.ai/runtime/mcp-index.lock');
    const guarded = safe.realInside(root, lock, { refuseHardlinks: true });
    if (!guarded.ok) throw Error('lock-path-refused');
    fd = openLock(lock, now()); lockStat = fs.fstatSync(fd, { bigint: true });
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, host: os.hostname(), createdAt: new Date().toISOString() })}\n`);
    const before = info(root); result.identity = before;
    const write = opts.writeState || ((r, state) => safe.writeAtomicGuarded(path.join(r, STATE), Buffer.from(JSON.stringify(state) + '\n'), { root: r }));
    // Invalidate a previous success BEFORE any indexer can modify its data. A failed final
    // write leaves this running outcome visible, never the older success.
    const pending = write(root, { ...result, status: 'running', updatedAt: now() });
    if (!pending.ok || pending.closeError) throw Error('outcome-write-refused');
    const unchanged = () => { try { return same(before, info(root)); } catch { return false; } };
    const tasks = (opts.commands || commands)(root, opts.env || process.env);
    for (const task of tasks) {
      let item = { id: task.id, status: 'failed', exitCode: null };
      try {
        if (!unchanged()) item.reason = 'checkout-moved-or-dirty';
        else if (!task.command) item.reason = 'program-unavailable';
        else if (task.id === 'qmd-embed' && result.items[0]?.status !== 'ok') item.reason = 'update-incomplete';
        else {
          const r = (opts.run || spawnSync)(task.command, task.args, { cwd: root, env: repoPaths.closedGitEnv(opts.env || process.env), windowsHide: true, timeout: 120000, stdio: 'ignore' });
          item.exitCode = Number.isInteger(r.status) ? r.status : null;
          item.status = !r.error && !r.signal && r.status === 0 && unchanged() ? 'ok' : 'failed';
          if (item.status !== 'ok') item.reason = 'command-failed-or-checkout-moved';
        }
      } catch { item.reason = 'command-threw'; }
      result.items.push(item);
    }
    result.updatedAt = now();
    result.status = unchanged() && result.items.length === IDS.length && IDS.every(id => result.items.some(i => i.id === id && i.status === 'ok')) ? 'complete' : 'incomplete';
    const saved = write(root, result);
    if (!saved.ok || saved.closeError) { result.status = 'incomplete'; result.reason = 'outcome-write-refused'; }
    if (!unchanged()) result.status = 'incomplete';
  } catch (e) { result.reason = e.code === 'EEXIST' ? 'refresh-already-running' : 'refresh-unavailable'; }
  finally {
    if (fd !== undefined) {
      try {
        const named = fs.lstatSync(lock, { bigint: true });
        if (named.isFile() && named.ino === lockStat.ino && named.dev === lockStat.dev) fs.unlinkSync(lock);
      } catch { /* advisory: an uncertain lock is left for the operator */ }
      try { fs.closeSync(fd); } catch { /* no success is claimed */ }
    }
  }
  return result;
}
function schedule(root, opts = {}) {
  // The actual work is detached and serialised by refresh's exclusive lock. Landing/launch never wait for an indexer.
  try {
    const child = (opts.spawn || spawn)(process.execPath, [path.resolve(__dirname, '../mcp-wiring.cjs'), 'host', 'refresh', '--root', root],
      { cwd: root, env: repoPaths.closedGitEnv(opts.env || process.env), detached: true, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {});
    if (!Number.isInteger(child.pid) || child.pid <= 0) return 'MCP_INDEX WARN refresh could not start';
    child.unref();
    return `MCP_INDEX refresh requested pid=${child.pid}; completion is checked by seat freshness`;
  } catch { return 'MCP_INDEX WARN refresh could not start'; }
}
module.exports = { STATE, VERSION, OPTIONS, IDS, identity, same, assess, freshness, warning, commands, refresh, schedule };
