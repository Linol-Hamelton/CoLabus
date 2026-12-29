'use strict';
// Local single-writer boundary. No assignment discovery, model launch or network access.
// Trusted services are supplied by the controller; absent services always refuse.
const fs = require('node:fs');
const path = require('node:path');
const planner = require('./decompose-planner.cjs');
const decompose = require('./decompose.cjs');
const safe = require('./path-safe.cjs');
const fail = (code, where, detail) => ({ ok: false, refusals: [{ code, where, detail }], value: null });
const rawHash = bytes => decompose.sha256(bytes);
const rootDigest = root => {
  const canonical = fs.realpathSync(root).replace(/\\/g, '/').replace(/\/$/, '');
  return planner.hash(process.platform === 'win32' ? canonical.toLowerCase() : canonical);
};
// The resources the owner approved: the budget, the estimates and the reservations of the context of approve, and the
// hash of its planner packet (the sources, scope, requirements and envelope the intake gave). approve keeps them beside
// the record by their hash; children run finds the ones of its own context there, or the approval is stale.
const resourcesOf = (proposalHash, context) => ({ schema: 'decompose-resources/1', proposalHash,
  budget: context.packet.budget, estimates: context.estimates, reserved: context.reserved, packetHash: planner.hash(context.packet) });

function read(root, file) {
  const got = safe.readFileGuarded(root, file, { maxBytes: 1048576 });
  if (!got.ok) return fail('PATH_UNSAFE', 'record', 'bounded regular file read refused');
  const parsed = planner.readAnswer(got.bytes);
  return parsed.ok ? { ...parsed, bytes: got.bytes } : parsed;
}

// All cooperating writers hold this same sidecar until the atomic record replacement finishes.
// A crash leaves a lock for explicit investigation; neither PID age nor a retry steals it.
function compareAndSwap(root, file, expectedDigest, transform, hooks = {}) {
  const target = safe.realInside(root, file, { refuseHardlinks: true });
  if (!target.ok || !target.exists || target.type !== 'file') return fail('PATH_UNSAFE', 'record', 'unsafe record target');
  const lock = target.real + '.writer-lock';
  let fd = null, id;
  try {
    const pinned = safe.withDirectoryPinned(path.dirname(target.real), release => {
      const guarded = safe.realInside(root, lock, { refuseHardlinks: true });
      if (!guarded.ok || guarded.exists) return fail('DPF_WRITE_CONFLICT', 'record', 'another writer holds the record lock');
      try { fd = fs.openSync(lock, 'wx'); id = fs.fstatSync(fd, { bigint: true }); }
      catch { return fail('DPF_WRITE_CONFLICT', 'record', 'record lock cannot be exclusively acquired'); }
      release();
      const current = read(root, file);
      if (!current.ok) return current;
      if (rawHash(current.bytes) !== expectedDigest) return fail('DPF_WRITE_CONFLICT', 'record', 'expected record bytes changed');
      const next = transform(current.value, current.bytes);
      if (!next.ok) return next;
      const bytes = Buffer.from(planner.canonical(next.value) + '\n', 'utf8');
      if (bytes.length > 1048576) return fail('DPF_PLAN_SIZE', 'record', 'next record exceeds one MiB');
      const written = safe.writeAtomicGuarded(target.real, bytes, { root, onTempWritten() {
        if (hooks.beforeCommit) hooks.beforeCommit();
        const again = read(root, file);
        if (!again.ok || rawHash(again.bytes) !== expectedDigest) throw new Error('CAS_CONFLICT');
      } });
      if (!written.ok) return fail('DPF_WRITE_CONFLICT', 'record', 'guarded atomic replacement refused');
      return { ...next, recordDigest: rawHash(bytes) };
    });
    return pinned;
  } catch { return fail('DPF_WRITE_CONFLICT', 'record', 'writer interrupted or compare-and-swap failed'); }
  finally {
    if (fd !== null) {
      // Remove only the sidecar inode this call created, never a replacement or an abandoned lock.
      try {
        const st = fs.lstatSync(lock, { bigint: true });
        if (st.isFile() && st.dev === id.dev && st.ino === id.ino && st.nlink === 1n) fs.unlinkSync(lock);
      } finally { fs.closeSync(fd); }
    }
  }
}

function artifact(root, recordFile, bytes, expected) {
  if (rawHash(bytes) !== expected) return fail('DPF_MIGRATION', 'artifact', 'artifact bytes differ from pin');
  const target = safe.realInside(root, recordFile, { refuseHardlinks: true });
  if (!target.ok) return fail('PATH_UNSAFE', 'artifact', 'record path refused');
  const directory = target.real + '.artifacts';
  const made = safe.mkdirGuarded(root, directory);
  if (!made.ok) return fail('PATH_UNSAFE', 'artifact', 'artifact directory refused');
  const file = path.join(directory, expected + '.json');
  const g = safe.realInside(root, file, { refuseHardlinks: true });
  if (!g.ok) return fail('PATH_UNSAFE', 'artifact', 'artifact target refused');
  if (g.exists) {
    const old = safe.readFileGuarded(root, file, { maxBytes: 1048576 });
    return old.ok && old.bytes.equals(bytes) ? { ok: true } : fail('DPF_WRITE_CONFLICT', 'artifact', 'immutable artifact differs');
  }
  return safe.writeAtomicGuarded(file, bytes, { root });
}
function originOf(root, file, record) {
  let originBytes = null;
  if (record.control?.origin) {
    const got = safe.readFileGuarded(root, file + '.artifacts/' + record.control.origin.recordDigest + '.json', { maxBytes: 1048576 });
    originBytes = got.ok ? got.bytes : null;
  }
  const actions = {}, assignments = {}, observations = {};
  for (const e of record.ledger || []) if (['budget-raised', 'close', 'migrate', 'recovery-approved'].includes(e.type) && /^[a-f0-9]{64}$/.test(e.approvalHash)) {
    const got = read(root, file + '.artifacts/' + e.approvalHash + '.json');
    if (got.ok && planner.hash(got.value) === e.approvalHash) actions[e.approvalHash] = got.value;
  }
  for (const e of record.ledger || []) {
    const digest = e.type === 'dispatch-intent' ? e.assignmentId : e.type === 'dispatch-observed' ? e.receiptDigest : null;
    if (!/^[a-f0-9]{64}$/.test(digest || '')) continue;
    const got = read(root, file + '.artifacts/' + digest + '.json');
    if (got.ok && planner.hash(got.value) === digest) (e.type === 'dispatch-intent' ? assignments : observations)[digest] = got.value;
  }
  return { originBytes, actions, assignments, observations };
}

// The valued options of each command of the planner I/O; the CLI takes its own options (--quota-request, --choice,
// --save, --preview) out of the argv first. A test of the guide checks the usage of the CLI against these lists.
const ALLOWED = Object.freeze({ preview: ['root'], approve: ['root', 'expect', 'owner', 'act'],
  budget: ['root', 'approval', 'attempts', 'rounds', 'total-attempts', 'total-rounds'],
  migrate: ['root', 'expect', 'approval'], close: ['root', 'reason', 'disposition', 'approval'] });
const CONTROLLER_OPTIONS = Object.freeze(['root', 'assign', 'worktree-root', 'owner', 'quota-request']);
function parse(argv) {
  const args = [...argv], command = args.shift();
  if (!Object.hasOwn(ALLOWED, command || '')) throw new Error('USAGE');
  if (command === 'budget' && args.shift() !== 'raise') throw new Error('USAGE');
  const file = args.shift(), opts = {};
  if (!file || file.startsWith('--')) throw new Error('USAGE');
  const allowed = ALLOWED[command];
  while (args.length) {
    const k = args.shift();
    if (!k.startsWith('--') || !allowed.includes(k.slice(2)) || Object.hasOwn(opts, k.slice(2)) || !args.length || args[0].startsWith('--')) throw new Error('USAGE');
    opts[k.slice(2)] = args.shift();
  }
  for (const k of allowed) if (!Object.hasOwn(opts, k)) throw new Error('USAGE');
  if (opts.expect && !/^[0-9a-f]{64}$/.test(opts.expect)) throw new Error('USAGE');
  for (const k of ['attempts', 'rounds', 'total-attempts', 'total-rounds']) if (opts[k] && !/^[1-9][0-9]{0,2}$/.test(opts[k])) throw new Error('USAGE');
  return { command, file, opts };
}
function main(argv, io, services = null) {
  const refused = r => { for (const e of r.refusals) io.err(`DECOMPOSE-REFUSED ${e.code} ${e.where}: ${e.detail}\n`); return 1; };
  try {
    const { command, file, opts } = parse(argv), root = path.resolve(opts.root), first = read(root, file);
    if (!first.ok) return refused(first);
    // No input file may nominate services, assignment outcomes or an authorization verifier.
    if (!services || typeof services.facts !== 'function' || typeof services.authorize !== 'function')
      return refused(fail('DPF_ASSIGN_API', command, 'trusted controller services are not available'));
    const execute = (record, bytes) => {
      const facts = services.facts(root, file, record);
      if (record.schema === 'decomposition/2' && record.control?.approval?.envelope?.rootDigest !== rootDigest(root))
        return fail('DPF_APPROVAL_STALE', command, 'approval belongs to another target root');
      if (command === 'preview' || command === 'approve') {
        if (command === 'approve' && record.schema === 'decomposition/2') return fail('STATE', 'approve', 'plan was already approved');
        if (typeof services.prepare !== 'function') return fail('DPF_ASSIGN_API', command, 'trusted preview API is unavailable');
        const prepared = services.prepare(root, record);
        // A trusted service that cannot prepare names its refusal; it never becomes an empty context.
        if (!prepared || prepared.ok === false) return prepared && Array.isArray(prepared.refusals) ? prepared : fail('DPF_ASSIGN_API', command, 'trusted preview API gave no context');
        const preview = planner.buildPreview(bytes, prepared.context, prepared.selection);
        if (!preview.ok) return preview;
        // Who named each executor (the operator from the advice list, or the engine) stays beside the preview, outside its hash.
        const choices = Array.isArray(prepared.choices) ? { choices: prepared.choices } : {};
        if (command === 'preview') return { ok: true, value: { preview: preview.value, children: record.children.map(c => ({
          child: c.id, goal: c.goal, readSet: c.readSet, writeSet: c.writeSet, forbidden: c.forbidden,
          dependsOn: c.dependsOn, acceptance: c.acceptance, estimate: prepared.context.estimates.find(e => e.child === c.id),
          assignments: preview.value.rows.filter(r => r.child === c.id),
        })), ...choices } };
        if (preview.value.envelope.rootDigest !== rootDigest(root)) return fail('DPF_APPROVAL_STALE', 'approve.root', 'preview belongs to another root');
        const dir = preview.value.envelope.worktreeRoot, g = safe.realInside(path.parse(dir).root, dir, { allowRoot: true });
        if (!g.ok || !g.exists || g.type !== 'dir' || g.real.replace(/\\/g, '/') !== dir) return fail('PATH_UNSAFE', 'approve.worktreeRoot', 'worktree directory must be canonical and safe');
        const authority = { action: 'approve', expectedRecordHash: planner.hash(record), previewHash: preview.value.hash,
          owner: opts.owner, ownerAct: opts.act, at: new Date().toISOString() };
        if (services.authorize(root, authority) !== true) return fail('DPF_APPROVAL_MISSING', 'approve', 'owner act does not authorize this approval');
        const approved = planner.approvePlan(record, preview.value, opts.expect, authority);
        // The approved proposal stays beside the record by its hash: children run rebuilds its context from it.
        if (approved.ok && !artifact(root, file, Buffer.from(planner.canonical(record)), planner.hash(record)).ok)
          return fail('DPF_WRITE_CONFLICT', 'proposal', 'the approved proposal could not be preserved');
        const resources = resourcesOf(planner.hash(record), prepared.context);
        if (approved.ok && !artifact(root, file, Buffer.from(planner.canonical(resources)), planner.hash(resources)).ok)
          return fail('DPF_WRITE_CONFLICT', 'resources', 'the approved resources could not be preserved');
        if (approved.ok && prepared.descriptors) {
          const { hash: digest, ...body } = preview.value;
          if (!artifact(root, file, Buffer.from(planner.canonical(body)), digest).ok)
            return fail('DPF_WRITE_CONFLICT', 'preview', 'the approved preview could not be preserved');
          for (const [digest, descriptor] of Object.entries(prepared.descriptors))
            if (!artifact(root, file, Buffer.from(planner.canonical(descriptor)), digest).ok)
              return fail('DPF_WRITE_CONFLICT', 'child-facts', 'the approved child facts could not be preserved');
        }
        if (approved.ok && choices.choices) {
          const named = { schema: 'decompose-choices/1', parentId: record.parent.id, previewHash: preview.value.hash, choices: choices.choices };
          const saved = artifact(root, file, Buffer.from(planner.canonical(named)), planner.hash(named));
          if (!saved.ok) return fail('DPF_WRITE_CONFLICT', 'choices', 'the record of the executor choices could not be preserved');
        }
        return approved;
      }
      const parsed = read(root, opts.approval); if (!parsed.ok) return parsed;
      const action = parsed.value, kind = command === 'budget' ? 'budget-raise' : command;
      if (services.authorize(root, action) !== true) return fail(kind === 'budget-raise' ? 'DPF_BUDGET_AUTH' : 'DPF_APPROVAL_MISSING', kind, 'owner action was not verified');
      let out;
      if (command === 'budget') {
        const b = action.payload?.budget;
        if (!b || Number(opts.attempts) !== b.writerAttempts || Number(opts.rounds) !== b.writerRounds ||
          Number(opts['total-attempts']) !== b.totalWriterAttempts || Number(opts['total-rounds']) !== b.totalWriterRounds) return fail('DPF_BUDGET_AUTH', 'budget', 'arguments differ from the owner action');
        out = planner.raiseBudget(record, action, facts, originOf(root, file, record));
      } else if (command === 'close') {
        if (opts.reason !== action.payload?.reason || opts.disposition !== action.payload?.disposition) return fail('DPF_APPROVAL_STALE', 'close', 'arguments differ from owner action');
        out = planner.closePlan(record, action, facts, originOf(root, file, record));
      } else {
        if (typeof services.migration !== 'function') return fail('DPF_MIGRATION', 'migrate', 'trusted migration proofs are unavailable');
        const proof = services.migration(root, record, action);
        if (proof.approval?.envelope?.rootDigest !== rootDigest(root)) return fail('DPF_MIGRATION', 'migrate.root', 'migration approval belongs to another target root');
        out = planner.migratePlan(bytes, opts.expect, action, proof.approval, facts, proof.proofs);
        if (out.ok) { const saved = artifact(root, file, bytes, rawHash(bytes)); if (!saved.ok) return fail('DPF_MIGRATION', 'origin', 'immutable origin could not be preserved'); }
      }
      if (out.ok) {
        const saved = artifact(root, file, Buffer.from(planner.canonical(action)), planner.hash(action));
        if (!saved.ok) return fail('DPF_WRITE_CONFLICT', 'action', 'immutable owner action could not be preserved');
      }
      return out;
    };
    const out = command === 'preview' ? execute(first.value, first.bytes)
      : compareAndSwap(root, file, rawHash(first.bytes), execute, services.hooks);
    if (!out.ok) return refused(out);
    io.out(command === 'preview' ? planner.canonical(out.value) + '\n' : `DECOMPOSE-OK ${command} parent=${out.value.parent.id} revision=${out.value.revision}\n`);
    return 0;
  } catch (e) {
    if (e.message === 'USAGE') { io.err('DECOMPOSE-USAGE preview|approve|budget raise|migrate|close with explicit --root and required pins\n'); return 2; }
    return refused(fail('DPF_ASSIGN_API', 'controller', 'trusted local service failed'));
  }
}
function runController(root, file, opts, services) {
  const refusal = (code, where, detail) => fail(code, where, detail);
  const required = ['facts', 'context', 'authorize', 'observe', 'verifyObservation', 'worktree', 'seatCap', 'recheck'];
  if (!services || required.some(k => typeof services[k] !== 'function') || typeof services.engine?.execute !== 'function')
    return refusal('DPF_ASSIGN_API', 'controller', 'trusted controller and shared execution API are unavailable');
  if (Object.keys(opts).some(k => ['route', 'client', 'model', 'effort'].includes(k)))
    return refusal('DPF_ASSIGN_OVERRIDE', 'controller', 'automatic assignment forbids executor overrides');
  try {
    const load = () => {
      const got = read(root, file); if (!got.ok) return got;
      const record = got.value, facts = services.facts(root, file, record), artifacts = originOf(root, file, record);
      const valid = planner.validateRuntime(record, facts, artifacts); if (!valid.ok) return valid;
      const approval = record.control.approval;
      if (approval.envelope.rootDigest !== rootDigest(root) || opts.owner !== approval.owner ||
        opts.worktreeRoot !== approval.envelope.worktreeRoot)
        return refusal('DPF_APPROVAL_STALE', 'controller', 'root, owner or isolated directory differs from approval');
      if (record.parent.state !== 'planned') return refusal('STATE', 'controller', 'only an open plan can run');
      return { ...got, facts, artifacts };
    };
    const append = (current, transform) => compareAndSwap(root, file, rawHash(current.bytes), transform, services.hooks);
    const observe = (record, intent) => {
      const observation = services.observe(root, intent);
      if (planner.shape(observation, planner.observationSchema).length || services.verifyObservation(observation, intent) !== true ||
        observation.launchId !== intent.launchId || observation.child !== intent.child || observation.assignmentId !== intent.assignmentId ||
        observation.workHash !== record.control.workHash || observation.rootDigest !== record.control.approval.envelope.rootDigest ||
        (observation.status === 'terminal' ? !Number.isInteger(observation.childExitCode) : observation.childExitCode !== null))
        return refusal('DPF_ASSIGN_REFUSED', intent.child, 'supervisor observation is unknown or unbound');
      const digest = planner.hash(observation);
      const saved = artifact(root, file, Buffer.from(planner.canonical(observation)), digest); if (!saved.ok) return saved;
      const next = JSON.parse(JSON.stringify(record));
      if (next.ledger.findLast(e => e.type === 'dispatch-observed' && e.launchId === intent.launchId)?.receiptDigest !== digest)
        next.ledger.push({ type: 'dispatch-observed', revision: record.revision, contract: record.control.workHash,
          child: intent.child, launchId: intent.launchId, status: observation.status, receiptDigest: digest });
      const valid = planner.validateRuntime(next, services.facts(root, file, next), originOf(root, file, next));
      return valid.ok ? { ok: true, value: next } : valid;
    };
    let current = load(); if (!current.ok) return current;
    // Reconcile all saved identities before considering any new work. Never call execute here. An intent recorded as not
    // started (assign mode, dae8) has no launch to observe: it is never observed and never executed.
    for (const intent of current.value.ledger.filter(e => e.type === 'dispatch-intent')) {
      if (current.value.children.find(c => c.id === intent.child)?.state !== 'running') continue;
      if (planner.notStarted(current.value, intent)) continue;
      const previous = current.value.ledger.findLast(e => e.type === 'dispatch-observed' && e.launchId === intent.launchId);
      if (previous && ['terminal', 'lost'].includes(previous.status)) continue;
      const out = append(current, record => observe(record, intent)); if (!out.ok) return out;
      current = load(); if (!current.ok) return current;
    }
    const stopped = planner.controllerState(current.value).find(c => c.state === 'not-started');
    if (stopped) return refusal('DPF_ASSIGN_REFUSED', stopped.child, 'a check refused the start after the dispatch intent; the child never started, its intent is never executed and automatic starts stay stopped (the owner closes the plan)');
    if (planner.controllerState(current.value).some(c => ['starting', 'unknown', 'lost'].includes(c.state)))
      return refusal('DPF_ASSIGN_REFUSED', 'controller', 'unresolved launch requires supervisor reconciliation');
    // assign mode: the engine names every executor (--assign auto). advise mode: the operator names the author of each
    // child it starts from the printed list (--assign advise with --choice CHILD:ROLE=RANK); each start is pinned in the
    // ledger by its dispatch intent and assignment artifact, whose reasons say operator-choice and the rank.
    const advise = opts.assign === 'advise';
    // assign mode: a ready child whose author the engine did not name (services.fallback says why) falls back to advise;
    // it is never started here, and the next ready child is tried.
    const advised = new Map();
    for (let step = 0; step < planner.LIMITS.maxChildren; step++) {
      const mode = typeof services.mode === 'function' ? services.mode() : 'advise';
      if (advise && mode === 'assign') return refusal('DPF_ASSIGN_OVERRIDE', 'controller', 'assign mode takes the engine rank; an advise run is an override');
      if (advise ? mode !== 'advise' : opts.assign !== 'auto' || mode !== 'assign')
        // Automatic start is one of two ways: the refusal names the other one, which starts only what the operator names.
        return refusal('DPF_ASSIGN_DISABLED', 'controller', `automatic execution is disabled (${advise ? 'advise needs the host mode advise' : 'auto needs --assign auto and the host mode assign'}); in advise mode preview RECORD --quota-request Q --save --root ROOT prints the list of every role and starts nothing, then children run RECORD --assign advise --worktree-root DIR --owner OWNER --quota-request QUOTA-FILE --choice CHILD:author=RANK --root ROOT starts the pieces the operator named (${require('./decompose-mode.cjs').GUIDE} sections 7 and 9); ${require('./decompose-mode.cjs').HINT}`);
      if (current.value.ledger.some(e => e.type === 'controller-advice'))
        return refusal('DPF_ASSIGN_REFUSED', 'controller', 'a prior refusal stopped automatic starts');
      const cap = services.seatCap(), budget = planner.budgetOf(current.value);
      if (!Number.isInteger(cap) || cap < 1) return refusal('RUNNING_LIMIT', 'controller', 'seat capacity is unknown or exhausted');
      if (current.value.children.filter(c => c.state === 'running').length >= Math.min(cap, budget.concurrency, planner.LIMITS.maxRunning)) break;
      const readyOnes = planner.controllerState(current.value).filter(c => c.state === 'ready');
      const given = advise && typeof services.given === 'function' ? services.given() : [];
      const child = advise ? readyOnes.find(c => given.includes(c.child + ':author')) : readyOnes.find(c => !advised.has(c.child));
      if (!child && advise && step === 0 && readyOnes.length) {
        // Show the lists of the ready children once; nothing starts without the operator word.
        const shown = services.context(root, current.value);
        if (shown?.record) planner.prepareChildren(Buffer.from(planner.canonical(shown.record)), shown, services);
        return refusal('DPF_ASSIGN_REFUSED', 'choices', `advise mode: the operator names the author of a ready child with --choice CHILD:author=RANK (ready: ${readyOnes.map(c => c.child).join(',')})`);
      }
      if (!child) break;
      let prepared, begun, worktree, launchIdentity, fallback = null;
      const intentWrite = append(current, record => {
        const context = services.context(root, record);
        if (!context || context.ok === false) return context?.refusals ? context : refusal('DPF_FACTS', child.child, 'trusted context is unavailable');
        if (services.authorize(root, record.control.approval) !== true)
          return refusal('DPF_APPROVAL_MISSING', child.child, 'owner authorization is unavailable');
        if (planner.workHash(context.record) !== record.control.workHash || planner.hash(context.record) !== record.control.proposalHash ||
          context.packet.policyDigest !== record.control.approval.policyDigest ||
          planner.hash(context.packet.budget) !== planner.hash(record.control.approval.budget))
          return refusal('DPF_APPROVAL_STALE', child.child, 'trusted context, approved budget or owner authorization changed');
        const ready = planner.prepareChildren(Buffer.from(planner.canonical(context.record)), context, services);
        if (!ready.ok) return ready; prepared = ready.value;
        const row = prepared.selection.rows.find(r => r.child === child.child && r.role === 'author');
        if (advise && services.named?.(child.child, 'author') !== 'operator')
          return refusal('DPF_ASSIGN_REFUSED', child.child, 'advise mode: the author of the child is named by the operator');
        if (!advise && services.named?.(child.child, 'author') !== 'engine') {
          const why = typeof services.fallback === 'function' ? services.fallback(child.child, 'author') : null;
          fallback = typeof why === 'string' && /^[A-Za-z0-9_.:-]{1,100}$/.test(why) ? why : 'not-engine-named';
          return refusal('DPF_ASSIGN_REFUSED', child.child, `assign mode: the author is not assigned automatically (${fallback}); the child falls back to advise`);
        }
        // The route and the quota are asked again right before the intent: a route the layer no longer advises or a quota
        // that no longer allows it starts nothing and writes nothing.
        const again = services.recheck(row, prepared.inputs[child.child + ':author']);
        if (!again || again.ok !== true) return refusal('DPF_ASSIGN_REFUSED', child.child, `route or quota re-check before the spawn refused: ${typeof again?.reason === 'string' && /^[a-z0-9-]{1,80}$/.test(again.reason) ? again.reason : 'unknown'}`);
        const seat = decompose.seatOf(record.parent.id, child.child), directory = record.control.approval.envelope.worktreeRoot;
        worktree = services.worktree(root, directory, seat);
        const g = typeof worktree === 'string' && safe.realInside(directory, worktree);
        if (!g?.ok || !g.exists || g.type !== 'dir' || path.basename(g.real) !== seat || path.resolve(g.real) === path.resolve(root))
          return refusal('NO_WORKTREE', child.child, 'a safe isolated child worktree is required');
        const identity = { seat, route: [row.assignment.client, row.assignment.model, row.assignment.effort].join(':'),
          launchId: require('node:crypto').randomUUID(), ordinal: Math.max(0, ...record.ledger.map(e => e.ordinal || 0)) + 1,
          preflightInputDigest: planner.hash(prepared.inputs[child.child + ':author']), supervisorId: require('node:crypto').randomUUID(), root: fs.realpathSync(root).replace(/\\/g, '/') };
        launchIdentity = identity;
        begun = planner.beginDispatch(record, child.child, prepared, identity, services.facts(root, file, record), originOf(root, file, record));
        if (!begun.ok) return begun;
        const saved = artifact(root, file, Buffer.from(planner.canonical(begun.assignment)), begun.intent.assignmentId);
        return saved.ok ? begun : saved;
      });
      if (!intentWrite.ok) {
        if (!fallback) return intentWrite;
        advised.set(child.child, fallback);
        continue;
      }
      if (services.hooks?.afterIntent) services.hooks.afterIntent();
      current = load(); if (!current.ok) return current;
      // The durable intent already exists; a crash anywhere below is reconciled, never executed twice.
      let late = null;
      const dispatched = append(current, record => {
        const input = prepared.inputs[child.child + ':author'], row = begun.assignment.row;
        // assign mode (dae8, reading dae7p F1): a check that refuses here is known to come before execute, so the record says
        // the child did not start (controller-advice NOT_STARTED) instead of leaving a launch that only looks running. The
        // advise mode keeps its earlier answer: a refusal that writes nothing.
        const stop = detail => {
          if (advise) return refusal('DPF_ASSIGN_REFUSED', child.child, detail);
          const next = JSON.parse(JSON.stringify(record));
          next.ledger.push({ type: 'controller-advice', revision: record.revision, contract: record.control.workHash, child: child.child, cause: 'NOT_STARTED' });
          // dae14: a launch that already has another record (the observation of a concurrent run) is live or unknown. Nothing
          // is written over it: the refusal leaves the record as it is and the supervisor reconciliation decides.
          if (!planner.notStarted(next, next.ledger.find(e => e.type === 'dispatch-intent' && e.launchId === begun.intent.launchId) || {}))
            return refusal('DPF_ASSIGN_REFUSED', child.child, `${detail}; the launch already has another record and stays unresolved`);
          late = detail;
          return { ok: true, value: next };
        };
        const proof = services.proof(row.assignment, input);
        const authorized = services.authorize(root, record.control.approval) === true;
        if (services.mode?.() !== (advise ? 'advise' : 'assign') || services.head() !== begun.assignment.descriptor.head || !authorized ||
          !proof || proof.digest !== row.assignment.proofDigest || proof.expiresAt <= services.now() || proof.quotaAvailable !== true ||
          !record.control.approval.envelope.billing.includes(proof.billing))
          return stop('assignment changed before execution; intent is retained');
        // assign mode: the route, the quota and the eligibility are judged again right before the spawn (dae6, reading dae6x
        // F1): a change after the intent starts nothing; the intent is retained and is never executed. The advise mode does not
        // repeat the check here (dae8, reading dae7p F2): its answer stays the one before this package.
        const fresh = advise ? { ok: true } : services.recheck(row, input);
        if (!fresh || fresh.ok !== true) return stop(`route or quota re-check before execution refused: ${typeof fresh?.reason === 'string' && /^[a-z0-9-]{1,80}$/.test(fresh.reason) ? fresh.reason : 'unknown'}; intent is retained`);
        try {
          // A returned ok/marker is deliberately ignored. Only authenticated supervisor observations set a status.
          services.engine.execute({ ...input, launchId: begun.intent.launchId, ordinal: begun.intent.ordinal,
            assignmentId: begun.intent.assignmentId, assignment: row.assignment, worktree, identity: launchIdentity,
            approvalHash: record.control.approvalHash });
          if (services.hooks?.afterExecute) services.hooks.afterExecute();
        } catch {
          const next = JSON.parse(JSON.stringify(record));
          next.ledger.push({ type: 'controller-advice', revision: record.revision, contract: record.control.workHash,
            child: child.child, cause: 'EXECUTION_UNKNOWN' });
          return { ok: true, value: next };
        }
        return observe(record, begun.intent);
      });
      if (!dispatched.ok) return dispatched;
      if (late) return refusal('DPF_ASSIGN_REFUSED', child.child, `${late}; the child is recorded as not started`);
      current = load(); if (!current.ok) return current;
      if (current.value.ledger.some(e => e.type === 'controller-advice') || planner.controllerState(current.value).some(c => ['unknown', 'lost', 'starting'].includes(c.state)))
        return refusal('DPF_ASSIGN_REFUSED', child.child, 'execution is unknown; no new automatic starts');
    }
    return { ok: true, value: { parent: current.value.parent.id, children: planner.controllerState(current.value),
      ...(advised.size ? { advise: [...advised].map(([child, reason]) => ({ child, reason })) } : {}) } };
  } catch { return refusal('DPF_ASSIGN_API', 'controller', 'trusted controller stopped; saved intents require reconciliation'); }
}
function controllerMain(argv, io, services) {
  try {
    if (argv[0] !== 'run' || !argv[1] || argv[1].startsWith('--')) throw Error('USAGE');
    const opts = {}, allowed = CONTROLLER_OPTIONS;
    for (let i = 2; i < argv.length; i += 2) {
      const key = argv[i].slice(2);
      if (!argv[i].startsWith('--') || Object.hasOwn(opts, key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw Error('USAGE');
      if (['route', 'client', 'model', 'effort'].includes(key)) { io.err('DECOMPOSE-REFUSED DPF_ASSIGN_OVERRIDE controller: automatic assignment forbids overrides\n'); return 1; }
      if (!allowed.includes(key)) throw Error('USAGE'); opts[key] = argv[i + 1];
    }
    if (allowed.some(k => !Object.hasOwn(opts, k)) || !['auto', 'advise'].includes(opts.assign)) throw Error('USAGE');
    if (services && services.quotaRequest !== opts['quota-request']) { io.err('DECOMPOSE-REFUSED DPF_FACTS quota: trusted quota request differs\n'); return 1; }
    const out = runController(path.resolve(opts.root), argv[1], { assign: opts.assign, owner: opts.owner, worktreeRoot: opts['worktree-root'] }, services);
    if (!out.ok) { for (const e of out.refusals) io.err(`DECOMPOSE-REFUSED ${e.code} ${e.where}: ${e.detail}\n`); return 1; }
    io.out(planner.canonical(out.value) + '\n'); return 0;
  } catch { io.err('DECOMPOSE-USAGE children run RECORD --assign auto|advise --worktree-root DIR --owner OWNER --quota-request QUOTA-FILE [--choice CHILD:ROLE=RANK ...] --root ROOT (QUOTA-FILE: the absolute path of an assign-quota file)\n'); return 2; }
}
module.exports = { read, rawHash, rootDigest, resourcesOf, compareAndSwap, artifact, originOf, parse, main, runController, controllerMain, ALLOWED, CONTROLLER_OPTIONS };
