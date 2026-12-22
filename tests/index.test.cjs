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

  fs.appendFileSync(path.join(root, '.ai/DECISIONS.md'),
    `\n---\n\n${BLOCK('DEC-0003', '2026-01-03', 'A later decision changes the file.')}`);
  const stale = run(process.execPath,
    [path.join(root, '.ai/bin/protocol-index.cjs'), '--check'], root);
  assert.equal(stale.status, 1, 'a changed source must make the index stale');
  assert.match(stale.stdout, /stale/);
});

test('the index is derived state and never claims authority', t => {
  const root = seed(t);
  const content = build(root).content;
  assert.match(content, /derived, disposable/);
  assert.match(content, /never cited as Evidence/);
  // It must live under the disposable runtime directory, not in tracked state.
  assert.match(index.OUTPUT.replace(/\\/g, '/'), /^\.ai\/runtime\//);
});
