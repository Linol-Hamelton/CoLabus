'use strict';
const { isDeepStrictEqual: equal } = require('node:util');
const { secretIn } = require('../../.ai/bin/lib/secrets.cjs');
const families = require('../../.ai/bin/lib/model-families.json');
const { parseJsonUnique, decode: decodeText } = require('../../.ai/bin/lib/text-safe.cjs');
const risk = require('../../docs/ops/risk-class.cjs');
const rules = require('./change-path.json');
const record = x => x && typeof x === 'object' && !Array.isArray(x);
function safeText(s) {
  return decodeText(Buffer.from(s), { invisible: 'refuse' }).ok &&
    !/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufffd]|[\u00c2\u00c3\u00d0\u00d1][\u0080-\u00bf]|(?:[\u0420\u0421][\u0400-\u045f\u0080-\u00bf]){3}/u.test(s) &&
    !secretIn(s);
}
const text = s => typeof s === 'string' && s.trim() && !/[\x00-\x1f\x7f]/.test(s) && safeText(s);
const id = s => text(s) && /^[a-z0-9][a-z0-9._:/+-]*$/i.test(s);
const makerOf = model => families.families.find(f => f.models.includes(model))?.maker;
function serves(client, registered, model) {
  const makers = new Set(registered.map(makerOf).filter(Boolean));
  const family = families.families.find(f => f.labels.includes(client));
  if (family) makers.add(family.maker);
  return makers.size > 1 || makers.has(makerOf(model));
}
function localDate(now = new Date()) {
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
}
function validOwner(word) {
  return text(word?.quote) && word.quote.length <= 1000 && /^\d{4}-\d\d-\d\d$/.test(word.date)
    && Number.isFinite(Date.parse(word.date)) && new Date(word.date).toISOString().startsWith(word.date)
    && word.date <= localDate();
}
function documentRule(p, manifest) {
  const rule = rules.find(r => r.id === 'text');
  // Only reviewed prose is eligible. A new or unknown consumer needs a package.
  if (rule?.readers?.[p] !== 'human') return null;
  return risk.classifyPath(p, { manifest }).rule === rule.check ? rule : null;
}
function indexRows(rows, rule) {
  const map = new Map();
  for (const row of rows) {
    const keys = rule.key.split(',').map(k => row[k]);
    if (!keys.every(id) || map.has(keys.join('/'))) throw Error('row-key');
    map.set(keys.join('/'), row);
  }
  return map;
}
// A field of a row is a text, or a number (or an unknown number, null) where the rule of the table declares it so. A count is
// a whole number from one, a share is at most one.
function validField(rule, name, value) {
  const number = Number.isFinite(value) && value >= 0;
  if (rule.counts?.includes(name) && !(Number.isSafeInteger(value) && value > 0) || rule.shares?.includes(name) && value > 1) return false;
  if (rule.numbers?.includes(name)) return number;
  return rule.numbersOrNull?.includes(name) ? number || value === null : text(value);
}
function tableChanges(rule, original, updated, models) {
  const a = parseJsonUnique(original), b = parseJsonUnique(updated);
  const old = a[rule.rows], next = b[rule.rows];
  if ((a.schema || a.sv) !== rule.check) return [];
  delete a[rule.rows]; delete b[rule.rows];
  if (!equal(a, b)) return [];
  const found = [];
  if (rule.id === 'identity' || rule.id === 'native' || rule.numbers) {
    if (!Array.isArray(old) || !Array.isArray(next)) return [];
    const prior = indexRows(old, rule), now = indexRows(next, rule);
    if (!equal([...prior.keys()], [...now.keys()].filter(k => prior.has(k)))) return [];
    for (const [key, row] of now) {
      if (equal(prior.get(key), row)) continue;
      if (Object.keys(row).some(k => !rule.fields.includes(k)) || !rule.fields.every(k => validField(rule, k, row[k]))) return [];
      // A measurement is a new row; it registers no model with a client.
      if (rule.numbers) {
        if (prior.has(key)) return [];
        found.push(key);
        continue;
      }
      if (rule.id === 'identity' && (prior.has(key) || !/^[a-z0-9][a-z0-9.-]*$/.test(row.model))) return [];
      if (rule.id === 'native' && (prior.has(key) || !old.some(r => r.client === row.client && r.provider === row.provider) ||
          !old.some(r => r.client === row.client && r.provider === row.provider && r.reasoning === row.reasoning))) return [];
      models.push({ model: row.model, client: row.client,
        registered: old.filter(r => r.client === row.client).map(r => r.model) });
      found.push(key);
    }
  } else {
    if (!record(old) || !record(next) || !equal(Object.keys(old).sort(), Object.keys(next).sort())) return [];
    for (const [key, row] of Object.entries(next)) {
      const was = old[key];
      if (equal(row, was)) continue;
      if (!id(key) || !record(was) || !record(row)) return [];
      const changed = [...new Set([...Object.keys(was), ...Object.keys(row)])].filter(k => !equal(was[k], row[k]));
      if (changed.some(k => !rule.fields.includes(k) || !Object.hasOwn(row, k))) return [];
      if (rule.id === 'client') {
        if (!Array.isArray(row.models) || !Array.isArray(was.models) || row.models.length <= was.models.length ||
            !equal(row.models.slice(0, was.models.length), was.models) || !row.models.every(id) ||
            new Set(row.models).size !== row.models.length || (changed.includes('modelsSource') && !text(row.modelsSource))) return [];
        for (const model of row.models.slice(was.models.length)) models.push({ model, client: key, registered: was.models });
      } else if (rule.id === 'limit') {
        if (!rule.unbound.includes(key) || !Number.isSafeInteger(row.cap) || row.cap < 1 ||
            !Number.isSafeInteger(a.clients?.[row.client]?.cap) || row.cap > a.clients[row.client].cap ||
            changed.some(k => k !== 'cap' && !text(row[k])) ||
            (changed.includes('declaredAt') && !Number.isFinite(Date.parse(row.declaredAt)))) return [];
      } else return [];
      found.push(key);
    }
  }
  return found;
}

// Generated bytes belong to the trusted caller, never to the task descriptor.
// A project can select a subset by id. It cannot supply rules or new fields.
function changePath(change = {}, generated = new Map()) {
  let current = '';
  const reject = reason => ({ kind: 'package', reason, path: current });
  try {
    if (change.whole === false || !Array.isArray(change.files) || !change.files.length) return reject('unmeasured');
    const models = [], seen = new Set(), rows = [], tests = new Set(), checks = new Set(), hand = [];
    let owner = false, manifest;
    for (const file of change.files) {
      current = file.path;
      const normalized = risk.normalisePath(current);
      if (file.oldPath || file.mode && file.mode !== '100644' || !normalized.ok || normalized.path !== current ||
          seen.has(current.toLowerCase()) || file.after == null) return reject('unsupported-change');
      seen.add(current.toLowerCase());
      const after = Buffer.from(file.after);
      if (generated.has(current)) {
        const expected = generated.get(current);
        if (!Buffer.isBuffer(expected) || !expected.equals(after)) return reject('generated-mismatch');
        continue;
      }
      let rule = rules.find(r => r.id !== 'text' && r.file === current);
      if (!rule && /\.(?:txt|md)$/.test(current)) {
        if (!manifest) {
          const loaded = risk.loadManifest(require('node:path').resolve(__dirname, '../..'));
          if (loaded.error || loaded.source === 'absent') return reject('manifest-unknown');
          manifest = loaded.set;
        }
        rule = documentRule(current, manifest);
      }
      if (!rule) return reject('unlisted');
      if (change.allow !== undefined && (!Array.isArray(change.allow) || !change.allow.includes(rule.id))) return reject('outside-project-list');
      const decode = bytes => {
        const s = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(bytes));
        if (/^\uFEFF|[\x00-\x08\x0b-\x1f\x7f]/.test(s)) throw Error('encoding');
        return s;
      };
      const next = decode(after);
      if (rule.id === 'text' && (!next.trim() || !safeText(next))) return reject('unsafe-text');
      const keys = rule.id === 'text' ? [current] : tableChanges(rule, decode(file.before), next, models);
      if (!keys.length) return reject('unsupported-fields');
      if (rule.owner && !validOwner(change.ownerWord)) return reject('owner-word-required');
      owner ||= !!rule.owner;
      hand.push(current);
      rows.push(...keys.map(k => rule.id + '/' + k));
      rule.tests.forEach(t => tests.add(t));
      checks.add(rule.check);
    }
    for (const { model, client, registered } of models) {
      const version = /(?:^|\/)gpt-(\d+)\.(\d+)-astra$/i.exec(model);
      if (/fable/i.test(model) || (/astra/i.test(model) && (!version || +version[1] < 6 ||
          (+version[1] === 6 && +version[2] < 3)))) return reject('model-barred');
      if (!makerOf(model)) return reject('maker-required');
      if (client && !serves(client, registered, model)) return reject('maker-mismatch');
    }
    if (!hand.length) return reject('no-hand-change');
    if (change.scope !== undefined) {
      if (!Array.isArray(change.scope) || !change.scope.length) return reject('unknown-scope');
      for (current of change.scope) if (!change.files.some(f => f.path === current)) return reject('unmeasured-scope');
      for (current of hand) if (!change.scope.includes(current)) return reject('undeclared');
    }
    return { kind: 'direct', reason: 'listed-rows', path: hand[0], hand, rows, tests: [...tests], checks: [...checks], owner };
  } catch (e) { return reject(e.message === 'encoding' ? 'encoding' : 'invalid-input'); }
}
function directRefusal(answer) {
  return answer.kind === 'package' ? 'CHANGE-NEEDS-PACKAGE ' + answer.path + ' ' + answer.reason : null;
}
function packageRefusal(answer, source, _owner, word) {
  if (answer.kind !== 'direct') return null;
  const quote = s => "'" + String(s).replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&') + "'";
  return 'CHANGE-IS-ELEMENTARY ' + answer.rows.join(',') + '\nPowerShell 7.3+\nnode .ai/bin/ops-tools/train-land.cjs integration --direct ' +
    quote(source) + ' --owner (Get-Content -Raw -Encoding UTF8 .ai/runtime/shared-writer.json | ConvertFrom-Json).owner' +
    (answer.owner ? ' --owner-date ' + word.date + ' --owner-word ' + quote(word.quote) : '');
}
module.exports = { localDate, changePath, directRefusal, packageRefusal };
