'use strict';
// Shared author-lineage reader: launch records and the writer labels of package journals.
const fs = require('node:fs');
const path = require('node:path');
const { reportPath } = require('../../.ai/bin/lib/author-report.cjs');
const { maskMarkdown } = require('../../.ai/bin/lib/text-safe.cjs');
const FAMILIES = [['claude', /\b(?:claude|anthropic|opus|sonnet|haiku|fable)\b/i], ['gpt', /\b(?:gpt|codex|openai|sol)\b/i], ['gemini', /\b(?:gemini|argon)\b/i],
  ['glm', /\b(?:glm|zhipu)\b/i], ['deepseek', /\bdeepseek\b/i], ['kimi', /\b(?:kimi|moonshot)\b/i], ['mimo', /\b(?:mimo|xiaomi)\b/i], ['minimax', /\bminimax\b/i],
  ['qwen', /\bqwen\b/i], ['mistral', /\bmistral\b/i], ['copilot', /\bcopilot\b/i]];
const spacedOf = text => String(text === undefined || text === null ? '' : text).replace(/[-_./:]+/g, ' ');
// A model id names the family of its model part (the part after its last forward slash) and nothing else: neither a provider or
// transport prefix (openai-compatible, openrouter, kilo, opencode-go, vibe, cline) nor a vendor part is a family, so
// openai-compatible/minimax-m3 is MiniMax and an id whose model part is empty, the word unknown or no family word (openai/,
// openai-compatible/unknown, openai/o4) names no family. A model id is one word of two or three parts (provider/model,
// provider/vendor/model) split by a forward slash, each part starting with a letter or a digit, only the model part holding a colon
// (qwen3:30b), the last part no file name. Any other token with a slash or a backslash is a path or a URL and names no family: a
// leading slash, a drive or a scheme (a colon in the first part), an empty part, a fourth part, a backslash, a file extension.
// Brackets, quotes and punctuation around the token are no part of it. launch-preflight.cjs reads ids by the same rule.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?\/[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const FILE_NAME = /\.(?:md|cjs|mjs|js|json|jsonl|txt|ps1|sh|ts|yml|yaml|toml|cmd|log)$/i;
const bare = token => token.replace(/^[(['"`]+|[)\]'"`,;:.]+$/g, '');
const isModelId = token => MODEL_ID.test(bare(token)) && !FILE_NAME.test(token.replace(/[)\]'"`,;:]+$/, ''));
const modelPart = token => { const id = bare(token); return id.slice(id.lastIndexOf('/') + 1); };
// Every family a piece of text names: a model id by its model part, a path none; a bare hyphenated label such as kimi-tasks still
// names Kimi conservatively. The single family of a text is the first of its list, so the two functions never disagree.
function familiesOf(text) {
  const spaced = spacedOf(String(text === undefined || text === null ? '' : text).replace(/\S*[\\/]\S*/g, token => (isModelId(token) ? modelPart(token) : ' ')));
  return FAMILIES.filter(([, re]) => re.test(spaced)).map(([name]) => name);
}
const familyOf = text => familiesOf(text)[0] || null;
// An id the reader cannot read: a model id whose model part names no family (openai-compatible/unknown, openai/o4) or a provider with an
// empty model part (openai/). A text that names no family and holds one names an author of a family the reader cannot read, which is
// an unknown lineage, never no author; a path, a URL or a lone slash in the text is no such id.
const INCOMPLETE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?\/$/;
const unreadId = text => !familiesOf(text).length
  && (String(text === undefined || text === null ? '' : text).match(/\S*\/\S*/g) || []).some(token => isModelId(token) || INCOMPLETE_ID.test(bare(token)));
const AUTHOR_LINE = /^[ \t>*_-]*(?:Автор|Author)[ \t*_]*:(.*)$/i;
// A role that shaped a round: an item of the writer line (between commas, semicolons and parentheses) that starts with it ("role AUTHOR",
// "round NAME author") or says "as the author". "certifier, not author", "не автор", "author report reader" and a line that only reads
// the author journals of others are no role.
const ROLE_NAME = '(?:author|автор|implementer|merger|aborted merge|merge|fixer)(?![\\p{L}\\p{N}])(?!\\s+report)';
const ROLE_ITEM = new RegExp(`^(?:role\\s+|round\\s+\\S+\\s+)?(?:as\\s+)?(?:an?\\s+|the\\s+)?${ROLE_NAME}|(?<![\\p{L}\\p{N}])as\\s+(?:an?\\s+|the\\s+)?${ROLE_NAME}`, 'iu');
const hasRole = segment => String(segment).split(/[(),;]/).some(item => ROLE_ITEM.test(item.trim()));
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
// The writer of a journal entry: the segments of its Agent line up to and including the first that gives a role in the round (the
// client, the model and the role stand there; a session, a task or a review the writer read stand after). No such segment: no round.
function writerOf(agent) {
  const taken = [];
  for (const segment of segmentsOf(String(agent))) {
    taken.push(segment);
    if (hasRole(segment)) return taken.join(' ');
  }
  return null;
}
// The family of a launch record: its model, else its client when the client is no route.
function recordFamily(record) {
  const named = value => (typeof value === 'string' ? value : '');
  return familyOf(named(record.model)) || (/^(?:kilo|cline)$/i.test(named(record.client)) ? null : familyOf(named(record.client)));
}
// The launches of the package that wrote a round: the seat records (`NAME.running.json`, `NAME.terminal.json`) the launcher keeps in the
// runtime folder, whose stream is a name of the package and whose launch role is author or fixer. The certifier flag of a record is
// the seat mode of the wrapper, not its role: an author seat runs in that mode too, so a record without a stated role is an author
// only when it is no certifier-mode seat.
const writingSeat = record => ['author', 'fixer'].includes(record.launchRole)
  || record.certifier === false && !['certifier', 'pre-review'].includes(record.launchRole);
function seatFamilies(runtimeDir, names, git, evidence = [], unread = []) {
  const found = [];
  let files = [];
  try { files = fs.readdirSync(runtimeDir).filter(n => /\.(?:running|terminal)\.json$/.test(n)).sort(); } catch { return found; }
  const mention = names.map(n => `"${n}"`);
  for (const file of files) {
    const text = read(path.join(runtimeDir, file));
    if (text === null || !mention.some(m => text.toLowerCase().includes(m))) continue;
    let record;
    try { record = JSON.parse(text); } catch { continue; }
    if (!record || typeof record !== 'object' || !writingSeat(record)) continue;
    const stream = typeof record.stream === 'string' && names.includes(record.stream.toLowerCase());
    // An evidence round of the package whose commits changed only journals is no author of it (round-kind.cjs evidenceRound).
    const round = stream ? require('./round-kind.cjs').evidenceRound(record, git, journal) : null;
    if (round) { evidence.push(round); continue; }
    const family = stream && recordFamily(record);
    if (family) found.push([family, file]);
    // An author seat of the package whose model and client name no family: its family is unknown.
    else if (stream) unread.push(`seat record ${file}`);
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
// evidence rounds and no author is unknown, never empty: the map carries unknown = 'lineage-evidence-only'. An author seat or a writer
// line whose model names no family the reader can read (openai-compatible/unknown, openai/) makes the lineage unknown too, whatever
// else it found (that author may be of any family): unknown = 'lineage-family-unknown', the sources in unknownIn.
function authorLineage(root, { stream, branch, names: more, runtimeDir, structuredOnly = false, git = gitOf(root) } = {}) {
  const found = new Map();
  const add = (families, source) => { for (const family of families) found.set(family, [...(found.get(family) || []), source]); };
  const stripped = typeof branch === 'string' ? branch.replace(/^ops-/i, '') : null;
  const names = [...new Set([stream, branch, stripped, ...(Array.isArray(more) ? more : [])].filter(n => typeof n === 'string' && n).map(n => n.toLowerCase()))];
  const evidence = [], unread = [];
  if (typeof runtimeDir === 'string' && runtimeDir && names.length) for (const [family, file] of seatFamilies(runtimeDir, names, git, evidence, unread)) add([family], `seat record ${file}`);
  const evidenceJournals = new Set(evidence.flatMap(round => require('./round-kind.cjs').roundJournals(round, git)));
  for (const name of structuredOnly ? [] : names) {
    let rel = null;
    try { rel = reportPath(name); } catch { rel = null; }
    const report = rel ? read(path.join(root, rel)) : null;
    if (report === null) continue;
    for (const text of ownText(report)) {
      const line = AUTHOR_LINE.exec(text);
      if (line && unreadId(line[1])) unread.push(rel);
      else if (line) add(familiesOf(line[1]), rel);
    }
  }
  const dir = path.join(root, '.ai', 'worklog');
  let journals = [];
  try { journals = fs.readdirSync(dir).filter(n => n.endsWith('.md') && n !== 'README.md').sort(); } catch { journals = []; }
  for (const name of journals) {
    if (evidenceJournals.has(`.ai/worklog/${name}`)) continue;
    const text = read(path.join(dir, name));
    if (text === null) continue;
    for (const entry of ownText(text).join('\n').split(/^(?=## )/m)) {
      const title = (/^## (.*)$/m.exec(entry) || [])[1];
      const agent = (/^Agent:[ \t]*(.*)$/m.exec(entry) || [])[1];
      const writer = title && agent && namesPackage(title, names) ? writerOf(agent) : null;
      if (writer !== null && unreadId(writer)) unread.push(`.ai/worklog/${name}`);
      else if (writer !== null) add(familiesOf(writer), `.ai/worklog/${name}`);
    }
  }
  if (unread.length) Object.assign(found, { unknown: 'lineage-family-unknown', unknownIn: unread });
  else if (evidence.length && !found.size) found.unknown = 'lineage-evidence-only';
  return found;
}
module.exports = { familyOf, familiesOf, authorLineage };
