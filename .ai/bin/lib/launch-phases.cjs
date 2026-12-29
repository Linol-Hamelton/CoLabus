'use strict';
// The read-only phase of a launch, shared by a dry run and a real launch of every launcher.
// A launcher states its checks as one ordered list of phases. A phase is ONE function that reads and never writes,
// and both kinds of launch run the same list through run(): there is no second copy of a check for the dry run.
// Independent refusals are all collected. A phase whose stated dependency did not pass is skipped with that reason,
// and a skipped phase is never a pass: the result is ok only when every phase passed.
// What a launch reserves, writes, waits for or starts is execution and is no phase. A phase may report such a state
// as a dynamic condition: true at the moment of the check, not promised for later. A real launch reads its changing
// snapshots again before it starts the client.
//
// A phase: { id, needs?: [ids of earlier phases], check(ctx) }. check returns nothing for a pass, or
//   { refuse: { code, exit, line, stream?, call? } }  a refusal: its code, the exit code of the launcher, the one
//                                                     line for the terminal (stream 'say' or 'error') and, when the
//                                                     real launch records it, the line of the call file;
//   { dynamic: [text], notes: [text] }                a pass with dynamic conditions or warning lines.
// A check that throws is a refusal PHASE_ERROR of that phase: a fault of a check never passes it.
const CODE = /^[A-Z][A-Z0-9_-]{1,63}$/;
const oneLine = text => String(text).replace(/[\r\n]+/g, ' ').slice(0, 400);

function run(phases, ctx) {
  const state = new Map(), rows = [];
  for (const phase of phases) {
    if (!phase || typeof phase.id !== 'string' || typeof phase.check !== 'function') throw new Error('a phase needs an id and a check');
    if (state.has(phase.id)) throw new Error(`phase ${phase.id} is listed twice`);
    const needs = phase.needs || [];
    for (const id of needs) if (!state.has(id)) throw new Error(`phase ${phase.id} needs ${id}, which is not an earlier phase`);
    const unmet = needs.find(id => state.get(id) !== 'pass');
    if (unmet !== undefined) {
      state.set(phase.id, 'skipped');
      rows.push({ id: phase.id, state: 'skipped', reason: `needs ${unmet}` });
      continue;
    }
    let out;
    try { out = phase.check(ctx) || {}; }
    catch (error) { out = { refuse: { code: 'PHASE_ERROR', exit: 2, line: `PHASE_ERROR phase=${phase.id} ${oneLine((error && error.message) || error)}; nothing was started` } }; }
    if (out.refuse) {
      const refusal = { stream: 'say', ...out.refuse };
      if (!CODE.test(String(refusal.code)) || !Number.isInteger(refusal.exit) || refusal.exit === 0 || typeof refusal.line !== 'string') {
        throw new Error(`phase ${phase.id} gave a malformed refusal`);
      }
      state.set(phase.id, 'refused');
      rows.push({ id: phase.id, state: 'refused', refusal });
      continue;
    }
    state.set(phase.id, 'pass');
    rows.push({ id: phase.id, state: 'pass', dynamic: out.dynamic || [], notes: out.notes || [] });
  }
  const refused = rows.filter(r => r.state === 'refused'), skipped = rows.filter(r => r.state === 'skipped');
  return {
    ok: rows.every(r => r.state === 'pass'),
    rows, refused, skipped,
    // the exit code of the launcher: the first refusal in phase order decides it
    exit: refused.length ? refused[0].refusal.exit : skipped.length ? 2 : 0,
    codes: refused.map(r => r.refusal.code),
    dynamic: rows.flatMap(r => r.dynamic || []), notes: rows.flatMap(r => r.notes || []),
  };
}

// A step is a phase stated in the words of its launcher. The body prints with the say and the error it is handed and
// returns the exit code of a refusal, or { exit, code?, call? }, or nothing for a pass ({ dynamic } adds its dynamic
// conditions). Nothing is printed while the list runs: the lines of a pass become its warning lines and the lines of
// a refusal become the line of that refusal, so a dry run and a real launch print the same text for the same check.
function step(id, code, needs, body) {
  return { id, needs, check(ctx) {
    const said = [];
    const out = body(line => { said.push({ stream: 'say', line: String(line) }); }, line => { said.push({ stream: 'error', line: String(line) }); }, ctx);
    const more = out && typeof out === 'object' ? out : {};
    const exit = Number.isInteger(out) ? out : Number.isInteger(more.exit) ? more.exit : 0;
    if (exit === 0) return { notes: said.map(s => s.line), dynamic: more.dynamic || [] };
    const named = more.code || code;
    return { refuse: { code: named, exit, stream: said.length ? said[said.length - 1].stream : 'say',
      line: said.length ? said.map(s => s.line).join('\n') : `${named} phase=${id}; nothing was started`, ...(more.call ? { call: more.call } : {}) } };
  } };
}

// The lines a real launch writes into its call file for the refusals of a result: the refusals that carry one, in phase order.
const callLines = result => result.refused.filter(r => typeof r.refusal.call === 'string').map(r => r.refusal.call);

// The terminal lines of a result. Both kinds of launch print the same warning lines and the same line of every
// refusal, in the order of the phases, so the first line of a refusal is the one of the first refused phase. A dry run adds what it did not check and why (a skipped phase is named, never left out), the dynamic
// conditions, each marked as true now only, the steps only the launch performs (later: they reserve, write or start,
// so a dry run names them as not checked), and one closing line that names the refused and the skipped phases.
// A recheck of an admitted launch passes notes: false; the notes of its passed phases were printed by the first report.
function report(result, { say, error, dryRun = false, label = 'launch', later = [], notes = true }) {
  for (const row of result.rows) {
    if (row.state === 'pass' && notes) for (const note of row.notes) say(note);
    if (row.state === 'refused') (row.refusal.stream === 'error' ? (error || say) : say)(row.refusal.line);
  }
  if (!dryRun) return;
  for (const row of result.skipped) say(`DRY-RUN SKIPPED ${label} phase=${row.id} reason=${row.reason}; not checked, so not passed`);
  for (const text of result.dynamic) say(`DRY-RUN DYNAMIC ${label} ${text}; true now, checked again by the launch`);
  for (const text of later) say(`DRY-RUN NOT-CHECKED ${label} step=${text}; done only by the launch, so not passed here`);
  if (!result.ok) say(`DRY-RUN REFUSED ${label} refused=${result.refused.map(r => `${r.id}:${r.refusal.code}`).join(',') || '-'} skipped=${result.skipped.map(r => r.id).join(',') || '-'}`);
}

// The time of the steps of one launch, printed once, when its client starts: a launcher marks the end of each step, a step marked twice adds up,
// and the time between two marks belongs to the later one. Every number of the line carries its unit, so none of them stands alone as an
// exit or status code for a reader of the launch output.
function stepTimer({ say, now = () => performance.now() }) {
  const started = now(), steps = new Map();
  let last = started, printed = false;
  return {
    mark(step) { const t = now(); steps.set(step, (steps.get(step) || 0) + t - last); last = t; },
    print(label, name) {
      if (printed) return;
      printed = true;
      const ms = t => `${Math.round(t)}ms`;
      say(`LAUNCH-TIME ${label} name=${name} total=${ms(last - started)} ${[...steps].map(([step, t]) => `${step}=${ms(t)}`).join(' ')}`);
    },
  };
}

module.exports = { run, report, step, callLines, stepTimer };
