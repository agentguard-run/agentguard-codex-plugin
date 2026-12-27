#!/usr/bin/env node
'use strict';
// Run only at installation. Hooks and the MCP reader never copy or download
// dependencies. The immutable snapshot survives host plugin-cache refreshes.
const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {dependencyInfo, durableDataDirectory, codexCacheDataDirectory, validateModules, validateProvision} = require('../runtime/dependencies.cjs');
const root = path.resolve(__dirname, '..');

function privateDirectory(directory) {
  let stat;
  try { stat = fs.lstatSync(directory); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    fs.mkdirSync(directory, {recursive: true, mode: 0o700});
    stat = fs.lstatSync(directory);
  }
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('AgentGuard dependency data directory must be owned by the current user.');
  }
  fs.chmodSync(directory, 0o700);
}

function safeCopyTree(directory, rootDirectory = fs.realpathSync(directory)) {
  for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
    const filename = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      const link = fs.readlinkSync(filename);
      const relative = path.relative(rootDirectory, fs.realpathSync(filename));
      if (path.isAbsolute(link) || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error('AgentGuard cannot provision dependencies linked outside node_modules.');
      }
    } else if (entry.isDirectory()) safeCopyTree(filename, rootDirectory);
    else if (!entry.isFile()) throw new Error('AgentGuard dependencies contain an unsupported filesystem entry.');
  }
}

function writeManifests(temporary, info) {
  fs.writeFileSync(path.join(temporary, 'package-lock.json'), info.lockBytes, {mode: 0o600});
  fs.writeFileSync(path.join(temporary, 'package.json'), JSON.stringify({private: true, dependencies: info.dependencies}) + '\n', {mode: 0o600});
}

function finalizeProvision(temporary, destination, info) {
  validateModules(path.join(temporary, 'node_modules'), info);
  fs.writeFileSync(path.join(temporary, 'provision.json'), JSON.stringify({schema: 'agentguard.dependencies.v1', lockDigest: info.lockDigest, dependencies: info.dependencies}) + '\n', {mode: 0o600});
  validateProvision(temporary, info);
  try { fs.renameSync(temporary, destination); } catch (error) {
    if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    validateProvision(destination, info); // Another install completed first.
  }
}

// After npm ci inside a Codex cache installation. The setup script removes the
// node_modules folder only when it is working on Codex's own data folder for
// this installation, so the notice promises that only then.
function codexCacheNotice(targetRoot, data, env = {}) {
  const {setupCommand, codexCacheDataDirectory: derivedFor, sameDirectory} = require('../runtime/dependencies.cjs');
  const command = setupCommand(targetRoot);
  const derived = derivedFor(targetRoot, env);
  if (command && derived && sameDirectory(data, derived)) {
    return `Codex checks this folder against the copy you trusted. Run this now; it removes the node_modules folder npm just created here, so your hooks stay trusted: ${command}\n`;
  }
  return 'Codex checks this folder against the copy you trusted. Delete the node_modules folder npm just created here, then review /hooks in Codex.\n';
}

function provision(options = {}) {
  const targetRoot = path.resolve(options.root ?? root);
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? process.stdout;
  const inCodexCache = Boolean(codexCacheDataDirectory(targetRoot, env));
  let data;
  try { data = durableDataDirectory(targetRoot, env); } catch {
    // npm ci in a source checkout should not create implicit home state.
    if (require('../runtime/common.cjs').hostContext(env).data) throw new Error('AgentGuard plugin data directory is invalid.');
    stdout.write('AgentGuard dependencies remain local; set PLUGIN_DATA to provision a source checkout.\n');
    return;
  }
  const info = dependencyInfo(targetRoot);
  const modules = path.join(targetRoot, 'node_modules');
  validateModules(modules, info);
  safeCopyTree(modules);
  privateDirectory(data);
  const directory = path.join(data, 'dependencies');
  privateDirectory(directory);
  const destination = path.join(directory, info.lockDigest);
  if (fs.existsSync(destination)) {
    validateProvision(destination, info);
    stdout.write(`AgentGuard durable dependencies already provisioned (${info.lockDigest.slice(0, 12)}).\n`);
    if (inCodexCache) stdout.write(codexCacheNotice(targetRoot, data, env));
    return;
  }
  const temporary = path.join(directory, `.provision-${randomUUID()}`);
  try {
    privateDirectory(temporary);
    fs.cpSync(modules, path.join(temporary, 'node_modules'), {recursive: true, verbatimSymlinks: true});
    writeManifests(temporary, info);
    finalizeProvision(temporary, destination, info);
    stdout.write(`AgentGuard durable dependencies provisioned (${info.lockDigest.slice(0, 12)}).\n`);
    if (inCodexCache) stdout.write(codexCacheNotice(targetRoot, data, env));
  } finally { fs.rmSync(temporary, {recursive: true, force: true}); }
}

module.exports = {provision, privateDirectory, safeCopyTree, writeManifests, finalizeProvision};
if (require.main === module) {
  try { provision(); } catch {
    process.stderr.write('AgentGuard dependency provisioning failed; check the installed packages, lockfile and writable PLUGIN_DATA.\n');
    process.exitCode = 1;
  }
}
