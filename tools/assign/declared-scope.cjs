'use strict';
// The declared scope of a task (round tfa8): the scope= key of its Task-Facts line. The intake computes
// protected paths, reversibility and coupling on it instead of the inherited package diff; the seat end
// names every path the launch changed outside it. The grammar lives in the task linter.
const risk = require('../../docs/ops/risk-class.cjs');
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
  const paths = [...out].map(p => { const n = risk.normalisePath(p); return n.ok ? n.path : p; });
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
module.exports = { expand, declared, outside, seatFinding, matches, representative, operational };
