'use strict';
// Dependency resolution is read-only and offline. npm's postinstall provisions
// registry packages outside the Codex cache, which the host can replace.
const fs = require('node:fs');
const os = require('node:os');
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

function userHomeDirectory(env = process.env) {
  const configured = process.platform === 'win32' ? (env.USERPROFILE || env.HOME) : env.HOME;
  return configured ? path.resolve(configured) : os.homedir();
}

function fallbackDataDirectory(env = process.env) {
  return path.resolve(path.join(userHomeDirectory(env), '.agentguard', 'codex-plugin'));
}

function agentguardHomeDirectory(env = process.env) {
  return path.resolve(env.AGENTGUARD_HOME || path.join(userHomeDirectory(env), '.agentguard'));
}

function cacheHomeDirectory(root) {
  const versionRoot = path.resolve(root);
  const nameRoot = path.dirname(versionRoot);
  const marketplaceRoot = path.dirname(nameRoot);
  const cacheRoot = path.dirname(marketplaceRoot);
  const pluginsRoot = path.dirname(cacheRoot);
  if (path.basename(cacheRoot) !== 'cache' || path.basename(pluginsRoot) !== 'plugins') return null;
  return path.dirname(pluginsRoot);
}

function isClaudeCodeLayout(root = pluginRoot, env = process.env) {
  const resolved = path.resolve(root);
  let real = null;
  try { real = fs.realpathSync(resolved); } catch { real = null; }
  const roots = real && real !== resolved ? [resolved, real] : [real ?? resolved];
  for (const current of roots) {
    try {
      if (fs.existsSync(path.join(current, '.claude-plugin'))) return true;
      const home = cacheHomeDirectory(current);
      if (home) {
        if (path.basename(home) === '.claude') return true;
        if (env.CLAUDE_CONFIG_DIR && sameDirectory(home, env.CLAUDE_CONFIG_DIR)) return true;
      }
    } catch { /* An unreadable path is not evidence of a Claude Code layout; the Codex cache checks still apply. */ }
  }
  return false;
}

function ownerDataDirectory(options = {}) {
  const opts = options ?? {};
  const env = opts.env ?? process.env;
  let fallback;
  try { fallback = fallbackDataDirectory(env); }
  catch { fallback = path.resolve(path.join(os.homedir(), '.agentguard', 'codex-plugin')); }
  try {
    const explicit = (typeof env.PLUGIN_DATA === 'string' && env.PLUGIN_DATA.length > 0 ? env.PLUGIN_DATA : null)
      ?? (typeof env.CLAUDE_PLUGIN_DATA === 'string' && env.CLAUDE_PLUGIN_DATA.length > 0 ? env.CLAUDE_PLUGIN_DATA : null);
    if (explicit) return {data: explicit, source: 'env'};
    if (typeof env.PLUGIN_ROOT === 'string' && env.PLUGIN_ROOT.length > 0) return {data: fallback, source: 'fallback'};
    if (opts.host && opts.host !== 'codex') return {data: fallback, source: 'fallback'};
    const rawRoot = opts.root ?? pluginRoot;
    if (isClaudeCodeLayout(rawRoot, env)) return {data: fallback, source: 'fallback'};
    let realRoot;
    try { realRoot = fs.realpathSync(path.resolve(rawRoot)); } catch { return {data: fallback, source: 'fallback'}; }
    const candidate = codexCacheDataDirectory(realRoot, env);
    if (!candidate) return {data: fallback, source: 'fallback'};
    let candidateStat = null;
    try { candidateStat = fs.statSync(candidate); } catch { candidateStat = null; }
    // A folder that is not there is never chosen, by a record or by itself: sameDirectory() accepts equal spellings
    // without looking, so a record left behind by a deleted folder would otherwise match.
    if (!candidateStat || !candidateStat.isDirectory()) return {data: fallback, source: 'fallback'};

    const ledgerDir = path.join(agentguardHomeDirectory(env), 'plugin-ledgers');
    const matches = [];
    let entries = [];
    try { entries = fs.readdirSync(ledgerDir); } catch { entries = []; }
    for (const name of entries) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(ledgerDir, name);
      let fd;
      try {
        // Only plain files are opened, and never in a way that can wait (a named pipe placed here must not hang the command).
        if (!fs.lstatSync(file).isFile()) continue;
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 4096) continue;
        const parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.data !== 'string' || !path.isAbsolute(parsed.data)) continue;
        if (sameDirectory(parsed.data, candidate)) {
          matches.push({data: parsed.data, mtimeMs: stat.mtimeMs, name});
        }
      } catch { /* Unreadable, malformed or oversized record files are ignored. */ }
      finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
    }
    if (matches.length === 1) return {data: matches[0].data, source: 'record'};
    if (matches.length > 1) {
      const ready = opts.ready ?? (dir => require('./client.cjs').workerReady(require('./common.cjs').locations(dir)));
      const live = matches.filter(item => { try { return Boolean(ready(item.data)); } catch { return false; } });
      if (live.length === 1) return {data: live[0].data, source: 'record'};
      // Several answer: the newest among those that answer. None answers: the newest record.
      const pool = live.length > 1 ? live : matches;
      pool.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
      return {data: pool[0].data, source: 'record'};
    }
    {
      try {
        fs.accessSync(candidate, fs.constants.W_OK);
        return {data: fs.realpathSync(candidate), source: 'candidate'};
      } catch { /* Read-only or inaccessible candidate falls back. */ }
    }
    return {data: fallback, source: 'fallback'};
  } catch {
    return {data: fallback, source: 'fallback'};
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

module.exports = {loadDependency, durableDataDirectory, codexCacheDataDirectory, ownerDataDirectory, isClaudeCodeLayout, isClaudePluginRoot, sameDirectory, shellQuote, setupCommand, dependencyInfo, validateModules, validateProvision, missingDependenciesNotice};
