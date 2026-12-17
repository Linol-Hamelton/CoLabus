'use strict';
const net = require('node:net');
const { fail } = require('./files.cjs');
const schema = require('../../docs/ops/local/exec-endpoints.schema.json');
const { validate } = require('../../.ai/bin/accounting/lib/schema-check.cjs');
const { parseJsonUnique } = require('../../.ai/bin/lib/text-safe.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const path = require('node:path');
function parse(doc) {
  // The closed JSON schema is shared by the reader and the documented registry.
  const errors = validate(schema, doc);
  if (errors.length) fail('invalid-registry');
  const ids = new Set();
  const hosts = new Map(), addresses = new Map();
  if (doc.endpoints.length > 256) fail('invalid-registry');
  for (const e of doc.endpoints) {
    const ip = e.address.split('.').map(Number);
    if (net.isIP(e.address) !== 4 || !(ip[0] === 127 || ip[0] === 10 || (ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31) || (ip[0] === 192 && ip[1] === 168)) || ids.has(e.id)) fail('invalid-registry');
    if (ip[0] !== 127 && e.authEnv === null) fail('invalid-registry');
    if ((hosts.has(e.host) && hosts.get(e.host) !== e.address) || (ip[0] !== 127 && addresses.has(e.address) && addresses.get(e.address) !== e.host)) fail('invalid-registry');
    hosts.set(e.host, e.address); addresses.set(e.address, e.host);
    ids.add(e.id);
    for (const t of [e.schedule.startUTC, e.schedule.endUTC]) if (!/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(t)) fail('invalid-registry');
  }
  return doc;
}
function load(file) {
  const root = path.dirname(path.resolve(file));
  const r = safe.readFileGuarded(root, path.resolve(file), { maxBytes: 200000 });
  if (!r.ok) fail('invalid-registry');
  return parse(parseJsonUnique(r.bytes.toString('utf8')));
}
function available(e, now = new Date()) {
  if (!e.enabled || e.released || !e.slots || !e.schedule.daysUTC.includes(now.getUTCDay())) return false;
  const t = now.getUTCHours() * 60 + now.getUTCMinutes();
  const minute = s => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
  const a = minute(e.schedule.startUTC), b = minute(e.schedule.endUTC);
  return a === b || (a < b ? t >= a && t < b : t >= a || t < b);
}
function choose(doc, { model, profile, now = new Date(), activeProfiles = {} } = {}) {
  return parse(doc).endpoints.filter(e => !doc.endpoints.some(other => other.host === e.host && other.released) && available(e, now) && (!model || e.model === model) && (!profile || e.profile === profile))
    .sort((a, b) => Number(activeProfiles[`${b.address}:${b.port}`] === b.profile) - Number(activeProfiles[`${a.address}:${a.port}`] === a.profile) || a.id.localeCompare(b.id))[0] || null;
}
// Ports and aliases on one physical host share the same reservation identity.
function resources(endpoint) {
  return ['host:' + endpoint.host, 'address:' + endpoint.address];
}
async function probe(endpoint, { timeoutS = 15, env = process.env } = {}) {
  let lease, result;
  try {
    lease = require('./host-lease.cjs').acquire(endpoint, {task:'readiness-probe'});
    const response = await require('./local.cjs').chat(endpoint, {model:endpoint.model,
      messages:[{role:'user',content:'Reply OK.'}],max_tokens:1,stream:false}, {timeoutMs:timeoutS*1000,env});
    result = !response.error && response.body?.model === endpoint.model ? {ok:true} : {ok:false,reason:response.error || 'model-mismatch'};
  } catch(e) { result = {ok:false,reason:e.code || 'lease-error'}; }
  finally { if(lease) { try { lease.release(); } catch { result = {ok:false,reason:'lease-error'}; } } }
  return result;
}
module.exports = { parse, load, available, choose, resources, probe };
