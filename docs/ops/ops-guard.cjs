'use strict';
const fs = require('node:fs');
const os = require('node:os');
const realPath = require('../../.ai/bin/lib/real-path.cjs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { decode, parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const paths = require('../../.ai/bin/lib/path-safe.cjs');
const numbers = require('../../tools/operator/closed-number.cjs');
const repoPaths = require('../../.ai/bin/repo-paths.cjs');
const ownerIdentity = require('../../.ai/bin/lib/owner-identity.cjs');
const owned = require('../../.ai/bin/lib/owned-temp.cjs');
const refuse = code => { throw new Error(code); };
const parseRegistry = bytes => require('../../.ai/bin/lib/candidate-registry.cjs').parseRegistry(bytes);
const withRegistryLock = (file, action) => require('../../.ai/bin/lib/candidate-registry.cjs').withRegistryLock(file, action);
const STREAM = /^[a-z0-9][a-z0-9-]{0,127}$/;

function safeMachineId(raw) {
  return ownerIdentity.safeMachineId(raw);
}

function parseOwner(rawOwner, explicitMachine = null) {
  return ownerIdentity.parseOwnerIdentity(rawOwner, explicitMachine);
}
const sameOwner = (a,b) => a.namespaced === b.namespaced;

const STATUSES = ['building', 'ready', 'certifying', 'certified', 'landed', 'retired', 'void', 'superseded'];
const LIVE = new Set(['building', 'ready', 'certifying', 'certified']);
const DEAD = new Set(['void', 'superseded']);

function git(repo, args, more = {}) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true, ...more, env: repoPaths.closedGitEnv() });
  return { code: r.status, out: (r.stdout || '').trim() };
}
function mainRoot(repo) {
  return repoPaths.mainRoot(repo);
}
// Every ref the gate resolves is fully qualified: a bare name lets a tag of the
// same name shadow the branch. The name is matched exactly (case included), so a
// case-folding file system cannot resolve a different spelling to the branch.
function branchTip(repo, branch) {
  const ref = `refs/heads/${branch}`;
  const r = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', ref]);
  if (r.code !== 0) return null;
  for (const line of r.out.split('\n')) {
    const [name, id] = line.trim().split(' ');
    if (name === ref && /^[0-9a-f]{40}$/.test(id)) return id;
  }
  return null;
}

// LAUNCH-TIME: validate() asks git once for all rows, where it started one process per row (1417 for one launch gate on 2026-12-26, a minute,
// four gates in one launch, and one row more for every candidate ever registered). Both questions name the same objects and refs as the
// single ones, every call asks again, and nothing is kept between calls. An answer that is not exactly one well-formed line per question
// proves nothing: the result is null and validate() asks row by row as before, so a failed batch is never read as a verdict on a row.
// The commit each SHA peels to: Map(sha -> commit id), without the SHAs that name no commit. cat-file --batch-check resolves SHA^{commit}
// as cat-file -e and rev-parse --verify do.
const GIT_BATCH = { maxBuffer: 64 * 1024 * 1024 };
function commitsOf(repo, shas) {
  const asked = [...new Set(shas)], found = new Map();
  if (!asked.length) return found;
  const r = git(repo, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { ...GIT_BATCH, input: asked.map(sha => `${sha}^{commit}\n`).join('') });
  const lines = r.out.split('\n');
  if (r.code !== 0 || lines.length !== asked.length) return null;
  for (const [i, sha] of asked.entries()) {
    const commit = /^([0-9a-f]{40}) commit$/.exec(lines[i]);
    if (commit) found.set(sha, commit[1]);
    else if (lines[i] !== `${sha}^{commit} missing`) return null;
  }
  return found;
}
// The tips of many branches: Map(branch -> tip) of the refs whose full name is exactly refs/heads/BRANCH, as branchTip reads one.
const REFS_PER_CALL = 100; // a branch name has at most 120 characters: the command line stays under half of the Windows limit
function branchTips(repo, branches) {
  const asked = [...new Set(branches)], tips = new Map();
  for (let i = 0; i < asked.length; i += REFS_PER_CALL) {
    const refs = new Map(asked.slice(i, i + REFS_PER_CALL).map(branch => [`refs/heads/${branch}`, branch]));
    const r = git(repo, ['for-each-ref', '--format=%(refname) %(objectname)', ...refs.keys()], GIT_BATCH);
    if (r.code !== 0) return null;
    for (const line of r.out.split('\n')) {
      const [name, id] = line.trim().split(' ');
      if (refs.has(name) && /^[0-9a-f]{40}$/.test(id)) tips.set(refs.get(name), id);
    }
  }
  return tips;
}

// Check if descendant is reachable from ancestor (i.e., descendant is a descendant of ancestor)
function isDescendant(repo, ancestor, descendant) {
  const r = git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
  return r.code === 0;
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tips') o.tips = true;
    else if (['--file', '--claims', '--repo', '--now', '--stream', '--owner', '--worktree', '--ttl', '--register', '--machine', '--preferred', '--seat', '--not-after', '--claim-tries', '--claim-pause-ms', '--expected-sha'].includes(a)) {
      if (i + 1 >= argv.length || argv[i+1].startsWith('--') || Object.hasOwn(o,a.slice(2))) return { error:'missing or duplicate option value' };
      o[a.slice(2)] = argv[++i];
    }
    else if (a.startsWith('--')) return { error: `unknown option ${a}` };
    else o._.push(a);
  }
  return o;
}

function readRegistry(file) {
  if (!fs.existsSync(file)) throw new Error(`registry not found: ${file} (create it from docs/ops/CANDIDATES-TEMPLATE.md)`);
  const {parseRegistry}=require('../../.ai/bin/lib/candidate-registry.cjs');
  try {
    const parsed=parseRegistry(fs.readFileSync(file));
    return {rows:parsed.rows.map(({index,cells})=>{
      const [stream,branch,sha,owner,status,updated,note]=cells;
      return {line:index+1,stream,branch,sha,owner,status,updated,note};
    }),problems:[]};
  } catch(error) {
    if(error.code!=='invalid-registry')throw error;
    return {rows:[],problems:[error.reason ? `invalid-registry: ${error.reason} (line ${error.line})` : 'invalid-registry']};
  }
}

function currentOf(rows, stream) {
  const live = rows.filter(r => r.stream === stream && LIVE.has(r.status));
  return { live, current: live[live.length - 1] || null };
}

function validate(file, repo, tips, launchStream = null) {
  const { rows, problems } = readRegistry(file);
  const warnings = [];
  const streams = [...new Set(rows.map(r => r.stream))];
  for (const s of streams) {
    const { live } = currentOf(rows, s);
    if (live.length > 1) problems.push(`stream "${s}" has ${live.length} live candidates (${live.map(r => r.branch + '@' + r.sha).join(', ')}); mark all but one void or superseded`);
    if (s.startsWith('desk-')) {
      const base = s.slice(5);
      if (streams.includes(base)) {
        const liveDesk = currentOf(rows, s).current;
        const liveBase = currentOf(rows, base).current;
        if (liveDesk && liveBase) {
          problems.push(`cross-machine stream collision: desktop stream "${s}" and laptop stream "${base}" are both live candidates (${liveDesk.branch}@${liveDesk.sha} vs ${liveBase.branch}@${liveBase.sha})`);
        }
      }
    }
  }
  const commits = commitsOf(repo, rows.map(r => r.sha));
  const branchRows = tips ? rows.filter(r => LIVE.has(r.status) && r.branch !== r.sha) : [];
  const heads = branchRows.length ? branchTips(repo, branchRows.map(r => r.branch)) : null;
  for (const r of rows) {
    if (commits ? !commits.has(r.sha) : git(repo, ['cat-file', '-e', `${r.sha}^{commit}`]).code !== 0) problems.push(`line ${r.line}: ${r.sha} is not a commit of this repository`);
    // A full candidate SHA in the branch column denotes a detached candidate.
    // Peeling a tag or resolving a SHA-shaped ref must not substitute a commit.
    // Every other value remains an exact refs/heads name, never a committish.
    if (r.branch === r.sha) {
      const commit = commits ? { code: 0, out: commits.get(r.sha) } : git(repo, ['rev-parse', '--verify', `${r.sha}^{commit}`]);
      if (commit.code !== 0 || commit.out !== r.sha) problems.push(`line ${r.line}: ${r.sha} is not the exact detached commit`);
    }
    if (tips && LIVE.has(r.status) && r.branch !== r.sha) {
      const tip = heads ? heads.get(r.branch) ?? null : branchTip(repo, r.branch);
      if (tip === null) problems.push(`line ${r.line}: branch "${r.branch}" does not exist`);
      else if (tip !== r.sha) {
        const fix = ['--stream', r.stream, '--expected-sha', r.sha, '--repo', repo, '--file', file];
        const command = 'node docs/ops/ops-guard.cjs refresh-sha ' + fix.map(arg => "'" + arg.replace(/\\/g, '/').replace(/'/g, "''") + "'").join(' ');
        const message = `line ${r.line}: STALE - ${r.branch} is at ${tip}, the registry says ${r.sha}; run ${command} (then re-pin launchers)`;
        // A launch depends on its stream's tip. Other streams may be building;
        // structural errors remain global, and candidates --tips stays strict.
        if (launchStream !== null && r.stream !== launchStream) warnings.push(message);
        else problems.push(message);
      }
    }
  }
  return { rows, problems, streams, warnings };
}

// Compatibility letters/digits (including mathematical alphabets) are handled by
// NFKD. These explicit visual folds cover Cyrillic/Greek ASCII lookalikes; this
// is a pin policy, not transliteration of arbitrary prose.
const PIN_FOLDS = new Map();
for (const [ascii, glyphs] of Object.entries({
  a: '\u0410\u0430\u0391\u03b1', b: '\u0412\u0432\u0392\u03b2\u042c\u044c',
  c: '\u0421\u0441\u03f9\u03f2', d: '\u0500\u0501', e: '\u0415\u0435\u0395\u03b5\u03f5',
  f: '\u03dc\u03dd', g: '\u050c\u050d', h: '\u041d\u043d\u0397\u04ba\u04bb',
  i: '\u0406\u0456\u0399\u03b9\u04c0\u04cf', j: '\u0408\u0458\u03f3',
  k: '\u041a\u043a\u039a\u03ba\u03f0', l: '\u04c6', m: '\u041c\u043c\u039c\u03bc',
  n: '\u039d\u03bd', o: '\u041e\u043e\u039f\u03bf', p: '\u0420\u0440\u03a1\u03c1\u03f1',
  s: '\u0405\u0455', t: '\u0422\u0442\u03a4\u03c4', u: '\u03a5\u03c5',
  v: '\u0474\u0475', x: '\u0425\u0445\u03a7\u03c7', y: '\u0423\u0443\u04ae\u04af\u03b3',
  z: '\u0396\u03b6',
})) for (const glyph of glyphs) PIN_FOLDS.set(glyph.normalize('NFKD').replace(/\p{M}/gu, ''), ascii);
const PIN_SHA_PREFIX = 10; // At most two unknown glyphs: at least eight exact hex positions.
// Derived Unicode separator families, including sequences and non-ASCII representatives.
const PIN_SEPARATORS = new Map();
for (const [codePoint, codePoints] of Object.entries(require('./lib/pin-separators.json').characters)) {
  const glyph = String.fromCodePoint(parseInt(codePoint.slice(2), 16));
  const separator = String.fromCodePoint(...codePoints);
  for (const form of [glyph, glyph.toLowerCase(), glyph.toUpperCase()]) PIN_SEPARATORS.set(form, separator);
}
// PROTO-DEC-0210: refuse markup and references; never model HTML rendering.
// The 106 case-sensitive WHATWG legacy names are prefix matches, even before
// letters/digits/equals. All semicolon-terminated names (including unknown ones)
// and every numeric-reference opener refuse. Plain symbols such as R&D pass.
const PIN_HTML = /<[A-Za-z/!?]|&(?:#|[A-Za-z][A-Za-z0-9]*;|AElig|AMP|Aacute|Acirc|Agrave|Aring|Atilde|Auml|COPY|Ccedil|ETH|Eacute|Ecirc|Egrave|Euml|GT|Iacute|Icirc|Igrave|Iuml|LT|Ntilde|Oacute|Ocirc|Ograve|Oslash|Otilde|Ouml|QUOT|REG|THORN|Uacute|Ucirc|Ugrave|Uuml|Yacute|aacute|acirc|acute|aelig|agrave|amp|aring|atilde|auml|brvbar|ccedil|cedil|cent|copy|curren|deg|divide|eacute|ecirc|egrave|eth|euml|frac12|frac14|frac34|gt|iacute|icirc|iexcl|igrave|iquest|iuml|laquo|lt|macr|micro|middot|nbsp|not|ntilde|oacute|ocirc|ograve|ordf|ordm|oslash|otilde|ouml|para|plusmn|pound|quot|raquo|reg|sect|shy|sup1|sup2|sup3|szlig|thorn|times|uacute|ucirc|ugrave|uml|uuml|yacute|yen|yuml)/;
function pinHtmlRefused(text) { return PIN_HTML.test(text); }
// The line numbers (1-based, at most ten) where a text or one of its decoded views holds markup or a character reference,
// so the author of a task file sees where to fix it (angle brackets become braces, an entity becomes a plain word).
function pinHtmlLines(texts) {
  const hit = new Set();
  for (const t of texts) t.split('\n').forEach((line, i) => { if (PIN_HTML.test(line)) hit.add(i + 1); });
  const lines = [...hit].sort((a, b) => a - b);
  if (!lines.length) return '';
  return ` at line ${lines.slice(0, 10).join(', ')}${lines.length > 10 ? ` and ${lines.length - 10} more` : ''}; write angle brackets as braces and entities as plain words`;
}
function pinDecode(text) {
  // Keep the bounded, pre-existing percent/Markdown decoding policy. No HTML
  // character is decoded. A caller must refuse HTML in raw and decoded text.
  for (let round = 0; round <= 8; round++) {
    const next = text.replace(/%([0-9a-fA-F]{2})/g, (ref, hex) => {
      const c = String.fromCharCode(parseInt(hex, 16));
      return /^[0-9A-Za-z./_-]$/.test(c) ? c : ref;
    }).replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~])/g, '$1').replace(/[*`]/g, '');
    if (next === text) return text;
    if (round === 8) return null;
    text = next;
  }
}
function pinViews(text) {
  const source = pinDecode(text);
  if (source === null) return null;
  // Exactly one Markdown policy beside the decoded source: remove link/image
  // syntax and destinations/definitions, retaining label text. The source view
  // retains destinations. Emphasis, code markers and escapes decode above.
  return [{ name: 'source', text: source },
    { name: 'markdown', text: pinStripMarkdown(source) }];
}
function pinStripMarkdown(text) {
  // Pair delimiters once. A malformed annotation stays plain text and cannot
  // stop later valid links; even repeated unclosed constructs take linear work.
  text = text.replace(/^ {0,3}\[([^\]\n]+)\]:([^\n]*)(?:\n|$)/gm,
    '');
  const pairs = new Map(), brackets = [], parentheses = [];
  for (let at = 0; at < text.length; at++) {
    const c = text[at];
    if (c === '[') brackets.push(at);
    else if (c === '(') parentheses.push(at);
    else if (c === ']' && brackets.length) pairs.set(brackets.pop(), at);
    else if (c === ')' && parentheses.length) pairs.set(parentheses.pop(), at);
  }
  const pieces = [];
  let keep = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== '[') continue;
    const labelEnd = pairs.get(at);
    if (labelEnd === undefined || !['(', '['].includes(text[labelEnd + 1])) continue;
    const end = pairs.get(labelEnd + 1);
    if (end === undefined) continue;
    const start = at > keep && text[at - 1] === '!' ? at - 1 : at;
    pieces.push(text.slice(keep, start), text.slice(at + 1, labelEnd));
    keep = end + 1;
    at = end;
  }
  return pieces.join('') + text.slice(keep);
}
function pinSkeleton(text) {
  // Fold separators before decomposition and wildcard classification, keeping
  // name and text positions aligned even for symbol/letter-category lookalikes.
  text = [...text].map(c => PIN_SEPARATORS.get(c) || c).join('');
  const decomposed = text.normalize('NFKD').replace(/\p{M}/gu, '');
  return [...decomposed].map(c => PIN_FOLDS.get(c) || c).join('').toLowerCase()
    .replace(/[^0-9a-z]/gu, c => /[\p{L}\p{N}\p{S}]/u.test(c) ? '?' : '');
}
function pinSkeletonMatches(text, name) {
  const matches = [];
  if (!name) return matches;
  for (let at = 0; at <= text.length - name.length; at++) {
    let unknown = 0;
    let exact = 0;
    for (let i = 0; i < name.length; i++) {
      const c = text[at + i];
      if (c === '?') unknown++;
      else if (c === name[i]) exact++;
      else break;
    }
    if (unknown <= 2 && exact + unknown === name.length) matches.push({ start: at, end: at + name.length, length: name.length });
  }
  return matches;
}
function pinMatches(text, name, length = name.length) {
  const matches = [];
  if (!name) return matches;
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
    matches.push({ start: at, end: at + name.length, length });
  }
  return matches;
}
// A proper longer live name shelters only the void occurrences it contains.
// Equal skeletons are ambiguous and refuse. Keep all occurrences, including overlaps.
function pinUnsheltered(dead, live) {
  return dead.some(d => !live.some(l => l.length > d.length && l.start <= d.start && l.end >= d.end));
}
function pinBranchTokenHit(tokens, branch, current) {
  const deadName = `/${branch.toLowerCase()}/`;
  const liveName = `/${current.toLowerCase()}/`;
  return tokens.some(t => {
    const live = pinMatches(t, liveName);
    // A path under the live branch belongs to that branch. Its actual name
    // length still governs precedence: cand/old outranks cand, x loses to cand-new/x.
    for (const l of live) l.end = t.length;
    return pinUnsheltered(pinMatches(t, deadName), live);
  });
}

function pinCheck(rows, stream, files) {
  const { current } = currentOf(rows, stream);
  const problems = [];
  if (!current) return { problems: [`stream "${stream}" has no live candidate`], warnings: [] };
  const others = rows.filter(r => r.stream === stream && r !== current);
  const warnings = [];
  for (const f of files) {
    let bytes;
    try {
      if (!fs.statSync(f).isFile()) { problems.push(`${f}: PIN_NOT_FILE; expected a regular pin file`); continue; }
      bytes = fs.readFileSync(f);
    } catch (error) {
      problems.push(`${f}: PIN_READ_REFUSED (${error.code || 'IO_ERROR'}); cannot read pin file`);
      continue;
    }
    // The pinned file is read as bytes through the shared text-safe reader: a BOM, bytes that are not
    // UTF-8 (UTF-16 included), and text-safe's enumerated invisibles refuse the file.
    const decoded = decode(bytes, { bom: 'refuse', crlf: 'normalise', invisible: 'refuse' });
    const format = decoded.ok && /\p{Cf}/u.exec(decoded.text);
    if (!decoded.ok || format) {
      const why = decoded.ok ? `FORMAT_CHARACTER U+${format[0].codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`
        : decoded.problems.slice(0, 3).map(p => `${p.code}${p.detail ? ` ${p.detail}` : ''}${p.line ? ` at line ${p.line}` : ''}`).join('; ');
      problems.push(`${f}: cannot be pin-checked, refused as text (${why}); write the SHA and the branch plainly`);
      continue;
    }
    // Refuse the whole file, even without a historical row or a hidden pin.
    if (pinHtmlRefused(decoded.text)) { problems.push(`${f}: PIN_HTML_REFUSED; HTML markup or character reference is forbidden${pinHtmlLines([decoded.text])}`); continue; }
    const views = pinViews(decoded.text);
    if (views === null) { problems.push(`${f}: PIN_DECODE_DEPTH; write pins plainly`); continue; }
    if (views.some(view => pinHtmlRefused(view.text))) { problems.push(`${f}: PIN_HTML_REFUSED; decoded HTML markup or character reference is forbidden${pinHtmlLines(views.map(v => v.text))}`); continue; }
    // Compatibility forms (full-width hex) fold to ASCII; tokens are whole runs, never a scan inside a word.
    const text = decoded.text.normalize('NFKC');
    // A SHA token is a whole word of 7 or more hex digits in either case, compared lower-case: a
    // shorter token is not a SHA; an abbreviation, or a longer token that starts
    // with a registered SHA, still names it.
    const tokens = new Set(text.split(/[^0-9A-Za-z_]+/).filter(t => /^[0-9a-fA-F]{7,}$/.test(t)).map(t => t.toLowerCase()));
    // A branch token is a whole run of ref characters with the punctuation around it cut off; it names
    // a branch when the branch is the token or a whole path segment sequence of it, in any letter case.
    const branchTokens = text.split(/[^0-9A-Za-z._\/-]+/).map(t => `/${t.replace(/^[./-]+|[./-]+$/g, '').toLowerCase()}/`);
    // Any view may refuse. Deduplicate only equivalent final skeletons.
    const skeletons = [...new Set(views.map(view => pinSkeleton(view.text)))];
    for (const o of others) {
      const hit = [...tokens].some(t => t.startsWith(o.sha) || o.sha.startsWith(t));
      const shaSkeletonHit = skeletons.some(skeleton => pinUnsheltered(pinSkeletonMatches(skeleton, pinSkeleton(o.sha).slice(0, PIN_SHA_PREFIX)), pinSkeletonMatches(skeleton, pinSkeleton(current.sha))));
      if ((hit || shaSkeletonHit) && o.sha !== current.sha) problems.push(`${f}: names ${o.sha} (${o.branch}, ${o.status}), not the live candidate ${current.sha}`);
      const name = pinSkeleton(o.branch);
      const branchHit = pinBranchTokenHit(branchTokens, o.branch, current.branch);
      const branchSkeletonHit = name.length >= 6 && skeletons.some(skeleton => pinUnsheltered(pinSkeletonMatches(skeleton, name), pinSkeletonMatches(skeleton, pinSkeleton(current.branch))));
      if (o.branch.toLowerCase() !== current.branch.toLowerCase() && (branchHit || branchSkeletonHit)) problems.push(`${f}: names branch "${o.branch}" (${o.status}), the live branch is "${current.branch}"`);
    }
    if (![...tokens].some(t => t.startsWith(current.sha) || current.sha.startsWith(t))) warnings.push(`${f}: does not name the live candidate ${current.sha}`);
  }
  return { problems, warnings, current };
}

function readClaims(file) {
  const guard = paths.realInside(path.parse(file).root,file,{refuseHardlinks:true});
  if (!guard.ok) refuse('CLAIMS_PATH_REFUSED');
  if (!guard.exists) return [];
  const read = paths.readFileGuarded(path.parse(file).root,file);
  if (!read.ok) refuse('CLAIMS_READ_REFUSED');
  const decoded = decode(read.bytes,{bom:'strip',crlf:'normalise',invisible:'refuse'});
  if (!decoded.ok) refuse('CLAIMS_TEXT_REFUSED');
  const c = parseJsonUnique(decoded.text);
  if (!c || Array.isArray(c) || typeof c !== 'object' || !Array.isArray(c.claims) || Object.keys(c).some(k=>k!=='claims')) refuse('CLAIMS_SCHEMA');
  const streams = new Set();
  for (const row of c.claims) {
    if (!row || typeof row !== 'object' || typeof row.stream !== 'string' || !STREAM.test(row.stream) || streams.has(row.stream)) refuse('CLAIMS_SCHEMA');
    streams.add(row.stream);
    const identity = parseOwner(row.owner,row.machine);
    if (row.namespacedOwner !== undefined && row.namespacedOwner !== identity.namespaced) refuse('CLAIMS_IDENTITY');
    if (!validClaimDate(row.since)
        || !Number.isSafeInteger(row.ttlMin) || row.ttlMin < 1 || row.ttlMin > 525600
        || (row.worktree !== undefined && row.worktree !== null && (typeof row.worktree !== 'string' || !path.isAbsolute(row.worktree)))) refuse('CLAIMS_SCHEMA');
    if (row.seats !== undefined) {
      if (!Array.isArray(row.seats)) refuse('CLAIMS_SCHEMA');
      const names = new Set();
      for (const seat of row.seats) {
        if (!seat || typeof seat !== 'object' || Array.isArray(seat) || Object.keys(seat).some(k => !['name', 'since', 'ttlMin', 'generationSince'].includes(k))
          || seatProblem(seat.name) || names.has(seat.name) || !validClaimDate(seat.since)
          || (seat.generationSince !== undefined && !validClaimDate(seat.generationSince))
          || !Number.isSafeInteger(seat.ttlMin) || seat.ttlMin < 1 || seat.ttlMin > 525600) refuse('CLAIMS_SCHEMA');
        names.add(seat.name);
      }
    }
  }
  return c.claims;
}
// A seat is the launch name of launch-wrapper (--name): letters, digits, dot, dash, underscore, at most 64, no leading or trailing dot.
const ISO_SINCE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
function validClaimDate(value) {
  if (typeof value !== 'string' || !ISO_SINCE.test(value)) return false;
  const time = Date.parse(value);
  const canonical = value.includes('.') ? value : value.slice(0, -1) + '.000Z';
  return Number.isFinite(time) && new Date(time).toISOString() === canonical;
}
const seatProblem = name => (typeof name !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/.test(name) || name.endsWith('.') ? 'INVALID_SEAT' : null);
const seatAlive = (seat, now) => Date.parse(seat.since) + seat.ttlMin * 60000 > now;
// The row's own since and ttl cover its longest live seat, so every reader of the row (alive, auto-retire) keeps seeing a live claim.
function coverSeats(row, seats, now) {
  const until = Math.max(...seats.map(s => Date.parse(s.since) + s.ttlMin * 60000));
  return { ...row, since: new Date(now).toISOString(), ttlMin: Math.min(525600, Math.max(1, Math.ceil((until - now) / 60000))), seats };
}
function writeClaims(file, claims) {
  const written = paths.writeAtomicGuarded(file,Buffer.from(JSON.stringify({claims},null,2)+'\n'),{root:path.dirname(file)});
  if (!written.ok || written.closeError) refuse(`CLAIMS_WRITE_REFUSED reason=${written.reason || 'close-failed'} code=${written.detail || written.closeError || 'UNKNOWN'}`);
}
// LAUNCH-CONCURRENCY: the claims file lives in .ai/runtime, the directory every launch and seat writes its records into, and
// its pin is an exclusive handle that any other open handle there (another pin, a listing of the directory, a shell whose cwd
// is the directory) refuses with EBUSY. Launches prepared in parallel hold it busy for seconds at a time: the transient pin
// failure waits up to five minutes, and the pause is jittered (half to the whole of a doubling step capped at one second) so
// waiters started together do not retry in lockstep. A held lock of a live owner and every other refusal are unchanged.
// The five minutes bound the acquisition only (the explicit lock pauses of the claim CLI excluded, the action and the release
// after it not included): a pause never reaches past them (the remaining time rounds down; under 1 ms it refuses), and the
// net clock is read immediately before every attempt after the first and again before the lock file is created, so no
// acquisition starts or takes the lock at or after the deadline, wherever the time went (a pin call, a diagnostic write, a
// wakeup overshoot, a walk inside the pin) (lcc9p). The exclusive create and the release of the pin are synchronous calls
// that no clock read can cut short, so the clock is read once more when the acquisition is complete, immediately before the
// action: no work is authorized by an acquisition completed at or after the deadline (lcc12p).
const CLAIMS_PIN_DEADLINE_MS = 300000, CLAIMS_PIN_ATTEMPTS = 1000, CLAIMS_PIN_MAX_PAUSE_MS = 1000;
const busyPause = (attempt, remaining) => {
  const step = Math.min(25 * (2 ** Math.min(attempt - 1, 6)), CLAIMS_PIN_MAX_PAUSE_MS);
  return Math.min(Math.ceil(step / 2 + Math.random() * step / 2), Math.floor(remaining));
};
// The lock names its holder (owned-temp.cjs lockRecord), so a holder killed inside the transaction is proven dead and its lock is
// removed by the next acquirer, under the directory pin and only while the lock still holds the judged text. A live holder, a
// holder of another host and a lock without a record (an older version, or a process killed before it wrote one) are never taken
// over: the refusal names the file, what is known of the holder and the way out.
const lockText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
const LOCK_OLD_MS = 60000;
function lockNote(lock, held) {
  const { owner, reason } = owned.lockState(held.text, { startMs: () => null });
  const who = owner ? `pid ${owner.pid} host ${owner.host || 'unknown'}` : 'unknown (the lock holds no owner record)';
  const fix = !owner ? 'make sure that no launch, claim or cleanup of this project is running, then delete this lock file and repeat the command'
    : reason === 'foreign-host' ? 'make sure on that host that the process has ended, then delete this lock file and repeat the command'
      : 'wait for that process to end and repeat the command; the lock of an ended process is removed by itself';
  return ` lock=${lock} holder=${who} since=${held.since}; fix=${fix}`;
}
function withClaimsTransaction(file, action, retry = null) {
  const parent = path.dirname(file);
  const guard = paths.realInside(path.parse(file).root,file,{refuseHardlinks:true});
  if (!guard.ok) refuse('CLAIMS_PATH_REFUSED');
  fs.mkdirSync(parent,{recursive:true});
  const parentId = fs.lstatSync(parent,{bigint:true});
  // Claims share one file even across different streams. Wait for its holder,
  // without holding an exclusive parent pin while the holder publishes/closes.
  // The monotonic budget covers acquisition only; never replay the action.
  const started = performance.now();
  let result;
  let lockAttempts = 0;
  let busyWaitMs = 0, acquisitionAttempts = 0;
  const elapsed = () => performance.now() - started - busyWaitMs;
  let timeout = null;
  let gone = null, asked = null, note = '';
  let attempt = 1;
  for (; ; attempt++) {
    if (timeout && elapsed() >= CLAIMS_PIN_DEADLINE_MS) refuse(timeout);
    result = paths.withDirectoryPinned(parent,() => {
      const currentId = fs.lstatSync(parent,{bigint:true});
      if (currentId.ino !== parentId.ino || currentId.dev !== parentId.dev) return {ok:false,reason:'CLAIMS_PARENT_CHANGED'};
      const lock = `${file}.lock`;
      // A lock that is there is held: its lstat (never followed) says so. The real path of an existing entry of the pinned
      // directory needs a listing of that directory on a volume without a Mount Manager name, and this pin refuses the
      // listing (EBUSY): asking it would hold the pin through the walk's busy retries and answer a held lock as refused.
      let held = null;
      try { held = fs.lstatSync(lock); }
      catch (e) { if (e.code !== 'ENOENT') return {ok:false,reason:['EBUSY','EPERM','EACCES'].includes(e.code) ? 'CLAIMS_BUSY' : 'CLAIMS_TRANSACTION_REFUSED',detail:e.code}; }
      if (held && held.isSymbolicLink()) return {ok:false,reason:'CLAIMS_PATH_REFUSED'};
      if (held) {
        const text = lockText(lock);
        if (gone === null || text !== gone) return {ok:false,reason:'CLAIMS_BUSY',held:{text,at:held.mtimeMs,since:held.mtime.toISOString()}};
        try { fs.unlinkSync(lock); } catch (e) { return {ok:false,reason:'CLAIMS_BUSY',detail:e.code}; }
      }
      const check = paths.realInside(path.parse(file).root,lock,{refuseHardlinks:true});
      // A lock made between the lstat and the walk is held as well: the busy listing of the pinned directory is the answer.
      const busy = !check.ok && check.reason === 'unreadable' && /: (EBUSY|EPERM|EACCES)$/.exec(check.detail || '');
      if (busy) return {ok:false,reason:'CLAIMS_BUSY',detail:busy[1]};
      if (!check.ok) return {ok:false,reason:'CLAIMS_PATH_REFUSED'};
      if (check.exists) return {ok:false,reason:'CLAIMS_BUSY'};
      if (elapsed() >= CLAIMS_PIN_DEADLINE_MS) return {ok:false,reason:'CLAIMS_DEADLINE'};
      let fd;
      try { fd = fs.openSync(lock,'wx'); }
      catch (e) {
        return {ok:false,reason:['EEXIST','EBUSY','EPERM','EACCES'].includes(e.code) ? 'CLAIMS_BUSY' : 'CLAIMS_TRANSACTION_REFUSED',detail:e.code};
      }
      // The name of the lock this process made, so the check at its release names it while another pin holds the directory.
      try { paths.learnCreated(lock); } catch { /* unproven: the release check walks as before */ }
      try { fs.writeSync(fd, owned.lockRecord()); } catch { /* the name alone holds the lock */ }
      try { return {ok:true,fd,id:fs.fstatSync(fd,{bigint:true}),lock}; }
      catch {
        try { fs.closeSync(fd); } finally { fs.unlinkSync(lock); }
        return {ok:false,reason:'CLAIMS_TRANSACTION_REFUSED'};
      }
    }, {pinAttempts:1});
    if (result.ok) break;
    if (result.reason === 'CLAIMS_DEADLINE') refuse(`CLAIMS_ACQUIRE_TIMEOUT reason=CLAIMS_DEADLINE code=LOCK_NOT_TAKEN attempts=${attempt}`);
    if (result.held) {
      // The start time of a live pid costs a query of the host: it is asked once per lock, and only of one older than any transaction.
      const old = Date.now() - result.held.at > LOCK_OLD_MS && result.held.text !== asked;
      if (old) asked = result.held.text;
      const dead = owned.lockState(result.held.text, old ? {} : { startMs: () => null }).dead;
      note = lockNote(`${file}.lock`, result.held);
      if (dead && result.held.text !== gone) {
        gone = result.held.text;
        timeout = `CLAIMS_ACQUIRE_TIMEOUT reason=CLAIMS_BUSY code=LOCK_HELD attempts=${attempt}${note}`;
        continue;
      }
    }
    // The claim CLI owns its explicit lock budget. Release and transient pin
    // failures retain CLAIM-PIN's bounded acquisition backoff.
    if (result.reason === 'CLAIMS_BUSY' && retry) {
      if (++lockAttempts >= retry.tries) refuse(`CLAIMS_BUSY_RETRY_EXHAUSTED${note}`);
      // Only the pause below is excluded: the pin call that found the lock held counts, so the next attempt never starts
      // at or after the deadline (lcc7p).
      timeout = `CLAIMS_ACQUIRE_TIMEOUT reason=CLAIMS_BUSY code=LOCK_HELD attempts=${attempt}${note}`;
      if (elapsed() >= CLAIMS_PIN_DEADLINE_MS) refuse(timeout);
      process.stderr.write(`RETRY CLAIMS_BUSY attempt=${lockAttempts}/${retry.tries} pauseMs=${retry.pauseMs}\n`);
      const paused = performance.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, retry.pauseMs);
      busyWaitMs += performance.now() - paused;
      continue;
    }
    const transient = result.reason === 'CLAIMS_BUSY'
      || (result.reason === 'directory-pin-failed' && ['EBUSY','EPERM','EACCES'].includes(result.detail));
    if (!transient) break;
    timeout = `CLAIMS_ACQUIRE_TIMEOUT reason=${result.reason} code=${result.detail || 'LOCK_HELD'} attempts=${attempt}${result.reason === 'CLAIMS_BUSY' ? note : ''}`;
    const pause = busyPause(++acquisitionAttempts, CLAIMS_PIN_DEADLINE_MS - elapsed());
    if (!(pause >= 1) || acquisitionAttempts >= CLAIMS_PIN_ATTEMPTS) refuse(timeout);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,pause);
  }
  if (!result.ok) refuse(result.reason || 'CLAIMS_TRANSACTION_REFUSED');
  // The lock is made and the pin is released: the acquisition is complete, and nothing but this clock read stands between it
  // and the action. Completed late, it skips the action; the release below then removes this transaction's lock only (its
  // identity check as after any action), and the transaction refuses.
  const late = elapsed() >= CLAIMS_PIN_DEADLINE_MS;
  // The open lock file retains the parent chain pin on Windows. Do not retain
  // an exclusive directory handle during atomic publication (NTFS rename).
  try { if (!late) return action(); }
  finally {
    // Always release the descriptor before another filesystem operation,
    // including guards that may throw when the lock disappears.
    fs.closeSync(result.fd);
    let matches = false;
    try {
      const post = paths.realInside(path.parse(file).root,result.lock,{refuseHardlinks:true});
      if (post.ok && post.exists) {
        const id = fs.lstatSync(result.lock,{bigint:true});
        matches = id.ino === result.id.ino && id.dev === result.id.dev;
      }
    } catch { refuse('CLAIMS_LOCK_CHANGED'); }
    if (!matches) refuse('CLAIMS_LOCK_CHANGED');
    fs.unlinkSync(result.lock);
  }
  refuse(`CLAIMS_ACQUIRE_TIMEOUT reason=CLAIMS_DEADLINE code=LOCK_TAKEN_LATE attempts=${attempt}`);
}
const alive = (c, now) => Date.parse(c.since) + c.ttlMin * 60000 > now;

const REGISTER_STATUSES = ['implemented', 'partial', 'proposed', 'retired'];
const PATH_PATTERN = /(?:docs|\.ai|\.kilo|tests)\/[A-Za-z0-9._\/-]+\.(?:md|cjs|json)/g;
// The register of operating processes (docs/ops/PROCESS-REGISTER.md): one row per process, so a process that was built is not forgotten.
function checkRegister(file, rootOrRoots) {
  const roots = [].concat(rootOrRoots);
  if (!fs.existsSync(file)) throw new Error(`register not found: ${file}`);
  const problems = [];
  const idLines = new Map();
  let rows = 0;
  numbers.classifyProcessRows(fs.readFileSync(file)).forEach(row => {
    if (row.kind === 'non-row') return;
    rows++;
    if (row.kind === 'refused' && row.line.trim().replace(/^\||\|$/g, '').split('|').length !== 9) {
      problems.push(`line ${row.lineNumber}: ${row.reason}: needs 9 columns (id | process | since | trigger | command | documented in | owner | enforced by | status)`); return;
    }
    if (row.kind === 'refused') { problems.push(`line ${row.lineNumber}: ${row.reason}`); return; }
    const t = row.line.trim(); const i = row.lineNumber - 1;
    const c = t.replace(/^\||\|$/g, '').split('|').map(x => x.trim());
    if (c.length < 9) { problems.push(`line ${i + 1}: needs 9 columns (id | process | since | trigger | command | documented in | owner | enforced by | status)`); return; }
    const [id, name, since, trigger, command, doc, owner, enforced, status] = c;
    try { numbers.closedProcessNumber(id); }
    catch { problems.push(`line ${i + 1}: INVALID_PROCESS_NUMBER ${id}`); return; }
    if (idLines.has(id)) {
      problems.push(`line ${i + 1}: DUPLICATE_ID ${id} (first at line ${idLines.get(id)})`);
    } else {
      idLines.set(id, i + 1);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(since)) problems.push(`line ${i + 1}: ${id} since "${since}" is not YYYY-MM-DD`);
    for (const [k, v] of Object.entries({ name, trigger, command, doc, owner, enforced })) if (!v) problems.push(`line ${i + 1}: ${id} ${k} is empty`);
    if (!REGISTER_STATUSES.includes(status)) problems.push(`line ${i + 1}: ${id} status "${status}" is not one of ${REGISTER_STATUSES.join(', ')}`);
    if (status === 'implemented' || status === 'partial') {
      for (const p of new Set(`${command} ${doc}`.match(PATH_PATTERN) || [])) {
        if (!roots.some(r => fs.existsSync(path.join(r, p)))) problems.push(`line ${i + 1}: ${id} names ${p}, which does not exist`);
      }
    }
  });
  return { rows, problems };
}

function main(argv) {
  const cmd = argv[0];
  const o = parseArgs(argv.slice(1));
  if (!cmd || o.error) { process.stderr.write(`${o.error || 'usage: ops-guard.cjs candidates|pin-check|claim|release|status|launch-gate [options]'}\n`); return 2; }
  const repo = path.resolve(o.repo || process.cwd());
  const root = mainRoot(repo);
  const registry = path.resolve(o.file || path.join(root, '.ai', 'runtime', 'CANDIDATES.md'));
  const claimsFile = path.resolve(o.claims || path.join(path.dirname(registry), 'claims.json'));
  let now = o.now ? Date.parse(o.now) : Date.now();
  if (Number.isNaN(now)) { process.stderr.write('--now must be an ISO time\n'); return 2; }
  const say = s => process.stdout.write(`${s}\n`);

  try {
    if (cmd === 'refresh-sha') {
      if (!o.stream || !/^[a-f0-9]{40}$/.test(o['expected-sha'] || '')) refuse('REFRESH_ARGUMENTS');
      const before = captureAuthorCandidate(registry, o.stream);
      if (before.sha !== o['expected-sha']) refuse('REGISTRY_CHANGED');
      const tip = branchTip(repo, before.branch);
      if (!tip || (tip !== before.sha && refreshCandidateRow(registry, o.stream, before.branch, tip, repo, claimsFile, before) !== 1)) refuse('CANDIDATE_REFRESH_REFUSED');
      say(JSON.stringify({ state: tip === before.sha ? 'UNCHANGED' : 'UPDATED', stream: o.stream, branch: before.branch, from: before.sha, to: tip }));
      return 0;
    }
    if (cmd === 'candidates') {
      const v = validate(registry, repo, o.tips);
      for (const s of v.streams) { const c = currentOf(v.rows, s).current; say(`stream ${s}: ${c ? `${c.branch} @ ${c.sha} (${c.status}, owner ${c.owner})` : 'no live candidate'}`); }
      v.problems.forEach(p => say(`PROBLEM ${p}`));
      say(`RESULT exit=${v.problems.length ? 1 : 0} streams=${v.streams.length} rows=${v.rows.length} problems=${v.problems.length}`);
      return v.problems.length ? 1 : 0;
    }
    if (cmd === 'register') {
      // Files a row names are looked for in the checkout being checked AND in the main checkout: in a linked worktree a new row
      // names new files that exist only there until the branch lands, while untracked runtime files (.ai/runtime/...) exist only in
      // the main checkout (otherwise `register` fails on every unlanded branch).
      const top = git(repo, ['rev-parse', '--show-toplevel']);
      const base = top.code === 0 && top.out ? path.resolve(top.out) : root;
      const file = path.resolve(o.register || path.join(base, 'docs', 'ops', 'PROCESS-REGISTER.md'));
      const r = checkRegister(file, [...new Set([base, root])]);
      r.problems.forEach(p => say(`PROBLEM ${p}`));
      say(`RESULT exit=${r.problems.length ? 1 : 0} processes=${r.rows} problems=${r.problems.length}`);
      return r.problems.length ? 1 : 0;
    }
    if (cmd === 'pin-check') {
      if (!o.stream || !o._.length) { process.stderr.write('pin-check needs --stream and at least one file\n'); return 2; }
      const { rows, problems: reg, warnings: regWarnings } = validate(registry, repo, o.tips, o.stream);
      const r = pinCheck(rows, o.stream, o._);
      [...reg, ...r.problems].forEach(p => say(`PROBLEM ${p}`));
      [...regWarnings, ...r.warnings].forEach(w => say(`WARN ${w}`));
      say(`RESULT exit=${reg.length + r.problems.length ? 1 : 0} files=${o._.length}`);
      return reg.length + r.problems.length ? 1 : 0;
    }
    if (cmd === 'claim' || cmd === 'release') {
      if (!o.stream || !o.owner) { process.stderr.write(`${cmd} needs --stream and --owner\n`); return 2; }
      if (!STREAM.test(o.stream)) refuse('INVALID_STREAM');
      const parsed = parseOwner(o.owner,o.machine);
      if (o.seat !== undefined && seatProblem(o.seat)) refuse('INVALID_SEAT');
      if (o['not-after'] !== undefined && (cmd !== 'release' || o.seat === undefined
          || !validClaimDate(o['not-after']))) refuse('INVALID_RELEASE_CUTOFF');
      const retry = cmd === 'claim' ? {
        tries: o['claim-tries'] === undefined ? 6 : numbers.closedInteger(o['claim-tries'], 'INVALID_CLAIM_RETRY'),
        pauseMs: o['claim-pause-ms'] === undefined ? 5000 : numbers.closedInteger(o['claim-pause-ms'], 'INVALID_CLAIM_RETRY'),
        exhausted: true,
      } : null;
      if (retry && (retry.tries < 1 || retry.tries > 60 || retry.pauseMs < 0 || retry.pauseMs > 60000)) refuse('INVALID_CLAIM_RETRY');
      // A claim names the worktree it leads to: an alias is the same worktree on every volume.
      const requestedTree = o.worktree ? realPath.followedPathSync(path.resolve(o.worktree)) : null;
      if (requestedTree && !fs.statSync(requestedTree).isDirectory()) refuse('INVALID_WORKTREE');
      return withClaimsTransaction(claimsFile,() => {
      // Waiting for a lock must not freeze expiration checks at the launch time.
      if (!o.now) now = Date.now();
      const all = readClaims(claimsFile);
      const live = all.filter(c => alive(c, now));
      if (cmd === 'release') {
        const mine = c => c.stream === o.stream && sameOwner(parseOwner(c.owner,c.machine),parsed);
        if (o.seat !== undefined) {
          // release --seat: only this seat leaves; a row that names other seats keeps them, and a row whose seats do not name this seat
          // (a sibling's claim) is not touched. A row without seats (an old single-holder claim) goes as before.
          let released = 0;
          const next = [];
          for (const c of all) {
            if (!mine(c)) { next.push(c); continue; }
            // Recovery must not remove a new generation that reused this seat
            // after the terminal record, nor an unidentifiable legacy holder.
            if (o['not-after'] !== undefined && (!Array.isArray(c.seats)
                || !c.seats.some(s => s.name === o.seat && Date.parse(s.generationSince || s.since) <= Date.parse(o['not-after'])))) { next.push(c); continue; }
            if (!Array.isArray(c.seats)) { released++; continue; }
            if (!c.seats.some(s => s.name === o.seat)) { next.push(c); continue; }
            released++;
            const rest = c.seats.filter(s => s.name !== o.seat && seatAlive(s, now));
            if (rest.length) next.push(coverSeats(c, rest, now));
          }
          writeClaims(claimsFile, next.filter(c => alive(c, now)));
          say(`RESULT exit=0 released=${released} seat=${o.seat}`);
          return 0;
        }
        const next = all.filter(c => !mine(c));
        writeClaims(claimsFile, next.filter(c => alive(c, now)));
        say(`RESULT exit=0 released=${all.length - next.length}`);
        return 0;
      }
      // Cross-machine collision check: desk operates on desk-* streams/branches.
      // Laptop claims cannot collide with an existing desktop branch desk-<stream>.
      // Desk claims cannot collide with an existing laptop branch <stream>.
      const baseStream = o.stream.replace(/^desk-/, '');
      if (!baseStream || (parsed.machine === 'desk' && !o.stream.startsWith('desk-'))) refuse('DESK_STREAM_PREFIX_REQUIRED');
      const branches = git(repo,['for-each-ref','--format=%(refname:lstrip=2)','refs/heads/']);
      if (branches.code !== 0) refuse('BRANCHES_UNKNOWN');
      const opposite = o.stream.startsWith('desk-') ? baseStream : `desk-${baseStream}`;
      if (branches.out.split('\n').includes(opposite)) {
        say(`REFUSED stream ${o.stream} collides with branch ${opposite}`);
        say('RESULT exit=1'); return 1;
      }
      const clash = live.find(c => {
        const cOwner = parseOwner(c.owner, c.machine);
        if (sameOwner(cOwner,parsed)) return false;
        return c.stream.replace(/^desk-/,'') === baseStream
          || (requestedTree && c.worktree && paths.sameFileOrNested(requestedTree,c.worktree));
      });
      if (clash) {
        const clashOwner = clash.namespacedOwner || (clash.machine ? `${clash.machine}/${clash.owner}` : clash.owner);
        say(`REFUSED stream ${clash.stream} / worktree ${clash.worktree || '-'} is claimed by ${clashOwner} since ${clash.since} (ttl ${clash.ttlMin} min); wait, ask the owner, or let the claim expire`);
        say('RESULT exit=1');
        return 1;
      }
      const ttl = o.ttl === undefined ? 120 : numbers.closedInteger(o.ttl,'INVALID_TTL');
      if (ttl < 1 || ttl > 525600) { process.stderr.write('--ttl must be a positive integer (minutes)\n'); return 2; }
      const own = live.find(c => c.stream === o.stream && sameOwner(parseOwner(c.owner, c.machine),parsed));
      const kept = live.filter(c => {
        if (c.stream !== o.stream) return true;
        const cOwner = parseOwner(c.owner, c.machine);
        return !sameOwner(cOwner,parsed);
      });
      const row = { stream: o.stream, owner: parsed.owner, machine: parsed.machine, namespacedOwner: parsed.namespaced, worktree: requestedTree, since: new Date(now).toISOString(), ttlMin: ttl };
      // A queue may already hold a longer claim. Adding/relaunching a seat must
      // preserve that row's identity, worktree and expiry, plus every live seat.
      if (o.seat !== undefined) {
        const others = own && Array.isArray(own.seats) ? own.seats.filter(s => s.name !== o.seat && seatAlive(s, now)) : [];
        const previous = own && Array.isArray(own.seats) ? own.seats.find(s => s.name === o.seat && seatAlive(s, now)) : null;
        const requested = { name: o.seat, since: row.since, ttlMin: ttl };
        // Lease coverage and generation identity are different: a shorter
        // relaunch inherits the expiry, never the previous recovery identity.
        const lease = previous && Date.parse(previous.since) + previous.ttlMin * 60000 >= now + ttl * 60000 ? previous : requested;
        const seat = { ...lease, generationSince: row.since };
        const seats = [...others, seat];
        const base = own ? { ...own, worktree: own.worktree || requestedTree } : row;
        const covered = coverSeats(base, seats, now);
        kept.push(own && Date.parse(own.since) + own.ttlMin * 60000 >= Date.parse(covered.since) + covered.ttlMin * 60000
          ? { ...base, seats } : covered);
      } else kept.push(row);
      writeClaims(claimsFile, kept);
      say(`RESULT exit=0 claimed stream=${o.stream} owner=${parsed.namespaced} machine=${parsed.machine || '-'} ttl=${ttl}${o.seat !== undefined ? ` seat=${o.seat} seats=${kept.at(-1).seats.length}` : ''}`);
      return 0;
      }, retry);
    }
    if (cmd === 'status') {
      const claims = readClaims(claimsFile);
      if (!claims.length) say('no claims');
      for (const c of claims) {
        const oName = c.namespacedOwner || (c.machine ? `${c.machine}/${c.owner}` : c.owner);
        say(`${alive(c, now) ? 'LIVE   ' : 'EXPIRED'} stream=${c.stream} owner=${oName}${c.machine ? ` machine=${c.machine}` : ''} worktree=${c.worktree || '-'} since=${c.since} ttl=${c.ttlMin}${Array.isArray(c.seats) ? ` seats=${c.seats.map(s => s.name).join(',') || '-'}` : ''}`);
      }
      say('RESULT exit=0');
      return 0;
    }
    if (cmd === 'launch-gate') {
      if (!o.stream || !o.owner || !o._.length) { process.stderr.write('launch-gate needs --stream, --owner and at least one launcher or prompt file\n'); return 2; }
      const v = validate(registry, repo, true, o.stream);
      const problems = [];
      const claim = readClaims(claimsFile).find(c => alive(c, now) && c.stream === o.stream);
      const parsedReq = parseOwner(o.owner,o.machine);
      if (!claim) {
        // Preserve explicit fixture/installed paths in the recovery instruction.
        const recovery = ['--stream', o.stream,
          '--owner', o.owner, ...(o.machine ? ['--machine', o.machine] : []),
          '--repo', repo, '--file', registry, '--claims', claimsFile,
          ...(o.now ? ['--now', o.now] : [])];
        const command = 'node docs/ops/ops-guard.cjs claim ' + recovery.map(arg => JSON.stringify(arg.replace(/\\/g, '/'))).join(' ');
        problems.push(`no live claim on stream "${o.stream}": run ${command}, then retry launch-gate`);
      }
      else {
        const claimOwner = parseOwner(claim.owner, claim.machine);
        const matchOwner = sameOwner(claimOwner,parsedReq);
        if (!matchOwner) problems.push(`stream "${o.stream}" is claimed by ${claim.namespacedOwner || (claim.machine ? `${claim.machine}/${claim.owner}` : claim.owner)}, not ${parsedReq.namespaced}`);
        else if (o.seat !== undefined && Array.isArray(claim.seats) && !claim.seats.some(s => s.name === o.seat && seatAlive(s, now))) problems.push(`stream "${o.stream}" is claimed, but not for the seat ${seatProblem(o.seat) ? '(invalid seat name)' : o.seat}: claim again with --seat`);
      }
      // A certifier must never silently advance the candidate it was asked to inspect.
      problems.push(...v.problems);
      const p = pinCheck(v.rows, o.stream, o._);
      problems.push(...p.problems);
      problems.forEach(x => say(`PROBLEM ${x}`));
      [...v.warnings, ...p.warnings].forEach(w => say(`WARN ${w}`));
      say(`RESULT exit=${problems.length ? 1 : 0} stream=${o.stream} candidate=${p.current ? `${p.current.branch}@${p.current.sha}` : 'none'}`);
      return problems.length ? 1 : 0;
    }
    if (cmd === 'next-number' || cmd === 'allocate-number') {
      const top = git(repo, ['rev-parse', '--show-toplevel']);
      const base = top.code === 0 && top.out ? path.resolve(top.out) : root;
      const file = path.resolve(o.register || path.join(base, 'docs', 'ops', 'PROCESS-REGISTER.md'));
      if (!fs.existsSync(file)) { process.stderr.write(`register not found: ${file}\n`); return 2; }
      const content = fs.readFileSync(file, 'utf8');
      const cn = numbers;
      const preferred = o.preferred !== undefined ? o.preferred : null;
      const next = preferred !== null ? cn.allocateProcessNumber(content, preferred) : cn.nextProcessNumber(content);
      const formatted = cn.formatProcessNumber(next);
      say(`NEXT_NUMBER ${formatted}`);
      say(`RESULT exit=0 next=${formatted} number=${next}`);
      return 0;
    }
    process.stderr.write(`unknown command ${cmd}\n`);
    return 2;
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    if (e.message.startsWith('CLAIMS_BUSY_RETRY_EXHAUSTED')) {
      say('RESULT exit=3 reason=CLAIMS_BUSY_RETRY_EXHAUSTED');
      return 3;
    }
    return 2;
  }
}

// Refresh a candidate row: update the SHA to a new tip that descends from the registered SHA on the same branch (registry-fresh).
// Uses the same transaction mechanism as claim/release to ensure atomicity.
function withRegistryTransaction(file, action) {
  return withClaimsTransaction(path.join(path.dirname(file), 'claims.json'), action);
}
function refreshCandidateRow(file, stream, branch, newTipSha, repo, claimsFile = path.join(path.dirname(file), 'claims.json'), expected = null) {
  const root = path.dirname(file);
  // All registry writers use the registry directory's canonical transaction, even when a launch uses a separate claims file.
  // The registry lock is taken inside it: every tool that replaces the table holds the registry lock from its read to its replacement.
  return withRegistryTransaction(file, () => withRegistryLock(file, () => {
    const before = paths.readFileGuarded(root, file);
    if (!before.ok) refuse('REGISTRY_REFUSED');
    const parsed = parseRegistry(before.bytes);
    const live = parsed.rows.filter(r => r.cells[0] === stream && LIVE.has(r.cells[4]));
    if (live.length !== 1) refuse('REGISTRY_LIVE_ROW');
    if (expected && JSON.stringify(live[0].cells) !== JSON.stringify(expected.cells)) refuse('REGISTRY_CHANGED');
    let changed = 0;
    const now = new Date().toISOString();
    for (let i = 0; i < parsed.rows.length; i++) {
      const { index, cells } = parsed.rows[i];
      // Match stream and branch, verify the new tip is a descendant of the current SHA
      if (cells[0] !== stream || cells[1] !== branch) continue;
      if (!LIVE.has(cells[4])) continue; // only refresh live candidates
      const currentSha = cells[2];
      if (currentSha === newTipSha) return 0; // another launch already refreshed this tip
      // Verify descendant relationship
      if (!isDescendant(repo, currentSha, newTipSha)) continue;
      // Also verify the new tip is actually reachable from the current branch
      const tip = branchTip(repo, branch);
      if (tip !== newTipSha) continue;
      // Mark old row as superseded
      cells[4] = 'superseded';
      cells[5] = now;
      parsed.lines[index] = '| ' + cells.join(' | ') + ' |';
      // Add new row with the new SHA
      const owner = cells[3];
      const note = cells[6] || '';
      const newCells = [stream, branch, newTipSha, owner, 'ready', now, note];
      // Insert inside the table, before its final LF or any following section.
      parsed.lines.splice(parsed.tableEnd, 0, '| ' + newCells.join(' | ') + ' |');
      changed++;
      break;
    }
    if (!changed) return 0;
    const bytes = Buffer.from(parsed.lines.join('\n'));
    // Verify the new registry is valid
    parseRegistry(bytes);
    // Check that the file hasn't changed concurrently
    const current = paths.readFileGuarded(root, file);
    if (!current.ok || !current.bytes.equals(before.bytes)) refuse('REGISTRY_CHANGED');
    if (branchTip(repo, branch) !== newTipSha) refuse('BRANCH_CHANGED');
    if (!paths.writeAtomicGuarded(file, bytes, { root }).ok) refuse('REGISTRY_WRITE_REFUSED');
    return changed;
  }));
}

function captureAuthorCandidate(file, stream) {
  const read = paths.readFileGuarded(path.dirname(file), file);
  if (!read.ok) refuse('REGISTRY_REFUSED');
  const { parseRegistry } = require('../../.ai/bin/lib/candidate-registry.cjs');
  const rows = parseRegistry(read.bytes).rows.filter(r => r.cells[0] === stream && LIVE.has(r.cells[4]));
  if (rows.length !== 1) refuse('REGISTRY_LIVE_ROW');
  const cells = rows[0].cells.slice();
  return { branch: cells[1], sha: cells[2], cells };
}

// Called only after a settled author child and journal persistence. Snapshot
// identity is captured before spawn; neither a branch switch nor a rewrite is
// an author advance of that package. History stays in the superseded row.
function finishAuthorCandidate(file, stream, worktree, before, candidate, claimsFile) {
  if (!before || !candidate) refuse('CANDIDATE_BASELINE_UNAVAILABLE');
  const sym = git(worktree, ['symbolic-ref', '-q', 'HEAD']);
  const head = git(worktree, ['rev-parse', '--verify', 'HEAD']);
  if (sym.code !== 0 || sym.out !== before.branch || sym.out !== `refs/heads/${candidate.branch}`) refuse('CANDIDATE_BRANCH_CHANGED');
  if (head.code !== 0 || !/^[a-f0-9]{40}$/.test(head.out)) refuse('CANDIDATE_HEAD_UNAVAILABLE');
  if (head.out === before.head) return { state: 'UNCHANGED', stream, branch: candidate.branch, from: candidate.sha, to: head.out };
  if (before.head !== candidate.sha || !isDescendant(worktree, before.head, head.out)) refuse('CANDIDATE_NOT_DESCENDANT');
  const changed = refreshCandidateRow(file, stream, candidate.branch, head.out, worktree, claimsFile, candidate);
  if (changed !== 1) refuse('CANDIDATE_REFRESH_REFUSED');
  return { state: 'UPDATED', stream, branch: candidate.branch, from: candidate.sha, to: head.out };
}

// Retirement owns this transition; exact branch+SHA prevents a stale cleanup
// from retiring a newer candidate. The existing claims transaction serializes
// this with stream claims, and atomic guarded IO rejects links and path swaps.
function transitionLandedRows(file, expected, target) {
  if (target === 'landed') {
    if (!/^refs\/remotes\/[A-Za-z0-9_./-]+$/.test(expected.integrationRef || '')
        || git(expected.repo, ['merge-base', '--is-ancestor', expected.sha, expected.integrationRef]).code !== 0) refuse('LANDING_UNPROVEN');
  }
  const root = path.dirname(file);
  return withClaimsTransaction(path.join(root, 'claims.json'), () => withRegistryLock(file, () => {
    const before = paths.readFileGuarded(root, file);
    if (!before.ok) refuse('REGISTRY_REFUSED');
    const parsed = parseRegistry(before.bytes); let changed = 0;
    for (const { index, cells } of parsed.rows) {
      if (cells[1] !== expected.branch || cells[2] !== expected.sha || !(target === 'retired' ? ['landed'] : ['certified']).includes(cells[4])) continue;
      cells[4] = target; cells[5] = new Date(expected.now).toISOString();
      parsed.lines[index] = '| ' + cells.join(' | ') + ' |'; changed++;
    }
    if (!changed) return 0;
    const bytes = Buffer.from(parsed.lines.join('\n')); parseRegistry(bytes);
    const current = paths.readFileGuarded(root, file);
    if (!current.ok || !current.bytes.equals(before.bytes)) refuse('REGISTRY_CHANGED');
    if (!paths.writeAtomicGuarded(file, bytes, { root }).ok) refuse('REGISTRY_WRITE_REFUSED');
    return changed;
  }));
}
const retireRows =(file, expected) => transitionLandedRows(file, expected, 'retired');
const landRows = (file, expected) => transitionLandedRows(file, expected, 'landed');
module.exports = { readRegistry, validate, pinCheck, pinDecode, pinHtmlRefused, pinViews, pinSkeleton, currentOf, checkRegister, safeMachineId, parseOwner, retireRows, landRows, refreshCandidateRow, withRegistryTransaction, captureAuthorCandidate, finishAuthorCandidate, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
