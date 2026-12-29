'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const SPAWN = {has: name => require('./dependencies.cjs').loadDependency('@agentguard-run/burn/tool-names').isLaunchTool(name)};
function hostContext(env = process.env) {
  // Host identity comes from the launch environment, never tool input. Explicit
  // Codex paths win when a Codex process inherits a parent Claude environment.
  const host = env.PLUGIN_ROOT || env.PLUGIN_DATA ? 'codex'
    : env.CLAUDE_PLUGIN_ROOT || env.CLAUDE_PLUGIN_DATA ? 'claude-code' : 'codex';
  return { host, root: env.PLUGIN_ROOT || env.CLAUDE_PLUGIN_ROOT || undefined,
    data: env.PLUGIN_DATA || env.CLAUDE_PLUGIN_DATA || undefined,
    // Claude documents this as a skill substitution. Accept it if an operator
    // explicitly exports it, but hook session_id remains authoritative.
    sessionId: identifier(host === 'claude-code' ? env.CLAUDE_SESSION_ID : env.CODEX_THREAD_ID, null) ?? undefined };
}
function locations(dataOverride) {
  const data = path.resolve(dataOverride || hostContext().data || path.join(os.homedir(), '.agentguard', 'codex-plugin'));
  const tag = crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);
  // Hook IPC uses files only. The directory is private to this uid.
  const ipc = path.join('/tmp', `ag-plugin-${process.getuid?.() ?? 'local'}-${tag}`);
  return { data, ipc, ready: path.join(ipc, 'worker.ready'), socket: path.join(ipc, 'worker.ready'), lock: path.join(ipc, 'worker.lock'),
    spool: path.join(data, 'fail-open-pending.ndjson'),
    // Answers a worker from before 0.7.18 would record wrongly: it reads only `spool`, and takes a refusal it does
    // not know for an allow and an allowed Guard Pack match for a refusal. They wait here for a worker that knows.
    outcomes: path.join(data, 'hook-outcomes-pending.ndjson'),
    // The same again for answers a 0.7.18 worker does not know: a question to the person, a hold on a marked session.
    answers: path.join(data, 'hook-answers-pending.ndjson'),
    // And for answers a 0.7.19 worker does not know. A row here names its format: a worker leaves a newer one in place,
    // so a later release needs no further file.
    limits: path.join(data, 'hook-limits-pending.ndjson') };
}
const QUEUES = Object.freeze(['fail-open-pending.ndjson', 'hook-outcomes-pending.ndjson', 'hook-answers-pending.ndjson', 'hook-limits-pending.ndjson'].flatMap(name => [name, name + '.recovering']));
const QUEUE_FORMAT = 2;
const UNSCANNED_INPUT = 'unscanned_call:input';
const UNSCANNED_DEPTH = 'unscanned_call:depth';
const UNSCANNED_DIGEST = 'unscanned_call:digest_key';
const UNSCANNED_LONG_COMMAND = 'unscanned_call:command_too_long';
const UNSCANNED_COMMAND_DEPTH = 'unscanned_call:command_depth';
const UNSCANNED_INTERNAL = 'unscanned_call:internal';
function commandHoldReason(check) {
  if (check.length) return UNSCANNED_LONG_COMMAND;
  if (check.depth) return UNSCANNED_COMMAND_DEPTH;
}
function commandHold(reason) {
  return reason === UNSCANNED_LONG_COMMAND || reason === UNSCANNED_COMMAND_DEPTH;
}
function unscannedReason(reason) {
  return reason === UNSCANNED_INPUT || reason === UNSCANNED_DEPTH || reason === UNSCANNED_DIGEST ||
    commandHold(reason) || reason === UNSCANNED_INTERNAL;
}
function allow() { return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } }; }
function writeWorkerPid(lock, pid) {
  const temporary = `${lock}.${process.pid}.${crypto.randomUUID()}`;
  fs.writeFileSync(temporary, String(pid), { flag: 'wx', mode: 0o600 });
  fs.renameSync(temporary, lock);
}
function deny(reason) { return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason.replace(/[\r\n]+/g, ' ').slice(0, 2000) } }; }
// Burn's own words (the STOP box, the override refusal) keep their lines: they
// are rendered by Burn from counts, never from policy or tool text, and the box
// is longer than one ordinary reason. Still bounded.
const STOP_TEXT_LIMIT = 4000;
function stopDeny(text) { return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: String(text).replace(/\r/g, '').slice(0, STOP_TEXT_LIMIT) } }; }
// Claude Code shows an ask as its own permission prompt: the person answers,
// and the reason is shown to the person, not to Claude.
function ask(reason) { return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: String(reason).replace(/\r/g, '').slice(0, STOP_TEXT_LIMIT) } }; }
function identifier(value, fallback = 'unknown') {
  return typeof value === 'string' && /^[A-Za-z0-9_.:@/-]{1,256}$/.test(value) ? value : fallback;
}
function ownerTerminalFallback(command) {
  return `In your own terminal, set PLUGIN_DATA to the session's data folder in Codex. In Claude Code, clear PLUGIN_DATA and set CLAUDE_PLUGIN_DATA to that folder. Then run node runtime/policy-cli.cjs ${command} from the installed AgentGuard folder.`;
}
const OWNER_FALLBACK = "In your own terminal, run policy-cli.cjs pending from this plugin's runtime folder with this session's data folder.";
// Control characters, line separators and text direction overrides: a path that holds one is never printed as a command.
const CONTROL_CHAR = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
const ESCAPE_SEQUENCES = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|\x1b[\x20-\x2f]*[\x30-\x7e]/g;
function stripControl(value) {
  return String(value ?? '').replace(ESCAPE_SEQUENCES, '').replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '');
}
function shellQuote(value) {
  if (typeof value !== 'string' || CONTROL_CHAR.test(value)) return null;
  return `'${value.split("'").join(`'\\''`)}'`;
}
// The prefix an operator pastes in their own terminal to run policy-cli against
// this exact installation and data folder. When a path holds a control
// character, returns null so callers print OWNER_FALLBACK instead of a command.
function ownerCommandPrefix(options = {}) {
  const env = options.env ?? process.env;
  const rawData = options.data ?? hostContext(env).data ?? path.join(os.homedir(), '.agentguard', 'codex-plugin');
  const rawCli = options.cliPath ?? path.join(__dirname, 'policy-cli.cjs');
  if (typeof rawData !== 'string' || typeof rawCli !== 'string' || CONTROL_CHAR.test(rawData) || CONTROL_CHAR.test(rawCli)) return null;
  const quotedData = shellQuote(path.resolve(rawData)), quotedCli = shellQuote(path.resolve(rawCli));
  if (!quotedData || !quotedCli) return null;
  const host = options.host ?? (env.PLUGIN_DATA === '' && env.CLAUDE_PLUGIN_DATA ? 'claude-code' : hostContext(env).host);
  // PLUGIN_DATA wins over CLAUDE_PLUGIN_DATA in hostContext, so a Claude Code
  // prefix clears any exported PLUGIN_DATA in the operator's shell.
  const assign = host === 'claude-code' ? `PLUGIN_DATA= CLAUDE_PLUGIN_DATA=${quotedData}` : `PLUGIN_DATA=${quotedData}`;
  return `${assign} node ${quotedCli}`;
}
function unscannedHold(meta, reason, digestKeyFault) {
  let text;
  if (reason === UNSCANNED_DIGEST) {
    const prefix = ownerCommandPrefix({host: meta.host});
    const create = digestKeyFault === 'create';
    const why = digestKeyFault === 'read' ? 'it could not read digest-key.hex'
      : create ? 'it could not create digest-key.hex'
      : digestKeyFault === 'directory' ? 'digest-key.hex is a directory'
      : 'digest-key.hex is damaged';
    const step = prefix && prefix.length < 1750
      ? `${create ? 'Once the AgentGuard data folder is writable and has free space, run' : 'Run'} ${prefix} repair-digest-key in your own terminal.`
      : `${create ? 'Make sure the AgentGuard data folder is writable and has free space. ' : ''}${ownerTerminalFallback('repair-digest-key')}`;
    text = `AgentGuard held this call because ${why}. ${step}`;
  } else if (reason === UNSCANNED_LONG_COMMAND) {
    text = 'AgentGuard held this call because the shell command is too long to check. Put the content in a file with the edit tool and run a shorter command.';
  } else if (reason === UNSCANNED_COMMAND_DEPTH) {
    text = 'AgentGuard held this call because the shell command is nested too deeply to check. Split it into simpler commands.';
  } else if (reason === UNSCANNED_INTERNAL) {
    text = 'AgentGuard held this call because of an internal error. Contact AgentGuard support at https://agentguard.run/help.';
  } else {
    const why = reason === UNSCANNED_DEPTH ? 'its input is nested too deeply to check' : 'its input could not be read';
    text = `AgentGuard held this call because ${why}. Send the call in a simpler form.`;
  }
  return {output: deny(text), hookMode: 'enforce', hookReason: reason};
}
function envelopeMetadata(raw, gate) {
  const {host, sessionId} = hostContext();
  return {schema: 'agentguard.codex.v1', host, requestId: crypto.randomUUID(), gate,
    toolName: identifier(raw?.tool_name), toolUseId: identifier(raw?.tool_use_id, crypto.randomUUID()),
    sessionId: identifier(raw?.session_id, sessionId ?? 'unknown'), startedAt: new Date().toISOString()};
}
function stringifyInput(value) {
  try { return JSON.stringify(value); } catch (error) {
    if (error instanceof RangeError && /call stack/i.test(error.message)) throw new Error(UNSCANNED_DEPTH);
    throw error;
  }
}
function outcomeSuccess(raw, toolName) {
  if (hostContext().host === 'claude-code' && raw.hook_event_name === 'PostToolUseFailure') return false;
  const response = raw.tool_response;
  if (raw.is_error || response?.isError || response?.is_error || response?.error
    || (typeof response?.exit_code === 'number' && response.exit_code !== 0)) return false;
  if (raw.is_error === false || response?.isError === false || response?.is_error === false
    || response?.exit_code === 0) return true;
  // Codex 0.154 unified Bash hooks expose raw output only, without exit status.
  // Output text is untrusted: a printed "exit code" must not become audit evidence.
  if (toolName === 'Bash' && typeof response === 'string') return null;
  return true;
}
function metadata(raw, gate, envelope = envelopeMetadata(raw, gate)) {
  const {startedAt, ...identity} = envelope;
  const {toolName, sessionId} = identity;
  const spend = gate === 'spend' && !SPAWN.has(toolName);
  const guarded = spend || gate === 'burn' && SPAWN.has(toolName);
  const commandCheck = spend ? {} : undefined;
  const caller = require('./launch-policy.cjs').lineage(raw, hostContext().host);
  const input = stringifyInput(raw.tool_input ?? {});
  const response = raw.tool_response;
  // A failure's error text is counted in memory, never retained in metadata.
  const output = stringifyInput(hostContext().host === 'claude-code' && raw.hook_event_name === 'PostToolUseFailure' ? raw.error ?? null : response ?? null);
  const {scanGuardPack, addedShellText} = require('./guard-pack.cjs');
  const guard = guarded ? scanGuardPack(toolName, raw.tool_input, {cwd: raw.cwd, commandCheck, published: true}) : {ruleIds: []};
  let widerGuard = guard;
  if (spend && (guard.reason === 'guard_scan_incomplete' || addedShellText(toolName, raw.tool_input))) {
    try { widerGuard = scanGuardPack(toolName, raw.tool_input, {cwd: raw.cwd, commandCheck}); }
    catch { widerGuard = {ruleIds: [], reason: 'guard_scan_incomplete'}; }
  }
  let commands = {}, page, policyConfig;
  if (spend) {
    try {
      const {config} = require('./policy-state.cjs').policyState(locations().data, sessionId);
      policyConfig = config;
      if (config.guardPack?.rules?.GP020 && config.guardPack.rules.GP020 !== 'off') {
        const scanner = require('./page-guard.cjs');
        page = scanner.scan(toolName, raw.tool_input, {cwd: raw.cwd, threshold: config.guardPack.pageGuard?.internalLinkThreshold ?? 3, remote: raw.tool_target_is_remote === true});
        if (page) {
          page.meta.policySha256 = scanner.policyHash(config.guardPack);
          if (page.triggered) guard.ruleIds.push('GP020');
        }
      }
      // The session transcript is protected too: it is the record the
      // untrusted-origin check reads to tell the owner's prompts from others'.
      commands = require('./command-policy.cjs').scanCommands(config, toolName, raw.tool_input, {commandCheck, guard, widerGuard,
        cwd: raw.cwd, workspace: process.env.CLAUDE_PROJECT_DIR, transcriptPath: raw.transcript_path});
    } catch { commands = {commandScanFailed: true}; }
  }
  // Untrusted-origin evidence: every result, every gated call, and launches.
  const evidence = gate === 'receipt' || (gate === 'spend' ? !SPAWN.has(toolName) : gate === 'burn' && SPAWN.has(toolName)) ? originEvidence(raw, gate, toolName, policyConfig) : {};
  const commandScanHold = commandCheck && commandHoldReason(commandCheck);
  return require('./page-guard.cjs').attach({ ...commands, ...evidence, ...(page ? {pageGuard: page.meta} : {}), ...identity,
    ...(raw.agent_id ? { agentId: identifier(raw.agent_id) } : {}),
    agent_id: caller.callerId, agent_type: caller.callerType, depth: caller.depth === null ? null : caller.depth - 1,
    parent_agent_id: caller.parentAgentId,
    ...(SPAWN.has(toolName) ? require('./launch-policy.cjs').metadata(raw, hostContext().host) : {}),
    // A keyed digest of the input, under a local key the agent cannot read: a
    // plain SHA-256 of a short input can be recovered by guessing.
    inputDigest: require('./digest-key.cjs').keyedDigest(locations().data, 'input', input), inputDigestAlg: require('./digest-key.cjs').ALG,
    inputBytes: Buffer.byteLength(input), inputKeys: raw.tool_input && typeof raw.tool_input === 'object' ? Object.keys(raw.tool_input).length : 0,
    // Codex has no model switch event but names the session's model on every
    // hook call. The main thread's model goes to the worker, which compares it
    // with the last one it saw and drops it from every row (runtime/model-switch.cjs).
    ...(hostContext().host === 'codex' && raw.agent_id === undefined && require('./model-switch.cjs').modelId(raw.model) ? {observedModel: raw.model} : {}),
    ...(guard.ruleIds.length ? {guardRuleIds: guard.ruleIds} : {}),
    ...(guard.reason ? {guardScanReason: guard.reason} : {}),
    startedAt,
    ...(commandScanHold ? {commandScanHold} : {}),
    ...(gate === 'receipt' ? { outputBytes: Buffer.byteLength(output),
      ...(SPAWN.has(toolName) && spawnedAgentId(response) ? {spawned_agent_id: spawnedAgentId(response)} : {}),
      success: outcomeSuccess(raw, toolName),
      ...(Number.isFinite(raw.duration_ms) && raw.duration_ms >= 0 ? { durationMs: raw.duration_ms, durationSource: 'host' } : {}) } : {}) }, page);
}
// What the hook saw of other agents' messages (untrusted origin): booleans,
// times, prompt ids, key names and keyed digests, computed here so no text
// leaves the hook. The worker drops it from every row it signs. Any failure
// leaves it out.
function originEvidence(raw, gate, toolName, config) {
  try {
    const sessionConfig = config ?? require('./policy-state.cjs').policyState(locations().data, identifier(raw.session_id, hostContext().sessionId ?? 'unknown')).config;
    const evidence = require('./untrusted-origin.cjs').hookEvidence(raw, gate, toolName, {data: locations().data, host: hostContext().host, config: sessionConfig});
    return evidence ? {originEvidence: evidence} : {};
  } catch { return {}; }
}
function spawnedAgentId(response) {
  if (typeof response === 'string' && Buffer.byteLength(response) <= 16384) {
    try { response = JSON.parse(response); } catch { return null; }
  }
  return identifier(response?.agent_id ?? response?.agentId, null);
}
// What a hook works out for the worker's decision and no worker may sign. These
// ride beside `meta` in a message, never inside it: a worker from before 0.6.0
// signs every field of `meta` it is handed, and stays running for as long as the
// sessions that started it stay open, so a newer hook can be talking to it.
const WORKING_FIELDS = Object.freeze(['actionCategories', 'originEvidence', 'observedModel']);
// Removes the working fields from `meta` (in place) and returns them.
function takeWorking(meta) {
  const working = {};
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return working;
  for (const key of WORKING_FIELDS) {
    if (!Object.hasOwn(meta, key)) continue;
    if (meta[key] !== undefined) working[key] = meta[key];
    delete meta[key];
  }
  return working;
}
const READ_BY_0718 = /^(?:guard_pack|burn_override:(?:command|file)|built_in:(?:plugin_state|policy_cli)|(?:command_rule|approval_unchecked):(?!untrusted_origin$).+|tool_not_allowlisted|tool_denied|ethical_wall|capability_tier_exceeded)$/;
// Refusals and questions about a limit, from 0.7.20 on.
const NEW_IN_0720 = /^(?:cap:per_session|team_cap_reached|burn_stop|approval_(?:unchecked|asked):(?:spending_cap|team_cap|agent_send|launch_limits|max_depth|helper_model|burn_stop))$/;
function spoolFailure(meta, reasonCode, hookReason, {hookMode, hookRules, hookCategories, hookCharge, hookBurnReceipt, asked} = {}) {
  const { data, spool, outcomes, answers, limits } = locations();
  // The spool is drained by whichever worker runs next, so it never holds a working field either.
  meta = {...meta}; takeWorking(meta);
  delete meta.commandScanHold;
  try { fs.mkdirSync(data, { recursive: true, mode: 0o700 });
    const outcome = asked ? {hookOutcome: 'ask', hookReason: asked, event: 'decision'}
      : hookReason ? {hookOutcome: 'deny', hookReason, event: 'fail_closed'} : {hookOutcome: 'allow', event: 'fail_open'};
    const held = unscannedReason(hookReason);
    const recent = held || meta.gate === 'burn' && (asked || hookReason) || hookCharge || hookBurnReceipt || NEW_IN_0720.test(asked ?? hookReason ?? '');
    const file = recent ? limits : asked || hookReason && !READ_BY_0718.test(hookReason) ? answers : hookReason || meta.guardRuleIds?.length ? outcomes : spool;
    fs.appendFileSync(file, JSON.stringify({ ...meta, ...outcome, ...(hookMode ? {hookMode} : {}), ...(hookRules ? {hookRules} : {}), ...(hookCategories ? {hookCategories} : {}),
      ...(hookCharge ? {hookCharge} : {}), ...(hookBurnReceipt ? {hookBurnReceipt} : {}), ...(recent ? {format: held ? QUEUE_FORMAT : 1} : {}), reasonCode }) + '\n', { mode: 0o600 });
    return true;
  } catch { return false; /* An audit write failure does not change the answer. */ }
}
function normalizeHookOutput(output, options = {}) {
  const specific = output?.hookSpecificOutput;
  const nativePermissions = hostContext().host === 'claude-code';
  if ((!nativePermissions && !options.legacyAllow) || specific?.hookEventName !== 'PreToolUse' ||
      specific.permissionDecision !== 'allow' || (!nativePermissions && specific.updatedInput != null)) return output;
  // An ordinary admission must preserve Claude's native permission prompts.
  // Codex 0.154 also accepts an empty response for an unmodified input.
  const normalized = {...output, hookSpecificOutput: {...specific}};
  delete normalized.hookSpecificOutput.permissionDecision;
  delete normalized.hookSpecificOutput.permissionDecisionReason;
  if (Object.keys(normalized.hookSpecificOutput).every(key => key === 'hookEventName')) delete normalized.hookSpecificOutput;
  return normalized;
}
function outcomeFlow(meta) { return meta.host === 'claude-code' ? 'claude-code-tool' : 'codex-tool'; }
function minimumCapability(toolName) {
  return /^(Bash|PowerShell|apply_patch|Edit|MultiEdit|Write|NotebookEdit)$/i.test(toolName) ? 'data_write' : 'read_only';
}
function standaloneBurnCommand(hook) {
  if (hook?.type !== 'command' || typeof hook.command !== 'string') return false;
  let words;
  if (Array.isArray(hook.args)) words = [hook.command, ...hook.args];
  else {
    // Only literal CLI commands are ownership evidence. Reject shell programs,
    // substitutions, comments and pipelines, including incidental echo text.
    if (/[;&|<>`$()#\r\n]/.test(hook.command)) return false;
    const tokens = hook.command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
    words = tokens.map(token => token.replace(/^(["'])(.*)\1$/, '$2'));
    if (words.some(word => /["']/.test(word))) return false;
  }
  if (words.some(word => typeof word !== 'string')) return false;
  const command = path.basename(words[0] ?? '');
  if (command === 'agentguard-burn') return words.length === 2 && words[1] === 'hook';
  if (command === 'node' || command === 'node.exe') return words.length === 3 && words[2] === 'hook' &&
    /(?:agentguard-burn|@agentguard-run[\\/]burn)[\\/](?:dist[\\/](?:src[\\/])?)?cli\.js$/.test(words[1]);
  if (command === 'npx' || command === 'npx.cmd') {
    const args = words.slice(1).filter(value => value !== '--no-install');
    return args.length === 2 && /^@agentguard-run\/burn(?:@[0-9][A-Za-z0-9.+-]*)?$/.test(args[0]) && args[1] === 'hook';
  }
  return false;
}
function matchingExternalBurn(meta, workingDirectory, env = process.env) {
  if (meta.host !== 'claude-code') return false;
  const configHome = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const directories = [workingDirectory, env.CLAUDE_PROJECT_DIR].filter(value => typeof value === 'string' && path.isAbsolute(value));
  const files = [...new Set([path.join(configHome, 'settings.json'), ...directories.flatMap(directory =>
    [path.join(directory, '.claude', 'settings.json'), path.join(directory, '.claude', 'settings.local.json')]),
    ...(process.platform === 'darwin' ? ['/Library/Application Support/ClaudeCode/managed-settings.json'] : ['/etc/claude-code/managed-settings.json'])])];
  for (const file of files) {
    let settings;
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    if (settings.disableAllHooks === true) continue;
    const groups = settings.hooks?.PreToolUse;
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) continue;
      let matched = !group.matcher || group.matcher === '*';
      try { matched ||= new RegExp(group.matcher).test(meta.toolName); } catch { continue; }
      if (!matched) continue;
      if (group.hooks.some(standaloneBurnCommand)) return true;
    }
  }
  return false;
}
const claudeReaders = new WeakMap();
// Burn 0.3.21 reads a Claude Code session the way its own hook does: the
// session transcript and each sub-agent transcript beside it, every file from
// the byte offset it reached last time, and it saves, restores and copies that
// cursor itself. Sub-agent usage then counts toward "Session so far" and the
// session limit, as it does in Burn's own hook. With Burn 0.3.20 the session
// transcript alone is read, as before.
const readsSubagents = burn => ['readSessionIncremental', 'saveReaderCursor', 'restoreReaderCursor', 'cloneReaderCursor']
  .every(name => typeof burn[name] === 'function');
// A Burn 0.3 cursor holds two maps: the depth of each transcript line and, per
// model response, the usage already counted (Claude repeats one response's
// usage on every content block). Each attempt works on its own copies, and the
// file keeps both as entry lists. A cursor saved without the usage map (an
// older plugin) resumes with an empty one, which Burn creates on first use; one
// saved without sub-agent cursors reads each sub-agent transcript once, from
// its first byte.
function copyCursor(burn, cursor) {
  if (readsSubagents(burn)) return burn.cloneReaderCursor(cursor);
  return {...cursor, depthByUuid: new Map(cursor.depthByUuid),
    usageByMessage: cursor.usageByMessage instanceof Map ? new Map(cursor.usageByMessage) : undefined};
}
function savedCursor(burn, cursor) {
  if (readsSubagents(burn)) return burn.saveReaderCursor(cursor);
  return {...cursor, depthByUuid: [...cursor.depthByUuid], usageByMessage: cursor.usageByMessage instanceof Map ? [...cursor.usageByMessage] : undefined};
}
function restoredCursor(burn, saved) {
  if (readsSubagents(burn)) return burn.restoreReaderCursor(saved);
  return {...saved, depthByUuid: new Map(saved.depthByUuid),
    usageByMessage: Array.isArray(saved.usageByMessage) ? new Map(saved.usageByMessage) : undefined};
}
// Where the reader cursor of one session transcript is saved: named by a hash
// of the session id and the transcript locator, never by the path itself.
function claudeCursorFile(sessionId, transcriptPath) {
  const key = crypto.createHash('sha256').update(`${sessionId}:${transcriptPath}`).digest('hex');
  return {key, file: path.join(locations().data, 'claude-cursors', key + '.json')};
}
// Returns the cursor it advanced, for the line a STOP prints.
function claudeUsage(burn, gateway, meta, transcriptPath) {
  if (!transcriptPath) return null;
  let readers = claudeReaders.get(gateway);
  if (!readers) { readers = new Map(); claudeReaders.set(gateway, readers); }
  const {key, file} = claudeCursorFile(meta.sessionId, transcriptPath);
  let reader = readers.get(key);
  const inode = fs.existsSync(transcriptPath) ? fs.statSync(transcriptPath).ino : null;
  if (!reader) {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    reader = saved?.inode === inode && saved.cursor && Array.isArray(saved.cursor.depthByUuid)
      ? {inode, index: saved.index, cursor: restoredCursor(burn, saved.cursor)}
      : {inode, index: 0, cursor: burn.newCursor()};
  }
  if (reader.inode !== inode || fs.existsSync(transcriptPath) && fs.statSync(transcriptPath).size < reader.cursor.offset)
    reader = {inode, index: 0, cursor: burn.newCursor()};
  // The cursor is advanced in place: copying it cost time in proportion to every message the session ever had,
  // on every call. If reading or storing fails, this worker forgets the reader, so the next call starts again
  // from the cursor last written to disk; what it reads twice is ignored by the gateway, which keeps the ids of
  // the last 4,000 events (far more than arrive between two writes of the cursor).
  const next = reader;
  next.inode = inode;
  const offsetBefore = next.cursor.offset;
  const events = [];
  try {
  // Sub-agent records carry no launches or reads (Burn drops them), only usage.
  const read = readsSubagents(burn) ? burn.readSessionIncremental : burn.readIncremental;
  for (const record of read(transcriptPath, next.cursor)) {
    const id = identifier(record.uuid, `line-${next.index++}`);
    const base = {schemaVersion: 1, host: 'claude-code', sessionId: meta.sessionId, at: record.at};
    if (record.tokens) events.push({...base, kind: 'model_usage',
      eventId: `claude:usage:${id}:${record.tokens}:${record.cacheRead}`, callId: `claude:usage:${id}`,
      tokens: record.tokens, cacheRead: record.cacheRead, usageCoverage: 'authoritative'});
    for (const [index, spawn] of record.spawns.entries()) events.push({...base, kind: 'spawn_started',
      eventId: `claude:spawn:${id}:${index}`, spawnId: `claude:spawn:${id}:${index}`, depth: spawn.issuerDepth + 1});
    for (const [index, surface] of record.surfaces.entries()) events.push({...base, kind: 'surface_read',
      eventId: `claude:surface:${id}:${index}`, surfaceDigest: crypto.createHash('sha256').update(surface).digest('hex')});
  }
  gateway.observe(events);
  } catch (error) { readers.delete(key); throw error; }
  readers.set(key, next);
  next.file = file;
  next.unsaved = (next.unsaved ?? 0) + events.length;
  if (events.length || next.cursor.offset !== offsetBefore) next.dirty = true;
  // Writing the cursor also costs time in proportion to the session, so it is written the first time, then when
  // enough has been read or enough time has passed, and when the worker stops (flushClaudeCursors).
  const now = Date.now();
  if (!next.savedAt || next.dirty && (next.unsaved >= CURSOR_SAVE_EVENTS || now - next.savedAt >= Math.max(CURSOR_SAVE_MS, 50 * (next.saveMs ?? 0)))) persistClaudeCursor(burn, next);
  return next.cursor;
}
const CURSOR_SAVE_MS = 10000, CURSOR_SAVE_EVENTS = 1000;
function persistClaudeCursor(burn, reader) {
  const started = Date.now();
  fs.mkdirSync(path.dirname(reader.file), {recursive: true, mode: 0o700});
  const temporary = reader.file + '.' + crypto.randomUUID();
  fs.writeFileSync(temporary, JSON.stringify({inode: reader.inode, index: reader.index, cursor: savedCursor(burn, reader.cursor)}), {mode: 0o600});
  fs.renameSync(temporary, reader.file);
  reader.savedAt = Date.now(); reader.saveMs = reader.savedAt - started; reader.unsaved = 0; reader.dirty = false;
}
// Every cursor this worker advanced and has not written yet. Called when the worker stops.
function flushClaudeCursors(burn, gateway) {
  let written = 0;
  for (const reader of claudeReaders.get(gateway)?.values() ?? []) {
    if (!reader.dirty || !reader.file) continue;
    try { persistClaudeCursor(burn, reader); written++; } catch { /* The next worker reads from the cursor last written. */ }
  }
  return written;
}
// A warning names what happens at the limit, as Burn 0.3.18's own Claude hook does.
const WARN_CONSEQUENCE = new Set(['spawn_rate', 'fanout', 'sustained_burn']);
// options.advisory false leaves out Burn's own pace and cost notes for this call (advice, never a decision): they
// are worked out over the whole session, so for a session that has become slow to read they are done after the
// answer, by the engine.
function runBurnHook(burn, gateway, meta, transcriptPath, options = {}) {
  const raw = {session_id: meta.sessionId, tool_name: meta.toolName, tool_use_id: meta.toolUseId,
    hook_event_name: 'PreToolUse', transcript_path: transcriptPath, ...(meta.agentId ? {agent_id: meta.agentId} : {})};
  if (meta.host !== 'claude-code') return burn.handleCodexHook(raw, gateway);
  let observation = {};
  if (options.advisory === false) observation = {};
  else if (!SPAWN.has(meta.toolName)) observation = burn.handlePreToolUse(raw, gateway.dataDirectory);
  else {
    // Burn's public native spawn handler has no policy override or decision
    // callback. Reuse its pinned advisory observer and public Gateway instead.
    // Only counts, tool names and the transcript locator cross this boundary.
    const entry = Object.values(require.cache).find(module => module.exports === burn);
    if (entry) {
      const live = path.join(path.dirname(entry.filename), 'insights', 'live.js');
      if (fs.existsSync(live)) {
        const result = require(live).observeTool(gateway.dataDirectory, raw, 'claude', burn.loadPolicy(gateway.dataDirectory));
        if (result.messages.length) observation.systemMessage = result.messages.join('\n');
      }
    }
  }
  const cursor = claudeUsage(burn, gateway, meta, transcriptPath);
  if (!SPAWN.has(meta.toolName)) return observation;
  const decision = gateway.beforeSpawn({schemaVersion: 1, kind: 'spawn_requested', eventId: `claude:request:${meta.toolUseId}`,
    host: 'claude-code', sessionId: meta.sessionId, at: Date.now(), spawnId: meta.toolUseId,
    proposedDepth: meta.agentId ? 2 : 1, attribution: 'high'});
  // Only the host's permission mode crosses into this decision, never tool input.
  // Claude Code can show its own prompt in default, acceptEdits, auto and plan
  // mode (auto cannot approve it silently); bypassPermissions, dontAsk and
  // print mode cannot, and a policy with "stopStyle": "deny" never asks.
  const asks = burn.asksPerson({permission_mode: meta.permissionMode}, burn.loadPolicy(gateway.dataDirectory));
  if (decision.blocked) {
    // What this session's finished sub-agents averaged, from the cursor just
    // advanced, exactly as Burn's own hook prints it; none with Burn 0.3.20.
    const costLine = cursor && typeof burn.decisionCostLine === 'function'
      ? burn.decisionCostLine(cursor, gateway.dataDirectory, burn.loadPolicy(gateway.dataDirectory)) : null;
    if (asks) return {...observation, ...ask(burn.askReason(decision.report, costLine))};
    // Burn's leading word joiner keeps Claude Code's "Error:" prefix off the box.
    return {...observation, ...stopDeny('\u2060\n' + burn.renderStop(decision.report, {colour: false, host: 'claude-code', costLine}))};
  }
  const warnings = [observation.systemMessage];
  // The line after an override names the limit it passed, not the first finding.
  if (decision.overridden) warnings.push(burn.overriddenLine(decision.report, decision.overridden));
  else if (decision.notify && decision.verdict !== 'OK') {
    const warn = decision.verdict === 'WARN' ? decision.report.findings.find(finding => finding.verdict === 'WARN') : undefined;
    const consequence = decision.mode === 'enforce' && warn && WARN_CONSEQUENCE.has(warn.detector)
      ? (asks ? ' Past the limit, the next launch waits for your yes.' : ' Past the limit, the next launch is refused.') : '';
    warnings.push(`AgentGuard ${decision.verdict}${decision.mode === 'shadow' && decision.wouldBlock ? ' (shadow: would have refused)' : ''}: ${burn.primarySummary(decision.report)}${consequence}`);
  }
  return warnings.some(Boolean) ? {systemMessage: warnings.filter(Boolean).join('\n')} : {};
}
module.exports = { envelopeMetadata, unscannedReason, unscannedHold, commandHold, UNSCANNED_INPUT, UNSCANNED_DEPTH, UNSCANNED_DIGEST, UNSCANNED_INTERNAL, QUEUES, QUEUE_FORMAT, locations, allow, deny, stopDeny, ask, metadata, identifier, OWNER_FALLBACK, stripControl, shellQuote, ownerCommandPrefix, spoolFailure, writeWorkerPid, SPAWN, WORKING_FIELDS, takeWorking,
  hostContext, normalizeHookOutput, outcomeFlow, outcomeSuccess, minimumCapability, matchingExternalBurn, standaloneBurnCommand, runBurnHook,
  claudeUsage, claudeCursorFile, readsSubagents, flushClaudeCursors, CURSOR_SAVE_MS, CURSOR_SAVE_EVENTS };
