'use strict';
// conflict-markers.cjs - the one judge of the marker lines a merge leaves in a text. Its callers: the machine sheet, the fast
// preflight, the merge resolvers, the merge adapter, the squash and its forecast, the launch gate and the validator.
// A conflict is an opening, a separator and a closing line in this order. An opening or a closing line without the other two is
// a conflict too, unless one of the base texts holds the same line. A separator line alone is never one: Markdown underlines a
// heading with it. The marker texts are built by repetition, so no line of this file starts with a marker.
const SIZE = 7;
const OPENING = '<'.repeat(SIZE), CLOSING = '>'.repeat(SIZE);
const lineOf = marker => new RegExp(`^${marker}(?:[ \\t]|$)`);
const opens = lineOf(OPENING), closes = lineOf(CLOSING), separates = new RegExp(`^${'='.repeat(SIZE)}[ \\t]*$`);
const linesOf = text => text.split('\n').map(line => line.replace(/\r$/, ''));

// The extended regular expression by which git grep finds an opening or a closing line.
const SEARCH = `^(${OPENING}|${CLOSING})([[:space:]]|$)`;

// bases() gives the texts to compare a lone marker line with; it is asked only when such a line is there.
function conflictMarkers(text, bases = () => []) {
  const lone = new Set();
  let state = 0;
  for (const line of linesOf(text)) {
    const opening = opens.test(line), closing = closes.test(line);
    if (opening || closing) lone.add(line);
    if (state === 0 && opening) state = 1;
    else if (state === 1 && separates.test(line)) state = 2;
    else if (state === 2 && closing) return true;
  }
  if (!lone.size) return false;
  const held = new Set(bases().flatMap(linesOf));
  return [...lone].some(line => !held.has(line));
}

// The numbers of the opening and closing lines that a text holds more often than its base: none for a conflict the base quotes whole.
function newMarkerLines(text, base) {
  const marker = line => opens.test(line) || closes.test(line), held = linesOf(base).filter(marker);
  return linesOf(text).flatMap((line, i) => {
    if (!marker(line)) return [];
    const at = held.indexOf(line);
    if (at < 0) return [i + 1];
    held.splice(at, 1);
    return [];
  });
}

// Whether the bytes of a file can hold a marker line at all: a cheap question before the text is decoded.
const mayHoldMarkers = bytes => bytes.includes(OPENING) || bytes.includes(CLOSING);

// The files among names (a Set) that hold a conflict in a Git tree, binary files left out; base is the tree with the texts to
// compare with. git(args) answers { status, stdout } as text. One search names the files with a marker line, only they are read.
function conflictFiles({ git, tree, base, names }) {
  const found = git(['grep', '-lzIE', '--full-name', SEARCH, tree, '--', ':/']);
  if (found.error || ![0, 1].includes(found.status)) throw Error(`the search for conflict marker lines in ${tree} failed`);
  return found.stdout.split('\0').filter(Boolean).map(name => name.slice(tree.length + 1)).filter(name => {
    if (!names.has(name)) return false;
    const text = git(['cat-file', 'blob', `${tree}:${name}`]);
    if (text.error || text.status !== 0) throw Error(`${name} of ${tree} cannot be read`);
    return conflictMarkers(text.stdout, () => {
      const before = git(['cat-file', 'blob', `${base}:${name}`]);
      return !before.error && before.status === 0 ? [before.stdout] : [];
    });
  });
}

module.exports = { SEARCH, conflictMarkers, newMarkerLines, mayHoldMarkers, conflictFiles };
