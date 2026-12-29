'use strict';
// Read-only admission shared by dispatch previews and execution. Publication,
// resource claims, live client probes and waits belong to execution.
const fs = require('node:fs');
const path = require('node:path');
const phases = require('../lib/launch-phases.cjs');
const exact = require('../lib/exact-head.cjs');
const snapshot = require('../lib/registry-snapshot.cjs');
const safe = require('../lib/path-safe.cjs');
const { gitIn } = require('./procfs.cjs');
const { resolveSlot, computePins, verifyPins } = require('./resolver.cjs');
const { buildClientCommand } = require('./clients.cjs');
const packet = require('./packet.cjs');

const later = ['client-version-and-model-probe', 'slot-lock-and-lease', 'packet-publication', 'scratch-and-config', 'proxy-wait', 'client-spawn'];
const refuse = (code, detail, exit = 2) => ({ refuse: { code, exit, line: `ERROR reason=${code} ${detail}` } });
function guarded(root, file, kind) {
  const result = safe.realInside(root, path.resolve(root, file), { refuseHardlinks: true });
  if (!result.ok || result.exists && result.type !== kind) throw Error('dispatch path is unsafe');
  return result;
}
// The state directory and the runs and signals ledgers keep their documented addressing (docs/specs/run-record.schema.md):
// a flag, an environment value or a dispatch field may name a place outside the root, where execution writes them.
// Such a path is walked from its filesystem root, so a link or junction anywhere on its existing part, a hardlinked
// file or a wrong kind still refuses.
function ledger(root, file, kind) {
  const target = path.resolve(root, file);
  if (safe.realInside(root, target).reason !== 'outside-root') return guarded(root, target, kind);
  return guarded(path.parse(target).root, target, kind);
}

// Freeze the admitted owner input, including an explicit injected document.
// A policy edited during a wait must not silently authorize the old plan.
function ownerPolicy(root, opts) {
  if (Object.hasOwn(opts, 'ownerRules')) return JSON.stringify(opts.ownerRules);
  const read = safe.readFileGuarded(path.resolve(opts.ownerRepoRoot || root), 'tools/assign/owner-rules.json');
  if (!read.ok) return `unavailable:${read.reason}`;
  return read.bytes.toString('hex');
}
function packetInputs(slot, root) {
  const files = [slot.packet?.frame, slot.packet?.context].filter(Boolean).map(file => {
    const read = safe.readFileGuarded(root, file);
    if (!read.ok) throw Object.assign(Error('packet input is unavailable'), { code: 'DISPATCH_PACKET_CHANGED' });
    return [file, read.bytes.toString('hex')];
  });
  return JSON.stringify({ files, gate: packet.launchGate(slot, root, process.env), decision: packet.slotDecision(process.env, slot) });
}

function inspect(dispatchFile, dispatch, registry, slots, root, opts = {}) {
  const ctx = { root, registry, slots: new Map(), head: null, options: opts };
  const checks = [
    { id: 'head', check() {
      const read = exact.readHead(args => gitIn(root, args));
      if (!read.ok) return refuse(read.code, 'the target worktree needs one full HEAD');
      ctx.head = read.head;
    } },
    { id: 'registry-current', check() { snapshot.assertCurrent(registry); } },
    { id: 'owner-policy', check() { ctx.ownerPolicy = ownerPolicy(root, opts); } },
    { id: 'outputs', check() {
      const stateDir = dispatch.stateDir || '.ai/runtime/dispatch';
      ledger(root, stateDir, 'dir');
      ctx.stateFile = path.resolve(root, stateDir, 'state.json');
      ledger(root, ctx.stateFile, 'file');
      for (const file of [opts.runsFile || process.env.PROTOCOL_RUNS_FILE || dispatch.runsFile || 'docs/ops/RUNS.jsonl',
        opts.signalsFile || process.env.PROTOCOL_SIGNALS_FILE || '.ai/SIGNALS.md']) ledger(root, file, 'file');
      ctx.state = fs.existsSync(ctx.stateFile) ? JSON.parse(fs.readFileSync(ctx.stateFile, 'utf8')) : { slots: {} };
      if (!ctx.state || !ctx.state.slots || typeof ctx.state.slots !== 'object' || Array.isArray(ctx.state.slots)) throw Error('dispatch state is invalid');
    } },
  ];
  for (const slot of slots) {
    const key = id => `${slot.id}:${id}`;
    const plan = { slot, packet: null, resolution: null, pins: null };
    ctx.slots.set(slot.id, plan);
    checks.push(
      { id: key('inputs'), check() {
        for (const file of [slot.launch, ...(slot.copyIn || [])]) {
          if (!safe.readFileGuarded(root, file).ok) return refuse('DISPATCH_INPUT_UNREADABLE', `slot=${slot.id}`);
        }
        for (const file of [slot.out, ...(slot.outputs || [])].filter(Boolean)) guarded(root, file, 'file');
      } },
      { id: key('route'), needs: ['owner-policy'], check() {
        // A resolver recommendation is still advice, never permission to run it.
        if (!slot.route) return { dynamic: [`slot=${slot.id} route-unassigned; resolution remains advice`] };
        // The owner policy is read from the policy root the caller names (opts.ownerRepoRoot), never from the IO root
        // of the dispatch; every reason of a refused route is named, as the execution path names them.
        plan.resolution = resolveSlot(slot, null, registry, { ...opts, repoRoot: root, requireOwnerRules: true, skipProbe: true });
        if (!plan.resolution.primary) {
          const reasons = [...new Set((plan.resolution.excluded || []).flatMap(e => e.reasons || e.excluded || [e.reason]))];
          return refuse('DISPATCH_ROUTE_REFUSED', `slot=${slot.id} reason=${plan.resolution.reason}${reasons.length ? ` reasons=${reasons.join(',')}` : ''}`, 1);
        }
        plan.routes = [plan.resolution.primary, ...(plan.resolution.substitutes || [])];
        for (const route of plan.routes) {
          require('../lib/client-registry.cjs').requireClient(registry, route.client, root);
          buildClientCommand(registry.clients[route.client], route, { model: route.model || '', effort: route.effort || '', workdir: root, message: '' });
        }
      } },
      { id: key('pins'), needs: ['head', 'outputs', key('inputs')], check() {
        const old = ctx.state.slots[slot.id]?.pins;
        if (old && !opts.revise) {
          const checked = verifyPins(old, slot, dispatchFile, root);
          if (!checked.ok) return refuse('DISPATCH_PIN_CHANGED', `slot=${slot.id} ${checked.reason}`, 1);
        }
        plan.pins = computePins(slot, dispatchFile, root);
        if (plan.pins.head !== ctx.head) return refuse('EXPECT_SHA_MISMATCH', `head=${plan.pins.head} expected=${ctx.head}`);
      } },
      { id: key('packet'), needs: [key('route'), key('inputs')], check() {
        plan.packetInputs = packetInputs(slot, root);
        plan.gate = packet.launchGate(slot, root, process.env);
        const finding = plan.gate.state === 'on' && plan.gate.kind === 'required' && plan.gate.findings[0];
        if (finding) return refuse(finding.code, `slot=${slot.id} ${finding.reason}`, 1);
        plan.decision = packet.slotDecision(process.env, slot);
        if (plan.decision.refused) return refuse('DISPATCH_PACKET_REFUSED', `slot=${slot.id} ${plan.decision.refused}`, 1);
        if (plan.decision.active) {
          plan.packet = packet.prepare(slot, root, (plan.routes || []).map(r => r.client), plan.gate.state === 'on' ? { gate: plan.gate } : {});
          if (!plan.packet?.ok) return refuse('DISPATCH_PACKET_REFUSED', `slot=${slot.id} ${plan.packet?.reason || 'packet preparation failed'}`, 1);
        }
        if (packetInputs(slot, root) !== plan.packetInputs) return refuse('DISPATCH_PACKET_CHANGED', `slot=${slot.id}`, 1);
        return { notes: plan.gate.kind === 'advisory' ? plan.gate.findings.map(f => `PACKET_GATE_WARN slot=${slot.id} code=${f.code} reason=${f.reason}`) : [] };
      } },
    );
  }
  return { result: phases.run(checks, ctx), ctx };
}

// Reuse the admitted snapshot and its exact pins after waits and immediately
// before each lock. A new read must never silently become the admitted input.
function assertCurrent(ctx, dispatchFile) {
  snapshot.assertCurrent(ctx.registry);
  if (ownerPolicy(ctx.root, ctx.options) !== ctx.ownerPolicy) throw Object.assign(Error('owner policy changed after admission'), { code: 'OWNER_POLICY_CHANGED' });
  const head = exact.check(ctx.head, args => gitIn(ctx.root, args));
  if (!head.ok) throw Object.assign(Error(exact.refusalText(head, ctx.head)), { code: head.code });
  for (const plan of ctx.slots.values()) {
    if (!plan.pins) continue;
    const checked = verifyPins(plan.pins, plan.slot, dispatchFile, ctx.root);
    if (!checked.ok) throw Object.assign(Error(checked.reason), { code: 'DISPATCH_PIN_CHANGED' });
    if (packetInputs(plan.slot, ctx.root) !== plan.packetInputs) throw Object.assign(Error('packet inputs changed after admission'), { code: 'DISPATCH_PACKET_CHANGED' });
  }
  ledger(ctx.root, ctx.stateFile, 'file');
}
function report(admission, dryRun, say = console.log) {
  phases.report(admission.result, { say, dryRun, label: 'dispatch', later });
  if (dryRun && admission.result.ok) say(`DRY-RUN dispatch head=${admission.ctx.head}; admission checked, execution steps remain unchecked`);
}
module.exports = { inspect, assertCurrent, report };
