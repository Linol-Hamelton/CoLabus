'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
// The one entry text model: the dated sections and their Evidence field are counted as checkOwnerReceipt counts them.
const entryText = require('../lib/entry-text.cjs');
const { anchor, git } = require('./snapshot.cjs');
const { checkOwnerReceipt } = require('./chain.cjs');
const { OWNER_NAME } = require('./evidence.cjs');
const { realInside } = require('../lib/path-safe.cjs');
const { mentionedReviews } = require('../lib/review-binding.cjs');

// Validates that a path is relative, stays strictly inside the repository root,
// contains no traversal ('..'), and resolves with no reparse point / symlink escape.
// Accept only relative paths strictly inside the root, without '..' or link escapes.
function isSafeInRoot(root, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return false;
  const clean = relPath.trim().replace(/\\/g, '/');
  if (clean.includes('..') || clean.startsWith('/') || path.isAbsolute(clean) || /^[a-zA-Z]:/.test(clean)) {
    return false;
  }
  const rootResolved = path.resolve(root);
  const fullResolved = path.resolve(rootResolved, clean);
  const rel = path.relative(rootResolved, fullResolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return false;
  }
  const relPortion = path.relative(rootResolved, fullResolved);
  if (relPortion && relPortion !== '.') {
    const segments = relPortion.split(/[/\\]+/).filter(Boolean);
    let current = rootResolved;
    for (const seg of segments) {
      current = path.join(current, seg);
      try {
        const st = fs.lstatSync(current);
        if (st.isSymbolicLink()) {
          return false;
        }
      } catch (err) {
        if (err.code !== 'ENOENT') {
          return false;
        }
      }
    }
  }
  if (fs.existsSync(fullResolved)) {
    try {
      const real = fs.realpathSync(fullResolved);
      const relReal = path.relative(fs.realpathSync(rootResolved), real);
      if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
        return false;
      }
    } catch (_) {
      return false;
    }
  }
  return true;
}

// Compute git blob SHA for a file (SHA-1 of "blob <size>\0<content>")
function gitBlobSha(filePath) {
  try {
    const content = fs.readFileSync(filePath);
    const header = Buffer.from(`blob ${content.length}\0`, 'utf8');
    const blobContent = Buffer.concat([header, content]);
    return crypto.createHash('sha1').update(blobContent).digest('hex');
  } catch {
    return null;
  }
}

// Check if a review file is in the legacy boundary manifest
function isLegacyBoundaryFile(root, filePath) {
  let manifestPath;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'protocol-manifest.json'), 'utf8'));
    if (manifest && typeof manifest === 'object' && !Array.isArray(manifest) && manifest.legacyBoundaryManifest) {
      manifestPath = path.join(root, manifest.legacyBoundaryManifest);
    }
  } catch {
    return false;
  }
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    return false;
  }
  try {
    const boundaryManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!boundaryManifest || !Array.isArray(boundaryManifest.boundary)) {
      return false;
    }
    const normalizedPath = filePath.replace(/\\/g, '/');
    const currentBlobSha = gitBlobSha(path.join(root, filePath));
    if (!currentBlobSha) {
      return false;
    }
    for (const entry of boundaryManifest.boundary) {
      if (entry.path === normalizedPath && entry.blob === currentBlobSha) {
        return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function gateCheck(root, options = {}) {
  const taskPath = path.join(root, '.ai', 'TASK.md');
  if (!fs.existsSync(taskPath)) {
    process.stderr.write('AI protocol: gate-check: .ai/TASK.md does not exist.\n');
    return 1;
  }
  const taskText = fs.readFileSync(taskPath, 'utf8');
  const statusMatch = taskText.match(/^Status:[ \t]*(\S.*)$/m);
  const taskStatus = statusMatch ? statusMatch[1].trim() : 'Unknown';

  if (!taskStatus.match(/^Completed(?:[ .;:-]|$)/i)) {
    process.stdout.write(`not applicable: task status is ${taskStatus}\n`);
    return 0;
  }

  let manifestRole = 'source';
  const manifestPath = path.join(root, 'protocol-manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (manifest && typeof manifest === 'object' && !Array.isArray(manifest)) {
        manifestRole = Object.hasOwn(manifest, 'role') ? manifest.role : 'source';
      }
    } catch {
      // default to source
    }
  }

  const gateMatch = taskText.match(/(?:^|\n)## Completion gate[ \t]*\r?\n([\s\S]*?)(?=(?:\n## )|$)/);
  if (!gateMatch) {
    process.stderr.write('AI protocol: gate-check: completed task requires a ## Completion gate section.\n');
    return 1;
  }
  const gateBody = gateMatch[1];
  const scopeMatch = gateBody.match(/^[ \t]*-[ \t]+Scope:[ \t]*(\S+)[ \t]*$/m);
  const declaredScope = scopeMatch ? scopeMatch[1].trim() : null;
  const baselineMatch = gateBody.match(/^[ \t]*-[ \t]+Baseline:[ \t]*(\S+)[ \t]*$/m);
  const declaredBaseline = baselineMatch ? baselineMatch[1].trim() : null;
  const promptMatch = gateBody.match(/^[ \t]*-[ \t]+Adversarial review prompt:[ \t]*(\S+)[ \t]*$/m);
  const reviewMatch = gateBody.match(/^[ \t]*-[ \t]+Independent review:[ \t]*(\S+)[ \t]*$/m);

  let isLightPath = false;
  let verifiedBaseline = null;
  const promptRel = promptMatch ? promptMatch[1].replace(/\\/g, '/').replace(/^\.\//, '').trim() : null;
  const reviewRel = reviewMatch ? reviewMatch[1].replace(/\\/g, '/').replace(/^\.\//, '').trim() : null;

  if ((declaredScope === 'docs' || declaredScope === 'config') && declaredBaseline && /^[0-9a-f]{40}$/.test(declaredBaseline)) {
    let baselineCommit = null;
    try {
      const revRes = git(root, ['rev-parse', '--verify', `${declaredBaseline}^{commit}`]).trim();
      if (revRes) {
        git(root, ['merge-base', '--is-ancestor', declaredBaseline, 'HEAD']);
        baselineCommit = declaredBaseline;
      }
    } catch {
      baselineCommit = null;
    }

    if (baselineCommit) {
      let diffOut = null;
      let untrackedOut = null;
      try {
        diffOut = git(root, ['diff', '--name-only', baselineCommit]);
        untrackedOut = git(root, ['ls-files', '--others', '--exclude-standard']);
      } catch {
        diffOut = null;
      }

      if (diffOut !== null && untrackedOut !== null) {
        const rawList = diffOut.split(/\r?\n/).concat(untrackedOut.split(/\r?\n/));
        // Step 1: Raw changed set; exclude ONLY .ai/worklog/**, .ai/runtime/**, .ai/TASK.md.
        const rawChanged = new Set();
        for (const line of rawList) {
          const rel = line.replace(/\\/g, '/').trim();
          if (!rel) continue;
          if (rel.startsWith('.ai/worklog/') || rel === '.ai/worklog') continue;
          if (rel.startsWith('.ai/runtime/') || rel === '.ai/runtime') continue;
          if (rel === '.ai/TASK.md') continue;
          rawChanged.add(rel);
        }

        // Step 2: Protected path check on raw set before review exclusion.
        const rootProtectedFiles = new Set([
          'AGENTS.md',
          'CLAUDE.md',
          'protocol-manifest.json',
          '.ai/bin/protocol-validate.cjs',
          '.ai/bin/protocol-setup.cjs',
        ]);
        const protectedDirPrefixes = [
          '.ai/',
          '.claude/',
          '.github/',
          '.codex/',
          'tests/',
          'templates/',
          'docs/decisions/',
        ];
        const executableExtensions = new Set([
          '.ps1', '.psm1', '.cjs', '.mjs', '.js', '.ts', '.sh', '.bat', '.cmd', '.py',
        ]);

        function isProtectedPath(rel) {
          if (rootProtectedFiles.has(rel)) return true;
          for (const prefix of protectedDirPrefixes) {
            if (rel.startsWith(prefix)) return true;
          }
          const ext = path.extname(rel).toLowerCase();
          if (executableExtensions.has(ext)) return true;
          return false;
        }

        let hasProtected = false;
        for (const cf of rawChanged) {
          if (isProtectedPath(cf)) {
            hasProtected = true;
            break;
          }
        }

        if (!hasProtected) {
          // Step 3: Remove review artifact after protected check
          const remaining = new Set(rawChanged);
          if (reviewRel) {
            remaining.delete(reviewRel);
          }

          // Step 4: Empty remaining forces strict path
          if (remaining.size > 0) {
            let allMatch = true;
            if (declaredScope === 'docs') {
              const docExtensions = new Set(['.md', '.txt', '.rst']);
              for (const cf of remaining) {
                if (cf === 'README.md' || cf === 'CHANGELOG.md') {
                  continue;
                }
                if (cf.startsWith('docs/') && !cf.startsWith('docs/decisions/')) {
                  const ext = path.extname(cf).toLowerCase();
                  if (docExtensions.has(ext)) {
                    continue;
                  }
                }
                allMatch = false;
                break;
              }
            } else if (declaredScope === 'config') {
              const configAllowlist = new Set(['.gitattributes', '.gitignore', '.editorconfig']);
              for (const cf of remaining) {
                if (!configAllowlist.has(cf)) {
                  allMatch = false;
                  break;
                }
              }
            } else {
              allMatch = false;
            }

            if (allMatch) {
              isLightPath = true;
              verifiedBaseline = baselineCommit;
            }
          }
        }
      }
    }
  }

  if (isLightPath) {
    if (!reviewRel) {
      process.stderr.write('AI protocol: gate-check: completed task is missing its independent review field.\n');
      return 1;
    }
    if (!isSafeInRoot(root, reviewRel)) {
      process.stderr.write(`AI protocol: gate-check: independent review must be a safe path inside repository root: ${reviewRel}\n`);
      return 1;
    }
    if (manifestRole === 'source' && !reviewRel.startsWith('docs/reviews/')) {
      process.stderr.write(`AI protocol: gate-check: in source repository, independent review must be under docs/reviews/: ${reviewRel}\n`);
      return 1;
    }
    const full = path.join(root, reviewRel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      process.stderr.write(`AI protocol: gate-check: independent review file does not exist: ${reviewRel}\n`);
      return 1;
    }
    const reviewContent = fs.readFileSync(full, 'utf8');
    if (!reviewContent.trim()) {
      process.stderr.write(`AI protocol: gate-check: independent review file is empty: ${reviewRel}\n`);
      return 1;
    }

    const headerRegion = headerRegionOf(reviewContent);

    const modeMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bMode\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
    const declaredMode = modeMatch ? modeMatch[1].trim() : null;
    if (declaredMode && declaredMode.toUpperCase() === 'ADVISORY') {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} has Mode: ADVISORY; advisory reviews cannot satisfy the independent review gate.\n`);
      return 1;
    }
    if (/(?:transcribed\s+(?:from\s+chat\s+)?by|transcription\s+fallback)/i.test(reviewContent)) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is transcribed; transcribed reviews cannot satisfy the independent review gate.\n`);
      return 1;
    }

    const reviewerMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bReviewer\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
    if (!reviewerMatch) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing a Reviewer.\n`);
      return 1;
    }

    const verdictMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bVerdict\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
    if (!verdictMatch) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing a Verdict.\n`);
      return 1;
    }
    const rawVerdict = verdictMatch[1].trim();
    const verdictToken = rawVerdict.toUpperCase();
    if (verdictToken !== 'PASS' && verdictToken !== 'RECOMMENDATION') {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} verdict must be PASS or RECOMMENDATION, got ${rawVerdict}.\n`);
      return 1;
    }

    // The advisory forms of the one header model (a table cell, a marker, a Mode value naming ADVISORY), as CM-36 reads them.
    const advisory = advisoryReason(headerRegion);
    if (advisory) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} ${advisory}; advisory reviews cannot satisfy the independent review gate.\n`);
      return 1;
    }
    process.stdout.write(`completion gate verified (light path: ${declaredScope}, baseline: ${verifiedBaseline}): ${reviewRel}\n`);
    return 0;
  }

  if (!promptMatch) {
    process.stderr.write('AI protocol: gate-check: completed task is missing its adversarial review prompt field.\n');
    return 1;
  }
  if (!reviewMatch) {
    process.stderr.write('AI protocol: gate-check: completed task is missing its independent review field.\n');
    return 1;
  }

  if (promptRel === reviewRel) {
    process.stderr.write('AI protocol: gate-check: adversarial prompt and independent review must be separate artifacts.\n');
    return 1;
  }

  const gateFiles = [
    { label: 'adversarial review prompt', rel: promptRel },
    { label: 'independent review', rel: reviewRel },
  ];

  for (const item of gateFiles) {
    if (!isSafeInRoot(root, item.rel)) {
      process.stderr.write(`AI protocol: gate-check: ${item.label} must be a safe path inside repository root: ${item.rel}\n`);
      return 1;
    }
    if (manifestRole === 'source' && !item.rel.startsWith('docs/reviews/')) {
      process.stderr.write(`AI protocol: gate-check: in source repository, ${item.label} must be under docs/reviews/: ${item.rel}\n`);
      return 1;
    }
    const full = path.join(root, item.rel);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) {
      process.stderr.write(`AI protocol: gate-check: ${item.label} file does not exist: ${item.rel}\n`);
      return 1;
    }
    const content = fs.readFileSync(full, 'utf8');
    if (!content.trim()) {
      process.stderr.write(`AI protocol: gate-check: ${item.label} file is empty: ${item.rel}\n`);
      return 1;
    }
  }



  const reviewContent = fs.readFileSync(path.join(root, reviewRel), 'utf8');

  // The header region: the text before the first line equal to '---'; if there is no such line, before the first '## '
  // heading; if neither exists, the whole file (headerRegionOf, the rule the validator reads it with).
  const headerRegion = headerRegionOf(reviewContent);

  // Date check: must have a valid ISO date in header
  const dateMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bDate\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
  if (!dateMatch || !dateMatch[1].trim()) {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing or has an invalid Date.\n`);
    return 1;
  }
  const dateStr = dateMatch[1].trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing or has an invalid Date.\n`);
    return 1;
  }

  // Mode: ADVISORY or transcribed reviews cannot satisfy independent slot
  const modeMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bMode\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
  const declaredMode = modeMatch ? modeMatch[1].trim() : null;
  if (declaredMode && declaredMode.toUpperCase() === 'ADVISORY') {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} has Mode: ADVISORY; advisory reviews cannot satisfy the independent review gate.\n`);
    return 1;
  }
  if (/(?:transcribed\s+(?:from\s+chat\s+)?by|transcription\s+fallback)/i.test(reviewContent)) {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is transcribed; transcribed reviews cannot satisfy the independent review gate.\n`);
    return 1;
  }

  // Reviewer check: must name a Reviewer
  const reviewerMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bReviewer\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
  if (!reviewerMatch || !reviewerMatch[1].trim()) {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing a Reviewer.\n`);
    return 1;
  }

  // Verdict check: must be PASS or RECOMMENDATION
  const verdictMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bVerdict\b(?:\*\*)?\s*:\s*([^\r\n]+)/im);
  if (!verdictMatch) {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing a Verdict.\n`);
    return 1;
  }
  const rawVerdict = verdictMatch[1].trim();
  const verdictToken = rawVerdict.toUpperCase();
  if (verdictToken !== 'PASS' && verdictToken !== 'RECOMMENDATION') {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} verdict must be PASS or RECOMMENDATION, got ${rawVerdict}.\n`);
    return 1;
  }

  // Legacy boundary determined by frozen manifest, not Date line
  // A review is legacy only when its normalized path AND the git blob SHA of its
  // current content match a boundary entry in the legacyBoundaryManifest.
  const isLegacy = isLegacyBoundaryFile(root, reviewRel);
  const isNew = !isLegacy;

  // Mode: CERTIFYING required for new reviews
  if (!declaredMode) {
    if (isNew) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing Mode: CERTIFYING.\n`);
      return 1;
    }
    process.stdout.write(`[WARN] legacy review ${reviewRel} missing Mode: CERTIFYING\n`);
  } else if (declaredMode.toUpperCase() !== 'CERTIFYING') {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} mode must be CERTIFYING, got ${declaredMode}.\n`);
    return 1;
  }

  // Receipt-Owner (Session fallback)
  const ownerMatch = headerRegion.match(/^[ \t]*(?:\*\*)?(?:\bReceipt-Owner\b|\bSession\b)(?:\*\*)?\s*:\s*([^\r\n]+)/im);
  const receiptOwner = ownerMatch ? ownerMatch[1].trim() : null;

  if (!receiptOwner) {
    if (isNew) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} is missing Receipt-Owner.\n`);
      return 1;
    }
    process.stdout.write(`[WARN] legacy review ${reviewRel} missing Receipt-Owner\n`);
  }

  // The certifying rules of the one header model, as CM-37 reads them; a legacy warning is already printed above.
  const certifying = certifyingReasonFor(headerRegion, isLegacy);
  if (certifying && !certifying.startsWith('WARN:')) {
    process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} ${certifying}; advisory reviews cannot satisfy the independent review gate.\n`);
    return 1;
  }

  // Receipt field is optional and informational only (empty is valid)
  const receiptMatch = headerRegion.match(/^[ \t]*(?:\*\*)?\bReceipt\b(?:\*\*)?\s*:\s*([^\r\n]*)/im);

  const state = options.state || anchor(root);

  // Candidate journals to check. A journal is read only from the real .ai/worklog folder of this repository: the walk starts
  // at the repository root, so a link at the folder, at .ai or at the journal is refused, and a hardlinked journal too (the
  // rule of the handoff writers, evidence.assertJournalOwner). The folder is proven before any journal name is used.
  let candidateJournals = [];
  const worklogDir = path.join(root, '.ai', 'worklog');
  const folder = realInside(path.resolve(root), path.resolve(worklogDir));
  if (!folder.ok || (folder.exists && folder.type !== 'dir')) {
    process.stderr.write(`AI protocol: gate-check: .ai/worklog is not a real folder inside the repository (${folder.ok ? folder.type : folder.reason}); no journal is read for review ${reviewRel}; refused.\n`);
    return 1;
  }
  const journalInside = file => realInside(path.resolve(root), path.resolve(file), { refuseHardlinks: true });
  if (receiptOwner) {
    // The owner is a journal name: only an owner name the handoff writers stamp, and only a journal file inside .ai/worklog.
    const ownerJournal = path.join(worklogDir, `${receiptOwner}.md`);
    if (!OWNER_NAME.test(receiptOwner) || path.dirname(ownerJournal) !== worklogDir) {
      process.stderr.write(`AI protocol: gate-check: independent review ${reviewRel} Receipt-Owner ${JSON.stringify(receiptOwner)} is not an owner name (a letter or digit, then letters, digits, _ or -); refused.\n`);
      return 1;
    }
    if (!fs.existsSync(ownerJournal)) {
      process.stderr.write(`AI protocol: gate-check: journal for Receipt-Owner "${receiptOwner}" not found: ${path.relative(root, ownerJournal)}.\n`);
      return 1;
    }
    const inside = journalInside(ownerJournal);
    if (!inside.ok || inside.type !== 'file') {
      process.stderr.write(`AI protocol: gate-check: journal for Receipt-Owner ${JSON.stringify(receiptOwner)} does not stay inside .ai/worklog (${inside.ok ? inside.type : inside.reason}); refused.\n`);
      return 1;
    }
    candidateJournals.push({ owner: receiptOwner, journalPath: ownerJournal });
  } else {
    // Legacy without Receipt-Owner: scan .ai/worklog; a journal that is a link or a hardlink is not read.
    if (folder.exists) {
      const files = fs.readdirSync(worklogDir).filter(f => f.endsWith('.md') && f !== 'README.md');
      for (const file of files) {
        const journalPath = path.join(worklogDir, file);
        const inside = journalInside(journalPath);
        if (!inside.ok || inside.type !== 'file') {
          process.stdout.write(`[WARN] journal .ai/worklog/${file} does not stay inside .ai/worklog (${inside.ok ? inside.type : inside.reason}); not read\n`);
          continue;
        }
        candidateJournals.push({ owner: path.basename(file, '.md'), journalPath });
      }
    }
  }

  if (candidateJournals.length === 0) {
    if (isLegacy && !receiptOwner) {
      process.stdout.write(`[WARN] legacy review ${reviewRel} has no session journals in .ai/worklog\n`);
      return 0;
    }
    process.stderr.write(`AI protocol: gate-check: no session journals available in .ai/worklog to verify review ${reviewRel}.\n`);
    return 1;
  }

  // Find a section that satisfies the binding
  let reviewPathFound = false;
  let evidenceFound = false;
  let lastFailureReason = null;
  let verifiedBinding = null;

  const normReviewRel = reviewRel.replace(/\\/g, '/');

  for (const cand of candidateJournals) {
    const journalText = fs.readFileSync(cand.journalPath, 'utf8');
    const datedSections = entryText.datedSections(journalText);

    for (let i = 0; i < datedSections.length; i++) {
      const sectionText = datedSections[i];
      const normSection = sectionText.replace(/\\/g, '/');
      if (!mentionedReviews(normSection).includes(normReviewRel)) {
        continue;
      }
      reviewPathFound = true;
      const evBody = entryText.evidenceField(entryText.withoutSeparator(sectionText));
      if (!evBody) {
        lastFailureReason = 'entry has no Evidence block';
        continue;
      }
      evidenceFound = true;
      const checkRes = checkOwnerReceipt(root, cand.owner, {
        ...(!isLegacy ? { reviewPath: normReviewRel } : {}),
        requireFullCandidate: true,
        journalPath: cand.journalPath,
        sectionIndex: i,
        deep: true,
        allowLegacy: isLegacy,
        state,
      });
      if (checkRes.ok) {
        verifiedBinding = { owner: cand.owner, journalPath: cand.journalPath, sectionIndex: i };
        break;
      } else {
        lastFailureReason = checkRes.message;
      }
    }
    if (verifiedBinding) break;
  }

  if (verifiedBinding) {
    const relJournal = path.relative(root, verifiedBinding.journalPath);
    process.stdout.write(`completion gate verified: ${reviewRel} bound to ${relJournal} (section ${verifiedBinding.sectionIndex})\n`);
    return 0;
  }

  // Binding failed; provide distinguished error message
  const primaryOwner = receiptOwner || candidateJournals[0].owner;
  const primaryRel = path.relative(root, path.join(root, '.ai', 'worklog', `${primaryOwner}.md`));

  if (!reviewPathFound) {
    if (isLegacy && !receiptOwner) {
      process.stdout.write(`[WARN] legacy review ${reviewRel} not mentioned in any journal in .ai/worklog\n`);
      return 0;
    }
    process.stderr.write(`AI protocol: gate-check: journal ${primaryRel} does not mention independent review ${reviewRel}.\n`);
    return 1;
  }
  if (!evidenceFound) {
    process.stderr.write(`AI protocol: gate-check: journal ${primaryRel} entry mentioning ${reviewRel} has no Evidence block.\n`);
    return 1;
  }
  process.stderr.write(`AI protocol: gate-check: journal ${primaryRel} evidence failed verification: ${lastFailureReason || 'receipt does not verify'}.\n`);
  return 1;
}

// The review header model of the completion gate, one home for gate-check and for the validator (CM-36/CM-37 of
// .ai/bin/validator/gate-structure.cjs, which imports it): the advisory/certifying header rules ported operation for
// operation from the retired PowerShell validator, the linear comment/fence stripper, the NBSP/emphasis/table-cell
// normalizer and the Mode declaration regexes with their .NET semantics (IgnoreCase where the .ps1 passed it).
// Remove-ProtocolHeaderInvisible: linear pass removing HTML comments and fenced
// code blocks; an unterminated region swallows the rest, as in .NET.
function removeHeaderInvisible(text) {
  if (text === null || text.length === 0) return '';
  let out = '';
  let index = 0;
  while (index < text.length) {
    const commentStart = text.indexOf('<!--', index);
    const fenceStart = text.indexOf('```', index);
    const isComment = commentStart >= 0 && (fenceStart < 0 || commentStart < fenceStart);
    let cut;
    let after;
    let terminator;
    if (isComment) { cut = commentStart; after = 4; terminator = '-->'; }
    else if (fenceStart >= 0) { cut = fenceStart; after = 3; terminator = '```'; }
    else { out += text.slice(index); break; }
    out += text.slice(index, cut);
    const end = text.indexOf(terminator, cut + after);
    if (end < 0) break;
    index = end + terminator.length;
  }
  return out;
}

// Convert-ProtocolHeaderNormalized: NBSP to space, comment
// delimiters to spaces, emphasis removed, and a Mode table cell rewritten as a
// plain "Mode: <value>" line (nearest non-empty neighbour when the cell itself
// is empty); any other cell of the row naming ADVISORY declares Mode as well.
function convertHeaderNormalized(headerRegion) {
  if (headerRegion === null || headerRegion.length === 0) return '';
  let text = headerRegion.split('\u00A0').join(' ');
  text = text.split('<!--').join(' ').split('-->').join(' ');
  text = text.replace(/[*_`]/g, '');
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('|')) { out.push(line); continue; }
    const cells = line.split('|');
    let modeIndex = -1;
    let inCell = '';
    for (let index = 0; index < cells.length; index++) {
      const cellMatch = /^Mode(?![a-z0-9])[ \t]*:?[ \t]*(.*)$/i.exec(cells[index].trim());
      if (cellMatch) { modeIndex = index; inCell = cellMatch[1].trim(); break; }
    }
    if (modeIndex < 0) { out.push(line); continue; }
    if (inCell !== '') {
      out.push('Mode: ' + inCell);
    } else {
      let value = '';
      for (let index = modeIndex + 1; index < cells.length; index++) {
        const candidate = cells[index].trim();
        if (candidate !== '') { value = candidate; break; }
      }
      if (value === '') {
        for (let index = modeIndex - 1; index >= 0; index--) {
          const candidate = cells[index].trim();
          if (candidate !== '') { value = candidate; break; }
        }
      }
      out.push('Mode: ' + value);
    }
    for (let index = 0; index < cells.length; index++) {
      if (index === modeIndex) continue;
      const cell = cells[index].trim();
      if (cell !== '' && cell.toUpperCase().includes('ADVISORY')) {
        out.push('Mode: ' + cell);
      }
    }
  }
  return out.join('\n');
}

// Mode declaration, every form the advisory-marker line regex catches, IgnoreCase.
const MODE_DECLARATION =
  /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*)*[*_`]*Mode(?![a-z0-9])[*_`]*\s*:\s*([^\r\n]+)/gim;
const ADVISORY_MARKER = /\[[ \t*_`]*MODE[ \t*_`]*:[^\]]{0,80}ADVISORY[^\]]{0,80}\]?/im;
const REVIEWER_FIELD = /^[ \t]*(?:\*\*)?\bReviewer\b(?:\*\*)?\s*:\s*([^\r\n]+)/im;
const VERDICT_FIELD = /^[ \t]*(?:\*\*)?\bVerdict\b(?:\*\*)?\s*:\s*([^\r\n]+)/im;
const RECEIPT_FIELD =
  /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+|>[ \t]*)*[*_`]*(?:Receipt-Owner|Session)(?![a-z0-9-])[*_`]*[ \t]*:[ \t]*([^\r\n]*)/gim;
const TRANSCRIBED = /transcribed\s+(?:from\s+chat\s+)?by|transcription\s+fallback/i;
const PROMPT_IDENTITY = /(unified.{0,80}adversarial|adversarial.{0,80}unified).{0,80}prompt/is;

function normalizeModeValue(value) {
  return value.replace(/[*_` \t]/g, '').toUpperCase();
}

function markerReason(headerRegion) {
  const visible = removeHeaderInvisible(headerRegion);
  const marker = ADVISORY_MARKER.exec(visible);
  if (marker) return 'carries the advisory marker ' + marker[0].replace(/\s+/g, ' ').trim();
  return null;
}

// Get-ProtocolAdvisoryReason: ADVISORY in any Mode declaration, then the
// advisory marker; no whitelist, no Receipt-Owner requirement.
function advisoryReason(headerRegion) {
  if (headerRegion === null || headerRegion.length === 0) return null;
  for (const modeLine of convertHeaderNormalized(headerRegion).matchAll(MODE_DECLARATION)) {
    const value = modeLine[1];
    if (normalizeModeValue(value).includes('ADVISORY')) {
      return 'has Mode: ' + value.trim();
    }
  }
  return markerReason(headerRegion);
}

// Get-ProtocolCertifyingReason (the whitelist plus the legacy boundary). Returns a FAIL reason, a "WARN: ..." reason for files in the
// frozen legacy boundary manifest, or null when the review certifies.
function certifyingReason(headerRegion, relative, root, legacyBoundaryManifest) {
  if (headerRegion === null || headerRegion.length === 0) return null;

  let isLegacy = false;
  if (relative && legacyBoundaryManifest && legacyBoundaryManifest.boundary) {
    const normalizedPath = relative.split('\\').join('/');
    const currentBlobSha = gitBlobSha(path.join(root, relative));
    if (currentBlobSha) {
      for (const entry of legacyBoundaryManifest.boundary) {
        if (entry.path === normalizedPath && entry.blob === currentBlobSha) {
          isLegacy = true;
          break;
        }
      }
    }
  }
  return certifyingReasonFor(headerRegion, isLegacy);
}

// The certifying rules once the legacy boundary is known (gate-check knows it from the manifest path).
function certifyingReasonFor(headerRegion, isLegacy) {
  if (headerRegion === null || headerRegion.length === 0) return null;

  // Marker check first, defence in depth.
  const marker = markerReason(headerRegion);
  if (marker) return marker;

  const modeLines = [...convertHeaderNormalized(headerRegion).matchAll(MODE_DECLARATION)];
  for (const modeLine of modeLines) {
    const value = modeLine[1];
    if (normalizeModeValue(value).includes('ADVISORY')) {
      return 'has Mode: ' + value.trim();
    }
  }

  // Reviewer and Verdict run on both WARN and non-WARN branches.
  const reviewerMatch = REVIEWER_FIELD.exec(headerRegion);
  if (reviewerMatch === null || reviewerMatch[1].trim().length === 0) {
    return 'must name a Reviewer';
  }
  const verdictMatch = VERDICT_FIELD.exec(headerRegion);
  if (verdictMatch === null || verdictMatch[1].trim().length === 0) {
    return 'PASS or RECOMMENDATION';
  }
  const rawVerdict = verdictMatch[1].trim().toUpperCase();
  if (rawVerdict !== 'PASS' && rawVerdict !== 'RECOMMENDATION') {
    return 'PASS or RECOMMENDATION';
  }

  let hasReceipt = false;
  for (const receipt of headerRegion.matchAll(RECEIPT_FIELD)) {
    if (receipt[1].trim().length > 0) { hasReceipt = true; break; }
  }

  if (modeLines.length === 0) {
    if (isLegacy) return 'WARN: legacy review missing Mode: CERTIFYING';
    return 'declares no Mode';
  }
  if (modeLines.length > 1) return 'declares Mode ' + modeLines.length + ' times';
  const value = modeLines[0][1];
  if (normalizeModeValue(value) !== 'CERTIFYING') return 'has Mode: ' + value.trim();
  if (!hasReceipt) {
    if (isLegacy) return 'WARN: legacy review missing Receipt-Owner';
    return 'lacks a non-empty Receipt-Owner (or legacy Session)';
  }
  return null;
}

// Header region: up to the first '---' line, else the first '## ' heading; the
// whole file when neither appears, empty when the region ends at line zero.
function headerRegionOf(content) {
  const reviewLines = content.split(/\r?\n/);
  let headerEnd = -1;
  for (let index = 0; index < reviewLines.length; index++) {
    if (reviewLines[index].trim() === '---') { headerEnd = index; break; }
  }
  if (headerEnd === -1) {
    for (let index = 0; index < reviewLines.length; index++) {
      if (reviewLines[index].startsWith('## ')) { headerEnd = index; break; }
    }
  }
  if (headerEnd === -1) return content;
  if (headerEnd <= 0) return '';
  return reviewLines.slice(0, headerEnd).join('\n');
}

module.exports = {
  gateCheck, headerRegionOf, advisoryReason, certifyingReason, gitBlobSha,
  REVIEWER_FIELD, VERDICT_FIELD, TRANSCRIBED, PROMPT_IDENTITY,
};
