'use strict';
// Admission observations are not execution grants. Unknown inputs never prove freshness.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { parseRegistry, ACTIVE_STATUSES } = require('./candidate-registry.cjs');
const { decode, parseJsonUnique } = require('./text-safe.cjs');
const { readFileGuarded } = require('./path-safe.cjs');
const SHA = /^[a-f0-9]{40}$/;
const HEX = /^[a-f0-9]{64}$/;
const SCHEMA = 'head-freshness/1';
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const validRef = ref => typeof ref === 'string' && /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(ref)
  && !ref.includes('..') && ref.slice(11).split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock'));
const validState = state => state && state.schema === SCHEMA && HEX.test(state.projectId || '')
  && validRef(state.branchRef) && SHA.test(state.observedTip || '') && HEX.test(state.refWitness || '')
  && HEX.test(state.epoch || '') && Number.isSafeInteger(state.generation) && state.generation >= 1
  && typeof state.pendingTransition === 'boolean';

// The future coordinator persists this value under its writer transaction. A new
// epoch is mandatory after state loss; observing the same tip cannot undo an event.
function advanceGeneration(state, observation) {
  if (!validState(state) || !SHA.test(observation?.tip || '') || !HEX.test(observation?.refWitness || '')) throw Error('HF_SOURCE_UNPROVEN');
  if (state.generation === Number.MAX_SAFE_INTEGER) throw Error('HF_SOURCE_UNPROVEN');
  return { ...state, generation: state.generation + 1, observedTip: observation.tip,
    refWitness: observation.refWitness, pendingTransition: true };
}

function assess(input) {
  const result = (status, code) => ({ status, code });
  if (!SHA.test(input.sha || '')) return result('unknown', 'HF_SUBJECT_INVALID');
  if (!validRef(input.branchRef)) return result('unknown', 'HF_HEAD_BRANCH_UNPROVEN');
  if (!SHA.test(input.checkoutHead || '')) return result('unknown', 'HF_SOURCE_UNPROVEN');
  if (input.checkoutHead !== input.sha) return result('stale', 'HF_HEAD_NOT_TIP');
  let rows;
  try { rows = parseRegistry(input.registry).rows.map(({ cells }) => ({ stream: cells[0], branch: cells[1], sha: cells[2], status: cells[4] })); }
  catch { return result('unknown', 'HF_REGISTRY_INVALID'); }
  const active = rows.filter(row => ACTIVE_STATUSES.includes(row.status));
  const streams = new Set(active.map(row => row.stream));
  if ([...streams].some(stream => active.filter(row => row.stream === stream).length !== 1)) return result('unknown', 'HF_REGISTRY_INVALID');
  const selected = input.stream === undefined
    ? active.filter(row => `refs/heads/${row.branch}` === input.branchRef)
    : active.filter(row => row.stream === input.stream);
  if (selected.length !== 1) return result('unknown', 'HF_CANDIDATE_MISMATCH');
  const candidate = selected[0];
  if (`refs/heads/${candidate.branch}` !== input.branchRef || candidate.sha !== input.sha) return result('stale', 'HF_CANDIDATE_MISMATCH');
  if (active.some(row => `refs/heads/${row.branch}` === input.branchRef && row.status === 'building')) return result('stale', 'HF_CANDIDATE_BUILDING');
  if (!SHA.test(input.tip || '')) return result('unknown', 'HF_SOURCE_UNPROVEN');
  if (input.tip !== input.sha) return result('stale', 'HF_HEAD_NOT_TIP');
  // Every live row of this branch must agree with its tip, not only the selected stream.
  if (active.some(row => row !== candidate && `refs/heads/${row.branch}` === input.branchRef && row.sha !== input.tip)) return result('stale', 'HF_CANDIDATE_MISMATCH');
  const state = input.state;
  if (!validState(state) || state.projectId !== input.projectId || state.branchRef !== input.branchRef) return result('unknown', 'HF_SOURCE_UNPROVEN');
  if (state.pendingTransition) return result('unknown', 'HF_TRANSITION_PENDING');
  if (state.observedTip !== input.tip || !HEX.test(input.refWitness || '') || state.refWitness !== input.refWitness) return result('stale', 'HF_GENERATION_CHANGED');
  if (input.expected !== undefined && (!input.expected || input.expected.epoch !== state.epoch || input.expected.generation !== state.generation)) return result('stale', 'HF_GENERATION_CHANGED');
  return { status: 'fresh', code: 'HF_CURRENT', epoch: state.epoch, generation: state.generation };
}

function observe(subject, deps = {}) {
  if (!SHA.test(subject.sha || '')) return { status: 'unknown', code: 'HF_SUBJECT_INVALID' };
  try {
    const spawn = deps.spawnSync || spawnSync;
    const git = args => {
      const r = spawn('git', ['-C', subject.worktree, ...args], { env: require('../repo-paths.cjs').closedGitEnv(), encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: 4 * 1024 * 1024 });
      if (r.error || r.status !== 0) throw Error('git');
      return String(r.stdout || '').trim();
    };
    const io = deps.fs || fs;
    const commonDir = io.realpathSync(git(['rev-parse', '--path-format=absolute', '--git-common-dir']));
    const checkoutHead = git(['rev-parse', '--verify', 'HEAD']);
    const projectId = hash(process.platform === 'win32' ? commonDir.replace(/\\/g, '/').toLowerCase() : commonDir);
    let branchRef = subject.branchRef;
    if (!branchRef) {
      try { branchRef = git(['symbolic-ref', '-q', 'HEAD']); }
      catch { return { status: 'unknown', code: 'HF_HEAD_BRANCH_UNPROVEN' }; }
    }
    if (!validRef(branchRef)) return { status: 'unknown', code: 'HF_HEAD_BRANCH_UNPROVEN' };
    const refs = git(['for-each-ref', '--format=%(refname) %(objectname)', branchRef]).split('\n');
    const tip = refs.find(line => line.startsWith(`${branchRef} `))?.slice(branchRef.length + 1);
    const log = git(['reflog', 'show', '--format=%H%x00%gD%x00%gs', branchRef]);
    const refWitness = log ? hash(log) : null;
    const root = path.join(path.dirname(commonDir), '.ai', 'runtime');
    const read = name => {
      const got = (deps.readFileGuarded || readFileGuarded)(root, path.join(root, name), { maxBytes: 1024 * 1024 });
      if (!got.ok) throw Error('read');
      return got.bytes;
    };
    const registry = read('CANDIDATES.md');
    let states;
    try {
      const bytes = read('head-freshness.json');
      const text = decode(bytes, { bom: 'refuse', crlf: 'refuse', invisible: 'refuse', finalNewline: 'refuse' });
      if (text.ok) states = parseJsonUnique(text.text);
    } catch { /* Missing coordinator state is unknown, never a fresh observation. */ }
    // Re-read Git after the files: a ref change during the observation is unknown.
    const after = git(['for-each-ref', '--format=%(refname) %(objectname)', branchRef]).split('\n');
    const afterLog = git(['reflog', 'show', '--format=%H%x00%gD%x00%gs', branchRef]);
    if (after.join('\n') !== refs.join('\n') || afterLog !== log || git(['rev-parse', '--verify', 'HEAD']) !== checkoutHead) return { status: 'unknown', code: 'HF_SOURCE_UNPROVEN' };
    return assess({ ...subject, branchRef, projectId, checkoutHead, tip, refWitness, registry, state: states?.branches?.[branchRef] });
  } catch { return { status: 'unknown', code: 'HF_SOURCE_UNPROVEN' }; }
}

function check(subject, deps = {}) {
  const env = deps.env || process.env;
  const mode = env.HEAD_FRESHNESS_MODE === undefined ? 'shadow' : env.HEAD_FRESHNESS_MODE;
  const observation = ['shadow', 'refuse'].includes(mode) ? observe(subject, deps) : { status: 'unknown', code: 'HF_MODE_INVALID' };
  const allowed = mode === 'shadow' || (mode === 'refuse' && observation.status === 'fresh');
  // Implicit shadow preserves existing byte-identical launch output. An explicit
  // mode opts into diagnostics; never print payloads, paths or Git errors.
  if (env.HEAD_FRESHNESS_MODE !== undefined) (deps.say || console.log)(`HEAD-FRESHNESS=${observation.status} code=${observation.code} mode=${['shadow', 'refuse'].includes(mode) ? mode : 'invalid'}`);
  if (!allowed) (deps.say || console.log)('HEAD-FRESHNESS-REFUSED recovery=reconcile-candidate-tip-and-generation');
  return { ...observation, allowed, exitCode: allowed ? 0 : 3 };
}

module.exports = { SCHEMA, hash, validRef, validState, advanceGeneration, assess, observe, check };
