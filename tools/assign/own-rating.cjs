'use strict';
// The own rating of the executors: graded tasks of real work, one row per model, setting, level and kind (own-rating.json).
//   node tools/assign/own-rating.cjs build --input FILE [--date YYYY-MM-DD] [--apply]
// FILE holds one graded answer per line, tab separated, with a header: model, setting, task, level, track, role, score, and
// optionally output_tokens and minutes. The table keeps counts and means only, never a task. Without --apply the command prints
// the difference. The input states every answer of each model and setting it names; the rows of the others stay. A table that
// another import changed after it was read is not written over: the command refuses, and the same command again adds its rows.
// The rule: a representative own result for the kind and the level of the work outranks a benchmark
// score. A result belongs to the setting it was measured at and to no other one.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const schema = require('../../.ai/bin/accounting/lib/schema-check.cjs');
const SCHEMA = require('../../docs/ops/model-bank/own-rating.schema.json');
const FILE = 'docs/ops/model-bank/own-rating.json';
const LEVELS = ['simple', 'medium', 'hard'];
const KINDS = ['review', 'analysis', 'write', 'all'];
const NOTE = 'text-only-no-tools';
const COLUMNS = ['model', 'setting', 'task', 'level', 'track', 'role', 'score'];
const COSTS = ['output_tokens', 'minutes'];
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
// The kind of work of a seat by its assignment role or its frame role. A role without a kind has no own result.
const KIND_OF_ROLE = { certifier: 'review', 'pre-reviewer': 'review', reviewer: 'review', author: 'write', implementer: 'write', fixer: 'write',
  operator: 'analysis', architect: 'analysis', researcher: 'analysis' };
const STATE = 'own-rating';
const fail = (code, detail) => { throw Object.assign(Error(detail ? `${code}: ${detail}` : code), { code, detail }); };
const round = v => Math.round(v * 1e6) / 1e6;
const canonical = id => { const c = identity.canonicalModel(id); return c === 'UNKNOWN' ? id : c; };
const keyOf = r => [r.model, r.setting, r.level, r.kind].join('\t');
const realDate = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);

function validate(doc) {
  if (schema.validate(SCHEMA, doc, 'own-rating').length) fail('own-rating-invalid');
  // Every tier belongs to exactly one level.
  const tiers = LEVELS.flatMap(level => doc.parameters.levels[level]);
  if (tiers.length !== 9 || new Set(tiers).size !== 9) fail('own-rating-invalid');
  if (new Set(doc.rows.map(keyOf)).size !== doc.rows.length || doc.rows.some(r => !realDate(r.date))) fail('own-rating-invalid');
  return doc;
}
const lowerBound = (mean, n) => round(mean - Math.sqrt(mean * (1 - mean) / n));
// The own results of a model for one work, one for each measured setting: the row of the kind when it is representative, else
// the row of the whole level when that one is, else none.
function results(table, model, { role, tier }) {
  const kind = Object.hasOwn(KIND_OF_ROLE, role) ? KIND_OF_ROLE[role] : null;
  if (!table || !kind || !model) return [];
  const { levels, minimum, bar } = table.parameters;
  const level = LEVELS.find(l => levels[l].includes(tier)), id = canonical(model);
  const rows = table.rows.filter(r => r.level === level && r.n >= minimum.value && canonical(r.model) === id);
  return [...new Set(rows.map(r => r.setting))].flatMap(setting => {
    const row = [kind, 'all'].map(k => rows.find(r => r.setting === setting && r.kind === k)).find(Boolean);
    if (!row) return [];
    const lower = lowerBound(row.mean, row.n);
    return [{ level, kind: row.kind, setting, n: row.n, mean: row.mean, lower, bar: bar.value, sufficient: lower >= bar.value,
      outputTokens: row.outputTokens, minutes: row.minutes }];
  });
}
// A route runs at the measured setting: the same effort, or no effort of its own for a setting that names none.
const runsAt = (effort, setting) => effort === setting || !EFFORTS.includes(setting) && [null, undefined, 'none'].includes(effort);
const known = v => v === null ? Infinity : v;
const less = (a, b) => a === b ? 0 : a < b ? -1 : 1;
// The one result a model stands on, among the settings its routes run at (each route { effort }): a sufficient one before
// another, then fewer tokens, less time and the higher lower bound. A setting a route only offers is not the one it runs at,
// so a result there says nothing of the route.
function best(list, routes) {
  return list.filter(r => routes.some(x => runsAt(x.effort, r.setting))).sort((a, b) => Number(b.sufficient) - Number(a.sufficient) || less(known(a.outputTokens), known(b.outputTokens)) || less(known(a.minutes), known(b.minutes))
    || b.lower - a.lower || less(a.setting, b.setting))[0] || null;
}
// The place of a basis in every order: a sufficient own result, no own result, an own result under the bar.
const group = basis => basis?.state !== STATE ? 1 : basis.sufficient ? 0 : 2;
// The order of the ranked rows by their own results; 0 leaves two rows to the order of the benchmarks. The price of a task needs
// the tokens of every priced sufficient model; until then the list price of the model stands for it.
function order(rows) {
  const priced = rows.filter(r => group(r.scoreBasis) === 0 && r.price);
  const byTask = priced.every(r => r.scoreBasis.outputTokens !== null);
  const cost = r => !r.price ? Infinity : byTask ? r.scoreBasis.outputTokens * r.price.outputPerM : r.price.index;
  return (a, b) => {
    const g = group(a.scoreBasis), d = g - group(b.scoreBasis);
    if (d || g === 1) return d;
    return (g === 0 ? less(cost(a), cost(b)) || less(known(a.scoreBasis.minutes), known(b.scoreBasis.minutes)) : 0)
      || b.scoreBasis.lower - a.scoreBasis.lower || a.model.localeCompare(b.model, 'en');
  };
}
// The basis of a ranked row; by is one bounded token, so the persisted advice names it without a new field.
function basisOf(result, dimension) {
  const permille = v => Math.max(0, Math.floor(v * 1000 + 1e-6));
  return { dimension, by: `${STATE}-${result.level}-${result.kind}-n${result.n}-mean${permille(result.mean)}-lower${permille(result.lower)}`,
    state: STATE, benchmarks: [], groups: 0, sourceKinds: [STATE], ...result };
}

// The answers of an input file as rows of the table. An error names the line and the column, never the task.
function parse(input) {
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  while (lines.length && !lines.at(-1)) lines.pop();
  const head = (lines[0] || '').split('\t'), costs = head.slice(COLUMNS.length);
  if (head.slice(0, COLUMNS.length).join() !== COLUMNS.join() || costs.some((c, i) => !COSTS.includes(c) || costs.indexOf(c) !== i)) fail('own-rating-input-header');
  if (lines.length < 2) fail('own-rating-input-empty');
  const seen = new Set(), tasks = new Map();
  return lines.slice(1).map((line, i) => {
    const cells = line.split('\t'), bad = column => fail('own-rating-input-line', `${i + 2} ${column}`);
    if (cells.length !== head.length) bad('cells');
    const a = Object.fromEntries(head.map((name, k) => [name, cells[k]]));
    const props = SCHEMA.properties.rows.items.properties;
    for (const name of ['model', 'setting']) if (!new RegExp(props[name].pattern).test(a[name])) bad(name);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(a.task)) bad('task');
    if (!LEVELS.includes(a.level)) bad('level');
    if (!['R', 'W'].includes(a.track)) bad('track');
    if (!/^[a-z][a-z-]*$/.test(a.role)) bad('role');
    const number = name => /^\d+(?:\.\d+)?$/.test(a[name]) ? Number(a[name]) : bad(name);
    const score = number('score');
    if (score > 1) bad('score');
    a.model = canonical(a.model);
    // One answer of a setting to a task counts once, and a task is the same task for every model.
    const facts = [a.level, a.track, a.role].join('\t'), answer = [a.model, a.setting, a.task].join('\t');
    if (seen.has(answer)) bad('repeated');
    if (tasks.has(a.task) && tasks.get(a.task) !== facts) bad('task-facts');
    seen.add(answer); tasks.set(a.task, facts);
    const cost = name => a[name] ? number(name) : null;
    return { model: a.model, setting: a.setting, level: a.level, score, outputTokens: cost('output_tokens'), minutes: cost('minutes'),
      kind: a.track === 'W' ? 'write' : ['reader', 'certifier'].includes(a.role) ? 'review' : 'analysis' };
  });
}
// The table after an input: the rows of every model and setting it names are counted again, the other rows stay. An unchanged
// row keeps its date, so a second build of one input changes nothing. Fewer answers than the table counts is a cut input.
function build(input, table, { date }) {
  validate(table);
  if (!realDate(date)) fail('own-rating-date-invalid');
  const answers = parse(input), groups = new Map();
  for (const a of answers) for (const kind of [a.kind, 'all']) {
    const key = keyOf({ ...a, kind });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(a);
  }
  const prior = new Map(table.rows.map(r => [keyOf(r), r]));
  const mean = values => values.some(v => v === null) ? null : round(values.reduce((sum, v) => sum + v, 0) / values.length);
  const rows = [...groups].map(([key, list]) => {
    const [model, setting, level, kind] = key.split('\t');
    const row = { model, setting, level, kind, n: list.length, mean: mean(list.map(a => a.score)), outputTokens: mean(list.map(a => a.outputTokens)),
      minutes: mean(list.map(a => a.minutes)), date, note: NOTE };
    const old = prior.get(key);
    return old && JSON.stringify({ ...old, date }) === JSON.stringify(row) ? old : row;
  });
  const named = new Set(answers.map(a => `${a.model}\t${a.setting}`)), now = new Map(rows.map(r => [keyOf(r), r]));
  for (const old of table.rows) if (named.has(`${old.model}\t${old.setting}`) && !((now.get(keyOf(old))?.n ?? 0) >= old.n)) fail('own-rating-input-fewer-answers');
  rows.push(...table.rows.filter(r => !named.has(`${r.model}\t${r.setting}`)));
  rows.sort((a, b) => less(a.model, b.model) || less(a.setting, b.setting) || LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  return validate({ ...table, rows });
}
// One row of the table is one line of the file.
function encode({ rows, ...head }) {
  const lines = rows.map(r => '    ' + JSON.stringify(r)).join(',\n');
  const top = JSON.stringify(head, null, 2).replace(/\[[^\]]*\]/g, list => JSON.stringify(JSON.parse(list)).replace(/,/g, ', '));
  return top.replace(/\n}$/, `,\n  "rows": [${lines ? `\n${lines}\n  ` : ''}]\n}\n`);
}
function difference(before, after) {
  const was = new Set(before.rows.map(r => JSON.stringify(r))), is = new Set(after.rows.map(r => JSON.stringify(r)));
  return [...[...was].filter(r => !is.has(r)).map(r => '- ' + r), ...[...is].filter(r => !was.has(r)).map(r => '+ ' + r)];
}
function main(argv, { file = path.resolve(__dirname, '../..', FILE), out = s => process.stdout.write(s + '\n') } = {}) {
  const opt = { input: null, date: null, apply: false };
  const rest = argv.slice(1);
  let usage = argv[0] !== 'build';
  while (rest.length && !usage) {
    const name = rest.shift();
    if (name === '--apply') opt.apply = true;
    else if (['--input', '--date'].includes(name) && rest.length) opt[name.slice(2)] = rest.shift();
    else usage = true;
  }
  if (usage || !opt.input) { process.stderr.write('usage: own-rating.cjs build --input FILE [--date YYYY-MM-DD] [--apply]\n'); return 2; }
  const read = fs.readFileSync(file), table = text.parseJsonUnique(read.toString('utf8'));
  const next = build(fs.readFileSync(opt.input, 'utf8'), table, { date: opt.date || new Date().toISOString().slice(0, 10) });
  const lines = difference(table, next);
  lines.forEach(line => out(line));
  if (opt.apply) {
    const wrote = pathSafe.swapGuarded(path.dirname(file), file, Buffer.from(encode(next)), { expectSha256: crypto.createHash('sha256').update(read).digest('hex') });
    if (!wrote.ok) fail('own-rating-not-written', `${wrote.reason} (${wrote.detail})`);
  }
  out(`own-rating: rows=${next.rows.length} changed=${lines.length} ${opt.apply ? 'written' : 'dry-run'}`);
  return 0;
}
module.exports = { FILE, STATE, validate, lowerBound, results, runsAt, best, group, order, basisOf, build, encode, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.detail ? e.message : e.code || e.message); process.exitCode = 2; }
}
