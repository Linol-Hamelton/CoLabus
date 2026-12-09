'use strict';
// The legacy fsutil fallback refuses an existing path at 260 UTF-16 units.
// New files are queried before creation, after mkdir: only their parents exist.
// Update backups add the stamp/GUID directory of protocol-setup.backupFile.
// The file operations resolve a junction, a letter case or an 8.3 alias of the typed root: the length they meet is
// the one of the real root (the deepest existing ancestor through its real path, the missing tail appended). The
// longer of the typed and the real spelling is measured; a real path that cannot be read is refused by name.
const path = require('node:path');
const fs = require('node:fs');
const LAST_LEGACY_PATH = 259;
const BACKUP_PREFIX = path.posix.join('.ai', 'backups', '20000101T000000000Z-' + '0'.repeat(32)) + '/';

function limits(manifest) {
  const files = [...new Set([...(manifest.managed || []), ...(manifest.integration || []),
    ...(manifest.state || []).map(p => `.ai/${p}`), 'protocol-manifest.json',
    '.claude/settings.json', '.codex/hooks.json', '.gitattributes', '.gitignore'])];
  const longest = list => list.reduce((a, b) => b.length > a.length ? b : a, '');
  const file = longest(files);
  const parent = longest(files.map(p => path.posix.dirname(p)).filter(p => p !== '.'));
  const backup = BACKUP_PREFIX + parent;
  return {
    install: { limit: LAST_LEGACY_PATH - 1 - parent.length, suffix: parent },
    check: { limit: LAST_LEGACY_PATH - 1 - file.length, suffix: file },
    update: { limit: LAST_LEGACY_PATH - 1 - backup.length, suffix: backup },
  };
}

function refuse(typed, reason) {
  return Error(`PATH_LENGTH refused: the real path of the root ${typed} cannot be read (${reason}); ` +
    'its length is unknown, so no project file is written. Use a root whose real path can be read.');
}

// realPathSync is a test seam; by default the real-path module answers (native first, the walk on a RAM disk).
function realRoot(root, { realPathSync = p => require('./real-path.cjs').realPathSync(p) } = {}) {
  const typed = path.resolve(root);
  const parsed = path.parse(typed);
  const segs = typed.slice(parsed.root.length).split(path.sep).filter(s => s !== '');
  for (let k = segs.length; k >= 0; k--) {
    const prefix = parsed.root + segs.slice(0, k).join(path.sep);
    let real;
    try { real = realPathSync(prefix); } catch (e) {
      if (e && e.code === 'ENOENT' && k > 0) continue;
      throw refuse(typed, `${(e && e.code) || 'unknown'} at ${prefix}`);
    }
    if (typeof real !== 'string' || !path.isAbsolute(real)) throw refuse(typed, `no absolute answer at ${prefix}`);
    let dir;
    try { dir = fs.statSync(real).isDirectory(); } catch (e) { throw refuse(typed, `${(e && e.code) || 'unknown'} at ${real}`); }
    if (!dir) throw refuse(typed, `${real} is not a directory`);
    return { typed, real: path.join(real, ...segs.slice(k)) };
  }
  throw refuse(typed, 'no existing ancestor');
}

function inspect(root, manifest, operation, { platform = process.platform, realPathSync } = {}) {
  const bounds = limits(manifest);
  if (!Object.hasOwn(bounds, operation)) throw Error('PATH_LENGTH_OPERATION');
  const { typed, real } = realRoot(root, realPathSync ? { realPathSync } : {});
  const length = Math.max(typed.length, real.length);
  const bound = bounds[operation];
  return { length, limit: bound.limit, operation, suffix: bound.suffix, typed, real,
    exceeded: platform === 'win32' && length > bound.limit };
}

function message(result, warning = false) {
  const real = result.real && result.real.length > result.typed.length ? ` Real root: ${result.real}.` : '';
  return `PATH_LENGTH ${warning ? 'warning' : 'refused'}: root length ${result.length}, limit ${result.limit}; ` +
    `${result.operation} would fail with the Windows legacy path query. Move the project closer to the drive root.${real}`;
}

// One early, read-only target check. The helper is an existing optional runtime;
// its cache may be prepared, but no project file is changed by this check.
function preflight(root, manifest, operation, options = {}) {
  let result = inspect(root, manifest, operation, options);
  if (operation === 'install') {
    // Installing over existing files also queries those file names, not only parents.
    const existing = [...(manifest.managed || []), ...(manifest.integration || [])]
      .filter(p => fs.existsSync(path.join(root, p)));
    const longest = existing.reduce((a, b) => b.length > a.length ? b : a, '');
    const limit = LAST_LEGACY_PATH - 1 - longest.length;
    if (limit < result.limit) result = { ...result, limit, suffix: longest,
      exceeded: (options.platform || process.platform) === 'win32' && result.length > limit };
  }
  if (!result.exceeded) {
    if (operation === 'install') {
      const later = inspect(root, manifest, 'update', options);
      if (later.exceeded) (options.log || console.log)(message(later, true) + ' This installation can fit, but a later update may need a longer backup path.');
    }
    return result;
  }
  const helper = options.helper || (() => require('./reparse-query.cjs').create().ask(root).decided === true);
  if (!helper()) throw Error(message(result));
  (options.log || console.log)(message(result, true) + ' The extended-path helper is available for this run.');
  return result;
}

module.exports = { LAST_LEGACY_PATH, BACKUP_PREFIX, limits, realRoot, inspect, message, preflight };
