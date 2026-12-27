const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const json = file => JSON.parse(read(file));

test('portable plugin manifest resolves the hook, MCP and presentation components', () => {
  const manifest = json('plugin.json');
  assert.equal(manifest.$schema, 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
  assert.equal(manifest.name, 'agentguard');
  for (const field of ['version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords']) assert.ok(manifest[field]);
  const extension = manifest.extensions['com.openai'];
  assert.deepEqual(json(extension.apps), {apps: {}});
  assert.ok(fs.existsSync(path.join(root, extension.hooks)));
  assert.equal(extension.interface.category, 'Productivity');
  for (const field of ['composerIcon', 'logo']) assert.ok(fs.existsSync(path.join(root, extension.interface[field])));
  const mcp = json('mcp.json');
  assert.equal(mcp.$schema, 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json');
  assert.equal(mcp.mcpServers.agentguard.type, 'stdio');
  assert.deepEqual(mcp.mcpServers.agentguard.args, ['${PLUGIN_ROOT}/runtime/mcp.cjs']);
});

test('hook manifest installs exactly two catch-all pre hooks and one post hook', () => {
  const hooks = json('hooks/hooks.json').hooks;
  for (const [event, expected] of [['PreToolUse', ['burn-gate', 'spend-gate']], ['PostToolUse', ['receipt']]]) {
    const entries = hooks[event];
    assert.ok(entries.every(entry => entry.matcher === '.*'));
    const commands = entries.flatMap(entry => entry.hooks);
    assert.equal(commands.length, expected.length);
    expected.forEach((name, index) => {
      assert.equal(commands[index].type, 'command');
      assert.match(commands[index].command, new RegExp(`/hooks/${name}\\.cjs`));
      assert.ok(fs.existsSync(path.join(root, 'hooks', `${name}.cjs`)));
    });
  }
});

test('policy examples parse and validate against the current runtime schema', () => {
  const {validatePolicy} = require('../runtime/engine.cjs');
  const readme = read('README.md');
  const blocks = [...readme.matchAll(/```json\n([\s\S]*?)\n```/g)];
  assert.ok(blocks.length);
  for (const [, block] of blocks) validatePolicy(JSON.parse(block));
  for (const name of ['agentguard-policy', 'agentguard-score', 'agentguard-status', 'agentguard-verify']) {
    const skill = read(`skills/${name}/SKILL.md`);
    assert.match(skill, new RegExp(`^---\\nname: ${name}\\n`));
    assert.match(skill, /description: .+/);
    for (const [, block] of skill.matchAll(/```json\n([\s\S]*?)\n```/g)) {
      validatePolicy({version: 1, tenantId: 'example', mode: 'enforce', ...JSON.parse(block)});
    }
  }
});

test('raster assets retain the packaged logo and have their documented dimensions', () => {
  assert.equal(createHash('sha256').update(read('assets/logo.svg')).digest('hex'), '4508badfe7e3a32bc0792ce7a1796efc16a6035f74d8044deea9594e28952bce');
  // The directory listing icon is a plain SVG: no DOCTYPE, script, style or external reference.
  assert.doesNotMatch(read('assets/logo.svg'), /<!DOCTYPE|<script|<style|style=|href=|url\(/i);
  for (const [name, size] of [['icon-32.png', 32], ['icon-128.png', 128], ['logo-256.png', 256], ['logo-512.png', 512]]) {
    const bytes = fs.readFileSync(path.join(root, 'assets', name));
    assert.equal(bytes.subarray(1, 4).toString(), 'PNG');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});

test('package-local marketplace selects the compatibility plugin and dependencies use registry ranges', () => {
  const marketplace = json('.agents/plugins/marketplace.json');
  assert.equal(marketplace.name, 'agentguard');
  const entry = marketplace.plugins.find(plugin => plugin.name === 'agentguard');
  assert.equal(entry.source.source, 'local');
  assert.equal(entry.source.path, './compat/codex-0.154/agentguard');
  assert.equal(entry.policy.installation, 'AVAILABLE');
  assert.equal(entry.policy.authentication, 'ON_INSTALL');
  assert.equal(entry.category, 'Productivity');
  assert.ok(fs.existsSync(path.join(root, entry.source.path, '.codex-plugin/plugin.json')));
  const pkg = json('package.json');
  assert.equal(pkg.private, undefined);
  assert.deepEqual(pkg.repository, {type: 'git', url: 'https://github.com/agentguard-run/agentguard-codex-plugin.git'});
  assert.equal(json('plugin.json').repository, 'https://github.com/agentguard-run/agentguard-codex-plugin');
  assert.deepEqual(pkg.dependencies, {'@agentguard-run/spend': '^0.22.0', '@agentguard-run/burn': '^0.7.5'});
  assert.equal(pkg.license, json('plugin.json').license);
  const lock = json('package-lock.json');
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  for (const name of Object.keys(pkg.dependencies)) assert.match(lock.packages[`node_modules/${name}`].resolved, /^https:\/\/registry\.npmjs\.org\//);
  assert.equal(lock.packages['node_modules/@agentguard-run/spend'].version, '0.22.1');
  assert.equal(lock.packages['node_modules/@agentguard-run/burn'].version, '0.7.6');
  assert.equal(lock.packages['node_modules/@agentguard-run/burn'].dependencies['@agentguard-run/spend'], '0.22.1');
  // One Spend copy serves the plugin and Burn: no nested copy under Burn.
  assert.equal(lock.packages['node_modules/@agentguard-run/burn/node_modules/@agentguard-run/spend'], undefined);
});

test('public README opens with install commands for each host, links the hosted clip and keeps details below them', () => {
  const text = read('README.md');
  const intro = text.split('\n## Details\n')[0];
  const blocks = [...intro.matchAll(/```sh\n([\s\S]*?)\n```/g)].map(match => match[1].split('\n').filter(line => line && !line.startsWith('#')));
  // Codex and ChatGPT Work check the installed plugin folder's contents, so setup runs setup.cjs instead of npm ci.
  assert.ok(blocks.some(commands => JSON.stringify(commands) === JSON.stringify([
    'codex plugin marketplace add agentguard-run/agentguard-codex-plugin',
    'codex plugin add agentguard@agentguard',
    'cd ~/.codex/plugins/cache/agentguard/agentguard/*/ && node scripts/setup.cjs',
  ])), 'the Codex install block keeps its three commands');
  assert.match(intro, /if `CODEX_HOME` is set/);
  // The clip lives on the site. Claude's directory holds any non-image binary
  // for manual review, so the package ships images and text only.
  assert.match(intro, /\]\(https:\/\/agentguard\.run\/burn\)/);
  assert.doesNotMatch(intro, /\.mp4\b/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'assets')).filter(name => name !== '.DS_Store' && !/\.(?:png|svg|md)$/.test(name)), []);
  for (const heading of ['Coverage and limits', 'Free and paid features', 'Install', 'Configure policy', 'Publishing']) {
    assert.ok(text.indexOf(`### ${heading}`) > text.indexOf('\n## Details\n'), heading);
  }
  assert.match(text, /docs\/ENTERPRISE_INSTALL\.md/);
  for (const file of ['README.md', 'CHANGELOG.md', 'assets/README.md']) {
    assert.doesNotMatch(read(file), /\u2014|\u2013|--|\u2122|\u00ae|Agent Guard|(?<![A-Za-z0-9])\/(?:Users|absolute|enterprise)\//, file);
  }
});


test('Codex 0.154 compatibility installation stays equivalent to the portable sources', () => {
  const {check, destination} = require('../scripts/build-compat.cjs');
  assert.ok(check() > 0);
  assert.equal(fs.existsSync(path.join(destination, 'plugin.json')), false);
  assert.equal(fs.existsSync(path.join(destination, 'mcp.json')), false);
  const legacy = JSON.parse(fs.readFileSync(path.join(destination, '.codex-plugin/plugin.json'), 'utf8'));
  assert.equal(legacy.name, 'agentguard');
  assert.equal(legacy.hooks, './hooks/hooks.json');
  assert.equal(legacy.mcpServers, './.mcp.json');
  assert.equal(legacy.skills, './skills/');
  const legacyPackage = JSON.parse(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'));
  assert.deepEqual(legacyPackage.dependencies, json('package.json').dependencies);
  assert.equal(legacyPackage.scripts['build:compat'], undefined);
  assert.equal(legacyPackage.files.includes('compat'), false);
});

test('legacy MCP resolves the same hook data directory without an implicit home fallback', () => {
  const {legacyDataDirectory} = require('../runtime/mcp-legacy.cjs');
  const syntheticHome = path.resolve('synthetic-plugin-home');
  assert.equal(legacyDataDirectory(path.join(syntheticHome, 'plugins/cache/agentguard/agentguard/0.1.0')),
    path.join(syntheticHome, 'plugins/data/agentguard-agentguard'));
  for (const suffix of ['source/agentguard', 'plugins/cache/market/other/0.1.0',
    'plugins/cache/invalid market/agentguard/0.1.0']) assert.throws(() => legacyDataDirectory(path.join(syntheticHome, suffix)));
  const legacyMcp = json('compat/codex-0.154/agentguard/.mcp.json');
  assert.deepEqual(legacyMcp.mcpServers.agentguard, {command: 'node', args: ['runtime/mcp-legacy.cjs'], cwd: '.'});
});

test('plugin and Burn licenses carry the exact free use, verification, dependency and commercial terms, and leave Spend on its own terms', () => {
  // The grant block word for word; everything around it is unchanged.
  const GRANT = "This software is licensed by Dunecrest Ventures Inc. (\"Licensor\") on the\nfollowing terms:\n\n  (a) Free Use. You may install and run this software without fee, at any\n      call volume, including for production and commercial work and work\n      you do for your clients, on computers or cloud environments you own,\n      lease or control, if you are (i) an individual using it\n      independently, and not as an employee or contractor of an\n      organization that exceeds the limit in (ii), or (ii) an organization\n      in which no more than ten (10) people use it. A person uses this\n      software if they run it or direct agents it governs, whether as an\n      employee or a contractor, and whether the agents run attended or\n      unattended. An organization includes its affiliates under common\n      control.\n\n  (b) Verifying a Record. Anyone who receives a record exported by this\n      software may install and run this software solely to verify that\n      record, without fee. Doing only that does not count toward the limit\n      in (a) or (d).\n\n";
  const COMMERCIAL = "\n  (d) Commercial License Required. Use by more than ten (10) people in one\n      organization, operating this software for the benefit of third\n      parties as a service, redistribution, sublicensing, public hosting,\n      and republication each require a commercial license agreement with\n      Licensor. A paid AgentGuard plan that covers every person who uses\n      this software in your organization is such an agreement for use by\n      more than ten (10) people in your organization.\n\nCommercial-license inquiries: invest@agentguard.run\n\n2. NO PATENT LICENSE GRANTED.";
  const DEPENDENCIES = {plugin: "  (c) Dependencies. The grants in (a) and (b), and a paid plan under (d),\n      extend to the copies of @agentguard-run/burn and @agentguard-run/spend\n      that this package installs as its dependencies, when they are used\n      through this package. Any other use of those packages is governed by\n      their own licenses.\n", burn: "  (c) Dependencies. The grants in (a) and (b), and a paid plan under (d),\n      extend to the copy of @agentguard-run/spend that this package\n      installs as its dependency, when it is used through this package.\n      Any other use of that package is governed by its own license.\n"};
  const plugin = read('LICENSE');
  // Burn's LICENSE sits beside the plugin in the monorepo; a synced standalone checkout has only the plugin.
  const burnFile = path.join(root, '..', 'agentguard-burn', 'LICENSE');
  const burn = fs.existsSync(burnFile) ? fs.readFileSync(burnFile, 'utf8') : null;
  for (const [name, text] of [['plugin', plugin], ['burn', burn]].filter(([, text]) => text)) {
    assert.ok(text.includes(GRANT + DEPENDENCIES[name] + COMMERCIAL), name + ' license grant block');
    assert.equal(text.split('This software is licensed by').length, 2, name + ' has one grant block');
    assert.doesNotMatch(text, /enforcement calls|Free Production Threshold/);
  }
  assert.equal(read('compat/codex-0.154/agentguard/LICENSE'), plugin);
  assert.doesNotMatch(read('README.md'), /same as the Spend package/);
  assert.match(read('README.md'), /Anyone who receives an exported record may run the plugin to verify it, without fee/);
});

test('README top Codex install and Details Install agree on own terminal, CODEX_HOME, newest version folder, /hooks and updates', () => {
  const readme = read('README.md');
  const codexTop = readme.match(/## Install in Codex[^\n]*\n([\s\S]*?)\n## /)?.[1] ?? '';
  const detailsInstall = readme.match(/### Install\n([\s\S]*?)\n#### Codex hook trust\n/)?.[1] ?? '';
  for (const [label, section] of [['top install', codexTop], ['Details Install', detailsInstall]]) {
    assert.match(section, /your own terminal/i, label);
    assert.match(section, /CODEX_HOME/, label);
    assert.match(section, /more than one version folder[\s\S]*newest/, label);
    assert.match(section, /codex plugin marketplace upgrade/, label);
    assert.match(section, /\/hooks/, label);
    assert.match(section, /update/i, label);
  }
});

test('agentguard-status skill instructs printing pluginFolder.warning first when non-null', () => {
  const statusSkill = read('skills/agentguard-status/SKILL.md');
  assert.match(statusSkill, /pluginFolder\.warning/);
  assert.match(statusSkill, /top of the status summary|first/i);
  // The front matter fences are three hyphens; the copy rule is about the prose under them.
  assert.doesNotMatch(statusSkill.replace(/^---\n[\s\S]*?\n---\n/, ''), /[\u2013\u2014]|--|Agent Guard/);
});

test('policy skill, README and enterprise install doc carry no stale 0.7.14 claims', () => {
  const policySkill = read('skills/agentguard-policy/SKILL.md');
  const normPolicy = policySkill.replace(/\s+/g, ' ');
  assert.doesNotMatch(normPolicy, /show, explain, quiet and approval helper remain usable/);
  assert.match(normPolicy, /exact bare `show` (?:or|and) `explain`/);
  assert.match(normPolicy, /five minutes from when you approve/);
  assert.doesNotMatch(policySkill, /[\u2013\u2014]|Agent Guard/);

  const readme = read('README.md');
  assert.doesNotMatch(readme, /with `node runtime\/policy-cli\.cjs pending` in your own terminal/);
  assert.doesNotMatch(readme, /input hash/);
  assert.match(readme, /input digest/);
  for (const verb of ['clear-origin', 'set-depth', 'helper-model', 'benchmark']) {
    assert.match(readme, new RegExp(`cannot run[\\s\\S]{0,200}\`${verb}\``), verb);
  }
  const managed = (readme.match(/### Managed installation and fail-closed firms\n([\s\S]*?)\n### /)?.[1] ?? '').replace(/\s+/g, ' ');
  assert.match(managed, /six reviewed/i);
  assert.match(managed, /UserPromptSubmit/);
  assert.match(managed, /hooks\/prompt-submit\.cjs/);
  assert.doesNotMatch(readme, /The plugin ships Burn 0\.7\.2,/);
  assert.match(readme, /The plugin ships Burn 0\.7\.2 or later/);

  const enterprise = read('docs/ENTERPRISE_INSTALL.md');
  const normEnterprise = enterprise.replace(/\s+/g, ' ');
  assert.doesNotMatch(normEnterprise, /provisions its registry dependencies with `npm ci`/);
  assert.match(normEnterprise, /node scripts\/setup\.cjs/);
  assert.doesNotMatch(normEnterprise, /The five bundled hooks/);
  assert.match(normEnterprise, /six bundled hooks/i);
  assert.match(enterprise, /\[\[hooks\.UserPromptSubmit\]\]/);
  assert.match(enterprise, /hooks\/prompt-submit\.cjs/);
  assert.doesNotMatch(normEnterprise, /The hash does not include the bytes of a referenced script or its imported modules\. Editing only those files does not trigger Modified\./);
  assert.match(normEnterprise, /Current Codex also checks the contents of an installed plugin folder/);
  assert.match(normEnterprise, /definition hash only and have not been validated against current Codex/);
  assert.doesNotMatch(enterprise, /[\u2013\u2014]|--|Agent Guard/);
});
