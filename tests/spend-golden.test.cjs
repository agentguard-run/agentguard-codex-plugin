'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {temporary} = require('./helper-test-env.cjs');
const matrix = require('./helper-host-matrix.cjs');
const {Engine} = require('../runtime/engine.cjs');
const {inputs, run} = require('./fixtures/spend-golden.generate.cjs');
const captured = require('./fixtures/spend-golden.json');

test('G3: spend matches the original engine on both hosts, including approval text and decision reasons', async () => {
  assert.ok(captured.length >= 1000);
  assert.deepEqual(inputs(), captured.map(({expected, ...input}) => input));
  await run(captured, (actual, i) => assert.deepEqual(actual, captured[i].expected, 'golden case ' + i));
});

async function edgeCase(t, policy = {}) {
  const data = fs.mkdtempSync(path.join(temporary, 'spend-edge-'));
  matrix.environment(process.env, data);
  process.env.AGENTGUARD_HOME = path.join(data, 'burn');
  process.env.AGENTGUARD_PLUGIN_POLICY = '';
  fs.mkdirSync(process.env.AGENTGUARD_HOME);
  fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, mode: 'enforce', ...policy}));
  const engine = new Engine({licenseReader: () => ({paid: true, mode: 'enforce', tier: 'team'}), stopNotifier: () => {}});
  await engine.init();
  t.after(() => engine.close());
  return {engine, meta: {gate: 'spend', host: matrix.host, toolName: 'Bash', sessionId: 'edge', toolUseId: 'case'}};
}

test('spend keeps an empty host when matching a payment pattern', async t => {
  const {engine, meta} = await edgeCase(t, {paymentPattern: '^ Bash$', maxCapability: 'data_write'});
  const {output} = await engine.spend({...meta, host: ''});
  const decision = engine.completed.get('spend:' + JSON.stringify([meta.sessionId, meta.toolUseId]));
  assert.equal(decision.actor.provider, '');
  assert.equal(decision.action, 'block');
  assert.deepEqual(decision.reasons, ['capability_tier_exceeded']);
  assert.equal(output.hookSpecificOutput.permissionDecisionReason, 'capability_tier_exceeded');
});

test('spend validates the scan before reading an unreadable Burn policy', async t => {
  const {engine, meta} = await edgeCase(t);
  const file = path.join(process.env.AGENTGUARD_HOME, 'burn-policy.json');
  fs.mkdirSync(file);
  const read = t.mock.method(fs, 'readFileSync');
  for (const [fields, message] of [
    [{burnOverride: 'invalid'}, 'burn_override_invalid'],
    [{burnOverride: 'command', builtInStop: 'invalid'}, 'built_in_stop_invalid'],
    [{burnOverride: 'file', pageGuard: {}}, 'page_guard_metadata_invalid'],
  ]) {
    await assert.rejects(engine.spend({...meta, ...fields}), {message});
    assert.equal(read.mock.calls.some(call => call.arguments[0] === file), false);
  }
  await engine.spend({...meta, burnOverride: 'command'});
  assert.ok(read.mock.calls.some(call => call.arguments[0] === file));
});
