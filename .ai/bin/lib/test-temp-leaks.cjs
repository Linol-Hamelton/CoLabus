'use strict';
// Read-only diagnostic: directory deltas can overlap another file or another
// suite, so the file completing this window is a candidate owner, not proof.
const fs = require('node:fs');
const path = require('node:path');
const runTemp = require('./run-temp.cjs');
const testTemp = require('../../../docs/ops/lib/test-tmp.cjs');
const PREFIXES = ['farm-deploy-fixture-', runTemp.PREFIX, testTemp.ROOT_PREFIX];

function snapshot(roots, io = fs) {
  const dirs = new Set(), unreadable = [];
  for (const root of new Set(roots.filter(Boolean).map(p => path.resolve(p)))) {
    let entries;
    try { entries = io.readdirSync(root, { withFileTypes: true }); }
    catch { unreadable.push(root); continue; }
    for (const entry of entries) {
      if (PREFIXES.some(prefix => entry.name.startsWith(prefix)) && entry.isDirectory() && !entry.isSymbolicLink()) dirs.add(path.join(root, entry.name));
    }
  }
  return { dirs, unreadable };
}

function watch({ roots, io = fs, say = line => process.stderr.write(line + '\n') }) {
  let previous = snapshot(roots, io);
  const settled = new Set();
  return event => {
    const d = event?.data;
    if (event?.type !== 'test:complete' || d?.nesting !== 0 ||
        typeof d.file !== 'string' || !/\.test\.cjs$/.test(d.file) ||
        !/\.test\.cjs$/.test(String(d.name || '')) || settled.has(d.file)) return;
    settled.add(d.file);
    const current = snapshot(roots, io);
    for (const dir of current.dirs) {
      // A root unreadable at baseline has no known before-state. Never call
      // its existing contents a new leak when access is restored.
      if (!previous.dirs.has(dir) && !previous.unreadable.includes(path.dirname(dir))) {
        say(`[test-temp] WARNING candidate-file=${JSON.stringify(d.file)} new-dir=${JSON.stringify(dir)} attribution=completion-window`);
      }
    }
    previous = current;
  };
}
module.exports = { snapshot, watch };
