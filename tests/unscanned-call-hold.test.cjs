'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {hash} = require('node:crypto');
const {execFileSync, spawnSync} = require('./helper-test-env.cjs');
const {fixture, root, subject, nested, plain, rows, single, matrix} = require('./helper-unscanned-call.cjs');
const print = (t, label, result) => t.diagnostic(label + ' ' + result.stdout.trimEnd());

test('nested input is held by an answering worker and signed under the original call', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce'});
  const engine = await f.respond();
  const result = await f.runProcess('spend', nested());
  print(t, 'nested enforce answering', result);
  assert.match(single(result, true), /nested too deeply to check\. Send the call in a simpler form\.$/);
  assert.equal(result.stderr, '');
  assert.equal(f.requests.length, 1);
  const entries = rows(engine.logStore.filePath);
  assert.equal(entries.length, 1);
  const [{decision}] = entries;
  assert.equal(decision.action, 'block');
  assert.equal(decision.plugin.event, 'fail_closed');
  assert.equal(decision.plugin.reasonCode, 'unscanned_call:depth');
  assert.equal(decision.plugin.sessionId, 'nested-session');
  assert.equal(decision.plugin.toolUseId, 'nested-call');
  assert.equal(decision.plugin.toolName, 'Read');
  assert.equal(decision.plugin.inputDigest, undefined);
  assert.doesNotMatch(JSON.stringify(entries), /private-fixture-text/);
  assert.equal((await f.runtime('dependencies').loadDependency('@agentguard-run/spend').verifyChain(entries, engine.publicKey)).ok, true);
  assert.equal(engine.completed.size, 0);
  single(await f.runProcess('spend', plain('Read', 'nested-call')), false);
});

test('nested input is held and queued when a ready worker stays silent', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce', hookBudgetMs: 251});
  f.ready();
  const result = await f.runProcess('spend', nested());
  print(t, 'nested enforce silent', result);
  assert.match(single(result, true), /nested too deeply/);
  const [row, extra] = rows(f.loc.limits);
  assert.equal(extra, undefined);
  assert.equal(row.format, 2);
  assert.equal(row.hookOutcome, 'deny');
  assert.equal(row.hookReason, 'unscanned_call:depth');
  assert.equal(row.sessionId, 'nested-session');
  assert.equal(row.toolUseId, 'nested-call');
  assert.deepEqual(fs.readdirSync(f.loc.ipc).sort(), ['worker.lock', 'worker.ready']);
});

test('only usage holds an unreadable launch and Burn counts no launch', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce'});
  const engine = await f.respond();
  const input = nested(matrix.spawnTool);
  single(await f.runProcess('burn', input), true);
  single(await f.runProcess('spend', input), false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].meta.gate, 'burn');
  assert.equal(engine.gateway, undefined);
  for (const file of ['receipts.ndjson', 'decisions.ndjson', 'burn-policy.json']) assert.equal(fs.existsSync(path.join(f.home, file)), false, file);
  assert.equal(rows(engine.logStore.filePath).length, 1);
});

for (const worker of ['answering', 'silent']) {
  test(`an unreadable launch leaves Burn reservations, receipts and the override intact, ${worker}`, async t => {
    const f = fixture(t);
    const burn = f.runtime('dependencies').loadDependency('@agentguard-run/burn');
    f.policy({mode: 'enforce'});
    if (worker === 'answering') await f.respond();
    else f.ready();
    const sessionId = 'nested-session';
    single(await f.run('burn', plain(matrix.spawnTool)), false);
    const store = new burn.ReservationStore(f.home);
    assert.equal(store.reserve({sessionId, toolUseId: 'already-reserved', observedSpawns: 0, ceiling: 10}).allowed, true);
    const override = {at: Date.now(), once: true, reason: 'Fixture owner override'};
    burn.writeOverride(f.home, override);
    const burnFileDigest = name => hash('sha256', fs.readFileSync(path.join(f.home, name)));
    const snapshot = () => ({
      pending: store.pendingFor(sessionId),
      spawns: new burn.Gateway(f.home).peek(sessionId)?.state.spawnCount,
      reservations: burnFileDigest('reservations.json'),
      receipts: burnFileDigest('receipts.ndjson'),
      override: fs.existsSync(path.join(f.home, 'override.json')) ? burnFileDigest('override.json') : null,
    });
    const before = snapshot();
    assert.ok(before.pending > 0);
    assert.ok(rows(path.join(f.home, 'receipts.ndjson')).length > 0);
    assert.deepEqual(burn.readOverride(f.home), override);
    assert.match(single(await f.runProcess('burn', nested(matrix.spawnTool), subject, worker === 'silent' ? 30 : 5000), true), /nested too deeply/);
    assert.deepEqual(snapshot(), before, 'early launch hold changed Burn state');
    t.diagnostic(`pending ${before.pending}, receipts ${rows(path.join(f.home, 'receipts.ndjson')).length}, one-use override retained`);
  });
}

test('a damaged key holds the call and the printed owner command repairs it', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce'});
  await f.respond();
  const keyFile = path.join(f.data, 'digest-key.hex');
  fs.writeFileSync(keyFile, 'invalid test key\n');
  const input = plain();
  const result = await f.runProcess('spend', input);
  print(t, 'damaged digest key', result);
  const text = single(result, true);
  assert.match(text, /^AgentGuard held this call because digest-key\.hex is damaged\./);
  const command = text.match(/ Run (.+ repair-digest-key) in your own terminal\.$/)?.[1];
  assert.ok(command, text);
  assert.ok(command.includes(path.join(subject, 'runtime', 'policy-cli.cjs')));
  assert.equal(execFileSync('/bin/sh', ['-c', command], {cwd: root, encoding: 'utf8'}).trim(), 'AgentGuard repaired digest-key.hex.');
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  assert.equal(execFileSync('/bin/sh', ['-c', command], {cwd: root, encoding: 'utf8'}).trim(), 'AgentGuard checked digest-key.hex. It is valid.');
  single(await f.runProcess('spend', input), false);
});

const keyMessages = {
  damaged: 'AgentGuard held this call because digest-key.hex is damaged.',
  read: 'AgentGuard held this call because it could not read digest-key.hex.',
  create: 'AgentGuard held this call because it could not create digest-key.hex.',
  directory: 'AgentGuard held this call because digest-key.hex is a directory.',
};

function printedRepair(f, reason, fault) {
  const lead = keyMessages[fault] + (fault === 'create'
    ? ' Once the AgentGuard data folder is writable and has free space, run '
    : ' Run ');
  assert.ok(reason.startsWith(lead), reason);
  assert.ok(reason.endsWith(' repair-digest-key in your own terminal.'), reason);
  const command = reason.slice(lead.length, -' in your own terminal.'.length);
  assert.ok(command.includes(path.join(subject, 'runtime', 'policy-cli.cjs')), command);
  // The command must target the right data folder in a fresh terminal.
  return () => spawnSync('/bin/sh', ['-c', command], {cwd: f.data, encoding: 'utf8', env: {HOME: process.env.HOME, PATH: process.env.PATH}});
}

test('each damaged key entry can be repaired using the printed command', async t => {
  const validKey = () => require('node:crypto').randomBytes(32).toString('hex') + '\n';
  const cases = {
    'empty file': key => fs.writeFileSync(key, ''),
    'uppercase hex': key => fs.writeFileSync(key, validKey().toUpperCase()),
    'oversize file': key => fs.writeFileSync(key, 'a'.repeat(200)),
    'symlink to a valid key': key => {
      const other = key + '.other';
      fs.writeFileSync(other, validKey());
      fs.symlinkSync(other, key);
    },
    'dangling symlink': key => fs.symlinkSync(key + '.missing', key),
    FIFO: key => execFileSync('mkfifo', [key]),
    directory: key => {
      fs.mkdirSync(key);
      fs.writeFileSync(path.join(key, 'keep.txt'), 'keep this file\n');
    },
  };
  for (const [name, damage] of Object.entries(cases)) {
    await t.test(name, async inner => {
      const f = fixture(inner, subject, "it's data-");
      f.policy({mode: 'enforce'});
      const key = path.join(f.data, 'digest-key.hex');
      damage(key);
      const engine = await f.respond();
      const reason = single(await f.runProcess('spend', plain()), true);
      const repair = printedRepair(f, reason, name === 'directory' ? 'directory' : 'damaged');
      if (name === 'directory') inner.diagnostic(reason);
      const repaired = repair();
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.equal(repaired.stdout, 'AgentGuard repaired digest-key.hex.\n');
      assert.equal(fs.lstatSync(key).isFile(), true);
      assert.equal(fs.statSync(key).mode & 0o777, 0o600);
      if (name === 'directory') {
        const [saved, ...others] = fs.readdirSync(f.data).filter(entry => entry.startsWith('digest-key.hex.damaged-'));
        assert.ok(saved);
        assert.deepEqual(others, []);
        assert.equal(fs.readFileSync(path.join(f.data, saved, 'keep.txt'), 'utf8'), 'keep this file\n');
      }
      assert.equal(rows(engine.logStore.filePath)[0].decision.plugin.reasonCode, 'unscanned_call:digest_key');
      single(await f.runProcess('spend', plain()), false);
    });
  }
});

test('read and create errors name the failed operation and print the repair step', async t => {
  const fileFaults = [['read', ['EACCES', 'EPERM', 'EROFS', 'ENOSPC']], ['create', ['EACCES', 'EPERM', 'EROFS', 'ENOSPC']], ['directory', ['EISDIR']]];
  for (const [fault, codes] of fileFaults) {
    for (const code of codes) {
      await t.test(`${fault} ${code}`, async inner => {
        const f = fixture(inner, subject, "it's data-");
        f.policy({mode: 'enforce'});
        const key = path.join(f.data, 'digest-key.hex');
        if (fault === 'read') fs.writeFileSync(key, require('node:crypto').randomBytes(32).toString('hex'), {mode: 0o600});
        if (fault === 'directory') fs.mkdirSync(key);
        // Exercise the hook's actual file boundary without relying on uid or a full disk.
        const open = fs.openSync;
        const error = inner.mock.method(fs, 'openSync', (file, ...args) => {
          if (fault !== 'create' ? file === key : typeof file === 'string' && file.startsWith(key + '.') && file.endsWith('.tmp')) {
            throw Object.assign(new Error('synthetic key file error'), {code});
          }
          return open(file, ...args);
        });
        const held = await f.run('spend', plain());
        error.mock.restore();
        const reason = single(held, true);
        const repair = printedRepair(f, reason, fault);
        if (code === 'EACCES' || code === 'ENOSPC') inner.diagnostic(reason);
        assert.equal(rows(f.loc.limits)[0].reasonCode, 'unscanned_call:digest_key');
        // Leave the unreadable entry repairable after the injected error is cleared.
        if (fault === 'read') fs.chmodSync(key, 0);
        const result = repair();
        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /^AgentGuard (?:repaired digest-key\.hex\.|checked digest-key\.hex\. It is valid\.)\n$/);
        if (fault === 'read') fs.chmodSync(key, 0o600);
        await f.respond();
        single(await f.runProcess('spend', plain()), false);
      });
    }
  }
});

test('repair reports a plain error while the scratch data folder is read-only', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce'});
  const {run} = f.runtime('policy-cli');
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (typeof file === 'string' && file.startsWith(path.join(f.data, 'digest-key.hex.')) && file.endsWith('.tmp')) {
      throw Object.assign(new Error('synthetic read-only filesystem'), {code: 'EROFS'});
    }
    return open(file, ...args);
  });
  await assert.rejects(() => run(['repair-digest-key'], {data: f.data}), {
    message: 'AgentGuard could not repair digest-key.hex. Check that its data folder is writable and has free space.',
  });
});

test('real key and data folder permissions produce the printed repair steps', {skip: process.getuid?.() === 0 && 'root bypasses scratch mode bits'}, async t => {
  for (const fault of ['read', 'create']) {
    await t.test(fault, async inner => {
      const f = fixture(inner);
      f.policy({mode: 'enforce'});
      f.ready('0.7.21');
      const key = path.join(f.data, 'digest-key.hex');
      if (fault === 'read') {
        fs.writeFileSync(key, require('node:crypto').randomBytes(32).toString('hex'), {mode: 0o600});
        fs.chmodSync(key, 0);
      } else fs.chmodSync(f.data, 0o500);
      let repair;
      try {
        const reason = single(await f.runProcess('spend', plain()), true);
        repair = printedRepair(f, reason, fault);
        if (fault === 'create') {
          const blocked = repair();
          assert.equal(blocked.status, 1);
          assert.equal(blocked.stderr, 'AgentGuard could not repair digest-key.hex. Check that its data folder is writable and has free space.\n');
        }
      } finally {
        if (fault === 'create') fs.chmodSync(f.data, 0o700);
      }
      const repaired = repair();
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.equal(repaired.stdout, 'AgentGuard repaired digest-key.hex.\n');
      await f.respond();
      single(await f.runProcess('spend', plain()), false);
    });
  }
});

test('a non-file internal error asks the person to contact support', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce'});
  const engine = await f.respond();
  t.mock.method(f.runtime('launch-policy'), 'lineage', () => { throw new Error('private-fixture-text'); });
  const reason = single(await f.run('spend', plain()), true);
  assert.equal(reason, 'AgentGuard held this call because of an internal error. Contact AgentGuard support at https://agentguard.run/help.');
  t.diagnostic(reason);
  assert.equal(rows(engine.logStore.filePath)[0].decision.plugin.reasonCode, 'unscanned_call:internal');
});

test('only a plain object can be a readable call envelope', async t => {
  const f = fixture(t);
  f.ready();
  for (const mode of ['enforce', 'shadow']) {
    f.policy({mode, hookBudgetMs: 251});
    for (const input of ['null', 'true', '123', '"text"', '[]', `[${plain()}]`]) {
      const reason = single(await f.run('spend', input), mode === 'enforce');
      if (mode === 'enforce') assert.equal(reason, 'AgentGuard held this call because its input could not be read. Send the call in a simpler form.');
    }
  }
});

test('the worker leaves unknown or misrouted unscanned messages to the hook', async t => {
  const f = fixture(t);
  f.policy({mode: 'enforce'});
  const engine = await f.respond();
  const common = f.runtime('common');
  for (const [gate, tool, unscanned] of [
    ...['unscanned_call:stdin', '', true, false, null, undefined].map(reason => ['spend', 'Read', reason]),
    ['spend', matrix.spawnTool, 'unscanned_call:depth'],
    ['burn', 'Read', 'unscanned_call:depth'],
    ['receipt', 'Read', 'unscanned_call:depth'],
  ]) {
    const meta = common.envelopeMetadata(JSON.parse(plain(tool)), gate);
    assert.deepEqual(await engine.handle({meta, unscanned}), {transportError: 'worker_timeout'}, `${gate}/${tool}: ${unscanned}`);
  }
  assert.deepEqual(rows(engine.logStore.filePath), []);
  assert.equal(engine.completed.size, 0);
  assert.equal(engine.pending.size, 0);
});

test('digest repair fallback names both data settings and release copy gives the available remedies', t => {
  const f = fixture(t, subject, 'digest\tdata-');
  const {unscannedHold, UNSCANNED_DIGEST} = f.runtime('common');
  const {output} = unscannedHold({host: matrix.host}, UNSCANNED_DIGEST);
  const {permissionDecisionReason} = output.hookSpecificOutput;
  assert.match(permissionDecisionReason, /set PLUGIN_DATA to the session's data folder in Codex/);
  assert.match(permissionDecisionReason, /set CLAUDE_PLUGIN_DATA to that folder/);
  assert.match(permissionDecisionReason, /run node runtime\/policy-cli\.cjs repair-digest-key/);
  const readme = fs.readFileSync(path.join(subject, 'README.md'), 'utf8');
  const holds = readme.split('### Tool hook timing\n')[1].split('Limits hold too.')[0].replace(/\s+/g, ' ');
  assert.match(holds, /in enforce mode AgentGuard holds a call it cannot read\. It can also hold a shell command that is too long to check or has substitutions nested too deeply/i);
  assert.match(holds, /using a file for a long command or splitting a command with deeply nested substitutions/);
  assert.match(holds, /run the repair command it prints in your own terminal/);
  assert.doesNotMatch(holds, /The hold does not cover:|standard input|scan that hangs|\b[\d,]+ (?:characters|values|levels|bytes|KB)\b/i);
  assert.doesNotMatch(holds, /watch mode|[’]/i);
  const changelog = fs.readFileSync(path.join(subject, 'CHANGELOG.md'), 'utf8').split(/^## /m)[1];
  assert.match(changelog, /In shadow mode AgentGuard can warn about rule matches\./);
  assert.match(changelog, /the ledger records the reason when it can be written/i);
  assert.doesNotMatch(changelog.split('\n').slice(1).join('\n'), /\d|[’]|watch mode|send it|repair-digest-key/i);
});
