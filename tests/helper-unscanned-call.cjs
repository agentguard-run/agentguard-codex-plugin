'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const {temporary, spawn} = require('./helper-test-env.cjs');
const matrix = require('./helper-host-matrix.cjs');

const root = path.resolve(__dirname, '..');
const subject = process.env.AGENTGUARD_TEST_PLUGIN_ROOT || root;

function nested(tool = 'Read', call = 'nested-call', depth = 20000, field = 'file_path') {
  const head = JSON.stringify({session_id: 'nested-session', tool_use_id: call, tool_name: tool, hook_event_name: 'PreToolUse', cwd: temporary});
  return head.slice(0, -1) + ',"tool_input":{"' + field + '":"private-fixture-text","nested":'
    + '['.repeat(depth) + '{"1":0}' + ']'.repeat(depth) + '}}';
}
function plain(tool = 'Read', call = 'healthy-call') {
  return JSON.stringify({session_id: 'nested-session', tool_use_id: call, tool_name: tool,
    hook_event_name: 'PreToolUse', cwd: temporary, tool_input: {file_path: 'example.txt'}});
}
function rows(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
function single(result, denied) {
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.signal ?? null, null);
  assert.match(result.stdout, /^\{[^\n]*\}\n$/);
  const output = JSON.parse(result.stdout), specific = output.hookSpecificOutput;
  assert.equal(specific?.permissionDecision ?? 'allow', denied ? 'deny' : 'allow');
  assert.doesNotMatch(result.stdout, /private-fixture-text/);
  return specific?.permissionDecisionReason;
}

function fixture(t, plugin = subject, dataPrefix = 'unscanned-', transformScan) {
  const data = fs.mkdtempSync(path.join(temporary, dataPrefix));
  matrix.environment(process.env, data);
  const home = path.join(data, 'burn');
  Object.assign(process.env, {AGENTGUARD_HOME: home, AGENTGUARD_PLUGIN_POLICY: '', AGENTGUARD_LICENSE_KEY: '', AGENTGUARD_BENCHMARK: '', CODEX_HOME: path.join(data, 'codex')});
  fs.mkdirSync(home);
  const runtime = name => require(path.join(plugin, 'runtime', name + '.cjs'));
  const common = runtime('common'), loc = common.locations(data);
  let client;
  if (transformScan) {
    // Load a fresh published hook with its metadata input replaced for the twin oracle.
    const metadata = common.metadata;
    const file = path.join(plugin, 'runtime', 'client.cjs');
    const hook = new Module(file, module);
    common.metadata = (raw, gate, envelope) => transformScan(metadata, raw, gate, envelope);
    try { hook.load(file); client = hook.exports; }
    finally { common.metadata = metadata; }
  } else client = runtime('client');
  const requests = [];
  let answer, engine, watcher;
  t.after(async () => {
    if (watcher) clearInterval(watcher);
    if (engine) await engine.close();
    fs.rmSync(loc.ipc, {recursive: true, force: true});
  });
  function policy(value) {
    fs.writeFileSync(path.join(data, 'policy.json'), value === null ? '{' : JSON.stringify({version: 1, ...value}));
  }
  function ready(version = require(path.join(plugin, 'package.json')).version) {
    client.ensurePrivateIpc(loc);
    common.writeWorkerPid(loc.lock, process.pid);
    client.writeMessage(loc.ready, {pid: process.pid, version});
  }
  async function respond(options) {
    await restart(options);
    answer = message => engine.handle(message);
    return engine;
  }
  async function restart(options) {
    engine = new (runtime('engine').Engine)(options);
    await engine.init();
    ready();
    return engine;
  }
  function replay(handler, version) {
    ready(version);
    answer = async message => handler(message);
  }
  async function run(gate, input, options) {
    const read = fs.readFileSync, rename = fs.renameSync, out = process.stdout.write, err = process.stderr.write;
    const uptime = process.uptime, timeout = global.setTimeout;
    let stdout = '', stderr = '';
    // Each in-process invocation stands in for a freshly spawned hook.
    process.uptime = () => 0;
    if (!answer) global.setTimeout = (fn, ms, ...args) => timeout(fn, ms >= 200 ? 0 : ms, ...args);
    fs.readFileSync = (file, ...args) => file === 0
      ? Buffer.isBuffer(input) && args[0] ? input.toString(args[0]) : input
      : read(file, ...args);
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (!to.endsWith('.request')) return;
      const message = JSON.parse(read(to, 'utf8'));
      requests.push(message);
      if (answer) {
        Promise.resolve().then(() => answer(message)).then(response => client.writeMessage(to.replace(/\.request$/, '.response'), response))
          .catch(() => client.writeMessage(to.replace(/\.request$/, '.response'), {transportError: true}));
      }
    };
    // Node's test runner writes binary messages to the same streams.
    process.stdout.write = (text, ...args) => {
      if (typeof text !== 'string' || !text.startsWith('{')) return out.call(process.stdout, text, ...args);
      stdout += text;
      return true;
    };
    process.stderr.write = (text, ...args) => {
      if (typeof text !== 'string') return err.call(process.stderr, text, ...args);
      stderr += text;
      return true;
    };
    try { await client.run(gate, options); }
    finally {
      fs.readFileSync = read; fs.renameSync = rename;
      process.stdout.write = out; process.stderr.write = err;
      process.uptime = uptime; global.setTimeout = timeout;
    }
    return {stdout, stderr, status: 0};
  }
  async function runProcess(gate, input, packageRoot = plugin, waitMs) {
    let pending;
    if (answer) {
      watcher = setInterval(() => {
        if (pending || !fs.existsSync(loc.ipc)) return;
        const entry = fs.readdirSync(loc.ipc).find(name => name.endsWith('.request'));
        if (!entry) return;
        const file = path.join(loc.ipc, entry);
        let message;
        try {
          message = JSON.parse(client.readPrivate(file));
          fs.unlinkSync(file);
        } catch { return; }
        requests.push(message);
        pending = answer(message).then(response => {
          client.writeMessage(file.replace(/\.request$/, '.response'), response);
        }).finally(() => { pending = null; });
      }, 5);
    }
    try {
      return await new Promise((resolve, reject) => {
        const hook = gate === 'receipt' ? 'receipt.cjs' : gate + '-gate.cjs';
        const preload = [];
        if (waitMs !== undefined) {
          // Compatibility comparisons control the wait so a loaded machine
          // cannot turn an answering receipt into a timeout.
          const clock = path.join(data, 'comparison-deadline.cjs');
          const budget = path.join(packageRoot, 'runtime', 'budget.cjs');
          fs.writeFileSync(clock, `require(${JSON.stringify(budget)}).hookDeadline = (_gate, _start, now) => now + ${waitMs};\n`);
          preload.push('--require', clock);
        }
        const child = spawn(process.execPath, [...preload, path.join(packageRoot, 'hooks', hook)],
          {cwd: temporary, stdio: 'pipe', timeout: 15000});
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.stdin.on('error', reject);
        child.on('close', (status, signal) => resolve({stdout, stderr, status, signal}));
        child.stdin.end(input);
      });
    } finally {
      clearInterval(watcher);
      watcher = null;
      await pending;
    }
  }
  return {data, home, loc, runtime, policy, ready, requests, respond, restart, replay, silence: () => { answer = null; }, run, runProcess};
}

module.exports = {root, subject, matrix, nested, plain, rows, single, fixture};
