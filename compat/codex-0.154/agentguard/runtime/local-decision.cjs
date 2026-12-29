'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {minimumCapability, allow, deny, stopDeny, ask, locations, SPAWN, ownerCommandPrefix, commandHold, unscannedHold} = require('./common.cjs');
const origin = require('./untrusted-origin.cjs');
const {guardResult} = require('./guard-pack.cjs');
const limits = require('./limit-fallback.cjs');
const loadBurn = () => require('./dependencies.cjs').loadDependency('@agentguard-run/burn');
const tiers = ['read_only', 'data_write', 'payment_initiate', 'payment_execute'];
const matches = (patterns, name) => (patterns ?? []).some(pattern => new RegExp(pattern, 'i').test(name));
const BUILT_IN = {plugin_state: 'AgentGuard protects its own policy, approval and worker files.', policy_cli: 'Policy changes and approvals belong to the operator, in the operator\'s own terminal.'};
// What the agent is told when it tries to lift a Burn STOP itself. Claude Code
// gets Burn's own words (a command typed with ! runs in the person's shell and
// never reaches a hook); Codex has no such prefix, so the person uses a terminal.
function overrideRefusal(host) {
  const burn = loadBurn();
  return host === 'claude-code' ? burn.AGENT_OVERRIDE_REASON
    : `AgentGuard: overrides come from the person, not the agent. Ask them to run it themselves in a terminal:\n${burn.OVERRIDE_COMMAND}`;
}
// The Burn gate enforces when this plugin enforces and Burn's policy is in
// enforce mode. With no policy file yet, the first gated spawn writes one in
// enforce mode, so the gate is already enforcing.
function burnEnforcing(mode) {
  if (mode !== 'enforce') return false;
  const home = process.env.AGENTGUARD_HOME || path.join(os.homedir(), '.agentguard');
  if (!fs.existsSync(path.join(home, 'burn-policy.json'))) return true;
  return loadBurn().loadPolicy(home, {notice: false}).mode === 'enforce';
}

function scanGuard(meta, rules, mode) {
  return guardResult(meta.guardRuleIds ?? [], rules, mode, meta.guardScanReason === 'guard_branch_unknown' ? ['GP003', 'GP004'] : []);
}
function failureGuard(meta) {
  return scanGuard(meta, {}, meta.gate === 'receipt' ? 'shadow' : 'enforce');
}
function commandScanNeedsHold(mode, scan, definiteStop) {
  return mode === 'enforce' && commandHold(scan) && !definiteStop;
}
// Validate the scan before looking at the file that controls Burn overrides.
function localDecision(meta, {config, mode, burnActive}) {
  require('./page-guard.cjs').validate(meta.pageGuard, config.guardPack);
  const guard = scanGuard(meta, config.guardPack, mode);
  if (meta.builtInStop !== undefined && !Object.hasOwn(BUILT_IN, meta.builtInStop)) throw new Error('built_in_stop_invalid');
  if (meta.burnOverride !== undefined && !['command', 'file'].includes(meta.burnOverride)) throw new Error('burn_override_invalid');
  const override = meta.burnOverride !== undefined && mode === 'enforce' && (burnActive ?? burnEnforcing(mode));
  return decide(meta, {config, guard, override});
}

function decide(meta, {config, guard, override}) {
  const session = config.sessions?.[meta.sessionId] ?? {};
  // The agent cannot lift a Burn STOP itself while the Burn gate enforces:
  // running resume, shadow or calibrate, or writing Burn's override or policy
  // file, is refused and the agent is told to ask the person.
  const overrideAttempt = override ? `burn_override:${meta.burnOverride}` : undefined;
  const match = /^mcp__(.+?)__(.+)$/.exec(meta.toolName);
  const provider = match?.[1] ?? meta.host, model = match?.[2] ?? meta.toolName;
  let capability = minimumCapability(meta.toolName);
  const payment = new RegExp(config.paymentPattern ?? require('./policy-schema.cjs').DEFAULT_PAYMENT_PATTERN, 'i').test(`${provider} ${model}`);
  if (payment) capability = 'payment_initiate';
  const minimumClassification = capability;
  let unitCostCents = 0, requiredCapability;
  for (const rule of config.toolRules ?? []) if (new RegExp(rule.pattern, 'i').test(meta.toolName)) {
    capability = rule.capability ?? capability; unitCostCents = rule.unitCostCents ?? unitCostCents;
    requiredCapability = rule.requiredCapability ?? requiredCapability;
  }
  if (tiers.indexOf(capability) < tiers.indexOf(minimumClassification)) capability = minimumClassification;
  const command = require('./command-policy.cjs').commandResult(config, meta);
  // The built-in stop is not a configurable rule: no layer can turn it off.
  let reason = guard.stop ? guard.message : overrideAttempt ?? (meta.builtInStop ? `built_in:${meta.builtInStop}` : command?.action === 'block' ? `command_rule:${command.id}` : undefined);
  for (const scope of [config, session]) {
    const allowlists = scope.allowedToolGroups ?? (scope.allowedTools === undefined ? [] : [scope.allowedTools]);
    if (allowlists.some(patterns => !matches(patterns, meta.toolName))) reason = 'tool_not_allowlisted';
    if (matches(scope.deniedTools, meta.toolName)) reason = 'tool_denied';
    if (matches(scope.ethicalWall, meta.toolName)) reason = 'ethical_wall';
    if (scope.maxCapability && tiers.indexOf(capability) > tiers.indexOf(scope.maxCapability)) reason = 'capability_tier_exceeded';
  }
  const askRule = guard.ask ? 'GP020' : command?.action === 'ask' ? command.id : null;
  return {reason, command, askRule, guard, overrideAttempt, provider, model, capability, unitCostCents, requiredCapability};
}

// Who a call is charged to, and the caps in force for it. The worker and the fallback read both here.
function callActor(config, meta, provider) {
  const session = config.sessions?.[meta.sessionId] ?? {}, taskId = session.matterId ?? config.defaultMatterId;
  return {tenantId: config.tenantId ?? 'local', sessionId: meta.sessionId, agentId: meta.agentId ?? session.agentId ?? meta.sessionId, ...(taskId ? {taskId} : {}), provider};
}
function activeCaps(config, meta) {
  const session = config.sessions?.[meta.sessionId] ?? {};
  return [...(config.caps ?? []), ...(session.caps ?? []).map(cap => ({...cap, selector: {...cap.selector, sessionId: meta.sessionId}}))]
    .map(cap => ({...cap, action: cap.action ?? 'block'}));
}
function teamCapText(team) {
  const what = team.kind === 'usd_cents' ? 'priced tool calls' : 'tokens';
  return `AgentGuard: the team's shared cap on ${what} is reached${team.windowResetsAt ? ` until ${team.windowResetsAt}` : ''}. The owner sets it in the dashboard.`;
}
function guardReasons(guard) {
  return guard.matches.filter(item => item.action !== 'off').map(item => `guard_pack:${item.id}:${item.action}`);
}
function scanReasons(meta) {
  const reasons = [];
  if (meta.guardScanReason) reasons.push(`guard_scan:${meta.guardScanReason}`);
  if (meta.commandScanIncomplete) reasons.push('scan_incomplete');
  if (meta.pageGuard?.errors) reasons.push('page_guard:fail_open');
  if (meta.pageGuard?.skippedFiles) reasons.push('page_guard:over_size_limit');
  return reasons;
}
function builtInExplanation(meta, reason) {
  return meta.builtInStop && reason === `built_in:${meta.builtInStop}` ? ` ${BUILT_IN[meta.builtInStop]}` : '';
}

const ending = "AgentGuard's worker did not answer.";
function refuse(hookReason, text, render = deny) {
  // Reserve the ending even when the worker's usual text fills the entire envelope.
  // Burn's refusal ends with a command to copy, so the ending gets a line of its own there.
  const suffix = (render === deny ? ' ' : '\n') + ending;
  const output = render(text);
  const hook = output.hookSpecificOutput;
  hook.permissionDecisionReason = hook.permissionDecisionReason.slice(0, (render === deny ? 2000 : 4000) - suffix.length) + suffix;
  return {output, hookReason};
}
function admit(guard) {
  return {output: {...allow(), ...(guard?.warning ? {systemMessage: guard.message} : {})}};
}
// What each matched rule was set to when the hook answered, for the row the worker signs later.
const ruleActions = guard => guard.matches.length ? Object.fromEntries(guard.matches.map(({id, action}) => [id, action])) : undefined;
function guardFallback(meta) {
  const guard = failureGuard(meta);
  return {...(guard.stop ? refuse('guard_pack', guard.message) : admit(guard)), hookMode: 'enforce', hookRules: ruleActions(guard)};
}
function askRuleLead(ruleId) {
  return ruleId === 'network' ? 'AgentGuard network (shell and connector calls) requires your approval.' : `AgentGuard ${ruleId} requires your approval.`;
}
// A session marked by another agent's message, from the mark on disk and what this hook just read. Only the worker
// clears a mark: it knows whether the newest prompt is the one that carried the message.
function originHold(meta, config, call, evidence) {
  const current = origin.settings(config);
  if (current.action === 'off') return null;
  const state = origin.readState(locations().data, meta.sessionId);
  if (!state.tainted && origin.change(state, origin.cleanEvidence(evidence)) !== 'taint') return null;
  const held = origin.matched(current, call);
  return held.length ? {action: current.action, tool: state.originTool ?? null, categories: held} : null;
}
// Only the worker knows which agent last messaged this session, so every message to another agent is put to the person.
function sendHold(meta, config, evidence) {
  const current = origin.settings(config);
  if (current.action === 'off' || !origin.cleanEvidence(evidence)?.send) return null;
  return {block: current.action === 'block' && origin.readState(locations().data, meta.sessionId).tainted};
}
// A message that arrived while the worker was silent still marks the session: the worker never sees that request again.
function saveMark(meta, evidence) {
  const data = locations().data;
  let config = {};
  try { ({config} = require('./policy-state.cjs').policyState(data, meta.sessionId)); } catch { /* The defaults decide what is inbound. */ }
  const current = origin.settings(config);
  if (current.action === 'off') return false;
  const found = origin.cleanEvidence(evidence) ?? {};
  if (meta.gate === 'receipt') {
    const ran = meta.success !== false;
    found.inbound = ran && origin.inboundTool(current, meta.toolName); found.inboundPath = ran && found.inboundPath === true;
  }
  if (origin.change(origin.readState(data, meta.sessionId), found) !== 'taint') return false;
  const originTool = found.promptMatch ? origin.PROMPT_TOOL : found.inbound || found.inboundPath || found.marker ? meta.toolName
    : found.transcriptKind === 'peer' ? origin.PEER_TOOL : origin.TRANSCRIPT_TOOL;
  origin.writeState(data, meta.sessionId, {tainted: true, since: new Date().toISOString(), originTool, delegationEntryHash: null, requester: found.requester ?? found.peer});
  return true;
}
function originBlock(meta, tool) {
  const prefix = ownerCommandPrefix({data: locations().data, host: meta.host});
  return refuse(origin.REASON, meta.host === 'claude-code' ? origin.originClaudeBlockText(tool, prefix) : origin.originCodexBlockText(tool, prefix), stopDeny);
}
function diskPolicy(meta) {
  const {policyState, policyMode} = require('./policy-state.cjs');
  const state = policyState(locations().data, meta.sessionId);
  return {...state, mode: policyMode(state.config, state.license)};
}
function unscannedFallback(meta, reason, digestKeyFault) {
  try { if (diskPolicy(meta).mode === 'enforce') return unscannedHold(meta, reason, digestKeyFault); }
  catch { /* Unreadable policy uses shadow. */ }
  return admit();
}
function spendFallback(meta, seen) {
  if (SPAWN.has(meta.toolName)) return admit();
  const hold = seen?.commandScanHold ?? meta.commandScanHold;
  if (meta.commandScanFailed && !commandHold(hold)) return guardFallback(meta);
  let state;
  try { state = require('./policy-state.cjs').policyState(locations().data, meta.sessionId); }
  catch { return guardFallback(meta); }
  try {
    const {policyMode} = require('./policy-state.cjs'), hookMode = policyMode(state.config, state.license);
    if (meta.commandScanFailed) {
      return commandScanNeedsHold(hookMode, hold, failureGuard(meta).stop) ? {...unscannedHold(meta, hold), cause: hold} : guardFallback(meta);
    }
    return {...policyFallback(meta, state, hookMode, seen, hold), hookMode,
      ...(commandHold(hold) && hookMode === 'shadow' ? {commandScanHoldConsidered: meta.requestId} : {})};
  }
  catch { return {...guardFallback(meta), cause: 'hook_internal_error'}; }
}
function priced(caps, actor, cents) {
  let windows = [];
  try { windows = limits.chargeWindows(caps, actor); } catch { /* The call still counts toward the session. */ }
  return {cents, actor, windows};
}
function policyFallback(meta, {config, license}, mode, seen, scan) {
  const local = localDecision(meta, {config, mode});
  const {command, askRule, guard, overrideAttempt, capability, requiredCapability, unitCostCents} = local;
  let {reason} = local, hold = null;
  const applied = activeCaps(config, meta), actor = callActor(config, meta, local.provider);
  // A priced call that runs, or that the person is asked about, is charged when the worker records it, by the policy of this moment.
  const said = answer => ({...answer, hookRules: ruleActions(guard), hookCategories: hold?.categories, ...(!answer.hookReason && unitCostCents ? {hookCharge: priced(applied, actor, unitCostCents)} : {})});
  if (mode !== 'enforce') return said(admit(guard));
  const claude = meta.host === 'claude-code';
  hold = reason ? null : originHold(meta, config, {categories: seen?.categories, capability}, seen?.evidence);
  const send = reason ? null : sendHold(meta, config, seen?.evidence);
  if (hold?.action === 'block' || send?.block) return said(originBlock(meta, hold?.tool ?? origin.readState(locations().data, meta.sessionId).originTool));
  const caps = limits.capCheck(applied, actor, unitCostCents);
  const team = limits.teamCheck(meta, unitCostCents);
  if (caps.over === 'cap:per_session') reason ||= caps.over;
  if (team.block) reason ||= 'team_cap_reached';
  // Only the winning rule can be approved. A stricter list or tier still wins.
  const approval = command?.allowOnce && reason === `command_rule:${command.id}` ? command.id : !reason && askRule;
  const unchecked = 'AgentGuard could not check for an approval, so this call is held.';
  // A call below the capability its own tool rule requires, or over a cap by itself, is refused whatever the person would answer.
  const below = !reason && (caps.over || requiredCapability && tiers.indexOf(capability) < tiers.indexOf(requiredCapability)) ? 'spend_or_capability_policy_blocked' : null;
  // What only the worker could have checked, in the order the person reads it.
  const open = reason || below ? [] : [send ? origin.SEND_REASON : null, caps.unchecked ? 'spending_cap' : null, team.unchecked ? 'team_cap' : null].filter(Boolean);
  // Claude Code asks the person itself, so the question needs no worker.
  if (!reason && !below && (askRule || hold || open.length) && claude) {
    return said({output: {...ask([askRule ? `${askRuleLead(askRule)} Allow this one call in the permission prompt.` : null, hold ? origin.originAskText(hold.tool) : null,
      ...open.map(id => limits.TEXT[id]), !askRule && !hold ? 'Allow this one call?' : null].filter(Boolean).join(' ')), ...(guard.warning ? {systemMessage: guard.message} : {})},
      asked: 'approval_asked:' + (askRule ?? (hold ? origin.REASON : open[0]))});
  }
  if (approval && !(below && claude)) return said(refuse('approval_unchecked:' + approval, unchecked));
  if (hold && !reason && !(below && claude)) return said(refuse('approval_unchecked:' + origin.REASON, `${origin.originAskText(hold.tool)} ${unchecked}`));
  if (open.length) return said(refuse('approval_unchecked:' + open[0], [...open.map(id => limits.TEXT[id]), 'This call is held.'].join(' ')));
  if (!reason && !below) {
    if (commandScanNeedsHold(mode, scan)) return {...unscannedHold(meta, scan), cause: scan};
    return said(admit(guard));
  }
  if (reason && reason === overrideAttempt) return said(refuse(reason, overrideRefusal(meta.host), stopDeny));
  const reasons = [reason ?? below, ...guardReasons(guard), ...scanReasons(meta)];
  if (license.reason) reasons.unshift(license.reason);
  return said(refuse(guard.stop && reason === guard.message ? 'guard_pack' : reason ?? below,
    reasons.join('; ') + (reason === 'team_cap_reached' ? ` ${teamCapText(team)}` : builtInExplanation(meta, reason))));
}
// A sub-agent launch without the worker. Burn decides from its own store; depth, a helper's budget and a launch another
// agent's message asked for go through the worker's own checks.
const ASKING_MODES = new Set(['default', 'manual', 'acceptEdits', 'auto', 'plan']);
async function launchFallback(meta, seen, {transcriptPath, workingDirectory, ...wait} = {}) {
  const {policyState, policyMode} = require('./policy-state.cjs');
  let state;
  try { state = policyState(locations().data, meta.sessionId); } catch { return guardFallback(meta); }
  const {config, license} = state, mode = policyMode(config, license);
  const guard = scanGuard(meta, config.guardPack, mode);
  let hold = null, receiptId = null;
  const said = answer => ({...answer, hookMode: mode, hookRules: ruleActions(guard), hookCategories: hold?.categories, ...(receiptId ? {hookBurnReceipt: receiptId} : {})});
  if (mode !== 'enforce') return said(admit(guard));
  if (guard.stop) return said(refuse('guard_pack', guard.message));
  const team = limits.teamCheck(meta, 0);
  if (team.block) return said(refuse('team_cap_reached', teamCapText(team)));
  const counted = limits.burnLaunch(meta, transcriptPath, mode, {...wait, external: require('./common.cjs').matchingExternalBurn(meta, workingDirectory)});
  receiptId = counted.receiptId;
  const {permissionDecision: verdict, permissionDecisionReason: burnText} = counted.output.hookSpecificOutput ?? {};
  if (verdict === 'deny') return said(refuse('burn_stop', burnText, stopDeny));
  hold = originHold(meta, config, {launch: true}, seen?.evidence);
  if (hold?.action === 'block') return said(originBlock(meta, hold.tool));
  const {launch, reasons, routing} = await require('./launch-review.cjs').reviewLaunch({meta, config, mode, sessionTokens: counted.sessionTokens});
  const unchecked = counted.unchecked || counted.usageUnread && routing?.enabled === true && !meta.launch?.resumed;
  const id = verdict === 'ask' ? 'burn_stop' : unchecked ? 'launch_limits' : launch.depthDecision === 'over_limit' ? 'max_depth' : hold ? origin.REASON : 'helper_model';
  const why = [unchecked ? limits.TEXT.launch_limits : null, ...reasons, hold ? origin.originAskText(hold.tool) : null].filter(Boolean);
  if (verdict !== 'ask' && !why.length) {
    const {output} = admit(guard), messages = [counted.output.systemMessage, output.systemMessage].filter(Boolean);
    return said({output: {...output, ...(messages.length ? {systemMessage: messages.join(' ').replace(/[\r\n]+/g, ' ')} : {})}});
  }
  if (meta.host === 'claude-code' && (verdict === 'ask' || ASKING_MODES.has(meta.permissionMode))) {
    return said({output: ask([burnText, ...(why.length ? [why.join(' '), 'Allow this one launch? If you say no, nothing starts.'] : [])].filter(Boolean).join('\n')), asked: 'approval_asked:' + id});
  }
  return said(refuse('approval_unchecked:' + id, `${why.join(' ')} This launch is held.`));
}
module.exports = {localDecision, failureGuard, commandScanNeedsHold, unscannedFallback, askRuleLead, burnEnforcing, overrideRefusal, guardReasons, scanReasons, builtInExplanation, spendFallback, launchFallback, saveMark, callActor, activeCaps, teamCapText};
