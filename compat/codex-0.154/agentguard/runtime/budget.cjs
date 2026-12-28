'use strict';
const {readPolicy} = require('./policy-file.cjs');
// Both gates answer by themselves within a few seconds; the rest of their limit is room for a machine that is slow to
// start or schedule them. A host runs the call when a hook passes its limit.
const HOST_LIMIT_MS = Object.freeze({burn: 15000, spend: 15000, receipt: 2000});
// The ordinary wait for the worker keeps to the shortest limit, whatever room a gate has.
const HOST_TIMEOUT_MS = HOST_LIMIT_MS.receipt;
// What a hook keeps back for its own answer. A launch may first wait for Burn's lock.
const RESERVE_MS = Object.freeze({burn: 9500, spend: 5000, receipt: 100});
const DEFAULT_WARM_MS = 250;
const MIN_WARM_MS = 250;
const MAX_WARM_MS = HOST_TIMEOUT_MS - 100;
const COLD_MS = 1500;
const LAUNCH_MS = 1500;
const coldBudget = gate => gate === 'spend' ? 3000 : COLD_MS;

function normalizeBudget(value, gate) {
  // Older presets copied 250 from the packaged policy even when nobody chose it.
  if (gate === 'spend') return Number.isSafeInteger(value) && value > 250 ? Math.min(value, 3500) : 1500;
  return Number.isSafeInteger(value) && value > 0
    ? Math.min(Math.max(value, MIN_WARM_MS), MAX_WARM_MS) : DEFAULT_WARM_MS;
}
function warmBudget(data, gate) {
  try { return normalizeBudget(readPolicy(data).policy.hookBudgetMs, gate); }
  catch { return normalizeBudget(undefined, gate); }
}
// Absolute time, including the part of the host limit already spent in Node.
function hookDeadline(gate, startedAt, now, budget) {
  return Math.min(now + budget, startedAt + HOST_LIMIT_MS[gate] - RESERVE_MS[gate]);
}
module.exports = {DEFAULT_WARM_MS, MIN_WARM_MS, COLD_MS, LAUNCH_MS, HOST_TIMEOUT_MS, MAX_WARM_MS,
  HOST_LIMIT_MS, normalizeBudget, warmBudget, coldBudget, hookDeadline};
