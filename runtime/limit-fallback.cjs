'use strict';
// Limits a hook checks when the worker did not answer. One rule: an answer the hook can know exactly is given. Where it
// cannot, and a limit that stops calls applies, the caller asks the person (Claude Code) or holds the call (Codex).
// The hook never keeps a second set of totals: it reads what the worker saved and changes nothing there.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {claudeCursorFile, claudeUsage, locations} = require('./common.cjs');
const LOCK_WAIT_MS = 2000, MAX_UNREAD_BYTES = 64 * 1024 * 1024;
const TEXT = Object.freeze({
  spending_cap: 'AgentGuard could not check your spending cap for this priced call.',
  team_cap: "AgentGuard could not check the team's shared spending cap for this priced call.",
  launch_limits: 'AgentGuard could not check your sub-agent limits for this launch.',
  agent_send: 'This is a message to another agent, and AgentGuard could not check who last messaged this session.',
});

// A priced call against the spending caps, without the totals the worker holds: over a cap by itself (`over`), or
// under a cap whose total only the worker knows (`unchecked`).
function capCheck(caps, actor, unitCostCents) {
  const none = {over: null, unchecked: false};
  if (!(unitCostCents > 0)) return none;
  const mine = caps.filter(cap => !Object.entries(cap.selector ?? {}).some(([key, value]) => actor[key] !== value));
  const over = cap => unitCostCents > cap.amountCents;
  // The worker takes the first session cap this call passes, whatever its action, and stops only for `block`.
  if (mine.find(cap => cap.window === 'per_session' && cap.action !== 'allow' && over(cap))?.action === 'block') return {over: 'cap:per_session', unchecked: false};
  const stops = mine.filter(cap => cap.action === 'block');
  if (stops.some(cap => cap.window !== 'per_session' && over(cap))) return {over: 'spend_or_capability_policy_blocked', unchecked: false};
  return {over: null, unchecked: stops.some(cap => cap.window !== 'per_call')};
}

// The windows a priced call is charged in, by the caps that apply to it now.
const DURATIONS = {per_minute: 60000, per_hour: 3600000, per_day: 86400000, per_month: 2592000000};
const startWindow = (window, now = Date.now()) => Math.floor(now / DURATIONS[window]) * DURATIONS[window];
function chargeWindows(caps, actor, now) {
  const {buildScopeKey} = require('./dependencies.cjs').loadDependency('@agentguard-run/spend'), windows = new Map();
  for (const cap of caps) {
    if (['per_call', 'per_session'].includes(cap.window) || Object.entries(cap.selector ?? {}).some(([key, value]) => actor[key] !== value)) continue;
    const scopeKey = buildScopeKey({tenantId: actor.tenantId, ...cap.selector});
    windows.set(`${scopeKey}:${cap.window}`, {scopeKey, window: cap.window, windowStart: startWindow(cap.window, now)});
  }
  return [...windows.values()];
}

// The team's shared caps by the worker's own rules, from the cache it saved.
function teamCheck(meta, unitCostCents) {
  const none = {block: false, kind: null, windowResetsAt: null, unchecked: false};
  try {
    const {teamHolder, readHeld, decide} = require('./team-caps-status.cjs'), {data} = locations(), now = Date.now();
    const {policy} = require('./policy-file.cjs').readPolicy(data), holder = teamHolder({data, sessionId: meta.sessionId, policy, now});
    const state = holder && readHeld(data, holder.key, now);
    if (!state || state.stopped) return none;
    const {tokens, usd_cents: cents} = state.kinds, spends = unitCostCents > 0;
    if (decide(tokens, 1, now) === 'block') return {...none, block: true, kind: 'tokens', windowResetsAt: tokens.reached_until};
    const verdict = spends ? decide(cents, unitCostCents, now) : 'none';
    if (verdict === 'block') return {...none, block: true, kind: 'usd_cents', windowResetsAt: cents.reached_until};
    // Short of allowance while the server cannot be reached, the worker lets the call run.
    return {...none, unchecked: cents.capped === true && (verdict === 'allow' || verdict === 'short' && !state.unavailable)};
  } catch { return none; }
}

// Burn waits up to eight seconds for its lock at each step of a launch, longer than this hook has. It calls
// recoverIfStale on every failed try, so the wait ends there: when one holder has kept the lock for two seconds (a frozen
// worker), or at the hook's own end. A lock that changes hands is only busy. Once given up, no later step waits again.
function endLockWait(store, {stuckMs = LOCK_WAIT_MS, until = Date.now() + 9000} = {}) {
  const {acquire, recoverIfStale} = store;
  let holder, since, over = false;
  store.acquire = function () { since = undefined; return acquire.call(this); };
  store.recoverIfStale = function () {
    const now = Date.now(), nonce = this.readOwnerAt(this.lockDir)?.nonce ?? null;
    if (since === undefined || nonce !== holder) { holder = nonce; since = now; }
    over ||= now >= until || now - since >= stuckMs;
    if (over) throw new Error('burn_lock_wait_ended');
    return recoverIfStale.call(this);
  };
}
// The transcript to read usage from: null when far more of it is unread than a hook has time for, undefined when there is none.
// The saved counts still decide on the launch itself. A helper's token budget could not be checked then.
function readable(meta, transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return undefined;
  try {
    const size = meta.host === 'claude-code' ? require('./work-receipt.cjs').transcriptBytes(transcriptPath) : fs.statSync(transcriptPath).size;
    if (size <= MAX_UNREAD_BYTES) return transcriptPath;
    if (meta.host !== 'claude-code') return null;
    let read = 0;
    try { read = JSON.parse(fs.readFileSync(claudeCursorFile(meta.sessionId, transcriptPath).file, 'utf8')).cursor.offset; } catch { /* Never read. */ }
    return fs.statSync(transcriptPath).size - read <= MAX_UNREAD_BYTES ? transcriptPath : null;
  } catch { return undefined; }
}
// The worker counts a Codex launch as started the moment it admits it. One it admitted before it went silent runs.
function alreadyAdmitted(gateway, meta) {
  if (meta.host === 'claude-code') return false;
  try { return JSON.parse(fs.readFileSync(gateway.file(meta.sessionId), 'utf8')).seenEvents.includes(`codex:start:${meta.toolUseId}`); }
  catch { return false; }
}
// Burn's own decision, from Burn's own store and under its lock, so a launch admitted here is counted there.
function burnLaunch(meta, transcriptPath, mode, options = {}) {
  const unchecked = {unchecked: true, output: {}, sessionTokens: null, receiptId: null};
  const home = process.env.AGENTGUARD_HOME || path.join(os.homedir(), '.agentguard');
  // A Burn policy that only watches stops no launch, so there is no limit to ask about. A helper's own budget is another matter.
  const uncounted = burn => {
    try { if (fs.existsSync(path.join(home, 'burn-policy.json')) && burn.loadPolicy(home, {notice: false}).mode !== 'enforce') return {...unchecked, unchecked: false, usageUnread: true}; } catch { /* Not known. */ }
    return unchecked;
  };
  let burn;
  try {
    burn = require('./dependencies.cjs').loadDependency('@agentguard-run/burn');
    const gateway = new burn.Gateway(home, options.external ? {sign: false} : undefined);
    endLockWait(gateway.store, options);
    const file = readable(meta, transcriptPath), usageUnread = file === null;
    const tokens = () => require('./launch-policy.cjs').observedTokens(gateway.peek(meta.sessionId));
    // On Claude Code, Burn installed on its own decides on this launch in its own hook. A helper's budget still needs the usage.
    if (options.external) { if (file) claudeUsage(burn, gateway, meta, file); return {unchecked: false, usageUnread, output: {}, sessionTokens: tokens(), receiptId: null}; }
    if (alreadyAdmitted(gateway, meta)) return {unchecked: false, output: {}, sessionTokens: tokens(), receiptId: null};
    const {decision, output} = require('./burn-call.cjs').invokeBurn(burn, gateway, meta, file ?? undefined, mode, {advisory: false, enforceUnset: true});
    if (!decision || decision.failedClosed) return uncounted(burn);
    return {unchecked: false, usageUnread, output, sessionTokens: tokens(), receiptId: decision.receipt?.receiptId ?? decision.decisionId ?? null};
  } catch { return burn ? uncounted(burn) : unchecked; }
}
module.exports = {TEXT, capCheck, chargeWindows, startWindow, teamCheck, endLockWait, readable, burnLaunch};
