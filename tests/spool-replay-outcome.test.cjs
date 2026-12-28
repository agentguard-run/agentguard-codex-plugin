'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {temporary} = require('./helper-test-env.cjs');
const matrix = require('./helper-host-matrix.cjs');
const {Engine} = require('../runtime/engine.cjs');
const {spoolFailure} = require('../runtime/common.cjs');
const {createReader} = require('../runtime/mcp.cjs');

async function fixture(t) {
  const data = fs.mkdtempSync(path.join(temporary, 'replay-'));
  matrix.environment(process.env, data);
  Object.assign(process.env, {AGENTGUARD_LICENSE_KEY: '', AGENTGUARD_PLUGIN_POLICY: ''});
  const policy = mode => fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify({version: 1, mode}));
  policy('enforce');
  const engine = new Engine();
  await engine.init();
  t.after(() => { if (!engine.logStore.closed) return engine.close(); });
  const {spool} = engine.loc;
  const base = {host: matrix.host, startedAt: new Date().toISOString(), gate: 'spend', toolName: 'Bash', sessionId: 'replay', actionCategories: ['network']};
  const record = row => fs.appendFileSync(spool, JSON.stringify({...base, ...row}) + '\n', {mode: 0o600});
  const decisions = () => fs.readFileSync(engine.logStore.filePath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line).decision);
  return {data, policy, engine, spool, base, record, decisions};
}

test('G5: replay keeps the recorded outcome through policy changes and isolates corrupt lines', async t => {
  const {data, policy, engine, spool, base} = await fixture(t);
  const allowed = ['deferred_fail_open'], mismatch = [...allowed, 'hook_outcome_mismatch'];
  const expected = [];
  function write(fields, reasons) {
    const row = {...base, toolUseId: 'call-' + expected.length, ...fields};
    fs.appendFileSync(spool, JSON.stringify(row) + '\n', {mode: 0o600});
    expected.push(reasons);
  }
  // Real spool writes. The first changes from shadow to enforce before replay.
  policy('shadow');
  spoolFailure({...base, toolUseId: 'call-0', guardRuleIds: ['GP001']}, 'worker_timeout');
  expected.push(allowed);
  policy('enforce');
  await engine.drainSpool();
  spoolFailure({...base, toolUseId: 'call-1', guardRuleIds: ['GP001']}, 'worker_timeout', 'guard_pack');
  expected.push(['deferred_fail_closed', 'guard_pack']);
  const row = JSON.parse(fs.readFileSync(engine.loc.outcomes, 'utf8'));
  assert.equal(row.hookOutcome, 'deny');
  assert.equal(row.hookReason, 'guard_pack');
  assert.equal(fs.statSync(engine.loc.outcomes).mode & 0o777, 0o600);
  const pending = new (require('../runtime/health.cjs').HealthTracker)({data}).recordPending();
  assert.equal(pending.lastHour.total, 1);
  assert.equal(pending.lastHour.failOpenCount, 0);
  await engine.drainSpool();
  const fixed = [
    ['guard_pack', {guardRuleIds: ['GP003']}],
    ['burn_override:command', {burnOverride: 'command'}],
    ['burn_override:file', {burnOverride: 'file'}],
    ['built_in:plugin_state', {builtInStop: 'plugin_state'}],
    ['built_in:policy_cli', {builtInStop: 'policy_cli'}],
    ['command_rule:review', {commandRuleIds: [null, 'review']}],
    ['approval_unchecked:review', {commandRuleIds: ['review']}],
    ['approval_unchecked:GP020', {guardRuleIds: ['GP020']}],
    ['tool_not_allowlisted', {}], ['tool_denied', {}], ['ethical_wall', {}], ['capability_tier_exceeded', {}],
  ];
  let seed = 0x071805;
  const next = n => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) >>> 8) % n;
  const invalid = [
    {hookReason: 'guard_pack', guardRuleIds: []},
    {hookReason: 'burn_override:file', burnOverride: 'command'},
    {hookReason: 'built_in:plugin_state', builtInStop: 'policy_cli'},
    {hookReason: 'command_rule:other', commandRuleIds: ['review']},
    {hookReason: 'approval_unchecked:other', commandRuleIds: ['review']},
    {hookReason: 'approval_unchecked:GP020', guardRuleIds: ['GP001']},
    {hookReason: 'command_rule:' + 'x'.repeat(129)},
    {hookReason: 'approval_unchecked:bad id'}, {hookReason: 'cap:per_session'},
    {hookReason: ['tool_denied']}, {hookOutcome: 'block'}, {hookOutcome: false},
    {hookReason: 'tool_denied', gate: 'burn'}, {hookReason: 'ethical_wall', gate: 'receipt'},
    {hookReason: 'tool_denied', hookOutcome: 'allow'}, {},
  ];
  fs.appendFileSync(spool, 'bad'.repeat(30000) + '\n');
  for (let i = 0; i < 1200; i++) {
    if (i === 600) fs.appendFileSync(spool, '{truncated\nnull\n');
    const [reason, evidence] = fixed[next(fixed.length)];
    const extra = {sessionId: 's' + next(300)};
    const kind = next(3);
    if (kind === 0) write({...extra, ...evidence, hookOutcome: 'deny', hookReason: reason}, ['deferred_fail_closed', reason]);
    if (kind === 1) write({...extra, ...evidence, hookOutcome: 'allow'}, allowed);
    if (kind === 2) write({...extra, hookOutcome: 'deny', ...invalid[next(invalid.length)]}, mismatch);
  }
  for (const [reason, fields] of fixed) write({...fields, hookOutcome: 'deny', hookReason: reason}, ['deferred_fail_closed', reason]);
  for (const fields of invalid) write({hookOutcome: 'deny', ...fields}, mismatch);
  write({guardRuleIds: ['GP001']}, ['deferred_fail_open', /^AgentGuard STOP GP001/]);
  write({}, allowed);
  policy('shadow');
  await engine.drainSpool();
  await engine.flush();
  const entries = fs.readFileSync(engine.logStore.filePath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(entries.length, expected.length);
  for (const [i, {decision}] of entries.entries()) {
    const reasons = expected[i], block = reasons[0] === 'deferred_fail_closed' || reasons[1] instanceof RegExp;
    assert.equal(decision.plugin.toolUseId, 'call-' + i);
    assert.equal(decision.action, block ? 'block' : 'allow', 'case ' + i);
    assert.equal(decision.plugin.event, block ? 'fail_closed' : 'fail_open');
    assert.equal(decision.plugin.reasonCode, reasons[0]);
    if (reasons[1] instanceof RegExp) assert.match(decision.reasons[1], reasons[1]);
    else assert.deepEqual(decision.reasons, reasons);
    for (const key of ['hookOutcome', 'hookReason', 'actionCategories']) assert.equal(Object.hasOwn(decision.plugin, key), false);
  }
  assert.equal(fs.existsSync(spool + '.recovering'), false);
  const rejected = spool + '.rejected';
  assert.ok(fs.statSync(rejected).size <= 65536);
  assert.equal(fs.statSync(rejected).mode & 0o777, 0o600);
  assert.match(fs.readFileSync(rejected, 'utf8'), /\{truncated\nnull\n$/);
  assert.equal((await createReader({dataDir: data}).call('verify_chain')).ok, true);
});

test('a row that throws is set aside and the rest of this batch and the next are recorded', async t => {
  const {engine, spool, record, decisions} = await fixture(t);
  const basic = engine.basic, append = engine.append;
  t.mock.method(engine, 'basic', function (meta, ...args) {
    if (meta.toolUseId === 'bad-basic' || meta.toolUseId === 'bad-legacy') throw new Error('bad row');
    return basic.call(this, meta, ...args);
  });
  t.mock.method(engine, 'append', async function (decision) {
    if (decision.plugin.toolUseId === 'bad-append') throw new Error('append failed');
    return append.call(this, decision);
  });
  for (const toolUseId of ['first', 'bad-basic', 'second', 'bad-append']) record({toolUseId, hookOutcome: 'allow'});
  record({toolUseId: 'bad-legacy'});
  record({toolUseId: 'last', hookOutcome: 'allow'});
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => row.plugin.toolUseId), ['first', 'second', 'last']);
  const rejected = fs.readFileSync(spool + '.rejected', 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rejected.map(row => row.toolUseId), ['bad-basic', 'bad-append', 'bad-legacy']);
  assert.equal(fs.existsSync(spool + '.recovering'), false);
  record({toolUseId: 'next', hookOutcome: 'allow'});
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => row.plugin.toolUseId), ['first', 'second', 'last', 'next']);
  assert.equal(fs.existsSync(spool + '.recovering'), false);
});

test('a row that names no call is set aside and the ledger opens again', async t => {
  const {engine, spool, record, decisions} = await fixture(t);
  record({toolUseId: 'good', hookOutcome: 'allow'});
  for (const field of ['sessionId', 'toolUseId', 'toolName', 'gate']) for (const hookOutcome of ['allow', 'deny', undefined]) {
    record({toolUseId: 'unnamed', hookOutcome, hookReason: hookOutcome === 'deny' ? 'tool_denied' : undefined, [field]: undefined});
  }
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => row.plugin.toolUseId), ['good']);
  assert.equal(fs.readFileSync(spool + '.rejected', 'utf8').trim().split('\n').length, 12);
  await engine.close();
  const again = new Engine();
  await again.init();
  await again.close();
});

test('a signed row with a missing value still verifies at the next start', async t => {
  const {engine, decisions} = await fixture(t);
  await engine.append(engine.basic({host: matrix.host, gate: 'spend', sessionId: undefined, toolUseId: 'x', toolName: undefined}, 'allow', 'test'));
  assert.equal(decisions().length, 1);
  await engine.close();
  const again = new Engine();
  await again.init();
  await again.close();
});

test('a page rule set to stop is recorded as the refusal it was, and each row keeps the mode of its hook', async t => {
  const {engine, record, decisions, policy} = await fixture(t);
  record({toolUseId: 'page', guardRuleIds: ['GP020'], hookOutcome: 'deny', hookReason: 'guard_pack', hookMode: 'enforce', hookRules: {GP020: 'stop'}});
  record({toolUseId: 'watched', guardRuleIds: ['GP001'], hookOutcome: 'allow', hookMode: 'shadow'});
  record({toolUseId: 'refused', guardRuleIds: ['GP001'], hookOutcome: 'deny', hookReason: 'guard_pack', hookMode: 'enforce'});
  record({toolUseId: 'unsaid', gate: 'receipt', hookOutcome: 'allow'});
  // Refused for its name, with a history rule the hook could only warn about.
  record({toolUseId: 'softened', guardRuleIds: ['GP004'], guardScanReason: 'guard_branch_unknown', hookOutcome: 'deny', hookReason: 'tool_denied', hookMode: 'enforce', hookRules: {GP004: 'warn'}});
  policy('shadow');
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => [row.plugin.toolUseId, row.action, row.enforcementMode]),
    [['page', 'block', 'enforce'], ['watched', 'allow', 'shadow'], ['refused', 'block', 'enforce'], ['unsaid', 'allow', 'shadow'], ['softened', 'block', 'enforce']]);
  assert.deepEqual(decisions()[0].plugin.guardPack, [{id: 'GP020', action: 'stop'}]);
  assert.deepEqual(decisions()[4].plugin.guardPack, [{id: 'GP004', action: 'warn'}]);
  assert.match(decisions()[1].plugin.guardPackMessage, /^AgentGuard WARN GP001/);
  assert.match(decisions()[2].plugin.guardPackMessage, /^AgentGuard STOP GP001/);
  assert.ok(decisions().every(row => !Object.hasOwn(row.plugin, 'hookMode') && !Object.hasOwn(row.plugin, 'hookRules')));
});

test('a question the hook put to the person is recorded as asked, and a held or refused marked call as refused', async t => {
  const {engine, record, decisions} = await fixture(t);
  record({toolUseId: 'asked', hookOutcome: 'ask', hookReason: 'approval_asked:untrusted_origin', hookMode: 'enforce'});
  record({toolUseId: 'held', hookOutcome: 'deny', hookReason: 'approval_unchecked:untrusted_origin', hookMode: 'enforce'});
  record({toolUseId: 'blocked', hookOutcome: 'deny', hookReason: 'untrusted_origin', hookMode: 'enforce'});
  record({toolUseId: 'odd', hookOutcome: 'ask', hookReason: 'anything', hookMode: 'enforce'});
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => [row.plugin.toolUseId, row.action, row.plugin.event, row.reasons]), [
    ['asked', 'allow', 'decision', ['deferred_ask', 'approval_asked:untrusted_origin']],
    ['held', 'block', 'fail_closed', ['deferred_fail_closed', 'approval_unchecked:untrusted_origin']],
    ['blocked', 'block', 'fail_closed', ['deferred_fail_closed', 'untrusted_origin']],
    ['odd', 'allow', 'fail_open', ['deferred_fail_open', 'hook_outcome_mismatch']]]);
  assert.deepEqual(decisions().map(row => row.plugin.approvalRuleId), ['untrusted_origin', undefined, undefined, undefined]);
  // Asked about the same call again, the worker asks again: a question is never replayed as a yes.
  if (matrix.host === 'claude-code') {
    const meta = {host: matrix.host, gate: 'spend', toolName: 'Bash', sessionId: 'replay', toolUseId: 'asked'};
    assert.equal(matrix.permission((await engine.handle({meta})).output), 'ask');
  }
});

test('a yes to the question the hook asked counts as approved and clears the mark, as with the worker', async t => {
  const {engine, spool, base, data, decisions} = await fixture(t), origin = require('../runtime/untrusted-origin.cjs');
  origin.writeState(data, base.sessionId, {tainted: true, since: new Date().toISOString(), originTool: 'Read', delegationEntryHash: null});
  spoolFailure({...base, toolUseId: 'asked'}, 'worker_timeout', undefined, {hookMode: 'enforce', hookCategories: ['network'], asked: 'approval_asked:untrusted_origin'});
  const pending = new (require('../runtime/health.cjs').HealthTracker)({data}).recordPending();
  assert.equal(pending.lastHour.failOpenCount, 0, 'a question to the person is not a call let through');
  await engine.handle({meta: {...base, gate: 'receipt', toolUseId: 'asked', success: true, outputBytes: 1, requestId: 'r'}});
  const asked = decisions().find(row => row.plugin.toolUseId === 'asked' && row.plugin.gate === 'spend');
  assert.deepEqual([asked.plugin.origin, asked.plugin.originCategories], [origin.ORIGIN, ['network']]);
  assert.equal(decisions().find(row => row.plugin.event === 'outcome').plugin.approved_by, 'owner');
  assert.equal(origin.readState(data, base.sessionId).tainted, false);
  assert.equal(fs.existsSync(spool), false);
});

test('a hook leaves its answer where only a worker that knows it will read it', async t => {
  const {engine, spool, base, decisions} = await fixture(t);
  spoolFailure({...base, toolUseId: 'listed'}, 'worker_timeout', 'tool_denied', {hookMode: 'enforce'});
  spoolFailure({...base, toolUseId: 'warned', guardRuleIds: ['GP001']}, 'worker_timeout', undefined, {hookMode: 'shadow', hookRules: {GP001: 'warn'}});
  assert.equal(fs.existsSync(spool), false, 'an older worker reads this file and would record both the wrong way round');
  // A plain allow is read the same way by every worker, and an older one needs it before the call's receipt.
  spoolFailure({...base, toolUseId: 'plain'}, 'worker_timeout', undefined, {hookMode: 'enforce'});
  assert.equal(JSON.parse(fs.readFileSync(spool, 'utf8')).toolUseId, 'plain');
  assert.equal(fs.statSync(engine.loc.outcomes).mode & 0o077, 0);
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => [row.plugin.toolUseId, row.action]), [['plain', 'allow'], ['listed', 'block'], ['warned', 'allow']]);
  assert.equal(fs.existsSync(engine.loc.outcomes), false);
  // What a 0.7.18 worker does not know waits where that worker never looks.
  for (const [reason, asked] of [['untrusted_origin'], ['approval_unchecked:untrusted_origin'], ['spend_or_capability_policy_blocked'], [undefined, 'approval_asked:network']]) {
    spoolFailure({...base, toolUseId: 'newer'}, 'worker_timeout', reason, {hookMode: 'enforce', asked});
    assert.equal(fs.existsSync(spool) || fs.existsSync(engine.loc.outcomes), false, reason ?? asked);
    assert.equal(fs.statSync(engine.loc.answers).mode & 0o077, 0);
    fs.unlinkSync(engine.loc.answers);
  }
  const {scanCommands} = require('../runtime/command-policy.cjs');
  for (const name of ['fail-open-pending.ndjson', 'hook-outcomes-pending.ndjson', 'hook-answers-pending.ndjson']) {
    for (const file_path of [name, path.join(engine.loc.data, name)]) {
      assert.equal(scanCommands({version: 1}, 'Write', {file_path, content: ''}, {cwd: engine.loc.data}).builtInStop, 'plugin_state', file_path);
    }
  }
});

test('a ledger that cannot be written keeps every row for the next drain, once each', async t => {
  const {engine, spool, record, decisions} = await fixture(t);
  const write = engine.logStore.append;
  let writes = 0;
  const failing = t.mock.method(engine.logStore, 'append', async function (entry) {
    if (++writes === 3) throw Object.assign(new Error('no space left'), {code: 'ENOSPC', syscall: 'write'});
    return write.call(this, entry);
  });
  // One row from a hook before 0.7.18 among them: it takes the older path to the same ledger.
  for (const toolUseId of ['one', 'two', 'three', 'four']) record({toolUseId, hookOutcome: 'allow'});
  record({toolUseId: 'older'});
  await assert.rejects(engine.drainSpool(), {code: 'ENOSPC'});
  assert.deepEqual(decisions().map(row => row.plugin.toolUseId), ['one', 'two']);
  assert.equal(fs.existsSync(spool + '.recovering'), true, 'the batch waits');
  assert.equal(fs.existsSync(spool + '.rejected'), false, 'no good row is set aside');
  failing.mock.restore();
  record({toolUseId: 'later', hookOutcome: 'allow'});
  await engine.drainSpool();
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => row.plugin.toolUseId), ['one', 'two', 'three', 'four', 'older', 'later']);
  assert.equal(fs.existsSync(spool + '.recovering'), false);
  assert.equal(fs.existsSync(spool + '.rejected'), false);
});

test('a recorded refusal needs valid call identifiers, a spend tool and a rule that can stop', async t => {
  const {engine, spool, record, decisions} = await fixture(t);
  // A row that names no call is set aside. A named call whose refusal has nothing behind it is recorded as an allow.
  const unnamed = [{sessionId: undefined}, {sessionId: ''}, {sessionId: 'bad id'}, {toolUseId: undefined}, {toolUseId: ''}, {toolUseId: 'a'.repeat(257)}, {toolName: undefined}];
  for (const fields of unnamed) record({toolUseId: 'unnamed', hookOutcome: 'deny', hookReason: 'guard_pack', guardRuleIds: ['GP001'], ...fields});
  const invalid = [{toolName: matrix.spawnTool}, {guardRuleIds: []}, {gate: 'burn'}, {gate: 'receipt'}];
  for (const [i, fields] of invalid.entries()) {
    record({toolUseId: 'invalid-' + i, hookOutcome: 'deny', hookReason: 'guard_pack', guardRuleIds: ['GP001'], ...fields});
  }
  await engine.drainSpool();
  assert.equal(fs.readFileSync(spool + '.rejected', 'utf8').trim().split('\n').length, unnamed.length);
  const rows = decisions();
  assert.equal(rows.length, invalid.length);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.action, 'allow', 'invalid refusal ' + i);
    assert.deepEqual(row.reasons, ['deferred_fail_open', 'hook_outcome_mismatch']);
  }
});

test('replay lists default Guard Pack matches without changing the recorded outcome', async t => {
  const {engine, record, decisions} = await fixture(t);
  const guardRuleIds = ['GP020', 'GP001'];
  record({toolUseId: 'allowed', hookOutcome: 'allow', guardRuleIds});
  record({toolUseId: 'refused', hookOutcome: 'deny', hookReason: 'guard_pack', guardRuleIds});
  await engine.drainSpool();
  const rows = decisions();
  assert.deepEqual(rows.map(row => row.action), ['allow', 'block']);
  for (const [i, {plugin}] of rows.entries()) {
    assert.equal(plugin.guardPack[0].id, 'GP020');
    assert.deepEqual(plugin.guardPack[1], {id: 'GP001', action: i ? 'stop' : 'warn'});
    assert.match(plugin.guardPackMessage, i ? /^AgentGuard STOP GP001: A downloaded response/ : /^AgentGuard WARN GP001: A downloaded response/);
  }
});

test('a recovered allow preserves the worker decision and pending state even after restart', async t => {
  const {engine, base, record, decisions} = await fixture(t);
  const expected = [];
  for (const [toolUseId, fields] of [['blocked', {guardRuleIds: ['GP001']}], ['pending', {}], ['legacy', {}]]) {
    const meta = {host: matrix.host, gate: 'spend', toolName: 'Bash', sessionId: base.sessionId, toolUseId, ...fields};
    await engine.spend(meta);
    const call = JSON.stringify([meta.sessionId, toolUseId]), key = 'spend:' + call;
    const completed = engine.completed.get(key), pending = engine.pending.get(call);
    assert.equal(completed.action, toolUseId === 'blocked' ? 'block' : 'allow');
    assert.equal(pending, toolUseId === 'blocked' ? undefined : completed);
    expected.push({call, key, completed, pending});
    record(toolUseId === 'legacy' ? {toolUseId} : {toolUseId, hookOutcome: 'allow'});
  }
  await engine.drainSpool();
  assert.deepEqual(decisions().map(row => row.plugin.event), ['decision', 'decision', 'decision', 'fail_open', 'fail_open', 'fail_open']);
  for (const {call, key, completed, pending} of expected) {
    assert.equal(engine.completed.get(key), completed);
    assert.equal(engine.pending.get(call), pending);
  }
  await engine.close();
  const restarted = new Engine();
  await restarted.init();
  t.after(() => restarted.close());
  for (const {call, key, completed, pending} of expected) {
    assert.equal(restarted.completed.get(key).decisionId, completed.decisionId);
    assert.equal(restarted.pending.get(call)?.decisionId, pending?.decisionId);
  }
});

test('a failed write to the rejected file keeps its earlier content', async t => {
  const {engine, spool, data} = await fixture(t);
  const rejected = spool + '.rejected';
  fs.writeFileSync(rejected, 'earlier\n', {mode: 0o600});
  fs.writeFileSync(spool, 'broken\n', {mode: 0o600});
  const write = fs.writeFileSync;
  const failure = t.mock.method(fs, 'writeFileSync', (file, bytes, options) => {
    write(file, bytes.subarray(0, 2), options);
    throw new Error('disk full');
  }, {times: 1});
  await engine.drainSpool();
  assert.equal(failure.mock.callCount(), 1);
  assert.equal(fs.readFileSync(rejected, 'utf8'), 'earlier\n');
  assert.equal(fs.readdirSync(data).some(name => name.startsWith(path.basename(rejected) + '.')), false);
  assert.equal(fs.existsSync(spool + '.recovering'), false);
});

test('rejected lines replace an exposed file, a foreign file or a link with a private file', async t => {
  const {engine, spool} = await fixture(t);
  const rejected = spool + '.rejected', target = spool + '.target';
  fs.writeFileSync(target, 'untouched\n', {mode: 0o600});
  for (const kind of ['exposed', 'foreign', 'link']) {
    if (kind === 'link') fs.symlinkSync(target, rejected);
    else fs.writeFileSync(rejected, 'do not copy\n', {mode: 0o600});
    if (kind === 'exposed') fs.chmodSync(rejected, 0o644);
    const uid = process.getuid();
    const owner = kind === 'foreign' ? t.mock.method(process, 'getuid', () => uid + 1) : null;
    fs.writeFileSync(spool, kind + '\n', {mode: 0o600});
    await engine.drainSpool();
    owner?.mock.restore();
    const stat = fs.lstatSync(rejected);
    assert.ok(stat.isFile());
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(stat.uid, uid);
    assert.equal(fs.readFileSync(rejected, 'utf8'), kind + '\n');
    assert.equal(fs.readFileSync(target, 'utf8'), 'untouched\n');
    fs.unlinkSync(rejected);
  }
});

test('a directory at the rejected path is preserved beside the new private file', async t => {
  const {engine, data, spool} = await fixture(t);
  const rejected = spool + '.rejected';
  fs.mkdirSync(rejected);
  fs.writeFileSync(path.join(rejected, 'earlier'), 'untouched');
  fs.writeFileSync(spool, 'broken\n', {mode: 0o600});
  await engine.drainSpool();
  assert.ok(fs.lstatSync(rejected).isFile());
  assert.equal(fs.statSync(rejected).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(rejected, 'utf8'), 'broken\n');
  const saved = fs.readdirSync(data).filter(name => name.startsWith(path.basename(rejected) + '.saved-'));
  assert.equal(saved.length, 1);
  assert.equal(fs.readFileSync(path.join(data, saved[0], 'earlier'), 'utf8'), 'untouched');
});
