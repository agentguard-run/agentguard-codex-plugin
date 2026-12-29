'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {warmBudget, coldBudget, LAUNCH_MS, hookDeadline} = require('./budget.cjs');
const { locations, allow, metadata, identifier, spoolFailure, writeWorkerPid, hostContext, normalizeHookOutput, takeWorking, SPAWN, envelopeMetadata, unscannedReason, commandHold, UNSCANNED_INPUT, UNSCANNED_DIGEST, UNSCANNED_INTERNAL } = require('./common.cjs');
const {DigestKeyFileError} = require('./digest-key.cjs');

function ensurePrivateIpc(loc) {
  fs.mkdirSync(loc.data, { recursive: true, mode: 0o700 });
  fs.mkdirSync(loc.ipc, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(loc.ipc);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
      (process.getuid && stat.uid !== process.getuid())) throw new Error('ipc_directory_not_private');
}
function readPrivate(file, maxBytes = 32768) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes || (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())) throw new Error('ipc_file_not_private');
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}
function writePrivate(file, contents) {
  const temporary = file + '.tmp-' + crypto.randomUUID();
  try { fs.writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600 }); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch {} }
}
function writeMessage(file, message) {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text) > 32768) throw new Error('ipc_message_too_large');
  writePrivate(file, text);
}
function workerReady(loc) {
  try {
    const ready = JSON.parse(readPrivate(loc.ready));
    const pid = Number(readPrivate(loc.lock));
    if (ready.pid !== pid || !Number.isSafeInteger(pid) || pid < 1) return false;
    process.kill(pid, 0); return true;
  } catch { return false; }
}
async function request(message, options = {}) {
  const loc = locations(options.data);
  if (message.meta && !message.meta.requestId) message.meta.requestId = crypto.randomUUID();
  // Every sender goes through here: what the worker must not sign leaves `meta`
  // before the message is written, whichever worker version reads it.
  if (message.meta) {
    const working = takeWorking(message.meta);
    if (Object.keys(working).length) message.working = working;
    if (message.meta.gate === 'spend' && Object.hasOwn(message.meta, 'commandScanHold')) message.commandScanHold = message.meta.commandScanHold;
    delete message.meta.commandScanHold;
  }
  const gate = message.meta?.gate;
  const warm = workerReady(loc);
  if (options.startWorker === false && !warm) return {};
  const budget = options.timeoutMs ?? (warm ? warmBudget(loc.data, gate) : coldBudget(gate));
  const now = Date.now();
  const expires = options.hookStart === undefined ? now + budget : hookDeadline(gate, options.hookStart, now, budget);
  if (expires <= now) throw new Error('worker_timeout');
  // The person asked, from the pane, for this version's worker to take over from an older one.
  if (options.startWorker !== false && !options.noSwitch) { try { require('./worker-switch.cjs').maybeStart(loc, message); } catch { /* The call goes on as usual. */ } }
  ensurePrivateIpc(loc);
  const id = `${Date.now().toString().padStart(16, '0')}-${process.hrtime.bigint()}-${crypto.randomUUID()}`;
  const input = path.join(loc.ipc, id + '.request');
  const output = path.join(loc.ipc, id + '.response');
  if (Date.now() >= expires) throw new Error('worker_timeout');
  // Send exactly the cutoff the timer uses, outside the signed metadata. After it this hook answers and records the call itself.
  writeMessage(input, gate === 'spend' || gate === 'burn' && options.launch ? {...message, deadlineMs: expires, hookRecords: true} : message);
  return new Promise((resolve, reject) => {
    let finished = false, started = false, poll;
    const deadline = setTimeout(() => done(new Error('worker_timeout')), Math.max(0, expires - Date.now()));
    function done(error, value) {
      if (finished) return; finished = true; clearTimeout(deadline); clearTimeout(poll);
      try { fs.unlinkSync(input); } catch {}
      try { fs.unlinkSync(output); } catch {}
      error ? reject(error) : resolve(value);
    }
    function startWorker() {
      if (started || options.startWorker === false) return; started = true;
      try {
        let owner;
        try { owner = Number(readPrivate(loc.lock)); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (owner !== undefined) {
          if (!Number.isSafeInteger(owner) || owner < 1) throw new Error('invalid_worker_owner');
          try { process.kill(owner, 0); return; }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
          // An exclusive retirement claim prevents simultaneous cold clients
          // from replacing a newly acquired worker lock.
          const retiring = loc.lock + '.retiring';
          const claim = fs.openSync(retiring, 'wx', 0o600); fs.closeSync(claim);
          try {
            if (Number(readPrivate(loc.lock)) !== owner) return;
            try { process.kill(owner, 0); return; } catch (error) { if (error.code !== 'ESRCH') throw error; }
            fs.unlinkSync(loc.lock);
          } finally { fs.unlinkSync(retiring); }
        }
        const fd = fs.openSync(loc.lock, 'wx', 0o600);
        fs.writeFileSync(fd, String(process.pid)); fs.closeSync(fd);
        const child = spawn(process.execPath, [path.join(__dirname, 'daemon.cjs')], { detached: true, stdio: 'ignore', env: process.env });
        if (child.pid) writeWorkerPid(loc.lock, child.pid);
        child.on('error', () => done(new Error('worker_start'))); child.unref();
      } catch (error) { if (error.code !== 'EEXIST') done(error.message === 'ipc_file_not_private' ? error : new Error('worker_start')); }
    }
    function receive() {
      if (finished) return;
      if (Date.now() >= expires) return done(new Error('worker_timeout'));
      try { const result = JSON.parse(readPrivate(output)); if (result?.transportError) throw new Error('worker_response'); done(null, result); return; }
      catch (error) { if (error.code !== 'ENOENT') { done(error.message === 'ipc_file_not_private' ? error : new Error('worker_response')); return; } }
      if (!warm) startWorker();
      poll = setTimeout(receive, 1);
    }
    receive();
  });
}
function hookOutput(output, options = {}) { return normalizeHookOutput(output, options); }
// Burn needs time to count a launch. Spend already has its own longer defaults.
function launchWait(meta, data) {
  if (meta.gate === 'spend') return {};
  let launch = false;
  try { launch = SPAWN.has(meta.toolName); } catch { launch = false; }
  return launch ? {launch: true, timeoutMs: Math.max(LAUNCH_MS, warmBudget(locations(data).data))} : {};
}

// A launch is answered by then whatever Burn's lock does: the host ends this hook at fifteen seconds.
const LAUNCH_END_MS = 11000;
const UNSCANNED_WORKER_VERSION = '0.7.22';
const LEGACY_ERROR = 'agentguard: internal error; allowed tool call; audit recovery queued when storage is writable.\n';

function plainObject(value) {
  return value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function checkReply(reply, requestId, reason) {
  if (!plainObject(reply) || Object.hasOwn(reply, 'output') && !plainObject(reply.output)) return {};
  const output = reply.output;
  const hook = output?.hookSpecificOutput;
  if (output && Object.hasOwn(output, 'hookSpecificOutput') && !plainObject(hook)) return {};
  const decision = hook?.permissionDecision;
  if (hook && Object.hasOwn(hook, 'permissionDecision') && !['allow', 'ask', 'deny'].includes(decision)) return {};
  if (hook && Object.hasOwn(hook, 'updatedInput') && !plainObject(hook.updatedInput)) return {};
  const permission = hook?.hookEventName === 'PreToolUse' ? decision : undefined;
  const acknowledge = Object.hasOwn(reply, 'commandScanHoldConsidered');
  // A hold flag that is present and not a boolean is a malformed claim of a hold: nothing in the reply is honoured.
  if (Object.hasOwn(reply, 'unscanned') && typeof reply.unscanned !== 'boolean') return {};
  const hold = reply.unscanned === true;
  if (hold && (!reason || reply.hookReason !== reason || permission !== 'deny' ||
      typeof hook.permissionDecisionReason !== 'string' || !hook.permissionDecisionReason.trim())) return {};
  if (acknowledge && (typeof requestId !== 'string' || reply.commandScanHoldConsidered !== requestId || !permission)) {
    // The acknowledgement is outside the host output. A safe allow, including
    // the host's empty allow, can stand if the last check finds no hold due.
    return decision === undefined || permission === 'allow' ? {reply: {output}} : {};
  }
  return {reply, hold, settled: ['deny', 'ask'].includes(permission) || acknowledge && permission === 'allow'};
}

async function answerUnscanned(meta, reason, hookStart, wait, digestKeyFault) {
  const {current, older} = require('./worker-switch.cjs');
  const worker = current(locations());
  if (worker && !older(worker.version, UNSCANNED_WORKER_VERSION)) {
    try {
      const answer = await request({meta, unscanned: reason, digestKeyFault}, {hookStart, ...wait, startWorker: false});
      const checked = checkReply(answer, meta.requestId, reason);
      if (checked.settled) return checked.hold ? checked.reply : {output: checked.reply.output};
    } catch { /* Decide from the same offline state as other local decisions. */ }
  }
  return require('./local-decision.cjs').unscannedFallback(meta, reason, digestKeyFault);
}

async function run(gate, options = {}) {
  const hookStart = Date.now() - Math.ceil(process.uptime() * 1000);
  const text = fs.readFileSync(0, 'utf8');
  // Benchmark mode handles the call only with the operator's signed consent for
  // this run; otherwise the normal gate below enforces.
  if (process.env.AGENTGUARD_BENCHMARK === '1' && await require('./benchmark.cjs').run(gate, text)) return;
  let scanned = false, seen, result, paths = {}, ownsCall = false, launch = false;
  const legacyMeta = { schema: 'agentguard.codex.v1', host: hostContext().host, requestId: crypto.randomUUID(), gate, toolName: 'unknown', sessionId: 'unknown', toolUseId: crypto.randomUUID(), startedAt: new Date().toISOString() };
  let meta = legacyMeta, raw;
  const finishUnscanned = (answer, reason) => {
    const decision = answer.output?.hookSpecificOutput?.permissionDecision;
    if (answer.hookReason === reason && decision === 'deny') {
      if (answer.recorded !== true) spoolFailure(meta, reason, answer.hookReason, {...answer, hookMode: 'enforce'});
    } else if (decision !== 'deny' && decision !== 'ask') {
      spoolFailure(legacyMeta, 'hook_internal_error');
      process.stderr.write(LEGACY_ERROR);
    }
    process.stdout.write(JSON.stringify(hookOutput(answer.output, options)) + '\n');
  };
  function finishCommandHold(checked) {
    const reason = seen?.commandScanHold;
    if (!commandHold(reason)) return false;
    if (checked.settled) return false;
    const hold = require('./local-decision.cjs').unscannedFallback(meta, reason);
    if (!hold.hookReason) return false;
    finishUnscanned(hold, reason);
    return true;
  }
  async function finishFallback(cause) {
    let output = gate === 'receipt' ? {} : allow(), hookReason, answered;
    try {
      if (scanned) {
        const local = require('./local-decision.cjs');
        try { local.saveMark(meta, seen.evidence); } catch { /* The call is still answered. */ }
      }
      if ((gate === 'spend' || launch) && scanned) {
        const local = require('./local-decision.cjs');
        const fallback = launch ? await local.launchFallback(meta, seen, {...paths, until: hookStart + LAUNCH_END_MS}) : local.spendFallback(meta, seen);
        ({output, hookReason} = fallback);
        try { output = require('./page-guard.cjs').decorate(output, meta, hookReason === 'approval_unchecked:GP020'); } catch { /* The answer stands without its list of removed parts. */ }
        answered = fallback;
        cause = fallback.cause ?? cause;
      } else if (gate === 'burn') {
        const guard = require('./guard-pack.cjs').guardResult(meta.guardRuleIds ?? [], {}, 'shadow');
        if (guard.warning) output.systemMessage = guard.message;
      }
    } catch { cause = 'hook_internal_error'; }
    const checked = checkReply({output, ...(answered?.commandScanHoldConsidered === undefined ? {} :
      {commandScanHoldConsidered: answered.commandScanHoldConsidered})}, meta.requestId, seen?.commandScanHold);
    if (finishCommandHold(checked)) return;
    spoolFailure(scanned ? meta : legacyMeta, cause, hookReason, answered);
    if (!unscannedReason(hookReason)) process.stderr.write(answered?.asked ? 'AgentGuard asked for your approval. The worker did not answer.\n'
      : hookReason ? 'AgentGuard refused the tool call. The worker did not answer.\n'
      : LEGACY_ERROR);
    process.stdout.write(JSON.stringify(hookOutput(output, options)) + '\n');
  }
  try {
    try { raw = JSON.parse(text); } catch { /* No envelope to name. */ }
    meta = envelopeMetadata(raw, gate);
    const spawn = gate !== 'receipt' && SPAWN.has(meta.toolName);
    launch = gate === 'burn' && spawn;
    ownsCall = launch || gate === 'spend' && !spawn;
    if (raw == null) throw new Error(UNSCANNED_INPUT);
    if (ownsCall && (typeof raw !== 'object' || Array.isArray(raw))) {
      const answer = await answerUnscanned(meta, UNSCANNED_INPUT, hookStart, {});
      if (['deny', 'ask'].includes(answer.output?.hookSpecificOutput?.permissionDecision)) { finishUnscanned(answer, UNSCANNED_INPUT); return; }
      // The published hook can read metadata from some non-object inputs.
      // In shadow they continue through its ordinary path.
    }
    meta = metadata(raw, gate, meta);
    scanned = true;
    // The request takes these off `meta`. The gate needs them if it has to answer without the worker.
    seen = {categories: meta.actionCategories, evidence: meta.originEvidence};
    if (gate === 'spend' && ownsCall) seen.commandScanHold = meta.commandScanHold;
    // The host's permission mode (default, acceptEdits, auto, plan, dontAsk,
    // bypassPermissions) decides whether a Burn STOP can wait for the person.
    // It is a host setting, not tool input: only this bounded identifier crosses
    // the IPC boundary, never the input or its text.
    if (gate === 'burn') { const mode = identifier(raw.permission_mode, null); if (mode) meta.permissionMode = mode; }
    if (gate === 'burn') paths = {...(typeof raw.cwd === 'string' ? {workingDirectory: raw.cwd} : {}), ...(typeof raw.transcript_path === 'string' ? {transcriptPath: raw.transcript_path} : {})};
    const wait = launchWait(meta);
    const checked = checkReply(await request({meta, ...paths}, {hookStart, ...wait}), meta.requestId, seen.commandScanHold);
    result = checked.reply ?? {};
    if (finishCommandHold(checked)) return;
    if (checked.hold && result.recorded !== true) {
      spoolFailure(meta, result.hookReason, result.hookReason, {...result, hookMode: 'enforce'});
    }
    const healthWarning = typeof result.healthWarning === 'string' ? result.healthWarning : '';
    if (result.warning) process.stderr.write((result.output?.hookSpecificOutput?.permissionDecision === 'deny'
      ? 'AgentGuard refused the tool call and recorded the error.' : 'agentguard: internal error; allowed tool call; fail-open event recorded.')
      + (healthWarning ? ' ' + healthWarning.replace(/^agentguard: /, '') : '') + '\n');
    else if (healthWarning) process.stderr.write(healthWarning + '\n');
    let output = result.output ?? (gate === 'receipt' ? {} : allow());
    if (launch && result.modelPatch) {
      try { output = require('./launch-policy.cjs').applyModel(output, result.modelPatch, raw, hostContext().host); }
      catch { /* The worker's permission decision still stands. */ }
    }
    output = require('./page-guard.cjs').decorate(output, meta);
    process.stdout.write(JSON.stringify(hookOutput(output, options)) + '\n');
  } catch (error) {
    // The worker's own refusal, or its question to the person, outlives a later error in this hook.
    if (['deny', 'ask'].includes(result?.output?.hookSpecificOutput?.permissionDecision)) {
      process.stdout.write(JSON.stringify(result.output) + '\n');
      return;
    }
    if (!scanned && ownsCall) {
      const keyFault = error instanceof DigestKeyFileError ? error.fault : undefined;
      const reason = keyFault ? UNSCANNED_DIGEST : unscannedReason(error?.message) ? error.message : UNSCANNED_INTERNAL;
      const answer = await answerUnscanned(meta, reason, hookStart, launch ? launchWait(meta) : {}, keyFault);
      finishUnscanned(answer, reason);
      return;
    }
    const cause = ['worker_timeout', 'worker_start', 'worker_response', 'ipc_directory_not_private', 'ipc_file_not_private'].includes(error?.message) ? error.message : 'hook_internal_error';
    await finishFallback(cause);
  }
}
module.exports = { request, run, hookOutput, ensurePrivateIpc, readPrivate, writePrivate, writeMessage, workerReady, launchWait };
