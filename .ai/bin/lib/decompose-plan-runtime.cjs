'use strict';
// Canonical input: UTF-8 without BOM, LF, unique JSON keys, the closed plan/1
// schema and canonical repository file paths. Other forms are refused by the
// shared text/path readers before they can select commands or write files.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const safe = require('./path-safe.cjs');
const protectedPaths = require('./protected-paths.cjs');
const text = require('./text-safe.cjs');
const { closedGitEnv } = require('../repo-paths.cjs');
const fail = (code, fix) => { throw Object.assign(Error(code), { code, fix }); };
const hash = b => crypto.createHash('sha256').update(b).digest('hex');
function owningOutputs() {
  return require('./plan-contract.cjs').owningOutputs();
}
const needsReview = (plan, card) => ['R2', 'R3'].includes(card.risk);
async function withLease(root, action) {
  const name = '.ai/runtime/decompose-plan/lease.json';
  for (const dir of ['.ai', '.ai/runtime', '.ai/runtime/decompose-plan']) {
    const g = safe.realInside(root, dir, { refuseHardlinks: true });
    if (!g.ok || g.exists && g.type !== 'dir') fail('LEASE_PATH', 'use a local ignored runtime directory');
    if (!g.exists && !safe.mkdirGuarded(root, path.join(root, dir)).ok) fail('LEASE_PATH', dir);
  }
  const operation=safe.realInside(root,name+'.operation',{refuseHardlinks:true});
  if (!operation.ok || operation.exists) fail('PLAN_BUSY','operator: inspect the lease acquisition operation and confirm its process ended before retiring that operation');
  let operationFd;
  try {operationFd=fs.openSync(operation.real,'wx');} catch {fail('PLAN_BUSY','operator: wait for the active lease acquisition operation; never steal it');}
  const operationIdentity=fs.fstatSync(operationFd,{bigint:true});
  const owner={pid:process.pid,host:os.hostname(),started:new Date().toISOString()};
  const retire=(file,identity,descriptor,suffix='')=>{
    fs.closeSync(descriptor);
    const current=fs.lstatSync(file,{bigint:true});
    if(identity.ino!==current.ino || identity.dev!==current.dev || current.isSymbolicLink())
      fail('LEASE_CHANGED','operator: reconcile concurrent lease writes before resuming the retained plan');
    fs.renameSync(file,file+'.closed-'+suffix+crypto.randomBytes(8).toString('hex'));
  };
  let fd,g;
  try {
    fs.writeFileSync(operationFd,JSON.stringify(owner));
    g=safe.realInside(root,name,{refuseHardlinks:true});
    if (!g.ok) fail('LEASE_PATH','operator: restore a regular local lease path before resuming');
    if (g.exists) {
      const read=safe.readFileGuarded(root,name,{maxBytes:4096});
      let prior;
      try {prior=read.ok && JSON.parse(read.bytes.toString('utf8'));} catch {prior=null;}
      let dead=false;
      if(prior?.host===os.hostname() && Number.isSafeInteger(prior.pid) && prior.pid>4) {
        try {process.kill(prior.pid,0);} catch(e) {dead=e.code==='ESRCH';}
      }
      if (!dead) fail('PLAN_BUSY','operator: inspect the existing lease and confirm its process ended; live or unknown ownership is never reclaimed');
      // Acquisition is serialized separately; a dead writer's bytes are retained.
      fs.renameSync(g.real,g.real+'.closed-dead-'+crypto.randomBytes(8).toString('hex'));
    }
    try {fd=fs.openSync(g.real,'wx');} catch {fail('PLAN_BUSY','operator: inspect the competing plan writer before resuming');}
    fs.writeFileSync(fd,JSON.stringify(owner));
  } finally {retire(operation.real,operationIdentity,operationFd);}
  const identity = fs.fstatSync(fd, { bigint: true });
  try { return await action(); }
  finally {retire(g.real,identity,fd);}
}
function localRoot(input) {
  if (typeof input !== 'string' || protectedPaths.isProtectedPath(input, { mode: 'segment' })) fail('ROOT_REFUSED', 'use a local worktree');
  const root = fs.realpathSync(path.resolve(input));
  if (protectedPaths.isProtectedPath(root, { root, mode: 'segment' })) fail('ROOT_REFUSED', 'use a local worktree');
  return root;
}
function relative(name) {
  if (typeof name !== 'string' || !name || name.includes('\\') || path.isAbsolute(name) || /^[a-z]:/i.test(name) ||
      protectedPaths.isProtectedPath(name, { mode: 'segment' }) || name.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git' || safe.segmentProblem(s))) fail('PATH_REFUSED', 'use a canonical repository file');
  return name;
}
function read(root, name) {
  relative(name);
  const p = safe.realInside(root, name, { refuseHardlinks: true });
  if (!p.ok || !p.exists || p.type !== 'file' || fs.statSync(p.real).size > 4 * 1024 * 1024) fail('INPUT_REFUSED', name);
  const bytes = safe.readFileGuarded(root, name);
  if (!bytes.ok) fail('INPUT_REFUSED', name);
  const decoded = text.decode(bytes.bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse' });
  if (!decoded.ok) fail('INPUT_ENCODING', name);
  return require('./check-executors.cjs').parsePilotJson(decoded.text);
}
function writeNew(root, name, value) {
  relative(name);
  const p = safe.realInside(root, name, { refuseHardlinks: true });
  if (!p.ok || p.exists) fail('OUTPUT_EXISTS_OR_UNSAFE', 'choose a new output file');
  const dirs = name.split('/').slice(0, -1);
  for (let i = 1; i <= dirs.length; i++) {
    const dir = dirs.slice(0, i).join('/'), g = safe.realInside(root, dir, { refuseHardlinks: true });
    if (!g.ok || g.exists && g.type !== 'dir') fail('OUTPUT_EXISTS_OR_UNSAFE', dir);
    if (!g.exists && !safe.mkdirGuarded(root, path.join(root, dir)).ok) fail('OUTPUT_WRITE_FAILED', dir);
  }
  const r = safe.writeAtomicGuarded(path.join(root, name), Buffer.from(JSON.stringify(value, null, 2) + '\n'), { root });
  if (!r.ok || r.closeError) fail('OUTPUT_WRITE_FAILED', name);
}
function git(root, args, input, raw = false) {
  const r = spawnSync('git', ['-C', root, ...args], { input, env: closedGitEnv(), encoding: raw ? null : 'utf8', windowsHide: true,
    timeout: 60000, maxBuffer: 32 * 1024 * 1024 });
  if (r.error || r.signal || r.status !== 0) fail('GIT_FAILED', 'inspect the worktree and Git configuration');
  return raw ? r.stdout : r.stdout.trimEnd();
}
const head = root => git(root, ['rev-parse', '--verify', 'HEAD']);
function changed(root, base, candidate = null) {
  const change = require('../../../tools/assign/round-kind.cjs').measuredChange(root, [base], spawnSync, candidate);
  if (!change.whole) fail('GIT_FAILED', 'inspect the worktree and Git configuration');
  // Card permissions cover every path, including journals and both ends of a move.
  return [...new Set(change.records.flatMap(record => record.paths))];
}
function protectedHashes(root, files) {
  const rows = {};
  for (const name of files) {
    relative(name);
    const r = safe.readFileGuarded(root, name);
    if (!r.ok) fail('PROTECTED_FILE_MISSING', name);
    rows[name] = hash(r.bytes);
  }
  return rows;
}
function assertProtected(root, hashes) {
  if (JSON.stringify(protectedHashes(root, Object.keys(hashes))) !== JSON.stringify(hashes)) fail('PROTECTED_CHANGED', 'restore protected acceptance files');
}
function assertScope(root, base, targets) {
  const files = changed(root, base);
  if (!files.length) fail('EMPTY_DIFF', 'return the card to the planner');
  if (files.some(p => !targets.includes(p))) fail('WRITE_SCOPE', 'restore changes outside writeScope');
  for (const name of files) {
    const p = safe.realInside(root, name, { refuseHardlinks: true });
    if (!p.ok || p.exists && p.type !== 'file') fail('WRITE_PATH', 'restore regular repository files');
  }
  return [...new Set(files)];
}
function checkpoint(root, targets, message) {
  git(root, ['--literal-pathspecs', 'add', '-A', '--', ...targets]);
  git(root, ['commit', '-m', message]); // Preserve the host hooks and signing policy.
  return head(root);
}
function command(root, args) {
  const [cmd, ...argv] = args;
  if (cmd !== 'node') fail('COMMAND_UNSUPPORTED', 'use a protected Node acceptance script');
  const env = {};
  for (const [k,v] of Object.entries(process.env)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE)$/i.test(k)) env[k] = v;
  const r = spawnSync(process.execPath, argv, { cwd: root, env, windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 });
  if (r.error || r.signal || r.status !== 0) fail('ASSEMBLY_FAILED', args.slice(0, 3).join(' '));
}
function acceptanceCard(card, base, parent = null) {
  const { sealCard } = require('./plan-contract.cjs');
  if(!parent)return sealCard({...card,base});
  const integration=parent.integrationNode;
  const protectedFiles=[...new Set([...integration.protected,...parent.nodes.flatMap(c=>c.protected)])];
  return sealCard({...integration,base,
    writeScope:[...new Set([...integration.writeScope,...parent.nodes.flatMap(c=>c.writeScope)])],protected:protectedFiles,
    acceptance:integration.acceptance.map(check=>({...check,protectedHashes:Object.assign({},...parent.nodes.map(c=>c.acceptance[0].protectedHashes),check.protectedHashes)}))});
}
// These are dependency boundaries, not alternate implementations of the sibling packages.
function ledgerFile(root, options) {
  if (!options.ledger) fail('LEDGER_REQUIRED', 'operator: pass --ledger FILE naming the shared local attempt ledger');
  let ledger;
  if (path.isAbsolute(options.ledger)) {
    const full=path.resolve(options.ledger);
    if (/^[\\/]{2}/.test(full)) fail('LEDGER_PATH','operator: use the shared local coordinator ledger, never a network share');
    relative(path.relative(path.parse(full).root,full).replace(/\\/g,'/'));
    const directory=localRoot(path.dirname(full));
    relative(path.relative(path.parse(directory).root,directory).replace(/\\/g,'/')+'/'+path.basename(full));
    ledger=path.join(directory,path.basename(full));
  } else ledger = path.resolve(root, relative(options.ledger));
  return ledger;
}
// Approval treats a zero allocation as absent. Never apply this to a spent remainder.
function allocationLimits(allocation) {
  const limits = {...allocation};
  for (const unit of ['tokens','calls']) if (limits[unit] === 0) delete limits[unit];
  return limits;
}
function services(root, options = {}, dependencies = {}) {
  const ledger = ledgerFile(root,options);
  const config = {};
  for (const key of ['ladder', 'budgets', 'live', 'readings']) if (options[key]) config[key] = read(root, options[key]);
  const load = rel => {
    if (Object.hasOwn(dependencies, rel)) return dependencies[rel];
    const file = path.resolve(__dirname, '../../..', rel);
    if (!fs.existsSync(file)) fail('DEPENDENCY_MISSING', 'operator: install the declared execution backend '+rel+' before starting leaves');
    return require(file);
  };
  const executor = load('tools/route/drive.cjs');
  const accept = load('.ai/bin/lib/accept-run.cjs');
  const gate = load('.ai/bin/lib/plan-gate.cjs');
  const events = load('tools/route/attempt-ledger.cjs');
  const predictions=new Map();
  if (options.generated?.length && !fs.existsSync(path.join(root,'.ai/bin/ops-tools/source/derived.cjs')))
    fail('ASSEMBLY_BACKEND_MISSING', 'operator: install the owning derived tools before starting leaves');
  return {
    events: () => events.read(ledger),
    recordParent: receipt => receipt.schema === 'parent-progress/1' ? events.append(ledger, receipt) :
      load('tools/route/outcome-bank.cjs').recordParent(ledger, receipt),
    candidate: (target,card) => executor.candidate(target,card),
    before: (card, ctx) => card.role==='repair' ? executor.preflight(ctx.root,card) : gate.gate({ ...ctx.plan, baseTree: ctx.base, nodes: ctx.plan.nodes.some(c=>c.id===card.id) ?
      ctx.plan.nodes.map(c=>c.id === card.id ? card : c) : [...ctx.plan.nodes,card] }, card.id,
      { root: ctx.root, phase: 'before' }),
    predict(card, ctx) {
      const task = {schema:'task/1', id:card.id, baseTree:card.base, goal:card.goal, outputKind:card.outputKind,
        project:ctx.plan.completion?.project,
        declaredPaths:require('./plan-contract.cjs').writablePaths(card),
        requirements:card.requirementIds.map(id=>({id,behaviour:card.goal,example:card.acceptance[0].positiveControl})), controls:[card]};
      const facts = load('.ai/bin/lib/plan-facts.cjs').collectFacts(task,{root:ctx.root});
      const forecast = load('tools/route/forecast.cjs').forecast(card,facts,{events:events.read(ledger),
        subjectKind:card.role === 'repair' ? 'repair' : card.role === 'integration' ? 'integration' : 'child',
        oraclePlanned:'O2', ...(config.ladder ? {routes:config.ladder.routes} : {})});
      events.append(ledger, forecast);
      predictions.set(card.workHash,forecast);
      return forecast;
    },
    async dispatch(card, ctx) {
      const parentBudget=allocationLimits(require('./plan-contract.cjs').budgetEnvelope(ctx.plan.budget));
      if (options['max-calls']!==undefined) parentBudget.calls=Math.min(parentBudget.calls??Infinity,options['max-calls']);
      const result = await executor.drive({root:ctx.root,card,ledger,...config,
        evidence:ctx.evidence,taskSeconds:ctx.taskSeconds,parentBudget,
        ...(ctx.pilotAdmissionHash ? {pilotPlan:ctx.plan,authorization:{pilotAdmissionHash:ctx.pilotAdmissionHash,
          pilotPlanHash:require('./plan-approval.cjs').hashPlan(ctx.plan)}} : {}),
        contextTokens:predictions.get(card.workHash)?.features.contextTokens || 0,
        registryFile:options.endpoints ? path.join(root, relative(options.endpoints)) : undefined});
      return result;
    },
    verify: input => accept.acceptRun({root,...input}),
    reading: input => require('./check-executors.cjs').resultGate({...input, readings:config.readings || []}),
    rebuild({root: target, generated}) {
      if (!generated.length) return;
      if (!fs.existsSync(path.join(target, '.ai/bin/ops-tools/source/derived.cjs')))
        fail('ASSEMBLY_BACKEND_MISSING', 'operator: install the owning derived tools before starting leaves');
      command(target, ['node', '.ai/bin/ops-tools/source/derived.cjs', 'rebuild']);
    },
  };
}
// Recovery state lives in immutable Git objects, behind one compare-and-swap ref.
// Runtime directories are merely caches of worktrees, never approval or receipt authority.
function stateRef(plan) { return 'refs/protocol/plans/' + require('./plan-contract.cjs').sealPlan(plan).workHash.slice(7); }
function stateRead(root, ref) {
  if (!git(root, ['for-each-ref', '--format=%(objectname)', ref])) return null;
  const revision = git(root, ['rev-parse', ref]);
  return {revision, value:text.parseJsonUnique(git(root, ['show', revision + ':state.json']))};
}
function stateSave(root, ref, value, previous) {
  const blob = git(root, ['hash-object', '-w', '--stdin'], JSON.stringify(value) + '\n');
  const tree = git(root, ['mktree'], `100644 blob ${blob}\tstate.json\n`);
  // JSON references alone do not retain Git objects through garbage collection.
  // The previous state retains earlier receipts; only the newest roots are needed.
  const parents=[...new Set([previous,value.head,value.leaves?.at(-1)?.commit,value.repairs?.at(-1)?.commit,value.pendingRepair?.commit].filter(Boolean))];
  const revision = git(root, ['commit-tree', tree, ...parents.flatMap(parent=>['-p',parent])], 'Retain assembly checkpoint\n');
  git(root, ['update-ref', ref, revision, previous || '0'.repeat(40)]);
  return revision;
}
function worker(root, base) {
  const rel = '.ai/runtime/decompose-plan/tree-' + crypto.randomUUID();
  const guarded = safe.realInside(root, rel, {refuseHardlinks:true});
  if (!guarded.ok || guarded.exists) fail('WORKER_PATH', 'operator: provide an unused local worktree cache');
  // Pinned checks name repository bytes, independent of the operator's checkout CRLF setting.
  git(root, ['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', guarded.real, base]);
  return guarded.real;
}
function treeHash(root, revision) { return git(root, ['rev-parse', revision + '^{tree}']); }
function transplant(root, candidate, base, allowed, message) {
  git(root, ['merge-base', '--is-ancestor', base, candidate]);
  const diff = changed(root, base, candidate);
  if (!diff.length || diff.some(p=>!allowed.includes(p))) fail('WRITE_SCOPE', 'executor: restore the authorized card scope and rerun its immutable gate');
  const patch = git(root, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', base, candidate, '--'], undefined, true);
  // Apply to the index and working tree together; retain all conflicts in the trial tree.
  git(root, ['apply', '--index', '--3way', '--binary', '-'], patch);
  return checkpoint(root, assertScope(root, head(root), allowed), message);
}
module.exports = { fail, owningOutputs, needsReview, withLease, localRoot, relative, read, writeNew, git, head, changed, protectedHashes, assertProtected, assertScope, checkpoint, acceptanceCard, services, ledgerFile,
  allocationLimits, stateRef, stateRead, stateSave, worker, treeHash, transplant };
