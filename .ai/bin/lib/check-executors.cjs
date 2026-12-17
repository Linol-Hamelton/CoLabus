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
  if (['R2','R3'].includes(risk)) {
    const identity=require('./lineage-family.cjs');
    if (!readings.some(r=>r.checkedHash===checkedHash && identity.independentReading({authors,reader:r.model,text:r.text}).verdict==='pass')) return stop('inconclusive','independent-reading-required');
  }
  if (risk==='R3') return stop('inconclusive','package-guard-project-checks-and-two-independent-certifiers-required');
  return stop('pass','exact-output-verified');
}
module.exports = { profiles, profileIds, runners, profileOf, commandErrors, projectDeclaration, externalRun, observationProblem, gateVerdict, remedy, oracleStrength, resultGate };
