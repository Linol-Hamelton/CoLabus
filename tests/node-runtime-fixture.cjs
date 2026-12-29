'use strict';
// Node 24 runs every probe. Only this copied executable reports a synthetic version.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tt } = require('./helpers.cjs');

function simulatedNode(t, version = 'v22.21.0') {
  const dir = tt.mkTmp('node-floor-fixture-', t);
  const executable = path.join(dir, path.basename(process.execPath));
  const preload = path.join(dir, 'version.cjs');
  fs.copyFileSync(process.execPath, executable);
  fs.writeFileSync(preload, `if (require('node:path').resolve(process.execPath).toLowerCase() === ${JSON.stringify(path.resolve(executable).toLowerCase())}) { Object.defineProperty(process, 'version', { value: ${JSON.stringify(version)} }); Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(version.slice(1))} }); }\n`);
  const env = { ...process.env, NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require ${JSON.stringify(preload)}`.trim() };
  delete env.NODE_TEST_CONTEXT;
  const keys = Object.keys(env).filter(key => key.toUpperCase() === 'PATH');
  const inherited = env[keys[0]] || '';
  for (const key of keys) delete env[key];
  env.PATH = dir + path.delimiter + inherited;
  return { executable, env };
}

function gitBash() {
  if (process.env.PROTOCOL_TEST_BASH) {
    const file = process.env.PROTOCOL_TEST_BASH;
    assert.ok(fs.existsSync(file) && fs.statSync(file).isFile(), 'NODE24-TEST-BASH: explicit executable is missing');
    return file;
  }
  if (process.platform !== 'win32') return 'bash';
  const r = spawnSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const candidates = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean).flatMap(git => [
    path.resolve(path.dirname(git), '../bin/bash.exe'),
    path.resolve(path.dirname(git), '../usr/bin/bash.exe'),
    path.resolve(path.dirname(git), 'bash.exe'),
  ]);
  const bash = candidates.find(file => fs.existsSync(file) && fs.statSync(file).isFile());
  assert.ok(bash, 'NODE24-TEST-BASH: set PROTOCOL_TEST_BASH or put Git for Windows on PATH');
  return bash;
}

module.exports = { simulatedNode, gitBash };
