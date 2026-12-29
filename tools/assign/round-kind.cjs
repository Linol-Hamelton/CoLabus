'use strict';
// The kind of a round as a declared, checked fact of a launch (an owner rule of the assignment layer on the round kind). The
// launcher declares it (--round-kind) or the task file states it in its one fixed place: the FIRST LINE of the task text is
// exactly `Round-Kind: KIND`. Nothing stands before the first line, so no example of any
// form (fence, comment, quote, HTML element, code span) can occupy it; every other line that names Round-Kind is ignored and reported
// as ignored (declaration). The operator writes the line with place(), after every other edit of the task text. Nothing is read
// from task prose. A kind that is not declared is unknown and the launch is treated as work (fail closed: never cheaper
// by default). A declared kind is a claim. It becomes the kind of the launch only through effective(), the one rule of a
// discount: the list that defines the kind names at least one path, and that list, the stated scope and the whole measured
// change of the round (measuredChange) hold only what the kind names (PROOFS). Anything else is a named reason and the launch is
// treated as work. The length of the list that proved a kind stays in the record as a note (volume); no tier reads a count of
// files (the tier rule asks proven() and nothing else).
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { maskMarkdown } = require('../../.ai/bin/lib/text-safe.cjs');
const KINDS = Object.freeze(['evidence', 'merge-data', 'merge-docs', 'docs', 'pin-review', 'fix', 'work']);
const PIN_REVIEW = /^(?:tools\/archive\/corpus-readers\.json|docs\/reviews\/[^/]+(?:\.md|-(?:reader-pin|pin-review)\.json))$/;
const DOC = /\.(?:md|txt|rst)$/i;
const DATA = /\.(?:json|jsonl|csv|tsv|ya?ml)$/i;
// A session file of a round: a journal (a Markdown file of the worklog folder) or a file of the runtime folder, as git or the
// scope of a task names it (a path, an entry or a mask under one of the two folders, never a step back out of it). A file of
// another type beside the journals is no session file.
const SESSION = /^\.ai\/(?:worklog\/(?!README\.md$)[^/]+\.md|runtime\/[^/]+(?:\/[^/]+)*)$/;
const session = p => SESSION.test(p) && !p.split('/').some(part => part === '..' || part === '.');
const LINE = /^Round-Kind:[ \t]*([a-z-]+)[ \t]*$/;
const mentions = line => line.toLowerCase().includes('round-kind');
const norm = p => String(p).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

// The declaration of a task text by its position: the first line, and only the first line, declares. The answer
// names the kind (null when the first line is no declaration; 'invalid' for a value outside the closed list) and the 1-based numbers
// of every other line that names Round-Kind in any spelling: those lines are ignored, whatever form they stand in, and the caller
// reports them. A line that only looks like the declaration (another case, a space before it, a mark after it) declares nothing.
function declaration(text = '') {
  // Only physical line one can declare. LINE itself excludes indentation and fence delimiters.
  const source = String(text).replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  if (maskMarkdown(source.replace(/^\uFEFF/, ' ')).lines[0]?.masked) lines[0] = '';
  const m = LINE.exec(lines[0]);
  const ignored = [];
  String(text).split(/\r?\n/).forEach((line, i) => { if ((i > 0 || !m) && mentions(line)) ignored.push(i + 1); });
  return { kind: m ? (KINDS.includes(m[1]) ? m[1] : 'invalid') : null, ignored };
}
// The declared kind: the launcher's value, or the declaration in the fixed place of the task text, or both when they name one
// kind. A value outside the closed list is invalid (a named mismatch), never a guess. A launcher value and a first line that
// name different kinds are two declarations: neither is taken ('twice', a named mismatch), whichever of them is the cheaper.
function declared(value, text = '') {
  const line = declaration(text).kind;
  if (typeof value !== 'string' || !value) return line;
  if (!KINDS.includes(value)) return 'invalid';
  return line === null || line === value ? value : 'twice';
}
// The operator's writer of the declaration: the task text with its first line set to `Round-Kind: KIND` (a declaration already in
// the place is replaced, never doubled). Called after every other edit of the text, since a line put above it moves it out of the place.
function place(text, kind) {
  if (!KINDS.includes(kind)) throw new Error(`round-kind: ${kind} is not in the closed list`);
  const body = String(text);
  const rest = LINE.test(body.split(/\r?\n/)[0]) ? body.replace(/^[^\n]*(?:\n|$)/, '') : body;
  return `Round-Kind: ${kind}\n${rest}`;
}
// The proofs, one row per kind that can be claimed: the kind's own list, the positive proof, and the one class of paths the kind
// allows. An empty list defines no kind: a merge without a conflicted path is no merge round, a scope that names no path cannot
// be judged, and a tree without a change is what every ordinary launch shows.
//   kind        its own list   read from                                    the class of its paths
//   evidence    statedPaths    the scope the task text itself states        session files
//   merge-data  conflicts      git merge-tree with the merge ref            data files by their extension
//   merge-docs  conflicts      git merge-tree with the merge ref            documents by their extension
//   docs        declaredPaths  the scope of the task; with none stated,     documents
//                              the measured change
//   pin-review  declaredPaths  the same                                     the reader pin file and review reports (no tier of its own: the role
//                                                                           rules read the kind)
//   fix         declaredPaths  the same                                     any (no discount, so nothing else is asked)
// The set a kind is judged on is its own list, the scope the task states and every path of the measured change of the round
// (measuredChange: the branch from its base, the index, the working tree, the untracked files, both paths of a rename). Every
// path of the set has the class of the kind, else the kind does not stand and the reason names the list and the first such path.
// So a stated scope only adds paths and never takes one away: a path of the measured change outside the stated scope refuses the
// kind too, whatever its class. A scope that contradicts itself and a refused descriptor (refused) prove nothing. A list that
// was not read proves nothing: no merge ref, a ref git refuses, no stated scope, a base or a tree git did not answer for; the
// part that was read (seen) still names a path that refuses the kind. work needs no proof and has no discount.
// A stated mask is judged as it is written: a mask that ends in .md matches documents only, a mask of a whole folder matches any
// file and proves no kind. derived is an optional Set of derived outputs a caller may hand in; the launch frame hands none, so in
// a launch only data files fit a data merge and a conflicted generated document makes the round work.
const document = () => p => DOC.test(p);
const PROOFS = Object.freeze({
  evidence: Object.freeze({ list: 'statedPaths', basis: 'declared-paths', fits: () => session, changed: 'round-kind-evidence-tree-changed',
    unread: 'round-kind-paths-undeclared', absent: 'round-kind-paths-undeclared', other: 'round-kind-evidence-scope-outside-session' }),
  'merge-data': Object.freeze({ list: 'conflicts', basis: 'merge-tree-conflicts', fits: facts => p => DATA.test(p) || Boolean(facts.derived && facts.derived.has(p.toLowerCase())),
    changed: 'round-kind-merge-branch-path-outside-data', stated: 'round-kind-merge-scope-outside-data',
    unread: 'round-kind-merge-ref-unknown', absent: 'round-kind-merge-without-conflict', other: 'round-kind-merge-conflict-outside-data' }),
  'merge-docs': Object.freeze({ list: 'conflicts', basis: 'merge-tree-conflicts', fits: document,
    changed: 'round-kind-merge-branch-path-not-document', stated: 'round-kind-merge-scope-not-document',
    unread: 'round-kind-merge-ref-unknown', absent: 'round-kind-merge-without-conflict', other: 'round-kind-merge-conflict-not-document' }),
  docs: Object.freeze({ list: 'declaredPaths', basis: 'declared-paths', fits: document, changed: 'round-kind-docs-branch-path-not-document',
    unread: 'round-kind-paths-undeclared', absent: 'round-kind-paths-undeclared', other: 'round-kind-docs-path-not-document' }),
  'pin-review': Object.freeze({ list: 'declaredPaths', basis: 'declared-paths', fits: () => p => PIN_REVIEW.test(p), changed: 'round-kind-pin-review-branch-path-outside-pins',
    unread: 'round-kind-paths-undeclared', absent: 'round-kind-paths-undeclared', other: 'round-kind-pin-review-path-outside-pins' }),
  fix: Object.freeze({ list: 'declaredPaths', basis: 'declared-paths', fits: () => () => true,
    unread: 'round-kind-paths-undeclared', absent: 'round-kind-paths-undeclared', other: 'round-kind-paths-undeclared' }),
});
// Is the list that defines a kind there: at least one path, for every kind.
const present = length => length > 0;
// Match the declared path as written, without expanding it against a host checkout.
function matches(entry, file) {
  if (!/[*?]/.test(entry)) return entry.toLowerCase() === file.toLowerCase();
  const pattern = entry.replace(/\*\*\/?|\*|\?|[.+^$()|{}[\]\\]/g, token => {
    if (token === '**/') return '(?:.*/)?';
    if (token === '**') return '.*';
    if (token === '*') return '[^/]*';
    if (token === '?') return '[^/]';
    return '\\' + token;
  });
  return new RegExp('^' + pattern + '$', 'i').test(file);
}
// The one rule of a discount: the claimed kind and the measured facts in, the effective kind with its reason out. Every kind
// goes through it. facts: { change: the paths of the whole measured change or null when a part of it was not read, seen: the part that
// was read, conflicts: the conflicted paths of the merge as git gave them or null, statedPaths: the scope entries the task text
// states or null, declaredPaths: every entry the task states (its scope, its write set, the paths of a plan) when all of them are valid,
// or null, refused: the task or its descriptor was refused, derived }. A measured list is data and is read as it is; a declared or
// stated path is brought to the repository form.
function effective(claimed, facts = {}) {
  // path is the first path that refused the kind, beside the reason; a record of a launch keeps the reason alone.
  const out = (k, state, reason, volume = null, at) => ({ declared: claimed, kind: k, check: state, reason, volume, ...(at === undefined ? {} : { path: at }) });
  if (claimed === null || claimed === undefined) return out('work', 'undeclared', 'round-kind-undeclared');
  if (claimed === 'twice') return { ...out('work', 'mismatch', 'round-kind-declared-twice'), declared: 'invalid' };
  if (!KINDS.includes(claimed)) return { ...out('work', 'mismatch', 'round-kind-not-in-closed-list'), declared: 'invalid' };
  const read = name => {
    const list = facts[name];
    if (!Array.isArray(list) || !list.every(p => typeof p === 'string')) return null;
    return name === 'change' || name === 'conflicts' ? list : (list.length ? list.map(norm) : null);
  };
  if (claimed === 'work') {
    const paths = read('declaredPaths');
    return out('work', 'ok', null, paths ? { files: paths.length, basis: 'declared-paths' } : null);
  }
  const proof = PROOFS[claimed], fits = proof.fits(facts);
  const change = read('change'), seen = change || read('seen') || [];
  const stated = [...new Set([...(read('statedPaths') || []), ...(read('declaredPaths') || [])])];
  // A round whose task states no scope is judged by what it changed alone.
  const unstated = proof.list === 'declaredPaths' && (facts.statedPaths ?? facts.declaredPaths ?? null) === null && seen.length > 0;
  const own = unstated ? seen : read(proof.list);
  if (!own) return out('work', 'unchecked', proof.unread);
  if (!present(own.length)) return out('work', 'mismatch', proof.absent);
  for (const [list, reason] of [[unstated ? [] : own, proof.other], [stated, proof.stated || proof.other], [seen, proof.changed]]) {
    const at = list.find(p => !fits(p));
    if (at !== undefined) return out('work', 'mismatch', reason, null, at);
  }
  if (proof.changed) {
    const outside = stated.length ? seen.find(p => !stated.some(entry => matches(entry, p))) : undefined;
    if (outside !== undefined) return out('work', 'mismatch', 'round-kind-change-outside-scope', null, outside);
    if (facts.refused) return out('work', 'unchecked', 'round-kind-task-refused');
    if (!change) return out('work', 'unchecked', 'round-kind-tree-unknown');
  }
  return out(claimed, 'ok', null, { files: own.length, basis: unstated ? 'measured-change' : proof.basis });
}
// What the tier rule asks about a checked kind: does it carry its proof. measured is the length of the list that proved it, as
// effective() wrote it into the record (null: no list was read). A record that holds a kind without its list, or over an empty
// list (a record written before this rule), proves nothing.
function proven(kind, measured) {
  return Object.hasOwn(PROOFS, kind) && Number.isSafeInteger(measured) && present(measured);
}
// Paths from Git are data. Every path list this layer takes from Git is asked for in the NUL form of the command (-z) and
// cut here and nowhere else: at NUL and at nothing else, so a name is the bytes Git holds. No answer is read from a line, where
// Git writes a name with a quote, a backslash or a byte outside ASCII inside quotes with escapes. The fields come as Git wrote
// them: nothing is trimmed, unquoted or changed, and only the empty field after the last NUL is dropped.
function gitFields(stdout) {
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout ?? '');
  if (text && !text.endsWith('\0')) throw Error('git-list-incomplete');
  const fields = text.split('\0');
  if (fields[fields.length - 1] === '') fields.pop();
  return fields;
}
// The change records of git, one per change: the letters of the change and every path it names. One reader for the two answers that
// hold them in the NUL form: git status --porcelain=v1 ('status': two letters, a space and the path) and git diff --raw or
// --name-status ('diff': a field that ends in the letter of the change, then the path). A rename and a copy name two paths, the
// new one and the source, in either column of git status; both belong to the change. An answer of another form is null.
const STATUS_RECORD = /^([ MTADRCU?!]{2}) ([^]+)$/;
const DIFF_RECORD = /^(?::\d{6} \d{6} [0-9a-f]+ [0-9a-f]+ )?([A-Z])\d{0,3}$/;
function changeRecords(stdout, form, modes = false) {
  let fields;
  try { fields = gitFields(stdout); } catch { return null; }
  const records = [];
  while (fields.length) {
    const m = (form === 'status' ? STATUS_RECORD : DIFF_RECORD).exec(fields.shift());
    if (!m) return null;
    const count = /[RC]/.test(m[1]) ? 2 : 1, paths = form === 'status' ? [m[2]] : [];
    paths.push(...fields.splice(0, count - paths.length));
    if (paths.length !== count || paths.includes('')) return null;
    const row = { code: m[1], paths };
    if (modes && form === 'diff' && m[0].startsWith(':')) {
      const [old, mode] = m[0].split(' ');
      row.oldMode = old.slice(1);
      row.newMode = mode;
    }
    records.push(row);
  }
  return records;
}
// The measured change of a round, the one list of its changed paths: every path git names between each base and the head, in the
// index, in the working tree and untracked, both paths of a rename or a copy. A record leaves the set only as a whole and only
// when every path it names is a session file: a file moved into the journals, or a journal moved out of them, is a change of both
// places. The answer is { records, paths, whole }: whole is false when no base is known, or when git did not answer or answered in
// another form, and the paths are then only a part of the change. No setting of the user changes the answer: each question states its
// own rename detection. run is spawnSync's signature.
function measuredChange(worktree, bases, run = spawnSync, candidate = null) {
  const known = [...new Set((bases || []).filter(Boolean))], records = [];
  let whole = known.length > 0 && bases.every(Boolean);
  const add = (form, args) => {
    const answer = ask(worktree, args, run), found = answer === null ? null : changeRecords(answer, form, candidate !== null);
    if (found) records.push(...found); else whole = false;
  };
  for (const base of known) add('diff', ['diff', '--raw', '-z', '-M', '-C', '--no-ext-diff', '--no-relative', '--ignore-submodules=none', base, candidate ?? 'HEAD', '--']);
  // A fixed pair of commits excludes the local index and working tree.
  if (candidate === null) {
    add('status', ['-c', 'status.renames=copies', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  }
  return { records, paths: [...new Set(records.filter(r => !r.paths.every(session)).flatMap(r => r.paths))], whole };
}
// The tracked files git was told not to look at (assume-unchanged, skip-worktree): status and diff say nothing about them whatever
// they hold, so that silence is no answer and a claim counts each of them as changed. A file a sparse checkout left out is not
// there and cannot have changed. null: git did not answer.
function unwatchedFiles(worktree, run = spawnSync) {
  const answer = ask(worktree, ['ls-files', '-v', '-z'], run), out = [];
  if (answer === null) return null;
  let fields;
  try { fields = gitFields(answer); } catch { return null; }
  for (const field of fields) {
    const m = /^([A-Za-z?]) ([^]+)$/.exec(field);
    if (!m) return null;
    if (/[a-rt-z]/.test(m[1]) || /s/i.test(m[1]) && fs.existsSync(path.join(worktree, m[2]))) out.push(m[2]);
  }
  return out;
}
// One question to git about a worktree: its answer, or null when git did not give one.
function ask(worktree, args, run) {
  try {
    const r = run('git', ['-C', worktree, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 64 * 1024 * 1024,
      env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
    return r && !r.error && r.status === 0 ? r.stdout : null;
  } catch { return null; }
}
// The checkable facts of a claim: the measured change of the round from its bases with the files git does not look at (change, or
// null when a part of it was not read; seen is the part that was), and the conflict list of a merge with mergeRef (git
// merge-tree --write-tree --name-only -z: exit 0 clean, exit 1 conflicted; anything else unknown). An answer counts only when its first
// field is the tree git wrote: git also ends with 1 when it refuses the ref (a name it does not know, something that is no
// commit) and then writes no tree, so that answer is unknown and never an empty list of conflicts. The conflicted paths are the
// fields after the tree up to the empty field that begins the messages of git. run is spawnSync's signature.
function treeFacts(worktree, mergeRef, run = spawnSync, bases = []) {
  const git = args => run('git', ['-C', worktree, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024,
    env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
  const measured = measuredChange(worktree, bases, run), unwatched = unwatchedFiles(worktree, run);
  const seen = [...new Set([...measured.paths, ...(unwatched || []).filter(p => !session(p))])];
  let conflicts = null;
  if (typeof mergeRef === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,199}$/.test(mergeRef)) {
    try {
      const r = git(['merge-tree', '--write-tree', '--name-only', '-z', 'HEAD', mergeRef]);
      const fields = gitFields(r.stdout);
      if (!r.error && (r.status === 0 || r.status === 1) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(fields[0] || '')) {
        const end = fields.indexOf('', 1);
        conflicts = r.status === 0 ? [] : fields.slice(1, end === -1 ? fields.length : end);
      }
    } catch { conflicts = null; }
  }
  return { change: measured.whole && unwatched ? seen : null, seen, conflicts };
}
// An evidence round, checked after the round (an owner rule of the assignment layer: an evidence round
// changes only journals): its launch record states the checked kind evidence, it ended DONE with exit 0, and every commit it made
// (the launcher's agent-committed note, whose head-before is the launch head; each commit read on its own, a merge against its first
// parent, so a change undone inside the round still counts) changes only session journals (journal(path), the predicate of the
// lineage reader that calls). The answer is the range of the round and the journals it wrote, or null: no note, another head, any
// other file, a git answer that cannot be read, no predicate - no evidence round, and its family stays an author (fail closed).
// git(args) -> { status, stdout } is spawnSync's result.
const COMMITTED = /(?:^|; )agent-committed head-before=([0-9a-f]{40}|[0-9a-f]{64}) head-after=([0-9a-f]{40}|[0-9a-f]{64}) refs-changed=/;
function evidenceRound(record, git, journal) {
  const rk = record?.taskFrame?.roundKind;
  if (!rk || rk.kind !== 'evidence' || rk.check !== 'ok' || record.status !== 'DONE' || record.exitCode !== 0 || typeof git !== 'function'
      || typeof journal !== 'function') return null;
  const moved = COMMITTED.exec(typeof record.note === 'string' ? record.note : '');
  if (!moved || moved[1] !== record.head || moved[1] === moved[2]) return null;
  let r;
  // Without rename detection a moved file is named at both of its places; with it the log names only the new one.
  try { r = git(['log', '--format=', '--name-only', '-z', '--no-renames', '--diff-merges=first-parent', `${moved[1]}..${moved[2]}`]); } catch { return null; }
  if (!r || r.error || r.status !== 0) return null;
  let files;
  try { files = [...new Set(gitFields(r.stdout).filter(Boolean))]; } catch { return null; }
  return files.length > 0 && files.every(p => journal(p) === true) ? { before: moved[1], after: moved[2], journals: files } : null;
}
const evidenceOnly = (record, git, journal) => evidenceRound(record, git, journal) !== null;
// The journals an evidence round alone wrote: every commit at the selected head that touches the journal lies in the range. A
// journal that another round also changed, or a git answer that cannot be read, stays a journal of authors (fail closed).
function roundJournals(round, git, head = 'HEAD') {
  const revs = args => {
    try { const r = git(args); return r && !r.error && r.status === 0 ? String(r.stdout || '').split(/\s+/).filter(Boolean) : null; } catch { return null; }
  };
  return (round?.journals || []).filter(j => {
    const all = revs(['rev-list', head, '--', j]), own = revs(['rev-list', `${round.before}..${round.after}`, '--', j]);
    return Boolean(all && own && own.length && all.length === own.length && all.every(c => own.includes(c)));
  });
}
module.exports = { KINDS, PROOFS, session, declaration, declared, place, effective, check: effective, proven, gitFields, changeRecords, measuredChange, treeFacts, evidenceRound, evidenceOnly, roundJournals };

// node tools/assign/round-kind.cjs place TASK-FILE KIND: the operator's task writer puts the declaration in its place, in the file.
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  const [verb, file, kind] = process.argv.slice(2);
  if (verb !== 'place' || !file || !kind) { process.stderr.write('usage: node tools/assign/round-kind.cjs place TASK-FILE KIND\n'); process.exit(2); }
  try { fs.writeFileSync(file, place(fs.readFileSync(file, 'utf8'), kind), 'utf8'); }
  catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }
  process.stdout.write(`Round-Kind: ${kind} placed on line 1 of ${file}\n`);
}
