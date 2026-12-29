#!/usr/bin/env node
'use strict';
const path = require('node:path');
const { landingFacts, gitReader, BOUNDARY } = require('../lib/landing-facts.cjs');
function main(argv, say = console.log) {
  const allowed = new Set(['--repo', '--head', '--tree', '--base', '--farm-root', '--train']);
  const fields = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!allowed.has(argv[i]) || !argv[i + 1] || Object.hasOwn(fields, argv[i])) {
      say(BOUNDARY); say('REFUSED LANDING_ARGUMENTS_INVALID'); return 2;
    }
    fields[argv[i]] = argv[i + 1];
  }
  const root = path.resolve(fields['--repo'] || process.cwd());
  let train;
  if (fields['--train']) {
    try { train = gitReader(root).strict(['rev-parse', '--verify', '--end-of-options', fields['--train'] + '^{commit}']).trim(); }
    catch { say(BOUNDARY); say('REFUSED LANDING_ARGUMENTS_INVALID'); return 2; }
  }
  const result = landingFacts({ root, train, head: fields['--head'],
    tree: fields['--tree'], base: fields['--base'], farmRoot: fields['--farm-root'] });
  say(BOUNDARY);
  for (const row of result.decidingAttempts || []) say(`LANDING-DECIDING shard=${row.index + 1} job=${row.jobId} host=${row.host} attempt=${row.attempt} submittedAt=${row.submittedAt} finishedAt=${row.finishedAt} doneAt=${row.doneAt}`);
  say(JSON.stringify(result));
  return result.ok ? 0 : 1;
}
module.exports = { main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
