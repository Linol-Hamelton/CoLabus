'use strict';
// The one static source reader graph used by impact mapping and risk classification. No I/O or inspected-code execution.
const path = require('node:path');
const { builtinModules } = require('node:module');
const LAUNCH_FILES = Object.freeze(['CERT-PROMPT.md', 'FIX-PROMPT.md']);
const operational = n => LAUNCH_FILES.includes(n) || n.startsWith('.ai/runtime/') || n.startsWith('.ai/worklog/') || n.startsWith('docs/reviews/') ||
  n.startsWith('docs/ops/journals-archive/');
const code = n => /\.[cm]?js$/.test(n);
function quotedTexts(body) {
  const out = [], open = [];
  let depth = 0, template = false, start = 0;
  for (let i = 0; i < body.length;) {
    const c = body[i];
    if (template) {
      if (c === '\\') i += 2;
      else if (c === '`') { out.push(body.slice(start, i)); template = false; i++; }
      else if (c === '$' && body[i + 1] === '{') { out.push(body.slice(start, i)); open.push(depth); depth = 0; template = false; i += 2; }
      else i++;
    } else if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < body.length && body[j] !== c && body[j] !== '\n' && body[j] !== '\r') j += body[j] === '\\' ? 2 : 1;
      out.push(body.slice(i + 1, Math.min(j, body.length)));
      i = j + 1;
    } else if (c === '`') { template = true; start = ++i; }
    else if (c === '{') { depth++; i++; }
    else if (c === '}') {
      if (!depth && open.length) { depth = open.pop(); template = true; start = ++i; } else { depth = Math.max(0, depth - 1); i++; }
    } else i++;
  }
  if (template) out.push(body.slice(start));
  return out;
}
const unescape = text => text.replace(/\\(.)/gs, (_, c) => c === '\\' ? '/' : 'nrt'.includes(c) ? ' ' : c);
function literalsOf(body, reader, { decode = unescape, maxLength = 300 } = {}) {
  const out = new Set(), dir = path.posix.dirname(reader), seen = new Set();
  const add = raw => {
    if (!raw || raw.length > maxLength) return;
    const bare = raw.replace(/^(?:\.{1,2}\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
    if (bare) out.add(bare);
    if (raw.startsWith('.')) {
      const near = path.posix.normalize(path.posix.join(dir, raw)).replace(/\/+$/, '');
      if (near && !near.startsWith('..')) out.add(near);
    }
  };
  // Each nested text is shorter than the text it sits in, so the walk ends.
  for (let work = quotedTexts(body); work.length;) {
    const text = decode(work.pop());
    if (!text || seen.has(text)) continue;
    seen.add(text);
    add(text);
    if (/['"`]/.test(text)) work.push(...quotedTexts(text));
  }
  return out;
}
const push = (map, key, value) => { if (!map.has(key)) map.set(key, []); map.get(key).push(value); };
function nativeReads(body) {
  const found = [];
  for (const match of body.matchAll(/\.\s*(?:readdir(?:Sync)?|readFile(?:Sync)?|createReadStream)\s*\(/g)) {
    const begin = match.index + match[0].length;
    let depth = 1, quote = null, at = begin;
    for (; at < body.length; at++) {
      const c = body[at];
      if (quote) {
        if (c === '\\') at++;
        else if (c === quote) quote = null;
      } else if (c === "'" || c === '"' || c === '`') quote = c;
      else if (c === '(') depth++;
      else if (c === ',' && depth === 1) break;
      else if (c === ')' && --depth === 0) break;
    }
    found.push(body.slice(begin, at));
  }
  return found;
}
function closedGraph(files, { includeOperational = false, directoryReads = false, ...literalOptions } = {}) {
  const names = [...files.keys()].filter(n => includeOperational || !operational(n)).sort(), known = new Set(names);
  const byBase = new Map(), bySuffix = new Map(), byDirectory = new Map(), loadBy = new Map(), readBy = new Map();
  for (const name of names) {
    const segments = name.split('/');
    push(byBase, segments[segments.length - 1], name);
    for (let i = 1; i < segments.length - 1; i++) push(bySuffix, segments.slice(i).join('/'), name);
    if (directoryReads) for (let end = 1; end < segments.length; end++) for (let start = 0; start < end; start++) {
      const directory = segments.slice(start, end).join('/');
      if (!byDirectory.has(directory)) byDirectory.set(directory, new Set());
      byDirectory.get(directory).add(name);
    }
  }
  const builtins = new Set(builtinModules.flatMap(n => [n, `node:${n}`]));
  const edge = (map, target, reader) => { if (target !== reader) { if (!map.has(target)) map.set(target, new Set()); map.get(target).add(reader); } };
  for (const reader of names.filter(code)) {
    const body = files.get(reader)?.text || '', dir = path.posix.dirname(reader);
    for (const m of body.matchAll(/\brequire\s*\(\s*['"]([^'"\r\n]+)['"]\s*\)/g)) {
      if (builtins.has(m[1])) continue;
      const base = path.posix.normalize(path.posix.join(dir, m[1]));
      const hit = [base, base + '.cjs', base + '.js', base + '.json', base + '/index.cjs', base + '/index.js'].find(p => known.has(p));
      if (hit) edge(loadBy, hit, reader);
    }
    const literals = literalsOf(body, reader, literalOptions), folders = new Set([...literals].flatMap(l => l.split('/')));
    for (const literal of literals) {
      const targets = known.has(literal) ? [literal] : [];
      if (literal.includes('/')) targets.push(...(bySuffix.get(literal) || []));
      else for (const target of byBase.get(literal) || []) {
        const at = path.posix.dirname(target);
        if (byBase.get(literal).length === 1 || at === dir || at === '.' || at.split('/').every(s => folders.has(s))) targets.push(target);
      }
      for (const target of targets) edge(readBy, target, reader);
    }
    // A native reader using a directory/prefix can consume every member, including a newly added member.
    // This is a conservative scope over source literals, not execution or a hand list of control directories.
    if (directoryReads) for (const argument of nativeReads(body)) {
      const inCall = literalsOf(argument, reader, literalOptions);
      const explicit = [...inCall].map(l => byDirectory.get(l)).filter(Boolean);
      const scopes = explicit.length ? explicit : [...literals].map(l => byDirectory.get(l)).filter(Boolean);
      if (!scopes.length) continue;
      // Split path.join components describe one scope: keep their intersection, not every ancestor directory.
      // An unresolved argument or disjoint alternatives remain conservative unions.
      const together = new Set(scopes[0]);
      for (const scope of scopes.slice(1)) for (const target of together) if (!scope.has(target)) together.delete(target);
      const targets = explicit.length && together.size ? together : new Set(scopes.flatMap(scope => [...scope]));
      for (const target of targets) edge(readBy, target, reader);
    }
  }
  return { loadBy, readBy };
}

module.exports = { closedGraph, literalsOf, operational, LAUNCH_FILES };
