'use strict';
// Default: guarded clean merge. Source-only resolve mode delegates closed policies.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
function main(argv) {
  if (argv[0] === 'resolve') {
    const [mode, root, line, flag, superseded] = argv;
    if (![3, 5].includes(argv.length) || (argv.length === 5 && flag !== '--superseded')) throw Error('MERGE-LINE-INVALID');
    const adapter = path.join(__dirname, 'source', 'merge-resolve.cjs');
    if (!require('node:fs').existsSync(adapter)) throw Error('MERGE-RESOLVE-SOURCE-ONLY');
    const result = require(adapter).resolve({ root, line, superseded, say: text => process.stdout.write(text + '\n') });
    process.stdout.write(JSON.stringify(result) + '\n');
    return 0;
  }
  const [root, line] = argv;
  if (argv.length !== 2 || !/^refs\/(heads|remotes)\/[A-Za-z0-9._/-]+$/.test(line) || line.includes('..')) throw Error('MERGE-LINE-INVALID');
  const run = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    env: require('../repo-paths.cjs').closedGitEnv({ ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))), GIT_NO_REPLACE_OBJECTS: '1' }) });
  const need = (r, code) => { if (r.error || r.status !== 0) throw Error(code); return r.stdout.trim(); };
  const dirty = need(run(['status', '--porcelain=v1', '-z', '-uall']), 'MERGE-STATUS-UNKNOWN').split('\0').filter(Boolean)
    .filter(row => !/^\?\? \.ai\/worklog\/[A-Za-z0-9_-]+\.md$/.test(row));
  if (dirty.length) throw Error('MERGE-WORKTREE-CHANGED');
  const before = need(run(['rev-parse', 'HEAD']), 'MERGE-HEAD-UNKNOWN');
  const proof = require('../protocol-handoff/clean-merge.cjs');
  proof.assertSource(root, before);
  proof.authorProof(root, before);
  const target = need(run(['rev-parse', '--verify', `${line}^{commit}`]), 'MERGE-LINE-INVALID');
  const automatic = run(['-c', 'merge.renormalize=false', 'merge-tree', '--write-tree', before, target]);
  need(automatic, automatic.status === 1 ? 'MERGE-CONFLICT' : 'MERGE-AUTOMATIC-UNKNOWN');
  need(run(['-c', 'merge.renormalize=false', 'merge', '--no-ff', '--no-commit', target]), 'MERGE-REFUSED');
  const tree = need(run(['write-tree']), 'MERGE-TREE-UNKNOWN');
  if (tree !== automatic.stdout.trim()) throw Error('MERGE-TREE-MISMATCH');
  need(run(['commit', '-m', `Merge ${line}`]), 'MERGE-COMMIT-REFUSED');
  // The handoff writer alone publishes Evidence, always in a detached command run.
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'protocol-bg.cjs'), 'start', `clean-merge-${target.slice(0, 12)}`, '--',
    'node', path.join(__dirname, '..', 'protocol-handoff.cjs'), 'record-clean-merge', '--root', root, '--line', line],
  { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60000, env: { ...process.env, PROTOCOL_NO_FULL_SUITE: '1' } });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.error || r.status !== 0) throw Error('MERGE-RECORD-START-REFUSED');
  process.stdout.write('MERGE-RECORD-PENDING: wait for EXIT childExitCode=0 before using the merge\n');
  return 0;
}
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) { try { process.exitCode = main(process.argv.slice(2)); } catch (e) { console.error(e.message); process.exitCode = 1; } }
module.exports = { main };
