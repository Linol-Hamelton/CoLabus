'use strict';
// Every checkout of this OS account uses the same physical-host reservation.
// Reserve the whole address: a two-card profile cannot overlap a one-card profile.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const safe = require('../../.ai/bin/lib/path-safe.cjs');
const protectedPaths = require('../../.ai/bin/lib/protected-paths.cjs');
// Upgrade every checkout together while the coordinator has no active leases.
const directory = () => path.join(process.platform === 'win32' ? path.join(os.homedir(),'AppData','Local','Temp') : '/tmp', 'physical-host-leases-v1');
function refused(code, remedy) { throw Object.assign(new Error(`${code}; operator must ${remedy}`), {code}); }
// Checkouts that create the coordinator at the same moment hold its parent pinned in turn (Windows: EBUSY, EPERM,
// EACCES) or win the mkdir (EEXIST, directory-swapped). Such a contention refusal repeats the whole guard after a
// jittered pause within a fixed bound (a pinned parent can also read as unreadable); any other refusal, or the bound
// running out, stays a refusal.
const CREATE_ATTEMPTS = 12;
const BUSY = new Set(['EBUSY', 'EPERM', 'EACCES']);
const contended = made => made.reason === 'directory-swapped'
  || (made.reason === 'directory-refused' && made.detail === 'unreadable')
  || (made.reason === 'directory-pin-failed' && (BUSY.has(made.detail) || made.detail === 'EEXIST'))
  || (made.reason === 'unreadable' && BUSY.has(/: ([A-Z]+)$/.exec(made.detail || '')?.[1]));
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function makeCoordinator(dir) {
  for (let attempt = 1; ; attempt++) {
    const made = safe.mkdirGuarded(path.dirname(dir), path.basename(dir));
    if (made.ok || attempt >= CREATE_ATTEMPTS || !contended(made)) return made;
    pause(Math.min(200, 5 * 2 ** attempt) * (0.5 + Math.random() / 2));
  }
}
// The reservation of a busy host is inspected and opened while its owner may be releasing it. The guard reads the path
// twice (lstat, then the real path): a file removed in between, or one whose removal is pending on Windows, reads as
// unreadable (ENOENT, EPERM, EBUSY, EACCES, EBADF) or as a path that left its parent, and the exclusive open of such a
// file answers EPERM, EBUSY or EACCES. An unread path is read again and a busy open is repeated within the same bound:
// repeating admits nothing the guard refuses, an existing reservation stays host-busy, and every other refusal, or
// the bound running out, stays a refusal.
const releasing = g => g.reason === 'unreadable' || g.reason === 'reparse';
function reserve(dir, file) {
  for (let attempt = 1; ; attempt++) {
    const last = attempt >= CREATE_ATTEMPTS;
    const g = safe.realInside(dir, path.basename(file), {refuseHardlinks:true});
    if (!g.ok && (last || !releasing(g))) refused('lease-error', 'inspect the unsafe reservation path without reclaiming a live owner');
    let fd;
    if (g.ok) {
      try { fd = fs.openSync(file, 'wx'); }
      catch (e) {
        if (e.code === 'EEXIST' || last || !BUSY.has(e.code))
          refused(e.code === 'EEXIST' ? 'host-busy' : 'lease-error', 'wait for the owner to release the host; reconcile a crashed owner explicitly before retrying');
      }
    }
    if (fd !== undefined) return fd;
    pause(Math.min(200, 5 * 2 ** attempt) * (0.5 + Math.random() / 2));
  }
}
function acquire(endpoint, {task, checkout} = {}) {
  if (net.isIP(endpoint?.address) !== 4) refused('invalid-registry', 'restore the pinned physical IPv4 address');
  const dir = directory();
  if (protectedPaths.isProtectedPath(dir, {mode:'segment'})) refused('lease-error', 'restore a local temporary coordinator directory');
  if (!makeCoordinator(dir).ok) refused('lease-error', 'restore the safe host coordinator directory');
  const file = path.join(dir, crypto.createHash('sha256').update(endpoint.address).digest('hex') + '.lock');
  const fd = reserve(dir, file);
  const identity = fs.fstatSync(fd, {bigint:true});
  try {
    fs.writeFileSync(fd, JSON.stringify({pid:process.pid, host:os.hostname(), token:crypto.randomUUID(), task, checkout,
      address:endpoint.address, profile:endpoint.profile, started:new Date().toISOString()}));
    fs.fsyncSync(fd);
  } catch { fs.closeSync(fd); refused('lease-error', 'reconcile the incomplete reservation before retrying'); }
  let released = false;
  return {file, release() {
    if (released) return;
    released = true;
    try {
      const named = fs.lstatSync(file, {bigint:true});
      if (named.isSymbolicLink() || named.nlink !== 1n || named.ino !== identity.ino || named.dev !== identity.dev)
        refused('lease-error', 'reconcile the changed reservation without releasing another owner');
      fs.unlinkSync(file);
    } finally { fs.closeSync(fd); }
  }};
}
module.exports = {acquire, directory};
