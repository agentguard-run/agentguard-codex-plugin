'use strict';
// The machine verifier: every host chain on this machine, checked together.
//
// Input is a bundle {format: 'agentguard-machine-record-v1', schemaVersion: 1,
// complete, omittedChains, chains: [{signerFingerprint, publicKeyHex, entries}]}.
// A chain may give `scan(visit)` in place of `entries`, so a large ledger is
// read one row at a time (the local loader below does that). Checks, in order:
//   1. the bundle's shape, one chain per key, each key matching its fingerprint,
//      and whether the bundle says it is complete;
//   2. every row of every chain: sequence from 0, hash links, signer, and the
//      signing library's full Ed25519 check of every row, as verify_chain does;
//   3. every cross anchor row's own fields, and that no chain anchors itself;
//   4. every anchor against the chain it names: the chain is present, has the
//      same key, reaches that sequence, and has that hash there;
//   5. anchors of one chain to another never go backwards, and the anchors
//      leave no cycle in the order they prove;
//   6. what is reported: rows after the last anchor another chain made of
//      them (the unanchored tail), and anchors whose clocks disagree with the
//      order the hashes prove (a warning, never a failure).
// The verifier is pure: it reads nothing but the bundle and writes nothing.
const fs = require('node:fs');
const path = require('node:path');
const crossAnchor = require('./cross-anchor.cjs');
const {RECEIPT_EVENT} = require('./work-receipt.cjs');

const FORMAT = 'agentguard-machine-record-v1';
const SCHEMA_VERSION = 1;
const HEX16 = /^[a-f0-9]{16}$/, HEX64 = /^[a-f0-9]{64}$/;
const HOST = /^[a-z][a-z0-9-]{0,63}$/;
// Rows that are about the record, never decisions (get_status uses the same set).
// chain_retired is read ahead of being written: a later release may sign it on
// a chain that hands over to another; for now it is only a control row.
const CHAIN_RETIRED_EVENT = 'chain_retired';
const NOT_DECISION_EVENTS = new Set(['integrity', RECEIPT_EVENT, 'benchmark_consent', crossAnchor.EVENT, CHAIN_RETIRED_EVENT]);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const countsAsDecision = decision => !['outcome', 'settlement'].includes(decision?.entryType) && !NOT_DECISION_EVENTS.has(decision?.plugin?.event);

// Entry hashes and times of one chain, kept compactly so a chain of a few
// hundred thousand rows costs a few megabytes, not its whole text.
class ChainIndex {
  constructor() { this.count = 0; this.hashes = Buffer.alloc(32 * 1024); this.times = new Float64Array(1024); }
  push(entryHash, time) {
    if ((this.count + 1) * 32 > this.hashes.length) { const next = Buffer.alloc(this.hashes.length * 2); this.hashes.copy(next); this.hashes = next; }
    if (this.count + 1 > this.times.length) { const next = new Float64Array(this.times.length * 2); next.set(this.times); this.times = next; }
    this.hashes.write(entryHash, this.count * 32, 32, 'hex'); this.times[this.count] = time; this.count++;
  }
  hash(sequence) { return this.hashes.subarray(sequence * 32, sequence * 32 + 32).toString('hex'); }
  time(sequence) { return this.times[sequence]; }
}

// The order the anchors prove. Vertices are (chain, sequence) pairs; a chain's
// own rows come in sequence order, and an anchor puts the row it names before
// the row that names it. Resolves {cycle} or {cycle: false, order}.
function causalOrder(edges, vertices = null) {
  const key = (chain, sequence) => `${chain}:${sequence}`;
  const nodes = new Map(), byChain = new Map();
  const add = (chain, sequence) => {
    const id = key(chain, sequence);
    if (!nodes.has(id)) { nodes.set(id, {chain, sequence, out: [], indegree: 0}); if (!byChain.has(chain)) byChain.set(chain, []); byChain.get(chain).push(sequence); }
    return nodes.get(id);
  };
  for (const vertex of vertices ?? []) add(vertex.chain, vertex.sequence);
  const link = (from, to) => { from.out.push(to); to.indegree++; };
  for (const edge of edges) link(add(edge.from.chain, edge.from.sequence), add(edge.to.chain, edge.to.sequence));
  for (const [chain, sequences] of byChain) {
    sequences.sort((a, b) => a - b);
    for (let index = 1; index < sequences.length; index++) link(nodes.get(key(chain, sequences[index - 1])), nodes.get(key(chain, sequences[index])));
  }
  return {nodes, ...kahn([...nodes.values()])};
}
// Kahn's sort; `rank` breaks ties between rows the anchors do not order.
function kahn(list, rank = (a, b) => (a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : a.sequence - b.sequence)) {
  const ready = new Heap(rank), order = [];
  for (const node of list) if (node.indegree === 0) ready.push(node);
  while (ready.size) {
    const node = ready.pop();
    order.push(node);
    for (const next of node.out) { next.indegree -= 1; if (next.indegree === 0) ready.push(next); }
  }
  return order.length === list.length ? {cycle: false, order} : {cycle: true};
}
class Heap {
  constructor(compare) { this.compare = compare; this.items = []; }
  get size() { return this.items.length; }
  push(item) {
    const items = this.items; items.push(item);
    for (let index = items.length - 1; index > 0;) {
      const parent = (index - 1) >> 1;
      if (this.compare(items[index], items[parent]) >= 0) break;
      [items[index], items[parent]] = [items[parent], items[index]]; index = parent;
    }
  }
  pop() {
    const items = this.items, top = items[0], last = items.pop();
    if (items.length) {
      items[0] = last;
      for (let index = 0; ;) {
        const left = index * 2 + 1, right = left + 1;
        let smallest = index;
        if (left < items.length && this.compare(items[left], items[smallest]) < 0) smallest = left;
        if (right < items.length && this.compare(items[right], items[smallest]) < 0) smallest = right;
        if (smallest === index) break;
        [items[index], items[smallest]] = [items[smallest], items[index]]; index = smallest;
      }
    }
    return top;
  }
}

async function eachRow(chain, visit) {
  if (Array.isArray(chain.entries)) { for (const entry of chain.entries) await visit(entry); return; }
  await chain.scan(visit);
}

// Step 2 for one chain. Resolves {ok: true, index, anchorRows, hosts, ...} or a failure.
async function verifyOneChain(chain, sdk) {
  const key = Buffer.from(chain.publicKeyHex, 'hex'), index = new ChainIndex(), anchorRows = [], hosts = new Map();
  let previous = sdk.GENESIS_PREVIOUS_HASH, failedAtSequence = null, decisions = 0, lastEntryHash = null, firstTimestamp = null, lastTimestamp = null;
  await eachRow(chain, async entry => {
    if (failedAtSequence !== null) return;
    const at = index.count;
    const ok = plain(entry) && entry.sequence === at && entry.previousHash === previous
      && entry.signerFingerprint === chain.signerFingerprint && typeof entry.entryHash === 'string' && HEX64.test(entry.entryHash)
      && (entry.publicKeyHex === undefined || (typeof entry.publicKeyHex === 'string' && entry.publicKeyHex.toLowerCase() === chain.publicKeyHex))
      && plain(entry.decision) && await sdk.verifyEntry(entry, key);
    if (!ok) { failedAtSequence = at; return; }
    const decision = entry.decision, meta = plain(decision.plugin) ? decision.plugin : {};
    const time = typeof decision.timestamp === 'string' ? Date.parse(decision.timestamp) : NaN;
    index.push(entry.entryHash, time);
    previous = lastEntryHash = entry.entryHash;
    const stamp = typeof decision.timestamp === 'string' ? decision.timestamp : null;
    if (at === 0) firstTimestamp = stamp;
    lastTimestamp = stamp;
    const host = typeof meta.host === 'string' && HOST.test(meta.host) ? meta.host : 'unknown';
    const tally = hosts.get(host) ?? {rows: 0, decisions: 0};
    tally.rows++;
    if (countsAsDecision(decision)) { tally.decisions++; decisions++; }
    hosts.set(host, tally);
    if (meta.event === crossAnchor.EVENT) anchorRows.push({sequence: at, meta, time});
  });
  if (failedAtSequence !== null) return {ok: false, reason: 'chain_invalid', signerFingerprint: chain.signerFingerprint, failedAtSequence};
  if ((chain.entryCount !== undefined && chain.entryCount !== index.count) || (chain.lastEntryHash !== undefined && chain.lastEntryHash !== lastEntryHash)) {
    return {ok: false, reason: 'chain_summary_mismatch', signerFingerprint: chain.signerFingerprint};
  }
  return {ok: true, index, anchorRows, hosts, decisions, lastEntryHash, firstTimestamp, lastTimestamp};
}

async function verifyMachineRecord(bundle, {sdk, timeline = false} = {}) {
  if (!sdk) throw new Error('sdk_required');
  // 1. Shape, keys and completeness.
  if (!plain(bundle) || bundle.format !== FORMAT || bundle.schemaVersion !== SCHEMA_VERSION || !Array.isArray(bundle.chains)
      || typeof bundle.complete !== 'boolean' || !Array.isArray(bundle.omittedChains)) return {ok: false, reason: 'invalid_bundle'};
  const omittedChains = bundle.omittedChains.map(item => ({reason: plain(item) && typeof item.reason === 'string' && /^[a-z_]{1,64}$/.test(item.reason) ? item.reason : 'unknown'}));
  // Registered folders that are gone: a count only, never a reason to call the bundle incomplete.
  const missingRegistrations = bundle.missingRegistrations ?? 0;
  if (!Number.isSafeInteger(missingRegistrations) || missingRegistrations < 0) return {ok: false, reason: 'invalid_bundle'};
  const complete = bundle.complete === true && omittedChains.length === 0;
  const chains = new Map();
  for (const chain of bundle.chains) {
    if (!plain(chain) || (!Array.isArray(chain.entries) && typeof chain.scan !== 'function')) return {ok: false, reason: 'invalid_bundle'};
    if (typeof chain.signerFingerprint !== 'string' || !HEX16.test(chain.signerFingerprint)) return {ok: false, reason: 'invalid_chain_key'};
    if (chains.has(chain.signerFingerprint)) return {ok: false, reason: 'duplicate_chain_fingerprint', signerFingerprint: chain.signerFingerprint};
    if (typeof chain.publicKeyHex !== 'string' || !HEX64.test(chain.publicKeyHex) || crossAnchor.fingerprintOf(chain.publicKeyHex) !== chain.signerFingerprint) {
      return {ok: false, reason: 'invalid_chain_key', signerFingerprint: chain.signerFingerprint};
    }
    chains.set(chain.signerFingerprint, chain);
  }
  const result = await verifyChains([...chains.values()].sort((a, b) => (a.signerFingerprint < b.signerFingerprint ? -1 : 1)), chains, sdk, timeline);
  if (complete) return {complete, omittedChains, missingRegistrations, ...result};
  // An incomplete bundle is never a verified machine record; what could be checked is still reported.
  return {ok: false, reason: 'incomplete_machine_record', complete, omittedChains, missingRegistrations, chainCheck: result};
}

async function verifyChains(ordered, chains, sdk, timeline) {
  // 2. Every row of every chain.
  const verified = new Map();
  for (const chain of ordered) {
    let checked;
    try { checked = await verifyOneChain(chain, sdk); }
    catch { return {ok: false, reason: 'chain_unreadable', signerFingerprint: chain.signerFingerprint}; }
    if (!checked.ok) return checked;
    verified.set(chain.signerFingerprint, checked);
  }
  // 3. Each anchor row's own fields.
  for (const chain of ordered) {
    for (const row of verified.get(chain.signerFingerprint).anchorRows) {
      const where = {referencingChain: chain.signerFingerprint, atSequence: row.sequence};
      if (row.meta.anchorVersion !== crossAnchor.ANCHOR_VERSION || !crossAnchor.TRIGGERS.includes(row.meta.trigger) || !crossAnchor.validAnchors(row.meta.anchors)) {
        return {ok: false, reason: 'invalid_anchor_schema', ...where};
      }
      if (row.meta.anchors.some(anchor => anchor.signerFingerprint === chain.signerFingerprint)) return {ok: false, reason: 'invalid_anchor_self_reference', ...where};
    }
  }
  // 4. Each anchor against the chain it names.
  let crossAnchorsVerified = 0;
  for (const chain of ordered) {
    for (const row of verified.get(chain.signerFingerprint).anchorRows) {
      for (const anchor of row.meta.anchors) {
        const where = {referencingChain: chain.signerFingerprint, atSequence: row.sequence};
        const target = chains.get(anchor.signerFingerprint), facts = verified.get(anchor.signerFingerprint);
        if (!target) return {ok: false, reason: 'missing_anchored_chain', ...where, missingFingerprint: anchor.signerFingerprint, expectedSequence: anchor.sequence, expectedHash: anchor.entryHash};
        if (anchor.publicKeyHex !== target.publicKeyHex) return {ok: false, reason: 'anchor_key_mismatch', ...where, targetChain: anchor.signerFingerprint};
        if (anchor.sequence >= facts.index.count) {
          return {ok: false, reason: 'chain_truncated_or_rolled_back', ...where, targetChain: anchor.signerFingerprint, anchoredSequence: anchor.sequence, observedMaxSequence: facts.index.count - 1};
        }
        const observed = facts.index.hash(anchor.sequence);
        if (observed !== anchor.entryHash) {
          return {ok: false, reason: 'anchor_hash_mismatch_or_fork', ...where, targetChain: anchor.signerFingerprint, anchoredSequence: anchor.sequence, expectedHash: anchor.entryHash, observedHash: observed};
        }
        crossAnchorsVerified++;
      }
    }
  }
  // 5. No anchor goes backwards, and the proven order has no cycle.
  const edges = [];
  for (const chain of ordered) {
    const highest = new Map();
    for (const row of verified.get(chain.signerFingerprint).anchorRows) {
      for (const anchor of row.meta.anchors) {
        const before = highest.get(anchor.signerFingerprint);
        if (before !== undefined && anchor.sequence < before) {
          return {ok: false, reason: 'anchor_sequence_regressed', referencingChain: chain.signerFingerprint, atSequence: row.sequence, targetChain: anchor.signerFingerprint, previousAnchoredSequence: before, regressedSequence: anchor.sequence};
        }
        highest.set(anchor.signerFingerprint, anchor.sequence);
        edges.push({from: {chain: anchor.signerFingerprint, sequence: anchor.sequence}, to: {chain: chain.signerFingerprint, sequence: row.sequence}});
      }
    }
  }
  if (causalOrder(edges).cycle) return {ok: false, reason: 'causal_cycle_detected'};
  // 6. Coverage, clock warnings and the per-chain and per-host counts.
  const highestByPeers = new Map();
  let clockSkewWarnings = 0;
  for (const edge of edges) {
    highestByPeers.set(edge.from.chain, Math.max(highestByPeers.get(edge.from.chain) ?? -1, edge.from.sequence));
    const anchoredAt = verified.get(edge.from.chain).index.time(edge.from.sequence), anchoringAt = verified.get(edge.to.chain).index.time(edge.to.sequence);
    if (Number.isFinite(anchoredAt) && Number.isFinite(anchoringAt) && anchoredAt > anchoringAt) clockSkewWarnings++;
  }
  const hosts = {}, unanchoredTailByChain = {}, chainReports = [];
  for (const chain of ordered) {
    const facts = verified.get(chain.signerFingerprint), highest = highestByPeers.get(chain.signerFingerprint);
    const unanchoredTail = highest === undefined ? facts.index.count : facts.index.count - 1 - highest;
    unanchoredTailByChain[chain.signerFingerprint] = unanchoredTail;
    for (const [host, tally] of facts.hosts) hosts[host] = (hosts[host] ?? 0) + tally.decisions;
    chainReports.push({signerFingerprint: chain.signerFingerprint, hosts: [...facts.hosts.keys()].sort(), entries: facts.index.count, decisions: facts.decisions,
      crossAnchorRows: facts.anchorRows.length, highestAnchoredByPeers: highest ?? null, unanchoredTail,
      lastEntryHash: facts.lastEntryHash, firstTimestamp: facts.firstTimestamp, lastTimestamp: facts.lastTimestamp});
  }
  const report = {ok: true, chains: chainReports, hosts, crossAnchorsVerified, unanchoredTailByChain, clockSkewWarnings};
  if (timeline) report.timeline = mergeTimeline(ordered, verified, edges);
  return report;
}

// Every row in one order: the anchors' order where they prove one, and time,
// then key, then sequence between rows they do not order.
function mergeTimeline(ordered, verified, edges) {
  const vertices = [];
  for (const chain of ordered) for (let sequence = 0; sequence < verified.get(chain.signerFingerprint).index.count; sequence++) vertices.push({chain: chain.signerFingerprint, sequence});
  const {nodes} = causalOrder(edges, vertices);
  for (const node of nodes.values()) node.indegree = 0;
  for (const node of nodes.values()) for (const next of node.out) next.indegree++;
  const time = node => { const value = verified.get(node.chain).index.time(node.sequence); return Number.isFinite(value) ? value : Infinity; };
  const {order} = kahn([...nodes.values()], (a, b) => time(a) - time(b) || (a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : a.sequence - b.sequence));
  return order.map(node => ({signerFingerprint: node.chain, sequence: node.sequence}));
}

// The local loader.
// The bundle for this machine, from the pointers in AgentGuard's home and the
// reader's own folder. A registered folder that is gone (or is no longer a
// folder) is not an omitted chain: if a chain that is here anchored it, the
// anchor check refuses the record (missing_anchored_chain); if none did,
// nothing here can prove it either way. It is only counted, in
// missingRegistrations, never with its path. A folder, pointer, registry or
// key next to a ledger that cannot be read is listed in omittedChains with
// its reason (never its path) and makes the bundle incomplete. A host that
// started but signed nothing (a key and an empty or absent ledger) is an empty
// chain. Host names come later, from the verified rows.
function loadLocalMachineRecord({home, ownData = null} = {}) {
  const {scanLedger} = require('./ledger-scan.cjs');
  const omittedChains = [], chains = [], seen = new Set();
  let missingRegistrations = 0;
  const folders = crossAnchor.registeredFolders(home);
  if (ownData) folders.push({data: path.resolve(ownData), own: true});
  for (const item of folders) {
    if (item.problem) { omittedChains.push({reason: item.problem}); continue; }
    let folder;
    try { folder = fs.realpathSync(item.data); if (!fs.statSync(folder).isDirectory()) throw Object.assign(new Error('not_a_folder'), {code: 'ENOTDIR'}); }
    catch (error) {
      // The reader's own folder before its worker ever started is not a chain.
      if (item.own) continue;
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) missingRegistrations++;
      else omittedChains.push({reason: 'folder_unreadable'});
      continue;
    }
    if (seen.has(folder)) continue;
    seen.add(folder);
    const ledger = path.join(folder, 'ledger', 'decisions.ndjson');
    let publicKeyHex;
    try { publicKeyHex = crossAnchor.readPublicKey(folder); }
    catch (error) {
      // A folder whose worker never signed a row and left no key holds no chain.
      if (error.code === 'ENOENT' && !fs.existsSync(ledger)) continue;
      omittedChains.push({reason: 'public_key_unreadable'}); continue;
    }
    chains.push({signerFingerprint: crossAnchor.fingerprintOf(publicKeyHex), publicKeyHex,
      scan: async visit => { await scanLedger(ledger, async text => { await visit(JSON.parse(text)); }); }});
  }
  return {format: FORMAT, schemaVersion: SCHEMA_VERSION, complete: omittedChains.length === 0, omittedChains, missingRegistrations, chains};
}

module.exports = {FORMAT, SCHEMA_VERSION, CHAIN_RETIRED_EVENT, NOT_DECISION_EVENTS, countsAsDecision, causalOrder, verifyMachineRecord, loadLocalMachineRecord};
