#!/usr/bin/env node
'use strict';
// Deterministic train squash builder and pre-push train verifier.
// Shipped kernel tool in .ai/bin/ops-tools: CommonJS, zero unshipped imports,
// never invokes a shell or execSync, never writes a manual SHA.
//   node .ai/bin/ops-tools/train-land.cjs squash --branch <name> --summary <text> [--stage <N>] [--co-author "<Name <email>>"] [--base <ref>] [--repo <dir>]
//        [--author-family <family>[,<family>]...] [--reading <family>:<PASS|RECOMMENDATION>]...   (the reading gate of the package risk class)
//   node .ai/bin/ops-tools/train-land.cjs risk --branch <name> [--base <ref>] [--author-family <family>[,<family>]...] [--reading <family>:<verdict>]... [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs verify [--base <ref>] [--head <ref>] [--allow-archived] [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs push --remote <name> [--head <ref>] [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs merge --ref <ref> --summary <text> [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs register-plan --base <ref> --candidate <branch> [--candidate <branch>] [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs suite --summary <run-summary.json> [--summary <file>]... [--base <ref>] [--head <ref>] [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs docs-check --tested-head <full-SHA> --head <ref> [--results <farm-results>] --gates-log <file> [--repo <dir>]
//   node .ai/bin/ops-tools/train-land.cjs release --version X.Y.Z[-pre.N] --train tN --known-limits FILE [--previous TAG] [--date YYYY-MM-DD] [--repo DIR]
const fs = require('node:fs');
const path = require('node:path');
const realPath = require('../lib/real-path.cjs');
const { spawnSync } = require('node:child_process');
const { isDeepStrictEqual } = require('node:util');
const { decode, parseJsonUnique } = require('../lib/text-safe.cjs');
const { readLanding } = require('../operator/landed-proof.cjs');
const { identityFacts } = require('../lib/commit-identity.cjs');
const { load, loadLandingModes, landingDeadEnds } = require('./lib/config.cjs');
const resolvers = require('./lib/merge-resolvers.cjs');
const generated = require('./lib/generated.cjs');
const { readRenumber, parseRegisterRows, validateRenumberV2 } = require('../lib/register-renumber.cjs');
const registerLanding = require('../lib/register-landing.cjs');
const { isProtectedPath } = require('../lib/protected-paths.cjs');
const registerFragments = require('../lib/register-fragments.cjs');
const registerCompiler = require('../lib/register-compiler.cjs');
const consumerMode = require('../lib/register-consumer-mode.cjs');
const launchLedger = require('../lib/register-launch-ledger.cjs');
const sharedDocs = require('./lib/shared-docs.cjs');
const quarantine = require('../lib/flake-quarantine.cjs');
const landingFacts = require('../lib/landing-facts.cjs');
const findingToTest = require('../lib/finding-to-test.cjs');
const packageRisk = require('../lib/package-risk.cjs');
const { conflictFiles } = require('../lib/conflict-markers.cjs');
const RENUMBER_CONTRACT = 'register-renumber/1';
// The engine of the cleanup after the landing (post-landing.cjs --landed) is an operator tool of the source checkout, loaded at run time
// from its resolved path so the product require closure holds no landing tooling; a copy without it prints no plan line.
const LANDED_RETIRE_MODULE = path.join(__dirname, 'lib', 'landed-retire.cjs');
// Farm platform data and its fingerprint tool belong to the source repository. Installed hosts
// keep ordinary landing behavior and refuse this special conflict when the source tool is absent.
const PLATFORM_MODULE = path.join(__dirname, '../../../tools/hardening/platform.cjs');
const PLATFORM_PATH = 'docs/ops/hardening/platform.json';
const RELEASE_GENERATOR_MODULE = path.join(__dirname, './source/release-generate.cjs');
function releaseGenerator() {
  if (!fs.existsSync(RELEASE_GENERATOR_MODULE)) throw err('TRAIN-LAND-RELEASE', 'release generation requires the source checkout');
  return require(RELEASE_GENERATOR_MODULE);
}

const SHA = /^[0-9a-f]{40}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const REMOTE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const POSITIVE_INT = /^[1-9][0-9]{0,5}$/;
const CO_AUTHOR_RE = /^[^<>\r\n\0]+ <[^<>\s\r\n\0]+@[^<>\s\r\n\0]+>$/;
const FORBIDDEN_TEXT = /[\x00-\x1f\x7f]/;
const INJECTED_TRAILER = /(?:landed-tip|landing-facts|co-authored-by|register-renumber)\s*:/i;
const SQUASH_SUBJECT_RE = /^land ([A-Za-z0-9][A-Za-z0-9._/-]*)(?: stage ([1-9][0-9]{0,5}))? as one commit \(squash of the branch tip ([0-9a-f]{8}): ([^\r\n\0]+)\)$/;
function isIntegrationSubject(subject) {
  if (!subject.startsWith('train ') || /[\r\n\0]/.test(subject)) return false;
  const rest = subject.slice(6);
  const sep = rest.indexOf(' integration: ');
  if (sep < 2 || rest[0] !== 't') return false;
  return POSITIVE_INT.test(rest.slice(1, sep)) && rest.length > sep + 14;
}
function integrationSummary(git, head, options) {
  if (!options.direct || options.summary !== undefined) return validateIntegrationSummary(options.summary);
  const previous = git.strict(['log', '--first-parent', '--format=%s', '--grep=^train ', head, '--'])
    .split('\n').find(isIntegrationSubject);
  if (!previous) throw err('TRAIN-LAND-ARGS', 'no integration subject on this line; supply --summary');
  return validateIntegrationSummary(previous.slice(0, previous.indexOf(':') + 1) + ' direct change');
}
function validateIntegrationSummary(summary) {
  validateSafeText(summary, '--summary');
  if (!isIntegrationSubject(summary)) throw err('TRAIN-LAND-ARGS', 'invalid integration subject');
  return summary;
}
const P_NUMBER_BODY = '(?:[0-9]{2}|[1-9][0-9]{2,3})';
const CLOSED_P_NUMBER = new RegExp(`^P-${P_NUMBER_BODY}$`);

// Train segment trailers on integration commits (TRAIN-STACK, finding 11.105).
// Train-Base declares the train base (the previous train head); Train-Withdraw
// names a withdrawn earlier landing so a later segment may re-land the branch.
const TRAIN_BASE_RE = /^Train-Base: ([0-9a-f]{40})$/;
const TRAIN_WITHDRAW_RE = /^Train-Withdraw: ([A-Za-z0-9][A-Za-z0-9._/-]*) ([0-9a-f]{40})$/;
function parseTrainTrailers(message) {
  let base = null;
  const withdraws = [];
  for (const line of message.split('\n')) {
    if (/^train-base\s*:/i.test(line)) {
      const m = TRAIN_BASE_RE.exec(line);
      if (!m || base !== null) throw err('TRAIN-LAND-TRAIN-TRAILER', 'malformed or duplicate Train-Base trailer');
      base = m[1];
    } else if (/^train-withdraw\s*:/i.test(line)) {
      const m = TRAIN_WITHDRAW_RE.exec(line);
      if (!m) throw err('TRAIN-LAND-TRAIN-TRAILER', 'malformed Train-Withdraw trailer');
      withdraws.push({ branch: m[1], tip: m[2] });
    }
  }
  return { base, withdraws };
}
function isAncestorOrEqual(git, a, b) {
  return a === b || git.raw(['merge-base', '--is-ancestor', a, b]).status === 0;
}

const MANIFEST_PATH = 'protocol-manifest.json';
const REGISTER_PATH = 'docs/ops/PROCESS-REGISTER.md';
const OPEN_REGISTER_PATH = 'docs/ops/OPEN-REGISTER.json';
const SNAPSHOT_PATHS = new Set(['docs/ops/test-consumers.json', '.ai/core/CATALOG.md']);
const SPEC_PATH = 'docs/core-arch/S6-T03-PACKET-COMPILER-SPEC.md';
const MECHANICAL_PATHS = new Set([MANIFEST_PATH, REGISTER_PATH, SPEC_PATH, ...SNAPSHOT_PATHS]);
const SEQUENCER_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];
const MAX_BUFFER = 256 * 1024 * 1024;
const GIT_TIMEOUT_MS = 120000;

const err = (code, detail) => Object.assign(new Error(`${code}: ${detail}`), { code, detail });
const failResult = (code, detail) => ({ ok: false, code, detail });

function cleanGitEnv(baseEnv = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (k === 'GIT_CONFIG_GLOBAL' || k === 'GIT_CONFIG_SYSTEM' || k === 'GIT_CONFIG_NOSYSTEM' || k === 'GIT_EXEC_PATH') {
      out[k] = v;
      continue;
    }
    if (/^GIT_/i.test(k)) continue;
    out[k] = v;
  }
  out.GIT_TERMINAL_PROMPT = '0';
  out.GIT_NO_REPLACE_OBJECTS = '1';
  return out;
}

function makeGit(cwd, env = process.env, spawn = spawnSync) {
  const safeEnv = cleanGitEnv(env);
  const fixed = ['-c', 'core.hooksPath=disabled-hooks', '-c', 'commit.gpgsign=false', '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false'];
  const raw = (args, opts = {}) => spawn('git', [...fixed, ...args], {
    cwd: opts.cwd || cwd,
    encoding: opts.buffer ? 'buffer' : 'utf8',
    input: opts.input,
    windowsHide: true,
    timeout: opts.timeout || GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    env: require('../repo-paths.cjs').closedGitEnv(safeEnv, opts.env),
  });
  const strict = (args, code = 'TRAIN-LAND-GIT', opts = {}) => {
    const r = raw(args, opts);
    if (r.error || r.status !== 0) {
      const msg = r.error ? r.error.message : String(r.stderr || `git ${args[0]} exited ${r.status}`).trim().split('\n')[0];
      throw err(code, msg || `git ${args[0]} failed`);
    }
    return opts.buffer ? r.stdout : String(r.stdout || '');
  };
  return { raw, strict, cwd, safeEnv };
}

function validateSafeText(value, field) {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    throw err('TRAIN-LAND-ARGS', `${field} must be a non-empty trimmed string`);
  }
  if (FORBIDDEN_TEXT.test(value)) {
    throw err('TRAIN-LAND-ARGS', `${field} contains CR, LF, NUL or control characters`);
  }
  const d = decode(Buffer.from(value, 'utf8'), { bom: 'refuse', crlf: 'refuse', invisible: 'refuse' });
  if (!d.ok) throw err('TRAIN-LAND-ARGS', `${field} contains invalid UTF-8 or invisible characters`);
  if (INJECTED_TRAILER.test(value)) {
    throw err('TRAIN-LAND-ARGS', `${field} may not contain trailer declarations`);
  }
  return value;
}

function validateRefToken(value, field) {
  if (typeof value !== 'string' || !value || value.startsWith('-') || FORBIDDEN_TEXT.test(value) || /\s|\.\.|@\{|[~^:?*[\\]/.test(value)) {
    throw err('TRAIN-LAND-ARGS', `${field} is not a safe Git ref`);
  }
  return value;
}

function validateBranchName(value, git) {
  if (typeof value !== 'string' || !BRANCH_RE.test(value) || value.startsWith('-') || value.includes('..') || value.endsWith('/') || value.endsWith('.lock') || value.includes('//')) {
    throw err('TRAIN-LAND-ARGS', 'invalid --branch name');
  }
  if (git) {
    const chk = git.raw(['check-ref-format', '--branch', value]);
    if (chk.error || chk.status !== 0) throw err('TRAIN-LAND-ARGS', 'git check-ref-format rejected --branch');
  }
  return value;
}

// The reading gate is declared by --author-family (one family word or a comma list of every author) or a --reading; each reading is <family>:<PASS|RECOMMENDATION>.
function parseRiskFlags(opts) {
  if (opts.authorFamily !== undefined && !packageRisk.parseAuthors(opts.authorFamily)) throw err('TRAIN-LAND-ARGS', '--author-family must be a family token or a comma list of family tokens');
  opts.readings = (opts.readings || []).map(text => {
    const reading = packageRisk.parseReading(text);
    if (!reading) throw err('TRAIN-LAND-ARGS', '--reading must be <family>:PASS or <family>:RECOMMENDATION');
    return reading;
  });
  opts.riskGate = true;
}

// The changed paths of the package between its fork point and its tip: both sides of a rename, a link or submodule marked.
function packagePaths(git, mergeBase, tip) {
  const fields = git.strict(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', mergeBase, tip, '--']).split('\0');
  const items = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const m = /^:([0-7]{6}) ([0-7]{6}) /.exec(fields[i]);
    if (!m) throw err('TRAIN-LAND-RISK', 'unreadable package diff');
    items.push({ path: fields[i + 1], special: [m[1], m[2]].some(mode => mode === '120000' || mode === '160000') });
  }
  return items;
}

// The declared readings against the records of their readers, where readers leave records: a source installation whose train holds the
// projection of the findings, both halves of the condition of lib/landing-facts.cjs. Anywhere else null: the declared readings decide.
function recordedReadings(repo, git, env, { admission, tip, train, readings }) {
  if (!landingFacts.isSourceInstallation()) return null;
  const reader = landingFacts.gitReader(git.strict(['rev-parse', '--show-toplevel']).trim(), git.safeEnv);
  if (!findingToTest.active(reader.strict(['ls-tree', '-z', train, '--', findingToTest.EXPERIENCE]))) return null;
  const ownHeads = new Set(reader.strict(['rev-list', tip, '--not', train]).trim().split('\n').filter(Boolean));
  const { records } = findingToTest.readHistory(reader, { streams: new Set(admission.findingTests?.history?.streams), ownHeads });
  const reading = landingFacts.readingRule(reader, train, tip, ownHeads);
  let runtime;
  const key = findingToTest.seatKey;
  // The launch record names the outcome and the requested model; only a launch that ended DONE found no other model behind it.
  // It lies under the launch name as typed, so every file with the key of the seat is read; several ends of one head are all named.
  const launched = ({ seat, head }) => {
    runtime ??= load({ root: repo, cwd: repo, env }).runtimeDir;
    let names = [];
    try { names = fs.readdirSync(runtime).filter(name => key(name) === `${seat}.terminal.json`); } catch { /* no launch is recorded here */ }
    const ends = names.map(name => {
      const got = require('../lib/path-safe.cjs').readFileGuarded(runtime, name);
      let terminal = null;
      try { terminal = got.ok ? JSON.parse(got.bytes.toString('utf8')) : null; } catch { /* an unreadable launch record says nothing */ }
      return terminal && key(terminal.name) === seat && terminal.head === head ? terminal : null;
    }).filter(Boolean);
    return ends.length > 1 ? { rivals: ends.map(end => end.name) } : ends[0] || null;
  };
  const ask = rows => packageRisk.checkRecords({ readings, records: rows, head: tip, accepts: h => reading(h).accepted, launched });
  const answer = ask(records);
  // The stamp of the reading history holds no launch record, so the used seats are asked once more before the landing takes effect.
  const recheck = () => {
    const again = ask(records.filter(r => answer.used.some(u => u.seat === r.seat && u.head === r.head)));
    if (again.used.length !== answer.used.length) {
      throw err('TRAIN-LAND-READINGS', `a used reading no longer counts, its launch record changed during the squash: ${again.problems.join('; ')}; then repeat the squash`);
    }
  };
  return { ...answer, recheck };
}

// The risk class of the package and the check of the named readings against it; records is the answer of recordedReadings (the squash alone asks).
function riskOf(git, mergeBase, tip, options, records) {
  let controls;
  try { controls = packageRisk.controlsFromGit(git.cwd, [mergeBase, tip, resolveCommitOid(git, 'HEAD')]); }
  catch { /* an unreadable source inventory proves no lower risk class */ }
  const result = packageRisk.classifyPackage(packagePaths(git, mergeBase, tip), controls);
  const readings = options.readings || [];
  const check = packageRisk.checkReadings({ risk: result.risk, authorFamily: options.authorFamily, readings });
  const note = packageRisk.landingNote(result, { readings, authorFamily: options.authorFamily, tip, records });
  return { ...result, check, note };
}

function parseArgs(argv) {
  if (!Array.isArray(argv) || !argv.length) throw err('TRAIN-LAND-ARGS', 'missing subcommand (squash | merge | verify | push | register-plan)');
  const cmd = argv[0];
  if (!['squash', 'merge', 'verify', 'push', 'register-plan', 'register-bootstrap', 'register-readiness', 'integration', 'suite', 'docs-check', 'forecast', 'risk', 'release'].includes(cmd)) {
    throw err('TRAIN-LAND-ARGS', `unknown subcommand: ${String(cmd).slice(0, 40)}`);
  }
  const allowed = {
    squash: new Set(['--branch', '--summary', '--stage', '--co-author', '--base', '--repo', '--register-plan', '--author-family', '--reading']),
    risk: new Set(['--branch', '--base', '--repo', '--author-family', '--reading']),
    release: new Set(['--version', '--train', '--known-limits', '--previous', '--date', '--repo']),
    merge: new Set(['--ref', '--summary', '--repo']),
    integration: new Set(['--direct', '--undo', '--owner-word', '--owner-date', '--summary', '--owner', '--repo', '--allow-empty', '--base']),
    verify: new Set(['--base', '--head', '--repo', '--allow-archived', '--landing-facts']),
    push: new Set(['--remote', '--head', '--repo']),
    'register-plan': new Set(['--base', '--candidate', '--repo']),
    'register-bootstrap': new Set(['--parent', '--tool-tip', '--approval', '--repo']),
    'register-readiness': new Set(['--head', '--repo']),
    suite: new Set(['--summary', '--base', '--head', '--repo']),
    'docs-check': new Set(['--tested-head', '--head', '--results', '--gates-log', '--repo']),
    forecast: new Set(['--head', '--train', '--repo']),
  }[cmd];
  const booleans = new Set(['--allow-archived', '--allow-empty', '--landing-facts']);
  const seen = new Set();
  const opts = { cmd };
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== 'string' || !tok.startsWith('--') || tok.includes('=')) {
      throw err('TRAIN-LAND-ARGS', `unexpected argument: ${String(tok).slice(0, 40)}`);
    }
    if (tok === '--tip' || tok === '--sha') {
      throw err('TRAIN-LAND-ARGS', `${tok} is forbidden: Landed-Tip is computed only from refs/heads/<branch>`);
    }
    if (!allowed.has(tok)) {
      throw err('TRAIN-LAND-ARGS', `unknown or disallowed flag ${tok} for ${cmd}`);
    }
    if (seen.has(tok) && !(cmd === 'register-plan' && tok === '--candidate') && !(cmd === 'suite' && tok === '--summary') && tok !== '--reading') {
      throw err('TRAIN-LAND-ARGS', `duplicate flag ${tok}`);
    }
    seen.add(tok);
    if (booleans.has(tok)) {
      opts[tok.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (i + 1 >= argv.length) throw err('TRAIN-LAND-ARGS', `missing value for ${tok}`);
    const val = argv[++i];
    if (typeof val !== 'string' || val === '') throw err('TRAIN-LAND-ARGS', `empty value for ${tok}`);
    const key = tok.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (cmd === 'register-plan' && tok === '--candidate') (opts.candidates ||= []).push(val);
    else if (cmd === 'suite' && tok === '--summary') (opts.summaries ||= []).push(val);
    else if (tok === '--reading') (opts.readings ||= []).push(val);
    else opts[key] = val;
  }
  if (cmd === 'squash' || cmd === 'risk') parseRiskFlags(opts);
  if (cmd === 'release') {
    if (!opts.version || !opts.knownLimits || !/^t[1-9][0-9]{0,5}$/.test(opts.train || '')) throw err('TRAIN-LAND-ARGS', 'release requires --version, --train tN and --known-limits FILE');
    require('../lib/protocol-version.cjs').requireVersion(opts.version);
  } else if (cmd === 'squash') {
    if (!opts.branch || !opts.summary) throw err('TRAIN-LAND-ARGS', 'squash requires --branch and --summary');
    validateBranchName(opts.branch, null);
    validateSafeText(opts.summary, '--summary');
    if (opts.stage !== undefined && !POSITIVE_INT.test(String(opts.stage))) {
      throw err('TRAIN-LAND-ARGS', '--stage must be a positive integer without leading zeros');
    }
    if (opts.coAuthor !== undefined) {
      validateSafeText(opts.coAuthor, '--co-author');
      if (!CO_AUTHOR_RE.test(opts.coAuthor)) throw err('TRAIN-LAND-ARGS', '--co-author must match "Name <email>"');
    }
    if (opts.base !== undefined) validateRefToken(opts.base, '--base');
  } else if (cmd === 'risk') {
    if (!opts.branch) throw err('TRAIN-LAND-ARGS', 'risk requires --branch');
    validateBranchName(opts.branch, null);
    if (opts.base !== undefined) validateRefToken(opts.base, '--base');
  } else if (cmd === 'docs-check') {
    if (!SHA.test(opts.testedHead || '') || !opts.head) throw err('TRAIN-LAND-ARGS', 'docs-check requires --tested-head full SHA and --head');
    validateRefToken(opts.head, '--head');
    for (const key of ['results', 'gatesLog']) if (opts[key] !== undefined && FORBIDDEN_TEXT.test(opts[key])) throw err('TRAIN-LAND-ARGS', `invalid ${key} path`);
  } else if (cmd === 'register-bootstrap') {
    if (!SHA.test(opts.parent || '') || !SHA.test(opts.toolTip || '') || !opts.approval) throw err('TRAIN-LAND-ARGS', 'bootstrap requires --parent SHA --tool-tip SHA --approval FILE');
  } else if (cmd === 'register-plan') {
    if (!opts.base || !opts.candidates?.length) throw err('TRAIN-LAND-ARGS', 'register-plan requires --base and --candidate');
    validateRefToken(opts.base, '--base');
    opts.candidates.forEach(b => validateBranchName(b, null));
  } else if (cmd === 'integration') {
    if ((opts.direct || opts.undo) && (opts.allowEmpty || opts.base || (opts.direct && opts.undo) || (opts.undo && !SHA.test(opts.undo)))) throw err('TRAIN-LAND-ARGS', 'direct integration requires one source or undo SHA');
    if ((opts.ownerDate || opts.ownerWord) && (!(opts.direct || opts.undo) || !opts.ownerDate || !opts.ownerWord)) throw err('TRAIN-LAND-ARGS', 'supply both owner fields for a direct change');
    if (!opts.owner) throw err('TRAIN-LAND-ARGS', 'integration requires --owner');
    if (!opts.direct || opts.summary !== undefined) validateIntegrationSummary(opts.summary);
    if (opts.allowEmpty && !opts.base) throw err('TRAIN-LAND-ARGS', 'integration --allow-empty requires --base (the segment base)');
    if (opts.base !== undefined) validateRefToken(opts.base, '--base');
  } else if (cmd === 'merge') {
    validateRefToken(opts.ref, '--ref');
    validateSafeText(opts.summary, '--summary');
  } else if (cmd === 'suite') {
    if (!opts.summaries?.length) throw err('TRAIN-LAND-ARGS', 'suite requires at least one --summary');
    if (opts.summaries.some(file => FORBIDDEN_TEXT.test(file))) throw err('TRAIN-LAND-ARGS', 'invalid --summary path');
    if (opts.base !== undefined) validateRefToken(opts.base, '--base');
    if (opts.head !== undefined && opts.head !== 'HEAD') validateRefToken(opts.head, '--head');
  } else if (cmd === 'forecast') {
    if (!opts.head || !opts.train) throw err('TRAIN-LAND-ARGS', 'forecast requires --head and --train');
    validateRefToken(opts.head, '--head'); validateRefToken(opts.train, '--train');
  } else if (cmd === 'verify' || cmd === 'register-readiness') {
    if (opts.base !== undefined) validateRefToken(opts.base, '--base');
    if (opts.head !== undefined && opts.head !== 'HEAD') validateRefToken(opts.head, '--head');
  } else if (cmd === 'push') {
    if (!opts.remote || !REMOTE_RE.test(opts.remote)) throw err('TRAIN-LAND-ARGS', 'push requires a valid --remote name');
    if (opts.head !== undefined && opts.head !== 'HEAD') validateRefToken(opts.head, '--head');
  }
  if (opts.repo !== undefined && (typeof opts.repo !== 'string' || FORBIDDEN_TEXT.test(opts.repo))) {
    throw err('TRAIN-LAND-ARGS', 'invalid --repo path');
  }
  return opts;
}

// The landing record names what the landing resolved by itself: conflicted generated files rebuilt by their owning
// generators on the merged tree and same-name review records moved to their seat names. verify recomputes it.
const RESOLVED_NOTE = 'Resolved by the landing (generated files rebuilt on the merged tree, records moved to their seat names):';
function resolvedNote(resolved) {
  return resolved && (resolved.rebuilt.length || resolved.moved.length || resolved.spec || resolved.platform) ? `${RESOLVED_NOTE}\n${JSON.stringify(resolved)}\n\n` : '';
}
function readResolved(message) {
  const lines = message.split('\n'), at = lines.indexOf(RESOLVED_NOTE);
  if (at < 0) return null;
  if (lines.indexOf(RESOLVED_NOTE, at + 1) >= 0) throw err('TRAIN-LAND-TRAILER', 'more than one resolved-conflicts note');
  try { return JSON.parse(lines[at + 1]); } catch { throw err('TRAIN-LAND-TRAILER', 'unreadable resolved-conflicts note'); }
}
function buildSquashMessage({ branch, stage, tip, summary, coAuthor, notRewritten = [], renumber = null, resolved = null, risk = null }) {
  if (!SHA.test(tip)) throw err('TRAIN-LAND-INTERNAL', 'tip must be 40 lowercase hex');
  const stagePart = stage !== undefined && stage !== null ? ` stage ${stage}` : '';
  const subject = `land ${branch}${stagePart} as one commit (squash of the branch tip ${tip.slice(0, 8)}: ${summary})`;
  const trailers = [`Landed-Tip: ${tip}`];
  if (renumber) {
    if (renumber.version === 2) validateRenumberV2(renumber);
    trailers.unshift(`Register-Renumber: ${JSON.stringify(renumber)}`);
  }
  if (coAuthor !== undefined && coAuthor !== null) trailers.push(`Co-Authored-By: ${coAuthor}`);
  const note = notRewritten.length ? `Register references not rewritten (immutable history):\n${JSON.stringify(notRewritten)}\n\n` : '';
  return `${subject}\n\n${note}${resolvedNote(resolved)}${risk ? `${risk}\n\n` : ''}${trailers.join('\n')}\n`;
}

// Preview only. No number allocation, index write, launch issuance or publication.
// The execution path will have to re-read all these pins before any effect.
function registerPlanFromGit(git, parentSha, branches) {
  const candidates = branches.map(branch => {
    validateBranchName(branch, git);
    const tipSha = resolveCommitOid(git, `refs/heads/${branch}`, 'TRAIN-LAND-BRANCH');
    const base = computeUniqueMergeBase(git, parentSha, tipSha);
    const changed = git.strict(['diff', '--name-only', '--no-renames', base, tipSha, '--', ...registerFragments.PREFIXES])
      .trim().split('\n').filter(Boolean);
    const ids = new Set();
    for (const p of changed) {
      const mode = git.strict(['ls-tree', tipSha, '--', p]).trim();
      if (!/^100644 blob [a-f0-9]{40}\t/.test(mode)) throw err('REGISTER_PLAN_INVALID', 'register input must be a regular file');
      const bytes = git.strict(['show', `${tipSha}:${p}`], 'REGISTER_PLAN_INVALID', { buffer: true });
      if (p.startsWith(registerFragments.PREFIXES[0])) ids.add(registerFragments.readLaunch(bytes, p).launchId);
      else ids.add(registerFragments.parseFragment(p, bytes).launchId);
    }
    if (ids.size > 1) throw err('REGISTER_PLAN_INVALID', 'a candidate must identify exactly one launch');
    const launchId = ids.size ? [...ids][0] : null;
    if (launchId !== null) {
      const p = registerFragments.PREFIXES[0] + launchId + '.json';
      const mode = git.strict(['ls-tree', tipSha, '--', p]).trim();
      if (!/^100644 blob [a-f0-9]{40}\t/.test(mode)) throw err('REGISTER_PLAN_INVALID', 'candidate launch record unavailable');
      registerFragments.readLaunch(git.strict(['show', `${tipSha}:${p}`], 'REGISTER_PLAN_INVALID', { buffer: true }), p);
    }
    return { branch, launchId, tipSha };
  });
  return registerLanding.createRegisterPlan({ parentSha, candidates });
}
function registerPlan(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const git = attachGitMeta(repo, options.env || process.env, options.spawn);
    validateRefToken(options.base, '--base');
    if (!Array.isArray(options.candidates) || !options.candidates.length) throw err('TRAIN-LAND-ARGS', 'register-plan requires candidates');
    const parentSha = resolveCommitOid(git, options.base, 'TRAIN-LAND-BASE');
    const plan = registerPlanFromGit(git, parentSha, options.candidates);
    // A preview is refused if any input moved even while it was being read.
    if (resolveCommitOid(git, options.base, 'REGISTER_PLAN_MOVED') !== parentSha) throw err('REGISTER_PLAN_MOVED', 'base moved during preview');
    for (const c of plan.candidates) if (resolveCommitOid(git, `refs/heads/${c.branch}`, 'REGISTER_PLAN_MOVED') !== c.tipSha) {
      throw err('REGISTER_PLAN_MOVED', 'candidate tip moved during preview');
    }
    return { ok: true, plan };
  } catch (e) { return failResult(e.code || 'REGISTER_PLAN_INVALID', e.detail || e.message); }
}

const registerTrees = new WeakMap();
const registerContexts = new WeakMap();
// Immutable Git object snapshots; blobs are loaded once, only if consumed.
function registerTree(git, ref) {
  const pinned = SHA.test(ref);
  let cachedTrees = registerTrees.get(git);
  if (!cachedTrees) { cachedTrees = new Map(); registerTrees.set(git, cachedTrees); }
  if (pinned && cachedTrees.has(ref)) return cachedTrees.get(ref);
  const tree = new Map();
  for (const row of git.strict(['ls-tree', '-r', '-z', '--full-tree', ref]).split('\0').filter(Boolean)) {
    const m = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(row);
    if (!m || tree.has(m[4])) throw err('REGISTER_INPUT', 'invalid Git tree inventory');
    let cached;
    tree.set(m[4], { mode: m[1], bytes: () => {
      if (cached === undefined) {
        const size = Number(git.strict(['cat-file', '-s', m[3]]).trim());
        if (!Number.isSafeInteger(size) || size < 0 || size > registerLanding.MAX_FILE) throw err('REGISTER_LIMIT', 'oversize register input');
        cached = git.strict(['cat-file', 'blob', m[3]], 'REGISTER_INPUT', { buffer: true });
        if (cached.length !== size) throw err('REGISTER_INPUT', 'partial register blob');
      }
      return cached;
    } });
  }
  if (pinned) cachedTrees.set(ref, tree);
  return tree;
}

function registerAuthority(git, trees) {
  const ref = 'refs/register/launches';
  const paths = new Map();
  for (const tree of trees) for (const [p, e] of tree) if (p.startsWith(registerFragments.PREFIXES[0])) {
    const bytes = registerFragments.bytesOf(e);
    if (paths.has(p) && !paths.get(p).equals(bytes)) throw err('LAUNCH_PROVENANCE_MISSING', 'issuance bytes differ');
    paths.set(p, bytes);
  }
  if (!paths.size) return { issueProofs: new Map(), pin: null, recheck() {} };
  const pin = resolveCommitOid(git, ref, 'LAUNCH_AUTHORITY_MISSING');
  const rows = git.strict(['rev-list', '--reverse', '--topo-order', '--parents', pin]).trim().split('\n');
  const commits = rows.map(row => {
    const [sha, ...parents] = row.split(' '), tree = registerTree(git, sha);
    if ([...tree.values()].some(e => e.mode !== '100644')) throw err('LAUNCH_LEDGER_INVALID', 'non-regular authority record');
    return { sha, parents, tree };
  });
  const authority = { bootstrapSha: commits[0].sha, commits };
  const known = new Set(commits.map(c => c.sha));
  const reflog = git.strict(['reflog', 'show', '--format=%H', ref]).trim().split('\n').filter(Boolean);
  if (!reflog.length || reflog.some(sha => !known.has(sha))) throw err('LAUNCH_LEDGER_INVALID', 'rewound issuance authority');
  const issueProofs = new Map();
  for (const [p, bytes] of paths) {
    const record = registerFragments.readLaunch(bytes, p);
    const first = commits.find(c => c.tree.has(p));
    if (!first) throw err('LAUNCH_PROVENANCE_MISSING', 'record absent from authority');
    const proof = { launchId: record.launchId, recordDigest: registerFragments.digest(bytes), issueCommit: first.sha, bootstrapSha: authority.bootstrapSha };
    launchLedger.verifyIssueProofOperator({ bytes, path: p, proof, authority });
    issueProofs.set(record.launchId, proof);
  }
  return { issueProofs, pin, recheck() {
    if (resolveCommitOid(git, ref, 'LAUNCH_AUTHORITY_MISSING') !== pin) throw err('REGISTER_PLAN_MOVED', 'issuance authority moved');
  } };
}

// Only this Git boundary can prove an unrelated repository has no pinned
// historical objects. Pure compiler callers default to requiring the ledger.
function registerHistoryRequired(git, trees) {
  if (trees.every(tree => !registerCompiler.historyNeedsInventory(tree))) return true;
  return registerCompiler.historyRequired(git.strict(registerCompiler.historyObjectArgs, 'REGISTER_HISTORY_LEDGER'));
}
function assertRegisterIntegration(git, parent, result) {
  const tree = registerTree(git, result);
  registerCompiler.checkHistoryTree(tree, registerHistoryRequired(git, [tree]));
  if (!git.strict(['ls-tree', parent, '--', registerCompiler.STATE]).trim()) return;
  const changed = git.strict(['diff', '--name-only', '-z', '--no-renames', parent, result, '--']).split('\0')
    .filter(p => registerFragments.COMPILED.includes(p) || p.toLowerCase().startsWith(registerCompiler.ROOT));
  if (changed.length) throw err('REGISTER_INTEGRATION_DRIFT', 'integration changes protected register inputs or views');
}

const registerViewLabels = Object.freeze(registerLabels());
function registerCandidate(baseTree, tipTree) {
  const F = registerFragments, ids = new Set();
  for (const p of new Set([...baseTree.keys(), ...tipTree.keys()])) if (F.PREFIXES.some(prefix => p.toLowerCase().startsWith(prefix))) {
    const before = baseTree.get(p), after = tipTree.get(p);
    if (before && after && before.mode === after.mode && F.bytesOf(before).equals(F.bytesOf(after))) continue;
    if (before || !after || after.mode !== '100644') throw err('FRAGMENT_IMMUTABLE', 'candidate changes an existing or non-regular fragment');
    const bytes = F.bytesOf(after);
    ids.add(p.startsWith(F.PREFIXES[0]) ? F.readLaunch(bytes, p).launchId : F.parseFragment(p, bytes).launchId);
  }
  if (ids.size > 1) throw err('FRAGMENT_FOREIGN', 'candidate changes more than one launch');
  const launchId = ids.size ? [...ids][0] : null;
  if (launchId) {
    const blocked = F.checkPackageWrites({ baseTree, tree: tipTree });
    if (blocked.length) throw err(blocked[0].code, 'launch candidate edits shared register inputs');
    const record = tipTree.get(F.PREFIXES[0] + launchId + '.json');
    if (!record || baseTree.has(F.PREFIXES[0] + launchId + '.json')) throw err('FRAGMENT_IMMUTABLE', 'new launch needs its issued record');
    const r = F.readLaunch(F.bytesOf(record), F.PREFIXES[0] + launchId + '.json');
    for (const [p, e] of tipTree) if (F.PREFIXES.slice(1).some(prefix => p.startsWith(prefix))) {
      const f = F.parseFragment(p, F.bytesOf(e));
      if (f.launchId === launchId && f.packageId !== r.packageId) throw err('FRAGMENT_FOREIGN', 'fragment package differs from issuance');
    }
  }
  return launchId;
}
function sameRegisterFiles(expected, actual, includeViews = false) {
  const F = registerFragments;
  const paths = new Set([...expected.keys(), ...actual.keys()].filter(p => p.toLowerCase().startsWith(registerCompiler.ROOT) || includeViews && F.COMPILED.includes(p)));
  for (const p of paths) {
    const a = expected.get(p), b = actual.get(p);
    if (!a || !b || a.mode !== b.mode || !F.bytesOf(a).equals(F.bytesOf(b))) throw err('REGISTER_LANDING_INVALID', `register transition differs at ${p}`);
  }
}
function registerProofReader(git) {
  return sha => /^[a-f0-9]{7,40}$/.test(sha) && git.raw(['cat-file', '-t', sha]).stdout?.toString().trim() === 'commit';
}
function validateTrainLaunch(parentTree, planned, launchId, authority, proofReader) {
  if (launchId === null) return;
  // Validate the provisional numeric projection while keeping train-owned
  // artifacts identical in both package snapshots. Original package writes
  // were separately checked against its actual merge-base by registerCandidate.
  const F = registerFragments, C = registerCompiler, tree = new Map(planned.tree), baseTree = new Map(parentTree);
  for (const p of [...tree.keys()]) if (p.toLowerCase().startsWith(C.ROOT)) tree.delete(p);
  for (const [p, e] of parentTree) if (p.toLowerCase().startsWith(C.ROOT)) tree.set(p, e);
  for (const [p, bytes] of planned.result.outputs) { tree.set(p, C.entry(bytes)); baseTree.set(p, C.entry(bytes)); }
  const record = F.readLaunch(F.bytesOf(tree.get(F.PREFIXES[0] + launchId + '.json')), F.PREFIXES[0] + launchId + '.json');
  const result = F.validateFragments({ tree, baseTree, mode: 'package', packageId: record.packageId, launchId,
    issueProofs: C.scopedProofs(tree, authority.issueProofs), schemaState: 'active', proofReader,
    projectionContext: { legacy: C.readLegacy({ tree: parentTree, legacy: planned.parentLegacy }).reg, landing: planned.result.landing } });
  if (!result.ok) throw err(result.diagnostics[0]?.code || 'REGISTER_FRAGMENT', 'package validator refused provisional launch projection');
}
function registerContext(git, head, authority) {
  let contexts = registerContexts.get(git);
  if (!contexts) { contexts = new Map(); registerContexts.set(git, contexts); }
  const cacheKey = head + ':' + authority.pin;
  if (contexts.has(cacheKey)) return contexts.get(cacheKey);
  const C = registerCompiler, F = registerFragments, tree = registerTree(git, head);
  if (!tree.has(C.STATE)) {
    const history = git.strict(['log', '--first-parent', '-1', '--format=%H', head, '--', C.STATE]).trim();
    if (history || [...tree.keys()].some(p => p.toLowerCase().startsWith(C.ROOT))) throw err('REGISTER_LANDING_UNAVAILABLE', 'missing or partial register seed after bootstrap');
    return null;
  }
  const state = C.readJson(tree, C.STATE);
  F.keys(state, ['schema', 'mode', 'migrationSha', 'legacyManifestDigest'], [], 'REGISTER_LANDING_UNAVAILABLE');
  consumerMode.modeOf(tree);
  if (git.raw(['merge-base', '--is-ancestor', state.migrationSha, head]).status !== 0) throw err('REGISTER_LANDING_UNAVAILABLE', 'migration outside parent chain');
  const rows = git.strict(['rev-list', '--first-parent', '--reverse', '--parents', `${state.migrationSha}..${head}`]).trim().split('\n');
  let parent = state.migrationSha, previousTree = registerTree(git, parent), legacy = null;
  const shadowTransitions = [], proofReader = registerProofReader(git);
  for (const row of rows) {
    const [sha, ...parents] = row.split(' '), actual = registerTree(git, sha);
    if (parents.length !== 1 || parents[0] !== parent) throw err('REGISTER_LANDING_INVALID', 'nonlinear shadow history');
    const message = git.strict(['log', '-1', '--format=%B', sha]), subject = message.split('\n')[0];
    if (legacy === null) {
      if (subject !== `register bootstrap from ${parent}`) throw err('REGISTER_BOOTSTRAP_INVALID', 'seed needs a separate bootstrap transition');
      const seed = C.bootstrapRegister({ parentTree: previousTree, parentSha: parent, issueProofs: authority.issueProofs, proofReader, viewLabels: registerViewLabels,
        historyRequired: registerHistoryRequired(git, [previousTree]) });
      sameRegisterFiles(seed.tree, actual, true);
      // A bootstrap changes only its exact seed files.
      const changed = git.strict(['diff', '--name-only', '-z', parent, sha]).split('\0').filter(Boolean);
      if (changed.length !== seed.files.size || changed.some(p => !seed.files.has(p))) throw err('REGISTER_BOOTSTRAP_INVALID', 'bootstrap includes unrelated changes');
      legacy = seed.legacy;
    } else if (subject === `register consumers ${consumerMode.modeOf(actual)} from ${parent}`) {
      verifyConsumerTransition(git, parent, sha, actual, { tree: previousTree, legacy, shadowTransitions });
    } else if (isIntegrationSubject(subject)) {
      if (/(?:landed-tip|register-renumber)\s*:/i.test(message)) throw err('REGISTER_INTEGRATION_DRIFT', 'integration has landing trailers');
      assertRegisterIntegration(git, parent, sha);
    } else if (!subject.startsWith('land ')) {
      assertRegisterIntegration(git, parent, sha);
    } else {
      const landed = readLanding(message);
      if (!SQUASH_SUBJECT_RE.test(subject) || landed.reason || landed.form !== 'TRAILER') throw err('REGISTER_INTEGRATION_DRIFT', 'unrecognized transition after seed');
      const base = computeUniqueMergeBase(git, parent, landed.tip), tipTree = registerTree(git, landed.tip);
      const launchId = registerCandidate(registerTree(git, base), tipTree);
      const ordinary = computeLegacySquashTree(git, base, parent, landed.tip, { purpose: 'train-squash' });
      const planned = C.planRegisterTrain({ parentTree: previousTree, tree: registerTree(git, ordinary.treeOid), parentSha: parent,
        tipSha: landed.tip, legacy, issueProofs: authority.issueProofs, proofReader, viewLabels: registerViewLabels, launchId, renumber: ordinary.renumber || null,
        historyRequired: registerHistoryRequired(git, [previousTree, registerTree(git, ordinary.treeOid)]) });
      validateTrainLaunch(previousTree, { ...planned, parentLegacy: legacy }, launchId, authority, proofReader);
      sameRegisterFiles(planned.tree, actual, true);
      if (!isDeepStrictEqual(readRenumber(message), planned.renumber || null)) throw err('TRAIN-LAND-RENUMBER', 'historical map differs from allocation replay');
      shadowTransitions.push({ parentSha: parent, tipSha: landed.tip, resultSha: sha, inputDigest: planned.result.inputDigest,
        expected: planned.result.outputs, actual: planned.observed,
        parentViews: new Map(F.COMPILED.map(p => [p, C.bytesAt(previousTree, p)])), renumberMessage: message });
      legacy = planned.legacy;
    }
    parent = sha; previousTree = actual;
  }
  if (!legacy || state.migrationSha !== legacy.migrationSha || state.legacyManifestDigest !== legacy.manifestDigest) throw err('REGISTER_BOOTSTRAP_INVALID', 'seed manifest pin differs');
  const stats = registerLanding.verifyShadowTransitions({ raw: C.bytesAt(tree, C.SHADOW), transitions: shadowTransitions });
  const context = { tree, legacy, stats, shadowTransitions };
  contexts.set(cacheKey, context);
  return context;
}

function writeRegisterTree(git, treeOid, files, parent, rebuild = false, shadowOptions = null) {
  const gitDir = path.resolve(git.cwd, git.strict(['rev-parse', '--git-dir']).trim());
  const index = path.join(gitDir, `register-train-idx-${process.pid}-${require('node:crypto').randomBytes(12).toString('hex')}`);
  try {
    const idx = makeGitWithIndex(git, index); idx(['read-tree', treeOid]);
    const apply = updates => { for (const u of updates) idx(['update-index', '--add', '--cacheinfo', `${u.mode},${u.oid},${u.path}`]); };
    apply([...files].map(([p, e]) => ({ path: p, mode: '100644', oid: git.strict(['hash-object', '-w', '--stdin'], 'REGISTER_INPUT', { input: registerFragments.bytesOf(e) }).trim() })));
    let result = idx(['write-tree']).trim();
    if (rebuild && generated.active(git, parent, result)) {
      const regenerated = generated.rebuild(git, result, parent, { shadow: shadowOptions ? { tip: shadowOptions.tip } : null });
      apply(regenerated.updates || []); result = idx(['write-tree']).trim();
      if (shadowOptions) shadowOptions.capture(regenerated.shadow || null);
    }
    if (!SHA.test(result)) throw err('REGISTER_INPUT', 'invalid private tree');
    return result;
  } finally { try { fs.unlinkSync(index); } catch { /* private temporary index only */ } }
}

function computeExpectedSquashTree(git, mergeBaseOid, parentOid, tipOid, { purpose = 'train-squash', prove = false } = {}) {
  const ordinary = computeLegacySquashTree(git, mergeBaseOid, parentOid, tipOid, { purpose, prove });
  if (purpose === 'author-merge') return ordinary;
  const ordinaryTree = registerTree(git, ordinary.treeOid);
  const historyRequired = registerHistoryRequired(git, [ordinaryTree]);
  registerCompiler.checkHistoryTree(ordinaryTree, historyRequired);
  const parentTree = registerTree(git, parentOid), tipTree = registerTree(git, tipOid);
  consumerMode.sameMode(parentTree, tipTree);
  const launchId = registerCandidate(registerTree(git, computeUniqueMergeBase(git, parentOid, tipOid)), tipTree);
  if (!parentTree.has(registerCompiler.STATE)) {
    registerContext(git, parentOid, { issueProofs: new Map(), pin: null });
    if (launchId || [...parentTree.keys()].some(p => p.toLowerCase().startsWith(registerCompiler.ROOT))) throw err('REGISTER_LANDING_UNAVAILABLE', 'bootstrap required before launch squash');
    return ordinary;
  }
  const authority = registerAuthority(git, [parentTree, tipTree]);
  const context = registerContext(git, parentOid, authority);
  const planned = registerCompiler.planRegisterTrain({ parentTree, tree: registerTree(git, ordinary.treeOid), parentSha: parentOid, tipSha: tipOid,
    legacy: context.legacy, issueProofs: authority.issueProofs, proofReader: registerProofReader(git), viewLabels: registerViewLabels, launchId, renumber: ordinary.renumber || null, historyRequired });
  validateTrainLaunch(parentTree, { ...planned, parentLegacy: context.legacy }, launchId, authority, registerProofReader(git));
  authority.recheck();
  let shadow = ordinary.shadow || null;
  const treeOid = writeRegisterTree(git, ordinary.treeOid, planned.files, parentOid, true,
    { tip: tipOid, capture: value => { shadow = value; } });
  return { ...ordinary, treeOid, shadow, renumber: planned.renumber,
    register: { differentPaths: planned.differentPaths } };
}

function verifyRegisterExecutionPlan(git, plan, head, branch) {
  registerLanding.verifyRegisterPlanPins({ plan, ...registerPlanFromGit(git, plan.parentSha, plan.candidates.map(c => c.branch)) });
  const planTree = registerTree(git, plan.parentSha), tips = plan.candidates.map(c => registerTree(git, c.tipSha));
  const authority = registerAuthority(git, [planTree, ...tips]);
  const combined = new Map(planTree);
  for (let i = 0; i < tips.length; i++) {
    const base = registerTree(git, computeUniqueMergeBase(git, plan.parentSha, plan.candidates[i].tipSha));
    if (registerCandidate(base, tips[i]) !== plan.candidates[i].launchId) throw err('REGISTER_PLAN_MOVED', 'candidate identity differs');
    for (const [p, e] of tips[i]) if (registerFragments.PREFIXES.some(prefix => p.startsWith(prefix))) {
      if (combined.has(p) && !registerFragments.bytesOf(combined.get(p)).equals(registerFragments.bytesOf(e))) throw err('FRAGMENT_IMMUTABLE', 'plan replaces an issued fragment');
      combined.set(p, e);
    }
  }
  if (plan.candidates.some(c => c.launchId !== null)) {
    const context = registerContext(git, plan.parentSha, authority);
    if (!context) throw err('REGISTER_LANDING_UNAVAILABLE', 'plan needs a separately bootstrapped base');
    const inputs = registerFragments.readFragmentInputs({ tree: combined, issueProofs: authority.issueProofs });
    if (!inputs.ok) throw err(inputs.diagnostics[0]?.code || 'REGISTER_FRAGMENT', 'invalid plan fragment inputs');
    registerLanding.planEntries({ tree: combined, parentSha: plan.parentSha, inputs,
      legacy: registerCompiler.readLegacy({ tree: combined, legacy: context.legacy }),
      candidates: plan.candidates.filter(c => c.launchId !== null).map(({ tipSha, launchId }) => ({ tipSha, launchId })) });
  }
  authority.recheck();
  if (git.raw(['merge-base', '--is-ancestor', plan.parentSha, head]).status !== 0) throw err('REGISTER_PLAN_MOVED', 'plan base is outside HEAD chain');
  const lines = head === plan.parentSha ? [] : git.strict(['rev-list', '--first-parent', '--reverse', '--parents', `${plan.parentSha}..${head}`]).trim().split('\n');
  let parent = plan.parentSha, count = 0, replay = null;
  const seen = new Set();
  for (const line of lines) {
    const [sha, ...parents] = line.split(' ');
    if (parents.length !== 1 || parents[0] !== parent) throw err('REGISTER_PLAN_MOVED', 'nonlinear plan parent chain');
    const message = git.strict(['log', '-1', '--format=%B', sha]);
    if (isIntegrationSubject(message.split('\n')[0])) {
      if (/(?:landed-tip|register-renumber)\s*:/i.test(message)) throw err('REGISTER_PLAN_MOVED', 'integration carries landing trailers');
      assertRegisterIntegration(git, parent, sha);
    } else {
      const c = plan.candidates[count], landed = readLanding(message);
      if (!c || !SQUASH_SUBJECT_RE.test(message.split('\n')[0]) || landed.reason || landed.form !== 'TRAILER' ||
          landed.branch !== c.branch || landed.tip !== c.tipSha) throw err('REGISTER_PLAN_MOVED', 'plan prefix differs from committed chain');
      const checked = verifySingleLandCommit(git, sha, parent, { seenBranches: seen, allowArchived: false });
      if (!checked.ok) throw err(checked.code, checked.detail);
      if (c.branch === branch) replay = sha;
      count++;
    }
    parent = sha;
  }
  if (replay) return { replay };
  if (plan.candidates[count]?.branch !== branch) throw err('REGISTER_PLAN_DEPENDENCY', 'squash must select the next unlanded plan candidate');
  return { candidate: plan.candidates[count] };
}

function registerBootstrap(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd()), git = attachGitMeta(repo, options.env || process.env, options.spawn);
    if (!SHA.test(options.parent || '') || !SHA.test(options.toolTip || '')) throw err('TRAIN-LAND-ARGS', 'bootstrap pins must be full SHA');
    assertCleanAndNoSequencer(git, repo);
    const parent = resolveCommitOid(git, 'HEAD');
    const approvalFile = path.resolve(repo, options.approval || '');
    const readApproval = () => {
      if (isProtectedPath(approvalFile, { mode: 'segment' }) ||
          /(?:^|[\\/])\.ai[\\/]runtime(?:[\\/]|$)/i.test(approvalFile)) throw err('REGISTER_BOOTSTRAP_AUTHORITY', 'approval must be an owner artifact outside disposable runtime');
      const r = require('../lib/path-safe.cjs').readFileGuarded(path.parse(approvalFile).root, approvalFile);
      if (!r.ok || r.bytes.length > 65536) throw err('REGISTER_BOOTSTRAP_AUTHORITY', 'approval must be a bounded guarded local owner artifact');
      const a = registerLanding.json(r.bytes);
      registerFragments.keys(a, ['schema', 'approvedBy', 'parentSha', 'toolSha'], [], 'REGISTER_BOOTSTRAP_AUTHORITY');
      if (a.schema !== 'register-bootstrap-approval/1' || !registerBootstrapOwners(registerTree(git, options.parent)).has(a.approvedBy) || a.parentSha !== options.parent || a.toolSha !== options.toolTip) throw err('REGISTER_BOOTSTRAP_AUTHORITY', 'operator approval does not match pinned bootstrap');
      return r.bytes;
    };
    const approval = readApproval();
    const parentTree = registerTree(git, parent), toolTree = registerTree(git, options.toolTip);
    const authority = registerAuthority(git, [parentTree]);
    if (parent !== options.parent) {
      const context = registerContext(git, parent, authority);
      if (!context || context.legacy.migrationSha !== options.parent) throw err('REGISTER_PLAN_MOVED', 'bootstrap parent moved');
      // A retry proves the bootstrap is the first commit after the approved parent.
      const chain = git.strict(['rev-list', '--first-parent', '--reverse', `${options.parent}..${parent}`]).trim().split('\n');
      return { ok: true, commit: chain[0], replay: true, generated: [] };
    }
    // The operator pins the certified tool. Executed local modules must match it,
    // and the bootstrap parent must already contain the same executable code.
    const verifyTool = () => {
      const sourceRoot = path.resolve(__dirname, '..', '..', '..');
      const loaded = new Set([__filename, ...Object.keys(require.cache)].filter(file =>
        file.startsWith(path.join(sourceRoot, '.ai', 'bin') + path.sep)));
      for (const file of loaded) {
        const p = path.relative(sourceRoot, file).split(path.sep).join('/'), e = toolTree.get(p), old = parentTree.get(p);
        const local = require('../lib/path-safe.cjs').readFileGuarded(repo, path.join(repo, p));
        if (!e || !old || !local.ok || e.mode !== '100644' || old.mode !== e.mode || !registerFragments.bytesOf(e).equals(local.bytes) ||
            !registerFragments.bytesOf(e).equals(registerFragments.bytesOf(old)) || !registerFragments.bytesOf(e).equals(fs.readFileSync(file))) {
          throw err('REGISTER_BOOTSTRAP_TOOL', `executed module differs from the certified pin or parent: ${p}`);
        }
      }
    };
    verifyTool();
    const seed = registerCompiler.bootstrapRegister({ parentTree, parentSha: parent, issueProofs: authority.issueProofs,
      proofReader: registerProofReader(git), viewLabels: registerViewLabels, historyRequired: registerHistoryRequired(git, [parentTree]) });
    const tree = writeRegisterTree(git, parent, seed.files, parent);
    const commit = git.strict(['commit-tree', tree, '-p', parent, '-m', `register bootstrap from ${parent}\n`], 'REGISTER_BOOTSTRAP_INVALID').trim();
    if (!SHA.test(commit)) throw err('REGISTER_BOOTSTRAP_INVALID', 'invalid bootstrap commit');
    registerContext(git, commit, authority);
    verifyTool();
    assertCleanAndNoSequencer(git, repo);
    authority.recheck();
    if (resolveCommitOid(git, 'HEAD') !== parent || !approval.equals(readApproval())) throw err('REGISTER_PLAN_MOVED', 'bootstrap pins or approval moved');
    const sym = git.raw(['symbolic-ref', '-q', 'HEAD']), target = sym.status === 0 ? String(sym.stdout).trim() : null;
    const checkout = prepareCheckout(git, parent, tree, 'bootstrap', 'TRAIN-LAND-GIT');
    let checkingOut = false, checkedOut = false;
    try {
      checkingOut = true;
      checkout(); checkedOut = true;
      if (target) git.strict(['update-ref', target, commit, parent]);
      else git.strict(['update-ref', '--no-deref', 'HEAD', commit, parent]);
    } catch (e) {
      // A failure after the checkout began resets nothing (see leftAsIs).
      if (checkingOut) e.detail = `${e.detail || e.message}; ${leftAsIs(git, parent, tree, 'bootstrap', checkedOut)}`;
      throw e;
    }
    return { ok: true, commit, tree, generated: [] };
  } catch (e) { return failResult(e.code || 'REGISTER_BOOTSTRAP_INVALID', e.detail || e.message); }
}
function checkConsumerOpenPackages(git, parentSha, tree, packages, { livePins = false } = {}) {
  const C = registerCompiler, F = registerFragments;
  if (!Array.isArray(packages) || new Set(packages.map(p => p?.branch)).size !== packages.length) throw err('REGISTER_LEGACY_PACKAGE', 'duplicate or missing package inventory');
  for (const p of packages) {
    F.keys(p, ['branch', 'tipSha'], [], 'REGISTER_LEGACY_PACKAGE');
    validateBranchName(p.branch, git);
    if (!SHA.test(p.tipSha) || livePins && resolveCommitOid(git, `refs/heads/${p.branch}`) !== p.tipSha) throw err('REGISTER_PLAN_MOVED', 'open package inventory moved');
    const base = computeUniqueMergeBase(git, parentSha, p.tipSha), tip = registerTree(git, p.tipSha);
    consumerMode.sameMode(tree, tip);
    const changed = git.strict(['diff', '--name-only', '-z', base, p.tipSha, '--']).split('\0');
    if (changed.some(name => F.COMPILED.includes(name) || name.toLowerCase().startsWith(C.ROOT))) throw err('REGISTER_LEGACY_PACKAGE', 'convert and recertify the pinned legacy package');
  }
}
function consumerActivationReady(git, parentSha, context, approval, { livePins = false } = {}) {
  const C = registerCompiler, F = registerFragments;
  const q = consumerMode.qualification(context.tree, approval.qualification);
  const ready = registerLanding.shadowReadiness({ raw: C.bytesAt(context.tree, C.SHADOW), transitions: context.shadowTransitions });
  if (!ready.shadowReady) throw err('REGISTER_SHADOW_NOT_READY', 'verified compiler streak or coverage is incomplete');
  const historical = C.readJson(context.tree, q.historical.path), triples = new Set();
  if (historical.schema !== 'register-historical/1' || !Array.isArray(historical.records)) throw err('REGISTER_MODE_QUALIFICATION', 'historical corpus is unavailable');
  const roundtrip = (sha, pins) => {
    if (!SHA.test(sha)) throw err('REGISTER_MODE_QUALIFICATION', 'historical source is not pinned');
    const source = registerTree(git, sha), views = new Map(F.COMPILED.map(p => [p, source.get(p)]));
    if (pins && !F.COMPILED.every(p => F.digest(C.bytesAt(source, p)) === pins[p])) throw err('REGISTER_MODE_QUALIFICATION', 'historical view pin differs');
    const seed = C.exportLegacy({ tree: views, sourceSha: sha, viewLabels: registerViewLabels, historical: true });
    const input = { tree: new Map([...views, ...seed.files, [F.LANDING, C.entry(Buffer.alloc(0))]]), legacy: seed, viewLabels: registerViewLabels };
    const compiled = C.compileHistorical(input);
    if (!F.COMPILED.every(p => compiled.outputs.get(p).equals(C.bytesAt(source, p)))) throw err('MIGRATION_BYTES', 'historical roundtrip differs');
    return { input, source, seed };
  };
  for (const record of historical.records) {
    if (!SHA.test(record.sha) || !SHA.test(record.parentSha) || git.strict(['rev-parse', record.sha + '^']).trim() !== record.parentSha) throw err('REGISTER_MODE_QUALIFICATION', 'historical parent pin differs');
    const old = roundtrip(record.parentSha, record.parentViews), current = roundtrip(record.sha, record.views);
    const triple = F.digest(Buffer.from(F.COMPILED.map(p => F.digest(C.bytesAt(current.source, p))).join('\n')));
    triples.add(triple);
    const delta = C.planLegacyDelta({ legacy: C.readLegacy(old.input), parentSha: record.parentSha, tipSha: record.sha,
      process: C.bytesAt(current.source, F.COMPILED[0]), open: C.bytesAt(current.source, F.COMPILED[1]), historical: true });
    old.input.tree.set(delta.path, C.entry(delta.bytes));
    old.input.legacy = { ...old.input.legacy, transitions: [delta.transition], verifyDelta: (t, d) => isDeepStrictEqual(t, delta.transition) && isDeepStrictEqual(d, delta.value) };
    const replay = C.compileHistorical(old.input);
    if (!F.COMPILED.every(p => replay.outputs.get(p).equals(C.bytesAt(current.source, p)))) throw err('MIGRATION_BYTES', 'historical replay differs');
  }
  if (triples.size < 20) throw err('REGISTER_MODE_QUALIFICATION', 'historical corpus needs twenty distinct triples');
  const migration = roundtrip(context.legacy.migrationSha);
  if (!q.migration.every((r, i) => r.actual === F.digest(C.bytesAt(migration.source, F.COMPILED[i])))) throw err('MIGRATION_BYTES', 'migration qualification differs');
  const shadow = require('../lib/register-consumers.cjs').shadowCorpus({ repo: git.cwd, targetSha: parentSha, paths: q.consumerReports });
  if (shadow.unexplained !== 0 || !shadow.records.some(r => r.typed.length)) throw err('REGISTER_CONSUMER_SHADOW', 'consumer shadow has unexplained differences or no claims');
  checkConsumerOpenPackages(git, parentSha, context.tree, q.openPackages, { livePins });
  const compiled = C.compileRegister({ tree: context.tree, legacy: context.legacy,
    issueProofs: registerAuthority(git, [context.tree]).issueProofs, proofReader: registerProofReader(git),
    schemaState: 'active', viewLabels: registerViewLabels, historyRequired: registerHistoryRequired(git, [context.tree]) });
  if (!compiled.ok || !F.COMPILED.every(p => compiled.outputs.get(p).equals(C.bytesAt(context.tree, p)))) throw err('REGISTER_PARENT_DRIFT', 'compiled views differ at cut-over');
  if (q.farm.some(r => r.inputDigest !== compiled.inputDigest || !isDeepStrictEqual(r.hashes,
    F.COMPILED.map(p => F.digest(compiled.outputs.get(p)))))) throw err('REGISTER_MODE_QUALIFICATION', 'two-host hashes do not describe this input');
  return shadow;
}
function verifyConsumerTransition(git, parentSha, resultSha, tree, context) {
  const rows = consumerMode.records(tree), record = rows.at(-1);
  if (!record || record.parentSha !== parentSha) throw err('REGISTER_MODE_HISTORY', 'mode transition is not pinned to its parent');
  const owners = registerBootstrapOwners(context.tree);
  consumerMode.approvalFor(context.tree, record.approval, parentSha, record.to, owners);
  if (record.to === 'active') consumerActivationReady(git, parentSha, context, record.approval);
  const expected = consumerMode.transition({ tree: context.tree, parentSha, to: record.to, approval: record.approval });
  sameRegisterFiles(expected.tree, tree, true);
  const changed = git.strict(['diff', '--name-only', '-z', parentSha, resultSha]).split('\0').filter(Boolean);
  if (changed.length !== expected.files.size || changed.some(p => !expected.files.has(p))) throw err('REGISTER_MODE_HISTORY', 'mode transition changes unrelated files');
}
function registerConsumerMode(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd()), git = attachGitMeta(repo, options.env || process.env, options.spawn);
    if (!SHA.test(options.parent || '') || !SHA.test(options.toolTip || '') || !consumerMode.MODES.includes(options.to)) throw err('TRAIN-LAND-ARGS', 'consumer transition needs pinned parent/tool and target mode');
    assertCleanAndNoSequencer(git, repo);
    const approvalFile = path.resolve(repo, options.approval || '');
    const readApproval = () => {
      if (isProtectedPath(approvalFile, { mode: 'segment' }) ||
          /(?:^|[\\/])\.ai[\\/]runtime(?:[\\/]|$)/i.test(approvalFile)) throw err('REGISTER_MODE_AUTHORITY', 'approval must be a durable local owner artifact');
      const r = require('../lib/path-safe.cjs').readFileGuarded(path.parse(approvalFile).root, approvalFile);
      if (!r.ok || r.bytes.length > 65536) throw err('REGISTER_MODE_AUTHORITY', 'approval must be a bounded regular file');
      return r.bytes;
    };
    const approvalBytes = readApproval(), approval = registerLanding.json(approvalBytes);
    const approvedTree = registerTree(git, options.parent);
    consumerMode.approvalFor(approvedTree, approval, options.parent, options.to, registerBootstrapOwners(approvedTree));
    if (approval.toolSha !== options.toolTip) throw err('REGISTER_MODE_AUTHORITY', 'tool pin differs from owner approval');
    const head = resolveCommitOid(git, 'HEAD'), tree = registerTree(git, head), authority = registerAuthority(git, [tree]);
    const context = registerContext(git, head, authority);
    if (!context) throw err('REGISTER_LANDING_UNAVAILABLE', 'verified bootstrap required');
    if (head !== options.parent) {
      // Only an exact prior transition at HEAD is an idempotent retry.
      const parents = git.strict(['rev-list', '--parents', '-1', head]).trim().split(' ');
      const record = consumerMode.records(tree).at(-1);
      if (parents.length !== 2 || parents[1] !== options.parent || record?.to !== options.to ||
          !isDeepStrictEqual(record.approval, approval)) throw err('REGISTER_PLAN_MOVED', 'approved parent moved');
      authority.recheck();
      if (resolveCommitOid(git, 'HEAD') !== head || !approvalBytes.equals(readApproval())) throw err('REGISTER_PLAN_MOVED', 'retry input moved');
      return { ok: true, commit: head, replay: true, mode: options.to };
    }
    if (options.to === 'active') consumerActivationReady(git, head, context, approval, { livePins: true });
    const toolTree = registerTree(git, options.toolTip);
    const verifyTool = () => {
      const sourceRoot = path.resolve(__dirname, '../../..');
      for (const file of new Set([__filename, ...Object.keys(require.cache)].filter(f => f.startsWith(path.join(sourceRoot, '.ai', 'bin') + path.sep)))) {
        const p = path.relative(sourceRoot, file).split(path.sep).join('/'), pinned = toolTree.get(p), installed = tree.get(p);
        const read = require('../lib/path-safe.cjs').readFileGuarded(repo, path.join(repo, p));
        if (!pinned || !installed || pinned.mode !== '100644' || installed.mode !== '100644' || !read.ok ||
            !registerFragments.bytesOf(pinned).equals(registerFragments.bytesOf(installed)) ||
            !registerFragments.bytesOf(pinned).equals(read.bytes) || !read.bytes.equals(fs.readFileSync(file))) throw err('REGISTER_MODE_TOOL', 'executed code differs from the owner pin');
      }
    };
    verifyTool();
    const next = consumerMode.transition({ tree, parentSha: head, to: options.to, approval });
    const oid = writeRegisterTree(git, head, next.files, head);
    const commit = git.strict(['commit-tree', oid, '-p', head, '-m', `register consumers ${options.to} from ${head}\n`]).trim();
    registerContext(git, commit, authority);
    verifyTool(); authority.recheck(); assertCleanAndNoSequencer(git, repo);
    if (resolveCommitOid(git, 'HEAD') !== head || !approvalBytes.equals(readApproval())) throw err('REGISTER_PLAN_MOVED', 'transition input moved');
    if (options.to === 'active') consumerActivationReady(git, head, context, approval, { livePins: true });
    const symbolic = git.raw(['symbolic-ref', '-q', 'HEAD']);
    if (symbolic.error || ![0, 1].includes(symbolic.status)) throw err('REGISTER_PLAN_MOVED', 'cannot pin target ref');
    const target = symbolic.status === 0 ? String(symbolic.stdout).trim() : null;
    let checkedOut = false;
    try {
      git.strict(['read-tree', '--reset', '-u', oid]); checkedOut = true;
      if (target) git.strict(['update-ref', target, commit, head]);
      else git.strict(['update-ref', '--no-deref', 'HEAD', commit, head]);
    } catch (e) {
      if (checkedOut && resolveCommitOid(git, 'HEAD') === head) git.raw(['read-tree', '--reset', '-u', head]);
      throw e;
    }
    return { ok: true, commit, mode: options.to, replay: false };
  } catch (e) { return failResult(e.code || 'REGISTER_MODE_INVALID', e.detail || e.message); }
}
function registerReadiness(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd()), git = attachGitMeta(repo, options.env || process.env, options.spawn);
    const ref = options.head || 'HEAD', head = resolveCommitOid(git, ref);
    const authority = registerAuthority(git, [registerTree(git, head)]), context = registerContext(git, head, authority);
    if (!context) throw err('REGISTER_LANDING_UNAVAILABLE', 'register has not been bootstrapped');
    const readiness = registerLanding.shadowReadiness({ raw: registerCompiler.bytesAt(context.tree, registerCompiler.SHADOW), transitions: context.shadowTransitions });
    authority.recheck();
    if (resolveCommitOid(git, ref) !== head) throw err('REGISTER_PLAN_MOVED', 'readiness head moved');
    return { ok: true, head, mode: consumerMode.modeOf(context.tree), ...readiness };
  } catch (e) { return failResult(e.code || 'REGISTER_INPUT', e.detail || e.message); }
}
function readRegisterSnapshot({ repo = process.cwd(), ref, env = process.env }) {
  const git = attachGitMeta(path.resolve(repo), env), head = resolveCommitOid(git, ref);
  const tree = registerTree(git, head), authority = registerAuthority(git, [tree]), context = registerContext(git, head, authority);
  if (!context) throw err('REGISTER_LANDING_UNAVAILABLE', 'active snapshot requires verified bootstrap history');
  authority.recheck();
  return { tree, legacy: context.legacy, issueProofs: authority.issueProofs, proofReader: registerProofReader(git), schemaState: 'active',
    historyRequired: registerHistoryRequired(git, [tree]) };
}
function readRegisterPackageSnapshot({ repo = process.cwd(), ref, env = process.env }) {
  const git = attachGitMeta(path.resolve(repo), env), head = resolveCommitOid(git, ref);
  const tree = registerTree(git, head), manifest = registerCompiler.readJson(tree, MANIFEST_PATH);
  if (typeof manifest.integrationBranch !== 'string' || !BRANCH_RE.test(manifest.integrationBranch)) throw err('REGISTER_BASE_UNKNOWN', 'candidate has no integration line');
  let line = null;
  for (const name of [`refs/remotes/origin/${manifest.integrationBranch}`, `refs/heads/${manifest.integrationBranch}`]) {
    const r = git.raw(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]);
    if (!r.error && r.status === 0 && SHA.test(String(r.stdout).trim())) { line = String(r.stdout).trim(); break; }
    if (r.error || r.status !== 1) throw err('REGISTER_BASE_UNKNOWN', 'cannot resolve integration line');
  }
  if (!line) throw err('REGISTER_BASE_UNKNOWN', 'candidate has no integration line');
  const baseSha = computeUniqueMergeBase(git, head, line), baseTree = registerTree(git, baseSha), lineTree = registerTree(git, line);
  consumerMode.sameMode(lineTree, tree);
  const authority = registerAuthority(git, [lineTree, tree]), context = registerContext(git, line, authority);
  if (!context) throw err('REGISTER_LANDING_UNAVAILABLE', 'candidate requires verified integration history');
  const launchId = registerCandidate(baseTree, tree);
  const blocked = registerFragments.checkPackageWrites({ baseTree, tree });
  if (blocked.length) throw err(blocked[0].code, 'package edits train-owned register data');
  // A package must rebase after mode/landing changes. Its train-owned bytes
  // cannot be silently replaced by a newer line while checking its citations.
  sameRegisterFiles(lineTree, tree, true);
  authority.recheck();
  if (resolveCommitOid(git, ref) !== head) throw err('REGISTER_PLAN_MOVED', 'candidate moved');
  const packageId = launchId ? registerFragments.readLaunch(registerFragments.bytesOf(tree.get(registerFragments.PREFIXES[0] + launchId + '.json')),
    registerFragments.PREFIXES[0] + launchId + '.json').packageId : null;
  return { tree, legacy: context.legacy, issueProofs: registerCompiler.scopedProofs(tree, authority.issueProofs),
    proofReader: registerProofReader(git), schemaState: 'active', historyRequired: registerHistoryRequired(git, [tree]),
    registerPackage: { sha: head, baseSha, tree, baseTree, packageId, launchId } };
}

function legacyRenumberReceipt(git, parent, tip) {
  // Missing maps are grandfathered only when BOTH recorded inputs actually
  // contain the older train tool. An absent tool is unknown, never legacy.
  const tool = '.ai/bin/ops-tools/train-land.cjs';
  return [parent, tip].every(ref => git.strict(['ls-tree', ref, '--', tool]).trim() &&
    !git.strict(['show', `${ref}:${tool}`]).includes(RENUMBER_CONTRACT));
}

// Run against the final tree, even on a clean text merge or without generators.
function validateMergedRegister(git, tree) {
  if (!git.strict(['ls-tree', tree, '--', REGISTER_PATH]).trim()) return;
  const text = git.strict(['show', `${tree}:${REGISTER_PATH}`]);
  const rows = parseRegisterRows(text).rows;
  const proposed = rows.filter(r => r.line.split('|').map(c => c.trim())[9] === 'proposed');
  if (!proposed.length) return;
  let register;
  try { register = parseJsonUnique(git.strict(['show', `${tree}:${OPEN_REGISTER_PATH}`])); }
  catch { throw err('TRAIN-LAND-PROCESS-COVERAGE', 'missing or invalid open register'); }
  for (const row of proposed) {
    const matching = (register.items || []).filter(item => item.sourceKey === 'PROC' && item.sourceIds?.includes(`PROC:${row.id}`));
    if (matching.length !== 1) throw err('TRAIN-LAND-PROCESS-COVERAGE', `${row.id} requires exactly one PROC item`);
  }
}

function nonMechanicalConflict(relPath) {
  return `non-mechanical conflict in ${relPath}; the landing rebuilds only generated files and moves only same-name review records: ${generated.FIX}`;
}
function platformAutoSkipped(reason) {
  return err('TRAIN-LAND-CONFLICT', `${nonMechanicalConflict(PLATFORM_PATH)}\nplatform auto-resolution skipped: ${reason}`);
}

// The conflict marker lines the landed tree holds and the train does not (lib/conflict-markers.cjs), looked for in every squash and
// its forecast; binary files and the files the landing rebuilds are left out. verify does not ask, so a landed commit keeps its answer.
function landedMarkers(git, train, { treeOid, generated: rebuilt = [], resolved }, mode) {
  const names = new Set(git.strict(['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--diff-filter=AMT', train, treeOid]).split('\0').filter(Boolean));
  for (const name of [...rebuilt, ...(resolved?.rebuilt || [])]) names.delete(name);
  const files = conflictFiles({ git: git.raw, tree: treeOid, base: train, names })
    .map(name => { const safe = packageRisk.normalisePath(name); return safe.ok ? safe.path : '[invalid-path]'; });
  const problem = files.length ? `${files.length} landed file(s) hold a conflict marker line the train does not: ${files.slice(0, 10).join(', ')}` : null;
  if (problem && mode === 'refuse') throw err('TRAIN-LAND-CONFLICT-MARKERS', `${problem}; resolve the merge in the branch, commit it and give the head to its readers again`);
  return { files, problem, note: `Conflict markers: ${problem ? `WARNING ${problem}` : 'none'} (landed files read ${names.size}, mode ${mode})` };
}

// Shared deterministic tree computation used by BOTH squash and verify!
function computeLegacySquashTree(git, mergeBaseOid, parentOid, tipOid, { purpose = 'train-squash', prove = false } = {}) {
  if (!['train-squash', 'author-merge'].includes(purpose)) throw err('REGISTER_PURPOSE', 'explicit computation purpose required');
  // Preserve the train's writer boundary before inspecting any shadow state.
  const source = purpose === 'author-merge' ? parentOid : tipOid;
  const owned = git.strict(['diff', '--name-only', '-z', '--no-renames', mergeBaseOid, source, '--'])
    .split('\0').filter(p => p.toLowerCase().startsWith('docs/ops/register/'));
  if (owned.length) throw err('REGISTER_LANDING_WRITER', `package edits train-owned path ${owned[0]}`);
  const shadowPath = 'docs/ops/INDEX-SHADOW.jsonl';
  // A package cannot forge train observations, including deleting the stream.
  const streamChanged = git.strict(['diff', '--name-only', mergeBaseOid, tipOid, '--', shadowPath]).trim();
  const bootstrap = !git.strict(['ls-tree', '-z', mergeBaseOid, '--', shadowPath]) &&
    git.strict(['ls-tree', '-z', tipOid, '--', shadowPath]) && !git.strict(['show', `${tipOid}:${shadowPath}`]);
  if (streamChanged && !bootstrap && purpose !== 'author-merge') {
    throw err('TRAIN-LAND-CONFLICT', 'package changed train-owned observation stream');
  }
  const deferShadow = purpose === 'train-squash' && Boolean(git.strict(['ls-tree', parentOid, '--', registerCompiler.STATE]).trim());
  const regenerate = generated.active(git, parentOid, tipOid);
  const r = git.raw(['-c', 'merge.conflictStyle=merge', '-c', 'merge.renormalize=false', 'merge-tree', '--write-tree', '-z', '--no-messages', `--merge-base=${mergeBaseOid}`, parentOid, tipOid]);
  if (r.error || (r.status !== 0 && r.status !== 1)) {
    throw err('TRAIN-LAND-GIT', `git merge-tree failed (${r.status})`);
  }
  let automatic;
  try { automatic = resolvers.parseMergeTree(String(r.stdout || ''), r.status); }
  catch (e) { throw err('TRAIN-LAND-GIT', e.message); }
  const { tree: treeOid, conflicts } = automatic;
  const platformStages = conflicts.get(PLATFORM_PATH);
  // The epoch is set here only beside files a generator owns; each of them still passes its own rule in the loop below.
  const beside = platformStages && [...conflicts.keys()].find(p => p !== PLATFORM_PATH && !generated.PATHS.has(p) && !generated.derivedStage(p));
  if (beside) throw platformAutoSkipped(`platform auto-resolution requires exactly one conflicted file beside the files the landing rebuilds; first other file: ${beside}`);
  // Every call site passes the fork point of parentOid/tipOid as mergeBaseOid
  // (finding 11.105.3); a separate register base no longer exists.
  const registerBase = mergeBaseOid;
  const registerChanged = ref => git.strict(['diff', '--name-only', registerBase, ref, '--', OPEN_REGISTER_PATH, REGISTER_PATH]).length > 0;
  const processChanged = ref => git.strict(['diff', '--name-only', registerBase, ref, '--', REGISTER_PATH]).length > 0;
  const bothRegisters = registerChanged(parentOid) && registerChanged(tipOid);
  const union = regenerate && (conflicts.has(OPEN_REGISTER_PATH) || (bothRegisters && (processChanged(parentOid) || processChanged(tipOid))));
  const checkRegister = regenerate && !union && (registerChanged(parentOid) || registerChanged(tipOid));
  const validateRegister = registerChanged(parentOid) || registerChanged(tipOid);
  if (r.status === 0 && !regenerate) {
    if (validateRegister) validateMergedRegister(git, treeOid);
    return { treeOid, conflicts: [] };
  }
  const updates = [], derivedConflicts = [], moved = [];
  for (const [relPath, stages] of conflicts.entries()) {
    const regular = [...stages.values()].every(s => s.mode === '100644');
    if (relPath === PLATFORM_PATH) {
      if (!regular || ![1, 2, 3].every(stage => stages.has(stage))) {
        throw platformAutoSkipped('platform auto-resolution requires three regular file stages');
      }
      // Seed only the private index; the fingerprint is computed after every generator has finished.
      updates.push({ path: relPath, mode: '100644', oid: stages.get(2).oid });
      continue;
    }
    // A record of the same name written on both sides: the train copy stays, the branch copy moves to its seat name.
    if (regenerate && generated.isRecord(relPath) && !stages.has(1) && stages.has(2) && stages.has(3) && regular) {
      const theirs = stages.get(3).oid;
      moved.push({ from: relPath, to: generated.recordTarget(relPath, git.strict(['cat-file', 'blob', theirs], 'TRAIN-LAND-GIT', { buffer: true }), theirs), oid: theirs });
      updates.push({ path: relPath, mode: '100644', oid: stages.get(2).oid });
      continue;
    }
    // Any other output the derived registry names is rebuilt by its owning generator on the merged tree.
    if (regenerate && generated.derivedStage(relPath) && stages.has(2) && stages.has(3) && regular) {
      derivedConflicts.push({ path: relPath, ours: stages.get(2).oid, theirs: stages.get(3).oid });
      updates.push({ path: relPath, mode: '100644', oid: stages.get(2).oid });
      continue;
    }
    if (!MECHANICAL_PATHS.has(relPath) && !(regenerate && generated.PATHS.has(relPath)) && !(union && relPath === OPEN_REGISTER_PATH)) {
      throw err('TRAIN-LAND-CONFLICT', nonMechanicalConflict(relPath));
    }
    const s1 = stages.get(1), s2 = stages.get(2), s3 = stages.get(3);
    if (regenerate && generated.PATHS.has(relPath) && relPath !== generated.PINS_PATH && relPath !== generated.CITATIONS_PATH) {
      // Pure projections have no hand-written bytes: add/add and delete/modify
      // are equally rebuildable. Linked/executable outputs still refuse.
      if ([...stages.values()].some(s => s.mode !== '100644')) {
        throw err('TRAIN-LAND-CONFLICT', `mode conflict on generated path ${relPath}`);
      }
      updates.push({ path: relPath, mode: '100644', oid: (s2 || s3).oid });
      continue;
    }
    // All 3 stages must exist as regular non-executable files (100644): any delete/modify, add/add mode mismatch, symlink or submodule refuses!
    if (!s1 || !s2 || !s3 || s1.mode !== '100644' || s2.mode !== '100644' || s3.mode !== '100644') {
      throw err('TRAIN-LAND-CONFLICT', `delete/modify or mode conflict on mechanical path ${relPath}`);
    }
    if (union && [OPEN_REGISTER_PATH, REGISTER_PATH].includes(relPath)) {
      updates.push({ path: relPath, mode: '100644', oid: s2.oid });
      continue;
    }
    let resolvedBuf;
    if (SNAPSHOT_PATHS.has(relPath)) {
      updates.push({ path: relPath, mode: '100644', oid: s2.oid });
      continue;
    }
    const bBuf = git.strict(['cat-file', 'blob', s1.oid], 'TRAIN-LAND-GIT', { buffer: true });
    const oBuf = git.strict(['cat-file', 'blob', s2.oid], 'TRAIN-LAND-GIT', { buffer: true });
    const tBuf = git.strict(['cat-file', 'blob', s3.oid], 'TRAIN-LAND-GIT', { buffer: true });
    const resolve = (fn, ...args) => {
      try { return fn(...args); }
      catch (e) { throw err('TRAIN-LAND-CONFLICT', relPath + ': ' + e.message); }
    };
    // Stage 2 is the train in squash and the package in an author merge.
    const inputs = purpose === 'author-merge' ? [bBuf, oBuf, tBuf] : [bBuf, tBuf, oBuf];
    if (regenerate && relPath === generated.PINS_PATH) resolvedBuf = resolve(resolvers.pins, ...inputs);
    else if (regenerate && relPath === generated.CITATIONS_PATH) resolvedBuf = resolve(resolvers.citationRows, ...inputs);
    else if (relPath === MANIFEST_PATH) resolvedBuf = resolve(resolvers.manifest, ...inputs);
    else if (relPath === REGISTER_PATH) {
      for (const input of [bBuf, tBuf, oBuf]) parseRegisterRows(input);
      resolvedBuf = resolve(resolvers.processRows, ...inputs);
    } else if (relPath === SPEC_PATH) {
      const marked = git.strict(['show', treeOid + ':' + relPath], 'TRAIN-LAND-GIT', { buffer: true });
      resolvedBuf = resolve(resolvers.specCitations, marked, purpose === 'author-merge' ? 'second' : 'first');
    }
    else throw err('TRAIN-LAND-CONFLICT', `unhandled conflict path ${relPath}`);

    const blobOid = git.strict(['hash-object', '-w', '--stdin'], 'TRAIN-LAND-GIT', { input: resolvedBuf }).trim();
    if (!OBJECT_ID.test(blobOid)) throw err('TRAIN-LAND-GIT', 'invalid blob OID from hash-object');
    updates.push({ path: relPath, mode: '100644', oid: blobOid });
  }

  // Construct exact resolved tree in a temporary Git index file without touching the repository's live index or working tree!
  const gitDir = path.resolve(git.cwd, git.strict(['rev-parse', '--git-dir']).trim());
  const tmpIndex = path.join(gitDir, `train-land-idx-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`);
  try {
    const idxGit = makeGitWithIndex(git, tmpIndex);
    idxGit(['read-tree', treeOid]);
    for (const u of updates) {
      idxGit(['update-index', '--cacheinfo', `${u.mode},${u.oid},${u.path}`]);
    }
    for (const m of moved) {
      // The seat name must be free on the merged tree (or already hold the same bytes) and unique in this landing.
      const held = git.strict(['ls-tree', '-z', treeOid, '--', m.to]);
      if ((held && !held.includes(` ${m.oid}\t`)) || moved.filter(x => x.to === m.to).length !== 1 || conflicts.has(m.to)) {
        throw err('TRAIN-LAND-CONFLICT', `record ${m.from}: its seat name ${m.to} is taken; rename the branch copy of the record in the branch`);
      }
      idxGit(['update-index', '--add', '--cacheinfo', `100644,${m.oid},${m.to}`]);
    }
    let finalTree = idxGit(['write-tree']).trim();
    if (!OBJECT_ID.test(finalTree)) throw err('TRAIN-LAND-GIT', 'write-tree returned invalid OID');
    let rebuilt = [];
    let notRewritten = [];
    let renumber = null;
    let shadow = null;
    if (regenerate) {
      const result = generated.rebuild(git, finalTree, parentOid, { union: union ? { base: registerBase, tip: tipOid } : null, checkRegister,
        shadow: purpose === 'author-merge' || deferShadow ? null : { tip: tipOid }, conflicted: derivedConflicts,
        prove: prove ? [...conflicts.keys()].filter(p => generated.PATHS.has(p)) : [] });
      for (const u of result.updates || []) idxGit(['update-index', '--cacheinfo', `${u.mode},${u.oid},${u.path}`]);
      finalTree = idxGit(['write-tree']).trim();
      rebuilt = result.generated;
      notRewritten = result.notRewritten || [];
      shadow = result.shadow || null;
      const packages = (result.packages || []).filter(p => !p.canonical).map(p => ({ commit: p.commit,
        ids: Object.fromEntries(Object.entries(p.ids).filter(([from, to]) => from !== to)) })).filter(p => Object.keys(p.ids).length);
      if (packages.length) renumber = { version: 1, packages, notRewritten };
    }
    let platform = null;
    if (platformStages) {
      if (!fs.existsSync(PLATFORM_MODULE)) throw platformAutoSkipped('source platform fingerprint tool unavailable');
      const inputs = [1, 2, 3].map(stage => git.strict(['cat-file', 'blob', platformStages.get(stage).oid], 'TRAIN-LAND-GIT', { buffer: true }));
      const snapshot = registerTree(git, finalTree);
      let file;
      try {
        file = require(PLATFORM_MODULE).resolveConflict(...inputs, name => {
          const entry = snapshot.get(name);
          return entry ? { mode: entry.mode, bytes: registerFragments.bytesOf(entry) } : null;
        });
      } catch (e) { throw platformAutoSkipped(`platform auto-resolution refused: ${e.message}`); }
      const oid = git.strict(['hash-object', '-w', '--stdin'], 'TRAIN-LAND-GIT', { input: Buffer.from(JSON.stringify(file, null, 2) + '\n') }).trim();
      if (!OBJECT_ID.test(oid)) throw err('TRAIN-LAND-GIT', 'invalid platform blob OID');
      idxGit(['update-index', '--cacheinfo', `100644,${oid},${PLATFORM_PATH}`]);
      finalTree = idxGit(['write-tree']).trim();
      if (!OBJECT_ID.test(finalTree)) throw err('TRAIN-LAND-GIT', 'invalid platform tree OID');
      platform = { epoch: file.epoch, fingerprint: file.fingerprint };
    }
    if (validateRegister) validateMergedRegister(git, finalTree);
    const resolved = { rebuilt: [...conflicts.keys()].filter(p => generated.PATHS.has(p) || derivedConflicts.some(c => c.path === p)).sort(),
      moved: moved.map(({ from, to }) => ({ from, to })), ...(conflicts.has(SPEC_PATH) ? { spec: SPEC_PATH } : {}), ...(platform ? { platform } : {}) };
    return { treeOid: finalTree, conflicts: [...conflicts.keys()].sort(), generated: rebuilt, notRewritten, renumber, shadow, resolved };
  } finally {
    try { fs.unlinkSync(tmpIndex); } catch { /* ignore absent temp index */ }
  }
}

function makeGitWithIndex(git, indexFile) {
  return (args, input) => {
    const r = spawnSync('git', ['-c', 'core.hooksPath=disabled-hooks', '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', ...args], {
      cwd: git.cwd,
      encoding: 'utf8',
      input,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_BUFFER,
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: require('../repo-paths.cjs').closedGitEnv(git.safeEnv, { GIT_INDEX_FILE: indexFile }),
    });
    if (r.error || r.status !== 0) {
      throw err('TRAIN-LAND-GIT', String(r.stderr || (r.error && r.error.message) || 'index operation failed').trim().split('\n')[0]);
    }
    return String(r.stdout || '');
  };
}

function attachGitMeta(cwd, env, spawn) {
  const g = makeGit(cwd, env, spawn);
  g.cwd = cwd;
  g.safeEnv = cleanGitEnv(env);
  return g;
}

// train: the head the candidate lands on; a green run of an earlier head with the same package content counts for it.
function candidateLandingInput(git, head, base, train, branch) {
  if (!git.cwd) throw err('LANDING_REPOSITORY_INVALID', 'landing requires a bound repository');
  const root = git.strict(['rev-parse', '--show-toplevel']).trim();
  return { root, head, tree: git.strict(['rev-parse', '--verify', `${head}^{tree}`]).trim(), base, train, branch, env: git.safeEnv };
}
function assertCandidateLanding(git, head, base, train, branch) {
  return landingFacts.assertLanding({ ...candidateLandingInput(git, head, base, train, branch), say: console.log });
}

// The farm facts of a branch as squash asks for them (the same base, train and candidate input), without any effect.
// train defaults to HEAD, the commit squash lands on; farmRoot and now are the reader seams of landing-facts.
function candidateFacts(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const env = options.env || process.env;
    const git = attachGitMeta(repo, env, options.spawn);
    const branch = validateBranchName(options.branch, git);
    const trainOid = resolveCommitOid(git, options.train || 'HEAD', 'TRAIN-LAND-HEAD');
    const baseRef = options.base || defaultBaseRef(repo, env);
    const baseOid = resolveCommitOid(git, baseRef, 'TRAIN-LAND-BASE');
    if (git.raw(['merge-base', '--is-ancestor', baseOid, trainOid]).status !== 0) {
      throw err('TRAIN-LAND-BASE', `base ${baseRef} (${baseOid.slice(0, 8)}) is not an ancestor of the train (${trainOid.slice(0, 8)})`);
    }
    const tipOid = resolveCommitOid(git, `refs/heads/${branch}`, 'TRAIN-LAND-BRANCH');
    const input = candidateLandingInput(git, tipOid, computeUniqueMergeBase(git, baseOid, tipOid), trainOid, branch);
    const facts = landingFacts.landingFacts({ ...input, farmRoot: options.farmRoot, now: options.now });
    return { ok: true, branch, tip: tipOid, train: trainOid, base: input.base, facts };
  } catch (e) {
    return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message);
  }
}

function projectExperience(git, parent, tree, admission) {
  if (!landingFacts.isSourceInstallation()) return tree;
  const file = findingToTest.EXPERIENCE;
  const prior = git.strict(['ls-tree', '-z', parent, '--', file]);
  if (!prior) {
    if (git.strict(['ls-tree', '-z', tree, '--', file])) {
      const seed = git.strict(['show', `${tree}:${file}`], undefined, { buffer: true });
      if (findingToTest.experience(seed).classes.length) findingToTest.refuse('negative experience: initialize the cutover with an empty projection');
    }
    return tree;
  }
  if (!admission?.findingTests || !Array.isArray(admission.findingTests.classes)) findingToTest.refuse('negative experience: re-land with the recorded finding checks');
  if (admission.findingTests.proved.some(proof => proof.test)) findingToTest.verifyLandedTests(admission.findingTests.proved, landingFacts.snapshot(git, tree));
  const bytes = git.strict(['show', `${parent}:${file}`], undefined, { buffer: true });
  const projected = findingToTest.experience(bytes, admission.findingTests.classes).bytes;
  const current = git.strict(['ls-tree', '-z', tree, '--', file]);
  if (current && Buffer.from(git.strict(['show', `${tree}:${file}`], undefined, { buffer: true })).equals(projected)) return tree;
  return writeRegisterTree(git, tree, new Map([[file, { mode: '100644', bytes: projected }]]), parent);
}

// The declared readings are chosen on the streams and the stamp of the first admission; on another history that choice proves nothing.
function assertSameHistory(first, second) {
  const of = admission => JSON.stringify(admission.findingTests?.history);
  if (of(first) !== of(second)) {
    findingToTest.refuse('reading history changed between the two admissions of this squash: repeat the squash against the new reading inventory');
  }
}

function recheckReadingHistory(git, admission, tip, parent) {
  const history = admission.findingTests?.history;
  if (history && findingToTest.historyStamp(git, history.streams, tip, parent) !== history.stamp) {
    findingToTest.refuse('reading history changed before landing: repeat admission against the new reading inventory');
  }
}

function resolveCommitOid(git, ref, code = 'TRAIN-LAND-REF') {
  validateRefToken(ref, 'ref');
  const r = git.raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]);
  const oid = String(r.stdout || '').trim();
  if (r.error || r.status !== 0 || !SHA.test(oid)) {
    throw err(code, `cannot resolve commit for ${ref}`);
  }
  return oid;
}

function defaultBaseRef(repo, env) {
  try {
    const cfg = load({ root: repo, cwd: repo, env });
    if (cfg && cfg.author && cfg.author.baseRef) return cfg.author.baseRef;
  } catch { /* fallback to manifest */ }
  try {
    const m = JSON.parse(fs.readFileSync(path.join(repo, MANIFEST_PATH), 'utf8'));
    if (typeof m.integrationBranch === 'string' && m.integrationBranch) return `origin/${m.integrationBranch}`;
  } catch { /* fallback */ }
  return 'origin/v2.0.0';
}

function integrationBranchOf(repo) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(repo, MANIFEST_PATH), 'utf8'));
    if (typeof m.integrationBranch === 'string' && BRANCH_RE.test(m.integrationBranch)) return m.integrationBranch;
  } catch { /* fallback */ }
  return 'v2.0.0';
}

function assertCleanAndNoSequencer(git, repo) {
  const gitDirRaw = git.strict(['rev-parse', '--git-dir'], 'TRAIN-LAND-GIT').trim();
  const gitDir = path.resolve(repo, gitDirRaw);
  for (const marker of SEQUENCER_MARKERS) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      throw err('TRAIN-LAND-SEQUENCER', `unfinished Git operation (${marker} present)`);
    }
  }
  const st = git.strict(['status', '--porcelain=v1', '-z', '--untracked-files=all'], 'TRAIN-LAND-GIT');
  if (st.length > 0) {
    throw err('TRAIN-LAND-DIRTY', 'working tree or index has uncommitted or untracked changes');
  }
}

function computeUniqueMergeBase(git, a, b) {
  const r = git.raw(['merge-base', '--all', a, b]);
  if (r.error || r.status !== 0) throw err('TRAIN-LAND-BASE', 'no common merge-base between base and tip');
  const bases = String(r.stdout || '').trim().split('\n').map(s => s.trim()).filter(Boolean);
  if (bases.length !== 1 || !SHA.test(bases[0])) {
    throw err('TRAIN-LAND-BASE', `expected unique merge-base, found ${bases.length}`);
  }
  return bases[0];
}

function preserveRouteState(repo, git, tree) {
  const file = path.join(repo, 'docs', 'ops', 'route-state.json');
  if (!fs.existsSync(file)) return;
  const incoming = git.strict(['show', `${tree}:docs/ops/route-state.json`], 'TRAIN-LAND-ROUTE-STATE');
  require('../../../tools/operator-knowledge/route-state.cjs').preserveForUpdate(file, incoming);
}

// Git on Windows walks a junction as a plain folder and writes through it, so a link inside the work tree would take a write of the checkout
// outside it. The checkout refuses where a path it creates, changes or deletes, or a folder of such a path, is a symbolic link, a junction or
// another reparse point: Node's lstat reports a junction as a symbolic link, and the real path of every folder must be its own place below the
// real work tree, which also refuses a mount point or another reparse point that redirects. A path the starting HEAD tracks as a symbolic link
// is Git's own entry: the checkout removes or replaces that link itself and never writes through it, and nothing below it is walked.
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin';
function linkGuard(top) {
  const realTop = realPath.realPathSync(top);
  const same = (a, b) => (FOLD_CASE ? a.toLowerCase() === b.toLowerCase() : a === b);
  // What sits at a path of the work tree: null when nothing does, else its lstat (device and inode as bigint) and why a write there could leave
  // the work tree (or null).
  const look = at => {
    const abs = path.join(top, ...at.split('/'));
    let st;
    try { st = fs.lstatSync(abs, { bigint: true }); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      return { st: null, problem: `it cannot be read (${e.code || 'no code'})` };
    }
    if (st.isSymbolicLink()) return { st, problem: 'it is a symbolic link, a junction or another reparse point' };
    if (!st.isDirectory()) return { st, problem: null };
    let real = null;
    try { real = realPath.realPathSync(abs); } catch { /* a folder whose real path cannot be read is never safe */ }
    return { st, problem: real !== null && same(real, path.join(realTop, ...at.split('/'))) ? null : 'its real path is not its place in the work tree (a mount point or another reparse point)' };
  };
  // The first of the paths or of their folders where a write could leave the work tree, with the reason, or null.
  const first = (files, { own = new Set(), foldersOnly = false } = {}) => {
    const seen = new Set();
    for (const file of files) {
      const parts = file.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const at = parts.slice(0, i).join('/'), folder = i < parts.length;
        if (!folder && foldersOnly) break;
        if (folder && seen.has(at)) continue;
        const found = look(at);
        if (!found || (found.st && found.st.isSymbolicLink() && own.has(at))) break;
        if (found.problem) return { at, problem: found.problem };
        if (!folder || !found.st.isDirectory()) break;
        seen.add(at);
      }
    }
    return null;
  };
  return { look, first };
}
const linkRefusal = (what, found, state) => err('TRAIN-LAND-LINK',
  `the ${what} checkout refuses ${JSON.stringify(found.at)}: ${found.problem}, so a write there could leave the work tree; ${state}`);

// What Git wrote for one path into the private stage folder, read into memory: a file with its mode, a symbolic link, or a folder.
function readStaged(file) {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink()) return { link: fs.readlinkSync(file, { encoding: 'buffer' }) };
  if (st.isDirectory()) return { dir: true };
  if (!st.isFile()) throw new Error('not a file');
  return { bytes: fs.readFileSync(file), mode: st.mode & 0o777 };
}

// Removes only what this call staged: each staged path and then its folders, deepest first, never through a link. Anything else stays.
function clearStage(stage, files) {
  const folders = new Set();
  for (const file of files) {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) folders.add(parts.slice(0, i).join('/'));
    const at = path.join(stage, ...parts);
    try { if (fs.lstatSync(at).isDirectory()) fs.rmdirSync(at); else fs.unlinkSync(at); } catch { /* not staged */ }
  }
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    try { fs.rmdirSync(path.join(stage, ...folder.split('/'))); } catch { /* absent or not empty */ }
  }
  try { fs.rmdirSync(stage); } catch { /* absent or not empty */ }
}

// The checkout writes the work tree itself; Git writes only the index and the private stage folder. Right before Git updates the index the call
// records every existing folder of every path the checkout changes (device and inode) and what sits at every path it removes; each later step
// proves every folder of its path real (see linkGuard) and still the recorded folder. A file is removed or created only through a handle that
// is proven to be the file at its path: right after the open the handle's device and inode equal those of the path, with every folder proven
// before and after that comparison, and while the handle is open NTFS lets no folder above the file be renamed, so the removal or the write
// reaches that file and no other. A file the call just created whose proof fails is its own new file: the call closes it, removes it through the
// path that reached it while that path still names it (device and inode), and refuses with the path named. After the writes every recorded
// folder and every created entry is proven once more, before HEAD moves.
function checkoutWriter(top, guard, what, code) {
  const full = at => path.join(top, ...at.split('/'));
  const folderOf = file => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '');
  const foldersOf = file => { const parts = file.split('/'); return parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/')); };
  const stat = at => {
    try { return fs.lstatSync(full(at), { bigint: true }); } catch (e) {
      if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null;
      throw err(code, `${JSON.stringify(at)} cannot be read (${e.code || 'no code'})`);
    }
  };
  const folders = new Map(), entries = new Map(), placed = new Map();
  // A folder this call removed is no longer recorded, under any spelling of its name, nor is anything below it.
  const forget = gone => {
    const key = at => (FOLD_CASE ? at.toLowerCase() : at), g = key(gone);
    for (const at of [...folders.keys()]) if (key(at) === g || key(at).startsWith(`${g}/`)) folders.delete(at);
  };
  const snapshot = (paths, removed) => {
    for (const file of paths) for (const at of foldersOf(file)) {
      if (folders.has(at)) continue;
      const st = stat(at);
      if (!st || !st.isDirectory()) break;
      folders.set(at, st);
    }
    for (const file of removed) entries.set(file, stat(file));
  };
  // The first folder from the top of the work tree down to `at` (itself included) that is not real or not the recorded folder, or null. A folder
  // that was not there when the checkout began is recorded the first time it is proven real.
  const chainProblem = at => {
    const parts = at ? at.split('/') : [];
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/'), found = guard.look(sub);
      if (!found) return { at: sub, problem: 'it is missing' };
      if (found.problem) return { at: sub, problem: found.problem };
      if (!found.st.isDirectory()) return { at: sub, problem: 'it is not a folder' };
      const was = folders.get(sub);
      if (!was) folders.set(sub, found.st);
      else if (was.dev !== found.st.dev || was.ino !== found.st.ino) return { at: sub, problem: 'it is not the folder the checkout recorded before it wrote (another writer replaced it)' };
    }
    return null;
  };
  // Null when `made` (the lstat or the open handle of what the call reached at the path) is what the path names, with every folder proven
  // before and after the path is read; else the first problem.
  const provenAt = (file, made) => {
    const before = chainProblem(folderOf(file));
    if (before) return before;
    const now = stat(file);
    if (!now || now.dev !== made.dev || now.ino !== made.ino) return { at: file, problem: 'it is not the entry this call opened or created there (another writer swapped a folder of it)' };
    return chainProblem(folderOf(file));
  };
  // Removes the entry this call just created, through the path that reached it, only while the path still names it.
  const undoCreate = (file, made) => {
    try {
      const now = stat(file);
      if (!now || now.dev !== made.dev || now.ino !== made.ino) return false;
      if (now.isDirectory()) fs.rmdirSync(full(file)); else fs.unlinkSync(full(file));
      return true;
    } catch { return false; }
  };
  // One path the starting HEAD holds that the landed tree drops or replaces. A file is removed only while the open handle is the file that sat
  // there when the checkout began (same device, inode, size and modification time, so another writer's later edit is never removed) and the file
  // at its path; the removal must take that name from the handle. A symbolic link the starting HEAD tracks and a submodule folder have no handle:
  // the same proof is made with lstat, and a submodule folder is removed only when it is empty, as Git does.
  const remove = file => {
    const was = entries.get(file), now = stat(file);
    if (!was) {
      if (now) throw err(code, `${JSON.stringify(file)} appeared after the checkout began, so it is not removed`);
      return;
    }
    if (!now) return;
    const before = chainProblem(folderOf(file));
    if (before) throw linkRefusal(what, before, `the checkout stopped before removing ${JSON.stringify(file)}`);
    if (!was.isFile()) {
      const problem = provenAt(file, was);
      if (problem) throw linkRefusal(what, problem, `the checkout stopped before removing ${JSON.stringify(file)}`);
      try {
        if (was.isDirectory()) fs.rmdirSync(full(file));
        else try { fs.unlinkSync(full(file)); } catch (e) { if (e.code !== 'EPERM' && e.code !== 'EISDIR') throw e; fs.rmdirSync(full(file)); }
      } catch (e) {
        if (!was.isDirectory()) throw err(code, `${JSON.stringify(file)} could not be removed (${e.code || e.message})`);
      }
      return;
    }
    let fd;
    try { fd = fs.openSync(full(file), 'r'); } catch (e) { throw err(code, `${JSON.stringify(file)} could not be opened for its removal (${e.code || e.message})`); }
    let open = true;
    try {
      const h = fs.fstatSync(fd, { bigint: true });
      const problem = provenAt(file, h);
      if (problem) throw linkRefusal(what, problem, `the checkout stopped before removing ${JSON.stringify(file)}`);
      if (h.dev !== was.dev || h.ino !== was.ino || h.size !== was.size || h.mtimeNs !== was.mtimeNs) {
        throw err(code, `${JSON.stringify(file)} changed after the checkout began (another writer), so it is not removed`);
      }
      try { fs.unlinkSync(full(file)); } catch (e) { throw err(code, `${JSON.stringify(file)} could not be removed (${e.code || e.message})`); }
      const left = fs.fstatSync(fd, { bigint: true }).nlink;
      fs.closeSync(fd);
      open = false;
      // A volume without POSIX delete removes the name when the last handle closes; either way the path must no longer name the file.
      if (left >= h.nlink && stat(file)) throw linkRefusal(what, { at: file, problem: 'its removal did not reach the file this call proved (another writer swapped a folder of it)' }, 'a file outside the work tree may have been removed');
    } finally { if (open) fs.closeSync(fd); }
  };
  // The folders the removals emptied, deepest first, as Git removes them; a folder a placed path needs, or one that is not empty, stays.
  const sweep = (removed, kept) => {
    const needed = new Set(kept.flatMap(foldersOf));
    const emptied = [...new Set(removed.flatMap(foldersOf))].filter(at => !needed.has(at)).sort((a, b) => b.length - a.length);
    for (const at of emptied) {
      if (chainProblem(at)) continue;
      try { fs.rmdirSync(full(at)); forget(at); } catch { /* not empty or in use: it stays, as with Git */ }
    }
  };
  // One path the landed tree holds there: each folder is checked (and created when missing, right after the folders above it are proven) before
  // the next step, then the entry is created exclusively and proven before a byte is written.
  const place = (file, entry) => {
    const parts = file.split('/');
    for (let i = 1; i < parts.length; i++) {
      const at = parts.slice(0, i).join('/');
      const found = guard.look(at);
      if (found && found.problem) throw linkRefusal(what, { at, problem: found.problem }, `the checkout stopped before writing ${JSON.stringify(file)}`);
      if (found) {
        if (!found.st.isDirectory()) throw err(code, `${JSON.stringify(at)} is not a folder, so ${JSON.stringify(file)} cannot be checked out`);
        continue;
      }
      const above = chainProblem(folderOf(at));
      if (above) throw linkRefusal(what, above, `the checkout stopped before writing ${JSON.stringify(file)}`);
      try { fs.mkdirSync(full(at)); } catch (e) { if (e.code !== 'EEXIST') throw err(code, `the folder ${JSON.stringify(at)} could not be created (${e.code || 'no code'})`); }
    }
    const chain = chainProblem(folderOf(file));
    if (chain) throw linkRefusal(what, chain, `the checkout stopped before writing ${JSON.stringify(file)}`);
    const abs = full(file);
    let fd;
    try {
      if (entry.link) fs.symlinkSync(entry.link, abs);
      else if (entry.dir) fs.mkdirSync(abs);
      else fd = fs.openSync(abs, 'wx', entry.mode);
    } catch (e) { throw err(code, `${JSON.stringify(file)} could not be checked out (${e.code === 'EEXIST' ? 'it already exists, no checkout' : e.code || e.message})`); }
    let open = fd !== undefined;
    try {
      const made = open ? fs.fstatSync(fd, { bigint: true }) : stat(file);
      const problem = made ? provenAt(file, made) : { at: file, problem: 'what this call created there cannot be found' };
      if (problem) {
        if (open) { fs.closeSync(fd); open = false; }
        const removed = made ? undoCreate(file, made) : false;
        throw linkRefusal(what, problem, `the checkout stopped at ${JSON.stringify(file)}; ${removed ? 'the entry it had just created there was removed' : 'the entry it had just created could not be found at its path and was left where it is'}`);
      }
      if (open) {
        try { fs.writeFileSync(fd, entry.bytes); } catch (e) { throw err(code, `${JSON.stringify(file)} could not be written (${e.code || e.message})`); }
      }
      placed.set(file, made);
    } finally { if (open) fs.closeSync(fd); }
  };
  // After the writes: every recorded folder that is still there is real and the recorded one, and every created entry is still at its path.
  const after = () => {
    for (const at of folders.keys()) {
      const found = chainProblem(at);
      if (found && found.problem !== 'it is missing') return found;
    }
    for (const [file, made] of placed) {
      const now = stat(file);
      if (!now || now.dev !== made.dev || now.ino !== made.ino) return { at: file, problem: 'it is not the entry this call created there (another writer moved it)' };
    }
    return null;
  };
  return { snapshot, remove, sweep, place, after };
}

// The checkout to the landed tree never lets Git write the work tree: a two-tree read-tree with -u counts a file Git ignores as expendable, so it
// would overwrite one at a path the landed tree adds and delete one in a folder that tree turns into a file, and Git on Windows writes through a
// junction. Before anything is written, every path the landed tree adds is refused while anything outside the index sits at it, under it or at
// one of its folders (an untracked or ignored file, a folder that holds one), and every path the checkout changes is refused while it or one of
// its folders is a link. Git writes every path the landed tree adds or replaces into a private stage folder of the Git directory, through a
// private index, before anything else is written. Then a two-tree read-tree from the starting HEAD to the landed tree
// without -u updates the index alone, and Git refuses where a file it changes or deletes differs from that HEAD; this call removes each file the landed tree drops or replaces, removes the folders that left empty, and creates each path the landed tree adds or
// replaces, never over anything (a file is opened exclusively), so a file another writer puts there after the check is kept and the checkout
// stops; see checkoutWriter for the proofs. A refresh of the index records the stat data, as a checkout by Git would.
function prepareCheckout(git, startOid, treeOid, what, code) {
  const top = path.resolve(git.cwd, git.strict(['rev-parse', '--show-toplevel'], code).trim());
  const rows = git.strict(['diff-tree', '-r', '-z', '--no-renames', startOid, treeOid], code).split('\0');
  const changed = [], added = [], removed = [], placed = [], own = new Set();
  for (let i = 0; i + 1 < rows.length; i += 2) {
    const row = /^:([0-7]{6}) ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/.exec(rows[i]);
    if (!row) throw err(code, `unexpected diff-tree output for the ${what} tree`);
    changed.push(rows[i + 1]);
    if (row[3] === 'A') added.push(rows[i + 1]);
    if (row[1] === '120000') own.add(rows[i + 1]);
    // A submodule that moves to another commit changes the index alone, as with Git.
    if (row[3] === 'M' && row[2] === '160000') continue;
    if (row[3] !== 'A') removed.push(rows[i + 1]);
    if (row[3] !== 'D') placed.push(rows[i + 1]);
  }
  const guard = linkGuard(top);
  const linked = guard.first(changed, { own });
  if (linked) throw linkRefusal(what, linked, 'nothing was written to the index or the work tree');
  // With no exclude rule applied, ls-files --others lists every file outside the index, ignored or not.
  const outside = at => git.strict(['--literal-pathspecs', 'ls-files', '-z', '--others', '--', at], code, { cwd: top }).split('\0').filter(Boolean);
  const held = new Set(), folders = new Set();
  for (const file of added) {
    const parts = file.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const at = parts.slice(0, i).join('/'), folder = i < parts.length;
      if (folder && folders.has(at)) continue;
      let st = null;
      try { st = fs.lstatSync(path.join(top, at)); } catch (e) { if (e.code === 'ENOENT') break; }
      if (folder && st && st.isDirectory()) { folders.add(at); continue; }
      for (const f of outside(at)) held.add(f);
      break;
    }
  }
  if (held.size) {
    const names = [...held].sort();
    throw err('TRAIN-LAND-DIRTY', `the ${what} tree adds paths where the work tree holds files that are not in the index (untracked or ignored): ` +
      `${JSON.stringify(names.slice(0, 10))}${names.length > 10 ? ` and ${names.length - 10} more` : ''}; nothing was written to the index or the work tree`);
  }
  const recheck = () => {
    const now = guard.first(changed, { own });
    if (now) throw linkRefusal(what, now, 'the checkout stopped before its first write');
  };
  const staged = new Map();
  if (placed.length) {
    const list = `${placed.join('\0')}\0`;
    const gitDir = path.resolve(git.cwd, git.strict(['rev-parse', '--git-dir'], code).trim());
    const random = require('node:crypto').randomBytes(12).toString('hex');
    const index = path.join(gitDir, `train-land-idx-${process.pid}-${random}`), stage = path.join(gitDir, `train-land-stage-${random.slice(0, 12)}`);
    let madeStage = false;
    try {
      const idx = makeGitWithIndex({ ...git, cwd: top }, index);
      idx(['read-tree', treeOid]);
      fs.mkdirSync(stage);
      madeStage = true;
      // The stage path is longer than the work tree path by the Git directory, so Git may use the long path form there.
      git.strict(['-c', 'core.longpaths=true', 'checkout-index', '-z', '--stdin', `--prefix=${stage.split(path.sep).join('/')}/`], code, { cwd: top, input: list, env: { GIT_INDEX_FILE: index } });
      for (const file of placed) {
        try { staged.set(file, readStaged(path.join(stage, ...file.split('/')))); } catch (e) { throw err(code, `the staged ${what} path ${JSON.stringify(file)} could not be read (${e.code || e.message})`); }
      }
    } finally {
      try { fs.unlinkSync(index); } catch { /* private temporary index only */ }
      if (madeStage) clearStage(stage, placed);
    }
  }
  const linkedNow = guard.first(changed, { own });
  if (linkedNow) throw linkRefusal(what, linkedNow, 'nothing was written to the index or the work tree');
  return () => {
    recheck();
    const writer = checkoutWriter(top, guard, what, code);
    writer.snapshot(changed, removed);
    git.strict(['read-tree', '-m', startOid, treeOid], code);
    for (const file of removed) writer.remove(file);
    writer.sweep(removed, placed);
    for (const file of placed) writer.place(file, staged.get(file));
    // The files this call created carry no stat data in the index yet; a refresh records it, as a checkout by Git would.
    git.strict(['update-index', '-q', '--refresh'], code, { cwd: top });
    const moved = writer.after();
    if (moved) throw linkRefusal(what, moved, 'it was found after the checkout wrote the work tree, and HEAD was not moved');
  };
}

// A landing that fails after its checkout began never rewrites the checkout to recover. A reset there can overwrite bytes of another writer (a
// tracked, staged, untracked or ignored file, in any folder of the work tree), and no check made before the reset still holds when it runs. So
// HEAD, the index and every work file stay exactly as the failure left them and no commit is made; the refusal states that state and the commands
// an operator runs by hand, once no other writer is active, to bring the index and the work tree back to HEAD. It only reads HEAD to say so.
function leftAsIs(git, startOid, treeOid, what, checkedOut) {
  const now = git.raw(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  const head = now.error || now.status !== 0 ? '' : String(now.stdout || '').trim();
  const at = !SHA.test(head) ? `HEAD could not be read (the starting HEAD was ${startOid})`
    : head === startOid ? `HEAD is still the starting HEAD ${startOid}`
      : `HEAD is ${head}: another writer moved it from the starting HEAD ${startOid}`;
  const tree = checkedOut ? `the index and the work tree hold the ${what} tree ${treeOid} this call checked out`
    : `the checkout of the ${what} tree ${treeOid} stopped part way, so the index and the work tree may hold part of it`;
  return `nothing was reset and no commit was made: ${at}; ${tree}, together with any change of another writer. By hand, once no other writer is active: ` +
    `git status --porcelain=v1 --untracked-files=all --ignored, copy aside every file listed there that another writer owns, then git read-tree --reset -u ${SHA.test(head) ? head : startOid}`;
}

function checkCommitIdentity(git, warnings) {
  const cfg = git.strict(['ls-tree', '-z', 'HEAD', '--', ':/' + MANIFEST_PATH])
    ? parseJsonUnique(git.strict(['show', 'HEAD:' + MANIFEST_PATH])).ruleGates || {} : {};
  const facts = identityFacts(git.cwd, cfg, { env: git.safeEnv, run: (_cmd, args) => git.raw(args) });
  for (const fact of facts) {
    if (fact.ok) continue;
    const message = fact.code + ': ' + fact.detail + '. ' + fact.fix;
    if (fact.code === 'I-PLACEHOLDER') {
      const deadEnds = landingDeadEnds('identity');
      if (!deadEnds.length) throw err('TRAIN-LAND-IDENTITY', message);
      warnings.add(message + '. No fix path for ' + deadEnds.join(', '));
    } else warnings.add(message);
  }
}

function squash(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const env = options.env || process.env;
    const git = attachGitMeta(repo, env, options.spawn);
    const branch = validateBranchName(options.branch, git);
    const summary = validateSafeText(options.summary, '--summary');
    const stage = options.stage !== undefined && options.stage !== null ? String(options.stage) : undefined;
    if (stage !== undefined && !POSITIVE_INT.test(stage)) {
      throw err('TRAIN-LAND-ARGS', '--stage must be a positive integer');
    }
    const coAuthor = options.coAuthor !== undefined && options.coAuthor !== null ? validateSafeText(options.coAuthor, '--co-author') : undefined;
    if (coAuthor !== undefined && !CO_AUTHOR_RE.test(coAuthor)) {
      throw err('TRAIN-LAND-ARGS', '--co-author must match "Name <email>"');
    }

    assertCleanAndNoSequencer(git, repo);

    const headOid = resolveCommitOid(git, 'HEAD', 'TRAIN-LAND-HEAD');
    const baseRef = options.base || defaultBaseRef(repo, env);
    const baseOid = resolveCommitOid(git, baseRef, 'TRAIN-LAND-BASE');
    if (git.raw(['merge-base', '--is-ancestor', baseOid, headOid]).status !== 0) {
      throw err('TRAIN-LAND-BASE', `base ${baseRef} (${baseOid.slice(0, 8)}) is not an ancestor of HEAD (${headOid.slice(0, 8)})`);
    }

    const branchRef = `refs/heads/${branch}`;
    const tipOid = resolveCommitOid(git, branchRef, 'TRAIN-LAND-BRANCH');
    const identityWarnings = new Set();
    checkCommitIdentity(git, identityWarnings);
    const firstAdmission = assertCandidateLanding(git, tipOid, computeUniqueMergeBase(git, baseOid, tipOid), headOid, branch);
    const readPlan = () => {
      const r = require('../lib/path-safe.cjs').readFileGuarded(repo, path.resolve(repo, options.registerPlan));
      if (!r.ok || r.bytes.length > registerLanding.MAX_FILE) throw err('REGISTER_PLAN_INVALID', 'plan must be a bounded guarded local file');
      return r.bytes;
    };
    const planBytes = options.registerPlan === undefined ? null : readPlan();
    const plan = planBytes === null ? null : registerLanding.readRegisterPlan(planBytes);
    const recheckPlan = () => {
      if (resolveCommitOid(git, baseRef, 'REGISTER_PLAN_MOVED') !== baseOid) throw err('REGISTER_PLAN_MOVED', 'base ref moved during squash');
      if (plan) {
        if (!planBytes.equals(readPlan())) throw err('REGISTER_PLAN_MOVED', 'plan file moved during execution');
        registerLanding.verifyRegisterPlanPins({ plan, ...registerPlanFromGit(git, plan.parentSha, plan.candidates.map(c => c.branch)) });
      }
    };
    sharedDocs.assertPackage(git.strict, computeUniqueMergeBase(git, baseOid, tipOid), tipOid);
    const execution = plan ? verifyRegisterExecutionPlan(git, plan, headOid, branch) : null;
    if (execution?.replay) {
      recheckPlan();
      if (resolveCommitOid(git, 'HEAD') !== headOid) throw err('REGISTER_PLAN_MOVED', 'HEAD moved during retry');
      return { ok: true, commit: execution.replay, branch, tip: tipOid, replay: true, generated: [], conflicts: [] };
    }
    const candidate = registerPlanFromGit(git, plan?.parentSha || headOid, [branch]).candidates[0];
    if (candidate.launchId && !plan) throw err('REGISTER_PLAN_REQUIRED', 'launch squash requires --register-plan');
    const authority = registerAuthority(git, [registerTree(git, headOid), registerTree(git, tipOid)]);
    if (!plan) {
      const commits = git.strict(['rev-list', '--first-parent', `${baseOid}..${headOid}`]).trim().split('\n').filter(Boolean);
      for (const commit of commits) {
        const message = git.strict(['log', '-1', '--format=%B', commit]), landed = readLanding(message);
        if (landed.form !== 'TRAILER' || landed.reason || landed.tip !== tipOid || landed.branch !== branch) continue;
        const parents = git.strict(['rev-list', '--parents', '-n', '1', commit]).trim().split(' ');
        if (parents.length !== 2) throw err('REGISTER_LANDING_REPLAY', 'existing landing has ambiguous parent');
        const check = verifySingleLandCommit(git, commit, parents[1], { seenBranches: new Set(), allowArchived: false });
        if (!check.ok) throw err(check.code, check.detail);
        authority.recheck();
        if (resolveCommitOid(git, 'HEAD') !== headOid || resolveCommitOid(git, branchRef) !== tipOid) throw err('REGISTER_PLAN_MOVED', 'retry inputs moved');
        return { ok: true, commit, branch, tip: tipOid, replay: true, generated: [], conflicts: [] };
      }
    }
    if (git.raw(['merge-base', '--is-ancestor', tipOid, headOid]).status === 0) {
      throw err('TRAIN-LAND-ALREADY-ANCESTOR', `branch ${branch} (${tipOid.slice(0, 8)}) is already an ancestor of HEAD`);
    }

    // The squash base is the true fork point of the branch against the line head,
    // never the older line base: a branch that merged a stacked train tip squashes
    // against that tip (finding 11.105.3). --base keeps its ancestry and replay roles.
    const mb = computeUniqueMergeBase(git, headOid, tipOid);
    // The reading gate of the package risk class (lib/package-risk.cjs): refused before any effect when the named
    // counted readings do not meet the class or one of them has no record of its own; the landing commit states the class,
    // the rule that decided it and the records used.
    const modes = options.modes || loadLandingModes();
    const records = recordedReadings(repo, git, env, { admission: firstAdmission, tip: tipOid, train: headOid, readings: options.readings });
    const risk = riskOf(git, mb, tipOid, options, records);
    const refused = [...risk.check.problems, ...(records && modes.readingRecords === 'refuse' ? records.problems : [])];
    if (refused.length) throw err('TRAIN-LAND-READINGS', `${risk.note.split('\n')[0]}: ${refused.join('; ')}`);
    let prepared;
    try { prepared = computeExpectedSquashTree(git, mb, headOid, tipOid, { prove: true }); }
    catch (e) {
      e.detail = `squash tip=${tipOid} branch=${branch}; ${e.detail || e.message}`;
      throw e;
    }
    const { conflicts, generated: rebuilt = [], notRewritten = [], renumber = null, shadow = null, resolved = null } = prepared;
    const markers = landedMarkers(git, headOid, prepared, modes.squashMarkers);
    risk.note += `\n${markers.note}`;
    let message = buildSquashMessage({ branch, stage, tip: tipOid, summary, coAuthor, notRewritten, renumber, resolved, risk: risk.note });

    // Re-verify clean state and immobile HEAD/tip right before effect
    assertCleanAndNoSequencer(git, repo);
    if (resolveCommitOid(git, 'HEAD', 'TRAIN-LAND-HEAD') !== headOid || resolveCommitOid(git, branchRef, 'TRAIN-LAND-BRANCH') !== tipOid) {
      throw err('TRAIN-LAND-RACE', 'HEAD or branch tip moved during squash preparation');
    }
    recheckPlan(); authority.recheck();
    const admission = assertCandidateLanding(git, tipOid, mb, headOid, branch);
    assertSameHistory(firstAdmission, admission);
    const recheckReadings = () => { recheckReadingHistory(git, admission, tipOid, headOid); records?.recheck(); };
    const treeOid = projectExperience(git, headOid, prepared.treeOid, admission);
    // Keep the register receipt immediately before Landed-Tip.
    message = message.replace(/^(?=(?:Register-Renumber|Landed-Tip): )/m, `Landing-Facts: ${landingFacts.receipt(admission, { head: tipOid,
      tree: git.strict(['rev-parse', `${tipOid}^{tree}`]).trim(), parent: headOid })}\n`);
    if (resolveCommitOid(git, 'HEAD') !== headOid || resolveCommitOid(git, branchRef) !== tipOid) {
      throw err('TRAIN-LAND-RACE', 'HEAD or candidate moved during landing proof');
    }

    // Create the commit object first and verify it, then check out its tree (see prepareCheckout and leftAsIs) and advance HEAD by compare-and-swap as the last step.
    // A failure after the checkout began resets nothing: HEAD, the index and the work files stay as they are and the refusal says how to go back by hand.
    const sym = git.raw(['symbolic-ref', '-q', 'HEAD']);
    const headTarget = sym.status === 0 ? String(sym.stdout || '').trim() : null;
    let checkingOut = false;
    let changedWorktree = false;
    try {
      checkCommitIdentity(git, identityWarnings);
      const newCommit = git.strict(['commit-tree', treeOid, '-p', headOid, '-F', '-'], 'TRAIN-LAND-COMMIT', { input: message }).trim();
      if (!SHA.test(newCommit)) throw err('TRAIN-LAND-COMMIT', 'commit-tree did not return a 40-hex SHA');
      const selfCheck = verifyRange(git, baseOid, headOid, newCommit, { allowArchived: false });
      if (!selfCheck.ok) throw err(selfCheck.code, selfCheck.detail);
      const checkout = prepareCheckout(git, headOid, treeOid, 'squash', 'TRAIN-LAND-COMMIT');
      recheckReadings(); // a refusal here leaves the index and the work tree as they were; the call before the ref moves cannot
      preserveRouteState(repo, git, treeOid);
      checkingOut = true;
      checkout();
      changedWorktree = true;
      if (typeof options.beforeCommit === 'function') options.beforeCommit();
      if (resolveCommitOid(git, 'HEAD', 'TRAIN-LAND-HEAD') !== headOid || resolveCommitOid(git, branchRef, 'TRAIN-LAND-BRANCH') !== tipOid) {
        throw err('TRAIN-LAND-RACE', 'HEAD or branch moved before CAS');
      }
      recheckPlan(); authority.recheck();
      recheckReadings();
      if (headTarget) git.strict(['update-ref', headTarget, newCommit, headOid], 'TRAIN-LAND-COMMIT');
      else git.strict(['update-ref', '--no-deref', 'HEAD', newCommit, headOid], 'TRAIN-LAND-COMMIT');
      return { ok: true, commit: newCommit, branch, tip: tipOid, tree: treeOid, conflicts, generated: rebuilt, shadow, resolved,
        warnings: [...identityWarnings, ...(records?.problems || []), ...(markers.problem ? [markers.problem] : [])] };
    } catch (innerErr) {
      if (checkingOut) innerErr.detail = `${innerErr.detail || innerErr.message}; ${leftAsIs(git, headOid, treeOid, 'squash', changedWorktree)}`;
      throw innerErr;
    }
  } catch (e) {
    return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message);
  }
}

// The landing forecast: the squash computation of a candidate head onto the train head, with the proof of every
// resolved conflict and without any effect. Farm facts are not part of it: the landing proves them.
function forecast(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const git = attachGitMeta(repo, options.env || process.env, options.spawn);
    const head = resolveCommitOid(git, options.head, 'TRAIN-LAND-HEAD');
    const train = resolveCommitOid(git, options.train, 'TRAIN-LAND-BASE');
    if (isAncestorOrEqual(git, head, train)) throw err('TRAIN-LAND-ALREADY-ANCESTOR', `${head.slice(0, 8)} is already in the train ${train.slice(0, 8)}`);
    const mb = computeUniqueMergeBase(git, train, head);
    sharedDocs.assertPackage(git.strict, mb, head);
    const expected = computeExpectedSquashTree(git, mb, train, head, { prove: true });
    const markers = landedMarkers(git, train, expected, (options.modes || loadLandingModes()).squashMarkers);
    return { ok: true, head, train, behind: !isAncestorOrEqual(git, train, head), conflicts: expected.conflicts, markers,
      resolved: expected.resolved || { rebuilt: [], moved: [] }, content: generated.packageContent(git, train, head) };
  } catch (e) {
    return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message);
  }
}

// Author line merges use the same generated-tree calculation as train squashes.
// These are ordinary two-parent commits, never land commits in a squash train.
function merge(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const git = attachGitMeta(repo, options.env || process.env, options.spawn);
    const ref = validateRefToken(options.ref, '--ref');
    const summary = validateSafeText(options.summary, '--summary');
    assertCleanAndNoSequencer(git, repo);
    const head = resolveCommitOid(git, 'HEAD', 'TRAIN-LAND-HEAD');
    const tip = resolveCommitOid(git, ref);
    if (git.raw(['merge-base', '--is-ancestor', tip, head]).status === 0) {
      throw err('TRAIN-LAND-ALREADY-ANCESTOR', `${ref} is already an ancestor of HEAD`);
    }
    const base = computeUniqueMergeBase(git, head, tip);
    const expected = computeExpectedSquashTree(git, base, head, tip, { purpose: 'author-merge' });
    assertCleanAndNoSequencer(git, repo);
    if (resolveCommitOid(git, 'HEAD') !== head || resolveCommitOid(git, ref) !== tip) {
      throw err('TRAIN-LAND-RACE', 'HEAD or merge ref moved during preparation');
    }
    const commit = git.strict(['commit-tree', expected.treeOid, '-p', head, '-p', tip, '-m', `Merge ${ref}: ${summary}`], 'TRAIN-LAND-COMMIT').trim();
    if (!SHA.test(commit)) throw err('TRAIN-LAND-COMMIT', 'commit-tree did not return a 40-hex SHA');
    const sym = git.raw(['symbolic-ref', '-q', 'HEAD']);
    const target = sym.status === 0 ? String(sym.stdout || '').trim() : null;
    let checkingOut = false;
    let checkedOut = false;
    try {
      const checkout = prepareCheckout(git, head, expected.treeOid, 'merge', 'TRAIN-LAND-COMMIT');
      preserveRouteState(repo, git, expected.treeOid);
      checkingOut = true;
      checkout();
      checkedOut = true;
      if (typeof options.beforeCommit === 'function') options.beforeCommit();
      if (target) git.strict(['update-ref', target, commit, head], 'TRAIN-LAND-COMMIT');
      else git.strict(['update-ref', '--no-deref', 'HEAD', commit, head], 'TRAIN-LAND-COMMIT');
      return { ok: true, commit, tip, tree: expected.treeOid, generated: expected.generated || [], conflicts: expected.conflicts };
    } catch (e) {
      // A failure after the checkout began resets nothing (see leftAsIs).
      if (checkingOut) e.detail = `${e.detail || e.message}; ${leftAsIs(git, head, expected.treeOid, 'merge', checkedOut)}`;
      throw e;
    }
  } catch (e) {
    return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message);
  }
}

function elementaryRefusal(options) {
  return require('./cand-add.cjs').elementaryRefusal(options);
}

// Staged operator integration: authority is measured here, never supplied by a candidate.
function integration(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const git = attachGitMeta(repo, options.env || process.env, options.spawn);
    const authority = sharedDocs.lockAuthority(git.strict, repo, options.owner, options.env || process.env);
    const headTarget = git.strict(['symbolic-ref', 'HEAD']).trim();
    // The full ref: a tag of the same name makes the short name ambiguous (heads/v2.0.0).
    const integrationRef = `refs/heads/${integrationBranchOf(repo)}`;
    if (headTarget !== integrationRef) {
      throw err('TRAIN-LAND-SHARED-DOC', `operator integration requires the integration branch ${integrationRef}; HEAD is ${headTarget}`);
    }
    const gitDir = path.resolve(repo, git.strict(['rev-parse', '--git-dir']).trim());
    const pending = SEQUENCER_MARKERS.find(item => fs.existsSync(path.join(gitDir, item)));
    if (pending) throw err('TRAIN-LAND-SEQUENCER', `unfinished Git operation (${pending} present)`);
    const head = resolveCommitOid(git, 'HEAD');
    const summary = integrationSummary(git, head, options);
    let direct;
    if (options.direct || options.undo) {
      const { directAvailable, assessChange } = require('./cand-add.cjs');
      if (!directAvailable(repo)) throw err('CHANGE-NEEDS-PACKAGE', 'direct integration requires the source checkout');
      assertCleanAndNoSequencer(git, repo);
      if (options.ownerWord) validateSafeText(options.ownerWord, '--owner-word');
      direct = assessChange(git, head, options.direct || options.undo, options, true);
      const refusal = require('../../../tools/assign/change-path.cjs').directRefusal(direct.answer);
      if (refusal) throw err('CHANGE-NEEDS-PACKAGE', refusal);
    }
    if (direct) assertCleanAndNoSequencer(git, repo);
    const original = git.strict(['write-tree']).trim();
    const tree = direct ? direct.tree : original;
    const empty = tree === git.strict(['rev-parse', 'HEAD^{tree}']).trim();
    if (empty && !options.allowEmpty) throw err('TRAIN-LAND-SHARED-DOC', 'integration index is empty; seal with train-land.cjs integration --allow-empty --base <segment-base> --summary <train integration subject> --owner <owner>');
    let trainBase = null;
    if (options.allowEmpty) {
      trainBase = resolveCommitOid(git, options.base, 'TRAIN-LAND-BASE');
      const sealed = verifyRange(git, trainBase, trainBase, head);
      if (!sealed.ok) throw err(sealed.code, sealed.detail);
    }
    const check = (expected = original) => {
      authority.recheck();
      direct?.recheck();
      if (resolveCommitOid(git, 'HEAD') !== head || git.strict(['symbolic-ref', 'HEAD']).trim() !== headTarget || git.strict(['write-tree']).trim() !== expected) {
        throw err('TRAIN-LAND-RACE', 'integration HEAD or index moved');
      }
      if (git.strict(['diff', '--no-ext-diff', '--name-only', '-z']).length ||
          git.strict(['ls-files', '--others', '--exclude-standard', '-z']).length) {
        throw err('TRAIN-LAND-DIRTY', 'integration requires only staged changes');
      }
    };
    check();
    const trailers = direct ? [
      'Direct-Rows: ' + direct.answer.rows.join(','),
      'Direct-Checks: ' + ['derived', 'validator', ...direct.answer.tests].map(k => k + '=PASS').join(','),
      ...(direct.answer.owner ? ['Owner-Word: ' + options.ownerDate + ' ' + options.ownerWord] : []),
      ...(options.undo ? ['Direct-Undo: ' + options.undo] : []),
    ] : [];
    const message = direct ? summary + '\n\n' + trailers.join('\n') + '\n' : trainBase ? `${summary}\n\nTrain-Base: ${trainBase}\n` : summary;
    const commit = git.strict(['commit-tree', tree, '-p', head, '-m', message]).trim();
    if (!SHA.test(commit)) throw err('TRAIN-LAND-COMMIT', 'commit-tree did not return a 40-hex SHA');
    assertRegisterIntegration(git, head, commit);
    sharedDocs.attest(git.strict, authority, commit, head, tree);
    sharedDocs.assertIntegration(git.strict, commit, head);
    if (trainBase) {
      const sealed = verifyRange(git, trainBase, trainBase, commit);
      if (!sealed.ok) throw err(sealed.code, sealed.detail);
    }
    if (typeof options.beforeCommit === 'function') options.beforeCommit();
    check();
    if (direct) {
      const checkout = prepareCheckout(git, head, tree, 'direct', 'TRAIN-LAND-COMMIT');
      preserveRouteState(repo, git, tree);
      checkout();
      try {
        check(tree);
        git.strict(['update-ref', headTarget, commit, head], 'TRAIN-LAND-COMMIT');
      } catch (failure) {
        // Reverse only our own transition. A concurrent writer keeps its edits.
        if (resolveCommitOid(git, 'HEAD') === head && git.strict(['symbolic-ref', 'HEAD']).trim() === headTarget &&
            git.strict(['write-tree']).trim() === tree) {
          git.strict(['read-tree', '-m', '-u', tree, head], 'CHANGE-ROLLBACK');
        } else {
          throw err('CHANGE-ROLLBACK', 'HEAD or index moved during direct integration, inspect git status before retrying');
        }
        throw failure;
      }
    } else git.strict(['update-ref', headTarget, commit, head], 'TRAIN-LAND-COMMIT');
    return { ok: true, commit };
  } catch (e) { return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message); }
}

// Build against immutable objects and a private index. Neither the work tree nor its index is a generator input.
function releaseTree(git, plan) {
  const runtime = path.join(git.cwd, '.ai/runtime');
  const safe = require('../lib/path-safe.cjs');
  if (!safe.realInside(git.cwd, runtime).ok) throw err('TRAIN-LAND-RELEASE', 'unsafe runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const index = path.join(runtime, `release-index-${require('node:crypto').randomUUID()}`);
  const idx = makeGitWithIndex(git, index);
  try {
    idx(['read-tree', plan.head]);
    for (const [name, text] of plan.files) {
      const oid = git.strict(['hash-object', '-w', '--stdin'], 'TRAIN-LAND-RELEASE', { input: Buffer.from(text) }).trim();
      idx(['update-index', '--add', '--cacheinfo', `100644,${oid},${name}`]);
    }
    const raw = idx(['write-tree']).trim();
    const rebuilt = generated.rebuild(git, raw, plan.head, { release: true });
    for (const u of rebuilt.updates) idx(['update-index', '--add', '--cacheinfo', `${u.mode},${u.oid},${u.path}`]);
    return idx(['write-tree']).trim();
  } finally { try { fs.unlinkSync(index); } catch { /* private index absent */ } }
}
function verifyRelease(git, commit, parent) {
  const { plan } = releaseGenerator().readCandidate(git, commit, parent);
  if (releaseTree(git, plan) !== git.strict(['rev-parse', `${commit}^{tree}`]).trim()) {
    throw err('TRAIN-LAND-RELEASE', 'generated release tree differs from its landing inputs');
  }
  return plan;
}
function release(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd()), git = attachGitMeta(repo, options.env || process.env, options.spawn);
    assertCleanAndNoSequencer(git, repo);
    const target = git.strict(['symbolic-ref', 'HEAD']).trim(), head = resolveCommitOid(git, 'HEAD');
    if (!/^refs\/heads\//.test(target)) throw err('TRAIN-LAND-RELEASE', 'release requires a branch');
    const generator = releaseGenerator();
    const knownLimits = generator.readLimits(repo, options.knownLimits);
    if (!/^t[1-9][0-9]{0,5}$/.test(options.train || '')) throw err('TRAIN-LAND-ARGS', 'invalid train');
    const plan = generator.plan(git, { head, version: options.version, previous: options.previous, date: options.date, knownLimits });
    const old = parseJsonUnique(generator.blob(git, head, MANIFEST_PATH)).protocolVersion;
    if (require('../lib/protocol-version.cjs').compareVersions(plan.version, old) <= 0) throw err('TRAIN-LAND-RELEASE', 'release must bump the current manifest');
    const tree = releaseTree(git, plan);
    const commit = git.strict(['commit-tree', tree, '-p', head, '-m', `train ${options.train} integration: RELEASE-PATCH generated ${plan.version}`]).trim();
    if (!SHA.test(commit)) throw err('TRAIN-LAND-COMMIT', 'invalid release commit');
    // Same register/shared-document checks as any integration, with exact generator replay in the verifier.
    assertRegisterIntegration(git, head, commit);
    sharedDocs.assertIntegration(git.strict, commit, head);
    verifyRelease(git, commit, head);
    assertCleanAndNoSequencer(git, repo);
    if (resolveCommitOid(git, 'HEAD') !== head || git.strict(['symbolic-ref', 'HEAD']).trim() !== target) throw err('TRAIN-LAND-RACE', 'release HEAD moved');
    const checkout = prepareCheckout(git, head, tree, 'release', 'TRAIN-LAND-COMMIT');
    checkout();
    if (typeof options.beforeCommit === 'function') options.beforeCommit();
    if (git.strict(['symbolic-ref', 'HEAD']).trim() !== target) throw err('TRAIN-LAND-RACE', 'release branch moved; prepared tree left for inspection');
    if (resolveCommitOid(git, 'HEAD') !== head || git.strict(['write-tree']).trim() !== tree ||
        git.strict(['diff', '--no-ext-diff', '--name-only', '-z']).length ||
        git.strict(['ls-files', '--others', '--exclude-standard', '-z']).length) {
      throw err('TRAIN-LAND-RACE', 'release HEAD, index or files moved; prepared tree left for inspection');
    }
    git.strict(['update-ref', target, commit, head], 'TRAIN-LAND-COMMIT');
    return { ok: true, commit, version: plan.version, packages: plan.rows.length };
  } catch (e) { return failResult(e.code || 'TRAIN-LAND-RELEASE', e.detail || 'release generation failed'); }
}

// opts: { seenBranches, allowArchived, superseded, withdrawCovered, recompute }.
// recompute=false seals a landing of a closed segment: every structural check
// still runs, only the squash recompute (tree equality, renumber replay) is
// skipped; it ran when the segment was open and at the squash self-check.
function verifySingleLandCommit(git, commitOid, parentOid, opts) {
  const { seenBranches, allowArchived = true, superseded = false, withdrawCovered = false, recompute = true, checkLandingFacts = false } = opts;
  const message = git.strict(['log', '-1', '--no-show-signature', '--no-notes', '--format=%B', commitOid], 'TRAIN-LAND-GIT');
  const firstLine = message.split('\n')[0];
  const subjMatch = SQUASH_SUBJECT_RE.exec(firstLine);
  if (!subjMatch) {
    return failResult('TRAIN-LAND-TRAILER', `commit ${commitOid.slice(0, 8)} violates strict squash subject grammar`);
  }
  const [, subjBranch, , subjSha8] = subjMatch;
  const parsed = readLanding(message);
  if (parsed.reason || parsed.form !== 'TRAILER' || !parsed.tip || !SHA.test(parsed.tip)) {
    return failResult('TRAIN-LAND-TRAILER', `commit ${commitOid.slice(0, 8)} missing or invalid Landed-Tip trailer (${parsed.reason || 'LEGACY_FORBIDDEN'})`);
  }
  if (parsed.branch !== subjBranch || parsed.tip.slice(0, 8) !== subjSha8) {
    return failResult('TRAIN-LAND-TRAILER', `commit ${commitOid.slice(0, 8)} subject sha8 (${subjSha8}) disagrees with Landed-Tip (${parsed.tip.slice(0, 8)})`);
  }
  if (seenBranches.has(subjBranch)) {
    return failResult('TRAIN-LAND-DUPLICATE-BRANCH', `branch ${subjBranch} appears more than once in the train`);
  }
  seenBranches.add(subjBranch);

  const tip = parsed.tip;
  // Verify tip object exists as a commit
  const cat = git.raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${tip}^{commit}`]);
  if (cat.status !== 0 || String(cat.stdout || '').trim() !== tip) {
    return failResult('TRAIN-LAND-UNREACHABLE', `Landed-Tip ${tip} is not a valid commit object`);
  }
  let recordedAdmission;
  try {
    recordedAdmission = landingFacts.historicalReceipt(message, { head: tip, parent: parentOid,
      tree: git.strict(['rev-parse', `${tip}^{tree}`]).trim() });
    if (recompute && checkLandingFacts) assertCandidateLanding(git, tip, computeUniqueMergeBase(git, parentOid, tip), parentOid, subjBranch);
  }
  catch (e) { return failResult(e.code || 'LANDING_FARM_RESULT_INVALID', e.detail || e.message); }

  // Lifecycle contract (Design Review item 5):
  // Default pre-push mode requires live refs/heads/<branch> === tip byte-for-byte.
  // Explicit --allow-archived allows an archived/retired branch iff tip is reachable from refs/heads/ or refs/archive/.
  const liveBranch = git.raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/heads/${subjBranch}^{commit}`]);
  const liveOid = liveBranch.status === 0 ? String(liveBranch.stdout || '').trim() : null;
  const archived = git.raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `refs/archive/landed/${subjBranch}^{commit}`]);
  const archivedTip = archived.status === 0 ? String(archived.stdout || '').trim() : null;
  if (!allowArchived) {
    if (liveOid !== tip) {
      // A superseded landing accepts its tip as an ancestor of the live branch
      // (legacy re-land) or as withdrawn+still pinned (explicit Train-Withdraw).
      const relaxed = superseded && liveOid !== null && (withdrawCovered || isAncestorOrEqual(git, tip, liveOid));
      if (!relaxed) {
        return failResult('TRAIN-LAND-TIP-MISMATCH', `refs/heads/${subjBranch} is ${liveOid || 'absent'}, expected Landed-Tip ${tip}`);
      }
    }
  } else if (liveOid !== null && liveOid !== tip && archivedTip !== tip) {
    const relaxed = superseded && (withdrawCovered || isAncestorOrEqual(git, tip, liveOid));
    if (!relaxed) {
      return failResult('TRAIN-LAND-TIP-MISMATCH', `live refs/heads/${subjBranch} moved to ${liveOid}, expected ${tip}`);
    }
  }

  const pins = String(git.strict(['for-each-ref', `--contains=${tip}`, '--format=%(refname)', 'refs/heads/', 'refs/archive/'], 'TRAIN-LAND-GIT'))
    .trim().split('\n').filter(Boolean);
  if (!pins.length) {
    return failResult('TRAIN-LAND-UNREACHABLE', `Landed-Tip ${tip} is not pinned under refs/heads/ or refs/archive/`);
  }

  // Verify squash diff / tree equality against computeExpectedSquashTree at the
  // true fork point mb(parentOid, tip): a branch that merged a stacked train tip
  // squashes against that tip, never against the older line base (finding 11.105.3).
  const mb = computeUniqueMergeBase(git, parentOid, tip);
  sharedDocs.assertPackage(git.strict, mb, tip);
  if (!recompute) return { ok: true, commit: commitOid, branch: subjBranch, tip, pins, superseded, withdrawCovered };
  let expected;
  try {
    expected = computeExpectedSquashTree(git, mb, parentOid, tip);
    expected.treeOid = projectExperience(git, parentOid, expected.treeOid, recordedAdmission.facts);
  } catch (e) {
    return failResult(e.code === 'TRAIN-LAND-CONFLICT' ? 'TRAIN-LAND-DIFF-MISMATCH' : (e.code || 'TRAIN-LAND-DIFF-MISMATCH'), `landing=${commitOid} branch=${subjBranch}; ${e.detail || e.message}`);
  }
  try {
    const recorded = readRenumber(message);
    const historical = recorded === null && expected.renumber && legacyRenumberReceipt(git, parentOid, tip);
    if (!historical && !isDeepStrictEqual(recorded, expected.renumber || null)) {
      return failResult('TRAIN-LAND-RENUMBER', 'Register-Renumber disagrees with the recomputed map');
    }
  } catch (e) { return failResult(e.code, e.detail); }
  // Require the note whenever the writer would produce one, including on replay.
  try {
    const recorded = readResolved(message);
    const replay = expected.resolved && { ...expected.resolved };
    if (replay && recorded && !Object.hasOwn(recorded, 'spec')) delete replay.spec;
    if (recorded === null && resolvedNote(replay)) return failResult('TRAIN-LAND-RESOLVED', 'missing resolved-conflicts note');
    if (recorded !== null && !isDeepStrictEqual(recorded, replay || null)) {
      return failResult('TRAIN-LAND-RESOLVED', 'the resolved-conflicts note disagrees with the recomputed landing');
    }
  } catch (e) { return failResult(e.code, e.detail); }
  const actualTree = git.strict(['rev-parse', `${commitOid}^{tree}`], 'TRAIN-LAND-GIT').trim();
  if (actualTree !== expected.treeOid) {
    const diff = git.strict(['diff-tree', '-r', '--name-only', expected.treeOid, actualTree], 'TRAIN-LAND-GIT').trim();
    return failResult('TRAIN-LAND-DIFF-MISMATCH', `commit ${commitOid.slice(0, 8)} tree differs from squash of ${tip.slice(0, 8)} (${diff.split('\n')[0] || 'tree mismatch'})`);
  }
  return { ok: true, commit: commitOid, branch: subjBranch, tip, pins, superseded, withdrawCovered };
}

function verifyRange(git, trainBaseOid, rangeStartOid, headOid, { allowArchived = true, checkLandingFacts = false } = {}) {
  if (git.raw(['merge-base', '--is-ancestor', rangeStartOid, headOid]).status !== 0) {
    return failResult('TRAIN-LAND-BASE', `base ${rangeStartOid.slice(0, 8)} is not an ancestor of head ${headOid.slice(0, 8)}`);
  }
  if (rangeStartOid === headOid) {
    return failResult('TRAIN-LAND-EMPTY', 'train range is empty');
  }
  const revOut = git.strict(['rev-list', '--reverse', '--parents', `${rangeStartOid}..${headOid}`], 'TRAIN-LAND-GIT').trim();
  if (!revOut) return failResult('TRAIN-LAND-EMPTY', 'train range contains no commits');

  const lines = revOut.split('\n').filter(Boolean);
  for (const line of lines) {
    const parts = line.trim().split(' ');
    if (parts.slice(1).length !== 1) {
      return failResult('TRAIN-LAND-MERGE', `merge or root commit ${parts[0].slice(0, 8)} is forbidden in squash train`);
    }
  }
  // Pass 1: classify commits and split the range into train segments.
  // A segment is closed by its last integration commit; consecutive integration
  // commits share one segment. The tail after the last integration commit is
  // the open segment and keeps the full squash recompute; every closed segment
  // is sealed by its integration commit (TRAIN-STACK, finding 11.105).
  const commits = [];
  const withdrawals = [];
  {
    let seg = 0, segBase = rangeStartOid, lastInteg = null;
    for (const line of lines) {
      const [commitOid, parentOid] = line.trim().split(' ');
      const message = git.strict(['log', '-1', '--no-show-signature', '--no-notes', '--format=%B', commitOid], 'TRAIN-LAND-GIT');
      const subject = message.split('\n')[0];
      const kind = subject.startsWith('land ') ? 'land'
        : subject === `register bootstrap from ${parentOid}` || /^register consumers (?:active|shadow) from [a-f0-9]{40}$/.test(subject) ? 'bootstrap'
        : isIntegrationSubject(subject) ? 'integration' : 'other';
      if (kind !== 'integration' && lastInteg !== null) { segBase = lastInteg; lastInteg = null; seg++; }
      if (kind === 'integration') {
        let tt;
        try { tt = parseTrainTrailers(message); } catch (e) { return failResult(e.code, e.detail || e.message); }
        if (tt.base !== null && tt.base !== segBase) {
          return failResult('TRAIN-LAND-TRAIN-BASE', `integration commit ${commitOid.slice(0, 8)} declares Train-Base ${tt.base.slice(0, 8)}, the segment base is ${segBase.slice(0, 8)}`);
        }
        for (const w of tt.withdraws) withdrawals.push({ ...w, order: commits.length });
        lastInteg = commitOid;
      }
      commits.push({ oid: commitOid, parent: parentOid, subject, message, kind, seg });
    }
  }
  const openSeg = commits.length && commits[commits.length - 1].kind !== 'integration' ? commits[commits.length - 1].seg : -1;

  // Pass 2: withdrawal trailers must name a real earlier landing, and a re-land
  // of a branch in a later segment is legal only per withdrawn earlier landing
  // or per tip ancestry (legacy supersession); otherwise it stays a duplicate.
  const landMeta = new Map();
  {
    const ordered = [];
    commits.forEach((c, order) => {
      if (c.kind !== 'land') return;
      const parsed = readLanding(c.message);
      if (parsed.reason || parsed.form !== 'TRAILER' || !parsed.tip || !SHA.test(parsed.tip)) return;
      ordered.push({ oid: c.oid, seg: c.seg, order, branch: parsed.branch, tip: parsed.tip });
    });
    for (const w of withdrawals) {
      if (!ordered.some(l => l.branch === w.branch && l.tip === w.tip && l.order < w.order)) {
        return failResult('TRAIN-LAND-TRAIN-TRAILER', `Train-Withdraw ${w.branch} ${w.tip.slice(0, 8)} names no earlier landing of the range`);
      }
    }
    const byBranch = new Map();
    for (const l of ordered) {
      const list = byBranch.get(l.branch) || [];
      if (list.length) {
        const prev = list[list.length - 1];
        if (prev.seg !== l.seg) {
          const covered = withdrawals.some(w => w.branch === prev.branch && w.tip === prev.tip && prev.order < w.order && w.order < l.order);
          if (!covered && !isAncestorOrEqual(git, prev.tip, l.tip)) {
            return failResult('TRAIN-LAND-DUPLICATE-BRANCH', `branch ${l.branch} lands again in a later segment without a Train-Withdraw or tip ancestry`);
          }
          landMeta.set(prev.oid, { superseded: true, withdrawCovered: covered });
        }
      }
      list.push(l);
      byBranch.set(l.branch, list);
    }
    // A landing named by a Train-Withdraw is superseded even when the branch
    // never re-lands in the range: its tip needs pins, not live equality.
    for (const w of withdrawals) {
      for (const l of ordered) {
        if (l.branch === w.branch && l.tip === w.tip && l.order < w.order) {
          landMeta.set(l.oid, { superseded: true, withdrawCovered: true });
        }
      }
    }
  }

  const landings = [];
  let bootstrapCount = 0;
  let seenBranches = new Set();
  let seenSeg = -1;
  for (const c of commits) {
    if (c.kind === 'land') {
      if (c.seg !== seenSeg) { seenBranches = new Set(); seenSeg = c.seg; }
      const meta = landMeta.get(c.oid) || {};
      const check = verifySingleLandCommit(git, c.oid, c.parent, {
        seenBranches, allowArchived,
        superseded: Boolean(meta.superseded), withdrawCovered: Boolean(meta.withdrawCovered),
        recompute: c.seg === openSeg,
        checkLandingFacts,
      });
      if (!check.ok) return check;
      landings.push({ commit: check.commit, branch: check.branch, tip: check.tip, superseded: check.superseded, withdrawCovered: check.withdrawCovered });
    } else if (c.kind === 'bootstrap') {
      try {
        const authority = registerAuthority(git, [registerTree(git, c.parent)]);
        registerContext(git, c.oid, authority); authority.recheck(); bootstrapCount++;
      } catch (e) { return failResult(e.code || 'REGISTER_BOOTSTRAP_INVALID', e.detail || e.message); }
    } else if (c.kind === 'integration') {
      if (/(?:landed-tip|register-renumber)\s*:/i.test(c.message)) {
        return failResult('TRAIN-LAND-INTEGRATION-TRAILER', `integration commit ${c.oid.slice(0, 8)} must not carry landing trailers`);
      }
      try { assertRegisterIntegration(git, c.parent, c.oid); }
      catch (e) { return failResult(e.code, e.detail); }
      try { sharedDocs.assertIntegration(git.strict, c.oid, c.parent); }
      catch (e) {
        const common = git.strict(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
        if (e.code === 'TRAIN-LAND-SHARED-DOC' && e.detail?.startsWith('integration lacks authenticated lock receipt for ') && !fs.existsSync(path.join(common, 'protocol-shared-doc-key'))) {
          return failResult('TRAIN-LAND-INTEGRATION-AUTHORITY-UNAVAILABLE', 'local integration key unavailable; verify integration receipts in the main checkout with node .ai/bin/ops-tools/train-land.cjs verify --base <base> --head <head>; a clone does not carry the local key and notes');
        }
        return failResult(e.code, e.detail);
      }
      if (/RELEASE-PATCH generated/.test(c.subject)) {
        try { verifyRelease(git, c.oid, c.parent); }
        catch (e) { return failResult(e.code || 'TRAIN-LAND-RELEASE', e.detail || 'generated release replay failed'); }
      }
    } else {
      // A revert is no train commit: it lands as a package branch (revert on a branch, then squash it), and a landing it replaces is
      // named by a Train-Withdraw trailer in the segment that re-lands the branch.
      const revert = /^revert\b/i.test(c.subject) ? '; a revert is landed as a package branch: commit it on a branch and land that branch with train-land squash (a landing it replaces is withdrawn with a Train-Withdraw trailer)' : '';
      return failResult('TRAIN-LAND-SUBJECT', `unexpected commit subject in train (${c.oid.slice(0, 8)}): ${c.subject.slice(0, 80)}${revert}`);
    }
  }
  if (!landings.length && !bootstrapCount && !commits.some(c => /RELEASE-PATCH generated/.test(c.subject))) {
    return failResult('TRAIN-LAND-EMPTY', 'train range contains no land commits');
  }
  return { ok: true, base: trainBaseOid, head: headOid, landings };
}

function verify(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const env = options.env || process.env;
    const git = attachGitMeta(repo, env, options.spawn);
    const baseRef = options.base || defaultBaseRef(repo, env);
    const headRef = options.head || 'HEAD';
    const baseOid = resolveCommitOid(git, baseRef, 'TRAIN-LAND-BASE');
    const headOid = resolveCommitOid(git, headRef, 'TRAIN-LAND-HEAD');
    return verifyRange(git, baseOid, baseOid, headOid, { allowArchived: options.allowArchived !== false, checkLandingFacts: Boolean(options.landingFacts) });
  } catch (e) {
    return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message);
  }
}

function push(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const env = options.env || process.env;
    const remote = options.remote;
    if (typeof remote !== 'string' || !REMOTE_RE.test(remote)) {
      throw err('TRAIN-LAND-ARGS', 'push requires a valid --remote name');
    }
    if (options.base !== undefined) {
      throw err('TRAIN-LAND-ARGS', 'push does not accept --base; base is bound to refs/remotes/<remote>/<integrationBranch>');
    }
    const git = attachGitMeta(repo, env, options.spawn);
    const integrationBranch = integrationBranchOf(repo);
    const trackingRef = `refs/remotes/${remote}/${integrationBranch}`;
    const baseOid = resolveCommitOid(git, trackingRef, 'TRAIN-LAND-REMOTE');
    const headRef = options.head || 'HEAD';
    const headOid = resolveCommitOid(git, headRef, 'TRAIN-LAND-HEAD');

    const check = verifyRange(git, baseOid, baseOid, headOid, { allowArchived: false });
    if (!check.ok) return check;

    // Historical verification is read-only. Publishing still admits each new
    // landing before the effect hook and repeats admission at the final fence.
    for (const l of check.landings) {
      const parent = git.strict(['rev-parse', '--verify', `${l.commit}^`]).trim();
      assertCandidateLanding(git, l.tip, computeUniqueMergeBase(git, parent, l.tip), parent, l.branch);
    }

    if (typeof options.beforePush === 'function') options.beforePush();

    // Re-read every Landed-Tip after beforePush. Reference checks follow the
    // potentially long farm read, so its duration does not widen their race.
    for (const l of check.landings) assertCandidateLanding(git, l.tip, computeUniqueMergeBase(git, baseOid, l.tip), git.strict(['rev-parse', '--verify', `${l.commit}^1`]).trim(), l.branch);

    // Re-verify immobile refs right before effect (remote tracking ref, head if symbolic, and every landed branch tip)
    if (resolveCommitOid(git, trackingRef, 'TRAIN-LAND-REMOTE') !== baseOid) {
      return failResult('TRAIN-LAND-RACE', `${trackingRef} moved before push`);
    }
    if (resolveCommitOid(git, headRef, 'TRAIN-LAND-HEAD') !== headOid) {
      return failResult('TRAIN-LAND-RACE', `${headRef} moved before push`);
    }
    for (const l of check.landings) {
      const liveNow = resolveCommitOid(git, `refs/heads/${l.branch}`, 'TRAIN-LAND-RACE');
      if (liveNow === l.tip) continue;
      // A superseded landing keeps its verify-time relaxation: the recorded tip
      // stays valid as an ancestor of the live branch or as withdrawn and pinned.
      if (l.superseded && (l.withdrawCovered || isAncestorOrEqual(git, l.tip, liveNow))) continue;
      return failResult('TRAIN-LAND-RACE', `refs/heads/${l.branch} moved from ${l.tip.slice(0, 8)} to ${liveNow.slice(0, 8)} before push`);
    }

    const pushArgs = [
      'push',
      `--force-with-lease=refs/heads/${integrationBranch}:${baseOid}`,
      '--',
      remote,
      `${headOid}:refs/heads/${integrationBranch}`,
    ];
    const res = options.spawnPush ? options.spawnPush(pushArgs) : git.raw(pushArgs);
    if (!res || res.error || res.status !== 0) {
      return failResult('TRAIN-LAND-PUSH', String((res && res.stderr) || (res && res.error && res.error.message) || 'git push failed').trim().split('\n')[0]);
    }
    return { ok: true, remote, integrationBranch, base: baseOid, head: headOid, landings: check.landings };
  } catch (e) {
    return failResult(e.code || 'TRAIN-LAND-ERROR', e.detail || e.message);
  }
}

// The suite verdict of a train head: any failed test stops the train, except a failure covered by an active row of the
// flaky-test quarantine, which is counted and listed. Every run summary of the head (shards and reruns) is read; a summary
// that exited nonzero is red; each covered failure is judged again against the change of the whole train (base...head),
// today, and every host of the given summaries (a test that failed on every host that ran it is never covered).
const MAX_SUMMARY_BYTES = 16 * 1024 * 1024;
function suite({ repo, summaries, base, head }) {
  const root = path.resolve(repo);
  const resolvedBase = quarantine.baseRef(root, [base]);
  const changed = quarantine.changedFiles(root, resolvedBase, head || 'HEAD');
  const read = file => {
    try {
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > MAX_SUMMARY_BYTES) return { name: file, data: null };
      return { name: file, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch { return { name: file, data: null }; }
  };
  const verdict = quarantine.suiteVerdict({ summaries: summaries.map(read), register: quarantine.read(root), nowMs: Date.now(), changed });
  return { ...verdict, base: resolvedBase, changedKnown: changed instanceof Set };
}

function run(argv, deps = {}) {
  const parsed = parseArgs(argv);
  const common = { repo: parsed.repo || deps.cwd || process.cwd(), env: deps.env || process.env, spawn: deps.spawn };
  if (parsed.cmd === 'release') return release({ ...common, ...parsed });
  if (parsed.cmd === 'docs-check') return docsCheck({ ...common, ...parsed });
  if (parsed.cmd === 'integration') return integration({ ...common, ...parsed });
  if (parsed.cmd === 'register-plan') return registerPlan({ ...common, base: parsed.base, candidates: parsed.candidates });
  if (parsed.cmd === 'register-bootstrap') return registerBootstrap({ ...common, parent: parsed.parent, toolTip: parsed.toolTip, approval: parsed.approval });
  if (parsed.cmd === 'register-readiness') return registerReadiness({ ...common, head: parsed.head });
  if (parsed.cmd === 'suite') return suite({ ...common, summaries: parsed.summaries, base: parsed.base, head: parsed.head });
  if (parsed.cmd === 'merge') return merge({ ...common, ref: parsed.ref, summary: parsed.summary });
  if (parsed.cmd === 'forecast') return forecast({ ...common, head: parsed.head, train: parsed.train });
  if (parsed.cmd === 'risk') return risk({ ...common, branch: parsed.branch, base: parsed.base, authorFamily: parsed.authorFamily, readings: parsed.readings });
  if (parsed.cmd === 'squash') {
    return squash({ ...common, branch: parsed.branch, summary: parsed.summary, stage: parsed.stage, coAuthor: parsed.coAuthor, base: parsed.base, registerPlan: parsed.registerPlan, authorFamily: parsed.authorFamily, readings: parsed.readings, riskGate: parsed.riskGate });
  }
  if (parsed.cmd === 'verify') {
    return verify({ ...common, ...parsed });
  }
  return push({ ...common, remote: parsed.remote, head: parsed.head, spawnPush: deps.spawnPush });
}

function main(argv, deps = {}) {
  const out = deps.quiet ? () => {} : s => process.stdout.write(`${s}\n`);
  const errOut = deps.quiet ? () => {} : s => process.stderr.write(`${s}\n`);
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (e) {
    errOut(`${e.code || 'TRAIN-LAND-ARGS'}: ${e.detail || e.message}`);
    return 2;
  }
  const common = { repo: parsed.repo || deps.cwd || process.cwd(), env: deps.env || process.env, spawn: deps.spawn };
  if (parsed.cmd === 'release') {
    const result = release({ ...common, ...parsed });
    if (!result.ok) { errOut(`TRAIN-LAND REFUSED ${result.code}: ${result.detail}`); return 1; }
    out(`TRAIN-LAND RELEASE commit=${result.commit} version=${result.version} packages=${result.packages}`); return 0;
  }
  if (parsed.cmd === 'docs-check') {
    const result = docsCheck({ ...common, ...parsed });
    out(`${result.verdict} tested-head=${result.testedHead} head=${result.head}`);
    if (result.reason) out(result.reason);
    for (const name of result.paths || []) out(name);
    if (result.landingRecord) out(JSON.stringify(result.landingRecord));
    return result.verdict === 'DOCS-ONLY' ? 0 : 1;
  }
  if (parsed.cmd === 'integration') {
    const result = integration({ ...common, ...parsed });
    if (!result.ok) { errOut(`TRAIN-LAND REFUSED ${result.code}: ${result.detail}`); return 1; }
    out(`TRAIN-LAND INTEGRATION commit=${result.commit}`); return 0;
  }
  if (parsed.cmd === 'suite') {
    const result = suite({ ...common, summaries: parsed.summaries, base: parsed.base, head: parsed.head });
    out(`TRAIN-SUITE base=${result.base || 'unknown'} changed=${result.changedKnown ? 'known' : 'unknown'}`);
    for (const line of result.lines) out(line);
    return result.ok ? 0 : 1;
  }
  if (parsed.cmd === 'forecast') {
    const result = forecast({ ...common, head: parsed.head, train: parsed.train });
    if (!result.ok) { out(`TRAIN-LAND FORECAST REFUSED ${result.code}: ${result.detail}`); return 1; }
    out(`TRAIN-LAND FORECAST head=${result.head} train=${result.train} behind=${result.behind} conflicts=${result.conflicts.join(',') || '-'}`);
    out(`TRAIN-LAND FORECAST rebuilt=${result.resolved.rebuilt.join(',') || '-'} moved=${result.resolved.moved.map(m => `${m.from}>${m.to}`).join(',') || '-'}`);
    if (result.resolved.platform) out(`TRAIN-LAND FORECAST platform=${PLATFORM_PATH} epoch=${result.resolved.platform.epoch} fingerprint=${result.resolved.platform.fingerprint}`);
    if (result.markers.problem) out(`TRAIN-LAND FORECAST WARN ${result.markers.problem}`);
    out(`TRAIN-LAND FORECAST package-content=${result.content.digest} paths=${result.content.paths} fork=${result.content.fork}`);
    out('OK');
    return 0;
  }
  if (parsed.cmd === 'risk') {
    const result = risk({ ...common, branch: parsed.branch, base: parsed.base, authorFamily: parsed.authorFamily, readings: parsed.readings });
    if (!result.ok && !result.note) { errOut(`TRAIN-LAND REFUSED ${result.code}: ${result.detail}`); return 1; }
    for (const row of result.paths) out(`TRAIN-LAND RISK PATH ${row.risk} ${row.rule} ${row.path}`);
    for (const line of result.note.split('\n')) out(`TRAIN-LAND RISK ${line}`);
    out(result.check.ok ? 'TRAIN-LAND RISK READINGS OK' : `TRAIN-LAND RISK READINGS REFUSED ${result.check.problems.join('; ')}`);
    out('TRAIN-LAND RISK RECORDS not compared: only the squash compares the named readings with their records');
    return result.check.ok ? 0 : 1;
  }
  if (parsed.cmd === 'register-readiness') {
    const result = registerReadiness({ ...common, head: parsed.head });
    if (!result.ok) { errOut(`TRAIN-LAND REFUSED ${result.code}: ${result.detail}`); return 1; }
    out(JSON.stringify(result)); return 0;
  }
  if (parsed.cmd === 'register-plan') {
    const result = registerPlan({ ...common, base: parsed.base, candidates: parsed.candidates });
    if (!result.ok) { errOut(`TRAIN-LAND REFUSED ${result.code}: ${result.detail}`); return result.code === 'TRAIN-LAND-ARGS' ? 2 : 1; }
    out(JSON.stringify(result.plan)); return 0;
  }
  const result = parsed.cmd === 'merge'
    ? merge({ ...common, ref: parsed.ref, summary: parsed.summary })
    : parsed.cmd === 'register-bootstrap'
    ? registerBootstrap({ ...common, parent: parsed.parent, toolTip: parsed.toolTip, approval: parsed.approval })
    : parsed.cmd === 'squash'
    ? squash({ ...common, branch: parsed.branch, summary: parsed.summary, stage: parsed.stage, coAuthor: parsed.coAuthor, base: parsed.base, registerPlan: parsed.registerPlan, authorFamily: parsed.authorFamily, readings: parsed.readings, riskGate: parsed.riskGate })
    : parsed.cmd === 'verify'
      ? verify({ ...common, ...parsed })
      : push({ ...common, remote: parsed.remote, head: parsed.head, spawnPush: deps.spawnPush });

  if (!result.ok) {
    errOut(`TRAIN-LAND REFUSED ${result.code}: ${result.detail}`);
    return result.code === 'TRAIN-LAND-ARGS' ? 2 : 1;
  }
  if (parsed.cmd === 'register-bootstrap') {
    out(`TRAIN-LAND BOOTSTRAP commit=${result.commit} replay=${Boolean(result.replay)}`);
  } else if (parsed.cmd === 'merge') {
    out(`TRAIN-LAND MERGE commit=${result.commit} tip=${result.tip} rebuilt=${result.generated.join(',')}`);
  } else if (parsed.cmd === 'squash') {
    if (result.shadow?.warning) out(`TRAIN-LAND WARN ${result.shadow.warning} divergence=${result.shadow.divergence}`);
    for (const warning of result.warnings || []) out(`TRAIN-LAND WARN ${warning}`);
    out(`TRAIN-LAND SQUASH commit=${result.commit} branch=${result.branch} tip=${result.tip} rebuilt=${result.generated.join(',')}`);
  } else if (parsed.cmd === 'verify') {
    out(`TRAIN-LAND VERIFY OK base=${result.base.slice(0, 8)} head=${result.head.slice(0, 8)} landings=${result.landings.length}`);
  } else {
    out(`TRAIN-LAND PUSH OK remote=${result.remote} branch=${result.integrationBranch} head=${result.head}`);
    // The plan of the cleanup after the landing, dry: one line, never a refusal of the landing (the exit code does not depend on it).
    let planLine = null;
    try { planLine = require(LANDED_RETIRE_MODULE).dryLine({ repo: common.repo, env: common.env, spawn: deps.spawn }); } catch { /* no cleanup engine in this copy: no line */ }
    if (planLine) out(planLine);
  }
  return 0;
}

// Reuse the owning-generator inventory so the projection retains its exact label.
function registerLabels() {
  const table = generated.OUTPUTS.find(row => row.path === registerFragments.COMPILED[2]);
  if (!table || !Array.isArray(table.args)) throw err('REGISTER_INPUT', 'register table generator unavailable');
  return { registerPath: OPEN_REGISTER_PATH, command: ['node', table.tool, ...table.args].join(' ') };
}

// Owner identities are project data, pinned to the approved bootstrap parent.
// A mutable working copy or a candidate branch cannot supply approval authority.
function registerBootstrapOwners(tree) {
  try {
    const entry = tree.get('.ai/docs/owners.json');
    if (!entry || entry.mode !== '100644') throw Error('missing regular owner list');
    const data = registerLanding.json(registerFragments.bytesOf(entry), 65536);
    registerFragments.keys(data, ['owners']);
    if (!Array.isArray(data.owners) || !data.owners.length) throw Error('empty owner list');
    data.owners.forEach(name => registerFragments.scalar(name));
    return new Set(data.owners);
  } catch {
    throw err('REGISTER_BOOTSTRAP_AUTHORITY', 'approved parent must contain a valid closed owner list');
  }
}

// Read only: the risk class of a branch against the line head (the same fork point the squash uses) and the check of the
// named readings, so the operator sees before the landing what the landing will require.
function risk(options = {}) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const git = attachGitMeta(repo, options.env || process.env, options.spawn);
    const branch = validateBranchName(options.branch, git);
    const headOid = resolveCommitOid(git, options.base || 'HEAD', 'TRAIN-LAND-HEAD');
    const tipOid = resolveCommitOid(git, `refs/heads/${branch}`, 'TRAIN-LAND-BRANCH');
    const result = riskOf(git, computeUniqueMergeBase(git, headOid, tipOid), tipOid, options);
    return { ok: result.check.ok, branch, tip: tipOid, ...result };
  } catch (e) {
    return { ok: false, code: e.code || 'TRAIN-LAND-RISK', detail: e.detail || e.message };
  }
}

function docsCheck(options) {
  try {
    const repo = path.resolve(options.repo || process.cwd());
    const git = makeGit(repo, options.env || process.env, options.spawn);
    const results = options.results || path.join(load({ root: repo, cwd: repo, env: options.env }).workRoot, 'farm', 'results');
    return require('./lib/train-docs.cjs').check({ git, testedHead: options.testedHead, head: options.head, results, gatesLog: options.gatesLog });
  } catch (e) {
    return { ok: false, verdict: 'FULL-RUN', testedHead: options.testedHead, head: options.head, reason: e.code || e.message };
  }
}

module.exports = {
  release, releaseTree, verifyRelease, elementaryRefusal,
  docsCheck,
  integration, integrationSummary,
  registerLabels,
  registerBootstrapOwners,
  parseArgs,
  buildSquashMessage,
  computeExpectedSquashTree,
  registerPlanFromGit,
  registerPlan,
  registerBootstrap,
  registerReadiness,
  registerConsumerMode,
  consumerActivationReady,
  checkConsumerOpenPackages,
  readRegisterSnapshot,
  readRegisterPackageSnapshot,
  registerTree,
  registerAuthority,
  verifyRegisterExecutionPlan,
  assertRegisterIntegration,
  registerContext,
  registerCandidate,
  validateTrainLaunch,
  squash,
  merge,
  forecast,
  candidateFacts,
  risk,
  verify,
  push,
  suite,
  run,
  main,
};

if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
