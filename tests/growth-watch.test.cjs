'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createGrowthWatch, readGrowth, notice, shortName, gigabytes, minutes, FILE } = require('../runtime/growth-watch.cjs');

const GIB = 1e9;   // the unit shown: decimal gigabytes, as on the status band
const settle = async () => { for (let index = 0; index < 20; index++) await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setTimeout(resolve, 20)); };
const until = async check => { for (let index = 0; index < 400; index++) { if (check()) return true; await new Promise(resolve => setTimeout(resolve, 5)); } return false; };
const idOf = pid => String(pid).padStart(12, '0').replace(/[^0-9]/g, '0');
// A write that was in flight when a watch stopped may land a moment later (and is then removed): removal retries.
function folder(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-growth-')); t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10, retryDelay: 50})); return dir; }
const finding = (pid, command, extra = {}) => ({key: `${pid}|s`, id: idOf(pid), sizeAt: 1000, pid, startedAt: 's', command, namedAt: 1, origin: 'grew', namedBytes: 4.4 * GIB,
  sizeBytes: 4.4 * GIB, peakBytes: 4.4 * GIB, grewBytes: 2.8 * GIB, grewOverMs: 120_000, lastGrewAt: 1, status: 'growing', stopSentAt: null, ...extra});
// Stands in for Burn's runner: no process is read and nothing is signalled.
function fakeRunner(script = {}) {
  const made = [];
  class Runner {
    constructor(options) { this.options = options; this.findings = script.findings ?? []; this.stops = []; this.stopped = 0; made.push(this); }
    start() { return script.start ?? true; }
    stop() { this.stopped++; }
    view() { return {sampledAt: script.sampledAt ?? 1000, findings: this.findings}; }
    async stopFinding(key, shown) { this.stops.push(key); this.shown = shown; if (script.throws) throw new Error('x'); return script.answer ?? {outcome: 'sent', reason: 'Asked it to stop.'}; }
    step(fresh = []) { this.options.onStep({fresh}); }
  }
  return {Runner, made};
}

test('only the program and its script name leave the worker, never the arguments', () => {
  assert.equal(shortName('node /Users/someone/.npm/firebase-tools/lib/bin/firebase.js mcp --token=sk-secret-123'), 'node firebase.js');
  assert.equal(shortName('/usr/local/bin/python3.12 -m http.server --dir /private/x'), 'python3.12');
  assert.equal(shortName('python3 /repo/train.py --key abc'), 'python3 train.py');
  assert.equal(shortName('/Applications/Google Chrome.app/Contents/MacOS/Google'), 'Google');
  assert.equal(shortName('rustc --crate-name app src/main.rs'), 'rustc');
  assert.equal(shortName('node -r /tmp/hook.js /x/cli.js'), 'node', 'an option with a separate value: what follows is not certain, so only the program');
  // Keys and private file names passed as arguments, in the shapes real tools use.
  assert.equal(shortName('bun run send --key SG.abcd1234efgh5678.ijkl9012mnop3456'), 'bun');
  assert.equal(shortName('python3 -m worker --jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig'), 'python3');
  assert.equal(shortName('node --env-file /Users/dev/.env.secret app.js'), 'node');
  assert.equal(shortName('node app.js someone@example.com /private/keys/id.pem'), 'node app.js');
  assert.equal(shortName('node deploy prod.example.com'), 'node');
  assert.equal(shortName('node --unknown-option value.with.dots /repo/app.js'), 'node');
  assert.equal(shortName('java -cp /libs/a.jar:/libs/b.jar com.example.Main --password x.y'), 'java');
  assert.equal(shortName('java -Xmx4g -jar /opt/gradle/lib/gradle-launcher.jar build'), 'java gradle-launcher.jar');
  assert.equal(shortName('ruby /repo/bin/server.rb -p 3000'), 'ruby server.rb');
  assert.equal(shortName('deno run --allow-net main.ts'), 'deno');
  assert.equal(minutes(120_000), '2 minutes');
  assert.equal(minutes(240_000), '4 minutes');
  assert.equal(minutes(20_000), '1 minute');
  assert.equal(minutes(undefined), 'a few minutes');
  assert.equal(minutes(0), 'a few minutes');
  assert.equal(minutes(-5), 'a few minutes');
  // Flags that take no value do not hide the script; a flag that might take one, inline code, a module or stdin shows only the program.
  assert.equal(shortName('python3 -I /app/worker.py /private/client_secret.py'), 'python3 worker.py');
  assert.equal(shortName('python3 -u -B /app/leak.py'), 'python3 leak.py');
  assert.equal(shortName('python3 -W ignore /app/leak.py'), 'python3');
  assert.equal(shortName('ruby -W /app/server.rb /private/token.rb'), 'ruby server.rb');
  assert.equal(shortName('ruby -I lib /private/token.rb'), 'ruby');
  assert.equal(shortName('node --eval=console.log(1) /private/secret.js'), 'node');
  assert.equal(shortName('node --print=1 /private/secret.js'), 'node');
  assert.equal(shortName('node -e 1 /private/secret.js'), 'node');
  assert.equal(shortName('python3 -mhttp.server /private/secret.py'), 'python3');
  assert.equal(shortName('python3 -cimport_sys /private/secret.py'), 'python3');
  assert.equal(shortName('ruby -e1 /private/secret.rb'), 'ruby');
  assert.equal(shortName('node - /private/secret.js'), 'node');
  assert.equal(shortName('java -cp /libs/a.jar com.example.Main /private/keys.jar'), 'java');
  assert.equal(shortName('java -Dtoken=abc.jar -Xmx2g -jar /opt/app.jar /private/secret.jar'), 'java app.jar');
  assert.equal(shortName('java -jar'), 'java');
  assert.equal(shortName('bun /repo/server.ts'), 'bun server.ts');
  assert.equal(shortName('sh -c "curl https://x/?t=secret"'), 'sh');
  assert.equal(shortName('bash /repo/run.sh --password hunter2'), 'bash');
  assert.equal(shortName('node https://example.com/x.js?token=abc'), 'node');
  assert.equal(shortName('python3 -c "import os;os.system(\'x.y\')"'), 'python3');
  assert.equal(shortName('node --title=secret.key /repo/app.js'), 'node app.js');
  assert.equal(shortName('node --max-old-space-size=8192 --no-warnings /repo/node_modules/typescript/lib/tsserver.js --pipe x.js'), 'node tsserver.js');
  // An empty argument (python running the current folder's __main__.py) shows as two spaces: positions are unknown.
  assert.equal(shortName('python3  PRIVATE_DEMO.py'), 'python3');
  assert.equal(shortName('node  /repo/app.js'), 'node');
  assert.equal(shortName('  node /repo/app.js  '), 'node app.js', 'spaces around the whole line are not arguments');
  // An option that takes its value in the next word is never passed over as if it took none.
  assert.equal(shortName('node --experimental-loader PRIVATE_LOADER.js app.js'), 'node');
  assert.equal(shortName('node --experimental-specifier-resolution node PRIVATE.js'), 'node');
  assert.equal(shortName('node --experimental-vm-modules /repo/node_modules/jest/bin/jest.js --token x.js'), 'node jest.js');
  assert.equal(gigabytes(4294967296), '4.3 GB', 'the same figure the status band gives for the same bytes');
  assert.equal(shortName(''), 'a process');
  assert.equal(shortName(null), 'a process');
  assert.equal(shortName('\u001b[31mevil\u001b[0m; rm'), '31mevil0m');
  assert.equal(gigabytes(4.4 * GIB), '4.4 GB');
  assert.equal(gigabytes(12.6 * GIB), '13 GB');
  assert.equal(gigabytes(Number.NaN), 'an unknown size');
});

test('the watch starts with the first live session, stops with the last, and its file goes away with it', async t => {
  const data = folder(t), {Runner, made} = fakeRunner({findings: [finding(4321, 'node /repo/leak.js --token=abc')]});
  const watch = createGrowthWatch({burn: {}, data, Runner, env: {}, notify: () => true});
  assert.equal(watch.enabled, true);
  assert.equal(watch.sync(false), false);
  assert.equal(made.length, 0, 'nothing runs with no session');
  assert.equal(watch.sync(true), true);
  assert.equal(watch.sync(true), true);
  assert.equal(made.length, 1, 'one runner, however often it is asked');
  made[0].step();
  const file = path.join(data, FILE);
  assert.ok(await until(() => fs.existsSync(file)));
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(written.findings, [{id: '000000004321', pid: 4321, name: 'node leak.js', sizeBytes: 4.4 * GIB, grewBytes: 2.8 * GIB, grewOverMs: 120_000, status: 'growing', origin: 'grew'}]);
  assert.equal(written.sampledAt, 1000);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('token'));
  // A write still in flight when the watch stops must not bring the file back.
  made[0].step();
  assert.equal(watch.sync(false), false);
  assert.equal(made[0].stopped, 1);
  await watch.idle();
  assert.deepEqual(fs.readdirSync(data), [], 'neither the file nor a half-written copy is left');
  assert.equal(watch.sync(true), true);
  assert.equal(made.length, 2);
  watch.stop(); await watch.idle();
});

test('off when Burn has no watch, when the switch says off, when the OS has no reader, and when the runner throws', t => {
  const data = folder(t);
  assert.equal(createGrowthWatch({burn: {}, data, env: {}}).enabled, false);
  assert.equal(createGrowthWatch({burn: undefined, data, env: {}}).sync(true), false);
  const {Runner, made} = fakeRunner();
  assert.equal(createGrowthWatch({burn: {GrowthRunner: Runner}, data, env: {AGENTGUARD_GROWTH_WATCH: '0'}}).sync(true), false);
  assert.equal(made.length, 0);
  assert.equal(createGrowthWatch({burn: {GrowthRunner: Runner}, data, env: {}}).enabled, true);
  const none = fakeRunner({start: false});
  const unsupported = createGrowthWatch({burn: {}, data, Runner: none.Runner, env: {}});
  assert.equal(unsupported.sync(true), false);
  class Broken { constructor() { throw new Error('x'); } }
  assert.equal(createGrowthWatch({burn: {}, data, Runner: Broken, env: {}}).sync(true), false);
});

test('one notice per process that starts climbing; a notice that throws changes nothing', t => {
  const data = folder(t), {Runner, made} = fakeRunner(), shown = [];
  const watch = createGrowthWatch({burn: {}, data, Runner, env: {}, notify: item => { shown.push(item.pid); throw new Error('display'); }});
  watch.sync(true);
  made[0].step([finding(7, 'node a.js'), finding(8, 'node b.js')]);
  made[0].step([]);
  made[0].step(undefined);
  assert.deepEqual(shown, [7, 8]);
});

test('the notice says what and how big in plain words, carries no arguments, and honors Mute and Turn off', t => {
  const data = folder(t), calls = [];
  const launch = (file, args) => { calls.push([file, args]); return {unref() {}}; };
  const item = finding(4321, 'node /x/firebase.js mcp --token=sk-secret');
  assert.equal(notice(item, {data, platform: 'darwin', launch, binary: null}), true);
  assert.equal(calls[0][0], '/usr/bin/osascript');
  const text = calls[0][1].join(' | ');
  assert.match(text, /node firebase\.js is at 4\.4 GB, up 2\.8 GB in 2 minutes/);
  notice({...item, grewOverMs: 240_000, sizeBytes: 14 * GIB, grewBytes: 4 * GIB}, {data, platform: 'darwin', launch, binary: null});
  assert.match(calls.pop()[1].join(' | '), /is at 14 GB, up 4\.0 GB in 4 minutes/);
  assert.match(text, /Nothing was stopped/);
  assert.ok(!text.includes('secret') && !text.includes('--token'));
  assert.equal(notice(item, {data, platform: 'darwin', launch, binary: '/Apps/Notifier'}), true);
  assert.equal(calls[1][0], '/Apps/Notifier');
  assert.equal(notice(item, {data, platform: 'linux', launch, binary: null}), false);
  fs.writeFileSync(path.join(data, 'notify-state.json'), JSON.stringify({off: true}));
  assert.equal(notice(item, {data, platform: 'darwin', launch, binary: null}), false);
  fs.writeFileSync(path.join(data, 'notify-state.json'), JSON.stringify({muteUntil: 2000}));
  assert.equal(notice(item, {data, platform: 'darwin', launch, binary: null, now: 1_000_000}), false);
  assert.equal(notice(item, {data, platform: 'darwin', launch, binary: null, now: 3_000_000}), true);
  assert.equal(notice(item, {data, platform: 'darwin', launch: () => { throw new Error('x'); }, binary: null, now: 3_000_000}), false);
  assert.equal(calls.length, 3);
  // In a test run with the real launcher, nothing reaches a screen.
  assert.equal(notice(item, {data: folder(t), platform: 'darwin'}), false);
});

test('Stop reaches Burn only for a process the person can see: by its id, under its shown name, on a fresh list', async t => {
  let clock = 1000;
  const data = folder(t), {Runner, made} = fakeRunner({findings: [finding(4321, 'node /repo/leak.js')]});
  const watch = createGrowthWatch({burn: {}, data, Runner, env: {}, notify: () => true, now: () => clock});
  assert.deepEqual(await watch.stopProcess('000000004321', 'node leak.js'), {ok: false, outcome: 'refused', reason: 'The memory watch is not running.'});
  watch.sync(true);
  // A process number is not an id: a number can pass to another process.
  for (const bad of [4321, '4321', '000000009999', '', null, undefined, {}, 'ffffffffffff']) {
    const answer = await watch.stopProcess(bad, 'node leak.js');
    assert.equal(answer.ok, false, String(bad));
    assert.match(answer.reason, /not on the list/);
  }
  for (const wrong of [undefined, '', 'node other.js', 'node', 4321]) {
    assert.match((await watch.stopProcess('000000004321', wrong)).reason, /changed since the list was shown/);
  }
  assert.deepEqual(made[0].stops, []);
  assert.deepEqual(await watch.stopProcess('000000004321', 'node leak.js'), {ok: true, outcome: 'sent', reason: 'Asked it to stop.', name: 'node leak.js', pid: 4321, id: '000000004321'});
  assert.deepEqual(made[0].stops, ['4321|s']);
  assert.equal(made[0].shown('node /elsewhere/leak.js --flag'), true);
  assert.equal(made[0].shown('git gc'), false);
  // The last complete sample is 91 seconds old: the status reader shows nothing, so nothing can be chosen.
  clock = 1000 + 91_000;
  assert.match((await watch.stopProcess('000000004321', 'node leak.js')).reason, /out of date/);
  assert.equal(made[0].stops.length, 1);
  clock = 1000;
  // Only the twelve shown can be stopped, and one whose size could not be read for 90 seconds is not shown.
  const many = fakeRunner({findings: [...Array.from({length: 13}, (_, index) => finding(30 + index, 'node /repo/w.js')), finding(99, 'node /repo/old.js', {sizeAt: 1000 - 91_000})]});
  const second = createGrowthWatch({burn: {}, data: folder(t), Runner: many.Runner, env: {}, notify: () => true, now: () => clock});
  second.sync(true);
  assert.equal((await second.stopProcess(idOf(41), 'node w.js')).ok, true);
  assert.match((await second.stopProcess(idOf(42), 'node w.js')).reason, /not on the list/);
  assert.match((await second.stopProcess(idOf(99), 'node old.js')).reason, /not on the list/);
  assert.deepEqual(many.made[0].stops, ['41|s']);
  const refusing = fakeRunner({findings: [finding(5, 'node x.js')], answer: {outcome: 'refused', reason: 'A different program now has that process number. Nothing was sent.'}});
  const third = createGrowthWatch({burn: {}, data: folder(t), Runner: refusing.Runner, env: {}, notify: () => true, now: () => clock});
  third.sync(true);
  assert.equal((await third.stopProcess(idOf(5), 'node x.js')).ok, false);
  const throwing = fakeRunner({findings: [finding(5, 'node x.js')], throws: true});
  const fourth = createGrowthWatch({burn: {}, data: folder(t), Runner: throwing.Runner, env: {}, notify: () => true, now: () => clock});
  fourth.sync(true);
  assert.deepEqual([(await fourth.stopProcess(idOf(5), 'node x.js')).ok, (await fourth.stopProcess(idOf(5), 'node x.js')).outcome], [false, 'refused']);
  for (const each of [watch, second, third, fourth]) { each.stop(); await each.idle(); }
});

test('the list is written off the reply path: a slow disk never holds the worker, and the newest list wins', async t => {
  const data = folder(t), {Runner, made} = fakeRunner({findings: [finding(7, 'node /repo/a.js')]});
  const watch = createGrowthWatch({burn: {}, data, Runner, env: {}, notify: () => true});
  watch.sync(true);
  const real = fs.promises.rename;
  let renames = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  // Only this test's own folder is counted and slowed: other watches in this file may still be finishing a write.
  fs.promises.rename = async (...args) => { if (!String(args[1]).startsWith(data)) return real(...args); renames++; if (renames === 1) await gate; return real(...args); };
  t.after(() => { fs.promises.rename = real; });
  const started = Date.now();
  made[0].step();
  made[0].findings = [finding(8, 'node /repo/b.js')]; made[0].step();
  made[0].findings = [finding(9, 'node /repo/c.js')]; made[0].step();
  assert.ok(Date.now() - started < 200, 'three steps return at once while the first write is stuck');
  await settle();
  assert.equal(fs.existsSync(path.join(data, FILE)), false, 'still waiting on the slow write');
  assert.equal(renames, 1);
  release();
  assert.ok(await until(() => renames === 2 && fs.existsSync(path.join(data, FILE)) && !fs.readdirSync(data).some(name => name.includes('.tmp-'))));
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, FILE), 'utf8')).findings[0].pid, 9, 'the newest list, not the queued middle one');
  assert.equal(renames, 2, 'the middle list was never written');
  watch.stop(); await watch.idle();
  assert.deepEqual(fs.readdirSync(data), []);
});

test('the status reader takes only a fresh, private, well-formed file, and only the fields it knows', t => {
  const data = folder(t), file = path.join(data, FILE), now = 1_000_000;
  const write = (value, mode = 0o600) => { fs.rmSync(file, {force: true}); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), {mode}); };
  const good = {id: 'aaaaaaaaaaaa', pid: 4321, name: 'node leak.js', sizeBytes: 4 * GIB, grewBytes: GIB, grewOverMs: 120_000, status: 'growing', origin: 'grew'};
  assert.equal(readGrowth(data, now), null, 'no file');
  write({v: 1, at: now, sampledAt: now - 1000, findings: [good, {...good, pid: 5, status: 'weird', origin: 'weird', grewBytes: -1, grewOverMs: 'long', extra: 'x'}]});
  assert.deepEqual(readGrowth(data, now), {at: now - 1000, findings: [good, {id: 'aaaaaaaaaaaa', pid: 5, name: 'node leak.js', sizeBytes: 4 * GIB, grewBytes: 0, grewOverMs: 0, status: 'holding', origin: 'large'}]});
  // Written a moment ago, but the last complete sample is old: samples keep coming back cut short. Nothing is shown.
  write({v: 1, at: now, sampledAt: now - 91_000, findings: [good]});
  assert.equal(readGrowth(data, now), null, 'fresh write, stale sample');
  write({v: 1, at: now, sampledAt: null, findings: [good]});
  assert.equal(readGrowth(data, now), null, 'no complete sample yet');
  write({v: 1, at: now, sampledAt: now - 91_000, findings: [good]});
  assert.equal(readGrowth(data, now), null, 'older than 90 seconds: the watch stopped');
  write({v: 1, at: now, sampledAt: now + 60_000, findings: [good]});
  assert.equal(readGrowth(data, now), null, 'dated in the future');
  write({v: 1, at: now, sampledAt: now, findings: [good]}, 0o644);
  assert.equal(readGrowth(data, now), null, 'readable by others');
  for (const bad of ['{', 'null', '[]', JSON.stringify({v: 2, at: now, sampledAt: now, findings: []}), JSON.stringify({v: 1, at: now, sampledAt: 'now', findings: []}), JSON.stringify({v: 1, at: now, sampledAt: now, findings: 'x'})]) {
    write(bad); assert.equal(readGrowth(data, now), null, bad);
  }
  write({v: 1, at: now, sampledAt: now, findings: [null, 7, {...good, id: undefined}, {...good, id: '4321'}, {...good, id: 'AAAAAAAAAAAA'}, {...good, pid: 1}, {...good, pid: 2.5}, {...good, name: 'x\u001b[31m'}, {...good, name: ''}, {...good, sizeBytes: 'big'}, {...good, sizeBytes: -1}]});
  assert.deepEqual(readGrowth(data, now), {at: now, findings: []});
  write({v: 1, at: now, sampledAt: now, findings: Array.from({length: 40}, (_, index) => ({...good, pid: 100 + index}))});
  assert.equal(readGrowth(data, now).findings.length, 12);
  fs.rmSync(file); fs.symlinkSync(path.join(data, 'elsewhere.json'), file);
  fs.writeFileSync(path.join(data, 'elsewhere.json'), JSON.stringify({v: 1, at: now, sampledAt: now, findings: [good]}), {mode: 0o600});
  assert.equal(readGrowth(data, now), null, 'a link is not followed');
});

test('the stop command needs the id and the name as listed; with no worker it says nothing was sent, and with no reply it says it is not known', async t => {
  const { main } = require('../runtime/growth-stop.cjs');
  for (const argv of [[], ['aaaaaaaaaaaa'], ['4321', 'node leak.js'], ['AAAAAAAAAAAA', 'node'], ['aaaaaaaaaaaa', 'bad;name'], ['aaaaaaaaaaaa', '$(x)'], ['aaaaaaaaaaaaa', 'node']]) {
    const answer = await main(argv);
    assert.equal(answer.ok, false, argv.join(' '));
    assert.match(answer.reason, /^Usage:/);
  }
  const keys = ['AGENTGUARD_PLUGIN_DATA', 'CLAUDE_PLUGIN_DATA', 'PLUGIN_DATA'];
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const data = folder(t);
  for (const key of keys) process.env[key] = data;
  t.after(() => { for (const key of keys) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } });
  const none = await main(['aaaaaaaaaaaa', 'node', 'leak.js']);
  assert.deepEqual([none.ok, none.outcome], [false, 'refused']);
  assert.match(none.reason, /not running\. Nothing was sent/);
  // A worker endpoint that this test owns: the request arrives with the chosen identity, and each kind of answer is reported as it is.
  const { locations } = require('../runtime/common.cjs');
  const { ensurePrivateIpc, writeMessage, readPrivate } = require('../runtime/client.cjs');
  const loc = locations();
  ensurePrivateIpc(loc);
  t.after(() => fs.rmSync(loc.ipc, {recursive: true, force: true}));
  fs.writeFileSync(loc.lock, String(process.pid), {mode: 0o600});
  writeMessage(loc.ready, {pid: process.pid, transport: 'files-v1', version: 'test'});
  const serve = reply => new Promise(resolve => {
    const timer = setInterval(() => {
      const name = fs.readdirSync(loc.ipc).find(file => file.endsWith('.request'));
      if (!name) return;
      clearInterval(timer);
      const message = JSON.parse(readPrivate(path.join(loc.ipc, name)));
      fs.unlinkSync(path.join(loc.ipc, name));
      if (reply) writeMessage(path.join(loc.ipc, name.replace(/\.request$/, '.response')), reply);
      resolve(message);
    }, 2);
  });
  const sent = {ok: true, outcome: 'sent', reason: 'Asked it to stop.', name: 'node leak.js', pid: 4321, id: 'aaaaaaaaaaaa'};
  const [answer, message] = await Promise.all([main(['aaaaaaaaaaaa', 'node', 'leak.js']), serve(sent)]);
  assert.deepEqual(answer, sent);
  assert.deepEqual(message, {control: 'growth-stop', id: 'aaaaaaaaaaaa', name: 'node leak.js'});
  // The worker took the request and its reply was lost: the command must not claim nothing happened.
  const lost = await main(['aaaaaaaaaaaa', 'node', 'leak.js'], async () => { throw new Error('worker_timeout'); });
  assert.deepEqual([lost.ok, lost.outcome], [false, 'unknown']);
  assert.match(lost.reason, /may or may not have been asked to stop/);
  assert.doesNotMatch(lost.reason, /Nothing was sent/);
  const empty = await main(['aaaaaaaaaaaa', 'node', 'leak.js'], async () => ({}));
  assert.equal(empty.outcome, 'unknown');
});
