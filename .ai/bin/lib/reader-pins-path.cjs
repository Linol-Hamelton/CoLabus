'use strict';
// The one home of the reader pins path. It requires nothing, so a shipped module that only matches the path
// (the task classifier) never pulls the generated-output inventory and its source-only registry into a copy.
const PINS_PATH = 'tools/archive/corpus-readers.json';

module.exports = { PINS_PATH };
