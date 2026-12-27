#!/usr/bin/env node
'use strict';

// Unified Operator CLI for AI Collaboration Protocol.
// Provides unified `doctor`, `status`, and command dispatching.

const fs = require('node:fs');
const path = require('node:path');
const childProcess = require('node:child_process');
const { requireVersion } = require('./lib/protocol-version.cjs');

function findRoot(dir = process.cwd()) {
  let current = path.resolve(dir);
  while (true) {
    if (fs.existsSync(path.join(current, 'AGENTS.md')) && fs.existsSync(path.join(current, '.ai'))) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return path.resolve(dir);
}

// No shell anywhere. Commands are argv arrays passed to spawnSync with
// shell:false, so no /bin/sh or cmd.exe ever expands $PSVersionTable or a path.
function runArgv(argv, cwd) {
  try {
    const r = childProcess.spawnSync(argv[0], argv.slice(1), {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      shell: false, windowsHide: true,
    });
    if (r.error) return { ok: false, error: r.error.message, output: '' };
    if (r.status !== 0) return { ok: false, error: `exit status ${r.status}`, output: (r.stdout || '').trim() };
    return { ok: true, output: (r.stdout || '').trim() };
  } catch (err) {
    return { ok: false, error: err.message, output: '' };
  }
}

const PS_VERSION_ARGV = ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'];

function probePowerShell(root) {
  return {
    powershell: runArgv(['powershell', ...PS_VERSION_ARGV], root),
    pwsh: runArgv(['pwsh', ...PS_VERSION_ARGV], root),
  };
}

function doctor(root, options = {}) {
  console.log('AI Collaboration Protocol - Health Diagnostic (doctor)');
  console.log(`Repository Root: ${root}\n`);
  let issues = 0;

  // 0. Root path length on the real root, before any probe. A refusal is a failure; every other check still runs.
  console.log('=== 0. Root Path Length ===');
  let lengthManifest = null;
  try {
    lengthManifest = JSON.parse(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT' && !(e instanceof SyntaxError)) throw e;
    console.log('[SKIP] no readable protocol-manifest.json; section 2 reports it');
  }
  if (lengthManifest && typeof lengthManifest === 'object') {
    const length = require('./lib/root-length.cjs');
    const findings = new Set();
    for (const operation of ['install', 'check', 'update']) {
      try {
        length.preflight(root, lengthManifest, operation, { ...options, log: s => findings.add(`[WARN] ${s}`) });
      } catch (e) {
        if (!/^PATH_LENGTH/.test(e.message)) throw e;
        findings.add(`[FAIL] ${e.message}`);
      }
    }
    for (const line of findings) console.log(line);
    issues += [...findings].filter(line => line.startsWith('[FAIL]')).length;
    if (!findings.size) console.log('[PASS] Root path length fits install, check and update');
  }

  // 1. Runtime dependencies
  console.log('\n=== 1. Runtime Environment ===');
  const nodeVer = process.version;
  const nodeMajor = parseInt(nodeVer.replace('v', '').split('.')[0], 10);
  if (nodeMajor >= 18) {
    console.log(`[PASS] Node.js: ${nodeVer} (>= 18.0.0 required)`);
  } else {
    console.log(`[FAIL] Node.js: ${nodeVer} is too old (>= 18.0.0 required)`);
    issues++;
  }

  const gitRes = runArgv(['git', '--version'], root);
  if (gitRes.ok) {
    console.log(`[PASS] Git: ${gitRes.output}`);
  } else {
    console.log('[FAIL] Git executable not found in PATH');
    issues++;
  }

  const currentPlatform = options.platform || process.platform;
  if (currentPlatform !== 'win32') {
    console.log(`[SKIP] platform=${currentPlatform} reason=powershell-only-check check=doctor-powershell`);
  } else {
    const { powershell: psRes, pwsh: pwshRes } = probePowerShell(root);
    if (pwshRes.ok) {
      console.log(`[PASS] PowerShell Core (pwsh): ${pwshRes.output}`);
    } else if (psRes.ok) {
      console.log(`[PASS] Windows PowerShell: ${psRes.output}`);
    } else {
      console.log('[FAIL] Neither pwsh nor powershell found in PATH');
      issues++;
    }
  }

  // 2. Protocol workspace structure
  console.log('\n=== 2. Protocol Structure & Manifest ===');
  const manifestPath = path.join(root, 'protocol-manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      requireVersion(manifest.protocolVersion);
      console.log(`[PASS] protocol-manifest.json present (role: ${manifest.role || 'unknown'}, version: ${manifest.protocolVersion || 'unknown'})`);
    } catch {
      console.log('[FAIL] protocol-manifest.json is invalid JSON or has an invalid protocol version');
      issues++;
    }
  } else {
    console.log('[FAIL] protocol-manifest.json missing');
    issues++;
  }

  const coreDocs = ['AGENTS.md', '.ai/TASK.md', '.ai/PLAN.md', '.ai/DECISIONS.md', '.ai/ARCHIVE.md'];
  for (const doc of coreDocs) {
    const full = path.join(root, doc);
    if (fs.existsSync(full)) {
      console.log(`[PASS] ${doc} present`);
    } else {
      console.log(`[FAIL] ${doc} missing`);
      issues++;
    }
  }

  // 3. Concurrency and Lock Health
  console.log('\n=== 3. Lock & Operation Gate Status ===');
  const lockModule = require('./protocol-lock.cjs');
  try {
    const lockStatus = lockModule.operate(root, 'status');
    if (lockStatus.lock) {
      console.log(`[WARN] Lock held by: ${lockStatus.lock.owner} (held for ${lockStatus.lock.heldForMinutes || 0}m, alive: ${lockStatus.lock.alive})`);
    } else {
      console.log('[PASS] Shared writer lock is free (lock: null)');
    }
    if (lockStatus.operationInProgress) {
      console.log('[WARN] Operation gate is currently active');
    } else {
      console.log('[PASS] Operation gate clean');
    }
  } catch (err) {
    console.log(`[FAIL] Lock inspection error: ${err.message}`);
    issues++;
  }

  // 4. Document size limits
  console.log('\n=== 4. Document Limits ===');
  const archiveModule = require('./protocol-archive.cjs');
  archiveModule.archiveStatus(root);

  // 5. Merkle chain integrity audit
  console.log('\n=== 5. Merkle Chain & Integrity Audit ===');
  const handoffModule = require('./protocol-handoff.cjs');
  const worklogDir = path.join(root, '.ai', 'worklog');
  if (fs.existsSync(worklogDir)) {
    const journals = fs.readdirSync(worklogDir)
      .filter(name => name.endsWith('.md') && name !== 'README.md');
    let chainErrors = 0;
    let unauthenticatedCount = 0;
    for (const j of journals) {
      const jPath = path.join(worklogDir, j);
      const chain = handoffModule.verifyJournalChain(root, jPath, true);
      if (!chain.ok) {
        console.log(`[FAIL] .ai/worklog/${j}: ${chain.reason}`);
        chainErrors++;
        issues++;
      }
      const ev = handoffModule.readEvidence(jPath);
      if (ev && !ev.authenticated) {
        unauthenticatedCount++;
      }
    }
    if (chainErrors === 0) {
      console.log(`[PASS] Merkle chains verified across ${journals.length} journal(s) (deep audit)`);
    }
    if (unauthenticatedCount > 0) {
      let role = 'installed';
      const manifestPath = path.join(root, 'protocol-manifest.json');
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
          role = manifest.role || 'installed';
        } catch {}
      }
      if (role === 'source') {
        console.log(`[WARN] Legacy unauthenticated Evidence receipts: ${unauthenticatedCount} journal(s) (re-record to upgrade to format 2)`);
      } else {
        console.log(`[INFO] Legacy unauthenticated Evidence receipts: ${unauthenticatedCount} journal(s)`);
      }
    }
  }

  console.log('\n======================================');
  if (issues === 0) {
    console.log('Verdict: Protocol Healthy. All checks passed.');
  } else {
    console.log(`Verdict: Issues Found (${issues} failure(s)). Inspect details above.`);
    process.exitCode = 1;
  }
}

function status(root) {
  console.log('AI Collaboration Protocol - Status');
  console.log(`Root: ${root}\n`);
  const lockModule = require('./protocol-lock.cjs');
  const lockStatus = lockModule.operate(root, 'status');
  console.log(`Lock: ${lockStatus.lock ? lockStatus.lock.owner + ' (alive: ' + lockStatus.lock.alive + ')' : 'free'}`);

  const archiveModule = require('./protocol-archive.cjs');
  archiveModule.archiveStatus(root);
}

function clean(root, options = {}) {
  // Report only unless --apply is given: --dry-run always wins over --apply.
  const dryRun = !options.apply || Boolean(options.dryRun);
  console.log('AI Collaboration Protocol - Maintenance & Cleanup');
  console.log(`Repository Root: ${root}`);
  console.log(dryRun
    ? 'Mode: report only, nothing is changed. Run "clean --apply" to apply.\n'
    : 'Mode: apply. Files are moved into .ai/runtime/pruned and .ai/runtime/quarantine, never deleted.\n');
  const sessionModule = require('./protocol-session.cjs');

  let errors = 0;

  console.log('--- 1. Quarantining empty journals ---');
  const pruneArgs = ['prune', '--root', root];
  if (dryRun) pruneArgs.push('--dry-run');
  if (options.force) pruneArgs.push('--force');
  try { sessionModule.main(pruneArgs); } catch (e) {
    process.stderr.write(`Prune error: ${e.message}\n`);
    errors++;
  }

  console.log('\n--- 2. Cleaning runtime snapshots & temporary files ---');
  const cleanArgs = ['cleanup-runtime', '--root', root];
  if (dryRun) cleanArgs.push('--dry-run');
  else cleanArgs.push('--apply');
  if (options.force) cleanArgs.push('--force');
  try { sessionModule.main(cleanArgs); } catch (e) {
    process.stderr.write(`Cleanup error: ${e.message}\n`);
    errors++;
  }

  if (errors > 0) {
    process.exitCode = 1;
  }
}

function telemetry(root) {
  const hooks = require('./protocol-hooks.cjs');
  console.log('AI Collaboration Protocol - Telemetry & Efficiency Metrics');
  console.log(`Repository Root: ${root}\n`);

  const worklogDir = path.join(root, '.ai', 'worklog');
  const archivePath = path.join(root, '.ai', 'ARCHIVE.md');

  const journals = fs.existsSync(worklogDir)
    ? fs.readdirSync(worklogDir).filter(name => name.endsWith('.md') && name !== 'README.md')
    : [];

  let activeEntries = 0;
  let certifiedEntries = 0;
  let chainedEntries = 0;
  const agentCounts = {};

  // Entries are read through the one entry text model: a fenced example is entry text, never a label or a block.
  const entryText = require('./lib/entry-text.cjs');
  function processText(text) {
    for (const section of entryText.datedSections(text, hooks.DATE_HEADING_REGEX)) {
      activeEntries++;
      const agentValue = entryText.entryField(section, 'Agent');
      if (agentValue) {
        const agent = agentValue.split('\n')[0].trim().toLowerCase();
        agentCounts[agent] = (agentCounts[agent] || 0) + 1;
      }
      if (entryText.evidenceField(section) !== null) {
        certifiedEntries++;
      }
      if (/^sha256:[a-f0-9]{64}/.test(entryText.parseEvidenceBlock(section).parentEntry || '')) {
        chainedEntries++;
      }
    }
  }

  for (const j of journals) {
    try {
      const content = fs.readFileSync(path.join(worklogDir, j), 'utf8');
      processText(content);
    } catch { }
  }

  let archivedCount = 0;
  if (fs.existsSync(archivePath)) {
    try {
      const archiveText = fs.readFileSync(archivePath, 'utf8');
      archivedCount = entryText.datedSections(archiveText, hooks.DATE_HEADING_REGEX).length;
    } catch { }
  }

  console.log('=== Collaboration Overview ===');
  console.log(`Active Journals:    ${journals.length}`);
  console.log(`Active Entries:     ${activeEntries}`);
  console.log(`Archived Entries:   ${archivedCount}`);
  console.log(`Total Hand-offs:    ${activeEntries + archivedCount}`);
  console.log(`Certified Evidence: ${certifiedEntries} entries`);
  console.log(`Merkle Chained:     ${chainedEntries} entries\n`);

  console.log('=== Activity by Assistant ===');
  const sortedAgents = Object.entries(agentCounts).sort((a, b) => b[1] - a[1]);
  if (sortedAgents.length) {
    for (const [agent, count] of sortedAgents) {
      const bar = '#'.repeat(Math.min(count, 30));
      console.log(`  ${agent.padEnd(14)} : ${count.toString().padStart(3)} [${bar}]`);
    }
  } else {
    console.log('  No agent entries recorded yet.');
  }

  console.log('\n=== Storage & Runtime Footprint ===');
  const runtimeDir = path.join(root, '.ai', 'runtime');
  if (fs.existsSync(runtimeDir)) {
    const runtimeFiles = fs.readdirSync(runtimeDir).filter(f => !fs.statSync(path.join(runtimeDir, f)).isDirectory());
    console.log(`Active Runtime Artifacts: ${runtimeFiles.length} file(s)`);
  }
}

function version(root = path.resolve(__dirname, '../..')) {
  const product = path.join(root, 'PRODUCT-VERSION.json');
  const file = fs.existsSync(product) ? product : path.join(root, 'protocol-manifest.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  return requireVersion(file === product ? data.version : data.protocolVersion);
}
function printUsage() {
  const catalog = require('./lib/command-help.cjs');
  console.log(`AI Collaboration Protocol CLI (v${version()})

Usage: node .ai/bin/protocol.cjs <command> [options]

Commands:
  registry init --root HOST  Create an absent host client registry (clients/1)
  registry check --root HOST Validate an existing host client registry without writing it
  kernel-files --root HOST [--json]  List recorded kernel files and project additions, read-only
               Removing kernel files is planned for 2.0.4; this command removes nothing
  doctor       Run diagnostic health check of tools, locks, and workspace
  status       Display active lock holder and document storage limits
  clean        Report empty journals and orphaned/stale runtime files; with --apply move them into .ai/runtime/pruned
               and .ai/runtime/quarantine/<stamp> (nothing is deleted; restore: protocol-session.cjs restore-runtime)
               clean [--apply] [--dry-run] [--force]
  telemetry    Display collaboration statistics, agent participation, and integrity metrics
  help         Show this help message

Command files (node <path> --help):
${catalog.commandCatalog().map(row => `  ${row.path}  ${row.summary}`).join('\n')}
`);
}

function main() {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === 'kernel-files') {
    process.exitCode = require('./lib/kernel-files.cjs').main(args.slice(1));
    return;
  }
  if (command === 'registry') {
    if (args.length !== 4 || !['init', 'check'].includes(args[1]) || args[2] !== '--root' || !args[3]) {
      console.error('Usage: node .ai/bin/protocol.cjs registry init|check --root HOST');
      process.exitCode = 2;
      return;
    }
    try {
      const api = require('./lib/client-registry.cjs');
      if (args[1] === 'check') {
        const registry = api.read(undefined, args[3], api.validateRegistry);
        console.log(`CLIENT_REGISTRY_VALID file=${JSON.stringify(api.resolve(undefined, args[3]).file)} clients=${Object.keys(registry.clients).length}; existing bytes preserved`);
      } else {
        const file = api.init(args[3]);
        console.log(`CLIENT_REGISTRY_CREATED file=${JSON.stringify(file)}; register and verify clients explicitly`);
      }
    } catch (error) {
      console.error(error.code && error.code.startsWith('CLIENT_REGISTRY_') ? error.message : 'CLIENT_REGISTRY_UNSAFE');
      process.exitCode = 2;
    }
    return;
  }
  const root = findRoot();
  const options = {
    dryRun: args.includes('--dry-run'),
    apply: args.includes('--apply'),
    force: args.includes('--force'),
  };

  if (command === 'doctor') {
    doctor(root);
  } else if (command === 'status') {
    status(root);
  } else if (command === 'clean') {
    clean(root, options);
  } else if (command === 'telemetry') {
    telemetry(root);
  } else if (command === 'help' || !command || command === '--help' || command === '-h') {
    printUsage();
  } else {
    console.error(`Unknown command: ${command}`);
    printUsage();
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { doctor, status, clean, telemetry, findRoot, runArgv, probePowerShell, version };
