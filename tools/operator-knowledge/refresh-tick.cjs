'use strict';
// One tick for the admitted LOOP-SUPERVISOR runner. No timer or scheduler here.
//   node tools/operator-knowledge/refresh-tick.cjs stub [--write]
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const rs = require('./route-state.cjs');
const live = require('./launch-evidence.cjs');
const probe = require('./probe.cjs');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const text = require('../../.ai/bin/lib/text-safe.cjs');
const policy = require('./route-refresh.loop.json');
const STUB = 'route-refresh.cjs';
const STUB_MARKER = '// Route refresh loop forwarding stub';
function selectRoute(record, launches, nowMs) {
  return record.routes.filter(r => !probe.isScarce(r.client) && Object.hasOwn(probe.COMMANDS, r.client)
    && r.billing !== 'local' && !live.hasRecentLaunch(launches, r, nowMs)
    && !(r.fields.probe && Date.parse(r.fields.probe.measuredAt) <= nowMs && Date.parse(r.fields.probe.expiresAt) > nowMs))
    .sort((a, b) => (Date.parse(a.fields.probe?.measuredAt) || 0) - (Date.parse(b.fields.probe?.measuredAt) || 0) || a.id.localeCompare(b.id))[0] || null;
}
function tick({ recordFile = rs.RECORD_FILE, stateFile = path.join(rs.REPO, '.ai/runtime/route-refresh.json'), nowMs = Date.now(), launches }, deps = {}) {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new rs.Refusal('TIME_INVALID');
  const records = launches || live.readLiveLaunches();
  const proofs = (deps.syncLaunchProofs || require('./refresh.cjs').syncLaunchProofs)({ recordFile, launches: records, nowMs });
  if (proofs.incomplete) return { outcome: 'failed', code: 4, proofs };
  const root = path.parse(path.resolve(stateFile)).root;
  const write = value => {
    const result = safe.writeAtomicGuarded(stateFile, Buffer.from(`${JSON.stringify(value)}\n`), { root });
    if (!result.ok) throw new rs.Refusal('TICK_WRITE_REFUSED');
  };
  const candidate = rs.withRecordLock(stateFile, () => {
    if (fs.existsSync(stateFile)) {
      const read = safe.readFileGuarded(root, stateFile);
      if (!read.ok) throw new rs.Refusal('TICK_READ_REFUSED');
      const prior = text.parseJsonUnique(read.bytes.toString('utf8'));
      if (prior.schema !== 'route-refresh/1' || !Number.isSafeInteger(prior.nextAt)) throw new rs.Refusal('TICK_STATE_INVALID');
      if (nowMs < prior.nextAt) return null;
    }
    const route = selectRoute(rs.loadRecord(recordFile), records, nowMs);
    if (!route) return null;
    // Reserve before calling the client: a crash still leaves a bounded cooldown.
    write({ schema: 'route-refresh/1', nextAt: nowMs + probe.TIMEOUT_MS + policy.intervalMs });
    return { route, records };
  });
  if (!candidate) return { outcome: 'skipped' };
  const code = (deps.refresh || require('./refresh.cjs').main)(['--record', recordFile, '--route', candidate.route.id, '--probe', '--expired', '--now', rs.isoOf(nowMs)], { launches: candidate.records });
  // Never shorten a reservation on failure. This timestamp uses elapsed time in
  // production; deterministic fixtures may supply a completion clock.
  if (code === 0) rs.withRecordLock(stateFile, () => write({ schema: 'route-refresh/1', nextAt: (deps.completedAt ? deps.completedAt() : Date.now()) + policy.intervalMs }));
  return { outcome: code === 0 ? 'refreshed' : 'failed', route: candidate.route.id, code };
}
// The stub is written without a pin of the work root: on an operator PC other processes always hold that folder open, so its
// exclusive pin (writeAtomicGuarded) never succeeds (directory-pin-failed). Only the stub itself is held: an older stub is replaced on
// its own exclusive handle while the bytes judged by the caller are still there (swapGuarded); a new stub is made by O_EXCL, so a name
// that appeared since (a link among them) is never written through, shared with nobody until whole (Windows), and read back guarded:
// the file at the checked real path must be the file made here, with these bytes. A failed write removes the file it made.
function writeStub(root, file, checked, prior, bytes) {
  if (checked.exists) return safe.swapGuarded(root, file, bytes, { expectSha256: crypto.createHash('sha256').update(prior).digest('hex') });
  const c = fs.constants;
  let fd, made = null;
  try { fd = fs.openSync(checked.real, c.O_WRONLY | c.O_CREAT | c.O_EXCL | (c.O_NOFOLLOW || 0) | (process.platform === 'win32' ? 0x10000000 : 0)); }
  catch (e) { return { ok: false, reason: e && e.code === 'EEXIST' ? 'target-changed' : 'create-failed', detail: e && e.code }; }
  try {
    made = fs.fstatSync(fd, { bigint: true });
    for (let off = 0; off < bytes.length;) off += fs.writeSync(fd, bytes, off, bytes.length - off);
    fs.fsyncSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* the write error is the one to report */ }
    try { const now = made && fs.lstatSync(checked.real, { bigint: true }); if (now && now.dev === made.dev && now.ino === made.ino) fs.unlinkSync(checked.real); } catch { /* left: refused as foreign on the next run */ }
    return { ok: false, reason: 'write-failed', detail: e && e.code };
  }
  fs.closeSync(fd);
  const back = safe.readFileGuarded(root, file, { maxBytes: 8192 });
  if (!back.ok) return back;
  return back.st.dev === made.dev && back.st.ino === made.ino && back.bytes.equals(bytes) ? { ok: true } : { ok: false, reason: 'swapped' };
}
function stub(workRoot, write, say) {
  const file = path.join(workRoot, STUB), root = path.parse(workRoot).root;
  const target = __filename.split(path.sep).join('/');
  const source = ['#!/usr/bin/env node', "'use strict';", STUB_MARKER,
    `const target = ${JSON.stringify(target)};`,
    "if (require('node:fs').existsSync(target)) {",
    "  process.argv.splice(1, process.argv.length - 1, target);",
    "  require('node:module').runMain(target);",
    '} else {',
    "  process.stderr.write(`STUB-TARGET-MISSING ${target}: its checkout moved; run node tools/operator-knowledge/refresh-tick.cjs stub --write in the new place\\n`);",
    '  process.exitCode = 4;',
    '}', ''].join('\n');
  const refuse = reason => { say(`STUB-REFUSED ${file} (${reason})`); return 2; };
  const checked = safe.realInside(root, file, { refuseHardlinks: true });
  if (!checked.ok) return refuse(checked.reason);
  let prior = null, read = null;
  if (checked.exists) {
    read = safe.readFileGuarded(root, file, { maxBytes: 8192 });
    if (!read.ok) return refuse(read.reason);
    prior = read.bytes.toString('utf8');
    if (!prior.split('\n').includes(STUB_MARKER)) return refuse('foreign file');
  }
  if (prior === source) say(`STUB-CURRENT ${file}`);
  else if (!write) say(`STUB-WOULD-WRITE ${file} (run with --write)`);
  else {
    const saved = writeStub(root, file, checked, read ? read.bytes : null, Buffer.from(source));
    if (!saved.ok) return refuse(saved.reason);
    say(`STUB-WRITTEN ${file}`);
  }
  say(`declare in the local ops-tools configuration: "loops": { "commands": { "${policy.loop}": ${JSON.stringify(policy.localCommand)} } }`);
  return 0;
}
function main(argv, deps = {}) {
  if (argv[0] === 'stub') {
    if (argv.length > 2 || (argv.length === 2 && argv[1] !== '--write')) return 2;
    const say = deps.say || (line => process.stdout.write(`${line}\n`));
    try {
      const ops = deps.ops || require('../../.ai/bin/ops-tools/lib/config.cjs').load({ root: rs.REPO });
      return stub(ops.workRoot, argv[1] === '--write', say);
    } catch (e) { say(`STUB-REFUSED ${e.code || 'work root unavailable'}`); return 2; }
  }
  if (argv.length) return 2;
  try { const result = tick({}); process.stdout.write(`ROUTE-REFRESH ${result.outcome}\n`); return result.code || 0; }
  catch { process.stderr.write('REFUSED ROUTE_REFRESH_STATE\n'); return 4; }
}
module.exports = { selectRoute, tick, main };
if (require.main === module && !require('../../.ai/bin/lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
