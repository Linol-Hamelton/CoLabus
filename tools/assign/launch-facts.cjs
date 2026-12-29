'use strict';
// Structured launch facts supplement an unclear task; they never authorize execution.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const { parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const { closedGitEnv } = require('../../.ai/bin/repo-paths.cjs');
const preflight = require('./author-lineage.cjs');
const { gitFields, session: operational } = require('./round-kind.cjs');
const context = require('../../.ai/bin/protocol-context.cjs');
const dimensions = require('./dimension-registry.cjs').load();

function gitResult(root, args, run = spawnSync, { ownGitEnv, ...options } = {}) {
  return run('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 5000, maxBuffer: 4 * 1024 * 1024,
    ...options, env: closedGitEnv(undefined, ownGitEnv) });
}
function git(root, args, run) {
  const r = gitResult(root, args, run);
  if (r.error || r.status !== 0) throw Error('structured-git-unknown');
  return String(r.stdout || '').trim();
}
// A path list of git: the answer as git wrote it, cut by the one reader of the NUL form. The helper above trims its answer and
// serves single values; a list of names never goes through it, since a name may begin or end with a space.
function gitPaths(root, args, run) {
  const r = gitResult(root, args, run);
  if (r.error || r.status !== 0) throw Error('structured-git-unknown');
  return gitFields(r.stdout);
}
function runtimeRoots(input, deps = {}) {
  let roots = deps.runtimeDir ? [deps.runtimeDir] : [];
  if (!roots.length) {
    try { roots = require('../../.ai/bin/lib/seat-slots.cjs').domainRoots({ repo: input.worktree }).roots; } catch { /* no host roots */ }
  }
  return roots.length ? roots : [path.join(input.worktree, '.ai', 'runtime')];
}
// The streams the candidate registry names for this worktree: a row whose branch is the checked-out branch or whose
// sha is the head. A reviewing worktree on its own seat branch finds its package this way. An absent registry has no
// rows; a registry that exists but is unreadable or outside the registry grammar (a CRLF or BOM file among them) is
// named candidate-registry-invalid, never read as an empty one; so is a registry whose rows cannot be matched because git did
// not give the head.
function registryStreams(input, branch, deps = {}) {
  let head = input.head || null;
  const out = new Set(), unknown = new Set();
  for (const root of runtimeRoots(input, deps)) {
    if (!fs.existsSync(path.join(root, 'CANDIDATES.md'))) continue;
    const read = safe.readFileGuarded(root, 'CANDIDATES.md', { maxBytes: 4 * 1024 * 1024 });
    let rows = null;
    try { rows = read.ok ? require('../../.ai/bin/lib/candidate-registry.cjs').parseRegistry(read.bytes).rows : null; } catch { rows = null; }
    if (rows && !head) try { head = git(input.worktree, ['rev-parse', 'HEAD'], deps.run); } catch { rows = null; }
    if (!rows) { unknown.add('candidate-registry-invalid'); continue; }
    for (const { cells } of rows) if (cells[1] === branch && branch || cells[2] === head) out.add(cells[0]);
  }
  return { streams: [...out].filter(s => /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(s)).sort(), unknown: [...unknown] };
}
function names(input, deps = {}) {
  return readNames(input, deps, false);
}
function readNames(input, deps, recordsOnly) {
  let branch = input.branch || null;
  const stated = typeof input.stream === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(input.stream) ? input.stream : null;
  if (!branch) try { branch = git(input.worktree, ['rev-parse', '--abbrev-ref', 'HEAD'], deps.run); } catch {
    if (recordsOnly && stated) return { branch: null, stream: stated, streams: [stated], unknown: [] };
  }
  if (branch === 'HEAD') branch = null;
  let registry;
  try { registry = registryStreams(input, branch, deps); } catch { registry = { streams: [], unknown: ['candidate-registry-invalid'] }; }
  const registered = registry.streams;
  const stream = stated || (registered.length === 1 ? registered[0] : branch);
  return { branch, stream, streams: [...new Set([...(stated ? [stated] : []), ...registered])], unknown: registry.unknown };
}
function branchBase(input, deps = {}) {
  const read = safe.readFileGuarded(input.worktree, 'protocol-manifest.json');
  if (!read.ok || read.bytes.length > 1024 * 1024) return null;
  let manifest;
  try { manifest = parseJsonUnique(read.bytes.toString('utf8')); } catch { return null; }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;
  const branch = manifest.integrationBranch;
  if (typeof branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(branch) || branch.includes('..')) return null;
  // The nearer of the two bases: landings the local line holds and origin does not yet are no work of this package. A local
  // line that is behind or beside origin leaves the origin base. The rule reads commits and never the name of the head: a head
  // the local line already holds (the line itself, a detached head on it, a branch made there with no commit of its own) has
  // no nearer base, since there its own commits cannot be told from landed ones, so all of them count from origin. A git
  // that did not answer is unknown (it throws): it is never read as a ref that does not exist. A code above 1 is the answer
  // both for an absent ref and for a read that failed, so git itself is asked whether the ref exists: only a ref it does not
  // hold lets the next declared ref be read.
  let nearest = null;
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    const r = gitResult(input.worktree, ['merge-base', 'HEAD', ref], deps.run);
    if (!r || r.error || !Number.isInteger(r.status)) throw Error('structured-git-unknown');
    const base = r.status === 0 ? String(r.stdout || '').trim() : '';
    if (!/^[a-f0-9]{40}$/.test(base)) {
      if (r.status > 1 && gitResult(input.worktree, ['show-ref', '--verify', '--quiet', ref], deps.run)?.status !== 1) throw Error('structured-git-unknown');
      continue; // the next declared integration ref may exist
    }
    if (!nearest) nearest = base;
    else if (base !== nearest && git(input.worktree, ['merge-base', nearest, base], deps.run) === nearest
      && git(input.worktree, ['rev-parse', 'HEAD'], deps.run) !== base) nearest = base;
  }
  return nearest;
}
function coupled(input, paths, deps = {}) {
  const { stream, branch, unknown: registryUnknown } = names(input, deps);
  try {
    const registry = context.coupledRegistry(git(input.worktree, ['show', 'HEAD:docs/ops/COUPLED-SETS.json'], deps.run));
    const matching = (registry?.sets || []).filter(s => s.streams.some(v => [stream, branch].includes(v))
      || s.packages.some(v => [stream, branch, `branch:${branch}`].includes(v))
      || paths.some(p => s.paths.some(mask => context.maskMatches(mask, p))));
    // Exact members add scope; masks and directories only establish coupling.
    return { stream, branch, paths: matching.flatMap(s => s.paths).filter(p => !/[*]/.test(p) && !p.endsWith('/')),
      count: matching.length, unknown: [...registryUnknown, ...(matching.length ? [] : ['coupled-set-unknown'])] };
  } catch { return { stream, branch, paths: [], count: 0, unknown: [...registryUnknown, 'coupled-set-unknown'] }; }
}
// The checkouts of the repository as git lists them now: { root, branch } (branch null for a detached checkout). An
// unreadable list is null. The list is read in its NUL form (round-kind.cjs gitFields): one field per attribute, an empty
// field after each checkout, the root as git holds it.
function checkouts(input, deps = {}) {
  let fields;
  try { fields = gitPaths(input.worktree, ['worktree', 'list', '--porcelain', '-z'], deps.run); } catch { return null; }
  if (fields.at(-1) !== '') return null;
  const out = [];
  let root = null, branch = null;
  for (const field of fields) {
    if (field === '') { if (root) out.push({ root: path.resolve(root), branch }); root = null; branch = null; }
    else if (field.startsWith('worktree ')) root = field.slice('worktree '.length);
    else if (field.startsWith('branch refs/heads/')) branch = field.slice('branch refs/heads/'.length);
  }
  return out;
}
// The checkouts of the package: the worktrees of the repository whose checked-out branch is a name of the package (its
// stream, its branch, a registered stream), as git lists them. An unreadable list names no checkout.
function packageRoots(input, packageNames, deps = {}) {
  if (typeof deps.packageRoots === 'function') return deps.packageRoots(packageNames);
  const wanted = new Set(packageNames.filter(n => typeof n === 'string' && n));
  if (!wanted.size) return [];
  return (checkouts(input, deps) || []).filter(c => c.branch && wanted.has(c.branch)).map(c => c.root);
}
// The identity of a package in git (round adv27, reader adv26x F1; the class of adv21x2 F1 and adv24x F1). A branch name, a
// rename edge and a folder can each be used again, so none of them is the identity of a package. The identity is the
// incarnation of a branch: one local branch as its own reflog tells it, from the entry that created it, with the names it
// carried in order (its own rename entries, each continuing the one before and ending at the name it has now) and every value
// it held. An incarnation is the package's own when it was created under a stream name of the package, or when it is the
// branch of the checkout the lineage is read in. A value a commit made on an own incarnation while it carried a stream name
// (commit, a merge commit, an amend, a cherry-pick or a revert) is the package's own; any other value it held then (the point
// it was created from, a fast-forward, a reset) is shared with the line it came from. Every other value of a branch the
// package names (a branch that took a stream name by a rename and was not created under it, an own branch while it carried
// another name) is unproven: a launch there is unknown, never the package's and never another's. A branch no stream name
// ever named is no part of the package, whatever name it carries now: a rename is read only in the reflog of the branch it
// renamed, never as an edge between names. A branch the package names whose reflog does not prove its whole life (it does not
// begin with the creation of the branch, a rename does not continue the one before, a copy) makes the history unknown (null),
// as an unreadable git does and as no own incarnation does. deps.history is a test seam.
const CREATED = /^(?:branch: Created from |commit \(initial\): )/;
const OWN_VALUE = /^(?:commit(?: \((?:initial|merge|amend)\))?|cherry-pick|revert): |^merge [^\s:]+: Merge made by /;
const RENAMED = /^Branch: renamed refs\/heads\/(\S+) to refs\/heads\/(\S+)$/;
const REFLOG_ROW = /^([a-f0-9]{40})\t(?:refs\/heads\/)?([^\t]+)@\{(\d{1,12})\}(?:\t(.*))?$/;
function incarnationOf(current, log) {
  const renames = [], values = [], mentioned = [current];
  let proven = log.length > 0 && CREATED.test(log[0].subject);
  for (const row of log) {
    if (!row.subject.startsWith('Branch: ')) continue;
    const m = RENAMED.exec(row.subject);
    if (m) renames.push({ from: m[1], to: m[2], at: row.at }); else proven = false;
    // Any other entry of git about the branch itself (a copy) proves no single life; the names it states still relate the branch.
    for (const [, name] of row.subject.matchAll(/refs\/heads\/(\S+)/g)) mentioned.push(name);
  }
  const born = renames.length ? renames[0].from : current;
  let name = born;
  for (const r of renames) { if (r.from !== name) proven = false; name = r.to; }
  if (name !== current) proven = false;
  name = born;
  for (const row of log) {
    const m = RENAMED.exec(row.subject);
    if (m) name = m[2];
    else if (!row.subject.startsWith('Branch: ')) values.push({ sha: row.sha, made: OWN_VALUE.test(row.subject), name });
  }
  return { current, proven, born, names: new Set(mentioned), renames, values, created: log.length ? log[0].at : null };
}
// Every local branch as its reflog tells it, in one read: Map(the name it has now -> incarnation), or null when git or a line
// of its answer cannot be read.
function incarnations(input, deps = {}) {
  let listed, lines;
  try {
    listed = git(input.worktree, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'], deps.run).split(/\r?\n/).filter(Boolean);
    lines = git(input.worktree, ['log', '--walk-reflogs', '--branches', '--date=unix', '--format=%H%x09%gD%x09%gs'], deps.run).split(/\r?\n/).filter(Boolean);
  } catch { return null; }
  const logs = new Map(listed.map(name => [name, []]));
  for (const line of lines) {
    const m = REFLOG_ROW.exec(line);
    if (!m || !logs.has(m[2])) return null;
    logs.get(m[2]).unshift({ sha: m[1], at: Number(m[3]) * 1000, subject: m[4] || '' });
  }
  return new Map([...logs].map(([name, log]) => [name, incarnationOf(name, log)]));
}
// The name an incarnation carried when a launch started. The reflog keeps whole seconds: a rename within the second of the
// start has no recorded order, and the name is unknown (null).
function nameAt(incarnation, ms) {
  let name = incarnation.born;
  for (const r of incarnation.renames) {
    if (r.at + 1000 <= ms) name = r.to;
    else if (r.at > ms) break;
    else return null;
  }
  return name;
}
// The history of the package: own, shared and unproven values (disjoint: own before shared before unproven), since (the
// creation of its first own incarnation), streams and reading as given, and branches (the name a branch the package names
// has now -> its own incarnation, or null for one that is not proven its own). reading is the branch of the checkout the
// lineage is read in.
function packageHistory(input, packageNames, deps = {}, reading = null) {
  if (Object.hasOwn(deps, 'history')) return typeof deps.history === 'function' ? deps.history(packageNames) : deps.history;
  const all = incarnations(input, deps);
  if (!all) return null;
  const streams = new Set(packageNames.filter(n => typeof n === 'string' && n));
  const own = new Set(), shared = new Set(), unproven = new Set(), branches = new Map();
  let since = Infinity;
  for (const inc of all.values()) {
    const here = reading !== null && inc.current === reading;
    if (!here && ![...inc.names].some(n => streams.has(n))) continue;
    if (!inc.proven) return null;
    const born = here || streams.has(inc.born);
    branches.set(inc.current, born ? inc : null);
    for (const v of inc.values) (born && (here || streams.has(v.name)) ? v.made ? own : shared : unproven).add(v.sha);
    if (born) since = Math.min(since, inc.created);
  }
  if (!Number.isFinite(since)) return null;
  for (const sha of own) shared.delete(sha);
  for (const sha of [...own, ...shared]) unproven.delete(sha);
  return { own, shared, unproven, since, streams, reading, branches };
}
// The kind of a recorded head in the history: own, shared, unproven, or null for a commit no branch of the package ever
// stood on. An abbreviated head that also names a shared or an unproven value is that, before it is own.
function headKind(history, head) {
  const h = head.toLowerCase(), match = set => Boolean(set) && [...set].some(v => v.startsWith(h));
  return match(history.shared) ? 'shared' : match(history.unproven) ? 'unproven' : match(history.own) ? 'own' : null;
}
// The life of a checkout as git records it (round adv27): since when it stands in its folder, how far back the reflog of its
// HEAD reaches, when its HEAD moved to another branch, and every commit its HEAD stood on (values: a branch deleted and created
// again keeps no reflog of its first life, the checkout it lived in does). git worktree add and git worktree move write the record of a
// linked checkout (the file gitdir of its administrative folder, which names the folder), so the time of that file is the
// last time the checkout came to its folder; the main checkout is where the repository is and git does not move it. A record
// that does not name the folder (a folder put there outside git) and an unreadable git give no life (null).
// deps.adminRecord(dir) is a test seam for the record: { folder, at }.
function adminRecord(dir, deps = {}) {
  if (typeof deps.adminRecord === 'function') return deps.adminRecord(dir);
  try {
    const read = safe.readFileGuarded(dir, 'gitdir', { maxBytes: 8192 });
    if (!read.ok) return null;
    return { folder: path.dirname(path.resolve(dir, read.bytes.toString('utf8').trim())), at: fs.statSync(path.join(dir, 'gitdir')).mtimeMs };
  } catch { return null; }
}
function checkoutLife(root, identity, id, deps = {}) {
  let dirs, rows;
  try {
    dirs = git(root, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], deps.run).split(/\r?\n/);
    rows = git(root, ['reflog', 'show', '--date=unix', '--format=%H%x09%gd%x09%gs', 'HEAD', '--'], deps.run).split(/\r?\n/).filter(Boolean).map(l => /^([a-f0-9]{40})\tHEAD@\{(\d{1,12})\}(?:\t(.*))?$/.exec(l));
  } catch { return null; }
  if (dirs.length !== 2 || !rows.length || rows.some(r => !r)) return null;
  let since = -Infinity;
  if (!identity.samePath(dirs[0], dirs[1], id)) {
    const record = adminRecord(dirs[0], deps);
    if (!record || typeof record.folder !== 'string' || !Number.isFinite(record.at) || !identity.samePath(record.folder, root, id)) return null;
    since = record.at;
  }
  return { since, from: Number(rows[rows.length - 1][2]) * 1000, switched: rows.filter(r => (r[3] || '').startsWith('checkout: moving from ')).map(r => Number(r[2]) * 1000),
    values: new Set(rows.map(r => r[1])) };
}
// A checkout hosted a launch, proven: it stood in its folder before the launch started, the reflog of its HEAD reaches back to
// the start, and its HEAD moved to no other branch since (a move within the second of the start counts as after it).
const hosted = (life, started) => Boolean(life) && Number.isFinite(started) && life.since <= started && life.from <= started && !life.switched.some(at => at + 1000 > started);
// The author families of the launch journal (deps.launches, the joined launches of launch-evidence): a direct author
// seat writes only a launch record, no seat record in the runtime folder, so the seat records alone miss it. A launch
// that joins the package (joinOf) and whose role is author, fixer or implementer is a structured record of the stream; a
// work directory is a checkout by its spelling or by its identity (path-identity.cjs samePath: the real path, so a launch
// recorded through a junction, a subst drive or an 8.3 name of the checkout is its record too; reader adv17x2 F1), and a
// writer launch that joins no package by name, folder or history makes the lineage unknown with the launch named (reader
// adv21x2 F1). deps.pathIdentity is a test seam. A recovered record states nothing (the live journal reader has already dropped the records
// tests wrote); a writer whose family the kernel table does not know keeps the lineage unknown (the caller names
// it), never shorter. The writer of a launch is the model it asked for and every served model either event states (a
// client proof, the launcher's pin or the agent's own answer): a seat served by another family wrote the code too, and a
// served model the table does not place keeps the lineage unknown as well. The served model of a usage line (a finished line
// without an exit code) of a launch its live rows joined counts too (adv14x F3): it only widens the set, never joins a launch.
const JOURNAL_WRITERS = new Set(['author', 'fixer', 'implementer']);
// The refused-start note the launchers write when a launch never started (the gateRefusal of the cert launcher and its
// needs-operator-choice end, the fix launcher, the gateRecord of the author launcher); the kindOf of the packet measure reads the same
// note as no launch.
const REFUSED_START = /(?:^| )launch-not-started(?: |$)/;
// A wrapper end after which its child may still start the seat (launch-wrapper.cjs supervisor failures; author-lineage.cjs
// neverStarted reads ORPHAN and INTERRUPTED the same way): such a wrapper row proves no seat start.
const OPEN_ENDS = new Set(['ORPHAN', 'STALL', 'INTERRUPTED']);
function writerFamilies({ s, f, served }) {
  const { modelFamily, familyOf } = require('../../.ai/bin/lib/lineage-family.cjs');
  const tuple = s.tuple || f.tuple || {};
  const out = [typeof tuple.model === 'string' && tuple.model ? modelFamily(tuple.model) : familyOf(tuple.client)];
  for (const r of served) {
    if (!Object.hasOwn(r, 'servedModel')) continue;
    const served = typeof r.servedModel === 'string' && r.servedModel ? modelFamily(r.servedModel) : 'UNKNOWN';
    out.push(served === 'UNKNOWN' && typeof r.servedModel === 'string' ? familyOf(r.servedModel) : served);
  }
  return out;
}
// The join of a writer launch to the package (reader adv21x2 F1: a join by the folder alone lost the author of a checkout
// that was moved since; reader adv26x F1: a join by a name or a rename edge read another package's branch as this one's). In
// order: the stream a record states; else the head it recorded, judged by the history of the package (packageHistory): an own
// value is the package's, an unproven value is unknown, a commit no branch of the package stood on is another's (unknown when
// a checkout proven to have hosted the launch on an own branch says otherwise: 'disputed', a head proved foreign to the package
// that a lent stream never overrides, reader lj10x F-1); else, for a shared value or no head, the
// checkout that hosted the launch (ctx.host): the package's on an own incarnation that carried a stream name then, another's on
// a branch that is no part of the package. A launch with no head that started a week or more before the package began is
// another's. Anything else cannot be joined: 'unknown', and the lineage names the record instead of reading a smaller or a
// larger known set.
// A caller without git states its own folders through deps.packageRoots(names) and deps.foreignCheckout(workdir, names, id)
// (a replay, a test): then the folders it names decide for a shared value or no head, by its convention and without a proof.
const BEFORE_PACKAGE_MS = 7 * 24 * 3600 * 1000;
function joinOf(records, ctx) {
  const stated = records.map(r => r?.stream).filter(v => typeof v === 'string' && v);
  if (stated.some(v => ctx.names.has(v))) return 'package';
  if (stated.length) return 'foreign';
  const workdir = records.map(r => r?.workdir).find(v => typeof v === 'string' && v) || null;
  const head = records.map(r => r?.head).find(v => typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v)) || null;
  const history = ctx.history(), started = Date.parse(records.map(r => r?.startedAt).find(v => typeof v === 'string') || '');
  const kind = history && head ? headKind(history, head) : undefined;
  if (kind === 'own') return 'package';
  if (kind === 'unproven') return 'unknown';
  // A recorded head is judged by the history alone, whatever its age (reader adv24x F1); evidence that disagrees is unknown.
  // So is a head only a checkout of an own branch remembers (ctx.stood: the branch that made it was deleted with its reflog).
  if (kind === null) return workdir && ctx.host(workdir, started, true) === 'package' || ctx.stood(head) ? 'disputed' : 'foreign';
  const host = workdir ? ctx.host(workdir, started, false) : null;
  if (host === 'package') return 'package';
  // The clock of a launching host and the dates a fixture writes may disagree with the reflog by days: only a launch a
  // week or more before the package began is another's (an old record of a removed checkout that names no head).
  if (history && !head && Number.isFinite(started) && started < history.since - BEFORE_PACKAGE_MS) return 'foreign';
  return host === 'foreign' ? 'foreign' : 'unknown';
}
// The decision table of the group join (round lj13; readers lj3x F-2, lj3v F-1, lj10x F-1 and lj12x F-1 found its cells one by
// one). A writer launch is judged by the own evidence of its rows (joinOf) and by the streams its wrapperLaunchId group states
// (lentTo: none, the one stream of the package, one stream of another package, or more than one):
//   own evidence                        | none    | same    | another | several
//   package: own stream, head, checkout | package | package | package | package
//   foreign: other stream, foreign head | foreign | foreign | foreign | foreign
//   disputed: foreign head, own checkout| unknown | unknown | unknown | unknown
//   unknown: no own evidence            | unknown | package | foreign | unknown
// Disputed own evidence is lineage-record-unjoinable whatever the group says; a lent stream only fills a launch with no own
// evidence and never overrides own, proved foreign or disputed evidence. Writer status: only a started writer (a launch with a
// writer role) is judged; a seat that never started (its completion row names no writer role, launch-wrapper.cjs unstartedWriter;
// its runtime records, author-lineage.cjs neverStarted; a row of its launch with the refused-start note or the refusal exit of its
// child, round ljc5, journalFamilies) and a refusal row (refusedEnd) are never authors and only lend the
// stream they state, and a group whose rows state more than one stream lends none. Row origin (round lj15, reader lj14x F-1):
// every cell above is read over the live rows alone (author-lineage.cjs rowOrigin); a recovered row and a finished row without
// an exit code are as absent: they lend no stream, receive none (their wrapperLaunchId puts no launch in a group), state no own
// evidence and neither add nor remove a launch (only a usage line's served model widens a joined launch, writerFamilies).
// Collision (round lj20, reader lj19x F-1): a launchId whose live rows state more than one wrapperLaunchId is read as one launch
// per wrapper launch; when any of them joins anything but foreign, the launchId is lineage-record-unjoinable in every row order.
// A row with no wrapperLaunchId and no package facts beside a wrapper row is no part of it (round ljc3, reader ljc2x F-1, lineageJoin).
const GROUP_JOIN = {
  package: { none: 'package', same: 'package', another: 'package', several: 'package' },
  foreign: { none: 'foreign', same: 'foreign', another: 'foreign', several: 'foreign' },
  disputed: { none: 'unknown', same: 'unknown', another: 'unknown', several: 'unknown' },
  unknown: { none: 'unknown', same: 'package', another: 'foreign', several: 'unknown' }
};
const lentJoin = (own, group) => GROUP_JOIN[own][group];
// liveRows builds the filtered row set of a launch once; every join below reads only it, never the raw rows of the launch.
function liveRows(l) {
  const { rowOrigin } = preflight;
  const raw = [l?.fin, l?.start, ...(Array.isArray(l?.fins) ? l.fins : [])].filter((r, i, all) => r && typeof r === 'object' && all.indexOf(r) === i);
  const rows = raw.filter(r => rowOrigin(r) === 'live');
  const s = rows.includes(l?.start) ? l.start : null;
  const f = rows.find(r => r !== s && r.event === 'finished') || s;
  return { l, s, f, rows: f ? [f, ...rows.filter(r => r !== f)] : rows, served: raw.filter(r => rowOrigin(r) !== 'recovered') };
}
// The lineage join over the raw rows of the live read (deps.launchEntries, launch-evidence.cjs readLiveEntries, passed by the
// bridge; round lj18, reader lj16x F-1): joinEntries signs the recovered flag into an end row, so a recovered copy of a live row
// dropped the whole launch before the table saw it. Here the rows are filtered by origin first (author-lineage.cjs rowOrigin) and
// only live rows join, by the kernel's one event join (launch-stats.cjs launches) and the accounting rule of joinEntries: an
// invalid live row drops its launch, copies are one row. A valid finished row without an exit code joins the launch its live rows
// joined, for its served model only (liveRows, writerFamilies); a recovered row is as absent. A launch whose live rows contradict
// each other (two starts that differ, or two ends that differ in their outcome or in a field the table reads, which joinEntries
// drops) is kept as contradicted: the lineage names it unless the table makes it another package's, and never picks one of them.
// deps.launches stays the seam of the joined launches for tests and replay.
const END_FIELDS = ['exitCode', 'endedAt', 'failureClass', 'servedModel', 'launchRole', 'role', 'stream', 'wrapperLaunchId', 'head', 'workdir', 'tuple'];
function lineageJoin(entries) {
  const { validateRecord } = require('../../.ai/bin/accounting/launch-record-validate.cjs'), { rowOrigin } = preflight;
  const rows = entries.map(e => e?.record), live = rows.filter(r => rowOrigin(r) === 'live');
  // The live read states the key of a row and the verdict of the kernel validator with it (launch-journal.cjs readIndexed); other rows are judged here.
  const facts = entries.every(e => e?.key) ? new Map(entries.map(e => [e.record, e])) : new Map();
  const keyOf = r => facts.get(r)?.key || JSON.stringify(r), invalid = r => facts.get(r)?.invalid ?? validateRecord(r).length > 0;
  const unique = [...new Map(live.map(r => [keyOf(r), r])).values()];
  const bad = new Set(unique.filter(invalid).map(r => r.launchId)), valid = unique.filter(r => !bad.has(r.launchId));
  const starts = new Map(), ends = new Map(), wrappers = new Map(), add = (map, id, value) => map.set(id, (map.get(id) || new Set()).add(value));
  for (const r of valid) if (typeof r.wrapperLaunchId === 'string') add(wrappers, r.launchId, r.wrapperLaunchId);
  // Round ljc3 (reader ljc2x F-1): the wrapper writes, beside the completion row of a proxy launch, a diagnostic row of the proxy
  // attempt (launch-wrapper.cjs, the writeLaunchRecord of the proxyReservation branch) under the same name and start, so one
  // launchId, with a writer role and no wrapperLaunchId, stream, head or checkout. A row without a wrapperLaunchId and without these
  // package facts, in a launchId whose rows carry a wrapperLaunchId, is evidence-neutral for every package: it is no start and no
  // end, so it never creates, extends or resolves a contradiction or a collision; it only widens the served model of the one
  // wrapper launch of its launchId (below), else nothing. Alone in its launchId it is a launch of its own, as before.
  const neutral = valid.filter(r => wrappers.has(r.launchId) && !['wrapperLaunchId', 'stream', 'head', 'workdir'].some(k => typeof r[k] === 'string' && r[k]));
  const kept = valid.filter(r => !neutral.includes(r));
  const launchStats = require('../../.ai/bin/accounting/launch-stats.cjs');
  const byId = new Map(launchStats.launches(kept).map(l => [l.id, l]));
  for (const r of kept) {
    if (!r.event || r.event === 'started') add(starts, r.launchId, keyOf(r));
    if ((!r.event || r.event === 'finished') && Object.hasOwn(r, 'exitCode')) add(ends, r.launchId, JSON.stringify(END_FIELDS.map(k => r[k] ?? null)));
  }
  for (const l of byId.values()) if (starts.get(l.id)?.size > 1 || ends.get(l.id)?.size > 1) l.contradicted = true;
  // Round lj20 (reader lj19x F-1): two wrapper launches whose start fell in one second under names of one slug share a launchId
  // (launch-record.cjs), and the event join keeps the last start row only. A launchId whose live rows state more than one
  // wrapperLaunchId, or more than one start row (a row without a wrapperLaunchId among them), is read as one part per start row,
  // with the end rows of its wrapperLaunchId (an end row of a wrapperLaunchId without a start is a part of its own): l.collided,
  // so every part is judged in every row order.
  const key = r => (typeof r.wrapperLaunchId === 'string' ? r.wrapperLaunchId : '');
  for (const l of byId.values()) {
    if (!(wrappers.get(l.id)?.size > 1) && !(starts.get(l.id)?.size > 1)) continue;
    const own = kept.filter(r => r.launchId === l.id), begins = own.filter(r => !r.event || r.event === 'started');
    const ended = own.filter(r => r.event === 'finished'), endsOf = k => ended.filter(r => key(r) === k);
    const part = (start, fins) => ({ id: l.id, start, fin: fins.find(r => Object.hasOwn(r, 'exitCode')) || fins[0], fins });
    const alone = [...new Set(ended.map(key))].filter(k => !begins.some(s => key(s) === k));
    l.contradicted = true;
    l.collided = [...begins.map(s => part(s, endsOf(key(s)))), ...alone.map(k => part(endsOf(k)[0], endsOf(k)))];
  }
  for (const r of rows) {
    const l = rowOrigin(r) === 'no-exit' && !invalid(r) ? byId.get(r.launchId) : undefined;
    if (l) l.fins = [...(l.fins || []), r];
  }
  for (const r of neutral) {
    const l = wrappers.get(r.launchId).size === 1 && Object.hasOwn(r, 'servedModel') ? byId.get(r.launchId) : undefined;
    if (l && !l.collided) l.fins = [...(l.fins || []), r];
  }
  return [...byId.values()];
}
function journalFamilies(input, packageNames, deps = {}) {
  const identity = require('./path-identity.cjs'), id = deps.pathIdentity || identity.pathIdentities();
  const source = Array.isArray(deps.launchEntries) ? lineageJoin(deps.launchEntries) : deps.launches;
  if (!Array.isArray(source) || !source.length) return [];
  const names = packageNames.filter(n => typeof n === 'string' && n);
  const once = read => { let v; let done = false; return () => { if (!done) { v = read(); done = true; } return v; }; };
  // The lineage read states the stream names and the branch of its checkout apart (deps.lineageOf); a caller that gives names
  // alone reads every name as a stream name.
  const streams = Array.isArray(deps.lineageOf?.streams) ? deps.lineageOf.streams.filter(n => typeof n === 'string' && n) : names;
  const history = once(() => packageHistory(input, streams, deps, deps.lineageOf?.branch || null));
  const stated = typeof deps.packageRoots === 'function' || typeof deps.foreignCheckout === 'function';
  const roots = once(() => packageRoots(input, names, deps).filter(r => typeof r === 'string' && r));
  const listed = once(() => {
    // A replay with stated roots and no branches has no checkout to look up.
    // The local host cannot supply proof of a foreign folder for that replay.
    if (stated && history()?.branches?.size === 0) return [];
    const rows = checkouts(input, deps);
    // A foreign head may still be disputed by a checkout of our package.
    if (!rows?.length && history()?.branches) throw Error('lineage-history-unknown');
    return rows || [];
  });
  const foreign = typeof deps.foreignCheckout === 'function' ? dir => deps.foreignCheckout(dir, names, id) === true
    : dir => listed().some(c => (!c.branch || !names.includes(c.branch)) && identity.samePath(dir, c.root, id));
  const lives = new Map();
  const life = root => { if (!lives.has(root)) lives.set(root, checkoutLife(root, identity, id, deps)); return lives.get(root); };
  // 'package', 'foreign' or null (unproven). ownOnly asks only whether a proven checkout of an own branch hosted the launch.
  const host = (dir, started, ownOnly) => {
    if (stated) return roots().some(root => identity.samePath(dir, root, id)) ? 'package' : !ownOnly && foreign(dir) ? 'foreign' : null;
    const h = history(), named = c => Boolean(c.branch) && h.branches.has(c.branch);
    const checkout = h?.branches ? (ownOnly ? listed().filter(named) : listed()).find(c => identity.samePath(dir, c.root, id)) : null;
    if (!checkout) return null;
    const inc = named(checkout) ? h.branches.get(checkout.branch) : undefined;
    if (inc === null || ownOnly && !inc || !hosted(life(checkout.root), started)) return null;
    if (!inc) return 'foreign';
    return inc.created <= started && (h.reading === inc.current || h.streams.has(nameAt(inc, started))) ? 'package' : null;
  };
  // The commits the checkouts of the own branches stood on, by the reflogs of their HEADs.
  const remembered = once(() => { const h = history(); return h?.branches ? listed().filter(c => c.branch && h.branches.get(c.branch)).flatMap(c => [...(life(c.root)?.values || [])]) : []; });
  const ctx = { names: new Set(names), history, host, stood: head => remembered().some(v => v.startsWith(head.toLowerCase())) };
  // The rows of one wrapper launch share its wrapperLaunchId (the wrapper row and the row of its child, LINEAGE-JOIN-2.0.3); the
  // streams its live rows state are the group column of GROUP_JOIN (two launches of one key state two, reader lj3x F-2).
  // A collided launchId (lineageJoin, round lj20) is one view per wrapper launch; its rows state their streams under their own key.
  const launches = source.flatMap(l => Array.isArray(l?.collided) ? l.collided.map(part => ({ ...liveRows(part), collided: l })) : [liveRows(l)]);
  const groups = new Map();
  for (const { rows } of launches) for (const r of rows) {
    if (typeof r.wrapperLaunchId !== 'string' || typeof r.stream !== 'string' || !r.stream) continue;
    if (!groups.has(r.wrapperLaunchId)) groups.set(r.wrapperLaunchId, new Set());
    groups.get(r.wrapperLaunchId).add(r.stream);
  }
  const lentTo = rows => {
    const lent = new Set(rows.flatMap(r => [...(groups.get(r?.wrapperLaunchId) || [])]));
    if (lent.size > 1) return 'several';
    return !lent.size ? 'none' : ctx.names.has([...lent][0]) ? 'same' : 'another';
  };
  // Round ljc5 (reader ljm3x F-1): the child of an author launch refused before its seat started (the gateRefusal of the cert launcher
  // on PACKET_STALE_REFUSED) writes its own row with the author role, exit 3 and the refused-start note, under the wrapperLaunchId of the
  // wrapper row that names no writer role; with the stream that group lends, the cell unknown/same counted it as an author. A launch
  // whose live rows hold a never-started row is no writer in any cell and any row order: it adds no family and makes nothing
  // unjoinable, and its rows still lend the stream they state. A never-started row carries the refused-start note, or the refusal exit
  // 3 in a wrapper launch whose wrapper row proves its seat never started (a live row of its wrapperLaunchId that states the stream
  // and names no role or launch role, unstartedWriter and refusedEnd, and does not end open). A contradicted launch is judged as before.
  const unstarted = new Set(launches.flatMap(({ rows }) => rows.filter(r => typeof r.wrapperLaunchId === 'string' && typeof r.stream === 'string' && r.stream
    && !r.role && !r.launchRole && !OPEN_ENDS.has(r.failureClass)).map(r => r.wrapperLaunchId)));
  const neverStarted = r => REFUSED_START.test(typeof r.note === 'string' ? r.note : '') || r.exitCode === 3 && unstarted.has(r.wrapperLaunchId);
  const found = new Set(), unjoined = [];
  for (const launch of launches) {
    const { l, s, f, rows } = launch;
    if (!s) continue;
    if (!l.contradicted && rows.some(neverStarted)) continue;
    const role = f.launchRole || s.launchRole || s.role;
    if (!JOURNAL_WRITERS.has(role)) continue;
    const join = lentJoin(joinOf(rows, ctx), lentTo(rows));
    // A wrapper launch of a collided launchId that the package cannot exclude makes the whole launchId unjoinable, whatever
    // the other wrapper launches of that launchId join and in every row order; it never adds a family.
    if (launch.collided) {
      if (join !== 'foreign' && !unjoined.includes(launch.collided.id)) unjoined.push(launch.collided.id);
      continue;
    }
    if (join === 'unknown' || l.contradicted && join !== 'foreign') unjoined.push(String(s.launchId || f.launchId || l.id || 'unnamed'));
    if (join !== 'package' || l.contradicted) continue;
    for (const family of writerFamilies(launch)) {
      if (family === 'UNKNOWN') throw Error('lineage-family-unknown');
      found.add(family);
    }
  }
  if (unjoined.length) throw Object.assign(Error(`lineage-record-unjoinable ${unjoined.join(' ')}`), { code: 'lineage-record-unjoinable', records: unjoined });
  return [...found];
}
// An invalid registry may hide the package stream of a reviewing worktree, so the lineage read refuses by name and the
// caller keeps the lineage unknown instead of reading the authors of a partial stream set.
function lineage(input, deps = {}) {
  // Reader intake always supplies a pin. Historical replays omit it.
  const pinned = Object.hasOwn(input, 'readerHead'), readerHead = input.readerHead;
  if (pinned && (typeof readerHead !== 'string' || !SHA.test(readerHead)
    || git(input.worktree, ['rev-parse', 'HEAD'], deps.run) !== readerHead)) throw Error('lineage-history-unknown');
  // Historical advice replay uses the records directory as its worktree and supplies no Git view.
  // Its stream is historical too: today's candidate registry cannot identify that launch.
  const recordsOnly = !pinned && !input.head && deps.runtimeDir && deps.runtimeDir === input.worktree && typeof deps.run === 'function';
  const { streams, unknown, ...named } = readNames(input, deps, recordsOnly);
  const families = new Set();
  if (unknown.length) throw Error(unknown[0]);
  const packageStreams = [named.stream, ...streams];
  const history = pinned ? packageHistory(input, packageStreams, deps, named.branch) : null;
  if (pinned && !(history?.own.has(readerHead) || history?.shared.has(readerHead))) throw Error('lineage-history-unknown');
  const pinnedJournals = pinned ? journalsAt(input.worktree, readerHead, deps.run) : null;
  const branchJournals = new Map();
  // Only journals introduced by the package's own commits can supply an abbreviated
  // round title. Merge imports and journals already present on the line are excluded.
  if (history?.own.size) {
    const commits = [...history.own];
    if (commits.length > 2000 || commits.some(sha => !/^[a-f0-9]{40}$/.test(sha))) throw Error('lineage-history-unknown');
    const paths = gitPaths(input.worktree, ['log', '--no-walk', '--no-merges', '--no-renames', '--diff-filter=A',
      '--format=', '--name-only', '-z', ...commits, '--', '.ai/worklog/'], deps.run);
    for (const file of new Set(paths)) {
      if (/^\.ai\/worklog\/(?!README\.md$)[A-Za-z0-9_.-]+\.md$/.test(file)) {
        if (!pinnedJournals.has(file)) throw journalError(file, 'structured-git-unknown');
        branchJournals.set(file, pinnedJournals.get(file));
      }
    }
  }
  const makers = { gpt: 'OpenAI', claude: 'Anthropic', gemini: 'Google', glm: 'Zhipu AI (Z.ai)', kimi: 'Moonshot', mimo: 'Xiaomi' };
  for (const family of journalFamilies(input, [named.stream, named.branch, ...streams], {
    ...deps, ...(pinned ? { history } : {}), lineageOf: { streams: packageStreams, branch: named.branch }
  })) {
    const canonical = identity.declaredFamily(makers[family] || family);
    if (canonical === 'UNKNOWN') throw Error('lineage-family-unknown');
    families.add(canonical);
  }
  // A journal title may name the package only by the file of its author report (NAME-AUTHOR-REPORT.md).
  const reports = [...packageStreams, named.branch, named.branch?.replace(/^ops-/i, '')].filter(Boolean).map(n => `${n}-AUTHOR-REPORT`);
  const unknownRoles = new Set();
  for (const runtimeDir of runtimeRoots(input, deps)) {
    const found = preflight.authorLineage(input.worktree, {
      ...named, names: [...streams, ...reports], runtimeDir, branchJournals, pinnedJournals, readerHead, structuredOnly: true
    });
    // Evidence rounds and no author: the authors are unknown, never none (the caller keeps the lineage unknown).
    if (found.unknown === 'lineage-role-unknown') {
      for (const source of found.unknownIn) unknownRoles.add(source);
    } else if (found.unknown) throw Error(found.unknown);
    // Convert the reader's historical labels through the kernel identity table.
    for (const family of found.keys()) {
      const canonical = identity.declaredFamily(makers[family] || family);
      if (canonical !== 'UNKNOWN') families.add(canonical);
    }
  }
  if (pinned && git(input.worktree, ['rev-parse', 'HEAD'], deps.run) !== readerHead) throw Error('lineage-history-unknown');
  const authors = [...families].sort().map(family => ({ family }));
  if (unknownRoles.size) throw Object.assign(Error('lineage-role-unknown'), {
    code: 'lineage-role-unknown', sources: [...unknownRoles], authors
  });
  return authors;
}
const SHA = /^[a-f0-9]{40}$/;
const READER = new Set(['certifier', 'reviewer', 'critic']);
const AUTHOR = new Set(['author', 'implementer', 'fixer']);
function roundPaths(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 10000) return null;
  const normalise = require('../../.ai/bin/lib/package-risk.cjs').normalisePath;
  const out = [];
  for (const p of paths) {
    const n = normalise(p);
    if (!n.ok) return null;
    if (!operational(n.path)) out.push(n.path);
  }
  return out.length ? [...new Map(out.map(p => [p.toLowerCase(), p])).values()].sort() : null;
}
// The fields of a launch record that round() reads, and no other: a record of another stream is kept only as these. The values
// are the parsed values themselves, never a JSON copy (lis4): a number out of range (1e400) or a -0 stays what round() reads on
// the code before the index, and such a fact does not survive JSON, so the derived index returns it without indexing it.
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
function roundFact(r) {
  const fact = pick(r, ['name', 'stream', 'startedAt', 'wrapperLaunchId', 'role', 'head']);
  if (r.taskFrame && typeof r.taskFrame === 'object' && !Array.isArray(r.taskFrame)) fact.taskFrame = pick(r.taskFrame, ['role', 'head']);
  return fact;
}
// The round index of one runtime (LAUNCH-INTAKE-SPEED lis1): every record file maps to the identity, size and times of the
// file its facts were read from, and to those facts (null for a pre-history record), through the derived guarded index of
// derived-index.cjs (its header holds the trust rules). A refused record (not JSON, not an object, an invalid date, above
// 4 MB) is never indexed and stays unknown at every launch. The index is written only into a runtime the caller named
// (deps.runtimeDir) or into deps.roundIndexDir, never into a domain root, and nowhere for a reader that states readOnly (the
// dry run of a launch): it reads the index of the runtime and saves nothing, whatever folders exist.
const INDEX = 'launch-round-index.json';
// /2 (lis4): an index of /1 holds JSON copies of the facts (an out-of-range number made null) and is dropped, never read.
const INDEX_SCHEMA = 'launch-round-index/2';
function roundIndex(root, files, deps) {
  const named = typeof deps.runtimeDir === 'string' && path.resolve(deps.runtimeDir) === path.resolve(root);
  const index = require('./derived-index.cjs').open(root, { name: INDEX, schema: INDEX_SCHEMA, field: 'fact', maxBytes: 4 * 1024 * 1024,
    present: new Set(files), write: named && deps.readOnly !== true, dir: deps.readOnly === true ? undefined : deps.roundIndexDir,
    valid: fact => fact === null || Boolean(fact) && typeof fact === 'object' && !Array.isArray(fact),
    derive(bytes) {
      let r;
      try { r = parseJsonUnique(bytes.toString('utf8')); } catch { return undefined; }
      if (!r || typeof r !== 'object' || Array.isArray(r)) return undefined;
      if (!r.startedAt || !r.stream) return null; // Pre-history launch records carry neither fact.
      return Number.isFinite(Date.parse(r.startedAt)) ? roundFact(r) : undefined;
    } });
  // The facts of one record file: null for a pre-history record, undefined when the history is unknown.
  return { fact: file => index.get(file), save: () => index.save() };
}
// Running and terminal files describe the same launch; the terminal copy wins.
// A corrupt or unreadable history is unknown, not evidence of zero prior rounds.
function roundRecords(input, deps) {
  if (Object.hasOwn(deps, 'launchRecords')) {
    return Array.isArray(deps.launchRecords) ? deps.launchRecords : null;
  }
  const byId = new Map();
  let read = false;
  for (const root of runtimeRoots(input, deps)) {
    let files;
    try { files = fs.readdirSync(root); read = true; } catch { return null; }
    const records = files.filter(f => f.endsWith('.running.json') || f.endsWith('.terminal.json'));
    const index = roundIndex(root, records, deps);
    let known = true;
    try {
      for (const suffix of ['.running.json', '.terminal.json']) {
        for (const file of records.filter(f => f.endsWith(suffix)).sort()) {
          const r = index.fact(file);
          if (r === undefined) { known = false; break; }
          if (r === null) continue;
          byId.set(r.wrapperLaunchId || `${r.name}@${r.startedAt}`, r);
        }
        if (!known) break;
      }
    } finally { index.save(); }
    if (!known) return null;
  }
  return read ? [...byId.values()] : null;
}
// The facts at the start of this round. Explicit scope wins for every role;
// only readers may recover scope from commits, never from the branch base.
function round(input, descriptor, repo, role, deps = {}) {
  const { stream, unknown } = names(input, deps);
  const at = Date.parse(input.startedAt || (typeof deps.now === 'function' ? deps.now() : deps.now) || new Date().toISOString());
  const records = !stream || unknown.length && stream !== input.stream || !Number.isFinite(at) ? null : roundRecords(input, deps);
  const matching = records?.filter(r => r?.stream === stream) || [];
  const invalid = matching.some(r => {
    const recordedRole = r.taskFrame?.role || r.role;
    return !Number.isFinite(Date.parse(r.startedAt)) || (recordedRole !== 'author' && !dimensions.roleDimension(recordedRole));
  });
  const earlier = matching.filter(r => Number.isFinite(Date.parse(r.startedAt)) && Date.parse(r.startedAt) < at)
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || String(a.name).localeCompare(String(b.name)));
  // De-duplicate injected snapshots too, using the same identity as on disk.
  const unique = [...new Map(earlier.map(r => [r.wrapperLaunchId || `${r.name}@${r.startedAt}`, r])).values()];
  const priorRounds = records !== null && matching.length && !invalid ? unique.filter(r => AUTHOR.has(r.taskFrame?.role || r.role)).length : null;
  const declared = descriptor.spec?.writeSet ? descriptor.spec.writeSet.flatMap(c => c.paths) : descriptor.paths;
  let paths = declared !== undefined ? roundPaths(declared) : null;
  if (declared === undefined && READER.has(role) && records !== null && !invalid && SHA.test(repo?.head || '')) {
    const previous = [...unique].reverse().find(r => SHA.test(r.taskFrame?.head || r.head || '') && (r.taskFrame?.head || r.head) !== repo.head);
    if (previous) {
      const from = previous.taskFrame?.head || previous.head;
      try {
        paths = roundPaths(gitPaths(input.worktree, ['log', '--first-parent', '--no-merges', '--no-renames', '--format=', '--name-only', '-z', `${from}..${repo.head}`, '--'], deps.run)
          .filter(Boolean));
      } catch { /* Missing commit or unreadable repository leaves scope unknown. */ }
    }
  }
  return { paths, priorRounds, openQuestions: descriptor.spec?.openQuestions ?? null };
}
function journalError(source, message = 'lineage-journal-unreadable') {
  return Object.assign(Error(message), { code: 'lineage-journal-unreadable', sources: [source] });
}

// Inventory and bytes come from the same commit, including journals inherited
// from parents. Read the blobs in one Git process for the full journal corpus.
function journalsAt(root, head, run) {
  const directory = '.ai/worklog';
  const ownGitEnv = { GIT_NO_REPLACE_OBJECTS: '1' };
  const tree = gitResult(root, ['ls-tree', '-r', '-z', head, '--', directory], run, { ownGitEnv });
  if (tree.error || tree.status !== 0 || typeof tree.stdout !== 'string') throw journalError(directory);
  const files = [];
  let entries;
  try { entries = gitFields(tree.stdout); } catch { throw journalError(directory); }
  for (const entry of entries.filter(Boolean)) {
    const tab = entry.indexOf('\t');
    if (tab < 0) throw journalError(directory);
    const file = entry.slice(tab + 1);
    if (file === directory) throw journalError(directory);
    if (!/^\.ai\/worklog\/(?!README\.md$)[^/]+\.md$/.test(file)) continue;
    const blob = /^(?:100644|100755) blob ([a-f0-9]{40})$/.exec(entry.slice(0, tab));
    if (!blob) throw journalError(file);
    files.push({ file, oid: blob[1] });
  }
  if (!files.length) return new Map();

  const batch = gitResult(root, ['cat-file', '--batch'], run, {
    ownGitEnv, input: files.map(({ oid }) => `${oid}\n`).join(''), encoding: null, maxBuffer: 64 * 1024 * 1024
  });
  if (batch.error || batch.status !== 0 || !Buffer.isBuffer(batch.stdout)) throw journalError(directory);
  const bytes = batch.stdout, decoder = new TextDecoder('utf-8', { fatal: true });
  const journals = new Map();
  let offset = 0;
  for (const { file, oid } of files) {
    const end = bytes.indexOf(10, offset);
    if (end < 0) throw journalError(file);
    const header = /^([a-f0-9]{40}) blob (\d+)$/.exec(bytes.toString('ascii', offset, end));
    const size = header ? Number(header[2]) : NaN;
    const start = end + 1;
    if (header?.[1] !== oid || !Number.isSafeInteger(size) || bytes[start + size] !== 10) throw journalError(file);
    try { journals.set(file, decoder.decode(bytes.subarray(start, start + size))); }
    catch { throw journalError(file); }
    offset = start + size + 1;
  }
  if (offset !== bytes.length) throw journalError(directory);
  return journals;
}

module.exports = { names, branchBase, coupled, lineage, round, packageRoots, packageHistory, journalFamilies, lineageJoin };
