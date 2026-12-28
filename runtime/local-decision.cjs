'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {minimumCapability, allow, deny, stopDeny, ask, locations, SPAWN, ownerCommandPrefix} = require('./common.cjs');
const origin = require('./untrusted-origin.cjs');
const {guardResult} = require('./guard-pack.cjs');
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
function originHold(meta, config, capability, {categories, evidence} = {}) {
  const current = origin.settings(config);
  if (current.action === 'off') return null;
  const state = origin.readState(locations().data, meta.sessionId);
  if (!state.tainted && origin.change(state, origin.cleanEvidence(evidence)) !== 'taint') return null;
  const held = origin.matched(current, {categories, capability});
  return held.length ? {action: current.action, tool: state.originTool ?? null, categories: held} : null;
}
function spendFallback(meta, seen) {
  if (SPAWN.has(meta.toolName)) return admit();
  if (meta.commandScanFailed) return guardFallback(meta);
  let state;
  try { state = require('./policy-state.cjs').policyState(locations().data, meta.sessionId); }
  catch { return guardFallback(meta); }
  try {
    const {policyMode} = require('./policy-state.cjs'), hookMode = policyMode(state.config, state.license);
    return {...policyFallback(meta, state, hookMode, seen), hookMode};
  }
  catch { return {...guardFallback(meta), cause: 'hook_internal_error'}; }
}
function policyFallback(meta, {config, license}, mode, seen) {
  const {reason, command, askRule, guard, overrideAttempt, capability, requiredCapability} = localDecision(meta, {config, mode});
  let hold = null;
  const said = answer => ({...answer, hookRules: ruleActions(guard), hookCategories: hold?.categories});
  if (mode !== 'enforce') return said(admit(guard));
  // Only the winning rule can be approved. A stricter list or tier still wins.
  const approval = command?.allowOnce && reason === `command_rule:${command.id}` ? command.id : !reason && askRule;
  const unchecked = 'AgentGuard could not check for an approval, so this call is held.';
  hold = reason ? null : originHold(meta, config, capability, seen);
  if (hold?.action === 'block') {
    const prefix = ownerCommandPrefix({data: locations().data, host: meta.host});
    return said(refuse(origin.REASON, meta.host === 'claude-code' ? origin.originClaudeBlockText(hold.tool, prefix) : origin.originCodexBlockText(hold.tool, prefix), stopDeny));
  }
  // A call below the capability its own tool rule requires is refused whatever the person would answer.
  const below = !reason && requiredCapability && tiers.indexOf(capability) < tiers.indexOf(requiredCapability) ? 'spend_or_capability_policy_blocked' : null;
  // Claude Code asks the person itself, so the question needs no worker.
  if (!reason && !below && (askRule || hold) && meta.host === 'claude-code') {
    return said({output: {...ask([askRule ? `${askRuleLead(askRule)} Allow this one call in the permission prompt.` : null, hold ? origin.originAskText(hold.tool) : null].filter(Boolean).join(' ')), ...(guard.warning ? {systemMessage: guard.message} : {})},
      asked: 'approval_asked:' + (askRule ?? origin.REASON)});
  }
  if (approval && !(below && meta.host === 'claude-code')) return said(refuse('approval_unchecked:' + approval, unchecked));
  if (hold && !(below && meta.host === 'claude-code')) return said(refuse('approval_unchecked:' + origin.REASON, `${origin.originAskText(hold.tool)} ${unchecked}`));
  if (!reason && !below) return said(admit(guard));
  if (reason && reason === overrideAttempt) return said(refuse(reason, overrideRefusal(meta.host), stopDeny));
  const reasons = [reason ?? below, ...guardReasons(guard), ...scanReasons(meta)];
  if (license.reason) reasons.unshift(license.reason);
  return said(refuse(guard.stop && reason === guard.message ? 'guard_pack' : reason ?? below,
    reasons.join('; ') + builtInExplanation(meta, reason)));
}
module.exports = {localDecision, failureGuard, askRuleLead, burnEnforcing, overrideRefusal, guardReasons, scanReasons, builtInExplanation, spendFallback};
