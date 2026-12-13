'use strict';
// Read-only packet checks shared by the two seat launchers. Publication is an execution step and uses
// the exact compiler result checked here. Context bytes stay in memory until all launch phases pass.
const path = require('node:path');
const packetHome = require('../launch-packet.cjs');
const packetGate = require('../../../.ai/bin/lib/packet-gate.cjs');
const secrets = require('../../../.ai/bin/lib/secrets.cjs');

function checkText(text) {
  const kind = secrets.secretKind(text);
  if (kind) throw Object.assign(new Error('PACKET_SECRET_REFUSED'), { code: 'PACKET_SECRET_REFUSED', kind });
}

function plan({ o, head, branch, launchRole, runtime, io, env, deps, run, say, gateStop }) {
  const PG = deps.packetGate || packetGate;
  const tool = deps.launchPacket || packetHome;
  let contextual = null, contextStop = null;
  try {
    contextual = (deps.contextPacket || packetHome.contextPacket)({ worktree: o.worktree, head, launchRole, packetRole: o.packetRole, packetStage: o.packetStage,
      allowExecutor: o.allowExecutorPacket, contextFile: o.packetContext, stream: o.packetStream, branch,
      registryFile: path.join(runtime, 'CANDIDATES.md'), base: o.economyBase || o.selectionBase,
      taskFile: o.taskFile || o.promptFile, client: o.client, run, dryRun: true }, { fs: io });
  } catch (error) {
    if (!error || error.code !== 'CONTEXT_REFUSED') throw error;
    if (error.gate && error.gateOn && PG.gateOf(launchRole)) contextStop = { code: error.gate, reason: error.message };
    else { say(`PACKET REFUSED reason=${error.message}; nothing was started`); return { exit: 3 }; }
  }
  const kind = (contextual && contextual.gate === 'on') || contextStop ? PG.gateOf(launchRole) : null;
  const g = kind ? { kind, o, io, say, callFile: path.join(runtime, `${o.name}-call.txt`), deps, env, run, base: o.economyBase || o.selectionBase, head,
    launchRole: launchRole === 'fixer' ? 'author' : launchRole,
    role: contextual ? contextual.role : launchRole === 'author' ? 'author' : launchRole === 'fixer' ? 'fixer' : launchRole === 'pre-review' ? 'reviewer' : 'certifier',
    stage: contextual ? contextual.stage : ['author', 'fixer'].includes(launchRole) ? 'execute' : 'accept', planning: true } : null;
  const state = { PG, g, contextual, packet: null, tool };
  const stop = problem => gateStop(problem, g);
  if (contextStop && stop(contextStop) !== null) return { ...state, exit: 3 };
  if (contextual && g) {
    const ahead = PG.decisionsAhead({ worktree: o.worktree, commit: contextual.commit, run, io });
    if (!ahead.ok && stop(PG.decisionsRefusal(ahead)) !== null) return { ...state, exit: 3 };
  }
  if (contextual) { o.packetRole = contextual.role; o.packetStage = contextual.stage; }
  const dispatch = env.PROTOCOL_PACKET_ENGINE === 'dispatch';
  if (dispatch && !o.packetRole) {
    o.packetRole = launchRole === 'fixer' ? 'fixer' : deps.seatRole || 'certifier';
    o.packetStage = o.packetRole === 'fixer' ? 'execute' : 'accept';
  }
  let compileStop = null;
  if (o.packetRole) {
    const delivery = contextual ? { active: true } : dispatch ? packetHome.deliveryPolicy(env, o.packetRole, o.allowExecutorPacket) : tool.policy(env.OPERATOR_PACKET, o.packetRole, o.allowExecutorPacket);
    if (delivery.refused) { say(`PACKET REFUSED reason=${delivery.refused}; nothing was started`); return { ...state, exit: 3 }; }
    if (delivery.active) {
      try {
        const document = (tool.contextDocument || packetHome.contextDocument)(contextual);
        state.packet = tool.preparePacket({ worktree: o.worktree, role: o.packetRole, stage: o.packetStage, frame: o.packetFrame, profile: o.packetProfile, client: o.client, dryRun: true,
          ...(o.packetRetrieval === undefined ? {} : { retrieval: o.packetRetrieval }),
          ...(document ? { contextInput: document } : contextual && contextual.context ? { context: contextual.context } : {}) }, { fs: io });
        // Secret refusal stays mandatory for a dry run too; the publisher scans again at its write boundary.
        if (state.packet) for (const text of tool.packetTexts(state.packet)) checkText(text);
      } catch (error) {
        if (error?.code === 'PACKET_SECRET_REFUSED') throw error;
        state.packet = null;
        if (g) compileStop = PG.compileRefusal(error);
        else { say(dispatch ? 'PACKET REFUSED reason=packet-compile-failed; nothing was started' : `PACKET REFUSED reason=${error.message}; nothing was started`); return { ...state, exit: 3 }; }
      }
    }
  }
  if (compileStop && stop(compileStop) !== null) return { ...state, exit: 3 };
  if (g && state.packet && contextual && contextual.context) {
    const missing = PG.contextProblem(state.packet);
    if (missing && stop(missing) !== null) return { ...state, exit: 3 };
  }
  if (g && !state.packet && !g.found && stop({ code: PG.CODES.required, reason: 'no-packet' }) !== null) return { ...state, exit: 3 };
  return state;
}

function publish(state, o, io, say) {
  // Phase checks capture their diagnostics until the phase report. Late checks of the real launch
  // use the execution reporter, after that capture has already been reported.
  if (state.g) { state.g.planning = false; state.g.say = say; }
  if (!state.packet) return;
  state.tool.publishPacket(state.packet, io);
  const pointed = (state.tool.followPointer || packetHome.followPointer)({ worktree: o.worktree, promptFile: o.promptFile, name: o.name, packet: state.packet }, io);
  if (pointed) o.pointedPromptFile = pointed;
}

module.exports = { plan, publish, checkText };
