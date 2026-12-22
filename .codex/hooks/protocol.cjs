'use strict';

// Contract: https://learn.chatgpt.com/docs/hooks
const hooks = require('../../.ai/bin/protocol-hooks.cjs');
function main() { hooks.main('codex'); }
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) main();
module.exports = { main };
