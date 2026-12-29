'use strict';
// The one engine of the cleanup after a landing (post-landing.cjs --landed; PROTO-DEC-0341, which refines PROTO-DEC-0316 item 3).
// One plan with its hash, one apply bound to that hash:
// 1. the registry: an active row whose branch has a local tip cited as Landed-Tip by a landing commit of the line or of a local
//    train (refs/heads/land-*) and whose own commit that landing holds is closed as landed (the plan counts it closed and writes
//    nothing); an active row whose branch is absent here is closed as landed when a landing commit names the branch with the tip of
//    the row; else either stays with its reason, and an open row keeps its branch. The apply gives the landed tips of the branch their
//    archive references before it closes a row (pinLanded), also when the branch stays; without them the row stays open, and no reason
//    advises to move or to restore the branch. The pairs of reference and tip are part of the plan and of its hash (pins);
// 2. the trees: every registered worktree under a tree root (the directory above the main checkout unless it is a drive root,
//    the work root, cleanup.treeRoots and --tree-root) whose package is landed (wt.packageLanded) and that holds nothing but the
//    narrow archive set and disposable ignored state is archived and removed; every doubt keeps the tree with its reason; a tracked edit
//    that git status does not show (a sparse checkout, a skip-worktree or assume-unchanged flag, a stale stat cache) keeps it too; the whole tree
//    is walked as well, disposable folders included (post-landing.cjs scanDoubt), and a repository of its own (bare, gitfile or worktree)
//    or a link or junction anywhere below the top keeps it, at the plan and again on the tree set aside before its removal;
// 3. the narrow archive: untracked reports, pin records and journals, the ignored reader prompt, a patch of the tracked pin file,
//    each copied byte for byte with a manifest row, and one verified bundle of the heads that are not in the line;
// 4. the local branches of the removed trees and the branches whose tip is a cited Landed-Tip; the launch records of the ended
//    seats of the removed trees (moved to the archive with a manifest row) and their temp roots under the work root: a temp root goes
//    only when it carries the launch marker of that seat, past its keep deadline and the retention of an ended seat (PROTO-DEC-0249 item 4).
// 5. the extended scope (o.extended; post-landing.cjs extendedScope finds its authority), each head in the bundle when no ref keeps it:
//    seat-ended (a detached tree that seat or launch records name and whose seat is over by the 8-hour rule of worktrees.cjs
//    seatLive), shard (a farm shard tree shard-tree-*), scratch (a tree under the system temp directory or the work root that no
//    record names); a shard or scratch tree goes only after SEAT_QUIET_MS without a write; a seat-ended or shard tree stays while
//    its head is the tip of a branch that is not landed (a reading or a rerun of that tip may need it); and the branches
//    seat-checkpoints/<seat>/* of a seat that is over and trainhead-* that no tree has checked out or carries the name of.
// 6. the cleanup classes (o.cleanupClasses): READER-ORPHAN, SUPERSEDED-BRANCH (an ancestor of a landed tip, or a branch an operator row
//    names: by a commit of the line that holds its work, or as the source of a package that takes it), NESTED-RUNTIME-GIT and
//    DETACHED-IN-LINE (a quiet detached tree whose head the line holds and that no registry row, seat or launch record names). A source
//    row, and any row that names a train, needs a decision of its own (o.closingRows). A branch that is the only home of a text the
//    decision log names stays (originals), until its row names the file of the line that is the new home.
// For every class: a tree the farm queue or claims name by head or by directory stays (farmRef; an unreadable queue keeps every
// tree), a branch of the must-land list that is not landed stays with its trees (mustLand, when a triage file is named; an
// unreadable one refuses the plan), a tree a process names stays (held). The farm and the processes are read anew right before the move
// and right before the removal of a tree of any class (holdsNow). A train and its tree are touched only by an operator row, and never
// the live train (standingTrains). A commit that a test of the line reads by its id stays reachable by a ref (testCommits, lostRead); no
// ref outside refs/heads is ever deleted but the temporary refs/landed-retire/*.
// A package branch that is not landed is never deleted. The plan reads the seat records once, the process table once, the line
// once and the status of each tree once. A seat that died silently (worktrees.cjs silentDeath: the FAILED_SILENT case of the watchdog,
// whose settle the apply runs first) is over at the plan already and named on a SEAT-DEAD line, so the settle never changes the plan.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const wt = require('./worktrees.cjs');
const { statusEntries, lastWrite } = require('../landing-cleanup.cjs');
const { parseRegistry, withRegistryLock, ACTIVE_STATUSES } = require('../../lib/candidate-registry.cjs');
const { readLanding } = require('../../operator/landed-proof.cjs');
const { farmAggregator } = require('../../lib/landing-facts.cjs');

const CLASS = 'LANDED-PACKAGE-CLEANUP';
const SCHEMA = 'landed-retire/6';
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const READER_ORPHAN = 'READER-ORPHAN';
const SUPERSEDED = 'SUPERSEDED-BRANCH';
const RUNTIME_GIT = 'NESTED-RUNTIME-GIT';
const DETACHED_IN_LINE = 'DETACHED-IN-LINE';
const NEW_CLASSES = [READER_ORPHAN, SUPERSEDED, RUNTIME_GIT, DETACHED_IN_LINE];
const DECISION_LOG = '.ai/DECISIONS.md';
const HEADS = 'refs/heads/';
const isTrain = name => name.startsWith('land-');
// An operator row or its proof that needs a decision of its own: the source of a package, and any row that names a train.
const needsClosing = row => row.source !== undefined || isTrain(row.name || row.branch);
const origin = row => (row.source !== undefined ? `source of ${row.source}` : `replaced by ${row.by.slice(0, 8)}`);
const originNote = rows => (rows && rows.length ? ` (${rows.map(origin).join(', ')})` : '');
const LISTS = ['disposableIgnored', 'archiveIgnored', 'archiveUntracked', 'archivePatch'];
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(key => [key, x[key]])) : x));
const hasControl = s => [...s].some(ch => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127);
// The temp root a seat name stands for, and whether a live seat holds one of the dirs (its worktree inside, or a dir inside its temp root).
const tempOf = (cfg, name) => (SAFE_NAME.test(name) ? path.join(cfg.workRoot, name) : null);
const holds = (s, dirs, cfg) => dirs.some(d => (s.worktree && wt.within(s.worktree, d)) || (tempOf(cfg, s.name) && wt.within(d, tempOf(cfg, s.name))));
// What is live now, by the 8-hour rule (worktrees.cjs seatLive: no terminal record of the attempt and young, or a live process, or
// a fresh heartbeat) and the watchdog rule (a silent death is over, as the settle of the apply will record it): the seat records, the
// live seat that holds one of the dirs, the launch record that still proves a dir live, and the seats over by the watchdog rule alone.
function liveView(o, now) {
  const files = o.fs || fs;
  const seats = wt.seatRecords(o.cfg.runtimeDir, files);
  const fresh = wt.heartbeatFresh(o.cfg.runtimeDir, files, now);
  const torn = [];
  const named = wt.seatTrees(seats, wt.launchRecords(o.cfg.runtimeDir, files, torn), now, o.alive, fresh, true);
  // Which tree a launch record that cannot be read names is as unknown as with a seat record.
  if (torn.length) { seats.readable = false; seats.unreadable.push(...torn); }
  const live = seats.seats.filter(s => wt.seatLive(s, now, o.alive, fresh, true));
  const holder = dirs => { const s = live.find(x => holds(x, dirs, o.cfg)); return s ? s.name : dirs.some(d => named.live.has(wt.norm(d))) ? 'a launch record' : null; };
  const silent = seats.seats.filter(s => !live.includes(s) && wt.seatLive(s, now, o.alive, fresh))
    .map(s => ({ name: s.name, worktree: s.worktree, why: wt.silentDeath(s, now, o.alive) }));
  return { seats, named, live, holder, silent };
}
// The walk of the whole tree (post-landing.cjs scanDoubt), links included: git status folds an ignored folder
// into one line and never shows a repository or a junction inside it. The reason that keeps the tree, or null.
const walkDoubt = (dir, files) => require('../post-landing.cjs').scanDoubt(dir, files, { links: true }).why;
// The same walk with the repositories below .ai/runtime of the tree told apart. Three hold no work of their own and are listed with what
// they are: one with a commit at HEAD whose common directory is in there too, one with no commit and no ref at all, and a .git file whose
// target is not there or is the git directory of the tree itself. Every other repository keeps the tree.
function walkLanded(dir, files, git) {
  const runtime = path.join(dir, '.ai', 'runtime');
  const nested = new Map();
  const stub = marker => {
    const m = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(String(files.readFileSync(marker, 'utf8')));
    if (!m) return null;
    const target = path.resolve(path.dirname(marker), m[1].trim());
    try { files.statSync(target); } catch (e) {
      // absent only while its volume is there: a drive that is away proves nothing
      if (!e || e.code !== 'ENOENT') return null;
      files.statSync(path.parse(target).root);
      return { gitfile: m[1], target: 'absent' };
    }
    const own = git(['rev-parse', '--absolute-git-dir'], dir);
    return own && wt.samePath(wt.physical(own), wt.physical(target)) ? { gitfile: m[1], target: 'own' } : null;
  };
  const empty = marker => {
    const read = (...args) => git(['--git-dir', marker, ...args], path.dirname(marker));
    const types = read('for-each-ref', '--count=1') === '' && read('symbolic-ref', 'HEAD') ? read('cat-file', '--batch-all-objects', '--batch-check=%(objecttype)') : null;
    return types !== null && !types.split('\n').includes('commit');
  };
  const runtimeGit = marker => {
    if (!wt.within(marker, runtime)) return false;
    const relative = path.relative(dir, marker);
    if (nested.has(relative)) return true;
    const keep = found => { if (found) nested.set(relative, found); return Boolean(found); };
    try {
      const st = files.lstatSync(marker);
      if (st.isFile()) return keep(stub(marker));
      if (!st.isDirectory()) return false;
    } catch { return false; }
    const common = git(['--git-dir', marker, 'rev-parse', '--path-format=absolute', '--git-common-dir'], path.dirname(marker));
    if (!common || !wt.within(wt.physical(common), runtime)) return false;
    const head = git(['--git-dir', marker, 'rev-parse', '--verify', 'HEAD^{commit}'], path.dirname(marker));
    if (!/^[0-9a-f]{40,64}$/.test(head || '')) return keep(empty(marker) && { empty: true });
    const ref = git(['--git-dir', marker, 'rev-parse', '--symbolic-full-name', 'HEAD'], path.dirname(marker));
    return keep(ref && { head, ref });
  };
  const scan = require('../post-landing.cjs').scanDoubt(dir, files, { links: true, runtimeGit });
  return { doubt: scan.why, nested: [...nested].sort(([a], [b]) => a.localeCompare(b)) };
}
// The archive slot of one tree.
const slotOf = (p, t) => path.join(p.archiveDir, 'trees', `${path.basename(t.path)}-${t.head.slice(0, 12)}`);
// One line appended and flushed to the disk before the next step.
function appendFlushed(files, file, text) {
  const fd = files.openSync(file, 'a');
  try { files.writeSync(fd, text); files.fsyncSync(fd); } finally { files.closeSync(fd); }
}

function runner(spawn = spawnSync) {
  const run = (args, cwd, input) => spawn('git', ['-c', 'core.longpaths=true', ...args], { env: require('../../repo-paths.cjs').closedGitEnv(), cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'], input });
  const raw = (args, cwd) => { const r = run(args, cwd); return !r || r.error || r.status !== 0 ? null : String(r.stdout || ''); };
  const git = (args, cwd) => { const r = raw(args, cwd); return r === null ? null : r.trim(); };
  const strict = (args, cwd) => {
    const r = run(args, cwd);
    if (!r || r.error || r.status !== 0) throw new Error(String((r && (r.stderr || (r.error && r.error.message))) || `git ${args[0]} failed`).split('\n')[0].slice(0, 200));
    return String(r.stdout || '').trim();
  };
  return { run, raw, git, strict };
}

// The tree roots: the defaults and the configured ones, by their physical place.
function treeRoots(cfg, extra = []) {
  const parent = path.dirname(path.resolve(cfg.main));
  const roots = [path.dirname(parent) === parent ? null : parent, cfg.workRoot, ...(cfg.cleanup.treeRoots || []), ...extra];
  return roots.filter(Boolean).map(r => wt.physical(r));
}

// Whether a commit neither is nor holds the tip of the line; a read that fails is no yes.
function behindLine(run, main, lineOid, commit) {
  const live = run(['merge-base', '--is-ancestor', lineOid, `${commit}^{commit}`], main);
  return Boolean(live) && !live.error && live.status === 1;
}
// The refs of the local trains that stay. A train retires only by an operator row that names it, and never while it is the checked-out branch, a
// protected branch or a train whose tip equals or contains the tip of the line. That is the line itself and the live train, usually a few
// landings ahead; because both can stand on one commit, an ancestor of the line proves nothing. A read that fails keeps the train.
// all is every local train, out of the one read of the branches (plan). The plan computes the list of those that stay once and every step reads
// it there: a train that retires proves no landing of this run and is no basis of the bundle.
function standingTrains(o, lineRef, rows, current, all) {
  const { git, run } = o.runner;
  const main = path.resolve(o.cfg.main);
  const lineOid = git(['rev-parse', '--verify', '--quiet', `${lineRef}^{commit}`], main);
  const named = new Set(rows.map(row => `${HEADS}${row.branch}`));
  const retires = ref => {
    const name = ref.slice(HEADS.length);
    if (!named.has(ref) || !lineOid || !current || name === current || o.cfg.cleanup.protectedBranches.includes(name)) return false;
    return behindLine(run, main, lineOid, ref);
  };
  return all.filter(ref => !retires(ref));
}

// The facts of the line and of the local trains that stay (the branches a train of landings is built on before it reaches the line), read
// once: the tips a landing commit of either cites, every commit of either (what a bundle need not hold: the line and these trains
// stay), and the basis of the bundle (the line and the train heads). null when the line or a train cannot be read: it refuses the plan.
function lineView(git, main, lineRef, trainRefs = []) {
  const facts = wt.lineFacts(git, main, lineRef, trainRefs);
  if (!facts) return null;
  const all = git(['rev-list', lineRef, ...trainRefs], main);
  const lineOid = git(['rev-parse', '--verify', '--quiet', `${lineRef}^{commit}`], main);
  if (all === null || !lineOid) return null;
  const basis = [];
  for (const ref of trainRefs) { const oid = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], main); if (!oid) return null; basis.push(oid); }
  const commits = new Set(all.split('\n').map(s => s.trim()).filter(Boolean));
  // whether a commit is the tip or an ancestor of it; a read that fails is no yes
  const holds = (tip, sha) => tip === sha || git(['merge-base', '--is-ancestor', sha, tip], main) !== null;
  return { isLandedTip: facts.landedTip, inLine: sha => commits.has(sha), branchLanded: facts.branchLanded, landingsOf: facts.landingsOf, holds, lineOid, basis, trainRefs,
    trains: new Set(trainRefs.map(r => r.slice('refs/heads/'.length))) };
}

// Git answered yes (0) or no (1); every other end is a failed read.
const gitSaid = r => Boolean(r) && !r.error && [0, 1].includes(r.status);
// The archive references of the landed tips of one branch name: its local tip when that is landed and the tips its landings cite, each by its
// id, and the newest landing by the name of the branch too, with the tip that this reference still holds by its id. A tip whose object is not
// here has nothing to hold; null when git did not say.
function landedRefs({ run }, main, line, tips, name) {
  const landings = line.landingsOf(name), here = [];
  for (const tip of new Set([tips.get(name), ...landings].filter(line.isLandedTip))) {
    const r = run(['cat-file', '-e', tip], main);
    if (!gitSaid(r)) return null;
    if (r.status === 0) here.push(tip);
  }
  const newest = landings.find(tip => here.includes(tip));
  if (newest) {
    const r = run(['rev-parse', '--verify', '--quiet', wt.landedRef(newest, name)], main);
    if (!gitSaid(r)) return null;
    const before = String(r.stdout || '').trim();
    if (r.status === 0 && !here.includes(before)) here.push(before);
  }
  return [...here.map(tip => ({ tip })), ...(newest ? [{ tip: newest, branch: name }] : [])];
}
// Whether every one of them is there. Only then may a reason advise to move or to restore the branch.
const refHeld = (o, main, { tip, branch }) => o.runner.git(['rev-parse', '--verify', '--quiet', `${wt.landedRef(tip, branch)}^{commit}`], main) === tip;
const landedHeld = (o, main, refs) => refs.every(ref => refHeld(o, main, ref));
const pinOf = ({ tip, branch }) => ({ ref: wt.landedRef(tip, branch), tip });
// Whether the plan holds this pair of reference and tip (pins): the apply writes no other.
const planned = (p, pin) => p.pins.some(x => x.ref === pin.ref && x.tip === pin.tip);
// Write the ones the plan holds; the first reference that is not there afterwards, or null.
function pinLanded(o, main, line, tips, name, p) {
  const refs = landedRefs(o.runner, main, line, tips, name);
  if (!refs) return 'refs/archive/landed';
  let bad = null;
  for (const ref of refs) {
    // The reference by name comes last and moves only when every tip here is held by its id, the one it leaves too.
    if (bad && ref.branch) break;
    if (!(planned(p, pinOf(ref)) ? wt.pinLandedTip(o.runner.git, main, ref.tip, ref.branch) : refHeld(o, main, ref))) bad = bad || pinOf(ref).ref;
  }
  return bad;
}

// An operator row proves its branch by any commit that the line holds, or names the package that takes its work (source). Automatic aliases
// must come from the landed side of a squash, beyond its shared base with the line.
function supersededProofs(git, main, lineRef, line, tips, rows) {
  const text = git(['log', '--no-show-signature', '--no-notes', '--grep=^land ', '--format=%H%x00%B%x00', lineRef, ...line.trainRefs], main);
  if (text === null) return null;
  const fields = text.split('\0');
  const landings = new Map();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const { tip, reason } = readLanding(fields[i + 1]);
    if (!reason && tip && line.isLandedTip(tip)) landings.set(fields[i].trim(), tip);
  }
  const byBranch = new Map(rows.map(row => [row.branch, row]));
  const pending = new Map([...tips].filter(([name, tip]) => !byBranch.has(name) && !line.inLine(tip) && !line.isLandedTip(tip)));
  const found = new Map();
  for (const [name, row] of byBranch) {
    if (!tips.has(name)) continue;
    const proof = { ...(row.source === undefined ? { by: git(['rev-parse', '--verify', '--quiet', `${row.by}^{commit}`], main) } : { source: row.source }),
      reason: row.reason, ...(row.home !== undefined && { home: row.home }) };
    if (proof.source !== undefined || line.inLine(proof.by)) found.set(name, proof);
  }
  const commits = [...landings];
  for (let i = 0; pending.size && i < commits.length; i += 32) {
    const batch = commits.slice(i, i + 32);
    const history = git(['rev-list', '--ignore-missing', ...new Set(batch.map(([, tip]) => tip)), '--not', line.lineOid, ...line.basis], main);
    if (history === null) continue;
    const ancestors = new Set(history.split('\n'));
    for (const [name, head] of pending) {
      if (!ancestors.has(head)) continue;
      const landing = batch.find(([, tip]) => tip !== head && git(['merge-base', '--is-ancestor', head, tip], main) !== null);
      if (landing) { found.set(name, { by: landing[0], reason: 'ancestor of a landed tip' }); pending.delete(name); }
    }
  }
  return found;
}

// A branch is never deleted while it is the only home of an original that the decision log names. The answer for one branch: the reason that
// keeps it, or null. The line holds a file of the branch only when the content the branch has there is reachable from the line, in any of its
// commits; an equal path with another text holds nothing. Asked are, when the log names the branch, each path of it that the log names too and
// each document under docs/ that the branch added; when the log names a path and not the branch, that path if the line has no file there,
// whether the file stood at the merge base or not. home, a file of the line other than the log whose text names that path or the branch,
// lifts this. The log is read once, as the line and the trains that stay hold it, the objects of the line are read once, and each tree is
// listed once; a read that fails keeps the branch.
function originals(o, main, lineOid, refs) {
  const { git, raw } = o.runner;
  const trees = new Map();
  // the object id of each path of a commit
  const files = oid => {
    if (!trees.has(oid)) {
      const out = raw(['ls-tree', '-r', '-z', oid], main);
      trees.set(oid, out === null ? null : new Map(out.split('\0').filter(Boolean).map(entry => entry.split('\t')).map(([meta, ...file]) => [file.join('\t'), meta.split(' ')[2]])));
    }
    return trees.get(oid);
  };
  const names = (text, name) => new RegExp(`(?<![A-Za-z0-9_-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_-])`).test(text);
  const readLog = () => {
    if (!files(lineOid).has(DECISION_LOG)) return '';
    const blobs = new Set(refs.map(ref => git(['rev-parse', '--verify', '--quiet', `${ref}:${DECISION_LOG}`], main)));
    const texts = [...blobs].map(blob => (blob ? raw(['cat-file', 'blob', blob], main) : null));
    return texts.includes(null) ? null : texts.join('\n');
  };
  const readObjects = () => { const out = raw(['rev-list', '--objects', lineOid], main); return out === null ? null : new Set(out.split('\n').map(row => row.split(' ', 1)[0])); };
  let log, reachable;
  return (name, tip, home) => {
    const base = git(['merge-base', '--all', lineOid, tip], main);
    const [own, was, now] = /^[0-9a-f]{40,64}$/.test(base || '') ? [tip, base, lineOid].map(files) : [];
    if (own && was && now && log === undefined) log = readLog();
    if (own && was && now && reachable === undefined) reachable = readObjects();
    if (!own || !was || !now || !reachable || typeof log !== 'string') return 'what only this branch holds is unknown (no single merge base with the line, or a failed read)';
    const byName = names(log, name);
    const lacking = [...own.keys()].filter(file => !reachable.has(own.get(file)) && (byName || !now.has(file)));
    const text = home && home !== DECISION_LOG && now.has(home) ? raw(['cat-file', 'blob', `${lineOid}:${home}`], main) : null;
    const lifted = file => text !== null && (names(text, name) || text.includes(file));
    const cited = lacking.find(file => log.includes(file) && !lifted(file));
    const wayOut = 'the field home of its operator row names the file of the line that is its new home';
    if (cited) return `the decision log names ${cited}, ${now.has(cited) ? 'and the line does not hold the text of this branch there' : 'which only this branch holds'}; ${wayOut}`;
    const doc = lacking.find(file => file.startsWith('docs/') && !was.has(file) && !lifted(file));
    return doc && byName ? `the decision log names the branch ${name}, and only it holds ${now.has(doc) ? 'its text of ' : ''}${doc}; ${wayOut}` : null;
  };
}

// The commits that the tests of the line read by their id and that neither the line nor a train that stays holds: [{ commit, file }] with the
// first test file that names each, or null when they cannot be read. One search of the line and one object check for every id.
function testCommits(o, main, lineRef, line) {
  const read = (args, input) => { const r = o.runner.run(args, main, input); return r && !r.error && (r.status === 0 || (args[0] === 'grep' && r.status === 1)) ? String(r.stdout || '') : null; };
  const hits = read(['grep', '-I', '-o', '-w', '-z', '-E', '--no-color', '-e', '[0-9a-f]{8,40}', lineRef, '--', 'tests']);
  if (hits === null) return null;
  const ids = new Map();
  for (const [where, id] of hits.split('\n').filter(Boolean).map(l => l.split('\0'))) if (id && !ids.has(id)) ids.set(id, where.slice(lineRef.length + 1));
  if (!ids.size) return [];
  const checked = read(['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${[...ids.keys()].join('\n')}\n`);
  if (checked === null) return null;
  const rows = checked.trim().split('\n');
  if (rows.length !== ids.size) return null;
  const found = new Map();
  [...ids.values()].forEach((file, i) => { const [commit, type] = rows[i].split(' '); if (type === 'commit' && !line.inLine(commit) && !found.has(commit)) found.set(commit, file); });
  return [...found].map(([commit, file]) => ({ commit, file }));
}
// The first of these commits of a head that no ref would hold once the ref going is gone, as a reason, or null. A ref that holds the head
// holds them all. The copy of a remote ref does not count (a fetch with prune can remove it), and neither does a temporary ref of the bundle.
function lostRead(git, main, head, reads, going = null) {
  const held = commit => (git(['for-each-ref', '--contains', commit, '--format=%(refname)'], main) || '').split('\n')
    .some(ref => ref && ref !== going && !/^refs\/(?:remotes|landed-retire)\//.test(ref));
  const lost = reads && !held(head) && reads.find(({ commit }) => !held(commit));
  return lost ? `${lost.file} reads commit ${lost.commit.slice(0, 8)}, and no ref that stays holds it` : null;
}

// The local branches, read once by their full ref names (a short name turns into heads/X when a tag carries X); rev-parse of
// refs/heads/X is answered from them.
function branchTips(git, main) {
  const out = git(['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads'], main);
  return out === null ? null : new Map(out.split('\n').filter(Boolean).map(l => l.split(' ')).map(([ref, oid]) => [ref.slice('refs/heads/'.length), oid]));
}
function cachedGit(git, tips) {
  return (args, cwd) => {
    if (args.length === 3 && args[0] === 'rev-parse' && args[1] === '--verify' && args[2].startsWith('refs/heads/')) return tips.get(args[2].slice(11)) || null;
    return git(args, cwd);
  };
}

// The rows of the registry to close, each by a proof of its own commit and never by its branch alone: active, and a landing commit names the
// branch with the commit of the row or a descendant of it, or the local tip of the branch is cited as landed and holds the commit of the row.
// While the branch is here its tip must be landed in both cases. A row at the tip that scope.superseded proves is closed as superseded, or as
// retired when the proof is the package its branch is a source of.
function closures(parsed, tips, line, scope = {}) {
  const out = [];
  for (const r of parsed.rows) {
    if (!ACTIVE_STATUSES.includes(r.cells[4])) continue;
    const branch = r.cells[1];
    const tip = tips.get(branch);
    const proof = scope.superseded?.get(branch);
    let to = (tip === undefined || line.isLandedTip(tip)) && (line.branchLanded(branch, r.cells[2]) || (tip !== undefined && line.holds(tip, r.cells[2]))) ? 'landed' : null;
    const proven = !to && proof && tip === proof.tip && r.cells[2] === proof.tip && (proof.source !== undefined || line.inLine(proof.by));
    if (proven) to = proof.source !== undefined ? 'retired' : 'superseded';
    if (to) out.push({ index: r.index, stream: r.cells[0], branch, from: r.cells[4], to, cells: r.cells.slice(),
      ...(proven && { proof }) });
  }
  return out;
}
// A closed row carries the day it was closed in its updated cell (lcx2771 R2); the plan's view keeps the old day.
function closedText(parsed, rows, day = null) {
  const lines = parsed.lines.slice();
  for (const r of rows) { const cells = parsed.rows.find(x => x.index === r.index).cells.slice(); cells[4] = r.to || 'landed'; if (day) cells[5] = day; lines[r.index] = `| ${cells.join(' | ')} |`; }
  return lines.join('\n');
}

// The entries of one status, sorted into the narrow archive set; the first entry that keeps the tree is the doubt.
function sortStatus(entries, cfg) {
  const c = cfg.cleanup;
  const copies = [];
  const patches = [];
  for (const e of entries) {
    if (hasControl(e.file)) return { doubt: `a file name with a control character (${JSON.stringify(e.file)})` };
    if (e.code === '!!') {
      if (c.disposableIgnored.some(r => r.test(e.file))) continue;
      if (c.archiveIgnored.some(r => r.test(e.file))) { copies.push(e.file); continue; }
      return { doubt: `unknown ignored file (${e.file})` };
    }
    if (e.code === '??') {
      if (c.archiveUntracked.some(r => r.test(e.file))) { copies.push(e.file); continue; }
      return { doubt: `untracked file that is not archived (${e.file})` };
    }
    if (e.code === ' M' && c.archivePatch.some(r => r.test(e.file))) { patches.push(e.file); continue; }
    return { doubt: `tracked change (${e.code.trim()} ${e.file})` };
  }
  return { doubt: null, copies: copies.sort(), patches: patches.sort() };
}

// What git status does not show (lcx2771 F1): a sparse checkout, an index flag that hides an edit (skip-worktree, assume-unchanged),
// and a tracked file whose content differs from the index while its stat data still matches (a stale stat cache). Every tracked file
// is hashed as a blob and compared with the index; one that differs is hashed again by git, with its filters, before it counts.
// The patched files of the narrow set are left out (they differ by design). shared.sparse is the setting read once for every tree when
// the trees have no configuration of their own (extensions.worktreeConfig off). The reason that keeps the tree, or null.
function hiddenEdit(raw, dir, patched, files, shared) {
  const sparse = shared ? shared.sparse : raw(['config', '--bool', '--default', 'false', 'core.sparseCheckout'], dir);
  if (sparse === null || sparse === undefined) return 'the sparse checkout setting could not be read';
  if (sparse.trim() !== 'false') return 'a sparse checkout: git status does not show the files it leaves out';
  const out = raw(['ls-files', '-s', '-v', '-z'], dir);
  if (out === null || out === undefined) return 'the index of the tree could not be read';
  const differ = [];
  for (const line of out.split('\0').filter(Boolean)) {
    const m = /^(\S) ([0-7]{6}) ([0-9a-f]{40}|[0-9a-f]{64}) ([0-3])\t([\s\S]+)$/.exec(line);
    if (!m) return 'the index of the tree could not be parsed';
    const [, tag, mode, oid, stage, rel] = m;
    if (tag === 'S' || tag === 's') return `a skip-worktree file: git status does not show its edits (${rel})`;
    if (tag !== tag.toUpperCase()) return `an assume-unchanged file: git status does not show its edits (${rel})`;
    if (tag !== 'H' || stage !== '0') return `an index entry git status may not show (${tag} ${rel})`;
    if (mode === '160000' || patched.includes(rel)) continue;
    let b;
    try { const full = path.join(dir, rel); b = files.lstatSync(full).isSymbolicLink() ? Buffer.from(files.readlinkSync(full)) : files.readFileSync(full); }
    catch { return `a tracked file cannot be read (${rel})`; }
    const blob = crypto.createHash(oid.length === 64 ? 'sha256' : 'sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
    if (blob !== oid) differ.push({ rel, oid });
  }
  for (let i = 0; i < differ.length;) {
    const chunk = [];
    for (let len = 0; i < differ.length && (!chunk.length || len + differ[i].rel.length < 8000); i++) { chunk.push(differ[i]); len += differ[i].rel.length + 1; }
    const hashed = raw(['hash-object', '--', ...chunk.map(d => d.rel)], dir);
    if (hashed === null || hashed === undefined) return `a tracked file could not be compared with the index (${chunk[0].rel})`;
    const oids = hashed.split('\n').map(s => s.trim()).filter(Boolean);
    const bad = chunk.find((d, k) => oids[k] !== d.oid);
    if (bad || oids.length !== chunk.length) return `a tracked file differs from the index although git status does not show it (${(bad || chunk[0]).rel})`;
  }
  return null;
}

// The narrow set of a tree with the digest of every file, or the doubt that keeps the tree. The status is read with the file system
// monitor off for both status and the patch: a monitor hook never decides what changed.
function narrowSet(raw, dir, cfg, files, shared = null, cleanOnly = false) {
  const out = raw(['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '-z', '--ignored=matching', '--untracked-files=all'], dir);
  if (out === null || out === undefined) return { doubt: 'the status of the tree could not be read' };
  const sorted = sortStatus(statusEntries(out), cleanOnly ? { cleanup: { ...cfg.cleanup, archivePatch: [] } } : cfg);
  if (sorted.doubt) return sorted;
  const hidden = hiddenEdit(raw, dir, sorted.patches, files, shared);
  if (hidden) return { doubt: hidden };
  const copies = [];
  for (const rel of sorted.copies) {
    try {
      if (!files.lstatSync(path.join(dir, rel)).isFile()) return { doubt: `a file to archive is not a plain file (${rel})` };
      const b = files.readFileSync(path.join(dir, rel));
      copies.push({ rel, size: b.length, sha: sha256(b) });
    } catch { return { doubt: `a file to archive cannot be read (${rel})` }; }
  }
  let patch = null;
  if (sorted.patches.length) {
    patch = raw(['-c', 'core.fsmonitor=false', 'diff', '--binary', 'HEAD', '--', ...sorted.patches], dir);
    if (!patch) return { doubt: 'the patch of the tracked pin file could not be read' };
  }
  return { doubt: null, copies, patch, patchSha: patch ? sha256(Buffer.from(patch)) : null };
}
const sameSet = (a, b) => JSON.stringify([a.copies, a.patchSha]) === JSON.stringify([b.copies, b.patchSha]);

// The reason a shard or scratch tree is not quiet yet, or null: nothing in it was written in the last SEAT_QUIET_MS (the tree
// folder, its report, journal and session state folders, every path its status lists, its HEAD and its reflog).
function quietDoubt(dir, raw, git, files, now, minAge = wt.SEAT_QUIET_MS) {
  const out = raw(['-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching'], dir);
  if (out === null || out === undefined) return 'the status of the tree could not be read';
  const at = lastWrite(dir, statusEntries(out), files, git);
  if (at === null) return 'its write times cannot be read';
  return now - at < minAge ? `written ${((now - at) / 3600000).toFixed(1)} h ago (less than ${minAge / 3600000} h)` : null;
}

const READER_AGE = 72 * 3600000;
const readerTree = w => w.detached && /-claude$/i.test(path.basename(w.path));
const shardOf = (w, tip) => w.detached && w.head === tip && wt.SHARD_TREE.test(path.basename(w.path));
function orphanDoubt(git, main, head) {
  const refs = git(['for-each-ref', '--count=1', '--contains', head, '--format=%(refname)', 'refs/heads'], main);
  return refs === null ? 'local branch containment is unknown' : refs ? `its head is contained in ${refs}` : null;
}

const farmRoot = o => o.farmDir || path.join(o.cfg.workRoot, 'farm');
// Why the farm holds a tree, with the queue or claim file that names its head or one of its places, or null; an unreadable farm holds every tree.
function farmDoubt(farm, head, dirs) {
  if (!farm.ok) return `farm queue or claims unknown (${farm.reason})`;
  const file = dirs.map(dir => farm.holder(head, dir)).find(Boolean);
  return file ? `named by the farm queue or claims (${file})` : null;
}

// Why a process holds a tree, or null: one names a place of it; an unreadable process table holds every tree.
function processDoubt(table, dirs) {
  if (!table.ok) return 'the process table is unreadable; what holds the tree is unknown';
  return table.rows.some(r => r.pid !== process.pid && dirs.some(dir => wt.mentionsDir(r.text, dir))) ? 'a process names the tree' : null;
}
// What holds a tree at this moment: the farm and the process table are both read anew. It is asked right before the move and right before the
// removal, for every class alike; a head that is settled lifts nothing here.
const holdsNow = (t, o, dirs) => farmDoubt(wt.readFarm(farmRoot(o), o.fs || fs, t.cls === 'shard' || Boolean(o.farmDir)), t.head, dirs)
  || processDoubt((o.processTable || wt.processTable)(), dirs);
// A train-head branch goes only after the tree of its name (the watch keeps a detached tree named like its branch), whatever class takes the
// branch. trees: the ones that stay.
const watched = (name, trees) => wt.TRAIN_HEAD.test(name) && trees.some(w => path.basename(w.path) === name);

function shardProof(o, head, locked = false) {
  try {
    const tree = o.runner.git(['rev-parse', '--verify', `${head}^{tree}`], path.resolve(o.cfg.main));
    return farmAggregator().retirementProof({ share: farmRoot(o), head, tree, locked, now: o.now ? o.now() : Date.now() }, o.fs || fs);
  } catch (e) {
    return { why: `farm shard receipt or plan unavailable (${e.code || 'invalid'})` };
  }
}

function plan(o) {
  const cfg = o.cfg;
  const files = o.fs || fs;
  const { git, raw } = o.runner;
  const main = path.resolve(cfg.main);
  const lineRef = o.lineRef || wt.lineRefOf(cfg.author.baseRef);
  const now = o.now ? o.now() : Date.now();
  const extended = Boolean(o.extended);
  const p = { schema: SCHEMA, lineRef, extended, refusals: [], kept: [], trees: [], branches: [], closures: [], pins: [], unpinned: [], silent: [], archiveDir: null, basis: [], trainRefs: [], hash: null };
  const missing = LISTS.filter(k => !Array.isArray(cfg.cleanup[k]) || cfg.cleanup[k].some(r => !(r instanceof RegExp)));
  if (missing.length) { p.refusals.push(`CONFIG: cleanup.${missing[0]} is not a list of patterns`); return p; }
  if (!Number.isFinite(cfg.cleanup.tempRetentionMs) || cfg.cleanup.tempRetentionMs < 0) { p.refusals.push('CONFIG: cleanup.tempRetentionMs is not a duration'); return p; }
  const current = git(['rev-parse', '--abbrev-ref', 'HEAD'], main);
  // The operator rows in force: none without the decision of the cleanup classes, and the ones that need their own only with it.
  const operatorRows = (o.cleanupClasses ? cfg.cleanup.supersededBranches || [] : []).filter(row => o.closingRows || !needsClosing(row));
  // One read of the local branches names the trains too, a name with a further slash included; when it fails nothing is planned.
  const tips = branchTips(git, main);
  if (!tips) { p.refusals.push('BRANCHES: the local branches could not be read'); return p; }
  const allTrains = [...tips.keys()].filter(isTrain).map(name => `${HEADS}${name}`);
  p.trainRefs = standingTrains(o, lineRef, operatorRows, current, allTrains);
  const line = lineView(git, main, lineRef, p.trainRefs);
  if (!line) { p.refusals.push(`LINE: ${lineRef} does not resolve, or its history or the history of a local train could not be read`); return p; }
  p.basis = line.basis;
  let registryText;
  try { registryText = files.readFileSync(path.join(cfg.runtimeDir, 'CANDIDATES.md'), 'utf8'); } catch { p.refusals.push('REGISTRY: the candidate registry is unreadable; what is in work is unknown'); return p; }
  let parsed;
  try { parsed = parseRegistry(registryText); } catch (e) { p.refusals.push(`REGISTRY: the candidate registry is not valid (${e.code || 'invalid'})`); return p; }
  const live = liveView(o, now);
  const seats = live.seats;
  if (!seats.readable) { p.refusals.push(`SEATS: the seat records are unreadable (${seats.unreadable.slice(0, 3).join(', ')}); what is live is unknown`); return p; }
  p.silent = live.silent;
  const listed = wt.listWorktrees(git, main);
  if (!listed.length) { p.refusals.push('WORKTREES: the worktree list could not be read'); return p; }
  if (o.cleanupClasses) for (const s of seats.seats) {
    if (!s.live && s.worktree && !listed.some(w => wt.samePath(w.path, s.worktree))) {
      p.kept.push({ path: `records of ${s.name}`, why: 'no registered tree in this plan binds the seat to an archived tip' });
    }
  }
  const triage = o.triageFile ? wt.readMustLand(o.triageFile, files) : null;
  if (triage && !triage.ok) { p.refusals.push(`MUST-LAND: ${triage.reason}; what must land is unknown`); return p; }
  const farm = wt.readFarm(farmRoot(o), files, Boolean(o.farmDir));
  const roots = treeRoots(cfg, o.treeRoots);
  const scratchRoots = [o.tempDir || os.tmpdir(), cfg.workRoot].filter(Boolean).map(r => wt.physical(r));
  const cwd = o.cwd || process.cwd();
  p.archiveDir = path.join(path.resolve(o.archiveRoot || cfg.cleanup.archiveRoot), `landed-${new Date(now).toISOString().slice(0, 10).replace(/-/g, '')}`);
  const cgit = cachedGit(git, tips);
  // A branch of the must-land list stays, with its trees, until a landing commit cites its tip.
  const mustLand = name => Boolean(triage && name && triage.branches.has(name) && !(tips.has(name) && line.isLandedTip(tips.get(name))));
  const lineName = lineRef.replace(/^refs\/(remotes\/[^/]+|heads)\//, '');
  const proofs = o.cleanupClasses ? supersededProofs(git, main, lineRef, line, tips, operatorRows) : new Map();
  if (!proofs) { p.refusals.push('LANDINGS: superseded branch proofs could not be read'); return p; }
  const candidates = new Map([...proofs].filter(([name]) => current && name !== lineName &&
    name !== current && !cfg.cleanup.protectedBranches.includes(name) && !line.trains.has(name) &&
    !wt.SEAT_CHECKPOINT.test(name) && !wt.TRAIN_HEAD.test(name) && !mustLand(name)));
  const replacementRows = new Map();
  const onlyHome = originals(o, main, line.lineOid, [lineRef, ...p.trainRefs]);
  const branchWhy = new Map();
  for (const [name, proof] of candidates) {
    const tip = tips.get(name);
    const dirs = listed.filter(w => w.branch === name || (w.detached && w.head === tip)).map(w => w.path);
    const streams = streamsOf(parsed.rows, [name]);
    const seat = live.holder(dirs) || (live.live.find(s => streams.has(s.stream)) || {}).name;
    const why = farmDoubt(farm, tip, [path.join(main, name), ...dirs]) || (seat ? `live seat (${seat})` : onlyHome(name, tip, proof.home));
    if (why) { candidates.delete(name); branchWhy.set(name, why); p.kept.push({ path: name, why }); } else replacementRows.set(name, { ...proof, tip });
  }
  p.closures = closures(parsed, tips, line, { superseded: replacementRows });
  // The archive references the landed tips of each branch with an active row need, and the pairs the apply writes (pins, by reference).
  const rowRefs = new Map(), pins = new Map();
  const pin = refs => refs.map(pinOf).forEach(({ ref, tip }) => pins.set(ref, tip));
  for (const { cells } of parsed.rows.filter(r => ACTIVE_STATUSES.includes(r.cells[4]))) if (!rowRefs.has(cells[1])) rowRefs.set(cells[1], landedRefs(o.runner, main, line, tips, cells[1]));
  const unread = [...rowRefs].find(([, refs]) => !refs);
  if (unread) { p.refusals.push(`ARCHIVE-REFS: the landed tips of ${unread[0]} or their archive references could not be read`); return p; }
  for (const c of p.closures) if (c.to === 'landed') pin(rowRefs.get(c.branch));
  // What closes a row that no landing proves, its branch absent here or at another commit that landed: one step that works now; the next plan
  // names the next one. A name of the protected list says so at once: its branch stays also when it is restored.
  const wayToClose = (name, sha, here) => `${cfg.cleanup.protectedBranches.includes(name) ? 'cleanup.protectedBranches keeps this branch, a restored one too, until the operator takes its name off that list; ' : ''}${nextStep(name, sha, here)}`;
  const nextStep = (name, sha, here) => {
    const known = o.runner.run(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], main);
    if (!gitSaid(known)) return 'whether this repository holds that commit could not be read; print the plan again';
    if (known.status === 1) return `this repository does not hold that commit; fetch the branch from a remote or a checkout that has it (git fetch REPOSITORY ${name}) and print the plan again`;
    if (isTrain(name) && !behindLine(o.runner.run, main, line.lineOid, sha)) return 'a train whose tip is or holds the tip of the line is protected and would stay when restored; print the plan again once the line has moved past that commit';
    // The row stays open because no landed tip holds its commit; an ancestor question that failed says nothing. Asked again so that a failure shows.
    const proofs = rowRefs.get(name).filter(({ tip, branch }) => !branch && (tip === tips.get(name) || line.landingsOf(name).includes(tip)));
    if (proofs.some(({ tip }) => !git(['rev-list', '-n', '1', sha, '--not', tip], main))) return 'whether a landing of this branch holds that commit could not be read; print the plan again';
    // The branch leaves its landed tip only after that tip has its references and the rows it proves are closed.
    const pinned = landedHeld(o, main, rowRefs.get(name));
    if (!pinned) { p.unpinned.push(name); pin(rowRefs.get(name)); }
    if (!pinned || p.closures.some(c => c.branch === name)) return 'to close the row, first apply this plan, which gives the landed tip of this branch its archive reference, and print the plan again';
    const tree = here && listed.find(w => w.branch === name);
    const free = tree ? `end the work in the worktree ${tree.path}, which has the branch checked out (Git refuses the move until then), detach it (git -C "${tree.path}" switch --detach), ` : '';
    return `to close the row, ${here ? `${free}move the branch to that commit (git branch -f ${name} ${sha})` : `restore the branch (git branch ${name} ${sha})`}, give it an operator row in cleanup.supersededBranches and run this cleanup again`;
  };
  for (const { index, cells: [stream, name, sha, , status] } of parsed.rows) {
    if (!ACTIVE_STATUSES.includes(status) || p.closures.some(c => c.index === index)) continue;
    const tip = tips.get(name), stays = `so the registry row of stream ${stream} stays`;
    if (tip === undefined) p.kept.push({ path: name, why: `the branch is absent here and no landing commit names it with ${sha}, ${stays}; ${wayToClose(name, sha)}` });
    else if (line.isLandedTip(tip)) p.kept.push({ path: name, why: `the landing of its tip ${tip.slice(0, 8)} is not known to hold ${sha}, ${stays}, and the branch with it; ${wayToClose(name, sha, true)}` });
  }
  const registry = wt.readRegistry(cfg.runtimeDir, { readFileSync: () => closedText(parsed, p.closures) });
  const superseded = new Map([...candidates].filter(([name]) => !registry.open.has(name)));
  // An operator row that retires nothing in this run says why, unless a line above does; a row of a branch that is gone has done its work.
  for (const { branch, by } of operatorRows) {
    if (!tips.has(branch) || superseded.has(branch) || p.kept.some(k => k.path === branch)) continue;
    p.kept.push({ path: branch, why: line.trains.has(branch) ? 'a train that is the line, holds its tip, is checked out or is protected'
      : !proofs.has(branch) ? `the line does not hold ${by}, which its operator row names`
        : candidates.has(branch) ? 'its registry row is active at another commit' : 'the line, the checked-out branch, a protected, must-land, checkpoint or train-head branch' });
  }
  // The branches this plan keeps already, each with its reason: none of them comes back below in another class.
  const answered = new Set(p.kept.map(k => k.path));
  const supersededTips = new Map();
  for (const [name, tip] of tips) {
    if (!superseded.has(name)) continue;
    if ([...tips].every(([other, head]) => head !== tip || superseded.has(other))) {
      supersededTips.set(tip, [...(supersededTips.get(tip) || []), name]);
    }
  }
  // An ended seat at an unlanded tip may still be needed for a counted reading.
  const unlanded = new Set([...tips].filter(([name, tip]) => !line.trains.has(name) && !wt.SEAT_CHECKPOINT.test(name) && !wt.TRAIN_HEAD.test(name) &&
    !line.isLandedTip(tip) && !line.inLine(tip)).map(([, tip]) => tip));
  // One read of the sparse checkout setting for all trees, unless a tree may carry a setting of its own; the removal reads it per tree.
  const shared = git(['config', '--bool', '--default', 'false', 'extensions.worktreeConfig'], main) === 'false'
    ? { sparse: raw(['config', '--bool', '--default', 'false', 'core.sparseCheckout'], main) } : null;
  let table = null;
  const orphanByHead = new Map();
  // A train that stays, and one whose row retires nothing in this run.
  const trains = new Set(allTrains.map(ref => ref.slice(HEADS.length)).filter(name => !superseded.has(name)));
  // The commits that the tests of the line read and the head holds, once per head; a head of the line holds none of them. null when unknown.
  let testReads;
  const readsByHead = new Map();
  const readsOf = head => {
    if (line.inLine(head)) return [];
    if (testReads === undefined) testReads = testCommits(o, main, lineRef, line);
    if (testReads && !readsByHead.has(head)) {
      const own = git(['rev-list', head, '--not', line.lineOid, ...line.basis], main);
      const outside = own === null ? null : new Set(own.split('\n'));
      readsByHead.set(head, outside && testReads.filter(x => outside.has(x.commit)));
    }
    return testReads && readsByHead.get(head);
  };
  const READS_UNKNOWN = 'the commits that the tests of the line read are unknown';
  const held = dir => {
    if (!table) table = (o.processTable || wt.processTable)();
    return processDoubt(table, [dir]);
  };
  for (const w of listed) {
    if (wt.samePath(w.path, main)) continue;
    let cls = null;
    let replaced = [];
    let shardReceipts;
    const why = (() => {
      if (w.prunable || !w.head || !/^[0-9a-f]{40}$/.test(w.head)) return 'not a usable registered worktree';
      if (w.branch && trains.has(w.branch)) return 'a train';
      const where = wt.physical(w.path);
      const inRoots = roots.some(r => wt.within(where, r));
      if (!inRoots && !(extended && scratchRoots.some(r => wt.within(where, r)))) return 'outside the tree roots';
      if (wt.ownerSession(w, cfg.cleanup.ownerSessionPattern, registry)) return 'owner session';
      if (wt.within(cwd, w.path)) return 'the current directory is inside it';
      if (listed.some(x => !wt.samePath(x.path, w.path) && wt.within(x.path, w.path))) return 'a registered worktree is nested inside it';
      if (wt.within(wt.physical(p.archiveDir), wt.physical(w.path))) return 'the archive directory lies inside it';
      const holder = live.holder([w.path]);
      if (holder) return `live seat (${holder})`;
      if (mustLand(w.branch)) return 'must-land package not landed';
      const pkg = wt.treePackage(w, seats, registry);
      const open = pkg.names.some(n => registry.open.has(n));
      replaced = w.branch && superseded.has(w.branch) && tips.get(w.branch) === w.head ? [w.branch]
        : shardOf(w, w.head) ? supersededTips.get(w.head) || [] : [];
      if (!open && inRoots && replaced.length) cls = SUPERSEDED;
      else if (wt.SHARD_TREE.test(path.basename(w.path))) {
        if (!extended || !w.detached) return 'shard tree requires extended cleanup and a detached checkout';
        cls = 'shard';
      }
      else if (!open && inRoots && wt.packageLanded(w, seats, registry, line, cgit, main)) cls = 'landed';
      else if (o.cleanupClasses && inRoots && !open && readerTree(w)) {
        if (!orphanByHead.has(w.head)) orphanByHead.set(w.head, line.isLandedTip(w.head) ? null : orphanDoubt(git, main, w.head));
        const orphan = orphanByHead.get(w.head);
        if (!orphan) cls = READER_ORPHAN;
        else if (!extended || !live.named.ended.has(wt.norm(w.path))) return orphan;
        else cls = 'seat-ended';
      } else if (!extended) return open ? 'package in work' : 'not landed';
      else if (w.detached && live.named.ended.has(wt.norm(w.path))) cls = 'seat-ended';
      else if (open || (w.branch && registry.open.has(w.branch))) return 'package in work';
      else if (!live.named.ended.has(wt.norm(w.path)) && scratchRoots.some(r => wt.within(where, r))) cls = 'scratch';
      else if (o.cleanupClasses && inRoots && w.detached && line.inLine(w.head) && !live.named.ended.has(wt.norm(w.path)) && !rowNaming(parsed.rows, pkg.names)) cls = DETACHED_IN_LINE;
      else return branchWhy.get(w.branch) || 'not landed';
      if (cls === 'seat-ended' && unlanded.has(w.head)) return 'its head is the tip of a branch that is not landed';
      const farmWhy = farmDoubt(farm, w.head, [w.path]);
      if (farmWhy) return farmWhy;
      if (!w.branch && !readsOf(w.head)) return READS_UNKNOWN;
      const holderProcess = held(w.path);
      if (holderProcess || cls !== 'shard') return holderProcess;
      const proof = shardProof(o, w.head);
      shardReceipts = proof.receipts;
      return proof.why;
    })();
    if (why) { p.kept.push({ path: w.path, why }); continue; }
    const packageNames = wt.treePackage(w, seats, registry).names;
    const replacement = cls === SUPERSEDED ? replaced.map(name => ({ name, ...superseded.get(name) })) : undefined;
    const named = rowNames({ packageNames, branch: w.branch, path: w.path, replaced: replacement }, seats, [w.path]);
    const rowWhy = ['landed', READER_ORPHAN, SUPERSEDED].includes(cls)
      ? rowDoubt(parsed.rows, named, p.closures, replacement, w.head) : null;
    if (rowWhy) { p.kept.push({ path: w.path, why: rowWhy }); continue; }
    const set = narrowSet(raw, w.path, cfg, files, shared, cls === READER_ORPHAN || cls === SUPERSEDED);
    if (set.doubt) { p.kept.push({ path: w.path, why: set.doubt }); continue; }
    if (cls === 'shard' || cls === 'scratch' || cls === READER_ORPHAN || cls === DETACHED_IN_LINE || (cls === SUPERSEDED && w.detached)) {
      const loud = quietDoubt(w.path, raw, git, files, now, cls === READER_ORPHAN ? READER_AGE : undefined);
      if (loud) { p.kept.push({ path: w.path, why: loud }); continue; }
    }
    const walk = o.cleanupClasses && ['landed', 'seat-ended', READER_ORPHAN, SUPERSEDED].includes(cls) ? walkLanded(w.path, files, git) : null;
    const walked = walk ? walk.doubt : walkDoubt(w.path, files);
    if (walked) { p.kept.push({ path: w.path, why: walked }); continue; }
    // Only a landed tree is named by what is nested in it; the class of any other tree carries rules of its own.
    if (walk?.nested.length && cls === 'landed') cls = RUNTIME_GIT;
    const reads = w.branch ? [] : readsOf(w.head);
    if (reads.length) pin([{ tip: w.head }]);
    // A seat the watchdog will settle (no terminal record, wrapper and child gone, past its window) is a silent death here.
    const silent = s => wt.silentDeath(s, now, o.alive) !== null;
    const ended = seats.seats.filter(s => s.worktree && wt.samePath(s.worktree, w.path)).map(s => seatFacts(s, silent, cfg, o, p, files, now));
    p.trees.push({ path: path.resolve(w.path), branch: w.branch || null, head: w.head, cls, inLine: line.inLine(w.head), set, seats: ended,
      rows: parsed.rows.filter(r => named.has(r.cells[0]) || named.has(r.cells[1])).map(r => r.cells.slice()),
      // A head a landing cites or the line holds can become the tip of no branch in work; any other head is checked again at the removal.
      headSettled: line.isLandedTip(w.head) || line.inLine(w.head),
      packageNames, registrySeen: parsed.rows.some(r => packageNames.includes(r.cells[0]) || packageNames.includes(r.cells[1])),
      ...(walk?.nested.length && { nested: walk.nested }), ...(reads.length && { reads }), replaced: replacement, shardReceipts });
  }
  const left = listed.filter(w => !p.trees.some(t => wt.samePath(t.path, w.path)));
  const stays = new Set(left.filter(w => w.branch).map(w => w.branch));
  for (const [name, tip] of tips) {
    if (stays.has(name) || registry.open.has(name) || name === lineName || name === current || cfg.cleanup.protectedBranches.includes(name)) continue;
    if (trains.has(name) || mustLand(name) || answered.has(name) || watched(name, left)) continue;
    const tree = p.trees.find(t => t.branch === name);
    let cls = null;
    // A package branch goes only as landed: with its landed tree at the same tip, or by a landing commit that cites its tip.
    const proof = superseded.get(name);
    const branchPath = tree?.path || path.join(main, name);
    if (proof && farm.ok && !farm.names(tip, branchPath) && !live.holder([branchPath])) cls = SUPERSEDED;
    else if (tree && ['landed', RUNTIME_GIT].includes(tree.cls) ? tree.head === tip : line.isLandedTip(tip)) cls = 'landed';
    else if (extended && !tree) {
      const checkpoint = wt.SEAT_CHECKPOINT.exec(name);
      if (checkpoint) { if (!live.live.some(s => s.name === checkpoint[1])) cls = 'seat-checkpoint'; }
      else if (wt.TRAIN_HEAD.test(name)) cls = 'train-head';
    }
    const reads = cls ? readsOf(tip) : [];
    if (!reads) p.kept.push({ path: name, why: READS_UNKNOWN });
    else if (cls) p.branches.push({ name, tip, cls, inLine: line.inLine(tip), registrySeen: parsed.rows.some(r => r.cells[1] === name),
      ...(cls === SUPERSEDED && { proof }), ...(reads.length && { reads }) });
  }
  p.pins = [...pins].map(([ref, tip]) => ({ ref, tip })).sort((a, b) => (a.ref < b.ref ? -1 : 1));
  // Persist only action bindings, not time-dependent eligibility or seat/temp facts.
  // The receipt lets a later process intersect this printed set with its fresh plan.
  const binding = planBinding(p, o);
  p.hash = sha256(stable(binding));
  try { if (o.persist !== false) saveBinding(binding, p.hash, o); }
  catch (e) { p.refusals.push(`PLAN-STORE: ${String(e.message).slice(0, 160)}`); }
  return p;
}

const treeBinding = t => ({ path: t.path, branch: t.branch, head: t.head, cls: t.cls, copies: t.set.copies, patch: t.set.patchSha, rows: t.rows, shardReceipts: t.shardReceipts,
  nested: t.nested, replaced: t.replaced });
const branchBinding = b => ({ name: b.name, tip: b.tip, cls: b.cls, proof: b.proof });
const closureBinding = c => ({ stream: c.stream, branch: c.branch, from: c.from, to: c.to, cells: c.cells, proof: c.proof });
// The archive reference of a branch that goes, or of a superseded tree, follows from its class and its tip; every other one is a row of pins.
function planBinding(p, o) {
  return { schema: SCHEMA, main: path.resolve(o.cfg.main), runtime: path.resolve(o.cfg.runtimeDir), line: p.lineRef, extended: p.extended,
    trees: p.trees.map(treeBinding), branches: p.branches.map(branchBinding), closures: p.closures.map(closureBinding), pins: p.pins };
}
function bindingPath(hash, o) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('invalid plan hash');
  const safe = require('../../lib/path-safe.cjs');
  const root = path.resolve(o.cfg.runtimeDir);
  const dir = path.join(root, 'landed-retire-plans');
  let made = safe.mkdirGuarded(root, dir);
  // A peer may create the first plans directory after mkdirGuarded's initial
  // check, or immediately before its mkdir. Retry only that race, with all
  // path and directory guards reapplied; links, files and unknown errors refuse.
  if (!made.ok && ((made.reason === 'directory-swapped' && made.detail === 'target changed before mkdir') ||
      (made.reason === 'directory-pin-failed' && made.detail === 'EEXIST'))) {
    const appeared = safe.realInside(root, dir, { refuseHardlinks: true });
    if (appeared.ok && appeared.exists && appeared.type === 'dir') made = safe.mkdirGuarded(root, dir);
  }
  if (!made.ok) throw new Error(`plan directory refused: ${made.reason}`);
  const checked = safe.realInside(root, path.join(root, 'landed-retire-plans', `${hash}.json`), { refuseHardlinks: true });
  if (!checked.ok) throw new Error(`plan path refused: ${checked.reason}`);
  return checked.real;
}
function saveBinding(binding, hash, o) {
  const file = bindingPath(hash, o);
  const bytes = stable(binding);
  try { fs.writeFileSync(file, bytes, { flag: 'wx' }); }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (fs.readFileSync(file, 'utf8') !== bytes) throw new Error('saved binding differs; stop peer planners, quarantine the damaged runtime binding, then print a new plan');
  }
}
function intersectPlan(p, hash, o, say) {
  const printed = JSON.parse(fs.readFileSync(bindingPath(hash, o), 'utf8'));
  if (sha256(stable(printed)) !== hash) throw new Error('saved plan digest changed');
  // The context first: a plan of another schema is refused and never read in the new way.
  const current = planBinding(p, o);
  for (const key of ['schema', 'main', 'runtime', 'line', 'extended']) {
    if (stable(printed[key]) !== stable(current[key])) throw new Error(`plan context changed: ${key}`);
  }
  if (!o.cleanupClasses && ([...printed.trees, ...printed.branches].some(item => NEW_CLASSES.includes(item.cls) || item.nested) ||
      printed.closures.some(row => row.proof))) {
    throw new Error('new cleanup classes are not authorized');
  }
  const proven = [...printed.trees.flatMap(t => t.replaced || []), ...[...printed.branches, ...printed.closures].filter(x => x.proof).map(x => ({ branch: x.branch || x.name, ...x.proof }))];
  if (!o.closingRows && proven.some(needsClosing)) throw new Error('source and train rows are not authorized');
  const listed = wt.listWorktrees(o.runner.git, path.resolve(o.cfg.main));
  const parsed = parseRegistry(fs.readFileSync(path.join(o.cfg.runtimeDir, 'CANDIDATES.md'), 'utf8'));
  const tips = branchTips(o.runner.git, path.resolve(o.cfg.main));
  if (!tips || !listed.length) throw new Error('current bindings unreadable');
  // Even a tree now kept by a guard must refuse if its printed identity changed.
  for (const t of printed.trees) {
    const w = listed.find(w => wt.samePath(w.path, t.path));
    if (!w || w.head !== t.head || (w.branch || null) !== t.branch) throw new Error('printed tree head or branch changed');
    const set = narrowSet(o.runner.raw, t.path, o.cfg, o.fs || fs);
    if (set.doubt || stable([set.copies, set.patchSha]) !== stable([t.copies, t.patch])) throw new Error('printed narrow set changed');
    const old = p.trees.find(w => wt.samePath(w.path, t.path));
    // Bind all rows named at print time and detect new rows by the current seat/package names.
    const seats = wt.seatRecords(o.cfg.runtimeDir, o.fs || fs);
    const names = rowNames(old || { ...t, packageNames: t.rows.flatMap(r => [r[0], r[1]]) }, seats, [t.path]);
    const rows = parsed.rows.filter(r => names.has(r.cells[0]) || names.has(r.cells[1])).map(r => r.cells);
    if (stable(rows) !== stable(t.rows) || (old && stable(treeBinding(old)) !== stable(t))) throw new Error('printed tree binding changed');
  }
  for (const b of printed.branches) if (tips.get(b.name) !== b.tip) throw new Error('printed branch tip changed');
  const rowsLeft = parsed.rows.slice();
  for (const c of printed.closures) {
    const at = rowsLeft.findIndex(r => stable(r.cells) === stable(c.cells));
    if (at < 0) throw new Error('printed registry row changed');
    rowsLeft.splice(at, 1);
  }
  for (const [key, identity] of [['trees', 'path'], ['branches', 'name'], ['closures', 'stream'], ['pins', 'ref']]) {
    const selected = [];
    const available = printed[key].slice();
    for (const item of p[key]) {
      const at = available.findIndex(x => key === 'closures' ? stable(x.cells) === stable(item.cells) : key === 'pins' ? stable(x) === stable(item) : x[identity] === item[identity]);
      const bound = available[at];
      if (bound) {
        const binding = key === 'trees' ? treeBinding(item) : key === 'branches' ? branchBinding(item) : key === 'closures' ? closureBinding(item) : item;
        if (stable(bound) !== stable(binding)) throw new Error(`printed ${key} binding changed`);
        selected.push(item);
        available.splice(at, 1);
      } else {
        say(`LANDED-RETIRE DEFER ${key} ${item[identity]}: newly eligible; next plan`);
        p.kept.push({ path: item[identity], why: `newly eligible ${key}; next plan` });
      }
    }
    p[key] = selected;
  }
  p.hash = hash;
}

function printPlan(p, say) {
  for (const s of p.silent || []) say(`LANDED-RETIRE SEAT-DEAD ${s.name}${s.worktree ? ` ${s.worktree}` : ''}: ${s.why}; not live, the apply settles it first`);
  for (const k of p.kept) say(`LANDED-RETIRE KEEP ${k.path}: ${k.why}`);
  const holds = reads => (reads ? `, its archive ref holds ${reads[0].commit.slice(0, 8)} for ${reads[0].file}${reads.length > 1 ? ` and ${reads.length - 1} more` : ''}` : '');
  for (const c of p.closures) say(`LANDED-RETIRE REGISTRY close ${c.stream} ${c.branch} ${c.from} -> ${c.to}${originNote(c.proof && [c.proof])}`);
  for (const x of p.pins) say(`LANDED-RETIRE ARCHIVE-REF ${x.ref} ${x.tip.slice(0, 8)}`);
  for (const t of p.trees) say(`LANDED-RETIRE REMOVE-TREE ${t.path} ${t.branch || '(detached)'} head ${t.head.slice(0, 8)} archive ${t.set.copies.length} files${t.set.patch ? ' and a patch' : ''}${t.inLine ? '' : ', head into the bundle'}${t.cls === 'landed' ? '' : `, class ${t.cls}`}${originNote(t.replaced)}${holds(t.reads)}`);
  for (const t of p.trees) for (const s of t.seats || []) {
    say(`LANDED-RETIRE RECORDS ${s.name} of ${t.path}: ${s.state}`);
    if (s.temp && s.temp.dir) say(s.temp.why ? `LANDED-RETIRE KEEP-TEMP ${s.temp.dir}: ${s.temp.why} (eligibility is checked again at apply)` : `LANDED-RETIRE REMOVE-TEMP ${s.temp.dir} of ${s.name}`);
  }
  for (const b of p.branches) say(`LANDED-RETIRE DELETE-BRANCH ${b.name} ${b.tip.slice(0, 8)}${b.cls === 'landed' ? '' : ` class ${b.cls}`}${originNote(b.proof && [b.proof])}${holds(b.reads)}`);
  say(`LANDED-RETIRE PLAN trees ${p.trees.length}, kept ${p.kept.length}, branches ${p.branches.length}, registry rows ${p.closures.length}, scope ${p.extended ? 'extended' : 'landed packages'}, hash ${p.hash}`);
}

// Close the rows under the registry lock; the table is read again inside it and parsed before the replacement. With expected (the
// rows of the plan the apply is bound to) the rows found inside the lock must be exactly those, every cell of them, or nothing is
// written (reading cm12d F2: a note, an owner or a day edited after the plan is a changed row).
function closeRegistry(cfg, git, main, line, now = Date.now(), scope = {}, expected = null) {
  const file = path.join(cfg.runtimeDir, 'CANDIDATES.md');
  const transaction = require('../../../../docs/ops/ops-guard.cjs').withRegistryTransaction;
  return transaction(file, () => withRegistryLock(file, () => {
    const parsed = parseRegistry(fs.readFileSync(file, 'utf8'));
    const tips = branchTips(git, main);
    if (!tips) throw new Error('the local branches could not be read');
    let rows = closures(parsed, tips, line, scope);
    const key = list => list.map(c => JSON.stringify([c.to, c.cells])).sort().join('\n');
    if (expected) {
      const remaining = expected.slice();
      rows = rows.filter(r => {
        const at = remaining.findIndex(c => c.to === r.to && stable(c.cells) === stable(r.cells) && stable(c.proof) === stable(r.proof));
        if (at < 0) return false;
        remaining.splice(at, 1); return true;
      });
      if (key(rows) !== key(expected)) throw new Error('the registry rows to close changed since the plan');
    }
    if (!rows.length) return rows;
    const next = closedText(parsed, rows, new Date(now).toISOString().slice(0, 10));
    parseRegistry(next);
    const written = require('../../lib/path-safe.cjs').writeAtomicGuarded(file, Buffer.from(next, 'utf8'), { root: path.dirname(file) });
    if (!written.ok) throw new Error(`the registry was not written (${written.reason || 'refused'})`);
    return rows;
  }));
}

// One verified bundle of every head that is not in the line, through temporary refs that are removed afterwards.
function bundleHeads(heads, p, o) {
  const { strict, git } = o.runner;
  const main = path.resolve(o.cfg.main);
  const file = path.join(p.archiveDir, `landed-${process.pid}-${(o.now ? o.now() : Date.now()).toString(36)}.bundle`);
  const refs = heads.map((h, i) => ({ ref: `refs/landed-retire/${process.pid}-${i}`, head: h }));
  try {
    for (const r of refs) strict(['update-ref', r.ref, r.head], main);
    // What the line and the trains do not hold, never the whole history: their heads are the basis of the bundle.
    strict(['bundle', 'create', file, ...refs.map(r => r.ref), `^${p.lineRef}`, ...(p.basis || []).map(b => `^${b}`)], main);
    strict(['bundle', 'verify', file], main);
    const listedHeads = strict(['bundle', 'list-heads', file], main).split('\n');
    for (const h of heads) if (!listedHeads.some(l => l.startsWith(`${h} `))) throw new Error(`the bundle does not hold ${h}`);
  } finally { for (const r of refs) git(['update-ref', '-d', r.ref], main); }
  return file;
}

// Copy the narrow set of every tree, byte for byte, then bundle; any failure stops before the first removal.
function archive(p, o) {
  const files = o.fs || fs;
  const manifest = [];
  files.mkdirSync(p.archiveDir, { recursive: true });
  for (const t of p.trees) {
    const slot = slotOf(p, t);
    for (const c of t.set.copies) {
      const to = path.join(slot, c.rel);
      files.mkdirSync(path.dirname(to), { recursive: true });
      if (!files.existsSync(to)) files.copyFileSync(path.join(t.path, c.rel), to, fs.constants.COPYFILE_EXCL);
      if (sha256(files.readFileSync(to)) !== c.sha) throw new Error(`${to} differs from ${c.rel} of ${t.path}`);
      manifest.push(['file', t.path, c.rel, c.size, c.sha, t.head]);
    }
    if (t.set.patch) {
      const to = path.join(slot, 'tracked-changes.patch');
      files.mkdirSync(slot, { recursive: true });
      if (!files.existsSync(to)) files.writeFileSync(to, t.set.patch, { flag: 'wx' });
      if (sha256(files.readFileSync(to)) !== t.set.patchSha) throw new Error(`${to} differs from the planned patch`);
      manifest.push(['patch', t.path, 'tracked-changes.patch', Buffer.byteLength(t.set.patch), t.set.patchSha, t.head]);
    }
  }
  const heads = [...new Set([...p.trees.filter(t => !t.inLine).map(t => t.head), ...p.branches.filter(b => !b.inLine).map(b => b.tip)])];
  const bundle = heads.length ? bundleHeads(heads, p, o) : null;
  for (const h of heads) manifest.push(['bundle-head', '-', path.basename(bundle), 0, h, h]);
  const superseded = new Set([...p.branches.filter(b => b.cls === SUPERSEDED).map(b => b.tip),
    ...p.trees.filter(t => t.cls === SUPERSEDED).map(t => t.head)]);
  const main = path.resolve(o.cfg.main);
  for (const tip of superseded) {
    const ref = `refs/archive/superseded/${tip}`;
    const previous = o.runner.git(['rev-parse', '--verify', '--quiet', ref], main);
    if (previous !== tip) o.runner.strict(['update-ref', ref, tip, '0'.repeat(tip.length)], main);
    manifest.push(['superseded-ref', '-', ref, 0, tip, tip]);
  }
  if (manifest.length) files.appendFileSync(path.join(p.archiveDir, 'MANIFEST.tsv'), `${manifest.map(r => r.join('\t')).join('\n')}\n`);
  return { bundle, heads: new Set(heads), files: manifest.filter(r => r[0] === 'file' || r[0] === 'patch').length };
}

// The rows of the registry that name the package (its names, its branch, the tree folder, the streams of its seats) must still prove
// it landed: landed, superseded, or a closure of this plan. A retired or void row beside a live tree contradicts the landing (cm8d F2):
// the tree stays, at the plan (before any archive) and again at the removal. The one retired row that contradicts nothing is the row a
// source closes: the branch that an operator row names as a source (replaced), at this head. The reason that keeps the tree, or null.
function rowDoubt(rows, names, closed, replaced = [], head = null) {
  for (const r of rows.filter(x => names.has(x.cells[0]) || names.has(x.cells[1]))) {
    if (r.cells[4] === 'landed' || r.cells[4] === 'superseded') continue;
    if (r.cells[4] === 'retired' && r.cells[2] === head && replaced.some(row => row.source !== undefined && row.name === r.cells[1])) continue;
    if (closed.some(c => JSON.stringify(c.cells) === JSON.stringify(r.cells))) continue;
    return 'package in work or registry state no longer proves it landed';
  }
  return null;
}
const rowNames = (t, seats, dirs) => new Set([...(t.packageNames || []), t.branch, path.basename(t.path),
  ...(t.replaced || []).map(row => row.name),
  ...seats.seats.filter(s => s.worktree && dirs.some(d => wt.samePath(s.worktree, d))).map(s => s.stream)].filter(Boolean));
// The streams a seat of these branches works for: the ones their registry rows name, and the branch with or without its prefix.
const streamsOf = (rows, branches) => new Set([...branches.flatMap(b => [b, b.replace(/^ops-/, '')]), ...rows.filter(r => branches.includes(r.cells[1])).map(r => r.cells[0])]);
// Whether a registry row of any status names one of these names, as its stream or its branch, with or without the prefix of a package branch.
function rowNaming(rows, names) {
  const all = new Set(names.flatMap(n => [n, `ops-${n}`]).map(n => n.toLowerCase()));
  return rows.some(r => all.has(r.cells[0].toLowerCase()) || all.has(r.cells[1].toLowerCase()));
}

// Re-read the typed registry and seats at each destructive boundary. Only an unchanged row that the plan proved
// landed can use its planned closure; a newly registered/reopened row is in work even when its tip was landed before.
function currentDoubt(t, p, o, dirs = [t.path]) {
  const files = o.fs || fs;
  let parsed;
  try { parsed = parseRegistry(files.readFileSync(path.join(o.cfg.runtimeDir, 'CANDIDATES.md'), 'utf8')); }
  catch { return 'the candidate registry is unreadable or invalid; what is in work is unknown'; }
  const live = liveView(o, o.now ? o.now() : Date.now());
  const seats = live.seats;
  if (!seats.readable || live.holder(dirs)) return 'a live seat or unreadable seat records';
  // Before any class goes its own way; only a branch that has no tree carries no class.
  const holder = t.cls ? holdsNow(t, o, dirs) : null;
  if (holder) return holder;
  if (t.cls === 'shard') {
    const proof = shardProof(o, t.head, true);
    return proof.why || (JSON.stringify(proof.receipts) !== JSON.stringify(t.shardReceipts) ? 'written shard receipts changed' : null);
  }
  // A tree of the extended scope is no package tree: its package may be in work. Its head must still be the tip of no branch
  // that is not landed (a branch made or moved since the plan).
  const newClass = NEW_CLASSES.includes(t.cls);
  if (newClass) {
    const { git } = o.runner;
    const main = path.resolve(o.cfg.main);
    if (t.cls === READER_ORPHAN) {
      const reason = orphanDoubt(git, main, t.head);
      const facts = reason && wt.lineFacts(git, main, p.lineRef, p.trainRefs);
      if (reason && !facts) return 'the history of the line or of a local train could not be read';
      if (reason && !facts.landedTip(t.head)) return reason;
    }
    const refs = [p.lineRef, ...p.trainRefs];
    const held = commit => refs.some(ref => git(['merge-base', '--is-ancestor', commit, ref], main) !== null);
    if (t.cls === DETACHED_IN_LINE) {
      if (!held(t.head)) return 'the line holds its head no more';
      if (dirs.some(dir => live.named.live.has(wt.norm(dir)) || live.named.ended.has(wt.norm(dir)))) return 'a seat or launch record names the tree';
      if (rowNaming(parsed.rows, t.packageNames)) return 'a registry row names the tree';
    }
    if (t.cls === SUPERSEDED) {
      const streams = streamsOf(parsed.rows, t.replaced.map(row => row.name));
      if (live.live.some(seat => streams.has(seat.stream))) return 'a seat of the superseded package is live';
      if (git(['rev-parse', '--verify', `refs/archive/superseded/${t.head}`], main) !== t.head) return 'its archive ref is absent or changed';
      // The one change that is none: this cycle removed the branch at the planned head (o.removedHere), and it is still absent.
      const removedHere = name => o.removedHere?.get(name) === t.head && branchTips(git, main)?.has(name) === false;
      if (t.replaced.some(row => git(['rev-parse', '--verify', `refs/heads/${row.name}`], main) !== t.head && !removedHere(row.name))) return 'its superseded branch changed';
      // A source has no replacement to ask for: its row names the package that takes the work.
      if (t.replaced.some(row => row.source === undefined && !held(row.by))) return 'its replacement landing is no longer reachable';
      if (!t.branch) {
        const tips = branchTips(git, main);
        if (!tips || [...tips].some(([name, head]) => head === t.head && !t.replaced.some(row => row.name === name))) return 'its tip is held by another branch';
      }
    }
  }
  if (t.cls && t.cls !== 'landed' && !newClass) {
    if (t.cls === 'scratch' || t.headSettled) return null;
    const tips = branchTips(o.runner.git, path.resolve(o.cfg.main));
    if (!tips) return 'the local branches could not be read';
    const at = [...tips].find(([name, tip]) => tip === t.head && !wt.SEAT_CHECKPOINT.test(name) && !wt.TRAIN_HEAD.test(name));
    return at ? `its head became the tip of branch ${at[0]}` : null;
  }
  const names = rowNames(t, seats, dirs);
  const rowWhy = rowDoubt(parsed.rows, names, p.closures, t.replaced, t.head);
  if (rowWhy) return rowWhy;
  if (!parsed.rows.some(r => names.has(r.cells[0]) || names.has(r.cells[1])) && t.registrySeen) return 'the package disappeared from the candidate registry';
  return null;
}

// Remove one tree: check registry/seats, set it aside, read it again, check registry/seats again, then remove it.
function removeTree(t, p, o) {
  if (t.cls !== 'shard') return removeCheckedTree(t, p, o);
  try {
    return farmAggregator().withRetirementLocks(farmRoot(o), t.head, () => removeCheckedTree(t, p, o));
  } catch (e) {
    return { kept: `farm shard retirement unavailable (${e.code || String(e.message).slice(0, 120)})` };
  }
}

function removeCheckedTree(t, p, o) {
  const files = o.fs || fs;
  const { strict, raw, run, git } = o.runner;
  const main = path.resolve(o.cfg.main);
  let aside = null;
  for (let i = 0; i < 100 && !aside; i++) { const q = `${t.path}.landed-retire-${process.pid}-${i}`; if (!files.existsSync(q)) aside = q; }
  if (!aside) return { kept: 'no free set-aside name' };
  if (t.reads && !planned(p, pinOf({ tip: t.head }))) return { kept: 'the printed plan does not hold its archive reference; next plan' };
  const beforeMove = currentDoubt(t, p, o);
  if (beforeMove) return { kept: beforeMove };
  if (t.cls === READER_ORPHAN) {
    const recent = quietDoubt(t.path, raw, git, files, o.now ? o.now() : Date.now(), READER_AGE);
    if (recent) return { kept: recent };
  }
  if (t.cls === 'shard' || t.cls === DETACHED_IN_LINE) {
    const loud = quietDoubt(t.path, raw, git, files, o.now ? o.now() : Date.now());
    if (loud) return { kept: loud };
  }
  try { strict(['worktree', 'move', t.path, aside], main); } catch (e) { return { kept: `it could not be set aside (something may hold it open): ${e.message}` }; }
  const putBack = why => {
    try { strict(['worktree', 'move', aside, t.path], main); return { kept: why }; } catch { return { stuck: aside, kept: why }; }
  };
  const now1 = wt.listWorktrees(git, main).find(w => wt.samePath(w.path, aside));
  if (!now1 || now1.head !== t.head || (now1.branch || null) !== t.branch) return putBack('moved while it was set aside');
  const again = narrowSet(raw, aside, o.cfg, files, null, t.cls === READER_ORPHAN || t.cls === SUPERSEDED);
  if (again.doubt) return putBack(again.doubt);
  if (!sameSet(again, t.set)) return putBack('the files of the narrow set changed after the archive');
  const nested = t.nested ? walkLanded(aside, files, git) : null;
  const walkedAside = nested ? nested.doubt : walkDoubt(aside, files);
  if (walkedAside) return putBack(walkedAside);
  if (nested && stable(nested.nested) !== stable(t.nested)) return putBack('nested runtime repositories changed after the archive');
  const beforeRemove = currentDoubt(t, p, o, [t.path, aside]);
  if (beforeRemove) return putBack(beforeRemove);
  // The bundle is a file and no ref: a test that reads a commit of this detached head needs it reachable in the repository.
  if (t.reads) {
    wt.pinLandedTip(git, main, t.head);
    const lost = lostRead(git, main, t.head, t.reads);
    if (lost) return putBack(lost);
  }
  const r = run(['worktree', 'remove', '--force', aside], main);
  if (!r || r.error || r.status !== 0 || files.existsSync(aside)) {
    const beforeFallback = currentDoubt(t, p, o, [t.path, aside]);
    if (beforeFallback) return putBack(beforeFallback);
    try { files.rmSync(aside, { recursive: true, force: true, maxRetries: 3 }); } catch { /* reported below */ }
    if (files.existsSync(aside)) return { stuck: aside, kept: 'the removal is incomplete; the archive holds the narrow set' };
    // Only the record of this tree: a prune would also drop the record of every other tree whose folder is away.
    git(['worktree', 'remove', '--force', aside], main);
  }
  return { removed: true };
}

function apply(p, o) {
  const files = o.fs || fs;
  const cfg = o.cfg;
  const main = path.resolve(cfg.main);
  const { git } = o.runner;
  const say = o.say || (() => {});
  let saved;
  try { saved = archive(p, o); } catch (e) { say(`LANDED-RETIRE ARCHIVE FAILED ${String(e.message).slice(0, 200)}; nothing was removed`); return { code: 5, removed: [], kept: [] }; }
  say(`LANDED-RETIRE ARCHIVED ${saved.files} files${saved.bundle ? `, bundle ${saved.bundle} with ${saved.heads.size} heads` : ''} into ${p.archiveDir}`);
  // The intent is on the disk before the first removal: what will be removed and where its archive is; the outcome follows it.
  const logFile = path.join(p.archiveDir, 'landed-retire-log.jsonl');
  // A source is told apart from a replaced branch: the log says of which package.
  const isSource = row => row.source !== undefined;
  const sources = rows => rows.filter(isSource).map(({ source, ...row }) => ({ ...row, origin: origin({ source }) }));
  const intent = { kind: 'intent', at: new Date(o.now ? o.now() : Date.now()).toISOString(), line: p.lineRef, archiveDir: p.archiveDir, bundle: saved.bundle,
    trees: p.trees.map(t => ({ path: t.path, branch: t.branch, head: t.head, archive: slotOf(p, t), nested: t.nested,
      ...(t.replaced?.some(isSource) && { sources: sources(t.replaced) }), ...(t.replaced?.some(row => !isSource(row)) && { replaced: t.replaced.filter(row => !isSource(row)) }) })),
    branches: p.branches.map(b => b.name), superseded: p.branches.filter(b => b.cls === SUPERSEDED && !isSource(b.proof)).map(branchBinding),
    sources: sources(p.branches.filter(b => b.proof).map(b => ({ name: b.name, tip: b.tip, ...b.proof }))) };
  try { appendFlushed(files, logFile, `${JSON.stringify(intent)}\n`); }
  catch (e) { say(`LANDED-RETIRE INTENT FAILED ${e.code || String(e.message).slice(0, 160)}; nothing was removed`); return { code: 5, removed: [], kept: [] }; }
  const removed = [];
  const kept = [];
  let stuck = 0;
  for (const t of p.trees) {
    const r = removeTree(t, p, o);
    if (r.removed) { removed.push(t); say(`LANDED-RETIRE REMOVED ${t.path}`); continue; }
    if (r.stuck) stuck++;
    kept.push({ path: t.path, why: r.kept });
    say(`LANDED-RETIRE ${r.stuck ? `STUCK ${r.stuck}` : 'KEPT'} ${t.path}: ${r.kept}`);
  }
  const deleted = [];
  // The superseded branches this cycle removed, each at the head git compared it with; the checks that follow read them.
  const removedHere = new Map();
  const failed = [...(o.failed || [])];
  for (const b of p.branches) {
    const keepBranch = why => {
      if (b.cls === SUPERSEDED) kept.push({ path: b.name, why });
      say(`LANDED-RETIRE KEPT branch ${b.name}: ${why}`);
    };
    const trees = wt.listWorktrees(git, main);
    const tree = p.trees.find(t => t.branch === b.name);
    const related = tree && (!tree.cls || ['landed', RUNTIME_GIT, SUPERSEDED].includes(tree.cls)) ? tree
      : { path: path.join(main, b.name), branch: b.name, head: b.tip, packageNames: [b.name], registrySeen: b.registrySeen,
        ...(b.cls === SUPERSEDED && { cls: SUPERSEDED, replaced: [{ name: b.name, ...b.proof }] }) };
    const checkpoint = b.cls === 'seat-checkpoint' ? wt.SEAT_CHECKPOINT.exec(b.name) : null;
    const why = git(['rev-parse', '--verify', `refs/heads/${b.name}`], main) !== b.tip ? 'moved since the plan'
      : !(b.inLine || saved.heads.has(b.tip)) ? 'its tip is neither in the line nor in the bundle'
        : !trees.length || trees.some(w => w.branch === b.name) ? 'a tree has it checked out'
          : b.cls === SUPERSEDED && p.trees.some(t => t.replaced?.some(row => row.name === b.name) && !removed.includes(t)) ? 'a planned superseded tree was kept'
          : watched(b.name, p.trees.filter(t => !removed.includes(t))) ? 'the planned tree of its name was kept'
          : checkpoint && liveView(o, o.now ? o.now() : Date.now()).live.some(s => s.name === checkpoint[1]) ? 'its seat is live'
            : currentDoubt(related, p, o);
    if (why) { keepBranch(why); continue; }
    if (b.cls === SUPERSEDED) {
      const ref = `refs/heads/${b.name}`;
      const lost = lostRead(git, main, b.tip, b.reads, ref);
      if (lost) { keepBranch(lost); continue; }
      // Ask Git for the worktree association again after the slow guards, then
      // delete only the exact tip that made it into the archive.
      if (git(['for-each-ref', '--format=%(worktreepath)', ref], main) !== '') keepBranch('git reports a worktree or could not read its state');
      else if (git(['update-ref', '-d', ref, b.tip], main) === null) keepBranch('its tip moved or git refused deletion');
      else { deleted.push(b.name); removedHere.set(b.name, b.tip); say(`LANDED-RETIRE DELETED branch ${b.name}`); }
      continue;
    }
    if (!wt.pinLandedTip(git, main, b.tip)) { failed.push(`branch ${b.name}`); say(`LANDED-RETIRE KEPT branch ${b.name}: LANDED-TIP-PIN-FAILED`); continue; }
    if (git(['rev-parse', '--verify', `refs/heads/${b.name}`], main) !== b.tip) { say(`LANDED-RETIRE KEPT branch ${b.name}: moved while pinning`); continue; }
    const lost = lostRead(git, main, b.tip, b.reads, `refs/heads/${b.name}`);
    if (lost) { failed.push(`branch ${b.name}`); keepBranch(lost); continue; }
    if (git(['branch', '-D', b.name], main) !== null) { deleted.push(b.name); say(`LANDED-RETIRE DELETED branch ${b.name}`); }
  }
  const moved = [];
  const temps = [];
  const rows = [];
  const logFailed = [];
  const now = o.now ? o.now() : Date.now();
  try {
    const seatsNow = wt.seatRecords(cfg.runtimeDir, files);
    const recordDir = path.join(p.archiveDir, 'records');
    for (const t of removed) {
      for (const s of t.seats) {
        const now1 = seatsNow.seats.find(x => x.name === s.name);
        if (seatsNow.readable && now1 && now1.live && s.terminalAt === null) { say(`LANDED-RETIRE KEPT records of ${s.name}: no terminal record of its attempt (the settle did not record its silent death)`); continue; }
        if (!seatsNow.readable || !now1 || now1.live || now1.terminalAt !== s.terminalAt) { say(`LANDED-RETIRE KEPT records of ${s.name}: the seat changed since the plan`); continue; }
        files.mkdirSync(recordDir, { recursive: true });
        for (const f of [`${s.name}.running.json`, `${s.name}.terminal.json`]) {
          const from = path.join(cfg.runtimeDir, f);
          const to = path.join(recordDir, f);
          const planned = f.endsWith('.running.json') ? s.running : s.terminal;
          if (!files.existsSync(from)) continue;
          if (typeof planned !== 'string' || planned === 'unreadable') { failed.push(`record ${f}`); say(`LANDED-RETIRE KEPT record ${f}: the plan did not read it`); continue; }
          if (files.existsSync(to)) { say(`LANDED-RETIRE KEPT record ${f}: the archive holds one of this name`); continue; }
          const recordDoubt = currentDoubt(t, p, { ...o, removedHere });
          if (recordDoubt) { failed.push(`record ${f}`); say(`LANDED-RETIRE KEPT record ${f}: ${recordDoubt}`); continue; }
          try { const b = moveRecord(files, from, to, planned); rows.push(['record', '-', f, b.length, sha256(b), t.head]); moved.push(f); }
          catch (e) { failed.push(`record ${f}`); say(`LANDED-RETIRE KEPT record ${f}: ${e.code || String(e.message).slice(0, 160)}`); }
        }
        const temp = tempRoot(now1, cfg, o, p, files, now);
        if (!temp.dir) continue;
        if (temp.why) { say(`LANDED-RETIRE KEPT temp root ${temp.dir}: ${temp.why}`); continue; }
        // The printed tree action uses fresh seat/temp facts: a deadline may pass since print time.
        // Only the temp root and marker selected by this apply's fresh plan may go.
        const bound = s.temp || {};
        if (bound.dir !== temp.dir || bound.why !== null) { say(`LANDED-RETIRE KEPT temp root ${temp.dir}: the printed plan keeps it${bound.why ? ` (${bound.why})` : ''}`); continue; }
        if (stable(bound.marker || null) !== stable(temp.marker || null)) { failed.push(`temp root ${temp.dir}`); say(`LANDED-RETIRE KEPT temp root ${temp.dir}: its launch marker changed since the plan`); continue; }
        // Git always lists the main worktree: an empty list is a refused read, and what stands inside the folder is then unknown.
        const standing = wt.listWorktrees(git, main);
        if (!standing.length) { failed.push(`temp root ${temp.dir}`); say(`LANDED-RETIRE KEPT temp root ${temp.dir}: the worktree list could not be read`); continue; }
        if (standing.some(w => wt.within(w.path, temp.dir))) { say(`LANDED-RETIRE KEPT temp root ${temp.dir}: a registered worktree is inside`); continue; }
        const tempDoubt = currentDoubt(t, p, { ...o, removedHere }, [t.path, temp.dir]);
        if (tempDoubt) { failed.push(`temp root ${temp.dir}`); say(`LANDED-RETIRE KEPT temp root ${temp.dir}: ${tempDoubt}`); continue; }
        try { files.rmSync(temp.dir, { recursive: true, force: true, maxRetries: 3 }); temps.push(temp.dir); }
        catch (e) { failed.push(`temp root ${temp.dir}`); say(`LANDED-RETIRE KEPT temp root ${temp.dir}: ${e.code || e.message}`); }
      }
    }
  } catch (e) {
    failed.push(`records and temp roots: ${String(e.message).slice(0, 160)}`);
    say(`LANDED-RETIRE FAILED records and temp roots: ${String(e.message).slice(0, 160)}`);
  } finally {
    // The log is written whatever happened after the removals, the outcome first and each file on its own: what is gone is always on
    // record, and a write that fails is named and gives exit 5, never silence.
    const log = { kind: 'result', at: new Date(now).toISOString(), line: p.lineRef, settle: o.settled || null,
      planHash: p.hash || null, registryClosed: (o.closed || []).map(c => `${c.stream} ${c.branch}`),
      removed: removed.map(t => ({ path: t.path, branch: t.branch, head: t.head, class: t.cls || 'landed', files: t.set.copies.length, patch: Boolean(t.set.patch) })),
      kept: [...p.kept, ...kept], branches: deleted, records: moved, temps, failed, bundle: saved.bundle };
    try { appendFlushed(files, logFile, `${JSON.stringify(log)}\n`); }
    catch (e) { logFailed.push(path.basename(logFile)); say(`LANDED-RETIRE LOG FAILED ${path.basename(logFile)}: ${e.code || String(e.message).slice(0, 160)}`); }
    try { if (rows.length) files.appendFileSync(path.join(p.archiveDir, 'MANIFEST.tsv'), `${rows.map(r => r.join('\t')).join('\n')}\n`); }
    catch (e) { logFailed.push('MANIFEST.tsv'); say(`LANDED-RETIRE LOG FAILED MANIFEST.tsv: ${e.code || String(e.message).slice(0, 160)}`); }
  }
  say(`LANDED-RETIRE DONE removed ${removed.length} of ${p.trees.length} trees, kept ${p.kept.length + kept.length}; branches ${deleted.length}; records ${moved.length}; temp roots ${temps.length}; failed ${failed.length}; log ${logFile}${logFailed.length ? `; LOG INCOMPLETE ${logFailed.join(', ')}` : ''}`);
  return { code: logFailed.length ? 5 : stuck || kept.length || failed.length ? 4 : 0, removed: removed.map(t => t.path), kept, branches: deleted, records: moved, temps, failed, logFailed };
}

// Move one launch record into the archive. With expected (the sha256 the plan read) the record must hold those bytes before the
// move and after it; a record written in between is put back and named (RECORD_CHANGED). Across volumes (EXDEV) it is copied
// without overwriting, compared byte for byte with the source and only then the source is removed; any other failure leaves the
// record where it is. Returns the bytes moved.
function moveRecord(files, from, to, expected = null) {
  const changed = () => Object.assign(new Error(`${path.basename(from)} changed since the plan; the record stays`), { code: 'RECORD_CHANGED' });
  const differs = b => expected !== null && sha256(b) !== expected;
  if (differs(files.readFileSync(from))) throw changed();
  try { files.renameSync(from, to); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    files.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    const copy = files.readFileSync(to);
    if (!copy.equals(files.readFileSync(from))) throw Object.assign(new Error(`${to} differs from ${from}; the record stays`), { code: 'COPY_MISMATCH' });
    if (differs(copy)) { files.unlinkSync(to); throw changed(); }
    files.unlinkSync(from);
    return copy;
  }
  const moved = files.readFileSync(to);
  if (differs(moved)) { if (!files.existsSync(from)) files.renameSync(to, from); throw changed(); }
  return moved;
}

// The temp root of an ended seat, identified positively: <work root>/<seat name>, a plain directory (no link), not a reserved name of the
// work root, carrying the launch marker of this very seat (docs/ops/lib/launch-marker.cjs), past the marker's keep deadline and past the
// retention of an ended seat. { dir: null } when there is none; { dir, why } names what keeps it; { dir, why: null } may go.
function tempRoot(s, cfg, o, p, files, now) {
  const dir = tempOf(cfg, s.name);
  if (!dir) return { dir: null };
  let st;
  try { st = files.lstatSync(dir); } catch { return { dir: null }; }
  if (cfg.cleanup.reservedNames.includes(s.name)) return { dir, why: 'a reserved name of the work root' };
  if (!st.isDirectory() || st.isSymbolicLink()) return { dir, why: 'not a plain directory' };
  if (wt.within(o.cwd || process.cwd(), dir) || wt.within(wt.physical(p.archiveDir), wt.physical(dir))) return { dir, why: 'it holds the current directory or the archive' };
  const m = require('../../../../docs/ops/lib/launch-marker.cjs').markerState(dir, files);
  if (!m.present) return { dir, why: 'no launch marker: not known as the temp root of this seat' };
  if (!m.ok) return { dir, why: `the launch marker is refused (${m.problem.code})` };
  const marker = m.fields;
  if (m.fields.name !== s.name) return { dir, marker, why: `the launch marker names ${m.fields.name}` };
  if (m.fields.keepUntil && Date.parse(m.fields.keepUntil) > now) return { dir, marker, why: `the launch marker keeps it until ${m.fields.keepUntil}` };
  if (s.terminalAt === null || now - s.terminalAt <= cfg.cleanup.tempRetentionMs) return { dir, marker, why: `within the retention of an ended seat (${Math.round(cfg.cleanup.tempRetentionMs / 86400000 * 10) / 10} days)` };
  return { dir, marker, why: null };
}

// The reason the watchdog writes into the terminal record of a silent death (docs/ops/launch-wrapper.cjs watch).
const SILENT_REASON = 'process gone, no terminal marker (died silently)';
// The facts of one ended seat of a planned tree that the apply acts on (reading cm12d F1): the sha256 of its two records, how it
// ended (ended: its terminal record; silent: a silent death by the watchdog rule or by the watchdog's own record; quiet: over by
// the 8-hour rule alone) and the decision on its temp root with the launch marker read for it.
// These are fresh per-apply facts, excluded from the printed action hash; the act rechecks them.
function seatFacts(s, silent, cfg, o, p, files, now) {
  const read = f => { try { return files.readFileSync(path.join(cfg.runtimeDir, f)); } catch (e) { return e && e.code === 'ENOENT' ? null : undefined; } };
  const running = read(`${s.name}.running.json`);
  const terminal = read(`${s.name}.terminal.json`);
  let byWatchdog = false;
  try { const t = terminal ? JSON.parse(String(terminal)) : null; byWatchdog = Boolean(t && t.status === 'FAILED' && t.failureClass === 'INTERRUPTED' && t.reason === SILENT_REASON); } catch { /* not the watchdog's record */ }
  const state = (s.terminalAt === null ? silent(s) : byWatchdog) ? 'silent' : s.terminalAt === null ? 'quiet' : 'ended';
  const digest = b => (b === null ? null : b === undefined ? 'unreadable' : sha256(b));
  const temp = tempRoot(s, cfg, o, p, files, now);
  return { name: s.name, attempt: s.attempt, terminalAt: s.terminalAt, state, running: digest(running), terminal: digest(terminal),
    temp: { dir: temp.dir, why: temp.why || null, marker: temp.marker || null } };
}
// The plan saves its action binding in runtime. Apply settles dead seats, plans again,
// verifies every printed binding, then consumes only the intersection of eligible actions.
// All destructive boundaries retain their per-item checks (PROTO-DEC-0316 item 3).
function run(o) {
  const say = o.say || (() => {});
  let settled = null;
  if (o.apply && o.settle) { settled = String(o.settle()); say(`LANDED-RETIRE SETTLE ${settled}`); }
  const p = plan({ ...o, persist: !o.apply && !o.readOnly });
  if (p.refusals.length) { for (const r of p.refusals) say(`LANDED-RETIRE REFUSED ${r}`); return { code: 3, plan: p }; }
  if (!o.apply) {
    printPlan(p, say);
    say(o.readOnly ? 'LANDED-RETIRE plan only; runtime binding was not saved'
      : `LANDED-RETIRE plan only; runtime binding saved; apply with --apply --plan-hash ${p.hash}`);
    return { code: 0, plan: p };
  }
  let bindingError = null;
  try { intersectPlan(p, o.planHash, o, say); } catch (e) { bindingError = e; }
  if (typeof o.planHash !== 'string' || bindingError) {
    const bySettle = o.planHash && /silent deaths marked/.test(settled || '') ? '; the settle of this apply recorded silent deaths, print the plan again' : '';
    const why = o.planHash ? `the plan changed since it was printed (${bindingError.message})` : 'the apply needs the hash of the plan that was printed';
    say(`LANDED-RETIRE REFUSED PLAN-HASH: ${why} (now ${p.hash}); no cleanup was applied${bySettle}`);
    return { code: 3, plan: p };
  }
  printPlan(p, say);
  let closed = [];
  const failed = [];
  if (p.closures.length || p.unpinned.length) {
    const main = path.resolve(o.cfg.main);
    const line = lineView(o.runner.git, main, p.lineRef, p.trainRefs);
    try {
      if (!line) throw new Error(`${p.lineRef} does not resolve, or its history or the history of a local train could not be read`);
      const tips = branchTips(o.runner.git, main);
      if (!tips) throw new Error('the local branches could not be read');
      for (const name of new Set([...p.closures.filter(c => c.to === 'landed').map(c => c.branch), ...p.unpinned])) {
        const bad = pinLanded(o, main, line, tips, name, p);
        if (!bad) continue;
        // A reference of a tip that landed since the plan was printed is no failure: its rows wait for the next plan with it.
        const later = bad !== 'refs/archive/landed' && !p.pins.some(x => x.ref === bad);
        const why = later ? `the printed plan does not hold ${bad}; its registry rows stay open; next plan`
          : `LANDED-TIP-PIN-FAILED ${bad}; its registry rows stay open; make that reference writable and print the plan again`;
        p.closures = p.closures.filter(c => c.to !== 'landed' || c.branch !== name);
        p.kept.push({ path: name, why });
        if (!later) failed.push(`registry rows of ${name}`);
        say(`LANDED-RETIRE KEPT registry rows of ${name}: ${why}`);
      }
      const superseded = new Map(p.closures.filter(row => row.proof).map(row => [row.branch, row.proof]));
      if (p.closures.length) closed = closeRegistry(o.cfg, o.runner.git, main, line, o.now ? o.now() : Date.now(), { superseded }, p.closures);
      for (const r of closed) say(`LANDED-RETIRE REGISTRY closed ${r.stream} ${r.branch} ${r.from} -> ${r.to}${originNote(r.proof && [r.proof])}`);
    } catch (e) { say(`LANDED-RETIRE REFUSED REGISTRY: ${String(e.message).slice(0, 160)}`); return { code: 3, plan: p }; }
  }
  return { ...apply(p, { ...o, settled, closed, failed }), plan: p };
}

// The plan line a train prints after its push: never throws; saves only the runtime binding.
function dryLine({ repo, env = process.env, spawn, cfg: cfgIn, ...rest } = {}) {
  try {
    const cfg = cfgIn || require('./config.cjs').load({ root: path.resolve(repo || process.cwd()), env });
    const p = plan({ ...rest, cfg, runner: runner(spawn) });
    if (p.refusals.length) return `LANDED-RETIRE (dry) refused: ${p.refusals[0]}`;
    return `LANDED-RETIRE (dry) trees ${p.trees.length}, branches ${p.branches.length}, registry rows ${p.closures.length}, kept ${p.kept.length}, hash ${p.hash}`;
  } catch (e) { return `LANDED-RETIRE (dry) unavailable: ${String((e && e.message) || e).slice(0, 120)}`; }
}

module.exports = { CLASS, SCHEMA, seatFacts, runner, treeRoots, standingTrains, lineView, originals, testCommits, closures, closedText, sortStatus, hiddenEdit, walkDoubt, rowDoubt, narrowSet, quietDoubt, liveView, plan, printPlan, closeRegistry, archive, removeTree, moveRecord, tempRoot, apply, run, dryLine };
