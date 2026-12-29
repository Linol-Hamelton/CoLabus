'use strict';
// The context window of a Codex reader or author seat. The client opens every model with a smaller default window than the model has; the
// table codex-window-models.json names the measured maximum of each model, and the seat gets it with the point where the client compacts.
// A model that is not in the table gets no option, and one note says so. A seat on the user's own Codex configuration keeps the window set there.
const measured = require('./codex-window-models.json');

function args(model, config = measured, say = console.error) {
  const windows = config?.models || {};
  if (!Object.hasOwn(windows, model)) {
    say(`CODEX-WINDOW-DEFAULT model=${JSON.stringify(model)} reason=unmapped-model`);
    return [];
  }
  const maximum = windows[model], percent = config.autoCompactPercent;
  const compact = Math.floor(maximum * percent / 100);
  if (!Number.isSafeInteger(maximum) || maximum <= 0 || !Number.isInteger(percent) || percent <= 0 || percent >= 100 ||
      !Number.isSafeInteger(compact) || compact <= 0 || compact >= maximum) {
    throw new Error(`CODEX-WINDOW-INVALID model=${JSON.stringify(model)}`);
  }
  return ['-c', `model_context_window=${maximum}`, '-c', `model_auto_compact_token_limit=${compact}`];
}

module.exports = { args };
