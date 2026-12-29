'use strict';
// packet-gate.cjs - the launch gate of the compiled packet. It decides nothing while its key in the coupled-set registry is off at the
// candidate commit and on the integration line (protocol-context.cjs gateAt); the key is separate from the switch of the packet context.
// While the gate is on, an author or certifier launch starts only with the packet of its role, made for the head and the kernel it starts
// on, from a commit whose decision log holds every accepted block of the main checkout and of the integration line; while the context is
// switched on too, that packet carries the architecture context of its task. Any other start is refused before the client by one of five named codes (CODES), with the
// line of the call file and a launch record. The one way past a refusal is a dated, open row of the kernel bypass register on the base
// commit whose kernel home is the packet compiler, inside its launch limit and its age; the launch record names the row and the number of
// its use. No environment value opens the gate. A pre-review launch is never stopped: the same findings are warnings and it goes on.
// The certifier and fixer engines and the dispatcher call these functions at their gate points. The readers take the git runner of the
// launcher and read git objects of the launched worktree, the decision log of its main checkout and the folder of the launch records.
const fs = require('node:fs');
const path = require('node:path');

const CODES = Object.freeze({
  required: 'PACKET_REQUIRED_REFUSED', context: 'PACKET_CONTEXT_REQUIRED_REFUSED', stale: 'PACKET_STALE_REFUSED',
  floor: 'CONTEXT_FLOOR_OVER_BUDGET', decisions: 'DECISIONS_AHEAD_REFUSED',
});
const CODE_SET = new Set(Object.values(CODES));
// The launch roles the gate stops (an author round, a fix round, a certification) and the one it only warns (a pre-review).
const REQUIRED = new Set(['author', 'fixer', 'certifier']);
const ADVISORY = new Set(['pre-review']);
const gateOf = launchRole => (REQUIRED.has(launchRole) ? 'required' : ADVISORY.has(launchRole) ? 'advisory' : null);
// The same for a dispatch slot, which names the packet role of its seat: an executor or a checker is stopped, a reviewer warned. A role is
// looked up among the own keys of the table only, so a name the object inherits (constructor, toString, __proto__) is no role.
const SLOT_GATE = Object.freeze({ implementer: 'required', fixer: 'required', drafter: 'required', synthesiser: 'required', certifier: 'required', auditor: 'required', reviewer: 'advisory' });
const slotGateOf = role => (typeof role === 'string' && Object.hasOwn(SLOT_GATE, role) ? SLOT_GATE[role] : null);

const DECISIONS = '.ai/DECISIONS.md';
const MANIFEST = 'protocol-manifest.json';
const PACKET_HOME = '.ai/bin/protocol-packet.cjs';
const BYPASS_ID = /^BP-\d{3}$/;
const DAY_MS = 86400000;
const oneLine = (value, max = 200) => String(value === undefined || value === null ? '' : value).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
const refusal = (code, reason) => ({ code, reason: oneLine(reason) || 'refused' });

// A compile that did not give a packet: the floor of the context that does not fit is its own code, every other failure means no packet.
// That refusal names the words of the compiler on one line inside the bounded reason, a ';' (the end of the reason on the refusal line)
// made a ','; a text the secret rules match is withheld (mm4f1: the full text of a client without file access read only as packet-compile-failed).
function compileRefusal(error) {
  const message = oneLine(error && error.message, 400);
  if (message.startsWith(CODES.floor)) {
    const m = /takes (\d+) bytes and the instruction leaves (\d+) bytes/.exec(message);
    return refusal(CODES.floor, m ? `floor-over-budget floor=${m[1]} room=${m[2]}` : 'floor-over-budget');
  }
  if (!message) return refusal(CODES.required, 'packet-compile-failed');
  const said = require('./secrets.cjs').secretKind(message) ? 'the compiler message is withheld, it matches a secret rule' : message.replace(/;/g, ',');
  return refusal(CODES.required, `packet-compile-failed: ${said}`);
}
// A packet that carries no architecture context, or one that names no target path of the task, gives the checker no map.
function contextProblem(packet) {
  if (!packet || !packet.context) return refusal(CODES.context, 'context-absent');
  if (!Number.isInteger(packet.context.targets) || packet.context.targets < 1) return refusal(CODES.context, 'context-without-targets');
  return null;
}
// The gate code of a refusal of the context step: a document made for another head is stale, an executor role nobody allowed is no packet,
// and every other refusal of the step leaves the packet without its context.
function contextStepCode(reason) {
  const word = String(reason || '').split(' ')[0];
  if (word === 'context-switch-unreadable' || word === 'gate-switch-unreadable') return null;
  if (word === 'context-commit-differs') return CODES.stale;
  if (word === 'executor') return CODES.required;
  return CODES.context;
}

// ---------- the readers (git objects of the launched worktree, through the runner of the launcher) ----------
function gitOut(run, worktree, args) {
  const r = run('git', ['-C', worktree, '-c', 'core.quotepath=false', ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  return r && !r.error && r.status === 0 ? String(r.stdout || '') : null;
}
const blobAt = (run, worktree, rev, file) => gitOut(run, worktree, ['cat-file', 'blob', `${rev}:${file}`]);
// The main checkout of a worktree: the folder that holds its common git directory, or none for a bare repository.
function mainCheckout(run, worktree) {
  const out = gitOut(run, worktree, ['rev-parse', '--git-common-dir']);
  if (out === null) return null;
  const common = path.resolve(worktree, out.trim());
  return path.basename(common) === '.git' ? path.dirname(common) : null;
}
// The ids of the accepted blocks of one decision log text, sorted.
function acceptedIds(text) {
  if (typeof text !== 'string' || !text) return [];
  const index = require('../protocol-index.cjs');
  return [...new Set(index.parseBlocks(text).filter(b => b.body.some(l => l.trim() === 'Status: Accepted')).map(b => b.id))].sort();
}
// The accepted blocks the candidate commit does not hold although the main checkout or the integration line does: a launch on such a
// commit works under rules it cannot see, so it waits until the branch has taken the line in. The integration branch is the one the
// manifest of the commit names; a source that does not exist adds nothing, a main decision log that exists and does not read refuses.
function decisionsAhead({ worktree, commit, run, io = fs }) {
  const candidate = new Set(acceptedIds(blobAt(run, worktree, commit, DECISIONS)));
  const sources = [];
  const main = mainCheckout(run, worktree);
  if (main) {
    let text = null;
    try { text = io.readFileSync(path.join(main, ...DECISIONS.split('/')), 'utf8'); }
    catch (error) { if (!error || error.code !== 'ENOENT') return { ok: false, reason: 'decisions-unreadable source=main-checkout', missing: [] }; }
    if (text !== null) sources.push({ name: 'main-checkout', ids: acceptedIds(text) });
  }
  let branch = null;
  try { const m = JSON.parse(blobAt(run, worktree, commit, MANIFEST) || 'null'); branch = m && typeof m.integrationBranch === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(m.integrationBranch) ? m.integrationBranch : null; } catch { branch = null; }
  for (const ref of branch ? [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`] : []) {
    const text = blobAt(run, worktree, ref, DECISIONS);
    if (text !== null) sources.push({ name: ref, ids: acceptedIds(text) });
  }
  const missing = [...new Set(sources.flatMap(s => s.ids.filter(id => !candidate.has(id))))].sort();
  return { ok: missing.length === 0, missing, sources: sources.map(s => s.name) };
}
const decisionsRefusal = ahead => refusal(CODES.decisions, ahead.reason || `missing=${ahead.missing.slice(0, 8).join(',')}${ahead.missing.length > 8 ? `,+${ahead.missing.length - 8}` : ''}`);

// ---------- newer decision blocks given to the seat (DECISIONS-AT-LANDING, PROTO-DEC-0351 items 3 and 7) ----------
// A candidate behind the main checkout or the integration line by accepted blocks is not refused when it does not change its decision log: the
// missing blocks, read from the newer source, are given to the seat as newer context and the launch record names them, so the seat still works
// under every rule it must follow. The refusal stays, with the fix of decisionsAhead, when the candidate has no decision log, changed its log since
// its fork from the source, holds a log that is not a byte prefix of the source log (an edit, not an append), two sources hold one block with
// other text, the fork cannot be read, or a missing block names, in a part that forbids (FORBIDS), a path the candidate changes or one that cannot be read.
const FORBIDS = /\b(?:forbid|forbids|forbidden|prohibit|prohibits|prohibited|never|must not|may not|shall not|do not|not allowed|frozen)\b/i;
const PATH_PATTERN = /[A-Za-z0-9_.*-]+(?:[\\/][A-Za-z0-9_.*-]*)*/g;
// The same token with the letters, digits and marks of every script and the one-character wildcard, so a name outside ASCII is one token too;
// PATH_CUT is a run of the characters no token holds (white space, quotes, brackets and every other sign).
const PATH_WIDE = /[\p{L}\p{N}\p{M}_.*?-]+(?:[\\/][\p{L}\p{N}\p{M}_.*?-]*)*/gu;
const PATH_CUT = /[^\p{L}\p{N}\p{M}_.*?/-]+/u;
const lf = text => String(text).replace(/\r\n/g, '\n');
// A part of a block is Markdown, and a rule is judged on what a page shows of it, never on its raw spacing (dcl10x F1 and F2): shown() gives
// the text without its HTML comments and tags (each left out, or a gap in its place) and with its character references decoded; a reference
// whose name the table does not hold stays as written.
const ENTITY = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', thinsp: ' ', tab: ' ', newline: ' ', sol: '/', bsol: '\\', period: '.', lowbar: '_', hyphen: '-', dash: '-', shy: '', zwnj: '', zwj: '' });
function shown(text, gap = '') {
  return String(text).replace(/<!--[\s\S]*?-->|<\/?[A-Za-z][^<>]*>/g, gap)
    .replace(/&(?:#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (all, dec, hex, name) => {
      if (name) return Object.hasOwn(ENTITY, name.toLowerCase()) ? ENTITY[name.toLowerCase()] : all;
      const code = dec ? Number(dec) : parseInt(hex, 16);
      return code > 0 && code <= 0x10FFFF && !(code >= 0xD800 && code <= 0xDFFF) ? String.fromCodePoint(code) : all;
    });
}
// The words of FORBIDS as runs of whole words, with the other forms of the same words and the short forms of the same negations. The list is
// closed: a rule that forbids in other words is not read as one.
const FORBID_RUNS = Object.freeze(['never', 'frozen', 'forbid', 'forbids', 'forbidden', 'forbidding', 'forbade',
  'prohibit', 'prohibits', 'prohibited', 'prohibiting', 'prohibition', 'not allowed', 'must not', 'mustn t', 'mustnt', 'may not', 'mayn t', 'maynt',
  'shall not', 'shan t', 'shant', 'do not', 'don t', 'dont']);
// The signs a part shows, with each unseen sign in it marked UNSEEN: a tag, a comment, a character reference the table does not hold, an
// emphasis or code mark, a backslash, an apostrophe and a format character (a zero-width space, a soft hyphen). Letters are read without
// case, width and accents; every other sign and any white space (a tab, a no-break space, a line end) only parts two words.
const UNSEEN = '\u0001';
function shownSigns(part) {
  return shown(part, UNSEEN).replace(/&[A-Za-z][A-Za-z0-9]{1,31};/g, UNSEEN).normalize('NFKD').replace(/\p{M}+/gu, '').replace(/[\p{Cf}\p{Pi}\p{Pf}*_~`\\']/gu, UNSEEN).toLowerCase();
}
// Each unseen sign is read on its own as joining its neighbours or parting them (dcl12x F1: a tag inside a word and a line break between two
// words of one phrase): a run of FORBID_RUNS is found when its letters stand in order with only unseen signs between the letters of a word
// and any sign that is no letter or digit (one unseen sign is enough) between its words, and no letter or digit stands next to it.
const RUN_PATTERNS = FORBID_RUNS.map(run => new RegExp(`(?<![\\p{L}\\p{N}])${run.split(' ').map(word => [...word].join(`${UNSEEN}*`)).join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'u'));
// A part forbids when it holds a forbidding word as written (FORBIDS) or as shown (RUN_PATTERNS over shownSigns), and when one of its words,
// with every unseen sign joining, mixes Latin letters with letters of another script: such a word can be a forbidding word that only looks
// different.
const mixedScript = word => /\p{Script=Latin}/u.test(word) && /(?!\p{Script=Latin})\p{L}/u.test(word);
function forbids(part) {
  if (FORBIDS.test(part)) return true;
  const signs = shownSigns(part);
  return (signs.split(UNSEEN).join('').match(/[\p{L}\p{N}]+/gu) || []).some(mixedScript) || RUN_PATTERNS.some(pattern => pattern.test(signs));
}
// The parts of a block: a paragraph or one item of a list with its wrapped lines joined, so a rule wrapped over two lines is read whole; a
// part always holds its whole lines, so it is never narrower than the line. Each part keeps the indent of its first line, whether it is an
// item of a list, the level of its heading (0 for none) and its quote depth (0 here; shownParts reads quote marks). joined is the same part
// with nothing between its lines: a line end inside a name (a path wrapped at its slash or its dot) joins the name again.
const partOf = part => ({ text: part.lines.join(' '), joined: part.lines.join(''), indent: part.indent, item: part.item, heading: part.heading, depth: part.depth || 0 });
function partsOf(text) {
  const parts = []; let part = null;
  const close = () => { if (part) parts.push(partOf(part)); part = null; };
  for (const line of String(text).split('\n')) {
    const item = /^\s*(?:[-*+]|\d+[.)])\s/.test(line); const heading = (/^(#{1,6})\s/.exec(line) || ['', ''])[1].length;
    if (!line.trim() || item || heading) close();
    if (!line.trim()) continue;
    if (!part) part = { lines: [], indent: /^\s*/.exec(line)[0].replace(/\t/g, '    ').length, item, heading };
    part.lines.push(line.trim());
  }
  close();
  return parts;
}
// The parts of a block as a page shows its structure (CommonMark, dcl12x F2), read beside partsOf and never instead of it: a heading is a
// line of one to six # signs after up to three spaces (or more: a heading inside a list item or code is still read as one here), also after
// list or quote marks, or a paragraph a line of = or - underlines; a quote mark is a container, not text: a deeper quote starts a part, a
// line of a shallower one continues it, and the indent of a part is the column its text starts at; the lines of a fenced code block (fenceMap of text-safe) are code, never a heading or an item, and a blank line
// inside the block does not end its part. A fence after a list marker or in a list item is one too (dcl14x F1, list items read as containers); a
// fence that opens after a list marker starts an item.
function shownParts(text) {
  const lines = String(text).split('\n');
  const fenced = require('./text-safe.cjs').fenceMap(lines, 'hide', { lists: true });
  const parts = []; let part = null;
  const close = () => { if (part) parts.push(partOf(part)); part = null; };
  lines.forEach((line, i) => {
    const quote = /^(?: {0,3}> ?)*/.exec(line)[0];
    const rest = line.slice(quote.length);
    const space = /^[ \t]*/.exec(rest)[0];
    const body = rest.slice(space.length).trimEnd();
    const at = { indent: quote.length + space.replace(/\t/g, '    ').length, depth: quote.split('>').length - 1 };
    const marks = /^(?:(?:[-*+]|\d{1,9}[.)])(?:[ \t]+|$))*/.exec(body)[0];
    if (fenced[i]) {
      if (marks && fenced.opens.has(i)) close();
      if (!part) part = { lines: [], ...at, item: Boolean(marks && fenced.opens.has(i)), heading: 0 };
      if (body) part.lines.push(body);
      return;
    }
    if (!body) { close(); return; }
    if (part && at.depth > part.depth) close();
    if (part && !part.item && !part.heading && part.depth === at.depth && space.length <= 3 && /^(?:=+|-+)$/.test(body)) {
      part.heading = body[0] === '=' ? 1 : 2;
      close();
      return;
    }
    const heading = (/^(#{1,6})(?:[ \t]|$)/.exec(body.slice(marks.length)) || ['', ''])[1].length;
    if (marks || heading) close();
    if (!part) part = { lines: [], ...at, item: Boolean(marks), heading };
    part.lines.push(body);
    if (heading) close();
  });
  close();
  return parts;
}
const blockParts = text => partsOf(text).map(p => p.text);
// The parts of a block a forbidding word reaches, in each of the two readings of its structure (partsOf as written, shownParts as a page shows
// it; a part either reaches is reached): the part that holds it; the parts under it (a deeper indent: the items of its list, a paragraph or code
// of it; under a heading, everything up to the next heading of its level or above that stands no deeper than it: no deeper quote and an indent
// of at most its own or three); the list a paragraph leads (the items of its own indent that follow it); and, when the part ends with a colon,
// the next part whatever it is.
const sectionEnds = (p, q) => q.heading && q.heading <= p.heading && q.depth <= p.depth && q.indent <= Math.max(p.indent, 3);
function forbidParts(text) {
  const out = [];
  for (const parts of [partsOf(text), shownParts(text)]) {
    const reached = new Set();
    parts.forEach((p, i) => {
      if (!forbids(p.text)) return;
      reached.add(i);
      const colon = /:[\s*_`~]*$/.test(p.text);
      for (let j = i + 1; j < parts.length; j++) {
        const q = parts[j];
        const under = p.heading ? !sectionEnds(p, q) : q.indent > p.indent;
        const led = (colon && j === i + 1) || (!p.item && q.item && q.indent === p.indent);
        if (!under && !led) break;
        reached.add(j);
      }
    });
    // a reached part is read once more with its line ends joining its lines (dcl14k2 F5): a path wrapped inside its name is read whole
    out.push(...parts.filter((p, i) => reached.has(i)).flatMap(p => (p.joined === p.text ? [p.text] : [p.text, p.joined])));
  }
  return out;
}
// The repository paths a part names, each as a test of a changed path: a token with a slash (of either kind), a trailing slash (a folder, one at
// the top too) or a file extension; * is a wildcard inside a folder, ** one across folders and ? one character. A token is read in every spelling
// it can stand for (spellings), composed the one way (NFC), with its dot segments and doubled slashes resolved; a path that a bracket or brace
// expression continues on a side (a class or an alternation of a glob) matches anything on that side. A path matches a changed path at folder
// boundaries anywhere in it (a file name alone matches that file in every folder) and without case, so another spelling of the same path is
// never let through: the test is stricter than the exact spelling, never looser. A path whose .. segments lead out of what the token itself
// names cannot be resolved here: it is returned as unreadable and the caller keeps the refusal for it. Any other word is returned as a bare
// name: it names only a changed file of exactly that name (a file without an extension), never a folder and never a part of a name.
const GLOB_PART = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
// The spellings one token can stand for: a backslash as a folder slash or, before a sign, as a Markdown escape; the token as it is, without the
// dots and question marks that end a sentence, and without the underscores of an emphasis around it as well. Every one is read; none is chosen.
function spellings(raw) {
  const out = new Set();
  for (const s of [raw, raw.replace(/\\(?![\p{L}\p{N}])/gu, '')]) {
    const plain = s.replace(/[.?]+$/, '');
    for (const t of [s, plain, plain.replace(/^_+|_+$/g, '').replace(/\.+$/, '')]) out.add(t.replace(/\\/g, '/'));
  }
  return [...out].filter(Boolean);
}
// The texts one part can stand for when its paths are read: as written and as a page shows it (shown), each also with its percent codes
// decoded, composed the one way (NFC). Every one is read; none is chosen.
const unpercent = text => text.replace(/(?:%[0-9A-Fa-f]{2})+/g, code => { try { return decodeURIComponent(code); } catch { return code; } });
function readings(part) {
  const out = new Set();
  for (const t of [String(part), shown(part)]) for (const u of [t, unpercent(t)]) out.add(u.normalize('NFC'));
  // Keep the literal reading too. Numeric references can show an invisible
  // format mark, and paired strike delimiters can split a path segment.
  for (const value of [...out]) out.add(value.replace(/\p{Cf}/gu, '').replace(/~~([^~\n]+)~~/g, '$1'));
  return [...out];
}
function namedPaths(part) {
  const out = [];
  const seen = new Set();
  for (const text of readings(part)) pathsIn(text, out, seen);
  return out;
}
function pathsIn(text, out, seen) {
  for (const pattern of [PATH_PATTERN, PATH_WIDE]) {
    for (const m of text.matchAll(pattern)) {
      let from = m.index;
      while (from > 0 && (text[from - 1] === '/' || text[from - 1] === '\\')) from -= 1;
      const openStart = from > 0 && (text[from - 1] === ']' || text[from - 1] === '}');
      const openEnd = ['[', '{'].includes(text[m.index + m[0].length]);
      for (const token of spellings(m[0])) {
        const key = `${token} ${openStart} ${openEnd}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const normal = path.posix.normalize(token);
        if (/(?:^|\/)\.\.(?:\/|$)/.test(token) && /^\.\.?(?:\/|$)/.test(normal)) {
          if (token.includes('/')) out.push({ path: token, unreadable: true });
          continue;
        }
        const folder = /\/$|(?:^|\/)\.\.?$/.test(token);
        const p = normal.replace(/^(?:\.?\/)+/, '').replace(/\/+$/, '');
        if (!p || p === '.') continue;
        if (!(folder || p.includes('/') || /\.[\p{L}\p{N}*?]{1,8}$/u.test(p))) {
          if (!openStart && !openEnd && !/[*?]/.test(p)) out.push({ path: token, bare: p.toLowerCase() });
          continue;
        }
        const body = p.split(/(\*\*\/|\*\*|\*|\?)/).map(x => (Object.hasOwn(GLOB_PART, x) ? GLOB_PART[x] : x.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))).join('');
        const end = openEnd ? (folder ? '/' : '') : '(?:/|$)';
        out.push({ path: token, folder, test: new RegExp(`${openStart ? '' : '(?:^|/)'}${body}${end}`, 'i') });
      }
    }
  }
}
// A changed path as the tokens of a block meet it: whole (composed the one way, the folder slash), and cut where a token ends, so a name with
// white space or another sign no token holds still meets the tokens of its own spelling. A piece that ends at a cut is no folder: for a token
// with the folder slash it carries an end sign, so only a slash inside the piece is its folder boundary. In a refusal such a name is quoted.
function pathForms(file) {
  const whole = String(file).normalize('NFC').replace(/\\/g, '/');
  const pieces = whole.split(PATH_CUT);
  const last = pieces.pop();
  return { file, forms: [whole, last, ...pieces].filter(Boolean), folderForms: [whole, last, ...pieces.filter(Boolean).map(piece => `${piece}\0`)].filter(Boolean), exact: exactNames(whole) };
}
// A changed path whose name a sign cuts into several tokens is also looked for whole (dcl10x F2: a file named with a space and no extension
// gives only bare words, and none of them is its name): the path and each of its endings that starts at a folder and still holds a cut, as the
// one flat string of flat(). A part says such a name when one of its sayings holds the string as a whole name: no letter, digit, underscore,
// dot or hyphen stands before it, and after it none of them, no folder slash and no extension, so a longer name is another name.
const flat = text => String(text).toLowerCase().normalize('NFC').replace(/\p{Cf}+/gu, '').replace(/\s+/gu, ' ').trim();
function exactNames(whole) {
  const segments = flat(whole).split('/');
  return [...new Set(segments.map((_, i) => segments.slice(i).join('/')).filter(name => PATH_CUT.test(name)))];
}
// What a part says: each reading (readings) with a backslash as a folder slash or left out as a Markdown escape, with its emphasis and code
// marks kept or left out, flat.
function sayings(part) {
  const out = new Set();
  for (const text of readings(part)) for (const s of [text, text.replace(/\\(?![\p{L}\p{N}])/gu, '')]) for (const t of [s, s.replace(/[*`~]+/g, '')]) out.add(flat(t.replace(/\\/g, '/')));
  return [...out];
}
function says(text, name) {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    if (at > 0 && /[\p{L}\p{N}\p{M}_.-]/u.test(text[at - 1])) continue;
    if (/^(?:[\p{L}\p{N}\p{M}_/-]|\.[\p{L}\p{N}])/u.test(text.slice(at + name.length, at + name.length + 2))) continue;
    return true;
  }
  return false;
}
const shownPath = file => (/^[\p{L}\p{N}\p{M}_.@+~/-]+$/u.test(file) ? file : JSON.stringify(file));
function decisionsGiven({ worktree, commit, run, io = fs }) {
  const raw = blobAt(run, worktree, commit, DECISIONS);
  const sources = [];
  const main = mainCheckout(run, worktree);
  if (main) {
    let text = null;
    try { text = io.readFileSync(path.join(main, ...DECISIONS.split('/')), 'utf8'); }
    catch (error) { if (!error || error.code !== 'ENOENT') return { ok: false, reason: 'decisions-unreadable source=main-checkout', missing: [], given: [] }; }
    const at = gitOut(run, main, ['rev-parse', '--verify', 'HEAD^{commit}']);
    if (text !== null) sources.push({ name: 'main-checkout', text: lf(text), at: at === null ? null : at.trim() });
  }
  let branch = null;
  try { const m = JSON.parse(blobAt(run, worktree, commit, MANIFEST) || 'null'); branch = m && typeof m.integrationBranch === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,100}$/.test(m.integrationBranch) ? m.integrationBranch : null; } catch { branch = null; }
  const refs = branch ? [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`] : [];
  for (const ref of refs) {
    const text = blobAt(run, worktree, ref, DECISIONS);
    if (text !== null) sources.push({ name: ref, text: lf(text), at: ref });
  }
  const candidate = raw === null ? '' : lf(raw);
  const have = new Set(acceptedIds(candidate));
  for (const s of sources) s.missing = acceptedIds(s.text).filter(id => !have.has(id));
  const missing = [...new Set(sources.flatMap(s => s.missing))].sort();
  const names = sources.map(s => s.name);
  if (!missing.length) return { ok: true, missing, sources: names, given: [] };
  const keep = why => ({ ok: false, missing, sources: names, given: [], reason: `missing=${missing.slice(0, 8).join(',')}${missing.length > 8 ? `,+${missing.length - 8}` : ''} kept=${why}` });
  if (raw === null) return keep('candidate-without-log');
  const index = require('../protocol-index.cjs');
  const blocks = new Map();
  const changed = new Set();
  for (const s of sources.filter(x => x.missing.length)) {
    if (!s.text.startsWith(candidate)) return keep(`candidate-edits-log source=${s.name}`);
    const fork = s.at === null ? null : gitOut(run, worktree, ['merge-base', commit, s.at]);
    const diff = fork === null ? null : gitOut(run, worktree, ['diff', '--name-only', '--no-renames', '-z', fork.trim(), commit]);
    if (diff === null) return keep(`fork-unknown source=${s.name}`);
    for (const p of diff.split('\0').filter(Boolean)) changed.add(p);
    for (const b of index.parseBlocks(s.text)) {
      if (!s.missing.includes(b.id) || !b.body.some(l => l.trim() === 'Status: Accepted')) continue;
      const text = `### ${b.id}\n${b.body.join('\n')}`.trimEnd();
      if (blocks.has(b.id) && blocks.get(b.id).text !== text) return keep(`sources-differ id=${b.id}`);
      if (!blocks.has(b.id)) blocks.set(b.id, { id: b.id, source: s.name, text });
    }
  }
  if (changed.has(DECISIONS)) return keep('candidate-edits-log');
  const files = [...changed].map(pathForms);
  const byName = new Map(files.map(c => [c.forms[0].split('/').pop().toLowerCase(), c]));
  const cut = files.filter(c => c.exact.length);
  for (const b of blocks.values()) {
    for (const part of forbidParts(b.text)) {
      for (const p of namedPaths(part)) {
        if (p.unreadable) return keep(`forbids-unreadable-path id=${b.id} path=${shownPath(p.path)}`);
        const hit = p.bare ? byName.get(p.bare) : files.find(c => (p.folder ? c.folderForms : c.forms).some(f => p.test.test(f)));
        if (hit) return keep(`forbids-changed-path id=${b.id} path=${shownPath(hit.file)}`);
      }
      const said = cut.length ? sayings(part) : [];
      const whole = cut.find(c => c.exact.some(name => said.some(text => says(text, name))));
      if (whole) return keep(`forbids-changed-path id=${b.id} path=${shownPath(whole.file)}`);
    }
  }
  return { ok: true, missing, sources: names, given: [...blocks.values()].sort((a, b) => (a.id < b.id ? -1 : 1)) };
}
// A launch whose earlier step already judged a snapshot (the P-DECISIONS fact of the precert step) and whose gate reads the sources again
// (dcl10x F3): the seat is given every block of the snapshot and every block of the new reading, so a source that changed between the two
// steps loses no block a step accepted. kept names the blocks of the snapshot the new reading no longer gives. One block with another text in
// the two is a contradiction nobody can settle here: it refuses by name. A snapshot of another commit than the one read now (the one more
// launch of a PARTIAL report, on a descendant of the judged head) is not the snapshot of this reading: the new reading stands alone.
function decisionsKept(prior, fresh, commit) {
  if (!prior || !Array.isArray(prior.given) || !prior.given.length || prior.commit !== commit) return { ...fresh, kept: [] };
  const ids = prior.given.map(b => b.id);
  const blocks = new Map(prior.given.map(b => [b.id, b]));
  for (const b of fresh.given) {
    if (blocks.has(b.id) && blocks.get(b.id).text !== b.text) return { ok: false, missing: [...new Set([...(fresh.missing || []), ...ids])].sort(), sources: fresh.sources || [], given: [], kept: [], reason: `snapshot=${givenIds(prior.given)} kept=snapshot-differs id=${b.id}` };
    blocks.set(b.id, blocks.get(b.id) || b);
  }
  const now = new Set(fresh.given.map(b => b.id));
  return { ...fresh, missing: [...new Set([...(fresh.missing || []), ...ids])].sort(), sources: [...new Set([...(fresh.sources || []), ...(prior.sources || [])])],
    given: [...blocks.values()].sort((a, b) => (a.id < b.id ? -1 : 1)), kept: ids.filter(id => !now.has(id)) };
}
// The one line of the launch record and of the printed line: the ids, or the first and the last and the count when they are many.
function givenIds(given) {
  const ids = given.map(b => b.id);
  return ids.join(',').length <= 120 ? ids.join(',') : `${ids[0]}..${ids[ids.length - 1]} count=${ids.length}`;
}
const decisionsNote = given => `decisions-given=${givenIds(given)}`;
// The file the seat reads: the blocks with their full text, marked as newer than the candidate.
function decisionsText(result, commit) {
  const sources = [...new Set(result.given.map(b => b.source))].join(', ');
  return `# Newer decision blocks of this launch\n\nThe decision log (.ai/DECISIONS.md) of the candidate commit ${commit} lacks the accepted blocks below, which ${sources} hold. `
    + 'They are NEWER than the candidate and bind this launch as if they stood at the end of its .ai/DECISIONS.md; the candidate does not change '
    + `its decision log. Blocks: ${result.given.map(b => b.id).join(', ')}.\n\n${result.given.map(b => b.text).join('\n\n')}\n`;
}
// The pointer that comes before the task in the instruction of the seat (one line).
const decisionsPointer = (given, rel) => `NEWER DECISIONS: the decision log of this candidate lacks the accepted blocks ${givenIds(given)}, which are newer than the candidate and bind this launch; read their full text in ${rel} before the task.`;

// ---------- the launch-record day files (the one guard of every reader of the record folder: the bypass uses and the packet measure) ----------
// The record folder is read only as a folder of its own path: a folder that is a link or junction, or whose real path is another folder (a link
// or junction on its path), is refused by name, so no record comes from another folder. A day file is read only as a plain file of the folder:
// a link or junction, anything that is not a regular file and a file with a second hard link are refused by name, and so is a file above
// DAY_FILE_MAX bytes (the source limit of the pulse, which reads the same files), before and after the read. A refusal is never a lower count.
// The io of a caller may leave out lstatSync or realpathSync; the file system answers them then.
const DAY_FILE_MAX = 8 * 1024 * 1024;
const recordsRefusal = (reason, message) => Object.assign(new Error(message), { reason, exitCode: 2 });
const lstatOf = io => (typeof io.lstatSync === 'function' ? p => io.lstatSync(p) : p => fs.lstatSync(p));
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
// -> the names of the folder, or null for a folder that does not exist
function recordFolder(dir, io = fs) {
  let names;
  try { names = io.readdirSync(dir); } catch (error) { if (error && error.code === 'ENOENT') return null; throw error; }
  if (lstatOf(io)(dir).isSymbolicLink()) throw recordsRefusal('folder-link', 'the record folder is a link or junction; records are read only from a folder of its own path');
  const real = typeof io.realpathSync === 'function' ? io.realpathSync(dir) : fs.realpathSync(dir);
  if (!samePath(path.resolve(String(real)), path.resolve(dir))) throw recordsRefusal('folder-elsewhere', 'the real path of the record folder is another folder (a link or junction on its path)');
  return names;
}
// -> the bytes of one day file of the folder
function readDayFile(dir, name, io = fs) {
  const file = path.join(dir, name);
  const st = lstatOf(io)(file);
  if (st.isSymbolicLink()) throw recordsRefusal('day-file-link', `day file ${name} is a link or junction; records are read only from plain files of the folder`);
  if (!st.isFile() || st.nlink > 1) throw recordsRefusal('day-file-not-plain', `day file ${name} is not a plain file of its own (a directory, a device or a second hard link)`);
  if (st.size > DAY_FILE_MAX) throw recordsRefusal('day-file-over-limit', `day file ${name} has ${st.size} bytes, above the limit of ${DAY_FILE_MAX}`);
  const bytes = io.readFileSync(file);
  if (bytes.length > DAY_FILE_MAX) throw recordsRefusal('day-file-grew', `day file ${name} grew above the limit of ${DAY_FILE_MAX} bytes while it was read`);
  return bytes;
}

// ---------- the bypass (a row of the kernel bypass register, never an environment value) ----------
// The uses of one row so far: the launch records of the record folder whose note names the row. A folder that does not exist holds
// none; a folder or a day file the guard above refuses is no count (bypass-records-REASON), and then the bypass is refused. A line of a day
// file that is no JSON object may be a use whose text was damaged (bypass-use-line-malformed); a line with a key twice may hide a use behind
// the last copy of the key (bypass-use-line-duplicate-key); an object that is not a launch record of the schema, which every kind of record
// writes with its schema and its launch id (launch-record/1, the one version), may be a record that lost them (bypass-use-record-unknown-schema);
// a note that is no string may be a damaged one (bypass-use-note-malformed). Each leaves the count unknown: it is never taken lower than the
// records. A record of the schema without a note is a launch without a bypass: the schema keeps the note optional and a launch by a bypass
// always writes the note with the row first.
const RECORD_SCHEMA = 'launch-record/1';
const recordsError = error => (error && typeof error.reason === 'string' ? new Error(`bypass-records-${error.reason}`) : error);
function bypassUses(dir, id, io = fs) {
  if (typeof id !== 'string' || !BYPASS_ID.test(id)) throw new Error('bypass-id-invalid');
  let names;
  try { names = recordFolder(dir, io); } catch (error) { throw recordsError(error); }
  if (names === null) return 0;
  const { parseJsonUnique } = require('./text-safe.cjs');
  const token = new RegExp(`(?:^| )packet-bypass=${id}(?: |$)`);
  let count = 0;
  for (const name of names.filter(n => /^launches-\d{8}\.jsonl$/.test(n)).sort()) {
    let bytes;
    try { bytes = readDayFile(dir, name, io); } catch (error) { throw recordsError(error); }
    for (const line of (Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes)).split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { rec = null; }
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) throw new Error('bypass-use-line-malformed');
      try { parseJsonUnique(line); } catch { throw new Error('bypass-use-line-duplicate-key'); }
      if (rec.schema !== RECORD_SCHEMA || typeof rec.launchId !== 'string' || !rec.launchId) throw new Error('bypass-use-record-unknown-schema');
      if (rec.note !== undefined && typeof rec.note !== 'string') throw new Error('bypass-use-note-malformed');
      if (typeof rec.note === 'string' && token.test(rec.note)) count++;
    }
  }
  return count;
}
// The names of the refusals of bypassUses that the engine keeps in its reason; any other failure of the count is bypass-uses-unreadable.
const BYPASS_USE_REFUSAL = /^bypass-(?:use-[a-z-]+|records-[a-z-]+)$/;
// One row stands in for the packet when it is on the base commit (so no branch grants itself a bypass), sound, open, dated, not older than
// the age limit of the register, its kernel home is the packet compiler, and this use stays inside its launch limit (the larger of the
// counted records and the number the register states). The row is the owner's record of the bypass. -> { ok, id, use, limit } or a reason.
function bypassFor({ worktree, base, id, run, nowMs, uses }) {
  if (typeof id !== 'string' || !BYPASS_ID.test(id)) return { ok: false, reason: 'bypass-id-invalid' };
  const lib = require('./bypass-register.cjs');
  const text = blobAt(run, worktree, base, lib.FILE);
  if (text === null) return { ok: false, reason: 'bypass-register-absent' };
  let reg;
  try { reg = JSON.parse(text); } catch { return { ok: false, reason: 'bypass-register-unreadable' }; }
  if (lib.registerProblems(reg).length) return { ok: false, reason: 'bypass-register-unsound' };
  const row = reg.bypasses.find(r => r.id === id);
  if (!row) return { ok: false, reason: 'bypass-unknown' };
  if (row.status !== 'open') return { ok: false, reason: 'bypass-removed' };
  if (!row.kernelHome.split(',').map(s => s.trim()).includes(PACKET_HOME)) return { ok: false, reason: 'bypass-not-for-the-packet' };
  if (row.since === 'unknown') return { ok: false, reason: 'bypass-undated' };
  if (!Number.isFinite(nowMs) || nowMs - Date.parse(`${row.since}T00:00:00Z`) > reg.maxAgeDays * DAY_MS) return { ok: false, reason: 'bypass-expired' };
  const counted = Math.max(Number.isInteger(uses) ? uses : 0, row.usesBasis === 'not-counted-yet' ? 0 : row.usesCounted);
  const limit = lib.effectiveLimit(row);
  if (counted + 1 > limit) return { ok: false, reason: 'bypass-exhausted' };
  return { ok: true, id, use: counted + 1, limit };
}
const bypassNote = (b, code) => `packet-bypass=${b.id} use=${b.use}/${b.limit} code=${code}`;

// ---------- staleness at the start and the end of an author round ----------
// The packet file of the launch against the kernel of the worktree and the head it stands on right before the client starts: another
// kernel, another head or a changed body is stale.
function staleProblem({ worktree, packetPath, head, compiler, io = fs }) {
  let state;
  try { state = compiler.packetState(io.readFileSync(path.join(worktree, ...String(packetPath).split('/')), 'utf8'), { root: worktree, head }); }
  catch { return refusal(CODES.stale, 'packet-unreadable-or-altered'); }
  if (!state.stale) return null;
  return refusal(CODES.stale, state.packetTree !== state.currentTree ? 'kernel-changed' : 'head-moved');
}
// The closing seat marker may be followed by the verdict required by a Codex task.
// It must equal the seat marker with _DONE, or _BLOCKED optionally followed by a space/colon and its reason; trailing spaces/tabs and CRLF are allowed.
// The seat marker is the seat name upper-cased with every other sign an underscore (the author prompt), or the name upper-cased as it is.
function authorEnding(text, name) {
  const missing = { marker: null, reason: 'NO_VERDICT' };
  const ambiguous = { marker: null, reason: 'AUTHOR_END_AMBIGUOUS' };
  try { return closingAuthorEnding(text, name, missing, ambiguous); } catch { return missing; }
}
function closingAuthorEnding(text, name, missing, ambiguous, withVerdict = true) {
  if (typeof text !== 'string' || typeof name !== 'string' || !name) return missing;
  const upper = name.toUpperCase();
  const markers = [...new Set([upper.replace(/[^A-Z0-9]/g, '_'), upper])];
  let lines;
  try { lines = require('./text-safe.cjs').maskMarkdown(text).lines; }
  catch { return missing; }
  let last = lines.length - 1;
  while (last >= 0 && /^[ \t]*$/.test(lines[last].text)) last--;
  if (last < 0 || lines[last].masked || lines[last].partial) return missing;
  const line = lines[last].text.replace(/[ \t]+$/, '');
  const markerOf = value => {
    value = value.replace(/[ \t]+$/, '');
    for (const marker of markers) {
      if (value === `${marker}_DONE`) return 'DONE';
      if (value === `${marker}_BLOCKED` || value.startsWith(`${marker}_BLOCKED `) || value.startsWith(`${marker}_BLOCKED:`)) return 'BLOCKED';
    }
    return null;
  };
  let marker = markerOf(line);
  if (!withVerdict) return marker ? { marker, reason: null } : missing;
  const { readVerdict } = require('./verdict-read.cjs');
  const before = index => lines.slice(0, index).map(l => l.text).join('\n');
  const prior = index => {
    while (--index >= 0 && /^[ \t]*$/.test(lines[index].text)) { /* skip blanks */ }
    return index;
  };
  let ending = text;
  if (!marker && line !== lines[last].text) {
    const raw = text.split('\n');
    raw[last] = raw[last].replace(/[ \t]+(\r?)$/, '$1');
    ending = raw.join('\n');
  }
  const verdict = readVerdict(marker ? before(last) : ending);
  if (verdict.reason === 'conflicting-sources') return ambiguous;
  if (!marker && ['closing', 'both'].includes(verdict.source)) {
    const index = prior(last), previous = lines[index];
    if (previous && !previous.masked && !previous.partial) marker = markerOf(previous.text);
    const preceding = readVerdict(before(last));
    if (preceding.reason === 'conflicting-sources' || (preceding.token && preceding.token !== verdict.token)) return ambiguous;
    if (marker) {
      const earlier = readVerdict(before(index));
      if (earlier.reason === 'conflicting-sources' || (earlier.token && earlier.token !== verdict.token)) return ambiguous;
      const previousMarker = lines[prior(index)];
      const competing = previousMarker && !previousMarker.masked && !previousMarker.partial && markerOf(previousMarker.text);
      if (competing && competing !== marker) return ambiguous;
    }
  }
  if (!marker) return missing;
  if (verdict.token && (marker === 'DONE') !== ['PASS', 'RECOMMENDATION'].includes(verdict.token)) return ambiguous;
  return { marker, reason: null };
}
const authorEnd = (text, name) => authorEnding(text, name).marker;
const legacyAuthorEnd = (text, name) => closingAuthorEnding(text, name, { marker: null }, null, false).marker;

module.exports = { CODES, CODE_SET, gateOf, slotGateOf, compileRefusal, contextProblem, contextStepCode, mainCheckout, acceptedIds, decisionsAhead, decisionsRefusal, decisionsGiven, decisionsKept, blockParts, forbidParts, forbids, namedPaths, decisionsNote, decisionsText, decisionsPointer, recordFolder, readDayFile, DAY_FILE_MAX, bypassUses, BYPASS_USE_REFUSAL, bypassFor, bypassNote, staleProblem, authorEnd, authorEnding, legacyAuthorEnd, PACKET_HOME, BYPASS_ID };
