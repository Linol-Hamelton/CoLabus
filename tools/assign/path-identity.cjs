'use strict';
// One folder by spelling or by real path, where launch records are joined to worktrees (reader adv17x2 F1). Moved out of
// tools/operator-knowledge/launch-evidence.cjs in round adv19 (farm run adv18f): tools/assign/launch-facts.cjs is in the
// require closure of docs/ops/launch-wrapper.cjs, which the pilot kit ships and which holds no operator-knowledge module, so
// the identity lives here and needs only the kernel real path. launch-evidence re-exports these functions unchanged.
const fs = require('node:fs');
const path = require('node:path');

// The identity of a work directory or a worktree root: the kernel real path (real-path.cjs followedPathSync: native first, so a
// junction or symbolic link, a subst drive, an 8.3 short name and another letter case all answer the one real long path; the
// walk on a volume without a Mount Manager name) of the nearest existing ancestor, joined with the part that does not exist (a
// removed worktree keeps the identity of its folder); in lower case on Windows. null when nothing of the path exists or an
// existing segment has no provable real path. deps.realPath and deps.lstat are test seams. A join matches by this identity or by
// the spelling as before (samePath, underPath), so a record never loses a match its spelling gave it, and an unprovable path is
// judged by its spelling alone.
function pathIdentity(p, deps = {}) {
  if (typeof p !== 'string' || !p) return null;
  const realPath = deps.realPath || require('../../.ai/bin/lib/real-path.cjs'), lstat = deps.lstat || fs.lstatSync;
  let probe = path.resolve(p);
  const rest = [];
  for (;;) {
    try { lstat(probe); } catch (e) {
      if (!e || !['ENOENT', 'ENOTDIR'].includes(e.code)) return null;
      const up = path.dirname(probe);
      if (up === probe) return null;
      rest.unshift(path.basename(probe)); probe = up;
      continue;
    }
    let real;
    try { real = path.join(realPath.followedPathSync(probe), ...rest); } catch { return null; }
    return process.platform === 'win32' ? real.toLowerCase() : real;
  }
}
// The memo of one join: the identity of each spelling is read once (a journal names one worktree in many records).
function pathIdentities(deps = {}) {
  const memo = new Map();
  return p => { if (!memo.has(p)) memo.set(p, pathIdentity(p, deps)); return memo.get(p); };
}
const spelled = p => path.resolve(p).toLowerCase();
// a and b name one folder: the same spelling, or the same identity. id is a memo of pathIdentities.
function samePath(a, b, id = pathIdentities()) {
  if (typeof a !== 'string' || !a || typeof b !== 'string' || !b) return false;
  if (spelled(a) === spelled(b)) return true;
  const x = id(a);
  return x !== null && x === id(b);
}
// p is inside root (never root itself): by the spelling, or by the identity.
function underPath(p, root, id = pathIdentities()) {
  if (typeof p !== 'string' || !p || typeof root !== 'string' || !root) return false;
  if (spelled(p).startsWith(spelled(root) + path.sep)) return true;
  const x = id(p), r = id(root);
  return x !== null && r !== null && x.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}
module.exports = { pathIdentity, pathIdentities, samePath, underPath };
