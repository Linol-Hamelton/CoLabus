'use strict';
// Routine package checks, advisory only. Precertification is delegated to the LINE,
// never reimplemented here. This command never runs a test suite or signs Evidence.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { load } = require('./lib/config.cjs');
const { closedGitEnv } = require('../repo-paths.cjs');
const { writeAtomicGuarded } = require('../lib/path-safe.cjs');
const { conflictMarkers } = require('../lib/conflict-markers.cjs');
const DEFAULTS = require('./machine-sheet.policy.json');
const TEXT = /\.(?:md|[cm]?js|jsonl?|sh|txt|ya?ml|ps1|ts|tsx|jsx)$/i;
const SHA = /^[a-f0-9]{40,64}$/;
const cap = (text, n = 40) => String(text || '').trim().split(/\r?\n/).slice(0, n).map(l => l.slice(0, 400)).join('\n');
const good = r => !r.error && !r.signal && r.status === 0;
const status = r => Number.isInteger(r.status) && !r.error && !r.signal ? r.status : 'ERROR';
function local(name) {
  const resolved = path.resolve(name);
  if (/^[\\/]{2}/.test(resolved) || /[\0\r\n]/.test(resolved)) throw Error('LOCAL-PATH-REQUIRED');
  return resolved;
}
function policyOf(cfg) {
  const p = { ...DEFAULTS, ...cfg.config?.machineSheet };
  if (p.schema !== 'machine-sheet/1' || typeof p.outDir !== 'string' || path.isAbsolute(p.outDir) ||
      !p.outDir.split('/').every(s => /^[A-Za-z0-9._-]+$/.test(s) && !['.', '..'].includes(s)) ||
      !Number.isSafeInteger(p.largeFileBytes) || p.largeFileBytes < 1 ||
      !Number.isSafeInteger(p.timeoutMs) || p.timeoutMs < 1 ||
      !Array.isArray(p.coveredFacts) || p.coveredFacts.some(r => !r || !/^P-[A-Za-z0-9:-]+$/.test(r.fact) || typeof r.reason !== 'string' || !r.reason.trim()) ||
      new Set(p.coveredFacts.map(r => r.fact)).size !== p.coveredFacts.length) throw Error('MACHINE-SHEET-CONFIG');
  return p;
}

// A fact ends at ': ', not at the first colon. Exact identity only: neither a
// prefix nor a word in the detail can make an operator-covered fact.
function gateResult(result, coveredFacts) {
  const lines = `${result.stdout || ''}\n${result.stderr || ''}`.split(/\r?\n/).filter(Boolean);
  const refused = [], covered = [], names = new Set(coveredFacts.map(r => r.fact));
  let malformed = false;
  for (const line of lines.filter(l => /^REFUSED(?:\s|$)/.test(l))) {
    const m = /^REFUSED (P-[A-Za-z0-9:-]+): (.*)$/.exec(line);
    if (!m) { malformed = true; continue; }
    const row = { fact: m[1], detail: m[2] };
    (names.has(row.fact) ? covered : refused).push(row);
  }
  const terminal = result.status === 0 ? lines.includes('OK') :
    result.status === 1 && lines.some(l => l.startsWith('NOT CERTIFIABLE: ')) && refused.length + covered.length > 0;
  if (result.error || result.signal || ![0, 1].includes(result.status) || !terminal || malformed) {
    refused.push({ fact: 'P-GATE-EXEC', detail: 'line precert failed, timed out or returned unrecognised output' });
  }
  return { refused, covered };
}

function build(options = {}) {
  const worktree = local(options.worktree || '.');
  if (!fs.statSync(worktree).isDirectory()) throw Error('WORKTREE-REQUIRED');
  local(fs.realpathSync(worktree)); // Refuse a network target hidden by a local alias.
  const cfg = options.cfg || load({ root: worktree, cwd: worktree });
  const policy = policyOf(cfg), base = options.base || cfg.author.baseRef;
  if (typeof base !== 'string' || !base || base.startsWith('-') || /[\0\r\n]/.test(base)) throw Error('BASE-REF-REQUIRED');
  const env = closedGitEnv(options.env || process.env);
  const spawn = options.spawn || spawnSync;
  const run = (file, args) => {
    try { return spawn(file, args, { cwd: worktree, env, encoding: 'utf8', windowsHide: true, shell: false, maxBuffer: 64 << 20, timeout: policy.timeoutMs }); }
    catch (e) { return { status: null, error: { code: e.code || 'SPAWN' } }; }
  };
  const git = (...args) => {
    const r = run('git', args);
    if (!good(r)) throw Error(`GIT-${args[0].toUpperCase()}`);
    return String(r.stdout || '');
  };
  const node = (rel, ...args) => run(process.execPath, [path.join(worktree, rel), ...args]);
  if (fs.realpathSync(git('rev-parse', '--show-toplevel').trim()) !== fs.realpathSync(worktree)) throw Error('WORKTREE-ROOT-REQUIRED');
  const head = git('rev-parse', '--verify', 'HEAD').trim();
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
  if (!SHA.test(head)) throw Error('HEAD-REQUIRED');
  const counts = { syntax: 0, json: 0, hygiene: 0, eslint: '-', decisions: 0, tests: '-', validator: '-', derived: '-', precert: '-' };
  const refused = [], L = [`# MACHINE SHEET ${branch} ${head.slice(0, 8)}`, '',
    'ADVISORY: not Evidence, not a verdict, not a gate input.',
    'Built by .ai/bin/ops-tools/machine-sheet.cjs. Checks inspect the candidate worktree; the diff inventory compares base with HEAD.', ''];
  const refuse = (fact, detail) => { const row = { fact, detail }; refused.push(row); return `REFUSED ${fact}: ${detail}`; };
  let mb, files = [], deleted = [];
  try {
    mb = git('merge-base', base, 'HEAD').trim();
    if (!SHA.test(mb)) throw Error('MERGE-BASE');
  } catch { L.push(refuse('P-MERGE-BASE', `no merge-base of ${base} and HEAD`)); }
  if (mb) {
    const range = `${mb}..HEAD`;
    const names = filter => git('diff', '--no-renames', '--name-only', '-z', `--diff-filter=${filter}`, range).split('\0').filter(Boolean);
    files = names('AMT'); deleted = names('D');
    if ([...files, ...deleted].some(n => path.isAbsolute(n) || n.includes('\\') || n.split('/').some(s => !s || s === '..'))) throw Error('UNSAFE-GIT-PATH');
    L.push(`Base ${base}; merge-base ${mb.slice(0, 8)}; ${files.length} added or changed, ${deleted.length} deleted.`, '');
    const data = new Map();
    for (const name of files) {
      try {
        const full = path.join(worktree, name), st = fs.lstatSync(full);
        const real = fs.realpathSync(full), rel = path.relative(fs.realpathSync(worktree), real);
        if (!st.isFile() || st.isSymbolicLink() || rel.startsWith('..') || path.isAbsolute(rel)) throw Error('FILE');
        data.set(name, fs.readFileSync(full));
      } catch { L.push(refuse('P-FILE', `unreadable or unsafe changed file ${name}`)); }
    }
    const js = [...data.keys()].filter(f => /\.(?:[cm]?js)$/.test(f) && !/(?:^|\/)vendor\//.test(f));
    const syn = [];
    // node --check takes its option before the file; do not print source lines
    // from syntax errors, which may contain private input.
    for (const f of js) if (!good(run(process.execPath, ['--check', path.join(worktree, f)]))) syn.push(f);
    counts.syntax = syn.length;
    L.push(`## 1. Syntax: ${syn.length ? syn.length + ' FAIL' : 'all pass'} (${js.length} changed js files)`);
    for (const f of syn) L.push(refuse('P-SYNTAX', f));
    const bad = [...data].filter(([f, bytes]) => {
      if (!/\.json$/i.test(f)) return false;
      try { JSON.parse(bytes.toString('utf8')); return false; } catch { return true; }
    }).map(([f]) => f);
    counts.json = bad.length;
    L.push('', `## 2. JSON parse: ${bad.length ? bad.length + ' FAIL' : 'all pass'}`);
    for (const f of bad) L.push(refuse('P-JSON', f));
    const chk = run('git', ['diff', '--check', range]);
    if (!good(chk)) { counts.hygiene++; L.push(refuse('P-HYGIENE', 'git diff --check findings or execution failure')); }
    const hygiene = [];
    const atBase = f => { const r = run('git', ['show', `${mb}:${f}`]); return good(r) ? [String(r.stdout || '')] : []; };
    for (const [f, bytes] of data) {
      if (bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191]))) hygiene.push(`BOM ${f}`);
      if (TEXT.test(f) && bytes.includes(Buffer.from('\r\n'))) hygiene.push(`CRLF ${f}`);
      if (/\.ps1$/i.test(f) && bytes.some(b => b > 127)) hygiene.push(`non-ASCII ps1 ${f}`);
      if (TEXT.test(f) && conflictMarkers(bytes.toString('utf8'), () => atBase(f))) hygiene.push(`conflict marker ${f}`);
    }
    counts.hygiene += hygiene.length;
    L.push('', `## 3. Text hygiene: ${counts.hygiene ? counts.hygiene + ' findings' : 'clean'}`);
    for (const finding of hygiene) L.push(refuse('P-HYGIENE', finding));
    const eslint = options.eslint || cfg.config?.machineSheet?.eslint;
    if (eslint) {
      const file = local(eslint), shell = /\.sh$/i.test(file);
      if (!shell && !/\.[cm]?js$/i.test(file)) throw Error('ESLINT-ADAPTER-REQUIRED');
      const r = run(shell ? 'bash' : process.execPath, [file, worktree, mb]);
      counts.eslint = good(r) ? 0 : 1;
      L.push('', `## 4. ESLint: ${counts.eslint ? 'FINDINGS' : 'clean'} (optional correctness adapter)`);
      if (counts.eslint) L.push(refuse('P-ESLINT', `adapter exit ${status(r)}`));
    } else L.push('', '## 4. ESLint: not run (no linter adapter supplied)');
    const ix = node('.ai/bin/protocol-index.cjs');
    L.push('', '## 5. Decisions whose bound paths cover changed files');
    if (!good(ix)) L.push(refuse('P-DECISIONS-INDEX', `index exit ${status(ix)}`));
    else {
      try {
        const idx = fs.readFileSync(path.join(worktree, '.ai/runtime/decisions-index.md'), 'utf8'), hits = new Map();
        for (const line of idx.split('\n')) {
          const m = /^- `([^`]+)` -> (.+)$/.exec(line);
          if (!m) continue;
          const prefix = m[1].replace(/\*.*$/, '');
          if (prefix.length <= 3) continue;
          for (const f of [...files, ...deleted]) if (f === m[1] || ((m[1].endsWith('/') || m[1].includes('*')) && f.startsWith(prefix))) {
            for (const d of m[2].split(/,\s*/)) { if (!hits.has(d)) hits.set(d, new Set()); hits.get(d).add(f); }
          }
        }
        counts.decisions = hits.size;
        L.push('Open the original blocks in .ai/DECISIONS.md before judging their constraints.');
        for (const [d, names] of [...hits].sort()) L.push(`- ${d}: ${[...names].sort().join(', ')}`);
      } catch { L.push(refuse('P-DECISIONS-INDEX', 'missing or unreadable generated index')); }
    }
    L.push('', '## 6. Affected test selection (the operator runs the tests)');
    if (options.skipSelection) L.push('not run (operator owns affected-suite selection for this invocation)');
    else {
      // Isolated child: the selector is synchronous and may read a large corpus.
      const r = run(process.execPath, ['-e', 'const a=require(process.argv[1]);console.log(JSON.stringify(a.selectAffected(process.cwd(),process.argv[2],{headRef:"HEAD"})));', path.join(worktree, '.ai/bin/protocol-affected.cjs'), mb]);
      try {
        if (!good(r)) throw Error('SELECTOR');
        const selected = JSON.parse(r.stdout);
        const tests = (selected.files || selected.tests).map(t => typeof t === 'string' ? t : t.name);
        if (!tests.every(t => typeof t === 'string')) throw Error('SHAPE');
        counts.tests = selected.full ? 'full' : tests.length;
        L.push(cap(tests.sort().map(t => `- ${t}`).join('\n')));
      } catch {
        if (/AFFECTED-TOO-BROAD|AFFECTED-DEPTH/.test(`${r.stdout || ''}\n${r.stderr || ''}`)) {
          counts.tests = 'full'; L.push('FULL SUITE requested by selector (operator only)');
        } else L.push(refuse('P-SELECTION', `selector error or invalid output; exit ${status(r)}`));
      }
    }
    const v = node('.ai/bin/protocol-validate.cjs', '--root', '.');
    counts.validator = status(v);
    const vl = `${v.stdout || ''}\n${v.stderr || ''}`.split(/\r?\n/);
    L.push('', `## 7. Protocol validator: exit ${counts.validator}; ${vl.filter(l => /\bWARN\b/.test(l)).length} WARN lines`);
    L.push(cap(vl.filter(l => /\b(?:FAIL|ERROR|WARN)\b/.test(l)).join('\n'), 20));
    if (!good(v)) L.push(refuse('P-VALIDATOR', `validator exit ${counts.validator}`));
    L.push('', '## 8. Changed file sizes (large files are reading hints, not gate refusals)');
    for (const [f, b] of [...data].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
      L.push(`- ${b.length > policy.largeFileBytes ? 'LARGE ' : ''}${f}: ${b.length} bytes, ${b.toString('utf8').split('\n').length} lines`);
    }
    L.push('', '## 9. Deleted files', ...(deleted.length ? deleted.map(f => `- ${f}`) : ['none']));
    const dv = node('.ai/bin/ops-tools/source/derived.cjs', 'check');
    const cr = node('tools/open-register/citation-rows.cjs', 'check');
    counts.derived = good(dv) && good(cr) ? 0 : 1;
    L.push('', `## 10. Derived outputs: derived.cjs exit ${status(dv)}; citation-rows exit ${status(cr)}`);
    L.push(cap(`${dv.stdout || ''}\n${dv.stderr || ''}\n${cr.stdout || ''}\n${cr.stderr || ''}`, 20));
    // A crashed checker cannot be excused as a pending review pin by a clean gate.
    if (![0, 1].includes(status(dv)) || ![0, 1].includes(status(cr))) L.push(refuse('P-DERIVED-EXEC', 'derived checker execution failed'));
    if (counts.derived && !options.gate) L.push(refuse('P-DERIVED', 'derived checks need a gate judgement or owning generator repair'));
  } else {
    for (let n = 1; n <= 10; n++) L.push('', `## ${n}. Not run: missing merge-base`);
  }
  L.push('', '## 11. Launch gate of the line (uncovered facts)');
  let covered = [];
  if (options.gate && mb) {
    const lineRoot = local(options.lineRoot || cfg.main);
    const pc = run(process.execPath, [path.join(lineRoot, '.ai/bin/ops-tools/precert-check.cjs'), worktree, '--base', base]);
    const gate = gateResult(pc, policy.coveredFacts);
    counts.precert = gate.refused.length; covered = gate.covered;
    for (const row of gate.refused) L.push(refuse(row.fact, row.detail));
    for (const row of covered) L.push(`COVERED ${row.fact}: ${policy.coveredFacts.find(r => r.fact === row.fact).reason}`);
    if (!gate.refused.length) L.push('clean');
  } else { if (options.gate) counts.precert = 1; L.push('not run'); }
  const summary = `MACHINE-SHEET ${branch} ${head.slice(0, 8)} files=${files.length} syntax=${counts.syntax} json=${counts.json} hygiene=${counts.hygiene} eslint=${counts.eslint} decisions=${counts.decisions} tests=${counts.tests} validator=${counts.validator} derived=${counts.derived} precert=${counts.precert}`;
  const text = L.concat('', summary, '').join('\n');
  const file = local(options.out || path.join(worktree, policy.outDir, `${branch.replace(/[^A-Za-z0-9._-]/g, '_')}-${head.slice(0, 8)}.md`));
  // Refuse links before creating any directories or replacing an existing sheet.
  for (let at = file; ; at = path.dirname(at)) {
    try { if (fs.lstatSync(at).isSymbolicLink()) throw Error('OUTPUT-LINK'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (path.dirname(at) === at) break;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const written = writeAtomicGuarded(file, Buffer.from(text, 'utf8'), { root: path.dirname(file) });
  if (!written.ok || written.closeError) throw Error('OUTPUT-WRITE-REFUSED');
  return { ok: refused.length === 0, file, summary, counts, refused, covered, text, head, branch, base, mergeBase: mb || null };
}

function parse(argv) {
  const o = {}, flags = { '--base': 'base', '--out': 'out', '--line-root': 'lineRoot', '--eslint': 'eslint' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const bare = { '--gate': 'gate', '--json': 'json', '--skip-selection': 'skipSelection' }[arg];
    if (bare) { if (o[bare]) throw Error('USAGE'); o[bare] = true; }
    else if (flags[arg]) {
      if (o[flags[arg]] !== undefined || !argv[i + 1] || argv[i + 1].startsWith('--')) throw Error('USAGE');
      o[flags[arg]] = argv[++i];
    } else if (!arg.startsWith('-') && !o.worktree) o.worktree = arg;
    else throw Error('USAGE');
  }
  if (!o.worktree) throw Error('USAGE');
  return o;
}
function main(argv, out = s => process.stdout.write(`${s}\n`)) {
  try {
    const o = parse(argv), r = build(o);
    if (o.json) out(JSON.stringify(r)); else { out(r.file); out(r.summary); }
    return r.ok ? 0 : 1;
  } catch (e) {
    out(`MACHINE-SHEET REFUSED ${e.message === 'USAGE' ? 'USAGE: WORKTREE [--base REF] [--out FILE] [--gate] [--json] [--line-root DIR] [--eslint ADAPTER] [--skip-selection]' : /^[A-Z0-9-]+$/.test(e.message) ? e.message : 'INPUT-OR-EXECUTION'}`);
    return e.message === 'USAGE' ? 2 : 1;
  }
}
module.exports = { build, gateResult, policyOf, parse, main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
