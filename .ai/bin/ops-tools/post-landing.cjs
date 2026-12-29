'use strict';
// After a train lands (G12-POST-LANDING). Three steps:
//   node .ai/bin/ops-tools/post-landing.cjs [--repo DIR] [--train-base REF] [--line REF] [--archive DIR] [--no-retire]
//   node .ai/bin/ops-tools/post-landing.cjs --landed [--tree-root DIR]... [--farm DIR] [--triage FILE] [the options above]
//                                           [--read-only | --apply --plan-hash HASH]
// 1. verify the line: train-land verify over the train range (Landed-Tip trailers) and the consumer index against a rebuild;
// 2. merge-tree every branch that is in work against the line and name the conflicts early;
// 3. the cleanup. Without --landed the command changes no tree and no branch: it prints the command of step 3 and ends.
// With --landed step 3 is the one engine of the cleanup after a landing (lib/landed-retire.cjs): the trees of landed packages under
// the tree roots, their narrow archive, their branches, launch records and temp roots, and the registry rows of their streams. The plan
// saves its action binding in runtime and prints its hash; --apply verifies that saved binding and intersects its actions with a fresh
// plan. Newly eligible actions wait for the next printed plan; changed printed bindings refuse (PROTO-DEC-0316 item 3). An Accepted,
// owner-approved block with the line `Standing class: LANDED-PACKAGE-CLEANUP`, or PROTO-DEC-0341 while no block supersedes it,
// authorizes the apply for landed packages only; without either the apply is refused, the plan still runs. The
// extended scope (ended seats, farm shard trees, scratch trees, seat checkpoint and train-head branches) is planned and applied only while
// the decision log holds the block that widens the engine (extendedScope); the plan names its scope.
// The additional cleanup classes are visible in plans. Applying them requires their standing decision, and an operator row that retires a
// train or the source branch of a package (cleanup.supersededBranches of the host layer) requires its own (CLOSING_ROWS).
// --line is the line of all three steps. --read-only skips the merge-tree object writes and search refresh, and prints the plan without
// saving its binding. --apply is the apply of this engine (--landed is implied).
// Search index refresh is advisory and detached, including with --no-retire. It changes only existing search indexes and runtime diagnostics.
const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');
const { spawnSync } = require('node:child_process');
const { load } = require('./lib/config.cjs');
const textSafe = require('../lib/text-safe.cjs');
const wt = require('./lib/worktrees.cjs');
const train = require('./train-land.cjs');
const landed = require('./lib/landed-retire.cjs');

const DECISION_ID = /^(?:[A-Z]+-)?DEC-\d{4}$/;

function runner(spawn = spawnSync) {
  const run = (args, cwd) => spawn('git', args, { env: require('../repo-paths.cjs').closedGitEnv(), cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  const git = (args, cwd) => { const r = run(args, cwd); return r.error || r.status !== 0 ? null : String(r.stdout || '').trim(); };
  return { run, git };
}

// Step 1b: the committed consumer index must equal an independent rebuild. A tree without the index tooling is skipped, not failed.
function defaultConsumers(root) {
  const installRefusal = require('../lib/install-route.cjs').sourceRefusal('consumer-index', root);
  if (installRefusal) return { status: 'SKIPPED', detail: installRefusal };
  let c, a, t;
  try {
    c = require(path.join(root, '.ai/bin/protocol-consumers.cjs'));
    a = require(path.join(root, '.ai/bin/protocol-affected.cjs'));
    t = require(path.join(root, '.ai/bin/protocol-test.cjs'));
  } catch { return { status: 'SKIPPED', detail: 'the consumer index tooling is not present' }; }
  const file = path.join(root, c.INDEX_PATH);
  if (!fs.existsSync(file)) return { status: 'SKIPPED', detail: `${c.INDEX_PATH} is not tracked` };
  const committed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const snapshot = a.workingSnapshot(root);
  const rebuilt = c.buildIndex(snapshot.files, t.discoverTestInventory(root, snapshot.files).tests, committed.gitTree);
  return util.isDeepStrictEqual(rebuilt, committed)
    ? { status: 'OK', detail: committed.inputDigest }
    : { status: 'STALE', detail: `${c.INDEX_PATH} differs from a rebuild; regenerate it with the consumer index tool` };
}

function verifyLine({ repo, lineRef, trainBase, git, spawn, consumers, skipConsumers }) {
  const base = trainBase || git(['rev-parse', '--verify', '--quiet', `${lineRef}@{1}`], repo);
  let trailers;
  if (!base) trailers = { status: 'SKIPPED', detail: 'no train base: pass --train-base REF (the line before the train)' };
  else {
    const r = train.verify({ repo, base, head: lineRef, spawn });
    if (r.ok) trailers = { status: 'OK', detail: `${r.landings.length} landings from ${r.base.slice(0, 8)} to ${r.head.slice(0, 8)}` };
    else if (r.code === 'TRAIN-LAND-EMPTY') trailers = { status: 'SKIPPED', detail: 'the train range is empty; pass --train-base REF' };
    else trailers = { status: 'FAIL', detail: `${r.code}: ${r.detail}` };
  }
  let index;
  if (skipConsumers) index = { status: 'SKIPPED', detail: '--skip-consumers' };
  else { try { index = consumers(); } catch (e) { index = { status: 'FAIL', detail: String(e.message).slice(0, 200) }; } }
  return { trailers, consumers: index };
}

// Step 2: a branch in work is any open row of the candidate registry that resolves to a local branch.
function conflictScan({ git, run, main, registry, lineRef }) {
  if (!registry.present) return { rows: [], unknown: 'the candidate registry is unreadable; what is in work is unknown' };
  const lineOid = git(['rev-parse', '--verify', '--quiet', `${lineRef}^{commit}`], main);
  if (!lineOid) return { rows: [], unknown: `${lineRef} does not resolve` };
  const rows = [];
  for (const name of [...registry.open].sort()) {
    const sha = git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}^{commit}`], main);
    if (!sha) continue;
    if (git(['merge-base', '--is-ancestor', sha, lineOid], main) !== null) { rows.push({ branch: name, sha, state: 'in-line', files: [] }); continue; }
    const r = run(['merge-tree', '--write-tree', '--name-only', '--no-messages', lineOid, sha], main);
    if (r.error || (r.status !== 0 && r.status !== 1)) rows.push({ branch: name, sha, state: 'error', files: [], detail: String(r.stderr || (r.error && r.error.message) || '').split('\n')[0].slice(0, 160) });
    else if (r.status === 0) rows.push({ branch: name, sha, state: 'clean', files: [] });
    else rows.push({ branch: name, sha, state: 'conflict', files: String(r.stdout || '').split('\n').slice(1).map(s => s.trim()).filter(Boolean) });
  }
  return { rows, unknown: null };
}

// One walk of a tree; links are counted as nothing and never followed. bytes is the logical size, or null when any directory
// or file could not be read (an unknown size is not zero); nested is a Git repository below the top, a repository of its own
// with work this tool cannot see; link is the first link, junction or other reparse point; unknown is the first place that
// could not be read. A vanished entry is not unknown.
function scanTree(dir, files = fs, runtimeGit = null) {
  let bytes = 0;
  let nested = null;
  let link = null;
  let unknown = null;
  const stack = [dir];
  while (stack.length) {
    const here = stack.pop();
    let entries;
    try { entries = files.readdirSync(here, { withFileTypes: true }); } catch (e) { if (!e || e.code !== 'ENOENT') unknown = unknown || here; continue; }
    // Git directories (including bare repositories and separate git dirs) have HEAD and objects or commondir.
    // This structural prefilter avoids spawning Git for every ordinary directory; Git validates the candidate.
    // Case folding is conservative on every filesystem, including case-insensitive macOS volumes.
    const names = new Set(entries.map(e => e.name.toLowerCase()));
    if (here !== dir && !wt.samePath(here, path.join(dir, '.git')) && names.has('head') && (names.has('objects') || names.has('commondir'))) {
      const r = runner().run(['--git-dir', here, 'rev-parse', '--is-bare-repository'], here);
      if (r && !r.error && r.status === 0 && /^(true|false)\s*$/.test(r.stdout)) {
        if (!runtimeGit || !runtimeGit(here)) nested = nested || here;
      }
      else unknown = unknown || here; // A repository-shaped directory with an unreadable Git state is never disposable.
    }
    for (const e of entries) {
      const full = path.join(here, e.name);
      if (e.name.toLowerCase() === '.git' && here !== dir && !nested && (!runtimeGit || !runtimeGit(full))) nested = full;
      if (e.isSymbolicLink()) { if (!link) link = full; continue; }
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) { try { bytes += files.lstatSync(full).size; } catch (err) { if (!err || err.code !== 'ENOENT') unknown = unknown || full; } }
    }
  }
  return { bytes: unknown ? null : bytes, nested, link, unknown };
}

// Why a tree may not go by the walk alone, or null, with the bytes of the tree when it may. With links (the landed path,
// lib/landed-retire.cjs) a link or junction anywhere in the tree is a doubt too: what it points to is not known to be the tree's.
function scanDoubt(dir, files, opts = {}) {
  const scan = scanTree(dir, files, opts.runtimeGit);
  if (scan.unknown) return { why: `the tree could not be read completely (${scan.unknown}); what it holds is unknown` };
  if (scan.nested) return { why: `a repository of its own is nested inside it (${scan.nested}); its work is unknown` };
  if (opts.links && scan.link) return { why: `a link or junction is inside it (${scan.link}); what it points to is not known to be the tree's` };
  return { why: null, bytes: scan.bytes };
}

// Canonical form of .ai/DECISIONS.md (P-L9-002, read by the shared strict reader of text-safe.cjs): UTF-8 without a byte order
// mark, LF only, no NUL, no invisible or look-alike control character, a final newline. Anything else is refused with its
// reason, never read. The statements are the document's own lines only: a block inside a fence, an HTML comment, an HTML
// element, a quote, indented code or a table is an example, not a decision. A block named twice is ambiguous. A block ends at
// the next heading of its own level or above (#, ## or ###, ATX or setext): a later section of the document is not part of the
// decision, whatever it names.
const DECISION_POLICY = { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'refuse' };
const BLOCK_END_ATX = /^ {0,3}#{1,3}(?:[ \t]|$)/;
function endsBlock(l) {
  return !l.masked && (l.kinds.includes('setext-heading') || (l.kinds.includes('heading') && BLOCK_END_ATX.test(l.text)));
}
// mark is the rule (a pattern) the block must carry: its title, its class line or its sentence. The reason it does not approve, or null.
function decisionApproves(source, id, mark) {
  if (!DECISION_ID.test(String(id || ''))) return `a decision is named like PROTO-DEC-0255, got ${JSON.stringify(String(id || '').slice(0, 40))}`;
  const decoded = typeof source === 'string' ? textSafe.decodeText(source, DECISION_POLICY) : textSafe.decode(source, DECISION_POLICY);
  if (!decoded.ok) return `.ai/DECISIONS.md is not read: non-canonical text (${[...new Set(decoded.problems.map(p => p.code))].join(', ')})`;
  const own = new Map(textSafe.ownLines(decoded.text).map(l => [l.line, l.text]));
  const lines = decoded.text.split('\n').map((_, i) => own.get(i + 1) || '');
  const heads = lines.map((l, i) => (l.trim() === `### ${id}` ? i : -1)).filter(i => i >= 0);
  if (!heads.length) return `${id} is not a block of .ai/DECISIONS.md`;
  if (heads.length > 1) return `${id} is a block more than once; which one is meant is unknown`;
  const start = heads[0];
  const marks = textSafe.maskMarkdown(decoded.text).lines;
  let end = marks.findIndex((l, i) => i > start && endsBlock(l));
  if (end < 0) end = lines.length;
  const block = lines.slice(start, end).join('\n');
  if ((block.match(/^Status:/gm) || []).length !== 1 || !/^Status: Accepted\s*$/m.test(block)) return `${id} is not Accepted`;
  if (!/^Approved by: \S/m.test(block) || /^Approved by:\s*(?:TBD|TODO|n\/a|none|pending|-)(?![A-Za-z0-9])/im.test(block)) return `${id} carries no Approved by line`;
  if (!mark.test(block)) return `${id} does not name the rule ${mark.source}`;
  return null;
}

function parse(argv) {
  const args = argv.slice();
  const flag = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  const value = name => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; if (!v || v.startsWith('--')) throw new Error(`missing value for ${name}`); args.splice(i, 2); return v; };
  const treeRoots = [];
  for (let v = value('--tree-root'); v !== undefined; v = value('--tree-root')) treeRoots.push(path.resolve(v));
  const o = { apply: flag('--apply'), noRetire: flag('--no-retire'), skipConsumers: flag('--skip-consumers'), landed: flag('--landed'), treeRoots,
    readOnly: flag('--read-only'),
    repo: value('--repo'), trainBase: value('--train-base'), line: value('--line'), archive: value('--archive'),
    planHash: value('--plan-hash'), farm: value('--farm'), triage: value('--triage') };
  if (args.length) throw new Error(`unexpected argument ${args[0]}`);
  // There is one apply, the one of the engine.
  if (o.apply) o.landed = true;
  if (o.readOnly && (!o.landed || o.apply)) throw new Error('--read-only requires --landed without --apply');
  for (const [name, v] of [['--tree-root', treeRoots.length], ['--plan-hash', o.planHash], ['--farm', o.farm], ['--triage', o.triage]]) if (!o.landed && v) throw new Error(`${name} belongs to --landed`);
  if (o.planHash !== undefined && !/^[0-9a-f]{64}$/.test(o.planHash)) throw new Error('--plan-hash must be the hash the plan printed (64 hex digits)');
  return o;
}

// The standing authority of the landed mode: the first block of .ai/DECISIONS.md that stands (blockStands: Accepted, owner-approved, named
// on no Supersedes line) and carries the class on its own line `Standing class: <CLASS>` in plain text. A mention in prose, a negation, a
// line in a fence or the name in inline code (text-safe counts a code span as quoted) names nothing. Failing that, the block PROTO-DEC-0341
// itself (DIRECTIVE) under its own title, if it stands. Every alternative that authorizes a removal takes the one test of blockStands.
const DIRECTIVE = { id: 'PROTO-DEC-0341', title: /^Title: Landed packages are archived and removed right after the landing without the owner's double confirmation[ \t]*$/m };
// The block that widens the engine beyond landed packages (ended seats, farm shard trees, seat checkpoint and train-head
// branches): an Accepted, owner-approved block that no Supersedes line names and that carries the line
// `Standing class: CLEANUP-ONE-ENGINE` or, as a numbered item of its own text, the sentence of the decision that gives the cleanup
// after landing one engine (EXTENSION_SENTENCE). The block is known by what it decides, not by a number: while the log holds no
// such block the scope stays narrow.
const EXTENDED_CLASS = 'CLEANUP-ONE-ENGINE';
const CLEANUP_CLASSES = { id: 'PROTO-DEC-0360', title: /^Title: \S/m };
// The block that lets an operator row retire a train or a branch that is only the source of a package.
const CLOSING_ROWS = { id: 'PROTO-DEC-0369', title: /^Title: \S/m };
const EXTENSION_SENTENCE = /^\d+\. The cleanup after landing has one engine: wt-inventory, landing-cleanup and post-landing\b/m;
function blockStands(source, block) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
  const own = decisionApproves(source, block.id, block.title);
  const superseded = new RegExp(`^Supersedes:.*\\b${block.id}\\b`, 'm').test(text);
  return { stands: own === null && !superseded, why: superseded ? 'a Supersedes line names it' : own };
}
// The id of the block that authorizes the extended scope, or null: a standing block with the class line, else one with the sentence.
function extendedScope(source) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
  const line = new RegExp(`^Standing class: ${EXTENDED_CLASS}[ \\t]*$`, 'm');
  const ids = [...new Set([...text.matchAll(/^### ((?:[A-Z]+-)?DEC-\d{4})[ \t]*$/gm)].map(m => m[1]))];
  for (const id of ids) if (blockStands(source, { id, title: line }).stands) return id;
  for (const id of ids) if (blockStands(source, { id, title: EXTENSION_SENTENCE }).stands) return id;
  return null;
}
function standingBlock(source, mark = landed.CLASS) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source || '');
  const ids = [...new Set([...text.matchAll(/^### ((?:[A-Z]+-)?DEC-\d{4})[ \t]*$/gm)].map(m => m[1]))];
  const line = new RegExp(`^Standing class: ${mark}[ \\t]*$`, 'm');
  for (const id of ids) if (blockStands(source, { id, title: line }).stands) return { id, why: null };
  const own = blockStands(source, DIRECTIVE);
  if (own.stands) return { id: DIRECTIVE.id, why: null };
  return { id: null, why: `no Accepted, owner-approved block of .ai/DECISIONS.md that stands carries the line "Standing class: ${mark}", and ${DIRECTIVE.id} does not stand (${own.why})` };
}

// The command of step 3, with the options that choose the repository, the train, the line and the archive as they were given.
const landedCommand = o => ['node .ai/bin/ops-tools/post-landing.cjs --landed', ...[['--repo', o.repo], ['--train-base', o.trainBase], ['--line', o.line], ['--archive', o.archive]]
  .filter(([, v]) => v).map(([name, v]) => `${name} ${/\s/.test(v) ? `"${v}"` : v}`)].join(' ');

function main(argv, deps = {}) {
  const out = deps.say || (line => process.stdout.write(`${line}\n`));
  const installRefusal = require('../lib/install-route.cjs').sourceRefusal('post-landing');
  if (installRefusal) { out(installRefusal); return 2; }
  let o;
  try { o = parse(argv); } catch (e) {
    process.stderr.write(`post-landing: ${e.message}\nusage: post-landing.cjs [--repo DIR] [--train-base REF] [--line REF] [--archive DIR] [--no-retire] [--skip-consumers] [--landed [--tree-root DIR]... [--farm DIR] [--triage FILE] [--read-only | --apply --plan-hash HASH]]\n`);
    return 2;
  }
  const repo = path.resolve(o.repo || deps.cwd || process.cwd());
  let cfg;
  try { cfg = deps.cfg || load({ root: repo, env: deps.env || process.env }); } catch (e) { process.stderr.write(`post-landing: ${e.message}\n`); return 2; }
  const main_ = path.resolve(cfg.main);
  const { run, git } = deps.git ? deps.git : runner(deps.spawn);
  const files = deps.fs || fs;
  let lineRef = wt.lineRefOf(cfg.author.baseRef);
  if (o.line) {
    // A branch name of any spelling becomes its full ref, so that the three steps cannot read different lines.
    const full = git(['rev-parse', '--symbolic-full-name', '--verify', '--quiet', o.line], main_);
    if (!full || !full.startsWith('refs/')) { process.stderr.write(`post-landing: --line must name a branch, got ${JSON.stringify(o.line.slice(0, 80))}\n`); return 2; }
    lineRef = full;
  }
  let decisions = '';
  try { decisions = files.readFileSync(path.join(repo, '.ai', 'DECISIONS.md')); } catch { /* an apply is refused below; the scope stays narrow */ }
  if (o.apply) {
    const why = standingBlock(decisions).why;
    if (why) { process.stderr.write(`post-landing: --apply refused: ${why}\n`); return 3; }
    if (!o.planHash) { process.stderr.write('post-landing: --apply refused: it needs --plan-hash HASH, the hash the plan printed (run the same command without --apply first)\n'); return 3; }
  }
  const lineOid = git(['rev-parse', '--verify', '--quiet', `${lineRef}^{commit}`], main_);
  if (!lineOid) { process.stderr.write(`post-landing: ${lineRef} does not resolve\n`); return 2; }
  out(`POST-LANDING LINE ${lineRef} ${lineOid.slice(0, 8)}`);
  // Refresh only the indexed main checkout. After it advances, the same checkpoint/hook runs again.
  // Advisory and detached: an indexer failure never changes the landing verdict or launches a seat.
  try { if (!o.readOnly) out((deps.refreshIndexes || require('../lib/mcp-index.cjs').schedule)(main_)); }
  catch { out('MCP_INDEX WARN refresh request failed'); }

  const v = verifyLine({ repo, lineRef, trainBase: o.trainBase, git, spawn: deps.spawn, skipConsumers: o.skipConsumers,
    consumers: deps.consumers || (() => defaultConsumers(repo)) });
  out(`POST-LANDING TRAILERS ${v.trailers.status} ${v.trailers.detail}`);
  out(`POST-LANDING CONSUMERS ${v.consumers.status} ${v.consumers.detail}`);
  const broken = [v.trailers, v.consumers].some(x => x.status === 'FAIL' || x.status === 'STALE');

  const registry = wt.readRegistry(cfg.runtimeDir, files);
  const scan = o.readOnly ? { rows: [], unknown: 'read-only plan skips merge-tree object writes' } : conflictScan({ git, run, main: main_, registry, lineRef });
  if (scan.unknown) out(`POST-LANDING MERGE-TREE UNKNOWN ${scan.unknown}`);
  for (const r of scan.rows) out(`POST-LANDING ${r.state === 'conflict' ? 'CONFLICT' : 'MERGE-TREE'} ${r.branch} ${r.sha.slice(0, 8)} ${r.state}${r.files.length ? ` ${r.files.join(', ')}` : ''}${r.detail ? ` ${r.detail}` : ''}`);
  const conflicts = scan.rows.filter(r => r.state === 'conflict').length;
  out(`POST-LANDING MERGE-TREE branches ${scan.rows.length}, conflicts ${conflicts}`);

  if (o.noRetire) { out('POST-LANDING retire step skipped (--no-retire)'); return broken ? 1 : 0; }
  if (broken) { out('POST-LANDING retire step skipped: the line did not verify'); return 1; }
  if (o.landed) {
    const settle = deps.settle || (() => {
      const wrapper = path.resolve(repo, (cfg.config && cfg.config.launch && cfg.config.launch.wrapper) || 'docs/ops/launch-wrapper.cjs');
      if (!files.existsSync(wrapper)) return `skipped: ${wrapper} is not present`;
      const r = spawnSync(process.execPath, [wrapper, 'watch', '--runtime', cfg.runtimeDir, '--repo', main_], { encoding: 'utf8', windowsHide: true, timeout: 300000 });
      return r.error || ![0, 1].includes(r.status) ? `failed (${r.error ? r.error.message : `exit ${r.status}`}); unsettled seats stay live` : `exit ${r.status}${r.status === 1 ? ' (silent deaths marked)' : ''}`;
    });
    try {
      const widened = extendedScope(decisions);
      const extended = Boolean(widened);
      const cleanupClasses = !o.apply || blockStands(decisions, CLEANUP_CLASSES).stands;
      if (!cleanupClasses) out(`LANDED-RETIRE SCOPE new classes require ${CLEANUP_CLASSES.id}`);
      const closingRows = !o.apply || blockStands(decisions, CLOSING_ROWS).stands;
      if (!closingRows) out(`LANDED-RETIRE SCOPE train and source rows require ${CLOSING_ROWS.id}`);
      out(`LANDED-RETIRE SCOPE ${extended ? `extended (${widened})` : `landed packages only (no Accepted block of .ai/DECISIONS.md carries "Standing class: ${EXTENDED_CLASS}" or the decision that the cleanup after landing has one engine)`}`);
      return landed.run({ cfg, lineRef, runner: deps.landedRunner || landed.runner(deps.spawn), fs: files, apply: o.apply, planHash: o.planHash, extended, treeRoots: o.treeRoots,
        farmDir: o.farm ? path.resolve(o.farm) : undefined, triageFile: o.triage ? path.resolve(o.triage) : undefined, alive: deps.alive, tempDir: deps.tempDir,
        archiveRoot: o.archive ? path.resolve(o.archive) : undefined, cwd: deps.cwd || process.cwd(), now: deps.now, processTable: deps.processTable,
        settle: o.apply ? settle : null, cleanupClasses, closingRows, readOnly: o.readOnly, say: out }).code;
    } catch (e) { out(`LANDED-RETIRE FAILED ${String(e.message).slice(0, 200)}`); return 5; }
  }
  out(`POST-LANDING NEXT ${landedCommand(o)}`);
  return 0;
}

module.exports = { verifyLine, conflictScan, scanTree, scanDoubt, decisionApproves, standingBlock, extendedScope, EXTENDED_CLASS, parse, main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
