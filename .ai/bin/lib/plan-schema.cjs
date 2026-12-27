'use strict';
// Closed JSON Schema objects are also the source of the dependency-free validator.
const text = { type: 'string', minLength: 1, maxLength: 16000, pattern: '\\S' };
const id = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,79}$' };
const list = (items, minItems = 0, maxItems = 10000) => ({ type: 'array', items, minItems, maxItems, uniqueItems: true });
const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
const integer = (minimum = 0, maximum = 1000000000) => ({ type: 'integer', minimum, maximum });
const hash = { type: 'string', pattern: '^sha256:[a-f0-9]{64}$' };
const revision = { type: 'string', pattern: '^[a-f0-9]{40}$' };
const budget = { ...object({ tokens: integer(1), calls: integer(1), minutes: integer(1, 1000000), attempts: integer(1, 1000) }),
  required: ['minutes'], anyOf: [{ required: ['tokens'] }, { required: ['calls'] }] };
const allocation = { ...budget, properties:{...budget.properties,tokens:integer(),calls:integer(),minutes:integer(0,1000000)} };
const argv = { ...list({ type: 'string', minLength: 1, maxLength: 4096, pattern: '^[^\\x00-\\x1f\\x7f]+$' }, 2, 128), uniqueItems: false };
const file = { type: 'string', minLength: 1, maxLength: 512 };
const KINDS = ['code-fix', 'code-new', 'test', 'docs', 'review', 'scout', 'classify', 'integrate', 'plan', 'check'];
const control = object({ code: { const: 'ERR_ASSERTION' }, message: text, argv });
control.required = ['code', 'message'];
const hashes = { type: 'object', additionalProperties: hash, required: [], properties: {} };
const executors = require('./check-executors.cjs');
const check = object({ id, mode: { enum: ['fix', 'invariant', 'answer', 'generate'] }, runner: { enum: executors.runners }, executor: { enum: executors.profileIds },
  argv, timeoutS: { type: 'number', minimum: 0.001, maximum: 600 }, negativeControl: control, positiveControl: text, protectedHashes: hashes });
check.required = check.required.filter(k => k !== 'executor');
const CARD_SCHEMA = { $schema: 'https://json-schema.org/draft/2020-12/schema', ...object({
  schema: { const: 'mt/1' }, id, parent: id,
  role: { enum: ['whole', 'check', 'leaf', 'integration', 'repair'] }, kind: { enum: KINDS },
  outputKind: { enum: ['patch', 'answer', 'artifact'] }, goal: text, brief: text, base: revision,
  requirementIds: list(id, 1), inputs: list(object({ ref: file, hash, contract: text })),
  outputs: list(object({ ref: file, contract: text, consumer: id })),
  writeScope: list(file, 0, 1000), readHints: list(file, 0, 64), protected: list(file, 1, 100),
  acceptance: list(check, 1, 100), holdout: list(check, 0, 100),
  verification_pending: { const: true },
  risk: { enum: ['R0', 'R1', 'R2', 'R3'] }, budget, deps: list(id), workHash: hash, inputsHash: hash,
}) };
// Only generated split drafts carry this flag. It can never authorize dispatch.
CARD_SCHEMA.required = CARD_SCHEMA.required.filter(k => !['verification_pending', 'brief'].includes(k));
CARD_SCHEMA.allOf = [
  { if:{properties:{outputKind:{const:'patch'}}}, then:{properties:{writeScope:list(file,1,1000)}} },
  { if:{properties:{role:{enum:['whole','check','leaf','repair']}}}, then:{properties:{writeScope:list(file,0,3)}} },
];
const PLAN_SCHEMA = { $schema: CARD_SCHEMA.$schema, ...object({
  schema: { const: 'plan/1' }, id, parent:id, baseTree: revision,
  mode:{enum:['whole','split']}, wholeAlternative:text, splitReason:text,
  completion:object({class:{type:'string',pattern:'^[a-z][a-zA-Z0-9-]{0,80}$'}, project:text,
    tier:{type:'string',pattern:'^T[1-9]$'}, reason:text,
    wholeSeconds:{anyOf:[{type:'number',minimum:0},{const:null}]},
    splitSeconds:{anyOf:[{type:'number',minimum:0},{const:null}]} }),
  requirements: list(id, 1), nodes: list(CARD_SCHEMA, 1, 1000), generated: list(file),
  edges:list(object({producer:id,consumer:id,artifact:file,schemaHash:hash})),
  coverage:list(object({requirement:id,node:id,check:id})), waves:list(list(id,1),1),
  integrationNode: {...CARD_SCHEMA,properties:{...CARD_SCHEMA.properties,role:{const:'integration'}}}, budget:object({children:allocation,verification:allocation,assembly:allocation,repair:allocation}),
  workHash:hash, planHash:hash, approval:{anyOf:[{const:null},{type:'object',properties:{},additionalProperties:true,required:[]}]},
}) };
PLAN_SCHEMA.required = PLAN_SCHEMA.required.filter(k => k !== 'completion');
function schemaErrors(value, schema, field = 'plan', errors = []) {
  const bad = reason => errors.push({ rule: 'schema', field, reason });
  if (schema.anyOf && !schema.anyOf.some(s => schemaErrors(value, s, field, []).length === 0)) bad('expected one permitted alternative');
  for (const part of schema.allOf || []) schemaErrors(value,part,field,errors);
  if (schema.if) schemaErrors(value,schemaErrors(value,schema.if,field,[]).length === 0 ? schema.then || {} : schema.else || {},field,errors);
  if (Object.hasOwn(schema, 'const') && value !== schema.const) bad(`expected ${schema.const}`);
  if (schema.enum && !schema.enum.includes(value)) bad(`expected one of ${schema.enum.join(',')}`);
  if (schema.type === 'object' || schema.properties || schema.required) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { bad('expected object'); return errors; }
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) errors.push({ rule: 'schema', field: `${field}.${key}`, reason: 'required field missing' });
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(schema.properties || {}, key)) {
        if (schema.additionalProperties && typeof schema.additionalProperties === 'object') { schemaErrors(value[key], schema.additionalProperties, `${field}.${key}`, errors); continue; }
        if (schema.additionalProperties !== false) continue;
        const unknown = (v, f) => {
          errors.push({ rule: 'schema', field: f, reason: 'unknown field' });
          if (v && typeof v === 'object' && !Array.isArray(v)) for (const k of Object.keys(v)) unknown(v[k], `${f}.${k}`);
        };
        unknown(value[key], `${field}.${key}`);
      }
      else schemaErrors(value[key], schema.properties[key], `${field}.${key}`, errors);
    }
  } else if (schema.type === 'array') {
    if (!Array.isArray(value)) { bad('expected array'); return errors; }
    if (value.length < schema.minItems || value.length > schema.maxItems) bad(`expected ${schema.minItems}..${schema.maxItems} items`);
    if (schema.uniqueItems && new Set(value.map(v => JSON.stringify(v))).size !== value.length) bad('duplicate items');
    value.forEach((v, i) => schemaErrors(v, schema.items, `${field}[${i}]`, errors));
  } else if (schema.type === 'string') {
    if (typeof value !== 'string') { bad('expected string'); return errors; }
    if (schema.minLength && [...value].length < schema.minLength) bad('empty string');
    if (schema.maxLength && [...value].length > schema.maxLength) bad('string too long');
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) bad('string does not match required pattern');
  } else if (schema.type === 'integer' && (!Number.isSafeInteger(value) || value < schema.minimum || value > schema.maximum)) bad(`expected integer ${schema.minimum}..${schema.maximum}`);
  else if (schema.type === 'number' && (!Number.isFinite(value) || value < schema.minimum || value > schema.maximum)) bad(`expected number ${schema.minimum}..${schema.maximum}`);
  return errors;
}
module.exports = { CARD_SCHEMA, PLAN_SCHEMA, KINDS, schemaErrors };
