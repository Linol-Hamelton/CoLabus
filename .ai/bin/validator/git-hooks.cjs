'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Read-only Git queries never inherit command or repository redirection. Config
// inspection deliberately retains the user's system/global configuration files.
function gitRead(root, args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_/i.test(key) && !/^GIT_CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)$/i.test(key)) delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_OPTIONAL_LOCKS = '0';
  const result = spawnSync('git', ['-c', 'core.hooksPath=disabled', '-c', 'core.fsmonitor=false', '--no-pager', ...args], {
    cwd: root, env: require('../repo-paths.cjs').closedGitEnv(env), windowsHide: true, encoding: 'utf8', timeout: 10000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { code: result.error || !Number.isInteger(result.status) ? -1 : result.status,
    output: result.stdout || '' };
}

// A hook manager the owner may permit (HOST-FIXES-2.0.3 row B4): the manager and
// the exact core.hooksPath values it writes into the configuration of the repository (never the system or global
// configuration of the machine). Closed: no other manager, value or scope is ever permitted, and a permitted value
// is still reported, as a warning that names the permission.
const KNOWN_HOOK_MANAGERS = Object.freeze({ husky: Object.freeze(['.husky/_', '.husky']) });
const REPOSITORY_SCOPES = Object.freeze(['local', 'worktree']);
const PERMISSION_KEY = 'ruleGates.hookManager';
const plain = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function calendarDate(text) {
  if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const d = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text;
}

// The directory resolves inside the repository: the deepest existing entry of its path (a dangling link included)
// is followed by realpath, and a link that leads out of the root or cannot be followed is outside.
function insideRepository(root, relative) {
  let base;
  try { base = fs.realpathSync(root); } catch { return false; }
  let probe = path.resolve(base, relative);
  for (;;) {
    try { fs.lstatSync(probe); break; } catch {
      const up = path.dirname(probe);
      if (up === probe) return false;
      probe = up;
    }
  }
  let real;
  try { real = fs.realpathSync(probe); } catch { return false; }
  const rel = path.relative(base, real);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The owner's permission is the host key ruleGates.hookManager of protocol-manifest.json (ruleGates survives an
// update of the kernel; the installer never writes this key):
//   { "manager": "husky", "hooksPath": ".husky/_", "approvedBy": "<the owner's name>", "date": "YYYY-MM-DD" }
// -> null (no record), { problem } (a record that is no permission) or { manager, hooksPath, approvedBy, date }.
function hookManagerPermission(root) {
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8')); } catch { return null; }
  if (!plain(manifest) || !plain(manifest.ruleGates) || !Object.hasOwn(manifest.ruleGates, 'hookManager')) return null;
  const p = manifest.ruleGates.hookManager;
  if (!plain(p)) return { problem: 'it is not an object' };
  if (typeof p.manager !== 'string' || !Object.hasOwn(KNOWN_HOOK_MANAGERS, p.manager)) {
    return { problem: `manager is not a known hook manager (${Object.keys(KNOWN_HOOK_MANAGERS).join(', ')})` };
  }
  const known = KNOWN_HOOK_MANAGERS[p.manager];
  if (typeof p.hooksPath !== 'string' || !known.includes(p.hooksPath)) {
    return { problem: `hooksPath is not a hook directory of ${p.manager} (${known.join(', ')})` };
  }
  const owner = typeof p.approvedBy === 'string' ? p.approvedBy.trim() : '';
  if (owner.length < 2 || owner.length > 80 || /[\u0000-\u001f\u007f<>]/.test(owner)) {
    return { problem: 'approvedBy does not name the owner who gave the permission' };
  }
  if (!calendarDate(p.date)) return { problem: 'date is not a calendar date YYYY-MM-DD' };
  if (!insideRepository(root, p.hooksPath)) return { problem: `${p.hooksPath} resolves outside the repository` };
  return { manager: p.manager, hooksPath: p.hooksPath, approvedBy: owner, date: p.date };
}

// The way out a refusal names. Only closed-table values and fixed words are printed, never a configured value.
function permissionHint(scope, values, permission) {
  if (permission && permission.problem) return `; ${PERMISSION_KEY} of protocol-manifest.json is no permission: ${permission.problem}`;
  const manager = Object.keys(KNOWN_HOOK_MANAGERS).find(name => values.every(v => KNOWN_HOOK_MANAGERS[name].includes(v)));
  if (!REPOSITORY_SCOPES.includes(scope)) return permission || manager ? `; ${PERMISSION_KEY} permits a hook manager in the configuration of the repository (local, worktree) only` : '';
  if (permission) return `; the value is not the ${permission.manager} directory ${permission.hooksPath} that ${PERMISSION_KEY} permits`;
  if (!manager || new Set(values).size !== 1) return '';
  return `; it is the hook directory of ${manager}: the owner may permit exactly this value by adding to protocol-manifest.json `
    + `"ruleGates": { "hookManager": { "manager": "${manager}", "hooksPath": "${values[0]}", "approvedBy": "<the owner's name>", "date": "YYYY-MM-DD" } }`;
}

// CM-80: planted Git config stops validation; planted hook files are advisory.
// Values and hook bodies never enter diagnostics and no hook is executed.
function checkGitHooks(root, gitUsable, report) {
  if (!gitUsable) return;
  const permission = hookManagerPermission(root);
  let permitted = false;
  // --get-all reads even shadowed values; a safe final override cannot hide a
  // hostile earlier scope. The command-line disabling value is excluded by
  // inspecting the persistent scopes separately, including worktree config.
  for (const scope of ['system', 'global', 'local', 'worktree']) {
    const got = gitRead(root, ['config', '--includes', `--${scope}`, '--null', '--get-all', 'core.hooksPath']);
    if (got.code === 0) {
      if (got.output.split('\0').some(value => value !== '')) {
        const values = got.output.split('\0').filter(value => value !== '');
        if (REPOSITORY_SCOPES.includes(scope) && permission && !permission.problem && values.every(value => value === permission.hooksPath)) {
          // without extensions.worktreeConfig the worktree scope reads the local file again: one warning names it
          if (!permitted) report('CM-80', 'WARN', `GIT-HOOK-CONFIG: core.hooksPath in ${scope} configuration is the ${permission.manager} hook directory ${permission.hooksPath} permitted by ${PERMISSION_KEY} of protocol-manifest.json (approved by ${permission.approvedBy}, ${permission.date}); its hooks run on Git commands`);
          permitted = true;
        } else {
          report('CM-80', 'FAIL', `GIT-HOOK-CONFIG: nonempty core.hooksPath in ${scope} configuration permits hook execution${permissionHint(scope, values, permission)}`);
        }
      }
    } else if (got.code !== 1) {
      report('CM-80', 'WARN', `GIT-HOOK-UNAVAILABLE: cannot inspect ${scope} configuration`);
    }
  }
  const common = gitRead(root, ['rev-parse', '--git-common-dir']);
  if (common.code !== 0 || !common.output.trim()) {
    report('CM-80', 'WARN', 'GIT-HOOK-UNAVAILABLE: cannot resolve common hook directory');
    return;
  }
  const hooks = path.resolve(root, common.output.trim(), 'hooks');
  let entries;
  try { entries = fs.readdirSync(hooks, { withFileTypes: true }); } catch (error) {
    if (error.code !== 'ENOENT') report('CM-80', 'WARN', 'GIT-HOOK-UNAVAILABLE: cannot list common hook directory');
    return;
  }
  let count = 0;
  for (const entry of entries) {
    if (/\.sample$/i.test(entry.name) || entry.isDirectory()) continue;
    try {
      const stat = fs.lstatSync(path.join(hooks, entry.name));
      if (stat.isSymbolicLink() || (stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111)))) count++;
    } catch { count++; }
  }
  if (count) report('CM-80', 'WARN', `GIT-HOOK-FILE: ${count} executable non-sample hook(s) in common Git directory`);
}

module.exports = { gitRead, checkGitHooks, hookManagerPermission, KNOWN_HOOK_MANAGERS };
