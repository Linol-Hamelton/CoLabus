'use strict';
// The landing tree owns the append-only observation stream. No clock, branch
// name, session state or environment variable participates in its bytes.
const fs = require('node:fs');
const path = require('node:path');
const { loadIndex, serializeIndex, readStoredIndex } = require('../../protocol-consumers.cjs');
const LEDGER = 'docs/ops/INDEX-SHADOW.jsonl';
const fail = why => { throw Error(`INDEX-SHADOW-ERROR: ${why}`); };
const validSha = value => typeof value === 'string' && value.length === 40 && /^[a-f0-9]{40}$/.test(value);
function observations(text, { replay = false } = {}) {
  if (text && !text.endsWith('\n')) fail('ledger needs a final newline');
  if (text.includes('\r')) fail('ledger rows end with LF only');
  const rows = text ? text.slice(0, -1).split('\n').map(line => JSON.parse(line)) : [];
  let divergence = 0, clean = 0;
  const seen = new Set();
  for (const row of rows) {
    if (!row || Object.keys(row).sort().join() !== 'divergence,equal,sha,train' ||
        !validSha(row.train) || !validSha(row.sha) || typeof row.equal !== 'boolean' ||
        (!replay && seen.has(row.train)) || row.divergence !== divergence + Number(!row.equal)) fail('invalid observation; run node .ai/bin/ops-tools/lib/index-shadow.cjs check, then repair --plan in the integration checkout');
    seen.add(row.train); divergence = row.divergence; clean = row.equal ? clean + 1 : 0;
  }
  return { rows, divergence, clean };
}
function policy(root) {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8'));
  const mode = manifest.consumerIndex?.mode || 'off';
  if (!['off', 'shadow'].includes(mode)) fail('unsupported mode (removal is a separate 2.0.3 change)');
  return mode;
}
function record(root, train, sha) {
  if (policy(root) === 'off') return { active: false };
  const file = path.join(root, LEDGER);
  const text = fs.readFileSync(file, 'utf8');
  const prior = observations(text);
  if (!validSha(train) || !validSha(sha) || prior.rows.some(r => r.train === train)) fail('invalid landing identity');
  const equal = serializeIndex(loadIndex(root, { cache: false })) === readStoredIndex(root);
  const row = { train, sha, equal, divergence: prior.divergence + Number(!equal) };
  fs.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8');
  return { active: true, ...row, clean: equal ? prior.clean + 1 : 0,
    warning: equal ? null : 'INDEX-SHADOW-DIVERGENCE' };
}
// Replay repair derives parents from the ordered first-parent landing history.
// Only train fields change; observation results and row order remain untouched.
function repairPlan(text, git) {
  const { rows } = observations(text, { replay: true });
  const history = git(['log', '--first-parent', '--reverse', '--no-show-signature', '--no-notes', '--grep=^land ', '--format=%H%x00%P%x00%B%x00', 'HEAD']).split('\0');
  const lands = [];
  for (let i = 0; i + 2 < history.length; i += 3) {
    const parents = history[i + 1].trim().split(' ');
    const landed = require('../../operator/landed-proof.cjs').readLanding(history[i + 2]);
    if (parents.length === 1 && validSha(parents[0]) && landed.form === 'TRAILER' && !landed.reason) {
      lands.push({ commit: history[i].trim(), parent: parents[0], landed });
    }
  }
  // Count ordered matches (capped at two). A repeated package tip can occur
  // in several segments; choosing the first would invent a parent when the
  // stream does not uniquely identify which landing it observed.
  const ways = Array.from({ length: rows.length + 1 }, () => new Uint8Array(lands.length + 1));
  ways[rows.length].fill(1);
  for (let i = rows.length - 1; i >= 0; i--) for (let j = lands.length - 1; j >= 0; j--) {
    ways[i][j] = Math.min(2, ways[i][j + 1] + (rows[i].sha === lands[j].landed.tip ? ways[i + 1][j + 1] : 0));
  }
  if (ways[0][0] !== 1) fail('no unique ordered replay mapping; inspect git log --first-parent before running repair --plan again');
  let cursor = 0;
  const updates = [];
  const repaired = rows.map((row, index) => {
    let found = -1;
    for (let i = cursor; i < lands.length; i++) if (lands[i].landed.tip === row.sha && ways[index + 1][i + 1]) { found = i; break; }
    if (found < 0) fail(`no unique ordered landing for row ${index + 1}; inspect git log --first-parent before repair`);
    const train = lands[found].parent;
    cursor = found + 1;
    if (row.train !== train) updates.push({ row: index + 1, from: row.train, to: train });
    return { ...row, train };
  });
  const output = repaired.map(row => JSON.stringify(row) + '\n').join('');
  observations(output);
  return { output, updates };
}
function main(argv) {
  try {
    const command = argv[0];
    let root = process.cwd(), plan = false, owner;
    const seen = new Set();
    for (let i = 1; i < argv.length; i++) {
      const flag = argv[i];
      if (seen.has(flag)) fail('duplicate flag');
      seen.add(flag);
      if (flag === '--plan') plan = true;
      else if (['--repo', '--owner'].includes(flag) && argv[i + 1]) {
        const value = argv[++i];
        if (flag === '--repo') root = path.resolve(value); else owner = value;
      } else fail('usage: index-shadow.cjs check|repair [--plan] [--owner OWNER] [--repo DIR]');
    }
    if (!['check', 'repair'].includes(command) || (command === 'check' && (plan || owner))) fail('usage: index-shadow.cjs check|repair [--plan] [--owner OWNER] [--repo DIR]');
    const file = path.join(root, LEDGER);
    const text = fs.readFileSync(file, 'utf8');
    if (command === 'check') { observations(text); console.log('Index shadow observations are valid'); return 0; }
    const { spawnSync } = require('node:child_process');
    const git = (args, code, options = {}) => {
      const r = spawnSync('git', ['--no-replace-objects', '-c', 'core.hooksPath=disabled-hooks', ...args], {
        cwd: root, env: require('../../repo-paths.cjs').closedGitEnv(), encoding: 'utf8', windowsHide: true,
        timeout: 120000, maxBuffer: 64 * 1024 * 1024, input: options.input });
      if (r.error || r.status !== 0) fail('git unavailable; retry the same command after restoring repository access');
      return r.stdout;
    };
    const head = git(['rev-parse', 'HEAD']).trim();
    const result = repairPlan(text, git);
    if (plan) { console.log(JSON.stringify({ head, updates: result.updates })); return 0; }
    const shared = require('./shared-docs.cjs');
    const authority = shared.lockAuthority(git, root, owner, process.env);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8'));
    if (git(['symbolic-ref', 'HEAD']).trim() !== `refs/heads/${manifest.integrationBranch}`) fail('repair requires the integration branch; use repair --plan before operator integration');
    const safe = require('../../lib/path-safe.cjs').readFileGuarded(root, file);
    if (!safe.ok || !safe.bytes.equals(Buffer.from(text))) fail('unsafe or moved stream; run repair --plan again');
    authority.recheck();
    if (git(['rev-parse', 'HEAD']).trim() !== head) fail('HEAD moved; run repair --plan again');
    if (result.updates.length) {
      const written = require('../../lib/path-safe.cjs').writeAtomicGuarded(file, Buffer.from(result.output), { root });
      if (!written.ok) fail('stream write refused; run repair --plan again');
    }
    console.log(JSON.stringify({ repaired: result.updates.length, next: 'stage the stream and run node .ai/bin/ops-tools/train-land.cjs integration --summary <train integration subject> --owner <owner>' }));
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}
module.exports = { LEDGER, observations, policy, record, repairPlan, main };
if (require.main === module && !require('../../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
