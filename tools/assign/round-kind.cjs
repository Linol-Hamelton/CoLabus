'use strict';
// The kind of a round as a declared, checked fact of a launch (an owner rule of the assignment layer on the round kind and the change
// volume). The launcher declares it (--round-kind) or the task file states it in its one fixed place: the FIRST LINE of the task text is
// exactly `Round-Kind: KIND`. Nothing stands before the first line, so no example of any
// form (fence, comment, quote, HTML element, code span) can occupy it; every other line that names Round-Kind is ignored and reported
// as ignored (declaration). The operator writes the line with place(), after every other edit of the task text. Nothing is read
// from task prose. A kind that is not declared is unknown and the launch is treated as work (fail closed: never cheaper
// by default). A declared kind is checked against what can be checked before the launch; a mismatch is a named reason and the
// launch is treated as work. The volume is an estimate known before the launch, never the real change:
//   evidence    the tree has no change (the caller leaves out its operational session files); estimate 0 files
//   merge-data  every conflict of git merge-tree with the merge ref is a data or derived file; estimate the conflict count
//   merge-docs  every conflict is a document; estimate the conflict count
//   docs        every declared path of the task is a document; estimate the declared path count
//   pin-review  every declared path is the reader pin file or a review report (an owner rule of the assignment layer: the review of
//               reader pins may go to cheap and free models); estimate the declared path count; no tier of its own
//   fix, work   no discount; fix keeps the declared path count as its estimate when paths are declared
// No estimate (no merge ref, no declared path, an unreadable tree) is unknown: no discount.
const KINDS = Object.freeze(['evidence', 'merge-data', 'merge-docs', 'docs', 'pin-review', 'fix', 'work']);
const PIN_REVIEW = /^(?:tools\/archive\/corpus-readers\.json|docs\/reviews\/[^/]+\.md)$/;
const DOC = /\.(?:md|txt|rst)$/i;
const DATA = /\.(?:json|jsonl|csv|tsv|ya?ml)$/i;
const LINE = /^Round-Kind:[ \t]*([a-z-]+)[ \t]*$/;
const mentions = line => line.toLowerCase().includes('round-kind');
const norm = p => String(p).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');

// The declaration of a task text by its position: the first line, and only the first line, declares. The answer
// names the kind (null when the first line is no declaration; 'invalid' for a value outside the closed list) and the 1-based numbers
// of every other line that names Round-Kind in any spelling: those lines are ignored, whatever form they stand in, and the caller
// reports them. A line that only looks like the declaration (another case, a space before it, a mark after it) declares nothing.
function declaration(text = '') {
  const lines = String(text).split(/\r?\n/);
  const m = LINE.exec(lines[0]);
  const ignored = [];
  lines.forEach((line, i) => { if ((i > 0 || !m) && mentions(line)) ignored.push(i + 1); });
  return { kind: m ? (KINDS.includes(m[1]) ? m[1] : 'invalid') : null, ignored };
}
// The declared kind: the launcher's value first, else the declaration in the fixed place of the task text. A value outside the
// closed list is invalid (a named mismatch), never a guess.
function declared(value, text = '') {
  if (typeof value === 'string' && value) return KINDS.includes(value) ? value : 'invalid';
  return declaration(text).kind;
}
// The operator's writer of the declaration: the task text with its first line set to `Round-Kind: KIND` (a declaration already in
// the place is replaced, never doubled). Called after every other edit of the text, since a line put above it moves it out of the place.
function place(text, kind) {
  if (!KINDS.includes(kind)) throw new Error(`round-kind: ${kind} is not in the closed list`);
  const body = String(text);
  const rest = LINE.test(body.split(/\r?\n/)[0]) ? body.replace(/^[^\n]*(?:\n|$)/, '') : body;
  return `Round-Kind: ${kind}\n${rest}`;
}
// facts: { status: changed paths of the tree (tracked and untracked; the caller removes its operational session files) or null, conflicts: conflicted paths of the merge or
// null, declaredPaths: the task's declared paths or null, derived: an optional Set of derived outputs the caller knows;
// without it only data files fit a data merge, and a conflicted generated document makes the round work }.
function check(kind, facts = {}) {
  const out = (k, state, reason, volume = null) => ({ declared: kind, kind: k, check: state, reason, volume });
  if (kind === null || kind === undefined) return out('work', 'undeclared', 'round-kind-undeclared');
  if (kind === 'invalid') return { ...out('work', 'mismatch', 'round-kind-not-in-closed-list'), declared: 'invalid' };
  const paths = Array.isArray(facts.declaredPaths) && facts.declaredPaths.length ? facts.declaredPaths.map(norm) : null;
  if (kind === 'work') return out('work', 'ok', null, paths ? { files: paths.length, basis: 'declared-paths' } : null);
  if (kind === 'evidence') {
    if (!Array.isArray(facts.status)) return out('work', 'unchecked', 'round-kind-tree-unknown');
    const code = facts.status.map(norm);
    return code.length ? out('work', 'mismatch', 'round-kind-evidence-tree-changed') : out('evidence', 'ok', null, { files: 0, basis: 'worktree-status' });
  }
  if (kind === 'merge-data' || kind === 'merge-docs') {
    if (!Array.isArray(facts.conflicts)) return out('work', 'unchecked', 'round-kind-merge-ref-unknown');
    const derived = facts.derived || new Set();
    const fits = kind === 'merge-docs' ? p => DOC.test(p) : p => DATA.test(p) || derived.has(p.toLowerCase());
    const conflicts = facts.conflicts.map(norm);
    return conflicts.every(fits) ? out(kind, 'ok', null, { files: conflicts.length, basis: 'merge-tree-conflicts' })
      : out('work', 'mismatch', kind === 'merge-docs' ? 'round-kind-merge-conflict-not-document' : 'round-kind-merge-conflict-outside-data');
  }
  if (kind === 'docs') {
    if (!paths) return out('work', 'unchecked', 'round-kind-paths-undeclared');
    return paths.every(p => DOC.test(p)) ? out('docs', 'ok', null, { files: paths.length, basis: 'declared-paths' })
      : out('work', 'mismatch', 'round-kind-docs-path-not-document');
  }
  if (kind === 'pin-review') {
    if (!paths) return out('work', 'unchecked', 'round-kind-paths-undeclared');
    return paths.every(p => PIN_REVIEW.test(p)) ? out('pin-review', 'ok', null, { files: paths.length, basis: 'declared-paths' })
      : out('work', 'mismatch', 'round-kind-pin-review-path-outside-pins');
  }
  // fix: a bounded fix of named findings; no discount, its declared paths are the estimate.
  return paths ? out('fix', 'ok', null, { files: paths.length, basis: 'declared-paths' }) : out('work', 'unchecked', 'round-kind-paths-undeclared');
}
// The checkable facts of a worktree: its changed paths, and the conflict list of a merge with mergeRef (git merge-tree
// --write-tree --name-only: exit 0 clean, exit 1 conflicted; anything else unknown). run is spawnSync's signature.
function treeFacts(worktree, mergeRef, run = require('node:child_process').spawnSync) {
  const git = args => run('git', ['-C', worktree, ...args], { encoding: 'utf8', windowsHide: true, timeout: 20000, maxBuffer: 8 * 1024 * 1024,
    env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
  let status = null, conflicts = null;
  try {
    const r = git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    if (!r.error && r.status === 0) {
      const parts = String(r.stdout || '').split('\0').filter(Boolean);
      status = [];
      for (let i = 0; i < parts.length; i++) {
        status.push(parts[i].slice(3));
        if (/^[RC]/.test(parts[i])) i++; // a rename names its source next
      }
    }
  } catch { status = null; }
  if (typeof mergeRef === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/@-]{0,199}$/.test(mergeRef)) {
    try {
      const r = git(['merge-tree', '--write-tree', '--name-only', 'HEAD', mergeRef]);
      if (!r.error && (r.status === 0 || r.status === 1)) {
        const lines = String(r.stdout || '').split('\n');
        const end = lines.indexOf('', 1);
        conflicts = r.status === 0 ? [] : lines.slice(1, end === -1 ? lines.length : end).filter(Boolean);
      }
    } catch { conflicts = null; }
  }
  return { status, conflicts };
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
  try { r = git(['log', '--format=', '--name-only', '-z', '--diff-merges=first-parent', `${moved[1]}..${moved[2]}`]); } catch { return null; }
  if (!r || r.error || r.status !== 0) return null;
  const files = [...new Set(String(r.stdout || '').split('\0').map(s => s.trim()).filter(Boolean).map(norm))];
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
module.exports = { KINDS, declaration, declared, place, check, treeFacts, evidenceRound, evidenceOnly, roundJournals };

// node tools/assign/round-kind.cjs place TASK-FILE KIND: the operator's task writer puts the declaration in its place, in the file.
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  const [verb, file, kind] = process.argv.slice(2);
  if (verb !== 'place' || !file || !kind) { process.stderr.write('usage: node tools/assign/round-kind.cjs place TASK-FILE KIND\n'); process.exit(2); }
  const fs = require('node:fs');
  try { fs.writeFileSync(file, place(fs.readFileSync(file, 'utf8'), kind), 'utf8'); }
  catch (e) { process.stderr.write(`${e.message}\n`); process.exit(2); }
  process.stdout.write(`Round-Kind: ${kind} placed on line 1 of ${file}\n`);
}
