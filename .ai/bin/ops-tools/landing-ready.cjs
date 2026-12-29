#!/usr/bin/env node
'use strict';
// Is this package ready to land? One read-only answer from the landing's own code: the farm facts of the squash input
// (train-land candidateFacts over lib/landing-facts.cjs), the landing forecast (train-land forecast) and the counted
// readings (cert-verdict inspect). It never copies their rules and never writes anything.
//   node .ai/bin/ops-tools/landing-ready.cjs --branch B --sha S --readers ID1,ID2 [--plan NAME] [--train REF] [--base REF]
//     [--repo DIR] [--runtime DIR] [--worktrees DIR] [--farm-root DIR] [--json]
// A reader ID is a seat name. With --worktrees use <worktrees>/<ID>. Otherwise use the unique registered worktree
// with that basename (case-insensitive on Windows), falling back to a sibling of the repository for zero or multiple matches.
// The reader's records are <runtime>/<ID>.terminal.json,
// .launch.json and .launch.out (default: the runtime folder of the ops-tools configuration).
// Prints LANDING-READY READY or LANDING-READY NOT-READY with one REASON line per missing fact. Exit 0 only for READY,
// 1 for NOT-READY, 2 for a usage error.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const trainLand = require('./train-land.cjs');
const { gitReader, readingRule } = require('../lib/landing-facts.cjs');
const certVerdict = require('./cert-verdict.cjs');
const { REFUSAL } = require('../lib/launch-name.cjs');
const { listWorktrees } = require('./lib/worktrees.cjs');

const SHA = /^[0-9a-f]{40}$/;
const readerKey = id => id.toLowerCase();
const SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PLAN = /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/;
// The closed reasons. Every NOT-READY answer names at least one of them.
const REASONS = Object.freeze(['BRANCH-INVALID', 'BRANCH-MOVED', 'LANDING-INPUT-REFUSED', 'FARM-MISSING', 'FARM-RED',
  'FARM-NOT-FULL', 'FARM-NOT-NODE24', 'FARM-NOT-EXACT-HEAD', 'FARM-OTHER-PLAN', 'FARM-UNSETTLED', 'LANDING-FACTS-REFUSED',
  'READINGS-TOO-FEW', 'READER-NOT-STARTED', 'READING-NOT-FINISHED', 'READING-OTHER-HEAD', 'READING-NOT-COUNTED',
  'FORECAST-REFUSED']);
// The landing-facts refusal codes and the fact each one says is missing; any other code is LANDING-FACTS-REFUSED.
const FARM = Object.freeze({ LANDING_FARM_REQUIRED: 'FARM-MISSING', LANDING_FARM_RED: 'FARM-RED',
  LANDING_FARM_NOT_FULL: 'FARM-NOT-FULL', LANDING_FARM_COVERAGE_INVALID: 'FARM-NOT-FULL',
  LANDING_FARM_HEAD_TREE_MISMATCH: 'FARM-NOT-EXACT-HEAD', LANDING_FARM_UNSETTLED: 'FARM-UNSETTLED' });
const { nodeRefusal } = require('../lib/node-floor.cjs');

function gitOut(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 64 * 1024 * 1024,
    env: require('../repo-paths.cjs').closedGitEnv() });
  return r.error || r.status !== 0 ? null : r.stdout;
}
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

// Among byte-identical fresh reports, only an existing, verified binding can identify the reading. When more than one copy is bound,
// the copy the reader's newest journal entry names is the report, if the entry names exactly one of them (rff1 R2: a reader wrote
// DATE-NAME.md and NAME.md); any byte difference, a journal naming none or several copies stays REPORT-AMBIGUOUS.
function readingReport(worktree, sha, inspect = certVerdict.inspect) {
  let names;
  try { names = fs.readdirSync(path.join(worktree, 'docs', 'reviews')).filter(n => n.endsWith('.md') && !/audit-prompt/i.test(n)); }
  catch { return { reason: 'REPORT-MISSING' }; }
  const tracked = gitOut(worktree, ['ls-tree', '--name-only', '-z', sha, '--', 'docs/reviews/']);
  if (tracked === null) return { reason: 'REPORT-MISSING' };
  const known = new Set(tracked.split('\0').filter(Boolean));
  const fresh = names.map(n => `docs/reviews/${n}`).filter(n => !known.has(n)).sort();
  if (!fresh.length) return { reason: 'REPORT-MISSING', reports: fresh };
  if (fresh.length === 1) return { report: fresh[0] };

  const ambiguous = { reason: 'REPORT-AMBIGUOUS', reports: fresh };
  const bound = [];
  const named = [];
  let sha256;
  for (const report of fresh) {
    // Snapshot the presence of the ledger ref before inspect verifies its owner and bytes.
    const ref = certVerdict.ledgerRef(report);
    const recorded = gitOut(worktree, ['for-each-ref', '--format=%(refname)', ref])?.trim() === ref;
    const result = inspect({ worktree, sha, report }, { persist: false });
    if (!result.reportSha256 || (sha256 !== undefined && result.reportSha256 !== sha256)) return ambiguous;
    sha256 = result.reportSha256;
    if (result.journalNamed === true) named.push(report);
    if (result.status === 'COUNTED' && result.binding?.path === report && (result.binding.source === 'evidence' || recorded)) {
      bound.push({ report, result });
    }
  }
  if (bound.length === 1) return bound[0];
  const pick = named.length === 1 ? bound.find(b => b.report === named[0]) : undefined;
  return bound.length > 1 && pick ? pick : ambiguous;
}

function reading(reader, sha, runtime, inspect, compare) {
  const at = suffix => path.join(runtime, `${reader.name}${suffix}`);
  const terminal = readJson(at('.terminal.json'));
  if (!terminal) {
    const out = readText(at('.launch.out'));
    if (out === null) return { code: 'READER-NOT-STARTED', detail: 'no launch output and no terminal record' };
    const refusal = REFUSAL.exec(out) || /^.*nothing was started.*$/m.exec(out);
    if (refusal) return { code: 'READER-NOT-STARTED', detail: refusal[0].trim().slice(0, 200) };
    return { code: 'READING-NOT-FINISHED', detail: 'launch output without a terminal record' };
  }
  const launch = readJson(at('.launch.json'));
  const heads = [['terminal', terminal.head], ['launch', launch ? launch.head : undefined]];
  const head = terminal.head;
  if (head !== launch?.head || head !== sha) {
    let result;
    if (head === launch?.head && SHA.test(head)) {
      try { result = compare?.(head); } catch {
        return { code: 'LANDING-INPUT-REFUSED', detail: 'Git could not compare reader history; retry landing-ready' };
      }
    }
    if (!result?.accepted) {
      const detail = heads.map(([k, h]) => `${k} head ${typeof h === 'string' ? h.slice(0, 40) : 'missing'}`);
      return { code: 'READING-OTHER-HEAD', detail: [reader.name, ...detail, 'read the candidate again', ...(result?.differing || []).slice(0, 5)].join(', ') };
    }
  }
  const picked = readingReport(reader.worktree, head, inspect);
  if (!picked.report) return { code: 'READING-NOT-COUNTED', reasons: [picked.reason], detail: picked.reports ? picked.reports.join(' ') : '' };
  const r = picked.result || inspect({ worktree: reader.worktree, sha: head, report: picked.report });
  if (r.status !== 'COUNTED' || !['PASS', 'RECOMMENDATION'].includes(r.verdict)) {
    return { code: 'READING-NOT-COUNTED', reasons: r.reasons.length ? r.reasons : ['R-VERDICT'], report: picked.report };
  }
  return { counted: true, head, verdict: r.verdict, report: picked.report };
}

// options: { repo, branch, sha, readers: [{ name, worktree }], plan?, train?, base?, runtime, farmRoot?, now?, env? }
// deps: { candidateFacts, forecast, inspect } (the landing's own functions unless a test replaces one).
function ready(options, deps = {}) {
  const facts = deps.candidateFacts || trainLand.candidateFacts;
  const forecast = deps.forecast || trainLand.forecast;
  const inspect = deps.inspect || certVerdict.inspect;
  const reasons = [];
  const add = (code, detail, extra = {}) => reasons.push({ code, detail: String(detail || '').slice(0, 2000), ...extra });
  const out = { schema: 'landing-ready/1', verdict: 'NOT-READY', branch: options.branch, sha: options.sha, train: null,
    plan: null, contentBound: null, readings: [], reasons };
  const input = facts({ repo: options.repo, env: options.env, branch: options.branch, base: options.base, train: options.train,
    farmRoot: options.farmRoot, now: options.now });
  if (!input.ok) add(['TRAIN-LAND-ARGS', 'TRAIN-LAND-BRANCH'].includes(input.code) ? 'BRANCH-INVALID' : 'LANDING-INPUT-REFUSED', `${input.code}: ${input.detail}`);
  else {
    out.train = input.train;
    if (input.tip !== options.sha) add('BRANCH-MOVED', `refs/heads/${input.branch} is ${input.tip}, not ${options.sha}`);
    const lf = input.facts;
    out.plan = lf.farm ? path.basename(lf.farm.plan) : null;
    out.contentBound = lf.contentBound || null;
    for (const r of lf.ok ? [] : lf.reasons) add(FARM[r.code] || 'LANDING-FACTS-REFUSED', `${r.code}: ${r.detail}`);
    if (!lf.ok && !lf.reasons.length) add('LANDING-FACTS-REFUSED', 'landing facts refused without a reason');
    // Ready needs a farm run: an answer without deciding shards (NOT_APPLICABLE of an installed project) is not one.
    if (lf.ok && !(lf.decidingAttempts || []).length) add('FARM-MISSING', `landing facts ${lf.verdict} without a deciding run`);
    const old = (lf.decidingAttempts || []).filter(row => nodeRefusal(row.nodeVersion));
    if (old.length) add('FARM-NOT-NODE24', old.map(row => `shard ${row.index + 1} ${row.host} node=${row.nodeVersion}`).join('; '));
    // Without a deciding plan another reason already refuses; the named plan is compared only with one the landing read.
    if (options.plan && out.plan && out.plan !== options.plan) add('FARM-OTHER-PLAN', `the deciding plan of the landing is ${out.plan}, not ${options.plan}`);
  }
  const distinct = new Set(options.readers.map(r => readerKey(r.name))).size;
  if (distinct < 2 || distinct !== options.readers.length) add('READINGS-TOO-FEW', `${distinct} distinct reader(s) named; supply distinct names for at least two counted readings`);
  const compare = readingRule(gitReader(options.repo, options.env), out.train, options.sha);
  for (const reader of options.readers) {
    const r = reading(reader, options.sha, options.runtime, inspect, compare);
    out.readings.push({ reader: reader.name, ...r });
    if (!r.counted) add(r.code, r.reasons ? `${r.reasons.join(',')}${r.detail ? ` ${r.detail}` : ''}` : r.detail, { reader: reader.name });
  }
  if (out.train) {
    const f = forecast({ repo: options.repo, env: options.env, head: options.sha, train: out.train });
    if (!f.ok) add('FORECAST-REFUSED', `${f.code}: ${f.detail}`);
  }
  if (!reasons.length) out.verdict = 'READY';
  return out;
}

function parse(argv) {
  const keys = { '--branch': 'branch', '--sha': 'sha', '--readers': 'readers', '--plan': 'plan', '--train': 'train', '--base': 'base',
    '--repo': 'repo', '--runtime': 'runtime', '--worktrees': 'worktrees', '--farm-root': 'farmRoot' };
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json' && !o.json) { o.json = true; continue; }
    const key = keys[argv[i]];
    if (!key || Object.hasOwn(o, key) || !argv[i + 1] || argv[i + 1].startsWith('--')) throw Error(`usage: unknown, repeated or empty ${argv[i]}`);
    o[key] = argv[++i];
  }
  if (!o.branch || !SHA.test(o.sha || '') || !o.readers) throw Error('usage: --branch, a full --sha and --readers are required');
  const names = o.readers.split(',');
  if (names.some(n => !SEAT.test(n)) || new Set(names.map(readerKey)).size !== names.length) throw Error('usage: --readers takes distinct seat names');
  if (o.plan !== undefined && !PLAN.test(o.plan)) throw Error('usage: --plan takes a plan file name of shard-plans');
  return { ...o, names };
}

function readerPaths(repo, names, worktrees) {
  if (worktrees) return names.map(name => ({ name, worktree: path.resolve(worktrees, name) }));
  const top = (gitOut(repo, ['rev-parse', '--show-toplevel']) || '').trim();
  const parent = path.resolve(path.dirname(top || repo));
  const rows = listWorktrees((args, cwd) => gitOut(cwd, args), repo);
  const fold = name => process.platform === 'win32' ? name.toLowerCase() : name;
  return names.map(name => {
    const matches = rows.filter(row => fold(path.basename(row.path)) === fold(name));
    return { name, worktree: matches.length === 1 ? matches[0].path : path.join(parent, name) };
  });
}

function main(argv, say = s => process.stdout.write(`${s}\n`), deps = {}) {
  let o;
  try { o = parse(argv); } catch (e) { say(`LANDING-READY USAGE ${e.message}`); return 2; }
  const repo = path.resolve(o.repo || process.cwd());
  let runtime = o.runtime;
  if (!runtime) {
    try { runtime = require('./lib/config.cjs').load({ root: repo }).runtimeDir; }
    catch (e) { say(`LANDING-READY USAGE no runtime folder: ${e.message}; pass --runtime`); return 2; }
  }
  const result = ready({ repo, branch: o.branch, sha: o.sha, plan: o.plan, train: o.train, base: o.base, farmRoot: o.farmRoot,
    runtime: path.resolve(runtime), readers: readerPaths(repo, o.names, o.worktrees) }, deps);
  if (o.json) say(JSON.stringify(result));
  else {
    say(`LANDING-READY ${result.verdict} branch=${result.branch} sha=${result.sha} train=${result.train || '-'} plan=${result.plan || '-'}` +
      ` readings=${result.readings.map(r => `${r.reader}:${r.counted ? r.verdict : r.code}`).join(',') || '-'}`);
    for (const r of result.reasons) say(`REASON ${r.code}${r.reader ? ` reader=${r.reader}` : ''}: ${r.detail.split('\n')[0]}`);
  }
  return result.verdict === 'READY' ? 0 : 1;
}

module.exports = { REASONS, FARM, readingReport, reading, ready, parse, main };
if (require.main === module && !require('../lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
