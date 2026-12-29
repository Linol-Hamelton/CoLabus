'use strict';
// Pure closed merge policies. Callers supply bytes, file readers and coverage.
// Text inputs: UTF-8 bytes without BOM/invisible controls, LF, final LF.
// Only the two exact refusal fixtures named in refusalInput contain controls.
// JSON additionally has unique keys and finite numbers; manifests are objects.
// PROCESS merges independent row changes. Spec accepts only citation-number hunks.
const { isDeepStrictEqual: same } = require('node:util');
const crypto = require('node:crypto');
const { parseJsonUnique, decode } = require('../../lib/text-safe.cjs');
const { conflictMarkers } = require('../../lib/conflict-markers.cjs');
const fail = code => { throw Error(code); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = v => Array.isArray(v) && v.every(x => typeof x === 'string');
const text = bytes => {
  const decoded = decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'refuse' });
  if (!decoded.ok) fail('MERGE-TEXT-INVALID');
  return decoded.text;
};
const json = bytes => parse(text(bytes));
function parse(source) {
  let value;
  try { value = parseJsonUnique(source); } catch { fail('MERGE-JSON-INVALID'); }
  const check = v => {
    if (typeof v === 'number' && !Number.isFinite(v)) fail('MERGE-JSON-NUMBER');
    if (v && typeof v === 'object') Object.values(v).forEach(check);
  };
  check(value); return value;
}
const render = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

const safe = require('../../lib/path-safe.cjs');
function validPath(name) {
  return typeof name === 'string' && !name.includes('\\') && !/^[A-Za-z]:|^\//.test(name) &&
    name.split('/').every(s => s && !safe.segmentProblem(s) && !/^\.git$/i.test(s));
}
function parseMergeTree(output, status) {
  if (![0, 1].includes(status)) fail('MERGE-TREE-UNKNOWN');
  const parts = output.split('\0');
  if (parts.pop() !== '' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parts[0])) fail('MERGE-TREE-UNKNOWN');
  const tree = parts.shift(), conflicts = new Map();
  for (const part of parts) {
    const m = /^(100644|100755|120000|160000) ([a-f0-9]{40}|[a-f0-9]{64}) ([123])\t(.+)$/.exec(part);
    if (!m || !validPath(m[4])) fail('MERGE-UNSAFE-CONFLICT');
    if (!conflicts.has(m[4])) conflicts.set(m[4], new Map());
    if (conflicts.get(m[4]).has(Number(m[3]))) fail('MERGE-TREE-DUPLICATE');
    conflicts.get(m[4]).set(Number(m[3]), { mode: m[1], oid: m[2] });
  }
  if ((status === 1) !== (conflicts.size > 0)) fail('MERGE-TREE-UNKNOWN');
  return { tree, conflicts };
}

function unionStrings(base, ours, line, append = false) {
  for (const a of [base, ours, line]) if (new Set(a).size !== a.length) fail('MERGE-JSON-DUPLICATE');
  const b = new Set(base), gone = new Set(base.filter(x => !ours.includes(x)));
  const out = line.filter(x => !gone.has(x));
  for (let i = 0; i < ours.length; i++) {
    const value = ours[i];
    if (b.has(value) || out.includes(value)) continue;
    if (append) { out.push(value); continue; }
    let at = out.length;
    for (let j = i - 1; j >= 0; j--) {
      const previous = out.indexOf(ours[j]);
      if (previous >= 0) { at = previous + 1; break; }
    }
    out.splice(at, 0, value);
  }
  return out;
}
function threeWay(base, ours, line, arrays) {
  if (same(ours, base)) return line;
  if (same(line, base) || same(ours, line)) return ours;
  if (object(ours) && object(line) && (base === undefined || object(base))) {
    const out = Object.create(null), b = base || {};
    for (const key of new Set([...Object.keys(line), ...Object.keys(ours), ...Object.keys(b)])) {
      const own = d => Object.hasOwn(d, key) ? d[key] : undefined;
      const value = threeWay(own(b), own(ours), own(line), arrays);
      if (value !== undefined) out[key] = value;
    }
    return out;
  }
  if (strings(ours) && strings(line) && (base === undefined || strings(base))) return unionStrings(base || [], ours, line);
  if (arrays && Array.isArray(ours) && Array.isArray(line) && (base === undefined || Array.isArray(base))) return arrays(base || [], ours, line);
  fail('MERGE-JSON-CONFLICT');
}
const lists = new Set(['managed', 'source', 'tests', 'integration', 'state']);
function tiers(base, ours, line, deadEnds, warn) {
  const out = Object.create(null);
  for (const key of new Set([...Object.keys(line), ...Object.keys(ours), ...Object.keys(base)])) {
    const own = d => Object.hasOwn(d, key) ? d[key] : undefined;
    const b = own(base), o = own(ours), t = own(line);
    if (b !== undefined && (o === undefined) !== (t === undefined) && !same(b, o === undefined ? t : o)) {
      if (!deadEnds.length) fail('MERGE-TIER-DELETE-EDIT');
      warn('MERGE-TIER-DELETE-EDIT ' + key + ': retaining edit, no fix path for ' + deadEnds.join(', '));
      out[key] = o === undefined ? t : o;
      continue;
    }
    const row = b === undefined ? atomic(b, o, t) : threeWay(b, o, t);
    if (row !== undefined) out[key] = row;
  }
  return out;
}
function manifest(base, ours, line, deadEnds = require('./config.cjs').landingDeadEnds('testTiers'), warn = console.warn) {
  const values = [base, ours, line].map(json);
  if (!values.every(object)) fail('MERGE-JSON-SHAPE');
  const [b, o, t] = values, out = Object.create(null);
  for (const key of new Set([...Object.keys(t), ...Object.keys(o), ...Object.keys(b)])) {
    const args = values.map(d => Object.hasOwn(d, key) ? d[key] : undefined);
    let value;
    if (lists.has(key) && args.every(strings)) value = unionStrings(...args, true);
    else if (key === 'testTiers' && args.every(object)) value = tiers(...args, deadEnds, warn);
    else value = threeWay(...args);
    if (value !== undefined) out[key] = value;
  }
  return render(out);
}

function keyed(base, ours, line, key, mergeRow = threeWay) {
  const index = rows => {
    const map = new Map();
    for (const row of rows) {
      const id = key(row);
      if (typeof id !== 'string' || !id || map.has(id)) fail('MERGE-ROW-DUPLICATE');
      map.set(id, row);
    }
    return map;
  };
  const b = index(base), o = index(ours), t = index(line), rows = [];
  for (const id of new Set([...t.keys(), ...o.keys(), ...b.keys()])) {
    const row = mergeRow(b.get(id), o.get(id), t.get(id));
    if (row !== undefined) rows.push(row);
  }
  return rows;
}
function atomic(base, ours, line) {
  if (same(ours, line)) return ours;
  if (same(ours, base)) return line;
  if (same(line, base)) return ours;
  fail('MERGE-ROW-CONFLICT');
}
function processRows(baseBytes, oursBytes, lineBytes) {
  const parse = bytes => {
    const rows = new Map(), rest = [], lines = text(bytes).split('\n');
    for (const line of lines) {
      const match = /^\| (P-\d+) \|.*\|$/.exec(line);
      if (!match) { rest.push(line); continue; }
      if (rows.has(match[1])) fail('MERGE-PROCESS-DUPLICATE');
      rows.set(match[1], line);
    }
    return { rows, rest, lines };
  };
  const [b, o, t] = [baseBytes, oursBytes, lineBytes].map(parse);
  if (!same(b.rest, o.rest) || !same(b.rest, t.rest)) fail('MERGE-PROCESS-NOT-APPEND');
  const replacements = new Map(), additions = [];
  for (const [id, row] of b.rows) {
    if (!o.rows.has(id) || !t.rows.has(id)) fail('MERGE-PROCESS-REMOVED');
    if (o.rows.get(id) === row) continue;
    if (t.rows.get(id) !== row) fail('MERGE-PROCESS-EDIT');
    replacements.set(row, o.rows.get(id));
  }
  for (const [id, row] of o.rows) {
    if (b.rows.has(id)) continue;
    if (t.rows.has(id)) fail('MERGE-PROCESS-DUPLICATE');
    additions.push(row);
  }
  const last = t.rows.size ? t.lines.lastIndexOf([...t.rows.values()].at(-1)) : t.lines.length - 2;
  const out = t.lines.map(row => replacements.get(row) ?? row);
  out.splice(last + 1, 0, ...additions);
  return Buffer.from(out.join('\n'));
}
// Only the two exact direct probes exercise invisible input. Recheck all
// other keys and values with the ordinary text policy, including escapes.
function refusalInput(bytes) {
  const decoded = decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'report', finalNewline: 'refuse' });
  if (!decoded.ok) fail('MERGE-TEXT-INVALID');
  const doc = parse(decoded.text);
  const probe = (name, input) => ({ name, kind: 'operator-text', reason: 'text-invalid', input });
  const known = [probe('text zero width', 'a\u200bb'), probe('text bidi', 'a\u202eb')];
  const probes = doc.directProbes;
  const other = Array.isArray(probes) ? probes.filter(p => !known.some(k => same(k, p))) : probes;
  text(render({ ...doc, directProbes: other }));
  return doc;
}
function refusals(base, ours, line) {
  const b = refusalInput(base), o = refusalInput(ours), t = refusalInput(line);
  for (const doc of [b, o, t]) delete doc.coverage;
  const rows = keyed(b.rows, o.rows, t.rows, r => `${r.source} :: ${r.expression}`, atomic);
  for (const doc of [b, o, t]) delete doc.rows;
  // Probe entries have no unique reason id: several probes may cover a reason.
  const arrayUnion = (bv, ov, tv) => keyed(bv, ov, tv, r => JSON.stringify(r), atomic);
  const out = threeWay(b, o, t, arrayUnion); out.rows = rows;
  return render(out); // The owning table module computes and validates coverage.
}
function pins(base, ours, line, read) {
  const b = json(base), o = json(ours), t = json(line);
  if (![b, o, t].every(Array.isArray)) fail('MERGE-PIN-SHAPE');
  const metadata = row => { if (!row) return row; const { sha256, ...rest } = row; return rest; };
  const rows = keyed(b, o, t, r => r.path, (bv, ov, tv) => {
    const selected = atomic(metadata(bv), metadata(ov), metadata(tv));
    if (!selected) return undefined;
    if (!read) return { ...selected, sha256: '0'.repeat(64) };
    const hash = digest(read(selected.path));
    const match = [ov, tv].find(row => row && same(metadata(row), selected) && /^[a-f0-9]{64}$/.test(row.sha256) && row.sha256 === hash);
    if (!match) fail('MERGE-PIN-NO-MATCH');
    return { ...selected, sha256: match.sha256 };
  });
  return render(rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
function citationRows(base, ours, line, read) {
  const b = json(base), o = json(ours), t = json(line), sections = {};
  for (const section of ['consumers', 'exclusions']) {
    if (![b, o, t].every(d => Array.isArray(d[section]))) fail('MERGE-CITATION-SHAPE');
    sections[section] = keyed(b[section], o[section], t[section], r => r.path, (bv, ov, tv) => {
      if (read && ov && tv && !same(ov, tv) && !same(ov, bv) && !same(tv, bv)) {
        const strip = row => { const { digest, ...rest } = row; return rest; };
        if (ov.class === 'reviewed-non-reader' && same(strip(ov), strip(tv))) return { ...ov, digest: 'sha256:' + digest(read(ov.path)) };
      }
      const row = atomic(bv, ov, tv);
      if (row && read) read(row.path); // Refuse stale paths even for one-sided additions.
      return row;
    }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    for (const doc of [b, o, t]) delete doc[section];
  }
  return render({ ...threeWay(b, o, t), ...sections });
}
function specCitations(conflicted, keep = 'second') {
  let count = 0;
  const input = text(conflicted);
  const out = input.replace(/^<<<<<<< [^\n]*\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>> [^\n]*\n/gm, (_match, ours, line) => {
    const normalize = s => s.replace(/((?:\.?[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]+):[1-9]\d*(?:-[1-9]\d*)?/g, '$1:{line}');
    if (ours === line || normalize(ours) === ours || normalize(ours) !== normalize(line)) fail('MERGE-SPEC-CONTENT');
    count++; return keep === 'first' ? ours : line;
  });
  if (!count || conflictMarkers(out)) fail('MERGE-SPEC-CONTENT');
  return Buffer.from(out);
}
module.exports = { parseMergeTree, validPath, manifest, threeWay, processRows, refusals, pins, citationRows, specCitations };
