'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {temporary, spawnSync} = require('./helper-test-env.cjs');
const matrix = require('./helper-host-matrix.cjs');
const {locations, writeWorkerPid} = require('../runtime/common.cjs');
const client = require('../runtime/client.cjs');
const {hookDeadline, HOST_LIMIT_MS, warmBudget, normalizeBudget, coldBudget} = require('../runtime/budget.cjs');

test('G4: one deadline includes process time and caps every wait, even at the boundary', async () => {
  let seed = 0x071804;
  const next = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 5) % n;
  for (let i = 0; i < 1600; i++) {
    const gate = ['burn', 'spend', 'receipt'][next(3)], start = 1800000000000 + next(1000000);
    const usable = {spend: 10000, burn: 5500, receipt: 1900}[gate];
    const elapsed = i < 3 ? usable + i - 1 : next(12000);
    const budget = [next(7000), coldBudget(gate), 1500, normalizeBudget(next(4000), gate)][next(4)];
    const deadline = hookDeadline(gate, start, start + elapsed, budget);
    assert.equal(deadline - (start + elapsed), Math.min(budget, usable - elapsed));
  }
  for (const gate of Object.keys(HOST_LIMIT_MS)) {
    const data = path.join(temporary, 'expired-' + gate);
    await assert.rejects(client.request({meta: {gate}}, {data, hookStart: Date.now() - 16000}), /worker_timeout/);
    assert.equal(fs.existsSync(locations(data).ipc), false);
  }
});

test('G4: stored 250 is unset only for spend and shorter valid waits are kept', () => {
  const data = fs.mkdtempSync(path.join(temporary, 'budget-'));
  delete process.env.AGENTGUARD_PLUGIN_POLICY;
  assert.equal(Object.hasOwn(require('../config/default-policy.json'), 'hookBudgetMs'), false);
  for (const [value, spend, other] of [[undefined,1500,250], [250,1500,250], [251,251,251], [650,650,650],
    [1901,1901,1900], [3499,3499,1900], [3500,3500,1900], [4500,3500,1900], ['3500',1500,250]]) {
    fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, hookBudgetMs: value}));
    assert.equal(warmBudget(data, 'spend'), spend);
    for (const gate of ['burn', 'receipt']) assert.equal(warmBudget(data, gate), other);
  }
  assert.deepEqual(['burn', 'spend', 'receipt'].map(coldBudget), [1500, 3000, 1500]);
});

test('G4: both host files match every tool hook limit, including failure receipts', () => {
  assert.deepEqual(HOST_LIMIT_MS, {burn: 15000, spend: 15000, receipt: 2000});
  for (const file of ['hooks', 'codex-hooks']) {
    const {hooks} = require('../hooks/' + file + '.json');
    const seen = [];
    for (const [event, groups] of Object.entries(hooks)) if (event.includes('ToolUse')) {
      for (const hook of groups.flatMap(group => group.hooks)) {
        const gate = hook.command.match(/\/hooks\/(burn-gate|spend-gate|receipt)\.cjs/)[1].split('-')[0];
        assert.equal(hook.timeout * 1000, HOST_LIMIT_MS[gate]);
        seen.push(gate);
      }
    }
    assert.deepEqual(seen.sort(), file === 'hooks' ? ['burn', 'receipt', 'receipt', 'spend'] : ['burn', 'receipt', 'spend']);
  }
});

test('G4: a silent worker leaves time for the spend refusal before the host limit', t => {
  const data = fs.mkdtempSync(path.join(temporary, 'silent-')), loc = locations(data);
  const env = matrix.environment({...process.env, AGENTGUARD_LICENSE_KEY: '', AGENTGUARD_PLUGIN_POLICY: ''}, data);
  client.ensurePrivateIpc(loc);
  t.after(() => fs.rmSync(loc.ipc, {recursive: true, force: true}));
  writeWorkerPid(loc.lock, process.pid);
  client.writeMessage(loc.ready, {pid: process.pid});
  fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, mode: 'enforce', hookBudgetMs: 250, deniedTools: ['^Read$']}));
  const input = JSON.stringify(matrix.payload({tool_name: 'Read', session_id: 'silent', tool_use_id: 'held',
    cwd: data, tool_input: {file_path: 'example'}}, 'PreToolUse', 'Read'));
  const start = performance.now();
  const child = spawnSync(process.execPath, ['hooks/spend-gate.cjs'], {input, env, encoding: 'utf8', timeout: HOST_LIMIT_MS.spend});
  const elapsed = performance.now() - start;
  t.diagnostic(matrix.host + ' silent worker took ' + Math.round(elapsed) + ' ms');
  assert.equal(child.status, 0, child.stderr);
  // It answers by itself long before the host would end it: the rest of the limit is room for a slow machine.
  assert.ok(elapsed < HOST_LIMIT_MS.spend);
  const output = JSON.parse(child.stdout);
  assert.equal(matrix.permission(output), 'deny');
  assert.equal(output.hookSpecificOutput.permissionDecisionReason, "tool_denied AgentGuard's worker did not answer.");
  assert.match(child.stderr, /refused/);
  assert.equal(JSON.parse(fs.readFileSync(loc.outcomes, 'utf8')).reasonCode, 'worker_timeout');
});
