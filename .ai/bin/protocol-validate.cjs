#!/usr/bin/env node
'use strict';

// Node validator entry and CLI.
// The entry owns the exact check order and the rendering;
// the modules under validator/ export per-check functions and never print.
// All contract-map sections are implemented: entry (CM-01..CM-05, CM-47),
// repository (CM-06..CM-14), text (CM-15..CM-19, CM-21..CM-24, CM-45, CM-70),
// platform (CM-25..CM-29, CM-40..CM-43, CM-46, CM-20 as the one PowerShell
// parser subprocess), governance (CM-30..CM-33, CM-44) and gate structure
// (CM-34..CM-39). CM-70 is the encoding guard added by PROTO-DEC-0153 item 7.
// CM-71 is the rule-20 owner-words check:
// ADVISORY, WARN only, never FAIL, until a separate owner word activates it
// (validator/owner-words.cjs). CM-78 is the prompt/report line-cap check of
// AGENTS.md section 2 item 3 (validator/text.cjs), WARN by default, source role
// only. coverage.notImplemented is empty; the migration is
// complete; direct callers use this Node entry.
//
// Public API:
//   validate(root, options) -> { diagnostics, counts, exitCode, coverage }
// Synchronous, no global state, no import-time execution, no printing, no
// cwd/env mutation, no persistent cache.
//
// CLI: node protocol-validate.cjs [--root <abs>] [--quiet]
// Unknown arguments fail. --quiet suppresses PASS lines only. Exit 0 when no
// check failed, 1 otherwise (CM-47).
//
// Timing: with PROTOCOL_TIMING_DIR set, one JSON line per run is
// appended to <dir>/node.jsonl; without the variable nothing changes.

const fs = require('node:fs');
const path = require('node:path');
const repository = require('./validator/repository.cjs');
const text = require('./validator/text.cjs');
const governance = require('./validator/governance.cjs');
const gateStructure = require('./validator/gate-structure.cjs');
const platform = require('./validator/platform.cjs');
const ownerWords = require('./validator/owner-words.cjs');
const warningPolicy = require('./validator/warnings.cjs');
const reviewAcceptance = require('./validator/review-acceptance.cjs');
const authorReport = require('./lib/author-report.cjs');
const gitHooks = require('./validator/git-hooks.cjs');
const bypassRegister = require('./lib/bypass-register.cjs');
const flakeQuarantine = require('./lib/flake-quarantine.cjs');
const powershellInventory = require('./validator/powershell.cjs');

const EXECUTED_CHECKS = ['CM-01', 'CM-02', 'CM-03', 'CM-04', 'CM-05', 'CM-06', 'CM-07',
  'CM-08', 'CM-09', 'CM-10', 'CM-11', 'CM-12', 'CM-13', 'CM-14', 'CM-15', 'CM-16', 'CM-17',
  'CM-18', 'CM-19', 'CM-20', 'CM-21', 'CM-22', 'CM-23', 'CM-24', 'CM-25', 'CM-26', 'CM-27',
  'CM-28', 'CM-29', 'CM-30', 'CM-31', 'CM-32', 'CM-33', 'CM-34', 'CM-35', 'CM-36', 'CM-37',
  'CM-38', 'CM-39', 'CM-40', 'CM-41', 'CM-42', 'CM-43', 'CM-44', 'CM-45', 'CM-46', 'CM-47',
  'CM-70', 'CM-71', 'CM-72', 'CM-73', 'CM-74', 'CM-75', 'CM-76', 'CM-77', 'CM-78', 'CM-79', 'CM-80', 'CM-81', 'CM-82', 'CM-83', 'CM-84', 'CM-85'];
const NOT_IMPLEMENTED_CHECKS = [];

function validate(root, options = {}) {
  let diagnostics = [];
  const report = (id, status, message, relativePath) => {
    diagnostics.push({ id, status, path: relativePath === undefined ? null : relativePath, message });
  };

  // Check order follows the validator contract map.
  const manifest = repository.loadManifest(root, report);
  const required = manifest.required;
  repository.checkRequiredFiles(root, required, report);

  const paths = [...required];
  const gitState = repository.checkGit(root, paths, report, manifest.role);
  repository.appendWorklogFiles(root, paths);

  const files = repository.collectOwnedTextFiles(root, paths, required, manifest.role, report);
  for (const file of files) {
    text.inspectTextFile(file.full, file.relative, report);
  }
  platform.checkPowerShellSyntax(root, files, report, options);
  text.reportInspectionSummary(files.length, report, options);

  text.checkJournalCap(paths, report);
  text.checkReviewCorpusBudget(root, manifest.role, report);
  // CM-78: the prompt/report line caps of AGENTS.md section 2 item 3, WARN by default.
  text.checkReviewFileCaps(root, manifest.role, report);
  text.checkLineLimits(root, paths, report);
  const gitlinks = new Set();
  const tracked = gitState.gitUsable ? repository.listTrackedFiles(root, { gitlinks }) : null;
  if (gitState.gitUsable) {
    text.checkEncodingGuard(root, tracked, report,
      { knownEmpty: Array.isArray(tracked), role: manifest.role, required, gitlinks,
        ...(fs.existsSync(path.join(root, warningPolicy.FILE)) ? { reportCap: Infinity } : {}) });
  }

  platform.checkClaudeImport(root, report);
  platform.checkClaudeHookWiring(root, report);
  platform.checkNodePresence(root, report);
  platform.checkCodexHookWiring(root, report);
  platform.checkBashPresence(root, report);

  const decisions = governance.checkDecisionBlocks(root, report);
  governance.checkDecisionRegistry(root, manifest.role, gitState.gitUsable, decisions, report);
  const task = governance.checkTaskStatus(root, report);
  gateStructure.checkCompletionGate(root, task, manifest.role, gitState.gitUsable,
    manifest.legacyBoundaryManifest, report);

  platform.checkHooksGloballyOff(root, report);
  platform.checkIgnoreRules(root, gitState.gitUsable, report);
  platform.checkVersionCoherence(root, report);
  platform.checkContentDigests(root, manifest.role, report);
  governance.checkDecisionImmutability(root, gitState.gitUsable, report);
  governance.checkSharedDocuments(root, gitState.gitUsable, report);
  governance.checkDecisionIntegrity(root, gitState.gitUsable, report);
  gitHooks.checkGitHooks(root, gitState.gitUsable, report);
  text.checkJournalAgentLines(root, report, { gitUsable: gitState.gitUsable });
  // CM-71: advisory rule-20 check; WARN class only, see validator/owner-words.cjs.
  ownerWords.checkOwnerWords(root, {
    gitUsable: gitState.gitUsable, tracked, journal: manifest.ownerWordsJournal,
  }, report);
  platform.checkInstaller(root, manifest.role, report);
  // CM-72: advisory, host only; closed task worktrees that still exist.
  repository.checkClosedTaskWorktrees(root, manifest.role, gitState.gitUsable, report);
  // CM-73: advisory, host only; the operator layer schedules and the age of the last tick.
  repository.checkOperatorSchedules(root, manifest.role, report);
  // CM-74: review acceptance; WARN when a review misses a fact, FAIL when such a review completes a task.
  reviewAcceptance.checkReviewAcceptance(root, task, manifest.legacyBoundaryManifest, report);
  // CM-75: advisory, host only; a detected host test command is not set (HOST-TESTCMD).
  repository.checkHostTestCommand(root, manifest.role, report);
  // CM-76: advisory; preserve historical reports but flag a copied package title.
  authorReport.checkTitles(root, report);
  // CM-77: advisory, source repository; the kernel bypass register (a source-repository file), WARN only in round 0.
  bypassRegister.checkBypassRegister(root, report);
  // CM-79: the flaky-test quarantine register (a source-repository file); an invalid register fails and covers nothing.
  flakeQuarantine.checkRegister(root, report);
  powershellInventory.check(root, manifest, report);

  // Apply only after collecting every hit: a truncated '+N more' summary
  // cannot prove a class is still present or identify an unacknowledged hit.
  diagnostics = warningPolicy.applyWarningAllowlist(root, diagnostics);

  const counts = { pass: 0, warn: 0, fail: 0 };
  for (const diagnostic of diagnostics) {
    if (diagnostic.status === 'PASS') counts.pass++;
    else if (diagnostic.status === 'WARN') counts.warn++;
    else if (diagnostic.status === 'SKIP') counts.skip = (counts.skip || 0) + 1;
    else counts.fail++;
  }
  return {
    diagnostics,
    counts,
    exitCode: counts.fail === 0 ? 0 : 1,
    coverage: { executed: EXECUTED_CHECKS, notImplemented: NOT_IMPLEMENTED_CHECKS },
  };
}

function usageAndFail(argument) {
  process.stderr.write(`unknown argument: ${argument}\n`);
  process.stderr.write('usage: node protocol-validate.cjs [--root <abs>] [--quiet]\n');
  return 1;
}

function main() {
  const startMs = Date.now();
  const startUtc = new Date(startMs).toISOString();
  let root = null;
  let quiet = false;
  const args = process.argv.slice(2);
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--root' && index + 1 < args.length) {
      root = path.resolve(args[++index]);
    } else if (args[index] === '--quiet') {
      quiet = true;
    } else {
      return usageAndFail(args[index]);
    }
  }
  if (root === null) root = path.resolve(__dirname, '..', '..');

  const result = validate(root);

  process.stdout.write('AI Collaboration Protocol - validation\n');
  process.stdout.write(`Root: ${root}\n`);
  for (const diagnostic of result.diagnostics) {
    if (quiet && diagnostic.status === 'PASS') continue;
    process.stdout.write(`[${diagnostic.status}] ${diagnostic.message}\n`);
  }
  if (result.exitCode === 0) {
    process.stdout.write(`Protocol OK. ${result.counts.warn} warning(s).\n`);
  } else {
    process.stdout.write(`Protocol BROKEN. ${result.counts.fail} failure(s), ${result.counts.warn} warning(s).\n`);
  }

  const timingDir = process.env.PROTOCOL_TIMING_DIR;
  if (timingDir) {
    const line = JSON.stringify({
      engine: 'node',
      startUtc,
      durationMs: Date.now() - startMs,
      exitCode: result.exitCode,
      root,
    }) + '\n';
    try {
      fs.appendFileSync(path.join(timingDir, 'node.jsonl'), line, 'utf8');
    } catch {
      // Timing is observational; a failure to record it must not
      // change the validation result or its exit code.
    }
  }
  return result.exitCode;
}

if (require.main === module && !require('./lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) {
  process.exitCode = main();
}

module.exports = { validate };
