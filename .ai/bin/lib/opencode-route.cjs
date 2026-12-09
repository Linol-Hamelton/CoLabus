'use strict';
// opencode-route.cjs - the opencode CLI route for MiniMax. Pure: no file, no process, no environment is read.
// Measured on 2026-11-14 with opencode 1.19.5 against the configuration the owner keeps (never an isolated one; provider minimax through the
// openai-compatible SDK); the source repository keeps the filtered real events of these runs as its test fixture:
//   opencode run --auto --format json --dir WORKTREE --model minimax/MiniMax-M3 "PROMPT"      stdin closed
//   --format json prints one JSON event per line: step_start, text, tool_use, step_finish (reason "stop" ends a run, "tool-calls" ends a step);
//   the step_finish part carries tokens {total, input, output, reasoning, cache {read, write}} and a client cost estimate. No event names the
//   model: the stream proves only the model the launcher asked for (--model). `opencode export SESSION` names it per message (providerID, modelID).
//   Without --auto a write or a shell command inside the worktree runs, and a write outside it is rejected as a tool error with exit 0;
//   with --auto the same outside write runs. A seat therefore always passes --auto and --dir, like the kilo seat.
// The closed table below is the one place a model of this client is approved; any other model of opencode has no approved command.
const row = (provider, identity, family, tier) => Object.freeze({ provider, identity, family, tier });
const SUBSCRIPTION_MODELS = Object.freeze(Object.assign(Object.create(null), {
  'minimax/MiniMax-M3': row('minimax', 'MiniMax-M3', 'minimax', 'subscription'),
}));

// Catalog permission is separate from the approved launch table. A subscription
// purchase and a probe never approve a served-model proof or open a seat.
const GO_GROUPS = Object.freeze({
  primary: Object.freeze(['qwen3.8-max', 'qwen3.7-plus', 'qwen3.8-flash', 'deepseek-v4-pro',
    'deepseek-v4.1-flash', 'glm-5.3', 'glm-5.2', 'glm-5.3-flash']),
  'when-needed': Object.freeze(['grok-4.7', 'step-5-preview', 'longcat-2.0', 'hy3', 'hy4-preview']),
  'subscription-family-not-via-go': Object.freeze(['claude-haiku-5-5', 'gemini-4-argon', 'gpt-5.6-luna', 'gpt-6-luna',
    'kimi-k2.7-code', 'kimi-k3', 'kimi-k3.1-pro', 'mimo-v2.5', 'mimo-v2.5-pro', 'mimo-v2.6-flash', 'mimo-v2.6-pro',
    'minimax-m3', 'minimax-m3.1-flash']),
  'free-tier-closed': Object.freeze(['beam-free', 'iceman-contributor-free', 'muse-spark-1.2-contributor', 'muse-spark-1.3-contributor']),
});
// These source rows are an admission rule, not observations of a new launch.
// Pending source rows never authorize a command. Provenance stays in the source
// repository's approval ledger; installed hosts need only the closed rule.
const GO_SOURCE = Object.freeze({ name: 'the native session export of this completed opencode run',
  id: 'opencode session export', source: 'client-log', confidence: 'derived', logType: true });
const APPROVED_GO = Object.freeze(['qwen3.8-max', 'qwen3.7-plus', 'qwen3.8-flash', 'glm-5.3', 'glm-5.3-flash']);
const GO_PROOFS = Object.freeze(Object.fromEntries([...GO_GROUPS.primary, ...GO_GROUPS['when-needed']].map(name =>
  ['opencode-go/' + name, Object.freeze({ status: APPROVED_GO.includes(name) ? 'owner-approved' : 'pending-owner-approval',
    proofRow: GO_SOURCE })])));
const approvedProof = proof => proof?.status === 'owner-approved' && proof.proofRow === GO_SOURCE;
const GO_MODELS = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(
  Object.entries(GO_GROUPS).flatMap(([permission, names]) => names.map(name => ['opencode-go/' + name,
    Object.freeze({ provider: 'opencode-go', identity: name, permission, state: 'unproved',
      launchable: approvedProof(GO_PROOFS['opencode-go/' + name]),
      reason: approvedProof(GO_PROOFS['opencode-go/' + name]) ? null
        : ['primary', 'when-needed'].includes(permission) ? 'served-model-proof-owner-approval-pending' : permission })])))));
const MODELS = Object.freeze(Object.assign(Object.create(null), SUBSCRIPTION_MODELS,
  Object.fromEntries(Object.entries(GO_MODELS).filter(([, r]) => r.launchable).map(([model, r]) =>
    [model, row(r.provider, r.identity, r.identity.startsWith('glm-') ? 'zhipu-ai-z-ai' : 'alibaba-qwen', 'subscription')]))));
const describe = model => typeof model === 'string' && Object.hasOwn(MODELS, model) ? MODELS[model] : null;
const isGo = model => typeof model === 'string' && model.startsWith('opencode-go/');
const goModel = model => typeof model === 'string' && Object.hasOwn(GO_MODELS, model) ? GO_MODELS[model] : null;
const goRefusal = model => isGo(model) ? (goModel(model)?.launchable ? null : goModel(model)?.reason || 'opencode-go-model-unknown') : null;
const proofRefusal = (model, proof) => !isGo(model) || (proof?.source === 'client-log' && proof?.match === true)
  ? null : { failureClass: 'UNKNOWN', reason: 'served-model-unproved' };

// The argv after the executable: the one invocation of every launch path. Throws a named Error.
function launchArgs({ model, worktree, prompt, role }) {
  const refusal = goRefusal(model);
  if (refusal) throw new Error(refusal);
  if (!describe(model)) throw new Error('opencode-model-unknown');
  if (isGo(model) && !['reader', 'reviewer', 'pre-review', 'certifier'].includes(role)) throw new Error('opencode-go-role-refused');
  if (typeof worktree !== 'string' || !worktree || worktree.startsWith('-')) throw new Error('invalid-worktree');
  if (typeof prompt !== 'string' || !prompt.trim() || /[\r\n]/.test(prompt) || prompt.startsWith('-')) throw new Error('invalid-prompt');
  return ['run', '--auto', '--format', 'json', '--dir', worktree, '--model', model, prompt];
}
// The probe argv: one short prompt on the requested route model; the caller picks the directory (the process cwd of the probe).
function probeArgs({ model, question }) {
  if (isGo(model) || !describe(model) || typeof question !== 'string' || !question.trim() || /[\r\n]/.test(question) || question.startsWith('-')) return null;
  return ['run', '--format', 'json', '--model', model, question];
}
// stdin is closed for every opencode start.
const STDIO = Object.freeze(['ignore', 'pipe', 'pipe']);
const SEAT_TIMEOUT_MS = 60 * 60 * 1000;

// Only client diagnostics and native tool-error envelopes can prove a permission
// rejection. Assistant text that quotes a diagnostic is not a client failure.
function failureOf(result, streams = {}) {
  if (result?.error?.code === 'ETIMEDOUT') return { failureClass: 'STALL', reason: 'seat-timeout' };
  const rejected = text => typeof text === 'string' && /external[_ -]directory/i.test(text)
    && /auto-reject(?:ing|ed)?|permission[^\n]*reject|reject[^\n]*permission|external[_ -]directory(?:\s+access)?(?::\s*|\s+)(?:(?:was|is)\s+)?(?:rejected|denied)\b/i.test(text);
  const permissionRejected = text => typeof text === 'string'
    && /^\s*The user rejected permission to use this specific tool call\.[\r\n ]*$/i.test(text);
  const stderr = typeof streams.stderr === 'string' ? streams.stderr : '';
  const diagnostics = stderr.split(/\r?\n/);
  if (diagnostics.some(rejected)) return { failureClass: 'NO_VERDICT', reason: 'external-directory-rejected' };
  if (diagnostics.some(permissionRejected)) return { failureClass: 'NO_VERDICT', reason: 'permission-rejected' };
  for (const raw of String(streams.stdout || '').split(/\r?\n/)) {
    let e;
    try { e = JSON.parse(raw); } catch { continue; }
    if (e?.type === 'tool_use' && e.part?.state?.status === 'error') {
      if (rejected(e.part.state.error)) return { failureClass: 'NO_VERDICT', reason: 'external-directory-rejected' };
      // The native tool error does not always repeat the permission's name.
      if (permissionRejected(e.part.state.error)) {
        return { failureClass: 'NO_VERDICT', reason: 'permission-rejected' };
      }
    }
  }
  return null;
}

// The events of a captured output. An unreadable event line is named, never guessed around.
function parseRun(text) {
  const events = [];
  let broken = 0;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (line[0] !== '{') continue;
    try { const e = JSON.parse(line); if (e && typeof e === 'object') events.push(e); else broken += 1; } catch { broken += 1; }
  }
  const finishes = events.filter(e => e.type === 'step_finish' && e.part && typeof e.part === 'object');
  const answers = events.filter(e => e.type === 'text' && e.part && typeof e.part.text === 'string');
  const finalAnswers = events.slice(events.findLastIndex(e => e.type === 'step_start') + 1)
    .filter(e => e.type === 'text' && typeof e.part?.text === 'string');
  return {
    broken,
    steps: finishes.length,
    finish: finishes.length ? finishes[finishes.length - 1].part.reason : null,
    // the model may print its reasoning as a think block inside a text event; it is never the answer
    text: answers.map(e => e.part.text).join('').replace(/<think>[\s\S]*?<\/think>/g, '').trim(),
    finalText: finalAnswers.length ? finalAnswers.at(-1).part.text.replace(/<think>[\s\S]*?<\/think>/g, '').trim() : null,
    failed: events.some(e => e.type === 'error'),
    sessionId: (events.find(e => typeof e.sessionID === 'string') || {}).sessionID || null,
  };
}

// Author markers belong to the final answer of a completed native run, never
// to JSON syntax, reasoning, an earlier tool step or a usage counter.
function completionText(text) {
  const run = parseRun(text);
  return !run.broken && !run.failed && run.steps > 0 && run.finish === 'stop' ? run.finalText : null;
}

// The served-model proof of a finished run: the model the launcher asked for, on a run that ended with finish reason stop and no error event.
// The stream names no model, so the source is the launcher flag; anything else is no proof (null).
function proofOf(text, requested) {
  const run = parseRun(text);
  if (isGo(requested) || !describe(requested) || run.broken || run.failed || run.steps < 1 || run.finish !== 'stop') return null;
  return { match: true, source: 'launcher-model', servedModel: requested };
}

// The probe reading of an output: ok only for a finished run whose whole answer is OK.
function probeVerdict(text) {
  const run = parseRun(text);
  if (run.broken || run.failed || run.steps < 1) return { ok: false, reason: null };
  if (run.finish === 'stop' && run.text.trim() === 'OK') return { ok: true, reason: null };
  return { ok: false, reason: run.finish === 'stop' ? 'NO_ANSWER' : null };
}

module.exports = { MODELS, GO_MODELS, GO_GROUPS, GO_PROOFS, GO_SOURCE, approvedProof, isGo, goModel, goRefusal, proofRefusal, describe, launchArgs, probeArgs, STDIO, SEAT_TIMEOUT_MS, failureOf, parseRun, completionText, proofOf, probeVerdict };
