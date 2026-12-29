'use strict';
// Cheap read-only integrity probe of the repository state every git command and
// every launch silently depends on. After an interrupted write (a power loss),
// a file can keep its size while its tail is zero bytes; git then refuses every
// command with "bad config line" and nothing names the cause. This probe names
// it before a session starts: each unreadable state file is reported with its
// path and the human restore step. Restoration is always a person's act (from a
// backup, another checkout or the tracked source); nothing here writes,
// truncates or repairs any file.
//
// Probed files, when present:
//   <gitdir>/config                 parses as git config and holds no zero byte
//   <root>/.ai/runtime/CANDIDATES.md  the candidate registry table parses
//   <root>/.ai/runtime/claims.json    the claims state parses as its JSON shape
//
// A worktree's .git is a file holding a gitdir pointer; the config then lives
// in the common directory named by the gitdir's commondir file. Resolution is
// pure filesystem reading: the probe must work while git itself is broken.

const fs = require('node:fs');
const path = require('node:path');
const { devNull } = require('node:os');
const { spawnSync } = require('node:child_process');
const { parseRegistry } = require('./candidate-registry.cjs');
const { closedGitEnv } = require('../repo-paths.cjs');

const RUNTIME_FILES = Object.freeze({
  registry: path.join('.ai', 'runtime', 'CANDIDATES.md'),
  claims: path.join('.ai', 'runtime', 'claims.json'),
});
// All probed files are small text state; a bigger one is already an anomaly.
const MAX_PROBED_BYTES = 16 * 1024 * 1024;
const ZERO_REASON = 'contains zero bytes (size kept, tail zeroed: the shape of a file caught by a power loss mid-write)';

function problem(file, reason) {
  return { file, reason };
}

// Locate the nearest checkout boundary before Git can read a damaged config.
// Resolve directory aliases first so a start from a symlinked subdirectory uses
// the same ancestor tree as Git. An exported tree keeps its supplied root.
function resolveRepositoryRoot(root) {
  const input = path.resolve(root);
  let start;
  try { start = fs.realpathSync(input); } catch { return input; }
  for (let dir = start; ; ) {
    try { fs.lstatSync(path.join(dir, '.git')); return dir; }
    catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error; }
    const parent = path.dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function readProbeFile(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) return { problem: 'is not a regular file' };
  if (stat.size > MAX_PROBED_BYTES) return { problem: `is ${stat.size} bytes, above the ${MAX_PROBED_BYTES} byte probe bound` };
  return { bytes: fs.readFileSync(file) };
}

// Git owns its config grammar, including headers written by installed helpers.
// Parse only these bytes through stdin, outside any checkout and without include,
// global/system config or environment-injected entries. No repository command or
// config write runs here. A valid final line need not end with LF (Git permits it).
// Never forward stdout/stderr: either may contain credentials from the input.
// Returns 0 for a config Git accepts, the number of the line Git names, or null
// when Git gave no answer. An answer that names no line throws.
function parseGitConfig(text) {
  // Git for Windows refuses Node's namespaced device path; its DOS device name
  // works without that prefix. POSIX needs the complete standard-library path.
  const env = closedGitEnv(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? path.basename(devNull) : devNull, GIT_CONFIG_COUNT: '0' });
  const result = spawnSync('git', ['config', '--file', '-', '--no-includes', '--list'], {
    input: text, encoding: 'utf8', cwd: path.parse(process.cwd()).root, env,
    stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true, timeout: 10000,
    maxBuffer: 64 * 1024,
  });
  if (!result.error && result.status === 0) return 0;
  // A named line counts even beside an error of the call: Git stops reading at the
  // bad line, and the unread rest of a long input then fails as a broken pipe.
  const badLine = /bad config line (\d+)/.exec(result.stderr || '');
  if (badLine) return Number(badLine[1]);
  // Git that answers leaves its own exit code. The time limit and a refused spawn
  // leave none; a process that Windows ended, or could not initialise under load,
  // carries an NTSTATUS error in its place.
  if (result.status === null || result.status >= 0xC0000000) return null;
  throw new Error('git config syntax check returned an unrecognised refusal');
}

// Resolve the git config of a checkout without running git: the .git directory,
// or the worktree pointer file and its common directory. Null when there is no
// resolvable config (an exported tree, a bare layout this probe does not know);
// absence is not corruption, so the probe skips it.
function resolveGitConfig(root) {
  try {
    const dotGit = path.join(root, '.git');
    const stat = fs.lstatSync(dotGit);
    let gitDir;
    if (stat.isDirectory()) {
      gitDir = dotGit;
    } else if (stat.isFile()) {
      if (stat.size > 4096) return null;
      const match = /^gitdir: (.+?)\r?\n?$/.exec(fs.readFileSync(dotGit, 'utf8'));
      if (!match) return null;
      gitDir = path.resolve(root, match[1]);
      const own = path.join(gitDir, 'config');
      if (!fs.existsSync(own)) {
        const commonFile = path.join(gitDir, 'commondir');
        if (!fs.existsSync(commonFile) || fs.statSync(commonFile).size > 4096) return null;
        gitDir = path.resolve(gitDir, fs.readFileSync(commonFile, 'utf8').trim());
      }
    } else {
      return null;
    }
    const config = path.join(gitDir, 'config');
    return fs.existsSync(config) ? config : null;
  } catch {
    return null;
  }
}

function checkGitConfig(root) {
  const file = resolveGitConfig(root);
  if (file === null) return [];
  const read = readProbeFile(file);
  if (read.problem) return [problem(file, `git config ${read.problem}`)];
  if (read.bytes.includes(0)) {
    const first = read.bytes.indexOf(0);
    const line = read.bytes.subarray(0, first).toString('utf8').split('\n').length;
    return [problem(file, `git config ${ZERO_REASON}; first zero byte at offset ${first}, line ${line}`)];
  }
  let badLine;
  try { badLine = parseGitConfig(read.bytes); }
  catch { return [problem(file, 'git config syntax check unavailable; integrity is unknown (git refused without naming a line: repeat the start before restoring this file)')]; }
  // No answer is no finding: the bytes were read and hold no zero byte, only their
  // syntax stays unknown. A loaded machine must not lose a session for that.
  if (badLine === null) {
    return [{ ...problem(file, 'git config syntax was not checked, git gave no answer; do not restore this file for that, repeat the check later (git status names a bad config line)'), unchecked: true }];
  }
  if (badLine !== 0) {
    return [problem(file, `git config does not parse: bad config line ${badLine} (git will refuse every command until the file is restored)`)];
  }
  return [];
}

function checkRegistry(root) {
  const file = path.join(root, RUNTIME_FILES.registry);
  if (!fs.existsSync(file)) return [];
  const read = readProbeFile(file);
  if (read.problem) return [problem(file, `candidate registry ${read.problem}`)];
  if (read.bytes.includes(0)) return [problem(file, `candidate registry ${ZERO_REASON}`)];
  // A stub without any pipe row makes no table claim yet. Every table-bearing
  // document uses the live registry parser, including its Markdown masking,
  // seven-cell grammar, orphan policy, encoding and semantic checks.
  if (!/^\s*\|/m.test(read.bytes.toString('utf8'))) return [];
  try { parseRegistry(read.bytes); }
  catch (error) {
    const line = Number.isInteger(error.line) ? ` at line ${error.line}` : '';
    // Only canonical reason tokens are safe to show, never input text.
    const reason = /^[A-Za-z-]+$/.test(error.reason || '') ? ` (${error.reason})` : '';
    return [problem(file, `candidate registry does not parse${line}${reason}`)];
  }
  return [];
}

function checkClaims(root) {
  const file = path.join(root, RUNTIME_FILES.claims);
  if (!fs.existsSync(file)) return [];
  const read = readProbeFile(file);
  if (read.problem) return [problem(file, `claims state ${read.problem}`)];
  if (read.bytes.includes(0)) return [problem(file, `claims state ${ZERO_REASON}`)];
  let parsed;
  try {
    parsed = JSON.parse(read.bytes.toString('utf8'));
  } catch (error) {
    // The parse message can quote content; only its position is safe to carry.
    const at = /position (\d+)/.exec(error.message || '');
    return [problem(file, `claims state is not valid JSON${at ? ` (at position ${at[1]})` : ''}`)];
  }
  // The state is an object, optionally carrying a claims array. An incomplete
  // object is allowed; arrays, null and scalars are not a claims state.
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return [problem(file, 'claims state top level is not an object')];
  }
  if (Object.hasOwn(parsed, 'claims') && !Array.isArray(parsed.claims)) {
    return [problem(file, 'claims state holds a claims member that is not an array')];
  }
  return [];
}

// The whole probe: every present state file is looked at, so one run names all
// broken files, not just the first. Read-only by construction. An entry marked
// unchecked notes a check that could not run and never makes ok false.
function check(root) {
  const base = resolveRepositoryRoot(root);
  const problems = [
    ...checkGitConfig(base),
    ...checkRegistry(base),
    ...checkClaims(base),
  ];
  return { ok: problems.every(p => p.unchecked), problems };
}

module.exports = { check, parseGitConfig, resolveGitConfig, resolveRepositoryRoot, RUNTIME_FILES };
