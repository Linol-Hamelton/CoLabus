#!/usr/bin/env node
'use strict';
// kernel-install: install (or update) the CoLabus kernel into a HOST project from the PRODUCT repository.
//   node docs/ops/kernel-install.cjs --target <project> [--profile owner-full|operator-lite] [--host-role owner|staff [--confirm-host-role-change]] [--update] [--dry-run]
// What it does, in order: refuse anything unsafe before the first write; run the base installer of this checkout
// (.ai/bin/protocol-setup.cjs --Target <project>, with --Force on --update); then migrate a candidate registry heading an earlier
// skeleton wrote (registryPlan below; any other registry the grammar refuses stops the install first); then write the kernel block into the project's
// AGENTS.md and CLAUDE.md; then run the project's validator and the layer lint and print the result.
// The host owns AGENTS.md and CLAUDE.md. The kernel owns exactly one marker block in each:
//   <!-- colabs-kernel:start --> ... <!-- colabs-kernel:end -->
// A file that is absent is created with the block alone; a file that holds the block gets the block replaced in place; a file
// without the block gets the block in front of its original bytes (after a byte order mark, when it has one). Every host byte
// outside the block stays as it was: byte order mark, CRLF or LF, a last line without a newline. One exception: a file whose
// bytes equal the digest the project's installed protocol-manifest.json recorded for it is a kernel copy from an earlier install
// (when AGENTS.md was a managed file), so it is replaced by the block. The block texts come from docs/product/host-block/ of
// this checkout, which only a product build writes; a development checkout is refused.
// Last, when the install and its checks are green, it registers the operator layer schedules in the installed copy
// (.ai/bin/operator/schedule.cjs install: the state tick and the silence alert; Windows Task Scheduler, the crontab lines elsewhere).
// The host opts out with "operatorLayer": { "schedules": { "enabled": false } } in its protocol-manifest.json; the environment name
// COLABUS_SCHEDULER=dry or off keeps builds and tests from touching the scheduler of the machine. A failed registration is reported and
// the validator of the host warns (CM-73); it does not fail the install.
// --host-role writes the role of the computer into the protocol-manifest.json of the project: owner (the owner's computer) or staff (an
// employee's computer, where the session hooks write no journals, locks or evidence). Without it an existing role is kept and none is
// invented. A role that already stands in the project is never changed by a typo: a different one is refused unless the same command
// carries --confirm-host-role-change. Both flags are checked before the first write; --dry-run reports the role.
// A LINKED GIT WORKTREE as the target (HOST-FIXES-2.0.3 rows B1 and B3). Two writes of an install belong to the MAIN checkout of
// the project, not to the worktree: the registry heading migration (the live registry lives in the main checkout) and the host
// assignment mode file (tools/assign/host-mode.cjs reads it there). The dry run and the real run print one line
// "outside-target: ..." that names every path outside the target the run will write (or "none"). --stay-in-target writes nothing
// outside the target: each such write is skipped, named, and the line says what to run in the main checkout after the merge. The
// schedules point at the target path, which is wrong for a worktree that is merged and removed: in a linked worktree they are not
// registered unless --schedules asks for it, and the run prints the command for the main checkout. An install into a main checkout
// behaves as before.
// The host assignment mode (row C1): when the main checkout has no .ai/runtime/assignment-mode.json, a real run creates it in mode
// advise (schema assignment-mode/1, no class, expiry MODE_DAYS days ahead) and prints it; an existing file is never replaced, and
// the installer never writes mode assign.
// Line ends after the attributes (row B5): a tracked file the protocol block of .gitattributes marks eol=lf whose working copy holds
// CRLF while its index content is LF (a worktree checked out under core.autocrlf=true before the attribute existed) gets the index
// content as its working copy, inside the target only; the run names each file and refreshes the index.
// It never commits or pushes. The shared atomic writer may clean up its own temporary file.
// Exit 0 done, 1 install or checks failed, 2 refused or bad usage.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const textSafe = require('../../.ai/bin/lib/text-safe.cjs');
const pathSafe = require('../../.ai/bin/lib/path-safe.cjs');
const setupApi = require('../../.ai/bin/protocol-setup.cjs');

const SOURCE = path.resolve(__dirname, '..', '..');
const SETUP = path.join(SOURCE, '.ai', 'bin', 'protocol-setup.cjs');
const BLOCKS = { 'AGENTS.md': 'docs/product/host-block/AGENTS.block.md', 'CLAUDE.md': 'docs/product/host-block/CLAUDE.block.md' };
const START = '<!-- colabs-kernel:start -->';
const END = '<!-- colabs-kernel:end -->';

class Refusal extends Error { constructor(id, message) { super(message); this.id = id; } }

function parseArgs(argv) {
  const o = { target: '', update: false, dryRun: false, profile: undefined };
  let profileSeen = false;
  let roleSeen = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--target') { if (i + 1 >= argv.length) throw new Error('--target needs a path'); o.target = argv[++i]; }
    else if (a.startsWith('--target=')) o.target = a.slice(9);
    else if (a === '--update') o.update = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--profile' || a.startsWith('--profile=')) {
      if (profileSeen) throw new Error('--profile was specified twice');
      profileSeen = true;
      o.profile = a === '--profile' ? argv[++i] : a.slice(10);
      if (!['owner-full', 'operator-lite'].includes(o.profile)) throw new Error('--profile needs owner-full or operator-lite');
    }
    else if (a === '--host-role' || a.startsWith('--host-role=')) {
      if (roleSeen) throw new Error('--host-role was specified twice');
      roleSeen = true;
      const value = a === '--host-role' ? argv[++i] : a.slice(12);
      if (!setupApi.HOST_ROLES.includes(value)) throw new Error('--host-role needs owner or staff');
      o.hostRole = value;
    }
    else if (a === '--confirm-host-role-change') o.confirmHostRoleChange = true;
    else if (a === '--stay-in-target') o.stayInTarget = true;
    else if (a === '--schedules') o.schedules = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (!o.target) throw new Error('usage: node docs/ops/kernel-install.cjs --target <project> [--profile owner-full|operator-lite] [--host-role owner|staff [--confirm-host-role-change]] [--update] [--dry-run] [--stay-in-target] [--schedules]');
  if (o.confirmHostRoleChange && o.hostRole === undefined) throw new Error('--confirm-host-role-change needs --host-role owner|staff');
  return o;
}

function checkedRoot(root, id = 'R9') {
  const g = pathSafe.realInside(path.parse(root).root, root, { allowRoot: true });
  if (!g.ok || !g.exists || g.type !== 'dir') throw new Refusal(id, `directory path refused: ${g.reason || 'not-directory'}`);
  return g.real;
}
function checkedFile(root, rel, optional = false) {
  checkedRoot(root);
  const g = pathSafe.realInside(root, rel, { refuseHardlinks: true });
  if (!g.ok) throw new Refusal('R9', `${rel}: ${g.reason === 'hardlink' ? 'hard links are refused' : `file path refused (${g.reason})`}`);
  if (!g.exists && optional) return null;
  const r = pathSafe.readFileGuarded(root, rel);
  if (!r.ok) throw new Refusal('R9', `${rel}: guarded read refused (${r.reason})`);
  return r.bytes;
}
function decoded(rel, buf) {
  // This is a semantic view only. Original buffers remain the sole write source;
  // BOM, CRLF and final-newline notes never cause rewritten host bytes.
  const d = textSafe.decode(buf, { bom: 'strip', crlf: 'normalise', invisible: 'report', finalNewline: 'report' });
  if (!d.ok) throw new Refusal('R9', `${rel}: text decoding refused (${d.problems.map(p => p.code).join(', ')})`);
  return d;
}
function git(cwd, args) {
  const r = spawnSync('git', args, { env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv(), cwd, encoding: 'utf8', windowsHide: true });
  return { status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}
const sha256 = buf => `sha256:${crypto.createHash('sha256').update(buf).digest('hex')}`;

// The file is handled as BYTES, never as decoded text: a decoder drops a byte order mark, and a CRLF or a missing final newline
// must survive as they are. The kernel block region of a file is the start marker line through the end marker line and that line's
// own line end (CRLF, LF or none at the end of the file). Everything outside that region is the host's and stays byte for byte:
//   no block:   block inserted at the very start, after a byte order mark when there is one (BOM + block + the rest);
//   one block:  only the region is replaced (bytes before it + block + bytes after it).
// Marker comments are a domain format. The shared Markdown mask decides whether
// one is its own comment or belongs to a surrounding code/HTML example.
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
// Byte offsets only; decoded lines and Markdown structure come from text-safe.
function byteLines(buf) {
  const lines = [];
  let at = 0;
  while (at < buf.length) {
    const nl = buf.indexOf(0x0a, at);
    const eolEnd = nl < 0 ? buf.length : nl + 1;
    let end = nl < 0 ? buf.length : nl;
    if (end > at && buf[end - 1] === 0x0d) end -= 1;
    lines.push({ start: at, end, eolEnd });
    at = eolEnd;
  }
  return lines;
}
// The marker lines of a file (outside fences), or a Refusal for an ambiguous form.
function markerLines(rel, buf, bomLen) {
  const found = [];
  const d = decoded(rel, buf);
  const texts = d.text.split('\n');
  // Neutralise only exact domain delimiters in this classification view. Their
  // own HTML-comment syntax must not hide them; surrounding HTML/fences still
  // mask the surrogate through the shared Markdown implementation.
  const mask = textSafe.maskMarkdown(texts.map(t => t === START || t === END ? 'kernel-marker' : t).join('\n'));
  for (const [i, l] of byteLines(buf).entries()) {
    const line = mask.lines[i];
    const text = texts[i];
    if (line.kinds.some(k => k === 'fence' || k === 'fence-parity')) continue;
    if (text === START || text === END) {
      const own = !line.masked && !line.partial;
      if (!own) continue;
      found.push({ kind: text === START ? 'start' : 'end', start: i === 0 ? l.start + bomLen : l.start, eolEnd: l.eolEnd }); continue;
    }
    if (text.includes(START) || text.includes(END)) throw new Refusal('R10', `${rel} line ${i + 1}: kernel block marker text that is not a marker line of its own (inline, indented or with other text); make it a line of its own or remove it`);
  }
  return found;
}
// The host bytes of a file: the file without its kernel block region (used to prove that a plan keeps them).
function hostBytes(rel, buf) {
  const bomLen = buf.subarray(0, 3).equals(BOM) ? 3 : 0;
  const m = markerLines(rel, buf, bomLen);
  if (!m.length) return buf;
  return Buffer.concat([buf.subarray(0, m[0].start), buf.subarray(m[1].eolEnd)]);
}

// The block text and where it goes. Throws a Refusal for anything that could lose host text.
function planInstruction(target, rel, block) {
  const full = path.join(target, rel);
  const old = checkedFile(target, rel, true);
  if (old === null) return { rel, action: 'create', bytes: block, old: null };
  try { fs.accessSync(full, fs.constants.W_OK); } catch { throw new Refusal('R9', `${rel} is not writable (read-only); nothing was changed`); }
  const mode = fs.statSync(full).mode & 0o777;
  const bomLen = old.subarray(0, 3).equals(BOM) ? 3 : 0;
  const markers = markerLines(rel, old, bomLen);
  const starts = markers.filter(x => x.kind === 'start').length;
  const ends = markers.length - starts;
  if (starts !== ends || starts > 1) throw new Refusal('R10', `${rel} holds ${starts} start and ${ends} end marker line(s) of the kernel block; it must hold none or exactly one pair`);
  let plan;
  if (starts === 1) {
    if (markers[0].kind !== 'start') throw new Refusal('R10', `${rel}: the kernel block end marker comes before its start marker`);
    const next = Buffer.concat([old.subarray(0, markers[0].start), block, old.subarray(markers[1].eolEnd)]);
    plan = { rel, action: next.equals(old) ? 'unchanged' : 'replace-block', bytes: next, old };
  } else {
    const recorded = installedDigest(target, rel);
    if (recorded && recorded === sha256(old)) return { rel, action: 'replace-kernel-copy', bytes: block, old, mode };
    plan = { rel, action: 'prepend-block', bytes: Buffer.concat([old.subarray(0, bomLen), block, old.subarray(bomLen)]), old };
  }
  // the invariant itself, checked on the planned bytes before anything is written
  if (!hostBytes(rel, plan.bytes).equals(hostBytes(rel, old))) throw new Refusal('R10', `${rel}: the planned file would not keep the host bytes outside the block; nothing was changed`);
  return { ...plan, mode };
}
// Right before the write: the file is still exactly what the plan was made from (absent, or the same bytes in a regular file with
// one link). Returns the reason it is not, or null.
function changedSincePlan(target, p) {
  let bytes;
  try { bytes = checkedFile(target, p.rel, true); } catch { return 'was removed or replaced by a link during the install (guarded read refused)'; }
  if (p.old === null) return bytes === null ? null : 'appeared during the install';
  if (bytes === null) return 'was removed or replaced by a link during the install';
  return bytes.equals(p.old) ? null : 'changed during the install';
}
function installedDigest(target, rel) {
  const m = installedManifest(target);
  return m && m.contentDigest && typeof m.contentDigest[rel] === 'string' ? m.contentDigest[rel] : null;
}
// Only an absent or non-installed manifest is a first install. Ambiguous bytes
// and duplicate keys are refused by the same reader as the base installer.
function installedManifest(target) {
  const bytes = checkedFile(target, 'protocol-manifest.json', true);
  if (bytes === null) return null;
  const m = setupApi.parseHostManifest(bytes);
  return m && m.role === 'installed' ? m : null;
}

// Host policy is retained before setup replaces its manifest. Source-project
// risk labels and trusted process commands are never inherited by a host.
function cascadePolicy(current) {
  const riskMap = Object.hasOwn(current || {}, 'riskMap') ? current.riskMap : {schema:'risk-map/1', controlPrefixes:['.ai/'], entries:[
    {prefix:'.ai/', risk:'R3'}, {prefix:'src/', risk:'R2'}, {prefix:'lib/', risk:'R2'},
    {prefix:'docs/', risk:'R1'}, {prefix:'tests/', risk:'R0'}]};
  const checkExecutors = Object.hasOwn(current || {}, 'checkExecutors') ? current.checkExecutors : {schema:'project-check-executors/1', commands:[]};
  const validPrefix = p => { if (typeof p !== 'string') return false; const exact=p.replace(/\/$/,'');
    const n=require('../../.ai/bin/lib/package-risk.cjs').normalisePath(exact); return n.ok && n.path === exact; };
  if (!riskMap || riskMap.schema !== 'risk-map/1' || !Array.isArray(riskMap.controlPrefixes) || !Array.isArray(riskMap.entries) ||
    riskMap.entries.length > 1000 || riskMap.controlPrefixes.length > 1000 || riskMap.controlPrefixes.some(p => !validPrefix(p)) ||
    riskMap.entries.some(e => !e || !validPrefix(e.prefix) || !['R0','R1','R2','R3'].includes(e.risk)) ||
    new Set(riskMap.entries.map(e => e.prefix.toLowerCase())).size !== riskMap.entries.length ||
    !checkExecutors || checkExecutors.schema !== 'project-check-executors/1' || !Array.isArray(checkExecutors.commands))
    throw new Refusal('CASCADE_POLICY', 'host riskMap or checkExecutors is malformed; project owner: repair the declared project policy before reinstalling');
  return JSON.parse(JSON.stringify({riskMap, checkExecutors}));
}
function writeCascadePolicy(target, policy) {
  const bytes = checkedFile(target, 'protocol-manifest.json');
  const manifest = JSON.parse(decoded('protocol-manifest.json', bytes).text);
  if (manifest.role !== 'installed') throw new Refusal('CASCADE_POLICY', 'project owner: complete the base install before writing the project cascade policy');
  const next = Buffer.from(JSON.stringify({...manifest, ...policy}, null, 2) + '\n');
  const result = pathSafe.writeAtomicGuarded(path.join(target, 'protocol-manifest.json'), next, {root:target});
  if (!result.ok || result.closeError) throw new Refusal('CASCADE_POLICY', 'project owner: restore a regular local manifest path and rerun kernel-install --update');
}

function preflight(o) {
  const profile = o.profile;
  // An omitted selector keeps the original full installer path without inventing a profile value.
  if (profile !== undefined && !['owner-full', 'operator-lite'].includes(profile)) throw new Refusal('R11', 'unknown install profile');
  // Reject before root discovery, Git, setup, hooks or schedules. R6b's offline
  // compiler is synthetic; R6a production caller and R5b OS qualification remain open.
  if (profile === 'operator-lite') throw new Refusal('R11', 'operator-lite production installation is unqualified; use the offline profile compiler for synthetic acceptance');
  const target = path.resolve(o.target);
  // The length check reads only. Its refusal waits for the refusals that existed before it, so R1 for a junction target stays R1
  // (also where the real path of the junction cannot be read); such an older refusal names it too. Both stop before any write.
  let lengthRefusal = null;
  const lengthManifest = JSON.parse(fs.readFileSync(path.join(SOURCE, 'protocol-manifest.json'), 'utf8'));
  try { require('../../.ai/bin/lib/root-length.cjs').preflight(target, lengthManifest, o.update ? 'update' : 'install'); }
  catch (e) { lengthRefusal = e.message; }
  try {
    const checked = checkTarget(o, target);
    if (lengthRefusal !== null) throw new Refusal('PATH_LENGTH', lengthRefusal);
    return checked;
  } catch (e) {
    if (lengthRefusal !== null && e instanceof Refusal && e.id !== 'PATH_LENGTH') e.message += ` Also ${lengthRefusal}`;
    throw e;
  }
}
function checkTarget(o, target) {
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) throw new Refusal('R1', `target is not a directory: ${target}`);
  const rt = checkedRoot(target, 'R1');
  if (pathSafe.sameFileOrNested(target, SOURCE)) throw new Refusal('R6', 'the target is this kernel checkout or contains it; install into another project');
  for (const blockRel of Object.values(BLOCKS)) {
    if (!fs.existsSync(path.join(SOURCE, blockRel))) throw new Refusal('R8', `${blockRel} is missing: this checkout is not a built product (a development checkout has no host block); install from the product repository`);
  }
  let manifest;
  try { manifest = JSON.parse(decoded('protocol-manifest.json', checkedFile(SOURCE, 'protocol-manifest.json')).text); } catch { throw new Refusal('R8', 'protocol-manifest.json of this checkout is unreadable'); }
  if (manifest.role !== 'source') throw new Refusal('R8', `this checkout is not an installation source (manifest role "${manifest.role}")`);
  for (const rel of Object.keys(BLOCKS)) if ((manifest.managed || []).includes(rel)) throw new Refusal('R8', `${rel} is a managed file of this checkout: it is not a product build (in the product the host owns ${rel})`);
  const top = git(target, ['rev-parse', '--show-toplevel']);
  if (top.status !== 0 || path.relative(checkedRoot(path.resolve(top.out), 'R2'), rt) !== '') throw new Refusal('R2', `the target is not the root of a git repository: ${target}`);
  const dirty = git(target, ['status', '--porcelain=v1', '--untracked-files=no']);
  if (dirty.status !== 0) throw new Refusal('R3', `git status failed in the target: ${dirty.err}`);
  if (dirty.out) throw new Refusal('R3', `the target has uncommitted changes in tracked files (${dirty.out.split('\n').length} path(s)); commit or stash them first so the install is one reviewable diff`);
  // the same rule the base installer applies, so a refused role change stops here, before the base installer and every write
  let role;
  try { role = setupApi.decideHostRole(installedManifest(target), o.hostRole, o.confirmHostRoleChange === true); } catch (e) { throw new Refusal('R12', e.message); }
  const registry = registryPlan(target, !(role.set && role.value === 'staff'));
  const main = registry.root;
  const linked = path.relative(checkedRoot(main, 'R2'), rt) !== '';
  const mode = modePlan(main, role.set && role.value === 'staff');
  const clients = clientPlan(main, role.set && role.value === 'staff');
  const template = templatePlan(target);
  const plans = [];
  for (const [rel, blockRel] of Object.entries(BLOCKS)) {
    const block = checkedFile(SOURCE, blockRel);
    const d = decoded(blockRel, block);
    const text = d.text;
    if (!text.startsWith(`${START}\n`) || !text.endsWith(`${END}\n`)) throw new Refusal('R8', `${blockRel} is not a kernel block (it must start with ${START} and end with ${END})`);
    let inner;
    try { inner = markerLines(blockRel, block, 0); } catch (e) { throw new Refusal('R8', e.message); }
    if (inner.length !== 2 || inner[0].start !== 0 || inner[1].eolEnd !== block.length || d.bom || d.lineEndings.crlf) throw new Refusal('R8', `${blockRel} is not a kernel block (exactly one start line first, one end line last, LF line ends, no other marker)`);
    plans.push(planInstruction(target, rel, block));
  }
  return { target, plans, role, registry, main, linked, mode, clients, template, cascade:cascadePolicy(installedManifest(target)) };
}

// The live candidate registry of the project (.ai/runtime/CANDIDATES.md of its main checkout) is host state the installer never
// replaces. A heading an earlier skeleton wrote, which the current grammar refuses, is migrated: that one line becomes the current
// heading and every row stays byte for byte. Any other registry the grammar refuses stops the install before its first write,
// with the reason and the fix. Read-only callers leave an absent registry absent;
// installation explicitly asks for a fresh empty skeleton when none exists.
const REGISTRY_REL = '.ai/runtime/CANDIDATES.md';
// The main checkout of the target: the folder of the common git directory (the target itself unless it is a linked worktree).
function mainCheckout(target) {
  const common = git(target, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return common.status === 0 && path.basename(common.out) === '.git' ? path.dirname(path.resolve(common.out)) : target;
}
function registryPlan(target, createMissing = false) {
  const root = mainCheckout(target);
  const bytes = checkedFile(root, REGISTRY_REL, true);
  if (bytes === null) {
    if (!createMissing) return { root, action: 'absent' };
    const grammar = require('../../.ai/bin/lib/candidate-registry.cjs');
    const skeleton = Buffer.from(`# Operator candidates\n\n${grammar.REGISTRY_HEADER}\n${grammar.REGISTRY_RULE}\n`);
    grammar.parseRegistry(skeleton);
    return { root, action: 'create', bytes: skeleton };
  }
  // loaded here, where a registry exists: a project without one needs nothing of the registry grammar
  const plan = require('../../.ai/bin/lib/candidate-registry.cjs').migrateHeading(bytes);
  if (plan.action === 'refused') throw new Refusal('R13', `${REGISTRY_REL} of ${root} does not pass the registry grammar (${plan.reason}); fix: ${plan.fix}; nothing was changed`);
  return { root, before: bytes, ...plan };
}
// The migration is one more writer of the registry, so it runs in the registry transaction every other writer takes (cand-add, ops-guard
// refresh-sha, the launch claim) and, inside it, the registry lock every tool that replaces the table holds: the bytes are compared with
// the checked ones and replaced while no other writer can add a row, and a row written before the transaction makes the comparison fail
// instead of being overwritten. Returns null when written, else the reason.
function writeRegistry(registry) {
  const file = path.join(registry.root, REGISTRY_REL);
  for (const dir of ['.ai', '.ai/runtime']) {
    const made = pathSafe.mkdirGuarded(registry.root, dir);
    if (!made.ok) return `${REGISTRY_REL}: directory refused (${made.reason})`;
  }
  const { withRegistryLock } = require('../../.ai/bin/lib/candidate-registry.cjs');
  let wrote = false;
  try {
    return require('./ops-guard.cjs').withRegistryTransaction(file, () => withRegistryLock(file, () => {
      const now = checkedFile(registry.root, REGISTRY_REL, true);
      if (registry.action === 'create') {
        if (now !== null) return `${REGISTRY_REL} appeared during the install; it is kept as it is`;
        let fd;
        try {
          fd = fs.openSync(file, 'wx', 0o600);
          fs.writeFileSync(fd, registry.bytes); fs.fsyncSync(fd); wrote = true;
          return null;
        } finally { if (fd !== undefined) fs.closeSync(fd); }
      }
      if (now === null || !now.equals(registry.before)) return `${REGISTRY_REL} changed since the check; nothing was written to it`;
      const written = pathSafe.writeAtomicGuarded(file, registry.bytes, { root: registry.root });
      if (!written.ok) return `${REGISTRY_REL}: guarded write refused (${written.reason}${written.detail ? `: ${written.detail}` : ''})`;
      wrote = true;
      return null;
    }));
  } catch (e) {
    return `${REGISTRY_REL}: the registry transaction failed (${e.message}); ${wrote ? 'the migrated heading was written' : 'nothing was written to it'}`;
  }
}

// The host assignment mode file of the main checkout (row C1). Absent: a declaration in mode advise is planned; present in any form
// (valid, expired, invalid, a link): it is the host's and stays. The schema is the one tools/assign/host-mode.cjs validates. A staff
// computer (hostRole staff) gets none: the installer writes no runtime state there, and the declaration is the owner's.
const MODE_REL = '.ai/runtime/assignment-mode.json';
const MODE_DAYS = 14;
function modePlan(main, staff = false) {
  const g = pathSafe.realInside(main, MODE_REL);
  return { root: main, file: path.join(main, MODE_REL), action: !g.ok || g.exists ? 'kept' : staff ? 'staff' : 'create' };
}
function modeBytes(now = Date.now()) {
  const at = new Date(Math.floor(now / 1000) * 1000);
  const value = { schema: 'assignment-mode/1', mode: 'advise', declaredBy: 'kernel-install', declaredAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + MODE_DAYS * 86400000).toISOString(), assignClasses: [] };
  return { value, bytes: Buffer.from(`${JSON.stringify(value, null, 2)}\n`) };
}
// Creates the file only while it is still absent. Returns null when written, else the reason.
function writeMode(mode, now = Date.now()) {
  for (const dir of ['.ai', '.ai/runtime']) {
    const made = pathSafe.mkdirGuarded(mode.root, path.join(mode.root, dir));
    if (!made.ok) return `${MODE_REL}: the folder ${dir} was refused (${made.reason})`;
  }
  const g = pathSafe.realInside(mode.root, MODE_REL);
  if (!g.ok || g.exists) return `${MODE_REL} appeared during the install; it is kept as it is`;
  const { value, bytes } = modeBytes(now);
  const written = pathSafe.writeAtomicGuarded(mode.file, bytes, { root: mode.root });
  if (!written.ok) return `${MODE_REL}: guarded write refused (${written.reason}${written.detail ? `: ${written.detail}` : ''})`;
  mode.value = value;
  return null;
}
// The writes of this run outside the target: only a linked worktree has them (the main checkout is another folder).
function outsideWrites(pre) {
  if (!pre.linked) return [];
  const rows = [];
  if (['migrated', 'create'].includes(pre.registry.action)) rows.push({ path: path.join(pre.main, REGISTRY_REL), what: 'the candidate registry creation or heading migration' });
  if (pre.mode.action === 'create') rows.push({ path: pre.mode.file, what: 'the host assignment mode file (advise)' });
  if (pre.clients?.action === 'create') rows.push({ path: pre.clients.file, what: 'the empty host client registry' });
  return rows;
}
function outsideLine(pre, o, real) {
  const rows = outsideWrites(pre);
  if (!rows.length) return 'outside-target: none (this run writes only inside the target)';
  const list = rows.map(r => `${r.path} (${r.what})`).join('; ');
  if (!o.stayInTarget) return `outside-target: ${real ? 'writes' : 'would write'} ${rows.length} path(s) in the main checkout ${pre.main}: ${list}; --stay-in-target skips them`;
  return `outside-target: skipped by --stay-in-target: ${list}; after the merge run in the main checkout: node <product>/docs/ops/kernel-install.cjs --target ${pre.main} --update`;
}

// Row B5. A tracked file git now marks eol=lf (the protocol block of .gitattributes just written, or a rule of the host) whose
// working copy holds CRLF while git keeps LF in the index gets the index content as its working copy, and only when the working
// copy with its CRLF pairs made LF is byte for byte that index content (the host loses nothing): what a fresh checkout under the
// attribute writes. Returns { normalized, kept } (kept: a marked CRLF copy that differs from the index; it stays as it is).
function normalizeEol(target) {
  const out = { normalized: [], kept: [] };
  const r = spawnSync('git', ['ls-files', '--eol', '-z'], { env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv(), cwd: target, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0) return out;
  for (const row of r.stdout.split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    const [index, work, ...attr] = row.slice(0, tab).trim().split(/\s+/);
    const rel = row.slice(tab + 1);
    if (!attr.some(a => a === 'eol=lf' || a === 'attr/eol=lf') || index !== 'i/lf' || !['w/crlf', 'w/mixed'].includes(work)) continue;
    const blob = spawnSync('git', ['cat-file', 'blob', `:${rel}`], { env: require('../../.ai/bin/repo-paths.cjs').closedGitEnv(), cwd: target, windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    let bytes;
    try { bytes = checkedFile(target, rel); } catch { out.kept.push(rel); continue; }
    if (blob.status !== 0 || !Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1').equals(blob.stdout)) { out.kept.push(rel); continue; }
    const written = pathSafe.writeAtomicGuarded(path.join(target, rel), blob.stdout, { root: target, mode: fs.statSync(path.join(target, rel)).mode & 0o777 });
    if (written.ok) out.normalized.push(rel); else out.kept.push(rel);
  }
  // The index entries of the rewritten files are refreshed, so a later clean-tree check (pilot-install R3) reads no stale entry.
  // update-index --refresh keeps an entry git marked for renormalization dirty; git add of a working copy that IS the index content
  // stores the same blob and only renews the entry.
  if (out.normalized.length) git(target, ['add', '--', ...out.normalized]);
  return out;
}

// The guarded writer pins the directory of the file it writes. On Windows the pin of a directory that is not this process's own
// working directory is an exclusive open, and it fails with EBUSY while ANY other process holds the directory open: an editor, a
// file watcher, a terminal or a tool server started in the project root (CoralDraw, menu-lite and VPN were refused this way
// with directory-pin-failed). The writer already accepts the process's own working directory as the pin (the cwd handle keeps the
// directory and its ancestors from being renamed or removed, and it is the only exclusive-free pin Windows offers), so the install
// makes the verified real root its working directory for the writes and returns to the old one afterwards. The writer is
// unchanged: it still checks the identity of the directory before, during and after the write.
function pinnedByOwnCwd(target) {
  const root = checkedRoot(target);
  const previous = process.cwd();
  try { process.chdir(root); } catch { return { release() {} }; }
  return { release() { try { process.chdir(previous); } catch { /* the old directory is gone; keep the pin directory */ } } };
}

function nodeRun(cwd, args) {
  const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, PROTOCOL_NO_FULL_SUITE: '1' }, maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}
function checks(target) {
  const v = nodeRun(target, [path.join('.ai', 'bin', 'protocol-validate.cjs'), '--root', '.']);
  const l = nodeRun(target, [path.join('.ai', 'bin', 'protocol-core.cjs'), 'lint', '.ai/core']);
  const lr = l.out.split(/\r?\n/).find(x => x.startsWith('RESULT ')) || '';
  const f = /findings=(\d+)/.exec(lr);
  const vLines = v.out.split(/\r?\n/).filter(Boolean);
  return {
    validate: { ok: v.status === 0, status: v.status, summary: vLines[vLines.length - 1] || '', fails: vLines.filter(x => /\[FAIL\]/.test(x)) },
    lint: { ok: l.status === 0 && f !== null && f[1] === '0', status: l.status, result: lr },
  };
}

function schedules(target, log) {
  const tool = path.join(target, '.ai', 'bin', 'operator', 'schedule.cjs');
  if (!fs.existsSync(tool)) { log('schedules: the installed copy has no schedule tool; nothing registered'); return; }
  const r = spawnSync(process.execPath, [tool, 'install', '--root', target], { cwd: target, encoding: 'utf8', windowsHide: true, timeout: 120000 });
  for (const l of `${r.stdout || ''}${r.stderr || ''}`.split(/\r?\n/).filter(Boolean).slice(0, 12)) log(`schedules: ${l}`);
  if (r.status !== 0) log(`schedules: not complete (exit ${r.status}); the validator warns (CM-73) until node .ai/bin/operator/schedule.cjs install --root . succeeds`);
}

// value: the declaration this run wrote, else null.
function modeLine(mode, skipped, value) {
  if (mode.action === 'staff') return `${mode.file} absent; not created on a staff computer (hostRole staff): the owner declares the mode on the owner's computer`;
  if (mode.action === 'kept') return `${mode.file} exists; kept as it is (the installer never replaces it)`;
  if (skipped.has(mode.file)) return `${mode.file} absent; creation skipped by --stay-in-target`;
  if (!value) return `${mode.file} absent; would be created: mode advise, no class, expires ${MODE_DAYS} days after the install (assignment-mode/1)`;
  return `${mode.file} created: mode advise, assignClasses [], declaredBy ${value.declaredBy}, expires ${value.expiresAt}; the owner renews or changes it there`;
}

function clientPlan(main, staff = false) {
  const api = require('../../.ai/bin/lib/client-registry.cjs');
  const r = api.resolve(undefined, main);
  return { root: main, file: r.file, action: r.guard.exists ? 'kept' : staff ? 'staff' : 'create' };
}
function writeClients(plan) {
  try { require('../../.ai/bin/lib/client-registry.cjs').init(plan.root); return null; }
  catch (e) { return e.code === 'CLIENT_REGISTRY_EXISTS' ? null : `${e.code || 'CLIENT_REGISTRY_UNSAFE'}: client registry was not created`; }
}
function workRootLine(target, env = process.env) {
  const api = require('./lib/work-root.cjs');
  const root = api.resolveWorkRoot(target, env);
  const refusal = api.workRootRefusal(root, env);
  return refusal ? `work-root: NOT READY ${refusal.reason} root=${refusal.root || '-'}; ${refusal.recovery}`
    : `work-root: ${root.dir} (${root.kind}); verified launch work root; no directory was created`;
}
const TEMPLATE_REL = 'docs/ops/CANDIDATES-TEMPLATE.md';
function templatePlan(target) {
  const before = checkedFile(target, TEMPLATE_REL, true);
  return { root: target, file: path.join(target, TEMPLATE_REL), action: before === null ? 'create' : 'kept',
    bytes: before === null ? checkedFile(SOURCE, TEMPLATE_REL) : null };
}
function writeTemplate(plan) {
  if (plan.action !== 'create') return null;
  for (const dir of ['docs', 'docs/ops']) {
    const made = pathSafe.mkdirGuarded(plan.root, dir);
    if (!made.ok) return `${TEMPLATE_REL}: directory refused (${made.reason})`;
  }
  const current = checkedFile(plan.root, TEMPLATE_REL, true);
  if (current !== null) return current.equals(plan.bytes) ? null : `${TEMPLATE_REL} appeared during the install; kept as it is`;
  return pathSafe.withDirectoryPinned(path.dirname(plan.file), () => {
    let fd;
    try { fd = fs.openSync(plan.file, 'wx', 0o644); fs.writeFileSync(fd, plan.bytes); fs.fsyncSync(fd); return null; }
    catch (e) { return `${TEMPLATE_REL}: exclusive creation refused (${e.code || 'write-failed'})`; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  });
}

function instructionWarnings(plans) {
  return plans.filter(p => hostBytes(p.rel, p.bytes).includes(Buffer.from('\r\n'))).map(p => ({
    rel: p.rel,
    message: `HOST_CRLF ${p.rel}: host CRLF bytes preserved; the kernel block uses LF. To normalise after review, run in the host: node -e "const fs=require('node:fs');const p='${p.rel}';fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace(/\\r\\n/g,'\\n'));"`,
  }));
}

function main(argv, log = s => process.stdout.write(`${s}\n`)) {
  let o;
  try { o = parseArgs(argv); } catch (e) { log(`usage error: ${e.message}`); return 2; }
  let pre;
  try { pre = preflight(o); } catch (e) { if (e instanceof Refusal) { log(`REFUSED ${e.id}: ${e.message}`); return 2; } throw e; }
  const { target, plans, role, registry, cascade, mode, clients, template } = pre;
  const skipped = new Set(o.stayInTarget ? outsideWrites(pre).map(r => r.path) : []);
  const registryFile = path.join(registry.root, REGISTRY_REL);
  const registryLine = registry.action === 'migrated'
    ? (skipped.has(registryFile) ? `${REGISTRY_REL} of the main checkout: heading migration skipped by --stay-in-target`
      : `${REGISTRY_REL}: heading line ${registry.line} "${registry.from}" becomes "${registry.to}"; the rows stay as they are`)
    : registry.action === 'create' ? (skipped.has(registryFile) ? `${REGISTRY_REL}: creation skipped by --stay-in-target` : `${REGISTRY_REL}: empty skeleton created on install; template docs/ops/CANDIDATES-TEMPLATE.md`)
      : `${REGISTRY_REL}: ${registry.action === 'absent' ? 'absent, nothing to migrate' : 'passes the registry grammar, unchanged'}`;
  const roleArgs = [...(o.hostRole === undefined ? [] : ['--host-role', o.hostRole]), ...(o.confirmHostRoleChange ? ['--confirm-host-role-change'] : [])];
  const scheduleNow = !pre.linked || o.schedules === true;
  const scheduleLater = `node .ai/bin/operator/schedule.cjs install --root . (in the main checkout ${pre.main}, after the merge)`;
  log(`kernel-install: source ${SOURCE}`);
  log(`kernel-install: target ${target}${o.update ? ' (update)' : ''}${pre.linked ? ` (a linked worktree of ${pre.main})` : ''}`);
  log(`kernel-install: host role ${setupApi.describeHostRole(role)}`);
  log('kernel-install: cascade execution unavailable in installed hosts; project risk map retained and trusted check commands remain project-owned');
  log(outsideLine(pre, o, !o.dryRun));
  if (o.dryRun) {
    const v = nodeRun(SOURCE, [SETUP, '--Target', target, '--Verify', ...roleArgs]);
    const refusal = v.out.split(/\r?\n/).filter(l => l.startsWith('[error]'));
    if (v.status !== 0 && (v.status !== 1 || refusal.length)) {
      log(`dry-run: REFUSED base installer (exit ${v.status})`);
      for (const line of refusal) log(line);
      return 1;
    }
    const diffs = v.out.split(/\r?\n/).filter(l => l.startsWith('[!=]'));
    log(`dry-run: the base installer reports ${diffs.length} difference(s)${o.update ? ' (eligible managed files would be written with a backup; host selection files are kept)' : ' (missing files would be created; differing managed files are kept without --update)'}:`);
    for (const l of diffs.slice(0, 80)) log(`  ${l}`);
    for (const p of plans) log(`dry-run: ${p.rel}: ${p.action}`);
    log(`dry-run: registry: ${registryLine}`);
    log(`dry-run: assignment mode: ${modeLine(mode, skipped, null)}`);
    log(`dry-run: client registry: ${clients.file} ${clients.action}${skipped.has(clients.file) ? ' (skipped by --stay-in-target)' : ''}; no file was created`);
    log(`dry-run: candidate template: ${template.file} ${template.action}; no file was created`);
    log(`dry-run: ${workRootLine(target)}`);
    log('dry-run: line ends: after the attributes are written, a tracked file they mark eol=lf whose working copy is CRLF and whose index content is LF would get the index content');
    for (const w of instructionWarnings(plans)) log(`warning: ${w.message}`);
    log(`dry-run: then the validator and the layer lint would run in the target, and ${scheduleNow ? 'the operator schedules (state tick, silence alert) would be registered unless operatorLayer.schedules.enabled is false' : `the operator schedules would NOT be registered (a linked worktree; --schedules registers them here); later: ${scheduleLater}`}; nothing was changed`);
    return 0;
  }
  const setup = nodeRun(SOURCE, [SETUP, '--Target', target, ...(o.update ? ['--Force'] : []), ...roleArgs]);
  const setupLines = setup.out.split(/\r?\n/).filter(l => /^(Selection layer:|Done:|Previous versions saved to:|\[error\]|\[==\]|\[~~\]|\[!!\]|\[ok\] CRLF converted|NOTICE )/.test(l));
  if (setup.status !== 0) {
    log(`install: FAILED (exit ${setup.status}); AGENTS.md and CLAUDE.md were not touched`);
    for (const l of setup.out.split(/\r?\n/).filter(Boolean).slice(-12)) log(`  ${l}`);
    return 1;
  }
  for (const l of setupLines) if (!l.startsWith('NOTICE ')) log(`install: ${l}`);
  // The manifest lies in the project root: its guarded write needs the same pin as the blocks below (pinnedByOwnCwd).
  let policyPin = { release() {} };
  try { policyPin = pinnedByOwnCwd(target); writeCascadePolicy(target, cascade); }
  catch (e) { if (e instanceof Refusal) { log(`REFUSED ${e.id}: ${e.message}`); return 1; } throw e; }
  finally { policyPin.release(); }
  if (['migrated', 'create'].includes(registry.action) && !skipped.has(registryFile)) {
    const failed = writeRegistry(registry);
    if (failed) { log(`registry: ${failed}`); return 1; }
  }
  log(`registry: ${registryLine}`);
  if (mode.action === 'create' && !skipped.has(mode.file)) {
    const failed = writeMode(mode);
    if (failed) { log(`assignment mode: ${failed}`); return 1; }
  }
  log(`assignment mode: ${modeLine(mode, skipped, mode.value || null)}`);
  if (clients.action === 'create' && !skipped.has(clients.file)) {
    const failed = writeClients(clients);
    if (failed) { log(`client registry: ${failed}`); return 1; }
  }
  log(`client registry: ${clients.file} ${skipped.has(clients.file) ? 'skipped by --stay-in-target' : clients.action === 'create' ? 'created empty (clients/1); register and verify clients before launching' : clients.action}`);
  const templateFailure = writeTemplate(template);
  if (templateFailure) { log(`candidate template: ${templateFailure}`); return 1; }
  log(`candidate template: ${template.file} ${template.action === 'create' ? 'installed' : 'kept'}`);
  log(workRootLine(target));
  // the plans were made before the base install on purpose: the digest rule reads the manifest of the EARLIER install, which the
  // base install rewrites; the base install itself never writes AGENTS.md or CLAUDE.md of a product (they are not managed there)
  // checked again right before each write: the file is still the one the plan was made from (no swap, no edit, no link since)
  const pinned = pinnedByOwnCwd(target);
  let eol;
  try {
    for (const p of plans) {
      if (p.action !== 'unchanged') {
        const why = changedSincePlan(target, p);
        if (why) { log(`block: ${p.rel}: ${why}; nothing was written to it`); return 1; }
        checkedRoot(target);
        const written = pathSafe.writeAtomicGuarded(path.join(target, p.rel), p.bytes, { root: target, mode: p.mode });
        if (!written.ok) { log(`block: ${p.rel}: guarded write refused (${written.reason}${written.detail ? `: ${written.detail}` : ''})`); return 1; }
      }
      log(`block: ${p.rel}: ${p.action}`);
    }
    eol = normalizeEol(target);
  } finally { pinned.release(); }
  log(`line ends: ${eol.normalized.length ? `normalized to the LF index content: ${eol.normalized.join(', ')}` : 'no tracked file marked eol=lf has a CRLF working copy over LF index content'}`);
  if (eol.kept.length) log(`line ends: kept (the CRLF working copy differs from the index content): ${eol.kept.join(', ')}`);
  const warnings = instructionWarnings(plans);
  for (const w of warnings) log(`warning: ${w.message}`);
  const c = checks(target);
  log(`validate: ${c.validate.ok ? 'OK' : 'FAILED'} (exit ${c.validate.status}) ${c.validate.summary}`);
  log(`lint: ${c.lint.ok ? 'OK' : 'FAILED'} (exit ${c.lint.status}) ${c.lint.result}`);
  for (const l of c.validate.fails) log(`  ${l}`);
  if (!c.validate.ok || !c.lint.ok) { log('The changes are in the working tree of the target; nothing was committed. Fix the reported problems or revert with git.'); return 1; }
  for (const l of setupLines) if (l.startsWith('NOTICE ')) log(`install: ${l}`);
  if (scheduleNow) schedules(target, log);
  else log(`schedules: not registered: the target is a linked worktree that is merged and removed (--schedules registers them here); later: ${scheduleLater}`);
  log(`Done.${warnings.length ? ` HOST_CRLF: ${warnings.map(w => w.rel).join(', ')} (host bytes preserved).` : ''} Nothing was committed or pushed: review the change with \`git -C <target> diff\` and \`git -C <target> status\`, then commit it.`);
  log('Next (optional): the pilot kit on its own branch: node docs/ops/pilot-install.cjs --target <target> --dry-run');
  log(fs.existsSync(path.join(target, 'tools/operator/cascade.cjs'))
    ? 'Cascade: node .ai/bin/protocol-cascade.cjs plan|run|routes|measure (guide: docs/product/CASCADE.md of the product checkout, not of this project); the planner: node .ai/bin/protocol-plan.cjs --help'
    : 'Cascade unavailable: node .ai/bin/protocol-cascade.cjs; operator: provide a reviewed release with execution inside the managed kernel namespace');
  return 0;
}

module.exports = { main, parseArgs, planInstruction, changedSincePlan, preflight, installedManifest, hostBytes, instructionWarnings, registryPlan, writeRegistry,
  cascadePolicy, writeCascadePolicy, modePlan, modeBytes, outsideWrites, normalizeEol, clientPlan, writeClients, workRootLine, templatePlan, writeTemplate, TEMPLATE_REL, START, END, BLOCKS, REGISTRY_REL, MODE_REL, MODE_DAYS };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
