'use strict';
// One author-facing line. A derived count alone does not determine refusal;
// uncovered gate facts do, together with failed routine checks.
const sheet = require('./machine-sheet.cjs');
function main(argv, out = s => process.stdout.write(`${s}\n`), deps = {}) {
  try {
    const options = sheet.parse(argv);
    if (options.json) throw Error('USAGE');
    const r = (deps.build || sheet.build)({ ...options, gate: true });
    out(`${r.ok ? 'CLEAN' : 'REFUSED'} ${r.branch} ${r.head.slice(0, 8)} count=${r.refused.length} sheet=${r.file}`);
    return r.ok ? 0 : 1;
  } catch (e) {
    out(`REFUSED count=1 sheet=unavailable fact=${e.message === 'USAGE' ? 'USAGE' : 'P-MACHINE-SHEET-EXEC'}`);
    return 1;
  }
}
module.exports = { main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
