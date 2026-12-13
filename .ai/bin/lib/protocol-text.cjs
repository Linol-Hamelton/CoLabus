'use strict';
// Strict protocol text reading without loading validator scans or operator tooling.
const fs = require('node:fs');
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
function readProtocolText(full, report) {
  try {
    return strictUtf8.decode(fs.readFileSync(full));
  } catch {
    report('CM-24', 'FAIL', `cannot read UTF-8 text: ${full}`);
    return null;
  }
}
module.exports = { readProtocolText };
