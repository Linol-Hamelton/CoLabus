'use strict';
// Two reads of a worktree that the cleanup engine (lib/landed-retire.cjs) takes: the entries of its git status and its newest write.
const path = require('node:path');

// Entries of git status --porcelain=v1 -z: "XY path"; a rename or a copy is followed by its source, which is not an entry.
function statusEntries(out) {
  const parts = String(out || '').split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part.length < 4) continue;
    entries.push({ code: part.slice(0, 2), file: part.slice(3) });
    if (/[RC]/.test(part.slice(0, 2))) i++;
  }
  return entries;
}

// The newest write time of a tree, or null when one of them cannot be read; a path that is absent has none.
function lastWrite(dir, entries, files, git) {
  const stamps = [];
  let unknown = false;
  const failed = e => { if (e && e.code && !['ENOENT', 'ENOTDIR'].includes(e.code)) unknown = true; };
  const look = p => { try { stamps.push(files.statSync(p).mtimeMs); } catch (e) { failed(e); } };
  look(dir);
  for (const sub of ['.ai/runtime', '.ai/worklog', 'docs/reviews']) look(path.join(dir, sub));
  for (const e of entries) {
    const p = path.join(dir, e.file);
    look(p);
    if (e.file.endsWith('/')) { let names = []; try { names = files.readdirSync(p); } catch (e) { failed(e); } for (const n of names.slice(0, 500)) look(path.join(p, n)); }
  }
  const gitDir = git(['rev-parse', '--absolute-git-dir'], dir);
  if (!gitDir) return null;
  for (const f of ['HEAD', 'logs/HEAD']) look(path.join(gitDir, f));
  return stamps.length && !unknown ? Math.max(...stamps) : null;
}

module.exports = { statusEntries, lastWrite };
