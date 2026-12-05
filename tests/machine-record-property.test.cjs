'use strict';
// Property test of the machine verifier (runtime/machine-verify.cjs).
//
// Each case builds two or three host chains with real Ed25519 keys and the
// SDK's own signer, interleaves decisions and cross anchors at random, then
// applies one random mutation. The rule the verifier must follow:
//
//   It accepts the bundle exactly when the mutation is `none`, or when the
//   mutation leaves every remaining chain a valid chain under its own key
//   (delete a chain, cut a chain back, rewrite a chain from some row on with
//   its real key, or re-sign a whole chain under a new key) AND no anchor row
//   in any other remaining chain names a row of the mutated chain that the
//   mutation removed or changed. That is: the mutation touches only rows after
//   the highest sequence another chain anchored (the unanchored tail), or a
//   chain no other chain anchored.
//   Every other case is refused, with the reason for what was done: a
//   deleted or re-keyed anchored chain is missing_anchored_chain, a chain cut
//   below an anchor is chain_truncated_or_rolled_back, a rewrite at or below
//   an anchor is anchor_hash_mismatch_or_fork, and an edited, reordered or
//   dropped middle row is chain_invalid at that row (whatever was anchored),
//   and a swapped key file is invalid_chain_key.
//
// The generator is seeded: set MACHINE_RECORD_SEED to replay one run, and a
// failure names its seed and case. MACHINE_RECORD_CASES sets the case count.
require('./helper-test-env.cjs');
const {test} = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const sdk = require('@agentguard-run/spend');
const {verifyMachineRecord, FORMAT} = require('../runtime/machine-verify.cjs');

const CASES = Number(process.env.MACHINE_RECORD_CASES || 1000);
const SEED = Number(process.env.MACHINE_RECORD_SEED || 20261204);
const MUTATIONS = ['none', 'deleteChain', 'truncate', 'forkResign', 'rekeyChain', 'editRow', 'reorder', 'dropAnchorRow', 'swapKeyFile'];

function generator(seed) {
  let state = seed >>> 0;
  const next = () => { state = (state + 0x6D2B79F5) >>> 0; let value = state; value = Math.imul(value ^ (value >>> 15), value | 1); value ^= value + Math.imul(value ^ (value >>> 7), value | 61); return ((value ^ (value >>> 14)) >>> 0) / 4294967296; };
  return {next, int: (low, high) => low + Math.floor(next() * (high - low + 1)), pick: list => list[Math.floor(next() * list.length)], chance: p => next() < p};
}
function keyPair() {
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ed25519');
  const pub = publicKey.export({format: 'der', type: 'spki'}).subarray(-32);
  return {privateKey: privateKey.export({format: 'der', type: 'pkcs8'}).subarray(-32), publicKey: pub, publicKeyHex: pub.toString('hex'), fingerprint: sdk.computeSignerFingerprint(pub)};
}
let clock = Date.parse('2026-12-04T00:00:00.000Z');
function decisionBody(host, extra = {}) {
  clock += 1000;
  return {decisionId: crypto.randomUUID(), timestamp: new Date(clock).toISOString(), action: 'allow', actor: {tenantId: 'local', sessionId: 'synthetic', agentId: 'synthetic'},
    triggeredCap: null, triggeredScopeKey: null, projectedCents: 0, windowSpendBefore: 0, windowSpendAfter: 0, provider: host, modelRequested: 'Read', modelResolved: 'Read',
    policyId: 'agentguard-codex', policyVersion: 1, enforcementMode: 'enforce', reasons: ['tool_policy_allowed'],
    plugin: {host, toolName: 'Read', sessionId: 'synthetic', toolUseId: crypto.randomUUID(), gate: 'spend', event: 'decision', reasonCode: 'tool_policy_allowed'}, ...extra};
}
async function sign(key, entries, decision) {
  const sequence = entries.length, previousHash = entries.at(-1)?.entryHash ?? sdk.GENESIS_PREVIOUS_HASH;
  return {...await sdk.signDecision({sequence, decision, previousHash, privateKey: key.privateKey, publicKey: key.publicKey}), publicKeyHex: key.publicKeyHex};
}
async function resign(key, rows, from = 0) {
  const out = rows.slice(0, from);
  for (const row of rows.slice(from)) out.push(await sign(key, out, structuredClone(row.decision)));
  return out;
}

// One history: two or three chains, decisions and anchors interleaved in one global order.
async function history(random) {
  const count = random.int(2, 3), hosts = ['claude-code', 'codex', 'third-host'];
  const chains = Array.from({length: count}, (_, index) => ({key: keyPair(), host: hosts[index], entries: [], last: new Map()}));
  const steps = random.int(3, 9);
  for (let step = 0; step < steps; step++) {
    const chain = random.pick(chains);
    const peers = chains.filter(other => other !== chain && other.entries.length);
    if (peers.length && random.chance(0.4)) {
      const chosen = peers.filter(() => random.chance(0.7));
      if (!chosen.length) chosen.push(random.pick(peers));
      const anchors = chosen.map(peer => {
        const low = chain.last.get(peer.key.fingerprint) ?? 0, sequence = random.int(low, peer.entries.length - 1);
        chain.last.set(peer.key.fingerprint, sequence);
        return {signerFingerprint: peer.key.fingerprint, publicKeyHex: peer.key.publicKeyHex, sequence, entryHash: peer.entries[sequence].entryHash, durableCheckpoint: true};
      }).sort((a, b) => (a.signerFingerprint < b.signerFingerprint ? -1 : 1));
      const body = decisionBody(chain.host);
      body.plugin = {host: chain.host, toolName: 'cross_anchor', sessionId: 'machine-anchor', toolUseId: crypto.randomUUID(), gate: 'control', agentId: 'worker',
        event: 'cross_anchor', reasonCode: 'cross_anchor', anchorVersion: 1, trigger: random.pick(['startup', 'periodic', 'session_receipt', 'shutdown']), anchors};
      chain.entries.push(await sign(chain.key, chain.entries, body));
    } else chain.entries.push(await sign(chain.key, chain.entries, decisionBody(chain.host)));
  }
  return chains;
}
const isAnchor = entry => entry.decision.plugin?.event === 'cross_anchor';
// Sequences of `target` named by anchor rows in the other chains of `chains`.
const namedBy = (chains, target) => chains.filter(chain => chain.signerFingerprint !== target)
  .flatMap(chain => chain.entries.filter(isAnchor).flatMap(entry => entry.decision.plugin.anchors.filter(anchor => anchor.signerFingerprint === target).map(anchor => anchor.sequence)));

// Applies one mutation to the bundle's chains and says what the verifier must answer.
async function mutate(random, built) {
  let chains = built.map(chain => ({signerFingerprint: chain.key.fingerprint, publicKeyHex: chain.key.publicKeyHex, entries: chain.entries.map(entry => structuredClone(entry)), key: chain.key, host: chain.host}));
  let kind = random.pick(MUTATIONS);
  const target = random.pick(chains);
  const refs = () => namedBy(chains, target.signerFingerprint);
  // A cut to length L keeps rows below L: refused when another chain named a row at or above L.
  const cutTo = length => { target.entries = target.entries.slice(0, length); return refs().some(sequence => sequence >= length) ? 'chain_truncated_or_rolled_back' : null; };
  let expect = null, extra = {};
  if (kind === 'dropAnchorRow' && !target.entries.some(isAnchor)) kind = 'none';
  if (['reorder'].includes(kind) && target.entries.length < 2) kind = 'none';
  if (['truncate', 'forkResign', 'editRow'].includes(kind) && !target.entries.length) kind = 'none';
  switch (kind) {
    case 'none': break;
    case 'deleteChain':
      chains = chains.filter(chain => chain !== target);
      if (namedBy(chains, target.signerFingerprint).length) { expect = 'missing_anchored_chain'; extra = {missingFingerprint: target.signerFingerprint}; }
      break;
    case 'truncate': expect = cutTo(random.int(0, target.entries.length - 1)); break;
    case 'forkResign': {
      const from = random.int(0, target.entries.length - 1), length = target.entries.length + random.int(0, 2);
      const rows = target.entries.slice(0, from);
      while (rows.length < length) rows.push(await sign(target.key, rows, decisionBody(target.host, {reasons: ['synthetic_rewrite']})));
      target.entries = rows;
      if (refs().some(sequence => sequence >= from)) expect = 'anchor_hash_mismatch_or_fork';
      break;
    }
    case 'rekeyChain': {
      const key = keyPair(), old = target.signerFingerprint;
      target.entries = await resign(key, target.entries);
      Object.assign(target, {key, signerFingerprint: key.fingerprint, publicKeyHex: key.publicKeyHex});
      if (namedBy(chains, old).length) { expect = 'missing_anchored_chain'; extra = {missingFingerprint: old}; }
      break;
    }
    case 'editRow': {
      const index = random.int(0, target.entries.length - 1);
      target.entries[index].decision.reasons = ['edited'];
      expect = 'chain_invalid'; extra = {signerFingerprint: target.signerFingerprint, failedAtSequence: index};
      break;
    }
    case 'reorder': {
      const first = random.int(0, target.entries.length - 2), second = random.int(first + 1, target.entries.length - 1);
      [target.entries[first], target.entries[second]] = [target.entries[second], target.entries[first]];
      expect = 'chain_invalid'; extra = {signerFingerprint: target.signerFingerprint, failedAtSequence: first};
      break;
    }
    case 'dropAnchorRow': {
      const index = random.pick(target.entries.map((entry, position) => isAnchor(entry) ? position : -1).filter(position => position >= 0));
      if (index === target.entries.length - 1) expect = cutTo(index);
      else { target.entries.splice(index, 1); expect = 'chain_invalid'; extra = {signerFingerprint: target.signerFingerprint, failedAtSequence: index}; }
      break;
    }
    case 'swapKeyFile': target.publicKeyHex = keyPair().publicKeyHex; expect = 'invalid_chain_key'; extra = {signerFingerprint: target.signerFingerprint}; break;
  }
  const bundle = {format: FORMAT, schemaVersion: 1, complete: true, omittedChains: [], chains: chains.map(chain => ({signerFingerprint: chain.signerFingerprint, publicKeyHex: chain.publicKeyHex, entries: chain.entries}))};
  return {kind, bundle, expect, extra};
}

test(`machine verifier: ${CASES} seeded random histories and mutations follow the acceptance rule`, async () => {
  const random = generator(SEED), tally = Object.fromEntries(MUTATIONS.map(kind => [kind, {accepted: 0, refused: 0}]));
  let anchorsSeen = 0;
  for (let index = 0; index < CASES; index++) {
    const built = await history(random);
    const {kind, bundle, expect, extra} = await mutate(random, built);
    anchorsSeen += bundle.chains.reduce((sum, chain) => sum + chain.entries.filter(isAnchor).length, 0);
    const result = await verifyMachineRecord(bundle, {sdk});
    const where = `seed ${SEED}, case ${index}, mutation ${kind}`;
    if (expect === null) assert.equal(result.ok, true, `${where}: expected acceptance, got ${JSON.stringify(result)}`);
    else {
      assert.equal(result.ok, false, `${where}: expected ${expect}, got acceptance`);
      assert.equal(result.reason, expect, `${where}: expected ${expect}, got ${JSON.stringify(result)}`);
      for (const [field, value] of Object.entries(extra)) assert.equal(result[field], value, `${where}: ${field}`);
    }
    tally[kind][result.ok ? 'accepted' : 'refused']++;
  }
  // The generator reaches both outcomes for every mutation that can have both.
  for (const kind of ['deleteChain', 'truncate', 'forkResign', 'rekeyChain', 'dropAnchorRow']) assert.ok(tally[kind].accepted > 0 && tally[kind].refused > 0, `${kind}: ${JSON.stringify(tally[kind])}`);
  for (const kind of ['editRow', 'reorder', 'swapKeyFile']) assert.ok(tally[kind].refused > 0 && tally[kind].accepted === 0, kind);
  assert.ok(tally.none.accepted > 0 && tally.none.refused === 0);
  assert.ok(anchorsSeen > CASES, `anchors generated: ${anchorsSeen}`);
  process.stdout.write(`# machine record property: ${CASES} cases, seed ${SEED}, ${anchorsSeen} anchor rows, ${JSON.stringify(tally)}\n`);
});

// The export file format (runtime/machine-export.cjs): each seeded bundle,
// mutated or not, is written in the file layout with the chain summaries an
// exporter would write for its rows, and the offline file check must give the
// in-memory verifier's answer exactly. MACHINE_RECORD_FILE_CASES sets the count.
const FILE_CASES = Number(process.env.MACHINE_RECORD_FILE_CASES || 300);
test(`machine export file: ${FILE_CASES} seeded bundles verify from the file exactly as in memory`, async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const {serializeBundle, verifyFile} = require('../runtime/machine-export.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-machine-file-property-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true}));
  const random = generator(SEED + 1);
  let accepted = 0;
  for (let index = 0; index < FILE_CASES; index++) {
    const {kind, bundle} = await mutate(random, await history(random));
    const memory = await verifyMachineRecord(bundle, {sdk});
    const file = path.join(dir, `case-${index}.json`);
    const summary = entries => ({hosts: [...new Set(entries.map(entry => entry.decision.plugin.host))].sort(), entryCount: entries.length,
      firstTimestamp: entries[0]?.decision.timestamp ?? null, lastTimestamp: entries.at(-1)?.decision.timestamp ?? null, lastEntryHash: entries.at(-1)?.entryHash ?? null});
    // The header's summary as the exporter writes it, from what the rows show (any summary for a bundle the verifier refuses).
    const totals = memory.ok ? {chains: memory.chains.length, entries: memory.chains.reduce((sum, chain) => sum + chain.entries, 0), decisions: memory.chains.reduce((sum, chain) => sum + chain.decisions, 0),
      hosts: memory.hosts, crossAnchorsVerified: memory.crossAnchorsVerified, unanchoredTailByChain: memory.unanchoredTailByChain, clockSkewWarnings: memory.clockSkewWarnings} : {};
    const write = header => fs.writeFileSync(file, serializeBundle({...bundle, exportedAt: '2026-12-05T00:00:00.000Z', missingRegistrations: 0, summary: header,
      chains: bundle.chains.map(chain => ({signerFingerprint: chain.signerFingerprint, publicKeyHex: chain.publicKeyHex, ...summary(chain.entries), entries: chain.entries}))}));
    if (memory.ok) {
      // One summary number off by one is refused: the header must be what the rows show.
      const field = ['chains', 'entries', 'decisions', 'crossAnchorsVerified', 'clockSkewWarnings'][index % 5]; // by case number, so the seeded mutations stay the same
      write({...totals, [field]: totals[field] + 1});
      assert.equal((await verifyFile(file, {sdk})).reason, 'bundle_summary_mismatch', `seed ${SEED + 1}, case ${index}, summary ${field}`);
    }
    write(totals);
    const fromFile = await verifyFile(file, {sdk});
    const {exportedAt, ...rest} = fromFile;
    const expected = memory.ok ? {...memory, missingRegistrations: 0} : memory;
    assert.deepEqual(rest, expected, `seed ${SEED + 1}, case ${index}, mutation ${kind}`);
    if (memory.ok) { accepted++; assert.equal(exportedAt, '2026-12-05T00:00:00.000Z'); }
    fs.unlinkSync(file);
  }
  assert.ok(accepted > 0 && accepted < FILE_CASES, `accepted ${accepted} of ${FILE_CASES}`);
});
