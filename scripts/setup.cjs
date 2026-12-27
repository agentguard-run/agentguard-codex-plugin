#!/usr/bin/env node
'use strict';
// Codex dependency setup. Installs locked registry packages directly into the
// plugin data folder so the installed plugin folder stays byte-for-byte as
// Codex installed and fingerprinted it.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {dependencyInfo, durableDataDirectory, codexCacheDataDirectory, validateProvision} = require('../runtime/dependencies.cjs');
const {hostContext} = require('../runtime/common.cjs');
const {privateDirectory, writeManifests, finalizeProvision} = require('./provision-dependencies.cjs');
const defaultRoot = path.resolve(__dirname, '..');

// Every package in the lockfile is installed, the test-only ones included: the
// saved copy is then the same set the validator checks against the lockfile,
// and the same set earlier versions saved under this lock digest.
const NPM_ARGS = Object.freeze(['ci', '--no-audit', '--no-fund', '--bin-links=false', '--ignore-scripts']);
const NEXT_STEP_LINE = 'Start a new Codex session, open /hooks and trust the AgentGuard hooks. After any plugin update, run this again and review /hooks again.';

class SetupError extends Error {}

function assertRegularTree(directory) {
  let rootStat;
  try { rootStat = fs.lstatSync(directory); } catch {
    throw new SetupError('AgentGuard setup failed: npm finished without creating a node_modules folder. Check your npm configuration and run setup again.');
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new SetupError('AgentGuard setup failed: installed dependencies must be regular directories and files, never symbolic links.');
  }
  const stack = [directory];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) {
        throw new SetupError('AgentGuard setup failed: installed dependencies contain a symbolic link, which is not allowed. Check your npm configuration and run setup again.');
      }
      if (stat.isDirectory()) stack.push(full);
      else if (!stat.isFile()) {
        throw new SetupError('AgentGuard setup failed: installed dependencies contain an unsupported file type. Check your filesystem and npm configuration.');
      }
    }
  }
}

function installManifest(pluginRoot, info) {
  let dev;
  try { dev = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'package.json'), 'utf8')).devDependencies; } catch { dev = undefined; }
  const plain = dev && typeof dev === 'object' && !Array.isArray(dev)
    && Object.entries(dev).every(([name, range]) => typeof name === 'string' && typeof range === 'string');
  return {private: true, dependencies: info.dependencies, ...(plain && Object.keys(dev).length ? {devDependencies: dev} : {})};
}

function defaultInstall(temporary, env) {
  const childEnv = {...env};
  for (const key of ['npm_config_global', 'NPM_CONFIG_GLOBAL', 'npm_config_prefix', 'NPM_CONFIG_PREFIX']) {
    delete childEnv[key];
  }
  const command = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const result = spawnSync(command, [...NPM_ARGS], {
    cwd: temporary,
    env: childEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: process.platform === 'win32',
  });
  if (result.error || result.status !== 0) {
    const missingNpm = result.error && result.error.code === 'ENOENT';
    throw new SetupError(missingNpm
      ? 'AgentGuard setup failed: npm was not found on PATH. Install Node.js 22 with npm, check your PATH and run setup again.'
      : 'AgentGuard setup failed: npm could not install the locked dependencies. Check your network connection to registry.npmjs.org, npm cache permissions, unchanged package-lock.json and free disk space.');
  }
}

function maybeRemoveCodexLeftoverModules({pluginRoot, data, derivedData, info, env}) {
  if (!derivedData || path.resolve(data) !== path.resolve(derivedData)) return false;
  let rootStat;
  try { rootStat = fs.lstatSync(pluginRoot); } catch { return false; }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
  let realDerivedData, realData;
  try {
    realDerivedData = codexCacheDataDirectory(fs.realpathSync(pluginRoot), env);
    realData = fs.realpathSync(data);
  } catch { return false; }
  if (!realDerivedData || path.resolve(realData) !== path.resolve(realDerivedData)) return false;
  const localModules = path.join(pluginRoot, 'node_modules');
  let localStat;
  try { localStat = fs.lstatSync(localModules); } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!localStat.isDirectory() || localStat.isSymbolicLink() || (process.getuid && localStat.uid !== process.getuid())) {
    return false;
  }
  validateProvision(path.join(derivedData, 'dependencies', info.lockDigest), info);
  fs.rmSync(localModules, {recursive: true, force: false});
  return true;
}

function setup(options = {}) {
  const pluginRoot = path.resolve(options.root ?? defaultRoot);
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const explicitData = hostContext(env).data;
  const derivedData = codexCacheDataDirectory(pluginRoot, env);
  if (!explicitData && !derivedData) {
    throw new SetupError('AgentGuard setup failed: this folder is outside the Codex plugin cache and PLUGIN_DATA is not set. Run this script inside the installed Codex plugin version folder, or set PLUGIN_DATA to a private directory owned by you.');
  }
  const data = durableDataDirectory(pluginRoot, env);
  if (derivedData && path.resolve(data) === path.resolve(derivedData)) {
    let parentStat = null;
    try { parentStat = fs.lstatSync(path.dirname(derivedData)); } catch (error) {
      if (error.code !== 'ENOENT') throw new SetupError('AgentGuard setup failed: the plugin data folder could not be checked. Check permissions on your Codex plugins directory.');
    }
    if (parentStat && (!parentStat.isDirectory() || parentStat.isSymbolicLink() || (process.getuid && parentStat.uid !== process.getuid()))) {
      throw new SetupError('AgentGuard setup failed: the Codex plugins data folder must be a regular directory owned by you, never a symbolic link.');
    }
  }
  let info;
  try { info = dependencyInfo(pluginRoot); } catch {
    throw new SetupError('AgentGuard setup failed: package.json or package-lock.json in the plugin folder is missing or does not match the locked registry manifest. Reinstall the plugin and try again.');
  }
  let directory;
  try {
    privateDirectory(data);
    directory = path.join(data, 'dependencies');
    privateDirectory(directory);
  } catch {
    throw new SetupError('AgentGuard setup failed: the plugin data folder must be a writable regular directory owned by you, never a symbolic link. Check ownership and permissions on the plugin data folder.');
  }
  const destination = path.join(directory, info.lockDigest);
  let alreadySaved = false;
  let destinationStat = null;
  try { destinationStat = fs.lstatSync(destination); } catch (error) {
    if (error.code !== 'ENOENT') throw new SetupError('AgentGuard setup failed: the saved dependencies folder could not be read. Check permissions on the plugin data folder.');
  }
  if (destinationStat) {
    if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink() || (process.getuid && destinationStat.uid !== process.getuid())) {
      throw new SetupError('AgentGuard setup failed: the saved dependencies folder must be a regular directory owned by you, never a symbolic link.');
    }
    try { validateProvision(destination, info); } catch {
      throw new SetupError('AgentGuard setup failed: an existing dependencies folder in the plugin data folder is incomplete or does not match package-lock.json. Remove that stale digest folder in the plugin data folder and run setup again.');
    }
    alreadySaved = true;
  } else {
    const temporary = path.join(directory, `.setup-${randomUUID()}`);
    try {
      privateDirectory(temporary);
      writeManifests(temporary, info);
      // npm ci wants package.json to name what the lockfile's root names. This
      // copy carries no scripts; the saved copy gets the plain manifest back.
      fs.writeFileSync(path.join(temporary, 'package.json'), JSON.stringify(installManifest(pluginRoot, info)) + '\n', {mode: 0o600});
      const install = options.install ?? defaultInstall;
      install(temporary, env);
      writeManifests(temporary, info);
      assertRegularTree(path.join(temporary, 'node_modules'));
      finalizeProvision(temporary, destination, info);
    } catch (error) {
      if (error instanceof SetupError) throw error;
      throw new SetupError('AgentGuard setup failed: the installed dependencies did not pass verification (symbolic links, missing packages or unexpected versions). Check your npm configuration, package-lock.json and writable plugin data folder.');
    } finally {
      fs.rmSync(temporary, {recursive: true, force: true});
    }
  }
  validateProvision(destination, info);
  const removedLeftover = maybeRemoveCodexLeftoverModules({pluginRoot, data, derivedData, info, env});
  if (alreadySaved) {
    stdout.write(`AgentGuard dependencies are already saved in ${destination}; nothing was installed.\n`);
  } else {
    stdout.write(`AgentGuard dependencies are saved in ${destination}.\n`);
  }
  if (removedLeftover) {
    stdout.write('Removed leftover node_modules from the installed plugin folder so Codex keeps your hooks trusted; restart any open Codex sessions.\n');
    stdout.write('Every installed plugin file was left as installed.\n');
  } else {
    stdout.write('The installed plugin folder was left as installed.\n');
  }
  if (hostContext(env).host === 'codex') {
    stdout.write(NEXT_STEP_LINE + '\n');
  }
  return {data, destination, alreadySaved, removedLeftover};
}

module.exports = {setup, assertRegularTree, NPM_ARGS, NEXT_STEP_LINE, SetupError};
if (require.main === module) {
  try {
    setup();
  } catch (error) {
    const message = error instanceof SetupError
      ? error.message
      : 'AgentGuard setup failed: check Node.js 22, npm, unchanged package-lock.json and a writable private plugin data folder.';
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  }
}
