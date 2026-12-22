'use strict';
// Review facts: what a review file must carry before it can accept a card or complete a task. Exact text facts only.
//   R-ADVISORY      the review declares an advisory mode (a Mode line or a Mode table cell with ADVISORY, or the
//                   [MODE: READ-ONLY ADVISORY] marker standing at the start of a line), read after the normalisation below
//   R-SHA           the Reviewed commit field of the header (Reviewed commit or Reviewed commit SHA, as a line or a table
//                   row) names a full 40-hex commit SHA that is not a placeholder (one digit repeated); with an expected SHA,
//                   every SHA of that field is exactly the expected one. A SHA in any other field (Baseline, a fix baseline,
//                   a note) or in a comment never counts
//   R-EXIT          the review states at least one exit code (an "exit N" / "exit code N" / "exit=N" text, or a table with an Exit,
//                   Exit code, Код or Код выхода column and a row whose exit cell starts with an integer token)
// The header is the text before the first line that is --- or starts with "## " (the whole file when neither appears).
// R-SHA reads only the header. R-ADVISORY reads the whole file outside closed fenced code blocks: a Mode line below the header
// border declares the mode as much as one above it, and a fence that is never closed hides nothing.
// Blockquoted Mode lines and body-list Mode examples are quotations; header-list Mode lines remain declarations.
// The explicit advisory marker still counts at the start of a line, even inside a blockquote or list.
// R-ADVISORY keeps gate-structure.cjs's comment, emphasis, table-cell and Mode-value rules and extends its Unicode
// handling: compatibility forms folded and combining marks dropped (NFKD: fullwidth letters and colon, accents), format
// characters dropped (a byte order mark, zero-width and direction marks), Unicode line separators turned into line breaks,
// every other Unicode space (a no-break space included) turned into a plain space, the Cyrillic, Greek and small-capital
// letters that look like a Latin one turned into it, comment delimiters into spaces, and a table row with a Mode cell
// read as a Mode line of each of its other cells. Emphasis and spaces inside Mode values are ignored, as in the validator.
// A Mode value is advisory when ADVISORY stands in it outside parentheses, or inside parentheses when the rest of the value
// does not say CERTIFYING ("Mode: CERTIFYING (not ADVISORY)" is certifying, "Mode: (ADVISORY)" is not). The marker counts
// only at the start of a line (after a list marker, a quote mark or a table bar): a marker quoted inside a sentence is a quote.
// Matching is case-insensitive.
const MODE_LINE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*)*[*_`]*Mode(?![a-z0-9])[*_`]*\s*:\s*([^\r\n]+)/gim;
const MODE_CELL = /^[*_`]*Mode(?![a-z0-9])[*_`]*[ \t]*:?/i;
const ADVISORY_MARKER = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*|\|[ \t]*)*\[[ \t*_`]*MODE[ \t*_`]*:[^\]\r\n]{0,80}ADVISORY[^\]\r\n]{0,80}\]?/im;
const REVIEWED_LINE = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*)*Reviewed[ \t]+commit(?:[ \t]+SHA)?[ \t]*:[ \t]*(.*)$/i;
const REVIEWED_CELL = /^Reviewed[ \t]+commit(?:[ \t]+SHA)?[ \t]*:?$/i;
const SHA40 = /(?<![0-9a-fA-F])[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
const EXIT_TEXT = /\bexit(?:[ \t]+code)?[ \t]*[=:]?[ \t]*-?\d{1,10}\b/i;
const { indentOf, fenceOf, startsBlock, LIST_MARKER, FENCE_CLOSE, THEMATIC } = require('./entry-text.cjs');
// Letters of other scripts that a reader takes for a Latin one: code point of the look-alike, the Latin letter.
const LOOKALIKES = new Map([
  [0x410, 'A'], [0x412, 'B'], [0x415, 'E'], [0x41A, 'K'], [0x41C, 'M'], [0x41D, 'H'], [0x41E, 'O'], [0x420, 'P'], [0x421, 'C'], [0x422, 'T'],
  [0x425, 'X'], [0x406, 'I'], [0x408, 'J'], [0x405, 'S'], [0x430, 'a'], [0x435, 'e'], [0x43E, 'o'], [0x440, 'p'], [0x441, 'c'], [0x445, 'x'],
  [0x443, 'y'], [0x456, 'i'], [0x458, 'j'], [0x455, 's'], [0x501, 'd'], [0x4CF, 'l'], [0x4BB, 'h'], [0x51B, 'q'], [0x51D, 'w'],
  [0x391, 'A'], [0x392, 'B'], [0x395, 'E'], [0x396, 'Z'], [0x397, 'H'], [0x399, 'I'], [0x39A, 'K'], [0x39C, 'M'], [0x39D, 'N'], [0x39F, 'O'],
  [0x3A1, 'P'], [0x3A4, 'T'], [0x3A5, 'Y'], [0x3A7, 'X'], [0x3BF, 'o'], [0x3BD, 'v'], [0x3B9, 'i'], [0x3C1, 'p'], [0x585, 'o'], [0x131, 'i'], [0x251, 'a'],
  [0x1D00, 'a'], [0x299, 'b'], [0x1D04, 'c'], [0x1D05, 'd'], [0x1D07, 'e'], [0x262, 'g'], [0x29C, 'h'], [0x26A, 'i'], [0x1D0A, 'j'], [0x1D0B, 'k'],
  [0x29F, 'l'], [0x1D0D, 'm'], [0x274, 'n'], [0x1D0F, 'o'], [0x1D18, 'p'], [0x280, 'r'], [0xA731, 's'], [0x1D1B, 't'], [0x1D1C, 'u'], [0x1D20, 'v'],
  [0x28F, 'y'], [0x1D22, 'z'],
]);
const LOOKALIKE = new RegExp(`[${[...LOOKALIKES.keys()].map(c => String.fromCodePoint(c)).join('')}]`, 'g');

// A leading integer token may be followed by a whitespace-separated remark.
// Decimal, hex, overlong and embedded numbers are not exit codes.
const exitColumn = cell => /^(?:exit(?:[ \t]+code)?|код(?:[ \t]+выхода)?)$/i.test(cell.replace(/[*_`]/g, '').trim());
const integerExit = cell => /^(-?\d{1,10})(?=\s|$)/.exec(cell.replace(/[*_`]/g, '').trim())?.[1] ?? null;
// A bare column header with no integer row states no exit code.
const cellsOf = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim());
function exitInTable(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!/^[ \t]*\|/.test(lines[i])) continue;
    const col = cellsOf(lines[i]).findIndex(exitColumn);
    for (let j = i + 1; col >= 0 && j < lines.length && /^[ \t]*\|/.test(lines[j]); j++) {
      if (integerExit(cellsOf(lines[j])[col] || '') !== null) return true;
    }
  }
  return false;
}
function headerOf(text) {
  const lines = String(text).split(/\r?\n/);
  const end = lines.findIndex(l => l.trim() === '---' || l.startsWith('## '));
  return end < 0 ? lines.join('\n') : lines.slice(0, end).join('\n');
}
// rbv14 (reading rbv13x F1, F2): the one block reader of a report. Every tool that judges a report takes its fenced code blocks from
// here: visibleText (and so certificationFacts, the landing, progressOf, executedChecks and chainSections), outsideFences (R-ADVISORY)
// and the counting gate (cert-verdict.cjs), so a line one of them hides is hidden by all. A fence follows CommonMark with the opener,
// closer and list rules of the journal entry model (entry-text.cjs): it opens on a run of three or more backticks or tildes indented
// up to three columns past its container, at the margin or in a list item (after the marker too); it closes on a run of its own
// character at least as long, indented up to three columns, with only blanks after it, or where its list item ends (a line that is
// not blank and is indented less than the content column of the item); a fence never closed runs to the end of the report. No fence
// opens in an HTML comment block (a line that opens with "<!--" up to three spaces in, to the line with "-->" or "--!>"), in raw
// text (from a line that opens with pre, script, style or textarea to the line with its closing tag), in another HTML block (from a
// line that opens with a tag to the next blank line) or in a quotation (">" up to three columns into its container): a fence there
// ends with its block. A line indented four columns or more past its container opens no fence (indented code, or a paragraph line).
// -> one entry per line (lines part at CRLF, CR or LF): { line, kind: fence, code (indented), comment, quote, blank or text; fence: the block of a
// fence line, whose ended says it ends before the report does; from: where a comment line is read for its end; html: the line
// is in a conservative HTML visibility region (not necessarily a lexical HTML block); looks: a fence-like line opening no fence }
const fenceLike = line => /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*(?:`{3,}|~{3,})/.test(line);
const LIST_MARK = /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)*/;
// The block elements (CommonMark HTML block 6): a line that starts with the tag of one is raw HTML for every renderer, and it ends a
// paragraph; so do a comment, a processing instruction, a declaration and the raw text elements (blocks 1 to 5).
const BLOCK_NAMES = new Set(('address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption ' +
  'figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param ' +
  'search section summary table tbody td tfoot th thead title tr track ul').split(' '));
const htmlBlock = rest => /^(?:<!--|<\?|<![A-Z]|<!\[CDATA\[)/.test(rest) || /^<(?:pre|script|style|textarea)(?=[\s>]|$)/i.test(rest) ||
  BLOCK_NAMES.has((/^<\/?([A-Za-z][A-Za-z0-9-]*)(?=[\s>]|\/>|$)/.exec(rest) || [])[1]?.toLowerCase());
// CommonMark HTML block 7: one complete tag and nothing after it but blanks.
// An incomplete tag or an inline tag followed by prose starts no HTML block.
const COMPLETE_HTML_TAG = /^(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
// The blanks at the start of a text that begins at a column, in columns (a tab to the next multiple of four) -> { width, rest }.
function blanksFrom(text, column) {
  let at = 0, to = column;
  for (; at < text.length && (text[at] === ' ' || text[at] === '\t'); at++) to = text[at] === ' ' ? to + 1 : to + 4 - (to % 4);
  return { width: to - column, rest: text.slice(at) };
}
function blockKinds(text) {
  const out = [], items = [];
  let fence = null, comment = false, html = false, rawText = false, htmlEnd = null, opaque = false, paragraph = false, quoted = null, inQuote = false, bare = false;
  for (const line of String(text).split(/\r\n?|\n/)) {
    let { width, rest } = indentOf(line);
    if (!line.trim()) opaque = false;
    // the list item of a fence ends at a line that is not blank and is indented less than its content column, and the fence with it
    if (fence && fence.depth && rest && width < items[fence.depth - 1]) { fence.ended = true; fence = null; }
    if (fence) {
      const run = FENCE_CLOSE.exec(rest);
      if (run && width - fence.column < 4 && run[1][0] === fence.mark[0] && run[1].length >= fence.mark.length) fence.ended = true;
      out.push({ line, kind: 'fence', fence });
      if (fence.ended) fence = null;
      continue;
    }
    if (comment) { comment = !/--!?>/.test(line); out.push({ line, kind: 'comment', from: 0 }); continue; }
    if (!line.trim()) {
      // a list item that opens empty ends at a blank line
      if (bare) items.pop();
      bare = false; html = htmlEnd !== null; paragraph = false; quoted = null;
      out.push({ line, kind: 'blank' });
      continue;
    }
    // A line that goes on the open paragraph (a lazy line) keeps its list items and its quotation open. The paragraph is in the
    // innermost container when the line is indented to its last list item and does not leave its quotation: there a setext underline
    // ends it, and a list item interrupts it only with content and from 1; out of that container any block start ends it.
    const inner = !(inQuote && !rest.startsWith('>')) && (!items.length || width >= items[items.length - 1]);
    const wasParagraph = paragraph && inner;
    const underline = paragraph && inner && /^(?:=+|-+)[ \t]*$/.test(rest);
    const starts = startsBlock(rest, paragraph && inner) || rest.startsWith('>') || htmlBlock(rest);
    if (!paragraph || starts) while (items.length && width < items[items.length - 1]) items.pop();
    bare = false;
    const column = items.length ? items[items.length - 1] : 0;
    const looks = !html && !rawText && fenceLike(line);
    if (!html && !rawText) {
      // a line of the open paragraph, indented code, a thematic break and a setext underline open no item and no fence
      const lazy = paragraph && (!starts || width - column >= 4);
      const flat = lazy || width - column >= 4 || THEMATIC.test(rest) || underline;
      let itemCode = false;
      for (let marker; !flat && (marker = LIST_MARKER.exec(rest));) {
        const after = rest.slice(marker[0].length), end = width + marker[0].length, gap = blanksFrom(after, end);
        if (!after.trim()) { items.push(end + 1); rest = ''; bare = true; break; }
        if (gap.width > 4) { items.push(end + 1); rest = ''; itemCode = true; break; }
        items.push(end + gap.width); width = end + gap.width; rest = gap.rest;
      }
      // Indented code cannot interrupt a paragraph. Its indent is measured
      // from the innermost list content column, including marker-line code.
      if (itemCode || (!paragraph && width - (items.at(-1) || 0) >= 4)) {
        out.push({ line, kind: 'code', looks }); inQuote = false;
        continue;
      }
      const mark = !flat && fenceOf(rest);
      if (mark) {
        fence = { mark, column: items.length ? items[items.length - 1] : 0, depth: items.length, ended: false };
        paragraph = false; inQuote = false;
        out.push({ line, kind: 'fence', fence });
        continue;
      }
      if (!flat && rest.startsWith('<!--')) {
        const from = line.indexOf('<!--') + 2;
        comment = !/--!?>/.test(line.slice(from));
        paragraph = false; inQuote = false;
        out.push({ line, kind: 'comment', from, looks });
        continue;
      }
      // a quotation: a fence inside it hides only quotation lines and ends with it, a paragraph inside it takes lazy lines
      if (!flat && rest.startsWith('>')) {
        const said = rest.replace(/^(?:>[ \t]*)+/, ''), run = FENCE_CLOSE.exec(said);
        inQuote = true;
        if (quoted) { if (run && run[1][0] === quoted[0] && run[1].length >= quoted.length) quoted = null; paragraph = false; }
        else if ((quoted = fenceOf(said))) paragraph = false;
        else paragraph = said !== '' && !/^#{1,6}(?:[ \t]|$)/.test(said);
        if (/^ {0,3}>/.test(line)) { out.push({ line, kind: 'quote', looks }); continue; }
      } else {
        quoted = null; inQuote = lazy && inQuote;
        if (/^ {0,3}>/.test(line)) { paragraph = true; inQuote = true; out.push({ line, kind: 'quote', looks }); continue; }
        // a paragraph goes on, or this line opens one: not an empty item, indented code, a heading, a break or a setext underline
        paragraph = lazy || (!flat && rest !== '' && !/^#{1,6}(?:[ \t]|$)/.test(rest) && !underline);
      }
    }
    const start = line.replace(LIST_MARK, '');
    // A type-7 HTML block cannot interrupt a paragraph: a closing raw-text
    // tag in ordinary prose must not swallow the following fence.
    // Types 1 and 3-5 end on their terminator, not on the next blank line.
    if (!html && !rawText && width - (items.at(-1) || 0) < 4) {
      if (!wasParagraph || htmlBlock(start)) {
        if (htmlBlock(start) || COMPLETE_HTML_TAG.test(start)) {
          if (/^<(?:pre|script|style|textarea)(?=[\s>]|$)/i.test(start)) {
            rawText = true; htmlEnd = /<\/(?:pre|script|style|textarea)>/i;
          } else if (start.startsWith('<?')) htmlEnd = /\?>/;
          else if (start.startsWith('<![CDATA[')) htmlEnd = /\]\]>/;
          else if (/^<![A-Z]/.test(start)) htmlEnd = />/;
          if (/^<[A-Za-z/!?]/.test(start)) html = true;
        }
      }
    }
    if (html || rawText) { inQuote = false; paragraph = false; }
    // The gate's conservative HTML visibility policy is broader than an HTML
    // block in CommonMark. Keep its opaque-to-blank region as output metadata;
    // it must never control where a real code fence opens.
    if (/^<[A-Za-z/!?]/.test(start)) opaque = true;
    out.push({ line, kind: 'text', html: html || rawText || opaque, looks });
    if (htmlEnd && htmlEnd.test(line)) { rawText = false; html = false; htmlEnd = null; }
  }
  return out;
}
// The text without its ended fenced code blocks. A fence that never ends runs to the end of the report: for R-ADVISORY it is not a
// block, everything after its opening line stays (a Mode line there still declares the mode).
function outsideFences(text) {
  return blockKinds(text).filter(k => !(k.kind === 'fence' && k.fence.ended)).filter(k => k.kind !== 'code').map(k => k.line).join('\n');
}
// The ATX heading of a line (CommonMark: up to three spaces, one to six #, then a blank or the end) -> { level, title } or null.
// One heading reader for the sections of a report: progressOf, chainSections and the findings of cert-verdict.cjs.
function headingOf(line) {
  const m = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/.exec(line);
  return m ? { level: m[1].length, title: (m[2] || '').trim() } : null;
}

const FINDING_SEAT = /^[a-z0-9_][a-z0-9._-]{0,63}$/;
const FINDING_CLASS = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const FINDING_REASONS = Object.freeze(['constructed-only', 'windows-timing', 'environment-only', 'documentation-only']);

function findingId(value) {
  const numeric = /^F-?([0-9]{1,6})$/.exec(value);
  if (numeric && Number(numeric[1]) > 0) return `F-${Number(numeric[1])}`;
  return /^F-[A-Z]{1,12}[1-9][0-9]{0,5}$/.test(value) ? value : null;
}

function findingRows(text, seat, { optionalSection = false } = {}) {
  const rows = [], problems = [], ids = new Set();
  if (!FINDING_SEAT.test(seat) || require('./launch-name.cjs').launchNameProblem(seat)) return { rows, problems: ['invalid reading seat'] };
  let section = false, sections = 0;
  for (const { line, kind, html } of blockKinds(text)) {
    if (kind !== 'text' || html) continue;
    const heading = headingOf(line);
    if (heading && heading.level <= 2) {
      section = line === '## Findings';
      if (section) sections++;
    }
    // Fold visible lookalikes for detection only. The original line must still match the canonical form.
    const candidate = line.normalize('NFKD').replace(/[\p{Mn}\p{Cf}]/gu, '')
      .replace(LOOKALIKE, c => LOOKALIKES.get(c.codePointAt(0))).replace(/\p{Pd}/gu, '-')
      .trim().replace(/^(?:[-*+]|\d+[.)]|\|)\s*/, '').replace(/[*_`]/g, '');
    const labeled = /^Finding(?:\s*:\s*([^\s|]+)?|[^\w|]+(F-?[A-Z]*\d+)(?=\s*\|))/i.exec(candidate);
    const table = /^(?:Finding[^\w|]+)?(F-?[A-Z]*\d+)\s*\|\s*(FAIL|BLOCKED|RECOMMENDATION|ADVISORY)\s*(?:\||$)/i.exec(candidate);
    if (!section && !/^(?:FAIL|BLOCKED)$/i.test(table?.[2] || '')) continue;
    if (!labeled && !table) continue;
    const match = /^- Finding: (\S+) \| (FAIL|BLOCKED|RECOMMENDATION|ADVISORY) \| (\S+) \| (\S+)$/.exec(line);
    const id = match && findingId(match[1]);
    if (!section || !id || !FINDING_CLASS.test(match[3]) || match[3].length > 64) {
      const named = findingId((labeled?.[1] || labeled?.[2] || table?.[1] || '').toUpperCase());
      problems.push(named ? `${named}: invalid finding row; use the canonical form in ## Findings` : 'invalid finding row');
      continue;
    }
    if (ids.has(id)) {
      problems.push(`duplicate finding id ${id}`);
      continue;
    }
    ids.add(id);
    const [, , verdict, defectClass, locator] = match;
    const blocking = verdict === 'FAIL' || verdict === 'BLOCKED';
    const expected = `docs/reviews/repro/${seat}/${id}.json`;
    const disposition = locator.startsWith('not-testable:') ? locator.slice(13) : null;
    if (blocking ? locator !== expected && !FINDING_REASONS.includes(disposition) : locator !== '-') {
      problems.push(`${id}: use its canonical reproduction path or a permitted disposition`);
      continue;
    }
    rows.push({ id: `${seat}:${id}`, verdict, defectClass, reproduction: locator === expected ? expected : null, disposition });
  }
  if (sections > 1 || (sections === 0 && !optionalSection)) problems.push('expected exactly one Findings section');
  return { rows, problems };
}
function modeText(text) {
  const folded = text.normalize('NFKD').replace(/[\p{Mn}\p{Cf}]/gu, '').replace(LOOKALIKE, c => LOOKALIKES.get(c.codePointAt(0)));
  const lines = folded.replace(/[\u0085\u2028\u2029]/g, '\n').replace(/[^\S\r\n]/g, ' ')
    .split('<!--').join(' ').split('-->').join(' ').replace(/(^|\n)([ \t]*)\* /g, '$1$2- ').replace(/[*_`]/g, '').split(/\r?\n/);
  const out = [];
  let body = false;
  for (const line of lines) {
    if (line.trim() === '---' || line.startsWith('## ')) body = true;
    // Blockquotes quote Mode lines; body lists can quote them too. A standalone
    // advisory marker still declares advisory, including inside a blockquote.
    if (/^[ \t]*>/.test(line) && !ADVISORY_MARKER.test(line)) continue;
    if (body && /^[ \t]*(?:[-+]|\d+[.)])[ \t]+Mode\s*:/i.test(line)) continue;
    out.push(line);
    if (!line.includes('|')) continue;
    const cells = line.split('|').map(c => c.trim());
    if (cells.some(c => MODE_CELL.test(c))) for (const c of cells) if (c) out.push(MODE_CELL.test(c) ? c : `Mode: ${c}`);
  }
  return out.join('\n');
}
// A Mode value declares advisory when ADVISORY stands outside its parentheses, or inside them when the rest of the value does
// not name a certifying mode.
function advisoryValue(value) {
  const flat = value.replace(/[ \t]/g, '');
  const outside = flat.replace(/\([^()]*\)/g, '');
  if (/ADVISORY/i.test(outside)) return true;
  return /ADVISORY/i.test(flat) && !/CERTIF/i.test(outside);
}
function isAdvisory(text) {
  const mode = modeText(outsideFences(text));
  return [...mode.matchAll(MODE_LINE)].some(m => advisoryValue(m[1])) || ADVISORY_MARKER.test(mode);
}
// The 40-hex SHAs of the Reviewed commit field(s) of the header: a "Reviewed commit[ SHA]: value" line or a table row
// whose cell is that label (the cells after it are its value). Compatibility forms are folded, emphasis is dropped, a
// comment is invisible; look-alike letters are not folded, so a label spelt with them is no label.
function reviewedShas(header) {
  const text = header.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\u0085\u2028\u2029]/g, '\n').replace(/[^\S\r\n]/g, ' ')
    .replace(/<!--[\s\S]*?-->/g, '').replace(/[*_`]/g, '');
  const found = [];
  const values = [];
  for (const line of text.split(/\r?\n/)) {
    const field = REVIEWED_LINE.exec(line);
    if (field) { values.push(field[1].trim()); found.push(...(field[1].match(SHA40) || [])); continue; }
    if (!line.includes('|')) continue;
    const cells = line.split('|').map(c => c.trim());
    const at = cells.findIndex(c => REVIEWED_CELL.test(c));
    if (at >= 0) { const value = cells.slice(at + 1).join(' ').trim(); values.push(value); found.push(...(value.match(SHA40) || [])); }
  }
  return { shas: found.map(s => s.toLowerCase()), values };
}
function reviewFacts(text, { expectedSha = null } = {}) {
  const t = String(text === undefined || text === null ? '' : text);
  const header = headerOf(t);
  const facts = [];
  const advisory = isAdvisory(t);
  facts.push(advisory ? { code: 'R-ADVISORY', ok: false, level: 'gate', detail: 'the review is written in READ-ONLY ADVISORY mode', fix: 'an advisory review never accepts a card or completes a task; a certifying seat writes Mode: CERTIFYING' } : { code: 'R-ADVISORY', ok: true, level: 'gate' });
  const field = reviewedShas(header);
  const shas = field.shas.filter(s => !/^(.)\1{39}$/.test(s));
  const expected = expectedSha ? String(expectedSha).toLowerCase() : null;
  if (!shas.length) facts.push({ code: 'R-SHA', ok: false, level: 'gate', detail: 'the Reviewed commit field of the header names no full commit SHA (missing or a placeholder)', fix: 'name the reviewed commit by its full 40-hex SHA in the Reviewed commit field of the header' });
  else if (expected && !field.shas.every(s => s === expected)) facts.push({ code: 'R-SHA', ok: false, level: 'gate', detail: `the Reviewed commit field of the header does not name only the sealed commit ${expected.slice(0, 12)}`, fix: 'review the sealed commit and name it, alone, in the Reviewed commit field of the header' });
  else facts.push({ code: 'R-SHA', ok: true, level: 'gate' });
  facts.push(EXIT_TEXT.test(t) || exitInTable(t) ? { code: 'R-EXIT', ok: true, level: 'gate' } : { code: 'R-EXIT', ok: false, level: 'gate', detail: 'the review states no exit code of any check it ran', fix: 'state each command the review ran with its exit code' });
  return facts;
}
const problems = facts => facts.filter(f => !f.ok).map(f => f.code);

// The certification minimum is defined here once. Basic reviewFacts remains
// available to historical/advisory readers; acceptance always uses this layer.
const MIN_EXECUTED_CHECKS = 2;
// The text a reader sees: the lines of the report outside its fenced code blocks (blockKinds: a fence closes only on a run of its
// own mark at least as long as its opening run, with nothing else on it, so an example neither ends its block early nor hides the
// text after it), then without its comments and its quotation lines.
function visibleText(text) {
  return blockKinds(text).filter(k => k.kind !== 'fence' && k.kind !== 'code').map(k => k.line).join('\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split('\n').filter(line => !/^\s*>/.test(line)).join('\n').normalize('NFKC').replace(/\p{Cf}/gu, '');
}
function headerValues(text, name) {
  const re = new RegExp(`^[ \\t]*(?:[-*+] +)?(?:\\*\\*)?(?:${name})(?:\\*\\*)?[ \\t]*:[ \\t]*(.*)$`, 'gim');
  return [...headerOf(visibleText(text)).matchAll(re)].map(m => m[1].trim());
}
function reviewedSha(text) {
  const { values } = reviewedShas(headerOf(visibleText(text)));
  if (values.length !== 1) return null;
  const m = /^`?([a-f0-9]{40})`?$/i.exec(values[0]);
  return m && !/^(.)\1{39}$/.test(m[1]) ? m[1].toLowerCase() : null;
}
// Diagnostic reader for a refusal message: the first full SHA of the one Reviewed commit field and the text written after it, so a
// refusal can name the note; a second SHA in the note leaves the field ambiguous (sha null). reviewedSha stays the acceptance reader.
function reviewedShaLine(text) {
  const { values } = reviewedShas(headerOf(visibleText(text)));
  if (values.length !== 1) return { sha: null, trailing: '' };
  const m = /^`?([a-f0-9]{40})`?(?![a-f0-9])(.*)$/i.exec(values[0]);
  if (!m || /^(.)\1{39}$/.test(m[1])) return { sha: null, trailing: '' };
  const trailing = m[2].trim();
  return { sha: (trailing.match(SHA40) || []).length ? null : m[1].toLowerCase(), trailing };
}
const tableCells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
function executedChecks(text) {
  const lines = visibleText(text).split('\n');
  const checks = new Map();
  const add = (command, exit) => {
    const c = command.replace(/^[\s`*_]+|[\s`*_]+$/g, '').trim();
    if (!/^[A-Za-z0-9_./\\:-]+(?:\s|$)/.test(c) || /^(?:none|n\/a|unknown|placeholder)$/i.test(c) ||
        /protocol-session\.cjs|protocol-handoff\.cjs\s+(?:record|rehash)\b/.test(c) || !/^-?\d{1,10}$/.test(exit)) return;
    checks.set(c.replace(/\s+/g, ' '), Number(exit));
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\|/.test(line) && i + 1 < lines.length) {
      const head = tableCells(line).map(c => c.replace(/[*_`]/g, '').toLowerCase());
      const command = head.findIndex(c => /^(?:command|команда)$/.test(c)), exit = head.findIndex(exitColumn);
      const divider = tableCells(lines[i + 1]);
      if (command >= 0 && exit >= 0 && divider.length === head.length && divider.every(c => /^:?-{3,}:?$/.test(c))) {
        for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j]); j++) {
          const cells = tableCells(lines[j]);
          if (cells.length === head.length) {
            const code = integerExit(cells[exit]);
            if (code !== null) add(cells[command], code);
          }
        }
      }
    }
    const m = /^\s*(?:[-*+] +)?(?:Checks?:\s*)?(.+?)\s*(?::|;|\s[-–]\s)?\s+\(?exit(?:\s+code)?\s*[=:]?\s*(-?\d{1,10})(?:\s|[.;,)]|$)/i.exec(line);
    if (m && !line.trim().startsWith('|')) add(m[1].replace(/[:;]$/, ''), m[2]);
  }
  return [...checks].map(([command, exit]) => ({ command, exit }));
}
// The progress table of a certifier report (certifier budget, docs/ops/cert-economy.cjs): a table whose first three header cells are
// exactly Audit item, State and Blocking, read from the visible text only (a table inside a code fence, a quote or a comment is an
// example, not progress). The table is the whole block from its header to the next heading or the end of the report: a blank line or a
// text line between two rows does not end it, so an open item written after one is read as well and can never slip past the acceptance
// path (F-01). A row is open unless its State is done (the State is read without letter case and without spacing, so done, DONE and
// ' done ' are one state); it could block unless its Blocking cell is no. One reader for the acceptance path below and the launcher:
// -> { tables, items: [{ item, state, blocking }], open: [items that are open and could block], statusPartial }.
function progressOf(text) {
  const lines = visibleText(text).split('\n');
  const clean = c => c.replace(/[*_`]/g, '').trim().toLowerCase();
  const items = []; let tables = 0;
  // the header of a progress table: its first three cells are exactly Audit item, State and Blocking
  const headOf = line => tableCells(line).map(clean);
  const isHead = head => head[0] === 'audit item' && head[1] === 'state' && head[2] === 'blocking';
  // Contract divider: one cell per header cell, three or more dashes and optional alignment colons.
  const isDivider = (line, cells) => {
    if (typeof line !== 'string' || !line.includes('|')) return false;
    const d = tableCells(line);
    return d.length === cells && d.every(c => /^:?-{3,}:?$/.test(c));
  };
  // a heading ends the block of a table
  const isHeading = line => headingOf(line) !== null;
  for (let i = 0; i + 1 < lines.length; i++) {
    // a table row has a pipe; the edge pipes are optional (a table without them is still a table), so a second table written
    // without them is read like the first and an open item in it can never slip past the acceptance path
    if (!lines[i].includes('|')) continue;
    const head = headOf(lines[i]);
    if (!isHead(head)) continue;
    if (!isDivider(lines[i + 1], head.length)) continue;
    tables++;
    // the block of the table: from its header to the next heading or the end of the report
    let end = lines.length;
    for (let k = i + 2; k < lines.length; k++) if (isHeading(lines[k])) { end = k; break; }
    let j = i + 2;
    for (; j < end; j++) {
      const line = lines[j];
      if (!line.trim()) continue;         // a blank line between two rows does not end the table
      if (!/\|/.test(line)) continue;      // a text line between two rows is not a row and does not end the table
      const rowHead = headOf(line);
      // the next table of the block: its header and its divider start it, the outer loop reads it
      if (isHead(rowHead)) { if (isDivider(lines[j + 1], rowHead.length)) break; continue; }
      const cells = tableCells(line);
      if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;  // a divider line is not a row
      items.push({ item: cells[0].replace(/[*_`]/g, '').trim(), state: clean(cells[1] || ''), blocking: clean(cells[2] || '') });
    }
    i = j - 1;
  }
  const statusPartial = [...visibleText(text).matchAll(/^[ \t]*(?:[-*+] +)?(?:\*\*)?(?:Status|Статус)(?:\*\*)?\s*:\s*([^\r\n]+)/gim)].some(m => /^PARTIAL\b/i.test(m[1].replace(/[*_`]/g, '').trim()));
  return { tables, items, open: items.filter(r => r.state !== 'done' && r.blocking !== 'no'), statusPartial };
}
// R-CHAIN (PROTO-DEC-0252 items 3 and 5): a CHAINED certifier report carries, for each earlier report path the
// launch contract named (opts.chain), exactly one section whose heading is `## Chain review: <path>`, holding at
// least two reproduction statements (`- Reproduction:` lines with content). Read on the visible text only, so a
// fenced, quoted or commented line can never fake a section or a reproduction. Without the sections the
// chained report fails acceptance (the launcher fails the seat; the report never silently turns advisory).
const CHAIN_HEAD = /^## Chain review: (\S+)\s*$/;
const CHAIN_REPRO = /^\s*[-*+] +Reproduction(?:\s+\d+)?\s*:\s*\S/;
function chainSections(text) {
  const sections = new Map();
  let current = null;
  for (const line of visibleText(text).split('\n')) {
    const head = CHAIN_HEAD.exec(line);
    if (head) { current = head[1]; if (!sections.has(current)) sections.set(current, 0); continue; }
    if (headingOf(line)) { current = null; continue; }
    if (current !== null && CHAIN_REPRO.test(line)) sections.set(current, sections.get(current) + 1);
  }
  return sections;
}
function chainFact(text, paths) {
  const sections = chainSections(text);
  const missing = paths.filter(p => !sections.has(p));
  const short = paths.filter(p => sections.has(p) && sections.get(p) < 2);
  const ok = missing.length === 0 && short.length === 0;
  return { code: 'R-CHAIN', ok, level: 'gate', detail: ok ? 'one review section per earlier report, each with at least two reproductions'
    : `chained review sections missing or thin: ${[...missing.map(p => `${p} (no section)`), ...short.map(p => `${p} (${sections.get(p)}/2 reproductions)`)].join('; ').slice(0, 200)}`,
    fix: 'write one "## Chain review: <path>" section per earlier report, each with at least two "- Reproduction:" lines (PROTO-DEC-0252 item 3)' };
}
function certificationFacts(text, { expectedSha = null, servedModel = null, chain = null } = {}) {
  // One answer for R-SHA and R-ADVISORY: both come from reviewFacts on the file itself (not on visibleText, which drops
  // an unclosed fence tail and every blockquote line), so a gate that reads certificationFacts and one that reads
  // reviewFacts agree on the same bytes. visibleText still feeds the facts that only certification has. The one extra
  // R-SHA rule of certification: the header names the reviewed commit by exactly one labelled line or table row.
  const raw = reviewFacts(String(text), { expectedSha });
  const facts = reviewFacts(visibleText(text)).filter(f => f.code === 'R-EXIT');
  const rawSha = raw.find(f => f.code === 'R-SHA');
  const labelled = reviewedShas(headerOf(String(text))).values.length;
  facts.unshift(raw.find(f => f.code === 'R-ADVISORY'), labelled > 1
    ? { code: 'R-SHA', ok: false, level: 'gate', detail: 'the header names the reviewed commit on more than one labelled line', fix: 'name the reviewed commit once, in the Reviewed commit field of the header' }
    : rawSha);
  const checks = executedChecks(text);
  facts.push({ code: 'R-CHECKS', ok: checks.length >= MIN_EXECUTED_CHECKS, level: 'gate', detail: `at least ${MIN_EXECUTED_CHECKS} distinct executed commands with integer exit codes are required` });
  const statuses = [...visibleText(text).matchAll(/^[ \t]*(?:[-*+] +)?(?:\*\*)?(?:Status|Статус)(?:\*\*)?\s*:\s*([^\r\n]+)/gim)].map(m => m[1].replace(/[*_`]/g, '').trim().toUpperCase());
  const unfinished = /^(?:(?:Status|Статус)\s*:\s*)?(?:IN PROGRESS|PROVISIONAL)$/im.test(visibleText(text).replace(/[*_`]/g, '').trim());
  // Only COMPLETE accepts one closed bracketed remark, with no trailing text.
  facts.push({ code: 'R-STATUS', ok: !unfinished && statuses.length > 0 && statuses.every(s => /^(?:FINAL|COMPLETED|ЗАВЕРШЁН|COMPLETE(?:[ \t]+(?:\([^()\r\n]*\)|\[[^\[\]\r\n]*\]))?)$/.test(s)), level: 'gate', detail: 'the review must have a final status and no unfinished status' });
  // A report with an audit item still open that could block is PARTIAL and never certifies, whatever its status and verdict say.
  const progress = progressOf(text);
  const partial = progress.statusPartial || progress.open.length > 0;
  facts.push({ code: 'R-PARTIAL', ok: !partial, level: 'gate', detail: partial ? `PARTIAL report: ${progress.open.length ? `open audit items that could block: ${progress.open.slice(0, 5).map(r => r.item.slice(0, 80)).join('; ')}` : 'Status: PARTIAL'}` : 'no open blocking audit item' });
  if (servedModel !== null) {
    const { canonicalModel } = require('./model-identity.cjs');
    const declared = headerValues(text, 'Reviewer[ -]model');
    const expected = canonicalModel(servedModel);
    let actual = 'UNKNOWN';
    if (declared.length === 1) {
      actual = canonicalModel(declared[0].replace(/^`|`$/g, ''));
    }
    facts.push({ code: 'R-MODEL', ok: expected !== 'UNKNOWN' && actual === expected, level: 'gate', detail: 'Reviewer model differs from the served-model proof of this seat run' });
  }
  if (chain !== null) facts.push(chainFact(text, chain));
  return facts;
}
module.exports = { headerOf, reviewFacts, problems, certificationFacts, reviewedSha, reviewedShaLine, executedChecks, progressOf, chainSections, visibleText, MIN_EXECUTED_CHECKS, LOOKALIKE, LOOKALIKES,
  blockKinds, headingOf, LIST_MARK, BLOCK_NAMES, findingId, findingRows, FINDING_CLASS, FINDING_SEAT, FINDING_REASONS };
