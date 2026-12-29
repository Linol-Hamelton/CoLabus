'use strict';
// An author outcome is independent of the client's process exit status.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { closedGitEnv } = require('../../../.ai/bin/repo-paths.cjs');
const { datedSections } = require('../../../.ai/bin/lib/entry-text.cjs');
const { readFileGuarded } = require('../../../.ai/bin/lib/path-safe.cjs');
const JOURNAL = /^\.ai\/worklog\/([a-z0-9][a-z0-9-]{1,80})\.md$/;
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
// The caller's GIT_* location variables never choose the repository: the closed environment of the shared helper.
function repositoryEnv(parent = process.env) {
  return closedGitEnv(parent);
}
function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024, env: closedGitEnv() });
  if (r.error || r.status !== 0) throw Error('git-facts-unavailable');
  return r.stdout;
}
// A started round with commits, a fresh receipt of this attempt on its head and a clean tree is done whatever its end token
// says; the token is an auxiliary signal. A seat without one of the three keeps its class below, a DONE token too (sed3 F-1).
function classify({ marker, commits, evidence, refusal, clean }) {
  if (!refusal && clean === true && evidence?.ok === true && Array.isArray(commits) && commits.length !== 0) return { class: 'done', failureClass: null, ...(marker === 'DONE' ? {} : { basis: 'facts' }) };
  if (marker === 'BLOCKED') return { class: 'blocked', failureClass: 'seat-end-blocked' };
  if (refusal) return { class: 'refused', failureClass: 'seat-end-refused', refusal };
  if (marker === 'AMBIGUOUS') return { class: 'refused', failureClass: 'seat-end-refused', refusal: 'AUTHOR_END_AMBIGUOUS' };
  if (marker || !Array.isArray(commits) || commits.length > 0) return { class: 'partial', failureClass: 'seat-end-partial' };
  return { class: 'no-work', failureClass: 'seat-end-no-work' };
}
function headerOnly(root, record) {
  if (!record.startsWith('?? ')) return false;
  const rel = record.slice(3);
  if (!JOURNAL.test(rel)) return false;
  const r = readFileGuarded(root, path.join(root, rel), { maxBytes: 200 * 1024 });
  if (!r.ok) return false;
  const text = r.bytes.toString('utf8');
  return datedSections(text).length === 0 && !/^##[ \t]/m.test(text) &&
    !/^(?:Agent|Action|Result|Next step|Open|Evidence):/m.test(text);
}
function roundJournals(root, start, tracked) {
  const merges = git(root, ['rev-list', '--first-parent', '--merges', '--parents', `${start}..HEAD`]);
  for (const merge of merges.trim().split('\n').filter(Boolean)) {
    for (const parent of merge.split(' ').slice(2)) {
      const delta = new Set(git(root, ['diff', '--no-renames', '--name-only', '-z', parent, '--', '.ai/worklog']).split('\0'));
      tracked = tracked.filter(p => delta.has(p));
    }
  }
  return tracked;
}
function facts(base) {
  try {
    const before = base.seatPersistenceBefore;
    if (!before || before.error || !before.head) throw Error('baseline-unavailable');
    const branch = git(base.worktree, ['symbolic-ref', '-q', 'HEAD']).trim();
    if (branch !== before.branch) throw Error('branch-changed');
    git(base.worktree, ['merge-base', '--is-ancestor', before.head, 'HEAD']);
    const commits = git(base.worktree, ['rev-list', '--reverse', `${before.head}..HEAD`]).trim().split('\n').filter(Boolean);
    const changed = git(base.worktree, ['diff', '--no-renames', '--name-only', '-z', before.head, '--', '.ai/worklog']);
    const untracked = git(base.worktree, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.ai/worklog']);
    // A parent diff omits untracked files even when they belong to the round.
    const tracked = roundJournals(base.worktree, before.head, changed.split('\0').filter(p => JOURNAL.test(p)));
    // C2-D1: a journal with no dated entry (the header a session start writes) is never the author journal.
    const candidates = [...new Set([...tracked, ...untracked.split('\0').filter(p => JOURNAL.test(p))])].filter(p => {
      const r = readFileGuarded(base.worktree, path.join(base.worktree, p), { maxBytes: 200 * 1024 });
      if (!r.ok || hash(r.bytes) === before.journals[p]) return false;
      return datedSections(r.bytes.toString('utf8')).length !== 0;
    });
    const status = git(base.worktree, ['status', '--porcelain=v1', '--untracked-files=all', '-z']);
    const clean = status.split('\0').filter(Boolean).every(record => headerOnly(base.worktree, record));
    return { commits, candidates, clean };
  } catch (e) { return { commits: null, candidates: [], reason: e.message }; }
}
function evidence(base, candidates) {
  if (candidates.length !== 1) return { ok: false, reason: candidates.length ? 'journal-ambiguous' : 'journal-missing' };
  const journal = candidates[0], owner = JOURNAL.exec(journal)[1];
  try {
    const state = require('../../../.ai/bin/protocol-handoff/snapshot.cjs').anchor(base.worktree);
    const checked = require('../../../.ai/bin/protocol-handoff/chain.cjs').checkOwnerReceipt(base.worktree, owner, { state });
    if (!checked.ok || checked.evidence.digest !== state.digest) return { ok: false, journal, reason: checked.reason || 'journal-stale' };
    const body = checked.evidence.body;
    const recorded = /^- recorded: (\S+) by ([a-z0-9-]+)$/m.exec(body);
    if (!recorded || recorded[2] !== owner || !(Date.parse(recorded[1]) >= Date.parse(base.startedAt))) return { ok: false, journal, reason: 'journal-not-this-attempt' };
    if (!/^- protocol-validate\.cjs: exit 0\b/m.test(body)) return { ok: false, journal, reason: 'journal-validator-failed' };
    return { ok: true, journal, owner };
  } catch { return { ok: false, journal, reason: 'journal-unverifiable' }; }
}
function terminal(base, result, deps = {}) {
  if (base.launchRole !== 'author') return result;
  const observed = (deps.facts || facts)(base);
  const marker = result.authorMarker || null;
  const unsettled = result.failureClass === 'ORPHAN';
  const refusal = !unsettled && result.seatStarted === false ? result.refusal : null;
  const unknownStart = result.refusal && typeof result.seatStarted !== 'boolean' && !result.seatSpawn && !marker;
  const commits = unsettled || unknownStart ? null : observed.commits;
  // Any other token is read by its receipt when the round committed on a clean tree (C2-D2).
  const byFacts = !refusal && observed.clean === true && Array.isArray(commits) && commits.length !== 0;
  const receipt = marker === 'DONE' || byFacts ? (deps.evidence || evidence)(base, observed.candidates) : { ok: false, reason: 'no-done-marker' };
  const outcome = { ...classify({ marker: unsettled ? null : marker, commits, evidence: receipt, refusal, clean: observed.clean }), marker,
    clientFailureClass: result.seatEnd ? result.seatEnd.clientFailureClass : result.failureClass || null,
    commits: observed.commits, evidence: receipt, ...(result.seatStarted === false ? { seatStarted: false } : {}),
    ...(observed.reason || unknownStart ? { reason: observed.reason || 'seat-start-unknown' } : {}) };
  // A done end is one outcome: DONE with the success exit whatever the client exit was (sed3 F-2); a blocked persistence
  // keeps the failure it wrote.
  return { ...result, seatEnd: outcome,
    ...(outcome.class !== 'done' ? { status: 'FAILED', failureClass: unsettled ? 'ORPHAN' : outcome.failureClass }
      : result.seatPersistence?.blocked ? {} : { status: 'DONE', exitCode: 0, failureClass: null }) };
}
// Only a closed launcher frame is accepted for a launcher child. Its own final
// text parser supplies this frame; a client's echoed task is never an end marker.
function frame(line, name, attempt) {
  if (typeof attempt !== 'string' || !attempt) return undefined;
  const prefix = `AUTHOR-END name=${name} attempt=${attempt} outcome=`;
  if (!line.startsWith(prefix)) return undefined;
  const value = line.slice(prefix.length);
  return ['DONE', 'BLOCKED', 'AMBIGUOUS'].includes(value) ? value : value === 'MISSING' ? null : undefined;
}
function retryAllowed(outcome, attempt) {
  return outcome?.class === 'no-work' && outcome.seatStarted !== false && Array.isArray(outcome.commits) && outcome.commits.length === 0 && attempt === 0;
}
function afterPersistence(result) {
  if (result.seatEnd?.class === 'no-work' && result.seatPersistence?.blocked && result.seatPersistence.state !== 'JOURNAL_INCOMPLETE') {
    return { ...result, status: 'FAILED', failureClass: 'seat-end-partial', seatEnd: { ...result.seatEnd,
      class: 'partial', failureClass: 'seat-end-partial', evidence: { ok: false, reason: result.seatPersistence.state } } };
  }
  if (!result.seatEnd || result.seatPersistence?.state !== 'JOURNAL_COMMITTED') return result;
  const commits = Array.isArray(result.seatEnd.commits) ? [...new Set([...result.seatEnd.commits, result.seatPersistence.commit])] : null;
  const partial = result.seatEnd.class === 'no-work';
  return { ...result, ...(partial ? { status: 'FAILED', failureClass: 'seat-end-partial' } : {}),
    seatEnd: { ...result.seatEnd, commits, ...(partial ? { class: 'partial', failureClass: 'seat-end-partial' } : {}) } };
}
function settlePersistence(base, result, persist) {
  const saved = persist(base, { ...result, failureClass: result.seatEnd?.clientFailureClass || result.failureClass });
  return afterPersistence({ ...saved, failureClass: result.failureClass || saved.failureClass });
}
module.exports = { classify, facts, evidence, terminal, frame, retryAllowed, afterPersistence, repositoryEnv, settlePersistence, headerOnly };
