'use strict';
// The one comparison of an expected commit with the head of a worktree, for every launcher.
// The head is always read in full (rev-parse HEAD, never --short): the abbreviation length of the host's Git
// is not an input, so the same expected value gives the same answer under any core.abbrev.
// The expected value is 7 to 40 lowercase hex characters and must be a prefix of the full head; 40 characters
// match only the whole head. The comparison is one way: the head is never accepted as a prefix of the expected
// value, and two abbreviations are never compared with each other.
const FULL = /^[a-f0-9]{40}$/;
const EXPECT = /^[a-f0-9]{7,40}$/;
const CODES = Object.freeze({ invalid: 'EXPECT_SHA_INVALID', mismatch: 'EXPECT_SHA_MISMATCH', unreadable: 'HEAD_UNREADABLE' });

// git: args => { status, stdout } run in the worktree. Anything but one full lowercase commit id is unreadable.
function readHead(git) {
  let result = null;
  try { result = git(['rev-parse', 'HEAD']); } catch { result = null; }
  const head = result && !result.error && result.status === 0 ? String(result.stdout || '').trim() : '';
  return FULL.test(head) ? { ok: true, head } : { ok: false, code: CODES.unreadable, head: null };
}

// { ok: true, head } with the full head, else { ok: false, code, head } where head is the full head when it was read.
// The form of the expected value is checked first: a malformed value never reaches Git.
function check(expect, git) {
  if (typeof expect !== 'string' || !EXPECT.test(expect)) return { ok: false, code: CODES.invalid, head: null };
  const read = readHead(git);
  if (!read.ok) return read;
  if (!read.head.startsWith(expect)) return { ok: false, code: CODES.mismatch, head: read.head };
  return { ok: true, head: read.head };
}

// One line for the terminal and the call file: the code, the full head when known, the expected value only in its checked form.
function refusalText(result, expect) {
  if (result.code === CODES.invalid) return `${CODES.invalid} the expected commit must be 7 to 40 lowercase hex characters`;
  if (result.code === CODES.unreadable) return `${CODES.unreadable} the head of the worktree is not one full commit id`;
  return `${CODES.mismatch} head=${result.head} expected=${expect}`;
}

module.exports = { CODES, check, readHead, refusalText };
