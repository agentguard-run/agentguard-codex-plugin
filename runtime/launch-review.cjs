'use strict';
// What a launch is checked against besides Burn's counts: the depth limit and the helper model budget. The worker and a
// hook that has to answer without it both call this, so the two cannot disagree.
const basePolicy = { id: 'agentguard-codex', name: 'AgentGuard tool policy', scope: { tenantId: 'local' }, version: 1, mode: 'enforce', caps: [] };

async function reviewLaunch({meta, config, mode, sessionTokens, store}) {
  // Launches are reviewed under the plugin's own tool policy, whose tenant is always `local`.
  const actor = {tenantId: 'local', sessionId: meta.sessionId, agentId: meta.agentId ?? meta.sessionId};
  const session = config.sessions?.[meta.sessionId] ?? {};
  const limits = [config.max_depth, session.max_depth].filter(value => value != null);
  const maxDepth = limits.length ? Math.min(...limits) : null;
  const launch = {...(meta.launch ?? {depth: null, source: 'unavailable', callerId: null}), maxDepth,
    depthDecision: maxDepth === null ? 'off' : meta.launch?.depth == null ? 'lineage_unavailable' : meta.launch.depth > maxDepth ? 'over_limit' : 'within_limit',
    modelDecision: 'off', toModel: null, tokenBudget: null, sessionTokens};
  const routing = session.helper_models ?? config.helper_models;
  let routed;
  if (routing?.enabled && !meta.launch?.resumed) {
    const sdk = require('./dependencies.cjs').loadDependency('@agentguard-run/spend');
    if (sdk.HELPER_MODEL_ROUTING_VERSION !== 1) throw new Error('helper_routing_sdk_unavailable');
    routed = await sdk.evaluatePolicy({...basePolicy, mode, requiredCapability: 'read_only',
      helperModelRouting: {enabled: true, tokenBudget: routing.token_budget, helperTypes: routing.helper_types, keepTypes: [...new Set([...(config.helper_models?.keep_types ?? []), ...(routing.keep_types ?? [])])], downgradeTo: routing.model}},
    {scope: actor, provider: meta.host === 'claude-code' ? 'anthropic' : 'openai', model: meta.launch?.fromModel ?? 'inherit',
      inputTokens: 0, outputTokens: 0, capabilityClaim: 'read_only',
      helperLaunch: {kind: 'helper', agentType: meta.launch?.agentType ?? '', sessionTokens}}, store ?? new sdk.InMemorySpendStore());
    launch.tokenBudget = routing.token_budget;
    launch.modelDecision = 'unchanged';
    launch.reason = 'helper_policy_unchanged';
    if (routed.modelResolved !== routed.modelRequested) {
      launch.toModel = routed.modelResolved;
      launch.reason = 'helper_token_budget';
      launch.modelDecision = mode !== 'enforce' ? 'shadow' : meta.launch?.modelRewriteSupported ? 'rewrite' : 'suggestion';
    }
  }
  const reasons = [];
  if (launch.depthDecision === 'over_limit') reasons.push(`AgentGuard: a ${launch.callerType ?? 'helper'} agent (${launch.callerId ?? 'unknown'}) tried to launch another agent at depth ${launch.depth}. Your depth limit is ${maxDepth}.`);
  if (launch.modelDecision === 'suggestion') reasons.push(`AgentGuard: Helper ${meta.launch?.agentType} passed your ${launch.tokenBudget} token budget (${sessionTokens} recorded). Choose ${launch.toModel} for this helper. This host has no verified per-launch model override.`);
  return {launch, routed, routing, reasons};
}
module.exports = {basePolicy, reviewLaunch};
