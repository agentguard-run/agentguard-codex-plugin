'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const {warmBudget, coldBudget, LAUNCH_MS, hookDeadline} = require('./budget.cjs');
const { locations, allow, metadata, identifier, spoolFailure, writeWorkerPid, hostContext, normalizeHookOutput, takeWorking, SPAWN } = require('./common.cjs');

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
      try { const result = JSON.parse(readPrivate(output)); if (result.transportError) throw new Error('worker_response'); done(null, result); return; }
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

async function run(gate, options = {}) {
  const hookStart = Date.now() - Math.ceil(process.uptime() * 1000);
  const text = fs.readFileSync(0, 'utf8');
  // Benchmark mode handles the call only with the operator's signed consent for
  // this run; otherwise the normal gate below enforces.
  if (process.env.AGENTGUARD_BENCHMARK === '1' && await require('./benchmark.cjs').run(gate, text)) return;
  let scanned = false, seen, result, paths = {}, launch = false;
  let meta = { schema: 'agentguard.codex.v1', host: hostContext().host, requestId: crypto.randomUUID(), gate, toolName: 'unknown', sessionId: 'unknown', toolUseId: require('node:crypto').randomUUID(), startedAt: new Date().toISOString() };
  try {
    const raw = JSON.parse(text);
    meta = metadata(raw, gate);
    scanned = true;
    // The request takes these off `meta`. The gate needs them if it has to answer without the worker.
    seen = {categories: meta.actionCategories, evidence: meta.originEvidence};
    // The host's permission mode (default, acceptEdits, auto, plan, dontAsk,
    // bypassPermissions) decides whether a Burn STOP can wait for the person.
    // It is a host setting, not tool input: only this bounded identifier crosses
    // the IPC boundary, never the input or its text.
    if (gate === 'burn') { const mode = identifier(raw.permission_mode, null); if (mode) meta.permissionMode = mode; }
    if (gate === 'burn') paths = {...(typeof raw.cwd === 'string' ? {workingDirectory: raw.cwd} : {}), ...(typeof raw.transcript_path === 'string' ? {transcriptPath: raw.transcript_path} : {})};
    const wait = launchWait(meta);
    launch = gate === 'burn' && wait.launch === true;
    result = await request({meta, ...paths}, {hookStart, ...wait});
    if (result.warning) process.stderr.write((result.output?.hookSpecificOutput?.permissionDecision === 'deny'
      ? 'AgentGuard refused the tool call and recorded the error.' : 'agentguard: internal error; allowed tool call; fail-open event recorded.')
      + (result.healthWarning ? ' ' + result.healthWarning.replace(/^agentguard: /, '') : '') + '\n');
    else if (result.healthWarning) process.stderr.write(result.healthWarning + '\n');
    const output = require('./page-guard.cjs').decorate(require('./launch-policy.cjs').applyModel(result.output ?? (gate === 'receipt' ? {} : allow()), result.modelPatch, raw, hostContext().host), meta);
    process.stdout.write(JSON.stringify(hookOutput(output, options)) + '\n');
  } catch (error) {
    // The worker's own refusal, or its question to the person, outlives a later error in this hook.
    if (['deny', 'ask'].includes(result?.output?.hookSpecificOutput?.permissionDecision)) {
      process.stdout.write(JSON.stringify(result.output) + '\n');
      return;
    }
    let cause = ['worker_timeout', 'worker_start', 'worker_response', 'ipc_directory_not_private', 'ipc_file_not_private'].includes(error?.message) ? error.message : 'hook_internal_error';
    let output = gate === 'receipt' ? {} : allow(), hookReason, answered;
    try {
      if (scanned) { try { require('./local-decision.cjs').saveMark(meta, seen.evidence); } catch { /* The call is still answered. */ } }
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
    spoolFailure(meta, cause, hookReason, answered);
    process.stderr.write(answered?.asked ? 'AgentGuard asked for your approval. The worker did not answer.\n'
      : hookReason ? 'AgentGuard refused the tool call. The worker did not answer.\n'
      : 'agentguard: internal error; allowed tool call; audit recovery queued when storage is writable.\n');
    process.stdout.write(JSON.stringify(hookOutput(output, options)) + '\n');
  }
}
module.exports = { request, run, hookOutput, ensurePrivateIpc, readPrivate, writePrivate, writeMessage, workerReady, launchWait };
