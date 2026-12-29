'use strict';

// Node validator engine, governance module.
// Implements CM-30..CM-33 and CM-44 one to one with these contracts:
//   CM-30 decision block structure, CM-31 supersedes references,
//   CM-32 decision registry (WARN-first, role source), CM-33 task status,
//   CM-44 decision immutability vs HEAD.
// The module emits diagnostics through the caller's report() callback and never
// prints, never mutates the working tree and keeps no global state
// of its own. The entry owns check order and rendering.
//
// Porting notes, kept next to the code they concern:
// - .NET \d matches Unicode digits, the JS port matches ASCII digits only; the
//   decision corpus is ASCII, so the two agree on every conforming tree.
// - .NET TryParseExact('yyyy-MM-dd') requires a real calendar date; the port
//   validates the shape and round-trips the day count of the month.
// - PowerShell -eq/-match/-contains are case-insensitive, -ceq/-cnotmatch are
//   case-sensitive; each comparison below reproduces the operator it mirrors.
// - The registry coverage WARNs are ordered by code-unit sort of the decision
//   id. Porting note: the original .ps1 sorted them with Sort-Object (culture
//   sort); both agree on this corpus.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { readProtocolText } = require('../lib/protocol-text.cjs');
const crypto = require('node:crypto');
const { gitRead } = require('./git-hooks.cjs');
const pathSafe = require('../lib/path-safe.cjs');

function isFile(full) {
  try { return fs.statSync(full).isFile(); } catch { return false; }
}

function caseInsensitiveEquals(a, b) {
  return a === b || (typeof a === 'string' && typeof b === 'string' &&
    a.toLowerCase() === b.toLowerCase());
}

function escapeRegExp(value) {
  return value.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&');
}

// Invoke-External equivalent: UTF-8 captured streams, working directory root,
// code -1 when the process cannot start at all.
function runExternal(executable, args, root) {
  const result = spawnSync(executable, args, {
    cwd: root, windowsHide: true, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024, env: require('../repo-paths.cjs').closedGitEnv(),
  });
  if (result.error) return { code: -1, output: '', error: String(result.error.message) };
  return {
    code: result.status,
    output: result.stdout ? result.stdout.toString('utf8') : '',
    error: result.stderr ? result.stderr.toString('utf8') : '',
  };
}

// [datetime]::TryParseExact 'yyyy-MM-dd' (InvariantCulture): exact shape plus a
// real calendar date (year >= 1).
function isValidStrictDate(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth;
}

const PLACEHOLDER_APPROVER = /^(?:[_<{\[]|[-?]+$|(?:TBD|TODO|pending|unknown|none|n\/a|a human name|human name|your name)(?:\b|$))/i;

// Decision block pattern, byte-for-byte the .ps1 one modulo \z, which JS spells
// (?![\s\S]). The heading terminator is #{1,3} plus a space (preserved from the PowerShell validator).
const DECISION_BLOCK_PATTERN =
  /^### (?<id>(?:PROTO-)?DEC-(?<number>\d+))[^\r\n]*(?:\n|(?![\s\S]))(?<body>[\s\S]*?)(?=^#{1,3}[ \t]+|(?![\s\S]))/gms;

// CM-30/CM-31: block structure and supersedes references. Returns the parsed
// blocks and the seen-id set for the registry check, or null when the file is
// missing or unreadable (the .ps1 leaves $seen/$blocks $null then).
function checkDecisionBlocks(root, report) {
  const decisionPath = path.join(root, '.ai', 'DECISIONS.md');
  if (!isFile(decisionPath)) return null;
  const decisionText = readProtocolText(decisionPath, report);
  if (decisionText === null) return null;
  const seen = new Set();
  const blocks = [];
  const supersedeRefs = [];
  for (const block of decisionText.matchAll(DECISION_BLOCK_PATTERN)) {
    const id = block.groups.id;
    const body = block.groups.body;
    if (block.groups.number.length !== 4) {
      report('CM-30', 'FAIL', `${id} must use four digits`);
    }
    if (seen.has(id)) report('CM-30', 'FAIL', `duplicate decision: ${id}`);
    seen.add(id);
    // A Supersedes pointing at nothing makes the log unreadable (DEC-0013).
    for (const reference of body.matchAll(/^Supersedes:[ \t]*(.*)$/gm)) {
      for (const target of reference[1].matchAll(/(?:PROTO-)?DEC-\d{4}/g)) {
        supersedeRefs.push({ from: id, to: target[0] });
      }
    }
    const fields = {};
    for (const field of ['Status', 'Date', 'Approved by']) {
      const pattern = new RegExp('^' + escapeRegExp(field) + ':[ \\t]*(.*)$', 'gm');
      const values = [...body.matchAll(pattern)];
      if (values.length > 1) report('CM-30', 'FAIL', `${id} has duplicate ${field} fields`);
      fields[field] = values.length > 0 ? values[0][1].trim() : '';
    }
    const status = fields['Status'];
    if (!/^(Accepted|Superseded by (?:PROTO-)?DEC-\d{4})$/.test(status) &&
        !(caseInsensitiveEquals(id, 'DEC-0014') && caseInsensitiveEquals(status, 'Proposed'))) {
      report('CM-30', 'FAIL',
        `${id} has missing or invalid Status (Proposed is forbidden; drafts belong in PLAN.md)`);
    }
    if (!isValidStrictDate(fields['Date'])) {
      report('CM-30', 'FAIL', `${id} requires a valid Date: YYYY-MM-DD`);
    }
    if (caseInsensitiveEquals(status, 'Accepted') || /^Superseded by /i.test(status)) {
      const approver = fields['Approved by'];
      if (approver.trim().length === 0 || PLACEHOLDER_APPROVER.test(approver)) {
        report('CM-30', 'FAIL', `${id} requires a non-placeholder Approved by field`);
      }
    }
    blocks.push({ id, body });
  }
  if (blocks.length === 0) {
    report('CM-30', 'WARN', 'no numbered decisions recorded yet');
  } else {
    report('CM-30', 'PASS',
      `inspected ${blocks.length} decision blocks; approval text is not proof of human authorization`);
  }
  for (const reference of supersedeRefs) {
    if (!seen.has(reference.to)) {
      report('CM-31', 'FAIL', `${reference.from} supersedes ${reference.to}, which does not exist`);
    } else if (caseInsensitiveEquals(reference.to, reference.from)) {
      report('CM-31', 'FAIL', `${reference.from} supersedes itself`);
    }
  }
  return { seen, blocks };
}

// PowerShell -match is case-insensitive, so the .ps1 registry row and line
// patterns capture case-mutated ids (e.g. `| dec-0001 |`); the `i` flag keeps
// the port byte-compatible. Id set membership stays ordinal (Set), matching
// the .ps1 StringComparer::Ordinal sets, so a case-mutated id is still
// reported as both missing and unknown.
const REGISTRY_ROW_PATTERN =
  /^\s*\|\s*((?:PROTO-)?DEC-\d{4})\s*\|\s*([^|]+)\|\s*([^|]+)\|\s*([^|]*)\|\s*([^|]*)\|\s*([^|]*)\|/i;
const REGISTRY_LINE_PATTERN = /^\s*\|\s*(?:PROTO-)?DEC-\d{4}\s*\|/i;
const HEAD_DECISION_ID_PATTERN = /^###\s+((?:PROTO-)?DEC-\d{4})/gm;
const VALID_TRIGGERS = ['invariant-broken', 'metric-drop', 'new-external-data',
  'security-finding', 'owner-directive', 'higher-source-contradiction', 'none'];

// CM-32: decision registry, WARN-first, role source only. decisions is the
// result of checkDecisionBlocks (null when that check did not run); an empty
// decisions corpus suppresses the coverage WARNs exactly like the .ps1
// `if ($seen)` on an empty dictionary.
function checkDecisionRegistry(root, role, gitUsable, decisions, report) {
  if (!caseInsensitiveEquals(role, 'source')) return;
  const registryRel = 'docs/decisions/REGISTRY.md';
  const registryPath = path.join(root, registryRel);
  if (!isFile(registryPath)) {
    report('CM-32', 'WARN',
      'docs/decisions/REGISTRY.md is missing; decision registry should track accepted/frozen status');
    return;
  }
  const registryText = readProtocolText(registryPath, report);
  if (registryText === null) return;
  const rows = [];
  for (const line of registryText.split(/\r?\n/)) {
    const row = REGISTRY_ROW_PATTERN.exec(line);
    if (row) rows.push({ id: row[1].trim() });
  }
  const regIds = [];
  for (const row of rows) {
    if (!regIds.includes(row.id)) regIds.push(row.id);
  }
  const regIdSet = new Set(regIds);

  if (decisions !== null && decisions.seen.size > 0) {
    for (const decId of [...decisions.seen.keys()].sort()) {
      if (!regIdSet.has(decId)) {
        report('CM-32', 'WARN', `decision registry missing entry for decision ${decId}`);
      }
    }
    for (const rid of [...regIds].sort()) {
      if (!decisions.seen.has(rid)) {
        report('CM-32', 'WARN',
          `decision registry contains unknown decision ${rid} not present in .ai/DECISIONS.md`);
      }
    }
  }

  if (gitUsable) {
    const headReg = runExternal('git', ['-C', root, 'show', 'HEAD:' + registryRel], root);
    if (headReg.code === 0 && headReg.output.trim().length > 0) {
      const headLines = headReg.output.split(/\r?\n/)
        .filter(line => REGISTRY_LINE_PATTERN.test(line)).map(line => line.trim());
      const currLines = registryText.split(/\r?\n/)
        .filter(line => REGISTRY_LINE_PATTERN.test(line)).map(line => line.trim());
      let immutableOk = true;
      for (let index = 0; index < headLines.length; index++) {
        if (index >= currLines.length || currLines[index] !== headLines[index]) {
          immutableOk = false;
          break;
        }
      }
      if (!immutableOk) {
        report('CM-32', 'WARN',
          'docs/decisions/REGISTRY.md modified or removed existing rows from HEAD; registry is append-only');
      }
    }
    const headDec = runExternal('git', ['-C', root, 'show', 'HEAD:.ai/DECISIONS.md'], root);
    if (headDec.code === 0 && headDec.output.trim().length > 0) {
      // PowerShell hashtables are case-insensitive; the port compares lowered ids.
      const headDecSet = new Set([...headDec.output.matchAll(HEAD_DECISION_ID_PATTERN)]
        .map(match => match[1].toLowerCase()));
      if (decisions !== null && decisions.blocks.length > 0) {
        for (const block of decisions.blocks) {
          if (!headDecSet.has(block.id.toLowerCase())) {
            const trigger = /^Reopen-trigger:[ \t]*(.*)$/m.exec(block.body);
            if (trigger === null || trigger[1].trim().length === 0) {
              report('CM-32', 'WARN', `new decision block ${block.id} missing Reopen-trigger field`);
            } else {
              const value = trigger[1].trim().toLowerCase();
              if (!VALID_TRIGGERS.includes(value)) {
                report('CM-32', 'WARN', `new decision block ${block.id} has unknown Reopen-trigger: ${value}`);
              }
            }
          }
        }
      }
    }
  }
  report('CM-32', 'PASS', `inspected decision registry with ${rows.length} entries`);
}

// CM-33: task status. Returns the status and the whole task text for the
// completion-gate check, or null when the file is missing/unreadable or the
// Status line count is wrong (taskStatus stays unset in the .ps1 then).
function checkTaskStatus(root, report) {
  const taskPath = path.join(root, '.ai', 'TASK.md');
  if (!isFile(taskPath)) return null;
  const taskText = readProtocolText(taskPath, report);
  if (taskText === null) return null;
  const statuses = [...taskText.matchAll(/^Status:[ \t]*(.*)$/gm)];
  if (statuses.length !== 1) {
    report('CM-33', 'FAIL', '.ai/TASK.md requires exactly one Status line');
    return null;
  }
  const taskStatus = statuses[0][1].trim();
  if (/^No active task(?:[ .;:-]|$)/i.test(taskStatus)) {
    report('CM-33', 'WARN', 'no active task; owner supplies the next objective');
  } else if (/^(In progress|Active|Completed|Blocked|Planned|Pending|Ready)(?:[ .;:-]|$)/i.test(taskStatus)) {
    report('CM-33', 'PASS', `task status: ${taskStatus}`);
  } else {
    report('CM-33', 'FAIL',
      '.ai/TASK.md has an invalid Status; use In progress, Completed, Blocked, Planned or No active task');
  }
  return { status: taskStatus, text: taskText };
}

// CM-44: a written decision block is never edited again (DEC-0021). The
// committed .ai/DECISIONS.md from HEAD is compared block by block under the
// same tail normalisation the .ps1 applies (CRLF to LF, trailing separator
// and blank lines stripped), including the .ps1's raw-tail special case for
// the last committed block. PowerShell hashtables are case-insensitive, so
// block keys are lowered; ids print in their original case. The changed and
// deleted FAIL lines follow .NET hashtable enumeration order in the .ps1 and
// Map insertion order here; that order is not a contract (CM-49). The file is
// read again here without a second diagnostic: the .ps1 reuses its earlier
// $decisionText, and an unreadable file already failed once at the CM-30
// read; a null read parses as no blocks, exactly like the .ps1's $null.
const IMMUTABILITY_BLOCK_PATTERN =
  /^### (?<id>(?:PROTO-)?DEC-(?<number>\d{4}))(?<headingSuffix>[^\r\n]*)(?:\n|(?![\s\S]))(?<body>[\s\S]*?)(?=^#{1,3}[ \t]+|(?![\s\S]))/gm;

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function readRawText(full) {
  try {
    return strictUtf8Decoder.decode(fs.readFileSync(full));
  } catch {
    return null;
  }
}

function stripImmutabilityTail(raw) {
  return raw.replace(/(?:\r?\n)+---\s*$/, '').replace(/(?:\r?\n)+$/, '');
}

function parseImmutabilityBlocks(text) {
  const normalized = text.split('\r\n').join('\n');
  const blocks = new Map();
  const rawBodies = new Map();
  let lastId = null;
  let lastKey = null;
  for (const match of normalized.matchAll(IMMUTABILITY_BLOCK_PATTERN)) {
    const id = match.groups.id;
    const key = id.toLowerCase();
    lastId = id;
    lastKey = key;
    rawBodies.set(key, match.groups.body);
    blocks.set(key, {
      id,
      value: match.groups.headingSuffix + '\n' + stripImmutabilityTail(match.groups.body),
    });
  }
  return { blocks, rawBodies, lastId, lastKey };
}

function checkDecisionImmutability(root, gitUsable, report) {
  const decisionPath = path.join(root, '.ai', 'DECISIONS.md');
  if (!gitUsable || !isFile(decisionPath)) return;
  const committed = runExternal('git', ['-C', root, 'show', 'HEAD:.ai/DECISIONS.md'], root);
  if (committed.code !== 0) {
    report('CM-44', 'WARN',
      'no committed .ai/DECISIONS.md to compare against; immutability guarantee is OFF until .ai/ is committed to Git (run: git add .ai && git commit)');
    return;
  }
  const before = parseImmutabilityBlocks(committed.output);
  const currentText = readRawText(decisionPath);
  const current = parseImmutabilityBlocks(currentText === null ? '' : currentText);
  const changed = [];
  const deleted = [];
  for (const [key, entry] of before.blocks) {
    const currentEntry = current.blocks.get(key);
    if (currentEntry === undefined) {
      deleted.push(entry.id);
    } else if (currentEntry.value !== entry.value) {
      changed.push(entry.id);
    }
  }
  if (changed.length === 0 && deleted.length === 0 && before.lastId !== null &&
      current.blocks.size === before.blocks.size) {
    const currentRaw = current.rawBodies.get(before.lastKey);
    const beforeRaw = before.rawBodies.get(before.lastKey);
    if (currentRaw !== beforeRaw) {
      if (currentRaw !== undefined && /(?:\r?\n)+---\s*$/.test(currentRaw)) {
        if (stripImmutabilityTail(currentRaw) !== stripImmutabilityTail(beforeRaw)) {
          changed.push(before.lastId);
        }
      } else {
        changed.push(before.lastId);
      }
    }
  }
  if (changed.length === 0 && deleted.length === 0) {
    report('CM-44', 'PASS', `${before.blocks.size} committed decision blocks are unchanged`);
  } else {
    for (const id of changed) {
      report('CM-44', 'FAIL', `${id} was edited after it was written; a decision block is never rewritten`);
    }
    for (const id of deleted) {
      report('CM-44', 'FAIL', `${id} was deleted; a decision block is never removed`);
    }
  }
}

module.exports = {
  checkDecisionBlocks,
  checkDecisionRegistry,
  checkTaskStatus,
  checkDecisionImmutability,
  checkSharedDocuments,
  checkDecisionIntegrity,
  decisionHashes,
  integrityBaseline,
  readDecisionLog,
  plainOffence,
  mentionOffence,
  isValidStrictDate,
};

const INTEGRITY_MARKER = /^<!-- decision-integrity: v1 baseline=([a-f0-9]{40,64}) -->$/gm;
const REGISTRY_REL = path.join('docs', 'decisions', 'REGISTRY.md');
// The provenance baseline is a decision number with the pinned hashes of every
// block up to it: membership in that list, never an unused decision number,
// determines which protocol blocks predate structured provenance.
const LEGACY = require('./decision-legacy.cjs');

// The listed blocks bind only the decision log that holds the baseline block;
// another log keeps the snapshot of its own integrity baseline.
function legacyMigration(hashes, legacy) {
  if (!hashes.has(legacy.baseline.toLowerCase())) return null;
  return new Map(Object.entries(legacy.blocks).map(([key, sha256]) => [key, { id: key.toUpperCase(), sha256 }]));
}

function guardedText(root, relative) {
  const got = pathSafe.readFileGuarded(root, path.join(root, relative), { refuseHardlinks: true });
  return got.ok ? new TextDecoder('utf-8', { fatal: true }).decode(got.bytes) : null;
}

// One immutable baseline makes grandfathering stable after a new commit. The
// registry opts in by appending a marker; old six-column rows are never edited.
function integrityBaseline(root) {
  let registry;
  try { registry = guardedText(root, REGISTRY_REL); } catch { return { active: false, ref: 'HEAD' }; }
  const markers = [...(registry || '').matchAll(INTEGRITY_MARKER)];
  if (!markers.length) return { active: false, ref: 'HEAD', registry };
  if (markers.length !== 1) return { active: true, invalid: true, registry };
  return { active: true, ref: markers[0][1], registry };
}

// Canonical bytes: full heading plus the existing immutability-normalized body,
// LF endings and one final LF. Internal separators and all content remain bound.
function decisionHashes(body) {
  const parsed = parseImmutabilityBlocks(body);
  return new Map([...parsed.blocks].map(([key, entry]) => [key, {
    id: entry.id,
    sha256: crypto.createHash('sha256').update(`### ${entry.id}${entry.value}\n`, 'utf8').digest('hex'),
  }]));
}

// CM-81: a diff is an observable fact; a transient lock is not a lock history.
function checkSharedDocuments(root, gitUsable, report) {
  if (!gitUsable) return;
  for (const relative of ['.ai/TASK.md', '.ai/PLAN.md', '.ai/DECISIONS.md']) {
    const got = gitRead(root, ['diff', '--no-ext-diff', '--quiet', 'HEAD', '--', relative]);
    if (got.code === 1) report('CM-81', 'WARN',
      `SHARED-DOCUMENT-DIFF: ${relative} differs from HEAD; lock history is unavailable, verify cooperative lock use`, relative);
    else if (got.code !== 0) report('CM-81', 'WARN', `SHARED-DOCUMENT-UNAVAILABLE: cannot compare ${relative}`, relative);
  }
}

// A decision block after the baseline may instead carry the provenance record
// "source; date; channel; who transcribed"; data and commit approvals never can.
const PROVENANCE_RECORD = '[^;\\s][^;\\n]*?;[ \\t]*\\d{4}-\\d{2}-\\d{2};[ \\t]*[^;\\s][^;\\n]*?;[ \\t]*[^;\\s][^;\\n]*?';
const PROVENANCE_LINE = new RegExp(`^Provenance:[ \\t]*(decision:((?:PROTO-)?DEC-\\d{4})|session:([a-z][a-z0-9]*-[a-z0-9-]+)|(${PROVENANCE_RECORD}))[ \\t]*$`, 'gm');

// The date field of a record is a real calendar day (2026-02-30 and 2026-99-99 are not).
function calendarDate(record) {
  const m = /;[ \t]*(\d{4})-(\d{2})-(\d{2});/.exec(record);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])], day = new Date(Date.UTC(y, mo - 1, d));
  return day.getUTCFullYear() === y && day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
}

function provenanceValid(root, text, ownId, priorIds) {
  const notes = [...unfencedText(text).matchAll(PROVENANCE_LINE)];
  if (notes.length !== 1) return false;
  const [, , decision, session, record] = notes[0];
  if (record) return ownId !== null && calendarDate(record);
  if (decision) return decision !== ownId && priorIds.has(decision);
  let journal;
  try { journal = guardedText(root, path.join('.ai', 'worklog', `${session}.md`)); } catch { return false; }
  // The reference proves an operator-session artifact exists, not human intent.
  return Boolean(journal && /^Agent:[^\n]*(?:\boperator\b|оператор)/im.test(journal) &&
    journal.includes(` by ${session}\n`) && /^## \d{4}-\d{2}-\d{2} /m.test(journal));
}

function unfencedText(text) {
  return require('../lib/entry-text.cjs').fenceMask(text);
}

// The decision log as the amendment mechanism reads it: it trusts only plain text, and a block that an amendment or a confirmation cites has no structure
// but the one this grammar names. Every line is matched, as written, against expressions anchored at both ends; a line outside them is not interpreted,
// not normalised and not guessed, and the block cannot authorise an amendment. No character that a renderer could turn into something else is in the plain
// set, so the reader needs no knowledge of rendering. The plain set is the smallest that holds the real log: the Latin and the Russian alphabet, the digits,
// the space U+0020 and , . ( ) - : ' / ; " << >> ? + % en dash, em dash, section sign, ! (an image needs a square bracket) and = (an underline needs a line
// of its own); no other letter (a filler letter shows nothing), no combining mark, no other space or digit.
const LETTERS = 'A-Za-z\\u0401\\u0410-\\u044f\\u0451';
const NONSPACE = `${LETTERS}0-9,.()\\-'/;"\\u00ab\\u00bb?+%\\u2013\\u2014\\u00a7!=`;
const PLAIN_CHARS = `${NONSPACE} `;
const PLAIN = new RegExp(`^[${PLAIN_CHARS}:]*$`);
const PLAIN_CHAR = new RegExp(`[${PLAIN_CHARS}:]`);
const LETTER = new RegExp(`[${LETTERS}]`);
const ID = '(?:PROTO-)?DEC-\\d{4}';
const DECISION_REF = new RegExp(ID, 'g');
// The heading of a block: three hashes, one space, the id, the end of the line. A heading of level one to three ends a block.
const BLOCK_HEADING = new RegExp(`^### (${ID})$`);
const BLOCK_END = /^#{1,3}[ \t]/;
// A section label is a line of its own; the header region of a block runs from its heading to the first one.
const SECTION = /^[A-Z][A-Za-z ]*:$/;
const LABELS = 'Status|Date|Approved by|Supersedes|Refines|Reopen-trigger|Provenance|Title|Scope|Note';
// The one shape of a line of text: it starts with a letter or a digit, holds plain characters and ends with one that is not a space, and it is not a line a
// page takes for an item of an ordered list (digits, then a full stop or a closing parenthesis, then a space or the end of the line).
const NOT_LIST = '(?![0-9]+[.)](?: |$))';
const TEXT = `${NOT_LIST}[${LETTERS}0-9](?:[${PLAIN_CHARS}:]*[${NONSPACE}:])?`;
// A header line is a field line (an exact label of the closed list, the colon, one space and a value that starts and ends with a character that is not a
// space), a continuation of the field above it (a line of text that holds no colon, joined to the value with one space) or empty.
const FIELD_LINE = new RegExp(`^(${LABELS}): ([${NONSPACE}:](?:[${PLAIN_CHARS}:]*[${NONSPACE}:])?)$`);
const CONTINUATION = new RegExp(`^${NOT_LIST}[${LETTERS}0-9](?:[${PLAIN_CHARS}]*[${NONSPACE}])?$`);
// Every non-blank line of the Decision section is exactly one item: its number (1 to 999, no leading zero), a full stop, one space and a line of text. The
// items are numbered 1, 2, 3 in order. Every non-blank line of another section is a line of text. Nothing else: no continuation, no indented line, no
// other list, no subsection.
const ITEM = new RegExp(`^([1-9][0-9]{0,2})\\. (${TEXT})$`);
const LINE = new RegExp(`^${TEXT}$`);
// A line that opens a block running to a closing mark (a fence, or an HTML block of the kinds that end only at their own mark) can make a page show every
// line after it as code or markup; none may stand above a cited block.
const OPENER = /```|~~~|<!--|<\?|<![A-Za-z[]|<(?:script|pre|style|textarea)(?:[\s>]|$)/i;
// What follows the cited block (round lmm2). A page reads the cited block from its own heading to the next one, every line of it is plain and in the closed
// shape, and nothing above it opens markup, so no text after it can change how the block reads; text after it can change only which block a page shows
// under the number and whether the block stands. A line a page shows as a heading (up to three spaces, one to six hashes, then a space, a tab or the end)
// stands after the block only as the exact heading of a block with another number; a line of equals signs or hyphens under a line of text makes that line
// a heading too. A line after the block, or in a block before it with a higher number, holds no construct that a page shows as a character that is not
// written or that hides one that is (a character reference, a backslash, an HTML tag, comment or declaration, a format character such as a direction
// override): there a page may show the id and a withdrawal that no rule reading the text sees. Every other character after the block is allowed (an
// underscore or a vertical bar in a later block changes nothing of the cited one), and a mention there is still read by the mention rule below.
const ATX_HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const UNDERLINE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const HIDES = /&(?:#[0-9]+|#[xX][0-9A-Fa-f]+|[A-Za-z][A-Za-z0-9]*);|\\|<[A-Za-z/!?]|\p{Cf}/u;
// A mention: the text from one label to the next (a field with its continuations in the header, a section in the body, a heading with what follows it).
// It names an id written in any case, spaces left out, and also with every character outside the plain set left out (an underscore, a backtick or a
// zero-width space inside the id does not hide it), and an id a page shows through other characters (looksLike); it withdraws every id it names when it holds
// the stem supersed, spaces and line breaks left out.
const UNIT_START = new RegExp(`^(?:#{1,3}[ \\t]|(?:${LABELS}):|[A-Z][A-Za-z ]*:$)`);
const MENTION_REF = /(?:PROTO-)?DEC-\d{4}(?!\d)/gi;
const WITHDRAWS = 'supersed';
// What a page shows for the characters of an id written another way: a tag or a comment shows nothing, a character reference its character
// (a named one a dash or nothing of an id), a compatibility form such as a fullwidth one its plain character, a digit of any script its value, any dash or
// minus a hyphen. The ids found so are added to the ids of the text as written; no other rule reads this text.
const digitOf = d => { let v = 0; while (/\p{Nd}/u.test(String.fromCodePoint(d.codePointAt(0) - v - 1))) v++; return String(v % 10); };
const referenced = (whole, ref, name) => {
  if (name) return /^(?:hyphen|dash|ndash|mdash|horbar|minus)$/.test(name) ? '-' : '';
  const code = /^x/i.test(ref) ? parseInt(ref.slice(1), 16) : Number(ref);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
};
const looksLike = text => text.replace(/<!--[^]*?-->|<[A-Za-z/!?][^<>]*>/g, '')
  .replace(/&(?:#([0-9]+|[xX][0-9A-Fa-f]+)|([A-Za-z][A-Za-z0-9]*));/g, referenced)
  .normalize('NFKC').replace(/(?![0-9])\p{Nd}/gu, digitOf).replace(/[\p{Pd}\u2212]/gu, '-');

const codeOf = ch => `U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
// The first character of a line outside the plain set (the first character when every one is plain).
const offending = line => codeOf([...line].find(c => !PLAIN_CHAR.test(c)) || [...line][0] || ' ');
// Why a line is outside its shape, as the instruction that fixes it: a character outside the plain set first, then a space at either end, then the shape.
function whyNot(line, shape) {
  const chars = [...line];
  const at = chars.findIndex(c => !PLAIN_CHAR.test(c));
  if (at >= 0) return `holds ${codeOf(chars[at])} at column ${at + 1}, outside the plain set: write it with plain characters`;
  if (line.startsWith(' ')) return 'starts with a space: a cited block has no indented line';
  if (line.endsWith(' ')) return 'ends with a space: remove it';
  return shape;
}
const HEADER_SHAPE = 'is not a field line "Label: value" of the closed list, a continuation of one (a line of text without a colon) or blank';
const ITEM_SHAPE = 'is not a one-line item "N. text" (N from 1 to 999 without a leading zero, one space, text that starts with a letter or a digit): the Decision section holds items and blank lines only';
const LINE_SHAPE = 'is not a line of text (it starts with a letter or a digit and is not an item line of a list): a cited block holds no list outside its Decision section';
// The label a header line starts with, for a refusal that names the field.
const labelOf = line => (new RegExp(`^(${LABELS}):`).exec(line) || [, 'header'])[1];

// readDecisionLog(text) -> { lines, blocks, units }: the raw lines; per block { id, line, end, status, date, approvedBy, approved, supersedes, refines,
// items, ambiguous, offences }, where the fields are the values of the field lines of the header region, items maps the number of an item of the Decision
// section to its one line of text, ambiguous names why no reading may be picked and offences lists every line of the block outside its shape as
// { line, field, char, why }; and the mentions as units { block, line, ids, supersedes, offence }: block is the block that holds the unit (null outside a
// block), ids every id it names, supersedes the ids it withdraws and offence its first line outside the plain set ({ line, char }, null when none). The
// reader is pure: it never decides and never reports.
function readDecisionLog(text) {
  const raw = String(text).split('\r\n').join('\n').split('\n');
  const blocks = new Map();
  const regions = [];
  for (let at = 0; at < raw.length; at++) {
    if (at > 0 && !BLOCK_END.test(raw[at])) continue;
    let end = at + 1;
    while (end < raw.length && !BLOCK_END.test(raw[end])) end++;
    const heading = BLOCK_HEADING.exec(raw[at]);
    regions.push({ id: heading ? heading[1] : null, at, end });
    if (heading) {
      const block = readBlock(heading[1], raw, at, end);
      if (blocks.has(block.id)) blocks.get(block.id).ambiguous.push('two headings');
      else blocks.set(block.id, block);
    }
    at = end - 1;
  }
  const units = regions.flatMap(r => readUnits(r.id, raw, r.at, r.end));
  for (const u of units) if (u.block) blocks.get(u.block).supersedes.push(...u.supersedes.filter(x => !blocks.get(u.block).supersedes.includes(x)));
  return { lines: raw, blocks, units };
}

function readBlock(id, raw, at, end) {
  const values = {};
  const ambiguous = [];
  const offences = [];
  const bad = (n, field, shape) => offences.push({ line: n + 1, field, char: offending(raw[n]), why: whyNot(raw[n], shape) });
  let n = at + 1;
  let field = null;
  for (; n < end && !SECTION.test(raw[n]); n++) {
    const line = raw[n];
    const head = FIELD_LINE.exec(line);
    if (head) { field = head[1]; (values[field] = values[field] || []).push(head[2]); continue; }
    if (field && CONTINUATION.test(line)) { values[field].push(`${values[field].pop()} ${line}`); continue; }
    field = null;
    if (line !== '') bad(n, labelOf(line), HEADER_SHAPE);
  }
  for (const name of ['Status', 'Date', 'Approved by']) if ((values[name] || []).length > 1) ambiguous.push(`two ${name} lines`);
  const fields = Object.fromEntries(Object.entries(values).map(([name, list]) => [name, list[0]]));
  const items = new Map();
  let section = null;
  let decisions = 0;
  let next = 1;
  let afterItem = false;
  for (; n < end; n++) {
    const line = raw[n];
    if (SECTION.test(line)) {
      // a page continues the item above with a label that follows it directly (and with the text after the label)
      if (afterItem) bad(n, `item ${next - 1}`, 'is a section label right after an item, and a page continues the item with it: leave a blank line before the label');
      section = line.slice(0, -1);
      if (section === 'Decision' && ++decisions === 2) ambiguous.push('two Decision sections');
      next = 1;
      afterItem = false;
      continue;
    }
    afterItem = false;
    if (line === '') continue;
    if (section !== 'Decision') { if (!LINE.test(line)) bad(n, section, LINE_SHAPE); continue; }
    const item = ITEM.exec(line);
    if (!item) { bad(n, 'Decision', ITEM_SHAPE); continue; }
    const number = Number(item[1]);
    if (number !== next) { bad(n, `item ${number}`, `is item ${number} after item ${next - 1}: the items are numbered 1, 2, 3 in order, each once`); continue; }
    next = number + 1;
    afterItem = true;
    if (decisions === 1) items.set(number, item[2]);
  }
  const approvedBy = fields['Approved by'] || '';
  return {
    id, line: at + 1, end, status: fields['Status'] || '', date: fields['Date'] || '', approvedBy,
    approved: LETTER.test(approvedBy) && !PLACEHOLDER_APPROVER.test(approvedBy),
    supersedes: [], refines: fields['Refines'] ? fields['Refines'].match(DECISION_REF) || [] : [],
    items, ambiguous, offences,
  };
}

// The units of one region of the log (a block, or the text before the first block or under a heading that is not a block heading): a unit starts at the
// first line of the region and at every line that starts with a heading mark, a field label of the closed list or is a section label.
function readUnits(block, raw, at, end) {
  const units = [];
  for (let n = at; n < end; n++) {
    if (n === at || UNIT_START.test(raw[n])) units.push({ block, line: n + 1, lines: [] });
    units[units.length - 1].lines.push(raw[n]);
  }
  return units.map(({ block: b, line, lines }) => {
    const folded = lines.map(l => l.split(' ').join(''));
    const shown = lines.map(l => [...l].filter(c => c !== ' ' && PLAIN_CHAR.test(c)).join(''));
    const alike = [...looksLike(lines.join('\n'))].filter(c => c !== ' ' && PLAIN_CHAR.test(c)).join('');
    const ids = [...new Set([folded.join('\n'), folded.join(''), shown.join(''), alike].flatMap(t => [...t.matchAll(MENTION_REF)]).map(m => m[0].toUpperCase()))];
    const k = lines.findIndex(l => !PLAIN.test(l) && !BLOCK_HEADING.test(l));
    return { block: b, line, ids, supersedes: folded.join('').toLowerCase().includes(WITHDRAWS) ? ids : [], offence: k < 0 ? null : { line: line + k, char: offending(lines[k]) } };
  });
}

// The first line that keeps block `id` from authorising (null when none), as { block, line, field, char, why }: a line above it that opens a block running
// to a closing mark, a line above its heading that is not blank, a line of the block outside its shape, and, after the block, a heading that is not the
// exact heading of a block with another number, an underline that makes a heading, or a construct that shows or hides a character (in a block before it
// with a higher number too): such a line may show another block under the number or a withdrawal that the mechanism does not see.
function plainOffence(log, id) {
  const blk = log.blocks.get(id);
  if (!blk) return null;
  const lines = log.lines;
  const opener = lines.slice(0, blk.line - 1).findIndex(l => OPENER.test(l));
  if (opener >= 0) return { block: null, line: opener + 1, field: 'a line above it', char: codeOf(OPENER.exec(lines[opener])[0]), why: 'opens a fence or an HTML block that runs to its closing mark, and a page may show every line after it as code or markup' };
  if (blk.line > 1 && lines[blk.line - 2] !== '') return { block: null, line: blk.line - 1, field: 'the line above its heading', char: offending(lines[blk.line - 2]), why: 'is not blank: leave a blank line above the heading' };
  if (blk.offences.length) return { block: id, ...blk.offences[0] };
  const number = b => Number(b.id.replace(/\D/g, ''));
  const holder = k => [...log.blocks.values()].find(b => k >= b.line - 1 && k < b.end);
  const hidden = (k, field) => {
    const m = HIDES.exec(lines[k]);
    if (!m) return null;
    const column = [...lines[k].slice(0, m.index)].length + 1;
    return { line: k + 1, field, char: codeOf(m[0]), why: `holds ${codeOf(m[0])} at column ${column}, which starts a character reference, an escape, markup or a format character: a page may show there a withdrawal of ${id} that no rule reading the text sees; write it with plain characters` };
  };
  for (let k = blk.end; k < lines.length; k++) {
    const other = holder(k);
    const at = { block: other ? other.id : null, line: k + 1, field: other ? `a line of ${other.id}, after it` : 'a line after it', char: offending(lines[k]) };
    const heading = BLOCK_HEADING.exec(lines[k]);
    if (heading && Number(heading[1].replace(/\D/g, '')) === number(blk)) return { ...at, why: `is a second heading of the number of ${id}: a page may show either block under it` };
    if (!heading && ATX_HEADING.test(lines[k])) return { ...at, why: 'is a heading that is not the exact heading of a block ("### " and the id alone): a page may show the cited block under another title' };
    if (UNDERLINE.test(lines[k]) && lines[k - 1] !== '' && !ATX_HEADING.test(lines[k - 1])) return { ...at, why: 'is an underline that makes the line above it a heading: leave a blank line above it' };
    const off = hidden(k, at.field);
    if (off) return { block: at.block, ...off };
  }
  for (const other of log.blocks.values()) {
    if (other.line >= blk.line || number(other) <= number(blk)) continue;
    for (let k = other.line; k < other.end; k++) { const off = hidden(k, `a line of ${other.id}, a block with a higher number before it`); if (off) return { block: other.id, ...off }; }
  }
  return null;
}

// The first mention of `id` in a unit of another block (or outside a block) that holds a line outside the plain set (null when none), as
// { block, line, char }: the mechanism does not know what such a unit shows, so it never takes it for a harmless mention.
function mentionOffence(log, id) {
  const unit = log.units.find(u => u.block !== id && u.ids.includes(id) && u.offence);
  return unit ? { block: unit.block, line: unit.offence.line, char: unit.offence.char, from: unit.line } : null;
}

function approvedSections(text) {
  // Fenced examples are inert before dividing into authority-sized sections.
  return unfencedText(text).split(/(?=^#{1,3} )/m).filter(section => /^Approved by:[ \t]*\S/m.test(section));
}

// CM-82 retains committed enrollment history, including after a later commit
// changes both a block and its pin. CM-83 uses immutable migration membership:
// the legacy list where the log holds its baseline block, else the baseline snapshot.
function checkDecisionIntegrity(root, gitUsable, report, legacyList = LEGACY) {
  if (!gitUsable) return;
  const baseline = integrityBaseline(root);
  if (baseline.invalid) {
    report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: ambiguous integrity baseline'); return;
  }
  const registryPath = REGISTRY_REL.split(path.sep).join('/');
  // A commit removing the marker cannot turn enrollment back off. Locate its
  // historical introduction independently of the current registry contents.
  const boundaries = gitRead(root, ['log', '--full-history', '--format=%H', '-G', '^<!-- decision-integrity: v1 baseline=',
    '--', registryPath]);
  if (boundaries.code !== 0) {
    report('CM-82', baseline.active ? 'FAIL' : 'WARN', 'DECISION-HASH-BASELINE: migration history unavailable'); return;
  }
  for (const ref of new Set(boundaries.output.trim().split(/\s+/).filter(Boolean))) {
    const snapshot = gitRead(root, ['show', `${ref}:${registryPath}`]);
    if (snapshot.code !== 0) {
      report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: migration registry unavailable'); return;
    }
    for (const marker of snapshot.output.matchAll(INTEGRITY_MARKER)) {
      if (!baseline.active || marker[1] !== baseline.ref) {
        report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: committed migration boundary changed'); return;
      }
    }
  }
  const old = gitRead(root, ['show', `${baseline.ref}:.ai/DECISIONS.md`]);
  if (old.code !== 0) {
    report('CM-82', baseline.active ? 'FAIL' : 'WARN', 'DECISION-HASH-BASELINE: baseline decisions unavailable'); return;
  }
  if (baseline.active && gitRead(root, ['merge-base', '--is-ancestor', baseline.ref, 'HEAD']).code !== 0) {
    report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: baseline is not an ancestor of HEAD'); return;
  }
  let current;
  try { current = guardedText(root, '.ai/DECISIONS.md'); } catch { current = null; }
  if (current === null) { report('CM-82', 'FAIL', 'DECISION-HASH-UNREADABLE: decisions unavailable'); return; }
  const hashes = decisionHashes(current), previous = decisionHashes(old.output);
  const migrationRef = baseline.ref;
  const listed = legacyMigration(hashes, legacyList);
  const migration = listed ? null : gitRead(root, ['show', `${migrationRef}:.ai/DECISIONS.md`]);
  if (migration && migration.code !== 0) {
    report('CM-82', baseline.active ? 'FAIL' : 'WARN', 'DECISION-HASH-BASELINE: migration decisions unavailable'); return;
  }
  const migrationHashes = listed || decisionHashes(migration.output);
  const baselineRegistry = gitRead(root, ['show', `${baseline.ref}:${REGISTRY_REL.split(path.sep).join('/')}`]);
  const legacyRows = new Set(baselineRegistry.code === 0 ? baselineRegistry.output.split('\n') : []);
  const enrolled = new Map();
  const conflicted = new Set();
  for (const line of (baseline.registry || '').split('\n')) {
    if (!REGISTRY_LINE_PATTERN.test(line)) continue;
    const cells = line.trim().split('|').slice(1, -1).map(cell => cell.trim());
    if (cells.length === 6) continue;
    if (cells.length !== 7 || !/^[a-f0-9]{64}$/.test(cells[6])) {
      report('CM-82', baseline.active && !legacyRows.has(line) ? 'FAIL' : 'WARN', 'DECISION-HASH-ROW: expected six legacy columns or seven columns ending in SHA-256'); continue;
    }
    const key = cells[0].toLowerCase();
    // Every pin stays binding; a later row cannot silently replace a hash.
    if (enrolled.has(key) && enrolled.get(key) !== cells[6]) {
      conflicted.add(key);
      report('CM-82', 'FAIL', `DECISION-HASH-CONFLICT: ${cells[0]} has conflicting pins`);
    }
    enrolled.set(key, cells[6]);
    if (!hashes.has(key) || hashes.get(key).sha256 !== cells[6]) report('CM-82', 'FAIL', `DECISION-HASH-MISMATCH: ${cells[0]} changed after enrollment`);
  }
  if (baseline.active) {
    // Git content addresses are immutable across ordinary descendant commits.
    // Retain every enrollment, including new decisions pinned after migration.
    const history = gitRead(root, ['log', '--full-history', '--format=%H', `${migrationRef}..HEAD`, '--', registryPath]);
    if (history.code !== 0) {
      report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: enrollment history unavailable'); return;
    }
    const refs = new Set([baseline.ref, migrationRef, ...history.output.trim().split(/\s+/).filter(Boolean)]);
    const currentRows = new Set((baseline.registry || '').split('\n'));
    const pinned = new Map();
    for (const ref of refs) {
      const snapshot = gitRead(root, ['show', `${ref}:${REGISTRY_REL.split(path.sep).join('/')}`]);
      if (snapshot.code !== 0) {
        report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: enrollment registry unavailable'); return;
      }
      for (const marker of snapshot.output.matchAll(INTEGRITY_MARKER)) {
        if (marker[1] !== baseline.ref) {
          report('CM-82', 'FAIL', 'DECISION-HASH-BASELINE: committed migration boundary changed'); return;
        }
      }
      for (const line of snapshot.output.split('\n')) {
        if (!REGISTRY_LINE_PATTERN.test(line)) continue;
        const cells = line.trim().split('|').slice(1, -1).map(cell => cell.trim());
        if (cells.length !== 7 || !/^[a-f0-9]{64}$/.test(cells[6])) continue;
        const key = cells[0].toLowerCase();
        if (pinned.has(key) && pinned.get(key) !== cells[6]) conflicted.add(key);
        pinned.set(key, cells[6]);
        if (enrolled.get(key) !== cells[6] || !currentRows.has(line)) report('CM-82', 'FAIL', `DECISION-HASH-REGISTRY: ${cells[0]} committed pin removed or rewritten`);
        if (hashes.get(key)?.sha256 !== cells[6]) report('CM-82', 'FAIL', `DECISION-HASH-MISMATCH: ${cells[0]} changed or deleted after enrollment`);
      }
    }
    // The named migration also binds blocks whose pins were removed together
    // with their text. A new pin cannot bless a rewrite of an existing block.
    for (const [key, entry] of migrationHashes) {
      if (hashes.get(key)?.sha256 !== entry.sha256) report('CM-82', 'FAIL', `DECISION-HASH-MISMATCH: ${entry.id} changed or deleted after migration`);
    }
  }
  let legacy = 0;
  const priorIds = new Set();
  for (const [key, entry] of parseImmutabilityBlocks(current).blocks) {
    const historical = migrationHashes.get(key)?.sha256 === hashes.get(key).sha256;
    // The legacy list pins a listed block by its hash; a block after the
    // baseline, or a listed block whose bytes changed, still needs its registry hash.
    const unconflicted = !conflicted.has(key);
    if (!enrolled.has(key) && !(listed !== null && historical && unconflicted)) {
      report('CM-82', baseline.active && !previous.has(key) ? 'FAIL' : 'WARN', `DECISION-HASH-MISSING: ${entry.id} has no registry hash`);
    }
    // A listed block is pinned by the legacy list itself; a snapshot block also needs its registry pin.
    const pinnedLegacy = historical && unconflicted && (listed !== null || enrolled.get(key) === hashes.get(key).sha256);
    if (pinnedLegacy) legacy++;
    else if (/^Approved by:[ \t]*\S/m.test(entry.value) && !provenanceValid(root, entry.value, entry.id, priorIds)) {
      if (!baseline.active && previous.has(key)) legacy++;
      else report('CM-83', baseline.active ? 'FAIL' : 'WARN', `APPROVAL-PROVENANCE: new decision ${entry.id} lacks a verifiable prior decision or operator session reference`, '.ai/DECISIONS.md');
    }
    priorIds.add(entry.id);
  }
  if (legacy) report('CM-83', 'WARN', `APPROVAL-PROVENANCE-LEGACY: ${legacy} historical decision(s); enrolled blocks retain their verified registry hashes`);
  // Unchanged baseline data cannot introduce a new approval. Git names the
  // changed tracked files plus untracked files; safe descriptor reads then
  // inspect that delta, avoiding thousands of native opens on every validation.
  const corpus = ['docs/reviews', '.ai/worklog', '.ai/ARCHIVE.md'];
  const changed = gitRead(root, ['diff', '--no-ext-diff', '--name-only', '-z', baseline.ref, '--', ...corpus]);
  const untracked = gitRead(root, ['ls-files', '-o', '--exclude-standard', '-z', '--', ...corpus]);
  if (changed.code !== 0 || untracked.code !== 0) { report('CM-83', 'WARN', 'APPROVAL-PROVENANCE-UNAVAILABLE: data corpus unavailable'); return; }
  let historical = 0;
  for (const relative of new Set((changed.output + untracked.output).split('\0').filter(name => /\.md$/i.test(name)))) {
    let text;
    try { text = guardedText(root, relative); } catch { text = null; }
    if (text === null) { report('CM-83', 'WARN', 'APPROVAL-PROVENANCE-UNREADABLE: data file unavailable', relative); continue; }
    const sections = approvedSections(text);
    if (!sections.length) continue;
    const before = gitRead(root, ['show', `${baseline.ref}:${relative}`]);
    const oldSections = approvedSections(before.code === 0 ? before.output : '');
    for (const section of sections) {
      if (provenanceValid(root, section, null, priorIds)) continue;
      const approval = section.match(/^Approved by:[^\n]*$/gm).join('\n');
      const index = oldSections.findIndex(s => s.match(/^Approved by:[^\n]*$/gm).join('\n') === approval);
      if (index !== -1) { oldSections.splice(index, 1); historical++; }
      else report('CM-83', baseline.active ? 'FAIL' : 'WARN', 'APPROVAL-PROVENANCE: data approval lacks a verifiable decision or operator session reference', relative);
    }
  }
  if (historical) report('CM-83', 'WARN', `APPROVAL-PROVENANCE-LEGACY: ${historical} historical data section(s) lack structured provenance`);
  if (baseline.active) {
    const log = gitRead(root, ['log', '--format=%B%x00', `${baseline.ref}..HEAD`]);
    if (log.code !== 0) report('CM-83', 'WARN', 'APPROVAL-PROVENANCE-UNAVAILABLE: commit messages unavailable');
    else for (const message of log.output.split('\0')) {
      if (approvedSections(message).length && !provenanceValid(root, message, null, priorIds)) {
        report('CM-83', 'FAIL', 'APPROVAL-PROVENANCE: commit approval lacks a verifiable reference');
      }
    }
  }
}
