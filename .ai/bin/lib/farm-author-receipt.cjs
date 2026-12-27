'use strict';
// The farm receipt of a head for P-AUTHOR-RECEIPT: a green full farm run of the exact tree
// of the head counts as the author-check receipt. The run is judged by the reader the landing uses (landing-facts.cjs
// landingFacts: one full plan of the head, the share read twice, shard-aggregate against the suite of the head, the
// quarantine rule and later finished results), and beyond what the landing asks every deciding shard ran on the configured
// Node major (the driver summary names it; its bytes are the ones the aggregation hashed). The head is the head itself or
// its nearest ancestor whose later commits change only journals, the rule of the local receipt (precert-facts.cjs
// decidingReceipts). A partial plan, a red or missing shard, another tree, another Node major or an unreadable record never
// satisfies it, and the problem names which. The receipt reader uses only Git queries and reads of the farm share.
// config is ruleGates.precert.farmReceipts of the launching repository: { root: absolute farm share, node: "24" }.
// -> { problem: null, head, plan, detail, digest, open?, notes? } or { problem, red? } (red only when the landing reader calls the run red).
// digest binds the versioned candidate identity from the landing reader plus the request/configuration. Full discovery
// still runs at every check; only proven foreign plans and the whole plan-directory listing leave the launch pin.
// The receipt admits readers only, so the landing reader is asked as a reader launch: when its whole refusal is finding facts
// a further reading settles (finding-to-test.cjs READING_SETTLES), the run counts, the answer names them in open and notes,
// and the landing itself still refuses them.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PLAN_NAME = /^[A-Za-z0-9._-]+\.json$/;
const SUMMARY = /^results\/[A-Za-z0-9._-]+\/summary\.json$/;
const SHA = /^[0-9a-f]{40}$/;
const short = (s, n = 300) => String(s).replace(/[\r\n]+/g, ' ').slice(0, n);
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);

// The configuration, or why it is not one.
function configOf(value) {
  if (!plain(value)) return { problem: 'ruleGates.precert.farmReceipts is not an object { root, node }' };
  const { root, node } = value;
  if (typeof root !== 'string' || !path.isAbsolute(root) || /[\r\n\0]/.test(root)) return { problem: 'ruleGates.precert.farmReceipts.root is not an absolute directory path' };
  if (typeof node !== 'string' || !/^\d+(\.\d+)*$/.test(node)) return { problem: 'ruleGates.precert.farmReceipts.node is not a dotted Node version prefix' };
  return { root: path.resolve(root), node };
}
const nodeOk = (version, want) => typeof version === 'string' && /^v\d+\.\d+\.\d+$/.test(version) && (version === `v${want}` || version.startsWith(`v${want}.`));
// The open finding facts of a refused reader-launch answer, when they are its whole refusal: [{ reason, detail }], else null.
function readerOpen(answer) {
  const { READING_SETTLES } = require('./finding-to-test.cjs');
  const reasons = answer && answer.ok === false && answer.verdict === 'REFUSED' && Array.isArray(answer.reasons) ? answer.reasons : [];
  if (!reasons.length || !reasons.every(r => plain(r) && r.code === 'LANDING_FINDING_TO_TEST' && READING_SETTLES.includes(r.reason))) return null;
  return reasons.map(r => ({ reason: r.reason, detail: short(r.detail) }));
}

// A git call that gave no answer (a timeout, no process) says nothing about the farm: it is named, never read as an empty list.
const noAnswer = (name, error) => ({ repeat: 'GIT_NO_ANSWER',
  problem: `GIT_NO_ANSWER: git ${name} gave no answer (${String((error && error.code) || 'error').replace(/[^A-Za-z0-9_]/g, '')})` });

// The heads that hold a farm plan, nearest first: the head, else an ancestor (of the last 200) with only journals changed since.
// A problem names the folder last: a launcher that hides absolute paths cuts the line there and keeps the kind and the error code.
function planHeads(root, sha, git, io, cancelled = new Set()) {
  let names;
  try { names = io.readdirSync(path.join(root, 'shard-plans')).filter(n => PLAN_NAME.test(n)).sort(); } catch (e) {
    return { problem: `the farm plans cannot be read (${String((e && e.code) || 'error').replace(/[^A-Za-z0-9_]/g, '')}) in ${root}` };
  }
  const heads = new Map(), unread = [];
  for (const n of names) {
    let plan;
    try { plan = JSON.parse(io.readFileSync(path.join(root, 'shard-plans', n), 'utf8')); } catch { unread.push(n); continue; }
    if (plain(plan) && typeof plan.head === 'string' && SHA.test(plan.head)) heads.set(plan.head, [...(heads.get(plan.head) || []), n]);
    else unread.push(n);
  }
  const listed = git(['rev-list', '--max-count=200', sha]);
  if (listed.error) return noAnswer('rev-list', listed.error);
  const ancestors = (listed.stdout || '').split('\n').map(s => s.trim()).filter(Boolean);
  for (const h of ancestors) {
    if (!heads.has(h) || cancelled.has(h)) continue;
    if (h !== sha) {
      const d = git(['diff', '--name-only', '--no-renames', h, sha]);
      if (d.error) return noAnswer('diff', d.error);
      if (d.status !== 0 || !(d.stdout || '').split('\n').map(s => s.trim()).filter(Boolean).every(p => p.startsWith('.ai/worklog/'))) continue;
    }
    return { head: h, plans: heads.get(h) };
  }
  const named = unread.length ? `; ${unread.length} plan file(s) are not plans: ${unread.slice(0, 3).join(', ')}` : '';
  return { problem: `no full farm run of ${sha.slice(0, 12)} (or a journal-only ancestor)${named} in ${path.join(root, 'shard-plans')}` };
}

// A refusal that carries a repeat mark (landing-facts.cjs REPEATS) is asked once more from the beginning; the second answer
// decides, whatever it is, and there is no third. Every other answer decides at once.
function farmReceipt(options) {
  const answer = askFarm(options);
  return answer.repeat ? askFarm(options) : answer;
}

function askFarm({ config, root, sha, base, git, landing = require('./landing-facts.cjs'), io = fs }) {
  const cfg = configOf(config);
  if (cfg.problem) return { problem: cfg.problem };
  const cancelled = new Map();
  const inspect = (head, tree) => landing.landingFacts({ root, head, tree, ...(base ? { base } : {}), farmRoot: cfg.root, readerLaunch: true });
  let found, tree, at, answer;
  for (;;) {
    found = planHeads(cfg.root, sha, git, io, cancelled);
    if (found.problem) return found;
    const revision = git(['rev-parse', '--verify', `${found.head}^{tree}`]);
    if (revision.error) return noAnswer('rev-parse', revision.error);
    tree = (revision.stdout || '').trim();
    if (revision.status !== 0 || !SHA.test(tree)) return { problem: `the tree of ${found.head.slice(0, 12)} cannot be read` };
    at = `the farm run of ${found.head.slice(0, 12)}`;
    try { answer = inspect(found.head, tree); }
    catch (e) { return { problem: `${at}: the landing reader failed (${short(e && e.message, 120)})` }; }
    if (answer?.reasons?.[0]?.code !== 'LANDING_FARM_CANCELLED') break;
    cancelled.set(found.head, tree);
  }
  const open = readerOpen(answer);
  if (!answer || (answer.ok !== true || answer.verdict !== 'PASS') && !open) {
    const reason = (answer && Array.isArray(answer.reasons) && answer.reasons[0]) || { code: 'LANDING_FARM_RESULT_INVALID', detail: 'no answer' };
    const red = reason.code === 'LANDING_FARM_RED';
    return { problem: `${at} is ${red ? 'red' : 'not a green full run'}: ${reason.code} ${short(reason.detail)}`, ...(red ? { red: true } : {}),
      ...(reason.repeat ? { repeat: reason.repeat } : {}) };
  }
  // Node major of every deciding shard, from the summary bytes the aggregation hashed.
  const shards = answer.farm && Array.isArray(answer.farm.shards) ? answer.farm.shards.length : 0;
  const deciding = Array.isArray(answer.decidingAttempts) ? answer.decidingAttempts : [];
  if (!shards || deciding.length !== shards) return { problem: `${at}: ${deciding.length} deciding shard result(s) for ${shards} shard(s) of the plan` };
  const recorded = new Map((answer.records || []).map(r => [r.file, r.sha256]));
  for (const row of deciding) {
    const tag = `shard ${row.index + 1}/${shards}`;
    const file = `results/${row.jobId}.${row.host}/summary.json`;
    if (!SUMMARY.test(file) || !recorded.has(file)) return { problem: `${at}: ${tag} summary ${short(file, 120)} was not read by the aggregation` };
    let bytes;
    try { bytes = io.readFileSync(path.join(cfg.root, file)); } catch (e) { return { problem: `${at}: ${tag} summary cannot be read (${String((e && e.code) || 'error').replace(/[^A-Za-z0-9_]/g, '')})` }; }
    if (hash(bytes) !== recorded.get(file)) return { problem: `${at}: ${tag} summary changed after the aggregation read it` };
    let version;
    try { version = JSON.parse(bytes.toString('utf8')).nodeVersion; } catch { version = undefined; }
    if (!nodeOk(version, cfg.node)) return { problem: `${at}: ${tag} ran on Node ${typeof version === 'string' ? short(version, 20) : 'unknown'}, not Node ${cfg.node}` };
  }
  if (!plain(answer.launchIdentity) || answer.launchIdentity.schema !== 'farm-launch-identity/1' ||
      answer.launchIdentity.head !== found.head || answer.launchIdentity.tree !== tree) {
    return { problem: `${at}: candidate launch identity is missing or mismatched` };
  }
  for (const [head, abandonedTree] of cancelled) {
    let again;
    try {
      again = inspect(head, abandonedTree)?.reasons?.[0];
      if (again?.code === 'LANDING_FARM_CANCELLED') continue;
    } catch { /* a failed reread is also unsettled */ }
    return { problem: `the farm run of ${head.slice(0, 12)}: LANDING_FARM_UNSETTLED cancellation changed during receipt check`,
      ...(again?.repeat ? { repeat: again.repeat } : {}) };
  }
  const kinds = open ? [...new Set(open.map(o => o.reason))].join(',') : '';
  return { problem: null, head: found.head, plan: answer.farm.plan,
    detail: `farm ${answer.farm.plan} of ${found.head.slice(0, 12)}: ${shards} shard(s) green on Node ${cfg.node}` +
      (open ? `; open landing fact LANDING_FINDING_TO_TEST ${kinds} (${open.length}): readers only, no landing permission` : ''),
    // one note per open fact in the order of the open list, none dropped: the launcher prints each fact by name
    ...(open ? { open, notes: open.map(o => `P-AUTHOR-RECEIPT open landing fact LANDING_FINDING_TO_TEST ${o.reason}: ${o.detail}; ` +
      'a reading settles it; readers only, the landing still refuses') } : {}),
    digest: hash(JSON.stringify({ schema: 'farm-receipt-pin/2', root: path.resolve(root), farmRoot: cfg.root,
      requestedHead: sha, base: base || null, node: cfg.node, identity: answer.launchIdentity })),
    records: answer.launchIdentity.records };
}

// Registration and publication serialize on the same share. The lock is short;
// the reader's separate pin remains for the duration of its launch.
function withReceiptLock(share, head, operation) {
  if (!SHA.test(head || '')) throw Error('FARM-RECEIPT-HEAD');
  const dir = path.join(share, 'receipt-pins', head);
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'lock');
  try { fs.mkdirSync(lock); } catch (e) {
    if (e.code === 'EEXIST') throw Object.assign(Error('FARM-RECEIPT-BUSY'), { code: 'FARM-RECEIPT-BUSY' });
    throw e;
  }
  try { return operation(dir); } finally { fs.rmdirSync(lock); }
}

function pinReceipt(share, head) {
  const pin = withReceiptLock(share, head, dir => fs.mkdtempSync(path.join(dir, 'reader-')));
  return () => fs.rmdirSync(pin);
}

function publishReceipt(share, head, operation) {
  return withReceiptLock(share, head, dir => {
    if (fs.readdirSync(dir).some(name => name !== 'lock')) throw Error('FARM-RECEIPT-PINNED');
    return operation();
  });
}

module.exports = { configOf, nodeOk, planHeads, farmReceipt, pinReceipt, publishReceipt };
