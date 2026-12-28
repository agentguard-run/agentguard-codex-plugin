'use strict';
const {spawnSync} = require('./helper-test-env.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createHash} = require('node:crypto');
const fc = require('fast-check');
const {setup, npmFailureMessage, NPM_ARGS, NEXT_STEP_LINE, EXPLICIT_DATA_NEXT_STEP_LINE, CLAUDE_SETUP_ERROR, CODEX_SHELL_HINT, SetupError} = require('../scripts/setup.cjs');
const {provision} = require('../scripts/provision-dependencies.cjs');
const {dependencyInfo, validateProvision, missingDependenciesNotice, codexCacheDataDirectory, setupCommand, loadDependency, shellQuote} = require('../runtime/dependencies.cjs');
const {createReader, handleRpc, inspectCodexPluginFolder, resolveCodexPluginRoot, PLUGIN_WALK_CAP} = require('../runtime/mcp.cjs');
const {expectedFiles, destination: compatDestination} = require('../scripts/build-compat.cjs');

const sourceRoot = path.resolve(__dirname, '..');

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function snapshotTree(directory) {
  const entries = new Map();
  if (!fs.existsSync(directory) && !fs.lstatSync(directory, {throwIfNoEntry: false})) return entries;
  const walk = (current, prefix) => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        entries.set(rel, {type: 'symlink', link: fs.readlinkSync(full)});
      } else if (stat.isDirectory()) {
        entries.set(rel, {type: 'dir'});
        walk(full, rel);
      } else if (stat.isFile()) {
        entries.set(rel, {type: 'file', sha256: sha256(fs.readFileSync(full))});
      } else {
        entries.set(rel, {type: 'other'});
      }
    }
  };
  walk(directory, '');
  return Object.fromEntries(entries);
}

function hasAnySymlink(directory) {
  const stat = fs.lstatSync(directory, {throwIfNoEntry: false});
  if (!stat) return false;
  if (stat.isSymbolicLink()) return true;
  if (!stat.isDirectory()) return false;
  for (const name of fs.readdirSync(directory)) {
    if (hasAnySymlink(path.join(directory, name))) return true;
  }
  return false;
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

// Offline npm stand-in on PATH so subprocess tests exercise defaultInstall
// and the full CLI path of scripts/setup.cjs without touching the network.
function createFakeNpm(temporary, mode = 'ok') {
  const binDir = path.join(temporary, 'fake-npm-bin');
  const callsFile = path.join(temporary, 'fake-npm-calls.ndjson');
  fs.mkdirSync(binDir, {recursive: true, mode: 0o700});
  const scriptPath = path.join(binDir, 'npm');
  const helperFile = path.join(temporary, 'copy-modules.cjs');
  fs.writeFileSync(helperFile, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const sourceModules = ${JSON.stringify(path.join(sourceRoot, 'node_modules'))};
const callsFile = ${JSON.stringify(callsFile)};
const mode = process.env.AG_FAKE_NPM_MODE || ${JSON.stringify(mode)};
const cwd = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'));
const lockPath = path.join(cwd, 'package-lock.json');
fs.appendFileSync(callsFile, JSON.stringify({cwd, args: process.argv.slice(2), pkg, hasLock: fs.existsSync(lockPath)}) + '\\n');
if (mode === 'fail') {
  fs.mkdirSync(path.join(cwd, 'node_modules', 'partial-pkg'), {recursive: true});
  fs.writeFileSync(path.join(cwd, 'node_modules', 'partial-pkg', 'index.js'), 'partial');
  process.stderr.write('simulated offline npm failure\\n');
  process.exit(1);
}
const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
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
for (const [relative, meta] of Object.entries(lock.packages || {})) {
  if (!relative) continue;
  const sub = relative.slice('node_modules/'.length);
  const src = path.join(sourceModules, sub);
  if (!fs.existsSync(src)) { if (meta.optional) continue; process.exit(2); }
  copyPlain(src, path.join(cwd, 'node_modules', sub));
}
if (mode === 'with-symlink') {
  fs.mkdirSync(path.join(cwd, 'node_modules', '.bin'), {recursive: true});
  fs.symlinkSync('../@agentguard-run/burn/dist/src/cli.js', path.join(cwd, 'node_modules', '.bin', 'agentguard-burn'));
}
`, {mode: 0o600});
  fs.writeFileSync(scriptPath, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(helperFile)} "$@"\n`, {mode: 0o700});
  const readCalls = () => fs.existsSync(callsFile)
    ? fs.readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  return {binDir, readCalls};
}

function populateInstalledPlugin(pluginRoot, {withLeftoverModules = false} = {}) {
  fs.mkdirSync(pluginRoot, {recursive: true});
  for (const [relative, bytes] of expectedFiles()) {
    const target = path.join(pluginRoot, relative);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, bytes);
  }
  if (withLeftoverModules) {
    const targetModules = path.join(pluginRoot, 'node_modules');
    copyRegularModules(path.join(pluginRoot, 'package-lock.json'), targetModules);
    fs.mkdirSync(path.join(targetModules, '.bin'), {recursive: true});
    fs.symlinkSync('../@agentguard-run/burn/dist/src/cli.js', path.join(targetModules, '.bin', 'agentguard-burn'));
    fs.symlinkSync('../@agentguard-run/spend/bin/agentguard.js', path.join(targetModules, '.bin', 'agentguard'));
  }
}

function codexEnv(temporary, binDir, extra = {}) {
  const env = {
    ...process.env,
    HOME: temporary,
    AGENTGUARD_HOME: path.join(temporary, 'ag-home'),
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? '/usr/bin:/bin'}`,
    AGENTGUARD_NOTIFY_SUPPRESS: '1',
    AGENTGUARD_NO_BEACON: '1',
    AGENTGUARD_TELEMETRY: '0',
  };
  for (const key of ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'NODE_PATH', 'AGENTGUARD_PLUGIN_POLICY']) {
    delete env[key];
  }
  return Object.assign(env, extra);
}

test('setup leaves the installed folder byte identical', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-identical-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');

  const before = snapshotTree(pluginRoot);
  assert.equal(hasAnySymlink(pluginRoot), false);

  const env = codexEnv(temporary, fakeNpm.binDir);
  const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env,
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');

  const after = snapshotTree(pluginRoot);
  assert.deepEqual(after, before);
  assert.equal(hasAnySymlink(pluginRoot), false);
  assert.equal(fs.existsSync(path.join(pluginRoot, 'node_modules')), false);

  const calls = fakeNpm.readCalls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [...NPM_ARGS]);
  assert.equal(Object.hasOwn(calls[0].pkg, 'scripts'), false, 'trimmed package.json must carry no scripts');
  // The manifest npm installs from names what the lockfile's root names and carries no scripts.
  assert.deepEqual(Object.keys(calls[0].pkg).sort(), ['dependencies', 'devDependencies', 'private']);
  assert.equal(Object.hasOwn(calls[0].pkg, 'scripts'), false);
  assert.equal(calls[0].hasLock, true);
  // process.cwd() is the resolved path; the system temp folder is a link on macOS.
  assert.equal(calls[0].cwd.startsWith(path.join(fs.realpathSync(dataRoot), 'dependencies') + path.sep), true);

  const info = dependencyInfo(pluginRoot);
  const saved = path.join(dataRoot, 'dependencies', info.lockDigest);
  assert.equal(hasAnySymlink(saved), false);
  validateProvision(saved, info);
  assert.equal((fs.lstatSync(dataRoot).mode & 0o777), 0o700);
  assert.equal((fs.lstatSync(path.join(dataRoot, 'dependencies')).mode & 0o777), 0o700);

  const lines = result.stdout.trim().split('\n');
  assert.match(lines[0], /dependencies are saved/);
  assert.equal(lines[1], 'The installed plugin folder was left as installed.');
  assert.equal(lines[2], NEXT_STEP_LINE);
  assert.doesNotMatch(result.stdout, /\u2014|\u2013|--|Agent Guard/);
});

test('setup removes a leftover node_modules only in a Codex cache', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-leftover-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const fakeNpm = createFakeNpm(temporary, 'ok');

  // 1. Codex cache layout with node_modules and .bin symlinks: removed after saved copy validates.
  const codexHome = path.join(temporary, '.codex');
  const cacheRoot = path.join(codexHome, 'plugins', 'cache', 'synthetic-market', 'agentguard', '0.7.14');
  const cacheData = path.join(codexHome, 'plugins', 'data', 'agentguard-synthetic-market');
  populateInstalledPlugin(cacheRoot, {withLeftoverModules: true});
  assert.equal(fs.lstatSync(path.join(cacheRoot, 'node_modules', '.bin', 'agentguard-burn')).isSymbolicLink(), true);

  const cacheRun = spawnSync(process.execPath, [path.join(cacheRoot, 'scripts', 'setup.cjs')], {
    cwd: cacheRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(cacheRun.status, 0, cacheRun.stderr);
  assert.equal(fs.existsSync(path.join(cacheRoot, 'node_modules')), false);
  assert.equal(hasAnySymlink(cacheRoot), false);
  assert.match(cacheRun.stdout, /Removed leftover node_modules/);
  assert.match(cacheRun.stdout, /restart any open Codex sessions/);
  const info = dependencyInfo(cacheRoot);
  validateProvision(path.join(cacheData, 'dependencies', info.lockDigest), info);

  // 2. Source checkout layout with the same node_modules and .bin symlinks: untouched (both without and with PLUGIN_DATA).
  const checkoutRoot = path.join(temporary, 'workspace', 'agentguard-codex-plugin');
  populateInstalledPlugin(checkoutRoot, {withLeftoverModules: true});
  const beforeCheckout = snapshotTree(checkoutRoot);

  const noDataRun = spawnSync(process.execPath, [path.join(checkoutRoot, 'scripts', 'setup.cjs')], {
    cwd: checkoutRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(noDataRun.status, 1);
  assert.deepEqual(snapshotTree(checkoutRoot), beforeCheckout);

  const customData = path.join(temporary, 'checkout-data');
  const withDataRun = spawnSync(process.execPath, [path.join(checkoutRoot, 'scripts', 'setup.cjs')], {
    cwd: checkoutRoot,
    env: codexEnv(temporary, fakeNpm.binDir, {PLUGIN_DATA: customData}),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(withDataRun.status, 0, withDataRun.stderr);
  assert.deepEqual(snapshotTree(checkoutRoot), beforeCheckout, 'source checkout node_modules and .bin links remain untouched');
  validateProvision(path.join(customData, 'dependencies', info.lockDigest), info);
});

test('setup failure leaves no partial copy', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-failure-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const before = snapshotTree(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'fail');

  const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /^AgentGuard setup failed:/);
  assert.doesNotMatch(result.stderr, /\u2014|\u2013|--|Agent Guard/);

  const info = dependencyInfo(pluginRoot);
  const depsDir = path.join(dataRoot, 'dependencies');
  assert.equal(fs.existsSync(path.join(depsDir, info.lockDigest)), false);
  assert.deepEqual(fs.readdirSync(depsDir), [], 'temporary .setup-* directory was removed');
  assert.deepEqual(snapshotTree(pluginRoot), before, 'plugin folder (including leftover node_modules) was left untouched on failure');
});

test('setup is idempotent', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-idempotent-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');
  const env = codexEnv(temporary, fakeNpm.binDir);

  const first = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot, env, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fakeNpm.readCalls().length, 1);
  const savedBefore = snapshotTree(dataRoot);
  const pluginBefore = snapshotTree(pluginRoot);

  const second = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot, env, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stderr, '');
  assert.equal(fakeNpm.readCalls().length, 1, 'second run installs nothing and does not invoke npm again');
  assert.match(second.stdout, /already saved .* nothing was installed/);
  assert.match(second.stdout, new RegExp(NEXT_STEP_LINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.deepEqual(snapshotTree(dataRoot), savedBefore);
  assert.deepEqual(snapshotTree(pluginRoot), pluginBefore);
});

test('the saved copy loads', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-loads-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');

  const setupRes = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot, env: codexEnv(temporary, fakeNpm.binDir), encoding: 'utf8', timeout: 20000,
  });
  assert.equal(setupRes.status, 0, setupRes.stderr);
  assert.equal(fs.existsSync(path.join(pluginRoot, 'node_modules')), false);

  const probeScript = `
    const deps = require('./runtime/dependencies.cjs');
    const spend = deps.loadDependency('@agentguard-run/spend');
    const burn = deps.loadDependency('@agentguard-run/burn');
    const toolNames = deps.loadDependency('@agentguard-run/burn/tool-names');
    // shell-walk ships with Burn 0.7.7 and later; the runtime falls back without it.
    let shellWalk = null; try { shellWalk = deps.loadDependency('@agentguard-run/burn/shell-walk'); } catch (error) { if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error; shellWalk = 'not exported by this Burn'; }
    const notice = deps.missingDependenciesNotice();
    process.stdout.write(JSON.stringify({
      hasSpend: typeof spend.verifyChain === 'function',
      hasBurn: typeof burn.Gateway === 'function' || typeof burn.loadPolicy === 'function',
      hasToolNames: typeof toolNames.isLaunchTool === 'function',
      hasShellWalk: Boolean(shellWalk),
      notice,
    }));
  `;
  const probe = spawnSync(process.execPath, ['-e', probeScript], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir, {PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: dataRoot}),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), {
    hasSpend: true,
    hasBurn: true,
    hasToolNames: true,
    hasShellWalk: true,
    notice: null,
  });
});

test('setup refuses a data folder that is a symlink or owned by another user', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-bad-data-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const beforePlugin = snapshotTree(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');

  // 1. Data folder is a symlink to another real directory.
  const targetDir = path.join(temporary, 'symlink-target');
  fs.mkdirSync(targetDir, {mode: 0o700});
  fs.mkdirSync(path.dirname(dataRoot), {recursive: true});
  fs.symlinkSync(targetDir, dataRoot, 'dir');

  const symlinkRun = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(symlinkRun.status, 1);
  assert.match(symlinkRun.stderr, /AgentGuard setup failed:/);
  assert.deepEqual(fs.readdirSync(targetDir), [], 'nothing created inside symlink target');
  assert.deepEqual(snapshotTree(pluginRoot), beforePlugin);
  assert.equal(fakeNpm.readCalls().length, 0);

  // 2. Explicit PLUGIN_DATA is a dangling symlink.
  const danglingLink = path.join(temporary, 'dangling-data');
  fs.symlinkSync(path.join(temporary, 'does-not-exist'), danglingLink, 'dir');
  const danglingRun = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir, {PLUGIN_DATA: danglingLink}),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(danglingRun.status, 1);
  assert.deepEqual(snapshotTree(pluginRoot), beforePlugin);

  // 3. Data folder is owned by another user (tested via stand-in lstatSync uid mismatch, as non-root cannot chown).
  fs.unlinkSync(dataRoot);
  fs.mkdirSync(dataRoot, {mode: 0o700});
  const realLstat = fs.lstatSync;
  const foreignUid = (process.getuid ? process.getuid() : 1000) + 1;
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const stat = realLstat(target, options);
    if (stat && path.resolve(String(target)) === path.resolve(dataRoot)) {
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {uid: foreignUid});
    }
    return stat;
  });
  let stdoutText = '';
  assert.throws(() => setup({
    root: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    stdout: {write(chunk) { stdoutText += chunk; }},
    install: () => assert.fail('install must not run when data folder is owned by another user'),
  }), SetupError);
  t.mock.restoreAll();
  assert.equal(stdoutText, '');
  assert.deepEqual(fs.readdirSync(dataRoot), []);
  assert.deepEqual(snapshotTree(pluginRoot), beforePlugin);
});

test('setup with an explicit PLUGIN_DATA that differs from the derived folder never deletes node_modules', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-explicit-data-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const derivedData = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  const throwawayData = path.join(temporary, 'throwaway-data');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const beforePlugin = snapshotTree(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');

  const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir, {PLUGIN_DATA: throwawayData}),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(pluginRoot, 'node_modules')), true, 'node_modules in plugin root was preserved');
  assert.deepEqual(snapshotTree(pluginRoot), beforePlugin, 'plugin root is completely unchanged');
  assert.equal(fs.existsSync(derivedData), false, 'derived data folder was not touched');
  const info = dependencyInfo(pluginRoot);
  validateProvision(path.join(throwawayData, 'dependencies', info.lockDigest), info);
});

test('setup never deletes a node_modules that is a symlink', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-symlink-nm-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const derivedData = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);

  const outsideModules = path.join(temporary, 'outside-modules');
  fs.mkdirSync(outsideModules, {mode: 0o700});
  fs.writeFileSync(path.join(outsideModules, 'sentinel.txt'), 'must survive');
  fs.symlinkSync(outsideModules, path.join(pluginRoot, 'node_modules'), 'dir');
  const beforePlugin = snapshotTree(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');

  const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.lstatSync(path.join(pluginRoot, 'node_modules')).isSymbolicLink(), true, 'symlink node_modules was not deleted');
  assert.equal(fs.readFileSync(path.join(outsideModules, 'sentinel.txt'), 'utf8'), 'must survive');
  assert.deepEqual(snapshotTree(pluginRoot), beforePlugin);
  assert.doesNotMatch(result.stdout, /Removed leftover node_modules/);
  const info = dependencyInfo(pluginRoot);
  validateProvision(path.join(derivedData, 'dependencies', info.lockDigest), info);
});

test('setup rejects an install result that holds a symlink', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-reject-symlink-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const derivedData = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const beforePlugin = snapshotTree(pluginRoot);
  const fakeNpm = createFakeNpm(temporary, 'with-symlink');

  const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /symbolic link/);
  const info = dependencyInfo(pluginRoot);
  assert.equal(fs.existsSync(path.join(derivedData, 'dependencies', info.lockDigest)), false);
  assert.deepEqual(fs.readdirSync(path.join(derivedData, 'dependencies')), [], 'temporary .setup-* directory removed');
  assert.deepEqual(snapshotTree(pluginRoot), beforePlugin, 'leftover node_modules not deleted when setup rejected install');
});

test('after cleanup the hooks still load their dependencies', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-hooks-work-'));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const fakeNpm = createFakeNpm(temporary, 'ok');
  const hookEnv = codexEnv(temporary, fakeNpm.binDir, {
    PLUGIN_ROOT: pluginRoot,
    PLUGIN_DATA: dataRoot,
    AGENTGUARD_LICENSE_KEY: '',
  });
  t.after(() => {
    spawnSync(process.execPath, [path.join(pluginRoot, 'runtime', 'control.cjs'), 'stop'], {env: hookEnv, timeout: 5000});
    const tag = createHash('sha256').update(path.resolve(dataRoot)).digest('hex').slice(0, 24);
    fs.rmSync(path.join('/tmp', `ag-plugin-${process.getuid?.() ?? 'local'}-${tag}`), {recursive: true, force: true});
    fs.rmSync(temporary, {recursive: true, force: true});
  });

  // Run setup without PLUGIN_DATA so it derives dataRoot and cleans up pluginRoot/node_modules.
  const setupEnv = codexEnv(temporary, fakeNpm.binDir);
  const setupRes = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'setup.cjs')], {
    cwd: pluginRoot, env: setupEnv, encoding: 'utf8', timeout: 20000,
  });
  assert.equal(setupRes.status, 0, setupRes.stderr);
  assert.equal(fs.existsSync(path.join(pluginRoot, 'node_modules')), false);

  // Configure Free enforce policy with a denied tool so we prove a real policy decision (not fail-open!).
  fs.writeFileSync(path.join(dataRoot, 'policy.json'), JSON.stringify({
    version: 1,
    tenantId: 'synthetic-codex-setup',
    mode: 'enforce',
    maxCapability: 'data_write',
    deniedTools: ['^mcp__imanage__save_document$'],
    caps: [],
    toolRules: [],
    sessions: {},
  }), {mode: 0o600});

  const runHook = (hookRel, payload) => spawnSync(process.execPath, [path.join(pluginRoot, hookRel)], {
    cwd: pluginRoot,
    env: hookEnv,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 15000,
  });

  const denied = runHook('hooks/spend-gate.cjs', {
    hook_event_name: 'PreToolUse',
    session_id: 'codex-cleanup-session',
    tool_use_id: 'call-denied-1',
    tool_name: 'mcp__imanage__save_document',
    tool_input: {doc: 'SYNTHETIC_PRIVATE_DOC'},
  });
  assert.equal(denied.status, 0, denied.stderr);
  assert.equal(denied.stderr, '', 'hook decided cleanly without fail-open stderr');
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');

  const allowedCall = {
    hook_event_name: 'PreToolUse',
    session_id: 'codex-cleanup-session',
    tool_use_id: 'call-allowed-2',
    tool_name: 'mcp__imanage__get_document',
    tool_input: {doc: 'SYNTHETIC_PRIVATE_DOC'},
  };
  const allowed = runHook('hooks/spend-gate.cjs', allowedCall);
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stderr, '');
  assert.deepEqual(JSON.parse(allowed.stdout), {});

  const receipt = runHook('hooks/receipt.cjs', {
    ...allowedCall,
    hook_event_name: 'PostToolUse',
    tool_response: {ok: true},
    duration_ms: 4,
  });
  assert.equal(receipt.status, 0, receipt.stderr);
  assert.equal(receipt.stderr, '');

  for (const name of ['fail-open-pending.ndjson', 'hook-outcomes-pending.ndjson']) assert.equal(fs.existsSync(path.join(dataRoot, name)), false);
  const rows = fs.readFileSync(path.join(dataRoot, 'ledger', 'decisions.ndjson'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(r => r.decision.action), ['block', 'allow', 'allow']);
  assert.equal(rows.some(r => r.decision.plugin?.event === 'fail_open'), false);
});

// Synthetic minimal locked manifest and modules for the 1,000-case property test
// so real validateModules, createRequire, validateProvision and filesystem logic
// run 1,000+ times in ~1 second without copying multi-megabyte native binaries.
const SYNTHETIC_PKG = JSON.stringify({
  name: '@agentguard-run/codex-plugin',
  version: '0.7.14',
  scripts: {postinstall: 'node scripts/provision-dependencies.cjs'},
  dependencies: {
    '@agentguard-run/burn': '^0.7.5',
    '@agentguard-run/spend': '^0.22.0',
  },
}) + '\n';
const SYNTHETIC_LOCK = JSON.stringify({
  name: '@agentguard-run/codex-plugin',
  version: '0.7.14',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': {
      name: '@agentguard-run/codex-plugin',
      version: '0.7.14',
      dependencies: {
        '@agentguard-run/burn': '^0.7.5',
        '@agentguard-run/spend': '^0.22.0',
      },
    },
    'node_modules/@agentguard-run/burn': {
      version: '0.7.6',
      resolved: 'https://registry.npmjs.org/@agentguard-run/burn/-/burn-0.7.6.tgz',
      integrity: 'sha512-OnabL3QGQWzIcqjB0IBWnsxrVwdxJkj4hR7uE8SteQeq0S391kRjYm5b7WzwCVLAAYjvkz6ybtWyPadenuHh5A==',
    },
    'node_modules/@agentguard-run/spend': {
      version: '0.22.1',
      resolved: 'https://registry.npmjs.org/@agentguard-run/spend/-/spend-0.22.1.tgz',
      integrity: 'sha512-kiK7veFmb+pDC9qKhxNmMuvj1xltqdLWcTI5nksFZ7ehuocWRMnFHr8Rt2xbfKLhLIAIqfARIU1v3Sphi4kQTw==',
    },
  },
}) + '\n';

function writeSyntheticModules(modulesDir, {withSymlink = false} = {}) {
  for (const [pkgName, version] of [['@agentguard-run/burn', '0.7.6'], ['@agentguard-run/spend', '0.22.1']]) {
    const dir = path.join(modulesDir, ...pkgName.split('/'));
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({name: pkgName, version, main: 'index.js'}) + '\n');
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = {ok: true};\n');
  }
  if (withSymlink) {
    fs.mkdirSync(path.join(modulesDir, '.bin'), {recursive: true});
    fs.symlinkSync('../@agentguard-run/burn/index.js', path.join(modulesDir, '.bin', 'agentguard-burn'));
  }
}

function verifySetupIsolationCase(baseTemp, spec, runSetupImpl) {
  const sandbox = fs.mkdtempSync(path.join(baseTemp, 'case-'));
  try {
    const homeDir = path.join(sandbox, 'homes', spec.layoutKind === 'claude-home' ? '.claude' : spec.homeSegment);
    let pluginRoot;
    let derivedData = null;
    if (spec.layoutKind === 'codex-cache') {
      pluginRoot = path.join(homeDir, 'plugins', 'cache', spec.marketplace, 'agentguard', spec.version);
      derivedData = path.join(homeDir, 'plugins', 'data', `agentguard-${spec.marketplace}`);
      if (spec.precreateDataParent) fs.mkdirSync(path.dirname(derivedData), {recursive: true});
    } else if (spec.layoutKind === 'claude-home') {
      pluginRoot = path.join(homeDir, 'plugins', 'cache', spec.marketplace, 'agentguard', spec.version);
    } else if (spec.layoutKind === 'wrong-plugin-name') {
      pluginRoot = path.join(homeDir, 'plugins', 'cache', spec.marketplace, 'other-plugin', spec.version);
    } else if (spec.layoutKind === 'wrong-cache-segment') {
      pluginRoot = path.join(homeDir, 'plugins', 'store', spec.marketplace, 'agentguard', spec.version);
    } else if (spec.layoutKind === 'bad-marketplace') {
      pluginRoot = path.join(homeDir, 'plugins', 'cache', 'bad market', 'agentguard', spec.version);
    } else {
      pluginRoot = path.join(homeDir, 'src', 'agentguard-codex-plugin');
    }

    fs.mkdirSync(path.join(pluginRoot, 'scripts'), {recursive: true});
    fs.writeFileSync(path.join(pluginRoot, 'package.json'), SYNTHETIC_PKG);
    fs.writeFileSync(path.join(pluginRoot, 'package-lock.json'), SYNTHETIC_LOCK);
    fs.writeFileSync(path.join(pluginRoot, 'README.md'), 'installed readme\n');
    fs.writeFileSync(path.join(sandbox, 'sibling-note.txt'), 'untouched sibling\n');

    const externalTarget = path.join(sandbox, 'external-nm');
    if (spec.leftoverKind === 'real-dir') {
      writeSyntheticModules(path.join(pluginRoot, 'node_modules'), {withSymlink: true});
    } else if (spec.leftoverKind === 'symlink-dir') {
      fs.mkdirSync(externalTarget, {recursive: true});
      fs.writeFileSync(path.join(externalTarget, 'keep.txt'), 'keep\n');
      fs.symlinkSync(externalTarget, path.join(pluginRoot, 'node_modules'), 'dir');
    }

    const env = {HOME: sandbox};
    let activeData = null;
    if (spec.dataMode === 'derived') {
      activeData = derivedData;
    } else if (spec.dataMode === 'explicit-same') {
      activeData = derivedData ?? path.join(sandbox, 'explicit-data');
      env.PLUGIN_DATA = activeData;
    } else {
      activeData = path.join(sandbox, 'other-data', spec.otherSegment);
      env.PLUGIN_DATA = activeData;
    }

    if (spec.installOutcome === 'preexisting' && activeData) {
      const info = dependencyInfo(pluginRoot);
      const dest = path.join(activeData, 'dependencies', info.lockDigest);
      fs.mkdirSync(dest, {recursive: true, mode: 0o700});
      fs.chmodSync(activeData, 0o700);
      fs.chmodSync(path.join(activeData, 'dependencies'), 0o700);
      writeSyntheticModules(path.join(dest, 'node_modules'), {withSymlink: false});
      fs.writeFileSync(path.join(dest, 'package-lock.json'), info.lockBytes, {mode: 0o600});
      fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify({private: true, dependencies: info.dependencies}) + '\n', {mode: 0o600});
      fs.writeFileSync(path.join(dest, 'provision.json'), JSON.stringify({schema: 'agentguard.dependencies.v1', lockDigest: info.lockDigest, dependencies: info.dependencies}) + '\n', {mode: 0o600});
    }

    const before = snapshotTree(sandbox);
    let succeeded = false;
    try {
      runSetupImpl({
        root: pluginRoot,
        env,
        stdout: {write() {}},
        install(cwd) {
          if (spec.installOutcome === 'preexisting') {
            throw new Error('install must not be called when destination already validates');
          }
          if (spec.installOutcome === 'fail-install') {
            fs.mkdirSync(path.join(cwd, 'node_modules'), {recursive: true});
            fs.writeFileSync(path.join(cwd, 'node_modules', 'partial'), 'x');
            throw new SetupError('AgentGuard setup failed: simulated failure.');
          }
          writeSyntheticModules(path.join(cwd, 'node_modules'), {withSymlink: spec.installOutcome === 'fail-symlink'});
        },
      });
      succeeded = true;
    } catch {
      succeeded = false;
    }

    const expectedSuccess = Boolean(activeData) && (spec.installOutcome === 'succeed' || spec.installOutcome === 'preexisting');
    assert.equal(succeeded, expectedSuccess, `unexpected setup outcome for ${JSON.stringify(spec)}`);

    if (activeData) {
      const info = dependencyInfo(pluginRoot);
      const depsDir = path.join(activeData, 'dependencies');
      if (expectedSuccess) {
        validateProvision(path.join(depsDir, info.lockDigest), info);
        assert.equal(fs.readdirSync(depsDir).some(name => name.startsWith('.setup-')), false);
      } else if (fs.existsSync(depsDir)) {
        assert.deepEqual(fs.readdirSync(depsDir), [], 'failed setup must leave no partial or temporary copy');
      }
    }

    const after = snapshotTree(sandbox);
    const toRel = abs => path.relative(sandbox, abs).split(path.sep).join('/');
    const dataRel = activeData ? toRel(activeData) : null;
    const allowedDataAncestors = new Set();
    if (dataRel && activeData) {
      const parts = dataRel.split('/');
      for (let i = 1; i < parts.length; i++) allowedDataAncestors.add(parts.slice(0, i).join('/'));
    }
    const inData = rel => dataRel !== null && (rel === dataRel || rel.startsWith(`${dataRel}/`));

    const removalAllowed = expectedSuccess
      && derivedData !== null
      && activeData !== null
      && path.resolve(activeData) === path.resolve(derivedData)
      && spec.leftoverKind === 'real-dir';
    const leftoverRel = toRel(path.join(pluginRoot, 'node_modules'));
    const inRemovedLeftover = rel => removalAllowed && (rel === leftoverRel || rel.startsWith(`${leftoverRel}/`));

    for (const [rel, meta] of Object.entries(before)) {
      if (inData(rel)) continue;
      if (inRemovedLeftover(rel)) {
        assert.equal(Object.hasOwn(after, rel), false, `expected leftover removed: ${rel}`);
      } else {
        assert.deepEqual(after[rel], meta, `setup unexpectedly modified or deleted path outside data folder: ${rel}`);
      }
    }
    for (const [rel, meta] of Object.entries(after)) {
      if (inData(rel)) continue;
      if (!Object.hasOwn(before, rel)) {
        if (activeData && allowedDataAncestors.has(rel) && meta.type === 'dir') continue;
        throw new Error(`setup wrote outside the data folder: ${rel}`);
      }
    }
  } finally {
    fs.rmSync(sandbox, {recursive: true, force: true});
  }
}

test('setup never writes outside the data folder', t => {
  const baseTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-prop-'));
  t.after(() => fs.rmSync(baseTemp, {recursive: true, force: true}));

  const oddChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 _-\'()+,=@~'];
  const marketChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'];
  const versionChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-'];
  const alphaNumChars = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'];
  const oddSegmentArb = fc.array(fc.constantFrom(...oddChars), {minLength: 1, maxLength: 14})
    .map(chars => chars.join(''))
    .filter(s => s !== '.' && s !== '..' && s !== '.claude' && s.trim().length > 0);
  const marketplaceArb = fc.array(fc.constantFrom(...marketChars), {minLength: 1, maxLength: 16})
    .map(chars => chars.join(''));
  const versionArb = fc.tuple(
    fc.constantFrom(...alphaNumChars),
    fc.array(fc.constantFrom(...versionChars), {minLength: 0, maxLength: 15})
  ).map(([first, rest]) => first + rest.join(''));

  const specArb = fc.record({
    layoutKind: fc.constantFrom(
      'codex-cache', 'codex-cache', 'codex-cache',
      'source-checkout', 'wrong-plugin-name', 'wrong-cache-segment', 'claude-home', 'bad-marketplace'
    ),
    homeSegment: oddSegmentArb,
    otherSegment: oddSegmentArb,
    marketplace: marketplaceArb,
    version: versionArb,
    precreateDataParent: fc.boolean(),
    dataMode: fc.constantFrom('derived', 'explicit-same', 'explicit-other'),
    leftoverKind: fc.constantFrom('none', 'real-dir', 'symlink-dir'),
    installOutcome: fc.constantFrom('succeed', 'succeed', 'preexisting', 'fail-install', 'fail-symlink'),
  });

  fc.assert(fc.property(specArb, spec => {
    verifySetupIsolationCase(baseTemp, spec, setup);
  }), {numRuns: 1000});

  // Injected-bug proof: a variant that writes into the plugin folder MUST fail the property check.
  const buggyVariant = options => {
    const res = setup(options);
    fs.mkdirSync(path.join(options.root, 'node_modules', 'leaked'), {recursive: true});
    fs.writeFileSync(path.join(options.root, 'node_modules', 'leaked', 'bad.js'), '1\n');
    return res;
  };
  assert.throws(() => {
    fc.assert(fc.property(specArb, spec => {
      verifySetupIsolationCase(baseTemp, spec, buggyVariant);
    }), {numRuns: 100});
  }, error => /wrote outside the data folder|unexpectedly modified/.test(`${error.message}\n${error.cause?.message ?? ''}`));
});

test('postinstall in a Codex cache prints the setup command with its absolute path', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-postinstall-codex-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const codexHome = path.join(temporary, '.codex');
  const pluginRoot = path.join(codexHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataRoot = path.join(codexHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});

  const env = {...process.env, HOME: temporary, AGENTGUARD_HOME: path.join(temporary, 'ag-home')};
  for (const key of ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']) delete env[key];

  // The command is the last thing on the line, so copying to the end of the line still runs.
  const expectedLine = `Codex checks this folder against the copy you trusted. Run this now; it removes the node_modules folder npm just created here, so your hooks stay trusted: node ${shellQuote(path.join(fs.realpathSync(pluginRoot), 'scripts', 'setup.cjs'))}`;

  for (let runIndex = 0; runIndex < 2; runIndex++) {
    const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'provision-dependencies.cjs')], {
      cwd: pluginRoot,
      env,
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    const lines = result.stdout.trim().split('\n');
    assert.equal(lines.at(-1), expectedLine);
    assert.equal(fs.existsSync(path.join(pluginRoot, 'node_modules')), true, 'postinstall must not delete node_modules itself');
  }
  const info = dependencyInfo(pluginRoot);
  validateProvision(path.join(dataRoot, 'dependencies', info.lockDigest), info);
});

test('postinstall in a source checkout prints no such line', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-postinstall-source-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const checkoutRoot = path.join(temporary, 'checkout', 'agentguard-codex-plugin');
  populateInstalledPlugin(checkoutRoot, {withLeftoverModules: true});

  const baseEnv = {...process.env, HOME: temporary, AGENTGUARD_HOME: path.join(temporary, 'ag-home')};
  for (const key of ['PLUGIN_ROOT', 'PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']) delete baseEnv[key];

  // Without PLUGIN_DATA in a source checkout:
  const localOnly = spawnSync(process.execPath, [path.join(checkoutRoot, 'scripts', 'provision-dependencies.cjs')], {
    cwd: checkoutRoot,
    env: baseEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(localOnly.status, 0, localOnly.stderr);
  assert.doesNotMatch(localOnly.stdout, /setup\.cjs|Codex checks this folder/);

  // With explicit PLUGIN_DATA in a source checkout:
  const explicitData = path.join(temporary, 'source-data');
  const provisioned = spawnSync(process.execPath, [path.join(checkoutRoot, 'scripts', 'provision-dependencies.cjs')], {
    cwd: checkoutRoot,
    env: {...baseEnv, PLUGIN_DATA: explicitData},
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(provisioned.status, 0, provisioned.stderr);
  assert.doesNotMatch(provisioned.stdout, /setup\.cjs|Codex checks this folder/);
  let inProcessOut = '';
  provision({root: checkoutRoot, env: baseEnv, stdout: {write(chunk) { inProcessOut += chunk; }}});
  assert.doesNotMatch(inProcessOut, /setup\.cjs|Codex checks this folder/);
});

test('missingDependenciesNotice names setup.cjs quoted for /bin/sh in Codex', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-missing-codex-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const oddRoot = path.join(temporary, "Team O'Connor Space", 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  for (const name of ['runtime', 'hooks', 'config', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(sourceRoot, name), path.join(oddRoot, name), {recursive: true});
  }
  const data = path.join(temporary, 'codex-data');
  fs.mkdirSync(data, {mode: 0o700});
  const expectedSetupPath = path.join(oddRoot, 'scripts', 'setup.cjs');
  const expectedMessage = `AgentGuard can't start: its dependencies are missing. Run PLUGIN_DATA=${shellQuote(data)} node ${shellQuote(expectedSetupPath)} in your own terminal, then start a new session.`;

  assert.equal(missingDependenciesNotice({root: oddRoot, env: {PLUGIN_ROOT: oddRoot, PLUGIN_DATA: data}}), expectedMessage);
  assert.equal(shellQuote("/path/with 'quote'/scripts/setup.cjs"), "'/path/with '\\''quote'\\''/scripts/setup.cjs'");

  // Verify through real SessionStart hook subprocess in Codex, and verify /bin/sh parses the quoted path back verbatim.
  const preload = path.join(temporary, 'no-child.cjs');
  fs.writeFileSync(preload, "require('node:child_process').spawn = () => ({on() {}, unref() {}});");
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: temporary,
    AGENTGUARD_HOME: path.join(temporary, '.agentguard'),
    PLUGIN_ROOT: oddRoot,
    PLUGIN_DATA: data,
    AGENTGUARD_NOTIFY_SUPPRESS: '1',
    AGENTGUARD_NO_BEACON: '1',
    AGENTGUARD_TELEMETRY: '0',
  };
  const child = spawnSync(process.execPath, ['-r', preload, path.join(oddRoot, 'hooks', 'session-start.cjs')], {
    env,
    encoding: 'utf8',
    timeout: 10000,
    input: JSON.stringify({session_id: 'codex-missing-deps', hook_event_name: 'SessionStart', source: 'startup'}),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {systemMessage: expectedMessage});

  if (process.platform !== 'win32') {
    const shCheck = spawnSync('/bin/sh', ['-c', `printf '%s' ${shellQuote(expectedSetupPath)}`], {encoding: 'utf8'});
    assert.equal(shCheck.status, 0);
    assert.equal(shCheck.stdout, expectedSetupPath);
  }
});

test('missingDependenciesNotice keeps npm ci wording in Claude Code', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-missing-claude-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const claudeRoot = path.join(temporary, '.claude', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  for (const name of ['runtime', 'hooks', 'config', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(sourceRoot, name), path.join(claudeRoot, name), {recursive: true});
  }
  const data = path.join(temporary, 'claude-data');
  fs.mkdirSync(data, {mode: 0o700});
  const expectedMessage = `AgentGuard can't start: its dependencies are missing. Run npm ci in ${claudeRoot}, then start a new session.`;

  assert.equal(missingDependenciesNotice({root: claudeRoot, env: {CLAUDE_PLUGIN_ROOT: claudeRoot, CLAUDE_PLUGIN_DATA: data}}), expectedMessage);

  const preload = path.join(temporary, 'no-child.cjs');
  fs.writeFileSync(preload, "require('node:child_process').spawn = () => ({on() {}, unref() {}});");
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: temporary,
    AGENTGUARD_HOME: path.join(temporary, '.agentguard'),
    CLAUDE_PLUGIN_ROOT: claudeRoot,
    CLAUDE_PLUGIN_DATA: data,
    AGENTGUARD_NOTIFY_SUPPRESS: '1',
    AGENTGUARD_NO_BEACON: '1',
    AGENTGUARD_TELEMETRY: '0',
  };
  const child = spawnSync(process.execPath, ['-r', preload, path.join(claudeRoot, 'hooks', 'session-start.cjs')], {
    env,
    encoding: 'utf8',
    timeout: 10000,
    input: JSON.stringify({session_id: 'claude-missing-deps', hook_event_name: 'SessionStart', source: 'startup'}),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {systemMessage: expectedMessage});
});

test('get_status flags a link in the installed folder', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-status-link-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const pluginRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataDir = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});
  fs.symlinkSync('spend-gate.cjs', path.join(pluginRoot, 'hooks', 'linked-hook.cjs'));

  const reader = createReader({dataDir, pluginRoot, host: 'codex'});
  const status = await reader.call('get_status');
  const expectedSentence = "Codex will skip AgentGuard's hooks because the installed plugin folder holds something that is not a plain file or folder, such as a link. Remove it or reinstall the plugin, then review /hooks.";
  assert.deepEqual(status.pluginFolder, {
    changed: true,
    reason: 'unsupported_entry',
    warning: expectedSentence,
  });
  const rpc = await handleRpc({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'get_status', arguments: {}}}, reader);
  assert.equal(rpc.result.structuredContent.pluginFolder.warning, expectedSentence);
});

test('get_status flags node_modules', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-status-nm-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const pluginRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataDir = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});
  // Regular files only inside node_modules (no symlinks): still flagged because node_modules modifies installed contents.
  fs.mkdirSync(path.join(pluginRoot, 'node_modules', 'pkg'), {recursive: true});
  fs.writeFileSync(path.join(pluginRoot, 'node_modules', 'pkg', 'index.js'), 'module.exports = {};\n');
  assert.equal(hasAnySymlink(pluginRoot), false);

  const reader = createReader({dataDir, pluginRoot, host: 'codex'});
  const status = await reader.call('get_status');
  const expectedSentence = `Codex will skip or refuse AgentGuard's hooks because the installed plugin folder holds a node_modules folder. Run node ${shellQuote(path.join(pluginRoot, 'scripts', 'setup.cjs'))}, then review /hooks.`;
  assert.deepEqual(status.pluginFolder, {
    changed: true,
    reason: 'node_modules',
    warning: expectedSentence,
  });
});

test('get_status is quiet on a clean install', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-status-clean-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const pluginRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.14');
  const dataDir = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});

  const reader = createReader({dataDir, pluginRoot, host: 'codex'});
  const status = await reader.call('get_status');
  assert.deepEqual(status.pluginFolder, {
    changed: false,
    warning: null,
  });
  assert.doesNotMatch(JSON.stringify(status), /Codex will skip or refuse/);

  // Claude Code host never flags its own node_modules or emits a Codex folder field.
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const claudeReader = createReader({dataDir, pluginRoot, host: 'claude-code'});
  const claudeStatus = await claudeReader.call('get_status');
  assert.equal(claudeStatus.pluginFolder, undefined);
  assert.doesNotMatch(JSON.stringify(claudeStatus), /Codex will skip or refuse/);
});

test('the walk stops at its cap', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-status-cap-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const pluginRoot = path.join(temporary, 'plugin');
  const dataDir = path.join(temporary, 'data');
  fs.mkdirSync(pluginRoot, {recursive: true});
  fs.mkdirSync(dataDir, {recursive: true, mode: 0o700});

  // Create PLUGIN_WALK_CAP + 120 regular entries across sorted directories, and place
  // a symlink in z-last (beyond the 5,000 entry cap) so stopping at the cap is observable.
  assert.equal(PLUGIN_WALK_CAP, 5000);
  const bucketCount = 52;
  for (let b = 0; b < bucketCount; b++) {
    const dir = path.join(pluginRoot, `dir-${String(b).padStart(3, '0')}`);
    fs.mkdirSync(dir);
    for (let f = 0; f < 100; f++) {
      fs.writeFileSync(path.join(dir, `f-${String(f).padStart(3, '0')}.txt`), '');
    }
  }
  const beyondCapDir = path.join(pluginRoot, 'zzz-after-cap');
  fs.mkdirSync(beyondCapDir);
  fs.symlinkSync('missing-target', path.join(beyondCapDir, 'late-link'));

  const direct = inspectCodexPluginFolder(pluginRoot);
  assert.equal(direct.visited, PLUGIN_WALK_CAP);
  assert.equal(direct.capped, true);
  assert.equal(direct.changed, false);
  // A walk that stopped early says so; it never reads as a clean folder.
  assert.equal(direct.warning, 'AgentGuard checked only part of the installed plugin folder because it holds more entries than expected. If Codex reports changed plugin contents, reinstall the plugin, then review /hooks.');

  // Also verify through get_status and count actual fs.lstatSync calls inside pluginRoot.
  const realLstat = fs.lstatSync;
  let pluginLstats = 0;
  const resolvedPlugin = path.resolve(pluginRoot);
  t.mock.method(fs, 'lstatSync', (target, options) => {
    const str = path.resolve(String(target));
    if (str === resolvedPlugin || str.startsWith(resolvedPlugin + path.sep)) pluginLstats += 1;
    return realLstat(target, options);
  });
  const reader = createReader({dataDir, pluginRoot, host: 'codex'});
  const status = await reader.call('get_status');
  t.mock.restoreAll();
  assert.equal(pluginLstats, PLUGIN_WALK_CAP + 1, 'root lstat plus at most PLUGIN_WALK_CAP child entries');
  assert.deepEqual(status.pluginFolder, {
    changed: false,
    capped: true,
    warning: 'AgentGuard checked only part of the installed plugin folder because it holds more entries than expected. If Codex reports changed plugin contents, reinstall the plugin, then review /hooks.',
  });
});

test('setup.cjs is in the public sync list and the compat copy', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.files.includes('scripts/setup.cjs'), true);

  // The sync script lives only in the private source package; the public copy it produces has no such file.
  const syncPath = path.join(sourceRoot, 'scripts', 'sync-public.sh');
  if (fs.existsSync(syncPath)) {
    const syncScript = fs.readFileSync(syncPath, 'utf8');
    const syncLines = syncScript.split('\n').map(line => line.trim());
    assert.equal(syncLines.includes('scripts/setup.cjs'), true, 'scripts/setup.cjs is listed in sync-public.sh files.txt');
    assert.match(syncScript, /case "\$relative" in [^\n]*scripts\/setup\.cjs\)/, 'sync-public.sh maps scripts/setup.cjs into compat-files.txt');
  } else {
    assert.equal(fs.existsSync(path.join(sourceRoot, 'scripts', 'setup.cjs')), true, 'the public copy carries scripts/setup.cjs');
  }

  const compatFiles = expectedFiles();
  const setupBytes = fs.readFileSync(path.join(sourceRoot, 'scripts', 'setup.cjs'));
  assert.equal(compatFiles.has('scripts/setup.cjs'), true);
  assert.equal(compatFiles.get('scripts/setup.cjs').equals(setupBytes), true);
  const compatPkg = JSON.parse(compatFiles.get('package.json').toString('utf8'));
  assert.equal(compatPkg.files.includes('scripts/setup.cjs'), true);

  // When compat/ on disk has been regenerated, its copy equals scripts/setup.cjs too.
  const onDiskCompatSetup = path.join(compatDestination, 'scripts', 'setup.cjs');
  if (fs.existsSync(onDiskCompatSetup)) {
    assert.equal(fs.readFileSync(onDiskCompatSetup).equals(setupBytes), true);
  }
});

test('README Codex install uses setup.cjs and does not tell a Codex user to run npm ci in the plugin folder', () => {
  const readme = fs.readFileSync(path.join(sourceRoot, 'README.md'), 'utf8');

  // 1. Top Codex installation section: cd into installed version folder + node scripts/setup.cjs, no npm ci, and explains why.
  const codexTopMatch = readme.match(/## Install in Codex[^\n]*\n([\s\S]*?)\n## /);
  assert.ok(codexTopMatch, 'README has Codex install section');
  const codexTop = codexTopMatch[1];
  assert.match(codexTop, /\bcd\b[^\n]*node scripts\/setup\.cjs/);
  assert.doesNotMatch(codexTop, /\bnpm ci\b/);
  assert.match(codexTop, /Codex checks the installed folder's contents each time a hook runs/);

  // 2. Details -> Install section: does not tell a Codex user to run npm ci in the plugin folder.
  const detailsInstallMatch = readme.match(/### Install\n([\s\S]*?)\n#### Codex hook trust\n/);
  assert.ok(detailsInstallMatch, 'README has ### Install section');
  const detailsInstall = detailsInstallMatch[1];
  assert.match(detailsInstall, /In Codex and ChatGPT Work,[^\n]*\n[^\n]*`node scripts\/setup\.cjs`/);
  assert.doesNotMatch(detailsInstall, /In Codex[\s\S]*?run `npm ci`/);
  assert.doesNotMatch(detailsInstall, /explicit `npm ci` step/);
  assert.doesNotMatch(detailsInstall, /Keep npm lifecycle scripts enabled for the Codex step/);

  // 3. Codex hook trust section: pins trust to hook definition and installed folder contents, and names recovery via setup.cjs + /hooks.
  const trustMatch = readme.match(/#### Codex hook trust\n([\s\S]*?)\n#### /);
  assert.ok(trustMatch, 'README has #### Codex hook trust section');
  const trustSection = trustMatch[1];
  assert.doesNotMatch(trustSection, /Trust is pinned to each\s+definition's current hash/);
  assert.match(trustSection, /Codex pins trust to the hook\s+definition and to the contents of the installed plugin folder/);
  assert.match(trustSection, /plugin contents changed; hook approval required/);
  assert.match(trustSection, /modified or missing/);
  assert.match(trustSection, /setup\.cjs/);
  assert.match(trustSection, /review `\/hooks` again/);

  // 4. COMPATIBILITY.md template carries the dated Codex 0.179 check and names what was not checked (a signed-in session).
  const compatibilityText = expectedFiles().get('COMPATIBILITY.md').toString('utf8');
  assert.match(compatibilityText, /Codex 0\.179/);
  assert.match(compatibilityText, /Dec 26, 2026/);
  assert.match(compatibilityText, /signed-in session/);
  assert.match(compatibilityText, /Codex 0\.154\.0 skips hook loading for portable Agent Plugins manifests\./);
  assert.doesNotMatch(compatibilityText, /\u2014|\u2013|--|Agent Guard/);
});

// Review fixes, Dec 26 2026 (second reviewer's findings, each reproduced first).
test('get_status flags a part of the installed folder it cannot read', {skip: process.getuid && process.getuid() === 0}, async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-status-unreadable-'));
  const hidden = path.join(temporary, 'plugin', 'hidden');
  t.after(() => { try { fs.chmodSync(hidden, 0o700); } catch {} fs.rmSync(temporary, {recursive: true, force: true}); });
  fs.mkdirSync(path.join(hidden, 'node_modules'), {recursive: true});
  fs.chmodSync(hidden, 0o000);
  const result = inspectCodexPluginFolder(path.join(temporary, 'plugin'));
  assert.equal(result.changed, true);
  assert.equal(result.reason, 'unreadable');
  assert.match(result.warning, /cannot be read\. Fix its permissions or reinstall the plugin, then review \/hooks\.$/);
  assert.doesNotMatch(result.warning, /setup\.cjs/, 'the setup script cannot fix this, so the advice must not name it');
});

test('get_status advice for a link does not send the person to a script that cannot remove it', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-status-link-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  fs.mkdirSync(path.join(temporary, 'plugin'));
  fs.symlinkSync('/etc/hosts', path.join(temporary, 'plugin', 'stray'));
  const result = inspectCodexPluginFolder(path.join(temporary, 'plugin'));
  assert.equal(result.reason, 'unsupported_entry');
  assert.doesNotMatch(result.warning, /setup\.cjs/);
  assert.match(result.warning, /Remove it or reinstall the plugin/);
});

test('a path that holds an escape, a line break or a direction override is never printed as a command', () => {
  for (const bad of ['/tmp/p\x1b[2K', '/tmp/p\r', '/tmp/p\nq', '/tmp/ag\u202e/x', '/tmp/ag\u2028x', '/tmp/ag\u2066x']) {
    assert.equal(shellQuote(bad), null, JSON.stringify(bad));
    const notice = missingDependenciesNotice({host: 'codex', root: bad, env: {}});
    assert.equal(notice, "AgentGuard can't start: its dependencies are missing. Run scripts/setup.cjs from the installed plugin folder in your own terminal, then start a new session.");
    const status = inspectCodexPluginFolder(bad);
    assert.equal(status.warning, null);
  }
  assert.equal(shellQuote("/tmp/it's here"), "'/tmp/it'\\''s here'");
});

test('postinstall with a data folder other than Codex\'s own does not promise a cleanup setup will not do', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-postinstall-custom-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const pluginRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  populateInstalledPlugin(pluginRoot, {withLeftoverModules: true});
  const custom = path.join(temporary, 'custom-data');
  const env = {...process.env, HOME: temporary, AGENTGUARD_HOME: path.join(temporary, 'ag-home'), PLUGIN_DATA: custom};
  for (const key of ['PLUGIN_ROOT', 'CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA']) delete env[key];
  const result = spawnSync(process.execPath, [path.join(pluginRoot, 'scripts', 'provision-dependencies.cjs')], {cwd: pluginRoot, env, encoding: 'utf8', timeout: 20000});
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Delete the node_modules folder npm just created here, then review \/hooks in Codex\.\n$/);
  assert.doesNotMatch(result.stdout, /it removes the node_modules folder/);
  // And setup, given that same data folder, indeed leaves node_modules alone.
  const setupRun = setup({root: pluginRoot, env, stdout: {write() {}}, install: () => { throw new Error('nothing to install: the copy exists'); }});
  assert.equal(setupRun.removedLeftover, false);
  assert.equal(fs.existsSync(path.join(pluginRoot, 'node_modules')), true);
});

// Pass 2 fixes
test('setup checks for Node.js 22 or newer before touching disk', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-node-ver-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const pluginRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  const dataRoot = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(pluginRoot);
  const before = snapshotTree(pluginRoot);

  for (const bad of ['20.18.0', '18.19.1', '']) {
    let called = false;
    assert.throws(() => setup({
      root: pluginRoot,
      env: {HOME: temporary},
      nodeVersion: bad,
      stdout: {write() {}},
      install: () => { called = true; },
    }), error => {
      assert.ok(error instanceof SetupError);
      assert.match(error.message, /^AgentGuard setup failed: Node\.js 22 or newer is required/);
      assert.doesNotMatch(error.message, /[\u2013\u2014]|--|Agent Guard/);
      return true;
    });
    assert.equal(called, false);
    assert.equal(fs.existsSync(dataRoot), false, 'old Node version must not create data directory');
    assert.deepEqual(snapshotTree(pluginRoot), before);
  }

  let installed = false;
  const ok = setup({
    root: pluginRoot,
    env: {HOME: temporary},
    nodeVersion: '22.0.0',
    stdout: {write() {}},
    install: cwd => {
      installed = true;
      copyRegularModules(path.join(pluginRoot, 'package-lock.json'), path.join(cwd, 'node_modules'));
    },
  });
  assert.equal(installed, true);
  assert.equal(ok.alreadySaved, false);
});

test('setup names exact folders on folder errors, adds outside-Codex hint under CODEX_THREAD_ID, and classifies npm stderr causes without leaking raw stderr', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-errors-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));

  // 1. Outside Codex cache without PLUGIN_DATA names pluginRoot; CODEX_THREAD_ID adds outside-Codex hint.
  const outsideRoot = path.join(temporary, 'outside', 'agentguard');
  populateInstalledPlugin(outsideRoot);
  assert.throws(() => setup({root: outsideRoot, env: {HOME: temporary}, stdout: {write() {}}}), error => {
    assert.ok(error.message.includes(outsideRoot), error.message);
    assert.equal(error.message.includes(CODEX_SHELL_HINT), false);
    return true;
  });
  assert.throws(() => setup({root: outsideRoot, env: {HOME: temporary, CODEX_THREAD_ID: 'thread-1'}, stdout: {write() {}}}), error => {
    assert.ok(error.message.includes(outsideRoot), error.message);
    assert.ok(error.message.endsWith(CODEX_SHELL_HINT), error.message);
    return true;
  });

  // 2. Corrupt/incomplete digest folder names exact destination path.
  const cacheRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  const cacheData = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(cacheRoot);
  const info = dependencyInfo(cacheRoot);
  const badDest = path.join(cacheData, 'dependencies', info.lockDigest);
  fs.mkdirSync(badDest, {recursive: true, mode: 0o700});
  fs.chmodSync(cacheData, 0o700);
  fs.chmodSync(path.join(cacheData, 'dependencies'), 0o700);
  fs.writeFileSync(path.join(badDest, 'provision.json'), '{broken', {mode: 0o600});
  assert.throws(() => setup({root: cacheRoot, env: {HOME: temporary}, stdout: {write() {}}}), error => {
    assert.ok(error.message.includes(badDest), error.message);
    assert.match(error.message, /Remove .* and run setup again\./);
    return true;
  });
  fs.rmSync(cacheData, {recursive: true, force: true});

  // 3. Symlink data folder names exact data path.
  const linkTarget = path.join(temporary, 'link-target');
  fs.mkdirSync(linkTarget, {mode: 0o700});
  fs.mkdirSync(path.dirname(cacheData), {recursive: true});
  fs.symlinkSync(linkTarget, cacheData, 'dir');
  assert.throws(() => setup({root: cacheRoot, env: {HOME: temporary}, stdout: {write() {}}}), error => {
    assert.ok(error.message.includes(cacheData), error.message);
    return true;
  });
  fs.unlinkSync(cacheData);

  // 4. npm stderr classification names likely cause first and never prints raw stderr.
  const SECRET_STDERR = 'RAW_STDERR_SECRET_991';
  const cases = [
    ['npm error code ENOTFOUND\n' + SECRET_STDERR, /network/i],
    ['npm error code EACCES\n' + SECRET_STDERR, /permissions/i],
    ['npm error code ENOSPC\n' + SECRET_STDERR, /disk space/i],
    ['npm error unexpected\n' + SECRET_STDERR, /Check your network connection/],
  ];
  for (const [stderrText, expectedPattern] of cases) {
    const msg = npmFailureMessage(stderrText);
    assert.match(msg, expectedPattern, stderrText);
    assert.equal(msg.includes(SECRET_STDERR), false, 'raw npm stderr must never be echoed');
    assert.doesNotMatch(msg, /[\u2013\u2014]|--|Agent Guard/);
  }

  // 5. Real CLI subprocess with failing fake npm and CODEX_THREAD_ID.
  const failBin = path.join(temporary, 'fail-npm-bin');
  fs.mkdirSync(failBin, {mode: 0o700});
  fs.writeFileSync(path.join(failBin, 'npm'), `#!/bin/sh\necho "npm error code ENOTFOUND ${SECRET_STDERR}" >&2\nexit 1\n`, {mode: 0o700});
  const cliFail = spawnSync(process.execPath, [path.join(cacheRoot, 'scripts', 'setup.cjs')], {
    cwd: cacheRoot,
    env: codexEnv(temporary, failBin, {CODEX_THREAD_ID: 'codex-shell-1'}),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(cliFail.status, 1);
  assert.match(cliFail.stderr, /network/i);
  assert.ok(cliFail.stderr.includes(CODEX_SHELL_HINT), cliFail.stderr);
  assert.equal(cliFail.stderr.includes(SECRET_STDERR), false);
});

test('MCP launchers print the missingDependenciesNotice setup command on stderr when dependencies are missing', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mcp-missing-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));

  // 1. Legacy MCP in Codex cache without provisioned dependencies.
  const cacheRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  for (const name of ['runtime', 'hooks', 'config', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(sourceRoot, name), path.join(cacheRoot, name), {recursive: true});
  }
  const cacheEnv = codexEnv(temporary, '/usr/bin');
  const expectedCacheNotice = missingDependenciesNotice({root: cacheRoot, env: cacheEnv, host: 'codex'});
  assert.match(expectedCacheNotice, /scripts\/setup\.cjs/);

  const legacyCache = spawnSync(process.execPath, [path.join(cacheRoot, 'runtime', 'mcp-legacy.cjs')], {
    cwd: cacheRoot, env: cacheEnv, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(legacyCache.status, 1);
  assert.equal(legacyCache.stdout, '');
  assert.equal(legacyCache.stderr.trim(), expectedCacheNotice);

  // 2. Legacy MCP with explicit custom PLUGIN_DATA includes PLUGIN_DATA in the setup command.
  const customData = path.join(temporary, 'custom-mcp-data');
  const customEnv = codexEnv(temporary, '/usr/bin', {PLUGIN_DATA: customData});
  const expectedCustomNotice = missingDependenciesNotice({root: cacheRoot, env: customEnv, host: 'codex'});
  assert.ok(expectedCustomNotice.includes(`PLUGIN_DATA=${shellQuote(customData)}`), expectedCustomNotice);
  const legacyCustom = spawnSync(process.execPath, [path.join(cacheRoot, 'runtime', 'mcp-legacy.cjs')], {
    cwd: cacheRoot, env: customEnv, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(legacyCustom.status, 1);
  assert.equal(legacyCustom.stdout, '');
  assert.equal(legacyCustom.stderr.trim(), expectedCustomNotice);

  // 3. Legacy MCP outside Codex cache without PLUGIN_DATA keeps the cache/data configuration error.
  const outsideRoot = path.join(temporary, 'outside-mcp');
  for (const name of ['runtime', 'hooks', 'config', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(sourceRoot, name), path.join(outsideRoot, name), {recursive: true});
  }
  const legacyOutside = spawnSync(process.execPath, [path.join(outsideRoot, 'runtime', 'mcp-legacy.cjs')], {
    cwd: outsideRoot, env: cacheEnv, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(legacyOutside.status, 1);
  assert.match(legacyOutside.stderr, /valid cache\/data configuration/);

  // 4. Portable runtime/mcp.cjs launched directly with missing dependencies prints missingDependenciesNotice.
  const portableCodex = spawnSync(process.execPath, [path.join(cacheRoot, 'runtime', 'mcp.cjs')], {
    cwd: cacheRoot, env: customEnv, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(portableCodex.status, 1);
  assert.equal(portableCodex.stdout, '');
  assert.equal(portableCodex.stderr.trim(), expectedCustomNotice);

  const claudeEnv = codexEnv(temporary, '/usr/bin', {CLAUDE_PLUGIN_ROOT: cacheRoot, CLAUDE_PLUGIN_DATA: customData});
  const portableClaude = spawnSync(process.execPath, [path.join(cacheRoot, 'runtime', 'mcp.cjs')], {
    cwd: cacheRoot, env: claudeEnv, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(portableClaude.status, 1);
  assert.equal(portableClaude.stdout, '');
  assert.equal(portableClaude.stderr.trim(), missingDependenciesNotice({root: cacheRoot, env: claudeEnv}));
});

test('a Claude Code folder under .claude-work is never treated as a Codex cache by setup.cjs, postinstall or get_status, while a Codex layout with .codex-plugin still is', async t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-claude-work-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));

  // 1. Claude Code install under ~/.claude-work with .claude-plugin and no .codex-plugin.
  const claudeWorkHome = path.join(temporary, '.claude-work');
  const claudeWorkRoot = path.join(claudeWorkHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  for (const name of ['runtime', 'hooks', 'config', 'scripts', '.claude-plugin', 'package.json', 'package-lock.json']) {
    fs.cpSync(path.join(sourceRoot, name), path.join(claudeWorkRoot, name), {recursive: true});
  }
  copyRegularModules(path.join(claudeWorkRoot, 'package-lock.json'), path.join(claudeWorkRoot, 'node_modules'));
  const beforeClaude = snapshotTree(claudeWorkRoot);
  const plainEnv = codexEnv(temporary, '/usr/bin');

  assert.equal(codexCacheDataDirectory(claudeWorkRoot, plainEnv), null);
  assert.equal(resolveCodexPluginRoot({}, {...plainEnv, PLUGIN_ROOT: claudeWorkRoot}), null);

  // Also test CLAUDE_CONFIG_DIR check even if .claude-plugin were absent.
  const claudeConfigOnlyRoot = path.join(temporary, '.claude-alt', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  fs.mkdirSync(claudeConfigOnlyRoot, {recursive: true});
  assert.equal(codexCacheDataDirectory(claudeConfigOnlyRoot, {...plainEnv, CLAUDE_CONFIG_DIR: path.join(temporary, '.claude-alt')}), null);

  // setup.cjs refuses immediately with exact Claude message and deletes/installs nothing.
  for (const extraEnv of [{}, {CLAUDE_CONFIG_DIR: claudeWorkHome}, {CLAUDE_PLUGIN_DATA: path.join(temporary, 'claude-data')}]) {
    const res = spawnSync(process.execPath, [path.join(claudeWorkRoot, 'scripts', 'setup.cjs')], {
      cwd: claudeWorkRoot,
      env: codexEnv(temporary, '/usr/bin', extraEnv),
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 1);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr.trim(), CLAUDE_SETUP_ERROR);
    assert.deepEqual(snapshotTree(claudeWorkRoot), beforeClaude);
    assert.equal(fs.existsSync(path.join(claudeWorkHome, 'plugins', 'data')), false);
  }

  // postinstall prints no Codex cache notice on .claude-work (even without CLAUDE_PLUGIN_DATA set).
  let postinstallPlainOut = '';
  provision({
    root: claudeWorkRoot,
    env: plainEnv,
    stdout: {write(chunk) { postinstallPlainOut += chunk; }},
  });
  assert.doesNotMatch(postinstallPlainOut, /Codex checks this folder|setup\.cjs/);

  let postinstallConfigOut = '';
  provision({
    root: claudeWorkRoot,
    env: {...plainEnv, CLAUDE_CONFIG_DIR: claudeWorkHome},
    stdout: {write(chunk) { postinstallConfigOut += chunk; }},
  });
  assert.doesNotMatch(postinstallConfigOut, /Codex checks this folder|setup\.cjs/);

  // get_status omits pluginFolder on .claude-work (no false warning about Claude Code's node_modules).
  const claudeStatusData = path.join(temporary, 'claude-status-data');
  fs.mkdirSync(claudeStatusData, {mode: 0o700});
  const claudeReader = createReader({dataDir: claudeStatusData, env: {...plainEnv, PLUGIN_ROOT: claudeWorkRoot}});
  assert.equal((await claudeReader.call('get_status')).pluginFolder, undefined);

  // 2. Real Codex layout under a custom CODEX_HOME with .codex-plugin still counts as a Codex cache.
  const codexCustomHome = path.join(temporary, '.codex-custom');
  const codexCustomRoot = path.join(codexCustomHome, 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  const codexCustomData = path.join(codexCustomHome, 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(codexCustomRoot);
  assert.equal(codexCacheDataDirectory(codexCustomRoot, plainEnv), codexCustomData);
  assert.equal(resolveCodexPluginRoot({}, {...plainEnv, PLUGIN_ROOT: codexCustomRoot}), codexCustomRoot);
  const fakeNpm = createFakeNpm(temporary, 'ok');
  const codexRes = spawnSync(process.execPath, [path.join(codexCustomRoot, 'scripts', 'setup.cjs')], {
    cwd: codexCustomRoot,
    env: codexEnv(temporary, fakeNpm.binDir),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(codexRes.status, 0, codexRes.stderr);
  assert.ok(codexRes.stdout.includes(NEXT_STEP_LINE), codexRes.stdout);
});

test('setupCommand includes PLUGIN_DATA for managed and custom data folders and omits it for the derived Codex cache folder', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-setup-cmd-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));

  // 1. Real Codex cache with derived data folder -> no PLUGIN_DATA prefix.
  const cacheRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  const derivedData = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(cacheRoot);
  assert.equal(setupCommand(cacheRoot, {data: derivedData, env: {HOME: temporary}}), `node ${shellQuote(path.join(cacheRoot, 'scripts', 'setup.cjs'))}`);

  // 2. Codex cache with custom PLUGIN_DATA -> includes PLUGIN_DATA prefix.
  const customData = path.join(temporary, 'custom data dir');
  assert.equal(
    setupCommand(cacheRoot, {data: customData, env: {HOME: temporary}}),
    `PLUGIN_DATA=${shellQuote(customData)} node ${shellQuote(path.join(cacheRoot, 'scripts', 'setup.cjs'))}`
  );

  // 3. Managed install outside Codex cache -> includes PLUGIN_DATA prefix and works when pasted into /bin/sh.
  const managedRoot = path.join(temporary, 'Library', 'AgentGuard', 'plugin');
  const managedData = path.join(temporary, 'firm-data');
  populateInstalledPlugin(managedRoot);
  const notice = missingDependenciesNotice({root: managedRoot, env: {PLUGIN_ROOT: managedRoot, PLUGIN_DATA: managedData}});
  const expectedCmd = `PLUGIN_DATA=${shellQuote(managedData)} node ${shellQuote(path.join(managedRoot, 'scripts', 'setup.cjs'))}`;
  assert.equal(notice, `AgentGuard can't start: its dependencies are missing. Run ${expectedCmd} in your own terminal, then start a new session.`);

  const fakeNpm = createFakeNpm(temporary, 'ok');
  const otherDir = path.join(temporary, 'elsewhere');
  fs.mkdirSync(otherDir);
  const pasted = spawnSync('/bin/sh', ['-c', expectedCmd], {
    cwd: otherDir,
    env: {PATH: `${fakeNpm.binDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`, HOME: temporary},
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(pasted.status, 0, pasted.stderr);
  assert.ok(pasted.stdout.includes(EXPLICIT_DATA_NEXT_STEP_LINE), pasted.stdout);
  assert.equal(pasted.stdout.includes('/hooks'), false);
  const info = dependencyInfo(managedRoot);
  validateProvision(path.join(managedData, 'dependencies', info.lockDigest), info);

  // 4. Failure case: control character in data folder yields null and prints plain-words fallback.
  assert.equal(setupCommand(managedRoot, {data: '/tmp/bad\ndata', env: {}}), null);
  assert.equal(
    missingDependenciesNotice({root: managedRoot, env: {PLUGIN_ROOT: managedRoot, PLUGIN_DATA: '/tmp/bad\ndata'}}),
    "AgentGuard can't start: its dependencies are missing. Run scripts/setup.cjs from the installed plugin folder in your own terminal, then start a new session."
  );
});

test('get_status checks pluginFolder only for a real Codex cache and setup prints the explicit PLUGIN_DATA next step outside it', async t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-managed-status-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));

  // 1. Managed install with node_modules: get_status must NOT warn about pluginFolder.
  const managedRoot = path.join(temporary, 'managed', 'plugin');
  const managedData = path.join(temporary, 'managed-data');
  populateInstalledPlugin(managedRoot, {withLeftoverModules: true});
  fs.mkdirSync(managedData, {mode: 0o700});
  const managedEnv = codexEnv(temporary, '/usr/bin', {PLUGIN_ROOT: managedRoot, PLUGIN_DATA: managedData});
  assert.equal(resolveCodexPluginRoot({}, managedEnv), null);
  const managedStatus = await createReader({dataDir: managedData, env: managedEnv}).call('get_status');
  assert.equal(managedStatus.pluginFolder, undefined);

  // 2. Real Codex cache install with node_modules: get_status DOES warn about node_modules.
  const cacheRoot = path.join(temporary, '.codex', 'plugins', 'cache', 'agentguard', 'agentguard', '0.7.15');
  const cacheData = path.join(temporary, '.codex', 'plugins', 'data', 'agentguard-agentguard');
  populateInstalledPlugin(cacheRoot, {withLeftoverModules: true});
  fs.mkdirSync(cacheData, {recursive: true, mode: 0o700});
  const cacheEnv = codexEnv(temporary, '/usr/bin', {PLUGIN_ROOT: cacheRoot, PLUGIN_DATA: cacheData});
  assert.equal(resolveCodexPluginRoot({}, cacheEnv), cacheRoot);
  const cacheStatus = await createReader({dataDir: cacheData, env: cacheEnv}).call('get_status');
  assert.equal(cacheStatus.pluginFolder.changed, true);
  assert.equal(cacheStatus.pluginFolder.reason, 'node_modules');

  // 3. setup.cjs prints EXPLICIT_DATA_NEXT_STEP_LINE (never /hooks) when using an explicit non-derived PLUGIN_DATA.
  const fakeNpm = createFakeNpm(temporary, 'ok');
  const customData = path.join(temporary, 'explicit-other-data');
  const customRun = spawnSync(process.execPath, [path.join(cacheRoot, 'scripts', 'setup.cjs')], {
    cwd: cacheRoot,
    env: codexEnv(temporary, fakeNpm.binDir, {PLUGIN_DATA: customData}),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(customRun.status, 0, customRun.stderr);
  assert.equal(customRun.stdout.trim().split('\n').at(-1), EXPLICIT_DATA_NEXT_STEP_LINE);
  assert.equal(customRun.stdout.includes('/hooks'), false);
});

test('loadDependency caches the validated resolver per process and validates a second plugin root separately', t => {
  const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-dep-cache-')));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));

  const makeRoot = (name, marker, {badSpendVersion = false} = {}) => {
    const dir = path.join(temporary, name);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(path.join(dir, 'package.json'), SYNTHETIC_PKG);
    fs.writeFileSync(path.join(dir, 'package-lock.json'), SYNTHETIC_LOCK);
    const burnDir = path.join(dir, 'node_modules', '@agentguard-run', 'burn');
    const spendDir = path.join(dir, 'node_modules', '@agentguard-run', 'spend');
    fs.mkdirSync(burnDir, {recursive: true});
    fs.mkdirSync(spendDir, {recursive: true});
    fs.writeFileSync(path.join(burnDir, 'package.json'), JSON.stringify({
      name: '@agentguard-run/burn', version: '0.7.6', main: 'index.js',
      exports: {'.': './index.js', './tool-names': './tool-names.js'},
    }) + '\n');
    fs.writeFileSync(path.join(burnDir, 'index.js'), `module.exports = {marker: ${JSON.stringify(marker + ':burn')}};\n`);
    fs.writeFileSync(path.join(burnDir, 'tool-names.js'), `module.exports = {marker: ${JSON.stringify(marker + ':tool-names')}};\n`);
    fs.writeFileSync(path.join(spendDir, 'package.json'), JSON.stringify({
      name: '@agentguard-run/spend', version: badSpendVersion ? '9.9.9' : '0.22.1', main: 'index.js',
    }) + '\n');
    fs.writeFileSync(path.join(spendDir, 'index.js'), `module.exports = {marker: ${JSON.stringify(marker + ':spend')}};\n`);
    return dir;
  };

  const rootA = makeRoot('plugin-a', 'A');
  const rootB = makeRoot('plugin-b', 'B');
  const rootBad = makeRoot('plugin-bad', 'BAD', {badSpendVersion: true});
  const lockA = path.join(rootA, 'package-lock.json');
  const lockB = path.join(rootB, 'package-lock.json');
  const env = {PLUGIN_DATA: path.join(temporary, 'data')};

  const realReadFileSync = fs.readFileSync;
  let readsA = 0, readsB = 0;
  t.mock.method(fs, 'readFileSync', (target, options) => {
    const resolved = path.resolve(String(target));
    if (resolved === lockA) readsA++;
    if (resolved === lockB) readsB++;
    return realReadFileSync(target, options);
  });

  // Three distinct loadDependency calls on rootA read its lockfile only once.
  assert.equal(loadDependency('@agentguard-run/spend', {root: rootA, env}).marker, 'A:spend');
  assert.equal(loadDependency('@agentguard-run/burn', {root: rootA, env}).marker, 'A:burn');
  assert.equal(loadDependency('@agentguard-run/burn/tool-names', {root: rootA, env}).marker, 'A:tool-names');
  assert.equal(readsA, 1);

  // A second plugin root in the same process is validated separately.
  assert.equal(loadDependency('@agentguard-run/spend', {root: rootB, env}).marker, 'B:spend');
  assert.equal(readsB, 1);
  assert.equal(readsA, 1);

  // Failure case: a broken third plugin root in the same process is still rejected.
  assert.throws(() => loadDependency('@agentguard-run/spend', {root: rootBad, env}), /version differs/);
  t.mock.restoreAll();

  // Real default 1-argument loadDependency path in a fresh process: 3 calls -> 1 lockfile read.
  const child = spawnSync(process.execPath, ['-e', `
    const fs = require('node:fs');
    const path = require('node:path');
    const lock = path.resolve('package-lock.json');
    const real = fs.readFileSync;
    let count = 0;
    fs.readFileSync = function (target, opts) {
      if (path.resolve(String(target)) === lock) count++;
      return real.apply(fs, arguments);
    };
    const deps = require('./runtime/dependencies.cjs');
    deps.loadDependency('@agentguard-run/spend');
    deps.loadDependency('@agentguard-run/burn');
    deps.loadDependency('@agentguard-run/burn/tool-names');
    process.stdout.write(String(count));
  `], {cwd: sourceRoot, encoding: 'utf8', timeout: 15000});
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, '1');
});

// Third check, Dec 26 2026.
test('setup in a source checkout with no data folder says what it needs, not that it is a Claude Code install', () => {
  assert.throws(() => setup({root: sourceRoot, env: {}, stdout: {write() {}}, install: () => { throw new Error('must not install'); }}),
    error => /outside the Codex plugin cache and PLUGIN_DATA is not set/.test(error.message) && !/only for Codex/.test(error.message));
});
