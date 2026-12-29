'use strict';
// Gate decisions are offline. Session startup and seat renewal own licensing I/O.
process.env.AGENTGUARD_NO_BEACON = '1';
process.env.AGENTGUARD_TELEMETRY = '0';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const sdk = require('./dependencies.cjs').loadDependency('@agentguard-run/spend');
const burn = require('./dependencies.cjs').loadDependency('@agentguard-run/burn');
const { OwnedLogStore } = require('./owned-log.cjs');
const {readSessionLicense} = require('./license.cjs');
const {guardResult, RULES} = require('./guard-pack.cjs');
const {localDecision, failureGuard, commandScanNeedsHold, askRuleLead, overrideRefusal, guardReasons, scanReasons, builtInExplanation, callActor, activeCaps, teamCapText} = require('./local-decision.cjs');
const {policyState, policyMode} = require('./policy-state.cjs');
const {notifyStop} = require('./notify-stop.cjs');
const { QUEUE_FORMAT, locations, allow, deny, stopDeny, SPAWN, hostContext, matchingExternalBurn, outcomeFlow, identifier, OWNER_FALLBACK, ownerCommandPrefix, claudeUsage, claudeCursorFile, readsSubagents, flushClaudeCursors, unscannedReason, unscannedHold, commandHold } = require('./common.cjs');
// Reading a session for Burn (its tokens, its sub-agents, Burn's pace notes) costs time in proportion to the
// session. Burn normally waits 250 ms for a running worker. A session whose reading takes longer than
// SLOW_READ_MS, or one this worker has not read yet whose transcripts are larger than SLOW_SESSION_BYTES, is read
// after an ordinary call is answered, and no sooner after its last read than READ_GAP_FACTOR times what that
// read took, so reading takes at most a few percent of the worker's time. A launch is still read before its
// decision. Measured Nov 26 2026: 455 to 735 ms a call for a session with 363 sub-agents and 70,000 turns.
// The gap is never longer than gapMaxMs, so the counts a person sees are at most that old.
// A read waits for a quiet moment: quietMs with no call arriving. A call is two gates at once and then its
// receipt, all answered one after the other; a read started the instant one of them is answered sits on top of
// the others (0.7.5 did that: the burn gate was answered and the same call's spend gate timed out behind the
// read, 9 times in 14 with calls sixteen seconds apart). A session whose calls never pause is still read:
// a read is not put off for more than maxPostponeMs.
const READ_LIMITS = Object.freeze({slowReadMs: 40, slowSessionBytes: 8 * 1024 * 1024, gapFactor: 25, gapMinMs: 1000, gapMaxMs: 120000, quietMs: 2000, maxPostponeMs: 30000});
const MAX_READ_STATES = 512;
const readGap = (lastMs, limits = READ_LIMITS) => Math.min(limits.gapMaxMs, Math.max(limits.gapMinMs, limits.gapFactor * (lastMs ?? 0)));
const workReceipt = require('./work-receipt.cjs');
const origin = require('./untrusted-origin.cjs');
const modelSwitch = require('./model-switch.cjs');
// Facts a hook computes for one decision that are never signed into a row:
// action category names and untrusted-origin evidence (booleans, times and keyed digests).
const TRANSIENT = require('./common.cjs').WORKING_FIELDS;
function requestParts(message) {
  const meta = {host: hostContext().host, ...message.meta};
  // New hooks send working fields beside meta. Older hooks included them in
  // meta. Either way they leave meta before anything is signed.
  const beside = message.working && typeof message.working === 'object' && !Array.isArray(message.working) ? message.working : {};
  const carried = Object.fromEntries(TRANSIENT.map(key => [key, Object.hasOwn(beside, key) ? beside[key] : meta[key]]));
  const transient = {categories: carried.actionCategories, evidence: origin.cleanEvidence(carried.originEvidence), model: carried.observedModel,
    endsAt: message.hookRecords === true && Number.isFinite(message.deadlineMs) ? message.deadlineMs : Infinity};
  if (meta.gate === 'spend' && !SPAWN.has(meta.toolName)) {
    transient.commandScanHold = Object.hasOwn(message, 'commandScanHold') ? message.commandScanHold : meta.commandScanHold;
  }
  for (const key of TRANSIENT) delete meta[key];
  delete meta.commandScanHold;
  return {meta, transient};
}
function withoutTransient(meta) {
  const copy = {...meta};
  for (const key of TRANSIENT) delete copy[key];
  delete copy.commandScanHold;
  // What a hook's queued row says beside the call. The record's readers refuse a field they do not know.
  for (const key of ['hookOutcome', 'hookReason', 'hookMode', 'hookRules', 'hookCategories', 'hookCharge', 'hookBurnReceipt', 'format']) delete copy[key];
  return copy;
}

// The hook has answered this call itself by now, and queued what it answered: this worker counts, charges and signs nothing.
// The reply says so. A hook that opens it a moment too late still answers by itself, never by an empty answer. A hook from
// before 0.7.20 records no price for a call it let run, so the worker finishes its calls as before.
const answered = transient => transient.endsAt <= Date.now();
const noAnswer = () => ({transportError: 'worker_timeout'});
function scanHoldReply(result, hold, requestId) {
  return hold && result.output?.hookSpecificOutput?.permissionDecision === 'allow'
    ? {...result, commandScanHoldConsidered: requestId} : result;
}
const LAUNCH_QUESTION = /^(?:burn_stop|launch_limits|max_depth|helper_model|untrusted_origin)$/;
// Only the evidence the hook saved can support its refusal. Do not apply a
// later policy or look for an approval while recovering a past decision.
function validDenial(row) {
  const reason = row.hookReason;
  if (typeof reason !== 'string' || reason.length > 'approval_unchecked:'.length + 128) return false;
  if ([row.sessionId, row.toolUseId, row.toolName].some(value => !identifier(value, null)) || !governs(row)) return false;
  if (unscannedReason(reason)) return row.reasonCode === reason && row.hookMode === 'enforce';
  if (row.gate === 'burn') {
    return ['burn_stop', 'team_cap_reached', origin.REASON].includes(reason) || LAUNCH_QUESTION.test(reason.replace(/^approval_unchecked:/, '')) && reason.startsWith('approval_unchecked:')
      || reason === 'guard_pack' && RULES.some(rule => row.guardRuleIds?.includes(rule.id));
  }
  if (['cap:per_session', 'team_cap_reached', 'approval_unchecked:spending_cap', 'approval_unchecked:team_cap', 'approval_unchecked:' + origin.SEND_REASON].includes(reason)) return true;
  if (['tool_not_allowlisted', 'tool_denied', 'ethical_wall', 'capability_tier_exceeded', 'spend_or_capability_policy_blocked', origin.REASON, 'approval_unchecked:' + origin.REASON].includes(reason)) return true;
  const hasGuard = id => Array.isArray(row.guardRuleIds) && row.guardRuleIds.includes(id);
  if (reason === 'guard_pack') return RULES.some(rule => hasGuard(rule.id));
  if (reason === 'burn_override:command' || reason === 'burn_override:file') return row.burnOverride === reason.slice('burn_override:'.length);
  if (reason === 'built_in:plugin_state' || reason === 'built_in:policy_cli') return row.builtInStop === reason.slice('built_in:'.length);
  const match = /^(command_rule|approval_unchecked):([A-Za-z0-9_./:@-]{1,128})$/.exec(reason);
  if (!match) return false;
  return (match[1] === 'approval_unchecked' && match[2] === 'GP020' && hasGuard('GP020')) ||
    (Array.isArray(row.commandRuleIds) && row.commandRuleIds.includes(match[2]));
}

// A row a later version of the hook wrote waits for a worker of that version.
function newerFormat(line) {
  try { return JSON.parse(line).format > QUEUE_FORMAT; } catch { return false; }
}
// Errors the ledger itself raised (a full disk, a closed or changed log), as opposed to a row that cannot be recorded.
const ledgerErrors = new WeakSet();
function rejectLine(spool, line) {
  // A private, bounded tail beside the queue. A full disk must not stall replay.
  const file = spool + '.rejected', limit = 65536;
  try {
    const {readPrivate, writePrivate} = require('./client.cjs');
    let previous = '';
    try {
      const stat = fs.lstatSync(file);
      if (stat.isFile() && !(stat.mode & 0o077) && (!process.getuid || stat.uid === process.getuid())) previous = readPrivate(file, limit);
      // A file cannot replace a directory by rename. Preserve it without opening it.
      if (stat.isDirectory()) fs.renameSync(file, file + '.saved-' + crypto.randomUUID());
    } catch (error) {
      if (error.code !== 'ENOENT' && error.message !== 'ipc_file_not_private') return;
    }
    const bytes = Buffer.from(previous + line + '\n');
    writePrivate(file, bytes.subarray(-limit));
  } catch { /* Continue with the next row. */ }
}
const offline = async () => { throw new Error('offline_license_refresh_required'); };
const {basePolicy} = require('./launch-review.cjs');
const {chargeWindows, startWindow} = require('./limit-fallback.cjs');
// What the hook saved with a priced question: the price, who was charged and the windows, as they were when it asked.
function savedCharge(row) {
  const {cents, actor, windows} = row.hookCharge ?? {}, text = value => typeof value === 'string' && value.length > 0;
  if (!Number.isSafeInteger(cents) || cents <= 0 || !Array.isArray(windows) || actor?.sessionId !== row.sessionId) return null;
  const who = Object.fromEntries(['tenantId', 'sessionId', 'agentId', 'taskId', 'provider'].filter(key => text(actor[key])).map(key => [key, actor[key]]));
  return {cents, actor: who, windows: windows.filter(value => text(value?.scopeKey) && ['per_minute', 'per_hour', 'per_day', 'per_month'].includes(value.window) && Number.isSafeInteger(value.windowStart))
    .map(({scopeKey, window, windowStart}) => ({scopeKey, window, windowStart}))};
}
const callKey = meta => JSON.stringify([meta.sessionId, meta.toolUseId]);
const unscannedKey = (meta, reason) => commandHold(reason) && meta.inputDigest
  ? JSON.stringify(['unscanned', meta.gate, callKey(meta), meta.toolName, meta.inputDigest, reason])
  : `unscanned:${meta.gate}:${callKey(meta)}:${meta.requestId}`;
const governs = meta => meta.gate === 'spend' ? !SPAWN.has(meta.toolName) : meta.gate === 'burn' && SPAWN.has(meta.toolName);
const CHARGE_FOLD = 2048;
const burnHome = () => process.env.AGENTGUARD_HOME || path.join(os.homedir(), '.agentguard');
// Burn has no policy override parameter. Its gateway and hook helpers read the
// loadPolicy export of Burn's policy module (policy.js in 0.3.x) at call time,
// so the engine adapts that one writable export for the length of a call.
const {invokeBurn} = require('./burn-call.cjs');

const {validatePolicy} = require('./policy-schema.cjs');
const crossAnchor = require('./cross-anchor.cjs');

// The public key beside the ledger, which other hosts' workers read while this
// one starts. Written only when missing or different, and then whole: a
// private temporary file in the same folder, renamed over the old one, so a
// reader sees the old key or the new one and never a cut-off file.
function writePublicKey(data, hex) {
  const file = path.join(data, 'public-key.hex'), text = hex + '\n';
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && (stat.mode & 0o777) === 0o600 && fs.readFileSync(file, 'utf8') === text) return false;
  } catch { /* Missing or unreadable: written below, and a rename that cannot happen throws there. */ }
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, text, {flag: 'wx', mode: 0o600}); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch { /* Renamed. */ } }
  return true;
}

class Engine {
  constructor(options = {}) {
    this.licenseReader = options.licenseReader ?? readSessionLicense;
    this.stopNotifier = options.stopNotifier ?? notifyStop;
    this.logOptions = options.logOptions ?? {};
    this.readOptions = options.readLimits;
    this.loc = locations(); this.spendStore = new sdk.InMemorySpendStore(); this.pending = new Map(); this.completed = new Map(); this.failures = new Set(); this.computedBlocks = new Map();
    this.outcomes = new sdk.SpendGuard({ policy: basePolicy, spendStore: this.spendStore, licensePostJson: offline });
    this.sessionCharges = new Map(); this.guards = new Map(); this.orgPolicyDigests = new Map(); this.sessionFailures = new Map();
    // Each session's calls by result, for its work receipt.
    this.tally = new workReceipt.SessionTally();
    // Sessions another agent's message has entered, by session id.
    this.origins = new Map();
    // Per session: the keyed digest of the agent that last messaged it, and the
    // prompt that carried a marker. Memory only.
    this.lastPeers = new Map(); this.originStamps = new Map(); this.unsignedMarks = new Map();
    // The team's shared caps client, attached by the worker. Its events wait
    // here and are signed inside the next request, so appends never race.
    this.teamCaps = null; this.teamCapsEvents = []; this.teamDebits = [];
    // Every signed row goes through this one queue (see append), so two
    // callers can never sign the same sequence.
    this.appendQueue = Promise.resolve();
    // Cross anchors (runtime/cross-anchor.cjs): the last head this chain
    // signed for each other host chain, rebuilt from the ledger at start.
    this.crossAnchorEnabled = options.crossAnchor;
    this.lastAnchored = new Map(); this.anchorChain = Promise.resolve(); this.anchorTimer = null; this.anchoring = false;
    this.anchorStats = {written: 0, unchanged: 0, failures: 0, skipped: 0};
    this.requestsInFlight = 0; this.stopping = false;
  }
  attachTeamCaps(client) {
    this.teamCaps = client;
    client.onEvent = event => { this.teamCapsEvents.push(event); if (this.teamCapsEvents.length > 64) this.teamCapsEvents.shift(); };
    for (const [cents, sessionId] of this.teamDebits.splice(0)) client.debit('usd_cents', cents, sessionId);
  }
  // One signed row per Team caps event: an outage that made a kind fail open,
  // the first grant after it, the cap reached, or caps that changed. Counts,
  // kinds and times only.
  async flushTeamCapsEvents() {
    while (this.teamCapsEvents.length) {
      const event = this.teamCapsEvents.shift();
      const row = this.basic({toolName: 'team_caps', sessionId: identifier(event.sessionId, 'worker'), toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', event.event);
      row.plugin = {...row.plugin, event: 'team_caps', ...(event.kind ? {kind: event.kind} : {}), ...(event.failOpen ? {failOpen: true} : {}),
        ...(event.windowResetsAt ? {windowResetsAt: event.windowResetsAt} : {}), ...(event.capSource !== undefined ? {capSource: event.capSource} : {})};
      try { await this.append(row); } catch { this.keepAside(row); }
    }
  }
  // The team's shared caps for one call, from the worker's cache: tokens for
  // every call, cents for a priced one. Never a network wait, never a throw.
  async teamGate(meta, unitCostCents) {
    const none = {block: false, failOpen: [], kind: null, windowResetsAt: null};
    if (!this.teamCaps) return none;
    const results = [];
    try {
      results.push(this.teamCaps.gate('tokens', 1, meta.sessionId));
      if (unitCostCents > 0) results.push(this.teamCaps.gate('usd_cents', unitCostCents, meta.sessionId));
    } catch { return none; }
    try { await this.flushTeamCapsEvents(); } catch { /* The rows wait for the next request. */ }
    const blocked = results.find(result => result.action === 'block');
    return {block: Boolean(blocked), kind: blocked?.kind ?? null, windowResetsAt: blocked?.windowResetsAt ?? null,
      failOpen: results.filter(result => result.failOpen).map(result => result.kind)};
  }
  observeTeamTokens(meta, view) {
    if (!this.teamCaps) return;
    try { this.teamCaps.observeTokens(meta.sessionId, require('./launch-policy.cjs').observedTokens(view)); } catch { /* Counting never changes the decision. */ }
  }
  // What a mirror or decision row says about the team caps for this call.
  teamMarks(decision, team) {
    if (team.block && !decision.reasons.includes('team_cap_reached')) { decision.reasons.push('team_cap_reached'); if (decision.action === 'allow') decision.action = 'shadow'; }
    if (team.failOpen.length) decision.reasons.push('team_caps_unavailable');
  }
  // Session charges are folded per session so a long session cannot grow the
  // worker without bound or slow every later cap check.
  addCharge(actor, cents) {
    const list = this.sessionCharges.get(actor.sessionId) ?? [];
    list.push({actor, cents});
    if (list.length > CHARGE_FOLD) {
      const folded = new Map();
      for (const charge of list) { const key = JSON.stringify(charge.actor); folded.set(key, {actor: charge.actor, cents: (folded.get(key)?.cents ?? 0) + charge.cents}); }
      list.length = 0; list.push(...folded.values());
    }
    this.sessionCharges.set(actor.sessionId, list);
  }
  chargeCount(sessionId) { return this.sessionCharges.get(sessionId)?.length ?? 0; }
  charges(sessionId) { return this.sessionCharges.get(sessionId) ?? []; }
  // Requests from other agents. A session's mark lives in memory and in one
  // small file, read back once after a worker restart.
  originState(sessionId) {
    const stamp = origin.stateStamp(this.loc.data, sessionId);
    let state = this.origins.get(sessionId);
    // Memory first, unless the file changed since this worker last read or wrote it.
    if (!state || stamp !== null && stamp !== this.originStamps.get(sessionId)) {
      state = origin.readState(this.loc.data, sessionId); this.origins.set(sessionId, state); this.originStamps.set(sessionId, stamp);
    }
    return state;
  }
  // What every decision row written while the session is marked carries.
  originFields(sessionId) {
    const state = this.originState(sessionId);
    return state.tainted ? {origin: origin.ORIGIN, delegation_entry_hash: state.delegationEntryHash ?? null} : {};
  }
  commandPrefix(meta) { return ownerCommandPrefix({data: this.loc.data, host: meta.host}); }
  holdInstruction(meta) {
    const prefix = this.commandPrefix(meta);
    if (!prefix) return OWNER_FALLBACK;
    // The command comes last with nothing after it: copied to the end of the line, it still runs.
    return `To allow once, run this in your own terminal and follow what it prints (to decline, do nothing): ${prefix} pending`;
  }
  originAskReason(sessionId) { return origin.originAskText(this.originState(sessionId).originTool); }
  originBlockReason(meta) {
    const tool = this.originState(meta.sessionId).originTool, prefix = this.commandPrefix(meta);
    return meta.host === 'claude-code' ? origin.originClaudeBlockText(tool, prefix) : origin.originCodexBlockText(tool, prefix);
  }
  // The configured categories this call falls in while the session is marked,
  // or null when the mark, the setting or the call leaves nothing to hold.
  originCheck(meta, config, call) {
    const current = origin.settings(config);
    if (current.action === 'off' || !this.originState(meta.sessionId).tainted) return null;
    const categories = origin.matched(current, call);
    return categories.length ? {action: current.action, categories} : null;
  }
  // The mark starts with one signed, chained delegation row: what brought the
  // message in, a keyed digest of the requester when one is known, and the
  // session and agent it reached. No message content.
  async taint(meta, originTool, requester, promptId) {
    const before = this.originState(meta.sessionId);
    const row = this.basic({toolName: 'delegation', sessionId: meta.sessionId, toolUseId: crypto.randomUUID(), gate: 'control',
      ...(meta.agentId ? {agentId: meta.agentId} : {})}, 'allow', 'delegation');
    row.plugin = {...row.plugin, event: 'delegation', originTool, requester: typeof requester === 'string' && /^[a-f0-9]{64}$/.test(requester) ? requester : null, agentId: row.actor.agentId};
    let delegationEntryHash = null;
    try { delegationEntryHash = (await this.appendSigned(row)).entryHash; }
    catch { this.keepAside(row); }
    // Signing takes a moment. A clear in that time stands, and so does what a hook added for another message.
    const now = this.originState(meta.sessionId);
    if (!now.tainted && (before.tainted || now.since !== before.since)) return now;
    const state = this.keepMark(meta, {...(now.tainted ? now : {tainted: true, since: row.timestamp, originTool}), delegationEntryHash, promptIds: origin.promptList([promptId, ...(now.promptIds ?? [])])});
    if (!delegationEntryHash) this.unsignedMarks.set(meta.sessionId, state.since);
    return state;
  }
  // A hook that answered alone wrote the mark. Its row is signed when this worker first reads it; a refused row is tried once.
  async signMark({sessionId}) {
    const state = this.originState(sessionId);
    if (!state.tainted || state.delegationEntryHash || !state.since || !state.originTool || this.unsignedMarks.get(sessionId) === state.since) return;
    await this.taint({sessionId}, state.originTool, state.requester);
  }
  // Memory first: a file that cannot be written still marks the session here.
  keepMark(meta, state) {
    this.origins.set(meta.sessionId, state);
    try { origin.writeState(this.loc.data, meta.sessionId, state); this.originStamps.set(meta.sessionId, origin.stateStamp(this.loc.data, meta.sessionId)); } catch { /* Kept in this worker's memory. */ }
    return state;
  }
  // The owner is back: their own prompt, their approval of a held call, or
  // their clear-origin command. The cleared state keeps its time, so evidence
  // from before it never marks the session again. A state file that cannot be
  // written keeps the mark.
  async clearTaint(meta, clearedBy) {
    const state = {tainted: false, since: new Date().toISOString(), originTool: null, delegationEntryHash: null};
    try { origin.writeState(this.loc.data, meta.sessionId, state); } catch { return false; }
    this.origins.set(meta.sessionId, state); this.originStamps.set(meta.sessionId, origin.stateStamp(this.loc.data, meta.sessionId));
    const row = this.basic({toolName: 'origin_cleared', sessionId: meta.sessionId, toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', 'origin_cleared');
    row.plugin = {...row.plugin, event: 'origin_cleared', clearedBy};
    try { await this.append(row); } catch { this.keepAside(row); }
    return true;
  }
  // Evidence a hook sent with its request, applied before any decision. Only
  // booleans, times, prompt ids and keyed digests arrive here. Never throws.
  async applyEvidence(meta, evidence, config) {
    if (!evidence) return null;
    try {
      if (origin.settings(config).action === 'off') return null;
      if (evidence.peer) { this.lastPeers.set(meta.sessionId, evidence.peer); if (this.lastPeers.size > 4096) this.lastPeers.delete(this.lastPeers.keys().next().value); }
      const step = origin.change(this.originState(meta.sessionId), evidence);
      if (step === 'taint') {
        const tool = evidence.promptMatch ? origin.PROMPT_TOOL : evidence.inbound || evidence.inboundPath || evidence.marker ? meta.toolName
          : evidence.transcriptKind === 'peer' ? origin.PEER_TOOL : origin.TRANSCRIPT_TOOL;
        await this.taint(meta, tool, evidence.requester ?? evidence.peer ?? null, evidence.promptMatch ? evidence.promptId : undefined);
      } else if (step === 'renew') { const state = this.originState(meta.sessionId); this.keepMark(meta, {...state, since: new Date().toISOString(), promptIds: origin.promptList([evidence.promptId, ...state.promptIds])}); }
      else if (step === 'clear') await this.clearTaint(meta, 'human_prompt');
      return step;
    } catch { return null; }
  }
  // The hook has answered this call. Only the evidence about the session
  // still matters for later calls.
  async applyExpiredSpendEvidence(message) {
    const {meta, transient} = requestParts(message);
    if (!transient.evidence) return;
    const {config} = this.context(meta);
    await this.applyEvidence(meta, transient.evidence, config);
  }
  // After a tool returns: an inbound messaging tool or a file another agent
  // sent marks the session when the call ran; a marker in its result marks it
  // either way. Never throws.
  async observeInbound(meta, evidence) {
    try {
      let config = {};
      try { ({config} = this.context(meta)); } catch { /* The defaults decide what is inbound. */ }
      const ran = meta.success !== false;
      await this.applyEvidence(meta, {...(evidence ?? {}), inbound: ran && origin.inboundTool(origin.settings(config), meta.toolName),
        inboundPath: ran && evidence?.inboundPath === true}, config);
    } catch { /* The call's own outcome is already recorded. */ }
  }
  // UserPromptSubmit. Never throws; an error keeps the current state.
  async prompt(meta, evidence) {
    try {
      let config = {};
      try { ({config} = this.context(meta)); } catch { /* The defaults apply. */ }
      const step = await this.applyEvidence(meta, evidence, config);
      return {output: {}, origin: step === 'clear' ? 'cleared' : this.originState(meta.sessionId).tainted ? 'tainted' : 'untainted'};
    } catch { return {output: {}, origin: 'unchanged'}; }
  }
  // The owner's own command: one session, or every session on this machine.
  async clearOrigins(sessionId) {
    const ids = new Set(sessionId === 'all' ? [...this.origins].filter(([, state]) => state.tainted).map(([id]) => id) : [sessionId]);
    let cleared = 0;
    for (const id of ids) if (this.originState(id).tainted && await this.clearTaint({sessionId: id}, 'owner_command')) cleared++;
    // Marks of sessions this worker has not read yet are cleared in their files.
    if (sessionId === 'all') cleared += origin.clearFiles(this.loc.data);
    return {cleared};
  }
  // A worker-side policy sync failure for a Solo license is written to the
  // status file so the hook and the worker read one state; Team failures stay
  // in memory, where a stale ready file must never override them.
  recordOrgFailure(sessionId, reason) {
    this.setSessionFailure(sessionId, 'org', reason);
    try {
      const source = require('./policy-file.cjs').readPolicy(this.loc.data);
      const license = this.licenseReader({data: this.loc.data, sessionId, policy: source.policy, personalPolicy: source.personal});
      if (require('./org-policy.cjs').soloEnabled(license)) require('./org-policy-refresh.cjs').recordSyncFailure(this.loc.data, source.policy, reason);
    } catch { /* The in-memory failure still applies to this worker. */ }
  }
  decorate(output, license) {
    // A display-only upgrade moment can never turn a deny into an allow.
    try { return require('./upgrade-moments.cjs').stopMoment(output, license); } catch { return output; }
  }
  async init() {
    fs.mkdirSync(this.loc.data, { recursive: true, mode: 0o700 });
    require('./upgrade-moments.cjs').registerLedger(this.loc.data);
    // The keyed digest secret. Hooks create it on first use when this cannot.
    try { require('./digest-key.cjs').digestKey(this.loc.data); } catch { /* Created by the first hook that needs it. */ }
    const keyFile = path.join(this.loc.data, 'signing-key.hex');
    try { fs.writeFileSync(keyFile, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const seed = fs.readFileSync(keyFile, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(seed)) throw new Error('invalid_signing_key');
    this.privateKey = Buffer.from(seed, 'hex');
    const privateObject = crypto.createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), this.privateKey]), type: 'pkcs8', format: 'der' });
    this.publicKey = crypto.createPublicKey(privateObject).export({ type: 'spki', format: 'der' }).subarray(-32);
    // The SDK lazily imports its signer. Finish that cold work before accepting
    // hooks, including workers whose first requests are observation-only.
    await sdk.signDecision({ sequence: 0, previousHash: sdk.GENESIS_PREVIOUS_HASH,
      decision: this.basic({ toolName: 'signer-warmup', sessionId: 'local', toolUseId: 'warmup', gate: 'spend' }, 'allow', 'signer_warmup'),
      privateKey: this.privateKey, publicKey: this.publicKey });
    writePublicKey(this.loc.data, this.publicKey.toString('hex'));
    // Read once, so a row this worker signs never names another host or home.
    this.host = hostContext().host;
    this.anchorHome = require('./upgrade-moments.cjs').homeDirectory();
    this.logStore = new OwnedLogStore('ledger', { ...this.logOptions, home: this.loc.data, publicKeyHex: this.publicKey.toString('hex') });
    const {entries, integrity} = await this.logStore.recover(this.publicKey.toString('hex'));
    this.sequence = entries.length; this.previousHash = entries.at(-1)?.entryHash ?? sdk.GENESIS_PREVIOUS_HASH;
    if (process.env.AGENTGUARD_RECEIPT_FORMAT === 'v1') {
      // The optional journal module is not part of the published package. A
      // flag set where it is absent must never stop the worker from starting.
      let journal = null;
      try { journal = require('./receipt-format/index.cjs'); }
      catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
      if (journal) this.v1Journal = journal.openJournal({
        directory: path.join(this.loc.data, 'receipts-v1'), seed: this.privateKey,
        secondProof: process.env.AGENTGUARD_RECEIPT_SECOND_PROOF === '1',
      });
    }
    for (const entry of entries) {
      const decision = entry.decision, meta = decision.plugin;
      this.tally.observe(decision);
      crossAnchor.remember(this.lastAnchored, decision);
      if (!meta) continue;
      // A call the hook let run on its own is recorded as fail_open, with its price.
      if (['decision', 'fail_open'].includes(meta.event) && meta.gate === 'spend' && decision.action !== 'block' && meta.chargedCents) {
        this.addCharge(decision.actor, meta.chargedCents);
        for (const window of meta.chargedWindows ?? []) if (window.windowStart === startWindow(window.window)) await this.spendStore.incrementWindowSpend(window.scopeKey, window.window, meta.chargedCents);
      }
      if (meta.event === 'decision') {
        this.completed.set(`${meta.gate}:${callKey(meta)}`, decision);
        // A launch held for the person's answer runs if they say yes, so its outcome links here.
        if (decision.action !== 'block' || meta.asked === true) this.pending.set(callKey(meta), decision);
      } else if (meta.event === 'fail_open' || meta.event === 'fail_closed') this.rememberRecovered(decision);
      else if (meta.event === 'outcome') this.pending.delete(callKey(meta));
    }
    if (integrity) {
      const decision = this.basic({toolName: 'ledger_integrity', sessionId: 'worker', toolUseId: crypto.randomUUID(), gate: 'spend'}, 'allow', integrity.reason);
      decision.enforcementMode = 'shadow';
      decision.plugin.event = 'integrity';
      decision.plugin.integrity = integrity;
      const entry = await this.appendSigned(decision);
      this.logStore.clearRecoveredFailureAfter(entry.sequence);
    }
    // Import deferred events only after validating the existing chain.
    await this.drainSpool();
    // Model switches first: a switch made before its session ended belongs
    // before that session's receipt. Neither can stop the worker from starting.
    try { await this.drainModelSwitches(); } catch { /* Read again at the next request. */ }
    // Receipts for sessions that ended while no worker could take them. A
    // receipt can never stop the worker from starting.
    try { await this.drainReceiptSpool(); } catch { /* Read again at the next request or start. */ }
    // The start checked every row's hash and link. Every signature is checked
    // now, in the background; the worker stops if one is bad (see owned-log.cjs).
    this.signatureCheck = this.logStore.checkSignatures();
  }
  setSessionFailure(sessionId, source, reason) {
    const existing = this.sessionFailures.get(sessionId);
    const failures = existing instanceof Map ? existing : new Map(existing ? [['legacy', existing]] : []);
    failures.set(source, reason);
    this.sessionFailures.set(sessionId, failures);
  }
  clearSessionFailure(sessionId, source) {
    const failures = this.sessionFailures.get(sessionId);
    if (!(failures instanceof Map)) return;
    failures.delete(source);
    if (!failures.size) this.sessionFailures.delete(sessionId);
  }
  preferredSessionFailure(sessionId) {
    const failures = this.sessionFailures.get(sessionId);
    if (!(failures instanceof Map)) return failures;
    const reasons = [...failures.values()];
    return reasons.includes('seat_revoked') ? 'seat_revoked' : reasons.at(-1);
  }
  context(meta) {
    this.orgPolicyDigests.set(meta.sessionId, null);
    const failures = this.sessionFailures.get(meta.sessionId);
    const state = policyState(this.loc.data, meta.sessionId, {licenseReader: this.licenseReader});
    let {config: selected, license} = state;
    const org = state.orgPolicy ? {envelope: state.orgPolicy} : null;
    // A Guard Pack scan the hook could not finish keeps enforce mode: raw-text
    // matches still stop, and command rules, caps and the built-in stops apply.
    // A branch the hook could not read warns only for the branch-dependent
    // history rules (GP003, GP004); nothing else is softened silently.
    if (meta.guardScanReason && !['guard_branch_unknown', 'guard_scan_incomplete'].includes(meta.guardScanReason)) throw new Error('guard_scan_reason_invalid');
    const text = JSON.stringify(selected);
    if (text !== this.policyText) { this.policyValue = validatePolicy(selected); this.policyText = text; this.guards.clear(); }
    if (org?.envelope) this.orgPolicyDigests.set(meta.sessionId, org.envelope.sha256);
    // The worker can retain a failure even when disk writes themselves fail.
    // A stale ready file must never override the most recent failed refresh.
    let failure = this.preferredSessionFailure(meta.sessionId);
    if (require('./org-policy.cjs').soloEnabled(license) && failures instanceof Map) {
      const reasons = [...failures].filter(([source]) => source !== 'org').map(([, reason]) => reason);
      failure = reasons.includes('seat_revoked') ? 'seat_revoked' : reasons.at(-1);
    }
    if (failure) license = {...license, mode: 'shadow', reason: license.reason === 'seat_revoked' ? 'seat_revoked' : failure,
      ...((failure === 'seat_revoked' || license.reason === 'seat_revoked') ? {seatRevoked: true} : {})};
    const mode = policyMode(this.policyValue, license);
    return {config: this.policyValue, license, orgPolicy: org?.envelope ?? null, mode};
  }
  licenseMetadata(decision, license, mode) {
    const reason = license.reason || null;
    decision.enforcementMode = mode;
    decision.plugin.license = {paid: license.paid === true, tier: license.tier ?? 'free',
      seatsUsed: license.seatsUsed ?? null, seatLimit: license.seatLimit ?? null,
      expiresAt: license.expiresAt ?? null, mode, reason, offlineGrace: license.offlineGrace === true};
    if (reason) {
      decision.reasons = [reason, ...decision.reasons.filter(value => value !== reason)];
      if (decision.plugin.reasonCode && decision.plugin.reasonCode !== reason) decision.plugin.policyReasonCode = decision.plugin.reasonCode;
      decision.plugin.reasonCode = reason;
    }
    return decision;
  }
  failureLicense(decision, meta) {
    try { const {license, mode} = this.context(meta); this.licenseMetadata(decision, license, mode); }
    catch (error) {
      // A policy file that fails validation is recorded as exactly that, so a
      // fail-open row never reads as a licensing problem.
      const reason = /policy|pattern|rule|quantif|ENOENT|EACCES|EISDIR|readable/i.test(error?.message ?? '') ? 'policy_invalid' : 'license_required';
      this.licenseMetadata(decision, {paid: false, reason, tier: 'free'}, 'shadow');
    }
    return decision;
  }
  basic(meta, action, reasonCode, actor = { tenantId: 'local', sessionId: meta.sessionId, agentId: meta.agentId ?? meta.sessionId }) {
    return { decisionId: crypto.randomUUID(), timestamp: new Date().toISOString(), action, actor,
      triggeredCap: null, triggeredScopeKey: null, projectedCents: 0, windowSpendBefore: 0, windowSpendAfter: 0,
      provider: meta.host ?? hostContext().host, modelRequested: meta.toolName, modelResolved: meta.toolName, policyId: basePolicy.id,
      policyVersion: 1, enforcementMode: 'enforce', reasons: [reasonCode], plugin: { host: hostContext().host, ...meta, event: 'decision', reasonCode } };
  }
  // Operator consent for a benchmark run: one signed ledger row, and a small
  // file naming that row so the benchmark hook can find and verify it. A later
  // row with granted false revokes it. Only the daemon writes here.
  async benchmarkConsent(runId, granted = true) {
    if (typeof runId !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(runId)) throw new Error('benchmark_run_id_invalid');
    const decision = this.basic({toolName: 'benchmark', sessionId: 'operator', toolUseId: runId, gate: 'control'}, 'allow', granted ? 'benchmark_consent' : 'benchmark_consent_revoked');
    decision.plugin = {...decision.plugin, event: 'benchmark_consent', runId, granted: granted === true};
    // The row this call signed, whatever else was signed around it.
    const {sequence, entryHash} = await this.appendSigned(decision);
    const file = path.join(this.loc.data, 'benchmark-consent.json');
    if (granted) {
      const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({version: 1, run_id: runId, sequence, entry_hash: entryHash, issued_at: decision.timestamp}) + '\n', {flag: 'wx', mode: 0o600});
      fs.renameSync(temporary, file);
    } else { try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    return {sequence, entryHash, granted: granted === true};
  }
  async append(decision) {
    await this.appendSigned(decision);
    return decision;
  }
  // One queue for every signed row: hook decisions, receipts, consent rows,
  // Team caps rows and cross anchors. The worker answers hooks one at a time,
  // but some callers are not awaited by it (benchmark consent, clear-origin,
  // the anchor timer), and a row signed from a stale sequence is refused by the
  // log. Resolves the signed entry. A failed row leaves the queue usable.
  appendSigned(decision) {
    const run = this.appendQueue.then(() => this.appendNow(decision));
    this.appendQueue = run.catch(() => {});
    return run;
  }
  async appendNow(decision) {
    // Sign exactly what the file will hold: JSON drops a missing value, and a signature over one would make
    // the whole ledger unreadable at the next start.
    const entry = await sdk.signDecision({ sequence: this.sequence, decision: JSON.parse(JSON.stringify(decision)), previousHash: this.previousHash, privateKey: this.privateKey, publicKey: this.publicKey });
    try { await this.logStore.append(entry); } catch (error) { if (error && typeof error === 'object') ledgerErrors.add(error); throw error; }
    this.sequence++; this.previousHash = entry.entryHash;
    // A cross anchor is a control row about other chains, never a decision.
    if (this.v1Journal && decision.plugin?.event !== crossAnchor.EVENT) {
      // Another agent's message entered the session: the open format's own kind,
      // with the requester (already a keyed digest here) and the receiving agent salted.
      if (decision.plugin?.event === 'delegation') await this.v1Journal.writer.recordDelegation({requester: decision.plugin.requester ?? null, delegate: decision.actor.agentId}, {legacyEntry: entry});
      else await this.v1Journal.writer.recordDecision(decision, {legacyEntry: entry, provider: 'plugin'});
    }
    this.tally.observe(decision);
    return entry;
  }
  // A fresh cumulative closing receipt after each period of activity.
  // Repeated endings without changes are idempotent. Deferred events are recorded
  // first, so the receipt counts every call this plugin decided.
  async sessionReceipt({sessionId, transcriptPath} = {}) {
    try { await this.drainSpool(); } catch { /* The receipt counts the rows already signed. */ }
    try { await this.flushTeamCapsEvents(); } catch { /* The rows wait for the next request. */ }
    try { await this.drainModelSwitches(); } catch { /* Read again at the next request. */ }
    let result;
    try { result = await this.writeReceipt({sessionId, transcriptPath}); }
    catch { result = {receipt: 'failed'}; }
    // Older requests that waited for a worker come after this one, which knows more.
    try { await this.drainReceiptSpool(); } catch { /* Read again at the next request or start. */ }
    // Other hosts' heads are anchored after the reply is written, never before it.
    if (this.anchoring && result?.receipt === 'appended') setImmediate(() => { void this.anchorPeers('session_receipt'); });
    return result;
  }
  // Cross anchors: one record per machine (runtime/cross-anchor.cjs).
  // Started by the worker after its start, never by a bare Engine.
  // Off unless AGENTGUARD_CROSS_ANCHOR=1 (see enabled in cross-anchor.cjs).
  startAnchoring() {
    if (this.anchoring || !(this.crossAnchorEnabled ?? crossAnchor.enabled())) return false;
    this.anchoring = true;
    this.anchorTimer = setInterval(() => { void this.anchorPeers('periodic'); }, crossAnchor.PERIOD_MS);
    this.anchorTimer.unref?.();
    void this.anchorPeers('startup');
    return true;
  }
  stopAnchorTimer() { clearInterval(this.anchorTimer); this.anchorTimer = null; }
  // The last anchor before this worker stops. Never throws.
  async stopAnchoring() {
    if (!this.anchoring) return null;
    this.stopAnchorTimer(); this.anchoring = false;
    return this.anchorPeers('shutdown');
  }
  // The worker's stop, inside the daemon's 1.5 s limit. Decisions already
  // signed are made durable first; then the last anchor goes in without
  // waiting for a quiet moment (and is skipped while a hook is still being
  // answered, as is any anchor already waiting); then that anchor is made
  // durable too.
  async drainForStop() {
    this.stopping = true;
    await this.flush();
    await this.stopAnchoring();
    return this.flush();
  }
  // One anchor attempt after any already running. Never throws and never
  // changes a decision: a failure is only counted in anchorStats.
  anchorPeers(trigger) {
    const run = this.anchorChain.then(() => this.anchorOnce(trigger));
    this.anchorChain = run;
    return run;
  }
  async anchorOnce(trigger) {
    try {
      if (!this.logStore || this.logStore.closed) return null;
      // A hook being answered goes first: the anchor waits for a quiet moment.
      for (let waited = 0; this.requestsInFlight > 0 && waited < crossAnchor.QUIET_WAIT_MS && !this.stopping; waited += 10) await new Promise(resolve => setTimeout(resolve, 10));
      // A stopping worker never waits: with a hook still in flight it skips the anchor.
      if (this.stopping && this.requestsInFlight > 0) { this.anchorStats.skipped++; return null; }
      const {heads} = crossAnchor.discoverPeerHeads({home: this.anchorHome, selfData: this.loc.data, selfFingerprint: this.logStore.fingerprint});
      const anchors = crossAnchor.planAnchors(heads, this.lastAnchored);
      if (!anchors) { this.anchorStats.unchanged++; return null; }
      const row = crossAnchor.anchorRow(this, trigger, anchors);
      const entry = await this.appendSigned(row);
      crossAnchor.remember(this.lastAnchored, row);
      this.anchorStats.written++;
      // Made durable in the background, so the other hosts can anchor it back.
      this.logStore.afterReply();
      return entry;
    } catch { this.anchorStats.failures++; return null; }
  }
  async writeReceipt({sessionId, transcriptPath}) {
    const id = identifier(sessionId, null);
    if (!id) return {receipt: 'invalid'};
    await this.reconcileExternal(id);
    const {cursor, view} = this.burnFacts(id, transcriptPath);
    const receipt = workReceipt.buildReceipt({counts: this.tally.counts(id), cursor, view,
      burnPolicyMode: this.burnPolicyMode(), pluginVersion: require('../package.json').version});
    const previous = this.tally.receipts.get(id);
    if (this.tally.receipted.has(id) && JSON.stringify(previous?.plugin.receipt) === JSON.stringify(receipt)) return {receipt: 'duplicate'};
    const row = this.basic({toolName: workReceipt.RECEIPT_EVENT, sessionId: id, toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', workReceipt.RECEIPT_EVENT);
    row.plugin = {...row.plugin, event: workReceipt.RECEIPT_EVENT, receipt,
      ...(previous ? {previousReceiptId: previous.decisionId} : {})};
    const entry = await this.appendSigned(row);
    return {receipt: 'appended', sequence: entry.sequence, entryHash: entry.entryHash};
  }
  // Model switches the PostModelSwitch hook left in the pending file, one signed
  // row each in the order they happened: model names, how the switch happened
  // and Claude Code's estimate of the re-send. A row that cannot be appended is
  // kept aside like any other.
  // A session that already has a receipt gets that receipt signed again right
  // after its switch rows, so the receipt stays the session's last row as
  // Burn's tally requires: a switch reaches the worker after the session's
  // receipt when the worker was not running, or when the hook finished just
  // after the session ended. A resumed session that goes on adds a fresh
  // receipt when it ends again. A row that cannot be built is skipped, never
  // allowed to hold back the rows after it.
  async drainModelSwitches() {
    const reseal = new Set();
    for (const change of modelSwitch.takePending(this.loc.data)) {
      let row;
      try {
        row = this.basic({toolName: modelSwitch.EVENT, sessionId: change.sessionId, toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', modelSwitch.EVENT);
        row.plugin = {...row.plugin, event: modelSwitch.EVENT, ...modelSwitch.rowFields(change)};
      } catch { continue; }
      try { await this.append(row); } catch { this.keepAside(row); continue; }
      if (this.tally.receipts.has(change.sessionId)) reseal.add(change.sessionId);
    }
    modelSwitch.finishPending(this.loc.data);
    for (const id of reseal) { try { await this.resealReceipt(id); } catch { /* The next ending signs one. */ } }
  }
  // The session's last receipt, signed again with the same counts: a model
  // switch changes no count. It links back to the receipt it repeats.
  async resealReceipt(sessionId) {
    const previous = this.tally.receipts.get(sessionId);
    if (!previous || this.tally.receipted.has(sessionId)) return null;
    const receipt = workReceipt.validateReceipt(structuredClone(previous.plugin.receipt));
    const row = this.basic({toolName: workReceipt.RECEIPT_EVENT, sessionId, toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', workReceipt.RECEIPT_EVENT);
    row.plugin = {...row.plugin, event: workReceipt.RECEIPT_EVENT, receipt, previousReceiptId: previous.decisionId};
    await this.append(row);
    return row;
  }
  // Codex has no model switch event, but every hook call names the session's
  // model. A model different from the last one seen for the session is a
  // switch: one signed row with `switchSource: 'observed'` and no estimate. The
  // first model seen for a session is not a switch. The last model per session
  // is kept in a small file, so a worker restart misses no switch.
  async observeModel(sessionId, model) {
    const id = identifier(sessionId, null);
    if (!id || id === 'unknown' || !modelSwitch.modelId(model)) return null;
    this.sessionModels ??= modelSwitch.readSessionModels(this.loc.data);
    const last = this.sessionModels.get(id)?.model, now = Date.now();
    if (last === model) return null;
    this.sessionModels.set(id, {model, at: now});
    try { modelSwitch.writeSessionModels(this.loc.data, this.sessionModels); } catch { /* Kept in this worker's memory. */ }
    if (last === undefined) return null;
    const row = this.basic({toolName: modelSwitch.EVENT, sessionId: id, toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', modelSwitch.EVENT);
    row.plugin = {...row.plugin, event: modelSwitch.EVENT, ...modelSwitch.rowFields(modelSwitch.observedChange({fromModel: last, toModel: model, at: now}))};
    try { await this.append(row); } catch { this.keepAside(row); }
    return row;
  }
  // Requests that waited for a worker get receipts from the ledger alone: the
  // transcript locator is never stored, so Burn's counts are left out. A
  // request that fails waits again for the next request or start.
  async drainReceiptSpool() {
    for (const request of workReceipt.takeSpool(this.loc.data)) {
      try { await this.writeReceipt({sessionId: request.sessionId}); }
      catch { workReceipt.spoolRequest(this.loc.data, request.sessionId, request.endedAt); }
    }
    workReceipt.finishSpool(this.loc.data);
  }
  // Burn's reader for a Claude Code session, advanced to the end of its
  // transcripts the way the burn gate advances it on each tool call: the
  // cursor (sub-agents) and Burn's record of the session (tokens). Nothing
  // when the host is not Claude Code, the transcript cannot be read, Burn has
  // no sub-agent reader, or a session never read here is too large to read now.
  burnFacts(sessionId, transcriptPath) {
    if (hostContext().host === 'codex' && workReceipt.transcriptLocator(transcriptPath)) {
      const gateway = this.gateway ?? (this.receiptGateway ??= new burn.Gateway(burnHome(), {sign: false}));
      require('./launch-policy.cjs').observeCodexUsage(burn, gateway, {sessionId}, transcriptPath);
      return {view: gateway.peek(sessionId)};
    }
    if (hostContext().host !== 'claude-code' || !workReceipt.transcriptLocator(transcriptPath) || !readsSubagents(burn)) return {};
    try {
      if (!fs.statSync(transcriptPath).isFile()) return {};
      if (!fs.existsSync(claudeCursorFile(sessionId, transcriptPath).file) && workReceipt.transcriptBytes(transcriptPath) > workReceipt.UNREAD_LIMIT_BYTES) return {};
      // The burn gate's own gateway when it has one; otherwise one that reads
      // and records usage without creating Burn's signing key.
      const gateway = this.gateway ?? (this.receiptGateway ??= new burn.Gateway(burnHome(), {sign: false}));
      const cursor = claudeUsage(burn, gateway, {sessionId}, transcriptPath);
      return {cursor, view: gateway.peek(sessionId)};
    } catch { return {}; }
  }
  // The mode in Burn's policy file, as Burn loads it, when the file exists.
  burnPolicyMode() {
    const home = burnHome();
    if (!fs.existsSync(path.join(home, 'burn-policy.json'))) return undefined;
    try { return burn.loadPolicy(home, {notice: false}).mode; } catch { return undefined; }
  }
  afterReply() { this.logStore.afterReply(); this.scheduleReads(); }
  async flush() {
    // Reader cursors advanced since they were last written (see claudeUsage).
    try { if (this.gateway) flushClaudeCursors(burn, this.gateway); if (this.receiptGateway) flushClaudeCursors(burn, this.receiptGateway); } catch { /* Read again from the last written cursor. */ }
    return this.logStore.flush();
  }
  // ---- sessions that are slow to read ----
  readState(sessionId) {
    this.sessionReads ??= new Map();
    let entry = this.sessionReads.get(sessionId);
    if (!entry) {
      if (this.sessionReads.size >= MAX_READ_STATES) for (const [id, old] of this.sessionReads) { if (!old.pending) { this.sessionReads.delete(id); break; } }
      entry = {lastMs: null, lastEnd: 0, pending: null, message: null, failed: false};
      this.sessionReads.set(sessionId, entry);
    }
    return entry;
  }
  // The session's read state when it is to be read after the answer, or null when it is read before it, as always.
  slowSession(meta, transcriptPath) {
    if (meta.host !== 'claude-code' || typeof transcriptPath !== 'string' || !transcriptPath) return null;
    const entry = this.readState(meta.sessionId);
    if (entry.lastMs === null) {
      let bytes = 0;
      try { bytes = workReceipt.transcriptBytes(transcriptPath); } catch { return null; }
      return bytes > this.readLimits().slowSessionBytes ? entry : null;
    }
    return entry.lastMs > this.readLimits().slowReadMs ? entry : null;
  }
  readLimits() { return this.limits ??= Object.freeze({...READ_LIMITS, ...(this.readOptions ?? {})}); }
  // When a waiting read may start: after the gap since the session's last read, and after quietMs with no call
  // arriving, but never more than maxPostponeMs after it first could.
  readAt(entry, limits = this.readLimits()) {
    const due = Math.max(entry.lastEnd + readGap(entry.lastMs, limits), entry.pendingSince ?? 0);
    return Math.min(Math.max(due, (this.lastRequestAt ?? 0) + limits.quietMs), due + limits.maxPostponeMs);
  }
  // Every read that is waiting, now, whatever the gap and the quiet. For tests.
  settleReads() {
    let done = 0;
    while ([...(this.sessionReads?.values() ?? [])].some(entry => entry.pending)) { clearTimeout(this.readTimer); this.readTimer = null; this.runDueRead({reschedule: false, force: true}); done++; if (done > MAX_READ_STATES) break; }
    return done;
  }
  // One run of Burn for a call, with Burn's policy read adapted to this plugin's mode and its stderr watched.
  invokeBurn(meta, transcriptPath, mode, options) { return invokeBurn(burn, this.gateway, meta, transcriptPath, mode, options); }
  scheduleReads() {
    if (this.readTimer || !this.sessionReads) return;
    let soonest = Infinity;
    for (const entry of this.sessionReads.values()) if (entry.pending) soonest = Math.min(soonest, this.readAt(entry));
    if (soonest === Infinity) return;
    this.readTimer = setTimeout(() => { this.readTimer = null; this.runDueRead(); }, Math.max(0, soonest - Date.now()));
    this.readTimer.unref?.();
  }
  // One session at a time, so calls that arrived meanwhile are answered between two reads.
  runDueRead({reschedule = true, force = false} = {}) {
    const now = Date.now();
    for (const [sessionId, entry] of this.sessionReads ?? []) {
      if (!entry.pending || !force && now < this.readAt(entry)) continue;
      const {meta, transcriptPath, mode} = entry.pending;
      entry.pending = null;
      const started = performance.now();
      try {
        const result = this.invokeBurn(meta, transcriptPath, mode, {});
        // A failed read is said at the session's next call, as a failed read before an answer always was.
        if (result.observationFailed) entry.failed = true;
        else { entry.message = result.output?.systemMessage ?? null; this.observeTeamTokens(meta, this.gateway.peek(sessionId)); }
      } catch { entry.failed = true; }
      entry.lastMs = performance.now() - started; entry.lastEnd = Date.now(); entry.reads = (entry.reads ?? 0) + 1;
      break;
    }
    if (reschedule) this.scheduleReads();
  }
  async close() {
    await this.stopAnchoring();
    try { await this.v1Journal?.close(); } finally { await this.logStore.close(); }
  }
  // summary is one plain sentence from the rule that stopped the call (a Burn finding, the guard pack message
  // or the cap), so the notification can say why in words; it never carries tool input.
  notifyStop(config, decision, ruleIds, summary) {
    try { this.stopNotifier({mode: decision.enforcementMode, stopped: decision.action === 'block', ruleIds, notifyOnStop: config.notifyOnStop ?? true, summary, dataDir: this.loc.data}); }
    catch { /* Desktop notification failure must never change a signed decision. */ }
  }
  async failure(meta, reasonCode, transient, digestKeyFault, context) {
    if (unscannedReason(reasonCode)) {
      if (transient && answered(transient)) return noAnswer();
      const hold = unscannedHold(meta, reasonCode, digestKeyFault);
      const key = unscannedKey(meta, reasonCode);
      if (this.failures.has(key)) return {...hold, unscanned: true, recorded: true, cause: reasonCode};
      const decision = this.basic(meta, 'allow', reasonCode);
      this.licenseMetadata(decision, context.license, context.mode);
      if (commandHold(reasonCode)) decision.reasons.push(...scanReasons(meta));
      decision.action = 'block';
      decision.plugin.event = 'fail_closed';
      let recorded = false;
      try {
        await this.append(decision);
        this.failures.add(key);
        recorded = true;
      } catch { /* The hook queues this answer if the ledger could not take it. */ }
      return {...hold, unscanned: true, recorded, cause: reasonCode};
    }
    const key = `${meta.gate}:${callKey(meta)}`;
    // A policy the worker could not read or validate, or a scan it could not
    // run, falls back to the built-in guard pack at its defaults in enforce:
    // a definite STOP match still stops, everything else is allowed with the
    // failure recorded. Unknown branch evidence softens only the history rules.
    let guard;
    try { guard = failureGuard(meta); } catch { guard = {matches: [], warning: false, stop: false}; }
    const output = meta.gate === 'receipt' ? {} : guard.stop ? deny(guard.message) : {...allow(), ...(guard.warning ? {systemMessage: guard.message} : {})};
    if (this.failures.has(key)) return { output, warning: true, cause: reasonCode };
    const decision = this.basic(meta, guard.stop ? 'block' : 'allow', reasonCode);
    decision.plugin.event = guard.stop ? 'fail_closed' : 'fail_open';
    if (meta.gate !== 'receipt') { try { Object.assign(decision.plugin, this.originFields(meta.sessionId)); } catch { /* The failure row is still written. */ } }
    if (guard.stop) decision.reasons = [reasonCode, guard.message];
    if (guard.matches.length) { decision.plugin.guardPack = guard.matches; decision.plugin.guardPackMessage = guard.message; }
    this.failureLicense(decision, meta);
    await this.append(decision);
    this.failures.add(key);
    if (governs(meta) && (reasonCode !== 'deferred_fail_open' || !this.completed.has(key))) {
      this.pending.set(callKey(meta), decision);
      this.completed.set(key, decision);
    }
    return { output, warning: true, cause: reasonCode };
  }
  // A recovered allow can supply a missing decision for a receipt. A worker
  // decision already on record keeps its place, including after a restart.
  rememberRecovered(decision) {
    const meta = decision.plugin, call = callKey(meta), key = `${meta.gate}:${call}`;
    if (unscannedReason(meta.reasonCode) || unscannedReason(meta.policyReasonCode)) {
      this.failures.add(unscannedKey(meta, meta.policyReasonCode ?? meta.reasonCode));
      return;
    }
    this.failures.add(key);
    if ((meta.event === 'fail_open' && !this.completed.has(key) || meta.reasonCode === 'deferred_ask' && (this.completed.get(key)?.action ?? 'block') === 'block') && governs(meta)) {
      this.pending.set(call, decision);
      this.completed.set(key, decision);
    }
  }
  async replayLine(line) {
    const row = JSON.parse(line);
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('spool_row_invalid');
    const meta = withoutTransient(row);
    // A hook always writes these. A row without them names no call and is set aside.
    if (!['spend', 'burn', 'receipt'].includes(meta.gate) || [meta.sessionId, meta.toolUseId, meta.toolName].some(value => !identifier(value, null))) throw new Error('spool_row_invalid');
    if (!Object.hasOwn(row, 'hookOutcome')) {
      await this.failure(meta, 'deferred_fail_open');
      return;
    }
    const denied = row.hookOutcome === 'deny' && validDenial(row);
    // The person was asked in the host's own prompt. The host does not say what they answered; the receipt shows whether it ran.
    const question = row.hookOutcome === 'ask' ? /^approval_asked:([A-Za-z0-9_./:@-]{1,128})$/.exec(row.hookReason ?? '')?.[1] : undefined;
    const asked = question !== undefined && governs(meta) && (meta.gate === 'spend' || LAUNCH_QUESTION.test(question)), launch = meta.gate === 'burn';
    const mismatch = !denied && !asked && (row.hookOutcome !== 'allow' || Object.hasOwn(row, 'hookReason'));
    const unscanned = unscannedReason(row.reasonCode) && (denied && row.hookReason === row.reasonCode || !mismatch && row.hookOutcome === 'allow');
    const key = unscanned ? unscannedKey(meta, row.reasonCode) : `${meta.gate}:${callKey(meta)}`;
    if (this.failures.has(key) || asked && this.completed.get(key)?.plugin.reasonCode === 'deferred_ask') return;
    // A worker that finished this call late may have a denial on record. The hook had asked, so the person's answer counts.
    const late = this.completed.get(key), price = !denied && !mismatch && !launch && (!late || late.action === 'block') ? savedCharge(row) : null;
    // A launch the person was asked about is held until they answer, as the worker records it.
    const decision = this.basic(meta, denied || asked && launch ? 'block' : 'allow', unscanned ? row.reasonCode : denied ? 'deferred_fail_closed' : asked ? 'deferred_ask' : 'deferred_fail_open');
    decision.plugin.event = denied ? 'fail_closed' : asked ? 'decision' : 'fail_open';
    // The mode the hook answered in. Only enforce refuses; a row that does not say gets the current mode.
    if (!denied) {
      try { decision.enforcementMode = ['enforce', 'shadow'].includes(row.hookMode) ? row.hookMode : this.context(meta).mode; }
      catch { decision.enforcementMode = 'shadow'; }
    }
    if ((denied || asked) && !unscanned) decision.reasons.push(row.hookReason);
    if (unscanned && commandHold(row.reasonCode)) decision.reasons.push(...scanReasons(meta));
    // The same mark the worker puts on a call it asked the person about: an open question, not a plain allow.
    if (asked && launch) decision.plugin.asked = true; else if (asked) decision.plugin.approvalRuleId = question;
    if (launch && identifier(row.hookBurnReceipt, null)) decision.plugin.burnReceiptId = row.hookBurnReceipt;
    if (price) { decision.actor = price.actor; Object.assign(decision.plugin, {unitCostCents: price.cents, chargedCents: price.cents, chargedWindows: price.windows}); }
    // The link to the message that marked the session: with it, the person's yes clears the mark as usual.
    if ((denied || asked) && Array.isArray(row.hookCategories)) {
      await this.signMark(meta);
      Object.assign(decision.plugin, this.originFields(meta.sessionId), {originCategories: origin.CATEGORIES.filter(name => row.hookCategories.includes(name))});
    }
    if (mismatch) decision.reasons.push('hook_outcome_mismatch');
    // List the scan matches as the hook's policy had them. Only the hook chose the outcome.
    const guard = guardResult(meta.guardRuleIds ?? [], {rules: row.hookRules ?? {}}, denied || asked ? 'enforce' : 'shadow', meta.guardScanReason === 'guard_branch_unknown' ? ['GP003', 'GP004'] : []);
    if (guard.matches.length) { decision.plugin.guardPack = guard.matches; decision.plugin.guardPackMessage = guard.message; }
    await this.append(decision);
    this.rememberRecovered(decision);
    if (price) await this.charge(price, meta.sessionId);
  }
  async charge({actor, cents, windows}, sessionId) {
    this.addCharge(actor, cents);
    for (const window of windows) if (window.windowStart === startWindow(window.window)) await this.spendStore.incrementWindowSpend(window.scopeKey, window.window, cents);
    // Replay also runs before the team's caps are attached.
    if (this.teamCaps) this.teamCaps.debit('usd_cents', cents, sessionId); else this.teamDebits.push([cents, sessionId]);
  }
  async drainSpool() {
    for (const file of [this.loc.spool, this.loc.outcomes, this.loc.answers, this.loc.limits]) {
      // A queue that cannot be read waits for the next request. It never decides this one.
      try { await this.drainQueue(file); } catch (error) { if (ledgerErrors.has(error)) throw error; }
    }
  }
  async drainQueue(file) {
    const batch = file + '.recovering';
    // Recover an interrupted batch before handing off a fresh one. Rename BEFORE
    // reading so a concurrent client's append cannot be discarded unseen.
    if (!fs.existsSync(batch)) {
      try { fs.renameSync(file, batch); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    }
    const text = fs.readFileSync(batch, 'utf8');
    for (const line of text.split('\n')) {
      if (!line) continue;
      if (newerFormat(line)) { fs.appendFileSync(file, line + '\n', {mode: 0o600}); continue; }
      try { await this.replayLine(line); }
      catch (error) {
        // Nothing is wrong with the row when the ledger cannot be written: the whole batch stays for the
        // next drain, which skips the rows already recorded.
        if (ledgerErrors.has(error)) throw error;
        rejectLine(file, line);
      }
    }
    fs.unlinkSync(batch);
  }
  // Requests being answered, so a cross anchor waits for a quiet moment.
  async handle(message) {
    this.requestsInFlight++;
    try { return await this.handleRequest(message); }
    finally { this.requestsInFlight -= 1; }
  }
  async handleRequest(message) {
    // When the last call arrived: a session is read in a quiet moment (readAt).
    this.lastRequestAt = Date.now();
    const {meta, transient} = requestParts(message);
    const {unscanned, digestKeyFault} = message;
    if (Object.hasOwn(message, 'unscanned') && (!unscannedReason(unscanned) || !governs(meta))) return noAnswer();
    const commandScanHold = transient.commandScanHold;
    if (commandScanHold !== undefined && (!commandHold(commandScanHold) || meta.gate !== 'spend' || !governs(meta))) return noAnswer();
    let unscannedContext;
    if (unscanned) {
      try { unscannedContext = this.context(meta); } catch { /* The unreadable policy takes the legacy path. */ }
      if (!unscannedContext) return {output: allow()};
      if (unscannedContext.mode !== 'enforce') return {output: allow(), commandScanHoldConsidered: meta.requestId};
    }
    // A prompt only marks or clears the session; it never writes a failure row.
    try { await this.signMark(meta); } catch { /* The mark itself still holds. */ }
    if (meta.gate === 'prompt') return this.prompt(meta, transient.evidence);
    try {
      await this.drainSpool();
      if (unscanned) return await this.failure(meta, unscanned, transient, digestKeyFault, unscannedContext);
      await this.flushTeamCapsEvents();
      // Never part of this call's decision: a failure leaves the file for the next request.
      try { await this.drainModelSwitches(); } catch { /* Read again at the next request. */ }
      if (transient.model && meta.host === 'codex') { try { await this.observeModel(meta.sessionId, transient.model); } catch { /* Seen again at the next call. */ } }
      if (meta.gate === 'receipt') {
        try { return await this.receipt(meta); }
        finally { await this.observeInbound(meta, transient.evidence); }
      }
      if (meta.gate === 'spend' && SPAWN.has(meta.toolName)) return { output: allow() };
      const previous = meta.commandScanFailed ? undefined : this.completed.get(`${meta.gate}:${callKey(meta)}`);
      // A launch held for the person's answer is evaluated again, never replayed as a denial.
      const launchRecheck = previous?.plugin.launch && (previous.plugin.launch.maxDepth !== null || previous.plugin.launch.modelDecision !== 'off');
      if (previous && !launchRecheck && !meta.pageGuard && !previous.plugin.approvalNeeded && previous.plugin.asked !== true) {
        if (previous.action !== 'block') {
          const replay = {output: {...(previous.plugin.approvalRuleId ? {hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: previous.plugin.approvalRuleId === origin.REASON ? this.originAskReason(meta.sessionId) : `${askRuleLead(previous.plugin.approvalRuleId)} Allow this one call in the permission prompt.`}} : allow()), ...(previous.plugin.guardPackMessage ? {systemMessage: previous.plugin.guardPackMessage} : {})}};
          if (commandScanHold && previous.plugin.event === 'decision' && !previous.plugin.approvalRuleId) {
            try { if (this.context(meta).mode === 'shadow') return scanHoldReply(replay, commandScanHold, meta.requestId); }
            catch { /* The published replay survives an unreadable policy. */ }
          }
          return replay;
        }
        // A prior denial must not survive a switch to shadow mode.
        const {mode} = this.context(meta);
        if (mode === 'enforce') {
          return {output: /^burn_override:/.test(previous.plugin.reasonCode ?? '') ? stopDeny(overrideRefusal(meta.host))
            : previous.plugin.reasonCode === origin.REASON ? deny(this.originBlockReason(meta))
            : deny(previous.reasons.join('; '))};
        }
      }
      if (commandScanHold && this.failures.has(unscannedKey(meta, commandScanHold))) {
        const context = this.context(meta);
        if (context.mode === 'enforce') return await this.failure(meta, commandScanHold, transient, undefined, context);
      }
      // A command scan the hook could not run at all keeps the published error path.
      if (meta.commandScanFailed) {
        let context;
        if (commandScanHold) {
          try { context = this.context(meta); } catch { /* The default Guard Pack handles an unreadable policy. */ }
        }
        if (context && commandScanNeedsHold(context.mode, commandScanHold, failureGuard(meta).stop)) {
          return await this.failure(meta, commandScanHold, transient, undefined, context);
        }
        return await this.failure(meta, 'scan_incomplete');
      }
      if (meta.gate === 'burn') return await this.burn(meta, message.transcriptPath, message.workingDirectory, transient);
      return await this.spend(meta, transient);
    } catch {
      // A block the worker had already decided is returned as that block even
      // when the ledger append that followed it failed; the row is kept aside.
      const computed = this.computedBlocks.get(`${meta.gate}:${callKey(meta)}`);
      if (computed) { this.computedBlocks.delete(`${meta.gate}:${callKey(meta)}`); this.keepAside(computed.decision); return {output: this.decorate(computed.output, computed.license), warning: true, cause: 'ledger_append_failed'}; }
      if (answered(transient)) return noAnswer();
      // Preserve the published fault decision when the normal decision could not finish.
      return await this.failure(meta, unscanned ?? 'policy_or_runtime_error', transient, digestKeyFault, unscannedContext);
    }
  }
  // Rows the ledger refused (a full disk, a file changed outside the worker)
  // are kept beside it so the audit trail shows the gap; they carry no
  // signature because the chain could not take them.
  keepAside(decision) {
    try {
      const file = path.join(this.loc.data, 'ledger', 'unrecorded.ndjson');
      fs.mkdirSync(path.dirname(file), {recursive: true, mode: 0o700});
      fs.appendFileSync(file, JSON.stringify({keptAsideAt: new Date().toISOString(), decision}) + '\n', {mode: 0o600});
    } catch { /* Nothing else can be done for this row. */ }
  }
  async burn(meta, transcriptPath, workingDirectory, transient = {}) {
    const {config, license, mode} = this.context(meta);
    // What the hook saw of other agents' messages, before this launch is decided.
    await this.applyEvidence(meta, transient.evidence, config);
    const guard = guardResult(meta.guardRuleIds ?? [], config.guardPack, mode, meta.guardScanReason === 'guard_branch_unknown' ? ['GP003', 'GP004'] : []);
    // A launch while the team's shared token cap is reached is refused like an
    // org cap: in enforce it stops here; in shadow the mirror records it.
    const team = SPAWN.has(meta.toolName) ? await this.teamGate(meta, 0) : {block: false, failOpen: []};
    if (SPAWN.has(meta.toolName) && answered(transient)) return noAnswer();
    const stop = guard.stop ? {reasonCode: 'guard_pack', message: guard.message, ids: guard.matches.filter(rule => rule.action === 'stop').map(rule => rule.id)}
      : team.block && mode === 'enforce' ? {reasonCode: 'team_cap_reached', message: teamCapText(team), ids: ['team_cap_reached']} : null;
    if (stop) {
      const blocked = this.basic(meta, 'block', stop.reasonCode); blocked.reasons = [stop.message];
      if (guard.matches.length) { blocked.plugin.guardPack = guard.matches; blocked.plugin.guardPackMessage = guard.message; }
      if (!guard.stop) { blocked.reasons = ['team_cap_reached']; blocked.plugin.teamCap = {kind: team.kind, windowResetsAt: team.windowResetsAt}; }
      Object.assign(blocked.plugin, this.originFields(meta.sessionId));
      this.licenseMetadata(blocked, license, mode);
      this.computedBlocks.set(`burn:${callKey(meta)}`, {decision: blocked, output: deny(stop.message), license: {...license, mode}});
      await this.append(blocked); this.computedBlocks.delete(`burn:${callKey(meta)}`);
      this.completed.set(`burn:${callKey(meta)}`, blocked);
      this.notifyStop(config, blocked, stop.ids, stop.message);
      return {output: this.decorate(deny(stop.message), {...license, mode})};
    }
    if (matchingExternalBurn(meta, workingDirectory)) {
      if (SPAWN.has(meta.toolName)) {
        const mirror = this.basic(meta, 'shadow', 'burn_external_hook');
        if (guard.matches.length) { mirror.plugin.guardPack = guard.matches; mirror.plugin.guardPackMessage = guard.message; }
        Object.assign(mirror.plugin, this.originFields(meta.sessionId));
        this.licenseMetadata(mirror, license, mode);
        const facts = this.burnFacts(meta.sessionId, transcriptPath);
        this.observeTeamTokens(meta, facts.view);
        this.teamMarks(mirror, team);
        const result = await this.launchAdmission(meta, config, mode, mirror, {...allow(), ...(guard.warning ? {systemMessage: guard.message} : {})}, require('./launch-policy.cjs').observedTokens(facts.view));
        await this.append(mirror); this.completed.set(`burn:${callKey(meta)}`, mirror);
        if (mirror.action !== 'block' || mirror.plugin.asked) this.pending.set(callKey(meta), mirror);
        return result;
      }
      return {output: {...allow(), ...(guard.warning ? {systemMessage: guard.message} : {})}};
    }
    // Fresh installs enforce: Burn's policy is written, once, before the first
    // spawn this plugin gates in enforce mode.
    if (mode === 'enforce' && SPAWN.has(meta.toolName)) await this.seedBurnPolicy(meta);
    if (!this.gateway) this.gateway = new burn.Gateway(burnHome());
    const slow = this.slowSession(meta, transcriptPath);
    if (slow && !SPAWN.has(meta.toolName)) {
      // An ordinary call in a session that is slow to read: answered now, read afterwards (afterReply). The
      // burn gate decides nothing for an ordinary call; what the read yields is Burn's counts and its notes,
      // and a note found by the last read is given with this answer.
      if (!slow.pending) slow.pendingSince = Date.now();
      slow.pending = {meta: withoutTransient(meta), transcriptPath, mode};
      if (slow.failed) { slow.failed = false; throw new Error('burn_internal_error'); }
      const notes = [slow.message, guard.warning ? guard.message : null].filter(Boolean);
      slow.message = null;
      return { output: { ...allow(), ...(notes.length ? { systemMessage: notes.join(' ').replace(/[\r\n]+/g, ' ') } : {}) } };
    }
    // Read before the answer: every call of an ordinary session, and every launch. For a launch in a slow
    // session Burn's notes are left to the next read after an answer; its counts are read here, fresh.
    const readStarted = performance.now();
    if (SPAWN.has(meta.toolName) && answered(transient)) return noAnswer();
    const {decision, output, observationFailed} = this.invokeBurn(meta, transcriptPath, mode, slow ? {advisory: false} : {});
    // Burn may have waited for its lock.
    if (SPAWN.has(meta.toolName) && answered(transient)) return noAnswer();
    if (meta.host === 'claude-code' && transcriptPath) { const state = this.readState(meta.sessionId); if (!slow) { state.lastMs = performance.now() - readStarted; state.lastEnd = Date.now(); } }
    if (decision?.failedClosed || observationFailed) throw new Error('burn_internal_error');
    // The tokens Burn just read for this session draw on the team's shared cap.
    this.observeTeamTokens(meta, this.gateway.peek(meta.sessionId));
    const verdict = output.hookSpecificOutput?.permissionDecision;
    // Held behind Claude Code's own permission prompt: the person answers.
    const asked = verdict === 'ask' && decision?.blocked === true;
    if (decision) {
      const mirror = this.basic(meta, mode === 'shadow' && !license.paid ? 'shadow' : (decision.blocked ? 'block' : decision.wouldBlock ? 'shadow' : 'allow'), `burn_${decision.verdict.toLowerCase()}`);
      mirror.enforcementMode = decision.mode;
      mirror.plugin.burnReceiptId = decision.receipt?.receiptId ?? decision.decisionId;
      if (asked) mirror.plugin.asked = true;
      if (guard.matches.length) { mirror.plugin.guardPack = guard.matches; mirror.plugin.guardPackMessage = guard.message; }
      Object.assign(mirror.plugin, this.originFields(meta.sessionId));
      this.teamMarks(mirror, team);
      this.licenseMetadata(mirror, license, decision.mode);
      const admission = await this.launchAdmission(meta, config, mode, mirror, {...output, ...(guard.warning ? {systemMessage: [output.systemMessage, guard.message].filter(Boolean).join('\n')} : {})}, require('./launch-policy.cjs').observedTokens(this.gateway.peek(meta.sessionId)));
      await this.append(mirror); this.completed.set(`burn:${callKey(meta)}`, mirror);
      // The person is already looking at the prompt for an asked launch.
      if (decision.verdict === 'STOP' && decision.blocked && !asked) {
        const stops = decision.report.findings.filter(finding => finding.verdict === 'STOP');
        this.notifyStop(config, mirror, stops.map(finding => finding.detector), stops.map(finding => finding.summary).filter(Boolean).join(' '));
      }
      if (mirror.action !== 'block' || mirror.plugin.asked) this.pending.set(callKey(meta), mirror);
      if (admission.changed) return admission;
    }
    if (asked) return {output: {hookSpecificOutput: output.hookSpecificOutput}};
    // The STOP box is Burn's own text and keeps its lines.
    if (verdict === 'deny') return { output: this.decorate(stopDeny(output.hookSpecificOutput.permissionDecisionReason), {...license, mode}) };
    const messages = [output.systemMessage, guard.warning ? guard.message : null].filter(Boolean);
    return { output: { ...allow(), ...(messages.length ? { systemMessage: messages.join(' ').replace(/[\r\n]+/g, ' ') } : {}) } };
  }
  async launchAdmission(meta, config, mode, mirror, output, sessionTokens) {
    if (!SPAWN.has(meta.toolName)) return {output};
    const {launch, routed, routing, reasons} = await require('./launch-review.cjs').reviewLaunch({meta, config, mode, sessionTokens, store: this.spendStore});
    mirror.plugin.launch = launch;
    const initial = output.hookSpecificOutput?.permissionDecision;
    // A launch asked for by another agent's message waits for the owner.
    const untrusted = this.originCheck(meta, config, {launch: true});
    if (untrusted) mirror.plugin.originCategories = untrusted.categories;
    if (untrusted?.action === 'block' && mode === 'enforce' && initial !== 'deny') {
      mirror.action = 'block'; mirror.reasons.push(origin.REASON);
      return {output: deny(this.originBlockReason(meta)), changed: true};
    }
    if (untrusted?.action === 'ask') reasons.push(this.originAskReason(meta.sessionId));
    let held = false;
    if (reasons.length && mode === 'enforce' && initial !== 'deny') {
      const why = reasons.join(' ');
      if (meta.host === 'claude-code' && ['default', 'manual', 'acceptEdits', 'auto', 'plan'].includes(meta.permissionMode)) {
        output = {...output, ...require('./common.cjs').ask([output.hookSpecificOutput?.permissionDecisionReason, why, 'Allow this one launch? If you say no, nothing starts.'].filter(Boolean).join('\n'))};
        mirror.plugin.asked = true; held = true;
      } else if (!require('./policy-approval.cjs').consume(this.loc.data, meta, config)) {
        require('./policy-approval.cjs').requestApproval(this.loc.data, meta, config, Date.now(), launch.depthDecision === 'over_limit' ? 'max_depth' : untrusted ? origin.REASON : 'helper_model');
        output = deny(`${why} The launch is paused until you allow it. ${this.holdInstruction(meta)}`);
        mirror.plugin.approvalNeeded = true; held = true;
      } else if (untrusted) mirror.plugin.approved_by = 'owner';
      if (held) mirror.action = 'block';
      if (launch.depthDecision === 'over_limit' || launch.modelDecision === 'suggestion') mirror.reasons.push(launch.depthDecision === 'over_limit' ? 'launch_depth_limit' : 'helper_model_suggestion');
      if (untrusted) mirror.reasons.push(origin.REASON);
    } else if (untrusted) {
      // Shadow mode records what it would have asked.
      mirror.reasons.push(origin.REASON);
      if (mirror.action === 'allow') mirror.action = 'shadow';
    }
    let modelPatch;
    if (launch.modelDecision === 'rewrite' && output.hookSpecificOutput?.permissionDecision !== 'deny') {
      modelPatch = launch.toModel;
      mirror.modelRequested = routed.modelRequested; mirror.modelResolved = routed.modelResolved;
      if (!held && mirror.action !== 'block') mirror.action = 'downgrade';
      mirror.reasons.push(...routed.reasons);
    } else if (launch.modelDecision === 'rewrite') launch.modelDecision = 'unchanged';
    if (launch.depthDecision === 'lineage_unavailable' && mode === 'enforce') output = {...output, systemMessage: [output.systemMessage, 'AgentGuard cannot verify launch depth here. The existing count limit still applies.'].filter(Boolean).join('\n')};
    const missingUsage = routing?.enabled && sessionTokens === null;
    if (missingUsage) output = {...output, systemMessage: [output.systemMessage, 'AgentGuard cannot read session token usage here. The helper model stays unchanged.'].filter(Boolean).join('\n')};
    return {output, ...(modelPatch ? {modelPatch} : {}), changed: held || !!modelPatch || launch.depthDecision === 'lineage_unavailable' || missingUsage};
  }
  // Fresh installs enforce. Burn's own first-run default is shadow, so a
  // machine with no Burn policy file recorded every STOP and refused none.
  // While this plugin enforces, it writes Burn's shipped policy in enforce mode
  // once. An existing file is never replaced: a person who chose shadow keeps
  // shadow. The link is atomic and fails if a file appeared meanwhile.
  async seedBurnPolicy(meta) {
    const home = burnHome(), file = path.join(home, 'burn-policy.json');
    if (fs.existsSync(file)) return false;
    const text = JSON.stringify({...burn.DEFAULT_POLICY, mode: 'enforce'}, null, 2) + '\n';
    let created = false;
    try {
      fs.mkdirSync(home, {recursive: true, mode: 0o700});
      const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(temporary, text, {flag: 'wx', mode: 0o600});
      try {
        try { fs.linkSync(temporary, file); created = true; }
        catch (error) {
          if (error.code === 'EEXIST') return false;
          // A volume without hard links still never overwrites an existing file.
          fs.copyFileSync(temporary, file, fs.constants.COPYFILE_EXCL); created = true;
        }
      } finally { try { fs.unlinkSync(temporary); } catch { /* Already gone. */ } }
    } catch { return false; } // An unwritable home leaves Burn's own behavior in place.
    if (!created) return false;
    const row = this.basic({toolName: 'burn_policy', sessionId: meta.sessionId, toolUseId: crypto.randomUUID(), gate: 'control'}, 'allow', 'burn_policy_seeded');
    row.plugin = {...row.plugin, event: 'burn_policy_seeded', burnPolicyMode: 'enforce', burnPolicySha256: crypto.createHash('sha256').update(text).digest('hex')};
    // A ledger that refuses the row keeps it beside the chain; the spawn is still gated.
    try { await this.append(row); } catch { this.keepAside(row); }
    return true;
  }
  async spend(meta, transient = {}) {
    const {config, license, mode} = this.context(meta), session = config.sessions?.[meta.sessionId] ?? {};
    // What the hook saw of other agents' messages, before this call is decided.
    await this.applyEvidence(meta, transient.evidence, config);
    const local = localDecision({...meta, host: meta.host ?? hostContext().host}, {config, mode});
    const {guard, command, askRule, overrideAttempt, provider, model, capability, unitCostCents, requiredCapability} = local;
    let {reason} = local;
    const actor = callActor(config, meta, provider);
    // A request from another agent's message, in a configured category: held
    // for the owner (ask) or refused (block), decided before caps.
    let untrusted = this.originCheck(meta, config, {categories: transient.categories, capability});
    // An agent network's own send: a plain reply to the agent that last
    // messaged this session runs; files, a notification or another recipient
    // wait for the owner, marked or not. Only key names reach this point.
    const send = transient.evidence?.send && origin.settings(config).action !== 'off' ? transient.evidence.send : null;
    const reply = Boolean(send && !send.extras.length && send.recipient && send.recipient === this.lastPeers.get(meta.sessionId));
    if (reply) untrusted = null;
    const sendHold = Boolean(send && !reply);
    const originBlocks = (untrusted?.action === 'block' || sendHold && this.originState(meta.sessionId).tainted && origin.settings(config).action === 'block') && mode === 'enforce';
    if (originBlocks) reason ||= origin.REASON;
    let decision;
    const scanHold = commandScanNeedsHold(mode, transient.commandScanHold);
    const caps = activeCaps(config, meta);
    // A call with no price spends nothing, whatever has been spent before it.
    const sessionCap = unitCostCents > 0 && caps.find(cap => cap.window === 'per_session' && cap.action !== 'allow'
      && !Object.entries(cap.selector ?? {}).some(([key, value]) => actor[key] !== value)
      && this.charges(meta.sessionId).filter(charge => charge.actor.tenantId === actor.tenantId
        && Object.entries(cap.selector ?? {}).every(([key, value]) => charge.actor[key] === value)).reduce((sum, charge) => sum + charge.cents, 0) + unitCostCents > cap.amountCents);
    if (sessionCap && sessionCap.action === 'block') reason ||= 'cap:per_session';
    // The team's shared caps, from the worker's cache: a reached cap is an org
    // cap whose action is block, until its window resets.
    const team = await this.teamGate(meta, unitCostCents);
    if (answered(transient)) return noAnswer();
    if (team.block) reason ||= 'team_cap_reached';
    let approvalOutput, commandHeld = false, approvedOnce = false, approvedQuestion = false;
    const approvals = require('./policy-approval.cjs');
    const once = this.holdInstruction(meta);
    if (command?.action === 'block' && command.allowOnce && reason === `command_rule:${command.id}` && mode === 'enforce' && !originBlocks) {
      approvedOnce = approvals.consume(this.loc.data, meta, config, Date.now(), scanHold);
      if (approvedOnce) reason = undefined;
      else { approvals.requestApproval(this.loc.data, meta, config, Date.now(), command.id); commandHeld = true; }
    }
    const originAsk = untrusted?.action === 'ask', sendAsk = sendHold && reason !== origin.REASON;
    const originAskMessage = originAsk ? this.originAskReason(meta.sessionId) : null;
    const approvalRule = askRule ?? (originAsk ? origin.REASON : sendAsk ? origin.SEND_REASON : null);
    // The owner's yes answers the mark only if the hold was requested while the session was marked. An approval
    // given before another agent's message arrived lets that one call run and leaves the mark in place.
    const markedSince = Date.parse(this.originState(meta.sessionId).since);
    let approvedByOwner = Boolean(approvedOnce) && Boolean(untrusted || sendHold)
      && Number.isFinite(approvedOnce.created) && Number.isFinite(markedSince) && approvedOnce.created >= markedSince;
    if (!reason && approvalRule && mode === 'enforce' && !approvedOnce) {
      if (meta.host === 'claude-code') approvalOutput = {hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason:
        [askRule ? `${askRuleLead(askRule)} Allow this one call in the permission prompt.` : null, originAskMessage, sendAsk ? origin.SEND_TEXT : null].filter(Boolean).join(' ')}};
      else if (!(approvedQuestion = approvals.consume(this.loc.data, meta, config, Date.now(), scanHold))) {
        // The token never reaches the model or the ledger. The operator lists
        // held calls with `policy-cli pending` in their own terminal.
        approvals.requestApproval(this.loc.data, meta, config, Date.now(), approvalRule);
        const message = [askRule ? askRuleLead(askRule) : null, originAskMessage, sendAsk ? origin.SEND_TEXT : null, once].filter(Boolean).join(' ');
        const held = this.basic(meta, 'block', `approval_required:${approvalRule}`, actor); held.plugin.approvalNeeded = true;
        if (guard.matches.length) { held.plugin.guardPack = guard.matches; held.plugin.guardPackMessage = guard.message; }
        Object.assign(held.plugin, this.originFields(meta.sessionId), untrusted ? {originCategories: untrusted.categories} : {}, send ? {agentSend: {reply, extras: send.extras}} : {});
        if (originAsk && askRule) held.reasons.push(origin.REASON);
        if (sendAsk && approvalRule !== origin.SEND_REASON) held.reasons.push(origin.SEND_REASON);
        if (meta.guardScanReason) held.reasons.push(`guard_scan:${meta.guardScanReason}`);
        this.licenseMetadata(held, license, mode); await this.append(held); this.completed.set(`spend:${callKey(meta)}`, held);
        return {output: deny(message)};
      } else if (originAsk || sendAsk) approvedByOwner = true;
    }
    const policy = { ...basePolicy, scope: { tenantId: actor.tenantId }, mode, caps: unitCostCents > 0 ? caps.filter(cap => cap.window !== 'per_session') : [], ...(requiredCapability ? { requiredCapability } : {}) };
    const call = {scope: actor, provider, model, inputTokens: 1000, outputTokens: 0, capabilityClaim: capability};
    if (reason && mode === 'enforce') decision = this.basic(meta, 'block', reason, actor);
    else {
      sdk.setCostOverride(model, {inputCentsPerKtok: unitCostCents, outputCentsPerKtok: 0});
      // The public policy evaluator is local and already handles scoped caps.
      // Session startup owns license resolution; no SDK license request belongs
      // inside this hook's decision path.
      let store = this.spendStore;
      const canHold = scanHold && !approvalOutput;
      if (canHold) {
        // Check caps with the published evaluator. A held call cannot reserve spend.
        const getWindowSpend = store.getWindowSpend.bind(store);
        store = {getWindowSpend, incrementWindowSpend: async (scope, window, cents) => await getWindowSpend(scope, window) + cents};
      }
      decision = await sdk.evaluatePolicy(policy, call, store);
      if (canHold) {
        if (decision.action !== 'block') return this.failure(meta, transient.commandScanHold, transient, undefined, {license, mode});
        if (approvedOnce || approvedQuestion) approvals.consume(this.loc.data, meta, config);
      }
      const basis = sdk.costBasisFor(decision.modelResolved);
      if (basis) decision.costBasis = basis;
      decision.reasons = [reason ?? (decision.action === 'block' ? 'spend_or_capability_policy_blocked' : decision.action === 'shadow' ? 'shadow_policy_would_block' : 'tool_policy_allowed')];
      if (mode === 'shadow' && decision.action === 'block') {
        // Capability gates normally fail closed even in the SDK's shadow mode.
        // The shadow fallback observes every tool, including these calls, and keeps
        // their actual configured unit cost in its shared window accounting.
        await sdk.adjustPolicyWindowSpend(policy, this.spendStore, unitCostCents, call);
        decision.projectedCents = unitCostCents;
        decision.action = 'shadow';
      }
      if (mode === 'shadow' && (!license.paid || reason)) decision.action = 'shadow';
      if ((guard.warning || sessionCap || team.block) && decision.action === 'allow') decision.action = 'shadow';
      // Shadow mode records what the untrusted-origin check would have held.
      if ((untrusted || sendHold) && mode !== 'enforce' && decision.action === 'allow') decision.action = 'shadow';
    }
    decision.plugin = { ...meta, event: 'decision', capabilityTier: capability, unitCostCents,
      chargedCents: decision.action === 'block' ? 0 : unitCostCents, chargedWindows: decision.action === 'block' ? [] : chargeWindows(caps, actor),
      ...(reason ? { reasonCode: reason } : {}), ...this.originFields(meta.sessionId),
      ...(untrusted ? {originCategories: untrusted.categories} : {}), ...(send ? {agentSend: {reply, extras: send.extras}} : {}),
      ...(approvedByOwner ? {approved_by: 'owner'} : {}) };
    if (untrusted && reason !== origin.REASON) decision.reasons.push(origin.REASON);
    if (sendHold && reason !== origin.REASON) decision.reasons.push(origin.SEND_REASON);
    if (guard.matches.length) { decision.plugin.guardPack = guard.matches; decision.plugin.guardPackMessage = guard.message; decision.reasons.push(...guardReasons(guard)); }
    if (sessionCap) decision.reasons.push('cap:per_session');
    if (team.block && reason !== 'team_cap_reached') decision.reasons.push('team_cap_reached');
    if (team.block) decision.plugin.teamCap = {kind: team.kind, windowResetsAt: team.windowResetsAt};
    if (team.failOpen.length) decision.reasons.push('team_caps_unavailable');
    decision.reasons.push(...scanReasons(meta));
    if (commandHeld) decision.plugin.approvalNeeded = true;
    if (approvalOutput && decision.action !== 'block') decision.plugin.approvalRuleId = approvalRule;
    this.licenseMetadata(decision, license, mode);
    const explanation = reason === 'team_cap_reached' ? ` ${teamCapText(team)}` : builtInExplanation(meta, reason);
    // An override attempt is answered in Burn's words, which tell the agent to ask the person.
    const refusedOverride = overrideAttempt !== undefined && reason === overrideAttempt;
    const refusal = () => refusedOverride ? stopDeny(overrideRefusal(meta.host))
      : commandHeld ? deny([`AgentGuard rule ${command.id} stopped this call.`, untrusted ? origin.originCauseSentence(this.originState(meta.sessionId).originTool) : null, once].filter(Boolean).join(' '))
      : reason === origin.REASON ? deny(this.originBlockReason(meta))
      // Another rule refused the call in a session that also refuses requests from another agent's message
      // (action block): say so and where to look, so the person is not left with a bare rule id.
      : deny(decision.reasons.join('; ') + explanation + (originBlocks ? ` ${this.originBlockReason(meta)}` : ''));
    if (decision.action === 'block') this.computedBlocks.set(`spend:${callKey(meta)}`, {decision, output: refusal(), license: {...license, mode}});
    await this.append(decision); this.computedBlocks.delete(`spend:${callKey(meta)}`);
    if (decision.action !== 'block' && unitCostCents) this.addCharge(actor, unitCostCents);
    // A priced call that runs draws its unit cost on the team's shared cents.
    if (decision.action !== 'block' && unitCostCents && this.teamCaps) { try { this.teamCaps.debit('usd_cents', unitCostCents, meta.sessionId); } catch { /* Recorded in the cache next time. */ } }
    this.completed.set(`spend:${callKey(meta)}`, decision);
    if (decision.action === 'block' && mode === 'enforce' && !refusedOverride) {
      const ids = guard.matches.filter(rule => rule.action === 'stop').map(rule => rule.id);
      this.notifyStop(config, decision, ids.length ? ids : [decision.triggeredCap ? `cap:${decision.triggeredCap.window}` : reason || 'tool_policy'], ids.length ? guard.message : decision.reasons?.join('; '));
    }
    if (decision.action !== 'block') this.pending.set(callKey(meta), decision);
    return scanHoldReply({ output: decision.action === 'block' ? this.decorate(refusal(), {...license, mode}) : {...(approvalOutput ?? allow()), ...(guard.warning ? {systemMessage: guard.message} : {})} }, transient.commandScanHold, meta.requestId);
  }
  async receipt(meta) {
    await this.reconcileExternal(meta.sessionId, meta.toolUseId);
    const original = this.pending.get(callKey(meta));
    if (!original) return this.failure(meta, 'outcome_without_decision');
    const durationMs = meta.durationMs ?? Math.max(0, Date.now() - Date.parse(original.timestamp));
    const { decision } = await this.outcomes.recordOutcomeReceipt({ flow: outcomeFlow(meta), decisionId: original.decisionId,
      status: meta.success === null ? 'unknown' : meta.success ? 'completed' : 'failed', durationMs, outputBytes: meta.outputBytes,
      totalCostCents: original.plugin.unitCostCents ?? 0 });
    decision.originalDecisionId = original.decisionId; decision.actor = original.actor;
    decision.plugin = { ...meta, ...(original.plugin.launch ? {launch: original.plugin.launch} : {}), event: 'outcome', decisionId: original.decisionId, durationMs, durationSource: meta.durationSource ?? 'elapsed_since_decision' };
    // A call that came from another agent's message keeps that link, and one
    // held for the owner (by AgentGuard's own prompt or approval ticket, never
    // by a tool's answer text) that then ran says who approved it.
    const marked = original.plugin.origin === origin.ORIGIN;
    const ownerYes = original.plugin.asked === true || typeof original.plugin.approvalRuleId === 'string' || original.plugin.approved_by === 'owner';
    if (marked) Object.assign(decision.plugin, {origin: origin.ORIGIN, delegation_entry_hash: original.plugin.delegation_entry_hash ?? null});
    if ((marked || original.plugin.agentSend) && ownerYes) decision.plugin.approved_by = 'owner';
    this.failureLicense(decision, meta);
    await this.append(decision); this.pending.delete(callKey(meta));
    // The owner approved a call held because of another agent's message, and
    // it ran: the owner is back, so the mark clears.
    if (marked && ownerYes && (Array.isArray(original.plugin.originCategories) || original.plugin.agentSend)) await this.clearTaint(meta, 'owner_approval');
    return { output: {} };
  }
  // Claude runs separate hooks concurrently. Its standalone Burn hook alone
  // reserves the count; import the signed verdict after hooks finish, before
  // linking a host outcome or closing the session. Old or unverifiable Burn
  // receipts leave an explicit gap, never an invented allow or approval.
  async reconcileExternal(sessionId, toolUseId) {
    if (typeof burn.readSpawnAdmission !== 'function') return;
    for (const [key, original] of this.completed) {
      const m = original.plugin;
      if (m.sessionId !== sessionId || (toolUseId && m.toolUseId !== toolUseId) ||
          ![m.reasonCode, m.policyReasonCode].includes('burn_external_hook')) continue;
      let external;
      try { external = burn.readSpawnAdmission(burnHome(), sessionId, m.toolUseId); }
      catch { continue; }
      if (!external) continue;
      const row = structuredClone(original), payload = external.payload;
      row.decisionId = crypto.randomUUID(); row.timestamp = new Date().toISOString();
      for (const field of ['reasonCode', 'policyReasonCode']) if (row.plugin[field] === 'burn_external_hook') row.plugin[field] = 'burn_external_verified';
      row.reasons = row.reasons.filter(reason => reason !== 'burn_external_hook');
      row.reasons.push('burn_external_verified');
      row.plugin.externalReceiptHash = burn.receiptDigest(external);
      row.plugin.externalDecisionId = payload.decisionId;
      if (payload.blocked) {
        row.action = 'block';
        if (payload.reasons.includes('decision:ask')) row.plugin.asked = true;
        else delete row.plugin.asked;
      } else if (row.action === 'shadow') {
        row.action = payload.policy.mode === 'shadow' && payload.verdict === 'STOP' ? 'shadow' : 'allow';
      }
      await this.append(row); this.completed.set(key, row);
      if (row.action !== 'block' || row.plugin.asked) this.pending.set(callKey(m), row);
      else this.pending.delete(callKey(m));
    }
  }
}
module.exports = { Engine, validatePolicy };
