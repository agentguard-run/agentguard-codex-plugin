'use strict';
// Codex sends every edit as {tool_name: 'apply_patch', tool_input: {command: <patch>}} (captured from Codex 0.180, also
// for a patch it takes out of a shell command). Each protection that looks at edited files must see that shape.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const page = require('../runtime/page-guard.cjs');
const {patchFiles, patchTargets, applyUpdate} = require('../runtime/codex-patch.cjs');
const {metadata} = require('../runtime/common.cjs');
const {Engine} = require('../runtime/engine.cjs');
const {approve, pending} = require('../runtime/policy-approval.cjs');
const matrix = require('./helper-host-matrix.cjs');
const website = require('../runtime/presets/website.json');
const permission = result => result.output.hookSpecificOutput?.permissionDecision ?? 'allow';
const reason = result => result.output.hookSpecificOutput?.permissionDecisionReason ?? '';
const wrap = body => `*** Begin Patch\n${body}\n*** End Patch`;
const FIELDS = ['command', 'patch', 'input', 'diff'];
function fixture(t, policy = website) {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-edit-field-')));
  const data = path.join(top, 'data'), workspace = path.join(top, 'work'), burn = path.join(top, 'burn');
  for (const folder of [data, workspace, burn]) fs.mkdirSync(folder, {mode: 0o700});
  const keys = [...matrix.envKeys, 'AGENTGUARD_HOME', 'AGENTGUARD_LICENSE_KEY', 'AGENTGUARD_PLUGIN_POLICY'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  matrix.environment(process.env, data); process.env.AGENTGUARD_HOME = burn;
  process.env.AGENTGUARD_LICENSE_KEY = ''; process.env.AGENTGUARD_PLUGIN_POLICY = '';
  fs.writeFileSync(path.join(data, 'policy.json'), JSON.stringify(policy));
  let engine;
  t.after(async () => {
    await engine?.close();
    const {ipc} = require('../runtime/common.cjs').locations(data);
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    fs.rmSync(top, {recursive: true, force: true}); fs.rmSync(ipc, {recursive: true, force: true});
  });
  return {data, workspace, burn, write: (file, content) => fs.writeFileSync(path.join(workspace, file), content),
    meta: (input, id = 'edit') => metadata({session_id: 'edit-session', tool_use_id: id, tool_name: 'apply_patch', cwd: workspace, tool_input: input}, 'spend'),
    start: async () => { engine = new Engine(); await engine.init(); return engine; }};
}

test('an edit in the field Codex uses is refused for AgentGuard, Burn, secret and system files', async t => {
  const f = fixture(t, {version: 1, mode: 'enforce'}), engine = await f.start();
  const files = {[path.join(f.data, 'policy.json')]: /protects its own policy/, [path.join(f.burn, 'burn-policy.json')]: /./, '.env': /GP009/, '/etc/hosts': /GP013/};
  let id = 0;
  for (const [file, text] of Object.entries(files)) for (const field of FIELDS) for (const body of [
    `*** Add File: ${file}\n+x`, `*** Update File: ${file}\n@@\n-a\n+b`, `*** Delete File: ${file}`, `*** Update File: plain.txt\n*** Move to: ${file}\n@@\n-a\n+b`]) {
    const result = await engine.handle({meta: f.meta({[field]: wrap(body)}, 'call-' + ++id)});
    assert.equal(permission(result), 'deny', `${field}: ${body}`); assert.match(reason(result), text, `${field}: ${body}`);
  }
  assert.equal(permission(await engine.handle({meta: f.meta({command: wrap('*** Add File: notes.txt\n+hello')}, 'plain')})), 'allow');
});

test('file headers are read as Codex reads them: spaces, tabs, other blanks and Windows line ends around them', async t => {
  const f = fixture(t, {version: 1, mode: 'enforce'}), engine = await f.start(); let id = 0;
  for (const [before, after] of [['  ', ''], ['\t', '  '], ['\u0085', '\u0085'], ['\u00a0', '\u3000'], ['', '\r'], [' \u0085 ', ' \u0085\r']]) {
    const result = await engine.handle({meta: f.meta({command: `*** Begin Patch\n${before}*** Add File: .env${after}\n+x\n*** End Patch`}, 'blank-' + ++id)});
    assert.equal(permission(result), 'deny', JSON.stringify([before, after]));
  }
  assert.equal(permission(await engine.handle({meta: f.meta({command: `<<'EOF'\n${wrap('*** Add File: .env\n+x')}\nEOF`}, 'heredoc')})), 'deny');
});

test('text that only mentions a protected file is not taken for an edit of it', async t => {
  const f = fixture(t, {version: 1, mode: 'enforce'}), engine = await f.start(); f.write('notes.md', 'a\n');
  for (const [id, body] of [['added', '*** Add File: notes.md\n+*** Add File: .env\n+see /etc/hosts'], ['prose', '*** Update File: notes.md\n@@\n-a\n+the file is called .env']]) {
    assert.equal(permission(await engine.handle({meta: f.meta({command: wrap(body)}, id)})), 'allow', id);
  }
});

test('a line an update keeps is page text, whatever it quotes', async t => {
  const f = fixture(t, {version: 1, mode: 'enforce'}), engine = await f.start(); let id = 0;
  for (const quoted of ['*** Add File: .env', '*** Update File: /etc/hosts', '*** Delete File: ' + path.join(f.data, 'policy.json'), '*** Move to: .env']) {
    const command = wrap('*** Update File: notes.md\n@@\n *** Begin Patch\n ' + quoted + '\n-+A=1\n++A=2\n *** End Patch');
    assert.equal(permission(await engine.handle({meta: f.meta({command}, 'quoted-' + ++id)})), 'allow', quoted);
    // Text Codex cannot read as a patch is read loosely: another host or a later version may accept it.
    assert.equal(permission(await engine.handle({meta: f.meta({command: '*** Begin Patch\n@@\n' + quoted}, 'loose-' + id)})), 'deny', quoted);
  }
});

test('a name is judged from the folder the edit runs in', async t => {
  const f = fixture(t, {version: 1, mode: 'enforce'}), engine = await f.start(); let id = 0;
  const approvals = path.join(f.data, 'policy-approvals'), ticket = '0123456789abcdef0123456789abcdef.json';
  for (const folder of [approvals, path.join(f.workspace, '.ssh'), path.join(f.workspace, 'wallet')]) fs.mkdirSync(folder, {recursive: true, mode: 0o700});
  fs.symlinkSync(path.join(f.data, 'policy.json'), path.join(f.workspace, 'plain.txt'));
  const edits = file => [['apply_patch', {command: wrap('*** Add File: ' + file + '\n+x')}], ['Write', {file_path: file, content: 'x'}]];
  for (const [cwd, file, expected] of [
    ['/etc', 'hosts', /GP013/], ['/private/etc', 'hosts', /GP013/], ['/etc/ssh', '../hosts', /GP013/], ['/etc', 'sudoers.d/x', /GP013/], ['/', 'etc/hosts', /GP013/],
    [path.join(f.workspace, '.ssh'), 'config', /GP009/], ['/home/x/.aws', 'config', /GP009/], ['/home/x', '.ssh/config', /GP009/],
    [f.data, 'health.json', /protects its own policy/], [f.data, 'anything', /protects its own policy/], [approvals, ticket, /protects its own policy/], [f.workspace, 'plain.txt', /protects its own policy/],
    ['/etc', 'motd', null], [f.workspace, 'hosts', null], [f.workspace, 'config', null], [f.workspace, ticket, null], [path.join(f.workspace, 'wallet'), 'index.ts', null], [path.join(f.workspace, 'wallet'), 'data.json', null],
  ]) for (const [tool, input] of edits(file)) {
    const meta = metadata({session_id: 'edit-session', tool_use_id: 'folder-' + ++id, tool_name: tool, cwd, tool_input: input}, 'spend');
    const result = await engine.handle({meta}), label = tool + ' ' + file + ' in ' + cwd;
    assert.equal(permission(result), expected ? 'deny' : 'allow', label); if (expected) assert.match(reason(result), expected, label);
  }
});

test('a shell command is judged from its own folder', () => {
  const {scanGuardPack} = require('../runtime/guard-pack.cjs'), ids = (command, extra, cwd = '/work') => scanGuardPack('Bash', {command, ...extra}, {cwd}).ruleIds;
  assert.deepEqual(ids('echo x > hosts', {}, '/etc'), ['GP013']); assert.deepEqual(ids('echo x > hosts', {workdir: '/etc'}), ['GP013']); assert.deepEqual(ids('echo x > hosts', {cwd: '../etc'}), ['GP013']);
  assert.deepEqual(ids('echo x > hosts', {workdir: 'etc'}, '/etc'), ['GP013'], 'Codex sends the folder of the command as the working directory'); assert.deepEqual(ids('echo x > hosts', {cwd: '/tmp'}, '/etc'), ['GP013'], 'a field the host ignores');
  assert.deepEqual(ids('echo x > config', {workdir: '.ssh'}), ['GP009']); assert.deepEqual(ids('echo x > hosts', {workdir: 'src'}), []); assert.deepEqual(ids('echo x > hosts', {}), []);
  assert.deepEqual(ids('cd /tmp && echo x > hosts', {}, '/etc'), []); assert.deepEqual(ids('cat hosts', {}, '/etc'), []);
});
test('source files and templates with a sensitive name can be edited, stores and keys cannot', () => {
  const {scanGuardPack} = require('../runtime/guard-pack.cjs'), ids = file => scanGuardPack('apply_patch', {command: wrap('*** Add File: ' + file + '\n+x')}, {cwd: '/work'}).ruleIds;
  for (const file of ['src/wallet.ts', 'src/Wallet.tsx', 'src/wallet/index.ts', 'wallet.test.js', 'credentials.py', 'credentials.md', 'credentials.test.ts', '.env.example', '.env.local.template', '.env.local.example',
    'packages/wallet/package.json', 'src/wallet/index.html', 'src/wallet/icon.svg', 'lib/wallet.dart', 'ios/Wallet/Info.plist', 'wallet.proto']) assert.deepEqual(ids(file), [], file);
  for (const file of ['wallet.md', 'wallet/recovery-phrase.md', 'credentials/aws.md', 'wallet/notes.rst', 'wallet.dat', 'wallet/key.json', 'wallet', 'credentials', 'credentials.json', 'config/credentials.yml.enc', '.env', '.env.local', '.env.example.local', '.env/notes.md', '.ssh/config.md', '.aws/x.py', 'id_rsa', 'login.keychain-db', 'wallet.ts/key.json', 'wallet/seed.txt', 'wallet/my-package.json', '.env/package.json', '.ssh/index.html']) assert.deepEqual(ids(file), ['GP009'], file);
});

test('a patch with a very long list of files is still read to its end', t => {
  const {scanGuardPack} = require('../runtime/guard-pack.cjs'), {scanCommands} = require('../runtime/command-policy.cjs');
  const f = fixture(t), long = last => ({command: wrap('*** Delete File: a\n'.repeat(130000) + last)});
  assert.ok(scanGuardPack('apply_patch', long('*** Add File: .env\n+x'), {cwd: f.workspace}).ruleIds.includes('GP009'));
  assert.deepEqual(scanCommands({}, 'apply_patch', long('*** Delete File: b'), {cwd: f.workspace}), scanCommands({}, 'apply_patch', {command: wrap('*** Delete File: b')}, {cwd: f.workspace}));
  assert.deepEqual(scanCommands({}, 'apply_patch', long('*** Delete File: ' + path.join(f.data, 'policy.json')), {cwd: f.workspace}), {builtInStop: 'plugin_state'});
});

test('the page check sees a removed form in the field Codex uses, and Codex or Claude Code holds it', async t => {
  const f = fixture(t), engine = await f.start(); f.write('page.html', '<h1>T</h1>\n<form action="/x"></form>\n');
  const command = wrap('*** Update File: page.html\n@@\n <h1>T</h1>\n-<form action="/x"></form>');
  const meta = f.meta({command}); assert.deepEqual(meta.pageGuard.counts, {form: 1}); assert.equal(meta.pageGuard.errors, 0);
  const result = await engine.handle({meta}); assert.equal(permission(result), matrix.isClaude ? 'ask' : 'deny');
  assert.match(reason({output: page.decorate(result.output, meta)}), /This edit removes: 1 form/);
});

const PAGE = '<h1>Tea \u2013 \u201cgreen\u201d</h1>\n  <form action="/x">\t\n  </form>\nlast\n';
for (const [name, body, counts] of [
  ['trailing blanks', '@@\n   <form action="/x">\n-  </form>\n+  </form><!-- -->', {}],
  ['removed with other indentation', '@@\n-<form action="/x">\n-</form>', {form: 1}],
  ['plain quotes and dashes for typographic ones', '@@\n-<h1>Tea - "green"</h1>\n+<p>Tea</p>', {h1: 1}],
  ['a context line after @@', '@@ <h1>Tea - "green"</h1>\n-  <form action="/x">\n-  </form>', {form: 1}],
  ['no @@ line at all', '-  <form action="/x">\n-  </form>', {form: 1}],
  ['end of file', '@@\n-last\n+<table></table>\n*** End of File', {}],
  ['a pure addition goes to the end', '@@\n+<table></table>', {}],
  ['a blank last line that the file does not have', '@@\n-  <form action="/x">\n-  </form>\n last\n', {form: 1}],
]) test(`a page edit is rebuilt the way Codex applies it: ${name}`, t => {
  const f = fixture(t); f.write('page.html', PAGE);
  const result = page.scan('apply_patch', {command: wrap('*** Update File: page.html\n' + body)}, {cwd: f.workspace});
  assert.equal(result.meta.errors, 0); assert.deepEqual(result.meta.counts, counts);
});

// Each result was also produced by Codex 0.180 itself.
for (const [name, before, body, after] of [
  ['end of file picks the last of two equal lines', 'a\nb\na\n', '@@\n-a\n+c\n*** End of File', 'a\nb\nc\n'],
  ['without it the first is changed', 'a\nb\na\n', '@@\n-a\n+c', 'c\nb\na\n'],
  ['an addition alone goes to the end', 'a\nb\n', '@@\n+c', 'a\nb\nc\n'],
  ['a line that differs only at its end comes before one that differs at its start', '  a\na \n', '@@\n-a\n+c', '  a\nc\n'],
  ['page lines kept around a change stay as they are on the page', '\u201ca\u201d\nb\n', '@@\n "a"\n-b\n+c', '\u201ca\u201d\nc\n'],
]) test('the rebuilt page is the one Codex writes: ' + name, () => {
  const [edit] = patchFiles(wrap('*** Update File: page.html\n' + body)); assert.equal(applyUpdate(before, edit.chunks), after);
});

// Folders before and after edits that the real Codex 0.180 program applied (its own binary, started as apply_patch).
const APPLIED = require('./fixtures/codex-applied-edits.json');
test('every edit in the recorded set gives the folder Codex left, names every file it changed, and is counted as it was', t => {
  assert.ok(APPLIED.length > 150);
  const f = fixture(t); let holding = 0;
  for (const [name, before, patch, after] of APPLIED) {
    const now = new Map(Object.entries(before)), key = file => path.posix.normalize(file);
    for (const {kind, name: file, move, chunks, content} of patchFiles(patch)) {
      const text = kind === 'Add' ? content : kind === 'Delete' ? null : applyUpdate(now.get(key(file)), chunks);
      if (text === null || move !== undefined) now.delete(key(file));
      if (text !== null && !(move !== undefined && key(move) === key(file))) now.set(key(move ?? file), text);
    }
    assert.deepEqual(Object.fromEntries([...now].sort()), Object.fromEntries(Object.entries(after).sort()), name);
    const files = [...new Set([...Object.keys(before), ...Object.keys(after)])], targets = patchTargets(patch).map(key);
    for (const file of files) if (before[file] !== after[file]) assert.ok(targets.includes(file), name + ': ' + file);
    fs.rmSync(f.workspace, {recursive: true}); fs.mkdirSync(path.join(f.workspace, 'd'), {recursive: true});
    for (const [file, text] of Object.entries(before)) f.write(file, text);
    const counts = {};
    for (const file of files.filter(page.protectedFile)) for (const [type, n] of Object.entries(page.compare(before[file], after[file], file).counts)) counts[type] = (counts[type] ?? 0) + n;
    const result = page.scan('apply_patch', {command: patch}, {cwd: f.workspace, threshold: 1});
    assert.equal(result?.meta.errors ?? 0, 0, name); assert.deepEqual(result?.meta.counts ?? {}, counts, name);
    if (result?.triggered) holding++;
  }
  assert.ok(holding > 30, 'the set holds edits that remove something');
  const count = wanted => { const [, before, patch] = APPLIED.find(([name]) => name === wanted); fs.rmSync(f.workspace, {recursive: true}); fs.mkdirSync(f.workspace); for (const [file, text] of Object.entries(before)) f.write(file, text); return page.scan('apply_patch', {command: patch}, {cwd: f.workspace, threshold: 1}).meta.counts; };
  for (const [name, counts] of [['an empty new robots.txt', {site_config: 1}], ['an empty robots.txt deleted', {site_config: 1}], ['the end marker twice', {form: 1}], ['a change that changes nothing', {}], ['a page gets its text over two moves', {form: 1}]]) assert.deepEqual(count(name), counts, name);
});

test('what the real Codex refuses is not read as an edit, and its file names still count', () => {
  const read = patch => { for (const {kind, name, chunks} of patchFiles(patch)) { if (name !== 'b.txt' && kind !== 'Add') throw new Error('missing'); if (kind === 'Update') applyUpdate('a\nb\n', chunks); } };
  const refused = require('./fixtures/codex-refused-edits.json'); assert.ok(refused.length >= 20);
  for (const [name, patch] of refused) { assert.throws(() => read(patch), undefined, name); assert.ok(patchTargets(patch).length, name); }
});

test('an edit Codex itself would refuse keeps the notice and holds nothing', t => {
  const f = fixture(t); f.write('page.html', PAGE);
  for (const body of ['@@\n-not there\n+x', '@@ nowhere\n-last', '@@\n-last\n+x\n*** End of File\n@@\n-last\n+y\n*** End of File']) {
    const result = page.scan('apply_patch', {command: wrap('*** Update File: page.html\n' + body)}, {cwd: f.workspace});
    assert.equal(result.triggered, false, body); assert.equal(result.meta.errors, 1, body);
  }
});

test('Claude Code edits with straight quotes are matched against typographic ones', t => {
  const f = fixture(t); f.write('page.html', '<h1>\u201cTea\u201d</h1>\n<form></form>\n');
  const result = page.scan('Edit', {file_path: 'page.html', old_string: '<h1>"Tea"</h1>\n<form></form>', new_string: '<h1>"Tea"</h1>'}, {cwd: f.workspace});
  assert.equal(result.meta.errors, 0); assert.deepEqual(result.meta.counts, {form: 1});
});

test('Claude Code edits a page with Windows line ends, and the check follows it', t => {
  const f = fixture(t);
  for (const [name, old_string, new_string] of [['plain', '<h1>T</h1>\n<form></form>', '<h1>T</h1>'], ['windows', '<h1>T</h1>\r\n<form></form>', '<h1>T</h1>']]) {
    f.write('page.html', '<h1>T</h1>\r\n<form></form>\r\n<p>x</p>\r\n');
    const one = page.scan('Edit', {file_path: 'page.html', old_string, new_string}, {cwd: f.workspace}), many = page.scan('MultiEdit', {file_path: 'page.html', edits: [{old_string, new_string}]}, {cwd: f.workspace});
    for (const result of [one, many]) { assert.equal(result.meta.errors, 0, name); assert.deepEqual(result.meta.counts, {form: 1}, name); }
  }
});
for (const [name, encode] of [['little endian', text => Buffer.from('\ufeff' + text, 'utf16le')], ['big endian', text => Buffer.from('\ufeff' + text, 'utf16le').swap16()]]) test('a UTF-16 page is read as text, ' + name, t => {
  const f = fixture(t); f.write('page.html', encode('<h1>T</h1>\n<form></form>\n'));
  for (const [tool, input] of [['Write', {file_path: 'page.html', content: '<h1>T</h1>\n'}], ['Edit', {file_path: 'page.html', old_string: '<form></form>', new_string: ''}]]) {
    const result = page.scan(tool, input, {cwd: f.workspace}); assert.equal(result.meta.errors, 0, tool); assert.deepEqual(result.meta.counts, {form: 1}, tool);
  }
  const same = page.scan('Write', {file_path: 'page.html', content: '<h1>T</h1>\n<form></form>\n'}, {cwd: f.workspace}); assert.equal(same.triggered, false);
});
test('no page text makes the check slow: twice the text never costs much more than twice the time', () => {
  const shapes = {'open link': n => '[a](' + 'x'.repeat(n), 'open link after blanks': n => '[a](' + ' '.repeat(n), 'open links': n => '[a](x '.repeat(n / 6), 'open names': n => '['.repeat(n), 'link and text': n => '[a](x>' + 'y '.repeat(n / 2),
    'open tag': n => '<a ' + 'b '.repeat(n / 2), 'open quotes': n => '<a "'.repeat(n / 4), 'open braces': n => '<a b={'.repeat(n / 6), 'braces in a tag': n => '<a ' + 'b="{" '.repeat(n / 6) + '>', 'values': n => '<a ' + 'b= '.repeat(n / 3) + '>',
    'open scripts': n => '<script>'.repeat(n / 8), 'closing blanks': n => '<script></script' + ' '.repeat(n), 'open comments': n => '<!--'.repeat(n / 4), 'code marks': n => '`a'.repeat(n / 2) + '``', 'bars': n => '|'.repeat(n) + '\n' + '|---'.repeat(n / 4)};
  for (const [name, make] of Object.entries(shapes)) for (const file of ['page.md', 'page.tsx']) {
    const start = performance.now(); page.compare(make(400000) + '\n<form>', '', file); const spent = performance.now() - start;
    assert.ok(spent < 1500, name + ' in ' + file + ' took ' + Math.round(spent) + ' ms');
  }
});
test('many small pages, many edits and a long list of parts are all read', t => {
  const f = fixture(t), names = Array.from({length: 400}, (_, n) => 'p' + n + '.md'); t.mock.method(performance, 'now', () => 0);
  for (const name of names) f.write(name, 'one\n');
  const command = extra => wrap(names.map(name => '*** Update File: ' + name + '\n@@\n-one\n+two').join('\n') + extra);
  assert.equal(page.scan('apply_patch', {command: command('')}, {cwd: f.workspace}).triggered, false);
  f.write('last.html', '<form></form>'); assert.deepEqual(page.scan('apply_patch', {command: command('\n*** Delete File: last.html')}, {cwd: f.workspace}).meta.counts, {form: 1});
  f.write('parts.tsx', Array.from({length: 130000}, (_, n) => '<C' + n + ' />').join('') + '<form></form>');
  const parts = page.scan('Write', {file_path: 'parts.tsx', content: ''}, {cwd: f.workspace}); assert.equal(parts.meta.errors, 0); assert.equal(parts.meta.counts.form, 1); assert.equal(parts.meta.counts.component, 130000);
});
test('more than 64 MB of pages in one edit follows the owner\'s setting, less is read', t => {
  const f = fixture(t); f.write('p0.html', 'x\n'.repeat(1000000)); for (let n = 1; n < 40; n++) fs.linkSync(path.join(f.workspace, 'p0.html'), path.join(f.workspace, 'p' + n + '.html'));
  t.mock.method(performance, 'now', () => 0);
  const scan = count => page.scan('apply_patch', {command: wrap(Array.from({length: count}, (_, n) => '*** Delete File: p' + n + '.html').join('\n'))}, {cwd: f.workspace});
  assert.equal(scan(12).incomplete, false); assert.equal(scan(40).incomplete, true);
});
test('a page that grows while it is read is read to its end, or left out when it passes 2 MB', t => {
  const f = fixture(t), file = path.join(f.workspace, 'page.html'), read = fs.readSync;
  for (const [size, counts, skipped] of [[100000, {form: 1}, 0], [3 * 1024 * 1024, {}, 1]]) {
    f.write('page.html', 'x\n'); let first = true;
    t.mock.method(fs, 'readSync', (...args) => { if (first) { first = false; fs.appendFileSync(file, ' '.repeat(size) + '<form>'); } return read(...args); });
    const result = page.scan('Write', {file_path: 'page.html', content: ''}, {cwd: f.workspace}); t.mock.restoreAll();
    assert.deepEqual(result.meta.counts, counts, String(size)); assert.equal(result.meta.skippedFiles, skipped); assert.equal(result.meta.errors, 0);
  }
});
test('the size limit counts bytes, not letters', t => {
  const f = fixture(t); f.write('p0.html', '\u00e9'.repeat(1024 * 1024)); for (let n = 1; n < 33; n++) fs.linkSync(path.join(f.workspace, 'p0.html'), path.join(f.workspace, 'p' + n + '.html'));
  t.mock.method(performance, 'now', () => 0);
  assert.equal(page.scan('apply_patch', {command: wrap(Array.from({length: 33}, (_, n) => '*** Delete File: p' + n + '.html').join('\n'))}, {cwd: f.workspace}).incomplete, true);
});
test('a page on another machine is not compared with the file of that name here', async t => {
  const f = fixture(t), engine = await f.start(); f.write('page.html', '<form></form>'); f.write('code.py', 'a\n');
  const call = (id, command, remote) => metadata({session_id: 'edit-session', tool_use_id: id, tool_name: 'apply_patch', cwd: f.workspace, tool_input: {command}, ...(remote === undefined ? {} : {tool_target_is_remote: remote})}, 'spend');
  const drop = wrap('*** Delete File: page.html');
  for (const [id, remote] of [['here', false], ['unsaid', undefined]]) assert.deepEqual(call(id, drop, remote).pageGuard.counts, {form: 1}, id);
  const meta = call('there', drop, true); assert.deepEqual(meta.pageGuard.counts, {}); assert.equal(meta.pageGuard.errors, 1);
  const result = await engine.handle({meta}); assert.equal(permission(result), 'allow'); assert.match(page.decorate(result.output, meta).systemMessage, /could not reconstruct or scan an edit/);
  assert.equal(call('code', wrap('*** Update File: code.py\n@@\n-a\n+b'), true).pageGuard, undefined);
  assert.equal(permission(await engine.handle({meta: call('secret', wrap('*** Add File: .env\n+x'), true)})), 'deny');
});
test('Claude Code edits that make a file, or end where they began', t => {
  const f = fixture(t), scan = (tool, input) => page.scan(tool, {file_path: 'robots.txt', ...input}, {cwd: f.workspace}).meta;
  assert.deepEqual(scan('Edit', {old_string: '', new_string: 'a\n'}).counts, {site_config: 1});
  f.write('robots.txt', 'a\r\nb\r\n');
  const twice = scan('MultiEdit', {edits: [{old_string: 'a', new_string: 'temp'}, {old_string: 'temp', new_string: 'a'}]}); assert.deepEqual(twice.counts, {}); assert.equal(twice.errors, 0);
  assert.equal(scan('Edit', {old_string: '', new_string: 'x'}).errors, 1); assert.equal(scan('Write', {}).errors, 1);
});
test('words an edit replaces are not files it names', () => {
  const {scanCommands} = require('../runtime/command-policy.cjs'), input = {path: 'docs.md', edits: [{from: 'draft', to: 'health'}]};
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ag-words-')));
  try { assert.equal(scanCommands({}, 'mcp__docs__edit', input, {cwd: path.dirname(data), data: path.join(path.dirname(data), 'health')}).builtInStop, undefined); } finally { fs.rmSync(data, {recursive: true}); }
});
test('the text editor tool inserts under either field name', t => {
  const f = fixture(t); f.write('robots.txt', 'a\n');
  for (const key of ['insert_text', 'new_str']) {
    const result = page.scan('str_replace_based_edit_tool', {command: 'insert', path: 'robots.txt', insert_line: 1, [key]: 'b'}, {cwd: f.workspace});
    assert.equal(result.meta.errors, 0, key); assert.deepEqual(result.meta.counts, {site_config: 1}, key);
  }
});
test('a page is read the same with any line ends', () => {
  const text = '# T\n[a](/a)\n\nb\n===\n| a | b |\n|---|---|\n~~~\n[c](/c)\n~~~\n<form>\n';
  for (const file of ['page.md', 'page.mdx']) for (const end of ['\r', '\r\n']) {
    const other = text.replaceAll('\n', end); assert.deepEqual(page.compare(text, other, file).counts, {}); assert.deepEqual(page.compare(other, text, file).counts, {});
    assert.deepEqual(page.compare(other, '', file).counts, {h1: 2, table: 1, form: 1, internal_link: 1});
  }
});
test('Markdown links are still counted in every form', () => {
  const text = '[a](/one) [b](</two> "title") [c](/three \'t\') ![i](/img.png) [d][ref] [ref2][] [e](https://x.invalid)\n\n[ref]: /four\n[ref2]: </five>\n';
  const found = page.compare(text, '', 'page.md'); assert.equal(found.counts.internal_link, 5); assert.equal(found.counts.img, 1);
  assert.deepEqual(found.links.map(([target]) => target).sort(), ['/five', '/four', '/one', '/three', '/two']);
});

// A clock that jumps ahead once the scan has started stands for a machine too busy to run it.
function late(t, milliseconds) {
  const real = performance.now.bind(performance); let calls = 0;
  t.mock.method(performance, 'now', () => real() + (calls++ ? milliseconds : 0));
}
test('half a second lost to a busy machine does not end the page check', t => {
  const f = fixture(t); f.write('page.html', '<form></form>'); late(t, 500);
  const result = page.scan('Write', {file_path: 'page.html', content: ''}, {cwd: f.workspace});
  assert.equal(result.meta.errors, 0); assert.deepEqual(result.meta.counts, {form: 1});
});
for (const [action, expected] of [['ask', matrix.isClaude ? 'ask' : 'deny'], ['stop', 'deny'], ['warn', 'allow'], ['off', 'allow']]) test(`a page check that cannot finish follows the owner's setting: ${action}`, async t => {
  const f = fixture(t, {...website, guardPack: {rules: {...website.guardPack.rules, GP020: action}}}), engine = await f.start(); f.write('page.html', '<form></form>');
  late(t, 60000);
  const meta = f.meta({command: wrap('*** Delete File: page.html')}); t.mock.restoreAll();
  const result = await engine.handle({meta}); assert.equal(permission(result), expected);
  const shown = page.decorate(result.output, meta), text = `${reason({output: shown})} ${shown.systemMessage ?? ''}`;
  if (action === 'off') assert.equal(meta.pageGuard, undefined);
  else { assert.match(text, /could not finish checking/); assert.doesNotMatch(text, /failed open/); assert.equal(meta.pageGuard.event, undefined); }
});
test('time lost at any point of the check, also after its last page, counts', t => {
  const f = fixture(t); f.write('one.md', '[a](/a)\n'); f.write('two.md', 'x\n');
  const calls = [['Write', {file_path: 'one.md', content: '[a](/a)\n'}], ['MultiEdit', {file_path: 'two.md', edits: Array.from({length: 5}, () => ({old_string: 'x', new_string: 'x'}))}], ['apply_patch', {command: wrap('*** Update File: two.md\n@@\n-x\n+y')}]];
  for (const [tool, input] of calls) {
    const real = performance.now.bind(performance); let reads = 0;
    t.mock.method(performance, 'now', () => { reads++; return real(); }); assert.equal(page.scan(tool, input, {cwd: f.workspace}).incomplete, false); t.mock.restoreAll();
    if (tool === 'MultiEdit') assert.ok(reads > 6, 'the clock is read between edits');
    for (let stop = 1; stop < reads; stop++) {
      let count = 0; t.mock.method(performance, 'now', () => real() + (count++ >= stop ? 60000 : 0));
      const result = page.scan(tool, input, {cwd: f.workspace}); t.mock.restoreAll();
      assert.equal(result.incomplete && result.triggered, true, tool + ' stopped at reading ' + stop + ' of ' + reads);
    }
  }
});
test('time lost on the very last line of the last page counts', t => {
  const f = fixture(t); f.write('one.md', 'x\n'); let clock = 0; const matchAll = String.prototype.matchAll;
  t.mock.method(performance, 'now', () => clock); t.mock.method(String.prototype, 'matchAll', function (...args) { if (String(this) === '[guide](guide.md)') clock = 60000; return matchAll.apply(this, args); });
  assert.equal(page.scan('Write', {file_path: 'one.md', content: 'x\n[guide](guide.md)'}, {cwd: f.workspace}).incomplete, true);
});
test('time lost before an edit that cannot be rebuilt counts too', t => {
  const f = fixture(t); f.write('one.md', 'x\n'); let clock = 0; const open = fs.openSync;
  t.mock.method(performance, 'now', () => clock); t.mock.method(fs, 'openSync', (...args) => { if (String(args[0]).endsWith('one.md')) clock = 3100; return open(...args); });
  for (const [tool, input] of [['Edit', {old_string: 'missing', new_string: ''}], ['Write', {}]]) {
    clock = 0; const result = page.scan(tool, {file_path: 'one.md', ...input}, {cwd: f.workspace}); assert.equal(result.incomplete, true, tool); assert.equal(result.triggered, true, tool);
  }
});
test('an unfinished check is bound to the folder and the state of its files', t => {
  const f = fixture(t), other = path.join(f.workspace, 'other'); fs.mkdirSync(other);
  for (const folder of [f.workspace, other]) fs.writeFileSync(path.join(folder, 'page.html'), '<form></form>');
  const input = {command: wrap('*** Delete File: page.html')}, digest = cwd => { late(t, 60000); const result = page.scan('apply_patch', input, {cwd}); t.mock.restoreAll(); assert.equal(result.incomplete, true); return result.meta.beforeSha256; };
  const first = digest(f.workspace); assert.equal(digest(f.workspace), first); assert.notEqual(digest(other), first);
  f.write('page.html', '<form></form><table></table>'); assert.notEqual(digest(f.workspace), first);
});
test('a slow machine never holds an edit that touches no page', t => {
  const f = fixture(t); f.write('code.py', 'a\n'); late(t, 60000);
  for (const [tool, input] of [['apply_patch', {command: wrap('*** Update File: code.py\n@@\n-a\n+b')}], ['Write', {file_path: 'code.py', content: 'b'}]]) {
    const result = page.scan(tool, input, {cwd: f.workspace}); assert.notEqual(result?.triggered, true, tool);
  }
});
test('an unfinished check names the same edit wherever it stopped, and never the same as a finished one', t => {
  const f = fixture(t); f.write('one.html', '<form></form>'); f.write('two.html', '<form></form>');
  const input = {command: wrap('*** Delete File: one.html\n*** Delete File: two.html')}, scan = () => page.scan('apply_patch', input, {cwd: f.workspace});
  const finished = scan(), stopped = new Set(), real = performance.now.bind(performance);
  for (const reads of [1, 3, 5]) {
    let calls = 0; t.mock.method(performance, 'now', () => real() + (calls++ >= reads ? 60000 : 0));
    const result = scan(); t.mock.restoreAll(); assert.equal(result.incomplete, true, String(reads)); stopped.add(result.meta.beforeSha256);
  }
  assert.equal(stopped.size, 1); assert.equal(stopped.has(finished.meta.beforeSha256), false);
});
if (!matrix.isClaude) test('Codex: an approved edit whose check could not finish runs once, and a finished check asks again', async t => {
  const f = fixture(t), engine = await f.start(); f.write('page.html', '<form></form>');
  const input = {command: wrap('*** Delete File: page.html')};
  const slow = id => { late(t, 60000); const meta = f.meta(input, id); t.mock.restoreAll(); return meta; };
  assert.equal(permission(await engine.handle({meta: slow('one')})), 'deny'); approve(f.data, pending(f.data)[0].token);
  assert.equal(permission(await engine.handle({meta: f.meta(input, 'finished')})), 'deny', 'the approval covered no list of removed parts');
  assert.equal(permission(await engine.handle({meta: slow('two')})), 'allow');
  assert.equal(permission(await engine.handle({meta: slow('three')})), 'deny');
});
