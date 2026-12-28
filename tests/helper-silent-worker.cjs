'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {temporary} = require('./helper-test-env.cjs');
const matrix = require('./helper-host-matrix.cjs');
const {seedPaidLicense} = require('./helper-paid-license.cjs');
const common = require('../runtime/common.cjs');
const client = require('../runtime/client.cjs');
function generator(seed) {
  return n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 6) % n;
}

// Run the real hook including its scanner, file transport and error handler. The
// stand-in can reply as soon as the request lands. Otherwise fire the one timer
// early. G4 separately measures the same hook on a wall clock.
function fixture(t) {
  const data = fs.mkdtempSync(path.join(temporary, 'fallback-')), loc = common.locations(data);
  matrix.environment(process.env, data);
  process.env.AGENTGUARD_HOME = path.join(data, 'burn');
  process.env.AGENTGUARD_PLUGIN_POLICY = '';
  process.env.AGENTGUARD_LICENSE_KEY = seedPaidLicense(process.env.AGENTGUARD_HOME, undefined, data);
  client.ensurePrivateIpc(loc);
  common.writeWorkerPid(loc.lock, process.pid);
  client.writeMessage(loc.ready, {pid: process.pid});
  let input, stdout, stderr, reply, requests = 0;
  const read = fs.readFileSync, rename = fs.renameSync, append = fs.appendFileSync, timeout = global.setTimeout;
  // What the hook queued, in order, from either file.
  const queued = [];
  fs.appendFileSync = (file, text, ...args) => {
    append(file, text, ...args);
    if ([loc.spool, loc.outcomes, loc.answers, loc.limits].includes(file)) queued.push(JSON.parse(text));
  };
  const out = process.stdout.write, err = process.stderr.write, uptime = process.uptime;
  process.uptime = () => 0.01;
  fs.readFileSync = (file, ...args) => file === 0 ? input : read(file, ...args);
  global.setTimeout = (fn, ms, ...args) => timeout(fn, ms >= 200 ? 0 : ms, ...args);
  fs.renameSync = (from, to) => {
    if (to.endsWith('.request') && reply === 'error') throw new Error('synthetic');
    rename(from, to);
    if (!to.endsWith('.request')) return;
    requests++;
    if (reply) {
      const file = to.replace(/\.request$/, '.response');
      client.writeMessage(file, reply);
      if (reply.exposed) fs.chmodSync(file, 0o644);
    }
  };
  t.after(() => {
    process.stdout.write = out; process.stderr.write = err; process.uptime = uptime;
    fs.readFileSync = read; fs.renameSync = rename; fs.appendFileSync = append; global.setTimeout = timeout;
    fs.rmSync(loc.ipc, {recursive: true, force: true});
  });
  const policy = value => fs.writeFileSync(path.join(data, 'policy.json'), value === null ? '{' : JSON.stringify({version: 1, ...value}));
  async function run(gate, raw, answer) {
    reply = answer; stdout = ''; stderr = '';
    input = JSON.stringify({hook_event_name: gate === 'receipt' ? 'PostToolUse' : 'PreToolUse',
      cwd: temporary, session_id: 'here', tool_use_id: 'case-' + requests, ...raw});
    process.stdout.write = function(text, ...args) {
      if (typeof text !== 'string' || !text.startsWith('{')) return out.call(this, text, ...args);
      stdout += text; return true;
    };
    process.stderr.write = text => { stderr += text; return true; };
    try { await client.run(gate); }
    finally { process.stdout.write = out; process.stderr.write = err; }
    return {output: JSON.parse(stdout), stderr};
  }
  return {data, loc, run, policy, requests: () => requests,
    rows: () => queued};
}
module.exports = {generator, fixture};
