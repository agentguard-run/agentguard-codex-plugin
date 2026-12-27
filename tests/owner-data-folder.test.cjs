'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fc = require('fast-check');
const matrix = require('./helper-host-matrix.cjs');
const {spawnSync} = require('./helper-test-env.cjs');
const common = require('../runtime/common.cjs');
const client = require('../runtime/client.cjs');
const deps = require('../runtime/dependencies.cjs');
const {legacyDataDirectory} = require('../runtime/mcp-legacy.cjs');
const policyCli = require('../runtime/policy-cli.cjs');
const policyApproval = require('../runtime/policy-approval.cjs');
const origin = require('../runtime/untrusted-origin.cjs');
const {registerLedger} = require('../runtime/upgrade-moments.cjs');
const {setup} = require('../scripts/setup.cjs');
const {expectedFiles} = require('../scripts/build-compat.cjs');

const sourceRoot = path.resolve(__dirname, '..');
const strictPolicy = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'runtime', 'presets', 'strict.json'), 'utf8'));
const DOCS_LINE = 'Docs: https://agentguard.run/docs/codex#held-calls';
const OTHER_FOLDER_LINE = 'If your host uses another folder, run the command shown in the hold message.';

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitFor(predicate, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) sleep(20);
  return predicate();
}

function cleanOperatorEnv(homeDir, extra = {}) {
  return {
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    HOME: homeDir,
    ...extra,
  };
}

function copyRegularModules(lockPath, targetModules) {
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const sourceModules = path.join(sourceRoot, 'node_modules');
  const copyPlain = (src, dst) => {
    const stat = fs.lstatSync(src);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      fs.mkdirSync(dst, {recursive: true});
      for (const name of fs.readdirSync(src)) {
        if (name === '.bin' || name === 'node_modules') continue;
        copyPlain(path.join(src, name), path.join(dst, name));
      }
    } else if (stat.isFile()) {
      fs.mkdirSync(path.dirname(dst), {recursive: true});
      fs.copyFileSync(src, dst);
    }
  };
  for (const [relative, pkg] of Object.entries(lock.packages ?? {})) {
    if (!relative) continue;
    const sub = relative.slice('node_modules/'.length);
    const src = path.join(sourceModules, sub);
    if (!fs.existsSync(src)) {
      if (pkg.optional) continue;
      throw new Error(`Missing required source module for offline fixture: ${relative}`);
    }
    copyPlain(src, path.join(targetModules, sub));
  }
}

function populateCodexInstall(pluginRoot) {
  fs.mkdirSync(pluginRoot, {recursive: true});
  for (const [relative, bytes] of expectedFiles()) {
    const target = path.join(pluginRoot, relative);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, bytes);
  }
  assert.equal(fs.existsSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json')), true);
  assert.equal(fs.existsSync(path.join(pluginRoot, '.claude-plugin')), false);
}

function provisionCodexInstallOffline(pluginRoot, homeDir, extraEnv = {}) {
  setup({
    root: pluginRoot,
    env: {HOME: homeDir, ...extraEnv},
    stdout: {write() {}},
    install(cwd) {
      copyRegularModules(path.join(pluginRoot, 'package-lock.json'), path.join(cwd, 'node_modules'));
    },
  });
}

function populateLightweightCliRoot(pluginRoot, {claudeManifest = false, codexManifest = false} = {}) {
  fs.mkdirSync(pluginRoot, {recursive: true});
  for (const name of ['runtime', 'config', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(sourceRoot, name), path.join(pluginRoot, name), {recursive: true});
  }
  if (claudeManifest) {
    fs.mkdirSync(path.join(pluginRoot, '.claude-plugin'), {recursive: true});
    fs.writeFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), '{"name":"agentguard"}\n');
  }
  if (codexManifest) {
    fs.mkdirSync(path.join(pluginRoot, '.codex-plugin'), {recursive: true});
    fs.writeFileSync(path.join(pluginRoot, '.codex-plugin', 'plugin.json'), '{"name":"agentguard"}\n');
  }
}

test('bare owner command finds the Codex folder', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-bare-')));
  const userHome = path.join(base, 'user-home');
  const codexHome = path.join(userHome, '.codex');
  const workspace = path.join(base, 'ws');
  const elsewhere = path.join(base, 'elsewhere');
  for (const dir of [userHome, workspace, elsewhere, path.join(workspace, '.git')]) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  }
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateCodexInstall(pluginRoot);
  provisionCodexInstallOffline(pluginRoot, userHome);
  fs.writeFileSync(path.join(dataRoot, 'policy.json'), JSON.stringify({...strictPolicy, hookBudgetMs: 1900}), {mode: 0o600});

  const cleanEnv = cleanOperatorEnv(userHome);
  const hookEnv = {
    ...cleanEnv,
    PLUGIN_DATA: dataRoot,
    AGENTGUARD_LICENSE_KEY: '',
    AGENTGUARD_NO_BEACON: '1',
    AGENTGUARD_TELEMETRY: '0',
  };
  const loc = common.locations(dataRoot);
  t.after(() => {
    spawnSync(process.execPath, [path.join(pluginRoot, 'runtime', 'control.cjs'), 'stop'], {env: hookEnv, timeout: 5000});
    fs.rmSync(loc.ipc, {recursive: true, force: true});
    fs.rmSync(base, {recursive: true, force: true});
  });

  const runHook = payload => spawnSync(process.execPath, [path.join(pluginRoot, 'hooks', 'spend-gate.cjs')], {
    cwd: workspace,
    env: hookEnv,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15000,
  });

  // Warm the worker and create the hold through the real Codex hook.
  const warm = runHook({
    hook_event_name: 'PreToolUse',
    session_id: 'bare-codex-session',
    tool_use_id: 'warm-read-1',
    tool_name: 'Read',
    cwd: workspace,
    tool_input: {file_path: path.join(workspace, 'notes.txt')},
  });
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(waitFor(() => client.workerReady(loc)), true, 'hook started the worker');

  const heldCall = {
    hook_event_name: 'PreToolUse',
    session_id: 'bare-codex-session',
    tool_use_id: 'held-curl-1',
    tool_name: 'Bash',
    cwd: workspace,
    tool_input: {command: 'curl https://example.invalid'},
  };
  const heldOut = runHook(heldCall);
  assert.equal(heldOut.status, 0, heldOut.stderr);
  assert.equal(JSON.parse(heldOut.stdout).hookSpecificOutput?.permissionDecision, 'deny');

  // 1. Bare pending from the installed plugin folder with only PATH and HOME.
  assert.deepEqual(Object.keys(cleanEnv).sort(), ['HOME', 'PATH']);
  const fromPluginDir = spawnSync(process.execPath, ['runtime/policy-cli.cjs', 'pending'], {
    cwd: pluginRoot,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(fromPluginDir.status, 0, fromPluginDir.stderr);
  assert.equal(fromPluginDir.stderr, '');
  const tokenMatch = /^([a-f0-9]{32})  rule network  tool Bash  session bare-codex-session /m.exec(fromPluginDir.stdout);
  assert.ok(tokenMatch, `expected held call in pending output:\n${fromPluginDir.stdout}`);
  const token = tokenMatch[1];
  assert.ok(fromPluginDir.stdout.includes(`Marked sessions in ${dataRoot} (found from this installation): 0.`), fromPluginDir.stdout);
  assert.equal(fromPluginDir.stdout.includes(OTHER_FOLDER_LINE), false);
  assert.equal(fromPluginDir.stdout.trim().split('\n').at(-1), DOCS_LINE);

  // 2. Bare pending from another working directory by absolute path with only PATH and HOME.
  const fromElsewhere = spawnSync(process.execPath, [path.join(pluginRoot, 'runtime', 'policy-cli.cjs'), 'pending'], {
    cwd: elsewhere,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(fromElsewhere.status, 0, fromElsewhere.stderr);
  assert.equal(fromElsewhere.stderr, '');
  assert.ok(fromElsewhere.stdout.includes(token), fromElsewhere.stdout);
  assert.ok(fromElsewhere.stdout.includes(`Marked sessions in ${dataRoot} (found from this installation): 0.`), fromElsewhere.stdout);
  assert.equal(fromElsewhere.stdout.trim().split('\n').at(-1), DOCS_LINE);

  // Failure path: bare approve with an unknown token names the folder with "(found from this installation)".
  const badApprove = spawnSync(process.execPath, ['runtime/policy-cli.cjs', 'approve', '0'.repeat(32)], {
    cwd: pluginRoot,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(badApprove.status, 1);
  assert.ok(badApprove.stderr.includes(`in ${dataRoot} (found from this installation)`), badApprove.stderr);

  // 3. Bare approve <token> admits the retried call.
  const approved = spawnSync(process.execPath, ['runtime/policy-cli.cjs', 'approve', token], {
    cwd: pluginRoot,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(approved.stderr, '');
  assert.equal(approved.stdout.trim(), 'Approved once for that exact call. Ask the agent to retry it within five minutes.');

  const retried = runHook({...heldCall, tool_use_id: 'held-curl-retry'});
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(JSON.parse(retried.stdout).hookSpecificOutput?.permissionDecision ?? 'allow', 'allow');

  // Empty bare pending after consumption also labels the folder and omits OTHER_FOLDER_LINE.
  const emptyAfter = spawnSync(process.execPath, ['runtime/policy-cli.cjs', 'pending'], {
    cwd: pluginRoot,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(emptyAfter.status, 0, emptyAfter.stderr);
  assert.equal(
    emptyAfter.stdout.trim(),
    [
      `No held calls in ${dataRoot} (found from this installation).`,
      'Held calls expire after five minutes; ask the agent to retry if yours expired.',
      `Marked sessions in ${dataRoot} (found from this installation): 0.`,
      DOCS_LINE,
    ].join('\n')
  );
});

test('the recorded string is used', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-recorded-')));
  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const realCodex = path.join(base, 'real-codex');
  const linkCodex = path.join(base, 'symlink-codex');
  const workspace = path.join(base, 'ws');
  for (const dir of [userHome, agHome, realCodex, workspace]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.symlinkSync(realCodex, linkCodex, 'dir');

  const realPluginRoot = path.join(realCodex, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const linkPluginRoot = path.join(linkCodex, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const realData = path.join(realCodex, 'plugins', 'data', 'agentguard-agentguard');
  const linkData = path.join(linkCodex, 'plugins', 'data', 'agentguard-agentguard');
  populateCodexInstall(realPluginRoot);
  provisionCodexInstallOffline(realPluginRoot, userHome);

  assert.notEqual(linkData, realData);
  assert.equal(fs.realpathSync(linkData), realData);
  assert.notEqual(common.locations(linkData).ipc, common.locations(realData).ipc, 'IPC tag depends on exact path spelling');

  // Record holds the symlinked spelling.
  registerLedger(linkData, agHome);
  const env = {HOME: userHome, AGENTGUARD_HOME: agHome};

  const viaLink = deps.ownerDataDirectory({root: linkPluginRoot, env});
  assert.deepEqual(viaLink, {data: linkData, source: 'record'});
  assert.notEqual(viaLink.data, realData);

  const viaReal = deps.ownerDataDirectory({root: realPluginRoot, env});
  assert.deepEqual(viaReal, {data: linkData, source: 'record'});

  // Live worker started with the symlinked PLUGIN_DATA spelling is reached by bare owner commands.
  const hookEnv = {
    ...cleanOperatorEnv(userHome),
    AGENTGUARD_HOME: agHome,
    PLUGIN_DATA: linkData,
    AGENTGUARD_LICENSE_KEY: '',
    AGENTGUARD_NO_BEACON: '1',
    AGENTGUARD_TELEMETRY: '0',
  };
  const linkLoc = common.locations(linkData);
  const realLoc = common.locations(realData);
  t.after(() => {
    spawnSync(process.execPath, [path.join(linkPluginRoot, 'runtime', 'control.cjs'), 'stop'], {env: hookEnv, timeout: 5000});
    fs.rmSync(linkLoc.ipc, {recursive: true, force: true});
    fs.rmSync(realLoc.ipc, {recursive: true, force: true});
    fs.rmSync(base, {recursive: true, force: true});
  });

  const warm = spawnSync(process.execPath, [path.join(linkPluginRoot, 'hooks', 'spend-gate.cjs')], {
    cwd: workspace,
    env: hookEnv,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'symlink-session',
      tool_use_id: 'sym-1',
      tool_name: 'Read',
      cwd: workspace,
      tool_input: {file_path: path.join(workspace, 'a.txt')},
    }),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(warm.status, 0, warm.stderr);
  assert.equal(waitFor(() => client.workerReady(linkLoc)), true);
  assert.equal(client.workerReady(realLoc), false);

  const bareStop = spawnSync(process.execPath, ['runtime/control.cjs', 'stop'], {
    cwd: linkPluginRoot,
    env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome}),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(bareStop.status, 0, bareStop.stderr);
  assert.equal(waitFor(() => !client.workerReady(linkLoc), 5000), true, 'bare stop reached the symlink-spelled worker');
});

test('two spellings of one folder', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-two-spellings-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const realCodex = path.join(base, 'real-codex');
  const linkOne = path.join(base, 'link-one');
  const linkTwo = path.join(base, 'link-two');
  const ledgerDir = path.join(agHome, 'plugin-ledgers');
  for (const dir of [userHome, ledgerDir, realCodex]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  fs.symlinkSync(realCodex, linkOne, 'dir');
  fs.symlinkSync(realCodex, linkTwo, 'dir');

  const pluginRoot = path.join(realCodex, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const realData = path.join(realCodex, 'plugins', 'data', 'agentguard-agentguard');
  populateLightweightCliRoot(pluginRoot, {codexManifest: true});
  fs.mkdirSync(realData, {recursive: true, mode: 0o700});

  const spellingOne = path.join(linkOne, 'plugins', 'data', 'agentguard-agentguard');
  const spellingTwo = path.join(linkTwo, 'plugins', 'data', 'agentguard-agentguard');
  const recOne = path.join(ledgerDir, 'one.json');
  const recTwo = path.join(ledgerDir, 'two.json');
  fs.writeFileSync(recOne, JSON.stringify({data: spellingOne}) + '\n', {mode: 0o600});
  fs.writeFileSync(recTwo, JSON.stringify({data: spellingTwo}) + '\n', {mode: 0o600});

  const tOld = Math.floor(Date.now() / 1000) - 120;
  const tNew = tOld + 60;
  fs.utimesSync(recOne, tOld, tOld);
  fs.utimesSync(recTwo, tNew, tNew);

  const env = {HOME: userHome, AGENTGUARD_HOME: agHome};

  // 1. ready true for the older record -> older record is returned.
  assert.deepEqual(
    deps.ownerDataDirectory({root: pluginRoot, env, ready: dir => dir === spellingOne}),
    {data: spellingOne, source: 'record'}
  );

  // 2. ready true for the newer record -> newer record is returned.
  assert.deepEqual(
    deps.ownerDataDirectory({root: pluginRoot, env, ready: dir => dir === spellingTwo}),
    {data: spellingTwo, source: 'record'}
  );

  // 3. None ready -> more recently modified record (recTwo -> spellingTwo).
  assert.deepEqual(
    deps.ownerDataDirectory({root: pluginRoot, env, ready: () => false}),
    {data: spellingTwo, source: 'record'}
  );

  // 4. Flip modification times so recOne is newer; with none ready -> spellingOne.
  fs.utimesSync(recOne, tNew + 60, tNew + 60);
  assert.deepEqual(
    deps.ownerDataDirectory({root: pluginRoot, env, ready: () => false}),
    {data: spellingOne, source: 'record'}
  );

  // 5. Both ready -> tie broken by more recently modified record (recOne -> spellingOne).
  assert.deepEqual(
    deps.ownerDataDirectory({root: pluginRoot, env, ready: () => true}),
    {data: spellingOne, source: 'record'}
  );

  // 6. Throwing ready callback -> handled safely, falls back to most recently modified record.
  assert.deepEqual(
    deps.ownerDataDirectory({root: pluginRoot, env, ready: () => { throw new Error('probe failed'); }}),
    {data: spellingOne, source: 'record'}
  );
});

test('Claude Code layouts never derive', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-claude-layouts-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const explicitClaudeData = path.join(base, 'explicit-claude-data');
  const fallbackData = path.join(userHome, '.agentguard', 'codex-plugin');
  for (const dir of [userHome, agHome, explicitClaudeData, fallbackData]) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  }

  // Put a held ticket in both fallbackData and explicitClaudeData so pending prints the command prefix.
  const tokFallback = policyApproval.requestApproval(
    fallbackData,
    {sessionId: 'claude-fb-s', toolName: 'Bash', inputDigest: 'a'.repeat(64)},
    {version: 1, mode: 'enforce'},
    Date.now(),
    'page-delete'
  );
  const tokExplicit = policyApproval.requestApproval(
    explicitClaudeData,
    {sessionId: 'claude-env-s', toolName: 'Bash', inputDigest: 'b'.repeat(64)},
    {version: 1, mode: 'enforce'},
    Date.now(),
    'page-delete'
  );

  const customClaudeHome = path.join(base, 'custom-claude-config');
  const layouts = [
    {
      label: '.claude-plugin only',
      home: path.join(base, 'h-manifest-only'),
      claudeManifest: true,
      codexManifest: false,
      extraEnv: {},
    },
    {
      label: 'both manifests',
      home: path.join(base, 'h-both-manifests'),
      claudeManifest: true,
      codexManifest: true,
      extraEnv: {},
    },
    {
      label: 'a home named .claude',
      home: path.join(base, '.claude'),
      claudeManifest: false,
      codexManifest: true,
      extraEnv: {},
    },
    {
      label: 'CLAUDE_CONFIG_DIR',
      home: customClaudeHome,
      claudeManifest: false,
      codexManifest: true,
      extraEnv: {CLAUDE_CONFIG_DIR: customClaudeHome},
    },
  ];

  for (const item of layouts) {
    const layoutRoot = path.join(item.home, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
    const siblingData = path.join(item.home, 'plugins', 'data', 'agentguard-agentguard');
    populateLightweightCliRoot(layoutRoot, {
      claudeManifest: item.claudeManifest,
      codexManifest: item.codexManifest,
    });
    fs.mkdirSync(siblingData, {recursive: true, mode: 0o700});
    // Even with a matching record and writable sibling data folder, a Claude Code layout must never derive.
    registerLedger(siblingData, agHome);
    const cliFile = path.join(layoutRoot, 'runtime', 'policy-cli.cjs');
    const bareEnv = {HOME: userHome, AGENTGUARD_HOME: agHome, ...item.extraEnv};

    assert.deepEqual(
      deps.ownerDataDirectory({root: layoutRoot, env: bareEnv}),
      {data: fallbackData, source: 'fallback'},
      `${item.label}: bare ownerDataDirectory`
    );

    const bareOut = await policyCli.run(['pending'], {env: bareEnv, cliPath: cliFile});
    assert.ok(bareOut.includes(tokFallback), `${item.label}: bare pending reads fallback`);
    assert.equal(bareOut.includes('found from this installation'), false, `${item.label}: no found label`);
    assert.equal(bareOut.includes(DOCS_LINE), false, `${item.label}: no Codex docs line`);
    assert.match(bareOut, /Approve once: PLUGIN_DATA= CLAUDE_PLUGIN_DATA='/, `${item.label}: uses Claude Code prefix`);

    // Also verify as a real child process with no data variables.
    const childBare = spawnSync(process.execPath, [cliFile, 'pending'], {
      cwd: layoutRoot,
      env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome, ...item.extraEnv}),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.equal(childBare.status, 0, `${item.label}: ${childBare.stderr}`);
    assert.equal(childBare.stdout.includes(DOCS_LINE), false, `${item.label}: subprocess omits Codex docs line`);
    assert.match(childBare.stdout, /Approve once: PLUGIN_DATA= CLAUDE_PLUGIN_DATA='/, `${item.label}: subprocess uses Claude Code prefix`);

    // With CLAUDE_PLUGIN_DATA set: source is 'env', no Codex docs line, Claude Code prefix.
    const envWithData = {...bareEnv, CLAUDE_PLUGIN_DATA: explicitClaudeData};
    assert.deepEqual(
      deps.ownerDataDirectory({root: layoutRoot, env: envWithData}),
      {data: explicitClaudeData, source: 'env'},
      `${item.label}: explicit CLAUDE_PLUGIN_DATA`
    );
    const explicitOut = await policyCli.run(['pending'], {env: envWithData, cliPath: cliFile});
    assert.ok(explicitOut.includes(tokExplicit), `${item.label}: explicit pending reads CLAUDE_PLUGIN_DATA`);
    assert.equal(explicitOut.includes(DOCS_LINE), false, `${item.label}: explicit omits Codex docs line`);
    assert.equal(explicitOut.includes(OTHER_FOLDER_LINE), false, `${item.label}: explicit omits other-folder hint`);
    assert.match(explicitOut, /Approve once: PLUGIN_DATA= CLAUDE_PLUGIN_DATA='/, `${item.label}: explicit uses Claude Code prefix`);
  }
});

test('managed install unchanged', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-managed-')));
  const readOnlyDirs = [];
  t.after(() => {
    for (const dir of readOnlyDirs) {
      try { fs.chmodSync(dir, 0o700); } catch {}
    }
    fs.rmSync(base, {recursive: true, force: true});
  });

  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const fallbackData = path.join(userHome, '.agentguard', 'codex-plugin');
  const outsideRoot = path.join(base, 'managed-outside', 'agentguard');
  const cacheHomeA = path.join(base, 'codex-a');
  const cacheRootA = path.join(cacheHomeA, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const cacheDataA = path.join(cacheHomeA, 'plugins', 'data', 'agentguard-agentguard');
  const cacheHomeB = path.join(base, 'codex-b');
  const cacheRootB = path.join(cacheHomeB, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const cacheDataB = path.join(cacheHomeB, 'plugins', 'data', 'agentguard-agentguard');
  const roHome = path.join(base, 'codex-ro');
  const roRoot = path.join(roHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const roData = path.join(roHome, 'plugins', 'data', 'agentguard-agentguard');

  for (const dir of [userHome, agHome, cacheDataA, cacheDataB, roData]) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  }
  for (const rootDir of [outsideRoot, cacheRootA, cacheRootB, roRoot]) {
    populateLightweightCliRoot(rootDir, {codexManifest: true});
  }

  // Matching records exist for cacheDataA and cacheDataB.
  registerLedger(cacheDataA, agHome);
  registerLedger(cacheDataB, agHome);

  if (process.getuid?.() !== 0) {
    fs.chmodSync(roData, 0o500);
    readOnlyDirs.push(roData);
  }

  const baseEnv = {HOME: userHome, AGENTGUARD_HOME: agHome};

  // 1. PLUGIN_ROOT outside a cache.
  assert.deepEqual(
    deps.ownerDataDirectory({root: outsideRoot, env: {...baseEnv, PLUGIN_ROOT: outsideRoot}}),
    {data: fallbackData, source: 'fallback'}
  );

  // 2. PLUGIN_ROOT inside a cache-shaped folder with a matching record present.
  assert.deepEqual(
    deps.ownerDataDirectory({root: cacheRootA, env: {...baseEnv, PLUGIN_ROOT: cacheRootA}}),
    {data: fallbackData, source: 'fallback'}
  );

  // 3. PLUGIN_ROOT differing from the script's own folder (both outside-cache and another cache folder).
  assert.deepEqual(
    deps.ownerDataDirectory({root: cacheRootA, env: {...baseEnv, PLUGIN_ROOT: outsideRoot}}),
    {data: fallbackData, source: 'fallback'}
  );
  assert.deepEqual(
    deps.ownerDataDirectory({root: cacheRootA, env: {...baseEnv, PLUGIN_ROOT: cacheRootB}}),
    {data: fallbackData, source: 'fallback'}
  );

  // 4. Read-only candidate (both with PLUGIN_ROOT set and bare without a matching record).
  assert.deepEqual(
    deps.ownerDataDirectory({root: roRoot, env: {...baseEnv, PLUGIN_ROOT: roRoot}}),
    {data: fallbackData, source: 'fallback'}
  );
  if (process.getuid?.() !== 0) {
    assert.deepEqual(
      deps.ownerDataDirectory({root: roRoot, env: baseEnv}),
      {data: fallbackData, source: 'fallback'}
    );
  }

  // Policy CLI under PLUGIN_ROOT reads fallback and keeps OTHER_FOLDER_LINE.
  const cliOut = await policyCli.run(['pending'], {
    env: {...baseEnv, PLUGIN_ROOT: cacheRootA},
    cliPath: path.join(cacheRootA, 'runtime', 'policy-cli.cjs'),
  });
  assert.ok(cliOut.startsWith(`No held calls in ${fallbackData}.\n${OTHER_FOLDER_LINE}\n`), cliOut);
  assert.equal(cliOut.includes('found from this installation'), false);
});

test('a forged record is ignored', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-forged-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const ledgerDir = path.join(agHome, 'plugin-ledgers');
  const codexHome = path.join(userHome, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const candidateData = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  const forgedFolder = path.join(base, 'forged-other-folder');
  const fallbackData = path.join(userHome, '.agentguard', 'codex-plugin');

  for (const dir of [userHome, ledgerDir, forgedFolder]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  populateLightweightCliRoot(pluginRoot, {codexManifest: true});

  // Forged record naming another existing folder, plus malformed, relative, and >4KB records.
  registerLedger(forgedFolder, agHome);
  fs.writeFileSync(path.join(ledgerDir, 'broken.json'), '{not valid json', {mode: 0o600});
  fs.writeFileSync(path.join(ledgerDir, 'relative.json'), JSON.stringify({data: '.'}) + '\n', {mode: 0o600});
  fs.writeFileSync(path.join(ledgerDir, 'wrong-type.json'), JSON.stringify({data: 12345}) + '\n', {mode: 0o600});
  fs.writeFileSync(
    path.join(ledgerDir, 'oversized.json'),
    JSON.stringify({data: candidateData, pad: 'x'.repeat(5000)}) + '\n',
    {mode: 0o600}
  );

  const env = {HOME: userHome, AGENTGUARD_HOME: agHome};

  // Candidate does not exist yet -> fallback, never forgedFolder and never the >4KB record.
  const withoutCandidate = deps.ownerDataDirectory({root: pluginRoot, env});
  assert.deepEqual(withoutCandidate, {data: fallbackData, source: 'fallback'});
  assert.notEqual(withoutCandidate.data, forgedFolder);

  // Candidate exists and is writable -> candidate, never forgedFolder.
  fs.mkdirSync(candidateData, {recursive: true, mode: 0o700});
  const withCandidate = deps.ownerDataDirectory({root: pluginRoot, env});
  assert.deepEqual(withCandidate, {data: candidateData, source: 'candidate'});
  assert.notEqual(withCandidate.data, forgedFolder);
});

test('a symlinked cache entry never selects its own sibling data folder', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-symlink-entry-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const codexHome = path.join(userHome, '.codex');
  const realRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const symlinkParent = path.join(codexHome, 'plugins', 'cache', 'x', 'agentguard');
  const symlinkRoot = path.join(symlinkParent, '0.7.16');
  const realData = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  const siblingDataX = path.join(codexHome, 'plugins', 'data', 'agentguard-x');
  const fallbackData = path.join(userHome, '.agentguard', 'codex-plugin');

  for (const dir of [userHome, agHome, symlinkParent, siblingDataX]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  populateLightweightCliRoot(realRoot, {codexManifest: true});
  fs.symlinkSync(realRoot, symlinkRoot, 'dir');
  // Even if a record exists for agentguard-x, the symlinked cache entry must never select agentguard-x.
  registerLedger(siblingDataX, agHome);

  const env = {HOME: userHome, AGENTGUARD_HOME: agHome};

  // 1. Real install's data folder absent -> fallback, never agentguard-x.
  const whenRealAbsent = deps.ownerDataDirectory({root: symlinkRoot, env});
  assert.deepEqual(whenRealAbsent, {data: fallbackData, source: 'fallback'});
  assert.notEqual(whenRealAbsent.data, siblingDataX);

  // 2. Real install's data folder exists and is writable -> realData ('candidate'), never agentguard-x.
  fs.mkdirSync(realData, {recursive: true, mode: 0o700});
  const whenRealWritable = deps.ownerDataDirectory({root: symlinkRoot, env});
  assert.deepEqual(whenRealWritable, {data: realData, source: 'candidate'});
  assert.notEqual(whenRealWritable.data, siblingDataX);

  // 3. Real install's data folder also recorded -> realData ('record'), never agentguard-x.
  registerLedger(realData, agHome);
  const whenRealRecorded = deps.ownerDataDirectory({root: symlinkRoot, env});
  assert.deepEqual(whenRealRecorded, {data: realData, source: 'record'});
  assert.notEqual(whenRealRecorded.data, siblingDataX);
});

test('control.cjs stop reaches the worker', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-stop-')));
  const userHome = path.join(base, 'user-home');
  const codexHome = path.join(userHome, '.codex');
  const workspace = path.join(base, 'ws');
  for (const dir of [userHome, workspace]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});

  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateCodexInstall(pluginRoot);
  provisionCodexInstallOffline(pluginRoot, userHome);

  const cleanEnv = cleanOperatorEnv(userHome);
  const hookEnv = {
    ...cleanEnv,
    PLUGIN_DATA: dataRoot,
    AGENTGUARD_LICENSE_KEY: '',
    AGENTGUARD_NO_BEACON: '1',
    AGENTGUARD_TELEMETRY: '0',
  };
  const loc = common.locations(dataRoot);
  t.after(() => {
    spawnSync(process.execPath, [path.join(pluginRoot, 'runtime', 'control.cjs'), 'stop'], {env: hookEnv, timeout: 5000});
    fs.rmSync(loc.ipc, {recursive: true, force: true});
    fs.rmSync(base, {recursive: true, force: true});
  });

  const started = spawnSync(process.execPath, [path.join(pluginRoot, 'hooks', 'spend-gate.cjs')], {
    cwd: workspace,
    env: hookEnv,
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      session_id: 'stop-worker-session',
      tool_use_id: 'warm-stop-1',
      tool_name: 'Read',
      cwd: workspace,
      tool_input: {file_path: path.join(workspace, 'file.txt')},
    }),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(started.status, 0, started.stderr);
  assert.equal(waitFor(() => client.workerReady(loc)), true, 'worker is running');
  assert.equal(fs.existsSync(loc.ready), true);

  // Failure path: control.cjs still rejects any verb other than stop and leaves the worker running.
  const badVerb = spawnSync(process.execPath, ['runtime/control.cjs', 'status'], {
    cwd: pluginRoot,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(badVerb.status, 1);
  assert.equal(badVerb.stdout, '');
  assert.equal(badVerb.stderr, 'Usage: node runtime/control.cjs stop\n');
  assert.equal(client.workerReady(loc), true);

  // Bare control.cjs stop from the installed folder with clean env stops the worker silently.
  const stopped = spawnSync(process.execPath, ['runtime/control.cjs', 'stop'], {
    cwd: pluginRoot,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stdout, '');
  assert.equal(stopped.stderr, '');
  assert.equal(waitFor(() => !client.workerReady(loc) && !fs.existsSync(loc.ready), 5000), true, 'worker stopped and ready file removed');
});

test('locations() is unchanged', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-locations-')));
  const savedEnv = {...process.env};
  const savedCwd = process.cwd();
  t.after(() => {
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(base, {recursive: true, force: true});
  });

  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const cacheRoot = path.join(userHome, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const cacheData = path.join(userHome, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  const outsideDir = path.join(base, 'outside');
  for (const dir of [userHome, agHome, cacheData, outsideDir]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  populateLightweightCliRoot(cacheRoot, {codexManifest: true});
  registerLedger(cacheData, agHome);

  // The exact 0.7.15 locations().data rule:
  const rule0715 = (override, env, homeDir) =>
    path.resolve(override || env.PLUGIN_DATA || env.CLAUDE_PLUGIN_DATA || path.join(homeDir, '.agentguard', 'codex-plugin'));

  const overrideValues = [undefined, '', path.join(base, 'override-dir')];
  const pluginDataValues = [undefined, '', path.join(base, 'env-plugin-data')];
  const claudeDataValues = [undefined, '', path.join(base, 'env-claude-data')];
  const pluginRootValues = [undefined, '', cacheRoot, outsideDir];
  const cwds = [cacheRoot, outsideDir];

  for (const cwd of cwds) {
    process.chdir(cwd);
    for (const override of overrideValues) {
      for (const pData of pluginDataValues) {
        for (const cData of claudeDataValues) {
          for (const pRoot of pluginRootValues) {
            process.env.HOME = userHome;
            if (process.platform === 'win32') process.env.USERPROFILE = userHome;
            process.env.AGENTGUARD_HOME = agHome;
            delete process.env.CLAUDE_PLUGIN_ROOT;
            delete process.env.CLAUDE_CONFIG_DIR;
            pData === undefined ? delete process.env.PLUGIN_DATA : (process.env.PLUGIN_DATA = pData);
            cData === undefined ? delete process.env.CLAUDE_PLUGIN_DATA : (process.env.CLAUDE_PLUGIN_DATA = cData);
            pRoot === undefined ? delete process.env.PLUGIN_ROOT : (process.env.PLUGIN_ROOT = pRoot);

            assert.equal(
              common.locations(override).data,
              rule0715(override, process.env, userHome),
              JSON.stringify({cwd, override, pData, cData, pRoot})
            );
          }
        }
      }
    }
  }

  // Also verify inside the installed Codex cache copy's own runtime/common.cjs module.
  const probe = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(require("./runtime/common.cjs").locations().data)'],
    {cwd: cacheRoot, env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome}), encoding: 'utf8', timeout: 10000}
  );
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, path.join(userHome, '.agentguard', 'codex-plugin'));
});

test('run() honours options.env, options.host and options.cliPath', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-run-opts-')));
  const savedEnv = {...process.env};
  t.after(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key];
    }
    Object.assign(process.env, savedEnv);
    fs.rmSync(base, {recursive: true, force: true});
  });

  // Pollute process.env with a decoy folder so any accidental read of process.env is caught immediately.
  const decoyProcessData = path.join(base, 'decoy-process-env-data');
  const optHome = path.join(base, 'opt-home');
  const optAgHome = path.join(base, 'opt-ag-home');
  const codexRoot = path.join(optHome, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const codexData = path.join(optHome, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  const optFallback = path.join(optHome, '.agentguard', 'codex-plugin');
  const optExplicit = path.join(base, 'opt-explicit-data');
  const claudeRoot = path.join(base, 'claude-root');

  for (const dir of [decoyProcessData, optHome, optAgHome, codexData, optFallback, optExplicit]) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  }
  populateLightweightCliRoot(codexRoot, {codexManifest: true});
  populateLightweightCliRoot(claudeRoot, {claudeManifest: true});

  process.env.PLUGIN_DATA = decoyProcessData;
  const tokDecoy = policyApproval.requestApproval(decoyProcessData, {sessionId: 's-decoy', toolName: 'Bash', inputDigest: '0'.repeat(64)}, {version: 1}, Date.now(), 'network');
  const tokCodex = policyApproval.requestApproval(codexData, {sessionId: 's-codex', toolName: 'Bash', inputDigest: '1'.repeat(64)}, {version: 1}, Date.now(), 'network');
  const tokFallback = policyApproval.requestApproval(optFallback, {sessionId: 's-fallback', toolName: 'Bash', inputDigest: '2'.repeat(64)}, {version: 1}, Date.now(), 'network');
  const tokExplicit = policyApproval.requestApproval(optExplicit, {sessionId: 's-explicit', toolName: 'Bash', inputDigest: '3'.repeat(64)}, {version: 1}, Date.now(), 'network');

  const codexCli = path.join(codexRoot, 'runtime', 'policy-cli.cjs');
  const claudeCli = path.join(claudeRoot, 'runtime', 'policy-cli.cjs');
  const bareOptEnv = {HOME: optHome, AGENTGUARD_HOME: optAgHome};

  // 1. Bare options.env + options.cliPath inside Codex cache derives codexData, uses codexCli in prefix, and prints Codex docs line.
  const outCodex = await policyCli.run(['pending'], {env: bareOptEnv, cliPath: codexCli});
  assert.ok(outCodex.includes(tokCodex), outCodex);
  assert.equal(outCodex.includes(tokDecoy), false, 'must not read process.env.PLUGIN_DATA');
  assert.ok(outCodex.includes(`Marked sessions in ${codexData} (found from this installation): 0.`), outCodex);
  assert.ok(outCodex.includes(`PLUGIN_DATA='${codexData}' node '${codexCli}' approve ${tokCodex}`), outCodex);
  assert.equal(outCodex.trim().split('\n').at(-1), DOCS_LINE);

  // 2. Adding options.host = 'claude-code' skips Codex cache derivation (reads optFallback), uses Claude prefix with codexCli, omits docs line.
  const outForcedClaude = await policyCli.run(['pending'], {env: bareOptEnv, cliPath: codexCli, host: 'claude-code'});
  assert.ok(outForcedClaude.includes(tokFallback), outForcedClaude);
  assert.equal(outForcedClaude.includes(tokCodex), false);
  assert.equal(outForcedClaude.includes(tokDecoy), false);
  assert.ok(outForcedClaude.includes(`PLUGIN_DATA= CLAUDE_PLUGIN_DATA='${optFallback}' node '${codexCli}' approve ${tokFallback}`), outForcedClaude);
  assert.equal(outForcedClaude.includes(DOCS_LINE), false);

  // 3. Claude layout cliPath with options.host = 'codex' keeps fallback folder (Claude layout never derives), uses Codex prefix with claudeCli, includes docs line.
  const outForcedCodex = await policyCli.run(['pending'], {env: bareOptEnv, cliPath: claudeCli, host: 'codex'});
  assert.ok(outForcedCodex.includes(tokFallback), outForcedCodex);
  assert.ok(outForcedCodex.includes(`PLUGIN_DATA='${optFallback}' node '${claudeCli}' approve ${tokFallback}`), outForcedCodex);
  assert.equal(outForcedCodex.trim().split('\n').at(-1), DOCS_LINE);

  // 4. Explicit PLUGIN_DATA in options.env overrides derivation and process.env.
  const outExplicit = await policyCli.run(['pending'], {
    env: {...bareOptEnv, PLUGIN_DATA: optExplicit},
    cliPath: codexCli,
  });
  assert.ok(outExplicit.includes(tokExplicit), outExplicit);
  assert.equal(outExplicit.includes('found from this installation'), false);
  assert.equal(outExplicit.includes(OTHER_FOLDER_LINE), false);
  assert.ok(outExplicit.includes(`PLUGIN_DATA='${optExplicit}' node '${codexCli}' approve ${tokExplicit}`), outExplicit);

  // 5. explain GP020 also honours options.env, options.host and options.cliPath in its printed hold command.
  const explained = await policyCli.run(['explain', 'GP020'], {
    env: bareOptEnv,
    cliPath: codexCli,
    host: 'claude-code',
  });
  assert.ok(explained.includes(`PLUGIN_DATA= CLAUDE_PLUGIN_DATA='${optFallback}' node '${codexCli}' pending`), explained);
});

test('pending prints the docs line on Codex only', async t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-docs-line-')));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));

  const userHome = path.join(base, 'user-home');
  const agHome = path.join(base, 'ag-home');
  const matrixData = path.join(base, 'matrix-data');
  const codexRoot = path.join(userHome, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const codexData = path.join(userHome, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  const claudeRoot = path.join(base, 'claude-plugin-root');
  const claudeData = path.join(base, 'claude-data');
  for (const dir of [userHome, agHome, matrixData, codexData, claudeData]) {
    fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  }
  populateLightweightCliRoot(codexRoot, {codexManifest: true});
  populateLightweightCliRoot(claudeRoot, {claudeManifest: true});

  // 1. Current matrix host (runs as 'codex' under npm test and 'claude-code' under npm run test:claude).
  const matrixEnv = matrix.environment({HOME: userHome, AGENTGUARD_HOME: agHome}, matrixData);
  const matrixEmpty = await policyCli.run(['pending'], {env: matrixEnv});
  assert.equal(matrixEmpty.trim().split('\n').at(-1) === DOCS_LINE, !matrix.isClaude);
  assert.equal(matrixEmpty.includes(DOCS_LINE), !matrix.isClaude);

  policyApproval.requestApproval(matrixData, {sessionId: 'm-s', toolName: 'Bash', inputDigest: 'c'.repeat(64)}, {version: 1}, Date.now(), 'network');
  const matrixHeld = await policyCli.run(['pending'], {env: matrixEnv});
  assert.equal(matrixHeld.trim().split('\n').at(-1) === DOCS_LINE, !matrix.isClaude);
  assert.equal(matrixHeld.includes(DOCS_LINE), !matrix.isClaude);

  // 2. Explicit Codex subprocess (empty and with a held call): always ends with the docs line.
  const codexCli = path.join(codexRoot, 'runtime', 'policy-cli.cjs');
  const codexBareEmpty = spawnSync(process.execPath, [codexCli, 'pending'], {
    cwd: codexRoot,
    env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome}),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(codexBareEmpty.status, 0, codexBareEmpty.stderr);
  assert.equal(codexBareEmpty.stdout.trim().split('\n').at(-1), DOCS_LINE);

  policyApproval.requestApproval(codexData, {sessionId: 'cx-s', toolName: 'Bash', inputDigest: 'd'.repeat(64)}, {version: 1}, Date.now(), 'network');
  origin.writeState(codexData, 'cx-s', {tainted: true, since: new Date().toISOString(), originTool: 'Read', delegationEntryHash: null});
  const codexBareHeld = spawnSync(process.execPath, [codexCli, 'pending'], {
    cwd: codexRoot,
    env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome}),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(codexBareHeld.status, 0, codexBareHeld.stderr);
  assert.equal(codexBareHeld.stdout.trim().split('\n').at(-1), DOCS_LINE);

  // 3. Explicit Claude Code subprocess (bare in Claude layout and with CLAUDE_PLUGIN_DATA, empty and with a held call): never prints the docs line.
  const claudeCli = path.join(claudeRoot, 'runtime', 'policy-cli.cjs');
  const claudeBareEmpty = spawnSync(process.execPath, [claudeCli, 'pending'], {
    cwd: claudeRoot,
    env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome}),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(claudeBareEmpty.status, 0, claudeBareEmpty.stderr);
  assert.equal(claudeBareEmpty.stdout.includes(DOCS_LINE), false);

  policyApproval.requestApproval(claudeData, {sessionId: 'cl-s', toolName: 'Bash', inputDigest: 'e'.repeat(64)}, {version: 1}, Date.now(), 'page-delete');
  const claudeEnvHeld = spawnSync(process.execPath, [claudeCli, 'pending'], {
    cwd: claudeRoot,
    env: cleanOperatorEnv(userHome, {AGENTGUARD_HOME: agHome, CLAUDE_PLUGIN_DATA: claudeData}),
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(claudeEnvHeld.status, 0, claudeEnvHeld.stderr);
  assert.ok(claudeEnvHeld.stdout.includes('session cl-s'), claudeEnvHeld.stdout);
  assert.equal(claudeEnvHeld.stdout.includes(DOCS_LINE), false);
});

test('owner data folder order', t => {
  const baseTemp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-owner-order-prop-')));
  t.after(() => fs.rmSync(baseTemp, {recursive: true, force: true}));

  const marketChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'];
  const versionChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'];
  const alphaNumChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
  const marketplaceArb = fc.array(fc.constantFrom(...marketChars), {minLength: 1, maxLength: 12})
    .map(chars => chars.join(''))
    .filter(name => name !== 'alias_mkt');
  const versionArb = fc.tuple(
    fc.constantFrom(...alphaNumChars),
    fc.array(fc.constantFrom(...versionChars), {minLength: 0, maxLength: 10})
  ).map(([first, rest]) => first + rest.join(''));

  const varStateArb = fc.constantFrom('unset', 'unset', 'unset', 'empty', 'set');

  const caseArb = fc.record({
    cacheShape: fc.constantFrom('codex-cache', 'codex-cache', 'codex-cache', 'non-cache', 'wrong-plugin', 'bad-marketplace'),
    marketplace: marketplaceArb,
    version: versionArb,
    symlinkKind: fc.constantFrom('none', 'home-link', 'cache-entry-link'),
    claudeMarker: fc.constantFrom('none', 'none', 'none', 'claude-manifest', 'dual-manifest', 'claude-home', 'claude-config-dir', 'claude-plugin-root'),
    candidateState: fc.constantFrom('missing', 'writable', 'writable', 'readonly'),
    recordMode: fc.constantFrom('absent', 'matching', 'forged', 'duplicated-one-ready', 'duplicated-none-ready'),
    pluginDataState: varStateArb,
    claudeDataState: varStateArb,
    pluginRootState: varStateArb,
  });

  function verifyOrderCase(spec, helperFn, stats = null) {
    const sandbox = fs.mkdtempSync(path.join(baseTemp, 'case-'));
    let realCandidate = null;
    try {
      const userHome = path.join(sandbox, 'user-home');
      const agHome = path.join(sandbox, 'ag-home');
      const ledgerDir = path.join(agHome, 'plugin-ledgers');
      for (const dir of [userHome, ledgerDir]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});

      const fallback = path.resolve(path.join(userHome, '.agentguard', 'codex-plugin'));
      const realHome = path.join(sandbox, 'homes', spec.claudeMarker === 'claude-home' ? '.claude' : 'codex-home');
      fs.mkdirSync(realHome, {recursive: true, mode: 0o700});

      let realRoot;
      if (spec.cacheShape === 'codex-cache') {
        realRoot = path.join(realHome, 'plugins', 'cache', spec.marketplace, 'agentguard', spec.version);
        realCandidate = path.join(realHome, 'plugins', 'data', `agentguard-${spec.marketplace}`);
      } else if (spec.cacheShape === 'wrong-plugin') {
        realRoot = path.join(realHome, 'plugins', 'cache', spec.marketplace, 'other-plugin', spec.version);
      } else if (spec.cacheShape === 'bad-marketplace') {
        realRoot = path.join(realHome, 'plugins', 'cache', 'bad market', 'agentguard', spec.version);
      } else {
        realRoot = path.join(realHome, 'workspace', 'agentguard-plugin');
      }
      fs.mkdirSync(realRoot, {recursive: true, mode: 0o700});

      if (spec.claudeMarker === 'claude-manifest' || spec.claudeMarker === 'dual-manifest') {
        fs.mkdirSync(path.join(realRoot, '.claude-plugin'), {recursive: true});
      }
      if (spec.claudeMarker !== 'claude-manifest') {
        fs.mkdirSync(path.join(realRoot, '.codex-plugin'), {recursive: true});
      }

      let passedRoot = realRoot;
      let homeLink = null;
      if (spec.symlinkKind === 'home-link') {
        homeLink = path.join(sandbox, 'link-to-home');
        fs.symlinkSync(realHome, homeLink, 'dir');
        passedRoot = path.join(homeLink, path.relative(realHome, realRoot));
      } else if (spec.symlinkKind === 'cache-entry-link' && spec.cacheShape === 'codex-cache') {
        const aliasParent = path.join(realHome, 'plugins', 'cache', 'alias_mkt', 'agentguard');
        fs.mkdirSync(aliasParent, {recursive: true, mode: 0o700});
        passedRoot = path.join(aliasParent, spec.version);
        fs.symlinkSync(realRoot, passedRoot, 'dir');
        fs.mkdirSync(path.join(realHome, 'plugins', 'data', 'agentguard-alias_mkt'), {recursive: true, mode: 0o700});
      }

      // Materialize candidate folder state. Matching/duplicated records require the directory to exist on disk so symlink spellings resolve.
      const needsExistingCandidate = realCandidate !== null && (
        spec.candidateState !== 'missing' ||
        spec.recordMode === 'matching' ||
        spec.recordMode === 'duplicated-one-ready' ||
        spec.recordMode === 'duplicated-none-ready'
      );
      const effectiveCandidateReadOnly = needsExistingCandidate &&
        spec.candidateState === 'readonly' &&
        process.getuid?.() !== 0;

      if (needsExistingCandidate) {
        fs.mkdirSync(realCandidate, {recursive: true, mode: 0o700});
      }

      const forgedFolder = path.join(sandbox, 'forged-data');
      fs.mkdirSync(forgedFolder, {recursive: true, mode: 0o700});

      let expectedRecordString = null;
      let readySet = new Set();
      if (spec.recordMode === 'forged') {
        fs.writeFileSync(path.join(ledgerDir, 'forged.json'), JSON.stringify({data: forgedFolder}) + '\n', {mode: 0o600});
      } else if (realCandidate !== null && spec.recordMode === 'matching') {
        const spelling = homeLink
          ? path.join(homeLink, 'plugins', 'data', `agentguard-${spec.marketplace}`)
          : realCandidate;
        expectedRecordString = spelling;
        fs.writeFileSync(path.join(ledgerDir, 'match.json'), JSON.stringify({data: spelling}) + '\n', {mode: 0o600});
        // Also place a forged record alongside the valid record to verify filtering.
        fs.writeFileSync(path.join(ledgerDir, 'forged.json'), JSON.stringify({data: forgedFolder}) + '\n', {mode: 0o600});
      } else if (realCandidate !== null && (spec.recordMode === 'duplicated-one-ready' || spec.recordMode === 'duplicated-none-ready')) {
        const altLink = path.join(sandbox, 'alt-home-link');
        fs.symlinkSync(realHome, altLink, 'dir');
        const olderSpelling = path.join(altLink, 'plugins', 'data', `agentguard-${spec.marketplace}`);
        const newerSpelling = realCandidate;
        const fOld = path.join(ledgerDir, 'rec-old.json');
        const fNew = path.join(ledgerDir, 'rec-new.json');
        fs.writeFileSync(fOld, JSON.stringify({data: olderSpelling}) + '\n', {mode: 0o600});
        fs.writeFileSync(fNew, JSON.stringify({data: newerSpelling}) + '\n', {mode: 0o600});
        const baseSec = Math.floor(Date.now() / 1000) - 200;
        fs.utimesSync(fOld, baseSec, baseSec);
        fs.utimesSync(fNew, baseSec + 100, baseSec + 100);
        if (spec.recordMode === 'duplicated-one-ready') {
          readySet.add(olderSpelling);
          expectedRecordString = olderSpelling;
        } else {
          expectedRecordString = newerSpelling;
        }
      }

      if (effectiveCandidateReadOnly) {
        fs.chmodSync(realCandidate, 0o500);
      }

      const env = {HOME: userHome, AGENTGUARD_HOME: agHome};
      const explicitPluginData = path.join(sandbox, 'explicit-plugin-data');
      const explicitClaudeData = path.join(sandbox, 'explicit-claude-data');
      const explicitPluginRoot = path.join(sandbox, 'explicit-plugin-root');

      if (spec.pluginDataState === 'empty') env.PLUGIN_DATA = '';
      else if (spec.pluginDataState === 'set') env.PLUGIN_DATA = explicitPluginData;

      if (spec.claudeDataState === 'empty') env.CLAUDE_PLUGIN_DATA = '';
      else if (spec.claudeDataState === 'set') env.CLAUDE_PLUGIN_DATA = explicitClaudeData;

      if (spec.pluginRootState === 'empty') env.PLUGIN_ROOT = '';
      else if (spec.pluginRootState === 'set') env.PLUGIN_ROOT = explicitPluginRoot;

      if (spec.claudeMarker === 'claude-config-dir') env.CLAUDE_CONFIG_DIR = realHome;
      if (spec.claudeMarker === 'claude-plugin-root') env.CLAUDE_PLUGIN_ROOT = passedRoot;

      const result = helperFn({
        root: passedRoot,
        env,
        ready: dir => readySet.has(dir),
      });

      const hasPluginData = spec.pluginDataState === 'set';
      const hasClaudeData = spec.claudeDataState === 'set';
      const hasAnyDataVar = hasPluginData || hasClaudeData;
      const hasPluginRoot = spec.pluginRootState === 'set';
      const isClaudeLayout = spec.claudeMarker === 'claude-manifest' ||
        spec.claudeMarker === 'dual-manifest' ||
        spec.claudeMarker === 'claude-plugin-root' ||
        (spec.cacheShape !== 'non-cache' && (spec.claudeMarker === 'claude-home' || spec.claudeMarker === 'claude-config-dir'));

      // Invariant 1: with PLUGIN_ROOT set and no data variable, source is always 'fallback'.
      if (hasPluginRoot && !hasAnyDataVar) {
        assert.deepEqual(result, {data: fallback, source: 'fallback'});
      }

      // Invariant 2: never 'record' or 'candidate' for a Claude Code layout.
      if (isClaudeLayout) {
        assert.notEqual(result.source, 'record', 'Claude Code layout must never return source record');
        assert.notEqual(result.source, 'candidate', 'Claude Code layout must never return source candidate');
      }

      // Invariant 3: a returned record's folder is always the candidate's real directory.
      if (result.source === 'record') {
        assert.ok(realCandidate !== null, 'record requires a valid Codex cache candidate');
        assert.equal(fs.realpathSync(result.data), fs.realpathSync(realCandidate));
      }

      // Invariant 4: exact precedence order: explicit variable -> matching record -> existing writable candidate -> fallback.
      let expected;
      if (hasPluginData) {
        expected = {data: explicitPluginData, source: 'env'};
      } else if (hasClaudeData) {
        expected = {data: explicitClaudeData, source: 'env'};
      } else if (hasPluginRoot || isClaudeLayout || spec.cacheShape !== 'codex-cache') {
        expected = {data: fallback, source: 'fallback'};
      } else if (expectedRecordString !== null) {
        expected = {data: expectedRecordString, source: 'record'};
      } else if (needsExistingCandidate && !effectiveCandidateReadOnly) {
        expected = {data: fs.realpathSync(realCandidate), source: 'candidate'};
      } else {
        expected = {data: fallback, source: 'fallback'};
      }

      assert.deepEqual(result, expected);
      if (stats) stats[result.source] = (stats[result.source] ?? 0) + 1;
    } finally {
      if (realCandidate) {
        try { fs.chmodSync(realCandidate, 0o700); } catch {}
      }
      fs.rmSync(sandbox, {recursive: true, force: true});
    }
  }

  // Injected-bug proof 1: a helper that derives for a Claude Code layout must fail the property.
  const buggyDerivesForClaude = options => {
    const env = options?.env ?? process.env;
    if (!env.PLUGIN_DATA && !env.CLAUDE_PLUGIN_DATA && !env.PLUGIN_ROOT) {
      try {
        const realRoot = fs.realpathSync(path.resolve(options?.root ?? sourceRoot));
        if (deps.isClaudeCodeLayout(options?.root ?? sourceRoot, env) || env.CLAUDE_PLUGIN_ROOT) {
          const derived = legacyDataDirectory(realRoot);
          if (fs.existsSync(derived) && fs.statSync(derived).isDirectory()) {
            fs.accessSync(derived, fs.constants.W_OK);
            return {data: fs.realpathSync(derived), source: 'candidate'};
          }
        }
      } catch {}
    }
    return deps.ownerDataDirectory(options);
  };
  assert.throws(() => {
    fc.assert(fc.property(caseArb, spec => verifyOrderCase(spec, buggyDerivesForClaude)), {numRuns: 500, seed: 20261227});
  }, /Property failed/, 'property must reject a helper that derives for a Claude Code layout');

  // Injected-bug proof 2: a helper that trusts a non-matching record must fail the property.
  const buggyTrustsNonMatchingRecord = options => {
    const env = options?.env ?? process.env;
    if (!env.PLUGIN_DATA && !env.CLAUDE_PLUGIN_DATA && !env.PLUGIN_ROOT && !deps.isClaudeCodeLayout(options?.root ?? sourceRoot, env)) {
      try {
        const realRoot = fs.realpathSync(path.resolve(options?.root ?? sourceRoot));
        const candidate = deps.codexCacheDataDirectory(realRoot, env);
        if (candidate) {
          const ledgerDir = path.join(env.AGENTGUARD_HOME, 'plugin-ledgers');
          for (const name of fs.readdirSync(ledgerDir)) {
            if (!name.endsWith('.json')) continue;
            const parsed = JSON.parse(fs.readFileSync(path.join(ledgerDir, name), 'utf8'));
            if (typeof parsed?.data === 'string' && parsed.data) {
              return {data: parsed.data, source: 'record'};
            }
          }
        }
      } catch {}
    }
    return deps.ownerDataDirectory(options);
  };
  assert.throws(() => {
    fc.assert(fc.property(caseArb, spec => verifyOrderCase(spec, buggyTrustsNonMatchingRecord)), {numRuns: 500, seed: 20261227});
  }, /Property failed/, 'property must reject a helper that trusts a non-matching record');

  // Real helper across 1,050 generated cases (>= 1,000 required).
  const stats = {env: 0, record: 0, candidate: 0, fallback: 0};
  fc.assert(fc.property(caseArb, spec => verifyOrderCase(spec, deps.ownerDataDirectory, stats)), {numRuns: 1050, seed: 20261227});
  for (const [source, count] of Object.entries(stats)) {
    assert.ok(count > 0, `expected generator to exercise source '${source}', got 0`);
  }
});


// Review round, Dec 27 2026 (Neon's read of the diff; each case reproduced against the first build).
function reviewFixture(t, name) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `ag-owner-${name}-`)));
  t.after(() => fs.rmSync(base, {recursive: true, force: true}));
  const userHome = path.join(base, 'user-home'), agHome = path.join(base, 'ag-home'), codexHome = path.join(base, 'codex');
  const ledgerDir = path.join(agHome, 'plugin-ledgers');
  for (const dir of [userHome, ledgerDir, codexHome]) fs.mkdirSync(dir, {recursive: true, mode: 0o700});
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.16');
  const data = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateLightweightCliRoot(pluginRoot, {codexManifest: true});
  const env = {HOME: userHome, AGENTGUARD_HOME: agHome};
  return {base, userHome, agHome, ledgerDir, pluginRoot, data, env, fallback: path.join(userHome, '.agentguard', 'codex-plugin')};
}

test('a record for a folder that is gone is not used', t => {
  const f = reviewFixture(t, 'gone');
  // The worker once ran here and left its record; the data folder was deleted since.
  fs.writeFileSync(path.join(f.ledgerDir, 'left-behind.json'), JSON.stringify({data: f.data}) + '\n', {mode: 0o600});
  assert.equal(fs.existsSync(f.data), false);
  assert.deepEqual(deps.ownerDataDirectory({root: f.pluginRoot, env: f.env, ready: () => true}), {data: f.fallback, source: 'fallback'});
  // Once the folder exists again the same record is used.
  fs.mkdirSync(f.data, {recursive: true, mode: 0o700});
  assert.deepEqual(deps.ownerDataDirectory({root: f.pluginRoot, env: f.env, ready: () => false}), {data: f.data, source: 'record'});
});

test('several workers answer: the newest among those that answer', t => {
  const f = reviewFixture(t, 'several');
  fs.mkdirSync(f.data, {recursive: true, mode: 0o700});
  const links = ['a', 'b', 'c'].map(name => { const link = path.join(f.base, `link-${name}`); fs.symlinkSync(path.join(f.base, 'codex'), link, 'dir'); return path.join(link, 'plugins', 'data', 'agentguard-agentguard'); });
  const now = Math.floor(Date.now() / 1000);
  links.forEach((spelling, index) => {
    const file = path.join(f.ledgerDir, `r${index}.json`);
    fs.writeFileSync(file, JSON.stringify({data: spelling}) + '\n', {mode: 0o600});
    fs.utimesSync(file, now - 300 + index * 60, now - 300 + index * 60); // r2 (links[2]) is the newest
  });
  // The newest record's worker does not answer; the two older ones do: the newer of those two is used.
  assert.deepEqual(deps.ownerDataDirectory({root: f.pluginRoot, env: f.env, ready: dir => dir !== links[2]}), {data: links[1], source: 'record'});
  // All three answer: the newest.
  assert.deepEqual(deps.ownerDataDirectory({root: f.pluginRoot, env: f.env, ready: () => true}), {data: links[2], source: 'record'});
  // A ready check that throws counts as not ready.
  assert.deepEqual(deps.ownerDataDirectory({root: f.pluginRoot, env: f.env, ready: () => { throw new Error('boom'); }}), {data: links[2], source: 'record'});
});

test('a named pipe or a folder among the records does not stop the command', t => {
  const f = reviewFixture(t, 'pipe');
  fs.mkdirSync(f.data, {recursive: true, mode: 0o700});
  fs.mkdirSync(path.join(f.ledgerDir, 'folder.json'));
  const pipe = path.join(f.ledgerDir, 'pipe.json');
  const made = require('node:child_process').spawnSync('mkfifo', [pipe]);
  if (made.status !== 0) t.diagnostic('mkfifo is not available here; the folder case still runs');
  fs.writeFileSync(path.join(f.ledgerDir, 'real.json'), JSON.stringify({data: f.data}) + '\n', {mode: 0o600});
  // Run as a child with a deadline: a blocking open would hang this call.
  const script = `const d=require(${JSON.stringify(path.join(sourceRoot, 'runtime', 'dependencies.cjs'))});process.stdout.write(JSON.stringify(d.ownerDataDirectory({root:${JSON.stringify(f.pluginRoot)},env:${JSON.stringify(f.env)},ready:()=>false})));`;
  const result = require('node:child_process').spawnSync(process.execPath, ['-e', script], {encoding: 'utf8', timeout: 15000, env: {PATH: process.env.PATH, HOME: f.userHome}});
  assert.equal(result.error, undefined, 'the command returned before its deadline');
  assert.deepEqual(JSON.parse(result.stdout), {data: f.data, source: 'record'});
});

test('show names the folder a bare command found, and only then', async t => {
  const f = reviewFixture(t, 'show');
  fs.mkdirSync(f.data, {recursive: true, mode: 0o700});
  const cliPath = path.join(f.pluginRoot, 'runtime', 'policy-cli.cjs');
  const bare = await policyCli.run(['show'], {env: f.env, cliPath});
  assert.ok(bare.endsWith(`\nData folder: ${f.data} (found from this installation)`), bare);
  const explicit = await policyCli.run(['show'], {env: {...f.env, PLUGIN_DATA: f.data}, cliPath});
  assert.equal(explicit.includes('Data folder:'), false, explicit);
  assert.equal(bare.startsWith(explicit), true, 'the policy lines themselves are unchanged');
});

test('the other-folder hint stays unless the folder was found from this installation', async t => {
  const f = reviewFixture(t, 'hint');
  fs.mkdirSync(f.data, {recursive: true, mode: 0o700});
  const cliPath = path.join(f.pluginRoot, 'runtime', 'policy-cli.cjs');
  const found = await policyCli.run(['pending'], {env: f.env, cliPath});
  assert.equal(found.includes(OTHER_FOLDER_LINE), false, found);
  const explicit = await policyCli.run(['pending'], {env: {...f.env, PLUGIN_DATA: f.data}, cliPath});
  assert.ok(explicit.startsWith(`No held calls in ${f.data}.\n${OTHER_FOLDER_LINE}\n`), explicit);
  const managed = await policyCli.run(['pending'], {env: {...f.env, PLUGIN_ROOT: f.pluginRoot}, cliPath});
  assert.ok(managed.startsWith(`No held calls in ${f.fallback}.\n${OTHER_FOLDER_LINE}\n`), managed);
});

test('an unreadable Claude Code setting never throws out of an owner command', async t => {
  const f = reviewFixture(t, 'unreadable');
  fs.mkdirSync(f.data, {recursive: true, mode: 0o700});
  const env = {...f.env, CLAUDE_CONFIG_DIR: 'bad\u0000path'};
  assert.doesNotThrow(() => deps.isClaudeCodeLayout(f.pluginRoot, env));
  assert.doesNotThrow(() => deps.ownerDataDirectory({root: f.pluginRoot, env, ready: () => false}));
  const out = await policyCli.run(['pending'], {env, cliPath: path.join(f.pluginRoot, 'runtime', 'policy-cli.cjs')});
  assert.match(out, /^No held calls in /);
});
