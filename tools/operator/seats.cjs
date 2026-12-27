'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const S = require('./state.cjs');
const paths = require('../../.ai/bin/lib/path-safe.cjs');
const authorReport = require('../../.ai/bin/lib/author-report.cjs');
const { readVerdict } = require('../../.ai/bin/lib/verdict-read.cjs');
const { maskMarkdown } = require('../../.ai/bin/lib/text-safe.cjs');
const servedTool = require('../../docs/ops/served-model.cjs');
const routes = require('./routes.cjs');
const CLIENTS = routes.CLIENTS;
const { certificationFacts } = require('../../.ai/bin/lib/review-facts.cjs');
const { checkOwnerReceipt } = require('../../.ai/bin/protocol-handoff/chain.cjs');
const chainReports = require('../../.ai/bin/lib/chain-reports.cjs');
const ROLES = ['author', 'reviewer', 'certifier', 'fixer'];
// One model identity grammar for every independence decision (classic pair and
// auto pair both end in validatePair). A model is the same model through any
// transport: the folded route model, its tail after the last provider slash
// and the id the closed alias data gives it are one identity. A declared family
// label is a separate claim and never substitutes for it.
const { canonicalModel, canonicalFamily, lineageFamily, lineageHeldModels, lineageRefusal, declaredFamily, dash } = require('../../.ai/bin/lib/model-identity.cjs');
const CHECK_LINEAGE_MODELS = true;
const DRAFT_ROUTE = Symbol('unfilled-draft-route');
// Cline serves its own closed model table (.ai/bin/lib/cline-route.cjs): an effort or tier spelling is the one model, and the maker is the family.
const cline = require('../../.ai/bin/lib/cline-route.cjs');
// The closed opencode source table decides which exact models have a command.
const opencode = require('../../.ai/bin/lib/opencode-route.cjs');
const routeModel = route => (route.client === 'cline' ? cline.identityOf(route.model)
  : route.client === 'opencode' && opencode.isGo(route.model) ? opencode.describe(route.model)?.identity || 'UNKNOWN' : canonicalModel(route.model));
const routeFamily = route => (route.client === 'cline' ? cline.familyOf(route.model) : canonicalFamily(route.model));
function modelKeys(route) {
  return new Set([routeModel(route)]);
}
function validateContract(c, mode) {
  S.keys(c, ['id','stream','branch','sha','previousSha','mustMove','worktree','report','role','identity','family','route','instructions','sealed','lineage','riskClass','chain'], ['id','stream','branch','sha','worktree','report','role','identity','family','route','instructions','sealed','lineage']);
  c.id = S.id(S.seatKey(c.id));
  c.worktree = S.seatKey(c.worktree, true);
  c.report = S.seatKey(c.report, true);
  for (const k of ['id','stream','identity','family']) S.id(c[k]);
  S.branch(c.branch); S.sha(c.sha);
  if (c.previousSha !== undefined) S.sha(c.previousSha);
  if (c.mustMove !== undefined && typeof c.mustMove !== 'boolean') S.fail('invalid-contract');
  if (c.mustMove && (!c.previousSha || c.previousSha === c.sha)) S.fail('unchanged-tip');
  if (!ROLES.includes(c.role) || typeof c.sealed !== 'boolean' || (c.role === 'certifier' && !c.sealed)) S.fail('invalid-role');
  if (!c.sealed && ['author', 'fixer'].includes(c.role)) authorReport.reportPath(c.stream);
  if (typeof c.instructions !== 'string' || !c.instructions.trim() || c.instructions.length > 40000 || /[\u0000\u202a-\u202e\u2066-\u2069]/.test(c.instructions)) S.fail('invalid-instructions');
  S.inputText(c);
  for (const k of ['worktree','report']) if (typeof c[k] !== 'string' || path.isAbsolute(c[k]) || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,119}$/.test(c[k]) || c[k].split('/').some(x => !x || x === '.' || x === '..')) S.fail('unsafe-path');
  if (!/^docs\/reviews\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/.test(c.report)) S.fail('invalid-report-path');
  // PROTO-DEC-0252: chain present => a chained certifier seat that receives the named earlier reports; absent =>
  // blind (item 1, the default, unchanged). Shape only: qualification, route and family checks need the seat
  // registry and run in preflightChain. A chained seat stays sealed and certifier; the reports are named by
  // their canonical docs/reviews path, at least one, each once, with distinct file names (the staged copies are
  // named by basename).
  if (c.chain !== undefined) {
    if (c.role !== 'certifier' || c.sealed !== true) S.fail('invalid-role');
    S.keys(c.chain, ['reports'], ['reports']);
    if (!Array.isArray(c.chain.reports) || !c.chain.reports.length) S.fail('chain-empty');
    if (c.chain.reports.length > 8 || new Set(c.chain.reports).size !== c.chain.reports.length) S.fail('invalid-contract');
    for (const p of c.chain.reports) if (typeof p !== 'string' || !/^docs\/reviews\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/.test(p)) S.fail('invalid-report-path');
    if (new Set(c.chain.reports.map(p => path.posix.basename(p))).size !== c.chain.reports.length) S.fail('invalid-contract');
  }
  S.keys(c.route, ['client','model','transport','executable','entry','effort'], ['client','model','transport','executable']);
  const r = c.route;
  if (require('../../.ai/bin/protocol-hooks.cjs').findSecretLeak(JSON.stringify(c))) S.fail('secret-in-contract');
  if (routes.API[r.client]?.base && !routes.nativeModel(r.client, r.model)) S.fail('provider-model-required');
  if (!CLIENTS.includes(r.client) || typeof r.model !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,119}$/.test(r.model) || (r.client === 'cline' && !cline.describe(r.model)) || (r.client === 'opencode' && !opencode.describe(r.model))) S.fail('explicit-route-required');
  S.id(r.transport);
  if (typeof r.executable !== 'string' || !path.isAbsolute(r.executable) || /\.(?:cmd|bat|ps1|sh)$/i.test(r.executable)) S.fail('native-client-required');
  if (r.entry !== undefined && (typeof r.entry !== 'string' || !path.isAbsolute(r.entry) || !/\.(?:cjs|mjs|js)$/.test(r.entry))) S.fail('invalid-client-entry');
  if (r.effort !== undefined && (!/^[a-z][a-z0-9-]{0,24}$/.test(r.effort) || (r.client === 'cline' && !cline.THINKING.includes(r.effort)))) S.fail('invalid-effort');
  // This operator seat path keeps its GLM contract plus the declared DeepSeek route.
  // Other known Vibe backends do not gain this capability from alias recognition.
  if (r.client === 'vibe') {
    const alias = servedTool.vibeAlias(r.model);
    if (!alias.known || alias.alias !== r.model || !['glm-5-3', 'deepseek-v4-1-flash-1017'].includes(r.model)) S.fail('vibe-alias-required');
  }
  S.keys(c.lineage, ['author','operator','fixers','preReviewers','families'], ['author','operator','fixers','preReviewers']);
  if (c.riskClass !== undefined && !['A','B'].includes(c.riskClass)) S.fail('invalid-contract');
  S.id(c.lineage.author); S.id(c.lineage.operator);
  for (const k of ['fixers','preReviewers']) { if (!Array.isArray(c.lineage[k])) S.fail('invalid-lineage'); c.lineage[k].forEach(S.id); }
  // An explicit family is the only way a lineage entry names a family: an
  // opaque actor id is an exact identity, never a family prefix.
  if (c.lineage.families !== undefined) {
    if (!Array.isArray(c.lineage.families) || c.lineage.families.length > 8) S.fail('invalid-lineage');
    if (c.lineage.families.some(v => declaredFamily(v) === 'UNKNOWN')) S.fail('unknown-family');
  }
  if (r.client === 'opencode' && opencode.isGo(r.model)) {
    if (!['reviewer', 'certifier'].includes(c.role)) S.fail('opencode-go-role-refused');
    const families = new Set((c.lineage.families || []).map(declaredFamily));
    for (const token of [c.lineage.author, ...c.lineage.fixers]) {
      const family = canonicalFamily(token) !== 'UNKNOWN' ? canonicalFamily(token) : lineageFamily(token);
      if (family !== 'UNKNOWN') families.add(family);
      for (const model of lineageHeldModels(token)) {
        const known = canonicalFamily(model);
        if (known !== 'UNKNOWN') families.add(known);
      }
    }
    if (!families.size) S.fail('author-family-required');
    if (families.has(routeFamily(r))) S.fail('family-not-independent');
  }
  if (c.sealed) {
    const excluded = [c.lineage.author,c.lineage.operator,...c.lineage.fixers,...c.lineage.preReviewers];
    // The route's own model identity is checked against the lineage too: a
    // free-form family label cannot move a sealed seat off the model that
    // authored, fixed or operated the candidate.
    if (excluded.includes(c.identity) || excluded.includes(c.family) || c.role !== 'certifier' || (r.client === 'cline' && cline.advisoryOnly(r.model))) S.fail('non-independent-seat');
    const ownModel = routeModel(r);
    if (mode !== DRAFT_ROUTE) {
    if (ownModel === 'UNKNOWN') S.fail('unknown-model-identity');
    // Every lineage token is read as the SET of known models it holds (any position, no boundary,
    // separator-free forms after the session suffix strip). A set that holds the certifier's own model, or for Class A any model of its
    // family, is refused by name; a token that holds no known model is an opaque session id; any other set is accepted.
    const refusals = excluded.map(token => lineageRefusal(token, ownModel, c.riskClass === 'A' ? routeFamily(r) : 'UNKNOWN'));
    // A token outside the closed lineage grammar is refused first; the held set is read on separator-free forms.
    if (refusals.includes('lineage-token-outside-grammar')) S.fail('lineage-token-outside-grammar');
    if (refusals.includes('unknown-lineage-resembles-known-model')) S.fail('unknown-lineage-resembles-known-model');
    if (CHECK_LINEAGE_MODELS && refusals.includes('non-independent-seat')) S.fail('non-independent-seat');
    // PROTO-DEC-0186 item 3: for Class A the certifier's model family differs
    // from every author family. The author families are the declared ones plus
    // the family of every lineage entry that spells a known model; with none
    // established the rule cannot be proven and the seat is refused.
    if (c.riskClass === 'A') {
      const ownFamily = routeFamily(r);
      if (ownFamily === 'UNKNOWN') S.fail('unknown-family');
      const authors = new Set((c.lineage.families || []).map(declaredFamily));
      for (const token of excluded) { const family = lineageFamily(token); if (family !== 'UNKNOWN') authors.add(family); }
      // Every model a lineage token holds contributes its family, so a two-model token counts for item 3.
      for (const token of excluded) for (const model of lineageHeldModels(token)) { const family = canonicalFamily(model); if (family !== 'UNKNOWN') authors.add(family); }
      if (!authors.size) S.fail('author-family-required');
      if (authors.has(ownFamily)) S.fail('family-not-independent');
    }
    }
  }
  return c;
}
// A route-less assignment draft has no model identity yet. Shape validation
// never authorizes execution; fillContract/runSeat/validatePair recheck it.
const validateDraftContract = c => validateContract(c, DRAFT_ROUTE);
function validatePair(p, workspace = process.cwd()) {
  S.keys(p, ['id','stream','branch','sha','seats'], ['id','stream','branch','sha','seats']);
  S.id(p.id); S.id(p.stream); S.branch(p.branch); S.sha(p.sha);
  if (!Array.isArray(p.seats) || ![1,2,3,4].includes(p.seats.length)) S.fail('invalid-pair-size');
  p.seats.forEach(validateContract);
  for (const c of p.seats) if (!c.sealed || c.stream !== p.stream || c.branch !== p.branch || c.sha !== p.sha || JSON.stringify(c.lineage) !== JSON.stringify(p.seats[0].lineage) || c.riskClass !== p.seats[0].riskClass) S.fail('pair-candidate-mismatch');
  for (const field of ['id','identity','family','worktree']) if (new Set(p.seats.map(c => c[field])).size !== p.seats.length) S.fail('non-independent-pair');
  const worktrees = p.seats.map(c => path.resolve(workspace,c.worktree));
  if (worktrees.some((a,i) => worktrees.slice(i+1).some(b => paths.sameFileOrNested(a,b)))) S.fail('non-independent-pair');
  if (new Set(p.seats.map(c => c.route.transport)).size !== p.seats.length) S.fail('duplicate-transport');
  if (p.seats.filter(S.isMiMoContract).length > 1) S.fail('mimo-busy');
  // The same model on two transports is one reviewer, not a pair.
  const identities = p.seats.map(c => modelKeys(c.route));
  if (identities.some((a, i) => identities.slice(i + 1).some(b => [...a].some(key => b.has(key))))) S.fail('non-independent-pair');
  return p;
}
// Every seat runs with auto-approval (AUTO-APPROVE; the seat flags of each client are its autoApprove.seat in .ai/docs/clients.json).
// A seat loads no MCP server of the user unless COLABUS_SEAT_MCP=1 (exactly that string); same argv as docs/ops/fix-launch.cjs and cert-launch.cjs. For codex the user config is
// ignored (--ignore-user-config, which also drops its [projects] trust and [hooks.state]), so the sandbox it carried is restated.
// Seat MCP (.ai/bin/lib/seat-mcp.cjs): a seat that is not sealed and has an author, fixer or pre-review role gets the kernel servers qmd and
// codebase-memory (codex by -c on top of --ignore-user-config; claude by --mcp-config with the file run-client.cjs writes, context.mcpConfigFile;
// codebase-memory limited to its read-only tools by each client's switch, seat-mcp.cjs codexArgs, claudeArgs, vibeArgs); a sealed
// seat gets none (PROTO-DEC-0170 item 4), except a CHAINED certifier seat (contract field chain), which gets the kernel
// set on a route with a per-run MCP switch (PROTO-DEC-0252 item 2; preflightChain refuses any other route).
const CODEX_NO_MCP = ['--ignore-user-config','-c','sandbox_mode=workspace-write','-c','windows.sandbox=unelevated'];
// The served-model proof of vibe reads only export.json of the output directory of the launch
// (docs/ops/served-model.cjs reads input.exportDir; PROTO-DEC-0215 item 1), so the seat argv carries --output-dir of a
// directory that belongs to THE prompt of this launch (preflight or the run id), and the child environment carries
// VIBE_CLI=python: vibe 2.26.1 hands control to its nested Rust front end (vibe/_bin/vibe-rs.exe) unless the environment
// names the Python front end, and the Rust parser refuses --output-dir, so the export would never appear. --legacy-harness
// is never passed (announced for removal). The seat runner (run-client.cjs) creates the directory before the spawn and
// refuses the seat with a named reason when export.json is missing after the run: an unproven vibe seat never stands.
const seatMcp = require('../../.ai/bin/lib/seat-mcp.cjs');
const mcpRole = c => c.sealed ? 'certifier' : c.role;
function invocation(c, prompt, worktree, context = {}) {
  validateContract(c);
  const nativeClient = routes.API[c.route.client] ? 'kilo' : c.route.client;
  const mcp = seatMcp.forSeat(context.seatMcp, { role: mcpRole(c), sealed: c.sealed, chained: Boolean(c.chain), root: worktree, env: context.env || process.env, client: nativeClient });
  const mcpOff = mcp.mode !== 'user';
  const codexMcp = mcp.mode === 'kernel' ? seatMcp.codexArgs(mcp.list) : [];
  const claudeMcp = mcp.mode === 'kernel' && context.mcpConfigFile ? ['--mcp-config', String(context.mcpConfigFile).replace(/\\/g, '/'), ...seatMcp.claudeArgs(mcp.list)] : [];
  const r = c.route;
  const timeout = require('../../.ai/bin/lib/client-command-timeout.cjs');
  const registry = context.registry || require('../../.ai/bin/protocol-dispatch/registry.cjs').loadRegistry(undefined, context.repo || worktree);
  require('../../.ai/bin/lib/registry-snapshot.cjs').assertCurrent(registry);
  // A refusal names the host root file of the repository the launch runs from (context.repo), else of the worktree.
  require('../../.ai/bin/lib/client-registry.cjs').requireClient(registry, routes.API[r.client] ? 'kilo' : r.client, context.repo || worktree);
  const pointerText = `Read and execute the UTF-8 task file ${prompt}. Targeted tests only. End the report with Verdict: PASS, FAIL, BLOCKED or RECOMMENDATION.${mcp.list.some(s => s.name === 'semgrep') ? ` ${require('../../.ai/bin/lib/semgrep-mcp.cjs').RESTRICTION}` : ''}`;
  const pointer = timeout.append(pointerText, timeout.lookup(nativeClient, registry), '', { singleLine: false });
  if (/[\r\n]/.test(pointer)) S.fail('multiline-argv');
  let args;
  switch (r.client) {
    case 'codex': args = ['exec','-m',r.model,...(mcpOff ? [...CODEX_NO_MCP, ...codexMcp] : []),'--approve-for-me','-C',worktree,pointer]; break;
    case 'claude': args = ['--dangerously-skip-permissions','-p',pointer,'--model',r.model,'--output-format','json',...(mcpOff ? ['--strict-mcp-config', ...claudeMcp] : [])]; break;
    case 'vibe': args = ['-p',pointer,'--auto-approve','--trust','--max-turns','200','--output','streaming','--workdir',worktree,...['read_file','grep','write_file','edit','bash'].flatMap(t => ['--enabled-tools', t]),...(mcp.mode === 'kernel' ? seatMcp.vibeArgs(mcp.list) : []),'--output-dir',context.exportDir || `${prompt}.vibe-export`]; break;
    case 'mimo': args = ['run',pointer,'--model',r.model,'--yolo','--format','json']; break;
    case 'kilo': args = ['run','--auto','--model',r.model,'--format','json',pointer]; break;
    case 'deepseek': case 'openrouter': case 'odirouter': case 'vercel':
      args = ['run','--auto','--model',r.model,'--dir',worktree,'--format','json',pointer]; break;
    case 'kimi': args = ['-m',r.model,'-p',pointer,'--output-format','stream-json']; break;
    case 'qwen': args = ['-m',r.model,'--bare','--auth-type','openai','--approval-mode','yolo','--output-format','text','-p',pointer]; break;
    case 'copilot': {
      const reg = registry;
      const template = reg.clients.copilot.command;
      const substitutions = { message:pointer, model:r.model, workdir:worktree };
      args = template.slice(1).filter(x => typeof x === 'string').map(x => x.replace(/\{(message|model|workdir)\}/g, (_, k) => substitutions[k]));
      break;
    }
    case 'ollama': S.fail('detection-only'); break;
    case 'dahl': case 'cloudflare': S.fail('BLOCKED-ON-OWNER'); break;
    // opencode: the owner's own configuration, stdin closed (STDIO below), --auto and --dir so the seat writes inside its worktree, --format json for the step tokens; it has no effort flag
    case 'opencode': if (r.effort !== undefined) S.fail('invalid-effort'); args = opencode.launchArgs({ model: r.model, worktree, prompt: pointer, role: c.role }); break;
    // cline: its own settings (no --config, --data-dir or -k), stdin closed (STDIO below), --json for the usage and the model; the effort is --thinking, before the prompt
    case 'cline': args = cline.launchArgs({ model: r.model, worktree, prompt: pointer, thinking: r.effort }); break;
    default: S.fail('explicit-route-required');
  }
  // EFFORT-EXPLICIT: always check effort, even if not provided; effortArgs will refuse if missing for effort-capable routes
  const { effortArgs } = require('../../.ai/bin/protocol-dispatch/clients.cjs');
  const eff = effortArgs(routes.API[r.client] ? 'kilo' : r.client, r.effort, registry);
  if (!eff.ok) S.fail('invalid-effort');
  // Cline's adapter already places --thinking before its final prompt.
  if (r.client !== 'cline' && r.client !== 'opencode') args.push(...(eff.args || []));
  const env = seatMcp.clientEnv(mcp, nativeClient, { ...(context.env || process.env), PROTOCOL_NO_FULL_SUITE: '1', PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...(r.client === 'vibe' ? { VIBE_ACTIVE_MODEL: servedTool.vibeAlias(r.model).alias, VIBE_CLI: 'python' } : {}) }, { root: worktree });
  return { command: r.executable, args: [...(r.entry ? [r.entry] : []), ...args], cwd: worktree, ...(r.client === 'cline' ? { stdio: cline.STDIO } : r.client === 'opencode' ? { stdio: opencode.STDIO } : {}),
    env: routes.API[r.client] ? seatMcp.clientEnv(mcp, 'kilo', routes.apiEnvironment(r.client,r.model,env), { root: worktree }) : env };
}
function promptFor(c, runId, registry) {
  const timeout = require('../../.ai/bin/lib/client-command-timeout.cjs');
  c = { ...c, instructions: timeout.append(c.instructions, timeout.lookup(routes.API[c.route?.client] ? 'kilo' : c.route?.client, registry)) };
  const packageOutput = !c.sealed && ['author', 'fixer'].includes(c.role)
    ? `${authorReport.instruction(c.stream)}Keep the separate run report at Report above with the required own header lines below.\n\n` : '';
  // Blind seats keep the never-read line byte-identical; a chained seat gets the earlier reports BY STAGED PATH
  // (the launcher copies them into this worktree; search is not the channel, PROTO-DEC-0252 item 2) and the
  // exact section grammar the R-CHAIN acceptance fact reads (review-facts.cjs).
  const chain = c.chain ? `Chained certification (PROTO-DEC-0252): the earlier certifier reports of this candidate are staged in this worktree:\n${c.chain.reports.map(p => `- ${chainReports.stagedName(p)} (canonical report: ${p})`).join('\n')}\nFor EACH staged report write one section whose heading is exactly "## Chain review: <canonical path>": your agreement or remarks on its conclusions, and your own reproduction of at least two KEY claims of that report (a key claim is a claim whose falsity would change the verdict: an executed check with its exit code, a diff property with line evidence, or a mutant result; file counts and prose summaries are not key claims). Write each reproduction as a "- Reproduction:" line naming the command or evidence and its result; a remark that contradicts an earlier conclusion follows the FAIL rule (one reproduction per claim). Then certify NEW GROUND only: aspects, risks and defects the earlier reports did not cover (an area covered only by statement, without a check, counts as not covered); do not repeat their conclusions, and name the new ground you covered. Counting: without these reproductions this report is advisory, not an independent certificate (PROTO-DEC-0252 item 5).` : `Never read another seat's report.`;
  return `# Operator contract ${c.id}\n\nRun: ${runId}\nCandidate: ${c.sha}\nRole: ${c.role}\nReport: ${c.report}\n\n${packageOutput}${c.instructions}\n\nWrite your report only to the exact report path above.\nRequired own header lines:\nMode: ${c.sealed ? 'CERTIFYING' : 'AUTHOR'}\nReviewed commit: ${c.sha}\nReviewer model: ${c.route?.model || '{actual served model id}'}\nRun: ${runId}\nStatus: FINAL\nReceipt-Owner: {actual protocol session owner}\n\nState at least two distinct executed verification commands and their integer exit codes.\n${chain} Never publish, fetch, delete, or run a full suite.\nUse your own session journal and protocol-handoff record last.\nLast report line must be Verdict: PASS, FAIL, BLOCKED or RECOMMENDATION.\n`;
}
const {parseRegistry,REGISTRY_HEADER,REGISTRY_RULE,ACTIVE_STATUSES}=require('../../.ai/bin/lib/candidate-registry.cjs');
function registryDocument(ctx) {
  const file = 'candidates.md';
  const text = fs.existsSync(ctx.stateRoot) && fs.existsSync(ctx.guard(ctx.stateRoot,file))
    ? ctx.read(ctx.stateRoot,file) : '# Operator candidates\n\n' + REGISTRY_HEADER + '\n' + REGISTRY_RULE + '\n';
  // The shared reader validates text and paths, but can normalise BOM/CRLF.
  // Refuse that conversion here: even inactive Markdown must keep its bytes.
  if (fs.existsSync(ctx.stateRoot) && fs.existsSync(ctx.guard(ctx.stateRoot,file)) &&
      !fs.readFileSync(ctx.guard(ctx.stateRoot,file)).equals(Buffer.from(text,'utf8'))) S.fail('invalid-registry');
  return parseRegistry(text);
}
// Whole-tree compare of the registry before and after a synchronization: the
// strict parser re-reads the exact bytes about to be written. Every old row
// survives with identical cells except an active row of this stream that
// became superseded, and the stream ends with exactly one active row.
function verifySync(before, after, stream) {
  const key = cells => (cells || []).join('|'), live = cells => cells[0] === stream && ACTIVE_STATUSES.includes(cells[4]);
  if (after.rows.length !== before.length + 1) S.fail('invalid-registry');
  const kept = after.rows.slice(0, -1);
  if (!before.every((old, i) => key(old.cells) === key(kept[i]?.cells) || (live(old.cells) && key(old.cells.with(4, 'superseded')) === key(kept[i]?.cells)))) S.fail('invalid-registry');
  if (after.rows.filter(row => live(row.cells)).length !== 1) S.fail('invalid-registry');
}
function syncRegistry(ctx, c) {
  validateContract(c);
  const {lines,rows,tableEnd} = registryDocument(ctx);
  if (!fs.existsSync(ctx.stateRoot)) S.mkdir(path.dirname(ctx.stateRoot),path.basename(ctx.stateRoot));
  const target=ctx.guard(ctx.stateRoot,'candidates.md');
  const expected=fs.existsSync(target)?Buffer.from(lines.join('\n'),'utf8'):null;
  for (const {index,cells} of rows) {
    if (cells[0] === c.stream && ACTIVE_STATUSES.includes(cells[4])) {
      const parts = lines[index].split('|');
      parts[5] = parts[5].replace(cells[4], 'superseded');
      lines[index] = parts.join('|');
    }
  }
  const row = `| ${c.stream} | ${c.branch} | ${c.sha} | ${c.identity} | ${c.sealed ? 'certifying' : 'building'} | ${new Date().toISOString()} | operator-kit |`;
  const insertion = tableEnd;
  lines.splice(insertion,0,row);
  const next = lines.join('\n'), written = next + (next.endsWith('\n') ? '' : '\n');
  verifySync(rows, parseRegistry(written), c.stream);
  S.write(ctx.stateRoot,'candidates.md',written,expected);
}
function ownHeader(contents, key) {
  const values = maskMarkdown(contents).lines.filter(l => !l.masked && !l.partial && l.text.startsWith(`${key}: `)).map(l => l.text.slice(key.length + 2));
  return values.length === 1 ? values[0] : null;
}
// What a client-failed answer stands on: the end of the terminal record, the exit of the wrapper, and the reason the seat runner
// printed last (run-client.cjs CLIENT_RESULT), else the code of a wrapper error. Codes only: no output text of a client leaves
// its record.
function seatEnd(t, seat) {
  const said = (Array.isArray(t.lastLines) ? t.lastLines : []).map(line => /^CLIENT_RESULT exit=\d+ reason=([A-Za-z0-9_-]+)(?: cause=([A-Za-z0-9_-]+))?$/.exec(line)).filter(Boolean).at(-1);
  return { status: t.status, exit: t.exitCode, signal: t.signal, class: t.failureClass, wrapper: seat.exitCode,
    refused: said?.[1] || /^wrapper error: ([A-Za-z0-9_-]+):/.exec(t.reason || '')?.[1], cause: said?.[2] };
}
function reportStatus(ctx, seat) {
  const c = seat.contract;
  const out = { seat: c.id, verdict: null, lines: null, done: false, running: false, reason: 'unknown' };
  try {
    validateContract(c); S.id(seat.runId);
    const runningFile = `${seat.runId}.running.json`;
    const terminalFile = `${seat.runId}.terminal.json`;
    const hasTerminal = fs.existsSync(ctx.guard(ctx.stateRoot,terminalFile));
    const running = fs.existsSync(ctx.guard(ctx.stateRoot,runningFile)) ? ctx.json(ctx.stateRoot,runningFile) : null;
    if (!hasTerminal) { out.running = Boolean(running && running.name === seat.runId && !running.ended); out.reason = out.running ? 'running' : 'no-terminal'; return out; }
    const t = ctx.json(ctx.stateRoot,terminalFile);
    if (!Number.isFinite(Date.parse(seat.startedAt))) { out.reason = 'invalid-start-time'; return out; }
    if (t.name !== seat.runId || t.owner !== c.identity || t.stream !== (seat.wrapperStream || c.stream) || !Number.isFinite(Date.parse(t.startedAt)) || Date.parse(t.startedAt) < Date.parse(seat.startedAt) || !Number.isFinite(Date.parse(t.endedAt)) || Date.parse(t.endedAt) < Date.parse(t.startedAt)) { out.reason = 'marker-mismatch'; return out; }
    if (running && (!running.ended || running.name !== t.name || running.startedAt !== t.startedAt)) { out.reason = 'running-marker-conflict'; out.running = true; return out; }
    out.done = true;
    if (t.status !== 'DONE' || t.exitCode !== 0 || t.signal || seat.exitCode !== 0) { out.reason = 'client-failed'; out.end = seatEnd(t, seat); return out; }
    if (!seat.served || seat.served.match !== true) { out.reason = 'model-unproven'; return out; }
    const wt = ctx.guard(ctx.workspace,seat.worktree || c.worktree);
    const report = ctx.guard(wt,c.report);
    const content = ctx.read(wt,c.report);
    out.lines = content.split('\n').length - 1;
    if (fs.statSync(report).mtimeMs < Date.parse(seat.startedAt)) { out.reason = 'stale-report'; return out; }
    if ((!c.sealed && ownHeader(content,'Reviewed commit') !== c.sha) || ownHeader(content,'Run') !== seat.runId || ownHeader(content,'Mode') !== (c.sealed ? 'CERTIFYING' : 'AUTHOR') || ownHeader(content,'Status') !== 'FINAL' || !/^[a-z0-9][a-z0-9-]{0,100}$/.test(ownHeader(content,'Receipt-Owner') || '')) { out.reason = 'report-identity'; return out; }
    if (maskMarkdown(content).lines.some(l => !l.masked && !l.partial && /^(?:Status: )?(?:IN PROGRESS|PROVISIONAL)$/.test(l.text))) { out.reason = 'unfinished-report'; return out; }
    if (c.sealed) {
      // A chained seat (PROTO-DEC-0252 item 5) must carry one review section per earlier report with at least
      // two reproductions each (R-CHAIN); without them the seat FAILS here, it is never read as advisory.
      const missing = certificationFacts(content, { expectedSha: c.sha, servedModel: seat.served.servedModel || c.route.model, ...(c.chain ? { chain: c.chain.reports } : {}) }).filter(f => !f.ok);
      if (missing.length) { out.reason = missing[0].code; return out; }
    }
    const v = readVerdict(content);
    if (!['closing','both'].includes(v.source)) { out.reason = 'no-final-verdict'; return out; }
    out.verdict = v.token; out.reason = v.reason;
    return out;
  } catch (e) { out.reason = 'unreadable-or-invalid'; out.end = { refused: e.code, cause: e.because }; return out; }
}
function checkWorktree(ctx,c,wt) {
  if (!fs.existsSync(wt)) return;
  const common = cwd => fs.realpathSync(ctx.git(['rev-parse','--path-format=absolute','--git-common-dir'],cwd));
  if (common(wt) !== common(ctx.repo)) S.fail('foreign-worktree');
  if (ctx.git(['rev-parse','--show-toplevel'],wt).replace(/\\/g,'/') !== wt.replace(/\\/g,'/') || ctx.git(['rev-parse','HEAD'],wt) !== c.sha || ctx.git(['status','--porcelain'],wt)) S.fail('worktree-not-exact-clean');
  if (['author','fixer'].includes(c.role) && ctx.git(['symbolic-ref','--short','HEAD'],wt) !== c.branch) S.fail('author-branch-mismatch');
}
function reportInCommit(ctx, c) {
  return ctx.git(['ls-tree','-r','--name-only',c.sha,'--','docs/reviews']).split('\n').filter(Boolean)
    .some(file => S.seatKey(file,true) === S.seatKey(c.report,true));
}
// A seat is launched with the client registry of its HOST: the owner's file at the host root of the launching
// repository (client-registry.cjs resolves it), read once per launch. The seat worktree and the candidate commit
// never supply it, so the preflight needs no seat worktree and the tree under review cannot choose the executable.
function hostRegistry(ctx) {
  return require('../../.ai/bin/protocol-dispatch/registry.cjs').loadRegistry(undefined, ctx.repo);
}
// PROTO-DEC-0252: a chained seat launches only when every report its contract names qualifies with the
// collector AT LAUNCH TIME (item 2; a draft or an unfinished report of a parallel seat is never given), on a
// route with a per-run MCP switch (the kernel set of item 2 cannot be carried otherwise), and with its family
// outside the authors' and the earlier certifiers' families (item 5). Stateless shape checks stay in
// validateContract; these read the seat registry, so they run here - before the operator transaction and again
// under the stream lock (runSeat re-runs preflightLaunch). A missing record degrades to a refusal, never a pass.
function preflightChain(ctx, c) {
  if (!c.chain) return;
  if (!seatMcp.CHAIN_MCP_CLIENTS.includes(c.route.client)) S.fail('chain-mcp-unsupported');
  const deps = { reportStatus: record => reportStatus(ctx, record) };
  const qualified = chainReports.earlierReports(ctx, c.sha, deps);
  const byPath = new Map(qualified.map(q => [q.path, q]));
  for (const report of c.chain.reports) if (!byPath.has(report)) S.fail('chain-report-not-qualified');
  const state = ctx.load();
  const own = [declaredFamily(c.family), canonicalFamily(c.route.model)].filter(f => f !== 'UNKNOWN');
  const authorFamilies = new Set((c.lineage.families || []).map(declaredFamily).filter(f => f !== 'UNKNOWN'));
  if (own.some(f => authorFamilies.has(f))) S.fail('chain-family-overlap');
  for (const report of c.chain.reports) {
    const earlier = state.seats[byPath.get(report).seat];
    if (!earlier || !earlier.contract) S.fail('chain-family-overlap');
    const theirs = [declaredFamily(earlier.contract.family), canonicalFamily(earlier.contract.route.model)].filter(f => f !== 'UNKNOWN');
    if (theirs.some(f => own.includes(f))) S.fail('chain-family-overlap');
  }
}
// The blind/chained decision at contract build time (PROTO-DEC-0252 items 1-2): a seat is built blind iff no
// finished qualifying earlier report of its candidate exists when its contract is built; a chained contract
// names ALL reports the collector qualifies at that moment. A seat built blind stays blind even when a parallel
// seat finishes first (both blind reports count, item 5); a contract that already carries chain is kept.
// Registration order in the stream transaction is the tie order for simultaneous starts (F6).
function chainEnrichment(ctx, c) {
  validateContract(c);
  if (c.chain) return c;
  const qualified = chainReports.earlierReports(ctx, c.sha, { reportStatus: record => reportStatus(ctx, record) });
  return qualified.length ? { ...c, chain: { reports: qualified.map(q => q.path) } } : c;
}
// The contract sha must name a commit of this repository; an unknown object or one of another type refuses by name
// before the branch is compared or any tree of it is read.
function requireCommit(ctx, c) {
  let type = null;
  try { type = ctx.git(['cat-file','-t',c.sha]); } catch { type = null; }
  if (type !== 'commit') S.fail('candidate-not-commit');
}
function preflightLaunch(ctx, c, dryRun = false, registry = null) {
  validateContract(c);
  requireCommit(ctx, c);
  if (ctx.git(['rev-parse','--verify',`refs/heads/${c.branch}^{commit}`]) !== c.sha) S.fail('stale-candidate');
  const wt = ctx.guard(ctx.workspace,c.worktree);
  if (wt === ctx.repo) S.fail('author-checkout-forbidden');
  checkWorktree(ctx,c,wt);
  const state = ctx.load();
  if (state.seats[c.id]) S.fail('seat-id-already-used');
  if (dryRun) return { seat: c.id, plan: 'seat', sha: c.sha };
  // The deterministic launch refusals run BEFORE the operator transaction
  // creates its lock, so a refused seat leaves no lock and no tombstone in
  // the state root. The in-lock re-checks stay
  // authoritative for everything that can change concurrently. A worktree
  // that does not exist yet cannot hold the report file, but the commit it
  // will check out can: the report path is read from that tree, so even a
  // fresh worktree refuses before anything is created.
  if (fs.existsSync(wt)) { if (fs.existsSync(ctx.guard(wt,c.report))) S.fail('report-already-exists'); }
  else if (reportInCommit(ctx,c)) S.fail('report-already-exists');
  if (Object.values(state.seats).some(x => paths.sameFileOrNested(ctx.guard(ctx.workspace,S.seatKey(x.worktree,true)),wt) && !reportStatus(ctx,x).done)) S.fail('seat-already-active');
  preflightRegistry(ctx);
  preflightNative(c);
  // The snapshot of this launch (taken here unless the caller already holds it) is the one every later step uses.
  registry = registry || hostRegistry(ctx);
  invocation(c, path.join(wt, '.ai/runtime/opkit-preflight.md'), wt, {env:routes.machineEnv(), registry, repo:ctx.repo});
  preflightChain(ctx, c);
  return { wt, registry };
}
function preflightNative(c) {
  for (const file of [c.route.executable, c.route.entry].filter(Boolean)) {
    const real = S.guard(path.parse(file).root,file);
    if (!fs.existsSync(real) || !fs.statSync(real).isFile()) S.fail('invalid-client-file');
    try { fs.accessSync(real,file === c.route.executable ? fs.constants.X_OK : fs.constants.R_OK); }
    catch { S.fail('invalid-client-file'); }
  }
}
function preflightRegistry(ctx) {
  registryDocument(ctx);
}
async function runSeat(ctx, c, dryRun = false, pairRun = null, assignMeta = null, snapshot = null) {
  const preflight = preflightLaunch(ctx, c, dryRun, snapshot);
  if (dryRun) return preflight;
  const { wt, registry } = preflight;
  if (!S.launchLocksHeld(ctx)) return S.acquireAll(ctx, {contracts:[c],pair:pairRun}, locked => runSeat(locked,c,false,pairRun,assignMeta,registry));
  const wrapperStream = pairRun ? `pair-${S.hash(c.stream + ':' + c.id).slice(0,24)}` : c.stream;
  const perform = () => ctx.transaction(`stream-${S.hash(wrapperStream).slice(0,20)}`, async () => {
    // Validate again under the stream lock before any claim or worktree mutation.
    preflightLaunch(ctx, c, false, registry);
    if (!fs.existsSync(wt)) ctx.git(['worktree','add',...(['author','fixer'].includes(c.role)?[wt,c.branch]:['--detach',wt,c.sha])]);
    checkWorktree(ctx,c,wt);
    // A chained seat receives its earlier reports as staged copies inside its own worktree (the detached tree of
    // the candidate does not hold them; .ai/runtime keeps the precert P-CLEAN fact green). Staging re-qualifies
    // under the stream lock: a report that stopped qualifying refuses the launch, nothing is given partially.
    if (c.chain) chainReports.stageReports(ctx, c, wt, { reportStatus: record => reportStatus(ctx, record) });
    const runId = `s-${crypto.randomUUID()}`;
    const promptRel = `.ai/runtime/opkit-${runId}.md`;
    const report = ctx.guard(wt,c.report);
    if (fs.existsSync(report)) S.fail('report-already-exists');
    const prompt = promptFor(c,runId,registry);
    ctx.write(wt,promptRel,prompt);
    const startedAt = new Date().toISOString();
    // Continuous shadow also covers explicit seats; assignment authority stays unchanged.
    let intake = null;
    try {
      intake = require('../assign/launch-intake.cjs').capture({ launcher: 'operator-seat', name: runId,
        worktree: wt, text: c.instructions, role: c.role, operator: c.route, launchOwner: c.identity, ownerExplicit: !assignMeta }, { runtimeDir: ctx.stateRoot });
    } catch { /* the shadow never blocks a launch; doubt remains Class A */ }
    if (intake?.selectionShadow.advice?.mode === 'assign' && intake.selectionShadow.advice.status === 'needs-operator-choice') S.fail('needs-operator-choice');
    // The assign metadata key exists only for a seat launched from an
    // assignment: a classic seat record keeps the base shape and carries
    // no null key.
    const record = { contract:c,runId,startedAt,endedAt:null,status:'starting',exitCode:null,served:null,worktree:c.worktree,report:c.report,stream:c.stream,wrapperStream,
      ...(intake ? {taskFrame:intake.taskFrame,selectionShadow:intake.selectionShadow,riskClass:intake.taskFrame.riskClass} : {riskClass:'A'}),...(assignMeta?{assign:{...assignMeta}}:{}) };
    await ctx.transaction('registry',async () => {
      const s = ctx.load();
      if (s.seats[c.id] || Object.values(s.seats).some(x => x.worktree === c.worktree && !reportStatus(ctx,x).done)) S.fail('seat-already-active');
      syncRegistry(ctx,{...c,stream:wrapperStream});
      s.seats[c.id] = record; s.candidates[c.stream] = { stream:c.stream,branch:c.branch,sha:c.sha,status:c.sealed?'certifying':'building' }; ctx.save(s);
    });
    const input = `${runId}.input.json`;
    // The input file carries the facts of this launch to the seat runner, the registry snapshot among them: the runner
    // never reads a registry file of its own (run-client.cjs).
    ctx.write(ctx.stateRoot,input,{ contract:c,worktree:wt,prompt:path.join(wt,promptRel),runId,startedAt,registry });
    const wrapper = path.join(__dirname,'../../docs/ops/launch-wrapper.cjs');
    const runner = path.join(__dirname,'run-client.cjs');
    const args = [wrapper,'run','--name',runId,'--stream',wrapperStream,'--owner',c.identity,'--worktree',wt,'--repo',ctx.repo,'--runtime',ctx.stateRoot,'--registry',path.join(ctx.stateRoot,'candidates.md'),'--claims',path.join(ctx.stateRoot,`${runId}.claims.json`),'--pin-files',path.join(wt,promptRel),'--client',c.route.client,'--model',c.route.model,'--role',c.role,...(c.sealed?['--certifier']:[]),'--',process.execPath,runner,ctx.stateRoot,input];
    const code = await new Promise(resolve => {
      const child = spawn(process.execPath,args,{ cwd:ctx.repo,env:{...process.env,PROTOCOL_NO_FULL_SUITE:'1'},windowsHide:true,stdio:['ignore','ignore','ignore'] });
      child.once('error',()=>resolve(null)); child.once('exit',(code,signal)=>resolve(signal?null:code));
    });
    await ctx.transaction('registry',async () => {
      const s = ctx.load(); const seat = s.seats[c.id];
      seat.exitCode = code; seat.endedAt = new Date().toISOString(); seat.status = code===0?'finished':'failed';
      const result = `${runId}.client.json`;
      if (fs.existsSync(ctx.guard(ctx.stateRoot,result))) { const r=ctx.json(ctx.stateRoot,result); if (r.runId===runId) { seat.served=r.served; seat.routeProof=r.routeProof; if (r.failureClass) { seat.failureClass=r.failureClass; if (r.reason) seat.reason=r.reason; } } }
      ctx.save(s);
    });
    const result = reportStatus(ctx,ctx.load().seats[c.id]);
    const completed = ctx.load().seats[c.id];
    try {
      const writer = require('../../.ai/bin/launch-record.cjs');
      require('../assign/launch-route-record.cjs').writeCompletion({ name: runId,
        client: c.route.client, model: c.route.model, effort: c.route.effort,
        ...writer.recordPaths(wt, path.join(wt, promptRel)), head: c.sha,
        startedAt, endedAt: completed.endedAt, role: c.role,
        launchRole: c.sealed ? 'certifier' : 'author',
        exitCode: code === 0 && result.done ? 0 : code || 3,
        failureClass: completed.failureClass || (result.done ? undefined : 'NO_VERDICT'),
        verdict: result.done ? result.verdict : undefined,
        ...completed.routeProof,
      }, { writer });
    } catch (error) {
      const code = String(error?.code || 'UNKNOWN').replace(/[^A-Za-z0-9_]/g, '').slice(0, 40) || 'UNKNOWN';
      console.error(`RECORD-WRITE-FAILED code=${code}`);
    }
    // A seat launched from an assignment appends its outcome to the assignment
    // feedback log even when it failed: a silent catch would lose the line.
    if (assignMeta) require('./assign-bridge.cjs').recordSeatOutcome(ctx,ctx.load().seats[c.id],result,assignMeta);
    if (!result.done || !result.verdict) S.fail(result.reason || 'no-verdict', result.end && { end: { seat: c.id, ...result.end } });
    return result;
  });
  const launch = ()=>S.isMiMoContract(c) ? ctx.mimoTransaction(perform) : perform();
  return pairRun ? launch() : ctx.transaction('operator',launch);
}
async function runPair(ctx,p,dryRun=false,assignMetas=null,snapshot=null) {
  validatePair(p,ctx.workspace);
  for (const c of p.seats) await runSeat(ctx,c,true);
  if (dryRun) return { pair:p.id,seats:p.seats.length };
  // One registry snapshot for the whole pair: every seat of it is checked against and runs with the same bytes.
  const registry = snapshot || hostRegistry(ctx);
  for (const c of p.seats) preflightLaunch(ctx, c, false, registry);
  // The pair identity refusal runs before the operator transaction creates
  // its lock: a refused pair leaves no tombstone in the state root.
  if (ctx.load().pairs[p.id]) S.fail('pair-id-already-used');
  if (!S.launchLocksHeld(ctx)) return S.acquireAll(ctx, {contracts:p.seats,pair:p.id}, locked => runPair(locked,p,false,assignMetas,registry));
  return ctx.transaction('operator',async()=>{
    for (const c of p.seats) preflightLaunch(ctx, c, false, registry);
    const s=ctx.load(); if(s.pairs[p.id]) S.fail('pair-id-already-used');
    s.pairs[p.id]={...p,seats:p.seats.map(c=>c.id),status:'open'}; ctx.save(s);
    ctx.write(ctx.stateRoot,`watch-${p.id}.json`,{seats:p.seats.map(c=>c.id)});
    // One owning operation, isolated seats, separate wrapper claims. Two waves (PROTO-DEC-0252): blind seats
    // (no chain) start simultaneously as before; chained seats start only after every blind seat of this pair
    // has ended, so the reports their contracts name exist and qualify at their launch (a blind seat that
    // finishes first never makes the other blind seat chained - it was built blind and stays blind, F6).
    const runOne=async(c,i)=>{try{return await runSeat(ctx,c,false,p.id,assignMetas?assignMetas[i]:null,registry);}catch(e){return {seat:c.id,reason:e.code||'seat-failed',...(e.end?{end:e.end}:{})};}};
    const results=new Array(p.seats.length);
    for(const wave of [p.seats.map((c,i)=>i).filter(i=>!p.seats[i].chain),p.seats.map((c,i)=>i).filter(i=>p.seats[i].chain)]){
      if(!wave.length)continue;
      const done=await Promise.all(wave.map(i=>runOne(p.seats[i],i)));
      wave.forEach((seatIndex,k)=>{results[seatIndex]=done[k];});
    }
    return {pair:p.id,results};
  });
}
function acceptPair(ctx,pairId) {
  const s=ctx.load(),p=s.pairs[pairId];
  if(!p || p.seats.length<2) S.fail('sealed-pair-required');
  const seats=p.seats.map(id=>s.seats[id]);
  if(seats.some(x=>!x)) S.fail('missing-seat');
  validatePair({id:p.id,stream:p.stream,branch:p.branch,sha:p.sha,seats:seats.map(x=>x.contract)});
  return seats.map(seat=>{
    const r=reportStatus(ctx,seat),c=seat.contract;
    if(!r.done || !['PASS','RECOMMENDATION'].includes(r.verdict)) S.fail('unaccepted-verdict');
    const wt=ctx.guard(ctx.workspace,c.worktree),content=ctx.read(wt,c.report),owner=ownHeader(content,'Receipt-Owner');
    // A textual verdict is insufficient: the independent session must own a current receipt.
    const {spawnSync}=require('node:child_process');
    const v=spawnSync(process.execPath,[path.join(wt,'.ai/bin/protocol-handoff.cjs'),'verify','--owner',owner],{cwd:wt,env:{...process.env,PROTOCOL_NO_FULL_SUITE:'1'},windowsHide:true,stdio:'ignore'});
    const verified = v.status === 0 ? checkOwnerReceipt(wt, owner, { reviewPath: c.report, servedModel: seat.served.servedModel || c.route.model }) : null;
    if(!verified || !verified.ok || !ctx.read(wt,`.ai/worklog/${owner}.md`).includes(c.report)) S.fail('receipt-unverified');
    const reviewHash = require('../../.ai/bin/lib/review-binding.cjs').bindingsOf(verified.evidence.body).find(row => row.path === c.report).sha256;
    return {seat:c.id,worktree:c.worktree,report:c.report,sha:c.sha,verdict:r.verdict,transport:c.route.transport,servedModel:seat.served.servedModel || c.route.model,reviewHash};
  });
}
module.exports={registryDocument,parseRegistry,verifySync,modelKeys,validateContract,validateDraftContract,validatePair,invocation,promptFor,syncRegistry,ownHeader,reportStatus,preflightChain,chainEnrichment,runSeat,runPair,acceptPair,checkWorktree,preflightLaunch,preflightRegistry,preflightNative,reportInCommit,requireCommit,hostRegistry,CLIENTS,ROLES};
