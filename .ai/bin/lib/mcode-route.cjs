'use strict';
// MiniMax Code headless contract. Pure adapters; no account files or processes.
const path = require('node:path');
const { decode, decodeText, parseJsonUnique } = require('./text-safe.cjs');
const MODELS = Object.freeze(['minimax/MiniMax-M3', 'minimax/MiniMax-M3.1-Flash']);
const SEAT_TIMEOUT_MS = 60 * 60 * 1000;
const describe = model => MODELS.includes(model) ? { provider: 'minimax', identity: model.slice(8), family: 'minimax' } : null;

// A worktree and a private data directory do not sandbox shell/file tools.
// No seat may start before the isolation and source rows are approved.
function refusal(role) {
  if (!['reader', 'reviewer', 'pre-review', 'certifier'].includes(role)) return 'mcode-author-isolation-unproved';
  return 'mcode-seat-isolation-unproved';
}
function assertLaunch(role) { throw new Error(refusal(role)); }

// The documented least-privilege policy is smart. This is a command specification,
// not authority to execute it. Effort support for these two models is unmeasured.
function commandSpec({ model, worktree, prompt, role, effort }) {
  if (!describe(model)) throw new Error('mcode-model-unknown');
  if (!['reader', 'reviewer', 'pre-review', 'certifier'].includes(role)) throw new Error('mcode-author-isolation-unproved');
  if (effort !== undefined && effort !== null) throw new Error('mcode-effort-unproved');
  if (typeof worktree !== 'string' || !path.isAbsolute(worktree) || /[\x00-\x1f]/.test(worktree) || /^[\\/]{2}/.test(worktree)) throw new Error('mcode-worktree-invalid');
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.includes('\0')) throw new Error('mcode-prompt-invalid');
  return { args: ['exec', '--cwd', worktree, '--output-format', 'json', '--model', model,
    '--permission', 'smart', '--timeout', '1h', '--input', '-'], input: Buffer.from(prompt, 'utf8'), timeout: SEAT_TIMEOUT_MS };
}

function parseRun(text) {
  try {
    const decoded = Buffer.isBuffer(text) ? decode(text, { crlf: 'normalise' }) : decodeText(text, { crlf: 'normalise' });
    const run = parseJsonUnique(decoded.text);
    if (!run || run.schemaVersion !== 1 || run.type !== 'exec.result' || !['succeeded', 'failed', 'timeout', 'cancelled', 'limit_exceeded'].includes(run.status)) return null;
    return run;
  } catch { return null; }
}
function completionText(text) {
  const run = parseRun(text);
  return run?.status === 'succeeded' && !run.error && typeof run.output === 'string' && decodeText(run.output, { crlf: 'normalise' }).ok ? run.output : null;
}
function proofOf(text) {
  const run = parseRun(text);
  if (!run || run.status !== 'succeeded' || run.error) return null;
  const model = run.model;
  if (!model || model.providerId !== 'minimax' || model.providerKind !== 'minimax-managed' || typeof model.modelId !== 'string') return null;
  const servedModel = `minimax/${model.modelId}`;
  return describe(servedModel) ? servedModel : null;
}
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
function usageOf(text) {
  const run = parseRun(text);
  if (!run || run.usageIncomplete !== false || !run.usage || typeof run.usage !== 'object') return null;
  const u = run.usage;
  const input = count(u.inputTokens), output = count(u.outputTokens), cacheRead = count(u.cacheReadTokens);
  let total = count(u.totalTokens);
  if (run.usageTotalIncludesCacheRead === false) total = total === null || cacheRead === null ? null : count(total + cacheRead);
  else if (run.usageTotalIncludesCacheRead !== true) total = null;
  // Total semantics do not establish whether inputTokens contains cache reads.
  return { input: cacheRead === 0 ? input : null, output, cacheRead, cacheWrite: null, total,
    source: 'mcode-json', note: 'input/cache overlap unproved unless cacheReadTokens is zero; total normalized only with explicit usageTotalIncludesCacheRead' };
}
const EXIT_CLASSES = Object.freeze(Object.assign(Object.create(null), { 2: 'CONTENT', 3: 'UNKNOWN', 4: 'CONTENT', 6: 'STALL', 7: 'TURN_LIMIT', 70: 'UNKNOWN', 130: 'INTERRUPTED', 141: 'TRANSPORT' }));
function failureOf(result, text) {
  if (result?.error?.code === 'ETIMEDOUT') return 'STALL';
  if (result?.signal) return 'INTERRUPTED';
  if (result?.status !== 0) return EXIT_CLASSES[result?.status] || 'UNKNOWN';
  const run = parseRun(text);
  if (!run) return 'NO_VERDICT';
  if (run.status === 'timeout') return 'STALL';
  if (run.status === 'limit_exceeded') return 'TURN_LIMIT';
  if (run.status === 'cancelled') return 'INTERRUPTED';
  if (run.status !== 'succeeded' || run.error) return 'CONTENT';
  return completionText(text) === null || proofOf(text) === null ? 'NO_VERDICT' : null;
}
module.exports = { MODELS, SEAT_TIMEOUT_MS, describe, refusal, assertLaunch, commandSpec, parseRun, completionText, proofOf, usageOf, EXIT_CLASSES, failureOf };
