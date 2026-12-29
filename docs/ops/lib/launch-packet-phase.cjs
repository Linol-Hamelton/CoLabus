'use strict';
// Read-only packet checks shared by the two seat launchers. Publication is an execution step and uses
// the exact compiler result checked here. Context bytes stay in memory until all launch phases pass.
const path = require('node:path');
const packetHome = require('../launch-packet.cjs');
const packetGate = require('../../../.ai/bin/lib/packet-gate.cjs');
const secrets = require('../../../.ai/bin/lib/secrets.cjs');
const repoPaths = require('../../../.ai/bin/repo-paths.cjs');

function checkText(text) {
  const kind = secrets.secretKind(text);
  if (kind) throw Object.assign(new Error('PACKET_SECRET_REFUSED'), { code: 'PACKET_SECRET_REFUSED', kind });
}

function plan({ o, head, branch, launchRole, runtime, io, env, deps, run, say, gateStop }) {
  // Both packet readers receive this adapter for their injected Git calls. Qwen's preflight
  // has resolved the absolute Git and closed tool environment used at this boundary.
  if (o.client === 'qwen') {
    const sourceRun = run;
    run = (command, args, options) => {
      if (command !== 'git') throw new Error('packet-git-command-refused');
      return sourceRun(o.qwen.git, args, { ...options, env: repoPaths.closedGitEnv(o.qwen.toolEnv) });
    };
  }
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
  const gateFor = kind => ({ kind, o, io, say, callFile: path.join(runtime, `${o.name}-call.txt`), deps, env, run, base: o.economyBase || o.selectionBase, head,
    launchRole: launchRole === 'fixer' ? 'author' : launchRole,
    role: contextual ? contextual.role : launchRole === 'author' ? 'author' : launchRole === 'fixer' ? 'fixer' : launchRole === 'pre-review' ? 'reviewer' : 'certifier',
    stage: contextual ? contextual.stage : ['author', 'fixer'].includes(launchRole) ? 'execute' : 'accept', planning: true });
  const g = kind ? gateFor(kind) : null;
  const state = { PG, g, contextual, packet: null, tool, watch: { worktree: o.worktree, commit: contextual ? contextual.commit : head, base: o.economyBase || o.selectionBase, registryFile: path.join(runtime, 'CANDIDATES.md'), run, contextual: Boolean(contextual) } };
  const stop = problem => gateStop(problem, g);
  if (contextStop && stop(contextStop) !== null) return { ...state, exit: 3 };
  // Every launch reads the newer decision blocks, whatever its role and whatever the packet context and its gate hold (dcl14k2 F1: with the
  // context switched off an author round started with P-DECISIONS passed and nothing given). A candidate only behind the line starts and its
  // seat is given the missing blocks (publish writes them); any other lack refuses.
  // The blocks an earlier step of this launch judged (the snapshot of the P-DECISIONS fact, o.decisionsGiven) stay given whatever this second
  // reading holds (PG.decisionsKept): a source that changed in between adds its blocks and takes none away; a contradiction refuses, and a
  // launch that goes on past a refusal (a warning, a bypass) keeps the snapshot it came with. While the gate is off, the lack is judged by a
  // gate of the decisions alone, of the kind the gate gives the role (a role it does not name is stopped), so no seat starts under a block it
  // lacks; there a precert step that judged this commit already stands (its snapshot is given), so a second reading that fails loses nothing.
  const commit = contextual ? contextual.commit : head;
  const read = PG.decisionsGiven({ worktree: o.worktree, commit, run, io });
  const ahead = read.ok ? PG.decisionsKept(o.decisionsGiven, read, commit) : read;
  const judged = Boolean(o.decisionsGiven && o.decisionsGiven.commit === commit);
  const dg = g || (judged ? null : gateFor(PG.gateOf(launchRole) || 'required'));
  if (!ahead.ok && dg && gateStop(PG.decisionsRefusal(ahead), dg) !== null) return { ...state, g: dg, exit: 3 };
  if (!ahead.ok && !dg) say(`DECISIONS-REREAD-REFUSED reason=${ahead.reason || 'refused'}; the gate is off and the seat reads the blocks the precert step judged: ${PG.decisionsNote(o.decisionsGiven.given)}`);
  if (ahead.ok && ahead.given.length) { o.decisionsGiven = { ...ahead, commit }; say(`DECISIONS-GIVEN ${PG.decisionsNote(ahead.given)} sources=${ahead.sources.join(',')}; the seat reads them as newer context`); }
  if (ahead.ok && ahead.kept.length) say(`DECISIONS-SNAPSHOT-KEPT ids=${ahead.kept.join(',')}; the sources no longer give these blocks of the precert step, the seat still reads them`);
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
  // The newer decision blocks of the launch go to a file of the worktree runtime that the instruction points to first (decisionsPointer).
  if (o.decisionsGiven && o.decisionsGiven.given.length) {
    const PG = state.PG || packetGate;
    const rel = `.ai/runtime/launch-prompts/${o.name}-decisions-${Date.now().toString(36)}.md`;
    const text = PG.decisionsText(o.decisionsGiven, o.decisionsGiven.commit);
    checkText(text);
    packetHome.writeContainedFile(o.worktree, path.join(o.worktree, ...rel.split('/')), text, io);
    o.decisionsPointer = PG.decisionsPointer(o.decisionsGiven.given, rel);
    o.decisionsNote = PG.decisionsNote(o.decisionsGiven.given);
  }
  publishWatchers(state, o, io, say);
  if (!state.packet) return;
  state.tool.publishPacket(state.packet, io);
  const pointed = (state.tool.followPointer || packetHome.followPointer)({ worktree: o.worktree, promptFile: o.promptFile, name: o.name, packet: state.packet }, io);
  if (pointed) o.pointedPromptFile = pointed;
}

// Who watches the changed files goes to a file of its own that the instruction points to (watchersPointer). The name holds the digest of the text, so one
// launch written twice is one file. Whatever fails here is named in one line of the launch output, and the launch goes on; a list that ran out of its time
// is named to the seat too, in place of the pointer.
function publishWatchers(state, o, io, say) {
  if (!state.watch) return;
  try {
    const section = (state.tool && state.tool.watchersSection || packetHome.watchersSection)(state.watch);
    if (section && section.note) say(section.note);
    if (section && section.late) o.watchersPointer = section.note;
    if (!section || !section.text) return;
    checkText(section.text);
    const rel = `.ai/runtime/launch-prompts/${o.name}-watchers-${require('node:crypto').createHash('sha256').update(section.text).digest('hex').slice(0, 12)}.md`;
    packetHome.writeContainedFile(o.worktree, path.join(o.worktree, ...rel.split('/')), section.text, io);
    o.watchersPointer = packetHome.watchersPointer(rel);
  } catch (error) {
    say(`WATCHERS UNKNOWN reason=${packetHome.reasonText(error)}; the launch goes on without the list of who watches the changed files`);
  }
}

module.exports = { plan, publish, checkText };
