'use strict';
// The declared scope of a task (round tfa8): the scope= key of its Task-Facts line. The intake computes
// protected paths, reversibility and coupling on it instead of the inherited package diff; the seat end
// names every path the launch changed outside it. The grammar lives in the task linter.
const risk = require('../../docs/ops/risk-class.cjs');
const { normalisePath } = require('../../.ai/bin/lib/package-risk.cjs');
const { parseTaskFacts } = require('../../.ai/bin/lib/task-lint.cjs');
const operational = p => /^\.ai\/(?:worklog|runtime)\//i.test(p);
const isGlob = entry => /[*?]/.test(entry);
function pattern(entry) {
  let re = '';
  for (let i = 0; i < entry.length; i++) {
    const c = entry[i];
    if (c === '*' && entry[i + 1] === '*') { re += entry[i + 2] === '/' ? '(?:.*/)?' : '.*'; i += entry[i + 2] === '/' ? 2 : 1; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
const matches = (entry, p) => isGlob(entry) ? pattern(entry).test(p) : entry.toLowerCase() === p.toLowerCase();
// A glob that matches no tracked file still names its region: its wildcards stand for one segment each.
const representative = entry => entry.replace(/\*\*\//g, '').replace(/\*\*/g, 'x').replace(/[*?]+/g, 'x');
// The concrete paths of a declared scope: exact entries as written, globs by the tracked files they match.
function expand(entries, tracked = []) {
  const out = new Set(), unmatched = [];
  for (const entry of entries) {
    if (!isGlob(entry)) { out.add(entry); continue; }
    const hits = tracked.filter(p => matches(entry, p));
    if (hits.length) hits.forEach(p => out.add(p));
    else { unmatched.push(entry); out.add(representative(entry)); }
  }
  const paths = [...out].map(p => { const n = normalisePath(p); return n.ok ? n.path : p; });
  return { paths: [...new Set(paths)].sort(), unmatched };
}
// The frame paths of a declared scope: a glob is a floor, never a volume. Exact entries as written, every path of
// the branch diff (kept even outside the scope; session records dropped) and, for a glob, the floor of every tracked file
// it matches, read by the rules an exact path takes (protection, reversibility, kernel membership): the first
// sorted file that holds the most of the strongest values, then one file for each strongest value still missing. A glob
// that matches no tracked file keeps its representative. Loops, never a spread: a glob may match any number of files.
const FLOORS = ['protection', 'reversibility', 'kernel'];
// The strength of a value is what it does to the frame: an unknown protection and a reversibility of 2 decide their factor.
const STRENGTH = { protection: v => v === null ? 3 : v, reversibility: v => v === 2 ? 3 : v === null ? 2 : v, kernel: v => v ? 1 : 0 };
function tierScope(entries, diff = [], tracked = [], opts = {}) {
  const { protectedPathsOf, kernelPathOf, isPaper } = require('./task-classifier.cjs');
  const { reversibilityOf } = require('./round-class.cjs');
  const policy = opts.policy || require('./selection-policy.cjs').loadPolicy().obj;
  const ctx = { manifest: new Set((policy.manifestOwned || []).map(p => p.toLowerCase())) };
  const derived = new Set(policy.taskPolicy?.derivedPaths?.paths || []);
  const strength = p => {
    const row = risk.classifyPath(p, ctx);
    const floor = { protection: protectedPathsOf([row]), reversibility: reversibilityOf(p, row, derived), kernel: kernelPathOf(row, policy.taskPolicy?.kernelPaths) };
    // Static calls in the order of FLOORS: a computed callee is a dynamic site of the refusal inventory.
    return [STRENGTH.protection(floor.protection), STRENGTH.reversibility(floor.reversibility), STRENGTH.kernel(floor.kernel)];
  };
  const out = new Set(), unmatched = [];
  // The floor of a group of sorted files: the first that holds the most of the strongest values of the group, then one file for
  // each strongest value still missing; a value already held (start) is not looked for. The strongest values are returned.
  const cover = (hits, start) => {
    if (!hits.length) return null;
    const ranks = hits.map(strength);
    const top = FLOORS.map(() => -1);
    for (const r of ranks) for (let i = 0; i < top.length; i++) if (r[i] > top[i]) top[i] = r[i];
    const held = start(top);
    while (held.includes(false)) {
      let best = -1, most = 0;
      for (let j = 0; j < ranks.length; j++) {
        let n = 0;
        for (let i = 0; i < top.length; i++) if (!held[i] && ranks[j][i] === top[i]) n++;
        if (n > most) { best = j; most = n; }
      }
      out.add(hits[best]);
      for (let i = 0; i < top.length; i++) if (ranks[best][i] === top[i]) held[i] = true;
    }
    return top;
  };
  for (const entry of entries) {
    if (!isGlob(entry)) { out.add(entry); continue; }
    const re = pattern(entry), hits = [];
    for (const p of tracked) if (re.test(p)) hits.push(p);
    if (!hits.length) { unmatched.push(entry); out.add(representative(entry)); continue; }
    hits.sort();
    // dt13x F-1: papers leave before any file stands for the glob, so a paper never displaces a work file (the coupling count of
    // both classifiers drops papers). The work files give the floor first; a paper is kept only for a strongest value no work file
    // holds, and a glob of papers only keeps papers, which add no work layer.
    const workTop = cover(hits.filter(p => !isPaper(p)), () => FLOORS.map(() => false));
    cover(hits.filter(p => isPaper(p)), top => top.map((v, i) => workTop !== null && workTop[i] >= v));
  }
  for (const p of diff) if (!operational(p)) out.add(p);
  const paths = [...out].map(p => { const n = normalisePath(p); return n.ok ? n.path : p; });
  return { paths: [...new Set(paths)].sort(), unmatched };
}
function declared(text) {
  const line = parseTaskFacts(text);
  return line.status === 'declared' && line.facts.scope ? line.facts.scope : null;
}
// Seat end: the changed paths outside the declared scope. Session records never count.
function outside(entries, changed) {
  return [...new Set(changed.filter(p => !operational(p) && !entries.some(e => matches(e, p))))].sort();
}
// A declared scope narrower than what the launch changed is a named finding, never a silent pass.
function seatFinding(text, changed) {
  const entries = declared(text);
  if (!entries) return { status: 'undeclared', line: 'SCOPE undeclared: the task has no Task-Facts scope; nothing was compared' };
  if (!Array.isArray(changed)) return { status: 'unknown', line: 'WARN scope-unchecked: the changed paths of the launch are unknown' };
  const out = outside(entries, changed);
  if (!out.length) return { status: 'inside', line: `SCOPE inside declared=${entries.length} changed=${changed.filter(p => !operational(p)).length}` };
  return { status: 'exceeded', outside: out,
    line: `WARN scope-exceeded declared=${entries.length} outside=${out.length} first=${out[0]}`,
    note: `scope-exceeded outside=${out.length} first=${out[0]}` };
}
module.exports = { expand, tierScope, declared, outside, seatFinding, matches, representative, operational };
