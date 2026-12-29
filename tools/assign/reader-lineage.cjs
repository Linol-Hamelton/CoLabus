'use strict';
const identity = require('../../.ai/bin/lib/model-identity.cjs');
// The wrapper owner is a protocol session (possibly host-qualified). Only
// fixed-family client sessions identify their operator without a model.
function operatorFamily(raw) {
  let owner;
  try { ({ owner } = require('../../.ai/bin/lib/owner-identity.cjs').parseOwnerIdentity(raw)); }
  catch { return 'UNKNOWN'; }
  const session = /^(claude|codex)-[a-f0-9]{16}$/.exec(owner);
  return session ? identity.declaredFamily(session[1] === 'codex' ? 'openai' : 'anthropic') : 'UNKNOWN';
}
// IDs, never model aliases, maker labels, role names or prose.
function families(value) {
  if (!Array.isArray(value) || !value.length || value.length > 32
    || value.some(f => typeof f !== 'string' || identity.declaredFamily(f) !== f)
    || new Set(value).size !== value.length) throw Error('author-families-invalid');
  return [...value].sort();
}
function declaration(text) {
  // Fenced examples, including an unterminated fence, never declare lineage.
  let fence = null;
  const prose = text.split(/\r?\n/).filter(line => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = null;
      return false;
    }
    const opener = marker || line.match(/^ {0,3}(?:[-+*]|[0-9]{1,9}[.)])[ \t]+(`{3,}|~{3,})(.*)$/);
    if (opener) { fence = opener[1]; return false; }
    return !/^(?:\s*>| {4}|\t)/.test(line);
  }).join('\n');
  const lines = [...prose.matchAll(/^[ \t]*(?:-[ \t]*)?Author-Families:[ \t]*([^\r\n]*)$/gm)];
  if (lines.length > 1) throw Error('author-families-duplicate');
  return lines.length ? families(lines[0][1].split(',').map(f => f.trim().replace(/^`|`$/g, ''))) : undefined;
}
// The structured landing source may supply a union over covered packages. An
// incomplete union is unknown; an absent author-family source adds no evidence.
function reconcile(declared, observed) {
  try {
    const stated = declared === undefined ? undefined : families(declared);
    const landed = observed?.length ? families([...new Set(observed)]) : undefined;
    if (stated && landed && JSON.stringify(stated) !== JSON.stringify(landed)) return { families: [], reason: 'author-families-disagree' };
    return { families: stated || landed || [], reason: stated ? 'author-families-declared' : landed ? 'author-families-observed' : 'author-families-missing' };
  } catch { return { families: [], reason: 'author-families-invalid' }; }
}
module.exports = { families, declaration, reconcile, operatorFamily };
