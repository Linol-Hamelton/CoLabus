'use strict';
// The host declaration of the local model endpoints (local-endpoints/1): a
// durable file the host owner writes outside every tracked corpus, read here
// through one closed parser. The refusals come in the order of the local gate,
// the first one met is the answer:
//   LOCAL_INPUT            the file or its content is not the closed format
//   LOCAL_HOST_UNDECLARED  no declaration of this host owner is in force here
//   LOCAL_ENDPOINT_DENIED  an endpoint address is not one the owner allows
// An endpoint is plain HTTP on the isolated LAN only: an explicitly declared
// literal private IPv4 address and port with the path /v1, on a host the owner
// named, with a pinned control endpoint on the same address; no DNS name, no
// userinfo, query or fragment, and never a redirect.
// A declaration is not a route that answers. Every endpoint stays disabled until
// the local gate (served-model proof, resource lease) exists: the enabled flag of
// the file alone never makes an endpoint launchable.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const identity = require('../../.ai/bin/lib/model-identity.cjs');
const schemaCheck = require('../../.ai/bin/accounting/lib/schema-check.cjs');
const realPath = require('../../.ai/bin/lib/real-path.cjs');

const SCHEMA = 'local-endpoints/1';
const SCHEMA_DOC = require('../../docs/ops/local/endpoints.schema.json');
const CODES = Object.freeze(['LOCAL_INPUT', 'LOCAL_HOST_UNDECLARED', 'LOCAL_ENDPOINT_DENIED']);
// The owner act that names the hosts allowed local routes over plain HTTP on the
// isolated LAN. A tree without it names no host, so no endpoint address passes.
const LAN_HOSTS_FILE = 'docs/ops/local/lan-hosts.json';
const MAX_BYTES = 1024 * 1024;
const MAX_ENDPOINTS = 64;
// The default life of a new declaration: the owner renews it, nothing carries it forward.
const DEFAULT_DAYS = 30;
const FETCH_OPTIONS = Object.freeze({ redirect: 'error' });
// One closed decoder for every file this module reads.
const DECODE = Object.freeze({ bom: 'refuse', invisible: 'refuse', crlf: 'refuse', finalNewline: 'report' });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9][0-9]|[0-9])';
const PORT = '(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3})';
const INFERENCE_URL = new RegExp(`^http://(${OCTET}(?:\\.${OCTET}){3}):(${PORT})/v1$`);
const CONTROL_URL = new RegExp(`^http://(${OCTET}(?:\\.${OCTET}){3}):(${PORT})(/[a-z0-9][a-z0-9/_-]{0,63})?$`);

const fail = (code, detail) => { throw Object.assign(new Error(`${code}: ${detail}`), { code, detail }); };
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const timeOf = v => (typeof v === 'string' && ISO.test(v) && Number.isFinite(Date.parse(v)) ? Date.parse(v) : NaN);

// The build key of an endpoint: every component that changes what the engine
// serves. A change of any one gives a new key, so no old measurement or score
// follows a rebuilt model.
function buildKeyOf(e) {
  return sha(JSON.stringify([e.weightsSha256, e.engineVersion, e.quantisation, e.templateSha256, e.contextTokens, e.offloadConfigSha256]));
}

// A private IPv4 address of the LAN (10/8, 172.16/12, 192.168/16). Loopback,
// link-local, public and every other range is not the isolated LAN.
function lanAddress(ip) {
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
// The address problem of one declared URL, or null. The named problems come
// before the grammar so a refusal says what was wrong.
function urlProblem(value, grammar) {
  if (typeof value !== 'string') return 'url-not-text';
  if (!/^http:\/\//.test(value)) return /^https?:/i.test(value) ? 'url-scheme' : 'url-not-http';
  const rest = value.slice('http://'.length);
  if (rest.includes('@')) return 'url-userinfo';
  if (rest.includes('?')) return 'url-query';
  if (rest.includes('#')) return 'url-fragment';
  const m = grammar.exec(value);
  if (!m) return /^[0-9.]+(?::|\/|$)/.test(rest) ? 'url-address-or-path' : 'url-not-literal-ip';
  if (!lanAddress(m[1])) return 'url-not-lan';
  return null;
}

// The bytes of a declaration file at an absolute path. The file is the host
// owner's: absent, a link, a hard link, or inside a Git work tree (a tracked
// corpus, this project's or another's) it is not a declaration of this host.
// The real path comes from the kernel helper: on a volume without a Mount
// Manager name (a RAM disk) the native call throws for every path, and the walk
// of the helper refuses a link on the way (declaration-link); any other real-path
// refusal leaves no provable file (declaration-missing).
function readFile(file) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.length > 400) fail('LOCAL_INPUT', 'declaration-path');
  const resolved = path.resolve(file);
  let st;
  try { st = fs.lstatSync(resolved); } catch { fail('LOCAL_HOST_UNDECLARED', 'declaration-missing'); }
  if (st.isSymbolicLink()) fail('LOCAL_HOST_UNDECLARED', 'declaration-link');
  if (!st.isFile()) fail('LOCAL_HOST_UNDECLARED', 'declaration-not-file');
  if (st.nlink > 1) fail('LOCAL_HOST_UNDECLARED', 'declaration-hardlink');
  let real;
  try { real = realPath.realPathSync(resolved); } catch (e) { fail('LOCAL_HOST_UNDECLARED', e && e.code === 'EREALPATH_LINK' ? 'declaration-link' : 'declaration-missing'); }
  const same = process.platform === 'win32' ? real.toLowerCase() === resolved.toLowerCase() : real === resolved;
  if (!same) fail('LOCAL_HOST_UNDECLARED', 'declaration-link');
  for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) fail('LOCAL_HOST_UNDECLARED', 'declaration-in-repository');
    if (path.dirname(dir) === dir) break;
  }
  if (st.size > MAX_BYTES) fail('LOCAL_INPUT', 'oversize');
  return fs.readFileSync(resolved);
}

// The document of declaration bytes: UTF-8 without a byte order mark, LF, no
// invisible character, no key twice in one object, the closed schema.
function parse(bytes) {
  if (!Buffer.isBuffer(bytes)) fail('LOCAL_INPUT', 'not-bytes');
  if (bytes.length > MAX_BYTES) fail('LOCAL_INPUT', 'oversize');
  const decoded = text.decode(bytes, DECODE);
  if (!decoded.ok) fail('LOCAL_INPUT', 'encoding');
  let doc;
  try { doc = text.parseJsonUnique(decoded.text); } catch (e) { fail('LOCAL_INPUT', e.code === 'JSON_DUPLICATE_KEY' ? 'duplicate-key' : 'json'); }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) fail('LOCAL_INPUT', 'not-object');
  if (doc.schema !== SCHEMA) fail('LOCAL_INPUT', 'schema-version');
  const problems = schemaCheck.validate(SCHEMA_DOC, doc, 'declaration');
  if (problems.length) fail('LOCAL_INPUT', `schema ${problems[0]}`);
  shape(doc);
  return doc;
}
// The closed rules the schema subset cannot state.
function shape(doc) {
  const declaredAt = timeOf(doc.declaredAt), expiresAt = timeOf(doc.expiresAt);
  if (!Number.isFinite(declaredAt) || !Number.isFinite(expiresAt) || expiresAt <= declaredAt) fail('LOCAL_INPUT', 'declaration-time');
  if (doc.endpoints.length > MAX_ENDPOINTS) fail('LOCAL_INPUT', 'too-many-endpoints');
  const ids = new Set();
  for (const e of doc.endpoints) {
    if (ids.has(e.id)) fail('LOCAL_INPUT', `duplicate-endpoint ${e.id}`);
    ids.add(e.id);
    if (e.buildKey !== buildKeyOf(e)) fail('LOCAL_INPUT', `build-key ${e.id}`);
    if (identity.declaredFamily(e.model.family) !== e.model.family) fail('LOCAL_INPUT', `family ${e.id}`);
    const uuids = e.cards.map(c => c.uuid);
    if (e.cards.length < 1 || e.cards.length > 8 || new Set(uuids).size !== uuids.length) fail('LOCAL_INPUT', `cards ${e.id}`);
    if (e.verifiedContextTokens !== null && e.verifiedContextTokens > e.contextTokens) fail('LOCAL_INPUT', `verified-context ${e.id}`);
    const m = e.measurement;
    for (const k of ['inputTokens', 'outputTokens', 'promptTokensPerSecond', 'decodeTokensPerSecond', 'ttftMs', 'peakRamBytes', 'peakVramBytes']) {
      if (m[k] !== null && !(Number.isFinite(m[k]) && m[k] >= 0)) fail('LOCAL_INPUT', `measurement ${e.id}.${k}`);
    }
    if ((m.at === null) !== (m.expiresAt === null)) fail('LOCAL_INPUT', `measurement-time ${e.id}`);
    if (m.at !== null && !(timeOf(m.at) < timeOf(m.expiresAt))) fail('LOCAL_INPUT', `measurement-time ${e.id}`);
  }
}

// The declaration in force for this host owner at now (epoch ms).
function inForce(doc, { now, owner }) {
  if (typeof owner !== 'string' || !owner) fail('LOCAL_INPUT', 'owner');
  if (!Number.isFinite(now)) fail('LOCAL_INPUT', 'clock');
  if (doc.declaredBy !== owner) fail('LOCAL_HOST_UNDECLARED', 'declaration-owner');
  if (timeOf(doc.declaredAt) > now) fail('LOCAL_HOST_UNDECLARED', 'declaration-future');
  if (now >= timeOf(doc.expiresAt)) fail('LOCAL_HOST_UNDECLARED', 'declaration-expired');
  return doc;
}

// Every endpoint address is the owner's LAN rule: a named host, a literal
// private address and port with /v1, the control endpoint on the same address,
// one address per host and one host per address, one endpoint per address and port.
function addresses(doc, lanHosts = namedHosts()) {
  const hostIp = new Map(), ipHost = new Map(), bound = new Set();
  for (const e of doc.endpoints) {
    const deny = detail => fail('LOCAL_ENDPOINT_DENIED', `${detail} ${e.id}`);
    if (!lanHosts.includes(e.host)) deny('host-not-named');
    const problem = urlProblem(e.url, INFERENCE_URL);
    if (problem) deny(problem);
    const controlProblem = urlProblem(e.controlUrl, CONTROL_URL);
    if (controlProblem) deny(`control-${controlProblem}`);
    const [, ip, port] = INFERENCE_URL.exec(e.url);
    if (CONTROL_URL.exec(e.controlUrl)[1] !== ip) deny('control-other-address');
    if (hostIp.has(e.host) && hostIp.get(e.host) !== ip) deny('host-two-addresses');
    if (ipHost.has(ip) && ipHost.get(ip) !== e.host) deny('address-two-hosts');
    if (bound.has(`${ip}:${port}`)) deny('address-port-twice');
    hostIp.set(e.host, ip); ipHost.set(ip, e.host); bound.add(`${ip}:${port}`);
  }
  return doc;
}

// The named hosts of a tree (default: this one), read through the same closed
// decoder: { schema, declaredBy, declaredAt, hosts }, every host a host name.
function namedHosts(root = path.resolve(__dirname, '../..')) {
  const file = path.join(root, LAN_HOSTS_FILE);
  let st;
  try { st = fs.lstatSync(file); } catch { return Object.freeze([]); }
  const bad = () => fail('LOCAL_INPUT', 'lan-hosts');
  if (!st.isFile() || st.nlink > 1 || st.size > 64 * 1024) bad();
  let doc;
  try {
    const act = text.decode(fs.readFileSync(file), DECODE);
    doc = act.ok ? text.parseJsonUnique(act.text) : null;
  } catch { doc = null; }
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).sort().join() !== 'declaredAt,declaredBy,hosts,schema'
      || doc.schema !== 'local-lan-hosts/1' || typeof doc.declaredBy !== 'string' || !doc.declaredBy.trim() || !Number.isFinite(timeOf(doc.declaredAt))
      || !Array.isArray(doc.hosts) || doc.hosts.length > 64 || doc.hosts.some(h => typeof h !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(h))
      || new Set(doc.hosts).size !== doc.hosts.length) bad();
  return Object.freeze([...doc.hosts]);
}

// The declaration of a file as the local gate reads it, in gate order.
function load(file, { now = Date.now(), owner, lanHosts = namedHosts() } = {}) {
  const bytes = readFile(file);
  const doc = parse(bytes);
  inForce(doc, { now, owner });
  addresses(doc, lanHosts);
  return { doc, sha256: sha(bytes) };
}
// One answer of an endpoint: never a redirect, never another address.
function responseAllowed(endpoint, response) {
  if (!response || response.redirected === true || response.url !== endpoint.url && !String(response.url || '').startsWith(`${endpoint.url}/`)
      || Number.isInteger(response.status) && response.status >= 300 && response.status < 400) fail('LOCAL_ENDPOINT_DENIED', `redirect ${endpoint.id}`);
  return true;
}
// The state of an endpoint. Until the local gate exists every declared endpoint is disabled.
function endpointState() { return 'disabled'; }
// A route to a local endpoint, by the model its client is given: the Kilo model
// local-<endpointId>/<buildKey> or the canonical local/<buildKey>, whatever the
// client and the case. Such a route is assignable only through the local gate.
const LOCAL_MODEL = /^\s*local(?:-[a-z0-9][a-z0-9-]*)?\//i;
function isLocalRoute(route) { return !!route && typeof route.model === 'string' && LOCAL_MODEL.test(route.model); }

// The local rows of route-catalog/2. The id is the hash of the endpoint, the
// build and the client; the catalog names the inventory digest, never an address.
const localRouteId = (endpointId, buildKey, client = 'kilo') => 'lr-' + sha(JSON.stringify([endpointId, buildKey, client])).slice(0, 40);
function catalogRows(doc) {
  return doc.endpoints.map(e => ({ id: localRouteId(e.id, e.buildKey), list: 'local', line: 0, client: 'kilo', provider: `local-${e.id}`,
    model: e.buildKey, effort: null, effortPass: 'none', group: `local-${e.id}`, routeKind: 'local-endpoint', billing: 'local',
    family: e.model.family, endpointId: e.id, buildKey: e.buildKey }));
}
// The sub-route mapping of each endpoint (the routes rows of assign-route-limits/1):
// one provider pool per endpoint inside the Kilo client pool.
function limitRoutes(doc) {
  return Object.fromEntries(doc.endpoints.map(e => [`local-${e.id}`, { client: 'kilo', provider: `local-${e.id}` }]));
}
// The seat policy rows the host owner fills: the cap is the endpoint's own seat
// cap, the owner act fields stay empty until the owner declares them.
function seatPolicyTemplate(doc) {
  return { routes: Object.fromEntries(doc.endpoints.map(e => [`local-${e.id}`,
    { client: 'kilo', provider: `local-${e.id}`, cap: e.seatCap, declaredBy: null, declaredAt: null }])) };
}

// A portable sample: the header of a declaration without any endpoint or address.
function sample({ owner, now }) {
  const at = new Date(now);
  return { schema: SCHEMA, revision: 1, declaredBy: owner, declaredAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + DEFAULT_DAYS * 864e5).toISOString(), endpoints: [] };
}
// The host owner's explicit init: an exclusive create of a new sample; an
// existing file is never rewritten or repaired, a dry run writes nothing.
function init(file, { owner, now = Date.now(), dryRun = false }) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) fail('LOCAL_INPUT', 'declaration-path');
  if (typeof owner !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]{0,79}$/.test(owner)) fail('LOCAL_INPUT', 'owner');
  const body = `${JSON.stringify(sample({ owner, now }), null, 2)}\n`;
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) fail('LOCAL_HOST_UNDECLARED', 'declaration-in-repository');
    if (path.dirname(dir) === dir) break;
  }
  if (dryRun) {
    if (fs.existsSync(file)) fail('LOCAL_HOST_UNDECLARED', 'declaration-exists');
    return { written: false, body };
  }
  let fd;
  try { fd = fs.openSync(file, 'wx'); } catch { fail('LOCAL_HOST_UNDECLARED', 'declaration-exists'); }
  try { fs.writeSync(fd, body); } finally { fs.closeSync(fd); }
  return { written: true, body };
}

function main(argv, out = process.stdout) {
  const [command, ...rest] = argv;
  const opts = {};
  const allowed = { check: ['--file', '--owner'], rows: ['--file', '--owner'], init: ['--file', '--owner', '--dry-run'] }[command];
  const usage = () => { out.write('Usage: local-endpoints.cjs check|rows --file ABS --owner NAME | init --file ABS --owner NAME [--dry-run]\n'); return 2; };
  if (!allowed) return usage();
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (!allowed.includes(flag) || Object.hasOwn(opts, flag)) return usage();
    if (flag === '--dry-run') { opts[flag] = true; continue; }
    if (i + 1 >= rest.length || rest[i + 1].startsWith('--')) return usage();
    opts[flag] = rest[++i];
  }
  if (!opts['--file'] || !opts['--owner']) return usage();
  try {
    if (command === 'init') {
      const r = init(opts['--file'], { owner: opts['--owner'], dryRun: opts['--dry-run'] === true });
      out.write(r.written ? 'LOCAL-ENDPOINTS INIT written\n' : `LOCAL-ENDPOINTS INIT dry-run\n${r.body}`);
      return 0;
    }
    const { doc, sha256 } = load(opts['--file'], { owner: opts['--owner'] });
    if (command === 'rows') { out.write(`${JSON.stringify({ inventorySha256: sha256, routes: catalogRows(doc) }, null, 2)}\n`); return 0; }
    out.write(`LOCAL-ENDPOINTS OK endpoints=${doc.endpoints.length} state=${doc.endpoints.length ? endpointState() : 'none'} inventory=${sha256}\n`);
    return 0;
  } catch (e) {
    if (!CODES.includes(e.code)) throw e;
    out.write(`LOCAL-ENDPOINTS REFUSED ${e.code} ${e.detail}\n`);
    return e.code === 'LOCAL_INPUT' ? 2 : 3;
  }
}
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
module.exports = { SCHEMA, CODES, LAN_HOSTS_FILE, MAX_BYTES, MAX_ENDPOINTS, FETCH_OPTIONS, buildKeyOf, urlProblem, readFile, parse, inForce, namedHosts, addresses, load,
  responseAllowed, endpointState, isLocalRoute, localRouteId, catalogRows, limitRoutes, seatPolicyTemplate, sample, init, main };
