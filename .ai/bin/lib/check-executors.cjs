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
function pilotManifest(root) {
  const fs = require('node:fs');
  const R = require('./decompose-plan-runtime.cjs');
  if (!fs.existsSync(path.join(root,'protocol-manifest.json'))) return null;
  if (/^[\\/]{2}/.test(root)) throw Error('pilot-root-not-local');
  const project = R.read(root,'protocol-manifest.json');
  const declaration = project.checkExecutors;
  if (!declaration || !Object.hasOwn(declaration,'pilotOracle')) return null;
  const config = declaration.pilotOracle;
  const C = require('./plan-contract.cjs');
  if (project.role !== 'installed' || !config || !/^[a-f0-9]{64}$/.test(config.sha256 || '')) throw Error('pilot-manifest-unpinned');
  const manifest = R.read(root,config.file);
  if (C.digest(manifest) !== 'sha256:'+config.sha256 || manifest.schema !== 'pilot-manifest/1' ||
      !['webdev','coraldraw'].includes(manifest.project) || C.digest(manifest.stop) !== C.digest(PILOT_STOP) ||
      !Array.isArray(manifest.tasks) || manifest.tasks.length !== 20 || new Set(manifest.tasks.map(task => task?.id)).size !== 20 ||
      !manifest.tasks.every(task => pilotId(task?.id) && Array.isArray(task.writeScope) && task.writeScope.length &&
        new Set(task.writeScope).size === task.writeScope.length && task.writeScope.every(p => R.relative(p)) &&
        Array.isArray(task.checks) && task.checks.length && new Set(task.checks).size === task.checks.length && task.checks.every(pilotId))) throw Error('pilot-manifest-invalid');
  if (declaration?.schema !== 'project-check-executors/1' || !Array.isArray(declaration.commands)) throw Error('pilot-checks-unregistered');
  const commands = new Map();
  for (const row of declaration.commands.filter(row => row?.pilot === true)) {
    if (!pilotId(row.id) || commands.has(row.id) || row.profile !== 'node-process' || row.runtime !== process.version ||
        !Array.isArray(row.dependencies) || new Set(row.dependencies).size !== row.dependencies.length ||
        commandErrors({runner:'node',executor:'node-process',argv:row.argv},row.dependencies).length ||
        !row.dependencies.every(p => R.relative(p))) throw Error('pilot-check-invalid');
    commands.set(row.id,row);
  }
  for (const task of manifest.tasks) {
    for (const id of task.checks) {
      const command = commands.get(id);
      if (!command || command.dependencies.some(p => task.writeScope.some(w => w.toLowerCase() === p.toLowerCase()))) throw Error('pilot-check-scope');
    }
  }
  return { manifest, hash:C.digest({manifest,commands:[...commands.values()]}), file:config.file, commands };
}
function pilotChecks(root, parentId, pilot = pilotManifest(root), baseline) {
  const task = pilot?.manifest.tasks.find(item => item.id === parentId);
  if (!task) throw Error('pilot-task-unregistered');
  const R = require('./decompose-plan-runtime.cjs');
  if (baseline !== undefined) {
    const C = require('./plan-contract.cjs');
    if (typeof baseline !== 'string' || !/^[a-f0-9]{40}$/.test(baseline)) throw Error('pilot-baseline-invalid');
    const files = [...new Set(['protocol-manifest.json',pilot.file,...task.checks.flatMap(id=>pilot.commands.get(id).dependencies)])];
    for (const [file,expected] of Object.entries(R.protectedHashes(root,files))) {
      if (C.digest(R.git(root,['cat-file','blob',`${baseline}:${file}`],undefined,true)) !== 'sha256:'+expected) throw Error('pilot-contract-changed');
    }
  }
  return task.checks.map(id => {
    const command = pilot.commands.get(id);
    R.protectedHashes(root,command.dependencies);
    return {name:'pilot-'+id, argv:command.argv, pilot:true, quick:false, isCustom:true};
  });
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
function qualifyPilot(root, plan, options, file) {
  const R = require('./decompose-plan-runtime.cjs');
  const C = require('./plan-contract.cjs');
  const { modelFamily } = require('./lineage-family.cjs');
  const start = modelFamily(options.author), checkAuthor = modelFamily(options.checkAuthor);
  const pilot = pilotManifest(root);
  const task = pilot?.manifest.tasks.find(item => item.id === plan.id);
  if (!task || !pilot) throw Error('pilot-task-unregistered');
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
    const prior=bank.boundPilotAdmission(events,{parentId:plan.id,pilot,plan,seed});
    if (!prior ||
      prior.author!==options.author || prior.checkAuthor!==options.checkAuthor) throw Error('pilot-admission-conflict');
    return {appended:false,parentId:plan.id,admissionHash:C.digest(prior)};
  }
  const run = require('../protocol-handoff/snapshot.cjs').runCheck;
  const positive = R.worker(root,plan.baseTree), negative = R.worker(root,seed);
  const checkTree = (dir, revision) => {
    const before = R.protectedHashes(dir,guarded);
    const results = pilotChecks(dir,plan.id,pilot).map(row => run(dir,row));
    R.assertProtected(dir,before);
    if (R.head(dir)!==revision || R.changed(dir,revision).length) throw Error('pilot-probe-tree-changed');
    return results.map(({name,code})=>({name,code}));
  };
  const clean = checkTree(positive,plan.baseTree), mutated = checkTree(negative,seed);
  if (R.head(root)!==plan.baseTree || R.changed(root,plan.baseTree).length || pilotManifest(root)?.hash!==pilot.hash) throw Error('pilot-baseline-changed');
  if (clean.some(row=>row.code!==0) || mutated.some(row=>![0,1].includes(row.code)) || !mutated.some(row=>row.code===1)) throw Error('pilot-seed-did-not-prove-contract');
  const admission={schema:'pilot-admission/1',parentId:plan.id,manifestHash:pilot.hash,planHash,
    base:plan.baseTree,seed,changed,writeScopes,author:options.author,checkAuthor:options.checkAuthor,
    children:plan.nodes.map(card=>card.id).sort(),clean,mutated,at:Date.now()};
  return {...bank.admitPilot(file,admission),parentId:plan.id,admissionHash:C.digest(admission)};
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
module.exports = { profiles, profileIds, runners, profileOf, commandErrors, projectDeclaration, externalRun, observationProblem, gateVerdict, remedy, oracleStrength, resultGate, parsePilotJson, pilotManifest, pilotChecks, pilotWriteScopes, pilotSeedChange, qualifyPilot };
