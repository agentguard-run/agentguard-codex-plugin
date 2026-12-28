'use strict';
// One call of Burn's launch decision, for the worker and for a hook that has to answer without it.
const fs = require('node:fs');
const path = require('node:path');
const {runBurnHook} = require('./common.cjs');
function burnPolicyModule(burn) {
  return Object.values(require.cache).find(module => {
    const descriptor = Object.getOwnPropertyDescriptor(module.exports ?? {}, 'loadPolicy');
    return descriptor?.writable === true && descriptor.value === burn.loadPolicy;
  });
}
function invokeBurn(burn, gateway, meta, transcriptPath, mode, options) {
  let decision, output, observationFailed = false;
  const original = gateway.beforeSpawn;
  // Burn's synchronous gateway reads its policy through loadPolicy before
  // reserving or signing. Adapting that one read for this call keeps Burn's
  // real home, ledger and receipt semantics without rewriting the policy
  // file: shadow is forced while this plugin is in shadow, and Burn's
  // once-per-home notice about missing fields stays off stderr, where any
  // write here means a failed observation.
  const policyModule = burnPolicyModule(burn);
  // The worker writes an enforcing policy before the first launch. A hook that writes nothing reads it that way.
  const unset = options?.enforceUnset === true && mode === 'enforce' && !fs.existsSync(path.join(gateway.home, 'burn-policy.json'));
  if ((mode === 'shadow' || unset) && !policyModule) throw new Error('burn_policy_adapter_unavailable');
  const loadPolicy = policyModule?.exports.loadPolicy;
  gateway.beforeSpawn = (...args) => { decision = original.apply(gateway, args); return decision; };
  if (policyModule) policyModule.exports.loadPolicy = (home, loadOptions) => {
    const policy = loadPolicy(home, {...loadOptions, notice: false});
    return mode === 'shadow' ? {...policy, mode: 'shadow'} : unset ? {...policy, mode: 'enforce'} : policy;
  };
  const stderrWrite = process.stderr.write;
  process.stderr.write = () => { observationFailed = true; return true; };
  try { output = runBurnHook(burn, gateway, meta, transcriptPath, options); }
  finally { gateway.beforeSpawn = original; process.stderr.write = stderrWrite; if (policyModule) policyModule.exports.loadPolicy = loadPolicy; }
  return {decision, output, observationFailed};
}
module.exports = {burnPolicyModule, invokeBurn};
