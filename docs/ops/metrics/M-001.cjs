'use strict';
// Compatibility forwarding; implementation belongs to the installed kernel.
if (require.main === module && !require('../../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  const target = require.resolve('../../../.ai/bin/metrics/M-001.cjs');
  process.argv[1] = target;
  require('node:module').runMain(target);
} else {
  module.exports = require('../../../.ai/bin/metrics/M-001.cjs');
}
