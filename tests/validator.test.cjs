'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const nodeCli = path.join(__dirname, '..', '.ai', 'bin', 'protocol-validate.cjs');
const os = require('node:os');
const {
  makeProtocolFixture, makeFixture, seedProtocol, runPowerShell, git, write, run,
} = require('./helpers.cjs');

const { validate: validateApi } = require('../.ai/bin/protocol-validate.cjs');
const { tt } = require('./helpers.cjs');

function validate(root) {
  const result = validateApi(root);
  const outLines = [
    'AI Collaboration Protocol - validation',
    `Root: ${root}`,
  ];
  for (const diag of result.diagnostics) {
    if (diag.status === 'PASS') continue;
    outLines.push(`[${diag.status}] ${diag.message}`);
  }
  if (result.exitCode === 0) {
    outLines.push(`Protocol OK. ${result.counts.warn} warning(s).`);
  } else {
    outLines.push(`Protocol BROKEN. ${result.counts.fail} failure(s), ${result.counts.warn} warning(s).`);
  }
  const text = outLines.join('\n') + '\n';
  return { status: result.exitCode, stdout: text, stderr: '', output: text };
}

function succeeds(root) {
  const result = validate(root);
  assert.equal(result.status, 0, result.output);
  return result.output;
}

function fails(root, expected) {
  const result = validate(root);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, expected);
  return result.output;
}

function decision(fields = 'Status: Accepted\nDate: 2026-09-11\nApproved by: Test Owner\n', id = '0001') {
  return `# Decisions\n\n### DEC-${id}\n\n${fields}`;
}

// The git blob SHA of content (SHA-1 of "blob <size>\0<content>"), the same
// identity the boundary manifest freezes a legacy review with.
function gitBlob(content) {
  const body = Buffer.from(content, 'utf8');
  const header = Buffer.from(`blob ${body.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([header, body])).digest('hex');
}

test('a fresh protocol instance validates and reports its idle task', t => {
  const root = makeProtocolFixture(t);
  assert.match(succeeds(root), /no active task/);
});

test('junction escape outside repository root fails safe path check in validator', t => {
  const root = makeProtocolFixture(t);
  const manifestPath = path.join(root, 'protocol-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.role = 'installed';
  // The fixture carries its own boundary
  // manifest, so the old-dated review below is legacy by the manifest rule
  // (path + blob), never by the Date-rule fallback a missing manifest file
  // triggers. The 2c corpus-manifest source seeding was the regression cause:
  // with that manifest loaded this unlisted review fell to the full certifying
  // rules and the in-root leg failed with 'declares no Mode'.
  const inRootReview = '# Independent review\n\nDate: 2026-09-19\nReviewer: auditor\nVerdict: PASS\n';
  manifest.legacyBoundaryManifest = 'docs/research/fr1/FIXTURE-MANIFEST.json';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  write(root, 'docs/research/fr1/FIXTURE-MANIFEST.json', JSON.stringify({
    manifest_version: 1,
    boundary: [{ path: 'custom-reviews/review.md', blob: gitBlob(inRootReview) }],
  }, null, 2) + '\n');

  // Normal owner-selected in-root path exits 0
  write(root, '.ai/TASK.md', '# Current Task\n\nStatus: Completed.\n\n## Completion gate\n\n' +
    '- Adversarial review prompt: custom-reviews/prompt.md\n' +
    '- Independent review: custom-reviews/review.md\n');
  write(root, 'custom-reviews/prompt.md', '# Unified Adversarial Audit Prompt: valid\n\nValid.\n');
  write(root, 'custom-reviews/review.md', inRootReview);
  succeeds(root);

  // Junction pointing outside root fails validator with exit 1 (guarded for Windows-only)
  if (process.platform === 'win32') {
    const outside = tt.mkTmp('colabs-junc-outside-');
    t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

    fs.writeFileSync(path.join(outside, 'prompt.md'), '# Unified Adversarial Audit Prompt: escape\n');
    fs.writeFileSync(path.join(outside, 'review.md'), '# Independent review\n\nDate: 2026-09-19\nReviewer: auditor\nVerdict: PASS\n');

    const link = path.join(root, 'docs/reviews/junc-link');
    fs.mkdirSync(path.join(root, 'docs/reviews'), { recursive: true });
    fs.symlinkSync(outside, link, 'junction');

    write(root, '.ai/TASK.md', '# Current Task\n\nStatus: Completed.\n\n## Completion gate\n\n' +
      '- Adversarial review prompt: docs/reviews/junc-link/prompt.md\n' +
      '- Independent review: docs/reviews/junc-link/review.md\n');
    fails(root, /must be a safe path inside the repository root/);
  }
});

test('required protocol state is inspected even when Git ignores it', t => {
  const root = makeProtocolFixture(t);
  fs.appendFileSync(path.join(root, '.gitignore'), '\n.ai/\n');
  write(root, '.ai/TASK.md', 'Status: In progress\r\n');
  fails(root, /CR\/CRLF found.*\.ai\/TASK\.md/);
});

test('line limits count a final newline correctly, with and without it', t => {
  const root = makeProtocolFixture(t);
  for (const finalNewline of [true, false]) {
    write(root, '.ai/TASK.md', ['Status: In progress', ...Array(99).fill('line')].join('\n') + (finalNewline ? '\n' : ''));
    write(root, '.ai/PLAN.md', Array(400).fill('line').join('\n') + (finalNewline ? '\n' : ''));
    write(root, '.ai/worklog/custom.md', Array(150).fill('line').join('\n') + (finalNewline ? '\n' : ''));
    succeeds(root);
  }
  fs.appendFileSync(path.join(root, '.ai/TASK.md'), '\none too many\n');
  fails(root, /TASK\.md: 101 lines exceeds limit of 100/);
});

test('PLAN.md line limit is 400 (PROTO-DEC-0330)', t => {
  const root = makeProtocolFixture(t);
  write(root, '.ai/PLAN.md', Array(401).fill('line').join('\n') + '\n');
  fails(root, /PLAN\.md: 401 lines exceeds limit of 400/);
});

test('a directory named .git does not prove a valid working tree', t => {
  const root = makeProtocolFixture(t);
  fs.renameSync(path.join(root, '.git'), path.join(root, 'original-git'));
  fs.mkdirSync(path.join(root, '.git'));
  fails(root, /not a valid Git working tree/);
});

test('Git history command failures are failures instead of empty-history warnings', t => {
  const root = makeProtocolFixture(t);
  write(root, '.git/refs/heads/broken', 'not-an-object-id\n');
  fails(root, /cannot read Git history/);
});

test('linked worktrees with .git files validate', t => {
  const root = makeFixture(t);
  const linked = path.join(root, 'linked project');
  const result = git(root, ['worktree', 'add', '--detach', linked, 'HEAD']);
  assert.equal(result.status, 0, result.stderr);
  seedProtocol(linked);
  assert.ok(fs.statSync(path.join(linked, '.git')).isFile());
  succeeds(linked);
});

test('a protocol instance in a parent repository requires its own root', t => {
  const root = makeFixture(t);
  const nested = path.join(root, 'nested');
  seedProtocol(nested);
  fails(nested, /protocol root is inside another repository/);
});

test('in-root junction is rejected by path safety check', t => {
  const root = makeProtocolFixture(t);
  git(root, ['add', '-A']);
  git(root, ['commit', '-m', 'Base commit']);
  const baseline = git(root, ['rev-parse', 'HEAD']).stdout.trim();

  write(root, 'docs/user-guide.md', '# User Guide\n\nSome doc content.\n');
  fs.mkdirSync(path.join(root, 'docs', 'target-dir'), { recursive: true });
  write(root, 'docs/target-dir/guide-review.md', 'Reviewer: docs-auditor\nVerdict: PASS\n');

  try {
    fs.symlinkSync(path.join(root, 'docs', 'target-dir'), path.join(root, 'docs', 'link-dir'), 'junction');
  } catch {
    t.skip('Filesystem does not permit junctions in this test environment');
    return;
  }

  write(root, '.ai/TASK.md', '# Current Task\n\nStatus: Completed.\n\n## Completion gate\n\n' +
    '- Scope: docs\n' +
    `- Baseline: ${baseline}\n` +
    '- Independent review: docs/link-dir/guide-review.md\n');

  fails(root, /must be a safe path inside the repository root/);
});

test('non-.md files and nested subdirectories in docs/reviews are counted towards corpus budget', t => {
  const root = makeProtocolFixture(t);
  fs.mkdirSync(path.join(root, 'docs', 'reviews', 'sub'), { recursive: true });
  for (let i = 0; i < 801; i++) {
    write(root, `docs/reviews/sub/file${i}.txt`, 'review content\n');
  }

  const out = validate(root).output;
  assert.match(out, /active docs\/reviews\/ exceeds budget \(801 files/);
});

test('docs/reviews/archive is excluded from corpus budget count', t => {
  const root = makeProtocolFixture(t);
  fs.mkdirSync(path.join(root, 'docs', 'reviews', 'archive'), { recursive: true });
  for (let i = 0; i < 805; i++) {
    write(root, `docs/reviews/archive/archived${i}.md`, 'archived review\n');
  }

  const out = validate(root).output;
  assert.doesNotMatch(out, /active docs\/reviews\/ exceeds budget/);
});

test('corpus byte limit triggers warning independently of file count', t => {
  const root = makeProtocolFixture(t);
  fs.mkdirSync(path.join(root, 'docs', 'reviews'), { recursive: true });
  const largeBuf = Buffer.alloc(12300 * 1024, 'a');
  fs.writeFileSync(path.join(root, 'docs', 'reviews', 'large-review.md'), largeBuf);

  const out = validate(root).output;
  assert.match(out, /active docs\/reviews\/ exceeds budget/);
});

test('junction / symlink outside root in docs/reviews is not traversed by corpus check', t => {
  const root = makeProtocolFixture(t);
  if (process.platform !== 'win32') {
    t.skip('Windows junction test only');
    return;
  }
  const outside = tt.mkTmp('colabs-corpus-outside-');
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

  // Create 805 files outside root (above the review file cap of 800, PROTO-DEC-0330)
  for (let i = 0; i < 805; i++) {
    fs.writeFileSync(path.join(outside, `outside-review-${i}.md`), 'content\n');
  }

  // Create junction inside docs/reviews pointing outside
  fs.mkdirSync(path.join(root, 'docs', 'reviews'), { recursive: true });
  const link = path.join(root, 'docs', 'reviews', 'outside-link');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    t.skip('Filesystem does not permit junctions in this test environment');
    return;
  }

  const out = validate(root).output;
  assert.doesNotMatch(out, /active docs\/reviews\/ exceeds budget/);
});

// CM-70: encoding guard (PROTO-DEC-0153 item 7). Only tracked files under
// .ai/, docs/ and patern/ are in scope, so fixtures stage the bad file with
// git add. The mojibake fragments are built from escapes: this test file must
// not carry mojibake bytes itself.
function stage(root, relatives) {
  const result = git(root, ['add', ...relatives]);
  assert.equal(result.status, 0, result.stderr);
}

test('CM-70: a tracked UTF-16 BOM file fails the encoding guard', t => {
  const root = makeProtocolFixture(t);
  write(root, '.ai/docs/utf16-bom.md', Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x0a, 0x00]));
  stage(root, ['.ai/docs/utf16-bom.md']);
  const out = fails(root, /\[FAIL\] CM-70 UTF-16 BOM: \.ai\/docs\/utf16-bom\.md/);
  assert.match(out, /Protocol BROKEN\./);
});

test('CM-70: a tracked mojibake signature warns without failing the run', t => {
  const root = makeProtocolFixture(t);
  // U+0420 U+00B5 U+0420: the CP1251 reading of a UTF-8 Cyrillic byte pair.
  write(root, '.ai/docs/mojibake.md', '\u0420\u00b5\u0420\u0435 \u0434\u0430\n');
  stage(root, ['.ai/docs/mojibake.md']);
  const out = succeeds(root);
  assert.match(out, /\[WARN\] CM-70 mojibake: \.ai\/docs\/mojibake\.md/);
});

test('CM-85: a tracked conflict marker line fails; a heading underline does not', t => {
  const root = makeProtocolFixture(t), marker = '>'.repeat(7) + ' line\n';
  write(root, 'docs/merged.md', `text\n${marker}`);
  write(root, 'docs/heading.md', `Heading\n${'='.repeat(7)}\n`);
  stage(root, ['docs/merged.md', 'docs/heading.md']);
  const lines = fails(root, /Protocol BROKEN\. 1 failure/).split('\n').filter(line => line.includes('CM-85'));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0], /^\[FAIL\] CM-85 new conflict marker line: docs\/merged\.md:2; resolve the merge in it, or indent a line that is meant as an example$/);
  // Without the check the same tree is silent.
  const file = require.resolve('../.ai/bin/validator/text.cjs'), Module = require('node:module');
  const source = fs.readFileSync(file, 'utf8'), rule = "mayHoldMarkers(bytes) && conflictMarkers(bytes.toString('utf8'))";
  assert.equal(source.split(rule).length, 2);
  const seen = text => {
    const m = new Module(file, module), found = []; m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(text, file);
    m.exports.checkEncodingGuard(root, ['docs/merged.md'], id => found.push(id), { role: 'source' });
    return found;
  };
  assert.deepEqual([seen(source), seen(source.replace(rule, 'false'))], [['CM-85'], []]);
});

// Reading lggr1x, finding F-2: a conflict with both sides, appended to a tracked file of the line.
test('CM-85: a new complete conflict fails, before and after its commit; a quote the line holds only warns', t => {
  const root = makeProtocolFixture(t), manifest = path.join(root, 'protocol-manifest.json');
  const conflict = `\n${'<'.repeat(7)} HEAD\nleft\n${'='.repeat(7)}\nright\n${'>'.repeat(7)} branch\n`;
  const commit = () => { const r = git(root, ['commit', '-q', '-m', 'step']); assert.equal(r.status, 0, r.stderr); };
  const cm85 = text => text.split('\n').filter(line => line.includes('CM-85'));
  fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(fs.readFileSync(manifest, 'utf8')), integrationBranch: 'fixture-line' }, null, 2) + '\n');
  write(root, 'README.md', 'Heading\n');
  write(root, 'docs/quote.md', `An example:\n${conflict}`);
  stage(root, ['protocol-manifest.json', 'README.md', 'docs/quote.md']);
  commit();
  assert.equal(git(root, ['branch', 'fixture-line']).status, 0);
  const quoted = /^\[WARN\] CM-85 conflict marker line: docs\/quote\.md; /, added = /^\[FAIL\] CM-85 new conflict marker line: README\.md:3; resolve the merge in it, /;
  const held = cm85(succeeds(root));
  assert.equal(held.length, 1, held.join('\n'));
  assert.match(held[0], quoted);
  write(root, 'README.md', `Heading\n${conflict}`);
  const refused = cm85(fails(root, /Protocol BROKEN\. 1 failure/));
  assert.equal(refused.length, 2, refused.join('\n'));
  assert.match(refused[0], added);
  assert.match(refused[1], quoted);
  // The commit of the conflict moves HEAD and not the line, so the refusal stays; a second conflict beside a quote is new.
  stage(root, ['README.md']);
  commit();
  assert.match(cm85(fails(root, /Protocol BROKEN\. 1 failure/))[0], added);
  write(root, 'docs/quote.md', `An example:\n${conflict}${conflict}`);
  assert.match(fails(root, /Protocol BROKEN\. 2 failure/), /\[FAIL\] CM-85 new conflict marker line: docs\/quote\.md:9; /);
  // One mutant: the check back at a warning.
  const file = require.resolve('../.ai/bin/validator/text.cjs'), Module = require('node:module'), source = fs.readFileSync(file, 'utf8');
  const statuses = (from, to) => {
    assert.equal(source.split(from).length, 2);
    const m = new Module(file, module), found = []; m.filename = file; m.paths = Module._nodeModulePaths(path.dirname(file));
    m._compile(source.replace(from, () => to), file);
    m.exports.checkEncodingGuard(root, ['README.md'], (id, status) => { if (id === 'CM-85') found.push(status); }, { role: 'source' });
    return found;
  };
  const rule = "status: added.length ? 'FAIL' : 'WARN'";
  assert.deepEqual([statuses(rule, rule), statuses(rule, "status: 'WARN'")], [['FAIL'], ['WARN']]);
});

// One marker line that the base quotes, then a second copy of it.
test('CM-85: a marker line that stands more often than at the base fails; as often as there it only warns', t => {
  const root = makeProtocolFixture(t), quote = `${'<'.repeat(7)} HEAD\n`;
  write(root, 'docs/quote.md', `An example:\n${quote}`);
  stage(root, ['docs/quote.md']);
  assert.equal(git(root, ['commit', '-q', '-m', 'quote']).status, 0);
  assert.match(succeeds(root), /\[WARN\] CM-85 conflict marker line: docs\/quote\.md; /);
  write(root, 'docs/quote.md', `An example:\n${quote}text\n${quote}`);
  assert.match(fails(root, /Protocol BROKEN\. 1 failure/), /\[FAIL\] CM-85 new conflict marker line: docs\/quote\.md:4; /);
});

test('CM-70: a clean tracked tree emits no encoding-guard lines', t => {
  const root = makeProtocolFixture(t);
  write(root, '.ai/docs/clean.md', 'Clean ASCII text.\n');
  stage(root, ['.ai/docs/clean.md']);
  const out = succeeds(root);
  assert.doesNotMatch(out, /CM-70/);
});

test('CM-70: allowlist entries match exactly and with a trailing glob', t => {
  const root = makeProtocolFixture(t);
  write(root, '.ai/docs/allowlisted.md', '\u0420\u00b5\u0420\u0435\n');
  write(root, '.ai/docs/allowlisted-glob.md', '\u0421\u0402\u0420\u0430\n');
  write(root, '.ai/encoding-allowlist.txt', [
    '# encoding guard allowlist',
    '.ai/docs/allowlisted.md',
    '.ai/docs/allowlisted-*',
    '',
  ].join('\n'));
  stage(root, ['.ai/docs/allowlisted.md', '.ai/docs/allowlisted-glob.md',
    '.ai/encoding-allowlist.txt']);
  const out = succeeds(root);
  assert.doesNotMatch(out, /CM-70/);
});

test('CM-70: the report caps hits at 20 lines and summarizes the rest', t => {
  const root = makeProtocolFixture(t);
  const relatives = [];
  for (let index = 0; index < 23; index++) {
    const relative = `.ai/docs/moji-${String(index).padStart(2, '0')}.md`;
    write(root, relative, `\u0420\u00b5\u0420-${index}\n`);
    relatives.push(relative);
  }
  stage(root, relatives);
  const out = succeeds(root);
  const hits = out.split(/\r?\n/).filter(line => line.includes('CM-70 mojibake:') &&
    !line.includes('more'));
  assert.equal(hits.length, 20, out);
  assert.match(out, /\[WARN\] CM-70 mojibake: \+3 more/);
});

test('CM-27 checks the Node on PATH, including a newer major', t => {
  const { simulatedNode } = require('./node-runtime-fixture.cjs');
  const file = require.resolve('../.ai/bin/validator/platform.cjs');
  for (const version of ['v22.21.0', 'v24.20.0', 'v25.0.0']) {
    const { env } = simulatedNode(t, version);
    function check(ignore) {
      const probe = `
        const file = process.argv[1];
        const mod = new (require('node:module'))(file); mod.filename = file;
        const source = require('node:fs').readFileSync(file, 'utf8');
        mod._compile(process.argv[2] === 'true' ? source.replace("if (problem) {\\n    report('CM-27'", "if (false) {\\n    report('CM-27'") : source, file);
        mod.exports.checkNodePresence(process.cwd(), (...row) => console.log(JSON.stringify(row)));
      `;
      const r = require('node:child_process').spawnSync(process.execPath, ['-e', probe, file, String(ignore)], { env, encoding: 'utf8', windowsHide: true });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout.split('\n')[0]);
    }
    const row = check(false);
    if (version === 'v22.21.0') {
      assert.deepEqual(row.slice(0, 2), ['CM-27', 'FAIL']);
      assert.match(row[2], /^node-below-floor v22\.21\.0 \(NODE24-HEALTH:/);
      assert.equal(check(true)[1], 'PASS', 'mutant ignores the floor');
    } else assert.deepEqual(row, ['CM-27', 'PASS', 'Node.js available: ' + version]);
  }
});
