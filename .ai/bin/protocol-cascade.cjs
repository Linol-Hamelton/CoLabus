#!/usr/bin/env node
'use strict';
// Installed entry point of the cascade. The product installs the cascade backend (tools/operator/cascade.cjs with its
// route, forecast and execution modules) as kernel-bound selection files; this entry delegates every command to it.
// A host without the backend refuses before loading anything, accepting a plan or writing a ledger. A backend refusal
// (an error carrying code and fix) prints that code and its lawful next step and exits 2.
const fs = require('node:fs');
const path = require('node:path');
const REFUSAL = 'CASCADE_UNAVAILABLE: project owner: keep cascade disabled; operator: provide a reviewed kernel release with the execution bundle inside the managed kernel namespace before retrying.';
const BACKEND = path.resolve(__dirname, '../../tools/operator/cascade.cjs');
function main(argv, emit = message => process.stderr.write(message + '\n'), out = line => process.stdout.write(line + '\n')) {
  if (!fs.existsSync(BACKEND)) {
    emit(REFUSAL);
    return 2;
  }
  const refused = e => {
    if (e && typeof e.code === 'string' && typeof e.fix === 'string') { emit(`${e.code}: ${e.fix}`); return 2; }
    throw e;
  };
  try { return Promise.resolve(require(BACKEND).main(argv, out)).then(code => (Number.isInteger(code) ? code : 0), refused); }
  catch (e) { return refused(e); }
}
if (require.main === module && !require('./lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) Promise.resolve(main(process.argv.slice(2))).then(code => { process.exitCode = code; });
module.exports = { main, REFUSAL, BACKEND };
