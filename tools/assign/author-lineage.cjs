'use strict';
// Shared author-lineage reader: launch records and the writer labels of package journals.
const fs = require('node:fs');
const path = require('node:path');
const { reportPath } = require('../../.ai/bin/lib/author-report.cjs');
const { maskMarkdown } = require('../../.ai/bin/lib/text-safe.cjs');
const { modelFamily, familyOf, familiesOf } = require('../../.ai/bin/lib/lineage-family.cjs');
const AUTHOR_LINE = /^[ \t>*_-]*(?:Автор|Author)[ \t*_]*:(.*)$/i;
// An Agent field can state a role directly, in a Role/Mode field, or alongside
// other roles. Negations and references to reports or another session are prose.
const ROLE_FIELD = /^(?:role per (?:the round prompt|[-:.\w/]+):\s*|(?:mode|role|роль)(?:\s*:\s*|\s+)|class [ab](?:\s*:\s*|\s+(?=author\b)))/iu;
const WRITER = /(?<![\p{L}\p{N}_-])(?:author|автор|implementer|исполнитель|реализатор|merger|aborted merge|merge|fixer)(?![\p{L}\p{N}_-])/iu;
const JOURNAL_PATH = /\b[a-z]:[/\\][^\s(),;]+|(?<![\w.-])[/\\]?(?:[\w.-]+[/\\])+[\w.-]+\.(?:md|cjs|js|json)\b|\b(?:[-\w]+-)?PROMPT\/TASK\b|\b[-\w]+-(?:PROMPT|TASK)\/[-\w]+-(?:PROMPT|TASK)\b/gi;
const WRITER_PROSE = /(?:\bnot\s+(?:(?:an?|the)\s+)?|\bdoes not\s+|(?<!\p{L})не\s+)(?:author|автор|implementer|исполнитель|реализатор|merger|merge|fixer)(?![\p{L}\p{N}_-])|\bauthor\s+(?:reports?|journals?|prompts?)\b|\bauthor\s+of\s+(?:the\s+)?(?:audit|review)\s+report\b|\bwritten by\s+[^.;,]*?\bauthor sessions?\b|\bcross-family from\s+(?:design\s+)?author\b/giu;
const ROLE_JOIN = /\s*\/\s*|\s+(?:and|then|plus)\s+|\s*\+\s*/i;
const FIX_ROUND = /^(?:fix round \d+(?= on branch\b|[.!]?$)|continuation of the fix round\b)/i;
const NON_WRITER = /^(?:(?:(?:independent|sealed|medium|strong|design|pre-start|technical|независимый)\s+)*(?:certifier|pre-review(?:er)?|reviewer|reader|auditor|analyst|diagnostician|researcher|operator|оператор|рецензент|читатель|дизайн-рецензент)|author report reader|completion seat for the evidence)(?![\p{L}\p{N}_-])/iu;
const NON_WRITER_CONTEXT = /^(?:[.!:\s]*$|\s+(?:for\b|of\b|on the desktop\b|role of\b|trial day\b|seat\b|session\b|lens\s+[a-z]\b|(?:раунда|по назначению)(?!\p{L})))/iu;
const BARE_ROLE = /^[\p{L}][\p{L}-]*[.!]?$/u;
const ROLE_NOTE = /^(?:operator (?:prompt|task file|lineage|(?:claude\s+)?(?:opus|sonnet|fable))\b|reader report\b|role (?:from\b|per TASK\.md:\s*\S+ authors? fix rounds\b)|роль (?:задана(?!\p{L})|.+ из задания(?!\p{L})|TASK:))/iu;
function roleOf(item) {
  const clause = item.replace(ROLE_FIELD, '').replace(JOURNAL_PATH, ' ').trim();
  const stated = clause.replace(WRITER_PROSE, ' ').trim();
  const parts = clause.split(ROLE_JOIN).map(part => part.trim());
  const writer = WRITER.test(stated) || FIX_ROUND.test(stated) || parts.some(part => FIX_ROUND.test(part));
  const nonWriter = part => {
    // The GLM journal template puts its model token inside the role clause.
    if (/^glm-\d+(?:\.\d+)*\s+analyst round[.!]?$/i.test(part)) return true;
    const title = NON_WRITER.exec(part);
    return title && NON_WRITER_CONTEXT.test(part.slice(title[0].length));
  };
  if (writer) {
    const standaloneTitle = parts.some(part => BARE_ROLE.test(part) && WRITER.test(part) || nonWriter(part));
    const ambiguous = parts.length > 1 && parts.some(part => {
      const text = part.replace(WRITER_PROSE, ' ').trim();
      return (BARE_ROLE.test(text) || standaloneTitle && text) && !WRITER.test(text) && !FIX_ROUND.test(text) && !nonWriter(part)
        && !/^(?:planner|design)$/i.test(text);
    });
    return ambiguous ? 'writer-and-unresolved' : 'writer';
  }
  if (parts.every(nonWriter)) return 'non-writer';
  if (NON_WRITER.test(parts[0]) || BARE_ROLE.test(parts[0]) && parts.some(part => NON_WRITER.test(part))) return 'unresolved';
  return null;
}
// The segments of a writer line, split at a comma or semicolon outside parentheses.
function segmentsOf(agent) {
  const out = []; let depth = 0, from = 0;
  for (let i = 0; i < agent.length; i++) {
    const c = agent[i];
    if (c === '(') depth++; else if (c === ')') depth = Math.max(0, depth - 1);
    else if ((c === ',' || c === ';') && depth === 0) { out.push(agent.slice(from, i)); from = i + 1; }
  }
  out.push(agent.slice(from));
  return out;
}
// The writer's identity precedes the role or shares its parenthetical group.
// Keep the identity of a stated writer even when another role is unresolved.
function writerStatement(agent) {
  const taken = [];
  let writer = null, nonWriter = false, unresolved = false;
  const text = agent.replace(/\brole per the round prompt \([-\w]+\):/ig, 'role per the round prompt:');
  for (const segment of segmentsOf(text)) {
    taken.push(segment);
    for (const clause of segment.split(/[(),;]|\.\s+|\s+-\s+(?=this session\b)/i)) {
      const item = clause.trim();
      if (/^Orientation:/i.test(item)) continue;
      const role = roleOf(item);
      if (role === 'writer' || role === 'writer-and-unresolved') writer ??= taken.join(' ');
      if (role === 'non-writer') nonWriter = true;
      const bareAfterRole = !writer && nonWriter && BARE_ROLE.test(item) && !/^(?:desktop|sealed|advisory|pass|fail|blocked|recommendation)[.!]?$/i.test(item);
      if (role === 'writer-and-unresolved' || !ROLE_NOTE.test(item)
        && (role === 'unresolved' || role === null && (ROLE_FIELD.test(item) || bareAfterRole))) unresolved = true;
    }
  }
  return { writer: writer ?? (nonWriter && !unresolved ? false : null), unresolved };
}
// False denotes a stated non-writer role. Null denotes an unresolved role.
const writerOf = agent => writerStatement(agent).writer;
// The family of a launch record: its model, else its client when the client is no route.
function recordFamily(record) {
  return record.model !== undefined && record.model !== null ? modelFamily(record.model) : familyOf(record.client);
}
// The launches of the package that wrote a round: the seat records (`NAME.running.json`, `NAME.terminal.json`) the launcher keeps in the
// runtime folder, whose stream is a name of the package and whose launch role is author or fixer. The certifier flag of a record is
// the seat mode of the wrapper, not its role: an author seat runs in that mode too, so a record without a stated role is an author
// only when it is no certifier-mode seat.
const writingSeat = record => ['author', 'fixer'].includes(record.launchRole)
  || record.certifier === false && !['certifier', 'pre-review'].includes(record.launchRole);
// A terminal record that proves its seat never started (reader lj8x F-1): the wrapper refused the launch before or without its seat
// (status REFUSED), or an author end names a pre-start refusal or the no-work end of an unspawned seat (seatStarted false). A seat-spawn
// line or an end marker proves a start; an ORPHAN or INTERRUPTED end proves nothing, since its child may still start the seat.
const neverStarted = record => {
  const end = record.seatEnd;
  if (record.seatSpawn || end?.marker) return false;
  if ([record.failureClass, end?.clientFailureClass].some(c => c === 'ORPHAN' || c === 'INTERRUPTED')) return false;
  return record.status === 'REFUSED' || end?.seatStarted === false && ['refused', 'no-work'].includes(end.class);
};
// The origin of a row (round lj15, reader lj14x F-1): a live row; a recovered row (backfilled true, or a flag that is not exactly false:
// rebuilt after the fact, launch-record-validate.cjs recovered); a finished row without an exit code, the key absent or null (a
// usage line, no end of the launch; reader lj16v F-1). Only a live row takes part in a join: a recovered row and a finish without
// an exit code never lend a stream, never receive one, never join a launch to a package and never decide whether its seat started.
// The journal join (launch-facts.cjs lineageJoin, journalFamilies) and the seat records below filter by this one rule.
function rowOrigin(record) {
  if (require('../../.ai/bin/accounting/launch-record-validate.cjs').recovered(record)) return 'recovered';
  return record.event === 'finished' && (record.exitCode ?? null) === null ? 'no-exit' : 'live';
}
// The launch of a seat record: its file name and its start, which the running and the terminal record of one launch share.
const launchOf = (file, record) => `${file.replace(/\.(?:running|terminal)\.json$/, '')}@${record.startedAt ?? ''}`;
function seatFamilies(runtimeDir, names, git, evidence = []) {
  const found = [];
  let files = [];
  try { files = fs.readdirSync(runtimeDir).filter(n => /\.(?:running|terminal)\.json$/.test(n)).sort(); } catch { return found; }
  const mention = names.map(n => `"${n}"`);
  const records = [];
  for (const file of files) {
    const text = read(path.join(runtimeDir, file));
    if (text === null || !mention.some(m => text.toLowerCase().includes(m))) continue;
    let record;
    try { record = JSON.parse(text); } catch { continue; }
    // Only live seat records are read: a recovered terminal record neither proves a start nor removes the family of its seat.
    if (record && typeof record === 'object' && rowOrigin(record) === 'live') records.push([file, record]);
  }
  // A seat that never started wrote nothing: neither of its records is a writing seat.
  const unstarted = new Set(records.filter(([file, record]) => file.endsWith('.terminal.json') && neverStarted(record)).map(([file, record]) => launchOf(file, record)));
  for (const [file, record] of records) {
    if (!writingSeat(record) || unstarted.has(launchOf(file, record))) continue;
    const stream = typeof record.stream === 'string' && names.includes(record.stream.toLowerCase());
    // An evidence round of the package whose commits changed only journals is no author of it (round-kind.cjs evidenceRound).
    const round = stream ? require('./round-kind.cjs').evidenceRound(record, git, journal) : null;
    if (round) { evidence.push(round); continue; }
    const family = stream && recordFamily(record);
    if (family) found.push([family, file]);
  }
  return found;
}
// The lines the document itself states: a fenced example or a quotation is not a statement of the document. Inline code and a link are
// part of a statement (a title names its package in code); an HTML comment or tag inside a line is not.
const STATED_SPANS = new Set(['code-span', 'inline-link']);
function ownText(text) {
  const plain = String(text).replace(/^\uFEFF/, '');
  try {
    const masked = maskMarkdown(plain);
    return masked.lines.filter(l => !l.masked).map(l => {
      if (!l.partial) return l.text;
      const cuts = masked.spans.filter(s => !STATED_SPANS.has(s.kind) && s.startLine <= l.line && l.line <= s.endLine)
        .map(s => [s.startLine === l.line ? s.startCol : 0, s.endLine === l.line ? s.endCol : l.text.length]).sort((a, b) => a[0] - b[0]);
      let out = '', at = 0;
      for (const [from, to] of cuts) { if (to <= at) continue; out += `${l.text.slice(at, Math.max(from, at))} `; at = to; }
      return out + l.text.slice(at);
    });
  } catch { return plain.split(/\r?\n/); }
}
function read(file) { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } }
// A session journal of a checkout: the only file an evidence round may commit (an evidence round changes only journals).
const journal = p => /^\.ai\/worklog\/(?!README\.md$)[^/]+\.md$/.test(p);
// The git of the package checkout, read-only (the commits of an evidence seat are shared by every worktree of the repository).
const gitOf = root => args => require('node:child_process').spawnSync('git', ['-C', String(root), ...args], { encoding: 'utf8', windowsHide: true,
  timeout: 20000, maxBuffer: 8 * 1024 * 1024, env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv() });
const escapeRe = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// A title names a package only by its whole id; a longer id or a version suffix names another package.
const namesPackage = (title, names) => names.some(n => new RegExp(`(?<![A-Za-z0-9-])${escapeRe(n)}(?![A-Za-z0-9]|-[A-Za-z0-9]|\\.[0-9])`, 'i').test(title));

// The families that authored a round of the package, each with the file that says so: the seat records of its author launches
// (`runtimeDir`), every "Автор:" or "Author:" line the author report of a name of the package states, and the writer of every journal
// entry that names the package in its title and gives its writer a role in the round. The names of the package: the stream, the branch,
// the branch without its ops- prefix, and the streams of the candidate rows that hold the branch or the head (`names`).
// The journals that only an evidence round of the package wrote state no author (round-kind.cjs roundJournals). A lineage that read
// evidence rounds and no author is unknown, never empty: the map carries unknown = 'lineage-evidence-only'.
function authorLineage(root, { stream, branch, names: more, runtimeDir, structuredOnly = false, branchJournals = new Map(),
  pinnedJournals = null, readerHead, git = gitOf(root) } = {}) {
  const found = new Map();
  const add = (families, source, reason = 'lineage-family-unknown') => {
    if (!families.length || families.unknown || families.includes('UNKNOWN')) {
      if (!found.unknown || reason === 'lineage-family-unknown') found.unknown = reason;
      found.unknownIn = [...(found.unknownIn || []), source];
    }
    for (const family of families) if (family !== 'UNKNOWN') found.set(family, [...(found.get(family) || []), source]);
  };
  const stripped = typeof branch === 'string' ? branch.replace(/^ops-/i, '') : null;
  const names = [...new Set([stream, branch, stripped, ...(Array.isArray(more) ? more : [])].filter(n => typeof n === 'string' && n).map(n => n.toLowerCase()))];
  const evidence = [];
  if (typeof runtimeDir === 'string' && runtimeDir && names.length) for (const [family, file] of seatFamilies(runtimeDir, names, git, evidence)) add([family], `seat record ${file}`);
  const evidenceJournals = new Set(evidence.flatMap(round => require('./round-kind.cjs').roundJournals(round, git, readerHead)));
  for (const name of structuredOnly ? [] : names) {
    let rel = null;
    try { rel = reportPath(name); } catch { rel = null; }
    const report = rel ? read(path.join(root, rel)) : null;
    if (report === null) continue;
    for (const text of ownText(report)) {
      const line = AUTHOR_LINE.exec(text);
      if (line) add(familiesOf(line[1]), rel);
    }
  }
  let sources = pinnedJournals?.keys();
  if (!sources) {
    const dir = path.join(root, '.ai', 'worklog');
    let journals = [];
    try { journals = fs.readdirSync(dir).filter(n => n.endsWith('.md') && n !== 'README.md').sort(); } catch { journals = []; }
    sources = new Set([...journals.map(name => `.ai/worklog/${name}`), ...branchJournals.keys()]);
  }
  for (const source of sources) {
    if (evidenceJournals.has(source)) continue;
    const text = pinnedJournals ? pinnedJournals.get(source)
      : branchJournals.has(source) ? branchJournals.get(source) : read(path.join(root, source));
    if (text === null) { add([], source); continue; }
    for (const entry of ownText(text).join('\n').split(/^(?=## )/m)) {
      const title = (/^## (.*)$/m.exec(entry) || [])[1];
      if (!title || !branchJournals.has(source) && !namesPackage(title, names)) continue;
      const agents = [...entry.matchAll(/^Agent:[ \t]*(.*)$/gm)].map(match => match[1].trim());
      const agent = agents[0];
      // A relevant entry without a readable writer statement is unknown, never an empty lineage.
      if (!agent) { add([], source); continue; }
      if (agents.some(other => other !== agent)) { add([], source); continue; }
      const { writer, unresolved } = writerStatement(agent);
      if (writer === false) continue;
      if (writer === null || unresolved) add([], source, 'lineage-role-unknown');
      if (writer === null) continue;
      add(familiesOf(writer), source);
    }
  }
  if (found.unknown) return found;
  if (evidence.length && !found.size) found.unknown = 'lineage-evidence-only';
  return found;
}
module.exports = { familyOf, familiesOf, authorLineage, writerOf, rowOrigin };
