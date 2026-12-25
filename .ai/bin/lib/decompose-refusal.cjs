'use strict';
// Strict canonical receipts. Authentication keys and publication belong to the supervisor.
const crypto = require('node:crypto');
const { canonicalJson, sha256 } = require('../accounting/lib/canon.cjs');
const { parseJsonUnique } = require('./text-safe.cjs');
const schema = require('./decompose-refusal.schema.json');
const HEX = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CODE = /^[A-Z][A-Z0-9_-]{0,79}$/;
const ROUTE = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9][A-Za-z0-9._/-]{0,127}(?::[a-z0-9-]{1,16})?$/;
const IDENTITY = Object.freeze(['launchId', 'child', 'contract', 'revision', 'seat', 'ordinal', 'supervisorId', 'root', 'route', 'preflightInputDigest']);
const proven = new WeakMap();
function fail(message) { throw Object.assign(new Error(message), { code: 'REFUSAL_INVALID' }); }
function strict(value, seen = new Set()) {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') {
    for (let i = 0; i < value.length; i++) {
      const n = value.charCodeAt(i);
      if (n >= 0xd800 && n <= 0xdbff) {
        const next = value.charCodeAt(++i);
        if (!(next >= 0xdc00 && next <= 0xdfff)) fail('lone surrogate');
      } else if (n >= 0xdc00 && n <= 0xdfff) fail('lone surrogate');
    }
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) || Object.is(value, -0)) fail('number outside strict JSON domain');
    return;
  }
  if (!value || typeof value !== 'object' || seen.has(value)) fail('non-JSON value or cycle');
  if (require('node:util').types.isProxy(value)) fail('exotic proxy');
  if (Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype)
      && !(Object.getPrototypeOf(value) === null && !Array.isArray(value))) fail('exotic object');
  seen.add(value);
  const keys = Reflect.ownKeys(value);
  if (keys.some(k => typeof k !== 'string')) fail('symbol key');
  for (const k of keys) {
    if (Array.isArray(value) && k === 'length') continue;
    if (Array.isArray(value) && (!/^(0|[1-9][0-9]*)$/.test(k) || Number(k) >= value.length)) fail('array property');
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (!d.enumerable || !Object.hasOwn(d, 'value')) fail('accessor or hidden property');
    strict(k); strict(d.value, seen);
  }
  if (Array.isArray(value) && keys.length !== value.length + 1) fail('sparse array');
  seen.delete(value);
}
function bytes(value, omit = []) { strict(value); return Buffer.from(canonicalJson(value, omit), 'utf8'); }
function parse(text) { const v = parseJsonUnique(text); strict(v); return v; }
function closed(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== keys.length || !keys.every(k => Object.hasOwn(value, k))) fail('closed schema');
}
function absolute(value) { return typeof value === 'string' && /^(?:[A-Za-z]:\/|\/)/.test(value) && !/[\u0000-\u001f\\]/.test(value) && !value.split('/').some(p => p === '.' || p === '..'); }
function identity(value) {
  for (const k of IDENTITY.filter(k => !['revision', 'ordinal'].includes(k))) if (typeof value[k] !== 'string') fail(k);
  for (const k of ['launchId', 'supervisorId']) if (!UUID.test(value[k])) fail(k);
  for (const k of ['child', 'seat']) if (!ID.test(value[k])) fail(k);
  for (const k of ['contract', 'preflightInputDigest']) if (!HEX.test(value[k])) fail(k);
  for (const k of ['revision', 'ordinal']) if (!Number.isSafeInteger(value[k]) || value[k] < 1) fail(k);
  if (value.revision > 9999 || value.seat.length < 3) fail('revision or seat');
  if (!absolute(value.root) || !ROUTE.test(value.route)) fail('root or route');
}
function snapshot(value) {
  strict(value);
  closed(value, ['head', 'root', 'registry', 'route', 'taskPins']);
  if (!/^[a-f0-9]{40}$/.test(value.head) || !absolute(value.root) || !ROUTE.test(value.route)) fail('snapshot identity');
  const pin = p => { closed(p, ['file', 'sha256']); if (!absolute(p.file) || !HEX.test(p.sha256)) fail('snapshot pin'); };
  pin(value.registry);
  if (!Array.isArray(value.taskPins) || !value.taskPins.length || value.taskPins.length > 32) fail('task pins');
  value.taskPins.forEach(pin);
  if (new Set(value.taskPins.map(p => p.file)).size !== value.taskPins.length) fail('duplicate task pin');
  return sha256(bytes(value));
}
function validate(value) {
  strict(value); closed(value, schema.required); identity(value);
  if (value.schema !== schema.properties.schema.const || value.issuer !== value.supervisorId
      || value.phase !== 'pre-client' || value.clientStarted !== false || value.spawnState !== 'not-requested'
      || !CODE.test(value.refusalCode)) fail('receipt phase or issuer');
  if (!HEX.test(value.receiptDigest) || !HEX.test(value.authTag)) fail('digest grammar');
  if (sha256(bytes(value, ['receiptDigest', 'authTag'])) !== value.receiptDigest) fail('receipt digest');
  return value;
}
function matches(receipt, start) { return IDENTITY.every(k => receipt[k] === start[k]); }
function sign(start, refusalCode, key) {
  const body = { schema: 'decompose-preclient-refusal/1', ...Object.fromEntries(IDENTITY.map(k => [k, start[k]])),
    issuer: start.supervisorId, phase: 'pre-client', clientStarted: false, spawnState: 'not-requested', refusalCode };
  const data = bytes(body);
  return validate({ ...body, receiptDigest: sha256(data), authTag: crypto.createHmac('sha256', key).update(data).digest('hex') });
}
function authenticate(receipt, start, input, key, phase) {
  validate(receipt);
  if (phase !== 'pre-client' || !matches(receipt, start) || snapshot(input) !== start.preflightInputDigest
      || input.root !== start.root || input.route !== start.route) fail('unbound receipt');
  const tag = crypto.createHmac('sha256', key).update(bytes(receipt, ['receiptDigest', 'authTag'])).digest();
  if (!crypto.timingSafeEqual(Buffer.from(receipt.authTag, 'hex'), tag)) fail('authentication');
  const proof = Object.freeze({});
  proven.set(proof, bytes(receipt).toString('utf8'));
  return proof;
}
function authorized(proof, receipt) {
  try { return proven.has(proof) && proven.get(proof) === bytes(receipt).toString('utf8'); } catch { return false; }
}
module.exports = { schema, IDENTITY, UUID, HEX, strict, bytes, parse, closed, absolute, identity, snapshot, validate, matches, sign, authenticate, authorized };
