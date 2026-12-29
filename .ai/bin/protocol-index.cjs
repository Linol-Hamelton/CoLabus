'use strict';

// Derives a compact, addressable index of .ai/DECISIONS.md.
//
// DECISIONS.md is append-only and never trimmed, so it grows without bound while
// every reviewer needs the norms in it. Re-reading 117 KB to find which decision
// binds one file is the cost this removes. The index is derived, disposable and
// lives under .ai/runtime/; it is never a source of truth. It carries the hash of
// the file it was built from, so a stale index is detectable rather than silently
// wrong. When the hash does not match, discard it and read DECISIONS.md.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fenceMap, maskMarkdown } = require('./lib/text-safe.cjs');

const SOURCE = path.join('.ai', 'DECISIONS.md');
const OUTPUT = path.join('.ai', 'runtime', 'decisions-index.md');
const TEMPLATE_ID = /^(PROTO-)?DEC-n+$/i;
const FIELD_LINE = /^(?:Status|Date|Title|Supersedes|Refines|Reopen-trigger|Approved by|Provenance|Scope|Note|Context|Decision|Reasoning|Alternatives rejected|Rejected|Consequences|Grant-[a-z-]+):/;
// `*` and `?` are allowed because `docs/reviews/*.md` is a real binding a decision can
// make. `<` and `>` stay out on purpose: `<prompt>.md` is a placeholder in prose, and
// admitting it would put paths in the index that no one can open.
const PATH_LIKE = /^[\p{L}\p{N}_.@/\\*?+-]+$/u;
const PATH_EXTENSION = /\.(md|cjs|js|ps1|json|jsonc|yml|yaml|toml|sh|txt)$/i;

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// A block runs from its "### <id>" heading to the next heading of its level or above (#, ## or ###) or the end:
// a later section of the document names no path for the block. A line inside a fenced code block is never a heading
// (a shell comment in an example ends nothing), also a fence after a list marker or in a list item (dcl14x F1: fenceMap
// reads list items as CommonMark containers); a fence that never closes fences nothing. A setext heading (a paragraph
// underlined with = or -, level 1 or 2, as the shared Markdown mask of text-safe.cjs classifies it) ends the block at its
// first line, the boundary the sanction reader of the ledger and the decision reader of post-landing use.
function parseBlocks(text) {
  const lines = text.split(/\r?\n/);
  const fenced = fenceMap(lines, 'show', { lists: true });
  const setext = new Set(maskMarkdown(text).lines.filter(l => !l.masked && l.kinds.includes('setext-heading')).map(l => l.line - 1));
  const blocks = [];
  let current = null;
  for (const [i, line] of lines.entries()) {
    if (fenced[i]) {
      if (current) current.body.push(line);
      continue;
    }
    const heading = line.match(/^### +(\S+) *$/);
    if (heading) {
      if (current) blocks.push(current);
      current = { id: heading[1], body: [] };
      continue;
    }
    if (setext.has(i) || /^ {0,3}#{1,3}(?:[ \t]|$)/.test(line)) {
      if (current) blocks.push(current);
      current = null;
      continue;
    }
    if (current) current.body.push(line);
  }
  if (current) blocks.push(current);
  return blocks.filter(block => !TEMPLATE_ID.test(block.id));
}

function field(body, name) {
  const prefix = `${name}:`;
  for (const line of body) {
    if (line.startsWith(prefix)) return line.slice(prefix.length).trim();
  }
  return '';
}

// Every text a field of the block holds: it runs from the field name to the next empty line or the next line that begins
// with a field name, its lines joined by one blank (a list item opens a clause of its own). A line of a fenced example is
// no field.
function fieldTexts(body, name) {
  const fenced = fenceMap(body, 'show', { lists: true });
  const texts = [];
  for (let i = 0; i < body.length; i += 1) {
    if (fenced[i] || !body[i].startsWith(`${name}:`)) continue;
    const lines = [body[i].slice(name.length + 1)];
    while (i + 1 < body.length && body[i + 1].trim() && !fenced[i + 1] && !FIELD_LINE.test(body[i + 1])) {
      i += 1;
      lines.push(body[i].replace(/^\s*[-*+]\s+/, '; '));
    }
    texts.push(lines.join(' ').replace(/\s+/g, ' ').replace(/^[ ;]+/, '').trim());
  }
  return texts;
}

// One id, a list of ids joined by nothing but a comma, "and" or a slash, or a range of ids; a later id may be a bare number, but not after a dash.
const END = String.raw`(?!\w|-(?!(?:PROTO-)?DEC-\d{4}))`;
const ID_LIST = new RegExp(String.raw`(?<![\w-])(?:PROTO-)?DEC-\d{4}${END}(?:(?:(?:, and |, | and |/|\.\.| to )(?:(?:PROTO-)?DEC-)?|[-\u2013](?:PROTO-)?DEC-)\d{4}${END})*`, 'g');
const NOT_A_TARGET = /(?:conflicts with|the rest of) (?:items? [^;]{1,60} of )?$/i;

function idsOf(list) {
  const ids = [];
  let prefix = '';
  let last = 0;
  for (const [, range, named, digits] of list.matchAll(/(\.\.| to |[-\u2013])?((?:PROTO-)?DEC-)?(\d{4})/g)) {
    if (named) prefix = named;
    for (let n = range ? last + 1 : Number(digits); n <= Number(digits); n += 1) ids.push(`${prefix}${String(n).padStart(4, '0')}`);
    last = Number(digits);
  }
  return ids;
}

const limitOf = text => (/[\p{L}\p{N}]/u.test(text) ? text.replace(/^(?:[\s,;.:`*-]|and\b)+|[\s,;.:`*-]+$/g, '') : '');

// The ids one field text names as its targets, each with the words that limit it ('' when no word does). An id in round
// brackets, after "conflicts with" or after "the rest of" is a reference and no target; a text that begins with "nothing"
// or "none" names none. The words between two targets are parted at the last semicolon there, else at the last comma or
// "and"; words that nothing parts limit both. A limit of a list of ids limits every id of the list, and a round bracket that
// never closes limits every id after it.
function targetsOf(text) {
  if (/^(?:nothing|none)\b/i.test(text)) return [];
  const signs = text.split('');
  const open = [];
  for (const [i, sign] of [...signs.entries()]) {
    if (sign === '(') open.push(i);
    else if (sign === ')' && open.length) signs.fill('\0', open.pop(), i + 1);
  }
  const plain = signs.join('');
  const lists = [...plain.matchAll(ID_LIST)].filter(m => !NOT_A_TARGET.test(plain.slice(0, m.index)));
  let before = lists.length ? text.slice(0, lists[0].index) : '';
  return lists.flatMap((m, i) => {
    const from = m.index + m[0].length;
    const to = i + 1 < lists.length ? lists[i + 1].index : text.length;
    const gap = plain.slice(from, to);
    const semicolon = gap.lastIndexOf(';');
    const cut = semicolon >= 0 ? semicolon : Math.max(gap.lastIndexOf(','), gap.lastIndexOf(' and '));
    const parted = i + 1 < lists.length && cut >= 0;
    const words = [before, text.slice(from, parted ? from + cut : to)].map(limitOf).filter(Boolean).join(' ... ') || (m.index > open[0] ? limitOf(text.slice(open[0])) : '');
    before = text.slice(parted ? from + cut : from, to);
    return idsOf(m[0]).map(id => ({ id, words }));
  });
}

// Which blocks are in force by the two fields Supersedes and Refines, for each id of the log. value is "in force", "replaced
// in part" or "replaced", and null for a block that is neither accepted nor replaced; by names the blocks that replace it or
// a part of it, refinedBy the blocks that refine it, each with its limiting words. A block is replaced only when a block
// names it without any limiting word or when its own Status line says so; words that are not clear make it replaced in part
// and are shown. Only an accepted block replaces or refines; one whose Status line says Superseded was accepted before, so
// what it replaced stays replaced. The text of the blocks decides, never this answer.
function inForce(blocks) {
  const answers = new Map(blocks.map(block => [block.id, { value: null, by: [], refinedBy: [] }]));
  const superseded = status => /^Superseded\b/i.test(status);
  const add = (list, id, words) => {
    const known = list.find(x => x.id === id);
    if (!known) list.push({ id, words });
    else if (words) known.words = known.words ? `${known.words}; ${words}` : words;
  };
  for (const block of blocks) {
    const status = field(block.body, 'Status');
    if (status !== 'Accepted' && !superseded(status)) continue;
    for (const [name, key] of [['Supersedes', 'by'], ['Refines', 'refinedBy']]) {
      for (const { id, words } of fieldTexts(block.body, name).flatMap(targetsOf)) {
        if (id !== block.id && answers.has(id)) add(answers.get(id)[key], block.id, words);
      }
    }
  }
  for (const block of blocks) {
    const status = field(block.body, 'Status');
    const answer = answers.get(block.id);
    if (superseded(status)) for (const { id } of targetsOf(status)) if (!answer.by.some(x => x.id === id)) answer.by.push({ id, words: '' });
    if (superseded(status) || answer.by.some(x => !x.words)) answer.value = 'replaced';
    else if (status === 'Accepted') answer.value = answer.by.length ? 'replaced in part' : 'in force';
  }
  return answers;
}

const WORDS_SHOWN = 200;
const shownWords = words => ([...words].length > WORDS_SHOWN ? `${[...words].slice(0, WORDS_SHOWN).join('')} [cut at ${WORDS_SHOWN} characters]` : words);
// The value of one row with the ids to read; a block without a value shows its Status words alone.
function forceMark({ value, by, refinedBy }) {
  if (value === null) return '';
  const names = list => list.map(x => x.id).join(', ');
  const read = by.length ? `, read ${value === 'replaced' ? '' : 'also '}${names(by)}` : '';
  return `${value}${read}${refinedBy.length ? `, refined by ${names(refinedBy)}` : ''}`;
}

// The first normative statement: item 1 when the Decision is numbered, otherwise
// the first sentence. Deterministic extraction, never a paraphrase.
function firstNorm(body) {
  const start = body.findIndex(line => line.startsWith('Decision:'));
  if (start === -1) return '';
  const collected = [];
  for (let i = start + 1; i < body.length; i += 1) {
    const line = body[i];
    if (/^[A-Z][A-Za-z ]+:$/.test(line.trim()) && collected.length) break;
    if (line.trim()) collected.push(line.trim());
    else if (collected.length) break;
  }
  let text = collected.join(' ').replace(/^1\.\s*/, '').trim();
  const sentence = text.match(/^(.+?[.!?])(\s|$)/);
  if (sentence) text = sentence[1];
  return text.length > 220 ? `${text.slice(0, 217)}...` : text;
}

// Paths the block binds, taken only from backticked tokens so prose cannot leak in.
// A bare name with no slash and no known extension - LICENSE, Makefile - is a path
// only if the repository actually holds it. Asking the filesystem beats guessing from
// shape, and guessing from shape is what dropped these references before.
function looksLikePath(token, root) {
  if (!PATH_LIKE.test(token) || token.length > 120) return false;
  if (token.includes('/') || PATH_EXTENSION.test(token)) return true;
  if (!root) return false;
  try { return fs.existsSync(path.join(root, token)); } catch { return false; }
}

function boundPaths(body, root) {
  const found = new Set();
  const matches = body.join('\n').match(/`[^`\n]+`/g) || [];
  for (const raw of matches) {
    const token = raw.slice(1, -1).trim();
    if (looksLikePath(token, root)) found.add(token.replace(/\\/g, '/'));
  }
  return [...found].sort();
}

function build(root) {
  const sourcePath = path.join(root, SOURCE);
  const text = fs.readFileSync(sourcePath, 'utf8');
  const blocks = parseBlocks(text);
  const force = inForce(blocks);
  const reverse = new Map();

  const rows = blocks.map(block => {
    const paths = boundPaths(block.body, root);
    for (const item of paths) {
      if (!reverse.has(item)) reverse.set(item, []);
      reverse.get(item).push(block.id);
    }
    return {
      id: block.id,
      status: field(block.body, 'Status'),
      date: field(block.body, 'Date'),
      supersedes: fieldTexts(block.body, 'Supersedes').join('; '),
      force: force.get(block.id),
      trigger: field(block.body, 'Reopen-trigger'),
      norm: firstNorm(block.body),
      paths,
    };
  });

  const out = [];
  out.push('# Decisions index (derived, disposable)');
  out.push('');
  out.push(`Built from \`${SOURCE.replace(/\\/g, '/')}\` at ${new Date().toISOString()}.`);
  out.push('');
  out.push(`- source sha256: ${sha256(text)}`);
  out.push(`- source bytes: ${Buffer.byteLength(text, 'utf8')}`);
  out.push(`- blocks indexed: ${rows.length}`);
  out.push('');
  out.push('This file is not a source of truth and is never cited as Evidence. It points');
  out.push('at decisions; it does not restate them. Before relying on a line here, open the');
  out.push('block it names. Re-run `node .ai/bin/protocol-index.cjs` when the hash above does');
  out.push('not match `.ai/DECISIONS.md`; `--check` reports that without rewriting anything.');
  out.push('');
  out.push('## Blocks');
  out.push('');
  out.push('A row names the other blocks to read with it: "in force", "replaced in part" and');
  out.push('"replaced" speak only of the fields Supersedes and Refines of the log. The text of');
  out.push('the blocks decides; a later text can change an item and name the block in no field.');
  out.push('');
  for (const row of rows) {
    const marks = [[row.status, row.date].filter(Boolean).join(', '), forceMark(row.force)].filter(Boolean).join('; ');
    const extra = [];
    if (row.supersedes) extra.push(`supersedes: ${row.supersedes}`);
    if (row.trigger) extra.push(`reopen: ${row.trigger}`);
    if (row.paths.length) extra.push(`${row.paths.length} bound path(s)`);
    out.push(`- **${row.id}** (${marks})${row.norm ? ` - ${row.norm}` : ''}`);
    if (extra.length) out.push(`  - ${extra.join('; ')}`);
    if (row.force.value === 'replaced in part') for (const x of row.force.by) out.push(`  - part replaced by ${x.id}: ${shownWords(x.words)}`);
  }
  out.push('');
  out.push('## Paths a decision names');
  out.push('');
  out.push('Before changing one of these, read the blocks listed beside it.');
  out.push('');
  const sortedPaths = [...reverse.keys()].sort();
  for (const item of sortedPaths) {
    out.push(`- \`${item}\` -> ${reverse.get(item).join(', ')}`);
  }
  out.push('');
  return { content: out.join('\n'), rows, sourceHash: sha256(text), pathCount: sortedPaths.length };
}

// An index without its build time, the one line in which two builds of one source differ.
const timeless = content => content.replace(/^Built from .*$/m, '');
function currentIndex(root) {
  const file = path.join(root, OUTPUT);
  return fs.existsSync(file) ? timeless(fs.readFileSync(file, 'utf8')) : null;
}

function main(argv) {
  const root = process.cwd();
  const check = argv.includes('--check');
  // A missing decision log is an ordinary situation in a fresh checkout, not a crash.
  // An ENOENT stack tells the reader nothing about what to do next.
  if (!fs.existsSync(path.join(root, SOURCE))) {
    process.stdout.write(`${SOURCE} not found in ${root}; nothing to index\n`);
    return 2;
  }
  const result = build(root);
  if (check) {
    const recorded = currentIndex(root);
    if (recorded === null) {
      process.stdout.write(`${OUTPUT}: missing; run without --check to build it\n`);
      return 1;
    }
    if (recorded !== timeless(`${result.content}\n`)) {
      process.stdout.write(`${OUTPUT}: stale; ${recorded.includes(result.sourceHash) ? 'this version builds another text from the same source, run without --check to build it' : `${SOURCE} has changed since it was built`}\n`);
      return 1;
    }
    process.stdout.write(`${OUTPUT}: current for ${SOURCE}\n`);
    return 0;
  }
  const file = path.join(root, OUTPUT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${result.content}\n`, 'utf8');
  const bytes = Buffer.byteLength(result.content, 'utf8');
  process.stdout.write(
    `${OUTPUT}: ${result.rows.length} block(s), ${result.pathCount} path(s), ${bytes} bytes\n`);
  return 0;
}

if (require.main === module && !require('./lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exit(main(process.argv.slice(2)));

module.exports = { build, parseBlocks, inForce, firstNorm, boundPaths, main, OUTPUT, SOURCE };
