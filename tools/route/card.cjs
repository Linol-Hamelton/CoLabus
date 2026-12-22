'use strict';
// Read only the routing projection of the plan card; the planner owns full validation.
const { KINDS, assertCard } = require('../../.ai/bin/lib/plan-contract.cjs');
const token = s => typeof s === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(s);
function identity(card) {
  assertCard(card);
  const {id,parent,budget,workHash,inputsHash,deps,...meaning}=card;
  meaning.outputs=meaning.outputs.map(({consumer,...output})=>output);
  return require('../../.ai/bin/lib/plan-contract.cjs').digest(meaning);
}
function readCard(card, context) {
  assertCard(card, context);
  return { schema: card.schema, id: card.id, kind: card.kind, risk: card.risk,
    workHash: card.workHash, parent: card.parent, role: card.role, outputKind: card.outputKind,
    sizeBucket: card.writeScope.length <= 1 ? 'S' : 'M', budget: { ...card.budget } };
}
module.exports = { readCard, KINDS, token, identity };
