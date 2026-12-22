'use strict';
// Every terminal launch uses the canonical writer. Identity observations remain
// accounting facts; the advisory projection never treats a failed run as proof.
function writeCompletion(fields, options = {}) {
  const writer = options.writer || require('../../.ai/bin/launch-record.cjs');
  const failureClass = fields.failureClass || (fields.exitCode === 0 ? undefined : 'UNKNOWN');
  return writer.writeLaunchRecord({ ...fields, failureClass }, options);
}
module.exports = { writeCompletion };
