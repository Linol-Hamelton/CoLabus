'use strict';
// Local report checks, not launch/model/independence qualification; the one write is the gate ledger of a counted gate binding.
// Usage: cert-verdict.cjs WORKTREE [--sha FULL_SHA] [--report RELATIVE.md] [--json]
// READINGS-BY-VERDICT (measure A2 of release 2.0.3): a reading counts by its content, not by its form. It counts when its
// report names the exact head (R-SHA, R-EXACT-SHA), a parseable PASS or RECOMMENDATION (R-VERDICT), a findings section (R-FINDINGS)
// with no open blocking audit item (R-PARTIAL), and its Receipt-Owner's Evidence verifies against the current tree (R-RECEIPT: the
// tree digest covers the report bytes). Form-only facts never refuse: a journal entry that does not name the report (warning
// R-JOURNAL-UNMENTIONED) and a binding line the seat did not write (the gate writes it from the bytes it inspected and checks it
// against the binding history, so a rebinding or a changed report still refuses R-BINDING). The status is no form-only fact since
// rbv12: the report states it by the one exact line of the report template, and the refusal names that line (R-STATUS-FORM).
// Fix round rbv5 (reading rbv4p): an unfinished word anywhere in a status value refuses (R-STATUS); the findings section needs a
// visible line or a progress row (R-FINDINGS); a gate binding needs raw report bytes equal to the Git identity the receipt digest
// seals, and a counted gate binding is persisted in the gate ledger that every later inspection reads as binding history.
// Fix round rbv10 (reading rbv9x): the status and the findings are read as rendered (entities, tags, blanks, look-alike letters, text
// that is not rendered); the gate ledger is kept by the repository itself (one ref per report), not by the disposable runtime folder.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const safe = require('../lib/text-safe.cjs');
const { realInside, readFileGuarded } = require('../lib/path-safe.cjs');
const { certificationFacts, reviewedSha, reviewedShaLine, headerOf, progressOf, LOOKALIKE, LOOKALIKES, blockKinds, headingOf, LIST_MARK, BLOCK_NAMES } = require('../lib/review-facts.cjs');
const binding = require('../lib/review-binding.cjs');
const { readVerdict, listedVerdict } = require('../lib/verdict-read.cjs');
const { entryBody, readEvidence } = require('../protocol-handoff/evidence.cjs');
// What an entry claims is its text before its own Evidence block (the one entry text model; fenced text is entry text).
const { claimText } = require('../lib/entry-text.cjs');
const { verifyReceipt } = require('./cert-count.cjs');
const realPath = require('../lib/real-path.cjs');
const SHA = /^(?!([a-f0-9])\1{39}$)[a-f0-9]{40}$/;
const REPORT = /^docs\/reviews\/[A-Za-z0-9][A-Za-z0-9._-]*\.md$/;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
// rbv12 (reading rbv11x F1, F2, F3; order of the operator): after six rounds that each closed one encoding of the same two defects the
// status and the findings are read by allow-lists, no longer by lists of what refuses. Both read one text: the report as rendered,
// line for line, with everything that is not certainly shown as plain text blanked (rendered() below).
// Status (R-STATUS): the report counts only when it states its status by the line "Status: COMPLETE" or "Status: FINAL", exactly (the
// header line of the report template of a reader launch, the line before the verdict that the reader contract ends a report with), shown
// as written, in a header of field lines, with a blank line, a field line or a quotation below it (a value that goes on in the next
// line is another value). Every other status statement is unfinished, whatever it says, and no statement at all is unfinished too:
// a line whose first word is the label Status or Статус, in any markup, entity, blank, case or look-alike letter (plain() and fold()
// below), read in every line outside a fenced block, a quoted, commented or hidden one too. The exact line may stand more than once (the
// template header and the contract end are two lines). The unlabelled lines of rbv8 and rbv10 still refuse: a line that is only an
// unfinished phrase anywhere, a header line that opens with one; so does the status cell of a table row (rbv10). So every report this
// counts has a final status for the shared reader of landing.cjs as well. A statement quoted in a code span with words after it is an
// example (a table of cases, a finding about a status).
const fold = text => text.replace(LOOKALIKE, c => LOOKALIKES.get(c.codePointAt(0)));
// Named entities a renderer shows as a blank, as nothing, as a dash or as a mark of Markdown or of a status; a numeric reference is its
// character. Any other named entity is an unknown visible character: the caller says what it stands for (never a blank inside a word).
const words = (names, value) => names.split(' ').map(name => [name, value]);
const ENTITIES = new Map([
  ...words('Tab NewLine nbsp NonBreakingSpace ensp emsp emsp13 emsp14 numsp puncsp thinsp ThinSpace hairsp VeryThinSpace MediumSpace ThickSpace', ' '),
  ...words('shy zwnj zwj lrm rlm ZeroWidthSpace NegativeVeryThinSpace NegativeThinSpace NegativeMediumSpace NegativeThickSpace NoBreak ApplyFunction af InvisibleTimes it InvisibleComma ic', ''),
  ...words('hyphen dash ndash mdash horbar minus', '-'), ...words('colon', ':'), ...words('equals', '='), ...words('lowbar UnderBar', '_'),
  ...words('ast midast', '*'), ...words('grave DiacriticalGrave', '`'), ...words('num', '#'), ...words('vert verbar VerticalLine', '|'),
  ...words('lt LT', '<'), ...words('gt GT', '>'), ...words('amp AMP', '&'), ...words('quot QUOT', '"'), ...words('apos', "'"),
  ...words('period', '.'), ...words('comma', ','), ...words('semi', ';'), ...words('lpar', '('), ...words('rpar', ')'),
  ...words('lsqb lbrack', '['), ...words('rsqb rbrack', ']'), ...words('sol', '/'), ...words('bsol', '\\'), ...words('excl', '!'), ...words('quest', '?'),
]);
const decodeEntities = (text, unknown) => text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (all, dec, hex, name) => {
  if (name !== undefined) return ENTITIES.has(name) ? ENTITIES.get(name) : unknown;
  const point = dec !== undefined ? Number(dec) : parseInt(hex, 16);
  if (!(point > 0 && point <= 0x10FFFF) || (point >= 0xD800 && point <= 0xDFFF)) return unknown;
  const char = String.fromCodePoint(point);
  return /^[\s\u0085]$/.test(char) ? ' ' : char; // a line feed written as a reference is a blank, never a new line
});
// Tags that do not part two words; any other tag reads as a blank (IN<br>PROGRESS), these as nothing (PAR<b></b>TIAL).
const INLINE_TAG = /^(?:a|abbr|b|big|cite|code|del|em|font|i|ins|kbd|mark|q|s|samp|small|span|strike|strong|sub|sup|tt|u|var|wbr)$/i;
const TAG = /<\/?([A-Za-z][A-Za-z0-9-]*)(?:[^<>"'\n]|"[^"\n]*"|'[^'\n]*')*>/g;
// Letters that render as nothing (the Hangul fillers): no content and no part of a word.
const UNSEEN_LETTER = /[\u115F\u1160]/g;
// The text as rendered, line for line (a line is never joined to the next one; a Unicode line separator starts a line).
function plain(text, unknown = '\uFFFD') {
  return decodeEntities(text.replace(TAG, (all, name) => INLINE_TAG.test(name) ? '' : ' '), unknown)
    .normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').replace(UNSEEN_LETTER, '').replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .replace(/[\p{Pd}\u2212]/gu, '-').replace(/[\r\u0085\u2028\u2029\v\f]/g, '\n').replace(/[^\S\n]+/g, ' ');
}
const UNFINISHED_PHRASE = '(?:IN[ -]*PROGRESS|PROVISIONAL|PARTIAL(?:LY)?|DRAFT|PENDING|WIP|INCOMPLETE|UNFINISHED|ЧЕРНОВИК\\p{L}*|ЧАСТИЧН\\p{L}*|В[ -](?:РАБОТЕ|ПРОЦЕССЕ)|НЕЗАВЕРШ\\p{L}*|NOT[ -](?:COMPLETED?|FINISHED|DONE)|НЕ[ -]ЗАВЕРШ\\p{L}*)';
// rbv8 (reading rbv7p F2): a bare header line that opens with an unfinished word ("IN-PROGRESS", "IN PROGRESS, one item left") is an
// unlabelled status; it refuses here even beside a final status line (the shared reader of landing knows only the exact IN PROGRESS line).
const BARE_UNFINISHED = new RegExp(`^${UNFINISHED_PHRASE}(?![\\p{L}\\p{N}])`, 'iu');
const WHOLE_UNFINISHED = new RegExp(`^${UNFINISHED_PHRASE}$`, 'iu');
const FINAL_STATUS = /^ {0,3}Status: (?:COMPLETE|FINAL)[ \t]*$/;
// A copy of the exact line (quoted, indented) states nothing else; it is no final status unless it is the line itself, shown.
const FINAL_COPY = /^[ \t>]*Status: (?:COMPLETE|FINAL)[ \t]*$/;
// A header field line ("Verdict: PASS", "Receipt-Owner: name"): the only text that may stand directly above or below the status line.
const FIELD_LINE = /^\p{L}[\p{L}\p{N} ()/_.-]{0,40}:(?: |$)/u;
const UNFINISHED = new RegExp(`(?<![\\p{L}\\p{N}])${UNFINISHED_PHRASE}(?![\\p{L}\\p{N}])`, 'iu');
const STATUS_WORD = /^((?:[^\p{L}\p{N}\n]|\d+[.)] )*)(?:Status|Статус)(?![\p{L}\p{N}_])[*_`]*(.*)$/iu;
const STATUS_CELL = /^[^\p{L}\p{N}]*(?:Status|Статус)[*_`]*(?: ?[:=]?$| ?[:=] ?(.+)$| - (.+)$)/iu;
// A statement quoted in a code span that goes on with words after it ("`Status: IN PROGRESS` versus `COMPLETE`", a row of a table of
// cases, a finding about a status) is an example, not the status of the report; one that is nothing but the span is a status.
const QUOTED_EXAMPLE = /^(`+)[^`]*[:=-][^`]*\1[^\p{L}\p{N}]*[\p{L}\p{N}]/u;
const quoted = part => QUOTED_EXAMPLE.test(part.replace(/^[^\p{L}\p{N}`]*/u, ''));
// Whether a line (as plain() gives it) states a status. Its first word is the label: a statement when any mark follows the label (a
// colon, a dash, a table bar, a look-alike of one) or nothing does, whatever the value; when words follow it ("Status never decided" is
// prose), or when the label opens a code span ("`status`: exit 0" names a command; both measured in counted reports), only when
// what follows reads unfinished.
function statesStatus(line) {
  const word = !quoted(line) && STATUS_WORD.exec(line);
  return Boolean(word) && ((!word[1].endsWith('`') && !/^ *[\p{L}\p{N}]/u.test(word[2])) || UNFINISHED.test(word[2]));
}
// A table cell after the first is a case or a column ("| Path | Status | Judgement |", measured in counted reports): the rule of rbv10
// stands for it. The cell is the label, or opens with it before a colon, an equals sign or a dash, and its value with the cells after
// it reads unfinished. An escaped bar parts no cells; a line is a row only in a block of lines that holds the dashes row of a table.
const DASHES_ROW = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
function cellStatesStatus(line, read) {
  if (!line.includes('|')) return false;
  const cells = line.split(/(?<!\\)\|/).map(cell => read(plain(cell)).trim());
  return cells.some((cell, at) => { const m = !quoted(cell) && STATUS_CELL.exec(cell); return Boolean(m) && UNFINISHED.test([m[1] || m[2] || '', ...cells.slice(at + 1)].join(' ')); });
}
// A line without the comments that open and close in it ("Sta<!-- -->tus" reads Status).
function withoutComments(line) {
  let out = '';
  for (let i = 0; ;) {
    const from = line.indexOf('<!--', i), end = from < 0 ? null : /--!?>/.exec(line.slice(from + 2));
    if (!end) return out + line.slice(i);
    out += line.slice(i, from); i = from + 2 + end.index + end[0].length;
  }
}
// What keeps the status of the report from being final, in words for the refusal; null when the status is final.
function statusProblem(text) {
  const { lines, shown, read } = rendered(text);
  const either = (value, test) => test(value) || test(fold(value));
  // a line as its words, and once more with an HTML tag that parts two words read as the start of a line (<br>, <p>, <li>)
  const readings = part => [...plain(part).split('\n'), ...plain(part.replace(TAG, (all, name) => !INLINE_TAG.test(name) && HTML_NAMES.has(name.toLowerCase()) ? '\n' : all)).split('\n')];
  const states = part => readings(part).some(l => either(l, statesStatus));
  const named = (i, what) => `line ${i + 1} ${what}: ${JSON.stringify(read[i].trim().slice(0, 60))}`;
  const rows = new Set();
  for (let from = 0, to = 0; from < read.length; from = to + 1) {
    for (to = from; to < read.length && read[to].trim();) to++;
    if (read.slice(from, to).some(l => l.includes('|') && DASHES_ROW.test(l))) for (let i = from; i < to; i++) rows.add(i);
  }
  // every line outside a fenced block is read for a statement, a quoted, commented or hidden one too (also what follows a comment in it)
  const other = read.findIndex((line, i) => line && !FINAL_COPY.test(line) && ([withoutComments(line), ...line.split(/--!?>/).slice(1)].some(states) ||
    (rows.has(i) && (cellStatesStatus(line, cell => cell) || cellStatesStatus(line, fold)))));
  if (other >= 0) return named(other, 'states a status in another form');
  const final = lines.map((line, i) => i).filter(i => FINAL_STATUS.test(lines[i]) && shown[i] === lines[i]);
  if (!final.length) return 'no line states the status by the exact line, shown as written';
  // above the line, up to a blank line, a heading or the top: the lines of a header that opens with a field line (a field value may go
  // on in the next line, measured in two counted reports), no quotation and no list item (the line would end their paragraph);
  // below it: a blank line, a header field line or a quotation
  const above = i => {
    for (; i >= 0 && lines[i].trim() && !/^#{1,6} /.test(lines[i]); i--) if (/^ {0,3}>|^[ \t]*(?:[-*+]|\d+[.)])[ \t]/.test(lines[i])) return false;
    return FINAL_STATUS.test(lines[i + 1]) || FIELD_LINE.test(lines[i + 1]);
  };
  const below = line => line === undefined || !line.trim() || /^ {0,3}>/.test(line) || FIELD_LINE.test(line);
  const joined = final.find(i => !above(i - 1) || !below(lines[i + 1]));
  if (joined !== undefined) return named(joined, 'stands beside other text');
  // a line that is nothing but an unfinished phrase, inside any marks ("**PARTIAL**", "(draft)", "# WIP")
  const bare = line => line.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  // a labelled line ("Pending items: none") is a status only when its whole label is the unfinished phrase
  const opens = line => {
    const at = line.indexOf(':'), subject = at < 0 ? line : line.slice(0, at);
    return BARE_UNFINISHED.test(subject) && (at < 0 || !subject.replace(BARE_UNFINISHED, '').trim());
  };
  const header = headerOf(lines.join('\n')).split('\n').length;
  const lone = lines.findIndex(line => readings(line).map(bare).some(l => either(l, v => WHOLE_UNFINISHED.test(v))));
  if (lone >= 0) return named(lone, 'is an unfinished line');
  const opening = lines.slice(0, header).findIndex(line => readings(line).map(bare).some(l => either(l, opens)));
  return opening < 0 ? null : named(opening, 'is an unfinished header line');
}
const unfinishedStatus = text => statusProblem(text) !== null;
// The findings section (R-FINDINGS), in one of two machine-readable forms of the rendered text: a level 2 or 3 heading whose title (after
// an optional section number) starts with Findings or Находки and whose section (to the next heading of its level or higher) holds a
// line with a Latin or Russian letter or a digit, or at least one row of the progress table (Audit item, State, Blocking) that
// R-PARTIAL reads, where every item states whether it blocks. A report with neither is refused by name: its blocking findings cannot be
// shown to be visible. An empty heading or a table header with no row is no ledger; a fenced example is not visible text; a nested
// heading and a line indented four columns before any content (an indented code block) are no findings line (rbv5, rbv8).
// rbv12: the content is what rendered() leaves. The lawful form of a finding is plain Markdown; the refusal says so (R-FINDINGS-HIDDEN).
const FINDINGS_TITLE = /^(?:\d+(?:\.\d+)*[.)]? )?(?:Findings|Находки)(?![\p{L}\p{N}_])/iu;
const SEEN = /[A-Za-z0-9А-Яа-яЁё]/;
// The rendered text: the bytes of the report as written (no letter is folded: a look-alike of "<" is no tag), line for line, with all
// that is not certainly shown as plain text by every renderer blanked. Where two renderers could differ, the rule drops:
// - a fenced block is one whose opening line starts at the margin; a comment is one whose line it opens (to the line with its end);
//   both are dropped. A quotation and a block of lines from a line that starts with a tag (to the next blank line; from pre, script,
//   style or textarea to the line with their closing tag) are raw HTML for a renderer: none of it is content, every tag in it is a tag.
// - HTML: the text of an element is dropped from its opening tag to its closing tag, whatever the element (details, a hidden span, a
//   template). A closing tag closes only the innermost open element, and only where that is certain: in the line of its opening tag
//   when the line holds no backtick and no backslash, or at the start of a line for a block element (not after a fence that starts off
//   the margin). An element never closed, any other closing tag of an open element, a comment inside a line and anything after "<" and
//   a letter, "/", "!" or "?" that is no well-formed tag drop the rest of the report. A tag with an attribute value (a style, a
//   script handler, a style sheet link) and the elements script, style, body, html and frameset can hide what stands before them:
//   they drop the whole report. A void element (br, img) and an autolink are dropped alone, and so is a tag with no attribute whose
//   name is no HTML element (<path>, <name>: a placeholder of prose, measured in counted reader reports): it hides nothing.
// - a tag in a code span or after a backslash is text only where the span is certain: every backtick run of every line of the block
//   closes in its own line, no span of the line holds a table bar in a block with one, the line holds no link (a link end and a code
//   span bind differently in different readings) and no line of the block holds a link end that is not plain; else every tag is a tag.
// - a link: the text between the brackets stays, the address (a plain one, with no blank, bracket, quote or backslash) and the label of
//   a reference link are dropped; any other link end, and an image whose text is not plain, drop the rest of the block; the text of
//   an image is dropped; from a line that opens with "[" in a block that holds "]:" after it (a link definition, with its title lines)
//   the rest of the block is dropped.
// - a table: a row shows as many cells as the dashes row of its table holds; the cells after them are dropped.
// - a character reference (&nbsp; &#8203; &alpha;) is a blank.
// -> { lines: the lines kept, shown: the same lines as rendered, read: every line outside a fenced block, hid: the tag that dropped text }
const HTML_NAMES = new Set(('a abbr acronym address applet area article aside audio b base basefont bdi bdo bgsound big blink blockquote body br button canvas ' +
  'caption center cite code col colgroup command content data datalist dd del details dfn dialog dir div dl dt element em embed fencedframe fieldset figcaption ' +
  'figure font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe image img input ins isindex kbd keygen label legend li link ' +
  'listing main map mark marquee math menu menuitem meta meter multicol nav nextid nobr noembed noframes noscript object ol optgroup option output p param ' +
  'picture plaintext portal pre progress q rb rp rt rtc ruby s samp script search section select selectedcontent shadow slot small source spacer span strike ' +
  'strong style sub summary sup svg table tbody td template textarea tfoot th thead time title tr track tt u ul var video wbr xmp').split(' '));
const VOID = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
const RAW_TEXT = /^(?:pre|script|style|textarea)$/;
const WHOLE_PAGE = /^(?:script|style|body|html|frameset)$/;
const OPEN_TAG = /<([A-Za-z][A-Za-z0-9-]*)((?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*)[ \t]*(\/?)>/y;
const CLOSE_TAG = /<\/([A-Za-z][A-Za-z0-9-]*)[ \t]*>/y;
const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)>/y;
const ENTITY = /&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});/g;
const ESCAPABLE = /^[!-/:-@[-`{-~]$/;
const MARGIN = /^ {0,3}$/;
const LINK_MARK = /\]\(|\]\[|!\[/;
// A line that opens with "[" in a block that holds "]:" after it: a link definition for some renderer, with the lines of its title.
const definition = lines => { const last = lines.findLastIndex(l => l.includes(']:')); return lines.findIndex((l, k) => k <= last && /^\*?\[/.test(l.replace(LIST_MARK, ''))); };
const blank = part => part.replace(/[^\n]/g, ' ');
const at = (pattern, line, i) => { pattern.lastIndex = i; return pattern.exec(line); };
// The code spans of a line, [start, end) each, read from the left as a renderer does (an escaped backtick opens nothing, a backtick
// inside a tag neither); null when a backtick run does not close in the line.
function codeSpans(line) {
  const spans = [];
  for (let i = 0; i < line.length;) {
    if (line[i] === '\\' && ESCAPABLE.test(line[i + 1] || '')) { i += 2; continue; }
    const tag = line[i] === '<' && (at(AUTOLINK, line, i) || at(CLOSE_TAG, line, i) || at(OPEN_TAG, line, i));
    if (tag) { i += tag[0].length; continue; }
    if (line[i] !== '`') { i++; continue; }
    let end = i; while (line[end] === '`') end++;
    let close = -1;
    for (let k = end; k < line.length && close < 0;) {
      if (line[k] !== '`') { k++; continue; }
      let e = k; while (line[e] === '`') e++;
      if (e - k === end - i) close = e; else k = e;
    }
    if (close < 0) return null;
    spans.push([i, close]); i = close;
  }
  return spans;
}
// The links of a block of rendered lines: what a link shows is its text.
function withoutLinks(block) {
  const lines = block.split('\n'), from = definition(lines);
  if (from >= 0) return [...(from ? [withoutLinks(lines.slice(0, from).join('\n'))] : []), blank(lines.slice(from).join('\n'))].join('\n');
  let out = '';
  for (let i = 0; i < block.length;) {
    const image = block.startsWith('![', i) && at(/!\[[^[\]\\\n]*\]/y, block, i);
    if (block.startsWith('![', i) && !image) return out + blank(block.slice(i));
    if (image) { out += blank(image[0]); i += image[0].length; } else if (block[i] === ']') { out += block[i++]; } else { out += block[i++]; continue; }
    if (block[i] !== '(' && block[i] !== '[') continue;
    const end = at(block[i] === '(' ? /\([^\s()<>"'\\]*\)/y : /\[[^[\]\\\n]*\]/y, block, i);
    if (!end) return out + blank(block.slice(i));
    out += blank(end[0]); i += end[0].length;
  }
  return out;
}
// What each line of the report is for a renderer -> { lines: the text to render ('' for a fenced or commented line), raw: whether the
// line is raw HTML or a quotation, read: the line as written ('' for a fenced one), unsure: a line looks like a fence and opens none,
// deadFrom }. The blocks are those of the one block reader of a report (review-facts.cjs blockKinds, rbv14), the reader of the landing.
function lineKinds(text) {
  const lines = [], raw = [], read = [];
  let unsure = false, deadFrom = Infinity;
  const keep = (line, written, isRaw = false) => { lines.push(line); read.push(written); raw.push(isRaw); };
  blockKinds(text).forEach(({ line, kind, from, html, looks }, i) => {
    if (looks) unsure = true;
    if (kind === 'fence') return keep('', '');
    if (kind === 'code') return keep('', '');
    // the end of a comment; "--!>" ends it for a browser alone, so what follows is not certain
    if (kind === 'comment') {
      const end = /--!?>/.exec(line.slice(from));
      if (!end) return keep('', line);
      if (end[0] !== '-->') deadFrom = Math.min(deadFrom, i);
      const after = from + end.index + end[0].length;
      return keep(blank(line.slice(0, after)) + line.slice(after), line, true);
    }
    if (kind === 'quote') return keep(line, line, true);
    keep(line, line, Boolean(html));
  });
  return { lines, raw, read, unsure, deadFrom };
}
function rendered(text) {
  const { lines, raw, read, unsure, deadFrom } = lineKinds(text);
  const shown = []; const open = []; let dead = null, whole = null, element = null;
  for (let from = 0; from < lines.length;) {
    let to = from; while (to < lines.length && lines[to].trim()) to++;
    if (to === from) { shown.push(''); from++; continue; }
    const block = lines.slice(from, to), joined = block.join('\n');
    // a link end that does not close in its line as a plain one, or a link definition, may take a backtick of another line
    const plainLinks = line => line.replace(/!\[[^[\]\\]*\](?=[([])/g, ']').replace(/\]\([^\s()<>"'\\]*\)|\]\[[^[\]\\]*\]/g, '');
    const spans = block.map((l, k) => raw[from + k] ? [] : codeSpans(l));
    const unsound = spans.includes(null) || definition(block) >= 0 || block.some(l => LINK_MARK.test(plainLinks(l)));
    const bars = joined.includes('|');
    const certain = k => !unsound && !LINK_MARK.test(block[k]) && (!bars || spans[k].every(([a, b]) => !block[k].slice(a, b).includes('|')));
    const out = block.map((line, k) => {
      const index = from + k, span = new Map(certain(k) ? spans[k] : []);
      const cause = i => ({ line: index + 1, text: line.slice(i, i + 40) });
      if (index >= deadFrom) dead ||= cause(0);
      let text = '';
      for (let i = 0; i < line.length;) {
        if (dead) { text += blank(line.slice(i)); break; }
        const keep = !raw[index] && !open.length;
        if (!raw[index] && line[i] === '\\' && ESCAPABLE.test(line[i + 1] || '')) { text += '  '; i += 2; continue; }
        if (span.has(i)) { const end = span.get(i); text += keep ? line.slice(i, end).replace(/[^\p{L}\p{N}]/gu, ' ') : blank(line.slice(i, end)); i = end; continue; }
        if (line[i] !== '<' || !/[A-Za-z/!?]/.test(line[i + 1] || '')) { text += keep ? line[i] : ' '; i++; continue; }
        // a comment inside a line is certain only in raw HTML, closed in its line
        const comment = line.startsWith('<!--', i) && raw[index] && /--!?>/.exec(line.slice(i + 2));
        const link = !comment && at(AUTOLINK, line, i), close = !comment && !link && at(CLOSE_TAG, line, i), tag = !comment && !link && !close && at(OPEN_TAG, line, i);
        const name = ((close || tag || [])[1] || '').toLowerCase(), top = open.at(-1);
        if (comment ? comment[0] !== '-->' : !(link || close || tag)) { dead = cause(i); continue; }
        if (close && open.some(element => element.name === name)) {
          const same = top.line === index && !/[`\\]/.test(line);
          const opens = MARGIN.test(line.slice(0, i)) && !unsure && (BLOCK_NAMES.has(name) || (RAW_TEXT.test(name) && top.start));
          if (top.name !== name || !(same || opens)) { dead = cause(i); continue; }
          open.pop();
        } else if (tag && (WHOLE_PAGE.test(name) || tag[2].includes('='))) whole ||= cause(i);
        else if (tag && !VOID.test(name) && (tag[2] || tag[3] || HTML_NAMES.has(name))) { open.push({ name, line: index, start: MARGIN.test(line.slice(0, i)), cause: cause(i) }); element ||= cause(i); }
        const length = comment ? 2 + comment.index + 3 : (link || close || tag)[0].length;
        text += blank(line.slice(i, i + length)); i += length;
      }
      return text;
    });
    // a table shows as many cells of a row as its dashes row holds: the cells after them are not rendered
    const dashes = block.map(l => l.includes('|') && DASHES_ROW.test(l) ? l.trim().replace(/^\||\|$/g, '').split('|').length : 0);
    const first = dashes.findIndex(Boolean), width = Math.min(...dashes.filter(Boolean));
    const cells = first < 0 ? out : out.map((line, k) => {
      if (k <= first) return line;
      let i = /^[ \t]*\|?/.exec(line)[0].length;
      for (let n = 0; i < line.length; i++) if (line[i] === '|' && ++n === width) return line.slice(0, i + 1) + blank(line.slice(i + 1));
      return line;
    });
    shown.push(...withoutLinks(cells.join('\n')).replace(ENTITY, blank).split('\n'));
    from = to;
  }
  // the tag to name in a refusal: the one that drops the whole report, the rest of it, or an element that is never closed
  return { lines, read, shown: whole ? shown.map(blank) : shown, hid: whole || dead || (open[0] || {}).cause || element };
}
function hasFindings(text) {
  const { lines, shown } = rendered(text);
  for (let i = 0; i < shown.length; i++) {
    const head = headingOf(shown[i]), written = headingOf(lines[i]);
    if (!head || !written || head.level < 2 || head.level > 3 || !FINDINGS_TITLE.test(head.title) || !FINDINGS_TITLE.test(plain(written.title, 'x').trim())) continue;
    for (let j = i + 1; j < shown.length; j++) {
      const next = headingOf(shown[j]);
      if (next && next.level <= head.level) break;
      if (!next && !/^(?: {4}| {0,3}\t)/.test(lines[j]) && SEEN.test(shown[j])) return true;
    }
  }
  return progressOf(shown.join('\n')).items.length > 0;
}
const hidesText = text => rendered(text).hid;

function read(root, relative, withHash = false) {
  const got = readFileGuarded(root, path.resolve(root, relative), { maxBytes: 8 * 1024 * 1024 });
  if (!got.ok) throw Error('READ');
  const decoded = safe.decode(got.bytes, { bom: 'strip', crlf: 'normalise' });
  if (!decoded.ok) throw Error('TEXT');
  return withHash ? { text: decoded.text, sha256: require('node:crypto').createHash('sha256').update(got.bytes).digest('hex') } : decoded.text;
}
function git(root, args, input) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES'].includes(key.toUpperCase())));
  const r = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 1024 * 1024, ...(input === undefined ? {} : { input }),
    env: require('../repo-paths.cjs').closedGitEnv(env),
  });
  if (r.error || r.signal || r.status !== 0) throw Error('GIT');
  return r.stdout.trim();
}
// The receipt digest seals a report by its Git identity (attributes, line end conversion and clean filters applied), not by its raw
// bytes. A binding row of the seat's own record holds the raw sha256; a gate binding has only the digest, so it needs the raw bytes to
// be that identity: a CRLF rewrite after the record cannot keep the seal (R-BINDING R-REPORT-BYTES).
const rawIsIdentity = (root, relative) =>
  git(root, ['hash-object', '--', relative]) === git(root, ['hash-object', '--no-filters', '--', relative]);
// rbv8 (reading rbv7p F1): the receipt digest covers tracked and nonignored untracked paths only, a clean tracked path by its index
// entry. A gate binding needs the report inside that snapshot with its current bytes: an ignored report, or a tracked one whose bytes
// differ from its index entry while Git calls it clean (assume-unchanged, skip-worktree), refuses R-BINDING R-REPORT-UNSEALED.
function sealedReport(root, relative) {
  if (!git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', relative]).split('\0').includes(relative)) return false;
  const staged = git(root, ['ls-files', '--stage', '-z', '--', relative]).split('\0').filter(Boolean);
  if (!staged.length) return true; // untracked and not ignored: the snapshot hashes its current bytes
  const id = git(root, ['hash-object', '--', relative]);
  return staged.every(row => row.split(/\s+/)[1] === id) || git(root, ['status', '--porcelain=v1', '-z', '--', relative]) !== '';
}
// The gate ledger: the binding history of the gate bindings that counted. A counted gate binding is appended; every inspection reads
// the ledger as history, so the same report never counts for another owner (R-OWNER-REBOUND) or with other bytes (R-REVIEW-CHANGED).
// rbv10 (reading rbv9x F6): .ai/runtime is disposable (AGENTS.md section 1), and a ledger kept there was lost with it, so the report
// counted again for a second owner. The ledger is kept by the repository (Git is the durable layer, AGENTS.md section 10): one ref per
// report under refs/cert-verdict/bindings/, named by the sha256 of the report path and pointing at a blob that holds the row. The refs
// are outside the tree, so the receipt digest leaves them out; every worktree of the repository shares them; they last as long as the
// repository and are created only when absent (a second first count of the same report by another owner loses and refuses
// R-BINDING-LEDGER). A ref that cannot be read, or whose blob is no row of this report, refuses R-BINDING-HISTORY.
const LEDGER = 'refs/cert-verdict/bindings';
const reportKey = report => process.platform === 'win32' ? report.toLowerCase() : report;
const ledgerRef = report => `${LEDGER}/${require('node:crypto').createHash('sha256').update(reportKey(report)).digest('hex')}`;
function ledgerRow(root, report) {
  const listed = git(root, ['for-each-ref', '--format=%(objectname) %(objecttype)', ledgerRef(report)]);
  if (!listed) return null;
  const [object, type, ...more] = listed.split(/\s+/);
  if (type !== 'blob' || more.length) throw Error('R-BINDING-HISTORY');
  const row = JSON.parse(git(root, ['cat-file', 'blob', object]));
  if (!row || typeof row.path !== 'string' || reportKey(row.path) !== reportKey(report) || typeof row.owner !== 'string' ||
      !/^sha256:[a-f0-9]{64}$/.test(row.sha256)) throw Error('R-BINDING-HISTORY');
  return row;
}
function ledgerProblem(root, row) {
  let old;
  try { old = ledgerRow(root, row.path); } catch { return 'R-BINDING-HISTORY'; }
  if (old && old.owner !== row.owner) return 'R-OWNER-REBOUND';
  if (old && old.sha256 !== row.sha256) return 'R-REVIEW-CHANGED';
  return null;
}
function persistGateBinding(root, row) {
  const old = ledgerRow(root, row.path);
  // a row that appeared since the history was read is the same binding or a lost race, never a count
  if (old) { if (old.owner !== row.owner || old.sha256 !== row.sha256) throw Error('LEDGER'); return; }
  const blob = git(root, ['hash-object', '-w', '--stdin'], `${JSON.stringify({ path: row.path, owner: row.owner, sha256: row.sha256 })}\n`);
  // the empty old value: the ref is created only when it does not exist
  git(root, ['update-ref', ledgerRef(row.path), blob, '']);
}
function newestReport(root) {
  const dir = realInside(root, path.join(root, 'docs/reviews'));
  if (!dir.ok || !dir.exists || dir.type !== 'dir') throw Error('REPORT-DIR');
  const rows = fs.readdirSync(dir.real).filter(name => name.endsWith('.md') && !/audit-prompt/i.test(name))
    .map(name => {
      const relative = `docs/reviews/${name}`;
      const file = realInside(root, path.join(root, relative), { refuseHardlinks: true });
      if (!REPORT.test(relative) || !file.ok || !file.exists || file.type !== 'file') throw Error('REPORT-PATH');
      return { relative, time: fs.statSync(file.real).mtimeMs };
    });
  rows.sort((a, b) => b.time - a.time || compare(a.relative, b.relative));
  if (!rows.length) throw Error('REPORT-MISSING');
  return rows[0].relative;
}
function inspect(options, deps = {}) {
  const facts = [];
  const add = (code, ok) => facts.push({ code, ok: ok === true });
  const result = { status: 'NOT-COUNTED', scope: 'local-report', report: null, expectedSha: null,
    owner: null, reportStatus: [], verdict: null, reportSha256: null, facts, reasons: [], warnings: [] };
  const finish = () => {
    result.reasons = facts.filter(f => !f.ok).map(f => f.code);
    result.status = result.reasons.length ? 'NOT-COUNTED' : 'COUNTED';
    return result;
  };
  let root;
  try {
    root = realPath.realPathSync(path.resolve(options.worktree));
    const top = realPath.realPathSync(git(root, ['rev-parse', '--show-toplevel']));
    if (root !== top) throw Error('NOT-ROOT');
    add('WORKTREE', true);
  } catch { add('WORKTREE', false); return finish(); }
  try {
    result.expectedSha = options.sha === undefined ? git(root, ['rev-parse', 'HEAD']) : options.sha;
    if (typeof result.expectedSha !== 'string' || !SHA.test(result.expectedSha)) throw Error('SHA');
    // An arbitrary full hex string is not a sealed commit in this repository.
    if (git(root, ['cat-file', '-t', result.expectedSha]) !== 'commit') throw Error('COMMIT');
    add('EXPECTED-SHA', true);
  } catch { result.expectedSha = null; add('EXPECTED-SHA', false); }
  let text;
  try {
    result.report = options.report === undefined ? newestReport(root) : options.report;
    if (typeof result.report !== 'string' || !REPORT.test(result.report) || /audit-prompt/i.test(result.report)) throw Error('REPORT');
    const report = read(root, result.report, true);
    text = report.text;
    result.reportSha256 = report.sha256;
    add('REPORT-READ', true);
  } catch { result.report = null; add('REPORT-READ', false); return finish(); }
  // R-STATUS is read here (rbv12: the exact line or nothing); the shared certification facts accept every status this accepts.
  for (const f of certificationFacts(text, { expectedSha: result.expectedSha || 'INVALID' }).filter(f => f.level === 'gate')) add(f.code, f.code === 'R-STATUS' ? !unfinishedStatus(text) : f.ok);
  // Each refusal of the two readers names what it met and the lawful form.
  if (!facts.find(f => f.code === 'R-STATUS').ok) result.warnings.push(`R-STATUS-FORM: ${statusProblem(text)}; the status of a finished report is the line "Status: COMPLETE" (or "Status: FINAL") alone, exactly so, with no list mark, emphasis or remark, between blank lines or header field lines, and no other status line, table cell or unfinished line anywhere (an unfinished audit says Status: PARTIAL and is not counted)`);
  add('R-FINDINGS', hasFindings(text));
  const hidden = !facts.at(-1).ok && hidesText(text);
  if (hidden) result.warnings.push(`R-FINDINGS-HIDDEN: line ${hidden.line} ${JSON.stringify(hidden.text)}: the report holds HTML outside a code span; the text of an element, everything after a tag that is never closed, not well formed or closed where a renderer may not see it, and the whole report beside a tag with an attribute value, a script or a style, is no findings content: write the findings as plain Markdown, a quoted tag in a code span`);
  add('R-EXACT-SHA', result.expectedSha !== null && reviewedSha(text) === result.expectedSha);
  // The Reviewed commit field holds the full SHA alone; text after it refuses R-EXACT-SHA, and the refusal names that text and the fix.
  const named = reviewedShaLine(text);
  if (named.sha !== null && named.trailing) result.warnings.push(`R-SHA-TRAILING-TEXT: the Reviewed commit line carries text after the SHA (${JSON.stringify(named.trailing.slice(0, 80))}); write the full SHA alone on that line and move the note elsewhere`);
  const header = safe.ownLines(headerOf(text)).map(l => l.text).join('\n');
  // Diagnostic only: retain the actual labelled values, including annotations
  // and duplicates. reviewedSha remains the strict acceptance reader.
  result.reviewedCommitValues = [...binding.fields(header, 'Reviewed commit'), ...binding.fields(header, 'Reviewed commit SHA')];
  const modes = binding.fields(header, 'Mode');
  add('R-MODE', modes.length === 1 && modes[0].replace(/[*_`]/g, '').trim() === 'CERTIFYING');
  result.reportStatus = binding.fields(header, 'Status');
  const verdict = readVerdict(text), listed = verdict.reason === 'no-closing-verdict-line' && listedVerdict(text);
  result.verdict = verdict.token;
  add('R-VERDICT', ['PASS', 'RECOMMENDATION'].includes(result.verdict));
  if (listed) result.warnings.push(`R-VERDICT-LISTED: ${listed}`);
  result.owner = binding.reviewOwner(header);
  add('R-OWNER', result.owner !== null);
  if (result.owner) {
    let mentioned = false, problem = 'R-BINDING-MISSING';
    try {
      const journal = path.join(root, '.ai/worklog', `${result.owner}.md`);
      read(root, `.ai/worklog/${result.owner}.md`);
      const body = entryBody(journal);
      mentioned = body !== null && binding.mentionedReviews(claimText(body)).includes(result.report);
      const evidence = readEvidence(journal);
      if (evidence) problem = binding.verifyBindings(root, result.owner, evidence.body, result.report);
    } catch { /* an unreadable journal or Evidence writes no binding; R-RECEIPT refuses it on its own */ }
    // A fact for the reader of byte-identical copies (landing-ready readingReport), never a refusal here.
    result.journalNamed = mentioned;
    if (!mentioned) result.warnings.push('R-JOURNAL-UNMENTIONED: the newest journal entry of the Receipt-Owner does not name the report (not a refusal)');
    // The binding the seat did not write is written by the gate from the bytes it inspected, under the same history rules.
    if (problem === 'R-BINDING-MISSING') {
      result.binding = { path: result.report, owner: result.owner, sha256: `sha256:${result.reportSha256}`, source: 'gate' };
      try { problem = rawIsIdentity(root, result.report) ? null : 'R-REPORT-BYTES'; } catch { problem = 'R-REPORT-BYTES'; }
      if (problem === null) try { problem = sealedReport(root, result.report) ? null : 'R-REPORT-UNSEALED'; } catch { problem = 'R-REPORT-UNSEALED'; }
      if (problem === null) try { problem = binding.bindingProblem(root, result.binding); } catch { problem = 'R-BINDING-HISTORY'; }
    } else if (problem === null) result.binding = { path: result.report, owner: result.owner, sha256: `sha256:${result.reportSha256}`, source: 'evidence' };
    // The gate ledger is binding history for every binding, the one the seat recorded included.
    if (problem === null) problem = ledgerProblem(root, { path: result.report, owner: result.owner, sha256: `sha256:${result.reportSha256}` });
    add('R-BINDING', problem === null);
    if (problem !== null) result.bindingProblem = problem;
    try { add('R-RECEIPT', (deps.verifyReceipt || verifyReceipt)(root, result.owner)); }
    catch { add('R-RECEIPT', false); }
  }
  finish();
  // A counted gate binding enters the gate ledger; a ledger that cannot be written leaves the reading not counted.
  if (result.status === 'COUNTED' && result.binding && result.binding.source === 'gate' && deps.persist !== false) {
    try { persistGateBinding(root, result.binding); } catch { facts.find(f => f.code === 'R-BINDING').ok = false; result.bindingProblem = 'R-BINDING-LEDGER'; }
  }
  return finish();
}
function format(result, json = false) {
  if (json) return `${JSON.stringify(result)}\n`;
  return [`REPORT ${JSON.stringify(result.report)}`, `EXPECTED-SHA ${JSON.stringify(result.expectedSha)}`,
    `REVIEWED-COMMIT ${JSON.stringify(result.reviewedCommitValues || [])}`,
    `STATUS ${JSON.stringify(result.reportStatus)}`, `VERDICT ${JSON.stringify(result.verdict)}`, `OWNER ${JSON.stringify(result.owner)}`,
    ...result.facts.map(f => `${f.code} ${f.ok ? 'PASS' : 'FAIL'}`),
    ...result.warnings.map(w => `WARN ${w}`),
    ...(result.binding ? [`BINDING ${JSON.stringify(result.binding)}`] : []),
    ...(result.bindingProblem ? [`R-BINDING ${result.bindingProblem}`] : []),
    `${result.status}${result.reasons.length ? ` ${result.reasons.join(',')}` : ''}`].join('\n') + '\n';
}
function main(argv) {
  if (argv[0] === 'recover-finding-reading') {
    try {
      if (argv.length !== 6) throw Error('usage: recover-finding-reading WORKTREE STREAM SEAT HEAD REPORT');
      const [, worktree, stream, seat, head, report] = argv;
      if (!/^docs\/reviews\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,150}\.md$/.test(report)) throw Error('use the canonical repository report path');
      const root = path.resolve(worktree), verdict = readVerdict(read(root, report)).token;
      if (!verdict) throw Error('supply the preserved report with a closed verdict');
      require('../lib/finding-to-test.cjs').recoverReading({ git: (args, input) => git(root, args, input), root, stream, seat, head, report, verdict });
      process.stdout.write('FINDING-READING RECOVERED\n');
      return 0;
    } catch (error) {
      const detail = error.code === 'LANDING_FINDING_TO_TEST' ? error.message : 'check the original stream, seat, head and report path';
      process.stdout.write(`FINDING-READING REFUSED ${detail}\n`);
      return 2;
    }
  }
  const options = {}; let json = false;
  try {
    if (!argv[0] || argv[0].startsWith('--')) throw Error('USAGE');
    options.worktree = argv[0];
    for (let i = 1; i < argv.length; i++) {
      if (argv[i] === '--json' && !json) { json = true; continue; }
      const key = { '--sha': 'sha', '--report': 'report' }[argv[i]];
      if (!key || Object.hasOwn(options, key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw Error('USAGE');
      options[key] = argv[++i];
    }
    const result = inspect(options);
    process.stdout.write(format(result, json));
    return result.status === 'COUNTED' ? 0 : 1;
  } catch {
    const result = { status: 'NOT-COUNTED', reasons: ['INPUT-REFUSED'] };
    process.stdout.write(argv.includes('--json') ? `${JSON.stringify(result)}\n` : 'NOT-COUNTED INPUT-REFUSED\n');
    return 2;
  }
}
module.exports = { inspect, newestReport, format, main, ledgerRef };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
