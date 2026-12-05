'use strict';
// The machine record export: export_machine_record over MCP (a manifest, then
// pages per chain), `verify.cjs machine-export FILE` writing the whole bundle a
// row at a time, and `verify.cjs machine-verify FILE` checking such a file
// offline through the same verifier as verify_machine_record. Every host is a
// real Engine in a temporary folder with its own key; nothing reads a real
// home, ledger or key, and no license is configured anywhere.
const {spawnSync} = require('./helper-test-env.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sdk = require('@agentguard-run/spend');
const {Engine} = require('../runtime/engine.cjs');
const {createReader, handleRpc} = require('../runtime/mcp.cjs');
const {run} = require('../runtime/verify.cjs');
const machineVerify = require('../runtime/machine-verify.cjs');

const HOST_ENV = ['PLUGIN_DATA', 'PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'AGENTGUARD_HOME', 'AGENTGUARD_CROSS_ANCHOR', 'AGENTGUARD_LICENSE_KEY', 'AGENTGUARD_PLUGIN_POLICY'];

function machine(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-export-'));
  const home = path.join(root, 'agentguard');
  fs.mkdirSync(home, {mode: 0o700});
  const saved = Object.fromEntries(HOST_ENV.map(key => [key, process.env[key]]));
  const engines = [];
  t.after(async () => {
    for (const engine of engines) if (engine.logStore && !engine.logStore.closed) { try { await engine.logStore.close(); } catch { /* Already gone. */ } }
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value;
    fs.rmSync(root, {recursive: true, force: true});
  });
  async function host(name) {
    const data = path.join(root, `${name}-data-${engines.length}`);
    for (const key of HOST_ENV) delete process.env[key];
    process.env.AGENTGUARD_HOME = home;
    process.env[name === 'claude-code' ? 'CLAUDE_PLUGIN_DATA' : 'PLUGIN_DATA'] = data;
    const engine = new Engine({licenseReader: () => ({paid: false, tier: 'free'}), crossAnchor: true});
    await engine.init();
    engines.push(engine);
    for (const key of HOST_ENV) saved[key] === undefined ? delete process.env[key] : process.env[key] = saved[key];
    return {name, data, engine, ledger: path.join(data, 'ledger', 'decisions.ndjson')};
  }
  return {root, home, host};
}
const rowsOf = h => fs.existsSync(h.ledger) ? fs.readFileSync(h.ledger, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
let calls = 0;
async function decide(h, count = 1) {
  for (let index = 0; index < count; index++) {
    await h.engine.append(h.engine.basic({toolName: 'Read', sessionId: 'synthetic-session', toolUseId: `synthetic-export-${calls++}`, gate: 'spend', host: h.name}, 'allow', 'tool_policy_allowed'));
  }
  assert.equal(await h.engine.flush(), true);
}
const anchor = async h => { const entry = await h.engine.anchorPeers('periodic'); assert.equal(await h.engine.flush(), true); return entry; };
const reader = (m, h) => createReader({dataDir: h.data, agentguardHome: m.home, workerStatus: async () => { throw new Error('no worker'); }});

// a decides 3, b decides 2, each anchors the other: b's row 2 names a's row 3.
async function anchoredPair(t) {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 3); await decide(b, 2);
  assert.ok(await anchor(a)); assert.ok(await anchor(b));
  return {m, a, b, fa: a.engine.logStore.fingerprint, fb: b.engine.logStore.fingerprint};
}
const exportFile = async (m, h, name = 'machine.json') => {
  const file = path.join(m.root, name);
  return {file, result: await run(['machine-export', file], {dataDir: h.data, agentguardHome: m.home})};
};
const verifyFile = file => run(['machine-verify', file], {});
const parsed = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const rewrite = (file, change) => {
  const bundle = parsed(file);
  change(bundle);
  fs.writeFileSync(file, require('../runtime/machine-export.cjs').serializeBundle(bundle));
};

test('export then offline verify: two anchored chains round trip through the file with the same answer as verify_machine_record', async t => {
  const {m, a, b, fa, fb} = await anchoredPair(t);
  const live = await reader(m, a).call('verify_machine_record', {});
  assert.equal(live.ok, true, JSON.stringify(live));
  const {file, result} = await exportFile(m, a);
  // a: 3 decisions and 1 anchor; b: 2 decisions and 1 anchor.
  assert.deepEqual(result, {ok: true, exported: file, chains: 2, entries: 7});
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(m.root).filter(name => name.includes('.partial')), [], 'no temporary file left');
  const bundle = parsed(file);
  assert.deepEqual(Object.keys(bundle), ['format', 'schemaVersion', 'exportedAt', 'complete', 'omittedChains', 'missingRegistrations', 'summary', 'chains']);
  assert.deepEqual([bundle.format, bundle.schemaVersion, bundle.complete, bundle.omittedChains, bundle.missingRegistrations], ['agentguard-machine-record-v1', 1, true, [], 0]);
  assert.ok(Number.isFinite(Date.parse(bundle.exportedAt)));
  assert.deepEqual(bundle.chains.map(chain => chain.signerFingerprint), [fa, fb].sort());
  for (const chain of bundle.chains) {
    const h = chain.signerFingerprint === fa ? a : b, rows = rowsOf(h);
    assert.deepEqual(Object.keys(chain), ['signerFingerprint', 'publicKeyHex', 'hosts', 'entryCount', 'firstTimestamp', 'lastTimestamp', 'lastEntryHash', 'entries']);
    assert.equal(chain.publicKeyHex, h.engine.publicKey.toString('hex'));
    assert.deepEqual(chain.hosts, [h.name]);
    assert.deepEqual([chain.entryCount, chain.lastEntryHash, chain.firstTimestamp, chain.lastTimestamp], [rows.length, rows.at(-1).entryHash, rows[0].decision.timestamp, rows.at(-1).decision.timestamp]);
    assert.deepEqual(chain.entries, rows, 'the exact signed rows from 0');
  }
  assert.deepEqual(bundle.summary, {chains: 2, entries: 7, decisions: 5, hosts: {'claude-code': 2, codex: 3}, crossAnchorsVerified: 2, unanchoredTailByChain: live.unanchoredTailByChain, clockSkewWarnings: 0});
  const offline = await verifyFile(file);
  assert.equal(offline.ok, true, JSON.stringify(offline));
  const {exportedAt, ...rest} = offline;
  assert.equal(exportedAt, bundle.exportedAt);
  assert.deepEqual(rest, live, 'the file check gives the live answer');
  // It never writes over a file that is there.
  await assert.rejects(exportFile(m, a), {code: 'EEXIST'});
});

test('the exported file holds no folder, user name, home folder or machine name', async t => {
  const {m, a, b} = await anchoredPair(t);
  const {file} = await exportFile(m, a);
  const text = fs.readFileSync(file, 'utf8');
  for (const value of [m.root, m.home, a.data, b.data, os.homedir(), os.userInfo().username, os.hostname(), os.tmpdir()]) assert.equal(text.includes(value), false, 'no local name in the file');
});

test('a tampered file is refused offline with the reason for what was done', async t => {
  const {m, a, fa, fb} = await anchoredPair(t);
  const {file} = await exportFile(m, a);
  const original = fs.readFileSync(file, 'utf8');
  const cases = [
    ['edited row', bundle => { bundle.chains.find(chain => chain.signerFingerprint === fa).entries[1].decision.reasons = ['edited']; },
      result => { assert.equal(result.reason, 'chain_invalid'); assert.equal(result.failedAtSequence, 1); }],
    ['dropped anchored chain', bundle => { bundle.chains = bundle.chains.filter(chain => chain.signerFingerprint !== fa); },
      result => { assert.equal(result.reason, 'missing_anchored_chain'); assert.equal(result.missingFingerprint, fa); }],
    ['chain cut below an anchor, its summary fixed to match', bundle => {
      const chain = bundle.chains.find(item => item.signerFingerprint === fa);
      chain.entries = chain.entries.slice(0, 2); chain.entryCount = 2; chain.lastEntryHash = chain.entries[1].entryHash; chain.lastTimestamp = chain.entries[1].decision.timestamp;
    }, result => { assert.equal(result.reason, 'chain_truncated_or_rolled_back'); assert.equal(result.targetChain, fa); }],
    ['chain cut back with its summary left alone', bundle => { const chain = bundle.chains.find(item => item.signerFingerprint === fb); chain.entries.pop(); },
      result => assert.equal(result.reason, 'chain_summary_mismatch')],
    ['swapped key', bundle => { bundle.chains.find(chain => chain.signerFingerprint === fb).publicKeyHex = crypto.randomBytes(32).toString('hex'); },
      result => assert.equal(result.reason, 'invalid_chain_key')],
    ['a file that says it is incomplete', bundle => { bundle.complete = false; },
      result => assert.equal(result.reason, 'incomplete_machine_record')],
    ['hosts claimed for a chain that its rows do not show', bundle => { bundle.chains[0].hosts = ['codex', 'claude-code']; },
      result => assert.equal(result.reason, 'chain_summary_mismatch')],
  ];
  for (const [label, change, expect] of cases) {
    fs.writeFileSync(file, original);
    rewrite(file, change);
    const result = await verifyFile(file);
    assert.equal(result.ok, false, label);
    expect(result);
  }
  // Valid JSON in another layout is not read as an export.
  fs.writeFileSync(file, JSON.stringify(JSON.parse(original)));
  assert.equal((await verifyFile(file)).reason, 'invalid_bundle_file');
  fs.writeFileSync(file, original.replace(/\]\}\n$/, ''));
  assert.equal((await verifyFile(file)).reason, 'invalid_bundle_file');
  fs.writeFileSync(file, original);
  assert.equal((await verifyFile(file)).ok, true);
});

test('export is refused, with the verifier answer and no file, when a chain does not verify or the record is incomplete', async t => {
  const {m, a, b, fb} = await anchoredPair(t);
  const rows = rowsOf(b);
  rows[0].decision.reasons = ['edited'];
  fs.writeFileSync(b.ledger, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const {file, result} = await exportFile(m, a);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'machine_record_not_verified');
  assert.deepEqual([result.verification.reason, result.verification.signerFingerprint, result.verification.failedAtSequence], ['chain_invalid', fb, 0]);
  assert.equal(fs.existsSync(file), false);
  const manifest = await handleRpc({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'export_machine_record', arguments: {}}}, reader(m, a));
  assert.equal(manifest.result.isError, true);
  assert.equal(manifest.result.structuredContent.verification.reason, 'chain_invalid');
  const page = await reader(m, a).call('export_machine_record', {signerFingerprint: fb, entryCount: rows.length, lastEntryHash: rows.at(-1).entryHash});
  assert.deepEqual([page.ok, page.reason, page.failedAtSequence], [false, 'chain_invalid', 0]);
  // An unreadable pointer: incomplete, so nothing is exported.
  const other = await anchoredPair(t);
  fs.writeFileSync(path.join(other.m.home, 'plugin-ledgers', 'f'.repeat(64) + '.json'), 'not json');
  const incomplete = await exportFile(other.m, other.a);
  assert.deepEqual([incomplete.result.ok, incomplete.result.reason, incomplete.result.verification.reason], [false, 'machine_record_not_verified', 'incomplete_machine_record']);
  assert.equal(fs.existsSync(incomplete.file), false);
});

test('MCP paging: a manifest, then pages per chain that return every row exactly once and in order', async t => {
  const {m, a, b, fa, fb} = await anchoredPair(t);
  const tool = reader(m, a);
  const manifest = await tool.call('export_machine_record', {});
  assert.equal(manifest.ok, true, JSON.stringify(manifest));
  assert.equal(manifest.format, 'agentguard-machine-record-v1');
  assert.equal(manifest.chains.every(chain => chain.entries === undefined), true, 'the manifest carries no rows');
  const assembled = {...manifest, chains: []};
  delete assembled.ok; delete assembled.paging;
  for (const chain of manifest.chains) {
    const seen = [];
    let fromSequence = 0, pages = 0;
    do {
      const page = await tool.call('export_machine_record', {signerFingerprint: chain.signerFingerprint, entryCount: chain.entryCount, lastEntryHash: chain.lastEntryHash, fromSequence, limit: 2});
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.equal(page.entries.length <= 2, true);
      if (page.entries.length) assert.equal(page.entries[0].sequence, fromSequence, 'a page starts at the row asked for');
      seen.push(...page.entries);
      // A hard bound, so a paging bug fails here instead of looping: every page moves forward, within entryCount / limit + 2 pages.
      assert.ok(page.nextSequence === null || page.nextSequence > fromSequence, 'nextSequence moves forward');
      assert.ok(++pages <= Math.ceil(chain.entryCount / 2) + 2, 'paging ends within the row count');
      fromSequence = page.nextSequence;
    } while (fromSequence !== null);
    assert.deepEqual(seen.map(entry => entry.sequence), [...Array(chain.entryCount).keys()]);
    assert.deepEqual(seen, rowsOf(chain.signerFingerprint === fa ? a : b));
    assembled.chains.push({...chain, entries: seen});
  }
  assert.deepEqual(manifest.chains.map(chain => chain.signerFingerprint), [fa, fb].sort());
  assert.equal((await machineVerify.verifyMachineRecord(assembled, {sdk})).ok, true);
  // Past the end: an empty last page.
  const headA = manifest.chains.find(chain => chain.signerFingerprint === fa);
  const past = await tool.call('export_machine_record', {signerFingerprint: fa, entryCount: headA.entryCount, lastEntryHash: headA.lastEntryHash, fromSequence: 50});
  assert.deepEqual([past.ok, past.entries, past.nextSequence, past.totalEntries], [true, [], null, 4]);
  assert.equal((await tool.call('export_machine_record', {signerFingerprint: '0'.repeat(16), entryCount: 0, lastEntryHash: null})).reason, 'chain_not_found');
  await assert.rejects(tool.call('export_machine_record', {signerFingerprint: fa, limit: 201}));
  await assert.rejects(tool.call('export_machine_record', {signerFingerprint: '../outside'}), /signerFingerprint must be/);
  await assert.rejects(tool.call('export_machine_record', {path: '/tmp/outside.json'}), /Unexpected argument/);
});

test('a free user with no license and no key anywhere exports over MCP and to a file', async t => {
  const {m, a} = await anchoredPair(t);
  assert.equal(fs.existsSync(path.join(a.data, 'policy.json')), false);
  assert.equal(process.env.AGENTGUARD_LICENSE_KEY ?? '', '');
  const listed = await handleRpc({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name: 'export_machine_record', arguments: {}}}, reader(m, a));
  assert.equal(listed.result.isError, undefined);
  assert.equal(listed.result.structuredContent.ok, true);
  assert.equal((await exportFile(m, a)).result.ok, true);
});

test('every existing tool reads a ledger holding a future chain_retired control row, and nothing counts it as a decision', async t => {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 1); await decide(b, 1);
  const row = a.engine.basic({toolName: 'chain_retired', sessionId: 'machine-anchor', toolUseId: crypto.randomUUID(), gate: 'control', agentId: 'worker', host: 'codex'},
    'allow', 'chain_retired', {tenantId: 'local', sessionId: 'machine-anchor', agentId: 'worker'});
  row.plugin = {...row.plugin, event: 'chain_retired'};
  await a.engine.append(row); assert.equal(await a.engine.flush(), true);
  const tool = reader(m, a);
  assert.equal((await tool.call('verify_chain', {})).ok, true);
  const status = await tool.call('get_status', {});
  assert.deepEqual([status.totalEntries, status.decisions], [2, 1]);
  assert.equal((await tool.call('list_decisions', {})).entries[1].event, 'chain_retired');
  assert.equal((await tool.call('export_receipts', {})).entries.length, 2);
  assert.equal((await tool.call('get_work_receipt', {})).found, false);
  const machineAnswer = await tool.call('verify_machine_record', {});
  assert.equal(machineAnswer.ok, true, JSON.stringify(machineAnswer));
  assert.deepEqual(machineAnswer.hosts, {'claude-code': 1, codex: 1});
  assert.equal((await tool.call('export_machine_record', {})).ok, true);
  assert.equal(a.engine.tally.sessions.has('machine-anchor'), false);
});

// Tests added after planted bugs in machine-export.cjs went unseen (Dec 5 2026). Each names the line it guards.
const machineExport = require('../runtime/machine-export.cjs');
const pointerFor = (m, data) => path.join(m.home, 'plugin-ledgers', crypto.createHash('sha256').update(path.resolve(data)).digest('hex') + '.json');
const partials = m => fs.readdirSync(m.root).filter(name => name.includes('.partial'));
// A validly signed row for `sequence` that forks from the chain's row there: same key, its own content and hash.
async function forkRow(h, rows, sequence, previousHash = rows[sequence].previousHash) {
  const decision = {...rows[sequence].decision, decisionId: crypto.randomUUID(), reasons: ['synthetic_fork']};
  const fork = {...await sdk.signDecision({sequence, decision, previousHash, privateKey: h.engine.privateKey, publicKey: h.engine.publicKey}), publicKeyHex: h.engine.publicKey.toString('hex')};
  assert.equal(await sdk.verifyEntry(fork, h.engine.publicKey), true, 'the fork carries a valid signature');
  return fork;
}
const writeRows = (h, rows) => fs.writeFileSync(h.ledger, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
// The anchored pair, with the chain the file export reads first and the one it reads second.
async function orderedPair(t) {
  const pair = await anchoredPair(t);
  const [first, second] = pair.fa < pair.fb ? [pair.a, pair.b] : [pair.b, pair.a];
  return {...pair, first, second};
}

test('a page is refused when a validly signed row spliced in from a fork breaks a link, on every page of that chain (exportPage link check)', async t => {
  const m = machine(t);
  const a = await m.host('codex');
  await decide(a, 6);
  const rows = rowsOf(a), fa = a.engine.logStore.fingerprint;
  writeRows(a, [rows[0], rows[1], await forkRow(a, rows, 2), ...rows.slice(3)]);
  const tool = reader(m, a);
  for (const [fromSequence, limit] of [[0, 100], [0, 2], [2, 2], [3, 1], [4, 2], [5, 200]]) {
    const page = await tool.call('export_machine_record', {signerFingerprint: fa, entryCount: rows.length, lastEntryHash: rows.at(-1).entryHash, fromSequence, limit});
    assert.deepEqual([page.ok, page.reason, page.failedAtSequence, page.entries], [false, 'chain_invalid', 3, undefined], `fromSequence ${fromSequence}`);
  }
});

test('a destination file that appears during the file export is never replaced (exportToFile link, not rename)', async t => {
  const {m, a} = await anchoredPair(t);
  const file = path.join(m.root, 'raced.json');
  let created = false;
  const validateRow = () => { if (!created) { created = true; fs.writeFileSync(file, 'synthetic content written first\n'); } };
  await assert.rejects(machineExport.exportToFile({home: m.home, ownData: a.data, sdk, file, validateRow}), {code: 'EEXIST'});
  assert.equal(created, true);
  assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic content written first\n', 'the file that appeared is unchanged');
  assert.deepEqual(partials(m), [], 'no temporary file left');
});

test('a chain that changes after it was verified is refused during the file export, with no file left (exportToFile chain_changed)', async t => {
  const cases = {
    'a later row replaced by a validly signed fork': async (second, rows) => [...rows.slice(0, -1), await forkRow(second, rows, rows.length - 1)],
    'a row in the middle replaced, so the next row no longer links': async (second, rows) => [rows[0], await forkRow(second, rows, 1), ...rows.slice(2)],
    'cut below the verified count': async (second, rows) => rows.slice(0, 1),
  };
  for (const [label, change] of Object.entries(cases)) {
    const {m, a, second} = await orderedPair(t);
    const file = path.join(m.root, 'changed.json');
    const replacement = await change(second, rowsOf(second));
    let changed = false;
    // On the first row of the first chain, after the whole record verified, the other chain's ledger is rewritten.
    const validateRow = () => { if (!changed) { changed = true; writeRows(second, replacement); } };
    const result = await machineExport.exportToFile({home: m.home, ownData: a.data, sdk, file, validateRow});
    assert.equal(changed, true, label);
    assert.deepEqual(result, {ok: false, reason: 'chain_changed_during_export'}, label);
    assert.equal(fs.existsSync(file), false, label);
    assert.deepEqual(partials(m), [], label);
  }
});

test('with a registration that cannot be resolved, the manifest and every page are refused and no rows are returned (exportPage complete check)', async t => {
  const {m, a, b, fa, fb} = await anchoredPair(t);
  const loop = path.join(m.root, 'loop');
  fs.symlinkSync(loop, loop);
  fs.writeFileSync(pointerFor(m, loop), JSON.stringify({data: loop}) + '\n', {mode: 0o600});
  const tool = reader(m, a);
  const manifest = await tool.call('export_machine_record', {});
  assert.deepEqual([manifest.ok, manifest.reason, manifest.verification.reason, manifest.chains], [false, 'machine_record_not_verified', 'incomplete_machine_record', undefined]);
  for (const signerFingerprint of [fa, fb]) {
    const rows = rowsOf(signerFingerprint === fa ? a : b);
    const page = await tool.call('export_machine_record', {signerFingerprint, entryCount: rows.length, lastEntryHash: rows.at(-1).entryHash, fromSequence: 0, limit: 200});
    assert.deepEqual([page.ok, page.reason, page.omittedChains, page.entries], [false, 'incomplete_machine_record', [{reason: 'folder_unreadable'}], undefined]);
  }
});

test('the page arguments are checked: limit is an integer from 1 to 200 and fromSequence a non-negative safe integer', async t => {
  const {m, a, fa} = await anchoredPair(t);
  const tool = reader(m, a);
  for (const limit of [0, 201, 1e9, -1, 1.5, '2', null, true]) {
    await assert.rejects(tool.call('export_machine_record', {signerFingerprint: fa, limit}), /limit must be an integer from 1 to 200/, `limit ${JSON.stringify(limit)}`);
  }
  for (const fromSequence of [-1, 1.5, '0', 2 ** 53, Number.NaN, null]) {
    await assert.rejects(tool.call('export_machine_record', {signerFingerprint: fa, fromSequence}), /fromSequence must be a non-negative integer/, `fromSequence ${String(fromSequence)}`);
  }
  const headA = (await tool.call('export_machine_record', {})).chains.find(chain => chain.signerFingerprint === fa);
  for (const limit of [1, 200]) {
    const page = await tool.call('export_machine_record', {signerFingerprint: fa, entryCount: headA.entryCount, lastEntryHash: headA.lastEntryHash, fromSequence: 0, limit});
    assert.deepEqual([page.ok, page.entries.length], [true, Math.min(limit, 4)]);
  }
});

test('verify.cjs export stops with an error, instead of looping, when export_receipts paging does not move forward', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-export-bound-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  for (const nextSequence of [0, 1]) {
    let calls = 0;
    const stuck = {call: async name => {
      if (name === 'verify_chain') return {ok: true};
      if (++calls > 10) throw new Error('paged without a bound');
      // Page 0 says the next page starts at 0 (no progress); page 1 keeps answering 1 for a two-row ledger.
      return {entries: [], nextSequence, totalEntries: 2, publicKeyHex: '00'.repeat(32)};
    }};
    const file = path.join(root, `stuck-${nextSequence}.json`);
    await assert.rejects(run(['export', file], {reader: stuck}), /Export paging did not advance/);
    assert.ok(calls <= 3, `stopped after ${calls} pages`);
    assert.equal(fs.existsSync(file), false);
  }
});

// Neon AG93 (Dec 5 2026): the header must match the rows, pages are tied to a manifest, and nothing prints a resolved path.
const crossAnchor = require('../runtime/cross-anchor.cjs');
const head = chain => ({entryCount: chain.entryCount, lastEntryHash: chain.lastEntryHash});
async function unanchoredPair(t) {
  const m = machine(t);
  const a = await m.host('codex'), b = await m.host('claude-code');
  await decide(a, 3); await decide(b, 2);
  return {m, a, b, fa: a.engine.logStore.fingerprint, fb: b.engine.logStore.fingerprint};
}

test('AG93 1: the offline check refuses a file whose header does not match its rows, and states what an edited header can still hide', async t => {
  const {m, a, fb} = await unanchoredPair(t);
  const {file} = await exportFile(m, a);
  const original = fs.readFileSync(file, 'utf8');
  assert.equal((await verifyFile(file)).ok, true);
  assert.equal(parsed(file).summary.crossAnchorsVerified, 0, 'neither chain anchors the other');
  // Neon's case: the second chain's lines deleted by hand, the header left alone.
  const lines = original.trimEnd().split('\n');
  const second = lines.findIndex((line, index) => index > 1 && line.endsWith('"entries":['));
  fs.writeFileSync(file, [...lines.slice(0, second - 1), ']}', ']}'].join('\n') + '\n');
  assert.equal((await verifyFile(file)).reason, 'bundle_summary_mismatch');
  const cases = [
    ['one summary number edited', bundle => { bundle.summary.decisions += 1; }, 'bundle_summary_mismatch'],
    ['a host count edited', bundle => { bundle.summary.hosts.codex = 9; }, 'bundle_summary_mismatch'],
    ['an unanchored tail edited', bundle => { bundle.summary.unanchoredTailByChain[fb] = 0; }, 'bundle_summary_mismatch'],
    ['an extra summary field', bundle => { bundle.summary.extra = 1; }, 'bundle_summary_mismatch'],
    ['no summary', bundle => { delete bundle.summary; }, 'bundle_summary_mismatch'],
    ['entryCount stripped', bundle => { delete bundle.chains[0].entryCount; }, 'chain_summary_mismatch'],
    ['lastEntryHash stripped', bundle => { delete bundle.chains[1].lastEntryHash; }, 'chain_summary_mismatch'],
    ['lastEntryHash null on a chain with rows', bundle => { bundle.chains[1].lastEntryHash = null; }, 'chain_summary_mismatch'],
    ['entryCount not an integer', bundle => { bundle.chains[0].entryCount = '4'; }, 'chain_summary_mismatch'],
    ['hosts stripped', bundle => { delete bundle.chains[0].hosts; }, 'chain_summary_mismatch'],
    ['firstTimestamp stripped', bundle => { delete bundle.chains[0].firstTimestamp; }, 'chain_summary_mismatch'],
    ['lastTimestamp stripped', bundle => { delete bundle.chains[1].lastTimestamp; }, 'chain_summary_mismatch'],
    ['complete set false', bundle => { bundle.complete = false; }, 'incomplete_machine_record'],
    ['an omitted chain listed', bundle => { bundle.omittedChains = [{reason: 'folder_unreadable'}]; }, 'incomplete_machine_record'],
  ];
  for (const [label, change, reason] of cases) {
    fs.writeFileSync(file, original);
    rewrite(file, change);
    const result = await verifyFile(file);
    assert.deepEqual([result.ok, result.reason], [false, reason], label);
  }
  // Through the real command, a refused file exits 1.
  fs.writeFileSync(file, original);
  rewrite(file, bundle => { bundle.complete = false; });
  assert.equal(spawnSync(process.execPath, [path.join(__dirname, '..', 'runtime', 'verify.cjs'), 'machine-verify', file], {encoding: 'utf8'}).status, 1);
  // The stated limit: the header is not signed, so a chain no other chain anchored can be dropped with the summary edited to match.
  fs.writeFileSync(file, original);
  rewrite(file, bundle => {
    const kept = bundle.chains.find(chain => chain.signerFingerprint !== fb);
    bundle.chains = [kept];
    bundle.summary = {...bundle.summary, chains: 1, entries: kept.entryCount, decisions: kept.entryCount, hosts: {[kept.hosts[0]]: kept.entryCount}, unanchoredTailByChain: {[kept.signerFingerprint]: kept.entryCount}};
  });
  assert.equal((await verifyFile(file)).ok, true, 'limit 2 in the README: an unanchored chain dropped with a matching header is not detectable');
});

test('AG93 2: pages are tied to the manifest: rows appended after it never enter the export, and the assembled bundle verifies', async t => {
  const {m, a, b, fa} = await anchoredPair(t);
  const tool = reader(m, a);
  const manifest = await tool.call('export_machine_record', {});
  assert.equal(manifest.ok, true, JSON.stringify(manifest));
  assert.match(manifest.paging.note, /entryCount and lastEntryHash/);
  // A worker appends to both chains after the manifest.
  await decide(a, 2); await decide(b, 1);
  const assembled = {...manifest, chains: []};
  delete assembled.ok; delete assembled.paging;
  for (const chain of manifest.chains) {
    const page = await tool.call('export_machine_record', {signerFingerprint: chain.signerFingerprint, ...head(chain), fromSequence: 0, limit: 200});
    assert.equal(page.ok, true, JSON.stringify(page));
    assert.deepEqual([page.entries.length, page.nextSequence, page.totalEntries], [chain.entryCount, null, chain.entryCount]);
    assert.equal(page.entries.at(-1).entryHash, chain.lastEntryHash);
    assembled.chains.push({...chain, entries: page.entries});
  }
  assert.equal((await machineVerify.verifyMachineRecord(assembled, {sdk})).ok, true, 'the manifest and its pages verify together');
  const chainA = manifest.chains.find(chain => chain.signerFingerprint === fa);
  // The last page ends at entryCount even when more rows follow it in the ledger.
  const last = await tool.call('export_machine_record', {signerFingerprint: fa, ...head(chainA), fromSequence: chainA.entryCount - 1, limit: 200});
  assert.deepEqual([last.entries.map(entry => entry.sequence), last.nextSequence], [[chainA.entryCount - 1], null]);
  const middle = await tool.call('export_machine_record', {signerFingerprint: fa, ...head(chainA), fromSequence: 0, limit: chainA.entryCount - 1});
  assert.equal(middle.nextSequence, chainA.entryCount - 1);
  // A head that is not the chain's: refused.
  for (const wrong of [{entryCount: chainA.entryCount, lastEntryHash: 'f'.repeat(64)}, {entryCount: chainA.entryCount + 10, lastEntryHash: chainA.lastEntryHash}, {entryCount: chainA.entryCount - 1, lastEntryHash: chainA.lastEntryHash}]) {
    const page = await tool.call('export_machine_record', {signerFingerprint: fa, ...wrong, fromSequence: 0});
    assert.deepEqual([page.ok, page.reason, page.entries], [false, 'chain_changed_since_manifest', undefined], JSON.stringify(wrong));
  }
  // A manifest that said no rows: nothing to return, whatever was appended since.
  const none = await tool.call('export_machine_record', {signerFingerprint: fa, entryCount: 0, lastEntryHash: null});
  assert.deepEqual([none.ok, none.entries, none.nextSequence, none.totalEntries], [true, [], null, 0]);
  // Without the manifest's head: refused.
  for (const partial of [{}, {entryCount: chainA.entryCount}, {lastEntryHash: chainA.lastEntryHash}]) {
    const page = await tool.call('export_machine_record', {signerFingerprint: fa, ...partial});
    assert.deepEqual([page.ok, page.reason], [false, 'manifest_required'], JSON.stringify(partial));
  }
  for (const [field, value] of [['entryCount', -1], ['entryCount', 1.5], ['entryCount', '4'], ['lastEntryHash', 'abc'], ['lastEntryHash', 4]]) {
    await assert.rejects(tool.call('export_machine_record', {signerFingerprint: fa, ...head(chainA), [field]: value}), new RegExp(`${field} must be`));
  }
});

test('AG93 3: a page checks only its own chain against the manifest head; the whole record is checked by the manifest call', async t => {
  const {m, a, b, fa} = await anchoredPair(t);
  const tool = reader(m, a);
  const manifest = await tool.call('export_machine_record', {});
  assert.equal(manifest.ok, true);
  const rows = rowsOf(b);
  rows[0].decision.reasons = ['edited'];
  writeRows(b, rows);
  const again = await tool.call('export_machine_record', {});
  assert.deepEqual([again.ok, again.reason, again.verification.reason], [false, 'machine_record_not_verified', 'chain_invalid']);
  const chainA = manifest.chains.find(chain => chain.signerFingerprint === fa);
  const page = await tool.call('export_machine_record', {signerFingerprint: fa, ...head(chainA), fromSequence: 0, limit: 200});
  assert.deepEqual([page.ok, page.entries.length], [true, chainA.entryCount], 'a page of the good chain with the old manifest values still answers');
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.match(readme, /A page call does not check the other chains or the anchors/);
});

test('AG93 4: the file export prints the destination as given, never a resolved folder', async t => {
  const {m, a} = await anchoredPair(t);
  const work = path.join(m.root, 'work');
  fs.mkdirSync(work);
  const env = {...process.env, HOME: work, PLUGIN_DATA: a.data, AGENTGUARD_HOME: m.home, AGENTGUARD_NO_BEACON: '1', AGENTGUARD_TELEMETRY: '0'};
  for (const key of ['CLAUDE_PLUGIN_DATA', 'CLAUDE_PLUGIN_ROOT', 'PLUGIN_ROOT']) delete env[key];
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'runtime', 'verify.cjs'), 'machine-export', 'out.json'], {cwd: work, env, encoding: 'utf8'});
  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.exported, 'out.json');
  for (const value of [m.root, fs.realpathSync(m.root), work, os.homedir(), os.userInfo().username]) assert.equal(result.stdout.includes(value), false, 'no folder or user name printed');
  assert.equal((await verifyFile(path.join(work, 'out.json'))).ok, true);
});

test('AG93 5: the offline check on a chain with no rows, CRLF line endings, a row that is not JSON, and an export while a worker appends', async t => {
  const {m, a, b} = await anchoredPair(t);
  const {file} = await exportFile(m, a);
  const original = fs.readFileSync(file, 'utf8');
  // A chain with no rows (a host that started and signed nothing) verifies, with its header saying so.
  const {publicKey} = crypto.generateKeyPairSync('ed25519');
  const publicKeyHex = Buffer.from(publicKey.export({format: 'jwk'}).x, 'base64url').toString('hex');
  const empty = {signerFingerprint: crossAnchor.fingerprintOf(publicKeyHex), publicKeyHex, hosts: [], entryCount: 0, firstTimestamp: null, lastTimestamp: null, lastEntryHash: null, entries: []};
  rewrite(file, bundle => {
    bundle.chains = [...bundle.chains, empty].sort((x, y) => (x.signerFingerprint < y.signerFingerprint ? -1 : 1));
    bundle.summary = {...bundle.summary, chains: 3, unanchoredTailByChain: {...bundle.summary.unanchoredTailByChain, [empty.signerFingerprint]: 0}};
  });
  const withEmpty = await verifyFile(file);
  assert.equal(withEmpty.ok, true, JSON.stringify(withEmpty));
  assert.equal(withEmpty.chains.find(chain => chain.signerFingerprint === empty.signerFingerprint).entries, 0);
  // CRLF: refused. The layout is the exporter's own, written with LF; a file whose line endings changed was rewritten in transit.
  fs.writeFileSync(file, original.replace(/\n/g, '\r\n'));
  assert.deepEqual(await verifyFile(file), {ok: false, reason: 'invalid_bundle_file', line: 1});
  // A row line that is not JSON: a structured refusal, never an exception.
  const lines = original.split('\n');
  const rowAt = lines.findIndex(line => line.startsWith('{"sequence":1,') || line.includes('"sequence":1,'));
  lines[rowAt] = 'not json' + (lines[rowAt].endsWith(',') ? ',' : '');
  fs.writeFileSync(file, lines.join('\n'));
  const broken = await verifyFile(file);
  assert.deepEqual([broken.ok, broken.reason], [false, 'chain_unreadable']);
  // A worker appends a signed row between the manifest and the write: the file holds only the verified rows and verifies.
  const rowsB = rowsOf(b);
  const decision = {...rowsB.at(-1).decision, decisionId: crypto.randomUUID(), reasons: ['synthetic_append']};
  const appended = {...await sdk.signDecision({sequence: rowsB.length, decision, previousHash: rowsB.at(-1).entryHash, privateKey: b.engine.privateKey, publicKey: b.engine.publicKey}), publicKeyHex: b.engine.publicKey.toString('hex')};
  const target = path.join(m.root, 'appended.json');
  let done = false;
  const validateRow = () => { if (!done) { done = true; fs.appendFileSync(b.ledger, JSON.stringify(appended) + '\n'); } };
  const result = await machineExport.exportToFile({home: m.home, ownData: a.data, sdk, file: target, validateRow});
  assert.deepEqual([result.ok, result.entries, done], [true, 7, true]);
  assert.equal(rowsOf(b).length, rowsB.length + 1, 'the ledger did grow');
  assert.deepEqual(parsed(target).chains.find(chain => chain.signerFingerprint === b.engine.logStore.fingerprint).entries, rowsB);
  assert.equal((await verifyFile(target)).ok, true);
});
