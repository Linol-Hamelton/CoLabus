'use strict';
// Pure closed merge policies. Callers supply bytes, file readers and coverage.
// Text inputs: UTF-8 bytes without BOM/invisible controls, LF, final LF.
// JSON additionally has unique keys and finite numbers; manifests are objects.
// PROCESS accepts only appended table rows. Spec accepts only citation-number hunks.
const { isDeepStrictEqual: same } = require('node:util');
const crypto = require('node:crypto');
const { parseJsonUnique, decode } = require('../../lib/text-safe.cjs');
const fail = code => { throw Error(code); };
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const strings = v => Array.isArray(v) && v.every(x => typeof x === 'string');
const text = bytes => {
  const decoded = decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'refuse' });
  if (!decoded.ok) fail('MERGE-TEXT-INVALID');
  return decoded.text;
};
const json = bytes => {
  const value = parseJsonUnique(text(bytes));
  const check = v => {
    if (typeof v === 'number' && !Number.isFinite(v)) fail('MERGE-JSON-NUMBER');
    if (v && typeof v === 'object') Object.values(v).forEach(check);
  };
  check(value); return value;
};
const render = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function unionStrings(base, ours, line) {
  for (const a of [base, ours, line]) if (new Set(a).size !== a.length) fail('MERGE-JSON-DUPLICATE');
  const b = new Set(base), gone = new Set(base.filter(x => !ours.includes(x)));
  const out = line.filter(x => !gone.has(x));
  for (let i = 0; i < ours.length; i++) {
    const value = ours[i];
    if (b.has(value) || out.includes(value)) continue;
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
function manifest(base, ours, line) {
  const values = [base, ours, line].map(json);
  if (!values.every(object)) fail('MERGE-JSON-SHAPE');
  return render(threeWay(...values));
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
  const base = text(baseBytes), ours = text(oursBytes), line = text(lineBytes);
  if (!base.endsWith('\n') || !ours.startsWith(base) || !line.startsWith(base)) fail('MERGE-PROCESS-NOT-APPEND');
  const additions = [line.slice(base.length), ours.slice(base.length)].flatMap(s => s.split('\n').filter(Boolean));
  if (!additions.every(s => /^\| P-\d+ \|.*\|$/.test(s))) fail('MERGE-PROCESS-NOT-APPEND');
  const ids = [...base.split('\n').filter(s => /^\| P-\d+ \|/.test(s)), ...additions].map(s => s.split('|')[1].trim());
  if (new Set(ids).size !== ids.length) fail('MERGE-PROCESS-DUPLICATE');
  additions.sort((a, b) => Number(a.split('|')[1].trim().slice(2)) - Number(b.split('|')[1].trim().slice(2)));
  return Buffer.from(base + (additions.length ? additions.join('\n') + '\n' : ''));
}
function refusals(base, ours, line) {
  const b = json(base), o = json(ours), t = json(line);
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
    const hash = digest(read(selected.path));
    const match = [ov, tv].find(row => row && same(metadata(row), selected) && /^[a-f0-9]{64}$/.test(row.sha256) && row.sha256 === hash);
    if (!match) fail('MERGE-PIN-NO-MATCH');
    return { ...selected, sha256: match.sha256 };
  });
  return render(rows.sort((a, b) => a.path.localeCompare(b.path, 'en')));
}
function citationRows(base, ours, line, read) {
  const b = json(base), o = json(ours), t = json(line), sections = {};
  for (const section of ['consumers', 'exclusions']) {
    if (![b, o, t].every(d => Array.isArray(d[section]))) fail('MERGE-CITATION-SHAPE');
    sections[section] = keyed(b[section], o[section], t[section], r => r.path, (bv, ov, tv) => {
      if (ov && tv && !same(ov, tv) && !same(ov, bv) && !same(tv, bv)) {
        const strip = row => { const { digest, ...rest } = row; return rest; };
        if (ov.class === 'reviewed-non-reader' && same(strip(ov), strip(tv))) return { ...ov, digest: 'sha256:' + digest(read(ov.path)) };
      }
      const row = atomic(bv, ov, tv);
      if (row) read(row.path); // Refuse stale paths even for one-sided additions.
      return row;
    }).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    for (const doc of [b, o, t]) delete doc[section];
  }
  return render({ ...threeWay(b, o, t), ...sections });
}
function specCitations(conflicted) {
  let count = 0;
  const input = text(conflicted);
  const out = input.replace(/^<<<<<<< [^\n]*\n([\s\S]*?)^=======\n([\s\S]*?)^>>>>>>> [^\n]*\n/gm, (_match, ours, line) => {
    const normalize = s => s.replace(/((?:\.?[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.[A-Za-z0-9]+):[1-9]\d*(?:-[1-9]\d*)?/g, '$1:{line}');
    if (ours === line || normalize(ours) === ours || normalize(ours) !== normalize(line)) fail('MERGE-SPEC-CONTENT');
    count++; return line;
  });
  if (!count || /^(?:<<<<<<<|=======|>>>>>>>|\|\|\|\|\|\|\|)(?: |$)/m.test(out)) fail('MERGE-SPEC-CONTENT');
  return Buffer.from(out);
}
module.exports = { manifest, threeWay, processRows, refusals, pins, citationRows, specCitations };
