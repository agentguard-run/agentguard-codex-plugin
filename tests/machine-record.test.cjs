'use strict';
// One signed record per machine across agent hosts: engine safety, the cross
// anchor writer, the machine verifier and its read-only MCP tool. Every host
// here is a real Engine with its own temporary folder and its own key, signed
// with the same SDK the worker uses. Nothing reads a real home or real keys.
require('./helper-test-env.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sdk = require('@agentguard-run/spend');
const {Engine} = require('../runtime/engine.cjs');
const {createReader} = require('../runtime/mcp.cjs');
const crossAnchor = require('../runtime/cross-anchor.cjs');
const machineVerify = require('../runtime/machine-verify.cjs');
const {LICENSE_KEY, seedPaidLicense} = require('./helper-paid-license.cjs');

const HOST_ENV = ['PLUGIN_DATA', 'PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'AGENTGUARD_HOME', 'AGENTGUARD_CROSS_ANCHOR', 'AGENTGUARD_LICENSE_KEY', 'AGENTGUARD_PLUGIN_POLICY'];
const tick = () => new Promise(resolve => setImmediate(resolve));

// A temporary machine: one AgentGuard home that every host registers in.
function machine(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-record-'));
  const home = path.join(root, 'agentguard');
  fs.mkdirSync(home, {mode: 0o700});
  const saved = Object.fromEntries(HOST_ENV.map(key => [key, process.env[key]]));
  const engines = [];
  t.after(async () => {
    for (const engine of engines) {
      try { engine.stopAnchorTimer?.(); } catch { /* Not started. */ }
      if (engine.logStore && !engine.logStore.closed) { try { await engine.logStore.close(); } catch { /* Already gone. */ } }
    }
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
    fs.rmSync(root, {recursive: true, force: true});
  });
  // A host's Engine, built and started under that host's own environment.
  async function host(name, options = {}) {
    const data = options.data ?? path.join(root, `${name}-data-${engines.length}`);
    for (const key of HOST_ENV) delete process.env[key];
    process.env.AGENTGUARD_HOME = home;
    process.env[name === 'claude-code' ? 'CLAUDE_PLUGIN_DATA' : 'PLUGIN_DATA'] = data;
    const engine = new Engine({licenseReader: () => ({paid: false, tier: 'free'}), crossAnchor: true, ...options.engine});
    await engine.init();
    engines.push(engine);
    for (const key of HOST_ENV) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];
    return {name, data, engine, rows: () => ledgerRows(data)};
  }
  return {root, home, host, engines};
}
function ledgerRows(data) {
  const file = path.join(data, 'ledger', 'decisions.ndjson');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}
let calls = 0;
function decisionRow(h, sessionId = 'synthetic-session') {
  return h.engine.basic({toolName: 'Read', sessionId, toolUseId: `synthetic-call-${calls++}`, gate: 'spend', host: h.name}, 'allow', 'tool_policy_allowed');
}
async function decide(h, count = 1) {
  for (let index = 0; index < count; index++) await h.engine.append(decisionRow(h));
  assert.equal(await h.engine.flush(), true);
}
const statusReader = data => createReader({dataDir: data, workerStatus: async () => { throw new Error('no worker'); }});

// Engine safety.

test('concurrent appends in one worker are signed one after another, never on the same sequence', async t => {
  const m = machine(t);
  const h = await m.host('codex');
  const rows = Array.from({length: 10}, () => decisionRow(h));
  const results = await Promise.allSettled(rows.map(row => h.engine.append(row)));
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason?.name ?? String(result.reason)), []);
  const written = h.rows();
  assert.deepEqual(written.map(entry => entry.sequence), [...Array(10).keys()]);
  assert.deepEqual(written.map(entry => entry.decision.decisionId), rows.map(row => row.decisionId));
  assert.equal((await sdk.verifyChain(written, h.engine.publicKey)).ok, true);
  assert.equal(fs.existsSync(path.join(h.data, 'ledger', 'unrecorded.ndjson')), false);
});

test('a benchmark consent racing a hook decision names its own signed row', async t => {
  const m = machine(t);
  const h = await m.host('codex');
  const [, consent] = await Promise.all([h.engine.append(decisionRow(h)), h.engine.benchmarkConsent('synthetic-run', true), h.engine.append(decisionRow(h))]);
  const written = h.rows();
  const row = written.find(entry => entry.decision.plugin.event === 'benchmark_consent');
  assert.equal(consent.sequence, row.sequence);
  assert.equal(consent.entryHash, row.entryHash);
  const file = JSON.parse(fs.readFileSync(path.join(h.data, 'benchmark-consent.json'), 'utf8'));
  assert.equal(file.sequence, row.sequence);
  assert.equal(file.entry_hash, row.entryHash);
});

test('an unchanged public-key.hex is left alone when a worker starts again', async t => {
  const m = machine(t);
  const first = await m.host('codex');
  await first.engine.close();
  const file = path.join(first.data, 'public-key.hex');
  const before = fs.statSync(file, {bigint: true});
  await new Promise(resolve => setTimeout(resolve, 20));
  await m.host('codex', {data: first.data});
  const after = fs.statSync(file, {bigint: true});
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
});

test('a stale public-key.hex is replaced whole by a rename, private, with no temporary file left', async t => {
  const m = machine(t);
  const first = await m.host('codex');
  await first.engine.close();
  const file = path.join(first.data, 'public-key.hex');
  const expected = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, '0'.repeat(64) + '\n', {mode: 0o644});
  fs.chmodSync(file, 0o644);
  const before = fs.statSync(file);
  const second = await m.host('codex', {data: first.data});
  const after = fs.statSync(file);
  assert.equal(fs.readFileSync(file, 'utf8'), expected);
  assert.equal(fs.readFileSync(file, 'utf8'), second.engine.publicKey.toString('hex') + '\n');
  assert.notEqual(after.ino, before.ino, 'a rename gives the file a new inode; an in-place rewrite keeps the old one');
  assert.equal(after.mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(first.data).filter(name => name.startsWith('public-key.hex.')), []);
});

test('get_status does not count a benchmark consent row as a decision', async t => {
  const m = machine(t);
  const h = await m.host('codex');
  await h.engine.benchmarkConsent('synthetic-run', true);
  await h.engine.flush();
  const status = await statusReader(h.data).call('get_status', {});
  assert.equal(status.totalEntries, 1);
  assert.equal(status.decisions, 0);
  assert.deepEqual({...status.hosts}, {});
});

// A cross anchor row exactly as the writer signs it, built by hand so these
// reader checks do not depend on peer discovery.
function handAnchor(h, peer) {
  const row = h.engine.basic({toolName: 'cross_anchor', sessionId: 'machine-anchor', toolUseId: crypto.randomUUID(), gate: 'control', agentId: 'worker', host: h.name},
    'allow', 'cross_anchor', {tenantId: 'local', sessionId: 'machine-anchor', agentId: 'worker'});
  const head = JSON.parse(fs.readFileSync(path.join(peer.data, 'ledger', 'decisions.ndjson.durable-head.json'), 'utf8'));
  row.plugin = {...row.plugin, event: 'cross_anchor', anchorVersion: 1, trigger: 'periodic', anchors: [{signerFingerprint: head.signerFingerprint,
    publicKeyHex: peer.engine.publicKey.toString('hex'), sequence: head.sequence, entryHash: head.entryHash, durableCheckpoint: true}]};
  return row;
}

test('a cross anchor row is read by every existing tool and never counted as a decision', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 2);
  await decide(a, 1);
  await a.engine.append(handAnchor(a, b));
  await a.engine.flush();
  const reader = statusReader(a.data);
  const status = await reader.call('get_status', {});
  assert.equal(status.totalEntries, 2);
  assert.equal(status.decisions, 1);
  assert.deepEqual({...status.hosts}, {codex: 1});
  assert.equal((await reader.call('verify_chain', {})).ok, true);
  const listed = await reader.call('list_decisions', {});
  assert.equal(listed.entries[1].event, 'cross_anchor');
});

test('a cross anchor row never enters a session tally or work receipt counts', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  await a.engine.append(decisionRow(a, 'synthetic-tally'));
  const before = JSON.stringify(a.engine.tally.counts('synthetic-tally'));
  await a.engine.append(handAnchor(a, b));
  assert.equal(JSON.stringify(a.engine.tally.counts('synthetic-tally')), before);
  assert.equal(a.engine.tally.sessions.has('machine-anchor'), false);
});

test('the optional v1 journal never records a cross anchor row as a decision', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  const recorded = [];
  a.engine.v1Journal = {writer: {recordDecision: async decision => { recorded.push(decision.plugin.event); }, recordDelegation: async () => { recorded.push('delegation'); }}, close: async () => {}};
  await a.engine.append(decisionRow(a));
  await a.engine.append(handAnchor(a, b));
  assert.deepEqual(recorded, ['decision']);
});

// The writer.

const anchor = async (h, trigger = 'periodic') => { const entry = await h.engine.anchorPeers(trigger); assert.equal(await h.engine.flush(), true); return entry; };
const anchorRows = h => h.rows().filter(entry => entry.decision.plugin?.event === 'cross_anchor');
const machineRecord = (m, options = {}) => machineVerify.verifyMachineRecord(machineVerify.loadLocalMachineRecord({home: m.home}), {sdk, ...options});

test('Neon 1: two hosts anchor each other, the machine record verifies, and each chain still verifies alone', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 3); await decide(b, 2);
  const first = await anchor(a), second = await anchor(b);
  assert.ok(first && second);
  const tool = await createReader({dataDir: a.data, agentguardHome: m.home, workerStatus: async () => { throw new Error('no worker'); }}).call('verify_machine_record', {});
  assert.equal(tool.ok, true, JSON.stringify(tool));
  assert.equal(tool.complete, true);
  assert.equal(tool.crossAnchorsVerified, 2);
  assert.deepEqual(tool.hosts, {'claude-code': 2, codex: 3});
  assert.equal(tool.chains.length, 2);
  assert.deepEqual(tool.chains.map(chain => chain.crossAnchorRows), [1, 1]);
  // The anchor row b wrote names a's anchor row, so a's tail is empty; b's anchor is not anchored yet.
  assert.equal(tool.unanchoredTailByChain[a.engine.logStore.fingerprint], 0);
  assert.equal(tool.unanchoredTailByChain[b.engine.logStore.fingerprint], 1);
  for (const h of [a, b]) assert.equal((await statusReader(h.data).call('verify_chain', {})).ok, true);
  // The merged order puts every anchored row before the row that anchors it.
  const {timeline} = await machineRecord(m, {timeline: true});
  const at = (chain, sequence) => timeline.findIndex(item => item.signerFingerprint === chain && item.sequence === sequence);
  const fa = a.engine.logStore.fingerprint, fb = b.engine.logStore.fingerprint;
  assert.ok(at(fb, 1) < at(fa, 3));
  assert.ok(at(fa, 3) < at(fb, 2));
  assert.equal(timeline.length, 4 + 3);
});

test('a cross anchor row holds keys, sequences and hashes only: no folder, user name or machine path', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  await anchor(a);
  const [row] = anchorRows(a);
  const text = JSON.stringify(row);
  for (const value of [m.root, a.data, b.data, os.homedir(), os.userInfo().username, os.hostname()]) assert.equal(text.includes(value), false, 'row must not hold a local name');
  assert.deepEqual(Object.keys(row.decision.plugin).sort(), ['agentId', 'anchorVersion', 'anchors', 'event', 'gate', 'host', 'reasonCode', 'sessionId', 'toolName', 'toolUseId', 'trigger'].sort());
  assert.deepEqual(Object.keys(row.decision.plugin.anchors[0]).sort(), ['durableCheckpoint', 'entryHash', 'publicKeyHex', 'sequence', 'signerFingerprint']);
  assert.equal(row.decision.plugin.host, 'codex');
  assert.equal(row.decision.provider, 'codex');
  assert.deepEqual(row.decision.actor, {tenantId: 'local', sessionId: 'machine-anchor', agentId: 'worker'});
});

test('Neon 2: anchoring again with no peer head changed writes nothing, also after a restart', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 2);
  assert.ok(await anchor(a));
  assert.equal(await anchor(a), null);
  assert.equal(await anchor(a, 'shutdown'), null);
  assert.equal(anchorRows(a).length, 1);
  assert.equal(a.engine.anchorStats.unchanged, 2);
  // The last anchored heads are read back from the ledger at start.
  await a.engine.close();
  const again = await m.host('codex', {data: a.data});
  assert.equal(await anchor(again), null);
  await decide(b, 1);
  assert.ok(await anchor(again));
  assert.equal(anchorRows(again).length, 2);
});

const fileState = file => { const stat = fs.statSync(file); return {ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs}; };
const ledgerFile = h => path.join(h.data, 'ledger', 'decisions.ndjson');

test('Neon AG89 1: two idle hosts stop anchoring each other once each covers the other, and a real decision starts it again', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 1); await decide(b, 1);
  assert.ok(await anchor(a, 'startup')); assert.ok(await anchor(b, 'startup'));
  const before = {a: fileState(ledgerFile(a)), b: fileState(ledgerFile(b))};
  for (let round = 0; round < 5; round++) { await anchor(a); await anchor(b); }
  // Only the startup anchors: the other chain moved by anchor rows alone.
  assert.equal(anchorRows(a).length, 1);
  assert.equal(anchorRows(b).length, 1);
  assert.deepEqual([a.engine.anchorStats.written, b.engine.anchorStats.written], [1, 1]);
  assert.deepEqual([a.engine.anchorStats.unchanged, b.engine.anchorStats.unchanged], [5, 5]);
  // Reading the other chain's ledger never changed it.
  assert.deepEqual({a: fileState(ledgerFile(a)), b: fileState(ledgerFile(b))}, before);
  // A decision b wrote but has not confirmed is past the confirmed bytes: not read.
  await b.engine.append(decisionRow(b));
  assert.equal(await a.engine.anchorPeers('periodic'), null);
  assert.equal(await b.engine.flush(), true);
  const again = await anchor(a);
  assert.ok(again);
  assert.deepEqual(anchorRows(a).at(-1).decision.plugin.anchors.map(item => item.sequence), [2]);
  // a's new row is an anchor only, so b does not answer it.
  assert.equal(await anchor(b), null);
  assert.equal((await machineRecord(m)).ok, true);
});

test('Neon AG89 1: a peer past the read bound of anchor rows since the last anchor is anchored again', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code'), c = await m.host('claude-code');
  await decide(a, 1); await decide(b, 1); await decide(c, 1);
  assert.ok(await anchor(a));
  for (let index = 0; index < 70; index++) await b.engine.append(handAnchor(b, c));
  assert.equal(await b.engine.flush(), true);
  assert.ok(await anchor(a));
  const named = Object.fromEntries(anchorRows(a).at(-1).decision.plugin.anchors.map(item => [item.signerFingerprint, item.sequence]));
  assert.equal(named[b.engine.logStore.fingerprint], 70);
  // Under the bound, anchor rows alone are not anchored again.
  for (let index = 0; index < 3; index++) await b.engine.append(handAnchor(b, c));
  assert.equal(await b.engine.flush(), true);
  assert.equal(await anchor(a), null);
});

test('the walk trusts only a ledger whose last confirmed row is the confirmed head: any other counts as real work', async t => {
  // b's rows after a's anchor are anchor rows only, so the walk answers "no
  // work". The same bytes under a head whose hash they do not end on (a ledger
  // that is not the one the checkpoint describes) must count as work instead.
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code'), c = await m.host('claude-code');
  await decide(a, 1); await decide(b, 1); await decide(c, 1);
  for (let index = 0; index < 3; index++) await b.engine.append(handAnchor(b, c));
  assert.equal(await b.engine.flush(), true);
  const {head} = crossAnchor.readPeerHead(b.data);
  assert.equal(head.sequence, 3);
  assert.equal(crossAnchor.peerHasWorkAfter(head, 0), false, 'anchor rows alone after row 0');
  assert.equal(crossAnchor.peerHasWorkAfter({...head, entryHash: 'f'.repeat(64)}, 0), true, 'the last row is not the confirmed head');
});

test('Neon 3: ten hook appends racing an anchor are signed in one strict sequence', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  const work = Array.from({length: 10}, () => a.engine.append(decisionRow(a)));
  work.splice(5, 0, a.engine.anchorPeers('periodic'));
  const results = await Promise.allSettled(work);
  assert.deepEqual(results.filter(result => result.status === 'rejected'), []);
  await a.engine.flush();
  assert.deepEqual(a.rows().map(entry => entry.sequence), [...Array(11).keys()]);
  assert.equal(anchorRows(a).length, 1);
  assert.equal(fs.existsSync(path.join(a.data, 'ledger', 'unrecorded.ndjson')), false);
  assert.equal(a.engine.anchorStats.failures, 0);
});

test('Neon 4: anchors written by the worker are never counted by get_status', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 2);
  for (let round = 0; round < 3; round++) { await decide(b, 1); await anchor(a); }
  const status = await statusReader(a.data).call('get_status', {});
  assert.equal(status.totalEntries, 5);
  assert.equal(status.decisions, 2);
  assert.deepEqual({...status.hosts}, {codex: 2});
});

test('Neon 5: an older host that never anchors is anchored one way, with exact unanchored tails', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 4); await decide(a, 2);
  await anchor(a);
  await decide(b, 2);
  const result = await machineRecord(m);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.crossAnchorsVerified, 1);
  assert.equal(result.unanchoredTailByChain[a.engine.logStore.fingerprint], 3);
  assert.equal(result.unanchoredTailByChain[b.engine.logStore.fingerprint], 2);
});

test('Neon 6: only the confirmed head is anchored, never rows the peer has not synced', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code'), c = await m.host('claude-code');
  await decide(b, 2);
  // Written to the file, not yet confirmed: no afterReply, no flush.
  await b.engine.append(decisionRow(b)); await b.engine.append(decisionRow(b));
  await c.engine.append(decisionRow(c));
  assert.equal(b.rows().length, 4);
  await anchor(a);
  const [row] = anchorRows(a);
  assert.deepEqual(row.decision.plugin.anchors.map(item => [item.signerFingerprint, item.sequence]), [[b.engine.logStore.fingerprint, 1]]);
});

test('Neon 7: a peer row stamped two hours after the anchor passes with one clock warning and keeps the proven order', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  const late = decisionRow(b);
  late.timestamp = new Date(Date.now() + 2 * 3600000).toISOString();
  await b.engine.append(late); await b.engine.flush();
  await anchor(a);
  const result = await machineRecord(m, {timeline: true});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.clockSkewWarnings, 1);
  const order = result.timeline.map(item => `${item.signerFingerprint}:${item.sequence}`);
  assert.ok(order.indexOf(`${b.engine.logStore.fingerprint}:0`) < order.indexOf(`${a.engine.logStore.fingerprint}:0`));
});

// Refusals.

async function anchoredPair(t, peerRows = 4) {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, peerRows); await decide(a, 1);
  await anchor(a);
  await b.engine.close();
  return {m, a, b, ledger: path.join(b.data, 'ledger', 'decisions.ndjson')};
}
const pointerFor = (m, data) => path.join(m.home, 'plugin-ledgers', crypto.createHash('sha256').update(path.resolve(data)).digest('hex') + '.json');

test('Neon 8: a chain deleted after another chain anchored it is refused, with or without its pointer', async t => {
  const {m, a, b} = await anchoredPair(t);
  fs.rmSync(b.data, {recursive: true, force: true});
  const withPointer = await machineRecord(m);
  assert.equal(withPointer.ok, false);
  // A missing folder is counted, not omitted: the anchor check is what refuses it.
  assert.equal(withPointer.reason, 'missing_anchored_chain');
  assert.equal(withPointer.complete, true);
  assert.deepEqual(withPointer.omittedChains, []);
  assert.equal(withPointer.missingRegistrations, 1);
  assert.equal(JSON.stringify(withPointer).includes(m.root), false, 'no path in the answer');
  // Burn's status prunes a pointer whose folder is gone; the anchor still names the chain.
  fs.unlinkSync(pointerFor(m, b.data));
  const pruned = await machineRecord(m);
  assert.equal(pruned.reason, 'missing_anchored_chain');
  assert.equal(pruned.referencingChain, a.engine.logStore.fingerprint);
  assert.equal(pruned.missingFingerprint, b.engine.logStore.fingerprint);
  assert.equal(pruned.expectedSequence, 3);
});

test('Neon AG89 3: a pointer to a removed old install that no chain anchored is counted, and the record still verifies complete', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 1); await decide(b, 1); await anchor(a); await anchor(b);
  const old = await m.host('codex');
  await decide(old, 2);
  await old.engine.logStore.close();
  fs.rmSync(old.data, {recursive: true, force: true});
  // A pointer naming a file where a folder was is the same: nothing there to prove either way.
  const notFolder = path.join(m.root, 'was-a-folder');
  fs.writeFileSync(notFolder, '');
  fs.writeFileSync(pointerFor(m, notFolder), JSON.stringify({data: notFolder}));
  const result = await machineRecord(m);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.complete, true);
  assert.deepEqual(result.omittedChains, []);
  assert.equal(result.missingRegistrations, 2);
  assert.equal(result.chains.length, 2);
  assert.equal(JSON.stringify(result).includes(m.root), false, 'no path in the answer');
  const tool = await createReader({dataDir: a.data, agentguardHome: m.home, workerStatus: async () => { throw new Error('no worker'); }}).call('verify_machine_record', {});
  assert.deepEqual([tool.ok, tool.complete, tool.missingRegistrations], [true, true, 2]);
});

test('Neon AG89 3: a registered path that cannot be resolved (a link loop) stays omitted and makes the record incomplete', async t => {
  // Holds for root too, where permissions stop nothing.
  const m = machine(t);
  const a = await m.host('codex');
  await decide(a, 1);
  const loop = path.join(m.root, 'loop');
  fs.symlinkSync(loop, loop);
  fs.writeFileSync(pointerFor(m, loop), JSON.stringify({data: loop}) + '\n', {mode: 0o600});
  const result = await machineRecord(m);
  assert.equal(result.reason, 'incomplete_machine_record');
  assert.deepEqual(result.omittedChains, [{reason: 'folder_unreadable'}]);
  assert.equal(result.missingRegistrations, 0);
  assert.equal(JSON.stringify(result).includes(m.root), false, 'no path in the answer');
});

test('Neon AG89 3: a folder that cannot be read stays omitted and makes the record incomplete', {skip: process.getuid?.() === 0 ? 'root reads a folder whatever its mode; the link loop test covers this' : false}, async t => {
  const m = machine(t);
  const a = await m.host('codex');
  await decide(a, 1);
  const parent = path.join(m.root, 'locked');
  const b = await m.host('claude-code', {data: path.join(parent, 'data')});
  await decide(b, 1);
  fs.chmodSync(parent, 0o000);
  let result;
  try { result = await machineRecord(m); } finally { fs.chmodSync(parent, 0o700); }
  assert.equal(result.reason, 'incomplete_machine_record');
  assert.deepEqual(result.omittedChains, [{reason: 'folder_unreadable'}]);
  assert.equal(result.missingRegistrations, 0);
});

test('Neon AG89 3: a host that started but signed nothing is an empty chain, with or without its ledger file, never unreadable', async t => {
  const m = machine(t);
  const a = await m.host('codex');
  await decide(a, 1);
  const fresh = await m.host('claude-code');
  // What init leaves: key, empty ledger, pointer; no confirmed head.
  assert.equal(fs.statSync(ledgerFile(fresh)).size, 0);
  assert.equal(fs.existsSync(path.join(fresh.data, 'public-key.hex')), true);
  assert.equal(fs.existsSync(path.join(fresh.data, 'ledger', 'decisions.ndjson.durable-head.json')), false);
  assert.equal(fs.existsSync(pointerFor(m, fresh.data)), true);
  const check = async () => {
    const result = await machineRecord(m);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.complete, true);
    const empty = result.chains.find(chain => chain.signerFingerprint === fresh.engine.logStore.fingerprint);
    assert.ok(empty, 'the host that signed nothing is listed, not skipped');
    assert.deepEqual([empty.entries, empty.decisions, empty.unanchoredTail], [0, 0, 0]);
  };
  await check();
  // a anchors nothing from it (no confirmed head), so it never blocks a's anchor either.
  assert.equal(await anchor(a), null);
  await fresh.engine.logStore.close();
  fs.unlinkSync(ledgerFile(fresh));
  await check();
});

test('Neon AG89 4: more pointers than the registry limit make the record incomplete, never silently cut', async t => {
  const m = machine(t);
  const a = await m.host('codex');
  await decide(a, 1);
  const dir = path.join(m.home, 'plugin-ledgers');
  const present = fs.readdirSync(dir).length;
  for (let index = present; index <= crossAnchor.MAX_REGISTRATIONS; index++) {
    fs.writeFileSync(path.join(dir, crypto.createHash('sha256').update(`extra-${index}`).digest('hex') + '.json'), JSON.stringify({data: a.data}));
  }
  assert.equal(fs.readdirSync(dir).length, crossAnchor.MAX_REGISTRATIONS + 1);
  const folders = crossAnchor.registeredFolders(m.home);
  assert.equal(folders.length, crossAnchor.MAX_REGISTRATIONS + 1);
  assert.deepEqual(folders.at(-1), {problem: 'too_many_registrations'});
  const result = await machineRecord(m);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'incomplete_machine_record');
  assert.deepEqual(result.omittedChains, [{reason: 'too_many_registrations'}]);
  // Exactly at the limit is fine.
  fs.unlinkSync(path.join(dir, fs.readdirSync(dir).sort().at(-1)));
  assert.equal((await machineRecord(m)).ok, true);
});

test('Neon 9: a chain cut back below what another chain anchored is refused', async t => {
  const {m, ledger} = await anchoredPair(t);
  const lines = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
  fs.writeFileSync(ledger, lines.slice(0, 2).join('\n') + '\n');
  const result = await machineRecord(m);
  assert.equal(result.reason, 'chain_truncated_or_rolled_back');
  assert.equal(result.anchoredSequence, 3);
  assert.equal(result.observedMaxSequence, 1);
});

test('Neon 10: a chain rewritten past the anchor with its own real key is refused', async t => {
  const {m, b, ledger} = await anchoredPair(t);
  const entries = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const forked = entries.slice(0, 2);
  for (let sequence = 2; sequence < 6; sequence++) {
    const decision = {...entries[1].decision, decisionId: crypto.randomUUID(), reasons: ['synthetic_rewrite']};
    forked.push({...await sdk.signDecision({sequence, decision, previousHash: forked.at(-1).entryHash, privateKey: b.engine.privateKey, publicKey: b.engine.publicKey}), publicKeyHex: b.engine.publicKey.toString('hex')});
  }
  fs.writeFileSync(ledger, forked.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  assert.equal((await sdk.verifyChain(forked, b.engine.publicKey)).ok, true, 'the rewrite is a valid chain on its own');
  assert.equal((await statusReader(b.data).call('verify_chain', {})).ok, true, 'and verify_chain alone accepts it');
  const result = await machineRecord(m);
  assert.equal(result.reason, 'anchor_hash_mismatch_or_fork');
  assert.equal(result.anchoredSequence, 3);
});

test('a validly signed row spliced in from a fork breaks the hash links and is refused at that row', async t => {
  // Every row stays signed by the chain's own key and keeps its sequence; only
  // the link to the row before is broken. The link check alone catches this.
  const {m, b, ledger} = await anchoredPair(t);
  const entries = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const decision = {...entries[2].decision, decisionId: crypto.randomUUID(), reasons: ['synthetic_splice']};
  const fork = {...await sdk.signDecision({sequence: 2, decision, previousHash: entries[1].entryHash, privateKey: b.engine.privateKey, publicKey: b.engine.publicKey}), publicKeyHex: b.engine.publicKey.toString('hex')};
  assert.equal(await sdk.verifyEntry(fork, b.engine.publicKey), true, 'the spliced row carries a valid signature');
  const spliced = [entries[0], entries[1], fork, ...entries.slice(3)];
  fs.writeFileSync(ledger, spliced.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const result = await machineRecord(m);
  assert.equal(result.reason, 'chain_invalid');
  assert.equal(result.signerFingerprint, b.engine.logStore.fingerprint);
  assert.equal(result.failedAtSequence, 3, 'row 3 no longer links to the row before it');
});

function handAnchorAt(h, target, sequence, entryHash) {
  const row = handAnchor(h, target);
  Object.assign(row.plugin.anchors[0], {sequence, entryHash});
  return row;
}

test('Neon 11: an anchor that goes back to an earlier head of the same chain is refused', async t => {
  const {m, a, b, ledger} = await anchoredPair(t);
  const entries = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  await a.engine.append(handAnchorAt(a, b, 1, entries[1].entryHash)); await a.engine.flush();
  const result = await machineRecord(m);
  assert.equal(result.reason, 'anchor_sequence_regressed');
  assert.equal(result.previousAnchoredSequence, 3);
  assert.equal(result.regressedSequence, 1);
  // The writer itself never signs a head lower than one it anchored.
  assert.equal(crossAnchor.planAnchors(new Map([[b.engine.logStore.fingerprint, {signerFingerprint: b.engine.logStore.fingerprint, publicKeyHex: b.engine.publicKey.toString('hex'), sequence: 1, entryHash: entries[1].entryHash}]]), a.engine.lastAnchored), null);
});

test('Neon 12: a cycle in the anchored order is refused (a signed cycle would need a hash fixpoint, so it is checked on the order itself)', () => {
  // A[1] anchors B[2] and B[1] anchors A[2]: B2 < A1 < A2 < B1 < B2.
  const cycle = machineVerify.causalOrder([{from: {chain: 'b', sequence: 2}, to: {chain: 'a', sequence: 1}}, {from: {chain: 'a', sequence: 2}, to: {chain: 'b', sequence: 1}}]);
  assert.equal(cycle.cycle, true);
  const fine = machineVerify.causalOrder([{from: {chain: 'b', sequence: 1}, to: {chain: 'a', sequence: 1}}, {from: {chain: 'a', sequence: 2}, to: {chain: 'b', sequence: 2}}]);
  assert.equal(fine.cycle, false);
  assert.deepEqual(fine.order.map(node => `${node.chain}${node.sequence}`), ['b1', 'a1', 'a2', 'b2']);
});

test('Neon 13: a chain that anchors itself is refused', async t => {
  const {m, a} = await anchoredPair(t);
  await a.engine.append(handAnchor(a, a)); await a.engine.flush();
  const result = await machineRecord(m);
  assert.equal(result.reason, 'invalid_anchor_self_reference');
  assert.equal(result.referencingChain, a.engine.logStore.fingerprint);
});

test('Neon 14: an anchor whose key does not hash to its fingerprint is refused', async t => {
  const {m, a, b} = await anchoredPair(t);
  const row = handAnchor(a, b);
  row.plugin.anchors[0].publicKeyHex = crypto.randomBytes(32).toString('hex');
  await a.engine.append(row); await a.engine.flush();
  const result = await machineRecord(m);
  assert.equal(result.reason, 'invalid_anchor_schema');
  // The reader refuses the same row, so no tool reads it as valid.
  await assert.rejects(statusReader(a.data).call('verify_chain', {}), /Plugin recorded metadata is invalid/);
});

test('Neon 15: one edited field in one row is refused at that row', async t => {
  const {m, b, ledger} = await anchoredPair(t);
  const entries = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  entries[2].decision.reasons = ['edited'];
  fs.writeFileSync(ledger, entries.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  const result = await machineRecord(m);
  assert.equal(result.reason, 'chain_invalid');
  assert.equal(result.signerFingerprint, b.engine.logStore.fingerprint);
  assert.equal(result.failedAtSequence, 2);
});

test('Neon 16: a bundle that says it is incomplete is never a verified machine record', async t => {
  const {m} = await anchoredPair(t);
  const bundle = machineVerify.loadLocalMachineRecord({home: m.home});
  assert.equal((await machineVerify.verifyMachineRecord(bundle, {sdk})).ok, true);
  for (const change of [{complete: false}, {omittedChains: [{reason: 'folder_unreadable'}]}]) {
    const result = await machineVerify.verifyMachineRecord({...bundle, ...change}, {sdk});
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'incomplete_machine_record');
    assert.equal(result.chainCheck.ok, true);
  }
  // An unreadable pointer makes the local bundle incomplete too.
  fs.writeFileSync(path.join(m.home, 'plugin-ledgers', 'f'.repeat(64) + '.json'), 'not json');
  assert.deepEqual((await machineRecord(m)).omittedChains, [{reason: 'registration_unreadable'}]);
});

test('Neon 18: a ledger with anchors still verifies and exports as signed receipts v1; a legacy ledger verifies alone and as a machine', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1); await decide(a, 1); await anchor(a);
  process.env.AGENTGUARD_HOME = m.home;
  process.env.AGENTGUARD_LICENSE_KEY = '';
  delete process.env.AGENTGUARD_PLUGIN_POLICY;
  seedPaidLicense(m.home, LICENSE_KEY, a.data);
  fs.writeFileSync(path.join(a.data, 'policy.json'), JSON.stringify({version: 1, mode: 'enforce', licenseKey: LICENSE_KEY}));
  const exported = await createReader({dataDir: a.data}).call('export_receipts', {});
  assert.equal(exported.format, 'agentguard-signed-receipts-v1');
  assert.equal(exported.verified, true);
  assert.equal(exported.entries.length, 2);
  assert.equal(exported.entries[1].decision.plugin.event, 'cross_anchor');
  assert.equal((await sdk.verifyChain(exported.entries, Buffer.from(exported.publicKeyHex, 'hex'))).ok, true);
  // b never anchored: a plain single-host chain, verified alone and as part of the machine.
  assert.equal((await statusReader(b.data).call('verify_chain', {})).ok, true);
  assert.equal((await machineRecord(m)).ok, true);
});

// Triggers and failures.

test('anchoring starts only in the worker and only when not switched off; its timer never holds the process', async t => {
  const m = machine(t);
  const off = await m.host('codex', {engine: {crossAnchor: undefined}});
  // Off unless switched on: a session still running a plugin from before 0.7.12
  // cannot read a ledger that holds an anchor row, so writing them is a choice.
  for (const value of [undefined, '0', '', 'true', 'yes']) {
    assert.equal(crossAnchor.enabled(value === undefined ? {} : {AGENTGUARD_CROSS_ANCHOR: value}), false, `off for ${JSON.stringify(value)}`);
  }
  assert.equal(crossAnchor.enabled({AGENTGUARD_CROSS_ANCHOR: '1'}), true);
  const before = process.env.AGENTGUARD_CROSS_ANCHOR;
  delete process.env.AGENTGUARD_CROSS_ANCHOR;
  try { assert.equal(off.engine.startAnchoring(), false, 'a worker with nothing set writes no anchors'); }
  finally { if (before !== undefined) process.env.AGENTGUARD_CROSS_ANCHOR = before; }
  const b = await m.host('claude-code');
  await decide(b, 1);
  const a = await m.host('codex');
  assert.equal(a.engine.anchorTimer, null);
  assert.equal(a.engine.startAnchoring(), true);
  assert.equal(a.engine.anchorTimer.hasRef(), false);
  await a.engine.anchorChain; await a.engine.flush();
  assert.deepEqual(anchorRows(a).map(entry => entry.decision.plugin.trigger), ['startup']);
  await decide(b, 1);
  await a.engine.close();
  assert.equal(a.engine.anchorTimer, null);
  assert.deepEqual(anchorRows(a).map(entry => entry.decision.plugin.trigger), ['startup', 'shutdown']);
});

test('a session receipt anchors the other hosts after it is answered', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  a.engine.startAnchoring(); await a.engine.anchorChain;
  await decide(b, 1);
  await a.engine.append(decisionRow(a, 'synthetic-receipt'));
  const result = await a.engine.sessionReceipt({sessionId: 'synthetic-receipt'});
  assert.equal(result.receipt, 'appended');
  const receiptRow = a.rows().find(entry => entry.decision.plugin.event === 'session_receipt');
  assert.equal(result.sequence, receiptRow.sequence);
  assert.equal(result.entryHash, receiptRow.entryHash);
  assert.equal(anchorRows(a).length, 1, 'not before the answer');
  await tick(); await a.engine.anchorChain; await a.engine.flush();
  assert.deepEqual(anchorRows(a).map(entry => entry.decision.plugin.trigger), ['startup', 'session_receipt']);
});

test('an anchor waits while a hook is being answered', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  a.engine.requestsInFlight = 1;
  const pending = a.engine.anchorPeers('periodic');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(anchorRows(a).length, 0);
  a.engine.requestsInFlight = 0;
  await pending; await a.engine.flush();
  assert.equal(anchorRows(a).length, 1);
});

// The daemon's stop, as daemon.cjs runs it: the engine's part raced against 1.5 s.
const DAEMON_STOP_MS = 1500;
const daemonStop = engine => Promise.race([engine.drainForStop().then(() => 'drained'), new Promise(resolve => setTimeout(resolve, DAEMON_STOP_MS, 'timed_out'))]);
const confirmedHead = h => JSON.parse(fs.readFileSync(path.join(h.data, 'ledger', 'decisions.ndjson.durable-head.json'), 'utf8'));

test('daemon.cjs stops the engine through drainForStop inside its 1.5 s race', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'runtime', 'daemon.cjs'), 'utf8');
  assert.match(source, /Promise\.race\(\[\s*Promise\.all\(\[engine\?\.drainForStop\(\),/);
  assert.match(source, new RegExp(`setTimeout\\(resolve, ${DAEMON_STOP_MS}\\)`));
});

test('Neon AG89 2: decisions signed before stop are confirmed after stop while a hook is still being answered', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  a.engine.startAnchoring(); await a.engine.anchorChain; await a.engine.flush();
  await decide(b, 1);
  for (let index = 0; index < 3; index++) await a.engine.append(decisionRow(a));
  const last = a.rows().at(-1);
  assert.notEqual(confirmedHead(a).sequence, last.sequence, 'not confirmed before stop');
  a.engine.requestsInFlight = 1;
  // A periodic anchor already waiting for a quiet moment must not hold the stop either.
  const waiting = a.engine.anchorPeers('periodic');
  const started = Date.now();
  assert.equal(await daemonStop(a.engine), 'drained');
  assert.ok(Date.now() - started < DAEMON_STOP_MS);
  assert.deepEqual([confirmedHead(a).sequence, confirmedHead(a).entryHash], [last.sequence, last.entryHash]);
  // With a hook still in flight the last anchor is skipped, never waited for.
  assert.equal(await waiting, null);
  assert.deepEqual(anchorRows(a).map(entry => entry.decision.plugin.trigger), ['startup']);
  a.engine.requestsInFlight = 0;
});

test('Neon AG89 2: with no hook in flight the shutdown anchor goes in and is confirmed by the same stop', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  a.engine.startAnchoring(); await a.engine.anchorChain; await a.engine.flush();
  await decide(b, 1);
  await a.engine.append(decisionRow(a));
  assert.equal(await daemonStop(a.engine), 'drained');
  const rows = a.rows();
  assert.deepEqual(rows.filter(entry => entry.decision.plugin.event === 'cross_anchor').map(entry => entry.decision.plugin.trigger), ['startup', 'shutdown']);
  assert.equal(confirmedHead(a).sequence, rows.at(-1).sequence);
});

test('an anchor that cannot be signed is counted and never thrown, and the next hook row is still signed', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(b, 1);
  const original = a.engine.logStore.append.bind(a.engine.logStore);
  a.engine.logStore.append = async () => { throw new Error('synthetic_disk_full'); };
  assert.equal(await a.engine.anchorPeers('periodic'), null);
  assert.equal(a.engine.anchorStats.failures, 1);
  a.engine.logStore.append = original;
  await decide(a, 1);
  assert.equal(a.rows().length, 1);
});

test('peer discovery skips itself, empty and unconfirmed hosts, broken pointers and heads signed by another key', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code'), c = await m.host('claude-code'), d = await m.host('codex');
  await decide(b, 1); await decide(d, 1);
  // d's key file now names another key: its confirmed head is not one that key signed.
  fs.writeFileSync(path.join(d.data, 'public-key.hex'), crypto.randomBytes(32).toString('hex') + '\n');
  fs.writeFileSync(path.join(m.home, 'plugin-ledgers', 'e'.repeat(64) + '.json'), '{"data": 5}');
  const {heads, skipped} = crossAnchor.discoverPeerHeads({home: m.home, selfData: a.data, selfFingerprint: a.engine.logStore.fingerprint});
  assert.deepEqual([...heads.keys()], [b.engine.logStore.fingerprint]);
  // c started but never confirmed a row; a is itself and is not counted at all.
  assert.deepEqual(skipped, {confirmed_head_other_key: 1, no_confirmed_head: 1, registration_unreadable: 1});
  assert.equal(c.rows().length, 0);
});

test('verify_machine_record takes host names from verified rows, not from the environment it runs in', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 1); await decide(b, 1); await anchor(a); await anchor(b);
  process.env.CLAUDE_PLUGIN_DATA = b.data; delete process.env.PLUGIN_DATA;
  const result = await createReader({dataDir: path.join(m.root, 'never-started'), agentguardHome: m.home}).call('verify_machine_record', {});
  assert.equal(result.ok, true);
  assert.deepEqual(result.hosts, {'claude-code': 1, codex: 1});
  assert.deepEqual(result.chains.map(chain => chain.hosts).flat().sort(), ['claude-code', 'codex']);
  assert.equal(JSON.stringify(result).includes(m.root), false);
});

test('Neon P3: verify_chain alone trusts a ledger re-signed under a new key when its key file is gone; the machine record does not', async t => {
  const {m, b, ledger} = await anchoredPair(t);
  const keyFile = path.join(b.data, 'public-key.hex');
  const entries = fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
  const fresh = {privateKey: privateKey.export({format: 'der', type: 'pkcs8'}).subarray(-32), publicKey: publicKey.export({format: 'der', type: 'spki'}).subarray(-32)};
  const forged = [];
  for (const entry of entries) forged.push({...await sdk.signDecision({sequence: forged.length, decision: entry.decision, previousHash: forged.at(-1)?.entryHash ?? sdk.GENESIS_PREVIOUS_HASH, ...fresh}), publicKeyHex: fresh.publicKey.toString('hex')});
  fs.writeFileSync(ledger, forged.map(entry => JSON.stringify(entry)).join('\n') + '\n');
  fs.unlinkSync(path.join(b.data, 'ledger', 'decisions.ndjson.durable-head.json'));
  fs.unlinkSync(keyFile);
  // Reproduced: with no key file, the single-host check takes the key from row 0 and passes.
  assert.equal((await statusReader(b.data).call('verify_chain', {})).ok, true);
  const keyless = await machineRecord(m);
  assert.equal(keyless.reason, 'incomplete_machine_record');
  assert.deepEqual(keyless.omittedChains, [{reason: 'public_key_unreadable'}]);
  // With a matching key file put back, the chain is a different key: the anchor names a chain that is gone.
  fs.writeFileSync(keyFile, fresh.publicKey.toString('hex') + '\n');
  assert.equal((await machineRecord(m)).reason, 'missing_anchored_chain');
});

test('Neon P3: outside a host, hostContext says codex, so the machine tool never asks it', () => {
  const {hostContext} = require('../runtime/common.cjs');
  assert.equal(hostContext({}).host, 'codex');
});
