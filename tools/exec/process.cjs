'use strict';
const { spawn } = require('node:child_process');
const path = require('node:path');
// Every caller gets a wall deadline, an output cap, and a terminal outcome.
// Windows tree termination uses a native executable, never a command shell.
function run(command, args, { cwd, env = process.env, timeoutMs, maxBytes = 200000 } = {}) {
  return new Promise(resolve => {
    let child, timer, grace, terminating = null, settled = false, output = '', size = 0;
    // The bytes of each stream stay apart: a client proves its model in one named stream.
    const streams = { stdout: [], stderr: [] };
    const finish = result => { if (!settled) { settled = true; clearTimeout(timer); clearTimeout(grace); resolve({ output, stdout: Buffer.concat(streams.stdout), stderr: Buffer.concat(streams.stderr), ...result }); } };
    const kill = reason => {
      if (terminating || settled) return;
      terminating = reason;
      if (child?.pid) {
        if (process.platform === 'win32') {
          const taskkill = spawn(path.join(process.env.SystemRoot || 'C:/Windows', 'System32/taskkill.exe'), ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          taskkill.on('error', () => {});
          taskkill.unref();
        }
        try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* already stopped */ } }
      }
      grace = setTimeout(() => {
        child.stdout.destroy(); child.stderr.destroy(); child.unref();
        finish({ exitCode: null, reason: 'termination-unknown' });
      }, 3000);
    };
    try { child = spawn(command === 'node' ? process.execPath : command, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { finish({ exitCode: null, reason: 'process-error' }); return; }
    for (const [name, chunks] of Object.entries(streams)) child[name].on('data', bytes => {
      size += bytes.length;
      if (size > maxBytes) { kill('output-budget'); return; }
      chunks.push(bytes);
      output += bytes.toString('utf8');
    });
    child.once('error', () => finish({ exitCode: null, reason: 'process-error' }));
    child.once('close', (code, signal) => finish({ exitCode: terminating || signal ? null : code, reason: terminating || (signal ? 'process-signal' : 'exit') }));
    timer = setTimeout(() => kill('timeout'), Math.max(1, timeoutMs));
  });
}
module.exports = { run };
