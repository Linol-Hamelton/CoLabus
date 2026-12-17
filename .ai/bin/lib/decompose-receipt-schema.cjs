'use strict';
// Closed receipt carriers shared by source and installed consumers.
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const text = (pattern, maxLength) => ({ type: 'string', minLength: 1, maxLength, pattern });
const sha = text('^[0-9a-f]{64}$', 64), git = text('^[0-9a-f]{40}$', 40);
const id = text('^[a-z0-9][a-z0-9-]{2,47}$', 48);
const number = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const list = (items, minItems, maxItems) => ({ type: 'array', items, minItems, maxItems });
const pin = object({ owner: text('^[a-z][a-z0-9-]{2,127}$', 128),
  journal: text('^\\.ai/worklog/[a-z][a-z0-9-]+\\.md$', 160), entryHash: sha, treeDigest: sha,
  reviewPath: text('^docs/reviews/[A-Za-z0-9._/-]+\\.md$', 240) });
const evidence = object({ schema: { const: 'decompose-evidence-pins/1' }, documentHash: sha, receipts: list(pin, 1, 8) });
const accepted = object({ child: id, result: sha, acceptance: sha, commit: git });
const budget = object({ schema: { const: 'decompose-budget-receipt/2' }, parent: id, workHash: sha,
  approvalHash: sha, budgetHash: sha, recordHash: sha, state: { const: 'closed' },
  usage: object({ plannerStarts: number, writerAttempts: number, writerRounds: number, readerStarts: number,
    fixerStarts: number, tokens: number, minutes: number, peakConcurrency: number,
    children: list(object({ child: id, tokens: number, minutes: number }), 2, 8) }) });
const completion = object({ schema: { const: 'decompose-task-acceptance/2' }, parent: id, workHash: sha,
  recordHash: sha, approvalHash: sha, budgetReceipt: sha, accepted: list(accepted, 2, 8) });
module.exports = { evidence, budget, completion };
