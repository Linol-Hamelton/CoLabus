'use strict';
// Shared reads of the worktree inventory and the cleanup engine: git, the candidate registry, the seat records of the
// runtime directory, the farm queue, the must-land list and the process table. Nothing here changes anything.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readLanding } = require('../../operator/landed-proof.cjs');
const textSafe = require('../../lib/text-safe.cjs');
const { attemptOf, sameAttempt } = require('../../lib/seat-slots.cjs');

const SHA_FULL = /^[0-9a-f]{40}$/;

const norm = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
const samePath = (a, b) => norm(a) === norm(b);
// True when `child` is `parent` or lies below it.
const within = (child, parent) => { const c = norm(child); const p = norm(parent); return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep); };

// The physical place of a path that may not exist yet: the real path of its nearest existing ancestor plus the rest, so a
// junction or a symbolic link on the way is resolved. A path that cannot be resolved stays as written.
function physical(p) {
  let rest = '';
  let here = path.resolve(p);
  for (;;) {
    try { return path.join(fs.realpathSync(here), rest); } catch { /* go one level up */ }
    const up = path.dirname(here);
    if (up === here) return path.resolve(p);
    rest = path.join(path.basename(here), rest);
    here = up;
  }
}

// A git reader that returns the trimmed output, or null when git failed.
function gitReader(spawn = spawnSync) {
  return (args, cwd) => {
    const r = spawn('git', args, { env: require('../../repo-paths.cjs').closedGitEnv(), cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    return r.error || r.status !== 0 ? null : String(r.stdout || '').trim();
  };
}

function listWorktrees(git, main) {
  const rows = [];
  let current = null;
  for (const line of (git(['worktree', 'list', '--porcelain'], main) || '').split('\n')) {
    if (line.startsWith('worktree ')) { current = { path: line.slice(9).trim() }; rows.push(current); }
    else if (!current) continue;
    else if (line.startsWith('HEAD ')) current.head = line.slice(5).trim();
    else if (line.startsWith('branch ')) current.branch = line.slice(7).trim().replace('refs/heads/', '');
    else if (line.trim() === 'detached') current.detached = true;
    else if (line.startsWith('prunable')) current.prunable = true;
  }
  return rows;
}

// The candidate registry: a table whose header row starts with the columns stream and branch and names one column status (the typed
// registry: stream | branch | sha | owner | status | updated | note). Only the status cell decides, and only by the closed list
// CLOSED_STATUS: landed, superseded, retired or void close the row, and only landed is a landed record (retired and void are never a
// proof of landing). Any other status, a note or another cell that says landed, a row above any header or under a header without
// exactly one status column keeps the row open (in work). present is false when the file cannot be read: a cleanup then has no
// knowledge of what is in work and must not remove anything.
const CLOSED_STATUS = new Set(['landed', 'superseded', 'retired', 'void']);
function readRegistry(runtimeDir, files = fs) {
  let text;
  try { text = files.readFileSync(path.join(runtimeDir, 'CANDIDATES.md'), 'utf8'); } catch { return { present: false, open: new Set(), closed: new Set(), landed: new Set(), packages: new Map(), branches: new Set() }; }
  const open = new Set();
  const closed = new Set();
  const landed = new Set();
  const packages = new Map();
  const branches = new Set();
  let at = -1;
  for (const row of text.split('\n')) {
    const c = row.split('|').map(s => s.trim());
    if (c.length <= 5 || !c[1] || /^[-:]+$/.test(c[1])) continue;
    if (c[1] === 'stream') { at = c[2] === 'branch' && c.filter(x => x === 'status').length === 1 ? c.indexOf('status') : -1; continue; }
    const status = at > 2 ? c[at] : undefined;
    if (CLOSED_STATUS.has(status)) { closed.add(c[1]); if (c[2]) closed.add(c[2]); }
    else { open.add(c[1]); if (c[2]) open.add(c[2]); }
    if (status === 'landed') { landed.add(c[1]); if (c[2]) landed.add(c[2]); }
    for (const key of [c[1], c[2]].filter(Boolean)) packages.set(key.toLowerCase(), { stream: c[1], branch: c[2] });
    if (at > 2 && c[2]) branches.add(c[2]);
  }
  return { present: true, open, closed, landed, packages, branches };
}

// Whether a tree belongs to a session somebody runs by hand: its path matches the configured pattern and it is no package. A package is a
// tree whose checked-out branch is exactly the branch cell of a registry row; a folder name or a stream name alone exempts nothing.
const ownerSession = (w, pattern, registry) => pattern.test(w.path) && !(w.branch && registry.branches && registry.branches.has(w.branch));

// Longest suffix first: the package name itself may contain hyphens and client names.
const SEAT_SUFFIX = /-(certifier)$/i;
function treePackage(w, seats, registry) {
  const basename = path.basename(w.path);
  const match = basename.match(SEAT_SUFFIX);
  const seat = seats.seats.find(s => s.worktree && samePath(s.worktree, w.path));
  const names = [seat && seat.stream, match ? basename.slice(0, -match[0].length) : '', w.branch, basename].filter(Boolean);
  const records = names.flatMap(n => [n, `ops-${n}`]).map(n => registry.packages.get(n.toLowerCase())).filter(Boolean);
  const keys = [...new Set([...names, ...records.flatMap(r => [r.stream, r.branch])].filter(Boolean))];
  return { kind: match ? match[1].toLowerCase() : 'author', names: keys, branch: records[0]?.branch || w.branch || null };
}

function packageLanded(w, seats, registry, line, git, main) {
  const pkg = treePackage(w, seats, registry);
  if (pkg.names.some(n => registry.open.has(n))) return false;
  const tip = pkg.branch ? git(['rev-parse', '--verify', `refs/heads/${pkg.branch}`], main) : null;
  if (pkg.branch && !tip) return false;
  // A seat may be pinned to a pre-squash commit; prove its package's current tip, not the base it forked from.
  const head = tip || w.head;
  if (tip && w.head !== tip && !line.isLandedTip(w.head) && git(['merge-base', '--is-ancestor', w.head, tip], main) === null) return false;
  if (!tip && pkg.kind !== 'author' && !pkg.names.some(n => registry.landed.has(n))) return false;
  return line.isLandedTip(head) || (pkg.names.some(n => registry.landed.has(n)) && line.inLine(head));
}

const BRANCH_RETENTION_MS = 72 * 3600000;
function branchKeepReason(name, sha, registry, line, git, main, now) {
  if (!registry.present || registry.open.has(name)) return 'package is open or registry unreadable';
  if (!(line.isLandedTip(sha) || (registry.landed.has(name) && line.inLine(sha)))) return 'no landed record for this tip';
  const history = git(['log', '--format=%ct %at', sha], main);
  if (!history) return 'commit dates unreadable';
  for (const row of history.split('\n')) {
    const dates = row.trim().split(/\s+/).map(Number);
    if (dates.length !== 2 || dates.some(t => !Number.isSafeInteger(t) || t <= 0)) return 'commit dates unreadable';
    if (dates.some(t => now - t * 1000 < BRANCH_RETENTION_MS)) return 'commit younger than 72 hours';
  }
  return null;
}

// One record per seat: live until a terminal record of the same attempt (the shared rule of seat-slots.cjs: the same wrapper
// PID and the same start as the running record) can be read, in whatever order the two files were written. The launch wrapper
// writes the terminal record first and then stamps the running record (`ended`, later `claimReleasedAt`), so the running record
// of an ended seat is the newer file; a relaunch writes a running record of a new attempt, which the old terminal record never
// ends. A terminal record of another attempt and one that cannot be read end nothing: in doubt the seat is live and its tree is
// kept. The `ended` stamp alone ends nothing here: as in the retire proof of the cycle lifecycle inputs, only the terminal record
// of the attempt proves the end (seat-slots and seat-count also count a stamped record without one as ended).
// A running record that cannot be read or is not a JSON object makes the whole list unreadable (names in `unreadable`): which
// tree it guards is unknown. `attempt` is the attempt of the running record (null without one): a step that acts on an earlier
// read compares it, so a seat that started again since is never taken for the one that was read.
// Canonical form of a record (P-L9-002, read by the shared strict reader of text-safe.cjs): UTF-8 without a byte order mark,
// no NUL, no invisible or look-alike control character, no lone CR (CRLF is read as LF), one JSON object, and no key twice in
// any object (last-key-wins would let a second `worktree` hide the first). Anything else is an unreadable record.
function readSeatRecord(file, files) {
  const bytes = files.readFileSync(file);
  const decoded = typeof bytes === 'string' ? textSafe.decodeText(bytes, SEAT_POLICY) : textSafe.decode(bytes, SEAT_POLICY);
  if (!decoded.ok) throw Object.assign(new Error('non-canonical text'), { code: decoded.problems[0].code });
  return textSafe.parseJsonUnique(decoded.text);
}
const SEAT_POLICY = { bom: 'refuse', crlf: 'normalise', invisible: 'refuse', finalNewline: 'report' };

function seatRecords(runtimeDir, files = fs) {
  let names;
  try { names = files.readdirSync(runtimeDir); } catch { return { readable: false, seats: [], unreadable: [] }; }
  const seats = [];
  const unreadable = [];
  for (const file of names) {
    if (!file.endsWith('.running.json')) continue;
    const name = file.slice(0, -'.running.json'.length);
    let data;
    try { data = readSeatRecord(path.join(runtimeDir, file), files); } catch { unreadable.push(file); continue; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { unreadable.push(file); continue; }
    let terminalAt = null;
    try {
      const terminal = path.join(runtimeDir, `${name}.terminal.json`);
      const at = files.statSync(terminal).mtimeMs;
      if (sameAttempt(data, readSeatRecord(terminal, files))) terminalAt = at;
    } catch { /* no terminal record, or one that cannot be read: it ends nothing */ }
    seats.push({ name, worktree: typeof data.worktree === 'string' ? data.worktree : null, stream: typeof data.stream === 'string' ? data.stream : '',
      live: terminalAt === null, terminalAt, attempt: attemptOf(data), childPid: Number.isSafeInteger(data.childPid) ? data.childPid : null,
      // The two marks the watchdog skips a record by (docs/ops/launch-wrapper.cjs watch): a released claim and an ended stamp.
      watchSkips: Boolean(data.claimReleasedAt) || Boolean(data.ended) });
  }
  return { readable: unreadable.length === 0, seats, unreadable };
}

// The 8-hour rule of a seat: a launch older than this whose processes are gone no longer proves its tree live.
const SEAT_QUIET_MS = 8 * 3600000;
// The records of the launch engine (*.launch.json): the tree a launch worked in (workdir), its start and its end stamp. A
// record that cannot be read is skipped and named in unreadable: which tree it holds is unknown.
function launchRecords(runtimeDir, files = fs, unreadable = []) {
  let names;
  try { names = files.readdirSync(runtimeDir); } catch { unreadable.push('*.launch.json'); return []; }
  const out = [];
  for (const file of names) {
    if (!file.endsWith('.launch.json')) continue;
    let data;
    try { data = JSON.parse(String(files.readFileSync(path.join(runtimeDir, file), 'utf8'))); } catch { unreadable.push(file); continue; }
    if (!data || typeof data !== 'object' || typeof data.workdir !== 'string') continue;
    out.push({ name: file.slice(0, -'.launch.json'.length), worktree: data.workdir, startedMs: Date.parse(data.startedAt),
      ended: typeof data.endedAt === 'string' && data.endedAt.length > 0 });
  }
  return out;
}
const pidAlive = pid => { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// The window of the watchdog (docs/ops/launch-wrapper.cjs watch, its default --grace-min 5).
const WATCHDOG_GRACE_MS = 5 * 60000;
// The silent death of a seat as the watchdog sees it (its FAILED_SILENT case, for which it writes the terminal record): no terminal
// record of the attempt, no released claim and no ended stamp, a readable attempt (start and wrapper pid) older than the window, and
// neither the wrapper nor the child process alive. The reason in words, or null when the death is not proven.
function silentDeath(s, now, alive = pidAlive) {
  if (!s.live || s.watchSkips || !s.attempt) return null;
  const started = Date.parse(s.attempt.startedAt);
  if (!Number.isFinite(started) || now - started < WATCHDOG_GRACE_MS) return null;
  if (alive(s.attempt.wrapperPid) || alive(s.childPid)) return null;
  return `no terminal record, its wrapper and child are gone, started ${s.attempt.startedAt} (over ${WATCHDOG_GRACE_MS / 60000} min ago): the watchdog case FAILED_SILENT`;
}
// One seat by the 8-hour rule: live while it has no terminal record of its attempt and it is younger than SEAT_QUIET_MS (or its
// start cannot be read), or its wrapper or child process is alive, or its heartbeat is fresh. A seat with its terminal record is over.
// With watchdog (the one engine, which settles the dead seats before its apply) a silent death is over too, as the terminal record
// the watchdog writes for it will say, so the plan before the settle is the plan after it. A fresh heartbeat still keeps the seat live
// here; the watchdog reads none, so its settle can end such a seat and the apply then refuses the changed plan.
function seatLive(s, now, alive = pidAlive, fresh = () => false, watchdog = false) {
  if (!s.live) return false;
  if (watchdog && silentDeath(s, now, alive) && fresh(s.name) !== true) return false;
  const started = s.attempt ? Date.parse(s.attempt.startedAt) : NaN;
  return !(now - started > SEAT_QUIET_MS) || alive(s.attempt && s.attempt.wrapperPid) || alive(s.childPid) || fresh(s.name) === true;
}
// The heartbeat of a seat (heartbeat-<name>.txt in the runtime directory, touched while its client works): fresh while it was
// written in the last HEARTBEAT_FRESH_MS. An absent heartbeat is not fresh; one whose time cannot be read keeps the seat live.
const HEARTBEAT_FRESH_MS = 15 * 60000;
function heartbeatFresh(runtimeDir, files = fs, now = Date.now()) {
  return name => { try { return now - files.statSync(path.join(runtimeDir, `heartbeat-${name}.txt`)).mtimeMs < HEARTBEAT_FRESH_MS; } catch (e) { return Boolean(e && e.code && e.code !== 'ENOENT'); } };
}
// The trees the records name, split by the 8-hour rule. A tree is live while a seat record without the terminal record of its
// attempt is younger than SEAT_QUIET_MS or its wrapper or child process is alive, or a launch record without its end stamp is
// younger than SEAT_QUIET_MS (or has no readable start). Every other tree a record names is ended as far as the records go.
function seatTrees(seats, launches, now, alive = pidAlive, fresh = () => false, watchdog = false) {
  const live = new Set();
  const named = new Set();
  for (const s of seats.seats) {
    if (!s.worktree) continue;
    named.add(norm(s.worktree));
    if (seatLive(s, now, alive, fresh, watchdog)) live.add(norm(s.worktree));
  }
  for (const l of launches) {
    named.add(norm(l.worktree));
    if (!l.ended && !(now - l.startedMs > SEAT_QUIET_MS)) live.add(norm(l.worktree));
  }
  return { live, ended: new Set([...named].filter(p => !live.has(p))) };
}

// Facts about the line (the base branch the landings go into): which tips are in it or cited as landed by its history.
// With trainRefs (local refs a train of landings is built on before it reaches the line) the landing commits of the line and
// of the trains also prove, per branch, which tips landed: branchLanded(branch, sha) is true when a landing commit names the
// branch with its squash tip and sha is that tip or an ancestor of it. isLandedTip and inLine stay facts of the line alone.
// null when one of these reads failed (or trainRefs is null: the trains could not be read), so a failed read is never an empty history.
function lineFacts(git, main, lineRef, trainRefs = []) {
  if (!trainRefs) return null;
  const read = refs => git(['log', '--no-show-signature', '--no-notes', '--grep=^land ', '--format=%H%x00%B%x00', ...refs], main);
  // false when a read failed
  const scan = (raw, exactTips, badPrefixes, landings) => {
    if (typeof raw !== 'string') return false;
    const fields = raw.split('\0');
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const commit = fields[i].trim();
      const message = fields[i + 1];
      if (!SHA_FULL.test(commit) || !message.startsWith('land ')) continue;
      const parsed = readLanding(message);
      if (parsed.reason) {
        for (const m of message.matchAll(/[0-9a-f]{8}/g)) badPrefixes.add(m[0]);
      } else if (parsed.tip) {
        exactTips.add(parsed.tip);
        landings.push([parsed.branch, parsed.tip]);
      } else if (parsed.prefix && !badPrefixes.has(parsed.prefix)) {
        const dis = git(['rev-parse', `--disambiguate=${parsed.prefix}`], main);
        if (typeof dis !== 'string') return false;
        const ids = dis.split('\n').map(s => s.trim()).filter(Boolean);
        if (ids.length === 1 && SHA_FULL.test(ids[0]) && !badPrefixes.has(ids[0].slice(0, 8))) exactTips.add(ids[0]);
        if (ids.length === 1 && SHA_FULL.test(ids[0])) landings.push([parsed.branch, ids[0]]);
      }
    }
    return true;
  };
  const exactTips = new Set();
  const badPrefixes = new Set();
  if (!scan(read([lineRef]), exactTips, badPrefixes, [])) return null;
  const cited = sha => typeof sha === 'string' && SHA_FULL.test(sha) && !badPrefixes.has(sha.slice(0, 8)) && exactTips.has(sha);
  const inLine = sha => typeof sha === 'string' && SHA_FULL.test(sha) && git(['merge-base', '--is-ancestor', sha, lineRef], main) !== null;
  const landings = [];
  const trainBad = new Set();
  if (!scan(read([lineRef, ...trainRefs]), new Set(), trainBad, landings)) return null;
  const byBranch = new Map();
  for (const [branch, tip] of landings) {
    if (!branch || trainBad.has(tip.slice(0, 8))) continue;
    if (!byBranch.has(branch)) byBranch.set(branch, new Set());
    byBranch.get(branch).add(tip);
  }
  const branchLanded = (branch, sha) => typeof sha === 'string' && SHA_FULL.test(sha) && byBranch.has(branch) &&
    [...byBranch.get(branch)].some(tip => tip === sha || git(['merge-base', '--is-ancestor', sha, tip], main) !== null);
  // The same landings by tip alone: a landing commit of the line or of a train cites exactly this tip.
  const trainTips = new Set([...byBranch.values()].flatMap(tips => [...tips]));
  const landedTip = sha => cited(sha) || (typeof sha === 'string' && SHA_FULL.test(sha) && trainTips.has(sha));
  // The tips the landing commits of the line and of the trains cite for a branch, the newest landing first.
  const landingsOf = branch => [...(byBranch.get(branch) || [])];
  return { isLandedTip: cited, inLine, branchLanded, landedTip, landingsOf };
}
// The local train refs: the branches directly under refs/heads/ whose name starts with the train prefix and none with a further slash; unknown
// (none, unless the caller tells a failure apart) when Git does not answer. A step that deletes takes the checked list of its own plan instead
// (landed-retire.cjs).
const trainRefsOf = (git, main, prefix = 'land-', unknown = []) => {
  const out = git(['for-each-ref', '--format=%(refname)', `refs/heads/${prefix}*`], main);
  return typeof out !== 'string' ? unknown : out.split('\n').map(s => s.trim()).filter(r => r.startsWith(`refs/heads/${prefix}`));
};

// A remote that is configured but holds no fetched branch says nothing about a branch that is found nowhere: no registry row is closed on
// it. git is a reader of this file; true also for a name that is no configured remote, null when git did not answer.
function remoteFetched(git, main, remote) {
  const names = git(['remote'], main);
  if (names === null) return null;
  if (!names.split('\n').map(s => s.trim()).includes(remote)) return true;
  const refs = git(['for-each-ref', '--count=1', `refs/remotes/${remote}/`], main);
  return refs === null ? null : refs !== '';
}

// Bundles preserve bytes, but train-land needs a live ref to reach the original squash tip. With branch the ref carries the name of the
// landed branch: train-land reads that one once the branch stands at another commit. It moves to a later landing only when the tip it held
// has the reference by its own id.
const landedRef = (tip, branch = null) => `refs/archive/landed/${branch || tip}`;
function pinLandedTip(git, main, tip, branch = null) {
  if (!SHA_FULL.test(tip)) return false;
  const ref = landedRef(tip, branch);
  const current = git(['rev-parse', '--verify', '--quiet', ref], main);
  if (current && current !== tip && !(branch && pinLandedTip(git, main, current))) return false;
  if (current !== tip) git(['update-ref', ref, tip, current || '0'.repeat(tip.length)], main);
  // Another cleanup may have created the same ref between the two reads.
  return git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], main) === tip;
}
const lineRefOf = baseRef => (baseRef.startsWith('refs/') ? baseRef : `refs/remotes/${baseRef}`);


// The names the cleanup knows a class by: a farm shard tree (the directory of one farm run), a seat checkpoint branch
// (seat-checkpoints/<seat>/<id>, written by docs/ops/lib/seat-persistence.cjs) and a train-head branch of the train-head watch.
const SHARD_TREE = /^shard-tree-/i;
const SEAT_CHECKPOINT = /^seat-checkpoints\/([^/]+)\//;
const TRAIN_HEAD = /^trainhead-/;

// Processes that name a path (held): true when the text names the directory as a whole name, in either slash form.
function mentionsDir(text, dir, realpath = fs.realpathSync.native) {
  const win = process.platform === 'win32';
  const sep = win ? '\\' : '/';
  const form = v => { const t = String(v || '').replace(win ? /\//g : /\\/g, sep); return win ? t.toLowerCase() : t; };
  let needle = form(path.resolve(dir));
  while (needle.length > 1 && needle.endsWith(sep)) needle = needle.slice(0, -1);
  const hay = form(text);
  const nameChar = c => /[A-Za-z0-9_.-]/.test(c);
  for (let at = hay.indexOf(needle); at !== -1; at = hay.indexOf(needle, at + 1)) {
    const before = at === 0 ? '' : hay[at - 1];
    const after = hay[at + needle.length] || '';
    if (before && nameChar(before)) continue;
    if (after && after !== sep && nameChar(after)) continue;
    return true;
  }
  // Windows command lines may use an existing 8.3 alias of any path segment.
  // Resolve actual path spellings; never guess a long name from a ~ suffix.
  if (!win || ![text, dir].some(v => String(v).includes('~'))) return false;
  let root;
  try { root = realpath(path.resolve(dir)); } catch { return false; }
  const candidates = hay.match(/(?<![A-Za-z0-9_.-])[a-z]:\\[^"<>|?*\x00-\x1f]*/g) || [];
  for (const candidate of candidates) {
    // A quoted path ends at its quote; an unquoted cwd may contain spaces.
    // Try the complete spelling first, then argument boundaries. Only a
    // filesystem-proven name equal to or inside the tree can hold it.
    const ends = [...candidate.matchAll(/[ \t']|$/g)].map(m => m.index).reverse();
    for (const end of ends) {
      const spelling = candidate.slice(0, end).trimEnd();
      if (!spelling) continue;
      try { if (within(realpath(spelling), root)) return true; } catch { /* not an existing path spelling */ }
    }
  }
  return false;
}
// One snapshot of the process table per plan, from the process report of the operator tools (.ai/bin/operator/processes.cjs):
// { ok, rows: [{ pid, text }] }, the text being the executable, the command line and the working directory of the process. A
// table that cannot be read, or is empty, is not "nothing holds it".
function processTable(read = () => require('../../operator/processes.cjs').processTable()) {
  try {
    const rows = read().filter(r => r && Number.isInteger(r.pid)).map(r => ({ pid: r.pid, text: [r.exe, r.cmd, r.cwd].filter(Boolean).join('\n') }));
    return { ok: rows.length > 0, rows };
  } catch { return { ok: false, rows: [] }; }
}

// A claim whose own attempt ended names nothing any more: ID.HOST.json, or .ID.HOST.tmp a host prepares it under, while
// results/ID.HOST/done.json is the end of that id and attempt. The end a reap wrote (lease-expired) is none, because its worker may go on, and
// neither is the end of an earlier attempt in the same folder. A claim or an end that is absent, torn or of another id ends nothing.
const CLAIM_FILE = /^(?:(.+)\.([A-Za-z0-9_-]{1,64})\.json|\.(.+)\.([A-Za-z0-9_-]{1,64})\.tmp)$/;
function claimEnded(dir, name, text, files) {
  const m = CLAIM_FILE.exec(name);
  if (!m) return false;
  const id = m[1] || m[3];
  try {
    const claim = JSON.parse(text);
    const done = JSON.parse(files.readFileSync(path.join(dir, 'results', `${id}.${m[2] || m[4]}`, 'done.json'), 'utf8'));
    return claim.id === id && done.id === id && done.exit !== undefined && done.exit !== 'lease-expired' && (done.attempt || 0) === (claim.attempt || 0);
  } catch { return false; }
}
// The farm references (farmRef): every 40-hex id and the text of the entries of queue/ and claims/ under the farm directory; of the
// farm results only the end of a claimed attempt is read (claimEnded). Only a farm directory with neither a queue nor claims (both
// ENOENT) is a host without a farm (ok, nothing named), and only when the caller did not name the directory itself (explicit): then it
// must hold a queue. A queue that is absent while claims exist or cannot be told absent, a queue or claims directory, or one entry,
// that cannot be read makes the answer unknown (ok false), never "nothing": every doubt keeps the tree.
function readFarm(dir, files = fs, explicit = false) {
  const refs = new Set();
  const entries = [];
  const absent = sub => { try { files.statSync(path.join(dir, sub)); return null; } catch (e) { return e && e.code === 'ENOENT' ? true : (e && e.code) || 'error'; } };
  const queue = absent('queue');
  if (queue === true && !explicit) {
    const claims = absent('claims');
    if (claims === true) return { ok: true, present: false, refs, holder: () => null, names: () => false };
    return { ok: false, reason: claims === null ? 'farm claims present without a queue' : `farm claims unreadable (${claims})` };
  }
  if (queue !== null) return { ok: false, reason: `farm queue unreadable (${queue === true ? 'ENOENT' : queue})` };
  for (const sub of ['queue', 'claims']) {
    let names;
    try { names = files.readdirSync(path.join(dir, sub)); } catch (e) { return { ok: false, reason: `farm ${sub} unreadable (${(e && e.code) || 'error'})` }; }
    for (const n of names) {
      let text;
      try { text = files.readFileSync(path.join(dir, sub, n), 'utf8'); } catch { return { ok: false, reason: `farm ${sub}/${n.slice(0, 40)} unreadable` }; }
      if (sub === 'claims' && claimEnded(dir, n, text, files)) continue;
      const heads = new Set([...text.matchAll(/\b[0-9a-f]{40}\b/g)].map(m => m[0]));
      for (const h of heads) refs.add(h);
      // A job file is JSON: a Windows path is written there with doubled backslashes.
      entries.push({ rel: `${sub}/${n}`, heads, text: text.replace(/\\\\/g, '\\') });
    }
  }
  // A job names a tree by its head or by its directory; holder is the file of the first entry that does, or null.
  const holder = (head, treeDir) => (entries.find(e => e.heads.has(head)) || entries.find(e => mentionsDir(e.text, treeDir)) || { rel: null }).rel;
  return { ok: true, present: true, refs, holder, names: (head, treeDir) => holder(head, treeDir) !== null };
}

// The must-land list of a package triage (mustLand), read, never copied. Consistent means: a records array, a summary whose
// MUST-LAND total equals the records that carry that decision, and at least one such record. A file that parses but lists nothing
// is as unknown as one that does not parse.
function readMustLand(file, files = fs) {
  let t;
  try { t = JSON.parse(files.readFileSync(file, 'utf8')); } catch (e) { return { ok: false, reason: `triage unreadable (${(e && e.code) || 'parse'})` }; }
  if (!t || !Array.isArray(t.records) || !t.summary || typeof t.summary !== 'object') return { ok: false, reason: 'triage has no records or summary' };
  const key = Object.keys(t.summary).find(k => /^MUST-LAND/.test(k));
  const listed = t.records.filter(r => r && typeof r.decision === 'string' && /^MUST-LAND/.test(r.decision) && typeof r.branch === 'string' && r.branch);
  if (!key || !t.summary[key] || t.summary[key].total !== listed.length || listed.length === 0) return { ok: false, reason: 'triage must-land count is zero or does not match its summary' };
  return { ok: true, branches: new Set(listed.map(r => r.branch)) };
}

module.exports = { norm, samePath, within, physical, gitReader, listWorktrees, readRegistry, ownerSession, seatRecords, lineFacts, lineRefOf, trainRefsOf, remoteFetched, landedRef, pinLandedTip,
  SEAT_SUFFIX, treePackage, packageLanded, branchKeepReason, BRANCH_RETENTION_MS, SEAT_QUIET_MS, launchRecords, seatTrees, pidAlive,
  seatLive, silentDeath, WATCHDOG_GRACE_MS, heartbeatFresh, HEARTBEAT_FRESH_MS, SHARD_TREE, SEAT_CHECKPOINT, TRAIN_HEAD, mentionsDir, processTable, readFarm, readMustLand };
