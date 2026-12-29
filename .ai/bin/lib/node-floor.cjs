'use strict';
// Check the minimum Node runtime and print its executable path for shell launchers.
const NODE_FLOOR = 24;
const NODE_MODE = 'refuse';

// Keep this function self-contained for embedding in the worker.
function nodeRefusal(version, options = {}) {
  const m = typeof version === 'string' ? /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version) : null;
  const want = options.want === undefined ? String(NODE_FLOOR) : options.want;
  const parts = typeof want === 'string' && /^\d+(\.\d+)*$/.test(want) ? want.split('.') : null;
  if (m && Number(m[1]) >= NODE_FLOOR && parts) {
    for (let i = 0; i < parts.length; i++) {
      const actual = Number(m[i + 1] || 0);
      if (actual > Number(parts[i])) return null;
      if (actual < Number(parts[i])) break;
      if (i === parts.length - 1) return null;
    }
  }
  const shown = (version !== null && typeof version === 'object') || typeof version === 'function' || typeof version === 'symbol'
    ? `(${typeof version})` : String(version);
  const next = options.next || 'and run this command with it';
  const minimum = parts && Number(parts[0]) >= NODE_FLOOR ? want : NODE_FLOOR;
  return `node-below-floor ${shown} (NODE24-HEALTH: install Node ${minimum} or newer ${next})`;
}

// Only entries that raised their minimum can fall back to their previous floor.
function entryRefusal(version, previous) {
  const problem = nodeRefusal(version);
  if (problem && NODE_MODE === 'warn' && (previous === null ||
      (typeof version === 'string' && /^v\d+\./.test(version) && Number(version.slice(1).split('.')[0]) >= previous))) {
    console.error(`WARN ${problem}`);
    return null;
  }
  return problem;
}

module.exports = { NODE_FLOOR, NODE_MODE, nodeRefusal, entryRefusal };
if (require.main === module &&
    (process.argv.length === 2 || !require('./command-help.cjs').cliHelp(__filename, process.argv.slice(2)))) {
  const problem = entryRefusal(process.version, 22);
  if (problem) {
    console.error(problem);
    process.exitCode = 1;
  } else console.log(process.execPath);
}
