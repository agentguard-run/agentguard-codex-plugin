#!/usr/bin/env node
'use strict';
// What the AgentGuard mod draws in Claude Code, read without changing anything.
// Sub-agent counts and session tokens come from Burn's gateway session, the
// state the burn gate decides on, summed with Burn's own windowSum. Decisions
// come from this plugin's signed ledger through the read-only reader. Nothing
// here decides: the settings hooks do, and this only reports what they did.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createReader} = require('./mcp.cjs');
const {locations, SPAWN} = require('./common.cjs');

const ROWS = 25;   // decision rows the pane can show
const SCAN = 400;  // newest ledger rows searched for this session's decisions

// Claude Code gives the settings hooks CLAUDE_PLUGIN_DATA but not a mod's
// processes, so the installed plugin's folder is found by its name: agentguard
// then its marketplace, or agentguard-inline for --plugin-dir. When there are
// several, the one whose ledger changed last is this machine's live one.
function dataDirectory(env = process.env) {
  if (env.CLAUDE_PLUGIN_DATA || env.PLUGIN_DATA) return locations().data;
  const base = path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'data');
  let names = [];
  try { names = fs.readdirSync(base); } catch { names = []; }
  let best = null, bestTime = -1;
  for (const name of names) {
    if (!/^agentguard-[A-Za-z0-9_-]+$/.test(name)) continue;
    const dir = path.join(base, name);
    let time;
    try { time = fs.statSync(path.join(dir, 'ledger', 'decisions.ndjson')).mtimeMs; }
    catch { try { time = fs.statSync(path.join(dir, 'public-key.hex')).mtimeMs; } catch { continue; } }
    if (time > bestTime) { best = dir; bestTime = time; }
  }
  return best ?? path.join(os.homedir(), '.agentguard', 'codex-plugin');
}

// Burn's limits for this session, as the burn gate evaluates them: the burst
// window (15 in 15 active minutes) allows stop - 1, the longer window (40 in
// 120) allows stop, and the session token ceiling is sustained.stopTokens.
function burnStatus(sessionId, env = process.env) {
  const burn = require('./dependencies.cjs').loadDependency('@agentguard-run/burn');
  const home = path.resolve(env.AGENTGUARD_HOME || path.join(os.homedir(), '.agentguard'));
  const policyFile = path.join(home, 'burn-policy.json');
  const policy = fs.existsSync(policyFile) ? burn.loadPolicy(home, {notice: false}) : burn.DEFAULT_POLICY;
  const t = policy.thresholds ?? burn.DEFAULT_THRESHOLDS;
  // No sessions folder means no launch was ever gated here: report zeros and
  // create nothing.
  const view = fs.existsSync(path.join(home, 'sessions')) ? new burn.Gateway(home, {sign: false}).peek(sessionId) : null;
  const state = view?.state;
  const sum = minutes => state ? burn.windowSum(state.spawnsByActiveMinute, state.activeMinutes, minutes) : 0;
  return {
    // The engine seeds Burn's policy in enforce mode on the first gated launch,
    // so a missing file already means enforce (Engine.burnEnforcing).
    mode: fs.existsSync(policyFile) ? policy.mode : 'enforce',
    burst: {count: sum(t.spawnRate.windowActiveMinutes), limit: t.spawnRate.stop - 1,
      windowActiveMinutes: t.spawnRate.windowActiveMinutes, enforced: t.spawnRate.enforce !== false},
    sustained: {count: sum(t.fanout.windowActiveMinutes), limit: t.fanout.stop, windowActiveMinutes: t.fanout.windowActiveMinutes},
    tokens: {used: state?.totalTokens ?? 0, limit: t.sustained.stopTokens},
    spawns: state?.spawnCount ?? 0,
    running: view?.liveSpawns ?? 0,
    seen: view !== null,
  };
}

// One row of the pane. An asked launch is recorded as a block with asked set:
// the person answered Claude Code's prompt, and an outcome row means it ran.
function result(row, ran) {
  if (row.asked) return ran.has(row.decisionId) ? 'allowed by you' : 'asked you';
  if (row.event === 'fail_open') return 'allowed, check failed open';
  if (row.event === 'fail_closed' || row.action === 'block') return 'stopped';
  if (row.action === 'shadow') return 'flagged';
  return SPAWN.has(row.toolName) ? 'started' : 'allowed';
}

// The work receipt of the last session that ended, counts only, with its
// ledger row number. The newest rows are searched first; an older receipt is
// looked for among the newest 32 MB of the ledger. The pane's signature check covers its row.
function lastReceipt(reader, rows, complete) {
  const row = rows.findLast(item => item.event === 'session_receipt' && item.receipt);
  if (row) return {sequence: row.sequence, at: row.timestamp, sessionId: row.actor?.sessionId ?? null, ...row.receipt};
  if (complete) return null;
  const latest = reader.tailReceipt();
  if (!latest) return null;
  const counts = {...latest};
  for (const key of ['sequence', 'entryHash', 'signedAt', 'sessionId', 'host']) delete counts[key];
  return {sequence: latest.sequence, at: latest.signedAt, sessionId: latest.sessionId, ...counts};
}

async function ledgerStatus(sessionId, dataDir, verify) {
  const reader = createReader({dataDir});
  // Only the end of the ledger is read: this runs every few seconds for every open session.
  const newest = reader.tail(SCAN);
  const total = newest.totalEntries, rows = newest.entries;
  const ran = new Set(rows.filter(row => row.entryType === 'outcome').map(row => row.originalDecisionId));
  const mine = rows.filter(row => row.actor?.sessionId === sessionId && row.entryType !== 'outcome'
    && ['decision', 'fail_open', 'fail_closed'].includes(row.event));
  // Launches, and anything that was not a plain allow: the rows a person reads.
  const shown = mine.filter(row => SPAWN.has(row.toolName) || row.action !== 'allow' || row.asked);
  // Each launch by its tool call, so the mod can stamp Claude Code's own row: the latest row wins.
  const launches = {};
  for (const row of mine) if (SPAWN.has(row.toolName) && typeof row.toolUseId === 'string') launches[row.toolUseId] = {sequence: row.sequence, result: result(row, ran)};
  const license = await reader.licenseStatus({sessionId}, newest);
  const ledger = {entries: total, verified: null};
  if (verify) {
    const check = await reader.call('verify_chain', {});
    ledger.verified = check.ok === true;
    ledger.signer = typeof check.publicKeyHex === 'string' ? check.publicKeyHex.slice(0, 16) : null;
  }
  return {
    license: {tier: license?.tier ?? 'free', paid: license?.paid === true, mode: license?.mode ?? null},
    ledger,
    receipt: lastReceipt(reader, rows, newest.complete),
    launches,
    recorded: mine.length,
    asked: mine.filter(row => row.asked).length,
    stopped: mine.filter(row => !row.asked && (row.action === 'block' || row.event === 'fail_closed')).length,
    decisions: shown.slice(-ROWS).reverse().map(row => ({sequence: row.sequence, at: row.timestamp, tool: row.toolName,
      result: result(row, ran), reason: row.reasons?.[0] ?? null})),
  };
}

// The worker that is deciding on this machine: the version it announced (0.7.3
// on), or null for one from before that. A worker outlives a plugin update for
// as long as the sessions that started it stay open.
function workerStatus(dataDir) {
  try {
    const {workerReady, readPrivate} = require('./client.cjs');
    const loc = require('./common.cjs').locations(dataDir);
    if (!workerReady(loc)) return null;
    const announced = JSON.parse(readPrivate(loc.ready)).version;
    const version = typeof announced === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(announced) ? announced : null;
    const plugin = require('../package.json').version;
    const number = text => text.split('.').reduce((sum, part) => sum * 10000 + Number(part), 0);
    return {version, plugin, older: version === null || number(version) < number(plugin)};
  } catch { return null; }
}

// Only the three parts the band draws. Every value is read ONCE into a local,
// checked, and copied into a fresh object, so what was checked is what is
// sent: a share from 0 to 100 with a known level, or an unread share marked
// unknown; a low disk; swap in use. A reader that answers anything else, or
// throws while being read, adds nothing to the status answer.
function machineShape(value) {
  try {
    const part = v => v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    const amount = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
    const machine = part(value);
    if (!machine) return null;
    const memory = part(machine.memory), disk = part(machine.disk), swap = part(machine.swap), out = {};
    if (memory) {
      const share = memory.availablePercent, level = memory.level;
      if (share === null && level === 'unknown') out.memory = {availablePercent: null, level: 'unknown'};
      else if (amount(share) && share <= 100 && (level === 'ok' || level === 'warn' || level === 'crit')) out.memory = {availablePercent: share, level};
    }
    if (disk) {
      const free = disk.freeBytes, level = disk.level;
      if (amount(free) && (level === 'warn' || level === 'crit')) out.disk = {freeBytes: free, level};
    }
    if (swap) {
      const used = swap.usedBytes;
      if (amount(used) && used > 0) out.swap = {usedBytes: used};
    }
    return Object.keys(out).length ? out : null;
  } catch { return null; }
}

// Where Burn keeps its five-second memory reading for this status program.
// Reading status must change nothing in the plugin's data or in Burn's home,
// and must create neither on a fresh machine, so the reading's small cache
// lives in a folder of its own under the system's temporary folder: made
// private to this user, and used only if it is a real folder this user owns
// that nobody else can write, inside a temporary folder where others cannot
// rename it away (their own, or a shared one with the sticky bit). Anything
// else, and the reading is taken without a cache (NO_MACHINE_CACHE).
// Limit, stated: a TMPDIR pointed inside the plugin's data or Burn's home puts
// the cache folder there; nothing in a normal setup does that.
function machineCacheDirectory(base = os.tmpdir()) {
  try {
    const user = typeof process.getuid === 'function' ? process.getuid() : null;
    if (user !== null) {
      const parent = fs.statSync(base);
      // Whoever can rename entries in the parent can swap our folder out between the check and the use: its
      // owner always can, and anyone who can write it can unless it has the sticky bit. So the parent is
      // this user's own folder, or a system folder (owned by root) that others cannot write or that is sticky.
      const own = parent.uid === user;
      const system = parent.uid === 0 && ((parent.mode & 0o022) === 0 || (parent.mode & 0o1000) !== 0);
      if (!own && !system) return null;
    }
    const dir = path.join(base, `agentguard-machine-${user ?? 'user'}`);
    try { fs.mkdirSync(dir, {mode: 0o700}); } catch (error) { if (error.code !== 'EEXIST') return null; }
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    if (user !== null && (stat.uid !== user || (stat.mode & 0o022) !== 0)) return null;
    return dir;
  } catch { return null; }
}

// A place nothing can be created in (a path under the null device). Handed to
// the reader when there is no safe cache folder, for example on a full disk:
// the reader's cache write fails quietly and it still returns a fresh reading,
// so the low-disk part is not lost at the moment it matters most.
const NO_MACHINE_CACHE = path.join(os.devNull, 'agentguard-machine-no-cache');

// This machine's memory, heavy swap and low disk from the installed Burn, or
// null where it has no reader, the reader fails, or its answer does not fit.
async function machineStatus(burn, directory = machineCacheDirectory()) {
  try {
    if (!burn || typeof burn.readStatusMachine !== 'function') return null;
    return machineShape(await burn.readStatusMachine(typeof directory === 'string' && directory ? directory : NO_MACHINE_CACHE));
  } catch { return null; }
}

async function status(args, env = process.env) {
  const sessionId = args.session;
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_.:@/-]{1,256}$/.test(sessionId)) return {v: 1, ok: false, error: 'session_required'};
  const out = {v: 1, ok: true, sessionId, at: new Date().toISOString()};
  try { out.burn = burnStatus(sessionId, env); } catch (error) { out.burn = null; out.burnError = 'burn_unavailable'; if (env.AGENTGUARD_MOD_STATUS_DEBUG === '1') out.burnDebug = String(error?.message ?? error).slice(0, 300); }
  if (args.fields) try {
    const burn = require('./dependencies.cjs').loadDependency('@agentguard-run/burn');
    out.fields = await burn.readStatusMetrics(path.resolve(env.AGENTGUARD_HOME || path.join(os.homedir(), '.agentguard')), sessionId, args.fields, args.data ? path.resolve(args.data) : dataDirectory(env));
  } catch { out.fields = {}; }
  // This machine's memory, heavy swap and low disk, read by Burn (0.7.3 on; an
  // older Burn has no reader and the band simply has no machine parts). Read
  // only: nothing here decides, signals or deletes.
  try {
    const machine = await machineStatus(require('./dependencies.cjs').loadDependency('@agentguard-run/burn'));
    if (machine) out.machine = machine;
  } catch { /* the band is drawn without the machine parts */ }
  // Processes under agent sessions that keep growing or hold a lot of memory, as the worker's watch last wrote them.
  // Absent when the watch is off, has nothing listed to say, or its file is older than 90 seconds.
  try {
    const growth = require('./growth-watch.cjs').readGrowth(args.data ? path.resolve(args.data) : dataDirectory(env));
    if (growth) out.growth = growth;
  } catch { /* the pane is drawn without the memory list */ }
  try { out.ledger = await ledgerStatus(sessionId, args.data ? path.resolve(args.data) : dataDirectory(env), args.verify === true); }
  catch (error) { out.ledger = null; out.ledgerError = 'ledger_unavailable'; if (env.AGENTGUARD_MOD_STATUS_DEBUG === '1') out.debug = String(error?.message ?? error).slice(0, 300); }
  if (!out.burn && !out.ledger) return {v: 1, ok: false, sessionId, error: 'status_unavailable'};
  out.worker = workerStatus(args.data ? path.resolve(args.data) : dataDirectory(env));
  // A switch the person asked for from the pane, and how the last one went.
  try { out.workerSwitch = require('./worker-switch.cjs').switchStatus(require('./common.cjs').locations(args.data ? path.resolve(args.data) : dataDirectory(env))); }
  catch { out.workerSwitch = null; }
  return out;
}

function parse(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--session') args.session = argv[++i];
    else if (argv[i] === '--data') args.data = argv[++i];
    else if (argv[i] === '--verify') args.verify = true;
    else if (argv[i] === '--fields') args.fields = argv[++i];
  }
  return args;
}

module.exports = {status, dataDirectory, burnStatus, ledgerStatus, workerStatus, machineShape, machineStatus, machineCacheDirectory, NO_MACHINE_CACHE, parse};
if (require.main === module) {
  status(parse(process.argv.slice(2)))
    .then(value => process.stdout.write(JSON.stringify(value) + '\n'))
    .catch(() => process.stdout.write(JSON.stringify({v: 1, ok: false, error: 'status_unavailable'}) + '\n'));
}
