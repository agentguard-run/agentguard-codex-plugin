'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const {setTimeout: wait} = require('node:timers/promises');
const {temporary, spawn, spawnSync} = require('./helper-test-env.cjs');
const matrix = require('./helper-host-matrix.cjs');
const {metadata, locations, writeWorkerPid} = require('../runtime/common.cjs');
const {ensurePrivateIpc, writeMessage, workerReady, request} = require('../runtime/client.cjs');
const {policyState} = require('../runtime/policy-state.cjs');
const approval = require('../runtime/policy-approval.cjs');
const origin = require('../runtime/untrusted-origin.cjs');

test('expired evidence respects session policy without checking approvals or accounting for a call', async t => {
  const data = fs.mkdtempSync(path.join(temporary, 'evidence-'));
  matrix.environment(process.env, data);
  Object.assign(process.env, {AGENTGUARD_LICENSE_KEY: '', AGENTGUARD_PLUGIN_POLICY: ''});
  const {Engine} = require('../runtime/engine.cjs');
  const engine = new Engine();
  await engine.init();
  t.after(() => engine.close());
  const consume = t.mock.method(approval, 'consume'), hold = t.mock.method(approval, 'requestApproval');
  const seen = t.mock.method(engine, 'applyEvidence');
  for (const action of ['off', 'ask']) {
    fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, mode: 'enforce', untrustedOrigin: {action},
      toolRules: [{pattern: 'Bash', unitCostCents: 5}], commandRules: [{id: 'review', pattern: 'pwd', action: 'block', allowOnce: true}]}));
    const meta = metadata({session_id: 'expired', tool_use_id: action, tool_name: 'Bash', tool_input: {command: 'pwd'}}, 'spend');
    await engine.applyExpiredSpendEvidence({meta, working: {originEvidence: {marker: true, ignored: true}}});
    const [, evidence, config] = seen.mock.calls.at(-1).arguments;
    assert.deepEqual(evidence, {marker: true});
    assert.equal(config.untrustedOrigin.action, action);
    assert.equal(engine.originState(meta.sessionId).tainted, action === 'ask');
    assert.equal(consume.mock.callCount() + hold.mock.callCount(), 0);
    assert.equal(engine.chargeCount(meta.sessionId), 0);
    assert.equal(engine.pending.size + engine.completed.size, 0);
  }
});

test('G6: a held worker drops a late spend and 1,024 expired requests before signing or consuming approval', async t => {
  const data = fs.mkdtempSync(path.join(temporary, 'expired-')), loc = locations(data);
  matrix.environment(process.env, data);
  Object.assign(process.env, {AGENTGUARD_LICENSE_KEY: '', AGENTGUARD_PLUGIN_POLICY: ''});
  fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, mode: 'enforce', hookBudgetMs: 600,
    commandRules: [{id: 'review', pattern: 'pwd', action: 'block', allowOnce: true}]}));
  const raw = matrix.payload({tool_name: 'Bash', session_id: 'held', tool_use_id: 'original',
    cwd: temporary, tool_input: {command: 'pwd'}}, 'PreToolUse', 'Bash');
  const meta = metadata(raw, 'spend'), {config} = policyState(data, 'held');
  const ticket = approval.requestApproval(data, meta, config, Date.now(), 'review');
  approval.approve(data, ticket);
  const ticketFile = path.join(data, 'policy-approvals', ticket + '.json');
  const before = fs.readFileSync(ticketFile);
  const ledger = path.join(data, 'ledger', 'decisions.ndjson');
  const rows = () => fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];

  // Pause this test's daemon just after it claims the file. The hook's normal
  // timeout cleanup can no longer remove the request out from under the test.
  const preload = path.join(data, 'hold.cjs'), release = path.join(data, 'release'), claimed = path.join(data, 'claimed');
  fs.writeFileSync(preload, `
    const fs = require('node:fs'), unlink = fs.unlinkSync;
    let held = false;
    fs.unlinkSync = file => {
      if (held || !file.endsWith('.request')) return unlink(file);
      held = true;
      const message = fs.readFileSync(file);
      unlink(file);
      fs.writeFileSync(${JSON.stringify(claimed)}, message, {mode: 0o600});
      const end = Date.now() + 30000;
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(${JSON.stringify(release)}) && Date.now() < end) Atomics.wait(cell, 0, 0, 5);
    };`);
  ensurePrivateIpc(loc);
  writeWorkerPid(loc.lock, process.pid);
  const daemon = spawn(process.execPath, ['--require', preload, 'runtime/daemon.cjs'], {stdio: 'ignore'});
  const closed = once(daemon, 'close');
  t.after(async () => {
    fs.writeFileSync(release, '');
    if (daemon.exitCode === null) {
      try { await request({control: 'stop'}, {data, startWorker: false, noSwitch: true, timeoutMs: 5000}); }
      catch { if (daemon.exitCode === null) daemon.kill(); }
    }
    await closed;
    fs.rmSync(loc.ipc, {recursive: true, force: true});
  });
  const until = Date.now() + 15000;
  while (!workerReady(loc) && daemon.exitCode === null && Date.now() < until) await wait(10);
  assert.ok(workerReady(loc));
  const start = Date.now();
  const hook = spawnSync(process.execPath, ['hooks/spend-gate.cjs'], {input: JSON.stringify(raw), encoding: 'utf8', timeout: 5000});
  assert.equal(hook.status, 0, hook.stderr);
  const output = JSON.parse(hook.stdout);
  assert.equal(matrix.permission(output), 'deny');
  assert.equal(output.hookSpecificOutput.permissionDecisionReason,
    "AgentGuard could not check for an approval, so this call is held. AgentGuard's worker did not answer.");
  const original = JSON.parse(fs.readFileSync(claimed, 'utf8'));
  assert.equal(original.meta.deadlineMs, undefined);
  assert.ok(original.deadlineMs >= start + 600 && original.deadlineMs <= Date.now());
  assert.equal(fs.readFileSync(ticketFile).equals(before), true);
  assert.equal(rows().length, 0);
  // Keep the hook's own deferred record separate from any work by the daemon.
  fs.renameSync(loc.outcomes, path.join(data, 'hook-row'));
  // A later control proves the daemon finished each batch. Check the original
  // on its own first, so a regression cannot hide among the generated requests.
  async function checkDrained() {
    const reply = await request({control: 'effective-license', sessionId: 'held'}, {data, startWorker: false, timeoutMs: 10000});
    assert.equal(reply.license.mode, 'enforce');
    assert.equal(rows().length, 0);
    assert.equal(fs.readFileSync(ticketFile).equals(before), true);
    assert.equal(fs.readdirSync(loc.ipc).some(name => /\.(request|response)$/.test(name)), false);
  }
  fs.writeFileSync(release, '');
  await checkDrained();
  let seed = 0x071806;
  const next = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 4) % n;
  for (let i = 0; i < 1024; i++) {
    const name = String(start).padStart(16, '0') + '-' + i + '-00000000-0000-4000-8000-000000000000.request';
    writeMessage(path.join(loc.ipc, name), {...original, deadlineMs: start - next(60000),
      meta: {...original.meta, toolUseId: 'late-' + i, sessionId: next(2) ? 'held' : 'other-' + next(500)}});
    if ((i + 1) % 64 === 0) await checkDrained();
  }
  const live = await request({meta: {...meta, toolUseId: 'live'}}, {data, startWorker: false, timeoutMs: 5000});
  assert.equal(matrix.permission(live.output), 'allow');
  assert.equal(fs.existsSync(ticketFile), false);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].decision.plugin.deadlineMs, undefined);

  // A late request can still tell the worker who sent the last message.
  const nextTicket = approval.requestApproval(data, meta, config, Date.now(), 'review');
  approval.approve(data, nextTicket);
  const saved = path.join(data, 'policy-approvals', nextTicket + '.json'), bytes = fs.readFileSync(saved);
  async function expiredEvidence(id, evidence, fields = {}) {
    const name = String(start).padStart(16, '0') + '-' + id + '-00000000-0000-4000-8000-000000000000.request';
    writeMessage(path.join(loc.ipc, name), {...original, deadlineMs: start,
      meta: {...original.meta, toolUseId: 'expired-' + id, ...fields},
      working: {...original.working, originEvidence: evidence}});
    const reply = await request({control: 'effective-license', sessionId: 'held'}, {data, startWorker: false, timeoutMs: 5000});
    assert.equal(reply.license.mode, 'enforce');
    assert.ok(fs.readFileSync(saved).equals(bytes));
    assert.equal(rows().some(row => row.decision.plugin.toolUseId === 'expired-' + id), false);
    assert.equal(fs.readdirSync(loc.ipc).some(name => /\.(request|response)$/.test(name)), false);
  }
  const peer = matrix.isClaude ? {transcriptKind: 'peer', transcriptAt: start} : {markerAt: start};
  await expiredEvidence(1, peer, {guardScanReason: 'invalid'});
  assert.equal(origin.readState(data, 'held').tainted, false);
  await expiredEvidence(2, peer);
  const mark = origin.readState(data, 'held');
  assert.equal(mark.tainted, true);
  assert.deepEqual(rows().map(row => row.decision.plugin.event), ['decision', 'delegation']);
  const nextCall = id => request({meta: metadata({...raw, tool_use_id: id, tool_input: {command: 'echo hello'}}, 'spend')},
    {data, startWorker: false, timeoutMs: 5000});
  const held = await nextCall('after-peer');
  assert.equal(matrix.permission(held.output), matrix.isClaude ? 'ask' : 'deny');
  assert.match(held.output.hookSpecificOutput.permissionDecisionReason, /another agent's message/);
  await expiredEvidence(3, {transcriptKind: 'human', transcriptAt: Date.parse(mark.since) + 1});
  assert.equal(origin.readState(data, 'held').tainted, false);
  assert.equal(matrix.permission((await nextCall('after-owner')).output), 'allow');
  assert.ok(fs.readFileSync(saved).equals(bytes));
});
