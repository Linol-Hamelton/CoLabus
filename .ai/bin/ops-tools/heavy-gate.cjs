'use strict';
// Heavy-run gate (PROTO-DEC-0249 items 2 and 3, process rows P-153 and P-154): the environment check and the slot of a heavy run.
//   node .ai/bin/ops-tools/heavy-gate.cjs [--tree DIR] [--wait-minutes N] [--cap N] [--train] [--defender warn] [-- COMMAND ARGS...]
// 1. Environment facts: the node running this file is the documented runtime; Defender behavior monitoring is off (Windows);
//    free memory is at least the configured minimum; no other heavy run is live on the same tree. A failed fact prints
//    HEAVY-GATE REFUSED fact=NAME and exits 3. A caller behind the cap checks these facts when its turn comes.
// 2. Slot: waits, polling, until fewer than the cap heavy runs are live on the machine, then prints HEAVY-GATE OK. A heavy run is
//    a protocol-test internal runner or a direct node --test of the product-real or the product-build test file.
//    A waiting train holds a flag file, so a free slot goes to it first; other callers take a ticket and a free slot goes to the
//    oldest live tickets.
// With a command after "--" the gate starts it after the OK, with the same node when the command is "node", and exits with its
// status: that is the way a seat runs a product test, so the slot is counted for the whole run. The gate's own process is never
// counted as a heavy run, so a waiting gate does not block another one.
// Before dropping its ticket the gate publishes a grant for the owner of the coming run; a grant that cannot be
// written is no grant, and the gate does not start.
// It holds one slot until a registered run of its tree claims it, the owner dies or the grant expires.
// One live run settles one grant, for every gate and every look: the gate that matches a run creates a claim
// file named by the pid and the start of the run, exclusively, so a later look never uses that run again.
// A second listing catches grants published during the process scan; the grant of a command started
// after "--" stays until a look claims its run or the command ends.
// A narrow selection of the test driver (single files, never a full, affected or suite-scale run) takes a slot of the same cap
// and waits for it, and no environment fact refuses it: the driver names it in PROTOCOL_HEAVY_NARROW with its own pid, so the
// value counts only for the gate that driver spawned, never for a gate with a command after "--".
//
// The tree of a run reaches the gate as one
// resolved root from --tree, PROTOCOL_HEAVY_TREE or the cwd (that order); the service spawns of the tree carry no
// worktree path in their argv, so the identity of a live heavy run is attributed by the pointer registry first
// (run-<pid>.json {schema, tree, started, kind} under the work root, published atomically by the writer that owns
// the run: protocol-test's internal runner for itself, the gate for its "--" child), by the legacy command-line
// match as the fallback for old-style runs, and a live heavy line that neither can name is an unknown identity and
// refuses (fail-closed, PROTO-DEC-0249 item 3). The pointer's started field is verified against the process start
// time, so a reused pid never reads as its predecessor.
//
// Farm lease (--farm-lease): a quiet farm worker account may not read the process list. For a job of the kind
// author-check only, the gate attributes the slot to the lease of the worker that runs the job instead of listing
// processes. The proof is the worker's own beat (<work root>/farm-quiet/beat.json, rewritten every 30 seconds while a
// job runs): it is fresh, it names this host, a live worker pid, a job of the kind author-check whose SHA is the HEAD of
// this tree and whose name is the name of this job tree, and the lease of that job. The worker runs one job at a time
// in a fresh job tree, so the proven lease is the slot. Node, memory and Defender are still measured. A beat that does
// not prove all of it refuses (farm-lease=REASON); the mode never falls back to an empty process list, and nothing in
// the environment grants it.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { load } = require('./lib/config.cjs');
const realPath = require('../lib/real-path.cjs');

const RUNNER = /protocol-test\.cjs["']?\s+--protocol-internal-runner/;
const PRODUCT = /\s--test\s+["']?(.*?[\\/])?tests[\\/]product-(?:build|real(?:-(?:installability|preservation|runtime|policy|hosts|closure|install-load|template|gatef-(?:installer|references)))?)\.test\.cjs(?=["']?(?:\s|$))/;
const SELF = /heavy-gate\.cjs/;
const TREE_KEY = 'PROTOCOL_HEAVY_TREE';
const POINTER_SCHEMA = 'heavy-run/1';
const BEAT_FRESH_MS = 10 * 60e3;
const LEASE_KIND = 'author-check';
const CAP_KEY = 'PROTOCOL_HEAVY_CAP';
const CAP_RANGE = /^(?:[1-9]|1[0-6])$/;
const NARROW_KEY = 'PROTOCOL_HEAVY_NARROW';
// The bounded retry of the process probe (ACB1): a read that failed or holds a row the gate cannot parse is repeated.
const PROCESS_READS = 3;
const MIN_SNAPSHOT_MS = 5000;
const GRANT_MS = 120000;
const PROCESS_RETRY_MS = MIN_SNAPSHOT_MS;

const argvOf = line => [...String(line).matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
// The gate's own process is named by its entry script, the first argument after the executable; a later argument that merely
// names the gate never hides a heavy run from the count.
const isGate = line => { const script = (argvOf(line)[1] || '').replace(/\\/g, '/'); return SELF.test(script) && script.split('/').pop() === 'heavy-gate.cjs'; };
const isHeavyCommand = line => typeof line === 'string' && !isGate(line) && (RUNNER.test(line) || PRODUCT.test(line));
// A row the probe could not parse (unparsed names the reason) is a possible heavy run: counted and attributed, never dropped.
const heavyRuns = rows => (Array.isArray(rows) ? rows.filter(row => row && (Boolean(row.unparsed) || isHeavyCommand(row.cmd))) : null);
const forward = value => String(value).replace(/\\/g, '/').toLowerCase();
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The tree is named in a command line as a whole path: a tree named tree is not mentioned by a path of a tree named tree-two.
// A pointerless row that names no path at all cannot be attributed to any tree and refuses
// (fail-closed); a line that spells an absolute path of some worktree names another tree and is foreign.
// Only an absolute managed script identifies a legacy tree. An absolute node executable,
// log path or unrelated argument cannot establish the cwd of a relative runner.
function legacyTree(line) {
  // Closed legacy spawn forms: node SCRIPT --protocol-internal-runner, or
  // node --test SCRIPT. Later arguments (logs, fixtures) never identify the run.
  const argv = [...String(line).matchAll(/"([^"]*)"|'([^']*)'|([^\s"']+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
  const product = argv[1] === '--test';
  const script = product ? argv[2] : argv[2] === '--protocol-internal-runner' ? argv[1] : null;
  if (!script) return null;
  const normalized = script.replace(/\\/g, '/');
  if (!/^(?:[A-Za-z]:\/|\/)/.test(normalized)) return null;
  const suffix = product ? /\/tests\/product-(?:build|real(?:-(?:installability|preservation|runtime|policy|hosts|closure|install-load|template|gatef-(?:installer|references)))?)\.test\.cjs$/ : /\/\.ai\/bin\/protocol-test\.cjs$/;
  const match = suffix.exec(normalized);
  if (!match) return null;
  const root = normalized.slice(0, match.index);
  return process.platform === 'win32' ? root.replace(/^\/([A-Za-z])\//, '$1:/') : root;
}
const mentionsTree = (line, tree) => new RegExp(`${escape(forward(tree).replace(/\/+$/, ''))}(?![A-Za-z0-9._-])`).test(forward(line));
// Two tree spellings are the same directory for the gate: resolved and folded, so the case of a Windows path never
// splits one tree in two.
// The identity of a tree: its real path (an absent tree by its nearest existing ancestor), or null when an existing tree has no
// provable real path. An unproven side counts as the same tree: its spelling never makes a live run look foreign.
const canonicalTree = value => { let p; try { p = realPath.physicalPathSync(path.resolve(value)); } catch { return null; } return process.platform === 'win32' ? forward(p) : p; };
const sameTree = (a, b) => { if (!a || !b) return false; const x = canonicalTree(a); const y = canonicalTree(b); return x === null || y === null || x === y; };
const isPlain = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const pointerPath = (dir, pid) => path.join(dir, `run-${pid}.json`);

// One pointer of the run registry: absent, bad (unreadable, unparsable or a broken schema) or ok.
function readPointer(dir, pid, files = fs) {
  let text;
  try { text = files.readFileSync(pointerPath(dir, pid), 'utf8'); }
  catch (error) { return error && error.code === 'ENOENT' ? { state: 'absent' } : { state: 'bad', reason: 'unreadable' }; }
  let value;
  try { value = JSON.parse(text); } catch { return { state: 'bad', reason: 'unparsable' }; }
  if (!isPlain(value) || value.schema !== POINTER_SCHEMA || typeof value.tree !== 'string' ||
    !path.isAbsolute(value.tree) || !Number.isSafeInteger(value.started) || value.started <= 0 ||
    typeof value.kind !== 'string' || !value.kind) return { state: 'bad', reason: 'schema' };
  return { state: 'ok', tree: value.tree, started: value.started, kind: value.kind };
}

// Atomic publish: the temp file is written in the same directory and renamed over any older pointer of
// the same pid (a leaked pointer of a reused pid is replaced, never appended to).
function writePointer(dir, pid, value, files = fs) {
  const file = pointerPath(dir, pid);
  const temp = `${file}.${process.pid}.tmp`;
  files.mkdirSync(dir, { recursive: true });
  files.writeFileSync(temp, `${JSON.stringify({ schema: POINTER_SCHEMA, ...value })}\n`);
  files.renameSync(temp, file);
  return file;
}

// Pure decision over the measured facts. defender is 'on', 'off', 'unreadable' or 'not-applicable'.
// processes is null or the live rows {pid, start, cmd}; pointers maps a row pid to its registry state. A
// pointer of a pid with no live row is never consulted: a stale pointer of a dead pid is ignored.
function environmentFacts(input) {
  const refused = [];
  const warnings = [];
  if (!versionOk(input.version, input.nodeVersion)) refused.push(`node=${input.version} (want v${input.nodeVersion}.x; run with the documented Node runtime)`);
  if (input.defender === 'unreadable') refused.push('defender=unreadable');
  else if (input.defender === 'on') {
    const fact = 'defender-behavior-monitoring=on (owner: group policy "Turn on behavior monitoring" = Disabled, or Set-MpPreference -DisableBehaviorMonitoring $true as administrator)';
    if (input.defenderMode === 'warn') warnings.push(fact); else refused.push(fact);
  }
  if (!(input.freeGb >= input.minFreeGb)) refused.push(`free-memory=${Number(input.freeGb).toFixed(1)}GB (want at least ${input.minFreeGb})`);
  if (input.processes === null) refused.push('process-list=unreadable');
  else if (input.tree) for (const fact of attribute({ runs: heavyRuns(input.processes), pointers: input.pointers, tree: input.tree })) refused.push(fact);
  return { refused, warnings };
}

// The identity of every live heavy run. A pointer that can be read but not trusted refuses: an
// unreadable pointer is never masked by the legacy fallback. A trusted pointer that names another
// tree settles the row, and its argv is never re-read: a foreign run that merely mentions our tree
// in its own arguments stays foreign.
function attribute({ runs, pointers, tree }) {
  const refused = [];
  for (const row of runs || []) {
    if (row.unparsed && !(Number.isSafeInteger(row.pid) && row.pid > 0)) { refused.push(`process-row=pid ? ${row.unparsed}`); continue; }
    const pointer = (pointers && pointers.get(row.pid)) || { state: 'absent' };
    if (pointer.state === 'bad') { refused.push(`run-registry=pid ${row.pid} ${pointer.reason}`); continue; }
    if (pointer.state === 'ok') {
      if (!Number.isSafeInteger(row.start) || row.start <= 0) { refused.push(`run-registry=pid ${row.pid} start-unverified`); continue; }
      if (row.start !== pointer.started) { refused.push(`unknown-heavy-run=pid ${row.pid} reused-start`); continue; }
      if (sameTree(pointer.tree, tree)) refused.push(`same-tree-run-live=${tree}`);
      continue;
    }
    // An unparsed row without a trusted pointer has no provable identity: it refuses by its pid and reason.
    if (row.unparsed) { refused.push(`process-row=pid ${row.pid} ${row.unparsed}`); continue; }
    const legacy = legacyTree(row.cmd);
    if (mentionsTree(row.cmd, tree) || sameTree(legacy, tree)) refused.push(`same-tree-run-live=${tree}`);
    else if (!legacy) refused.push(`unknown-heavy-run=pid ${row.pid}`);
  }
  return refused;
}

// A job tree of the farm is named by its job (NAME, or NAME.N when an earlier tree of the name is still kept).
function jobTreeNamed(name, tree) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9._-]{1,200}$/.test(name) || !tree) return false;
  const base = path.basename(path.resolve(tree)).toLowerCase(), want = name.toLowerCase();
  return base === want || (base.startsWith(`${want}.`) && /^[0-9]+$/.test(base.slice(want.length + 1)));
}
// The lease of the farm author-check job that runs in this tree, proven from the worker's beat. -> { ok, reason, job }
function headOf(tree) {
  const r = spawnSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { env: require('../repo-paths.cjs').closedGitEnv(), encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return r.status === 0 ? String(r.stdout || '').trim() : null;
}
function farmLease({ farmDir, tree, host, now, alive = aliveProcess, head = headOf, files = fs }) {
  const refuse = reason => ({ ok: false, reason });
  if (!farmDir) return refuse('no-work-root');
  if (!tree) return refuse('no-tree');
  let beat;
  try { beat = JSON.parse(files.readFileSync(path.join(farmDir, 'beat.json'), 'utf8')); } catch { return refuse('beat-unreadable'); }
  if (!isPlain(beat) || !isPlain(beat.job) || !isPlain(beat.job.lease) || !isPlain(beat.lease)) return refuse('beat-no-lease');
  const at = Date.parse(beat.at);
  if (!Number.isFinite(at) || now - at > BEAT_FRESH_MS || at - now > 60e3) return refuse('beat-stale');
  const job = beat.job; const upper = v => String(v || '').toUpperCase();
  if (upper(beat.host) !== upper(host) || upper(job.lease.host) !== upper(host)) return refuse('host');
  if (job.kind !== LEASE_KIND) return refuse('kind');
  if (typeof job.lease.leaseId !== 'string' || !job.lease.leaseId || beat.lease.leaseId !== job.lease.leaseId || beat.lease.jobId !== job.id) return refuse('lease');
  if (!jobTreeNamed(job.name, tree)) return refuse('tree');
  if (typeof job.sha !== 'string' || !/^[0-9a-f]{40}$/.test(job.sha) || head(tree) !== job.sha) return refuse('head');
  if (!Number.isSafeInteger(beat.pid) || beat.pid <= 0 || !alive(beat.pid)) return refuse('worker-dead');
  return { ok: true, reason: null, job: { id: job.id, name: job.name, sha: job.sha, leaseId: job.lease.leaseId } };
}

// A free slot goes to the train first; a non-train caller takes it only when no train waits and fewer tickets are ahead of it
// than there are free slots.
function slotFree({ running, cap, isTrain, trainWaiting, ahead }) {
  if (!(running < cap)) return false;
  return isTrain || (!trainWaiting && ahead < cap - running);
}

function powershell(script, spawn) {
  const prelude = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; ";
  const r = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', prelude + script], { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return r.status === 0 ? String(r.stdout || '').trim() : null;
}
// One JSON row preserves embedded line breaks, tabs and Unicode in command lines.
// A row without a usable start is kept (fail-closed), never silently dropped.
function rowOf(line) {
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (!isPlain(row) || !Number.isSafeInteger(row.pid) || row.pid <= 0 || typeof row.cmd !== 'string' || !row.cmd.trim()) return null;
  return { pid: row.pid, start: Number.isSafeInteger(row.start) && row.start > 0 ? row.start : null, cmd: row.cmd };
}
// Why a line of the table is no row: its pid (null when none can be read), its start and the reason.
function rowRejection(line, win) {
  if (!win) {
    const m = /^\s*(\d+)\s/.exec(line);
    const pid = m ? Number(m[1]) : null;
    return { pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null, start: null, reason: 'unparsable' };
  }
  let row;
  try { row = JSON.parse(line); } catch { return { pid: null, start: null, reason: 'unparsable' }; }
  if (!isPlain(row)) return { pid: null, start: null, reason: 'unparsable' };
  if (!Number.isSafeInteger(row.pid) || row.pid <= 0) return { pid: null, start: null, reason: 'no-pid' };
  return { pid: row.pid, start: Number.isSafeInteger(row.start) && row.start > 0 ? row.start : null, reason: typeof row.cmd === 'string' ? 'empty-command' : 'no-command' };
}
const posixRow = line => {
  const m = /^\s*(\d+)\s+([A-Za-z]{3}\s+[A-Za-z]{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/.exec(line);
  if (!m) return null;
  const pid = Number(m[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const at = Date.parse(m[2]);
  return { pid, start: Number.isNaN(at) ? null : at, cmd: m[3] };
};
// self: the probing process; listed says whether the query lists it (Windows lists node.exe and descriptor helpers; ps lists every process).
const selfProcess = () => ({ pid: process.pid, listed: process.platform !== 'win32' || path.basename(process.execPath).toLowerCase() === 'node.exe' });
// read-handle.cjs runs exactly these two images (cached SHA256 name or private build).
// Attribute only blank helper rows here, before rowOf rejects them. A present parent must
// be an observable node process; unknown images, malformed rows and heavy commands keep
// the normal refusal/counting path. The image is a basename, never a path or a prefix.
function withoutHelperRows(lines, selfPid) {
  const parsed = lines.map(line => { try { return JSON.parse(line); } catch { return null; } });
  const helperImage = image => typeof image === 'string' && /^read-handle(?:-[0-9a-f]{64})?\.exe$/i.exec(image)?.[0] === image;
  return lines.filter((line, index) => {
    const row = parsed[index];
    if (!isPlain(row) || !Number.isSafeInteger(row.pid) || row.pid <= 0 || row.pid === selfPid ||
        !helperImage(row.image) || (row.cmd != null && (typeof row.cmd !== 'string' || row.cmd.trim()))) return true;
    if (!Object.hasOwn(row, 'ppid')) return false;
    if (!Number.isSafeInteger(row.ppid) || row.ppid <= 0 || row.ppid === row.pid) return true;
    const parents = parsed.filter(p => isPlain(p) && p.pid === row.ppid);
    if (parents.length !== 1) return true;
    const parent = parents[0];
    const executable = typeof parent.cmd === 'string' ? (argvOf(parent.cmd)[0] || '').replace(/\\/g, '/').split('/').pop() : '';
    return typeof parent.image !== 'string' || parent.image.toLowerCase() !== 'node.exe' || !/^node(?:\.exe)?$/i.test(executable);
  });
}
// CIM can catch a node during startup/exit with no command. Re-read only those PIDs, once per
// snapshot, instead of trusting their parent or ignoring blank node rows. A successful empty
// PID query proves exit; a recovered command requires the same measured creation time. Failed,
// malformed or ambiguous reads retain the refusal. A reused PID loses the old pointer identity.
function refreshBlankNodeRows(lines, spawn, selfPid) {
  const parsed = lines.map(line => { try { return JSON.parse(line); } catch { return null; } });
  const candidates = parsed.filter(row => isPlain(row) && Number.isSafeInteger(row.pid) && row.pid > 0 &&
    Number.isSafeInteger(row.start) && row.start > 0 && typeof row.image === 'string' && row.image.toLowerCase() === 'node.exe' &&
    (row.cmd == null || (typeof row.cmd === 'string' && !row.cmd.trim())) && parsed.filter(p => isPlain(p) && p.pid === row.pid).length === 1);
  if (!candidates.length) return lines;
  const pids = new Set(candidates.map(row => row.pid));
  const filter = [...pids].map(pid => `ProcessId=${pid}`).join(' OR ');
  const out = powershell(`Start-Sleep -Milliseconds 50; @{rows=@(Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { @{pid=[long]$_.ProcessId;start=[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds();cmd=[string]$_.CommandLine;image=[string]$_.Name;ppid=[long]$_.ParentProcessId} })} | ConvertTo-Json -Compress -Depth 3`, spawn);
  let got;
  try { got = JSON.parse(out); } catch { return lines; }
  if (!isPlain(got) || !Array.isArray(got.rows) || got.rows.some(row => !isPlain(row) || !pids.has(row.pid))) return lines;
  return lines.flatMap((line, index) => {
    const row = parsed[index];
    if (!candidates.includes(row)) return [line];
    const matches = got.rows.filter(fresh => fresh.pid === row.pid);
    if (matches.length === 0) return row.pid === selfPid ? [line] : [];
    const fresh = matches[0];
    if (matches.length !== 1 || fresh.start !== row.start || typeof fresh.image !== 'string' || fresh.image.toLowerCase() !== 'node.exe') {
      return [JSON.stringify({ ...row, start: null })];
    }
    return rowOf(JSON.stringify(fresh)) ? [JSON.stringify(fresh)] : [line];
  });
}
function systemProbes(spawn = spawnSync, platform = process.platform, self = selfProcess()) {
  const win = platform === 'win32';
  // The lines of the process table, or null when the query itself failed.
  const table = () => {
    if (win) {
      const out = powershell("Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='read-handle.exe' OR Name LIKE 'read-handle-%.exe'\" | ForEach-Object { @{pid=[long]$_.ProcessId;start=[DateTimeOffset]::new($_.CreationDate).ToUnixTimeMilliseconds();cmd=[string]$_.CommandLine;image=[string]$_.Name;ppid=[long]$_.ParentProcessId} | ConvertTo-Json -Compress }", spawn);
      return out === null ? null : withoutHelperRows(refreshBlankNodeRows(out.split(/\r?\n/).filter(Boolean), spawn, self.pid), self.pid);
    }
    const r = spawn('ps', ['-eo', 'pid=,lstart=,args='], { encoding: 'utf8', timeout: 120000, env: { ...process.env, LC_ALL: 'C' } });
    return r.status === 0 ? String(r.stdout || '').split(/\r?\n/).filter(Boolean) : null;
  };
  return {
    creationTime(pid) {
      if (!Number.isSafeInteger(pid) || pid <= 0) return null;
      if (win) {
        const out = powershell(`[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`, spawn);
        const value = out === null ? NaN : Number(out);
        return Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
      }
      const r = spawn('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 120000, env: { ...process.env, LC_ALL: 'C' } });
      const value = r.status === 0 ? Date.parse(String(r.stdout || '').trim()) : NaN;
      return Number.isFinite(value) && value > 0 ? value : null;
    },
    defender() {
      if (!win) return 'not-applicable';
      const out = powershell('(Get-MpComputerStatus).BehaviorMonitorEnabled', spawn);
      return out === null ? 'unreadable' : /^true$/i.test(out) ? 'on' : 'off';
    },
    processes() {
      const lines = table();
      if (lines === null) return null;
      if (win) {
        const rows = lines.map(rowOf);
        return rows.some(row => !row) ? null : rows;
      }
      const parsed = lines.map(posixRow);
      return parsed.some(row => row === null) ? null : parsed;
    },
    // The gate's read of the same table: null when the query failed or the table misses the probing process itself (an empty
    // or cut answer); otherwise the parsed rows and, for each line that is no row, its pid and reason (never dropped).
    processRead() {
      const lines = table();
      if (lines === null) return null;
      const rows = [], unparsed = [];
      for (const line of lines) {
        const row = win ? rowOf(line) : posixRow(line);
        if (row) rows.push(row); else unparsed.push(rowRejection(line, win));
      }
      if (self.listed && ![...rows, ...unparsed].some(row => row.pid === self.pid)) return null;
      return { rows, unparsed };
    },
    freeGb: () => os.freemem() / 1024 ** 3,
  };
}

function ticketsAhead({ queueDir, ticket, alive, fs: files = fs }) {
  let names;
  try { names = files.readdirSync(queueDir).sort(); } catch (error) { return error.code === 'ENOENT' ? 0 : null; }
  let ahead = 0;
  for (const name of names) {
    if (name === ticket) break;
    const pid = Number(name.split('-')[1]);
    if (!Number.isSafeInteger(pid) || !alive(pid)) { try { files.unlinkSync(path.join(queueDir, name)); } catch { /* already gone */ } continue; }
    ahead++;
  }
  return ahead;
}

const claimPath = (dir, run) => path.join(dir, `used-${run.pid}-${run.start}.json`);
// The claim of one live run for one grant. The exclusive create decides between gates that look at the same
// time: true only for the gate that made the claim, or when the claim on disk already names this very grant.
// A claim that cannot be written or read settles nothing, so the grant stays counted.
function claimRun(dir, run, owner, mark, files) {
  const file = claimPath(dir, run);
  try { files.writeFileSync(file, `${JSON.stringify({ owner, granted: mark.started })}\n`, { flag: 'wx' }); return true; }
  catch (error) { if (!error || error.code !== 'EEXIST') return false; }
  try { const held = JSON.parse(files.readFileSync(file, 'utf8')); return isPlain(held) && held.owner === owner && held.granted === mark.started; }
  catch { return false; }
}

function listGrants(dir, owner, files, marks = new Map(), alive = () => true) {
  let names;
  try { names = files.readdirSync(dir); }
  catch (error) { return error.code === 'ENOENT' ? marks : null; }
  for (const name of names) {
    // The claim of a run whose process has ended is removed; the pid and the start in its name never fit another run.
    const claim = /^used-([1-9]\d*)-\d+\.json$/.exec(name);
    if (claim && !alive(Number(claim[1]))) { try { files.unlinkSync(path.join(dir, name)); } catch { /* already gone */ } }
    const match = /^run-([1-9]\d*)\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === owner || marks.has(pid)) continue;
    const mark = readPointer(dir, pid, files);
    if (mark.state === 'bad') {
      try { mark.started = files.statSync(path.join(dir, name)).mtimeMs; } catch { /* count until the next look */ }
    }
    marks.set(pid, mark);
  }
  return marks;
}

function openGrants(marks, dir, pointers, runs, used, alive, now, files) {
  let open = 0;
  for (const [pid, mark] of marks) {
    if (mark.settled) continue;
    const run = mark.state === 'ok' && runs.find(row => {
      const pointer = pointers.get(row.pid);
      return !used.has(row.pid) && pointer.state === 'ok' && row.start === pointer.started &&
        row.start >= mark.started && sameTree(pointer.tree, mark.tree) && claimRun(dir, row, pid, mark, files);
    });
    if (run) used.add(run.pid);
    else if (alive(pid) && (mark.started === undefined || now - mark.started < GRANT_MS)) { open++; continue; }
    mark.settled = true;
    if (mark.state === 'absent') continue;
    try { files.unlinkSync(pointerPath(dir, pid)); } catch { /* already gone */ }
  }
  return open;
}

// The path of the published grant, or undefined when it cannot be written (two attempts).
function publishGrant(dir, owner, tree, now, files) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try { return writePointer(dir, owner, { tree: tree || path.resolve('.'), started: now(), kind: 'grant' }, files); }
    catch { /* the caller counts a grant that is not written as a failed look */ }
  }
}
// The probes the gate decides on. A probe set with processRead (the system probes) reads the table up to PROCESS_READS
// times while the read fails or holds a row it cannot parse; a list still unreadable stays null (refused), and a row still
// unparsed is kept as a possible heavy run named by its pid and reason. A probe set without processRead is read as given.
function steadyProbes(probes, pause, beforeRead = () => {}) {
  if (typeof probes.processRead !== 'function') return probes;
  return { ...probes, processes() {
    let best = null;
    for (let read = 1; read <= PROCESS_READS; read++) {
      if (read > 1) pause(PROCESS_RETRY_MS);
      beforeRead();
      const got = probes.processRead();
      if (got === null) continue;
      best = got;
      if (!got.unparsed.length) break;
    }
    return best === null ? null : [...best.rows, ...best.unparsed.map(u => ({ pid: u.pid, start: u.start, cmd: '', unparsed: u.reason }))];
  } };
}
const blockingPause = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
const aliveProcess = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

async function acquire(options) {
  const cfg = options.cfg;
  const heavy = cfg.heavy;
  const files = options.fs || fs;
  const pause = options.pause || blockingPause;
  let lastRead = -Infinity;
  const markRead = options.probes ? undefined : () => { lastRead = performance.now(); };
  const probes = steadyProbes(options.probes || systemProbes(), pause, markRead);
  const now = options.now || (() => Date.now());
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const alive = options.alive || aliveProcess;
  const pid = options.pid || process.pid;
  const owner = options.owner ?? pid;
  const grantsDir = path.join(heavy.runsDir, 'grants');
  const lines = [];
  const say = line => {
    if (line.startsWith('HEAVY-GATE REFUSED fact=')) line += `; fix=${factFix(line)}`;
    lines.push(line); if (options.say) options.say(line);
  };
  const tree = options.tree ? path.resolve(options.tree) : null;
  const cap = options.cap || heavy.cap;
  const waitMs = (options.waitMinutes || heavy.waitMinutes) * 60000;
  const narrow = Boolean(options.narrow);

  // The farm lease mode proves the slot by the lease of the worker; without it the process list is read.
  let granted = false;
  if (options.farmLease === true) {
    const proof = farmLease({ farmDir: cfg.workRoot ? path.join(cfg.workRoot, 'farm-quiet') : null, tree,
      host: options.host || os.hostname(), now: now(), alive, head: options.headOf || headOf, files });
    if (!proof.ok) { say(`HEAVY-GATE REFUSED fact=farm-lease=${proof.reason}`); return { ok: false, code: 3, lines, refused: [`farm-lease=${proof.reason}`] }; }
    say(`HEAVY-GATE FARM-LEASE job=${proof.job.id} lease=${proof.job.leaseId}`);
    granted = true;
  }
  function admission() {
    // A narrow selection is not a heavy run: the environment facts are neither measured nor applied to it.
    // A proven farm author check keeps its machine facts even if a narrow marker was inherited.
    if (narrow && !granted) say('HEAVY-GATE NARROW environment facts are not applied to a narrow selection; it waits for a slot of the cap');
    else {
      // Check the environment once when the caller reaches the cap. Only live rows need run pointers.
      const processes = granted ? [] : probes.processes();
      const runs = processes === null ? null : heavyRuns(processes);
      const pointers = new Map((runs || []).map(row => [row.pid, readPointer(heavy.runsDir, row.pid, files)]));
      const defender = probes.defender();
      const facts = environmentFacts({
        version: options.version || process.version, nodeVersion: heavy.nodeVersion, defender, defenderMode: options.defender,
        freeGb: probes.freeGb(), minFreeGb: heavy.minFreeGb, processes, tree, pointers,
      });
      for (const warning of facts.warnings) say(`HEAVY-GATE WARN fact=${warning}`);
      if (facts.refused.length) {
        for (const fact of facts.refused) say(`HEAVY-GATE REFUSED fact=${fact}`);
        return { ok: false, code: 3, lines, refused: facts.refused };
      }
      // The measured machine facts, one closed line the author check copies into its receipt (it reads this line and nothing else).
      // Said only once the environment is accepted, so a refusal stays the first line of a refused gate.
      say(`HEAVY-GATE FACTS node=${options.version || process.version} defender=${defender}`);
    }
    return null;
  }

  const ticket = `${String(now()).padStart(15, '0')}-${pid}`;
  const ticketFile = path.join(heavy.queueDir, ticket);
  const dropTicket = () => { try { files.unlinkSync(ticketFile); } catch { /* none */ } };
  const trainWaiting = () => { try { return now() - files.statSync(heavy.trainFlag).mtimeMs < heavy.trainFlagMs; } catch { return false; } };
  const dropFlag = () => { try { files.unlinkSync(heavy.trainFlag); } catch { /* none */ } };
  if (!options.train) { try { files.mkdirSync(heavy.queueDir, { recursive: true }); files.writeFileSync(ticketFile, `${tree || ''}\n`); } catch { /* the queue is advisory */ } }
  const pollMs = Math.max(MIN_SNAPSHOT_MS, heavy.pollMs ?? 5000);
  let fault, failures = 0;
  const position = () => {
    const place = options.train ? 0 : ticketsAhead({ queueDir: heavy.queueDir, ticket, alive, fs: files });
    if (place !== null) return place;
    if (granted) return 0;
    fault = 'queue=unreadable';
    return null;
  };
  const deadline = now() + waitMs;
  // The answer of a wait that passed its deadline: both waits of the loop end through it.
  const noSlot = () => {
    say(`HEAVY-GATE REFUSED fact=no-slot heavy-runs=${running} cap=${cap} after ${options.waitMinutes || heavy.waitMinutes} min`);
    return { ok: false, code: 3, lines };
  };
  let checked = false;
  let nextPoll = -Infinity;
  let lastSnapshot = -Infinity;
  let lastMessage = -Infinity;
  let lastPlace;
  let running = '?';
  let pids = '?';
  let open = 0;
  try {
    for (;;) {
      if (fault) {
        // A look that could not be completed. Every such look counts, whatever failed in it; only a completed look
        // resets the count. The wait before the repeat is under the deadline like every other wait of the gate.
        const fact = fault;
        failures += 1;
        if (failures >= PROCESS_READS) {
          say(`HEAVY-GATE REFUSED fact=${fact}`);
          return { ok: false, code: 3, lines, refused: [fact] };
        }
        else if (deadline < now()) return noSlot();
        say(`HEAVY-GATE waiting fact=${fact}`);
        fault = undefined;
        lastSnapshot = -Infinity;
        nextPoll = Math.max(now(), nextPoll) + pollMs;
        await sleep(pollMs);
      }
      const ahead = position();
      if (ahead === null) continue;
      // A completed sleep advances the polling schedule even when the caller
      // supplies a virtual sleep without a matching clock. Deadlines use now().
      const at = Math.max(now(), nextPoll);
      // Followers refresh once a minute until promoted. Only the head and the
      // train need a fast refresh even when the machine stays saturated.
      const interval = ahead === 0 ? pollMs : Math.max(60000, pollMs);
      if (ahead < cap && at - lastSnapshot >= interval) {
        if (!checked) {
          const refusal = admission();
          if (refusal) return refusal;
          checked = true;
          // The full gate has a separate admission read. Space the two physical
          // queries even on a fast host, then check the queue again.
          const remaining = MIN_SNAPSHOT_MS - (performance.now() - lastRead);
          if (remaining > 0) pause(remaining);
          if (position() !== ahead) continue;
        }
        const marks = granted ? new Map() : listGrants(grantsDir, owner, files, undefined, alive);
        if (marks === null) { fault = 'grants=unreadable'; continue; }
        lastSnapshot = at;
        const live = granted ? [] : probes.processes();
        if (live === null && narrow) { say('HEAVY-GATE WARN fact=process-list=unreadable; the narrow selection starts uncounted'); return { ok: true, code: 0, lines }; }
        if (live === null) { say('HEAVY-GATE REFUSED fact=process-list=unreadable'); return { ok: false, code: 3, lines }; }
        const runs = heavyRuns(live);
        const livePointers = new Map(runs.map(row => [row.pid, readPointer(heavy.runsDir, row.pid, files)]));
        const identityRefusals = narrow ? [] : attribute({ runs, pointers: livePointers, tree });
        if (identityRefusals.length) {
          // A runner is listed a moment before it registers. While a grant of another caller is published, a run
          // that is only unregistered repeats the look (a failed look, counted as such); nothing starts meanwhile.
          if (marks.size > 0 && identityRefusals.every(fact => /^unknown-heavy-run=pid \d+$/.test(fact))) { fault = identityRefusals[0]; continue; }
          for (const fact of identityRefusals) say(`HEAVY-GATE REFUSED fact=${fact}`);
          return { ok: false, code: 3, lines, refused: identityRefusals };
        }
        running = runs.length;
        pids = runs.map(row => row.pid ?? '?').join(',') || 'none';
        if (options.train) { try { files.mkdirSync(path.dirname(heavy.trainFlag), { recursive: true }); files.writeFileSync(heavy.trainFlag, `${pid} ${tree || ''}\n`); } catch { /* the flag is advisory */ } }
        const used = new Set();
        const free = () => {
          open = openGrants(marks, grantsDir, livePointers, runs, used, alive, now(), files);
          return slotFree({ running: running + open, cap, isTrain: Boolean(options.train), trainWaiting: options.train ? false : trainWaiting(), ahead });
        };
        if (free()) {
          const grant = granted ? undefined : publishGrant(grantsDir, owner, tree, now, files);
          if (!granted && !grant) { fault = 'grants=unwritable'; continue; }
          const latest = granted ? marks : listGrants(grantsDir, owner, files, marks);
          if (latest !== null && free() && position() === ahead) {
            say(`HEAVY-GATE OK heavy-runs=${running} cap=${cap} free-memory=${probes.freeGb().toFixed(1)}GB node=${options.version || process.version}`);
            return { ok: true, code: 0, lines, grant };
          }
          if (grant) try { files.unlinkSync(grant); } catch { /* already gone */ }
          if (latest === null) fault = 'grants=unreadable';
          if (fault) continue;
        }
      }
      failures = 0;
      if (now() > deadline) {
        return noSlot();
      }
      if (ahead !== lastPlace || at - lastMessage >= 60000) {
        say(`HEAVY-GATE waiting heavy-runs=${running} cap=${cap} place=${ahead + 1} live-runs=${pids}${open ? ` granted=${open}` : ''}`);
        lastPlace = ahead;
        lastMessage = at;
      }
      nextPoll = at + pollMs;
      await sleep(pollMs);
    }
  } finally {
    // The grant is already visible when the ticket goes.
    dropTicket();
    if (options.train) dropFlag();
  }
}

// One name for the tree, one resolved root: --tree beats PROTOCOL_HEAVY_TREE, the env beats the cwd.
// The chosen source is validated: an empty or whitespace value of a chosen source is a usage error,
// never a silent cwd fallback, and a chosen empty env never breaks a CLI override. A relative value
// resolves against the gate's cwd. The key is read case-insensitively (a Windows child may spell it
// in any case).
function envTree(env) {
  for (const name of Object.keys(env || {})) if (name.toUpperCase() === TREE_KEY) return env[name];
  return undefined;
}
function resolveTree({ cli, env, cwd }) {
  let raw;
  let source;
  if (cli !== undefined) { raw = cli; source = '--tree'; }
  else {
    const value = envTree(env);
    if (value !== undefined) { raw = value; source = TREE_KEY; }
    else { raw = cwd; source = 'cwd'; }
  }
  if (typeof raw !== 'string' || raw.trim() === '') return { ok: false, source, reason: `${source} names no directory` };
  return { ok: true, source, root: path.resolve(cwd, raw) };
}

function usage() { return 'usage: heavy-gate.cjs [--tree DIR] [--wait-minutes N] [--cap N] [--train] [--defender warn] [--farm-lease] [-- COMMAND ARGS...]\nthe tree comes from --tree, PROTOCOL_HEAVY_TREE or the cwd, in that order\n'; }

// A refused measurement names the corrective action without weakening the check.
function factFix(line) {
  if (line.includes('fact=node=')) return 'run with the documented Node runtime';
  if (line.includes('fact=defender')) return 'ask the owner to verify Get-MpComputerStatus and disable behavior monitoring by administrator policy';
  if (line.includes('fact=free-memory=')) return 'free memory or wait for other work to finish';
  if (line.includes('fact=process-list=')) return 'restore access to the OS process query and retry';
  if (line.includes('fact=queue=')) return 'restore access to the heavy-queue folder and retry';
  if (line.includes('fact=grants=')) return 'restore access to the heavy-runs/grants folder and retry';
  if (line.includes('fact=process-row=')) return 'retry when the named process has ended or its run is in the run registry; the row counts as a possible heavy run';
  if (line.includes('fact=same-tree-run-live=')) return 'wait for the live run on this tree to finish';
  if (line.includes('fact=no-slot')) return 'wait for a local slot or ask the operator to run on the farm';
  return 'restore the live run registry with verified process start and tree identity';
}

async function main(argv, deps = {}) {
  const args = argv.slice();
  const split = args.indexOf('--');
  const command = split >= 0 ? args.splice(split).slice(1) : [];
  const value = name => { const i = args.indexOf(name); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
  const flag = name => { const i = args.indexOf(name); if (i < 0) return false; args.splice(i, 1); return true; };
  const treeGiven = args.includes('--tree');
  const tree = value('--tree');
  const waitValue = value('--wait-minutes') || (deps.env || process.env).HEAVY_WAIT_MINUTES;
  const env = deps.env || process.env;
  const overrideKeys = Object.keys(env).filter(key => key.toUpperCase() === CAP_KEY);
  if (new Set(overrideKeys.map(key => env[key])).size > 1) {
    process.stderr.write(`heavy-gate: ${CAP_KEY} is set in two spellings with different values\n`);
    return 2;
  }
  const override = overrideKeys.length ? env[overrideKeys[0]] : undefined;
  if (override !== undefined && (typeof override !== 'string' || !CAP_RANGE.test(override))) {
    process.stderr.write(`heavy-gate: ${CAP_KEY} must be an integer 1 to 16\n`);
    return 2;
  }
  const capValue = value('--cap') ?? override;
  if (capValue !== override && !CAP_RANGE.test(String(capValue))) {
    process.stderr.write('heavy-gate: --cap must be an integer 1 to 16\n');
    return 2;
  }
  const defender = value('--defender');
  const farmLeaseMode = flag('--farm-lease');
  const train = flag('--train');
  if (treeGiven && tree === undefined) { process.stderr.write(usage()); return 2; }
  if (farmLeaseMode && (train || command.length)) { process.stderr.write('heavy-gate: the farm lease admits one author check only (no --train, no command)\n'); return 2; }
  if (args.length || (split >= 0 && !command.length) || (defender !== undefined && defender !== 'warn')) { process.stderr.write(usage()); return 2; }
  const number = (text, what) => {
    if (text === undefined) return undefined;
    const n = Number(text);
    if (!Number.isSafeInteger(n) || n <= 0) { process.stderr.write(`heavy-gate: ${what} must be a positive integer\n`); return null; }
    return n;
  };
  const waitMinutes = number(waitValue, '--wait-minutes');
  const cap = number(capValue, '--cap');
  if (waitMinutes === null || cap === null) return 2;
  const chosen = resolveTree({ cli: tree, env, cwd: deps.cwd || process.cwd() });
  if (!chosen.ok) { process.stderr.write(`heavy-gate: ${chosen.reason}\n` + usage()); return 2; }
  if (!deps.cfg && !fs.statSync(chosen.root, { throwIfNoEntry: false })?.isDirectory()) { process.stderr.write(`heavy-gate: ${chosen.source} names no directory: ${chosen.root}\n`); return 2; }
  // One resolved root feeds the configuration and the slot alike.
  let cfg;
  try { cfg = deps.cfg || (deps.load || load)({ root: chosen.root, env }); }
  catch (e) { process.stderr.write(`${e.message}\n`); return 2; }
  const parent = String(deps.ppid || process.ppid);
  const narrow = !farmLeaseMode && !command.length && Object.keys(env).some(key => key.toUpperCase() === NARROW_KEY && env[key] === parent);
  const result = await (deps.runAcquire || acquire)({ cfg, tree: chosen.root, owner: command.length ? process.pid : Number(parent),
    waitMinutes, cap, train, defender, narrow, ...(farmLeaseMode ? { farmLease: true } : {}), say: line => process.stdout.write(`${line}\n`), ...deps.acquire });
  if (!result.ok) return result.code;
  if (!command.length) return 0;
  // The managed child: its cwd is the resolved tree, its env never carries the tree key, and a
  // pointer in the run registry names it, so its process line needs no worktree path. The command
  // itself is arbitrary: its arguments are never rewritten.
  const exe = command[0] === 'node' ? process.execPath : command[0];
  const files = deps.fs || fs;
  const childEnv = { ...env };
  for (const key of Object.keys(childEnv)) if (key.toUpperCase() === TREE_KEY) delete childEnv[key];
  const child = (deps.spawnChild || spawn)(exe, command.slice(1), { cwd: chosen.root, env: childEnv, stdio: 'inherit', windowsHide: true });
  // Subscribe before the synchronous creation-time probe: close/error may already be queued.
  const ended = new Promise(resolve => {
    child.on('error', error => { process.stderr.write(`heavy-gate: cannot start ${command[0]} (${error.code || 'spawn error'})\n`); resolve(2); });
    child.on('close', (code, signal) => resolve(signal ? 1 : (code === null || code === undefined ? 1 : code)));
  });
  if (!Number.isSafeInteger(child.pid) || child.pid <= 0) return ended;
  let pointer;
  try {
    const started = (deps.creationTime || systemProbes().creationTime)(child.pid);
    if (!Number.isSafeInteger(started) || started <= 0) throw new Error('process start is unverified');
    pointer = writePointer(cfg.heavy.runsDir, child.pid, { tree: chosen.root, started, kind: 'gate-child' }, files);
  }
  catch (error) {
    child.kill();
    process.stderr.write(`heavy-gate: cannot register the run (${error.code || error.message}); the command was stopped\n`);
    await ended;
    return 2;
  }
  const status = await ended;
  // The grant stays published while the command runs: a gate whose process list is older than the registration
  // still counts it. A look that sees the registered command claims it and removes the grant earlier.
  if (result.grant) try { files.unlinkSync(result.grant); } catch { /* already settled */ }
  try { files.unlinkSync(pointer); } catch { /* leaked: the pid is dead, the pointer is stale and ignored */ }
  return status;
}

function versionOk(version, prefix) {
  const want = `v${prefix}`;
  return version === want || String(version).startsWith(`${want}.`);
}

module.exports = { isHeavyCommand, isGate, heavyRuns, mentionsTree, sameTree, environmentFacts, attribute, readPointer, writePointer, pointerPath, resolveTree, envTree, slotFree, ticketsAhead, systemProbes, steadyProbes, acquire, main, farmLease, jobTreeNamed, TREE_KEY, POINTER_SCHEMA, BEAT_FRESH_MS, LEASE_KIND, NARROW_KEY, PROCESS_READS, PROCESS_RETRY_MS };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) main(process.argv.slice(2)).then(code => { process.exitCode = code; }, e => { process.stderr.write(`${e.message}\n`); process.exitCode = 2; });
