'use strict';
// Copied into the private command directory. No repository imports or models.
const crypto = require('node:crypto');
const fingerprint = failure => 'sha256:' + crypto.createHash('sha256').update(JSON.stringify({ code: failure.code, message: failure.message })).digest('hex');
function emit(error) {
  const failure = { code: error?.code || 'UNKNOWN', message: String(error?.message || 'unknown error') };
  process.stderr.write(`PLAN-ASSERT:${process.env.PLAN_ORACLE_NONCE}:${JSON.stringify(failure)}\n`);
}
if (process.env.PLAN_ORACLE_NONCE) process.on('uncaughtExceptionMonitor', emit);
// Node's test runner handles errors itself; consume its structured events rather
// than guessing from TAP text. Isolation is disabled; child processes stay denied.
module.exports = async function* reporter(events) {
  for await (const event of events) {
    if (event.type === 'test:fail' && event.data.details?.error?.failureType !== 'subtestsFailed') {
      const error = event.data.details?.error;
      emit(error?.cause || error);
    }
    if (['test:stdout', 'test:stderr'].includes(event.type)) yield event.data.message;
  }
};
module.exports.fingerprint = fingerprint;
