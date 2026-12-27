'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const safe = require('./path-safe.cjs');
const protectedPaths = require('./protected-paths.cjs');
const { validatePlan, normalizeFile } = require('./plan-graph.cjs');
const { hashPlan, workHash, canonical } = require('./plan-approval.cjs');
const { fingerprint } = require('./plan-oracle.cjs');
const io = require('./plan-io.cjs');
const { executableErrors } = require('./plan-contract.cjs');
const executors = require('./check-executors.cjs');
const scratchPrefix = 'protocol-plan-';
const error = (card, rule, field, reason, verdict = 'invalid-criterion') => ({ ok: false, verdict, nextAction: executors.remedy(verdict), errors: [{ rule, card, field, reason }] });
function observedFailures(run) {
  const prefix = `PLAN-ASSERT:${run.nonce}:`;
  if (!run.nonce) return [];
  return String(run.stderr || '').split(/\r?\n/).filter(s => s.startsWith(prefix)).map(s => {
    try { return JSON.parse(s.slice(prefix.length)); } catch { return { code: 'INVALID' }; }
  });
}
function outcome(run, expected) {
  if (Object.hasOwn(run,'observation')) {
    const report=run.observation;
    if(run.infra || !report || report.explicitExit) return 'cannot-run';
    if(run.status===0) return report.completed && !report.failed && !report.assertions.length ? 'pass' : 'cannot-run';
    if(run.status!==1 || !report.assertions.length) return 'cannot-run';
    return expected && report.assertions.every(e=>fingerprint(e)===fingerprint(expected)) ? 'fail' : 'red-mismatch';
  }
  if (run.error || run.signal || !Number.isInteger(run.status) || ![0, 1].includes(run.status)) return 'cannot-run';
  if (run.status === 0) return 'pass';
  const failures = observedFailures(run);
  if (!failures.length || failures.some(e => e.code !== 'ERR_ASSERTION' || typeof e.message !== 'string')) return 'cannot-run';
  return expected && failures.every(e => fingerprint(e) === fingerprint(expected)) ? 'fail' : 'red-mismatch';
}
function gate(plan, cardId, { root, phase = 'before', before, executor } = {}) {
  const validation = validatePlan(plan, { root });
  if (!validation.ok) return validation;
  const original = plan.nodes.find(c => c.id === cardId);
  const card = original && { ...original, writeScope: original.writeScope.map(normalizeFile), protected: original.protected.map(normalizeFile) };
  if (!card) return error('plan', 'verification', 'card', 'unknown card');
  if (card.verification_pending) return error(cardId, 'verification', 'verification_cmd', 'split draft: planner must specialize the acceptance and remove verification_pending');
  const binding = executableErrors(original, { root, base:plan.baseTree }, { extended: true });
  if (binding.length) return { ok:false, errors:binding };
  if (!['before', 'after'].includes(phase)) return error(cardId, 'verification', 'phase', 'expected before or after');
  if (!root || !path.isAbsolute(root)) return error(cardId, 'verification', 'root', 'absolute repository root required');
  if (protectedPaths.isProtectedPath(root,{mode:'segment'})) return error(cardId, 'verification', 'root', 'protected or network root refused');
  if (card.role === 'repair' || card.acceptance.length !== 1 || card.holdout.length || card.acceptance[0].mode !== 'fix' || executors.profileOf(card.acceptance[0]).id !== 'node-restricted' || card.outputKind !== 'patch') {
    return extendedGate(plan, card, { root, phase, before, executor });
  }
  const plan_hash = hashPlan(plan), work_hash = workHash(card), failure_fingerprint = fingerprint(card.acceptance[0].negativeControl);
  if (phase === 'after' && (!before || before.schema !== 'plan-gate/1' || before.phase !== 'before' || before.card !== cardId || before.plan_hash !== plan_hash || before.work_hash !== work_hash || before.base !== plan.baseTree || before.result !== 'fail' || before.exit_code !== 1)) return error(cardId, 'fail_before', 'before', 'matching red-on-base receipt required');
  // Node argv is intentionally narrow in v1. No shell/eval/package manager or
  // ambient executable search is allowed; unsupported commands fail explicitly.
  const cmd = [...card.acceptance[0].argv], testRunner = cmd[1] === '--test' && cmd.length === 3;
  const script = normalizeFile(testRunner ? cmd[2] : cmd[1]);
  if (cmd[0] !== 'node' || !card.protected.includes(script) || !/\.(?:cjs|mjs|js)$/.test(script)) return error(cardId, 'verification', 'verification_cmd', 'expected node protected-script [args] or node --test protected-script');
  cmd[testRunner ? 2 : 1] = script;
  let scratch, scratchIdentity;
  try {
    const temp = fs.realpathSync(os.tmpdir());
    if (protectedPaths.isProtectedPath(temp,{mode:'segment'})) throw Error('unsafe-temp-root');
    scratch = fs.mkdtempSync(path.join(temp, scratchPrefix));
    scratchIdentity = fs.lstatSync(scratch, { bigint: true });
    const sandbox = path.join(scratch, 'tree'); fs.mkdirSync(sandbox);
    const env = io.cleanEnv(scratch);
    const commandTmp = path.join(scratch, 'tmp'); fs.mkdirSync(commandTmp);
    const nonce = crypto.randomBytes(24).toString('hex');
    io.snapshot(root, plan.baseTree, sandbox, env);
    const hashes = {};
    const copy = name => {
      const bytes = io.read(root, name, 64 * 1024 * 1024);
      const g = safe.realInside(sandbox, name, { refuseHardlinks: true });
      if (!g.ok) throw Error('unsafe-copy-target');
      fs.mkdirSync(path.dirname(g.real), { recursive: true }); fs.writeFileSync(g.real, bytes);
      return io.digest(bytes);
    };
    for (const name of card.protected) hashes[name] = copy(name);
    if (phase === 'after') {
      if (JSON.stringify(canonical(hashes)) !== JSON.stringify(canonical(before.protected_hashes))) return error(cardId, 'protected', 'protected', 'acceptance bytes changed since red check');
    }
    // Fail before dispatch when the prepared acceptance source cannot parse.
    for (const name of card.protected.filter(n => /\.(?:cjs|mjs|js)$/.test(n))) {
      const syntax = spawnSync(process.execPath, ['--check', name], { cwd: sandbox, env, timeout: 10000, encoding: 'utf8', windowsHide: true });
      if (syntax.error || syntax.signal || syntax.status !== 0) return error(cardId, 'verification', 'protected', `${name}: cannot parse acceptance source`);
    }
    const targetHash = (tree, name) => {
        const g = safe.realInside(tree, name, { refuseHardlinks: true });
        if (!g.ok) throw Error('unsafe-acceptance-target');
        return g.exists ? io.digest(io.read(tree, name, 128 * 1024 * 1024)) : null;
    };
    const targetHashes = tree => Object.fromEntries([...card.writeScope].sort().map(name => [name, targetHash(tree, name)]));
    const base_target_hashes = targetHashes(sandbox);
    const subjects = card.writeScope.filter(name => base_target_hashes[name] !== null);
    const execute = () => {
      const targets = targetHashes(sandbox);
      // Built-in permissions prevent accidental absolute-path escapes and deny
      // subprocesses, workers and native addons. An adversarial-code OS sandbox
      // remains the executor's responsibility; permissions are not that boundary.
      const observed = require('./accept-run.cjs').executeCheck(sandbox,card.acceptance[0],{writeRoot:commandTmp,subjects,writable:card.writeScope,inputs:card.inputs});
      const run = { ...observed, observation:observed.report };
      run.nonce = nonce;
      for (const [name, hash] of Object.entries(hashes)) if (io.digest(io.read(sandbox, name, 64 * 1024 * 1024)) !== hash) throw Error('acceptance-modified-protected-file');
      if (JSON.stringify(targets) !== JSON.stringify(targetHashes(sandbox))) throw Error('acceptance-modified-target-file');
      return run;
    };
    // Reproduce red even after a supplied receipt: a forged diagnostic receipt
    // cannot substitute for actually executing the base half of this gate.
    if (phase === 'after') {
      const replay = execute();
      if (outcome(replay, card.acceptance[0].negativeControl) !== 'fail' || before.failure_fingerprint !== failure_fingerprint) return error(cardId, 'fail_before', 'before', 'declared base failure did not reproduce');
      for (const name of card.writeScope) {
        const source = safe.realInside(root, name, { refuseHardlinks: true });
        const target = safe.realInside(sandbox, name, { refuseHardlinks: true });
        if (!source.ok || !target.ok) throw Error('unsafe-copy-target');
        if (source.exists) copy(name);
        else if (target.exists) fs.unlinkSync(target.real);
      }
    }
    const run = execute();
    const result = outcome(run, card.acceptance[0].negativeControl);
    if (result !== (phase === 'before' ? 'fail' : 'pass')) return error(cardId, phase === 'before' ? 'fail_before' : 'pass_after', 'verification_cmd', `${phase}: ${result}`, result === 'cannot-run' ? 'infra' : phase === 'before' ? 'invalid-criterion' : 'fail');
    const target_hashes = targetHashes(sandbox);
    if (phase === 'after' && JSON.stringify(targetHashes(root)) !== JSON.stringify(target_hashes)) return error(cardId, 'pass_after', 'writeScope', 'submitted bytes changed during verification');
    const change_hash = 'sha256:' + io.digest(Buffer.from(JSON.stringify(canonical({ base: plan.baseTree, base_target_hashes, target_hashes }))));
    // The full output is diagnostic only. Store a digest with the nonce normalized.
    const log_hash = run.logHash || 'sha256:' + io.digest(Buffer.from(JSON.stringify([String(run.stdout || '').split(nonce).join('NONCE'), String(run.stderr || '').split(nonce).join('NONCE')])));
    return { ok: true, errors: [], receipt: { schema: 'plan-gate/1', phase, plan_hash, work_hash, base: plan.baseTree, card: cardId,
      protected_hashes: hashes, base_target_hashes, target_hashes, change_hash, failure_fingerprint: phase === 'before' ? failure_fingerprint : null,
      log_hash, result, exit_code: run.status, checked_at: new Date().toISOString() } };
  } catch (e) {
    if (/^CONTROL_DEPENDENCY_/.test(e.code || '')) return error(cardId,'verification','protected',e.code,'invalid-criterion');
    return error(cardId, 'verification', 'verification_cmd', `cannot run: ${/^[a-z0-9-]+$/.test(e.message) ? e.message : 'snapshot-or-command-error'}`, 'infra');
  } finally {
    // Only the fresh private directory is removed, after checking its real parent.
    if (scratch) {
      try {
        const temp = fs.realpathSync(os.tmpdir()), g = safe.realInside(temp, path.basename(scratch));
        const st = g.ok && g.exists ? fs.lstatSync(g.real, { bigint: true }) : null;
        if (g.ok && g.type === 'dir' && g.real === scratch && path.basename(scratch).startsWith(scratchPrefix) && st?.ino === scratchIdentity?.ino && st?.dev === scratchIdentity?.dev) fs.rmSync(scratch, { recursive: true, force: true });
      } catch { /* A swapped directory is never recursively followed or removed. */ }
    }
  }
}
function extendedGate(plan, card, { root, phase, before, executor }) {
  const accept = require('./accept-run.cjs');
  const plan_hash = hashPlan(plan), work_hash = workHash(card);
  if (phase === 'after' && (!before || before.schema !== 'plan-gate/1' || before.phase !== 'before' || before.card !== card.id || before.plan_hash !== plan_hash || before.work_hash !== work_hash || before.base !== plan.baseTree || before.result !== 'fail' || before.exit_code !== 1)) return error(card.id, 'fail_before', 'before', 'obtain a matching control receipt on the base before checking the candidate');
  let scratch;
  try {
    const temp = fs.realpathSync(os.tmpdir());
    if (protectedPaths.isProtectedPath(temp,{mode:'segment'})) throw Error('unsafe-temp-root');
    scratch = fs.mkdtempSync(path.join(temp, scratchPrefix));
    const sandbox = path.join(scratch, 'tree'); fs.mkdirSync(sandbox);
    io.snapshot(root, plan.baseTree, sandbox, io.cleanEnv(scratch));
    const names = [...new Set([...card.writeScope, ...(card.outputKind === 'patch' ? [] : card.outputs.map(o => o.ref))])];
    names.forEach(name => { if (!normalizeFile(name) || normalizeFile(name) !== name) throw Error('unsafe-output'); });
    const hash = name => { const g = safe.realInside(sandbox,name,{refuseHardlinks:true}); if (!g.ok) throw Error('unsafe-file'); return g.exists ? io.digest(io.read(sandbox,name,128*1024*1024)) : null; };
    const hashes = () => Object.fromEntries([...names].sort().map(name => [name,hash(name)]));
    const copy = name => {
      const target = safe.realInside(sandbox,name,{refuseHardlinks:true});
      if (!target.ok) throw Error('unsafe-copy');
      const bytes = io.read(root,name,64*1024*1024);
      fs.mkdirSync(path.dirname(target.real),{recursive:true}); fs.writeFileSync(target.real,bytes);
    };
    card.protected.forEach(copy);
    const protected_hashes = Object.fromEntries(card.protected.map(name => [name,hash(name)]));
    if (phase === 'after' && JSON.stringify(canonical(protected_hashes)) !== JSON.stringify(canonical(before.protected_hashes))) return error(card.id,'protected','protected','protected controls changed; restore pinned bytes and obtain a fresh base receipt');
    const base_target_hashes = hashes();
    const subjects = names.filter(name => base_target_hashes[name] !== null);
    const run = (check, argv) => {
      const tracked = new Map();
      const walk = dir => { for (const entry of fs.readdirSync(dir,{withFileTypes:true})) { const file=path.join(dir,entry.name); if(entry.isDirectory()) walk(file); else if(entry.isFile()) tracked.set(path.relative(sandbox,file),io.digest(fs.readFileSync(file))); else throw Error('unsafe-runtime-link'); } };
      walk(sandbox);
      const result = accept.executeCheck(sandbox,check,{executor,argv,subjects,writable:names,inputs:card.inputs});
      for (const [name,digest] of tracked) { const g = safe.realInside(sandbox,name.replace(/\\/g,'/'),{refuseHardlinks:true}); if(!g.ok || !g.exists || io.digest(fs.readFileSync(g.real))!==digest) throw Error('acceptance-modified-source'); }
      const prior=new Map(tracked);tracked.clear();walk(sandbox);
      if(tracked.size!==prior.size || [...tracked].some(([name,digest])=>prior.get(name)!==digest)) throw Error('acceptance-created-unsubmitted-file');
      return result;
    };
    for (const check of [...card.acceptance,...card.holdout]) {
      if (check.mode !== 'fix' && check.mode !== 'invariant') {
        const reason=accept.redProblem(run(check,check.argv));
        if(reason) return error(card.id,'fail_before','acceptance',reason,executors.gateVerdict(reason));
      }
      const reason = accept.redProblem(run(check,check.mode==='fix'?check.argv:check.negativeControl.argv),check.negativeControl.message);
      if (reason) return error(card.id,'fail_before','acceptance',reason,executors.gateVerdict(reason));
      if (check.mode==='invariant') { const reason=accept.greenProblem(run(check,check.argv)); if(reason) return error(card.id,'fail_before','acceptance',reason,executors.gateVerdict('BASE_'+reason)); }
    }
    if (phase === 'after') {
      for (const name of names) {
        const source = safe.realInside(root,name,{refuseHardlinks:true}), dest=safe.realInside(sandbox,name,{refuseHardlinks:true});
        if(!source.ok || !dest.ok) throw Error('unsafe-copy');
        if(source.exists) copy(name); else if(dest.exists) fs.unlinkSync(dest.real);
      }
      for (const check of [...card.acceptance,...card.holdout]) {
        const reason=accept.greenProblem(run(check,check.argv));
        if(reason) return error(card.id,'pass_after','acceptance',reason,executors.gateVerdict(reason));
        if(check.mode!=='fix') { const reason=accept.redProblem(run(check,check.negativeControl.argv),check.negativeControl.message); if(reason) return error(card.id,'pass_after','negativeControl',reason,executors.gateVerdict('CONTROL_'+reason)); }
        if(check.mode==='generate') { const reason=accept.greenProblem(run(check,check.argv)); if(reason) return error(card.id,'pass_after','repeatability',reason,executors.gateVerdict(reason)); }
      }
    }
    const target_hashes=hashes();
    if(phase==='after' && names.some(name=>{const g=safe.realInside(root,name,{refuseHardlinks:true});return !g.ok || (g.exists?io.digest(io.read(root,name,128*1024*1024)):null)!==target_hashes[name];})) throw Error('submitted-bytes-changed');
    return {ok:true,errors:[],receipt:{schema:'plan-gate/1',phase,plan_hash,work_hash,base:plan.baseTree,card:card.id,
      protected_hashes,base_target_hashes,target_hashes,change_hash:'sha256:'+io.digest(Buffer.from(JSON.stringify(canonical({base:plan.baseTree,base_target_hashes,target_hashes})))),
      result:phase==='before'?'fail':'pass',exit_code:phase==='before'?1:0,oraclePlanned:'O2',oracleObserved:phase==='after'?'O2':null}};
  } catch (e) {
    if (/^CONTROL_DEPENDENCY_/.test(e.code || '')) return error(card.id,'verification','protected',e.code,'invalid-criterion');
    return error(card.id,'verification','acceptance','isolated execution failed; repair the executor and rerun the protected controls','infra');
  }
  // Snapshots are retained for diagnosis. Cleanup belongs to the owning operator.
}
function verifyTargets(receipt, root) {
  try {
    if (receipt?.schema !== 'plan-gate/1' || receipt.phase !== 'after' || receipt.result !== 'pass' || !receipt.target_hashes) return false;
    const names = Object.keys(receipt.target_hashes);
    if (!names.length || names.length > 3 || names.some(n => !Object.hasOwn(receipt.base_target_hashes || {}, n))) return false;
    const change = 'sha256:' + io.digest(Buffer.from(JSON.stringify(canonical({ base: receipt.base, base_target_hashes: receipt.base_target_hashes, target_hashes: receipt.target_hashes }))));
    if (receipt.change_hash !== change) return false;
    return Object.entries(receipt.target_hashes).every(([name, hash]) => {
      const g = safe.realInside(root, name, { refuseHardlinks: true });
      return g.ok && (g.exists ? io.digest(io.read(root, name, 128 * 1024 * 1024)) : null) === hash;
    });
  } catch { return false; }
}
// The runner isolation flag has its stable name since Node 23.6; Node 22 knows it
// (from 22.8) only under the experimental name and refuses the stable one as a bad
// option. A runtime that knows neither refuses the child: the gate stays closed.
function isolationFlag(known = process.allowedNodeEnvironmentFlags) {
  return `${known.has('--test-isolation') ? '--test-isolation' : '--experimental-test-isolation'}=none`;
}
module.exports = { gate, outcome, verifyTargets, isolationFlag };
