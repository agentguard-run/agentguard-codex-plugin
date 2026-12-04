'use strict';
// runtime/mod-status.cjs, the read side of the AgentGuard mod: its sub-agent
// counts and session tokens must be the numbers Burn's gateway decides on, its
// rows must be this session's signed decisions, and reading must change
// nothing. Engine-level, temporary directories only.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {execFileSync} = require('./helper-test-env.cjs');
const burn = require('@agentguard-run/burn');
const {Engine} = require('../runtime/engine.cjs');
const {metadata} = require('../runtime/common.cjs');
const root = path.resolve(__dirname, '..');
const script = path.join(root, 'runtime', 'mod-status.cjs');
const free = {paid: false, tier: 'free', mode: 'enforce', reason: null};
const ORIGINAL_ENV = {...process.env};
const SESSION = 'live-session';
const T0 = Date.now() - 10 * 60_000;
const iso = at => new Date(at).toISOString();
const line = record => JSON.stringify(record) + '\n';

// A Claude Code session whose transcript already holds `launches` Agent calls.
async function fixture(t, {launches = 15} = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mod-status-'));
  const data = path.join(base, 'data'), home = path.join(base, 'burn'), cwd = path.join(base, 'work');
  for (const dir of [data, home, cwd]) fs.mkdirSync(dir, {recursive: true});
  for (const key of ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PROJECT_DIR', 'CLAUDE_SESSION_ID', 'CODEX_THREAD_ID', 'AGENTGUARD_PLUGIN_POLICY']) delete process.env[key];
  Object.assign(process.env, {CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data, CLAUDE_CONFIG_DIR: path.join(base, 'claude'),
    AGENTGUARD_HOME: home, AGENTGUARD_LICENSE_KEY: '', AGENTGUARD_NOTIFY_SUPPRESS: '1', HOME: base});
  fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, mode: 'enforce'}));
  fs.writeFileSync(path.join(home, 'burn-policy.json'), JSON.stringify({...burn.DEFAULT_POLICY, mode: 'enforce'}));
  const transcript = path.join(base, 'transcript.jsonl');
  let body = line({type: 'assistant', uuid: 'u-0', timestamp: iso(T0), message: {id: 'm-0', model: 'claude-opus-5-5', role: 'assistant', content: [],
    usage: {input_tokens: 2_000, cache_creation_input_tokens: 100_000, cache_read_input_tokens: 0, output_tokens: 0}}});
  for (let i = 0; i < launches; i++) body += line({type: 'assistant', uuid: `u-launch-${i}`, timestamp: iso(T0 + 1_000 + i * 2_000),
    message: {role: 'assistant', content: [{type: 'tool_use', id: `toolu_launch_${i}`, name: 'Agent', input: {description: 'x', prompt: 'p'}}]}});
  fs.writeFileSync(transcript, body);
  const engine = new Engine({licenseReader: () => free});
  await engine.init();
  t.after(async () => {
    await engine.close();
    for (const key of Object.keys(process.env)) if (!(key in ORIGINAL_ENV)) delete process.env[key];
    Object.assign(process.env, ORIGINAL_ENV);
    fs.rmSync(base, {recursive: true, force: true});
  });
  let count = 0;
  const raw = (tool, extra = {}) => ({session_id: SESSION, tool_use_id: `toolu_live_${count++}`, cwd, transcript_path: transcript,
    hook_event_name: 'PreToolUse', tool_name: tool, tool_input: {}, permission_mode: 'default', ...extra});
  const gate = async input => {
    const meta = metadata(input, 'burn');
    meta.permissionMode = 'default';
    return engine.handle({meta, transcriptPath: transcript, workingDirectory: cwd});
  };
  const ran = async input => engine.handle({meta: metadata({...input, hook_event_name: 'PostToolUse', tool_response: {status: 'completed'}}, 'receipt')});
  const run = (args, env = process.env) => JSON.parse(execFileSync(process.execPath, [script, ...args], {env: {...env, AGENTGUARD_MOD_STATUS_DEBUG: '1'}, encoding: 'utf8'}));
  return {base, data, home, raw, gate, ran, run, engine};
}

// Every file under a folder with its size and content hash, to prove a read changed nothing.
function tree(dir) {
  const out = {};
  const walk = current => {
    for (const entry of fs.readdirSync(current, {withFileTypes: true})) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) out[path.relative(dir, file)] = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    }
  };
  walk(dir);
  return out;
}

test('the counts are the numbers Burn\'s gateway decides on, and the limits are the shipped ones', async t => {
  const f = await fixture(t);
  const asked = await f.gate(f.raw('Agent'));
  assert.equal(asked.output.hookSpecificOutput?.permissionDecision, 'ask', 'the 16th launch asks');
  const out = f.run(['--session', SESSION]);
  assert.equal(out.ok, true);
  const view = f.engine.gateway.peek(SESSION);
  const thresholds = burn.DEFAULT_THRESHOLDS;
  assert.equal(out.burn.burst.count, burn.windowSum(view.state.spawnsByActiveMinute, view.state.activeMinutes, thresholds.spawnRate.windowActiveMinutes));
  assert.equal(out.burn.sustained.count, burn.windowSum(view.state.spawnsByActiveMinute, view.state.activeMinutes, thresholds.fanout.windowActiveMinutes));
  assert.equal(out.burn.tokens.used, view.state.totalTokens);
  assert.deepEqual([out.burn.burst.limit, out.burn.burst.windowActiveMinutes, out.burn.sustained.limit, out.burn.sustained.windowActiveMinutes, out.burn.tokens.limit],
    [15, 15, 40, 120, 5_000_000_000]);
  assert.ok(out.burn.burst.count >= 15, 'the transcript\'s 15 launches are counted');
  assert.equal(out.burn.mode, 'enforce');
});

test('an asked launch reads "asked you", and "allowed by you" once it ran', async t => {
  const f = await fixture(t);
  const input = f.raw('Agent');
  await f.gate(input);
  let out = f.run(['--session', SESSION]);
  assert.equal(out.ledger.decisions[0].tool, 'Agent');
  assert.equal(out.ledger.decisions[0].result, 'asked you');
  assert.equal(out.ledger.asked, 1);
  await f.ran(input);
  out = f.run(['--session', SESSION]);
  assert.equal(out.ledger.decisions[0].result, 'allowed by you');
  // The same launch, found by its tool call for the row stamp
  assert.deepEqual(out.ledger.launches[input.tool_use_id], {sequence: out.ledger.decisions[0].sequence, result: 'allowed by you'});
});

test('a launch under the limit reads "started", plain allows stay out of the rows, and other sessions never show', async t => {
  const f = await fixture(t, {launches: 2});
  await f.gate(f.raw('Agent'));
  await f.engine.handle({meta: metadata(f.raw('Read'), 'spend')});
  await f.gate({...f.raw('Agent'), session_id: 'someone-else'});
  const out = f.run(['--session', SESSION]);
  assert.deepEqual(out.ledger.decisions.map(row => [row.tool, row.result]), [['Agent', 'started']]);
  assert.equal(out.ledger.recorded, 2, 'the Read call is recorded, though not shown as a row');
});

test('--verify checks every signature, and a changed byte in the ledger fails the check', async t => {
  const f = await fixture(t, {launches: 2});
  await f.gate(f.raw('Agent'));
  await f.engine.flush();
  let out = f.run(['--session', SESSION, '--verify']);
  assert.equal(out.ledger.ledger.verified, true);
  assert.match(out.ledger.ledger.signer, /^[a-f0-9]{16}$/);
  const file = path.join(f.data, 'ledger', 'decisions.ndjson');
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace('"action":"allow"', '"action":"block"'));
  out = f.run(['--session', SESSION, '--verify']);
  assert.notEqual(out.ledger?.ledger?.verified, true, 'a tampered ledger is never reported as verified');
});

test('reading changes nothing in the plugin data or in Burn\'s home', async t => {
  const f = await fixture(t);
  await f.gate(f.raw('Agent'));
  await f.engine.flush();
  const before = {data: tree(f.data), home: tree(f.home)};
  f.run(['--session', SESSION, '--verify']);
  f.run(['--session', 'never-seen']);
  assert.deepEqual({data: tree(f.data), home: tree(f.home)}, before);
});

test('without CLAUDE_PLUGIN_DATA, the installed plugin\'s data folder is found by name; a session never gated reads zero', async t => {
  const f = await fixture(t, {launches: 2});
  await f.gate(f.raw('Agent'));
  await f.engine.flush();
  const installed = path.join(f.base, 'claude', 'plugins', 'data', 'agentguard-inline');
  fs.mkdirSync(path.dirname(installed), {recursive: true});
  fs.cpSync(f.data, installed, {recursive: true});
  const env = {...process.env};
  delete env.CLAUDE_PLUGIN_DATA;
  const out = f.run(['--session', SESSION], env);
  assert.equal(out.ledger.decisions[0].result, 'started');
  const empty = f.run(['--session', 'never-seen'], env);
  assert.deepEqual([empty.burn.burst.count, empty.burn.tokens.used, empty.burn.seen, empty.ledger.decisions.length], [0, 0, false, 0]);
});

test('a missing or malformed session id is refused, and a fresh machine creates no folders', async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mod-status-fresh-'));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const env = {...ORIGINAL_ENV, HOME: base, AGENTGUARD_HOME: path.join(base, '.agentguard'), CLAUDE_CONFIG_DIR: path.join(base, '.claude')};
  for (const key of ['CLAUDE_PLUGIN_DATA', 'PLUGIN_DATA']) delete env[key];
  const run = args => JSON.parse(execFileSync(process.execPath, [script, ...args], {env, encoding: 'utf8'}));
  assert.deepEqual(run([]), {v: 1, ok: false, error: 'session_required'});
  assert.equal(run(['--session', 'bad id with spaces']).error, 'session_required');
  const out = run(['--session', 'fresh-session']);
  assert.equal(out.ok, true);
  assert.equal(out.burn.seen, false);
  assert.equal(fs.existsSync(path.join(base, '.agentguard')), false, 'no Burn home was created');
});

test('the machine reading comes from Burn when it has a reader, and is absent, not invented, when it does not', async t => {
  const {machineStatus} = require('../runtime/mod-status.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const seen = [];
  const reader = answer => ({readStatusMachine: async home => { seen.push(home); return typeof answer === 'function' ? answer() : answer; }});
  assert.deepEqual(await machineStatus(reader({memory: {availablePercent: 22, level: 'ok'}, disk: {freeBytes: 4e9, level: 'crit'}}), dir),
    {memory: {availablePercent: 22, level: 'ok'}, disk: {freeBytes: 4e9, level: 'crit'}});
  assert.deepEqual(seen, [dir]);
  // No reader (an older Burn), a reader that throws, no usable cache folder: nothing, and the reader is not called without a folder.
  assert.equal(await machineStatus({}, dir), null);
  assert.equal(await machineStatus(null, dir), null);
  assert.equal(await machineStatus(reader(() => { throw new Error('boom'); }), dir), null);
  // No usable cache folder (a full disk, a refused temporary folder): the reader is still asked, at a place nothing
  // can be created in, so the low-disk part is not lost when it matters most.
  const {NO_MACHINE_CACHE} = require('../runtime/mod-status.cjs');
  seen.length = 0;
  assert.deepEqual(await machineStatus(reader({disk: {freeBytes: 2e8, level: 'crit'}}), null), {disk: {freeBytes: 2e8, level: 'crit'}});
  assert.deepEqual(seen, [NO_MACHINE_CACHE]);
  assert.ok(NO_MACHINE_CACHE.startsWith(os.devNull));
  assert.throws(() => fs.mkdirSync(NO_MACHINE_CACHE, {recursive: true}));
  assert.equal(fs.existsSync(NO_MACHINE_CACHE), false);
  // With the installed Burn, an uncached read still answers and creates nothing there.
  const installed = require('../runtime/dependencies.cjs').loadDependency('@agentguard-run/burn');
  if (typeof installed.readStatusMachine === 'function' && (process.platform === 'darwin' || process.platform === 'linux')) {
    const uncached = await machineStatus(installed, null);
    assert.ok(uncached && uncached.memory, 'an uncached read carries a memory part');
    assert.equal(fs.existsSync(NO_MACHINE_CACHE), false);
  }
  // A reader that answers anything but the expected shape adds nothing; a mixed answer keeps only its sound parts.
  const cycle = {}; cycle.self = cycle;
  for (const hostile of ['hostile', 7, null, undefined, [], {}, cycle, Object.assign([], {disk: {freeBytes: 4e9, level: 'crit'}}), {disk: Object.assign([], {freeBytes: 4e9, level: 'crit'})},
    {memory: 'x'}, {memory: {availablePercent: 50, level: 'bogus'}}, {memory: {availablePercent: 50}}, {memory: {availablePercent: 5, level: 'unknown'}}, {memory: {availablePercent: null, level: 'crit'}},
    {memory: {availablePercent: 140, level: 'ok'}}, {disk: {freeBytes: 60e9, level: 'ok'}}, {disk: {freeBytes: -1, level: 'crit'}}, {swap: {usedBytes: NaN}}, {swap: {usedBytes: 0}}])
    assert.equal(await machineStatus(reader(hostile), dir), null);
  const mixed = await machineStatus(reader({memory: {availablePercent: 9, level: 'crit', extra: 1n}, disk: {freeBytes: 'big', level: 'crit'}, swap: {usedBytes: 2e9}, other: () => 1}), dir);
  assert.deepEqual(mixed, {memory: {availablePercent: 9, level: 'crit'}, swap: {usedBytes: 2e9}});
  JSON.stringify(mixed);
  assert.deepEqual(await machineStatus(reader({memory: {availablePercent: null, level: 'unknown'}}), dir), {memory: {availablePercent: null, level: 'unknown'}});
  // Each value is read once: a reader whose values change between reads cannot get an unchecked one through.
  let reads = 0;
  assert.deepEqual(await machineStatus(reader({swap: {get usedBytes() { return ++reads === 1 ? 2e9 : 1n; }}}), dir), {swap: {usedBytes: 2e9}});
  assert.equal(reads, 1);
  assert.equal(await machineStatus(reader({get memory() { throw new Error('boom'); }, disk: {freeBytes: 4e9, level: 'crit'}}), dir), null);
});

test('the cache folder for the reading is this user\'s own private folder under the temporary folder, or there is no reading', {skip: process.platform === 'win32'}, async t => {
  const {machineCacheDirectory} = require('../runtime/mod-status.cjs');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-base-'));
  const mine = path.join(base, `agentguard-machine-${process.getuid()}`);
  t.after(() => { try { fs.chmodSync(mine, 0o700); } catch {} fs.rmSync(base, {recursive: true, force: true}); });
  const dir = machineCacheDirectory(base);
  assert.equal(dir, mine);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(machineCacheDirectory(base), dir);
  // Writable by others: refused.
  fs.chmodSync(dir, 0o777);
  assert.equal(machineCacheDirectory(base), null);
  fs.chmodSync(dir, 0o700);
  // A link or a file where the folder should be: refused, and the target is untouched.
  fs.rmSync(dir, {recursive: true});
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-else-'));
  t.after(() => fs.rmSync(elsewhere, {recursive: true, force: true}));
  fs.symlinkSync(elsewhere, dir);
  assert.equal(machineCacheDirectory(base), null);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  fs.unlinkSync(dir); fs.writeFileSync(dir, 'x');
  assert.equal(machineCacheDirectory(base), null);
  assert.equal(machineCacheDirectory(path.join(base, 'missing')), null);
  // The parent folder: this user's own (whatever its group bits, as a build tool's TMPDIR may be 0755 or 0775), or
  // a system folder that others cannot write or that is sticky. The rule is checked on stand-in stat results, since
  // a test cannot create a folder owned by root or by another user.
  const own = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-own-'));
  t.after(() => { try { fs.chmodSync(own, 0o700); } catch {} fs.rmSync(own, {recursive: true, force: true}); });
  for (const mode of [0o700, 0o755, 0o775]) {
    fs.chmodSync(own, mode);
    assert.equal(machineCacheDirectory(own), path.join(own, `agentguard-machine-${process.getuid()}`), mode.toString(8));
  }
  const real = fs.statSync, me = process.getuid(), parent = path.join(os.tmpdir(), 'ag-machine-stand-in-parent');
  const cases = [[0, 0o1777, true], [0, 0o755, true], [0, 0o777, false], [0, 0o775, false], [me + 1, 0o1777, false], [me + 1, 0o755, false], [me + 1, 0o700, false]];
  for (const [uid, mode, usable] of cases) {
    const made = [];
    t.mock.method(fs, 'statSync', target => target === parent ? {uid, mode: 0o40000 | mode} : real(target));
    t.mock.method(fs, 'mkdirSync', target => { made.push(target); });
    t.mock.method(fs, 'lstatSync', () => ({isDirectory: () => true, isSymbolicLink: () => false, uid: me, mode: 0o40700}));
    const answer = machineCacheDirectory(parent);
    t.mock.restoreAll();
    // Run as root (a build container), a root-owned parent is this user's own folder and is used.
    const expected = usable || uid === me;
    assert.equal(answer, expected ? path.join(parent, `agentguard-machine-${me}`) : null, `${uid === 0 ? 'root' : 'another user'} ${mode.toString(8)}`);
    // A refused parent is refused before anything is created in it.
    assert.equal(made.length, expected ? 1 : 0);
  }
});

test('with the installed Burn, a status read carries a sound machine reading and still writes nothing into the plugin data or the Burn home', async t => {
  const {home, data} = await fixture(t, {launches: 1});
  const {status} = require('../runtime/mod-status.cjs');
  const listing = dir => fs.readdirSync(dir, {recursive: true}).map(String).sort();
  const before = [listing(home), listing(data)];
  const answer = await status({session: SESSION});
  assert.equal(answer.ok, true);
  assert.deepEqual([listing(home), listing(data)], before);
  JSON.stringify(answer);
  const burn = require('../runtime/dependencies.cjs').loadDependency('@agentguard-run/burn');
  if (typeof burn.readStatusMachine === 'function' && (process.platform === 'darwin' || process.platform === 'linux')) {
    assert.ok(answer.machine && answer.machine.memory, 'a readable system carries a memory part');
    const share = answer.machine.memory.availablePercent;
    assert.ok(share === null || (share >= 0 && share <= 100));
  } else assert.equal('machine' in answer, false);
});
