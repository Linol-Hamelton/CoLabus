'use strict';

// Keep the Claude entrypoint and exports compatible with existing installs.
const hooks = require('../../.ai/bin/protocol-hooks.cjs');
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) hooks.main();
module.exports = hooks;
