'use strict';
// Configuration and path derivation of the operator tools. Nothing here names a machine
// directory: the work root comes from protocol-manifest.json (workRoot) or from the
// directory above the main checkout, and every other path is a name under that root.
const fs = require('node:fs');
const path = require('node:path');
const { seatEnvironment } = require('../../lib/seat-heavy.cjs');

const PACKAGE = path.resolve(__dirname, '..');
const REPO = path.resolve(PACKAGE, '..', '..');
const DEFAULTS = path.join(PACKAGE, 'ops-tools.config.json');
const CAPS = path.join(PACKAGE, 'seat-caps.json');
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const plain = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
// a path that provably is not there (the only read failure that is absent; any other is unknown)
const ABSENT = new Set(['ENOENT', 'ENOTDIR']);
function refuse(code, detail) {
  return Object.assign(new Error(`${code}: ${detail}`), { code });
}
// a read that fails is CONFIG-UNREADABLE with the code of the read (reason), so a caller tells absent from unknown
function readJson(file, readFile = name => fs.readFileSync(name, 'utf8')) {
  let text;
  try { text = readFile(file); } catch (e) { throw Object.assign(refuse('CONFIG-UNREADABLE', `${file} (${(e && e.code) || 'read failed'})`), { reason: (e && e.code) || null }); }
  try { return JSON.parse(text); } catch { throw refuse('CONFIG-INVALID', `${file} is not valid JSON`); }
}
const isAbsent = e => Boolean(e) && e.code === 'CONFIG-UNREADABLE' && ABSENT.has(e.reason);
// whether a layer file is there: true, false (absent), or a throw for any other failure (a denied or busy path never reads as absent)
function present(name) {
  try { fs.statSync(name); return true; } catch (e) {
    if (e && ABSENT.has(e.code)) return false;
    throw Object.assign(refuse('CONFIG-UNREADABLE', `${name} (${(e && e.code) || 'stat failed'})`), { reason: (e && e.code) || null });
  }
}
function absolute(value) { return typeof value === 'string' && path.isAbsolute(value) && !/[\r\n\0]/.test(value); }

// The main checkout of a worktree family, from the shared Git directory. The runtime
// directory (candidate registry, launch markers) and the client registry always belong to that
// checkout, so the caller's GIT_* location variables never choose it (repo-paths commonDir).
// A git that fails inside a repository (a .git entry in the folder or above it, or one that cannot be looked at) leaves the main checkout
// unknown: refused, never the folder itself (its runtime would be another one). Outside a repository the folder is its own main (null),
// and so is a folder that provably is not there (absent: git cannot start in it, and it holds no runtime of another checkout); a folder
// that cannot be looked at is unknown (present throws).
function gitMainRoot(cwd) {
  const c = require('../../repo-paths.cjs').commonDir(cwd);
  if (c.ok) return c.root;
  if (!present(path.resolve(cwd))) return null;
  for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
    let inside;
    try { inside = present(path.join(at, '.git')); } catch { inside = true; }
    if (inside) throw refuse('CONFIG-UNREADABLE', `the main checkout of ${cwd} is unknown: ${c.message}`);
    if (path.dirname(at) === at) return null;
  }
}

function segment(value, what) {
  if (typeof value !== 'string' || !SAFE_SEGMENT.test(value)) throw refuse('CONFIG-INVALID', `${what} must be one safe path segment`);
  return value;
}
// The name of a local branch, checked part by part between its slashes: no empty part, no leading dot or dash, no two dots, no .lock end.
const branchName = v => typeof v === 'string' && v.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(part) && !part.includes('..') && !/\.(?:lock)?$/.test(part));
// One operator row of cleanup.supersededBranches: the branch, the reason, and exactly one of by (a commit of the line that holds its work)
// and source (the package that takes its work); home may name a file of the line, relative to the repository.
const isText = v => typeof v === 'string' && v.trim() !== '' && !/[\x00-\x1f\x7f]/.test(v);
function supersededRow(row) {
  if (!plain(row) || !branchName(row.branch) || !isText(row.reason) || Object.hasOwn(row, 'by') === Object.hasOwn(row, 'source')) return false;
  if (Object.hasOwn(row, 'by') ? typeof row.by !== 'string' || !/^[0-9a-f]{8,40}$/.test(row.by) : typeof row.source !== 'string' || !SAFE_SEGMENT.test(row.source)) return false;
  return !Object.hasOwn(row, 'home') || (isText(row.home) && row.home.split('/').every(part => part && part !== '.' && part !== '..') && !/[\\:]/.test(row.home));
}
function positive(value, what) {
  if (!Number.isSafeInteger(value) || value <= 0) throw refuse('CONFIG-INVALID', `${what} must be a positive integer`);
  return value;
}
function regexList(list, what) {
  if (!Array.isArray(list) || list.some(v => typeof v !== 'string' || !v)) throw refuse('CONFIG-INVALID', `${what} must be a list of non-empty strings`);
  return list.map(source => {
    try { return new RegExp(source); } catch { throw refuse('CONFIG-INVALID', `${what} holds an invalid regular expression: ${source}`); }
  });
}
function merge(base, extra) {
  if (!plain(extra)) throw refuse('CONFIG-INVALID', 'a configuration layer must be an object');
  const out = { ...base };
  for (const [key, value] of Object.entries(extra || {})) {
    out[key] = plain(value) && plain(out[key]) ? { ...out[key], ...value } : value;
  }
  return out;
}
// The work root a manifest declares: null when the manifest is absent or declares none; a manifest that is there and cannot be read or
// parsed is unknown and throws, so no other work root is chosen in its place
function manifestWorkRoot(root, readFile) {
  const file = path.join(root, 'protocol-manifest.json');
  let manifest;
  try { manifest = readJson(file, readFile); } catch (e) { if (isAbsent(e)) return null; throw e; }
  return plain(manifest) && absolute(manifest.workRoot) ? manifest.workRoot : null;
}

// Returns the validated configuration and every derived path. Options exist only for
// tests: a caller passes a root, a work root and injected readers instead of the machine.
function load(options = {}) {
  const root = path.resolve(options.root || REPO);
  const cwd = options.cwd || root;
  const readFile = options.readFile || (name => fs.readFileSync(name, 'utf8'));
  const exists = options.exists || present;
  const env = options.env || process.env;
  const main = path.resolve(options.main || gitMainRoot(cwd) || root);
  const defaults = readJson(options.defaults || DEFAULTS, readFile);
  if (!plain(defaults) || defaults.schema !== 'ops-tools/1') throw refuse('CONFIG-INVALID', 'the defaults are not an ops-tools/1 object');
  const workRoot = path.resolve(options.workRoot || env.PROTOCOL_OPS_WORK_ROOT || manifestWorkRoot(root, readFile)
    || path.join(path.dirname(main), 'ops-work'));
  // Run identity belongs to the worktree family. A branch-local manifest must not
  // hide its runners from another branch's gate. Explicit operator overrides stay shared.
  const registryRoot = path.resolve(options.workRoot || env.PROTOCOL_OPS_WORK_ROOT || manifestWorkRoot(main, readFile) || workRoot);
  const localFile = path.join(workRoot, segment(defaults.paths && defaults.paths.localConfig, 'paths.localConfig'));
  // Operator layering: shipped defaults, project selection sets, local file.
  // Seats use checkout layers only; local routing overrides need an operator grant.
  const projectFile = path.join(root, 'docs/ops/ops-tools.project.json');
  const project = exists(projectFile) ? readJson(projectFile, readFile) : {};
  const layered = merge(defaults, project);
  // Seats never depend on an unreadable, mutable policy outside their checkout.
  // Unknown/unmarked callers still need a positive grant for local execution.
  const isSeat = seatEnvironment(env);
  const localApplied = !isSeat && exists(localFile);
  const local = localApplied ? readJson(localFile, readFile) : {};
  const config = merge(layered, local);
  const operatorPolicy = !isSeat && env.PROTOCOL_OPERATOR_HEAVY === '1';
  if (!operatorPolicy) for (const key of ['heavyChecks', 'farmSubmit']) {
    if (Object.hasOwn(layered, key)) config[key] = layered[key]; else delete config[key];
  }
  const sourceOf = key => operatorPolicy && Object.hasOwn(local, key) ? localFile : Object.hasOwn(project, key) ? projectFile : (options.defaults || DEFAULTS);
  const heavyPolicy = {
    source: sourceOf('heavyChecks'),
    farmSubmitSource: config.farmSubmit === undefined ? 'derived:workRoot/farm/submit.cjs' : sourceOf('farmSubmit'),
    localFile, localApplied: operatorPolicy && localApplied, seat: isSeat,
  };
  const heavyChecks = config.heavyChecks === undefined ? 'local' : config.heavyChecks;
  if (!['local', 'farm', 'auto'].includes(heavyChecks)) throw refuse('CONFIG-INVALID', 'heavyChecks must be local, farm or auto');
  if (config.farmSubmit !== undefined && !absolute(config.farmSubmit)) throw refuse('CONFIG-INVALID', 'farmSubmit must be an absolute script path');
  let operatorSettings;
  try { operatorSettings = require('../../operator/layer.cjs').parseSettings(readJson(path.join(main, 'protocol-manifest.json'), readFile).operatorLayer); }
  // the defaults only for a manifest that is absent: one that cannot be read or parsed is unknown (its runtime would be another one)
  catch (e) { if (!isAbsent(e)) throw e; operatorSettings = require('../../operator/layer.cjs').parseSettings(); }
  const proxy = require('../proxy-health.cjs').config({ ...config.proxy, tickMs: operatorSettings.schedules.proxyMinutes * 60000 });
  const names = plain(config.paths) ? config.paths : {};
  for (const key of ['receipts', 'prompts', 'tmp', 'localConfig']) segment(names[key], `paths.${key}`);
  const author = plain(config.author) ? config.author : {};
  const manifest = exists(path.join(root, 'protocol-manifest.json')) ? readJson(path.join(root, 'protocol-manifest.json'), readFile) : {};
  const trainOnly = Object.keys(manifest.testTiers || {}).filter(test => manifest.testTiers[test]?.tier === 'trainOnly');
  for (const test of trainOnly) {
    if (!Array.isArray(manifest.tests) || !manifest.tests.includes(test) || !/^tests\/[A-Za-z0-9._-]+\.test\.cjs$/.test(test)) {
      throw refuse('CONFIG-INVALID', 'trainOnly must name an enrolled test driver');
    }
  }
  if (typeof author.baseRef !== 'string' || !author.baseRef || /[\r\n\0]/.test(author.baseRef)) throw refuse('CONFIG-INVALID', 'author.baseRef must be one commit ref');
  if (![1, 2].includes(author.defaultDepth)) throw refuse('CONFIG-INVALID', 'author.defaultDepth must be 1 or 2');
  regexList(author.ignore || [], 'author.ignore');
  regexList(author.common || [], 'author.common');
  if (author.pinWait !== undefined && (!Array.isArray(author.pinWait) || author.pinWait.some(v => typeof v !== 'string' || !/^tests\/[A-Za-z0-9._-]+\.test\.cjs$/.test(v)))) throw refuse('CONFIG-INVALID', 'author.pinWait must be a list of test drivers');
  if (!plain(author.heavy)) throw refuse('CONFIG-INVALID', 'author.heavy must be an object');
  for (const [test, trigger] of Object.entries(author.heavy)) regexList([trigger], `author.heavy[${test}]`);
  const seat = plain(config.seat) ? config.seat : {};
  for (const key of ['maxAgeHours', 'defaultCap', 'pollMs', 'waitTimeoutMs', 'verifyTimeoutMs', 'verifyPollMs']) positive(seat[key], `seat.${key}`);
  if (typeof seat.endMarker !== 'string' || !seat.endMarker) throw refuse('CONFIG-INVALID', 'seat.endMarker must be a regular expression');
  try { new RegExp(seat.endMarker); } catch { throw refuse('CONFIG-INVALID', 'seat.endMarker is not a valid regular expression'); }
  const heavy = plain(config.heavy) ? config.heavy : {};
  for (const key of ['cap', 'minFreeGb', 'waitMinutes', 'pollMs', 'trainFlagHours']) positive(heavy[key], `heavy.${key}`);
  if (typeof heavy.nodeVersion !== 'string' || !/^\d+(\.\d+)*$/.test(heavy.nodeVersion)) throw refuse('CONFIG-INVALID', 'heavy.nodeVersion must be a dotted minimum version');
  segment(heavy.queueDir, 'heavy.queueDir');
  segment(heavy.trainFlag, 'heavy.trainFlag');
  segment(heavy.runsDir, 'heavy.runsDir');
  const cleanup = plain(config.cleanup) ? config.cleanup : {};
  if (cleanup.archiveRoot !== null && !absolute(cleanup.archiveRoot)) throw refuse('CONFIG-INVALID', 'cleanup.archiveRoot must be an absolute directory or null');
  segment(cleanup.archiveName, 'cleanup.archiveName');
  regexList([cleanup.ownerSessionPattern], 'cleanup.ownerSessionPattern');
  if (!Array.isArray(cleanup.protectedBranches) || !cleanup.protectedBranches.every(branchName)) throw refuse('CONFIG-INVALID', 'cleanup.protectedBranches must be a list of branch names');
  positive(cleanup.tempRetentionDays, 'cleanup.tempRetentionDays');
  if (!Array.isArray(cleanup.treeRoots) || cleanup.treeRoots.some(v => !absolute(v))) throw refuse('CONFIG-INVALID', 'cleanup.treeRoots must be a list of absolute directories');
  const landedLists = Object.fromEntries(['disposableIgnored', 'archiveIgnored', 'archiveUntracked', 'archivePatch'].map(key => [key, regexList(cleanup[key], `cleanup.${key}`)]));
  const supersededBranches = Object.hasOwn(local.cleanup || {}, 'supersededBranches')
    ? local.cleanup.supersededBranches : defaults.cleanup.supersededBranches || [];
  if (!Array.isArray(supersededBranches) || !supersededBranches.every(supersededRow) ||
    new Set(supersededBranches.map(row => row.branch)).size !== supersededBranches.length) {
    throw refuse('CONFIG-INVALID', 'cleanup.supersededBranches must hold one row per branch: branch, reason, exactly one of by (a commit id) and source (a package), and home (a file of the line) when it is needed');
  }
  const legacy = plain(config.legacy) ? config.legacy : {};
  if (!Array.isArray(legacy.names) || legacy.names.some(n => typeof n !== 'string' || !SAFE_SEGMENT.test(n))) throw refuse('CONFIG-INVALID', 'legacy.names must be a list of safe file names');
  return {
    root, main, workRoot, config, heavyChecks, heavyPolicy, proxy,
    farmSubmit: config.farmSubmit === undefined ? path.join(workRoot, 'farm', 'submit.cjs') : config.farmSubmit,
    runtimeDir: path.join(main, operatorSettings.runtime),
    receiptRoot: path.join(workRoot, names.receipts),
    promptRoot: path.join(workRoot, names.prompts),
    tempRoot: path.join(workRoot, names.tmp),
    localFile, projectFile,
    driver: path.join(root, '.ai', 'bin', 'protocol-test.cjs'),
    gates: path.join(root, '.ai', 'bin', 'protocol-gates.cjs'),
    validator: path.join(root, '.ai', 'bin', 'protocol-validate.cjs'),
    author: {
      baseRef: author.baseRef,
      defaultDepth: author.defaultDepth,
      manifestTestOnly: new Set(Array.isArray(author.manifestTestOnly) ? author.manifestTestOnly : []),
      ignore: regexList(author.ignore || [], 'author.ignore'),
      common: Array.isArray(author.common) ? author.common.filter(v => typeof v === 'string') : [],
      trainOnly,
      pinWait: Array.isArray(author.pinWait) ? [...author.pinWait] : [],
      heavy: Object.fromEntries(Object.entries(author.heavy).map(([name, source]) => [name, new RegExp(source)])),
    },
    seat: {
      maxAgeMs: seat.maxAgeHours * 3600000,
      endMarker: new RegExp(seat.endMarker, 'm'),
      defaultCap: seat.defaultCap,
      pollMs: seat.pollMs,
      waitTimeoutMs: seat.waitTimeoutMs,
      verifyTimeoutMs: seat.verifyTimeoutMs,
      verifyPollMs: seat.verifyPollMs,
    },
    legacyNames: legacy.names,
    heavy: {
      cap: heavy.cap, minFreeGb: heavy.minFreeGb, nodeVersion: heavy.nodeVersion, waitMinutes: heavy.waitMinutes, pollMs: heavy.pollMs,
      trainFlagMs: heavy.trainFlagHours * 3600000,
      queueDir: path.join(workRoot, heavy.queueDir),
      trainFlag: path.join(workRoot, heavy.trainFlag),
      runsDir: path.join(registryRoot, heavy.runsDir),
    },
    cleanup: {
      archiveRoot: cleanup.archiveRoot || path.join(workRoot, cleanup.archiveName),
      ownerSessionPattern: new RegExp(cleanup.ownerSessionPattern, 'i'),
      protectedBranches: cleanup.protectedBranches,
      reservedNames: [...Object.values(names), heavy.queueDir, heavy.trainFlag, heavy.runsDir, cleanup.archiveName],
      tempRetentionMs: cleanup.tempRetentionDays * 86400000,
      treeRoots: cleanup.treeRoots.map(r => path.resolve(r)),
      supersededBranches,
      ...landedLists,
    },
  };
}

// The modes of the landing checks, refuse or warn. They come from the shipped file alone: no project or local layer changes a check.
// Only a recorded dry run with a branch lacking a fix path changes a refusal to a warning.
function landingDeadEnds(check) {
  const names = readJson(DEFAULTS).landing?.deadEnds?.[check];
  if (!Array.isArray(names) || !names.every(branchName)) throw refuse('CONFIG-INVALID', 'landing.deadEnds.' + check);
  return names;
}
const LANDING_CHECKS = Object.freeze(['readingRecords', 'squashMarkers', 'precertMarkers']);
function loadLandingModes(options = {}) {
  const file = options.file || DEFAULTS, data = readJson(file, options.readFile);
  const modes = plain(data) && plain(data.landing) ? data.landing : {};
  return Object.fromEntries(LANDING_CHECKS.map(key => {
    if (!['refuse', 'warn'].includes(modes[key])) throw refuse('CONFIG-INVALID', `landing.${key} of ${file} must be refuse or warn`);
    return [key, modes[key]];
  }));
}

// The client NAME patterns are data; the caps are not. The caps live in the seat policy
// (docs/ops/seat-policy.json of the main checkout, read through .ai/bin/lib/seat-policy.cjs),
// so a stale shipped number can never enforce anything. A table that still carries a cap is
// refused, never silently ignored.
function loadSeatCaps(options = {}) {
  const file = options.file || CAPS;
  const data = readJson(file, options.readFile || (name => fs.readFileSync(name, 'utf8')));
  if (!plain(data) || data.schema !== 'seat-caps/1') throw refuse('SEAT-CAPS-INVALID', `${file} is not a seat-caps/1 object`);
  if (!Array.isArray(data.clients) || !data.clients.length) throw refuse('SEAT-CAPS-INVALID', 'clients must be a non-empty list');
  const seen = new Set();
  const clients = data.clients.map((row, index) => {
    if (!plain(row) || typeof row.name !== 'string' || !SAFE_SEGMENT.test(row.name)) throw refuse('SEAT-CAPS-INVALID', `clients[${index}].name is not a safe client name`);
    if (seen.has(row.name)) throw refuse('SEAT-CAPS-INVALID', `client ${row.name} is named twice`);
    seen.add(row.name);
    if (Object.hasOwn(row, 'cap')) throw refuse('SEAT-CAPS-INVALID', `clients[${index}].cap must not be here: the caps live in the seat policy`);
    return { name: row.name, patterns: regexList(row.patterns, `clients[${index}].patterns`) };
  });
  return { clients };
}

// The seat policy of the host. -> { ok, configured, policy, file, code, detail }.
// The canonical file is the policy of the MAIN checkout, so every worktree of the repository
// reads the same policy. An additional host file (--caps) may only TIGHTEN it; the test
// injection (OK_SEAT_POLICY_FILE) replaces it. An absent canonical file is an UNCONFIGURED
// host (no client and no route cap; the total default of the ops config stays in force).
// Every other failure is a refusal with a named reason: the caller exits 2 and never falls
// back to "uncapped" and never falls back to a shipped table.
function loadSeatPolicy(options = {}) {
  // General configuration and the run registry do not need seat-policy readers.
  // Load the guarded helper only when an operation actually requests the policy.
  const seatPolicy = require('../../lib/seat-policy.cjs');
  const main = path.resolve(options.main || REPO);
  const canonical = seatPolicy.canonicalFile(main);
  const env = options.env || process.env;
  const injected = typeof env[seatPolicy.ENV] === 'string' && env[seatPolicy.ENV].trim() ? env[seatPolicy.ENV].trim() : null;
  const read = seatPolicy.resolvePolicy({ canonical, named: options.file || null, injected, now: options.now });
  if (read.ok) return { ok: true, configured: read.configured, policy: read.policy, file: read.file };
  return { ok: false, configured: false, policy: null, file: read.file, code: read.code, detail: read.detail };
}

module.exports = { PACKAGE, REPO, DEFAULTS, CAPS, plain, refuse, readJson, absolute, gitMainRoot, load, landingDeadEnds, loadLandingModes, loadSeatCaps, loadSeatPolicy, merge };
