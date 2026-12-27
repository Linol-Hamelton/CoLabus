'use strict';
// Trusted observer. Runs under Node permissions, without child/worker/addon/FFI grants.
function main() {
  // Ordinary execution has permission to read this file alone, not sibling modules.
  if (process.argv.length === 3 && ['--help', '-h'].includes(process.argv[2])) {
    require('./command-help.cjs').cliHelp(__filename, process.argv.slice(2));
    return;
  }
  const fs = require('node:fs');
  const assert = require('node:assert');
  const Module = require('node:module');
  const path = require('node:path');
  const write = fs.writeSync.bind(fs);
  const stringify = JSON.stringify, create = Object.create, text = String;
  const append = Function.call.bind(Array.prototype.push);
  const AssertionError = assert.AssertionError;
  const privateArray = () => Object.setPrototypeOf([], null);
  const report = Object.assign(create(null), { schema: 'accept-observation/1', assertions: privateArray(), errors: privateArray(), codeInputs: privateArray(), tests: 0, failed: 0, completed: false, explicitExit: false });
  // The one-use key is consumed before submitted modules run, never placed in argv or env.
  const key = fs.readFileSync(0);
  const signer = require('node:crypto').createHmac('sha256', key);
  key.fill(0);
  const handle = Object.getOwnPropertySymbols(signer).find(s => s.description === 'kHandle');
  if (!handle) throw Error('observer signing unavailable');
  Object.freeze(Object.getPrototypeOf(signer[handle]));
  const update = signer.update.bind(signer), finish = signer.digest.bind(signer);
  const packet = create(null);
  const exit = process.exit.bind(process);
  Object.defineProperty(process, 'exit', { value: code => { report.explicitExit = true; exit(code); }, writable: false, configurable: false });
  function observe(error) {
    if (error instanceof AssertionError && error.code === 'ERR_ASSERTION') {
      const assertion = create(null);
      assertion.code = 'ERR_ASSERTION'; assertion.operator = text(error.operator); assertion.message = text(error.message);
      append(report.assertions, assertion);
    } else append(report.errors, error?.code === 'ERR_ACCESS_DENIED' ? 'SANDBOX_DENIED'
      : ['ENOENT', 'EACCES', 'EPERM', 'ECONNREFUSED', 'ENOSPC', 'EMFILE', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(error?.code) ? 'ENVIRONMENT' : 'CRASH');
  }
  process.on('uncaughtExceptionMonitor', observe);
  process.on('exit', () => {
    packet.payload = stringify(report);
    update(packet.payload); packet.mac = finish('hex');
    write(3, stringify(packet));
  });
  // Record transitive CJS/ESM/JSON loads before submitted code runs. The trace is
  // authenticated with the observation, not inferred from candidate console text.
  const { fileURLToPath } = require('node:url');
  const read = fs.readFileSync.bind(fs), hash = require('node:crypto').createHash;
  const relative = path.relative.bind(path), cwd = process.cwd();
  const startsWith = Function.call.bind(String.prototype.startsWith);
  const replace = Function.call.bind(String.prototype.replace);
  const hashProto = Object.getPrototypeOf(hash('sha256'));
  const hashUpdate = Function.call.bind(hashProto.update), hashDigest = Function.call.bind(hashProto.digest);
  const registerHooks = Module.registerHooks.bind(Module);
  Object.defineProperty(Module, 'registerHooks', { value: () => { throw Error('check loader hooks are sealed'); }, writable: false, configurable: false });
  registerHooks({ load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (startsWith(url, 'file:')) {
      const file = fileURLToPath(url), input = create(null);
      input.path = replace(relative(cwd, file), /\\/g, '/');
      input.hash = 'sha256:' + hashDigest(hashUpdate(hash('sha256'), read(file)), 'hex');
      append(report.codeInputs, input);
    }
    return loaded;
  } });
  const command = JSON.parse(process.argv[2]);
  if (command[1] === '--test') {
    const { run } = require('node:test');
    const stream = run({ files: command.slice(2).map(p => path.resolve(p)), isolation: 'none', concurrency: 1 });
    stream.on('data', event => {
      if (event.type === 'test:pass') report.tests++;
      if (event.type === 'test:fail') {
        report.failed++;
        const error = event.data.details.error;
        // Parent-suite summary failures contain no new exception.
        if (error?.failureType !== 'subtestsFailed') observe(error?.cause || error);
      }
    });
    stream.on('error', error => { observe(error); process.exitCode = 1; });
    stream.on('end', () => { report.completed = true; if (report.failed) process.exitCode = 1; });
  } else {
    process.argv = [process.execPath, path.resolve(command[1]), ...command.slice(2)];
    Module.runMain(process.argv[1]);
    report.completed = true;
  }
}

if (require.main === module) main();
