'use strict';
// Cross anchors: one record per machine across agent hosts.
//
// Each host (Claude Code, Codex) keeps its own signed chain, key and worker.
// From time to time a worker signs one control row into its own chain that
// names the latest confirmed head of every other host chain on this machine:
// that chain's key, sequence and entry hash. A chain that is later deleted,
// cut back or rewritten no longer matches what another chain signed about it,
// and the machine verifier (runtime/machine-verify.cjs) says so.
//
// A worker finds the other chains through the pointers every worker leaves in
// AgentGuard's home (plugin-ledgers/*.json, upgrade-moments.cjs registerLedger).
// It reads two small files of each: public-key.hex and the confirmed head
// (ledger/decisions.ndjson.durable-head.json), which that chain's own worker
// writes only after the rows up to it reached the disk. To tell real work from
// anchor rows it also reads, read only and never past the confirmed bytes, the
// last few rows of that chain's ledger. It never writes into another host's
// folder, and the row it signs holds no folder, user name or machine path.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const EVENT = 'cross_anchor';
const ANCHOR_VERSION = 1;
const TRIGGERS = Object.freeze(['startup', 'periodic', 'session_receipt', 'shutdown']);
const PERIOD_MS = 5 * 60 * 1000;
// How long an anchor waits for a hook being answered before it goes ahead.
const QUIET_WAIT_MS = 2000;
const MAX_ANCHORS = 64;
const MAX_REGISTRATIONS = 256;
const SMALL_FILE_BYTES = 4096;
// How far back a worker reads another chain looking for a row that is not an
// anchor. Past either bound it counts as real work and is anchored.
const MAX_WALK_ROWS = 64;
const MAX_WALK_BYTES = 256 * 1024;
const ACTOR = Object.freeze({tenantId: 'local', sessionId: 'machine-anchor', agentId: 'worker'});
const HEX16 = /^[a-f0-9]{16}$/, HEX64 = /^[a-f0-9]{64}$/;
const ANCHOR_KEYS = ['signerFingerprint', 'publicKeyHex', 'sequence', 'entryHash', 'durableCheckpoint'];

// Off unless AGENTGUARD_CROSS_ANCHOR=1. Plugin versions before 0.7.12 refuse to
// read a ledger that holds a cross anchor row (verify_chain, get_status and the
// pane throw until that session restarts), so this release reads the rows and
// writes them only when asked. A later release turns writing on.
const enabled = (env = process.env) => env.AGENTGUARD_CROSS_ANCHOR === '1';
const fingerprintOf = publicKeyHex => crypto.createHash('sha256').update(Buffer.from(publicKeyHex, 'hex')).digest('hex').slice(0, 16);

// A small regular file, read without following it into a pipe or device.
function readSmall(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > SMALL_FILE_BYTES) throw Object.assign(new Error('not_a_small_file'), {code: 'EINVAL'});
    const buffer = Buffer.alloc(stat.size);
    let read = 0;
    while (read < stat.size) { const got = fs.readSync(fd, buffer, read, stat.size - read, read); if (!got) break; read += got; }
    return buffer.subarray(0, read).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// The folders the pointers name, in a fixed order. A pointer that cannot be
// read or parsed is returned as a problem, never skipped silently, and so are
// pointers past MAX_REGISTRATIONS (one problem for all of them).
function registeredFolders(home) {
  const dir = path.join(home, 'plugin-ledgers');
  let names;
  try { names = fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return []; return [{problem: 'registry_unreadable'}]; }
  const result = [];
  const pointers = names.filter(item => /^[a-f0-9]{64}\.json$/.test(item)).sort();
  for (const name of pointers.slice(0, MAX_REGISTRATIONS)) {
    try {
      const row = JSON.parse(readSmall(path.join(dir, name)));
      if (typeof row?.data !== 'string' || !row.data.trim() || !path.isAbsolute(row.data)) throw new Error('invalid_pointer');
      result.push({data: path.resolve(row.data)});
    } catch { result.push({problem: 'registration_unreadable'}); }
  }
  if (pointers.length > MAX_REGISTRATIONS) result.push({problem: 'too_many_registrations'});
  return result;
}
const realOrResolved = folder => { try { return fs.realpathSync(folder); } catch { return path.resolve(folder); } };

// One host's key and confirmed head, or {missing} / {invalid} with a reason.
function readPublicKey(data) {
  const text = readSmall(path.join(data, 'public-key.hex')).trim().toLowerCase();
  if (!HEX64.test(text)) throw Object.assign(new Error('invalid_public_key'), {code: 'EBADKEY'});
  return text;
}
function readPeerHead(data) {
  let publicKeyHex, checkpoint;
  try { publicKeyHex = readPublicKey(data); }
  catch (error) { return error.code === 'ENOENT' ? {missing: 'no_public_key'} : {invalid: 'public_key_unreadable'}; }
  try { checkpoint = JSON.parse(readSmall(path.join(data, 'ledger', 'decisions.ndjson.durable-head.json'))); }
  catch (error) { return error.code === 'ENOENT' ? {missing: 'no_confirmed_head'} : {invalid: 'confirmed_head_unreadable'}; }
  const signerFingerprint = fingerprintOf(publicKeyHex);
  if (!checkpoint || checkpoint.version !== 1 || !Number.isSafeInteger(checkpoint.sequence) || checkpoint.sequence < -1
      || typeof checkpoint.entryHash !== 'string' || !HEX64.test(checkpoint.entryHash)) return {invalid: 'confirmed_head_invalid'};
  // The head must be one this key signed, or it is not anchored.
  if (checkpoint.signerFingerprint !== signerFingerprint) return {invalid: 'confirmed_head_other_key'};
  if (checkpoint.sequence < 0) return {missing: 'empty_chain'};
  return {head: {signerFingerprint, publicKeyHex, sequence: checkpoint.sequence, entryHash: checkpoint.entryHash, folder: data, byteLength: checkpoint.byteLength}};
}

// Whether a peer chain holds a row that is not a cross anchor after
// `afterSequence`. It reads that chain's ledger read only, and only the bytes
// its confirmed head covers, walking back from the head line, which must be
// the confirmed head itself. Anything it cannot read or match, and anything
// past MAX_WALK_ROWS or MAX_WALK_BYTES, counts as real work, so the head is
// anchored as before. Two idle workers therefore stop answering each other's
// anchor rows once each has anchored the other.
function peerHasWorkAfter(head, afterSequence) {
  const end = head?.byteLength;
  if (typeof head?.folder !== 'string' || !Number.isSafeInteger(end) || end <= 0) return true;
  let fd;
  try { fd = fs.openSync(path.join(head.folder, 'ledger', 'decisions.ndjson'), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); }
  catch { return true; }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size < end) return true;
    const start = Math.max(0, end - MAX_WALK_BYTES);
    const buffer = Buffer.alloc(end - start);
    let read = 0;
    while (read < buffer.length) { const got = fs.readSync(fd, buffer, read, buffer.length - read, start + read); if (!got) return true; read += got; }
    const text = buffer.toString('utf8');
    if (!text.endsWith('\n')) return true;
    const lines = text.slice(0, -1).split('\n');
    // The first line of a read that starts mid-file may be cut.
    if (start > 0) lines.shift();
    let expected = head.sequence;
    for (let index = lines.length - 1, rows = 0; index >= 0; index--, rows++, expected--) {
      if (rows >= MAX_WALK_ROWS) return true;
      let entry;
      try { entry = JSON.parse(lines[index]); } catch { return true; }
      if (entry?.sequence !== expected) return true;
      if (rows === 0 && entry.entryHash !== head.entryHash) return true;
      if (expected <= afterSequence) return false;
      if (entry.decision?.plugin?.event !== EVENT) return true;
    }
    return true;
  } catch { return true; }
  finally { fs.closeSync(fd); }
}

// Every other host chain's confirmed head on this machine, by fingerprint.
// Two folders that claim one key but disagree on its head are both left out.
function discoverPeerHeads({home, selfData, selfFingerprint}) {
  const self = realOrResolved(selfData), heads = new Map(), conflicting = new Set(), seen = new Set();
  const skipped = {};
  const skip = reason => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  for (const item of registeredFolders(home)) {
    if (item.problem) { skip(item.problem); continue; }
    const folder = realOrResolved(item.data);
    if (folder === self || seen.has(folder)) continue;
    seen.add(folder);
    const read = readPeerHead(folder);
    if (!read.head) { skip(read.missing ?? read.invalid); continue; }
    const head = read.head;
    if (head.signerFingerprint === selfFingerprint) { skip('same_key_as_self'); continue; }
    const other = heads.get(head.signerFingerprint);
    if (other && (other.sequence !== head.sequence || other.entryHash !== head.entryHash)) { conflicting.add(head.signerFingerprint); continue; }
    heads.set(head.signerFingerprint, head);
  }
  for (const fingerprint of conflicting) { heads.delete(fingerprint); skip('conflicting_heads'); }
  return {heads, skipped};
}

// The anchors for the next row, or null when no other chain did real work
// since this chain last anchored it: a chain never anchored yet, or one with a
// row that is not a cross anchor past the anchored sequence (hasWork). A head
// that moved by anchor rows alone is still named when the row is written for
// another chain, but never causes a row by itself. A head lower than one
// already anchored, or a different hash at the same height, is never signed:
// the verifier already refuses that chain from the earlier anchor.
function planAnchors(heads, lastAnchored, hasWork = peerHasWorkAfter) {
  const anchors = [];
  let changed = false;
  for (const head of [...heads.values()].sort((a, b) => a.signerFingerprint < b.signerFingerprint ? -1 : 1)) {
    const last = lastAnchored.get(head.signerFingerprint);
    if (last && (head.sequence < last.sequence || (head.sequence === last.sequence && head.entryHash !== last.entryHash))) continue;
    if (!changed && (!last || (head.sequence > last.sequence && hasWork(head, last.sequence)))) changed = true;
    anchors.push({signerFingerprint: head.signerFingerprint, publicKeyHex: head.publicKeyHex, sequence: head.sequence, entryHash: head.entryHash, durableCheckpoint: true});
    if (anchors.length === MAX_ANCHORS) break;
  }
  return changed && anchors.length ? anchors : null;
}

// The control row the worker signs. The envelope and outer fields are the
// ones every row has, so every existing reader and verifier takes it.
function anchorRow(engine, trigger, anchors) {
  if (!TRIGGERS.includes(trigger)) throw new Error('cross_anchor_trigger_invalid');
  const row = engine.basic({toolName: EVENT, sessionId: ACTOR.sessionId, toolUseId: crypto.randomUUID(), gate: 'control', agentId: ACTOR.agentId, host: engine.host},
    'allow', EVENT, {...ACTOR});
  row.plugin = {...row.plugin, event: EVENT, anchorVersion: ANCHOR_VERSION, trigger, anchors: anchors.map(anchor => ({...anchor}))};
  return row;
}

// One anchor as the reader and the verifier accept it.
function validAnchor(anchor) {
  return anchor !== null && typeof anchor === 'object' && !Array.isArray(anchor)
    && Object.keys(anchor).length === ANCHOR_KEYS.length && ANCHOR_KEYS.every(key => Object.hasOwn(anchor, key))
    && typeof anchor.signerFingerprint === 'string' && HEX16.test(anchor.signerFingerprint)
    && typeof anchor.publicKeyHex === 'string' && HEX64.test(anchor.publicKeyHex)
    && Number.isSafeInteger(anchor.sequence) && anchor.sequence >= 0
    && typeof anchor.entryHash === 'string' && HEX64.test(anchor.entryHash)
    && anchor.durableCheckpoint === true
    && fingerprintOf(anchor.publicKeyHex) === anchor.signerFingerprint;
}
function validAnchors(value) {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_ANCHORS && value.every(validAnchor)
    && value.every((anchor, index) => index === 0 || value[index - 1].signerFingerprint < anchor.signerFingerprint);
}

// What this chain has already signed about the others, kept as rows are read
// at start and as anchors are written.
function remember(lastAnchored, decision) {
  const meta = decision?.plugin;
  if (meta?.event !== EVENT || !Array.isArray(meta.anchors)) return;
  for (const anchor of meta.anchors) {
    if (!validAnchor(anchor)) continue;
    const last = lastAnchored.get(anchor.signerFingerprint);
    if (!last || anchor.sequence >= last.sequence) lastAnchored.set(anchor.signerFingerprint, {sequence: anchor.sequence, entryHash: anchor.entryHash});
  }
}

module.exports = {EVENT, ANCHOR_VERSION, TRIGGERS, PERIOD_MS, QUIET_WAIT_MS, MAX_ANCHORS, MAX_REGISTRATIONS, MAX_WALK_ROWS, MAX_WALK_BYTES, ACTOR, enabled, fingerprintOf,
  readSmall, readPublicKey, registeredFolders, realOrResolved, readPeerHead, peerHasWorkAfter, discoverPeerHeads, planAnchors, anchorRow, validAnchor, validAnchors, remember};
