'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { run, write, makeProtocolFixture } = require('./helpers.cjs');
const index = require('../.ai/bin/protocol-index.cjs');

const BLOCK = (id, date, decision, extra = '') =>
  `### ${id}\n\nStatus: Accepted\nDate: ${date}\n${extra}` +
  `\nContext:\nSomething forced a choice.\n\nDecision:\n${decision}\n\n` +
  'Reasoning:\nBecause.\n\nAlternatives rejected:\nNothing.\n\n' +
  'Consequences:\nNone.\n\nApproved by: Owner Name\n';

function seed(t) {
  const root = makeProtocolFixture(t);
  write(root, '.ai/DECISIONS.md',
    '# Architectural and Technical Decisions\n\n' +
    BLOCK('DEC-0001', '2026-01-01',
      '1. Every `.ps1` file is ASCII-only. A second sentence must not appear.',
      'Reopen-trigger: owner-directive\n') +
    '\n---\n\n' +
    BLOCK('DEC-0002', '2026-01-02',
      'The gate reads `validate-protocol.ps1` and `.ai/bin/protocol-lock.cjs`.',
      'Supersedes: DEC-0001\n') +
    '\n---\n\n' +
    BLOCK('DEC-nnnn', '', '_What was chosen._'));
  return root;
}

function build(root) {
  return index.build(root);
}

test('the index covers every real block and excludes the template', t => {
  const root = seed(t);
  const result = build(root);
  const ids = result.rows.map(row => row.id);
  assert.deepEqual(ids, ['DEC-0001', 'DEC-0002']);
  assert.doesNotMatch(result.content, /DEC-nnnn/);
});

// The block end rule of the index, as oracles over one module: each runs a scenario and asserts the rows.
const blockEnds = (api, root) => {
  write(root, '.ai/DECISIONS.md', '# Decisions\n\n' +
    BLOCK('DEC-0001', '2026-01-01', 'The gate reads `validate-protocol.ps1`.') +
    '\n#### Scope\n\nAlso `.ai/bin/protocol-lock.cjs`.\n\n## Notes\n\nUnrelated `AGENTS.md`.\n\n' +
    BLOCK('DEC-0002', '2026-01-02', 'Plain.') + '\n# Elsewhere\n\nUnrelated `CLAUDE.md`.\n');
  const rows = api.build(root).rows;
  assert.deepEqual(rows.map(row => row.id), ['DEC-0001', 'DEC-0002']);
  assert.deepEqual(rows[0].paths, ['.ai/bin/protocol-lock.cjs', 'validate-protocol.ps1']);
  assert.deepEqual(rows[1].paths, []);
};
const fencedLines = (api, root) => {
  write(root, '.ai/DECISIONS.md', '# Decisions\n\n' +
    BLOCK('DEC-0001', '2026-01-01', 'The gate reads `validate-protocol.ps1`.') +
    '\n```bash\n# install the lock\n## not a section\n```\n\nAlso `.ai/bin/protocol-lock.cjs`.\n\n```\n### DEC-0009\n```\n\n' +
    BLOCK('DEC-0002', '2026-01-02', 'Plain.') + '\n```\nnever closed\n\n## Notes\n\nUnrelated `AGENTS.md`.\n');
  const rows = api.build(root).rows;
  assert.deepEqual(rows.map(row => row.id), ['DEC-0001', 'DEC-0002'], 'a fenced heading starts no block');
  assert.deepEqual(rows[0].paths, ['.ai/bin/protocol-lock.cjs', 'validate-protocol.ps1'], 'a fenced comment ends no block');
  assert.deepEqual(rows[1].paths, [], 'a fence that never closes fences nothing');
};

// A setext heading (= or - under a paragraph) ends the block like an ATX one; a fenced underline and
// a thematic break after a blank line end nothing.
const setextEnds = (api, root) => {
  write(root, '.ai/DECISIONS.md', '# Decisions\n\n' +
    BLOCK('DEC-0001', '2026-01-01', 'The gate reads `validate-protocol.ps1`.') +
    '\n~~~md\nExample\n=======\n~~~\n\nAlso `.ai/bin/protocol-lock.cjs`.\n\n---\n\nStill `.ai/bin/protocol-index.cjs`.\n\nNotes\n=======\n\nUnrelated `AGENTS.md`.\n\n' +
    BLOCK('DEC-0002', '2026-01-02', 'Plain.') + '\nElsewhere\n---\n\nUnrelated `CLAUDE.md`.\n');
  const rows = api.build(root).rows;
  assert.deepEqual(rows.map(row => row.id), ['DEC-0001', 'DEC-0002']);
  assert.deepEqual(rows[0].paths, ['.ai/bin/protocol-index.cjs', '.ai/bin/protocol-lock.cjs', 'validate-protocol.ps1']);
  assert.deepEqual(rows[1].paths, []);
};

test('a setext heading ends the block; a fenced underline and a thematic break after a blank line stay inside', t => {
  setextEnds(index, makeProtocolFixture(t));
});

test('a block ends at the next heading of its level or above; a lower heading stays inside', t => {
  blockEnds(index, makeProtocolFixture(t));
});

test('a fenced line is never a heading: an example ends and starts no block, a fence that never closes fences nothing', t => {
  fencedLines(index, makeProtocolFixture(t));
});

// The module compiled with one change, at its own path so its requires resolve as in the repository.
function indexMutant(from, to) {
  const file = path.join(__dirname, '../.ai/bin/protocol-index.cjs');
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.split(from).length, 2, 'unique mutant anchor');
  const m = new Module(file, module); m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  m._compile(text.replace(from, () => to), file);
  return m.exports;
}

for (const [label, from, to, oracle] of [
  ['a later section stays in the block', '/^ {0,3}#{1,3}(?:[ \\t]|$)/.test(line)) {', 'false) {', blockEnds],
  ['a setext heading stays in the block', 'if (setext.has(i) || ', 'if (', setextEnds],
  ['a lower heading ends the block', '#{1,3}(?:[ \\t]|$)/.test(line)', '#{1,6}(?:[ \\t]|$)/.test(line)', blockEnds],
  ['a fenced line is read as a heading', 'if (fenced[i]) {', 'if (false) {', fencedLines],
  ['a fence that never closes hides the rest', "fenceMap(lines, 'show', { lists: true })", "fenceMap(lines, 'hide', { lists: true })", fencedLines],
]) {
  test(`index mutant killed: ${label}`, t => {
    oracle(index, makeProtocolFixture(t));
    assert.throws(() => oracle(indexMutant(from, to), makeProtocolFixture(t)), assert.AssertionError);
  });
}

// Which blocks are in force. Each case is a small log, a row per block (its number, its fields, its Status when it is not Accepted), and the answer of the
// blocks it speaks of: the value, the blocks that replace it with their limiting words, the blocks that refine it with theirs.
const forceLog = rows => `# Decisions\n\n${rows.map(([n, fields = '', status = 'Accepted']) =>
  `### DEC-000${n}\n\nStatus: ${status}\nDate: 2026-01-0${n}\n${fields}${fields ? '\n' : ''}\nContext:\nText.\n\nDecision:\n1. Text.\n`).join('\n---\n\n')}`;
const forceOf = (api, rows) => {
  const answers = api.inForce(api.parseBlocks(forceLog(rows)));
  return n => { const a = answers.get(`DEC-000${n}`); return [a.value, a.by.map(x => [x.id, x.words]), a.refinedBy.map(x => [x.id, x.words])]; };
};
const IN_FORCE = ['in force', [], []];
const FORCE_CASES = {
  'a target without a limiting word is replaced, by the id that names it': [[[1], [2, 'Supersedes: DEC-0001']],
    { 1: ['replaced', [['DEC-0002', '']], []], 2: IN_FORCE }],
  'a target with a limiting word is replaced in part, by every block that names it': [[[1], [2, 'Supersedes: DEC-0001 (item 1 only)'], [3, 'Supersedes: DEC-0001 item 3, as to its timing only.']],
    { 1: ['replaced in part', [['DEC-0002', '(item 1 only)'], ['DEC-0003', 'item 3, as to its timing only']], []] }],
  'a field that begins with nothing or none names no target': [[[1], [2, 'Supersedes: nothing; this completes the mechanics DEC-0001 decided'], [3, 'Supersedes: None (reads DEC-0002), DEC-0001'], [4, 'Refines: none; DEC-0001']],
    { 1: IN_FORCE, 2: IN_FORCE }],
  'a field runs over its lines to an empty line or to the next field': [[[1], [2], [3], [4], [5, 'Supersedes: DEC-0001 (only the pool\n   thresholds); DEC-0002 (its\n   scope)\nRefines:\n- DEC-0003\n- DEC-0004 item 2\nTitle: not DEC-0001']],
    { 1: ['replaced in part', [['DEC-0005', '(only the pool thresholds)']], []], 2: ['replaced in part', [['DEC-0005', '(its scope)']], []], 3: ['in force', [], [['DEC-0005', '']]], 4: ['in force', [], [['DEC-0005', 'item 2']]] }],
  'an id in round brackets is no target': [[[1], [2], [3, 'Supersedes: DEC-0001 item 3 (the days (of DEC-0002) stay), for one class']],
    { 1: ['replaced in part', [['DEC-0003', 'item 3 (the days (of DEC-0002) stay), for one class']], []], 2: IN_FORCE }],
  'an id after "conflicts with" or "the rest of" is no target': [[[1], [2], [3], [4, 'Supersedes: DEC-0001 item 2 as far as it conflicts with DEC-0002; the rest of DEC-0003 stays']],
    { 1: ['replaced in part', [['DEC-0004', 'item 2 as far as it conflicts with DEC-0002; the rest of DEC-0003 stays']], []], 2: IN_FORCE, 3: IN_FORCE }],
  'the limit at the end of a list limits the whole list': [[[1], [2], [3], [4, 'Supersedes: DEC-0001, DEC-0002, DEC-0003 (only the mechanics)']],
    Object.fromEntries([1, 2, 3].map(n => [n, ['replaced in part', [['DEC-0004', '(only the mechanics)']], []]]))],
  'words that nothing parts limit both ids, and words before an id limit it': [[[1], [2], [3], [4, 'Supersedes: DEC-0001 as amended by DEC-0002'], [5, 'Supersedes: DEC-0002 item 6 (the corpus) and the further use of DEC-0003']],
    { 1: ['replaced in part', [['DEC-0004', 'as amended by']], []], 2: ['replaced in part', [['DEC-0004', 'as amended by'], ['DEC-0005', 'item 6 (the corpus)']], []], 3: ['replaced in part', [['DEC-0005', 'the further use of']], []] }],
  'a bracket that never closes limits every id after it': [[[1], [2], [3, 'Supersedes: DEC-0001; DEC-0002 (item 1; DEC-0004'], [4]],
    { 1: ['replaced', [['DEC-0003', '']], []], 2: ['replaced in part', [['DEC-0003', '(item 1']], []], 4: ['replaced in part', [['DEC-0003', '(item 1; DEC-0004']], []] }],
  'a semicolon ends the words of a target': [[[1], [2], [3], [4, 'Supersedes: DEC-0001; DEC-0002 item 4, as written; DEC-0003']],
    { 1: ['replaced', [['DEC-0004', '']], []], 2: ['replaced in part', [['DEC-0004', 'item 4, as written']], []], 3: ['replaced', [['DEC-0004', '']], []] }],
  'two items of one block are two limits of one answer': [[[1], [2, 'Supersedes: DEC-0001 item 2; DEC-0001 item 8 for one release']],
    { 1: ['replaced in part', [['DEC-0002', 'item 2; item 8 for one release']], []] }],
  'the field Refines never changes the value, a short id and a range are read': [[[1], [2], [3], [4], [5, 'Refines: DEC-0001/0002 (the routes); DEC-0003..0004'], [6, 'Refines: `DEC-0001` item 1; DEC-0002-DEC-0004']],
    { 1: ['in force', [], [['DEC-0005', '(the routes)'], ['DEC-0006', 'item 1']]], 2: ['in force', [], [['DEC-0005', '(the routes)'], ['DEC-0006', '']]], 3: ['in force', [], [['DEC-0005', ''], ['DEC-0006', '']]], 4: ['in force', [], [['DEC-0005', ''], ['DEC-0006', '']]] }],
  'a block that is not accepted replaces and refines nothing and has no value': [[[1], [2, 'Supersedes: DEC-0001\nRefines: DEC-0001', 'Proposed'], [3, 'Supersedes: DEC-0001', 'Rejected']],
    { 1: IN_FORCE, 2: [null, [], []] }],
  'a Status line that begins with Superseded makes the block replaced, and what it replaced stays replaced': [[[1], [2, 'Supersedes: DEC-0001', 'Superseded by DEC-0003'], [3], [4, '', 'Superseded']],
    { 1: ['replaced', [['DEC-0002', '']], []], 2: ['replaced', [['DEC-0003', '']], []], 4: ['replaced', [], []] }],
  'an id of the log is a whole word, an example in a fence is no field, a block does not name itself': [[[1], [2, 'Supersedes: DEC-0001-draft, XDEC-0001 and DEC-00011\n\n```\nSupersedes: DEC-0001\n```'], [3, 'Supersedes: DEC-0003']],
    { 1: IN_FORCE, 3: IN_FORCE }],
};
const forceCase = name => api => {
  const [rows, want] = FORCE_CASES[name];
  const got = forceOf(api, rows);
  for (const [n, answer] of Object.entries(want)) assert.deepEqual(got(n), answer, `DEC-000${n}`);
};
for (const name of Object.keys(FORCE_CASES)) test(`in force: ${name}`, () => forceCase(name)(index));

for (const [label, from, to, name] of [
  ['the field Refines is not read', "[['Supersedes', 'by'], ['Refines', 'refinedBy']]", "[['Supersedes', 'by']]", 'the field Refines never changes the value, a short id and a range are read'],
  ['"nothing" is read as a replacement', 'if (/^(?:nothing|none)\\b/i.test(text)) return [];', '', 'a field that begins with nothing or none names no target'],
  ['the later lines of a field are dropped', 'while (i + 1 < body.length && ', 'while (false && ', 'a field runs over its lines to an empty line or to the next field'],
  ['a field runs into the next field', ' && !FIELD_LINE.test(body[i + 1])', '', 'a field runs over its lines to an empty line or to the next field'],
  ['an id in brackets is a target', "signs.fill('\\0', open.pop(), i + 1)", 'open.pop()', 'an id in round brackets is no target'],
  ['an id after "conflicts with" is a target', '.filter(m => !NOT_A_TARGET.test(plain.slice(0, m.index)))', '', 'an id after "conflicts with" or "the rest of" is no target'],
  ['a limited target is replaced', "answer.by.some(x => !x.words)", 'answer.by.length', 'a target with a limiting word is replaced in part, by every block that names it'],
  ['a limit of a list limits its last id alone', 'idsOf(m[0]).map(id => ({ id, words }))', "idsOf(m[0]).map((id, k, all) => ({ id, words: k === all.length - 1 ? words : '' }))", 'the limit at the end of a list limits the whole list'],
  ['words that nothing parts limit the first id alone', 'before = text.slice(parted ? from + cut : from, to);', "before = parted ? text.slice(from + cut, to) : '';", 'words that nothing parts limit both ids, and words before an id limit it'],
  ['an open bracket limits nothing after it', " || (m.index > open[0] ? limitOf(text.slice(open[0])) : '')", '', 'a bracket that never closes limits every id after it'],
  ['a semicolon parts nothing', 'const cut = semicolon >= 0 ? semicolon : ', 'const cut = ', 'a semicolon ends the words of a target'],
  ['a block that is not accepted replaces', "if (status !== 'Accepted' && !superseded(status)) continue;", '', 'a block that is not accepted replaces and refines nothing and has no value'],
  ['a Status line that says Superseded is not read', 'if (superseded(status) || ', 'if (', 'a Status line that begins with Superseded makes the block replaced, and what it replaced stays replaced'],
  ['a field in a fence is read', 'if (fenced[i] || !body[i].startsWith', 'if (!body[i].startsWith', 'an id of the log is a whole word, an example in a fence is no field, a block does not name itself'],
]) {
  test(`in force mutant killed: ${label}`, () => {
    forceCase(name)(index);
    assert.throws(() => forceCase(name)(indexMutant(from, to)), assert.AssertionError);
  });
}

// The rows of the index: every row carries its value, "in force" never without the ids that refine the block, a part row the words that limit it (cut at
// 200 characters with a mark); the path rows stay as they were, and no line says that a block is void.
const forceRows = (api, root) => {
  const long = 'x'.repeat(230);
  write(root, '.ai/DECISIONS.md', forceLog([[1], [2, `Supersedes: DEC-0001 (${long})`], [3, 'Supersedes: DEC-0002\nRefines: DEC-0001 item 1, DEC-0004'], [4], [5, '', 'Proposed']])
    .replace('1. Text.', '1. The gate reads `validate-protocol.ps1`.'));
  const lines = api.build(root).content.split('\n');
  const rows = lines.slice(lines.indexOf('## Blocks'), lines.indexOf('## Paths a decision names'));
  assert.deepEqual(rows.filter(l => l.startsWith('- ')).map(l => l.replace(/^- \*\*(\S+)\*\* \(([^)]*)\).*$/, '$1 $2')), [
    'DEC-0001 Accepted, 2026-01-01; replaced in part, read also DEC-0002, refined by DEC-0003',
    'DEC-0002 Accepted, 2026-01-02; replaced, read DEC-0003',
    'DEC-0003 Accepted, 2026-01-03; in force',
    'DEC-0004 Accepted, 2026-01-04; in force, refined by DEC-0003',
    'DEC-0005 Proposed, 2026-01-05',
  ]);
  assert.ok(rows.includes(`  - part replaced by DEC-0002: (${long.slice(0, 199)} [cut at 200 characters]`), rows.join('\n'));
  assert.deepEqual(lines.filter(l => l.includes(' -> ')), ['- `validate-protocol.ps1` -> DEC-0001']);
  assert.doesNotMatch(rows.join('\n'), /\b(?:void|invalid|no longer|not binding|cancelled)\b/i);
};
test('in force: the rows of the index carry the value, the ids to read and the limiting words', t => {
  forceRows(index, makeProtocolFixture(t));
});
for (const [label, from, to] of [
  ['the ids that refine a block are left out', "refinedBy.length ? ", 'false ? '],
  ['the words are cut without a mark', " [cut at ${WORDS_SHOWN} characters]`", '`'],
]) {
  test(`in force mutant killed: ${label}`, t => {
    assert.throws(() => forceRows(indexMutant(from, to), makeProtocolFixture(t)), assert.AssertionError);
  });
}

// The log of this repository up to one block: a written block never changes, so the answer over these blocks stays. A host has its own log.
test('in force: the blocks of the decision log of this repository', t => {
  const blocks = index.parseBlocks(fs.readFileSync(path.join(__dirname, '../.ai/DECISIONS.md'), 'utf8'));
  const last = blocks.findIndex(b => b.id === 'PROTO-DEC-0379');
  if (last < 0) return t.skip('another decision log');
  const answers = index.inForce(blocks.slice(0, last + 1));
  const of = value => [...answers].filter(([, a]) => a.value === value);
  assert.deepEqual(of('replaced').map(([id, a]) => [id, a.by.map(x => x.id)]), [['DEC-0014', ['PROTO-DEC-0022']], ['PROTO-DEC-0197', ['PROTO-DEC-0198']], ['PROTO-DEC-0203', ['PROTO-DEC-0206']]]);
  const short = id => (id.startsWith('PROTO-') ? id.slice(10) : id);
  assert.equal(of('replaced in part').map(([id, a]) => `${short(id)}<${a.by.map(x => short(x.id)).join('+')}`).join(' '), [
    'DEC-0003<DEC-0009 DEC-0005<DEC-0009 DEC-0008<DEC-0009 0027<0038 0037<0057 0039<0040+0077 0049<0067 0050<0075+0187 0052<0053 0053<0055 0061<0147 0067<0068',
    '0088<0089 0091<0092 0093<0095 0094<0095+0120 0116<0135 0117<0135 0119<0120 0126<0129 0133<0135 0141<0160 0143<0144+0145+0306 0152<0164 0170<0248+0252',
    '0171<0185 0173<0306 0175<0370 0246<0253 0255<0270+0271 0258<0259+0352 0259<0261+0262 0260<0263+0266 0261<0262 0262<0266 0264<0265 0266<0267 0267<0269 0275<0276',
  ].join(' '));
  assert.equal(of(null).length, 0);
  assert.ok([...answers].every(([, a]) => a.by.every(x => x.words) || a.value === 'replaced'), 'a part row carries its words');
  assert.deepEqual(answers.get('PROTO-DEC-0252'), { value: 'in force', by: [], refinedBy: [{ id: 'PROTO-DEC-0319', words: '(items 1 and 2)' }] });
  assert.deepEqual(answers.get('PROTO-DEC-0354').refinedBy.slice(0, 4).map(x => short(x.id)), ['0356', '0359', '0360', '0361']);
});

// dcl14x F1: a fence after a list marker or in a list item, the list items read as CommonMark containers (fenceMap opts.lists). One table over
// the list depth, the marker, the place of the fence (after the marker, on a line of the item, three spaces deeper in it), the fence kind and the
// indent of the closing line: the fence runs from its opening line to its closing line in both modes, and in a decision block its comment lines
// end no block, so the rule after it stays in the block. Rows of the CommonMark rules around it (the lines of markdown-it-py as the reference):
// a marker that cannot interrupt a paragraph, a lazy line, an empty item, a line indented less than its item, tabs, a quote in an item, a list in
// a quote, a quote mark in a fence at the margin.
const LIST_FENCE_ROWS = (() => {
  const rows = [];
  for (const depth of [0, 1, 2, 3]) for (const mk of ['-', '*', '+', '1.', '1)']) for (const place of depth ? ['marked', 'item', 'deeper'] : ['marked'])
    for (const [open, close] of [['```sh', '```'], ['~~~', '~~~'], ['````text', '````']]) for (const rel of [0, 3]) {
      const lines = []; let col = 0;
      for (let d = 0; d < depth; d++) { lines.push(`${' '.repeat(col)}${mk} item ${d}`); col += mk.length + 1; }
      let at = col;
      if (place === 'marked') { lines.push(`${' '.repeat(col)}${mk} ${open}`); at = col + mk.length + 1; }
      else lines.push('', `${' '.repeat(place === 'deeper' ? col + 3 : col)}${open}`);
      const from = lines.length - 1;
      for (const c of ['# install', '## two', '### DEC-0009']) lines.push(`${' '.repeat(at)}${c}`);
      lines.push(`${' '.repeat(at + rel)}${close}`);
      const fenced = Array.from({ length: lines.length - from }, (_, k) => from + k);
      rows.push({ lines, show: fenced, hide: fenced, block: true });
    }
  const row = (lines, show, hide = show) => rows.push({ lines, show, hide });
  row(['Text', '10. ```', '# x', '```'], [], [3]);
  row(['- a', 'lazy', '   ```', '  # x', '   ```'], [2, 3, 4]);
  row(['-', '', '  ```', '  # x', '  ```'], [2, 3, 4]);
  row(['-', '', '    ```', '    # x', '    ```'], []);
  row(['- ```', '# x', '  ```', 'tail'], [0], [0, 1, 2, 3]);
  row(['- a', '', '\t```', '\t# x', '\t```'], [2, 3, 4]);
  row(['- a', '', '   ```', '  # x', '   ```'], [2, 3, 4]);
  row(['2. d', '  ```', '  # x', '  ```'], [1, 2, 3]);
  row(['> - ```sh', '>   # x', '>   ```'], [0, 1, 2]);
  row(['- > ```', '  > # x', '  > ```', '- b'], [0, 1, 2]);
  row(['```', '  > ```', '```'], [0, 1, 2]);
  return rows;
})();
const fencedAt = map => map.map((v, j) => (v ? j : -1)).filter(j => j >= 0);
const listFences = (ts, api) => {
  for (const row of LIST_FENCE_ROWS) for (const mode of ['show', 'hide']) {
    assert.deepEqual(fencedAt(ts.fenceMap(row.lines, mode, { lists: true })), row[mode], `${mode} ${JSON.stringify(row.lines)}`);
  }
  for (const row of LIST_FENCE_ROWS.filter(r => r.block)) {
    const blocks = api.parseBlocks(`# Decisions\n\n### DEC-0001\n\nStatus: Accepted\nDecision:\n${row.lines.join('\n')}\n\nAlso \`.ai/bin/protocol-lock.cjs\`.\n\n### DEC-0002\n\nPlain.\n`);
    assert.deepEqual(blocks.map(b => b.id), ['DEC-0001', 'DEC-0002'], JSON.stringify(row.lines));
    assert.ok(blocks[0].body.includes('Also `.ai/bin/protocol-lock.cjs`.'), `the rule after the fence stays in the block: ${JSON.stringify(row.lines)}`);
  }
};
const textSafe = require('../.ai/bin/lib/text-safe.cjs');

test('a fence after a list marker or in a list item is code at every depth, marker, place and fence kind; its comment lines end no decision block', () => {
  listFences(textSafe, index);
  assert.deepEqual(fencedAt(textSafe.fenceMap(['- ```sh', '  # install', '  ```'], 'show')), [], 'without opts.lists a list marker is text, as before');
});

// text-safe.cjs compiled with one change, and the index module compiled while the module cache holds that change for text-safe.cjs (the index
// reads its functions once, when it is compiled); the cache entry is put back after.
function withTextSafe(from, to) {
  const file = require.resolve('../.ai/bin/lib/text-safe.cjs');
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.split(from).length, 2, 'unique mutant anchor');
  const ts = new Module(file, module); ts.filename = file;
  ts.paths = Module._nodeModulePaths(path.dirname(file));
  ts._compile(text.replace(from, () => to), file);
  ts.loaded = true;
  const ix = require.resolve('../.ai/bin/protocol-index.cjs');
  const m = new Module(ix, module); m.filename = ix;
  m.paths = Module._nodeModulePaths(path.dirname(ix));
  const kept = require.cache[file];
  require.cache[file] = ts;
  try { m._compile(fs.readFileSync(ix, 'utf8'), ix); } finally { require.cache[file] = kept; }
  return [ts.exports, m.exports];
}

for (const [label, from, to] of [
  ['list markers are text', 'for (let k = LIST_MARK.exec(text); k; k = LIST_MARK.exec(text)) {', 'for (let k = null; k; k = LIST_MARK.exec(text)) {'],
  ['any marker interrupts a paragraph', 'Boolean(k0 && (indent < paraCol || (', 'Boolean(k0 && (true || ('],
  ['a fence of an item ends at its own indent', 'indent: lists ? col : indent, col,', 'indent, col,'],
  ['a fence closes after the end of its item', "open.col = Infinity; // `hide` past", "void 0; // `hide` past"],
  ['a quote in an item opens no fence', 'quoted: nested > 0 ||', 'quoted:'],
  ['a quote mark in a fence at the margin closes it', "const quote = inner ? '' :", 'const quote ='],
  ['a tab is one column', "const rest = lists ? stops(lines[i].slice(quote.length), quote.length) :", 'const rest = lists ? lines[i].slice(quote.length) :'],
  ['an empty item outlives a blank line', "if (lists && body === '') { if (empty) items.pop();", "if (lists && body === '') { if (false) items.pop();"],
]) {
  test(`text-safe mutant killed: ${label}`, () => {
    const [ts, ix] = withTextSafe(from, to);
    assert.throws(() => listFences(ts, ix), assert.AssertionError);
  });
}

test('index mutant killed: a fence in a list item is read as text', () => {
  const mutant = indexMutant("fenceMap(lines, 'show', { lists: true })", "fenceMap(lines, 'show')");
  assert.throws(() => listFences(textSafe, mutant), assert.AssertionError);
});

test('the normative line is the first sentence, numbering stripped, never a paraphrase', t => {
  const root = seed(t);
  const rows = build(root).rows;
  assert.equal(rows[0].norm, 'Every `.ps1` file is ASCII-only.');
  assert.equal(rows[0].trigger, 'owner-directive');
  assert.equal(rows[1].supersedes, 'DEC-0001');
});

test('the reverse index maps a path to the decisions that name it', t => {
  const root = seed(t);
  const result = build(root);
  assert.match(result.content, /`validate-protocol\.ps1` -> DEC-0002/);
  assert.match(result.content, /`\.ai\/bin\/protocol-lock\.cjs` -> DEC-0002/);
});

test('the index carries the source hash and --check detects a stale one', t => {
  const root = seed(t);
  const first = run(process.execPath, [path.join(root, '.ai/bin/protocol-index.cjs')], root);
  assert.equal(first.status, 0, first.stderr);
  const built = fs.readFileSync(path.join(root, index.OUTPUT), 'utf8');
  assert.match(built, /^- source sha256: [0-9a-f]{64}$/m);

  const fresh = run(process.execPath,
    [path.join(root, '.ai/bin/protocol-index.cjs'), '--check'], root);
  assert.equal(fresh.status, 0, fresh.stdout);

  // An index an earlier version built from the same source: the hash is right, the rows lack the marks of this version.
  const earlier = built.replace(/; in force/g, '');
  assert.notEqual(earlier, built);
  fs.writeFileSync(path.join(root, index.OUTPUT), earlier);
  const older = run(process.execPath, [path.join(root, '.ai/bin/protocol-index.cjs'), '--check'], root);
  assert.equal(older.status, 1, 'an index of another form is not current');
  assert.match(older.stdout, /stale; this version builds another text from the same source/);

  fs.appendFileSync(path.join(root, '.ai/DECISIONS.md'),
    `\n---\n\n${BLOCK('DEC-0003', '2026-01-03', 'A later decision changes the file.')}`);
  const stale = run(process.execPath,
    [path.join(root, '.ai/bin/protocol-index.cjs'), '--check'], root);
  assert.equal(stale.status, 1, 'a changed source must make the index stale');
  assert.match(stale.stdout, /stale; .*DECISIONS\.md has changed since it was built/);
});

test('the index is derived state and never claims authority', t => {
  const root = seed(t);
  const content = build(root).content;
  assert.match(content, /derived, disposable/);
  assert.match(content, /never cited as Evidence/);
  // It must live under the disposable runtime directory, not in tracked state.
  assert.match(index.OUTPUT.replace(/\\/g, '/'), /^\.ai\/runtime\//);
});
