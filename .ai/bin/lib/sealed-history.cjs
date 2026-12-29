'use strict';
// P-CITES only: an authenticated entry is history only when its exact bytes
// already occur at the merge base or at an imported member's merge parent.
// Git objects are data; no code from the candidate is loaded or executed.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const entry = require('./entry-text.cjs');
const safe = require('./path-safe.cjs');
const { closedGitEnv } = require('../repo-paths.cjs');
const SHA = /^[a-f0-9]{40}$/;
const JOURNAL = /^\.ai\/worklog\/[A-Za-z0-9][A-Za-z0-9_-]*\.md$/;
const LIMIT = 256 * 1024;
const MAX_MERGES = 256;

function query(root, args, maxBuffer = 1024 * 1024, binary = false) {
  const r = spawnSync('git', ['-C', root, ...args], { env: closedGitEnv(),
    encoding: binary ? null : 'utf8', windowsHide: true, timeout: 10000, maxBuffer });
  return !r.error && r.status === 0 ? r.stdout : null;
}
function defaultBase(root, head, lineCommit) {
  // The trusted checker chooses the line name, never the candidate manifest.
  if (lineCommit !== undefined) return SHA.test(lineCommit)
    ? query(root, ['merge-base', '--all', head, lineCommit])?.trim() : null;
  const lineRoot = path.resolve(__dirname, '../../..');
  let branch;
  try { branch = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../..', 'protocol-manifest.json'), 'utf8')).integrationBranch; }
  catch { return null; }
  if (typeof branch !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch) || branch.includes('..')) return null;
  for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
    const tip = query(lineRoot, ['rev-parse', '--verify', `${ref}^{commit}`])?.trim();
    if (!SHA.test(tip || '')) continue;
    const base = query(root, ['merge-base', '--all', head, tip]);
    if (base !== null && SHA.test(base.trim())) return base.trim();
  }
  return null;
}
function historyRefs(ctx) {
  if (ctx.sealedHistoryRefs) return ctx.sealedHistoryRefs;
  const refs = [];
  ctx.sealedHistoryRefs = refs;
  if (ctx.mode !== 'git') return refs;
  const head = query(ctx.realRoot, ['rev-parse', '--verify', 'HEAD^{commit}'])?.trim();
  if (!SHA.test(head || '')) return refs;
  const base = defaultBase(ctx.realRoot, head, ctx.historyLineCommit);
  if (!SHA.test(base || '')) return refs;
  refs.push(base);
  const merges = query(ctx.realRoot, ['rev-list', '--first-parent', '--merges', '--parents',
    `--max-count=${MAX_MERGES + 1}`, head, `^${base}`]);
  if (merges === null) return refs;
  const rows = merges.trim().split('\n').filter(Boolean);
  // A bounded scan may miss an exemption, never manufacture one.
  if (rows.length > MAX_MERGES) return refs;
  for (const row of rows) {
    const parents = row.split(' ');
    if (parents.length < 3 || !parents.every(p => SHA.test(p))) continue;
    for (const member of parents.slice(2)) if (!refs.includes(member)) refs.push(member);
  }
  return refs;
}
function sections(text) {
  let offset = 0;
  return entry.splitSections(text).flatMap(section => {
    const start = offset;
    offset += section.length;
    if (!entry.DATE_HEADING_REGEX.test(section)) return [];
    return [{ section, start, end: offset }];
  });
}
function authenticated(section) {
  const hash = entry.recordedEntryHash(section);
  const evidence = entry.parseEvidenceBlock(entry.evidenceField(entry.withoutTrailer(section)));
  return Boolean(evidence?.digest && evidence.authenticated && entry.hasEntryHashFormat2(section)
    && hash && evidence.entry === hash && entry.entryDigest(section) === hash);
}
function sealedEntries(ctx, rel, text) {
  if (!JOURNAL.test(rel) || rel.endsWith('/README.md')) return [];
  const read = safe.readFileGuarded(ctx.realRoot, rel);
  // fileText normalises CRLF: a byte comparison must use the original bytes.
  if (!read.ok || read.bytes.length > LIMIT || !read.bytes.equals(Buffer.from(text, 'utf8'))) return [];
  const candidates = sections(text).filter(r => authenticated(r.section));
  if (!candidates.length) return [];
  const historical = new Set();
  for (const ref of historyRefs(ctx)) {
    const old = query(ctx.realRoot, ['show', `${ref}:${rel}`], LIMIT, true);
    if (old === null || !old.equals(Buffer.from(old.toString('utf8'), 'utf8'))) continue;
    for (const r of sections(old.toString('utf8'))) historical.add(r.section);
  }
  return candidates.filter(r => historical.has(r.section));
}
function sealedWarning(ctx, rel, text, line) {
  if (!JOURNAL.test(rel)) return null;
  if (!ctx.sealedHistoryEntries) ctx.sealedHistoryEntries = new Map();
  // A scanner may inspect different text at one path: cache by those bytes too.
  const cached = ctx.sealedHistoryEntries.get(rel);
  const rows = cached?.text === text ? cached.rows : sealedEntries(ctx, rel, text);
  ctx.sealedHistoryEntries.set(rel, { text, rows });
  let offset = 0;
  const lines = text.split('\n');
  for (let i = 1; i < line; i++) offset += lines[i - 1].length + 1;
  const found = rows.find(r => offset >= r.start && offset < r.end);
  if (!found) return null;
  return { outcome: 'warning', warning: 'sealed-history', entry: found.section.split('\n')[0].slice(3),
    reason: `unchanged historical journal entry with verified entry hash ${entry.recordedEntryHash(found.section)}` };
}
module.exports = { historyRefs, sections, authenticated, sealedEntries, sealedWarning };
