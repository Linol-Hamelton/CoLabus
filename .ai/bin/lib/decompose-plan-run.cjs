'use strict';
const path = require('node:path');
const R = require('./decompose-plan-runtime.cjs');
// Every execution path uses the same schema, graph, approval and identity functions.
const contract = () => ({ ...require('./plan-graph.cjs'), ...require('./plan-approval.cjs'), ...require('./plan-contract.cjs') });
const output = io => ({ out: io?.out || (s => process.stdout.write(s)), err: io?.err || (s => process.stderr.write(s)) });
function options(argv) {
  const [action, file, ...args] = argv;
  if (!['validate', 'preview', 'approve', 'qualify', 'run'].includes(action) || !file || file.startsWith('--') || args.length % 2) R.fail('USAGE', 'plan validate|preview|approve|qualify|run PLAN --root ROOT');
  const o = { action, file, root: '.' };
  const seen = new Set();
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i].slice(2), v = args[i + 1];
    if (!args[i].startsWith('--') || !['root', 'max-tokens', 'max-calls', 'max-minutes', 'yes', 'owner', 'approval', 'output', 'ledger', 'ladder', 'budgets', 'endpoints', 'live', 'readings', ...(action==='qualify'?['seed','author','check-author']:[]), ...(action==='run'?['pilot-admission']:[])].includes(k) || seen.has(k) || !v || v.startsWith('--')) R.fail('USAGE', 'operator: use unique named plan options; supply --ledger instead of per-card assignments');
    seen.add(k);
    o[k] = v;
  }
  for (const k of ['max-tokens', 'max-calls', 'max-minutes']) if (o[k] !== undefined) {
    if (!/^[1-9][0-9]*$/.test(o[k]) || !Number.isSafeInteger(Number(o[k]))) R.fail('USAGE', k);
    o[k] = Number(o[k]);
  }
  return o;
}
function ensureApproved(plan, o, root) {
  const C = contract();
  const result = C.approval(plan, { maxTokens: o['max-tokens'], maxCalls:o['max-calls'], maxMinutes: o['max-minutes'], yes: o.yes,
    owner: o.owner, root, planFile: o.file, output: o.approval || o.output });
  if (!result.ok) {
    const e = result.errors[0];
    R.fail(e.rule === 'plan_approval' ? 'PLAN_APPROVAL_REQUIRED' : 'PLAN_INVALID',
      result.approval_required ? `plan approve ${o.file} --yes ${C.hashPlan(plan)} --owner OWNER --output plan-approval.json` : `${e.field}: ${e.reason}`);
  }
  return result;
}
async function run(plan, opts, injected, say) {
  const root = R.localRoot(opts.root), C = contract();
  return R.withLease(root, async () => {
    let write = null, hasNodeWork, result;
    const report = (outcome, reason) => write?.({schema:'parent-progress/1',parentId:plan.id,
      planHash:C.hashPlan(plan),baseTree:plan.baseTree,mode:plan.mode,completion:plan.completion,
      outcome,reason:C.parentProgressReason(outcome, reason),
      ...(outcome === 'started' ? {} : {preWork:!hasNodeWork()})});
    try {
      result = await executePlan(plan, opts, injected, say, (recordParent, nodeWork) => {
        write = recordParent;
        hasNodeWork = nodeWork;
        return report('started','approved-plan');
      });
    } catch (error) {
      try { await report('blocked',error.code); }
      catch (recordError) { throw new AggregateError([error,recordError],'parent-outcome-write-failed'); }
      throw error;
    }
    if (result.action === 'deferred') {
      // An answer that carries a paid result leaves also when the ledger takes no progress row.
      try { await report('deferred',result.reason); }
      catch (error) { if (!result.unsettled) throw error; }
    }
    return result;
  });
}
async function executePlan(plan, opts, injected, say, trackParent) {
  const root = R.localRoot(opts.root), C = contract();
  const ledger = require('../../../tools/route/attempt-ledger.cjs');
  const validation = C.validateReady(plan, { root });
  if (!validation.ok) R.fail('PLAN_INVALID', validation.errors.map(C.refusal).join('; '));
  const generated = R.owningOutputs();
  if (plan.generated.some(p => !generated.includes(p))) R.fail('GENERATOR_UNKNOWN', 'register an owning derived tool for every generated file');
  if (plan.nodes.some(c => c.writeScope.some(p => p.toLowerCase() === 'protocol-manifest.json'))) R.fail('GENERATED_OWNER', 'the assembly writer owns manifest registration');
  // A file alone is never permission: recompute policy and require the current owner yes for high risk.
  const approved = ensureApproved(plan, opts, root);
  if (opts.approval) {
    const saved = R.read(root, opts.approval);
    if (saved.schema !== 'plan-approval/1' || saved.plan_hash !== C.hashPlan(plan) || saved.mode !== approved.receipt.mode || saved.approved_by !== approved.receipt.approved_by ||
        JSON.stringify(saved.envelope) !== JSON.stringify(approved.receipt.envelope)) R.fail('APPROVAL_STALE', 'approve the current plan hash and envelope');
  }
  for(const card of [...plan.nodes,plan.integrationNode]) {
    const binding=C.cardErrors(card,{root,base:plan.baseTree});
    if(binding.length)R.fail('PLAN_INVALID',binding.map(C.refusal).join('; '));
  }
  if (R.git(root, ['status', '--porcelain', '--untracked-files=all'])) R.fail('WORKTREE_DIRTY', 'commit or isolate existing work before running the plan');
  R.git(root, ['merge-base', '--is-ancestor', plan.baseTree, 'HEAD']);
  const inputFiles = [opts.file, opts.approval, opts.ladder, opts.budgets, opts.endpoints, opts.live, opts.readings].filter(Boolean);
  // The coordinator ledger is mutable, so guard its path without freezing its bytes.
  const ledgerPath=opts.ledger && path.relative(root,path.resolve(root,opts.ledger)).replace(/\\/g,'/');
  const writerInputs=[...inputFiles,...(ledgerPath && ledgerPath!=='..' && !ledgerPath.startsWith('../') && !path.isAbsolute(ledgerPath) ? [ledgerPath] : [])].map(p=>p.toLowerCase());
  if (plan.nodes.some(c => C.writablePaths(c).some(p => writerInputs.includes(p.toLowerCase())))) R.fail('INPUT_WRITE_SCOPE', 'planner: keep plan inputs and the shared ledger outside every child output and writeScope');
  if (path.resolve(R.git(root, ['rev-parse', '--show-toplevel'])).toLowerCase() !== root.toLowerCase()) R.fail('ROOT_REFUSED', 'use the worktree root');
  const protectedFiles = [...new Set([...plan.integrationNode.protected,...plan.nodes.flatMap(c => c.protected)])];
  if (C.writablePaths(plan.integrationNode).length>100 || protectedFiles.length>100)
    R.fail('ACCEPTANCE_LIMIT','planner: reduce assembly and protected paths to the immutable snapshot backend limit of 100');
  if (protectedFiles.some(p=>writerInputs.includes(p.toLowerCase())) || C.writablePaths(plan.integrationNode).some(p=>writerInputs.includes(p.toLowerCase())))
    R.fail('INPUT_WRITE_SCOPE', 'planner: keep plan inputs outside all writer and protected-check paths');
  const hashes = R.protectedHashes(root, [...new Set([...protectedFiles, ...inputFiles])]);
  const svc = injected || R.services(root, {...opts,generated:plan.generated});
  if (['before','dispatch','verify','rebuild','events','predict','reading','candidate'].some(k=>typeof svc[k] !== 'function'))
    R.fail('BACKEND_MISSING', 'operator: connect the shared drive, ledger, immutable checks, forecast and owning generators');
  const projectChecks = require('./check-executors.cjs');
  const bank = require('../../../tools/route/outcome-bank.cjs');
  const pilot = projectChecks.pilotManifest(root);
  const pilotAdmissionHash = opts['pilot-admission'];
  const initialEvents = svc.events();
  const needsAdmission = pilot || pilotAdmissionHash!==undefined || bank.isPilotParent(initialEvents,{parentId:plan.id});
  const admission = pilot && /^sha256:[a-f0-9]{64}$/.test(pilotAdmissionHash || '') ?
    bank.boundPilotAdmission(initialEvents,{root,pilot,plan,parentId:plan.id,admissionHash:pilotAdmissionHash}) : null;
  if (needsAdmission && (!admission || typeof svc.recordParent !== 'function' ||
      initialEvents.some(e=>e.schema==='pilot-close/1'&&e.parentId===plan.id)))
    R.fail('PILOT_ADMISSION_REQUIRED','operator: qualify the frozen plan and pass --pilot-admission with its admission hash');
  const pilotDecision = (events, decision, card) => !admission ||
    Boolean(bank.boundPilotAdmission(events,{parentId:plan.id,admissionHash:pilotAdmissionHash,decision,card}));
  if (plan.completion && typeof svc.recordParent !== 'function')
    R.fail('BACKEND_MISSING', 'operator: connect the shared parent outcome ledger');
  let nodeWork = false;
  if (plan.completion) await trackParent(svc.recordParent, () => nodeWork);
  const groups = {parent:plan.integrationNode.acceptance.filter(c=>c.mode !== 'invariant'),
    holdout:plan.integrationNode.holdout, guard:plan.integrationNode.acceptance.filter(c=>c.mode === 'invariant')};
  if (Object.values(groups).some(g=>!g.length)) R.fail('PARENT_CHECKS_REQUIRED', 'check-author: pin parent acceptance, holdout and invariant guard checks in integrationNode before dispatch');
  const ref = R.stateRef(plan), prior = R.stateRead(root, ref);
  let state = prior?.value, revision = prior?.revision;
  if (state && plan.completion) {
    nodeWork = Boolean(state.leaves.length || state.repairs.length || state.pending || state.pendingRepair ||
      state.activeNode && observedNodeWork(state.activeNode));
  }
  const save = () => { revision = R.stateSave(root, ref, state, revision); };
  const clean = expected => {
    R.assertProtected(root, hashes);
    if (R.head(root) !== expected || R.changed(root, expected).length) R.fail('CONCURRENT_CHANGE', 'operator: restore the recorded checkpoint in this isolated worktree, then resume plan run');
  };
  if (!state) {
    if (R.changed(root, plan.baseTree).some(p=>!inputFiles.includes(p))) R.fail(C.PARENT_PROGRESS_BASE_DRIFT, 'operator: start at plan.baseTree plus committed plan inputs only');
    state = {version:1, workHash:C.sealPlan(plan).workHash, initial:R.head(root), head:R.head(root), wave:0,
      waveBase:null, leaves:[], applied:[], repairs:[], pending:null, generated:null, checks:null, receipt:null,
      startedAt:Date.now(), measurementPlanHash:plan.completion ? C.hashPlan(plan) : null};
    save();
  }
  if (state.workHash !== C.sealPlan(plan).workHash) R.fail('CHECKPOINT_STALE', 'planner: reseal the changed subgraph and obtain approval before resuming');
  // An interrupted checkpoint writer may have committed before saving the ref.
  if (state.pending) {
    const pending = state.pending, current = R.head(root);
    if (current !== state.head) {
      if (R.git(root,['rev-parse',current+'^']) !== state.head || R.treeHash(root,current) !== pending.tree)
        R.fail('CHECKPOINT_TREE', 'operator: reconcile the unexpected head with the retained candidate; never redispatch accepted work');
      state.head=current; state.applied.push(pending.id); state.pending=null; save();
    }
  }
  if (state.pendingRepair && state.applied.includes(state.pendingRepair.card)) {
    if (!state.repairs.some(r=>r.attemptId===state.pendingRepair.attemptId)) state.repairs.push(state.pendingRepair);
    state.pendingRepair=null;state.generated=null;save();
  }
  clean(state.head);
  const retainedEvents=svc.events();
  const invalidRetained=[...state.leaves,...state.repairs].some(row=>{
    const {attempt,gate,action}=ledger.attemptState(retainedEvents,row.attemptId);
    const decision=retainedEvents.find(e=>e.schema==='decision/1'&&e.attemptId===row.attemptId);
    return action!=='accepted' || !decision || !pilotDecision(retainedEvents,decision) ||
      attempt.outputTree!==row.commit || gate.after!==row.commit || gate.oracleHash!==row.oracleHash ||
      decision.input.card.workHash!==row.workHash || decision.input.card.inputsHash!==row.inputsHash;
  });
  if (invalidRetained) {
    state.receipt=null;save();
    R.fail('LEDGER_RECONCILIATION_REQUIRED','coordinator: restore the durable shared ledger or reopen the rejected leaf with its retained candidate and a revised plan; never resend accepted work or reset its charge');
  }
  const ctx = target => ({root:target,plan:structuredClone(plan),pilotAdmissionHash});
  const integrationBefore=await svc.before(C.sealCard({...plan.integrationNode,base:state.initial}),{...ctx(root),base:state.initial});
  if (integrationBefore?.ok !== true) R.fail('PARENT_BASE_ACCEPTANCE_FAILED','check-author: repair parent, holdout and guard controls or their trusted executor before the first wave');
  const totals = () => {
    const all=svc.events(), ids=new Set(all.filter(e=>e.schema==='decision/1' && e.input?.card?.parent===plan.id).map(e=>e.attemptId));
    return ledger.charges(all.filter(e=>e.schema==='attempt/1' && ids.has(e.attemptId)));
  };
  // A dispatch that no file and no ledger took carries its paid result in the answer: that answer is built without the ledger.
  const deferred = (reason, actor, resumeAction, extra={}) => ({schema:'plan-run/1', action:'deferred',reason,actor,resumeAction,
    retryAt:Date.now()+60000,deadline:null,head:state.head,total:extra.unsettled ? null : totals(),...extra});
  // The graph has already closed these dependencies; execution binds their material bytes.
  const seal = (card, base) => C.sealCard({...structuredClone(card),base,deps:card.role === 'integration' ? card.deps : [],inputs:card.inputs.map(i=>({...i,
    hash:C.digest(R.git(root,['show',`${base}:${R.relative(i.ref)}`],undefined,true))}))});
  const charged = (role) => {
    const events=svc.events(), ids=new Set(events.filter(e=>e.schema==='decision/1' && e.input?.card?.parent===plan.id &&
      (role==='repair' ? e.input.card.role==='repair' : e.input.card.role!=='repair')).map(e=>e.attemptId));
    return ledger.charges(events.filter(e=>e.schema==='attempt/1' && ids.has(e.attemptId)));
  };
  function observedNodeWork(card) {
    const events = svc.events();
    const attempts = new Map(events.filter(e=>e.schema==='attempt/1').map(e=>[e.attemptId,e]));
    return events.some(e=>{
      const input = e.input?.card;
      if (e.schema !== 'decision/1' || e.shadow || input?.id !== card.id || input.parent !== card.parent ||
          input.base !== card.base || input.workHash !== card.workHash || input.inputsHash !== card.inputsHash) return false;
      const attempt = attempts.get(e.attemptId);
      // An unfinished reservation leaves the call count unknown.
      if (!attempt) return e.nextAction === 'try';
      return Boolean(attempt.outputTree) || (attempt.usage.calls ?? attempt.secondsWork) > 0;
    });
  }
  async function obtain(card, target) {
    const row=card.role==='repair' ? 'repair' : 'children', spent=charged(card.role);
    const recorded=svc.events(), retained=recorded.findLast(e=>e.schema==='decision/1' && pilotDecision(recorded,e,card) && e.input?.card?.workHash===card.workHash &&
      e.input.card.inputsHash===card.inputsHash && e.routeKey),
      prior=retained && ledger.attemptState(recorded,retained.attemptId),
      retainedAttempt=prior?.action==='accepted'?prior.attempt:null;
    if(prior?.budgetRefusal)
      return deferred(prior.budgetRefusal,'owner','ask the budget owner for a recorded resolution; retain the paid attempt and its charge');
    const resuming=retainedAttempt || prior?.result==='pending' && prior.attempt?.outputTree;
    if (!resuming && spent.tokens===null && !Number.isSafeInteger(plan.budget[row].calls))
      return deferred('calls-envelope-required','owner','declare a calls envelope for the separate '+row+' reserve, reapprove and resume; retain unknown token usage and existing charges');
    for (const unit of ['tokens','calls','minutes']) if (!resuming && plan.budget[row][unit] !== undefined &&
      !(unit==='tokens' && spent.tokens===null) && (spent[unit]||0)+(card.budget[unit]||0)>plan.budget[row][unit])
      return deferred('budget-exhausted','owner','redistribute the separate '+row+' envelope, reapprove the budget and resume');
    let result;
    if (retainedAttempt) {
      nodeWork = true;
      result={action:'accepted',attemptId:retainedAttempt.attemptId,outputTree:retainedAttempt.outputTree};
    }
    else {
      const before=await svc.before(card,{...ctx(target),base:card.base});
      if (before?.ok !== true && card.role==='repair') return deferred('repair-criterion-required','check-author',
        'pin a fix criterion for the retained failing check on the repair base, then reseal and resume this repair card',{details:before?.errors});
      if (before?.ok !== true) R.fail('BASE_ACCEPTANCE_FAILED', 'check-author: repair the pinned controls or provide their trusted isolated executor before dispatch; '+JSON.stringify(before?.errors || []));
      await svc.predict(card,ctx(target));
      const measureWork = plan.completion && !nodeWork;
      if (measureWork && (state.activeNode?.workHash !== card.workHash || state.activeNode?.inputsHash !== card.inputsHash)) {
        const {id,parent,base,workHash,inputsHash} = card;
        state.activeNode = {id,parent,base,workHash,inputsHash};
        save();
      }
      try { result=await svc.dispatch(card,ctx(target)); }
      finally {
        if (measureWork) {
          // If the ledger cannot confirm zero work, retain the plan in calibration.
          try { nodeWork = observedNodeWork(card) || result?.action === 'accepted'; }
          catch { nodeWork = true; }
        }
      }
    }
    if (result?.action !== 'accepted') {
      const {unsettled, ...dispatch} = result || {};
      return deferred(result?.reason||'dispatch-inconclusive',result?.actor||'coordinator',
        result?.resumeAction||'resume the retained drive attempt with an independent reading or a lawful available route',
        {dispatch:result && dispatch, ...(unsettled ? {unsettled} : {})});
    }
    const events=svc.events(), {attempt,gate,action}=ledger.attemptState(events,result.attemptId),
      decision=events.find(e=>e.schema==='decision/1' && e.attemptId===result.attemptId);
    if (!attempt || !decision || !pilotDecision(events,decision,card) || !gate || gate.verdict !== 'pass' || attempt.outputTree !== result.outputTree ||
        decision.input.card.workHash !== card.workHash || decision.input.card.inputsHash !== card.inputsHash ||
        attempt.inputHashes.workHash !== card.workHash || attempt.inputHashes.inputsHash !== card.inputsHash || gate.after !== result.outputTree)
      R.fail('RECEIPT_BINDING', 'operator: reconcile this attempt, card hashes and its exact immutable gate in the shared ledger');
    try { C.usageOf({exitReason:attempt.rawOutcome,tokens:{total:attempt.usage.tokens},calls:attempt.usage.calls,seconds:attempt.secondsWork},card.budget); }
    catch (error) {
      if (error.message==='calls-envelope-required') R.fail('CALLS_ENVELOPE_REQUIRED','owner: declare a calls envelope for this card, reapprove and resume the retained attempt without resending it; token usage remains unknown');
      if (error.message==='budget-exhausted') R.fail('BUDGET_EXHAUSTED','operator: reconcile the retained attempt usage and card envelope before any further dispatch');
      R.fail('USAGE_INVALID','operator: restore valid retained usage and its declared outcome before resuming; '+error.message);
    }
    // The gate and the usage hold; the settlement of that gate is the last row an acceptance needs.
    if (action!=='accepted') R.fail('LEDGER_RECONCILIATION_REQUIRED','operator: restore the settlement of this gate in the shared ledger, then resume the retained attempt without resending it');
    const acceptance=await svc.verify({root:target,card,result:result.outputTree});
    if (acceptance?.verdict !== 'PASS') R.fail('ACCEPTANCE_FAILED', 'check-author: reconcile the retained leaf gate on its exact candidate before resuming');
    if (gate.checkedHash!==acceptance.treeHash || gate.oracleHash!==decision.gatePolicyHash || gate.base!==card.base)
      R.fail('RECEIPT_BINDING','operator: reconcile the checked tree, oracle version and baseline in the retained gate');
    const reading=await svc.reading({execution:acceptance,checkedHash:acceptance.treeHash,authors:attempt.writerLineage,risk:card.risk});
    if (reading?.verdict !== 'pass') return deferred('independent-reading-required','coordinator','supply readings for the retained exact candidate; never dispatch it again');
    return {card:card.id,sealed:card,base:card.base,commit:result.outputTree,tree:R.treeHash(root,result.outputTree),
      workHash:card.workHash,inputsHash:card.inputsHash,attemptId:attempt.attemptId,oracleHash:decision.gatePolicyHash,
      acceptance,writerLineage:attempt.writerLineage};
  }
  const hook = async phase => { if (svc.checkpoint) await svc.checkpoint(phase,structuredClone(state)); };
  function apply(row) {
    if (state.applied.includes(row.card)) return;
    // Trial the actual candidate in isolation before touching the assembly branch.
    const trial=R.worker(root,state.head);
    const candidate=R.transplant(trial,row.commit,row.base,C.writablePaths(row.sealed),`task: ${plan.id}/${row.card}`);
    state.pending={id:row.card,tree:R.treeHash(root,candidate)}; save();
    state.head=R.transplant(root,row.commit,row.base,C.writablePaths(row.sealed),`task: ${plan.id}/${row.card}`);
    if (R.treeHash(root,state.head)!==state.pending.tree) R.fail('CHECKPOINT_TREE','operator: reconcile hooks or concurrent changes against the retained trial tree before resuming');
  }
  for (;state.wave<validation.levels.length;state.wave++) {
    if (!state.waveBase) {state.waveBase=state.head;save();}
    for (const id of validation.levels[state.wave]) {
      if (state.leaves.some(r=>r.card===id)) continue;
      const card=seal(plan.nodes.find(c=>c.id===id),state.waveBase), target=R.worker(root,state.waveBase);
      const row=await obtain(card,target);
      clean(state.head);
      if (row.action==='deferred') return row;
      state.leaves.push(row);save();
    }
    for (const id of validation.levels[state.wave]) if (!state.applied.includes(id)) {
      apply(state.leaves.find(r=>r.card===id));
      await hook('leaf-commit');
      state.applied.push(id);state.pending=null;save();clean(state.head);
      say(`DECOMPOSE-CHECKPOINT ${id} ${state.head}\n`);
    }
    state.waveBase=null;
  }
  save();
  const finalCard = checks => C.sealCard({...plan.integrationNode,base:state.initial,acceptance:checks,holdout:[]});
  for (;;) {
    const integration=seal(plan.integrationNode,state.head);
    await svc.predict(integration,ctx(root));
    const beforeGeneration=state.head;
    if (!state.generated) {
      const generationRoot=R.worker(root,beforeGeneration);
      await svc.rebuild({root:generationRoot,generated:[...plan.generated]});
      const first=R.changed(generationRoot,beforeGeneration);
      if (first.some(p=>!plan.generated.includes(p))) R.fail('ASSEMBLY_SCOPE','planner: declare every owning generated output before rerunning assembly; restore undeclared changes');
      const bytes=R.protectedHashes(generationRoot,plan.generated);
      await hook('generator-return');
      await svc.rebuild({root:generationRoot,generated:[...plan.generated]});
      if (R.changed(generationRoot,beforeGeneration).some(p=>!plan.generated.includes(p)) || JSON.stringify(bytes)!==JSON.stringify(R.protectedHashes(generationRoot,plan.generated)))
        R.fail('GENERATOR_NONDETERMINISTIC','generator-owner: fix repeatability and restore the recorded assembly head, then resume');
      R.assertProtected(root,hashes);
      if (R.head(generationRoot)!==beforeGeneration) R.fail('ASSEMBLY_COMMIT','generator-owner: leave generated changes uncommitted for the assembly checkpoint writer');
      if (first.length) {
        // Retain expected bytes before committing so a crash after the commit is recoverable.
        const candidate=svc.candidate(generationRoot,C.sealCard({...integration,writeScope:[...plan.generated]}));
        state.pending={id:'generated',tree:R.treeHash(root,candidate)};save();
        clean(state.head);
        state.head=R.transplant(root,candidate,beforeGeneration,plan.generated,`task: ${plan.id} derived assembly`);
        if (R.treeHash(root,state.head)!==state.pending.tree) R.fail('CHECKPOINT_TREE','operator: reconcile the generated checkpoint with its retained expected tree');
        await hook('generation');
        state.pending=null;
      }
      state.generated={head:state.head,hashes:bytes};save();
    }
    clean(state.head);
    state.receipt=null;save();
    const checks={};
    for (const [name,group] of Object.entries(groups)) checks[name]=await svc.verify({root,card:finalCard(group),result:state.head});
    clean(state.head);state.checks=checks;save();
    const red=Object.entries(checks).find(([,check])=>check?.verdict !== 'PASS');
    const passed=Object.values(checks).filter(check=>check?.verdict==='PASS');
    if (passed.some(check=>check.result!==state.head || check.treeHash!==passed[0].treeHash))
      R.fail('FINAL_TREE_BINDING','operator: rerun every passing final gate on the exact retained assembled head');
    if (!red) {
      const authors=[...new Set([...state.leaves,...state.repairs].flatMap(r=>r.writerLineage))];
      const reading=await svc.reading({execution:checks.parent,checkedHash:checks.parent.treeHash,authors,risk:plan.integrationNode.risk});
      if (reading?.verdict !== 'pass') return deferred('parent-reading-required','coordinator','supply exact-tree independent readings; R3 requires strong package reading and two external certifiers');
      let projectEvidence = {};
      if (admission) {
        if (!reading.reader) return deferred('pilot-parent-reading-required','coordinator','supply an independent parent reading bound to the exact tree');
        if (projectChecks.pilotManifest(root)?.hash!==pilot.hash) R.fail('PILOT_MANIFEST_CHANGED','operator: restore the frozen pilot contract');
        const runCheck = require('../protocol-handoff/snapshot.cjs').runCheck;
        const hostChecks = projectChecks.pilotChecks(root,plan.id,pilot,plan.baseTree).map(row=>runCheck(root,row));
        clean(state.head);
        if (hostChecks.some(row=>row.code!==0)) return deferred('pilot-host-checks-red','check-author','reconcile the frozen host checks on the assembled tree',{hostChecks});
        projectEvidence = {hostChecks,admissionHash:C.digest(admission)};
      }
      const currentEvents=svc.events();
      const planHash=C.hashPlan(plan);
      const prior=currentEvents.find(e=>e.schema==='parent/1'&&
        (admission ? e.parentId===plan.id : e.planHash===planHash));
      const receipt={schema:'parent/1',parentId:plan.id,planHash,requiredChildren:plan.nodes.map(c=>c.id),childReceipts:state.leaves,
        integrationReceipt:{version:'deterministic-assembly/1',base:plan.baseTree,head:state.head,checks,repairs:state.repairs,...projectEvidence},
        generatedHashes:state.generated.hashes,finalTree:R.treeHash(root,state.head),holdoutVerdict:'pass',guardVerdict:'pass',
        acceptedAt:prior?.acceptedAt??Date.now(),certifiedBy:reading.reader ? [reading.reader] : [],supersedes:null};
      if (plan.completion && (!admission || !prior)) {
        const sameResult = state.measuredParent?.planHash === receipt.planHash && state.measuredParent.finalTree === receipt.finalTree;
        if (!sameResult) {
          const events = currentEvents;
          const retained = new Set([...state.leaves,...state.repairs].map(row => row.workHash+':'+row.inputsHash));
          const decisions = events.filter(e => e.schema === 'decision/1' && pilotDecision(events,e) &&
            retained.has(e.input?.card?.workHash+':'+e.input?.card?.inputsHash));
          const attempts = new Set(events.filter(e => e.schema === 'attempt/1' &&
            (e.secondsWork > 0 || e.usage.calls > 0)).map(e => e.attemptId));
          const first = new Set();
          let fixRounds = 0;
          for (const d of decisions) {
            if (!attempts.has(d.attemptId)) continue;
            if (d.input.card.role === 'repair' || first.has(d.nodeId)) fixRounds++;
            first.add(d.nodeId);
          }
          const measurement = {baseTree:plan.baseTree,
            mode:plan.mode, completion:plan.completion,
            elapsedSeconds:state.measurementPlanHash === receipt.planHash && Date.now() >= state.startedAt ?
              (Date.now()-state.startedAt)/1000 : null,
            fixRounds};
          state.measuredParent = admission ? {...receipt,...measurement} :
            {schema:'parent/1', parentId:plan.id, planHash, finalTree:receipt.finalTree,...measurement,
            childReceipts:receipt.childReceipts.map(row => row.attemptId),
            integrationReceipt:C.digest(receipt.integrationReceipt), holdoutVerdict:'pass', guardVerdict:'pass'};
          save();
        }
      }
      if (prior && (prior.planHash!==planHash || prior.finalTree!==receipt.finalTree ||
          (admission || !plan.completion) && prior.integrationReceipt?.head!==state.head))
        R.fail('PARENT_RECEIPT_CONFLICT','operator: reconcile the first acceptance before registering another parent artifact');
      if (admission && (!bank.boundPilotAdmission(currentEvents,{parentId:plan.id,receipt,admissionHash:pilotAdmissionHash}) ||
          prior && !bank.parentAcceptance(currentEvents,plan.id)))
        R.fail('PARENT_RECEIPT_CONFLICT','operator: reconcile the retained pilot admission and parent receipt');
      const accepted = admission || !plan.completion ? prior || (plan.completion ? state.measuredParent : receipt) : receipt;
      if (plan.completion && !admission) await svc.recordParent(state.measuredParent);
      else if (!prior) await svc.recordParent?.(accepted);
      state.receipt=accepted;save();
      return {schema:'plan-run/1',action:'accepted',plan_hash:C.hashPlan(plan),approval:approved.receipt,base:state.initial,
        checkpoints:state.leaves,head:state.head,total:totals(),parent:checks.parent,receipt:state.receipt};
    }
    const [name,failure]=red;
    if (failure?.gateVerdict !== 'fail') return deferred(name+'-'+(failure?.gateVerdict||'inconclusive'),'check-author',
      'repair the pinned criterion or supply its trusted isolated check executor; resume this same assembled head');
    // Until a dependency-closed reproduction identifies a leaf, blame stays unattributed.
    state.fault={cause:'unattributed',phase:name,head:state.head,failure,contracts:plan.edges,
      candidates:state.leaves.map(r=>({card:r.card,commit:r.commit,base:r.base,outputs:r.sealed.outputs})),
      reproduction:groups[name].map(c=>c.argv)};save();
    const scope=[...new Set(plan.nodes.flatMap(C.writablePaths))];
    // Narrow only dispensable contributions, using immutable probes of the actual
    // candidate and the whole. This is diagnostic, never proof of a guilty leaf.
    state.fault.scopeProbes=[];
    if (scope.length>3) for (const file of [...scope]) {
      const leaf=state.leaves.find(r=>C.writablePaths(r.sealed).includes(file));
      if (!leaf || state.repairs.length || !R.git(root,['ls-tree',leaf.base,'--',file])) continue;
      const trial=R.worker(root,leaf.commit);
      R.git(trial,['restore','--source='+leaf.base,'--staged','--worktree','--',file]);
      if (!R.changed(trial,leaf.commit).length) { scope.splice(scope.indexOf(file),1); continue; }
      const candidate=R.checkpoint(trial,[file],'Probe dispensable leaf contribution');
      const leafCheck=await svc.verify({root:trial,card:leaf.sealed,result:candidate});
      if (leafCheck?.verdict!=='PASS') continue;
      const whole=R.worker(root,state.head);
      R.git(whole,['restore','--source='+leaf.base,'--staged','--worktree','--',file]);
      const probe=R.checkpoint(whole,[file],'Probe retained integration counterexample');
      const results={};
      for (const [phase,group] of Object.entries(groups)) results[phase]=await svc.verify({root:whole,card:finalCard(group),result:probe});
      const preserved=Object.entries(checks).every(([phase,check])=>check.verdict==='PASS' ? results[phase]?.verdict==='PASS' :
        results[phase]?.gateVerdict===check.gateVerdict && results[phase]?.reason===check.reason);
      state.fault.scopeProbes.push({file,candidate,probe,leafCheck,results,preserved});
      if (preserved) scope.splice(scope.indexOf(file),1);
    }
    state.fault.repairScope=[...scope];save();
    if (scope.length>3 || scope.some(p=>!plan.integrationNode.writeScope.includes(p)) || state.repairs.length>=Math.min(2,plan.budget.repair.attempts||2))
      return deferred('repair-scope-or-budget','planner','the retained repair scope still exceeds three files or the bounded repair reserve is spent: split a dependency-closed repair subplan and reapprove; retain accepted leaves and their charges',{fault:state.fault});
    const repair=C.sealCard({...plan.integrationNode,id:plan.id.slice(0,55)+'.repair.'+(state.repairs.length+1),role:'repair',kind:'integrate',
      base:state.head,writeScope:scope,inputs:[],outputs:[],deps:[],holdout:[],acceptance:groups[name],
      goal:'Repair the retained integration counterexample within the declared seam. '+JSON.stringify(state.fault.reproduction),budget:{...plan.budget.repair}});
    C.assertCard(repair,{root});state.repairCard=repair;save();
    const target=R.worker(root,state.head), row=await obtain(repair,target);
    if (row.action==='deferred') return {...row,repairCard:repair,fault:state.fault};
    state.pendingRepair=row;save();
    apply(row);state.applied.push(row.card);state.pending=null;state.repairs.push(row);state.pendingRepair=null;state.generated=null;save();
    clean(state.head);
  }
}
async function main(argv, io, seams) {
  const out = output(io);
  try {
    const o = options(argv), root = R.localRoot(o.root), plan = R.read(root, o.file), C = contract();
    const valid = C.validatePlan(plan, { root });
    if (!valid.ok) R.fail('PLAN_INVALID', valid.errors.map(C.refusal).join('; '));
    if (o.action === 'validate') { out.out(JSON.stringify({ schema: 'plan-validation/1', plan_hash: C.hashPlan(plan), levels: valid.levels }) + '\n'); return 0; }
    if (o.action === 'run') {
      const result = await run(plan, o, seams, out.out);
      if (o.output) R.writeNew(root, o.output, result);
      out.out(JSON.stringify(result) + '\n'); return result.action === 'accepted' ? 0 : 3;
    }
    const approved = ensureApproved(plan, o, root);
    if (o.action === 'qualify') {
      const result = await R.withLease(root,()=>require('./check-executors.cjs').qualifyPilot(root,plan,
        {seed:o.seed,author:o.author,checkAuthor:o['check-author']},R.ledgerFile(root,o)));
      out.out(JSON.stringify(result)+'\n');
      return 0;
    }
    const value = o.action === 'preview' ? approved.preview : approved.receipt;
    if (o.output) R.writeNew(root, o.output, value);
    out.out(JSON.stringify(value) + '\n'); return 0;
  } catch (e) {
    const code = /^[A-Z_]+$/.test(e.code || '') ? e.code : 'INPUT_OR_RUNTIME';
    const detail = e.fix ? String(e.fix).replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 3000) : 'check the plan file and backend configuration';
    out.err(`DECOMPOSE-REFUSED ${code}: fix=${detail}\n`); return code === 'USAGE' ? 2 : 1;
  }
}
module.exports = { main, run, options, contract };
