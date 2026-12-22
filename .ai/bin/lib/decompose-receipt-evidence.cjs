'use strict';
// Bind receipt pins to the existing handoff verifier, never to stdout or a marker.
const path = require('node:path');
const handoff = require('../protocol-handoff.cjs');
const candidate = require('../protocol-handoff/candidate.cjs');
const safe = require('./path-safe.cjs');
function verifier(root, authorizeReader) {
  return (document, pin) => {
    try {
      if (typeof authorizeReader !== 'function' || authorizeReader(document, pin) !== true) return false;
      if (pin.journal !== '.ai/worklog/' + pin.owner + '.md') return false;
      const file = safe.readFileGuarded(root, pin.journal, { maxBytes: 1048576 });
      if (!file.ok) return false;
      const evidence = handoff.readEvidence(path.resolve(root, pin.journal));
      const state = evidence && candidate.receiptState(root, evidence);
      const commit = document.rerun?.commit || document.head;
      // Only immutable candidate receipts can prove a historical child commit.
      if (!state || state.commit !== commit || state.digest !== 'sha256:' + pin.treeDigest) return false;
      const checked = handoff.checkOwnerReceipt(root, pin.owner, { journalPath: path.resolve(root, pin.journal),
        reviewPath: pin.reviewPath, state, deep: true });
      return checked.ok && checked.evidence.entry === 'sha256:' + pin.entryHash &&
        checked.evidence.digest === 'sha256:' + pin.treeDigest;
    } catch { return false; }
  };
}
module.exports = { verifier };
