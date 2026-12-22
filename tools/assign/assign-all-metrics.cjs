'use strict';
// ASSIGN-ALL consumes measurements; it never calculates them from launch counts.
// The producer command belongs to CASCADE-METRICS. An absent/unknown producer
// closes the stage, including when a mode file names an approved owner act.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const S = require('./assign-all-schema.cjs');
const COMMAND = path.resolve(__dirname, '../route/cascade-metrics.cjs');
const unknown = reason => ({ status: 'UNKNOWN', reason });
function read(root, mode, deps = {}) {
  const command = deps.command || COMMAND;
  if (!(deps.fs || fs).existsSync(command)) return unknown('cascade-metrics-command-absent');
  try {
    const r = (deps.run || spawnSync)(process.execPath, [command, 'assignment-gate', '--root', root,
      '--stage', String(mode.stage), '--json'], { encoding: 'utf8', windowsHide: true, timeout: 10000, maxBuffer: S.MAX_BYTES });
    if (r.error || r.status !== 0) return unknown('cascade-metrics-command-refused');
    return S.parse(r.stdout);
  } catch { return unknown('cascade-metrics-output-invalid'); }
}
const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER;
const count = n => Number.isSafeInteger(n) && n >= 0;
function measurement(m) {
  return m && count(m.tasks) && m.tasks > 0 && count(m.accepted) && m.accepted <= m.tasks
    && count(m.falseAccepted) && m.falseAccepted <= m.accepted && count(m.strongCalls)
    && finite(m.cost) && finite(m.medianSeconds) && finite(m.p90Seconds) && m.medianSeconds > 0 && m.p90Seconds >= m.medianSeconds;
}
function check(report, mode, policy) {
  const no = reason => ({ ok: false, reason });
  if (!report || report.status === 'UNKNOWN') return no(/^cascade-metrics-[a-z-]{1,80}$/.test(report?.reason || '') ? report.reason : 'cascade-metrics-unknown');
  if (report.schema !== 'cascade-assignment-gate/1' || report.status !== 'MEASURED'
    || report.baseline !== 'working-gpt-sol' || report.realTasks !== true
    || report.packageHead !== mode.packageHead || report.gateReportSha256 !== mode.gateReportSha256
    || report.stage !== mode.stage || !Number.isFinite(Date.parse(report.observedAt))
    || Date.parse(report.observedAt) > Date.parse(mode.declaredAt)) return no('cascade-metrics-unbound');
  if (!Array.isArray(report.contours) || report.contours.length !== 2
    || !['source', 'installed'].every(role => report.contours.filter(c => c?.role === role).length === 1)) return no('cascade-metrics-contours-unknown');
  const bars = policy.rollout.bars;
  for (const c of report.contours) {
    const a = c.cascade, b = c.baseline;
    if (!measurement(a) || !measurement(b)) return no(`cascade-metrics-${c.role}-unknown`);
    // Shares and per-task quantities compare equal workloads without rounding;
    // zero baselines remain zero, never a division by zero or an invented rate.
    const checks = {
      accepted: a.accepted * b.tasks >= b.accepted * a.tasks * bars.acceptedMinRatio,
      'false-acceptance': a.falseAccepted * b.tasks <= b.falseAccepted * a.tasks * bars.falseAcceptanceMaxRatio,
      'strong-calls': a.strongCalls * b.tasks <= b.strongCalls * a.tasks * bars.strongCallsMaxRatio,
      cost: a.cost * b.tasks <= b.cost * a.tasks * bars.costMaxRatio,
      median: a.medianSeconds <= b.medianSeconds * bars.medianTimeMaxRatio,
      p90: a.p90Seconds <= b.p90Seconds * bars.p90TimeMaxRatio,
    };
    for (const [bar, ok] of Object.entries(checks)) if (!ok) return no(`cascade-metrics-${c.role}-${bar}`);
  }
  return { ok: true, reason: 'cascade-metrics-passed' };
}
module.exports = { COMMAND, read, check };
