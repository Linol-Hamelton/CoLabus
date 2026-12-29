'use strict';
// dry-run: what makes the dry run of a launch change nothing. A dry run starts no seat and changes no byte and no file time in
// the folders its launch names: the runtime folder, the worktree with its Git folder and the launch work root. A list of the
// writes somebody found does not keep that promise, because nobody can show such a list complete. Three rules keep it, and
// each lives in one function of this file:
//   the sign   enter() is called once, at the entry of the launch wrapper, and decides whether this process is a dry run.
//              Every step asks active(). The sign is a variable of the process environment, so a child process started with
//              that environment has it, and the process door adds it to an environment a caller built itself.
//   Git        every start of git by this process passes gitForm(). In a dry run a command of READING passes, in the form
//              that neither rewrites the index file nor stores an object; every other command is refused by name.
//   files      every file write and folder creation of this process passes writeCheck(). In a dry run a write below a
//              protected folder is refused by name. A write elsewhere stays on record (outside), so a test shows there was
//              none. The places of the strict-reader helper are the named exception, wherever they lie: its cache folder,
//              and its own folders in the temp folder of this process, which for a seat lies inside the launch work root.
// A program started beside git is counted (seen) and is no part of this process: it writes where its temp folder is, and Windows
// PowerShell makes and removes a file there at every start. The temp folder of a seat lies inside the launch work root, so the
// process door gives a program whose temp folder lies below a protected folder one outside them (tempOutside).
// The doors stand below every caller: install() puts them in front of the functions of node:child_process and node:fs that
// start a process or change a file. A module loaded after this one gets them however it imports them, and the launch wrapper
// loads this module before anything else; a caller of this package also asks the Git door by name (git), so it does not
// depend on that order. A refusal throws, and it stays on record (refusals) whatever the caller does with the error: a dry
// run cannot print its answer over a write that was refused.
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { physicalPathSync } = require('../../../.ai/bin/lib/real-path.cjs');

// One record of the process for every copy of this module: the folders, what was refused, what passed, and the rules in force.
const SLOT = Symbol.for('colabus.dry-run');
const slot = globalThis[SLOT] || (globalThis[SLOT] = { rules: null, real: null, roots: [], refusals: [], outside: [], git: [], starts: [] });

// Rule 1, the sign.
const SIGN = 'COLABUS_DRY_RUN';
const active = () => process.env[SIGN] === '1';
// The one decision. on: this process is a dry run; roots: the folders it must leave as they are. Returns the way back, for a
// caller that runs more than one launch in a process.
function enter(on, roots = []) {
  const before = process.env[SIGN];
  if (on) process.env[SIGN] = '1'; else delete process.env[SIGN];
  Object.assign(slot, { roots: [], refusals: [], outside: [], git: [], starts: [] });
  if (on) protect(...roots);
  return () => { if (before === undefined) delete process.env[SIGN]; else process.env[SIGN] = before; };
}
const fold = p => (process.platform === 'win32' ? p.toLowerCase() : p);
const text = target => (target instanceof URL ? require('node:url').fileURLToPath(target) : Buffer.isBuffer(target) ? target.toString() : String(target));
// The physical place of a path that may not exist yet: its nearest existing ancestor, resolved, and the rest below it.
function place(target) {
  return fold(physicalPathSync(text(target)));
}
const below = (dir, file) => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
function protect(...dirs) {
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !dir) continue;
    const at = place(dir);
    if (!slot.roots.includes(at)) slot.roots.push(at);
  }
}
function refuse(door, what, detail) {
  const code = door === 'git' ? 'DRY_RUN_GIT_REFUSED' : 'DRY_RUN_WRITE_REFUSED';
  const record = { door, what, detail };
  slot.refusals.push(record);
  throw Object.assign(new Error(`${code} ${what} ${detail}`), { code, dryRun: record });
}
const refusals = () => slot.refusals.slice();
const outside = () => slot.outside.slice();
const seen = () => ({ git: [...new Set(slot.git)].sort(), starts: [...new Set(slot.starts)].sort() });

// Rule 2, the door of Git.
// The commands a dry run may ask, each with the forms of it that read. A rule answers null, or the reason of the refusal.
const names = rest => rest.filter(a => !String(a).startsWith('-'));
const noFile = rest => (rest.some(a => /^--output(?:=|$)/.test(a)) ? 'writes-a-file' : null);
const only = (...forms) => rest => (forms.includes(names(rest)[0]) ? null : 'not-a-reading-form');
const CONFIG_READS = ['--get', '--get-all', '--get-regexp', '--list', '-l', '--default'];
const CONFIG_WRITES = ['--add', '--unset', '--unset-all', '--replace-all', '--rename-section', '--remove-section', '--edit', '-e'];
const READING = Object.freeze({
  'rev-parse': () => null, 'rev-list': () => null, 'merge-base': () => null, 'cat-file': () => null, 'ls-files': () => null,
  'ls-tree': () => null, 'for-each-ref': () => null, 'show-ref': () => null, 'ls-remote': () => null, grep: () => null, status: () => null, version: () => null,
  '--version': () => null, log: noFile, show: noFile, diff: noFile, 'diff-tree': noFile, reflog: only('show', 'exists'),
  branch: rest => (rest.includes('--show-current') || rest.includes('--list') ? null : 'not-a-reading-form'),
  worktree: only('list'), notes: only('list', 'show'), remote: rest => (names(rest).length ? 'not-a-reading-form' : null),
  tag: rest => (rest.includes('--list') || rest.includes('-l') ? null : 'not-a-reading-form'),
  'symbolic-ref': rest => (names(rest).length < 2 && !rest.some(a => ['-d', '--delete', '-m'].includes(a)) ? null : 'not-a-reading-form'),
  config: rest => (rest.some(a => CONFIG_READS.includes(a)) && !rest.some(a => CONFIG_WRITES.includes(a)) ? null : 'not-a-reading-form'),
});
// The options git takes before its command; -c values are kept, they may state the reading form of the comparison.
const BEFORE_VALUE = ['-C', '-c', '--git-dir', '--work-tree'];
const BEFORE_FLAG = /^(?:--no-pager|--no-replace-objects|--no-optional-locks|--literal-pathspecs|--(?:git-dir|work-tree)=.*)$/;
function command(args) {
  const config = [];
  let i = 0;
  for (; i < args.length; i++) {
    const a = String(args[i]);
    if (BEFORE_VALUE.includes(a)) { if (a === '-c') config.push(String(args[i + 1])); i++; } else if (!BEFORE_FLAG.test(a)) break;
  }
  return { config, name: i < args.length ? String(args[i]) : '', rest: args.slice(i + 1).map(String) };
}
// git diff rewrites the index file when it compares the working tree and a tracked file has a new time over the same bytes,
// also under GIT_OPTIONAL_LOCKS=0. It does not when the caller states diff.autoRefreshIndex=false; then --raw and the name
// lists name such a file as changed, so a caller that asks for the working tree states the form itself and drops those rows
// (the intake of a launch does). Without the statement such a call is refused. A comparison with the index (--cached), of
// two revisions or of two files has no such step, and the door states the form for it.
const READING_FORM = /^diff\.autorefreshindex=false$/i;
function comparesWorkingTree(rest) {
  if (rest.some(a => ['--cached', '--staged', '--no-index'].includes(a))) return false;
  const end = rest.indexOf('--'), revisions = names(end < 0 ? rest : rest.slice(0, end));
  return revisions.length < 2 && !revisions.some(a => a.includes('..'));
}
// The form of one git call: as given outside a dry run; inside one the reading form, or the refusal.
function gitForm(args = [], options = {}) {
  if (!active()) return { args, options };
  const { config, name, rest } = command(args);
  const reason = Object.hasOwn(READING, name) ? READING[name](rest) : 'not-a-reading-command';
  if (reason) refuse('git', `git ${name}`.trim(), reason);
  const stated = config.some(c => READING_FORM.test(c));
  if (name === 'diff' && !stated && comparesWorkingTree(rest)) refuse('git', 'git diff', 'refreshes-the-index-file');
  slot.git.push(name);
  return { args: name === 'diff' && !stated ? ['-c', 'diff.autoRefreshIndex=false', ...args] : args,
    options: { ...options, env: { ...(options.env || process.env), GIT_OPTIONAL_LOCKS: '0', [SIGN]: '1' } } };
}
// The door by name, for a caller of this package: run is spawnSync or what stands in for it.
function git(run, args, options) {
  const form = slot.rules.gitForm(args, options);
  return run('git', form.args, form.options);
}
const program = file => path.basename(text(file ?? '')).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
const firstWord = line => /^\s*"?([^\s"]+)/.exec(String(line ?? ''))?.[1] || '';
// The arguments of one process start. git goes to its door; any other program is counted and gets the sign.
function startForm(fn, a) {
  if (!active()) return a;
  if (fn === 'exec' || fn === 'execSync') {
    if (program(firstWord(a[0])) === 'git') refuse('git', 'git', 'a-command-line-the-door-cannot-read');
    slot.starts.push(program(firstWord(a[0])));
    return a;
  }
  // (file, args, options, ...) with the arguments and the options each given, left empty or left out.
  const args = Array.isArray(a[1]) ? a[1] : [], at = Array.isArray(a[1]) || (a[1] == null && a.length > 1) ? 2 : 1;
  const given = a[at] !== null && typeof a[at] === 'object', options = given ? a[at] : {};
  const rest = a.slice(given || (a[at] == null && a.length > at) ? at + 1 : at);
  if (options.shell && program(firstWord(a[0])) === 'git') refuse('git', 'git', 'a-command-line-the-door-cannot-read');
  if (fn !== 'fork' && program(a[0]) === 'git') {
    const form = slot.rules.gitForm(args, options);
    return [a[0], form.args, form.options, ...rest];
  }
  slot.starts.push(program(options.shell ? firstWord(a[0]) : a[0]));
  const moved = tempOutside(options.env || process.env);
  return [a[0], args, options.env || moved ? { ...options, env: { ...(options.env || process.env), [SIGN]: '1', ...moved } } : options, ...rest];
}
// The temp folder of a started program. When a temp variable of its environment names a folder below a protected folder, each
// of them gets the temp folder of the user or of the system, the first that is there and lies outside the protected folders;
// when there is none the environment stays as it is.
const TEMP_NAMES = ['TEMP', 'TMP', 'TMPDIR'];
// The temp folder of the system: what the platform answers when no variable names one.
function systemTemp() {
  const named = TEMP_NAMES.map(k => [k, process.env[k]]);
  try { for (const [k] of named) delete process.env[k]; return os.tmpdir(); } finally { for (const [k, v] of named) if (v !== undefined) process.env[k] = v; }
}
function tempOutside(env) {
  const kept = dir => { const at = place(dir); return slot.roots.some(root => below(root, at)); };
  const keys = Object.keys(env).filter(k => env[k] && TEMP_NAMES.includes(process.platform === 'win32' ? k.toUpperCase() : k));
  if (!keys.some(k => kept(env[k]))) return null;
  const free = [process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Temp'), systemTemp()].find(dir => dir && there(dir, true) && !kept(dir));
  return free ? Object.fromEntries(keys.map(k => [k, free])) : null;
}

// Rule 3, the door of files.
// The strict reader of the kernel builds its helper once for a user, at the first guarded read of any command: into its cache
// folder, with its own folders in the temp folder of the process. These are the places a dry run may write.
function helperPlace(at) {
  const cache = process.env.READ_HANDLE_CACHE_DIR || (process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'read-handle-cache') : null);
  if (cache && path.isAbsolute(cache) && below(place(cache), at)) return true;
  const temp = place(os.tmpdir());
  return below(temp, at) && /^path-handle-[A-Za-z0-9]{0,6}$/i.test(path.relative(temp, at).split(path.sep)[0]);
}
// One write: op is the function asked, target the path it would change. A file handle is no path: its open passed here.
function writeCheck(op, target) {
  if (!active() || !(typeof target === 'string' || Buffer.isBuffer(target) || target instanceof URL)) return;
  const at = place(target);
  if (helperPlace(at)) return;
  if (slot.roots.some(dir => below(dir, at))) refuse('file', op, text(target));
  slot.outside.push({ op, target: text(target) });
}
const opensToWrite = flags => (typeof flags === 'number'
  ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0
  : typeof flags === 'string' && !/^(?:r|rs|sr)$/.test(flags));
const there = (p, dir) => { try { const st = fs.lstatSync(p); return dir ? st.isDirectory() : true; } catch { return false; } };
// Which arguments of a function of node:fs name what it changes. Asking for a folder that is there, or the removal of what
// is not there, changes nothing and passes. A change of the times, the mode or the owner of a file through its handle has
// no path to judge and needs no handle opened for writing: in a dry run it is refused.
const CHANGES = {
  writeFile: a => [a[0]], appendFile: a => [a[0]], mkdtemp: a => [a[0]], truncate: a => [a[0]], utimes: a => [a[0]], lutimes: a => [a[0]],
  chmod: a => [a[0]], lchmod: a => [a[0]], chown: a => [a[0]], lchown: a => [a[0]], createWriteStream: a => [a[0]],
  mkdir: a => (a[1] && a[1].recursive && typeof a[0] !== 'number' && there(text(a[0]), true) ? [] : [a[0]]),
  rm: a => (there(text(a[0])) ? [a[0]] : []), rmdir: a => (there(text(a[0])) ? [a[0]] : []), unlink: a => (there(text(a[0])) ? [a[0]] : []),
  rename: a => [a[0], a[1]], copyFile: a => [a[1]], cp: a => [a[1]], symlink: a => [a[1]], link: a => [a[1]],
  open: a => (opensToWrite(a[1]) ? [a[0]] : []),
};
const THROUGH_A_HANDLE = ['futimes', 'fchmod', 'fchown'];
function writeForm(name, a) {
  if (!active()) return a;
  if (THROUGH_A_HANDLE.includes(name)) refuse('file', name, 'through-a-file-handle');
  for (const target of CHANGES[name](a)) slot.rules.writeCheck(name, target);
  return a;
}

// The doors are put in once for the process; the rules they ask are those of the copy of this module installed last, so a
// test can put changed rules in force and the original back.
function install(rules = module.exports) {
  slot.rules = rules;
  if (slot.real) return;
  slot.real = {};
  const door = (owner, key, ask) => {
    const real = owner[key];
    if (typeof real !== 'function') return;
    slot.real[`${owner === cp ? 'child_process' : owner === fs ? 'fs' : 'fs.promises'}.${key}`] = real;
    const asked = function (...a) { return real.apply(this, ask(a)); };
    // What the function carries stays with it; the promise form of a process start asks the door as well.
    const { [util.promisify.custom]: promised, ...carried } = Object.getOwnPropertyDescriptors(real);
    Object.defineProperties(asked, carried);
    if (typeof promised?.value === 'function') Object.defineProperty(asked, util.promisify.custom, { ...promised, value: (...a) => promised.value(...ask(a)) });
    owner[key] = asked;
  };
  for (const fn of ['spawnSync', 'execFileSync', 'execSync', 'spawn', 'execFile', 'exec', 'fork']) door(cp, fn, a => slot.rules.startForm(fn, a));
  for (const name of [...Object.keys(CHANGES), ...THROUGH_A_HANDLE]) {
    for (const [owner, key] of [[fs, `${name}Sync`], [fs, name], [fs.promises, name]]) door(owner, key, a => slot.rules.writeForm(name, a));
  }
}
module.exports = { SIGN, READING, active, enter, protect, refusals, outside, seen, gitForm, git, startForm, writeCheck, writeForm, install };
install();
