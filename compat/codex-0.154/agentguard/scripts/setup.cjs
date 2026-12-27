#!/usr/bin/env node
'use strict';
// Codex dependency setup. Installs locked registry packages directly into the
// plugin data folder so the installed plugin folder stays byte-for-byte as
// Codex installed and fingerprinted it.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {spawnSync} = require('node:child_process');
const {dependencyInfo, durableDataDirectory, codexCacheDataDirectory, isClaudePluginRoot, sameDirectory, validateProvision} = require('../runtime/dependencies.cjs');
const {hostContext, stripControl} = require('../runtime/common.cjs');
const {privateDirectory, writeManifests, finalizeProvision} = require('./provision-dependencies.cjs');
const defaultRoot = path.resolve(__dirname, '..');

// Every package in the lockfile is installed, the test-only ones included: the
// saved copy is then the same set the validator checks against the lockfile,
// and the same set earlier versions saved under this lock digest.
const NPM_ARGS = Object.freeze(['ci', '--no-audit', '--no-fund', '--bin-links=false', '--ignore-scripts']);
const NEXT_STEP_LINE = 'Start a new Codex session, open /hooks and trust the AgentGuard hooks. After any plugin update, run this again and review /hooks again.';
const EXPLICIT_DATA_NEXT_STEP_LINE = 'Start a new session to use these dependencies. After any plugin update, run this again with the same PLUGIN_DATA.';
const CLAUDE_SETUP_ERROR = "AgentGuard setup is only for Codex. Claude Code installs the plugin's dependencies by itself; if AgentGuard says they are missing, run npm ci in the plugin folder.";
const CODEX_SHELL_HINT = 'Run this command in your own terminal outside Codex, not inside a Codex session shell.';

class SetupError extends Error {}

function isClaudeInstallation(pluginRoot, env) {
  if (env.PLUGIN_DATA) return false;
  if (hostContext(env).host === 'claude-code') return true;
  try {
    const derived = require('../runtime/mcp-legacy.cjs').legacyDataDirectory(pluginRoot);
    // Inside a plugin cache: Claude Code's copy carries .claude-plugin and no .codex-plugin.
    if (isClaudePluginRoot(pluginRoot)) return true;
    const home = path.dirname(path.dirname(path.dirname(derived)));
    if (path.basename(home) === '.claude') return true;
    if (env.CLAUDE_CONFIG_DIR && sameDirectory(home, env.CLAUDE_CONFIG_DIR)) return true;
  } catch { /* Not a cache layout. */ }
  return false;
}

function npmFailureMessage(stderr) {
  const text = String(stderr || '');
  if (/\b(?:ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_TIMEOUT|FETCH_ERROR)\b/i.test(text)) {
    return 'AgentGuard setup failed: npm could not reach registry.npmjs.org (network error). Check your network connection or proxy settings and run setup again.';
  }
  if (/\b(?:EACCES|EPERM|EROFS)\b/i.test(text)) {
    return 'AgentGuard setup failed: npm hit a permissions error while installing the locked dependencies. Check permissions on your npm cache and plugin data folder, then run setup again.';
  }
  if (/\b(?:ENOSPC|EDQUOT)\b/i.test(text)) {
    return 'AgentGuard setup failed: not enough free disk space for npm to install the locked dependencies. Free disk space and run setup again.';
  }
  return 'AgentGuard setup failed: npm could not install the locked dependencies. Check your network connection to registry.npmjs.org, npm cache permissions, unchanged package-lock.json and free disk space.';
}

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
      : npmFailureMessage(result.stderr));
  }
}

function maybeRemoveCodexLeftoverModules({pluginRoot, data, derivedData, info, env}) {
  if (!derivedData || !sameDirectory(data, derivedData)) return false;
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
  const nodeVersion = String(options.nodeVersion ?? process.versions.node ?? '').trim();
  const major = Number(nodeVersion.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    throw new SetupError(`AgentGuard setup failed: Node.js 22 or newer is required (found ${nodeVersion ? `v${nodeVersion}` : 'unknown'}). Install Node.js 22 with npm and run setup again.`);
  }
  const pluginRoot = path.resolve(options.root ?? defaultRoot);
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  if (isClaudeInstallation(pluginRoot, env)) {
    throw new SetupError(CLAUDE_SETUP_ERROR);
  }
  const displayRoot = stripControl(pluginRoot);
  try {
    const explicitData = hostContext(env).data;
    const derivedData = codexCacheDataDirectory(pluginRoot, env);
    if (!explicitData && !derivedData) {
      throw new SetupError(`AgentGuard setup failed: ${displayRoot} is outside the Codex plugin cache and PLUGIN_DATA is not set. Run this script inside the installed Codex plugin version folder, or set PLUGIN_DATA to a private directory owned by you.`);
    }
    const data = durableDataDirectory(pluginRoot, env);
    const displayData = stripControl(data);
    const isCodexCacheData = Boolean(derivedData && sameDirectory(data, derivedData));
    if (isCodexCacheData) {
      const parentDir = path.dirname(derivedData);
      const displayParent = stripControl(parentDir);
      let parentStat = null;
      try { parentStat = fs.lstatSync(parentDir); } catch (error) {
        if (error.code !== 'ENOENT') throw new SetupError(`AgentGuard setup failed: the plugin data parent folder at ${displayParent} could not be checked. Check permissions on ${displayParent}.`);
      }
      if (parentStat && (!parentStat.isDirectory() || parentStat.isSymbolicLink() || (process.getuid && parentStat.uid !== process.getuid()))) {
        throw new SetupError(`AgentGuard setup failed: the Codex plugins data folder at ${displayParent} must be a regular directory owned by you, never a symbolic link.`);
      }
    }
    let info;
    try { info = dependencyInfo(pluginRoot); } catch {
      throw new SetupError(`AgentGuard setup failed: package.json or package-lock.json in ${displayRoot} is missing or does not match the locked registry manifest. Reinstall the plugin and try again.`);
    }
    let directory;
    try {
      privateDirectory(data);
      directory = path.join(data, 'dependencies');
      privateDirectory(directory);
    } catch {
      throw new SetupError(`AgentGuard setup failed: the plugin data folder at ${displayData} must be a writable regular directory owned by you, never a symbolic link. Check ownership and permissions on ${displayData}.`);
    }
    const destination = path.join(directory, info.lockDigest);
    const displayDestination = stripControl(destination);
    let alreadySaved = false;
    let destinationStat = null;
    try { destinationStat = fs.lstatSync(destination); } catch (error) {
      if (error.code !== 'ENOENT') throw new SetupError(`AgentGuard setup failed: the saved dependencies folder at ${displayDestination} could not be read. Check permissions on ${displayData}.`);
    }
    if (destinationStat) {
      if (!destinationStat.isDirectory() || destinationStat.isSymbolicLink() || (process.getuid && destinationStat.uid !== process.getuid())) {
        throw new SetupError(`AgentGuard setup failed: the saved dependencies folder at ${displayDestination} must be a regular directory owned by you, never a symbolic link.`);
      }
      try { validateProvision(destination, info); } catch {
        throw new SetupError(`AgentGuard setup failed: the saved dependencies folder at ${displayDestination} is incomplete or does not match package-lock.json. Remove ${displayDestination} and run setup again.`);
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
        throw new SetupError(`AgentGuard setup failed: the installed dependencies for ${displayDestination} did not pass verification (symbolic links, missing packages or unexpected versions). Check your npm configuration, package-lock.json and writable plugin data folder at ${displayData}.`);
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
    if (isCodexCacheData) {
      stdout.write(NEXT_STEP_LINE + '\n');
    } else {
      stdout.write(EXPLICIT_DATA_NEXT_STEP_LINE + '\n');
    }
    return {data, destination, alreadySaved, removedLeftover};
  } catch (error) {
    if (error instanceof SetupError && env.CODEX_THREAD_ID && !error.message.includes(CODEX_SHELL_HINT)) {
      throw new SetupError(`${error.message} ${CODEX_SHELL_HINT}`);
    }
    throw error;
  }
}

module.exports = {setup, assertRegularTree, npmFailureMessage, NPM_ARGS, NEXT_STEP_LINE, EXPLICIT_DATA_NEXT_STEP_LINE, CLAUDE_SETUP_ERROR, CODEX_SHELL_HINT, SetupError};
if (require.main === module) {
  try {
    setup();
  } catch (error) {
    let message = error instanceof SetupError
      ? error.message
      : 'AgentGuard setup failed: check Node.js 22, npm, unchanged package-lock.json and a writable private plugin data folder.';
    if (process.env.CODEX_THREAD_ID && message !== CLAUDE_SETUP_ERROR && !message.includes(CODEX_SHELL_HINT)) {
      message = `${message} ${CODEX_SHELL_HINT}`;
    }
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  }
}
