'use strict';
// MiniMax Code headless contract. The guard takes its Git runner from the caller and snapshots the guarded checkouts.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { decode, decodeText, parseJsonUnique } = require('./text-safe.cjs');
const realPath = require('./real-path.cjs');
const MODELS = Object.freeze(['minimax/MiniMax-M3', 'minimax/MiniMax-M3.1-Flash', 'minimax/MiniMax-M4']);
const SEAT_TIMEOUT_MS = 60 * 60 * 1000;
const describe = model => MODELS.includes(model) ? { provider: 'minimax', identity: model.slice(8), family: 'minimax' } : null;

const READER_ROLES = Object.freeze(['reader', 'reviewer', 'pre-review', 'certifier']);
// Owner directive: a reader seat runs on the owner's own mcode login in place (the default data
// directory; nothing copied, no API key, no separate data directory). --permission smart lets a reader run git
// and node and write inside its worktree, but its file tool also writes outside it (measured live), so the
// launcher snapshots the guarded checkouts before the run and refuses the verdict when one of them changed.
// Author roles stay refused: an author writes by design and the guard cannot tell its writes apart.
// refusal(role, { login, guard }): null when a reader seat may start, else the named reason (what to set or do).
function refusal(role, { login, guard, worktree } = {}) {
  if (!READER_ROLES.includes(role)) return 'mcode-author-isolation-unproved';
  if (!login || login.ok !== true) return (login && login.reason) || 'mcode-login-unconfigured: the launcher passes the owner login plan of docs/ops/client-home.json';
  if (!guard || guard.ok !== true) return (guard && guard.reason) || `mcode-outside-guard-unconfigured: set ${GUARD_ENV} to the checkouts the seat must not change`;
  if (typeof worktree === 'string' && CMD_UNSAFE.test(worktree)) return CMD_UNSAFE_REASON;
  return null;
}
// The client is a .cmd file, so its command line passes through cmd.exe, which reads these characters of a path again instead of
// passing them on: & ends the command, ^ is dropped, %NAME% (and !NAME! when delayed expansion is on) is replaced by a variable.
// A worktree whose path holds one of them is refused by name; every other character reaches the client as written (measured).
const CMD_UNSAFE = /[%!^&|<>"]/;
const CMD_UNSAFE_REASON = 'mcode-worktree-cmd-unsafe: the seat worktree path holds a character that cmd.exe reads again on the way to the client (one of % ! ^ & | < > "); use a worktree whose path has none of them';
function assertLaunch(role, ctx) { const r = refusal(role, ctx); if (r) throw new Error(r); }

// The guard: the main checkout and every root named in GUARD_ENV (separated by the path delimiter), never the seat worktree itself.
const GUARD_ENV = 'COLABUS_MCODE_GUARD_ROOTS';
const norm = p => path.resolve(p).toLowerCase();
const SEAT = new WeakMap(); // the roots of a plan -> the seat worktree the plan was made for
function guardPlan({ worktree, mainRoot, env = process.env, delimiter = path.delimiter } = {}) {
  const named = typeof env[GUARD_ENV] === 'string' ? env[GUARD_ENV].split(delimiter).map(s => s.trim()).filter(Boolean) : [];
  const roots = [];
  for (const r of [mainRoot, ...named]) {
    if (typeof r !== 'string' || !r || !path.isAbsolute(r) || /^[\\/]{2}/.test(r)) return { ok: false, reason: `mcode-outside-guard-unconfigured: ${GUARD_ENV} holds a root that is not an absolute local path (or the main checkout is unknown); set it to the checkouts the seat must not change` };
    if (!roots.some(x => norm(x) === norm(r))) roots.push(path.resolve(r));
  }
  if (typeof worktree !== 'string' || roots.some(r => norm(r) === norm(worktree))) return { ok: false, reason: 'mcode-worktree-is-guarded: a reader seat runs in its own linked worktree, never in the main checkout or a guarded root' };
  SEAT.set(roots, worktree);
  return { ok: true, roots };
}
// git(root, args) -> { status, stdout, stderr }. The state of a root is its HEAD and its full porcelain status (untracked files included); each
// listed path carries its content (the sha256 of the bytes of a file, the target of a link), so a second write to a file that was already
// changed is a change too, whatever its size and modification time. The guard expands directories Git lists as one path.
// A listed path that is gone is 'absent' (a removal); any other failure to read it is 'unreadable' with its code.
// The guard asks git only for lists and reads the content itself: every path of the index is listed with the flag git keeps on it
// (ls-files -v) and carries its content too, so a tracked file is compared whatever git thinks of it (an assume-unchanged or
// skip-worktree flag, a sparse checkout, a rewrite of a clean file that keeps its size and time) together with what the index holds for
// it (ls-files -s: its mode, its blob and its stage). With --untracked-files=all, --ignored=traditional lists the files inside ordinary
// ignored directories. Their content is compared the same way, even when the ignore rule predates the run. The state also holds the
// effective git configuration and the place of the git directory.
function hashOf(file, chunk, size = Infinity) {
  const hash = crypto.createHash('sha256'); const fd = fs.openSync(file, 'r');
  try { for (let n, left = size; (n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, left), null)) > 0; left -= n) hash.update(chunk.subarray(0, n)); } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}
function stampOf(root, entry, lstat, read) {
  const file = path.join(root, entry.slice(3));
  let s;
  try { s = lstat(file); } catch (e) { return e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? 'absent' : `unreadable:${(e && e.code) || 'error'}`; }
  try {
    if (s.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
    if (s.isDirectory()) return 'dir';
    if (!s.isFile()) return 'unreadable:unsupported-file-type';
    return `sha256:${read(file)}`;
  } catch (e) { return `unreadable:${(e && e.code) || 'error'}`; }
}
// The status call runs nothing the configuration of the guarded root names (a seat can write that configuration): no fsmonitor program,
// no untracked cache, and every filter driver switched off by its name (a clean or process filter runs under status as soon as a file
// changed and kept its size). Hooks are switched off by the caller's runner. null: the drivers cannot be listed or named, the root is unreadable.
// core.longpaths: without it git on Windows skips a folder whose path is longer than 260 characters with a warning and exit 0. The pin
// wins over the repository's own setting, not over the host's (configOf asks that one back).
const QUIET = Object.freeze(['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'core.longpaths=true']);
function filtersOff(run) {
  const r = run(['config', '--name-only', '-z', '--get-regexp', '^filter[.]']);
  const listed = String((r && r.stdout) || '');
  if (!r || (r.status !== 0 && !(r.status === 1 && !listed))) return null; // exit 1 without output: no driver is configured
  const names = new Set(listed.split('\0').map(key => /^filter\.(.+)\.[^.]+$/is.exec(key)).filter(Boolean).map(m => m[1]));
  if ([...names].some(n => /[=\r\n]/.test(n))) return null;
  return [...names].flatMap(n => ['-c', `filter.${n}.clean=`, '-c', `filter.${n}.smudge=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`]);
}
// Where the git directory of a root is: read from the file system, never asked of git (a seat can write what git would answer from).
// The .git folder of the root, or the folder its .git file names (a linked worktree), and the common directory that folder names.
// Where a path leads is the answer of the real-path helper (a volume without a Mount Manager name is walked, as everywhere in the kernel).
const real = p => { try { return realPath.followedPathSync(p); } catch { return path.resolve(p); } };
function placeOf(root) {
  try {
    const dot = path.join(root, '.git');
    const dir = fs.statSync(dot).isDirectory() ? dot : path.resolve(root, /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(dot, 'utf8'))[1]);
    if (/^[\\/]{2}/.test(dir)) return null;
    let common = dir;
    try { common = path.resolve(dir, fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim()); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (/^[\\/]{2}/.test(common)) return null;
    return { dir: real(dir), common: real(common) };
  } catch { return null; }
}

// A collapsed directory has no Git listing for its contents. Walk it directly, so ignored files and repositories
// with an unborn HEAD are covered as well. A Git directory pointer in such a tree also brings in its ref stores.
// A link in the checkout is stamped without following it. A link in a Git store makes the snapshot unreadable.
function treeEntries(root, name, prefix, lstat, read, list, nested = false) {
  const entries = [];
  const marker = nested ? '=@' : '=G';
  for (const pending = [name]; pending.length;) {
    const rel = pending.pop();
    const file = path.join(root, rel);
    let stamp = stampOf(root, `=@ ${rel}`, lstat, read);
    if (stamp === 'absent') {
      if (!nested && rel === name) continue; // An alternative ref store may not exist.
      stamp = 'unreadable:ENOENT';
    }
    if (stamp === 'dir') {
      try {
        for (const child of list(file, { withFileTypes: true })) pending.push(`${rel}/${child.name}`);
        continue;
      } catch (e) { stamp = `unreadable:${e.code || 'error'}`; }
    }
    if (!nested && stamp.startsWith('link:')) stamp = 'unreadable:linked-ref-store';
    entries.push(`${marker} ${prefix}${rel}\0${stamp}`);
    if (nested && stamp.startsWith('sha256:') && path.posix.basename(rel) === '.git') {
      const place = placeOf(path.dirname(file));
      if (place) {
        const gitPrefix = `${prefix}${rel.slice(0, -4)}`;
        for (const entry of refEntries(place, gitPrefix, lstat, read, list)) entries.push(entry);
        for (const entry of treeEntries(place.dir, 'index', `${gitPrefix}.git/`, lstat, read, list)) entries.push(entry);
      }
    }
  }
  return entries;
}

// The protected files of a Git directory, compared by content: HEAD and every ref store, the hooks Git runs, and the files that
// change what Git reads (shallow commits, grafts, alternates, the info rules). The effective configuration and the index are
// compared through Git's own listings above. Not compared: the object database (content-addressed, and written by the seat's
// own work through the shared common directory), reflogs and the registrations of other worktrees.
const STORES = Object.freeze(['refs', 'packed-refs', 'reftable', 'hooks', 'shallow', 'info/exclude', 'info/attributes',
  'info/sparse-checkout', 'info/grafts', 'objects/info/alternates', 'objects/info/http-alternates']);
function refEntries(place, prefix, lstat, read, list) {
  const local = ['HEAD', ...STORES].flatMap(name => treeEntries(place.dir, name, `${prefix}.git/`, lstat, read, list));
  if (place.dir === place.common) return local;
  return local.concat(STORES.flatMap(name => treeEntries(place.common, name, `${prefix}.git-common/`, lstat, read, list)));
}
// Every git call of the guard is pinned to that place. --git-dir and --work-tree on the command line win over GIT_DIR and GIT_WORK_TREE
// of the environment and over core.worktree and core.bare of the repository configuration; replace refs are not followed (a replaced
// HEAD commit makes a changed and staged file look clean under an unchanged HEAD); the status call writes nothing into the index it reads
// (so the one hook a status call can reach, post-index-change, has nothing to follow, whatever hooks folder the caller's runner names).
// No object is fetched: a repository that names a promisor remote answers a missing object by starting a transport (the upload-pack
// program of the remote, core.sshCommand, GIT_SSH_COMMAND, a credential helper); with the switch the call fails and the root is unreadable.
// These switches and the ones of the status call are the whole list of what starts a program for the calls the guard makes: no call
// prints a patch (no textconv, no external diff), opens a transport, writes a ref or the index, or starts another git, and a builtin
// command is never an alias or behind a pager on a pipe. An included configuration file is read by the same listing and loses to the pins.
const pinsOf = (root, place) => [`--git-dir=${place.dir}`, `--work-tree=${root}`, '--no-replace-objects', '--no-optional-locks', '--no-lazy-fetch', ...QUIET];
// What the command line cannot pin (GIT_INDEX_FILE, GIT_COMMON_DIR of the environment) is asked back: an answer that is not the place
// of the root leaves the root unreadable, with the name of what moved. null: git answers for this checkout.
function strayOf(root, place, run) {
  const r = run(['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-path', 'index']);
  const said = r && r.status === 0 ? String(r.stdout).split('\n').map(s => s.trim()).filter(Boolean) : [];
  const want = [['work tree', root], ['common directory', place.common], ['index', path.join(place.dir, 'index')]];
  if (said.length !== want.length) return 'git state';
  const off = want.find(([, p], i) => norm(real(said[i])) !== norm(real(p)));
  return off ? `git answers for another ${off[0]} than the one of this checkout: clear the git location variables of the launcher environment` : null;
}
// The effective configuration: every key of every file and scope git reads for the root (the repository, the worktree, an included file,
// the user's, the system's). branch.* and remote.* are left out: any session that makes a branch with an upstream writes them into the
// configuration the worktrees share, and no call of the guard reads them. null: the configuration cannot be listed.
// short: core.longpaths is the one setting of the status call that the command line does not pin. Git on Windows reads it of the system's
// and the user's configuration over the command line (measured on git 2.53.0.windows.2: off in either file, -c core.longpaths=true changes
// nothing and a path longer than 260 characters is skipped with a warning and exit 0). So it is asked back from the same listing: a value
// of it in either scope that is not on leaves the root unreadable by name. Git on another system does not read the key.
const HOST_SCOPE = /^(?:system|global)$/;
const LONG_PATHS = /^core\.longpaths(?:\n(.*))?$/is;
const SHORT_PATHS = "core.longpaths is off in the user's or the system's git configuration, and git on Windows reads it there over the command line (a path longer than 260 characters would be skipped): set it to true there or remove it";
function configOf(run) {
  const r = run(['config', '--list', '-z', '--show-scope', '--show-origin']);
  const fields = r && r.status === 0 ? String(r.stdout).split('\0') : [''];
  if (fields.pop() !== '' || !fields.length || fields.length % 3) return null;
  const hash = crypto.createHash('sha256');
  let short = false;
  for (let i = 0; i < fields.length; i += 3) {
    if (!/^(branch|remote)\./.test(fields[i + 2])) hash.update(`${fields[i]}\0${fields[i + 1]}\0${fields[i + 2]}\0`);
    const key = HOST_SCOPE.test(fields[i]) && LONG_PATHS.exec(fields[i + 2]);
    if (key && key[1] !== undefined && !/^(?:true|yes|on|[+-]?\d*[1-9]\d*)$/i.test(key[1])) short = true; // on: a key without a value, a whole number that is not zero
  }
  return { digest: hash.digest('hex'), short: short && process.platform === 'win32' };
}
// A status entry is two state letters, a space and a path (no rename pair: --no-renames lists the old path as a removal of its own);
// an index entry is the flag letter of ls-files -v, what ls-files -s holds for the path (mode, blob, stage), a tab and the path. Any
// other shape leaves the root unreadable.
const STATUS_ENTRY = /^[ MADUT?!]{2} ./s;
const INDEX_ENTRY = /^([A-Za-z?]) ([0-7]{6} [0-9a-f]{40,64} [0-3])\t(.+)$/s;
// A submodule (an index entry of mode 160000) is a checkout of its own with a configuration of its own, and git status of the parent
// would start git inside it under that configuration (its filter drivers; any program named there runs). So the status call of the
// parent leaves the inside of every submodule alone (--ignore-submodules=dirty on the command line wins over every submodule setting of
// the configuration and of .gitmodules; the commit a submodule stands on is still compared, read by the same process), and the guard
// reads each checked out submodule itself, the way it reads a root: its own place, its own pins, its own drivers switched off, its own
// lists (and its own submodules). Its paths join the state of the root under the path of the submodule. A submodule folder that is
// empty or absent holds nothing to read, a link in its place is not followed (its target is its stamp), and a folder that holds files
// but no .git entry is one git reads nothing of: it leaves the root unreadable by name, like a submodule whose state cannot be read.
const GITLINK = '160000 ';
const NO_CHECKOUT = 'its folder holds files and no checkout (run git submodule update --init for it or empty the folder)';
function insideOf(root, name, git, lstat, read, why, list) {
  const dir = path.join(root, name);
  let held;
  try { held = lstat(dir).isDirectory() ? fs.readdirSync(dir) : []; } catch (e) { held = e && (e.code === 'ENOENT' || e.code === 'ENOTDIR') ? [] : null; }
  if (held && !held.length) return [];
  const s = held && held.includes('.git') ? stateOf(dir, git, lstat, read, why, list) : null;
  if (!s) { why.set(root, `submodule ${name}: ${!held ? 'its folder cannot be listed' : held.includes('.git') ? why.get(dir) || 'git state' : NO_CHECKOUT}`); return null; }
  const under = e => `${e.slice(0, 3)}${name}/${e.slice(3)}`;
  return [`=@ ${name}\0checkout:${s.head}:${s.config}:${s.place}`, ...s.entries.map(under), ...s.tracked.map(under)];
}
// Git lists what it could read. A path it cannot read it skips, and the call still ends with exit 0: with a warning on stderr (measured on
// git 2.53.0.windows.2: a folder that may not be listed, a junction that leads nowhere or back into the checkout, a path past the length
// git can open, an attributes file that may not be read) or without a word (a second file under a name git folds onto a tracked one in a
// case-sensitive folder; anything inside a folder named .git that is no repository). A write into a skipped path is in no list, so the
// lists are never taken on trust. First, whatever a call of the guard writes to stderr leaves the root unreadable, with its first line
// as the reason; a runner that hands over no stderr leaves it unreadable too.
const NO_STDERR = 'the git runner hands over no stderr, so a warning of git about a skipped path would be lost: give the guard a runner that returns it';
function warningOf(said) {
  for (const text of said) {
    if (typeof text !== 'string' && !Buffer.isBuffer(text)) return NO_STDERR;
    const line = String(text).split('\n').map(s => s.trim()).find(Boolean);
    if (line) return `git went on after a warning, so its lists may miss a path: ${line.replace(/\s+/g, ' ').slice(0, 200)}`;
  }
  return null;
}
// Second, the guard walks the folders of the checkout itself and holds every name on the disk against the lists: a folder that cannot be
// listed and a name no list holds leave the root unreadable by name. The Git ref stores, collapsed directories and submodules
// have their own content scans below.
// A name that differs from a listed one only by case is that path when both spellings lead to one file (a folder that folds case); a
// link git lists is one path, and a junction it walked through is walked the same way (a loop ends where git's own walk ended: in a
// folder that cannot be listed). git names no junction it walked through and none that leads to an empty folder, so each of them joins the
// state with its target (links).
const fold = name => name.toLowerCase();
// The shared work folder of a guarded checkout: every launcher, tool and seat writes there all the time (the pulse and the wrapper of this
// seat too), so an untracked or ignored path below it says nothing about this seat. A caller that hands over
// the own records of the reading (ownRecords) gets that folder left out, and those records compared by their exact names, read from the disk
// and not from a list of git. A tracked file below the folder and a link in its place stay guarded; a caller without the list compares all.
const SHARED = '.ai/runtime';
const sharedEntry = e => /^(?:\?\?|!!) /.test(e) && e.startsWith(`${SHARED}/`, 3);
// The records that decide whether the reading of a seat counts: the landing check takes the head from the terminal and the launch record, the
// call file holds the outcome of the launch, the override lifts the launch gate of the stream. The launcher writes the first three outside
// the two snapshots of the client run and never writes the override. Not in the list, because the wrapper and the pulse write them while
// the client works: NAME.running.json, NAME.launch.out, heartbeat-NAME.txt. names: the seat and the launch it continues. PULSE is no record but
// the one file of the folder that a launcher loads as code (repo-paths.cjs heartbeatFor); code stays guarded, and no seat has a reason to write it.
const PULSE = 'launcher-heartbeat.cjs';
// underReview: the branches of the package under review. A contract names its stream and its branch as two fields and they may differ: the branch is
// the one of the contract, the stream name stands for it when a caller gives no branch, and when both are known both stay guarded. The answer goes
// with the own records, one list per launch, so the check before the launch and both snapshots of the run read the same one.
const REVIEWED = new WeakMap(); // the own records of a reading -> the branches under review
const underReview = ({ stream, branch }) => [branch, stream].filter(Boolean);
function ownRecords({ names, stream, branch }) {
  const files = names.filter(Boolean).flatMap(n => [`${n}.terminal.json`, `${n}.launch.json`, `${n}-call.txt`]);
  const own = [...files, ...(stream ? [`precert-override/${stream}.json`] : []), PULSE].map(f => `${SHARED}/${f}`);
  REVIEWED.set(own, underReview({ stream, branch }));
  return own;
}
// Outside that folder the neighbours write three things while a reading runs, and for the same caller the comparison excepts them: the branch of
// their own worktree with every commit, the service references of the reading ledger and of the farm, and the journal of the launches (below).
// heldElsewhere: the branches the registrations of the linked worktrees stand on, read from the disk (the main checkout has no registration).
// Taken out by name: the main branch the manifest names, the branches under review (underReview), and the branches of the guarded checkout and of
// the seat. null: no branch under review is known, the manifest names no main branch, or the manifest, the seat or the registrations cannot be
// read; then no reference is excepted.
const branchOf = dir => { try { return /^ref: refs\/heads\/(.+?)\r?\n?$/.exec(fs.readFileSync(path.join(dir, 'HEAD'), 'utf8'))[1]; } catch { return null; } };
function heldElsewhere(root, place, own, seat, list) {
  try {
    const review = REVIEWED.get(own);
    if (!review.length) return null;
    const main = parseJsonUnique(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8')).integrationBranch;
    if (typeof main !== 'string' || !main) return null;
    const mine = [main, ...review, branchOf(place.dir), branchOf(placeOf(seat).dir)], trees = path.join(place.common, 'worktrees');
    return new Set(list(trees).map(id => branchOf(path.join(trees, id))).filter(name => name && !mine.includes(name)));
  } catch { return null; }
}
// A reference and, while git writes it, its lock file.
const NEIGHBOUR_REF = /^=G \.git(?:-common)?\/refs\/(?:finding-to-test\/|remotes\/farm\/|heads\/(.+?)(?:\.lock)?\0)/s;
const theirs = (e, held) => { const m = NEIGHBOUR_REF.exec(e); return Boolean(m) && (m[1] === undefined || held.has(m[1])); };
const without = (s, held) => (held ? { ...s, tracked: s.tracked.filter(e => !theirs(e, held)) } : s);
// git moves a reference between a file of its own and packed-refs when it likes (a gc, a removed branch), so for that caller every line of
// packed-refs gives the entry the file of the reference would give, unless that file exists. A packed-refs that is not as git writes it (its
// header, its order, a peeled tag that git answers otherwise) stays compared by its bytes.
const PACKED = /^# pack-refs with: peeled fully-peeled sorted \n(?:[0-9a-f]{40,64} refs\/[^\n]+\n(?:\^[0-9a-f]{40,64}\n)?)*$/;
function unpack(place, tracked, run) {
  const store = `=G .git${place.dir === place.common ? '' : '-common'}/`;
  const at = tracked.findIndex(e => e.startsWith(`${store}packed-refs\0sha256:`));
  let text;
  try { text = fs.readFileSync(path.join(place.common, 'packed-refs'), 'utf8'); } catch { return; }
  const rows = [...text.matchAll(/^([0-9a-f]+) ([^\n]+)$/gm)], tags = [...text.matchAll(/^([0-9a-f]+) [^\n]+\n\^([^\n]+)$/gm)];
  if (at < 0 || !PACKED.test(text) || rows.some((m, i) => i && rows[i - 1][2] >= m[2])) return;
  const said = tags.length ? run(['rev-parse', ...tags.map(m => `${m[1]}^{}`)]) : { stdout: '' };
  if (!said || said.stdout !== tags.map(m => `${m[2]}\n`).join('')) return;
  const files = new Set(tracked.map(e => e.slice(0, e.indexOf('\0'))));
  tracked.splice(at, 1, ...rows.filter(m => !files.has(store + m[2])).map(m => `${store}${m[2]}\0sha256:${crypto.createHash('sha256').update(`${m[1]}\n`).digest('hex')}`));
}
// The journal of the launches of a day: every launch puts its line at the end. For that caller its stamp names the size too, so the old part can
// be read again from the grown file. appended: the entry changed only by text after the old one, or the journal is new.
function journalEntry(e) {
  const day = /^(?:\?\?|!!) (.+\/)launches-\d{8}\.jsonl(?:\0|$)/.exec(e);
  return Boolean(day) && day[1] === `${require('../repo-paths.cjs').CATALOG_LAUNCHES.join('/')}/pending/`;
}
function appended(root, entry, before, after) {
  if (!journalEntry(entry)) return false;
  const name = entry.slice(3, entry.indexOf('\0'));
  const [old, now] = [before, after].map(s => s.entries.find(e => e.startsWith(`${name}\0`, 3))).map(e => e && (/\0sha256:(.+):(\d+)$/.exec(e) || []));
  if (!now || !now.length) return false;
  try { return !old || hashOf(path.join(root, name), Buffer.allocUnsafe(1 << 20), Number(old[2])) === old[1]; } catch { return false; }
}
function unlistedOf(root, listed, index, lstat, list, shared, links) {
  const names = new Set(), closed = new Set();
  for (const e of listed) (e.endsWith('/') ? closed : names).add(e.endsWith('/') ? e.slice(3, -1) : e.slice(3));
  for (const e of index) (e.startsWith(GITLINK, 2) ? closed : names).add(e.slice(e.indexOf('\t') + 1));
  const folded = new Map([...names, ...closed].map(name => [fold(name), name]));
  const one = (a, b) => { try { const x = lstat(path.join(root, a), { bigint: true }), y = lstat(path.join(root, b), { bigint: true }); return Boolean(x.ino) && x.ino === y.ino && x.dev === y.dev; } catch { return false; } };
  const has = (set, rel) => { if (set.has(rel)) return true; const twin = folded.get(fold(rel)); return twin !== undefined && set.has(twin) && one(rel, twin); };
  for (const todo = ['']; todo.length;) {
    const dir = todo.pop();
    let found;
    try { found = list(path.join(root, dir), { withFileTypes: true }); } catch (e) { return `the folder ${dir || '.'} cannot be listed (${(e && e.code) || 'error'})`; }
    for (const d of found) {
      const rel = dir + d.name;
      if ((!dir && fold(d.name) === '.git') || has(closed, rel) || (shared && rel === SHARED && d.isDirectory())) continue;
      if (d.isSymbolicLink() && !has(names, rel)) links.push(rel);
      if (d.isDirectory() || (d.isSymbolicLink() && !has(names, rel))) todo.push(`${rel}/`);
      else if (!has(names, rel)) return `${rel} is on the disk and in no list of git`;
    }
  }
  return null;
}
const WHY = new WeakMap(); // snapshot -> root -> the named reason its state is null
function stateOf(root, git, lstat, read, why, list, own, seat) {
  const place = placeOf(root);
  if (!place) return null;
  const said = [];
  const run = args => { const r = git(root, [...pinsOf(root, place), ...args]); said.push(r ? r.stderr : ''); return r; };
  const stray = strayOf(root, place, run);
  if (stray) { why.set(root, stray); return null; }
  const off = filtersOff(run);
  const head = off && run(['rev-parse', 'HEAD']);
  const st = off && run([...off, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=traditional', '--no-renames', '--ignore-submodules=dirty']);
  const ls = off && run(['ls-files', '-z', '-v', '-s', '--full-name']);
  const config = off && configOf(run);
  if (config && config.short) { why.set(root, SHORT_PATHS); return null; }
  if (!(head && st && ls && config && head.status === 0 && st.status === 0 && ls.status === 0)) return null;
  const warned = warningOf(said);
  if (warned) { why.set(root, warned); return null; }
  const listed = String(st.stdout).split('\0').filter(e => e && !(own && sharedEntry(e))), index = String(ls.stdout).split('\0').filter(Boolean);
  if (!listed.every(e => STATUS_ENTRY.test(e)) || !index.every(e => INDEX_ENTRY.test(e))) return null;
  const links = [];
  const lost = unlistedOf(root, listed, index, lstat, list, Boolean(own), links);
  if (lost) { why.set(root, lost); return null; }
  const stamps = new Map();
  const sized = file => { const { size } = fs.statSync(file); return `${read(file, size)}:${size}`; };
  const stamp = e => { if (!stamps.has(e.slice(3))) stamps.set(e.slice(3), stampOf(root, e, lstat, own && journalEntry(e) ? sized : read)); return stamps.get(e.slice(3)); };
  const tracked = index.map(e => e.replace(INDEX_ENTRY, (all, flag, held, name) => `=${flag} ${name}\0${stamp(`=${flag} ${name}`)}\0${held}`));
  for (const name of links) tracked.push(`=@ ${name}\0${stampOf(root, `=@ ${name}`, lstat, read)}`);
  for (const entry of refEntries(place, '', lstat, read, list)) tracked.push(entry);
  if (own) unpack(place, tracked, run);
  for (const name of own || []) tracked.push(`=R ${name}\0${stampOf(root, `=R ${name}`, lstat, read)}`);
  const submodules = new Set(index.filter(e => e.startsWith(GITLINK, 2)).map(e => e.slice(e.indexOf('\t') + 1)));
  for (const name of new Set(listed.filter(e => e.endsWith('/')).map(e => e.slice(3, -1)))) {
    if (submodules.has(name)) continue;
    for (const entry of treeEntries(root, name, '', lstat, read, list, true)) tracked.push(entry);
  }
  for (const name of submodules) {
    const inside = insideOf(root, name, git, lstat, read, why, list);
    if (!inside) return null;
    tracked.push(...inside);
  }
  return { head: String(head.stdout).trim(), config: config.digest, place: `${place.dir}\0${place.common}`,
    entries: listed.map(e => `${e}\0${stamp(e)}`), tracked, held: own ? heldElsewhere(root, place, own, seat, list) : null };
}
// own: the records of ownRecords, for a caller that leaves out the shared work folder of the roots and what the neighbours write beside it;
// the inside of a submodule is always compared whole.
function guardSnapshot(roots, git, lstat = fs.lstatSync, read, list = fs.readdirSync, own) {
  if (read === undefined) {
    const chunk = Buffer.allocUnsafe(1 << 20);
    read = (file, size) => hashOf(file, chunk, size);
  }
  const out = new Map(), why = new Map();
  WHY.set(out, why);
  for (const root of roots) out.set(root, stateOf(root, git, lstat, read, why, list, own, SEAT.get(roots)));
  return out;
}
// Every listed path of a root state: the status entries and the index entries.
const every = s => [...s.entries, ...s.tracked];
// The listed paths of a root state whose content could not be read.
const blind = s => [...new Set(every(without(s, s.held)).filter(e => e.slice(e.indexOf('\0') + 1).startsWith('unreadable:')).map(e => e.slice(3, e.indexOf('\0'))))];
// guardUnreadable(snapshot): null when the state of every guarded root and of every path git lists in it was read, else the named reason.
// The launcher asks it before anything starts: a guard that cannot read a checkout could not tell a write there.
function guardUnreadable(snapshot) {
  for (const [root, s] of snapshot) {
    const dark = s ? blind(s) : [(WHY.get(snapshot) && WHY.get(snapshot).get(root)) || 'git state'];
    if (dark.length) return `mcode-outside-guard-unreadable: the state of the guarded checkout ${root} cannot be read (${dark.slice(0, 5).join(', ')}${dark.length > 5 ? `, +${dark.length - 5}` : ''}); make it readable and start again`;
  }
  return null;
}
// A root whose state cannot be read before or after the run counts as changed, and so does a root with a listed path that cannot be read: the guard fails closed.
function guardChanges(before, after) {
  const changed = [];
  for (let [root, b] of before) {
    let a = after.get(root);
    if (!b || !a) { changed.push({ root, paths: ['(unreadable)'] }); continue; }
    const held = b.held && a.held && new Set([...b.held, ...a.held]); // a neighbour stands on it before or after the run
    b = without(b, held); a = without(a, held);
    const dark = [...new Set([...blind(b), ...blind(a)])];
    if (dark.length) { changed.push({ root, paths: ['(unreadable)', ...dark] }); continue; }
    const was = new Set(every(b)), now = new Set(every(a));
    const paths = [...every(a).filter(e => !was.has(e)), ...every(b).filter(e => !now.has(e))].filter(e => !appended(root, e, b, a)).map(e => e.slice(3, e.indexOf('\0')));
    if (a.config !== b.config) paths.unshift('(git config changed)');
    if (a.place !== b.place) paths.unshift('(git directory moved)');
    if (a.head !== b.head) paths.unshift('(HEAD moved)');
    if (paths.length) changed.push({ root, paths: [...new Set(paths)] });
  }
  return changed;
}
const guardLine = changed => changed.length ? `MCODE_OUTSIDE_WRITE roots=${changed.length} ${changed.map(c => `${c.root.replace(/\s/g, '?')}:${c.paths.slice(0, 5).join(',').replace(/\s/g, '?')}${c.paths.length > 5 ? `,+${c.paths.length - 5}` : ''}`).join(' ')}; the verdict is refused` : '';
// afterRun: the guard decides first (a changed guarded checkout is class CONTENT and the MCODE_OUTSIDE_WRITE line), then the run's own failure class.
function afterRun({ before, after, result, stdout }) {
  const changed = guardChanges(before, after);
  return { failure: changed.length ? 'CONTENT' : failureOf(result, stdout), text: guardLine(changed) };
}

// The documented least-privilege policy is smart. This is a command specification,
// not authority to execute it. Effort support for these two models is unmeasured.
function commandSpec({ model, worktree, prompt, role, effort }) {
  if (!describe(model)) throw new Error('mcode-model-unknown');
  if (!READER_ROLES.includes(role)) throw new Error('mcode-author-isolation-unproved');
  if (effort !== undefined && effort !== null) throw new Error('mcode-effort-unproved');
  if (typeof worktree !== 'string' || !path.isAbsolute(worktree) || /[\x00-\x1f]/.test(worktree) || /^[\\/]{2}/.test(worktree)) throw new Error('mcode-worktree-invalid');
  if (CMD_UNSAFE.test(worktree)) throw new Error(CMD_UNSAFE_REASON);
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) throw new Error('mcode-prompt-invalid');
  return { args: ['exec', '--cwd', worktree, '--output-format', 'json', '--model', model,
    '--permission', 'smart', '--timeout', '1h', '--input', '-'], input: Buffer.from(prompt, 'utf8'), timeout: SEAT_TIMEOUT_MS };
}

// The session and the Evidence of a certifier seat. Under smart a model of the client judges every command that no stored rule matches, and a
// run without a person refuses what that model wants confirmed: the same two commands (the start of the session, the record of the Evidence)
// went through in one reading and were refused in two others. The client reads its rules only from permission.json of its own data
// folder, which a launch never writes; --config has no key for them. So the launcher runs both commands itself, with the tools of the seat
// worktree: the start before the client, the record after a finished report. run is the spawn function of the launcher.
const SESSION_TOOL = '.ai/bin/protocol-session.cjs';
const HANDOFF_TOOL = '.ai/bin/protocol-handoff.cjs';
const TOOL_TIMEOUT_MS = 15 * 60 * 1000;
function kernelTool({ worktree, run, env }, args) {
  const r = run(process.execPath, args, { cwd: worktree, encoding: 'utf8', windowsHide: true, timeout: TOOL_TIMEOUT_MS, env });
  const said = String((r && r.stderr) || '').split('\n').map(s => s.trim()).filter(Boolean).pop() || '';
  return { ok: Boolean(r) && r.status === 0, stdout: String((r && r.stdout) || ''),
    why: `exit=${r && Number.isInteger(r.status) ? r.status : (r && r.error && r.error.code) || 'none'}${said ? ` ${said.replace(/\s+/g, ' ').slice(0, 200)}` : ''}` };
}
// -> null: a worktree without the session tool (the seat gets the instruction it always got); { ok, owner } or { ok: false, reason }.
// The owner name is the last line of that form: the context printed before it quotes files of the repository.
function startSession(seat) {
  if (!fs.existsSync(path.join(seat.worktree, SESSION_TOOL))) return null;
  const r = kernelTool(seat, [SESSION_TOOL, 'start', '--agent', 'mcode']);
  const owner = r.ok && [...r.stdout.matchAll(/^Owner name for the lock and for evidence: (mcode-[0-9a-f]{16})\r?$/gm)].map(m => m[1]).pop();
  return owner ? { ok: true, owner } : { ok: false, reason: `mcode-session-not-started: protocol-session.cjs start named no owner (${r.why}); run it in the seat worktree and repair what it names` };
}
function recordEvidence(seat) {
  const r = kernelTool(seat, [HANDOFF_TOOL, 'record', '--owner', seat.owner, '--quick']);
  return { ok: r.ok, line: `MCODE_RECORD owner=${seat.owner} ${r.ok ? 'exit=0' : `${r.why}; the reading has no Evidence`}` };
}
// The end of the instruction (the command timeout text of client-command-timeout.cjs) as this client gets it. With an owner the launcher has
// started the session and records the Evidence; without one the seat runs both, each command alone, because smart judges a command as a whole.
function sessionText(timeoutText, owner) {
  if (!owner) return timeoutText.replace('set environment PROTOCOL_NO_FULL_SUITE=1, then node ', 'PROTOCOL_NO_FULL_SUITE=1 is already set. Run each command separately without a prefix: node ');
  return `${timeoutText.replace(/Record always runs detached.*?record --owner OWNER --quick\. /, '')} MCODE-SESSION owner=${owner} journal=.ai/worklog/${owner}.md: `
    + 'the launcher has started your session and records its Evidence after you end. This replaces every line of the task, the packet and the budget file about starting a session, recording Evidence or a check after the record: '
    + 'never run protocol-session.cjs start or protocol-handoff.cjs record, directly or through protocol-bg. '
    + `Write Receipt-Owner: ${owner} into the report, write your entry with all five labels and the report path alone on its own line into that journal, newest entry on top, `
    + 'run cert-verdict.cjs once more when both files are final (R-RECEIPT is the refusal that stays until the launcher records), then change nothing and end.';
}

function parseRun(text) {
  try {
    const decoded = Buffer.isBuffer(text) ? decode(text, { crlf: 'normalise' }) : decodeText(text, { crlf: 'normalise' });
    const run = parseJsonUnique(decoded.text);
    if (!run || run.schemaVersion !== 1 || run.type !== 'exec.result' || !['succeeded', 'failed', 'timeout', 'cancelled', 'limit_exceeded'].includes(run.status)) return null;
    return run;
  } catch { return null; }
}
function completionText(text) {
  const run = parseRun(text);
  return run?.status === 'succeeded' && !run.error && typeof run.output === 'string' && decodeText(run.output, { crlf: 'normalise' }).ok ? run.output : null;
}
function proofOf(text) {
  const run = parseRun(text);
  if (!run || run.status !== 'succeeded' || run.error) return null;
  const model = run.model;
  if (!model || model.providerId !== 'minimax' || model.providerKind !== 'minimax-managed' || typeof model.modelId !== 'string') return null;
  const servedModel = `minimax/${model.modelId}`;
  return describe(servedModel) ? servedModel : null;
}
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
function usageOf(text) {
  const run = parseRun(text);
  if (!run || run.usageIncomplete !== false || !run.usage || typeof run.usage !== 'object') return null;
  const u = run.usage;
  const input = count(u.inputTokens), output = count(u.outputTokens), cacheRead = count(u.cacheReadTokens);
  let total = count(u.totalTokens);
  if (run.usageTotalIncludesCacheRead === false) total = total === null || cacheRead === null ? null : count(total + cacheRead);
  else if (run.usageTotalIncludesCacheRead !== true) total = null;
  // Total semantics do not establish whether inputTokens contains cache reads.
  return { input: cacheRead === 0 ? input : null, output, cacheRead, cacheWrite: null, total,
    source: 'mcode-json', note: 'input/cache overlap unproved unless cacheReadTokens is zero; total normalized only with explicit usageTotalIncludesCacheRead' };
}
const EXIT_CLASSES = Object.freeze(Object.assign(Object.create(null), { 2: 'CONTENT', 3: 'UNKNOWN', 4: 'CONTENT', 6: 'STALL', 7: 'TURN_LIMIT', 70: 'UNKNOWN', 130: 'INTERRUPTED', 141: 'TRANSPORT' }));
function failureOf(result, text) {
  if (result?.error?.code === 'ETIMEDOUT') return 'STALL';
  if (result?.signal) return 'INTERRUPTED';
  if (result?.status !== 0) return EXIT_CLASSES[result?.status] || 'UNKNOWN';
  const run = parseRun(text);
  if (!run) return 'NO_VERDICT';
  if (run.status === 'timeout') return 'STALL';
  if (run.status === 'limit_exceeded') return 'TURN_LIMIT';
  if (run.status === 'cancelled') return 'INTERRUPTED';
  if (run.status !== 'succeeded' || run.error) return 'CONTENT';
  return completionText(text) === null || proofOf(text) === null ? 'NO_VERDICT' : null;
}
module.exports = { MODELS, SEAT_TIMEOUT_MS, READER_ROLES, GUARD_ENV, describe, refusal, assertLaunch, guardPlan, ownRecords, guardSnapshot, guardUnreadable, guardChanges, guardLine, afterRun, commandSpec, startSession, recordEvidence, sessionText, parseRun, completionText, proofOf, usageOf, EXIT_CLASSES, failureOf };
