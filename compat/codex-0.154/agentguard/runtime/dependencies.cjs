'use strict';
// Dependency resolution is read-only and offline. npm's postinstall provisions
// registry packages outside the Codex cache, which the host can replace.
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {createRequire} = require('node:module');
const pluginRoot = path.resolve(__dirname, '..');
const allowed = new Set(['@agentguard-run/spend', '@agentguard-run/burn']);
const resolverCache = new Map();
const cache = new Map();

function dependencyInfo(root = pluginRoot) {
  root = path.resolve(root);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lockBytes = fs.readFileSync(path.join(root, 'package-lock.json'));
  const lock = JSON.parse(lockBytes);
  const dependencies = manifest.dependencies;
  if (!dependencies || Object.keys(dependencies).length !== allowed.size ||
      [...allowed].some(name => !dependencies[name] || lock.packages?.['']?.dependencies?.[name] !== dependencies[name])) {
    throw new Error('AgentGuard dependency manifest does not match its lockfile.');
  }
  const packages = Object.entries(lock.packages ?? {}).filter(([name]) => name !== '');
  for (const [relative, pkg] of packages) {
    if (!/^node_modules\/(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+(?:\/node_modules\/(?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)*$/.test(relative) ||
        pkg.link || typeof pkg.version !== 'string' || !/^https:\/\/registry\.npmjs\.org\//.test(pkg.resolved ?? '') ||
        !/^sha512-[A-Za-z0-9+/]+=*$/.test(pkg.integrity ?? '')) {
      throw new Error('AgentGuard requires a registry-only dependency lockfile.');
    }
  }
  if ([...allowed].some(name => !lock.packages?.[`node_modules/${name}`])) {
    throw new Error('AgentGuard dependency lockfile is incomplete.');
  }
  return {root, lockBytes, lockDigest: createHash('sha256').update(lockBytes).digest('hex'), dependencies, packages};
}

// Quoted for /bin/sh, or null when the value holds a control character, a line
// separator or a text direction override: such a path is never printed as a command.
const UNPRINTABLE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
function shellQuote(value) {
  if (typeof value !== 'string' || UNPRINTABLE.test(value)) return null;
  return `'${value.replace(/'/g, "'\\''")}'`;
}
function sameDirectory(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a), rb = path.resolve(b);
  if (ra === rb) return true;
  try { return fs.realpathSync(ra) === fs.realpathSync(rb); } catch { return false; }
}
function isClaudePluginRoot(root = pluginRoot) {
  const resolved = path.resolve(root);
  return fs.existsSync(path.join(resolved, '.claude-plugin')) && !fs.existsSync(path.join(resolved, '.codex-plugin'));
}
// The setup command for this installation, or null when a path cannot be printed safely.
// Includes PLUGIN_DATA when the active data folder differs from the Codex cache layout.
function setupCommand(root, options = {}) {
  if (typeof root !== 'string' || UNPRINTABLE.test(root)) return null;
  const resolvedRoot = path.resolve(root);
  const quotedScript = shellQuote(path.join(resolvedRoot, 'scripts', 'setup.cjs'));
  if (!quotedScript) return null;
  const data = options.data;
  if (data) {
    if (typeof data !== 'string' || UNPRINTABLE.test(data)) return null;
    const resolvedData = path.resolve(data);
    const derived = codexCacheDataDirectory(resolvedRoot, options.env ?? process.env);
    if (!derived || !sameDirectory(resolvedData, derived)) {
      const quotedData = shellQuote(resolvedData);
      if (!quotedData) return null;
      return `PLUGIN_DATA=${quotedData} node ${quotedScript}`;
    }
  }
  return `node ${quotedScript}`;
}

function codexCacheDataDirectory(root = pluginRoot, env = process.env) {
  if (require('./common.cjs').hostContext(env).host !== 'codex') return null;
  if (isClaudePluginRoot(root)) return null;
  try {
    const derived = require('./mcp-legacy.cjs').legacyDataDirectory(root);
    const home = path.dirname(path.dirname(path.dirname(derived)));
    if (path.basename(home) === '.claude') return null;
    if (env.CLAUDE_CONFIG_DIR && sameDirectory(home, env.CLAUDE_CONFIG_DIR)) return null;
    return path.resolve(derived);
  } catch {
    return null;
  }
}

function durableDataDirectory(root = pluginRoot, env = process.env) {
  const data = require('./common.cjs').hostContext(env).data;
  if (data) return path.resolve(data);
  return require('./mcp-legacy.cjs').legacyDataDirectory(root);
}

function contained(filename, directory) {
  const relative = path.relative(directory, filename);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function validateModules(modules, info) {
  modules = path.resolve(modules);
  if (fs.lstatSync(modules).isSymbolicLink()) {
    throw new Error('AgentGuard dependencies must be local regular package directories.');
  }
  modules = fs.realpathSync(modules);
  for (const [relative, expected] of info.packages) {
    const directory = path.join(modules, relative.slice('node_modules/'.length));
    // The lockfile lists an optional native package for every platform (Burn's
    // canvas binaries), and npm installs only the one this machine runs. An
    // absent optional package is expected; a present one is checked like any other.
    if (expected.optional === true && !fs.lstatSync(directory, {throwIfNoEntry: false})) continue;
    if (!contained(fs.realpathSync(directory), modules)) throw new Error('AgentGuard dependency escapes its installation.');
    const actual = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'));
    if (actual.version !== expected.version) throw new Error('AgentGuard installed dependency version differs from the lockfile.');
  }
  const resolver = createRequire(path.join(path.dirname(modules), 'package.json'));
  for (const name of allowed) {
    const filename = resolver.resolve(name);
    if (!contained(fs.realpathSync(filename), path.join(modules, name))) {
      throw new Error('AgentGuard dependency entry point is outside its installation.');
    }
  }
  return resolver;
}

function validateProvision(directory, info) {
  const provenance = JSON.parse(fs.readFileSync(path.join(directory, 'provision.json'), 'utf8'));
  if (provenance.schema !== 'agentguard.dependencies.v1' || provenance.lockDigest !== info.lockDigest ||
      Object.keys(provenance.dependencies ?? {}).length !== allowed.size ||
      [...allowed].some(name => provenance.dependencies[name] !== info.dependencies[name]) ||
      !fs.readFileSync(path.join(directory, 'package-lock.json')).equals(info.lockBytes)) {
    throw new Error('AgentGuard durable dependency provenance is stale or incomplete.');
  }
  return validateModules(path.join(directory, 'node_modules'), info);
}

function resolverKey(root, env) {
  const resolvedRoot = path.resolve(root);
  let dataKey = '';
  try { dataKey = durableDataDirectory(resolvedRoot, env); } catch { dataKey = ''; }
  return `${resolvedRoot}\0${dataKey}`;
}

function validatedResolver(root = pluginRoot, env = process.env) {
  const resolvedRoot = path.resolve(root);
  const key = resolverKey(resolvedRoot, env);
  if (resolverCache.has(key)) return resolverCache.get(key);
  const info = dependencyInfo(resolvedRoot);
  const local = path.join(info.root, 'node_modules');
  // A present but broken local installation is an error, not permission to
  // silently load a different package from an ancestor or global NODE_PATH.
  const resolver = fs.existsSync(local) ? validateModules(local, info)
    : validateProvision(path.join(durableDataDirectory(info.root, env), 'dependencies', info.lockDigest), info);
  resolverCache.set(key, resolver);
  return resolver;
}

function loadDependency(name, options = {}) {
  if (!allowed.has(name) && name !== '@agentguard-run/burn/tool-names' && name !== '@agentguard-run/burn/shell-walk') throw new Error('Unsupported AgentGuard dependency.');
  const targetRoot = path.resolve(options.root ?? pluginRoot);
  const env = options.env ?? process.env;
  const moduleKey = `${resolverKey(targetRoot, env)}\0${name}`;
  if (cache.has(moduleKey)) return cache.get(moduleKey);
  const resolver = validatedResolver(targetRoot, env);
  const result = resolver(name);
  cache.set(moduleKey, result);
  return result;
}

// Session start shows this instead of its usual lines when the engine cannot
// load its locked dependencies, which is when every tool hook fails open with
// an internal error. It loads exactly what the worker loads, writes nothing,
// and names the host's setup command.
function missingDependenciesNotice(options = {}) {
  const env = options.env ?? process.env;
  const context = require('./common.cjs').hostContext(env);
  const host = options.host ?? context.host;
  const rawRoot = options.root ?? pluginRoot;
  const targetRoot = path.resolve(rawRoot);
  try {
    if (!options.root && !options.env) {
      for (const name of allowed) loadDependency(name);
    } else {
      const info = dependencyInfo(targetRoot);
      const local = path.join(info.root, 'node_modules');
      const resolver = fs.existsSync(local) ? validateModules(local, info)
        : validateProvision(path.join(durableDataDirectory(info.root, env), 'dependencies', info.lockDigest), info);
      for (const name of allowed) resolver(name);
    }
    return null;
  } catch {
    if (host === 'claude-code') {
      return `AgentGuard can't start: its dependencies are missing. Run npm ci in ${targetRoot}, then start a new session.`;
    }
    const command = setupCommand(rawRoot, {data: context.data, env});
    return command
      ? `AgentGuard can't start: its dependencies are missing. Run ${command} in your own terminal, then start a new session.`
      : "AgentGuard can't start: its dependencies are missing. Run scripts/setup.cjs from the installed plugin folder in your own terminal, then start a new session.";
  }
}

module.exports = {loadDependency, durableDataDirectory, codexCacheDataDirectory, isClaudePluginRoot, sameDirectory, shellQuote, setupCommand, dependencyInfo, validateModules, validateProvision, missingDependenciesNotice};
