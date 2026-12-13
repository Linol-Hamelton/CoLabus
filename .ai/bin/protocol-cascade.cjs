#!/usr/bin/env node
'use strict';
// Installed entry point: the optional execution bundle is not installed into
// host-owned directories. Refuse before loading backends or accepting a plan.
const REFUSAL = 'CASCADE_UNAVAILABLE: project owner: keep cascade disabled; operator: provide a reviewed kernel release with the execution bundle inside the managed kernel namespace before retrying.';
function main(_argv, emit = message => process.stderr.write(message + '\n')) {
  emit(REFUSAL);
  return 2;
}
if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main, REFUSAL };
