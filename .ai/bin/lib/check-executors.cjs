'use strict';
// Profiles describe capabilities, never grant host process access from a card.
const path = require('node:path');
const profiles = require('./check-executors.json').profiles;
for (const profile of profiles) { Object.freeze(profile.extensions); Object.freeze(profile); }
Object.freeze(profiles);
const safe = require('./path-safe.cjs');
const textSafe = require('./text-safe.cjs');
const crypto = require('node:crypto');
const profileIds = profiles.map(p => p.id);
const runners = [...new Set(profiles.map(p => p.runner))];
function profileOf(check) {
  const id = check.executor || (check.runner === 'node' ? 'node-restricted' : `project-${check.runner}`);
  const profile = profiles.find(p => p.id === id && p.runner === check.runner);
  if (!profile) throw Object.assign(Error('COMMAND_UNSUPPORTED'), { code: 'COMMAND_UNSUPPORTED' });
  return profile;
}
function commandErrors(check, protectedFiles, argv = check.argv) {
  const errors = [], bad = reason => errors.push(reason);
  let profile;
  try { profile = profileOf(check); } catch { return ['unknown executor or runner; choose a registered check executor profile']; }
  if (!Array.isArray(argv) || argv.length < 2 || argv.length > 128 || argv.some(x => typeof x !== 'string' || !x || /[\x00-\x1f\x7f]/.test(x)) || argv[0] !== profile.runner) return ['command runner mismatch; bind argv to the selected profile'];
  const isFile = p => typeof p === 'string' && !p.includes('\\') && p.split('/').every(s => s && s !== '.' && s !== '..' && s.toLowerCase() !== '.git' && !safe.segmentProblem(s));
  const script = argv[1] === '--test' && profile.runner === 'node' && argv.length === 3 ? argv[2] : argv[1];
  if (profile.runner === 'npm') {
    if (argv.length !== 3 || argv[1] !== 'run' || !/^[a-zA-Z0-9][a-zA-Z0-9:_-]*$/.test(argv[2]) || !protectedFiles.includes('package.json')) bad('npm requires npm run <script> and pinned package.json; declare the project test script');
  } else if (!isFile(script) || !profile.extensions.includes(path.posix.extname(script)) || !protectedFiles.includes(script)) bad('command must run one explicit protected script; pin its bytes before dispatch');
  return errors;
}
function externalRun({ dir, check, argv, timeoutMs, executor }) {
  const profile = profileOf(check);
  let declaration = null;
  if (profile.runner !== 'node') {
    try { declaration = projectDeclaration(dir,check,argv); }
    catch { return { status:null,infra:'PROJECT_PROFILE_UNDECLARED',report:null,logHash:null }; }
  }
  if (typeof executor !== 'function') return { status: null, infra: 'ISOLATION_UNAVAILABLE', report: null, logHash: null };
  // Only the coordinator can supply this adapter. It owns the OS boundary,
  // framework observer, runtime/dependencies and descendant cleanup. A card cannot.
  let r;
  try { r = executor({ dir, check: structuredClone(check), argv: [...argv], timeoutMs, profile: structuredClone(profile), declaration }); }
  catch { return { status: null, infra: 'EXECUTOR_UNAVAILABLE', report: null, logHash: null }; }
  const b = r?.boundary;
  if (!b || b.isolated !== true || b.network !== false || b.credentials !== false || b.descendantsClean !== true) return { status: null, infra: 'ISOLATION_UNVERIFIED', report: null, logHash: null };
  return { status: r.status, infra: observationProblem(r), report: r.report, logHash: null };
}
function projectDeclaration(dir, check, argv) {
  const file='protocol-manifest.json';
  if (!Object.hasOwn(check.protectedHashes,file)) throw Error('project-profile-not-pinned');
  const read=safe.readFileGuarded(dir,file);
  if (!read.ok || read.bytes.length>1024*1024) throw Error('project-profile-unreadable');
  const digest = bytes => 'sha256:'+crypto.createHash('sha256').update(bytes).digest('hex');
  if(digest(read.bytes)!==check.protectedHashes[file]) throw Error('project-profile-changed');
  const decoded=textSafe.decode(read.bytes,{bom:'refuse',crlf:'refuse',invisible:'refuse'});
  if(!decoded.ok) throw Error('project-profile-invalid-text');
  const config=textSafe.parseJsonUnique(decoded.text).checkExecutors;
  if(config?.schema!=='project-check-executors/1' || !Array.isArray(config.commands)) throw Error('project-profile-undeclared');
  const row=config.commands.find(r=>r.profile===profileOf(check).id && JSON.stringify(r.argv)===JSON.stringify(argv));
  if(!row || typeof row.runtime!=='string' || !row.runtime || !Array.isArray(row.dependencies) || row.dependencies.some(p=>typeof p!=='string'||!Object.hasOwn(check.protectedHashes,p))) throw Error('project-dependencies-unpinned');
  for(const name of row.dependencies) {const dep=safe.readFileGuarded(dir,name);if(!dep.ok||digest(dep.bytes)!==check.protectedHashes[name])throw Error('project-dependency-changed');}
  return structuredClone(row);
}
const PILOT_STOP = Object.freeze({ consecutive:10, minAccepted:8, maxFalseAccepts:0, maxStrongShare:0.4 });
const pilotId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(value);
function decimalParts(source) {
  const [mantissa, exponent = '0'] = source.toLowerCase().split('e');
  const [integer, fraction = ''] = mantissa.replace(/^-/, '').split('.');
  const digits = (integer + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end-1]==='0') end--;
  const power = Number(exponent) - fraction.length + (digits.length - end);
  return `${mantissa.startsWith('-') ? '-' : ''}${digits.slice(0,end)}e${power}`;
}
function parsePilotJson(text) {
  textSafe.parseJsonUnique(text);
  // Compare only numbers whose decimal value survives the JS conversion.
  return JSON.parse(text, (key, parsed, context) => {
    if (!key.isWellFormed() || typeof parsed === 'string' && !parsed.isWellFormed()) throw Error('JSON_UNICODE');
    if (typeof parsed === 'number' && (!Number.isFinite(parsed) ||
        Number.isInteger(parsed) && !Number.isSafeInteger(parsed) ||
        !context?.source || decimalParts(context.source) !== decimalParts(String(parsed)))) throw Error('JSON_NUMBER');
    return typeof parsed === 'number' && parsed === 0 ? 0 : parsed;
  });
}
// Line ends and a byte order mark bind only a manifest that declares a pilot; any doubt keeps the refusal of the strict read.
function withoutPilot(root) {
  try {
    const {text} = textSafe.decode(safe.readFileGuarded(root,'protocol-manifest.json').bytes,{bom:'strip',crlf:'normalise',invisible:'refuse'});
    return !Object.hasOwn(parsePilotJson(text).checkExecutors ?? {},'pilotOracle');
  } catch { return false; }
}
function pilotManifest(root) {
  const fs = require('node:fs');
  const R = require('./decompose-plan-runtime.cjs');
  if (!fs.existsSync(path.join(root,'protocol-manifest.json'))) return null;
  if (/^[\\/]{2}/.test(root)) throw Error('pilot-root-not-local');
  let project;
  try { project = R.read(root,'protocol-manifest.json'); }
  catch (error) {
    if (error.code==='INPUT_ENCODING' && withoutPilot(root)) return null;
    throw error;
  }
  const declaration = project.checkExecutors;
  if (!declaration || !Object.hasOwn(declaration,'pilotOracle')) return null;
  const config = declaration.pilotOracle;
  const C = require('./plan-contract.cjs');
  if (project.role !== 'installed' || !config || !/^[a-f0-9]{64}$/.test(config.sha256 || '')) throw Error('pilot-manifest-unpinned');
  const manifest = R.read(root,config.file);
  if (C.digest(manifest) !== 'sha256:'+config.sha256 || manifest.schema !== 'pilot-manifest/1' ||
      !['webdev','coraldraw'].includes(manifest.project) || C.digest(manifest.stop) !== C.digest(PILOT_STOP) ||
      !Array.isArray(manifest.tasks) || manifest.tasks.length < PILOT_STOP.consecutive || manifest.tasks.length > 40 ||
      new Set(manifest.tasks.map(task => task?.id)).size !== manifest.tasks.length ||
      !manifest.tasks.every(task => pilotId(task?.id) && Array.isArray(task.writeScope) && task.writeScope.length &&
        new Set(task.writeScope).size === task.writeScope.length && task.writeScope.every(p => R.relative(p)) &&
        Array.isArray(task.checks) && task.checks.length && new Set(task.checks).size === task.checks.length && task.checks.every(pilotId))) throw Error('pilot-manifest-invalid');
  if (declaration?.schema !== 'project-check-executors/1' || !Array.isArray(declaration.commands)) throw Error('pilot-checks-unregistered');
  if (manifest.tasks.some(task => task.writeScope.some(p => aliased(root,p)))) throw Error('pilot-manifest-invalid');
  const commands = new Map();
  for (const row of declaration.commands.filter(row => row?.pilot === true)) {
    if (!pilotId(row.id) || commands.has(row.id) || row.profile !== 'node-process' || row.runtime !== process.version ||
        !Array.isArray(row.dependencies) || new Set(row.dependencies).size !== row.dependencies.length ||
        commandErrors({runner:'node',executor:'node-process',argv:row.argv},row.dependencies).length ||
        !row.dependencies.every(p => R.relative(p) && !aliased(root,p))) throw Error('pilot-check-invalid');
    commands.set(row.id,row);
  }
  const pilot = { manifest, file:config.file, commands };
  return { ...pilot, hash:pilotHash(pilot) };
}
// A path that reaches a file by another name (an 8.3 alias) would pass the comparison of a dependency with a write path.
function aliased(root, name) {
  const real = safe.realInside(root,name);
  return real.ok ? real.rel.toLowerCase()!==name.toLowerCase() : real.reason==='short-name';
}
function taskCommands(pilot, parentId) {
  const task = pilot?.manifest.tasks.find(item => item.id === parentId);
  if (!task) throw Error('pilot-task-unregistered');
  return task.checks.map(id => {
    const command = pilot.commands.get(id);
    if (!command) throw Error('pilot-checks-unregistered');
    if (command.dependencies.some(p => task.writeScope.some(w => w.toLowerCase() === p.toLowerCase()))) throw Error('pilot-check-scope');
    return command;
  });
}
// Unmarked admissions bind the entire registry in insertion order. Never retry
// a failed comparison with another hash format, even for a single shared check.
function pilotHash(pilot, parentId, binding) {
  const C = require('./plan-contract.cjs');
  const {manifest,commands} = pilot;
  if (binding === undefined) {
    if (parentId !== undefined) return pilot.hash;
    return C.digest({manifest,commands:[...commands.values()]});
  }
  if (binding !== 'task/1') throw Error('pilot-admission-invalid');
  return C.digest({binding,manifest,commands:taskCommands(pilot,parentId)});
}
function projectForTask(project, ids) {
  const declarations = project.checkExecutors;
  return {...project,checkExecutors:{...declarations,
    commands:declarations.commands.filter(row=>row?.pilot!==true || ids.includes(row.id))}};
}
function pilotChecks(root, parentId, pilot = pilotManifest(root), baseline, binding) {
  const commands = taskCommands(pilot,parentId);
  const R = require('./decompose-plan-runtime.cjs');
  if (baseline !== undefined) {
    const C = require('./plan-contract.cjs');
    if (typeof baseline !== 'string' || !/^[a-f0-9]{40}$/.test(baseline)) throw Error('pilot-baseline-invalid');
    const dependencies = commands.flatMap(row=>row.dependencies);
    const files = [...new Set(['protocol-manifest.json',pilot.file,...dependencies])];
    for (const [file,expected] of Object.entries(R.protectedHashes(root,files))) {
      const bytes = R.git(root,['cat-file','blob',`${baseline}:${file}`],undefined,true);
      if (C.digest(bytes) === 'sha256:'+expected) continue;
      if (binding==='task/1' && file==='protocol-manifest.json' && !dependencies.includes(file)) {
        const ids=commands.map(row=>row.id);
        const original=projectForTask(parsePilotJson(bytes.toString('utf8')),ids);
        if (C.digest(original)===C.digest(projectForTask(R.read(root,file),ids))) continue;
      }
      throw Error('pilot-contract-changed');
    }
  }
  return commands.map(command => {
    R.protectedHashes(root,command.dependencies);
    return {name:'pilot-'+command.id, argv:command.argv, pilot:true, quick:false, isCustom:true};
  });
}
// The stored admission of the task names the form its registration is compared in; without one there is nothing to compare by.
function pilotBinding(root, parentId, base, ledger) {
  const file = require('./decompose-plan-runtime.cjs').ledgerFile(root,{ledger});
  const admission = require('../../../tools/route/outcome-bank.cjs').boundPilotAdmission(
    require('../../../tools/route/attempt-ledger.cjs').read(file),{parentId,base});
  if (!admission) throw Error('pilot-admission-required');
  return admission.binding;
}
function pilotWriteScopes(plan) {
  const { writablePaths } = require('./plan-contract.cjs');
  return Object.fromEntries(plan.nodes.map(card => [card.id, writablePaths(card).sort()]));
}
function pilotSeedChange(root, pilot, task, base, seed) {
  const R = require('./decompose-plan-runtime.cjs');
  if (!/^[a-f0-9]{40,64}$/.test(seed || '') ||
      R.git(root,['rev-list','--parents','-n','1',seed]) !== `${seed} ${base}`) throw Error('pilot-seed-baseline');
  const changed = R.git(root,['diff','--no-renames','--name-only','-z',base,seed,'--']).split('\0').filter(Boolean);
  const guarded = ['protocol-manifest.json',pilot.file,...task.checks.flatMap(id=>pilot.commands.get(id).dependencies)];
  if (changed.length !== 1 || !task.writeScope.includes(changed[0]) ||
      guarded.some(p => p.toLowerCase() === changed[0].toLowerCase())) throw Error('pilot-seed-scope');
  const blobs = [base,seed].map(revision => /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(
    R.git(root,['ls-tree',revision,'--',changed[0]]))?.[1]);
  if (!blobs.every(Boolean) || blobs[0] === blobs[1]) throw Error('pilot-seed-regular-file-required');
  return { changed:changed[0], guarded };
}
// Exit 1 of a check on the seed either names an assertion or is only the exit code of a host command. An uncaught error
// ends Node with 1 as well: it proves nothing about the contract, so it is no proof at all.
function failureProof(argv, output) {
  if (/ERR_ASSERTION|^pilot-check: (?:assertion failed|JSON_[A-Z_]+)\r?$/m.test(output)) return 'assertion';
  return argv[1]==='--test' || /^Node\.js v\d/m.test(output) ? null : 'exit-code';
}
const seedProof = rows => rows.some(row=>row.proof==='assertion') ? 'assertion' : 'exit-code';
function qualifyPilot(root, plan, options, file) {
  const R = require('./decompose-plan-runtime.cjs');
  const C = require('./plan-contract.cjs');
  const { modelFamily } = require('./lineage-family.cjs');
  const start = modelFamily(options.author), checkAuthor = modelFamily(options.checkAuthor);
  const pilot = pilotManifest(root);
  const task = pilot?.manifest.tasks.find(item => item.id === plan.id);
  if (!task || !pilot) throw Error('pilot-task-unregistered');
  const binding='task/1', manifestHash=pilotHash(pilot,plan.id,binding);
  const writeScopes = pilotWriteScopes(plan);
  const scope = [...new Set(Object.values(writeScopes).flat())].sort();
  if (C.digest(scope) !== C.digest([...task.writeScope].sort())) throw Error('pilot-write-scope');
  if (start === 'UNKNOWN' || checkAuthor === 'UNKNOWN' || start === checkAuthor) throw Error('pilot-check-author-lineage');
  const { seed } = options;
  if (R.head(root) !== plan.baseTree || R.changed(root,plan.baseTree).length) throw Error('pilot-seed-baseline');
  const { changed, guarded } = pilotSeedChange(root,pilot,task,plan.baseTree,seed);
  const bank = require('../../../tools/route/outcome-bank.cjs');
  const planHash=contractHash(plan);
  const events=require('../../../tools/route/attempt-ledger.cjs').read(file);
  if (events.some(e=>e.schema==='pilot-admission/1' && e.parentId===plan.id)) {
    const prior=bank.boundPilotAdmission(events,{root,parentId:plan.id,pilot,plan,seed});
    if (!prior ||
      prior.author!==options.author || prior.checkAuthor!==options.checkAuthor) throw Error('pilot-admission-conflict');
    return {appended:false,parentId:plan.id,admissionHash:C.digest(prior),proof:seedProof(prior.mutated)};
  }
  const run = require('../protocol-handoff/snapshot.cjs').runCheck;
  const positive = R.worker(root,plan.baseTree), negative = R.worker(root,seed);
  const svc = R.services(positive,{ledger:file});
  const ctx = {root:positive,plan,base:plan.baseTree};
  const cards = [...plan.nodes,plan.integrationNode];
  const probes = cards.map(card=>svc.before(C.sealCard({...card,base:ctx.base}),ctx));
  // The extended gate stops at its first missing red assertion. Only call the
  // goal complete if the same gate observes a pass for each individual fix.
  if (probes.every(p=>!p.ok)) {
    const holds=cards.every((card,i)=>{
      const error=probes[i].errors?.[0];
      if (error?.rule!=='fail_before') return false;
      if (error.reason==='before: pass') return true;
      if (error.reason!=='BASE_ASSERTION_REQUIRED') return false;
      const goals=[...card.acceptance,...card.holdout].filter(check=>check.mode!=='invariant');
      return goals.length && goals.every(check=>{
        const single=C.sealCard({...card,base:ctx.base,acceptance:[check],holdout:[]});
        return svc.before(single,ctx).errors?.[0]?.reason==='before: pass';
      });
    });
    if (holds) throw Error('pilot-goal-already-holds');
  }
  if (probes.some(p=>!p.ok)) throw Error('pilot-base-acceptance-invalid');
  const checkTree = (dir, revision, observe = false) => {
    const before = R.protectedHashes(dir,guarded);
    const results = pilotChecks(dir,plan.id,pilot).map(row => {
      const {name,code,output} = run(dir,{...row,observe});
      if (!observe || code!==1) return {name,code};
      const proof = failureProof(row.argv,output);
      return proof ? {name,code,proof} : {name,code:2};
    });
    R.assertProtected(dir,before);
    if (R.head(dir)!==revision || R.changed(dir,revision).length) throw Error('pilot-probe-tree-changed');
    return results;
  };
  const clean = checkTree(positive,plan.baseTree), mutated = checkTree(negative,seed,true);
  if (R.head(root)!==plan.baseTree || R.changed(root,plan.baseTree).length || pilotHash(pilotManifest(root),plan.id,binding)!==manifestHash) throw Error('pilot-baseline-changed');
  if (clean.some(row=>row.code!==0) || mutated.some(row=>![0,1].includes(row.code)) || !mutated.some(row=>row.code===1)) throw Error('pilot-seed-did-not-prove-contract');
  const admission={schema:'pilot-admission/1',parentId:plan.id,binding,manifestHash,planHash,
    base:plan.baseTree,seed,changed,writeScopes,author:options.author,checkAuthor:options.checkAuthor,
    children:plan.nodes.map(card=>card.id).sort(),clean,mutated,at:Date.now()};
  return {...bank.admitPilot(file,admission),parentId:plan.id,admissionHash:C.digest(admission),proof:seedProof(mutated)};
}
const contractHash = plan => require('./plan-approval.cjs').hashPlan(plan);
function observationProblem(r) {
  if (r?.error || r?.signal || ![0,1].includes(r?.status)) return 'PROCESS_FAILED';
  const p = r.report;
  if (!p || p.schema !== 'accept-observation/1' || !Array.isArray(p.errors) || !Array.isArray(p.assertions) || p.assertions.some(a => a?.code !== 'ERR_ASSERTION' || typeof a.message !== 'string') || typeof p.completed !== 'boolean' || typeof p.explicitExit !== 'boolean' || !Number.isSafeInteger(p.failed) || p.failed < 0) return 'OBSERVER_MISSING';
  if (p.errors.length) return p.errors.includes('SANDBOX_DENIED') ? 'SANDBOX_DENIED' : 'CRASH';
  return null;
}
function gateVerdict(reason) {
  if (!reason) return 'pass';
  if (/(?:TIMEOUT|PROCESS_FAILED|OBSERVER_MISSING|SANDBOX_DENIED|CRASH|GIT_UNAVAILABLE|ISOLATION_|EXECUTOR_UNAVAILABLE|SANDBOX_UNAVAILABLE)/.test(reason)) return 'infra';
  if (/^(?:BASE_|CONTROL_|COMMAND_|CARD_INVALID|MODE_)/.test(reason)) return 'invalid-criterion';
  return 'fail';
}
function remedy(verdict) {
  const rows = {
    pass: ['coordinator', 'record the gate against the exact checked tree'],
    infra: ['operator', 'provide an isolated executor with pinned runtime/dependencies and a verified observer, then retry the same check'],
    'invalid-criterion': ['check-author', 'repair and reseal the protected check and its positive/negative controls before dispatch'],
    inconclusive: ['coordinator', 'assign another reader with a confirmed independent family'],
    fail: ['implementer', 'repair the candidate within its authorized scope and rerun the same check'],
  };
  const [actor, action] = rows[verdict];
  return { actor, action };
}
function oracleStrength({ controls, independentExamples = false, mutantsCaught = false, phase = 'planned' }) {
  if (!controls) return 'O1';
  return phase === 'observed' && independentExamples && mutantsCaught ? 'O3' : 'O2';
}
function resultGate({ execution, checkedHash, authors = [], readings = [], risk = 'R0' }) {
  const stop = (verdict,reason) => ({verdict,reason,nextAction:remedy(verdict)});
  if (!execution || execution.gateVerdict !== 'pass' || !['O2','O3'].includes(execution.oracleObserved)) return stop('invalid-criterion','executable-behavioural-criterion-required');
  if (!/^sha256:[a-f0-9]{64}$/.test(checkedHash || '') || execution.treeHash !== checkedHash) return stop('inconclusive','checked-output-mismatch');
  if (!['R0','R1','R2','R3'].includes(risk)) return stop('inconclusive','risk-unknown');
  const identity=require('./lineage-family.cjs');
  const reading=readings.find(r=>r.checkedHash===checkedHash && identity.independentReading({authors,reader:r.model,text:r.text}).verdict==='pass');
  if (['R2','R3'].includes(risk) && !reading) return stop('inconclusive','independent-reading-required');
  if (risk==='R3') return stop('inconclusive','package-guard-project-checks-and-two-independent-certifiers-required');
  const result=stop('pass','exact-output-verified');
  return reading ? {...result,reader:reading.model} : result;
}
module.exports = { profiles, profileIds, runners, profileOf, commandErrors, projectDeclaration, externalRun, observationProblem, gateVerdict, remedy, oracleStrength, resultGate, parsePilotJson, pilotManifest, pilotHash, pilotChecks, pilotBinding, pilotWriteScopes, pilotSeedChange, qualifyPilot };
