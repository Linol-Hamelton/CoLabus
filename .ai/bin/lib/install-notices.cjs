'use strict';
// What the installer says of the state a project keeps beside the kernel files, and the line-end rules it writes for them.
// notices() only reads: a notice changes no byte and no exit code. A fault of one notice is named on its own line and the
// others still print.
//   HIDDEN_BY_GIT     installed files (and the folders of reports and journals) that an ignore rule of the project hides: a
//                     commit does not carry them, so a clone and a linked worktree have no kernel there
//   STALE_COPIES      other checkouts of the project with another kernel version or with other bytes in the files git hides here
//                     or there
//   CLIENT_REGISTRY   no client is marked present, or a present client lists none of the models the shipped bank names for it
//   WRITE_BOUNDARY    the project has no list of its own for the write boundary of the work drive
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const TEMPLATE = 'docs/ops/CANDIDATES-TEMPLATE.md';
const BANK = '.ai/bin/access/model-bank.json';
const PROJECT_ALLOW = '.ai/project/ops/write-boundary.allow.json';
// Files of the kernel format that a project writes itself and the selection reads with LF line ends only.
const PROJECT_INPUTS = ['docs/ops/seat-policy.json', 'docs/ops/routes/cli-routes.json', 'docs/ops/routes/route-catalog.json',
  'tools/assign/route-limits.json', 'tools/assign/owner-rules.json'];
// A new file in each folder stands for the folder: a rule that hides it hides every later report or journal.
const FOLDERS = ['docs/reviews/', '.ai/worklog/'];
const NEW_FILE = 'new-entry.md';
const NEEDS_CRLF = /\.(?:cmd|bat)$/i;

// The rules of the protocol block of .gitattributes. The bank and the review template are bound by bytes, so the folders of a
// bank carry a rule for files a later release adds.
function attributeLines(managed, integration) {
  const paths = [...new Set([...managed, ...integration, '.ai/**', 'AGENTS.md', 'CLAUDE.md', 'templates/reviews/REVIEW.md',
    'docs/product/assignment-bank/*.json', 'docs/ops/model-bank/*.json', TEMPLATE, ...PROJECT_INPUTS])];
  return [...paths.filter(p => !NEEDS_CRLF.test(p)).map(p => `${p} text eol=lf`), ...paths.filter(p => NEEDS_CRLF.test(p)).map(p => `${p} text eol=crlf`)];
}

function git(cwd, args, input) {
  const r = spawnSync('git', args, { env: require('../repo-paths.cjs').closedGitEnv(), cwd, input, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r;
}
const firstOf = (list, limit) => `${list.slice(0, limit).join(', ')}${list.length > limit ? ` and ${list.length - limit} more` : ''}`;

// The installed paths git hides. A tracked file is never one of them: check-ignore leaves it out by itself.
function hiddenFiles(target, manifest) {
  const files = [...FOLDERS.map(p => p + NEW_FILE), ...(manifest.managed || []), ...(manifest.integration || []), ...(manifest.state || []).map(s => `.ai/${s}`),
    'protocol-manifest.json', TEMPLATE].filter(p => p !== '.ai/docs/clients.json');
  const r = git(target, ['check-ignore', '-z', '--stdin'], `${[...new Set(files)].join('\0')}\0`);
  if (![0, 1].includes(r.status)) throw Object.assign(Error('check-ignore'), { code: `git-exit-${r.status}` });
  return r.stdout.split('\0').filter(Boolean);
}
function hiddenLine(hidden) {
  if (!hidden.length) return null;
  const names = hidden.map(p => FOLDERS.find(f => f + NEW_FILE === p) || p);
  return `HIDDEN_BY_GIT count=${names.length}: ${firstOf(names, 5)}; an ignore rule of the project hides these kernel paths, so a commit, a clone and a linked worktree do not carry them; `
    + 'way out: add an exception after that rule in .gitignore (for a hidden folder tools/ the line !/tools/), then git add the paths and commit';
}

function installedManifest(dir) {
  try { const m = JSON.parse(fs.readFileSync(path.join(dir, 'protocol-manifest.json'), 'utf8')); return m?.role === 'installed' ? m : null; }
  catch { return null; }
}
const realOf = dir => { try { const real = fs.realpathSync(dir); return process.platform === 'win32' ? real.toLowerCase() : real; } catch { return null; } };
// The other checkouts of the project, from one read of git worktree list. A checkout without an installed kernel has no old copy.
function staleLine(target, manifest, hidden) {
  const r = git(target, ['worktree', 'list', '--porcelain']);
  if (r.status !== 0) throw Object.assign(Error('worktree list'), { code: `git-exit-${r.status}` });
  const own = realOf(target), stale = [];
  for (const dir of r.stdout.split(/\r?\n/).filter(l => l.startsWith('worktree ')).map(l => l.slice(9))) {
    const other = realOf(dir) === own ? null : installedManifest(dir);
    if (!other) continue;
    // That checkout has its own ignore rules and its own index: a file it hides stays unnamed there when this one tracks it.
    const same = other.protocolVersion === manifest.protocolVersion;
    let there = [], unread = null;
    if (same) try { there = hiddenFiles(dir, manifest); } catch (e) { unread = e.code || 'error'; }
    const differ = [...new Set([...hidden, ...there])].filter(rel => {
      const want = manifest.contentDigest?.[rel];
      if (!want) return false;
      try { return `sha256:${crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex')}` !== want; } catch { return true; }
    }).length;
    const why = [...(same ? [] : [`version ${other.protocolVersion || 'unknown'}`]), ...(differ ? [`${differ} hidden kernel files differ`] : []), ...(unread ? [`hidden files not checked: ${unread}`] : [])];
    if (why.length) stale.push(`${path.resolve(dir)} (${why.join(', ')})`);
  }
  return stale.length ? `STALE_COPIES count=${stale.length}: ${firstOf(stale, 20)}; the installed version is ${manifest.protocolVersion}; nothing was changed there; `
    + 'way out: commit this install and merge it there; files that git hides need the exception of .gitignore first, or an install in that checkout' : null;
}

function clientLine(target, source) {
  let registry;
  try { registry = require('./client-registry.cjs').read(undefined, target); }
  catch (e) { if (e.code === 'CLIENT_REGISTRY_MISSING') return null; throw e; }
  const file = require('./client-registry.cjs').resolve(undefined, target).file;
  const present = Object.entries(registry.clients).filter(([, c]) => c?.present === true);
  const kept = `an update never changes ${file}; way out: register and verify the clients there (docs/product/LAUNCH.md, section 2)`;
  if (!present.length) return `CLIENT_REGISTRY no client is marked present, so no seat can start; ${kept}`;
  let bank;
  try { bank = JSON.parse(fs.readFileSync(path.join(source, BANK), 'utf8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const key = id => String(id).toLowerCase().split('/').pop();
  const unknown = present.filter(([name, c]) => {
    const shipped = new Set(bank.filter(row => row.client === name).map(row => key(row.id)));
    return shipped.size && !(Array.isArray(c.models) ? c.models : []).some(id => shipped.has(key(id)));
  }).map(([name]) => name);
  return unknown.length ? `CLIENT_REGISTRY the models list of ${firstOf(unknown, 10)} names none of the models the shipped model bank gives that client; ${kept}` : null;
}

function boundaryLine(target) {
  return fs.existsSync(path.join(target, PROJECT_ALLOW)) ? null
    : `WRITE_BOUNDARY ${PROJECT_ALLOW} is absent: the project has no list of its own, and a launch reads the list the variable OK_WRITE_BOUNDARY_ALLOW names, else the shipped example; `
      + 'way out: copy docs/ops/write-boundary.allow.json there and set drive and allow in the copy, or name a list in that variable; the shipped file is held by its digest and is not edited';
}

// The lines of an install or an update that has ended. target: the project; source: the kernel checkout it was installed from.
function notices({ target, source }) {
  const manifest = installedManifest(target), out = [];
  if (!manifest) return out;
  const add = (name, line) => {
    try { const text = line(); if (text) out.push(`NOTICE ${text}`); }
    catch (e) { out.push(`NOTICE ${name} not checked (${e.code || 'error'})`); }
  };
  if (fs.existsSync(path.join(target, '.git'))) {
    let hidden = [];
    add('HIDDEN_BY_GIT', () => hiddenLine(hidden = hiddenFiles(target, manifest)));
    add('STALE_COPIES', () => staleLine(target, manifest, hidden));
  }
  add('CLIENT_REGISTRY', () => clientLine(target, source));
  add('WRITE_BOUNDARY', () => boundaryLine(target));
  return out;
}

module.exports = { notices, attributeLines, PROJECT_INPUTS, PROJECT_ALLOW };
