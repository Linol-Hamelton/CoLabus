'use strict';
// Command discovery and read-only --help from the CLI files that are actually present.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../../..');
const ENTRY = /require\.main\s*===?\s*module|module\s*===?\s*require\.main/;
function description(source, file) {
  const lines = source.split(/\r?\n/);
  const summary = lines.find(line => /^\/\/\s+\S/.test(line) && !/^\/\/\s*@/.test(line));
  const header = lines.slice(0, 100).filter(line => /^\/\//.test(line)).map(line => line.replace(/^\/\/\s?/, ''));
  const declared = [...source.matchAll(/['"`]((?:usage:|Usage:)[^'"`\r\n]{1,2048})['"`]/g)]
    .map(match => match[1]).filter(line => !line.includes('${')).map(line => line.replace(/\\n/g, '\n').replace(/\\t/g, '\t'));
  const usage = [...new Set([...header.filter(line => /(?:\bnode\b|usage:)/i.test(line)), ...declared])];
  return { summary: summary ? summary.replace(/^\/\/\s*/, '').replace(/\|/g, '/') : path.basename(file), usage };
}
function commandCatalog(root = ROOT) {
  const commands = [];
  function walk(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (e.code === 'ENOENT') return; throw e; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile() && file.endsWith('.cjs')) {
        const source = fs.readFileSync(file, 'utf8');
        if (ENTRY.test(source)) commands.push({ path: path.relative(root, file).replace(/\\/g, '/'), ...description(source, file) });
      }
    }
  }
  for (const dir of ['.ai/bin', '.ai/core', '.claude/hooks', '.codex/hooks', 'tools', 'docs/ops', 'docs/product/launch-records/tools']) walk(path.join(root, dir));
  return commands.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
function usageHeading(file) {
  const relative = path.relative(ROOT, file).replace(/\\/g, '/');
  return `usage: node ${relative} [options]`;
}
function cliHelp(file, args, text = null) {
  if (args.length !== 1 || !['--help', '-h'].includes(args[0])) return false;
  // A command with a parser-owned usage may supply that exact text. Keep its
  // options and command table rather than guessing them from source comments.
  if (text !== null) { process.stdout.write(text); return true; }
  const d = description(fs.readFileSync(file, 'utf8'), file);
  process.stdout.write(`${d.summary}\n${usageHeading(file)}\n${d.usage.join('\n')}${d.usage.length ? '\n' : ''}`);
  return true;
}
module.exports = { commandCatalog, description, usageHeading, cliHelp };
