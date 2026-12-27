'use strict';
// package-risk.cjs - the risk class R0 to R3 of a kernel package, computed from its changed paths, and the counted readings
// that class requires at the landing (measure B4). Classification is pure over an explicit source graph.
//   R0 documents and records: no reading, a sampled audit record in the landing commit;
//   R1 operator tools: one counted reading;
//   R2 shipped code: one counted reading of a family other than the author family (the train run is the farm's);
//   R3 gates, validator, installer, hooks, secrets, landing, history and anything unknown: two counted readings of two
//      distinct families, neither the author family (the two independent certifiers of a high-risk package, as before).
// A family is the registered one a word names (readingFamily of lineage-family.cjs), never the word: anthropic and claude are one.
// The path table is CLOSED: rows are tried in order and the first match decides; a path no row matches is R3, and so is a
// path that cannot be read as a repository path, a symbolic link or submodule, a patch file and an empty package. The R3
// rows come before every lower row, so a control path is never placed below R3 by a broader lower row.
const pathSafe = require('./path-safe.cjs');
const { readingFamily } = require('./lineage-family.cjs');

const EXEC_EXT = ['.cjs', '.js', '.mjs', '.ts', '.ps1', '.psm1', '.sh', '.bat', '.cmd', '.py'];
const DOC_EXT = ['.md', '.txt', '.rst'];
const DATA_EXT = ['.json', '.jsonl', '.csv', '.tsv', '.log', '.yml', '.yaml', '.xml', '.png', '.jpg', '.jpeg', '.gif',
  '.svg', '.html', '.gitkeep', '.sha256', '.toml'];
const PATCH_EXT = ['.patch', '.diff'];
const ROOT_CONTRACT = ['agents.md', 'claude.md', 'protocol-manifest.json', 'validate-protocol.ps1', 'test-protocol.ps1',
  'setup-ai-protocol.ps1'];
// A word of a control in a code or test path: gate, validator, installer, hook, secret scanner, landing, evidence, lock,
// certification, assignment of readers, merge, release, and this classification itself.
const CONTROL_WORD = /(?:^|[/._-])(?:gate|gates|hook|hooks|validator|validate|validation|install|installer|setup|secret|secrets|scan|scanner|guard|guards|land|landing|landed|train|release|publish|publication|handoff|evidence|receipt|lock|approval|approve|auth|sign|signature|key|keys|token|tokens|cert|certify|certifier|certifiers|precert|merge|risk|lineage|heavy|boundary|protected|author-check|launch)(?:[/._-]|$)/;
const SAMPLE_EVERY = 4;

const lower = s => s.toLowerCase();
const ext = p => { const b = p.slice(p.lastIndexOf('/') + 1); const i = b.lastIndexOf('.'); return i > 0 ? lower(b.slice(i)) : ''; };
const under = (p, prefix) => lower(p).startsWith(lower(prefix));
const isExec = p => EXEC_EXT.includes(ext(p));

// A repository-relative path the table can read: forward slashes, no empty, `.` or `..` segment, no drive or root, no
// control or format character, no Windows alias form (trailing dot or space, ADS colon, 8.3 tilde-digit).
function normalisePath(input) {
  if (typeof input !== 'string') return { ok: false, reason: 'invalid-path:not-a-string' };
  if (/[\p{Cs}\p{Cf}]/u.test(input)) return { ok: false, reason: 'invalid-path:unicode-identity' };
  let p = input.replace(/\\/g, '/');
  while (p.startsWith('./')) p = p.slice(2);
  if (p === '' || p.startsWith('/') || /^[A-Za-z]:/.test(p)) return { ok: false, reason: 'invalid-path:absolute-or-empty' };
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(p)) return { ok: false, reason: 'invalid-path:control-character' };
  const segments = p.split('/');
  for (const s of segments) {
    if (s === '' || s === '.' || s === '..') return { ok: false, reason: 'invalid-path:dot-or-empty-segment' };
    if (/[. ]$/.test(s)) return { ok: false, reason: 'invalid-path:trailing-dot-or-space' };
    if (s.includes(':')) return { ok: false, reason: 'invalid-path:colon' };
    if (/~\d/.test(s)) return { ok: false, reason: 'invalid-path:short-name-form' };
    const problem = pathSafe.segmentProblem(s);
    if (problem) return { ok: false, reason: `invalid-path:${problem[0]}` };
  }
  return { ok: true, path: segments.join('/') };
}

// The table. Each row: id, class, the source of the rule, test(normalised path).
const TABLE = [
  { id: 'RB-R3-patch', risk: 'R3', source: 'a patch file is a future change of whatever it patches', test: p => PATCH_EXT.includes(ext(p)) },
  { id: 'RB-R3-root-contract', risk: 'R3', source: 'AGENTS.md, CLAUDE.md, the manifest, the installer and validator entry points, Git attributes and ignore rules', test: p => ROOT_CONTRACT.includes(lower(p)) || ['.gitattributes', '.gitignore'].includes(lower(p.slice(p.lastIndexOf('/') + 1))) },
  { id: 'RB-R3-history-and-decisions', risk: 'R3', source: 'the decision log, the archive and the registry (approval and history)', test: p => ['.ai/DECISIONS.md', '.ai/ARCHIVE.md'].map(lower).includes(lower(p)) || under(p, 'docs/decisions/') },
  { id: 'RB-R3-client-hooks', risk: 'R3', source: 'client hooks and operator rules (.claude/, .codex/, .github/, .kilo/)', test: p => ['.claude/', '.codex/', '.github/', '.kilo/'].some(x => under(p, x)) },
  { id: 'RB-R3-kernel-rules-and-templates', risk: 'R3', source: 'kernel layers (canonical rules) and the templates the installer writes into every project', test: p => under(p, '.ai/core/') || under(p, 'templates/') },
  { id: 'RB-R3-control-tools', risk: 'R3', source: 'the gate tools, the reader assignment and lineage, the build of the shipped product and the history movers under tools/', test: p => ['tools/gates/', 'tools/assign/', 'tools/product/', 'tools/archive/'].some(x => under(p, x)) },
  { id: 'RB-R3-control-data', risk: 'R3', source: 'data of the shipped tools and of .ai/docs', test: p => (under(p, '.ai/bin/') && !isExec(p)) || (under(p, '.ai/docs/') && !DOC_EXT.includes(ext(p))) },
  { id: 'RB-R3-control-name', risk: 'R3', source: 'code or a test whose path names a control (gate, validator, installer, hook, secret, landing, evidence, lock, certification, merge, release, risk)', test: p => (isExec(p) || under(p, '.ai/bin/') || under(p, 'tests/')) && CONTROL_WORD.test(lower(p)) },
  { id: 'RB-R3-control-dependency', risk: 'R3', source: 'a transitive import or read of a control in the source graph; an unavailable graph proves no lower class', test: (p, controls) => !(controls instanceof Set) || controls.has(lower(p)) },
  { id: 'RB-R0-session-record', risk: 'R0', source: 'a session journal, the task and the plan are records of the session', test: p => ['.ai/TASK.md', '.ai/PLAN.md'].map(lower).includes(lower(p)) || /^\.ai\/worklog\/[^/]+\.md$/i.test(p) },
  { id: 'RB-R2-shipped-code', risk: 'R2', source: 'shipped kernel code, shipped documents and schemas, and the tests of shipped code', test: p => under(p, '.ai/bin/') || under(p, '.ai/docs/') || under(p, 'docs/specs/') || under(p, 'tests/') },
  { id: 'RB-R3-protocol-state', risk: 'R3', source: 'anything else under .ai/ keeps the highest risk of PROTO-DEC-0038', test: p => under(p, '.ai/') },
  { id: 'RB-R1-operator-tool', risk: 'R1', source: 'operator and research tools (tools/, code under docs/ops/ and the research tree of docs/)', test: p => under(p, 'tools/') || ((under(p, 'docs/ops/') || under(p, 'docs/research/')) && isExec(p)) },
  { id: 'RB-R1-operator-data', risk: 'R1', source: 'operator data under docs/ops/ that is not a document', test: p => under(p, 'docs/ops/') && !DOC_EXT.includes(ext(p)) },
  { id: 'RB-R0-document', risk: 'R0', source: 'documents, reports and research text', test: p => DOC_EXT.includes(ext(p)) || lower(p) === 'license' },
  { id: 'RB-R0-docs-data', risk: 'R0', source: 'records and data under docs/', test: p => under(p, 'docs/') && DATA_EXT.includes(ext(p)) },
];

// What each class requires at the landing. `others` = the readings must be of families other than the author family.
const REQUIRED = {
  R0: { readings: 0, families: 0, others: false, sample: true, text: 'no reading; the landing commit carries the sampled audit record' },
  R1: { readings: 1, families: 1, others: false, sample: false, text: 'one counted reading' },
  R2: { readings: 1, families: 1, others: true, sample: false, text: 'one counted reading of a family other than the author family' },
  R3: { readings: 2, families: 2, others: true, sample: false, text: 'two counted readings of two distinct families, neither the author family' },
};
const rank = r => Number(r[1]);

// Decode string contents after lexical extraction, never by evaluating inspected code. Fold only path literals,
// preserving JavaScript's case-sensitive escape syntax. Backslashes name Windows path separators.
function controlLiteral(text) {
  return text.replace(/\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([0-3][0-7]{0,2}|[4-7][0-7]?)|(\r\n|[\s\S]))/g,
    (all, point, unit, byte, octal, escaped) => {
      const hex = point ?? unit ?? byte;
      if (hex !== undefined) {
        const n = parseInt(hex, 16);
        return n <= 0x10ffff ? String.fromCodePoint(n) : all;
      }
      if (octal !== undefined) return String.fromCharCode(parseInt(octal, 8));
      if (/^[\r\n\u2028\u2029]/.test(escaped)) return '';
      return 'nrtbfv'.includes(escaped) ? ' ' : escaped;
    }).replace(/\\/g, '/').toLowerCase();
}

// The shared static reader graph covers literal imports, path strings and split path.join basenames. Follow imports AND
// reads to a fixed point, without the affected-test depth limit. No inspected module is executed; data and helper names
// come from the code, never a second hand-maintained list. Tests are classified but cannot seed production dependencies.
function controlPaths(files) {
  if (!(files instanceof Map)) throw new TypeError('control source inventory must be a Map');
  const { closedGraph } = require('./reader-graph.cjs');
  const folded = new Map();
  for (const [file, entry] of files) {
    const name = lower(file), body = (entry?.text || '').replace(/\r\n/g, '\n');
    folded.set(name, { text: folded.has(name) ? folded.get(name).text + '\n' + body : body });
  }
  // Case aliases may add edges even on a case-sensitive host. A collision keeps BOTH source bodies, never the last one.
  // Unlike test selection, control dependencies cannot exclude a report/journal or truncate a long path literal.
  const graph = closedGraph(folded, { decode: controlLiteral, maxLength: Infinity, includeOperational: true, directoryReads: true }), deps = new Map();
  for (const edges of [graph.loadBy, graph.readBy]) for (const [target, readers] of edges) for (const reader of readers) {
    if (!deps.has(reader)) deps.set(reader, new Set());
    deps.get(reader).add(target);
  }
  const intrinsic = TABLE.slice(0, TABLE.findIndex(row => row.id === 'RB-R3-control-dependency'));
  const queue = [...folded.keys()].filter(p => isExec(p) && !under(p, 'tests/') && !/\.test\.[^/]+$/i.test(p) &&
    intrinsic.some(row => row.test(p)));
  const seen = new Set(queue);
  for (let i = 0; i < queue.length; i++) for (const target of deps.get(queue[i]) || []) if (!seen.has(target)) {
    seen.add(target); queue.push(target);
  }
  return new Set([...seen].map(lower));
}

// Resolve immutable Git snapshots, never a stored consumer index or a cache keyed only by HEAD. Both sides preserve
// removed dependencies; the current landing head contributes dependencies introduced since the branch forked.
function controlsFromGit(root, refs) {
  const { spawnSync } = require('node:child_process');
  const query = (args, input) => {
    const r = spawnSync('git', ['-C', root, ...args], { input, windowsHide: true, timeout: 60000,
      maxBuffer: 64 * 1024 * 1024, env: require('../repo-paths.cjs').closedGitEnv() });
    if (r.error || r.status !== 0 || r.signal) throw Error('control-source-git-refused');
    return r.stdout;
  };
  const controls = new Set();
  for (const ref of new Set(refs)) {
    const sha = query(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).toString('ascii').trim();
    if (!/^[0-9a-f]{40,64}$/.test(sha)) throw Error('control-source-identity-refused');
    const files = new Map(), sources = [];
    for (const record of query(['ls-tree', '-rz', '--full-tree', sha]).toString('utf8').split('\0').filter(Boolean)) {
      const m = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(record);
      if (!m) throw Error('control-source-tree-refused');
      files.set(m[4], { text: '' });
      if (['100644', '100755'].includes(m[1]) && /\.[cm]?js$/i.test(m[4])) sources.push({ path: m[4], oid: m[3] });
    }
    if (sources.length) {
      const bytes = query(['cat-file', '--batch'], sources.map(s => s.oid).join('\n') + '\n');
      let offset = 0;
      for (const source of sources) {
        const end = bytes.indexOf(10, offset);
        const header = /^([0-9a-f]{40,64}) blob (0|[1-9][0-9]*)$/.exec(bytes.subarray(offset, end).toString('ascii'));
        const size = header && Number(header[2]);
        if (end < offset || !header || header[1] !== source.oid || !Number.isSafeInteger(size) ||
            end + 1 + size >= bytes.length || bytes[end + 1 + size] !== 10) throw Error('control-source-batch-refused');
        files.get(source.path).text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(end + 1, end + 1 + size));
        offset = end + 2 + size;
      }
      if (offset !== bytes.length) throw Error('control-source-batch-extra');
    }
    for (const p of controlPaths(files)) controls.add(p);
  }
  return controls;
}

function classifyPath(input, special = false, controls) {
  const n = normalisePath(input);
  if (!n.ok) return { path: '[invalid-path]', risk: 'R3', rule: 'RB-R3-invalid-path', reason: n.reason };
  if (special) return { path: n.path, risk: 'R3', rule: 'RB-R3-link-or-submodule', reason: 'symbolic link or submodule in the package' };
  for (const row of TABLE) if (row.test(n.path, controls)) return { path: n.path, risk: row.risk, rule: row.id, reason: row.source };
  return { path: n.path, risk: 'R3', rule: 'RB-R3-unknown-path', reason: 'no row matched: an unclassifiable path is R3' };
}

// items: paths (strings) or { path, special }. The class is the highest class of its paths; the deciding path is the first
// path (in sorted order) of that class.
function classifyPackage(items, controls) {
  const rows = (Array.isArray(items) ? items : []).map(it => (typeof it === 'string' ? classifyPath(it, false, controls) : classifyPath(it && it.path, !!(it && it.special), controls)));
  rows.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const counts = { R0: 0, R1: 0, R2: 0, R3: 0 };
  for (const r of rows) counts[r.risk] += 1;
  if (!rows.length) return { schema: 'package-risk/1', risk: 'R3', decidedBy: { rule: 'RB-R3-empty-package', path: null, reason: 'no changed path: nothing proves a lower class' }, counts, paths: rows, required: REQUIRED.R3 };
  const risk = rows.reduce((m, r) => (rank(r.risk) > rank(m) ? r.risk : m), 'R0');
  const first = rows.find(r => r.risk === risk);
  return { schema: 'package-risk/1', risk, decidedBy: { rule: first.rule, path: first.path, reason: first.reason }, counts, paths: rows, required: REQUIRED[risk] };
}

const FAMILY = /^[a-z0-9][a-z0-9.-]{0,39}$/i;
const COUNTED = ['PASS', 'RECOMMENDATION'];
const NAME_FIX = 'use a registered name or label of .ai/bin/lib/model-families.json';
// A declared reading: `<family>:<verdict>`; only a counted verdict (PASS or RECOMMENDATION) can be declared.
function parseReading(text) {
  const m = /^([^:\s]+):([A-Z]+)$/.exec(String(text));
  if (!m || !FAMILY.test(lower(m[1])) || !COUNTED.includes(m[2])) return null;
  return { family: lower(m[1]), verdict: m[2] };
}

// The declared author families: one word, a comma list or an array of words, lower-cased and in the declared order.
// null when nothing is declared or an element is not a family token (an empty one and one with a space included).
function parseAuthors(value) {
  const words = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(words) || !words.length || !words.every(w => typeof w === 'string' && FAMILY.test(w))) return null;
  return words.map(lower);
}

// Do the declared readings meet the class? Words are compared by the registered family they name. An unregistered word never
// helps: as an author it is a problem in every class, as a reading it is not usable. Extra readings never refuse.
function checkReadings({ risk, authorFamily, readings = [] }) {
  const need = REQUIRED[risk];
  const problems = [];
  if (!need) return { ok: false, problems: [`unknown class ${risk}`] };
  const resolve = words => words.map(word => ({ word, family: readingFamily(word) }));
  const foreign = rows => rows.filter(r => r.family === 'UNKNOWN').map(r => r.word).join(', ');
  const declared = authorFamily !== undefined && authorFamily !== null;
  const words = parseAuthors(authorFamily), authors = resolve(words || []), named = resolve(readings.map(r => r.family));
  if (declared && !words) problems.push('the author family is not a family token');
  if (foreign(authors)) problems.push(`the author word ${foreign(authors)} names no registered family: ${NAME_FIX}, several authors as a comma list`);
  if (need.others && !declared) problems.push(`${risk} needs the author family to prove a reading of another family`);
  const usable = named.filter(r => r.family !== 'UNKNOWN' && (!need.others || (words !== null && !authors.some(a => a.family === r.family))));
  const families = new Set(usable.map(r => r.family));
  const hint = foreign(named) && `; the reading word ${foreign(named)} names no registered family: ${NAME_FIX}`;
  if (usable.length < need.readings) problems.push(`${risk} needs ${need.text}; ${usable.length} usable of ${readings.length} named${hint}`);
  else if (families.size < need.families) problems.push(`${risk} needs ${need.text}; the usable readings are of ${families.size} family${hint}`);
  return { ok: problems.length === 0, problems, usable: usable.length, families: [...families].sort() };
}

// The sampled audit draw of an R0 landing: one in SAMPLE_EVERY by the landed branch head, so the draw is fixed by what lands.
function sampleDrawn(tip) {
  if (typeof tip !== 'string' || !/^[0-9a-f]{40}$/.test(tip)) return null;
  return parseInt(tip.slice(0, 8), 16) % SAMPLE_EVERY === 0;
}

// The note the landing commit carries: the class, the rule and path that decided it, what it requires and what was named
// (the words as declared, never the families they resolve to).
function landingNote(result, { readings = [], authorFamily = null, tip } = {}) {
  const authors = parseAuthors(authorFamily);
  const who = authors ? `author ${authors.length > 1 ? 'families' : 'family'} ${authors.join(', ')}` : 'author family not named';
  const c = result.counts;
  const deciding = normalisePath(result.decidedBy.path);
  const notePath = deciding.ok ? deciding.path : '[invalid-path]';
  const lines = [`Risk class: ${result.risk} by rule ${result.decidedBy.rule}${result.decidedBy.path ? ` at ${notePath}` : ''} (paths ${result.paths.length}: R0 ${c.R0}, R1 ${c.R1}, R2 ${c.R2}, R3 ${c.R3})`,
    `Readings required: ${result.required.text}; ${who}; named ${readings.length ? readings.map(r => `${r.family} ${r.verdict}`).join(', ') : 'none'}`];
  if (result.risk === 'R0') {
    const drawn = sampleDrawn(tip);
    lines.push(`Sampled audit record: R0 pool, drawn ${drawn === null ? 'unknown; audit required' : drawn ? 'yes' : 'no'} (one in ${SAMPLE_EVERY} by the hash of the landed branch head)`);
  }
  return lines.join('\n');
}

module.exports = { TABLE, REQUIRED, CONTROL_WORD, SAMPLE_EVERY, normalisePath, controlPaths, controlsFromGit, classifyPath, classifyPackage, parseReading, parseAuthors, checkReadings, sampleDrawn, landingNote };
