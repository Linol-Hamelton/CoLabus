'use strict';
// Host-only, read-only projection of the same counter and policy as the gate.
const path = require('node:path');
const slots = require('../../.ai/bin/lib/seat-slots.cjs');
const policy = require('../../.ai/bin/lib/seat-policy.cjs');
const { id: modelId } = require('./io.cjs');
// Only the advisory projection of an unknown client uses a model placeholder. Raw marker/index facts stay intact.
function advisorySeats(seats) {
  return seats.map(s => s.client === slots.UNKNOWN_CLIENT ? { client: s.client,
    model: modelId(s.model) ? s.model : 'unknown-model' } : s);
}
function snapshot(repo, options = {}) {
  const now = options.now === undefined ? Date.now() : options.now;
  const env = options.env || process.env;
  const domain = slots.domainRoots({ repo });
  if (!domain.closed.length) throw Error('live-seat-root-unavailable');
  const main = path.resolve(domain.closed[0], '../..');
  const file = policy.canonicalFile(main);
  const got = policy.resolvePolicy({ canonical: file, now, injected: env[policy.ENV] });
  // An absent policy file is the unconfigured host (seat-policy.cjs resolvePolicy configured false); a refused file is not.
  if (!got.ok) throw Error('live-seat-policy-unavailable');
  if (!got.configured) throw Object.assign(Error('live-seat-policy-unavailable'), { unconfigured: true });
  // The same name patterns as the gate (seat-count, the wrapper), so a seat named by its name only is not unknown here.
  const seats = slots.runningSeats({ repo, now, policy: got.policy, caps: require('../../.ai/bin/ops-tools/lib/config.cjs').loadSeatCaps(),
    ...(options.runtimeDir ? { runtimeDir: path.resolve(options.runtimeDir) } : {}),
    inject: slots.injectedRoots(env) });
  if (seats.some(s => s.client !== slots.UNKNOWN_CLIENT && (!s.client || !s.model))) throw Error('live-seat-identity-unknown');
  const warnings = slots.identityWarnings(seats);
  const effective = JSON.parse(JSON.stringify(got.policy));
  for (const row of [effective.defaultClient, ...Object.values(effective.clients), ...Object.values(effective.routes)].filter(Boolean)) row.cap = policy.entryCap(row, now).cap;
  return { activeSeats: advisorySeats(seats.map(s => ({ client: s.client, model: s.model }))), totalCap: got.policy.total,
    policy: effective, ...(warnings.length ? { warnings } : {}) };
}
// The owner's client registry at the host root of a launched tree (registry-snapshot.cjs: the main checkout, never a copy
// in a linked worktree), with the sha256 of its bytes, for the bank catalog of an installed project. An absent or refused
// registry gives undefined: the catalog then reads its tree's own file and names its own refusal.
function registry(repo) {
  try {
    const snap = require('../../.ai/bin/lib/registry-snapshot.cjs');
    const doc = snap.take(path.resolve(repo));
    return { registry: doc, sha256: snap.identity(doc).sha256 };
  } catch { return undefined; }
}
module.exports = { snapshot, registry, advisorySeats };
