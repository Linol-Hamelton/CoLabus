#!/usr/bin/env node
'use strict';
const path = require('node:path');
const fs = require('node:fs');
const { validatePlan, validateReady, splitPlan, refusal } = require('./lib/plan-graph.cjs');
const { hashPlan, approval } = require('./lib/plan-approval.cjs');
const { gate } = require('./lib/plan-gate.cjs');
const io = require('./lib/plan-io.cjs');
function routeBackend() {
  const ledgerFile = path.resolve(__dirname, '../../tools/route/attempt-ledger.cjs');
  const forecastFile = path.resolve(__dirname, '../../tools/route/forecast.cjs');
  if (!fs.existsSync(ledgerFile) || !fs.existsSync(forecastFile)) throw Error('planner-source-required');
  return {ledger: require(ledgerFile), forecast: require(forecastFile)};
}
const HELP = `protocol-plan.cjs: deterministic mt/1 cards and plan/1 graphs
  facts --task FILE --output FILE [--root DIR]
  make --task FILE --output FILE [--assembly FILE] [--ledger FILE] [--root DIR]
  forecast --task FILE [--plan FILE --card ID] --output FILE [--ledger FILE] [--root DIR]
  ready --plan FILE [--root DIR] [--json]
  validate --plan FILE [--root DIR] [--json]
  split --plan FILE --output FILE [--root DIR]
  hash --plan FILE [--root DIR]
  gate --plan FILE --card ID [--phase before|after] [--before RECEIPT] --output FILE [--root DIR]
  approve --plan FILE [--max-tokens N] [--max-calls N] [--max-minutes N] [--yes sha256:HASH --owner NAME] --output FILE [--root DIR]
Only approval-required writes a preview to FILE; ownerCommand gives the exact yes command.
split expands oversized needs into conservative draft chains; specialize each part's acceptance before dispatch.
gate before requires an executable failing test; gate after requires its receipt.
Verification supports node protected-script [args] or node --test protected-script.
Paths are repository relative. Output parent directory must exist. No model is called.
facts uses the full pinned task/1 base. make records whole and split alternatives and uses sealed mt/1 controls.
Assembly declarations contain rights, generators, readers and trialMerge; the coordinator supplies observed readiness.
An assembly completion estimate names integrationSeconds, verificationSeconds per check, verificationSlots and source.
forecast must be repeated with fresh task facts and rebased inputs before each wave. O2 is established by executable gates.
Exit: 0 accepted, 1 graph rule, 2 invocation/input, 3 schema, 4 gate, 5 approval required. --help exits 0.
`;
function main(argv, say = s => console.log(s)) {
  if (argv.length === 1 && argv[0] === '--help') { say(HELP); return 0; }
  const command = argv[0];
  const allowed = {
    facts: ['task','root','output'], make: ['task','root','output','assembly','ledger'],
    forecast: ['task','root','output','plan','card','ledger'], ready:['plan','root','json'],
    validate: ['plan', 'root', 'json'], split: ['plan', 'root', 'output'], hash: ['plan', 'root'], gate: ['plan', 'root', 'card', 'phase', 'before', 'output'],
    approve: ['plan', 'root', 'max-tokens', 'max-calls', 'max-minutes', 'yes', 'owner', 'output'],
  };
  try {
    if (!Object.hasOwn(allowed, command)) throw Error('unknown-command-use-help');
    const options = {};
    for (let i = 1; i < argv.length; i++) {
      const k = argv[i].slice(2), v = argv[i + 1];
      if (!argv[i].startsWith('--') || !allowed[command].includes(k) || Object.hasOwn(options, k)) throw Error('invalid-or-duplicate-option');
      if (k === 'json') { options[k] = true; continue; }
      if (!v || v.startsWith('--')) throw Error('invalid-or-duplicate-option');
      options[k] = v; i++;
    }
    const root = path.resolve(options.root || process.cwd());
    if (['facts','make','forecast'].includes(command)) {
      if (!options.task || !options.output || command === 'forecast' && !!options.plan !== !!options.card) throw Error('missing-required-option');
      if ([options.task,options.plan,options.assembly,options.ledger].filter(Boolean).some(p => p.toLowerCase() === options.output.toLowerCase())) throw Error('output-must-not-overwrite-input');
      const task = io.readJson(root,options.task), facts = require('./lib/plan-facts.cjs').collectFacts(task,{root});
      if (command === 'facts') { io.writeJson(root,options.output,facts); say(JSON.stringify({ok:true,filesEst:facts.filesEst,unknowns:facts.unknowns})); return 0; }
      const {ledger: L, forecast: F} = routeBackend();
      if (options.ledger && require('./lib/plan-graph.cjs').pathProblem(options.ledger)) throw Error('unsafe-ledger-path');
      const ledger = options.ledger ? path.join(root,options.ledger) : null, events = ledger ? L.read(ledger) : [];
      if (command === 'make') {
        const result = require('./lib/plan-make.cjs').makePlan(task,facts,{root,events,assembly:options.assembly ? io.readJson(root,options.assembly) : {}});
        if (ledger) for (const forecast of result.forecasts) L.append(ledger,forecast);
        if (result.ok) io.writeJson(root,options.output,result.plan);
        say(JSON.stringify(result)); return result.ok ? 0 : 1;
      }
      const plan = options.plan ? io.readJson(root,options.plan) : null;
      const card = plan ? [...plan.nodes,plan.integrationNode].find(c => c.id === options.card) : task;
      if (!card) throw Error('unknown-card-reselect-from-plan');
      const result = F.forecast(card,facts,{events,
        subjectKind:!plan ? 'root' : card.role === 'integration' ? 'integration' : card.role === 'repair' ? 'repair' : 'child'});
      io.writeJson(root,options.output,result); if (ledger) L.append(ledger,result);
      say(JSON.stringify(result)); return 0;
    }
    if (!options.plan || (['gate', 'approve', 'split'].includes(command) && !options.output) || (command === 'gate' && !options.card)) throw Error('missing-required-option');
    if (options.output && [options.plan, options.before].filter(Boolean).some(n => n.toLowerCase() === options.output.toLowerCase())) throw Error('output-must-not-overwrite-input');
    const plan = io.readJson(root, options.plan), valid = command === 'split' ? splitPlan(plan, { root }) : command === 'ready' ? validateReady(plan, { root }) : validatePlan(plan, { root });
    if (!valid.ok) {
      if (options.json) say(JSON.stringify(valid)); else valid.errors.forEach(e => say(refusal(e)));
      return valid.errors.some(e => e.rule === 'schema') ? 3 : 1;
    }
    if (command === 'split') { io.writeJson(root, options.output, valid.plan); say(JSON.stringify(valid)); return 0; }
    if (command === 'validate' || command === 'ready') { say(JSON.stringify({ ok: true, levels: valid.levels })); return 0; }
    if (command === 'hash') { say(hashPlan(plan)); return 0; }
    let result;
    if (command === 'gate') result = gate(plan, options.card, { root, phase: options.phase || 'before', before: options.before ? io.readJson(root, options.before) : undefined });
    else {
      const number = name => { if (!Object.hasOwn(options, name)) return undefined; if (!/^[1-9][0-9]*$/.test(options[name]) || !Number.isSafeInteger(Number(options[name]))) throw Error('invalid-budget-option'); return Number(options[name]); };
      if (options.owner && !options.yes) throw Error('owner-requires-yes');
      const existing = fs.existsSync(path.resolve(root, options.output)) ? io.readJson(root, options.output) : undefined;
      result = approval(plan, { maxTokens: number('max-tokens'), maxCalls:number('max-calls'), maxMinutes: number('max-minutes'), yes: options.yes, owner: options.owner, existing, planFile: options.plan, output: options.output, root });
    }
    if (result.ok) io.writeJson(root, options.output, result.receipt);
    else {
      if (result.approval_required) io.writeJson(root, options.output, { ...result.preview, ownerCommand: result.ownerCommand });
      result.errors.forEach(e => say(refusal(e)));
      return result.approval_required ? 5 : command === 'gate' ? 4 : 1;
    }
    say(JSON.stringify(result)); return 0;
  } catch (e) {
    if (e.message === 'planner-source-required') {
      say(refusal({rule:'input',field:'command',reason:'planner-source-required; run make/forecast from a protocol source checkout'})); return 2;
    }
    if (e.message === 'base-file-missing-or-linked; coordinator must correct the task and collect facts again' ||
        e.message === 'base-file-missing-or-linked') {
      say(refusal({rule:'input',field:'baseTree',reason:'base-file-missing-or-linked. Commit regular task and check files on the plan base.'})); return 2;
    }
    if (e.message === 'ledger-busy') { say(refusal({rule:'input',field:'ledger',reason:'ledger-busy. Wait for the ledger writer to finish and retry.'})); return 2; }
    const known = ['unknown-command-use-help','invalid-or-duplicate-option','missing-required-option','output-must-not-overwrite-input',
      ...['pinned-tree-unavailable','invalid-task','base-mismatch','candidate-is-not-a-regular-file','dependency-outside-candidates',
        'dependency-interface-hash-mismatch','control-write-outside-declared-paths','control-not-pinned-on-base'].map(name=>name+'; coordinator must correct the task and collect facts again'),
      'unsafe-ledger-path','unknown-card-reselect-from-plan','invalid-budget-option','owner-requires-yes','unsafe-file-path',
      'missing-unsafe-or-oversized-file','unreadable-file','invalid-utf8-or-text','unsafe-output-path','output-must-not-overwrite-source',
      'output-must-preserve-approval','output-write-failed','base-must-be-full-commit','base-snapshot-cannot-run','aliased-base-entry',
      'unsupported-base-link-or-submodule','unsupported-base-object','unsafe-base-entry','base-snapshot-too-large','invalid-base-objects','snapshot-is-not-exact-base',
      'JSON_SYNTAX','JSON_DUPLICATE_KEY','ledger-path','ledger-unreadable','ledger-encoding','ledger-incomplete','ledger-full','ledger-write',
      'ledger-lock-changed',...['shape','conflict','attempt-id','usage','verdict','parent','parent-progress','settle'].map(name=>'event-'+name)];
    say(refusal({ rule: 'input', field: 'argv-or-file', reason: (known.includes(e.message) ? e.message : 'INPUT_OR_RUNTIME') + '; correct the input or output path and rerun with --help' })); return 2;
  }
}
module.exports = { main, HELP };
if (require.main === module && !require('./lib/command-help.cjs').cliHelp(__filename, process.argv.slice(2))) process.exitCode = main(process.argv.slice(2));
