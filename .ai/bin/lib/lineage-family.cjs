'use strict';
// Registry identity, with the historical lineage keys kept in registry data.
const identity = require('./model-identity.cjs');
const table = require('./model-families.json');
const providers = ['openai-compatible/', 'opencode-go/', 'kilo/'];
const key = maker => maker.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const rows = new Map(table.families.map(row => [key(row.maker), row]));
const labels = new Map();
for (const row of table.families) for (const label of [row.maker, key(row.maker), ...row.labels]) {
  const folded = label.toLowerCase();
  if (!labels.has(folded)) labels.set(folded, new Set());
  labels.get(folded).add(key(row.maker));
}
const registered = new Map();
for (const row of table.families) for (const model of row.models) {
  const prefix = providers.find(p => model.startsWith(p));
  const id = prefix ? model.slice(prefix.length) : model;
  if (!registered.has(id)) registered.set(id, new Set());
  registered.get(id).add(key(row.maker));
}
function lineageName(family) {
  if (family === 'UNKNOWN') return family;
  const preferred = rows.get(family)?.lineageName;
  return preferred === undefined ? family : identity.declaredFamily(preferred) === family ? preferred : 'UNKNOWN';
}
function labelFamily(value) {
  const choices = labels.get(value.toLowerCase());
  return choices?.size === 1 ? lineageName([...choices][0]) : 'UNKNOWN';
}
function modelFamily(value) {
  if (typeof value !== 'string' || !value || value.length > 200) return 'UNKNOWN';
  const prefix = providers.find(p => value.startsWith(p));
  const id = prefix ? value.slice(prefix.length) : value;
  // Only a known transport prefix is removed, once. A foreign namespace stays opaque.
  const resolved = identity.canonicalFamily(id);
  let family = resolved === 'UNKNOWN' ? identity.canonicalFamily(value) : resolved;
  // A shipped host can have no project alias for the bare model. Normalize only
  // exact names already in the kernel table; ambiguous normalized names stay unknown.
  if (family === 'UNKNOWN') {
    const canonical = identity.canonicalModel(id);
    const choices = registered.get(canonical) || registered.get(id);
    if (choices?.size === 1) family = [...choices][0];
  }
  return lineageName(family);
}
function familyOf(value) {
  if (typeof value !== 'string') return 'UNKNOWN';
  const exact = modelFamily(value);
  if (exact !== 'UNKNOWN') return exact;
  // Tokenization removes surrounding Markdown punctuation, never parts of an id.
  return familiesOf(value)[0] || 'UNKNOWN';
}
function familiesOf(value) {
  const found = new Set(); let unknown = false;
  for (const raw of String(value ?? '').split(/[\s(),;`"'\[\]<>]+/)) {
    const token = raw.replace(/^[*_]+|[*_:!.]+$/g, '');
    if (!token || /\\|\.(?:md|cjs|js|json|jsonl|txt|ps1|sh)$/i.test(token)) continue;
    const family = modelFamily(token);
    if (family !== 'UNKNOWN') found.add(family);
    else if (providers.some(p => token.startsWith(p))) unknown = true;
    else if (!token.includes('/') && labels.has(token.toLowerCase())) {
      const label = labelFamily(token);
      if (label === 'UNKNOWN') unknown = true; else found.add(label);
    }
  }
  const result = [...found];
  Object.defineProperty(result, 'unknown', { value: unknown });
  return result;
}
function readingFamily(value) {
  if (typeof value !== 'string' || !value || value.length > 200) return 'UNKNOWN';
  const model = modelFamily(value);
  const transport = providers.find(p => value.startsWith(p));
  const label = transport ? value.slice(transport.length) : value;
  // A reading names one exact registered identity or label, never prose tokens.
  return model !== 'UNKNOWN' ? model : labelFamily(label);
}
function independentReading({ authors, reader, text }) {
  const family = readingFamily(reader);
  const lineage = Array.isArray(authors) ? Array.from(authors, readingFamily) : ['UNKNOWN'];
  const inconclusive = reason => ({ verdict: 'inconclusive', reason, nextAction: { actor: 'coordinator', action: 'assign another reader with a confirmed independent family and an explicit verdict' } });
  if (!lineage.length || family === 'UNKNOWN' || lineage.includes('UNKNOWN')) return inconclusive('lineage-family-unknown');
  if (lineage.includes(family)) return inconclusive('reader-in-author-lineage');
  const verdicts = String(text ?? '').split(/\r?\n/).map(s => /^Verdict: (PASS|FAIL|BLOCKED|RECOMMENDATION)$/.exec(s.trim())).filter(Boolean);
  if (verdicts.length !== 1) return inconclusive('reader-verdict-unparsed');
  if (verdicts[0][1] === 'BLOCKED') return inconclusive('reader-blocked');
  // Recommendations remain review findings; never silently upgrade them to PASS.
  return { verdict: verdicts[0][1] === 'PASS' ? 'pass' : verdicts[0][1] === 'FAIL' ? 'fail' : 'inconclusive', reason: 'reader-' + verdicts[0][1].toLowerCase(), family,
    nextAction: { actor: 'coordinator', action: verdicts[0][1] === 'PASS' ? 'record the independent reading against its checked tree' : 'resolve reader findings and obtain a new independent verdict' } };
}
module.exports = { modelFamily, familyOf, familiesOf, readingFamily, independentReading };
