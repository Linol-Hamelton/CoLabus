'use strict';
// Host overlay. Read only the selected checkout and the loopback staging server.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = fs.realpathSync(process.cwd());
const captureStdout = ['pipe', 'pipe', 'ignore'];
const blockedSegments = ['.','..','.git'];
function localFile(name) {
  if (typeof name !== 'string' || name.includes('\\') || name.split('/').some(part=>
    !/^[A-Za-z0-9._-]+$/.test(part) || blockedSegments.includes(part.toLowerCase()))) throw Error('file-path');
  let resolved = root;
  for (const part of name.split('/')) {
    resolved = path.join(resolved,part);
    if (fs.lstatSync(resolved).isSymbolicLink() || fs.realpathSync(resolved)!==resolved) throw Error('file-link');
  }
  const stat = fs.lstatSync(resolved);
  if (!stat.isFile() || stat.nlink!==1 || stat.size>8*1024*1024) throw Error('file-unsafe');
  return resolved;
}
function checkedJson(bytes) {
  localFile('.ai/bin/lib/check-executors.cjs');
  const { parsePilotJson } = require('../../../.ai/bin/lib/check-executors.cjs');
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes); }
  catch { throw Error('JSON_TEXT'); }
  return parsePilotJson(text);
}
function execute(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root, shell: false, windowsHide: true, timeout: 30000,
    maxBuffer: 8 * 1024 * 1024, stdio: ['pipe', 'ignore', 'ignore'], ...options,
  });
  if (result.error || result.signal || !Number.isInteger(result.status)) throw Error('command-unavailable');
  return result;
}
function git(args) {
  localFile('.ai/bin/repo-paths.cjs');
  const { closedGitEnv } = require('../../../.ai/bin/repo-paths.cjs');
  const response = execute('git', args, { stdio: captureStdout, env: closedGitEnv() });
  if (response.status!==0) throw Error('git-failed');
  return response.stdout.toString('utf8');
}
const moneyTests = Object.freeze({
  reports:['frontend/test/reports.test.mjs'],
  attendance:['frontend/test/attendanceOf.test.mjs'],
  sync:['backend/test/syncMode.test.js'],
  money:['frontend/test/reports.test.mjs','frontend/test/attendanceOf.test.mjs','backend/test/syncMode.test.js'],
});
async function reportMoneyTests(files) {
  const { run } = require('node:test');
  let outcome = 'pass';
  for (const file of files) {
    let passed = false, assertion = false, aggregate = false, infrastructure = false;
    for await (const { type, data } of run({ files: [file] })) {
      if (data.skip || data.todo) continue;
      // The runner treats a file that registers no tests as a passing file wrapper.
      if (type === 'test:pass' && data.details?.type === 'test' && data.name !== file) passed = true;
      if (type !== 'test:fail') continue;
      const error = data.details?.error;
      // The failing child already carries the cause of an aggregate failure.
      if (error?.failureType === 'subtestsFailed') aggregate = true;
      else if (error?.failureType === 'testCodeFailure' && error.cause?.code === 'ERR_ASSERTION') assertion = true;
      else infrastructure = true;
    }
    if (infrastructure || !assertion && (aggregate || !passed)) throw Error('money-tests-infrastructure');
    if (assertion) outcome = 'assertion';
  }
  // Only a completed runner can attest an outcome. A process exit of 1 alone is ambiguous.
  process.stdout.write(`${outcome}\n`);
  if (outcome === 'assertion') process.exitCode = 1;
}
// The product under test shares a process with the assertions of its tests, so those are frozen before any test file loads.
const frozenAssert = '--import=data:text/javascript,' + encodeURIComponent('import assert from "node:assert"; [assert, assert.strict].forEach(Object.freeze);');
async function webdev(check, reportOnly = false) {
  if (check==='php-lint') {
    const files=git(['ls-files','-z','--','*.php']).split('\0').filter(Boolean);
    if (!files.length) throw Error('no-tracked-php');
    const results=files.map(file=>execute('php',['-n','-l',localFile(file)]).status);
    if (results.some(status=>![0,255].includes(status))) throw Error('php-lint-infrastructure');
    assert.ok(results.every(status=>status===0));
    return;
  }
  if (check==='staging-smoke') {
    const config=checkedJson(fs.readFileSync(localFile('pilot-oracle/staging.json')));
    const url=new URL(config.url);
    if (url.protocol!=='http:' || !['127.0.0.1','[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash ||
        !Array.isArray(config.markers) || !config.markers.length || !config.markers.every(marker=>typeof marker==='string'&&marker.length>=3&&marker.length<=200)) throw Error('staging-config');
    const tree=git(['rev-parse','HEAD^{tree}']).trim();
    url.searchParams.set('tree',tree);
    const response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(10000)});
    if (response.headers.get('x-pilot-tree')!==tree) throw Error('staging-tree-mismatch');
    assert.equal(response.status,200);
    const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(await response.arrayBuffer());
    assert.ok(config.markers.every(marker=>text.includes(marker)));
    return;
  }
  const tests=Object.hasOwn(moneyTests,check) && moneyTests[check];
  if (!tests) throw Error('unknown-check');
  if (reportOnly) return reportMoneyTests(tests.map(localFile));
  const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} ${frozenAssert}`.trim() };
  delete env.NODE_TEST_CONTEXT;
  const result=execute(process.execPath,[__filename,'webdev-money-runner',check],{stdio:captureStdout,env});
  const outcome=result.stdout.toString('utf8');
  if (result.status===1 && outcome==='assertion\n') assert.fail('money-test-assertion');
  if (result.status!==0 || outcome!=='pass\n') throw Error('money-tests-infrastructure');
}
function coralDraw(task) {
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(task)) throw Error('case-name');
  const spec=checkedJson(fs.readFileSync(localFile(`pilot-oracle/cases/${task}.json`)));
  if (!['node','python'].includes(spec.runner) || !['bytes','json'].includes(spec.compare) ||
      !Array.isArray(spec.args) || !spec.args.every(x=>typeof x==='string' && /^[A-Za-z0-9_=-]{1,80}$/.test(x)) ||
      !/\.(?:cjs|mjs|js|py)$/.test(spec.script || '')) throw Error('case-definition');
  const input=fs.readFileSync(localFile(`pilot-oracle/fixtures/${task}.in`));
  const expected=fs.readFileSync(localFile(`pilot-oracle/fixtures/${task}.out`));
  const expectedStructure=spec.compare==='json' ? checkedJson(expected) : null;
  const command=spec.runner==='node'?process.execPath:'python';
  const result=execute(command,[localFile(spec.script),...spec.args],{input,stdio:captureStdout});
  if (result.status!==0) throw Error('case-script-failed');
  if (spec.compare==='bytes') assert.deepEqual(result.stdout,expected);
  else {
    let output;
    try { output=checkedJson(result.stdout); }
    catch (error) {
      if (!jsonProblem(error)) throw error;
      assert.fail(jsonProblem(error));
    }
    assert.deepEqual(output,expectedStructure);
  }
}
const jsonProblem = error => {
  const code = error.code === 'ERR_ASSERTION' ? error.message : error.code || error.message;
  return ['JSON_DUPLICATE_KEY','JSON_SYNTAX','JSON_TEXT','JSON_UNICODE','JSON_NUMBER'].includes(code) ? code : null;
};

async function main([project,check,...extra]) {
  if (extra.length || !check || /^[\\/]{2}/.test(root)) throw Error('usage');
  if (__filename !== localFile('docs/ops/pilot-oracle/check.cjs')) throw Error('usage');
  localFile('.ai/bin/lib/protected-paths.cjs');
  const policy = require('../../../.ai/bin/lib/protected-paths.cjs');
  blockedSegments.push(...policy.protectedNames({root}));
  if (root.split(/[\\/]/).some(part=>blockedSegments.includes(part.toLowerCase()))) throw Error('usage');
  if (project==='webdev') return webdev(check);
  if (project==='webdev-money-runner' && Object.hasOwn(moneyTests,check)) return webdev(check,true);
  if (project==='coraldraw') return coralDraw(check);
  throw Error('unknown-project');
}
main(process.argv.slice(2)).catch(error=>{
  // Avoid copying fixture bytes, process output or local settings to a journal.
  const diagnosis = jsonProblem(error);
  process.stderr.write(diagnosis ? `pilot-check: ${diagnosis}\n` :
    error.code==='ERR_ASSERTION'?'pilot-check: assertion failed\n':'pilot-check: input or infrastructure unavailable\n');
  process.exitCode=error.code==='ERR_ASSERTION'?1:2;
});
