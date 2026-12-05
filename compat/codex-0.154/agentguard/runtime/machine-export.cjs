'use strict';
// The machine record export: the bundle verify_machine_record checks, handed
// out in pages over MCP or written whole to a file one row at a time, and the
// offline check of such a file, which runs the same verifier
// (machine-verify.cjs verifyMachineRecord) with a scan over the file.
//
// A record is exported only when it verifies and is complete; otherwise the
// answer is a refusal with the verifier's answer attached. Nothing here holds
// a folder, user name or machine path: chains are named by key fingerprint.
//
// The file is one JSON document laid out one row per line, so it is read and
// written a row at a time and never held whole:
//   {"format":...,"summary":{...},"chains":[
//   {"signerFingerprint":...,"lastEntryHash":...,"entries":[
//   <signed row>,
//   <signed row>
//   ]},
//   {...second chain...,"entries":[
//   ...
//   ]}
//   ]}
// A file in any other layout is refused (invalid_bundle_file), even if it is
// valid JSON.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const machineVerify = require('./machine-verify.cjs');
const {scanLedger} = require('./ledger-scan.cjs');

const PAGE_FORMAT = 'agentguard-machine-record-page-v1';
const PAGE_LIMIT = 200;
const WRITE_BUFFER_BYTES = 1024 * 1024;
const HEX16 = /^[a-f0-9]{16}$/, HEX64 = /^[a-f0-9]{64}$/;
const byFingerprint = (a, b) => (a.signerFingerprint < b.signerFingerprint ? -1 : 1);
const refusal = (reason, extra = {}) => ({ok: false, reason, ...extra});

// The verified, complete local record and what the export says about it.
async function manifest({home, ownData = null, sdk, now = () => new Date()}) {
  const bundle = machineVerify.loadLocalMachineRecord({home, ownData});
  const verification = await machineVerify.verifyMachineRecord(bundle, {sdk});
  if (verification.ok !== true || verification.complete !== true) return {refused: refusal('machine_record_not_verified', {verification})};
  const reports = new Map(verification.chains.map(chain => [chain.signerFingerprint, chain]));
  const sources = [...bundle.chains].sort(byFingerprint);
  const chains = sources.map(source => {
    const report = reports.get(source.signerFingerprint);
    return {signerFingerprint: source.signerFingerprint, publicKeyHex: source.publicKeyHex, hosts: report.hosts, entryCount: report.entries,
      firstTimestamp: report.firstTimestamp, lastTimestamp: report.lastTimestamp, lastEntryHash: report.lastEntryHash};
  });
  const header = {format: machineVerify.FORMAT, schemaVersion: machineVerify.SCHEMA_VERSION, exportedAt: now().toISOString(),
    complete: true, omittedChains: [], missingRegistrations: verification.missingRegistrations,
    summary: {chains: chains.length, entries: chains.reduce((sum, chain) => sum + chain.entryCount, 0), decisions: verification.chains.reduce((sum, chain) => sum + chain.decisions, 0),
      hosts: verification.hosts, crossAnchorsVerified: verification.crossAnchorsVerified, unanchoredTailByChain: verification.unanchoredTailByChain,
      clockSkewWarnings: verification.clockSkewWarnings}};
  return {header, chains, sources};
}

// The MCP manifest call: everything but the rows.
async function exportManifest(options) {
  const result = await manifest(options);
  if (result.refused) return result.refused;
  return {ok: true, ...result.header, chains: result.chains,
    paging: {limit: PAGE_LIMIT, note: 'For each chain, call again with its signerFingerprint, entryCount and lastEntryHash from this manifest, fromSequence 0 and a limit up to 200; then call with fromSequence set to each nextSequence until nextSequence is null.'}};
}

// The manifest's head for a chain: its row count and the hash of its last row (null for no rows).
const validHead = (entryCount, lastEntryHash) => Number.isSafeInteger(entryCount) && entryCount >= 0
  && (entryCount === 0 ? lastEntryHash === null : typeof lastEntryHash === 'string' && HEX64.test(lastEntryHash));

// One page of one chain, for MCP, tied to the manifest by the chain's
// entryCount and lastEntryHash: rows at or past entryCount are never returned,
// and a chain whose row entryCount - 1 no longer has lastEntryHash (or that is
// shorter) is refused. The pass that reads the page checks this chain's row
// numbers and links from row 0, and the signature of every row it returns, so
// the pages of a chain together check each of its rows once. A page does not
// check the other chains or the anchors: the manifest call does that.
async function exportPage({home, ownData = null, sdk, signerFingerprint, entryCount, lastEntryHash, fromSequence = 0, limit = 100, validateRow = () => {}}) {
  if (typeof signerFingerprint !== 'string' || !HEX16.test(signerFingerprint)) return refusal('invalid_chain_key');
  if (entryCount === undefined || lastEntryHash === undefined) return refusal('manifest_required');
  const bundle = machineVerify.loadLocalMachineRecord({home, ownData});
  if (!bundle.complete) return refusal('incomplete_machine_record', {omittedChains: bundle.omittedChains});
  const chain = bundle.chains.find(item => item.signerFingerprint === signerFingerprint);
  if (!chain) return refusal('chain_not_found');
  if (!validHead(entryCount, lastEntryHash)) return refusal('chain_changed_since_manifest', {signerFingerprint});
  const key = Buffer.from(chain.publicKeyHex, 'hex'), entries = [];
  let at = 0, previous = sdk.GENESIS_PREVIOUS_HASH, failedAtSequence = null;
  try {
    await chain.scan(async entry => {
      if (failedAtSequence !== null || at >= entryCount) return;
      const linked = entry !== null && typeof entry === 'object' && entry.sequence === at && entry.previousHash === previous && entry.signerFingerprint === signerFingerprint;
      if (!linked) { failedAtSequence = at; return; }
      if (at >= fromSequence && entries.length < limit) {
        try { validateRow(entry); } catch { failedAtSequence = at; return; }
        if (!(await sdk.verifyEntry(entry, key))) { failedAtSequence = at; return; }
        entries.push(entry);
      }
      previous = entry.entryHash; at++;
    });
  } catch { return refusal('chain_unreadable', {signerFingerprint}); }
  if (failedAtSequence !== null) return refusal('chain_invalid', {signerFingerprint, failedAtSequence});
  if (at < entryCount || (entryCount > 0 && previous !== lastEntryHash)) return refusal('chain_changed_since_manifest', {signerFingerprint});
  const next = fromSequence + entries.length;
  return {ok: true, format: PAGE_FORMAT, signerFingerprint, publicKeyHex: chain.publicKeyHex, fromSequence, entries,
    nextSequence: next < entryCount ? next : null, totalEntries: entryCount};
}

// The layout's fixed lines.
const headerLine = header => { const text = JSON.stringify({...header, chains: []}); return text.slice(0, -2); };
const chainLine = meta => { const text = JSON.stringify({...meta, entries: []}); return text.slice(0, -2); };

// A whole bundle held in memory, in the file layout. For tests and small records.
function serializeBundle(bundle) {
  const {chains, ...header} = bundle;
  const out = [headerLine(header)];
  chains.forEach((chain, index) => {
    const {entries, ...meta} = chain;
    out.push(chainLine(meta));
    entries.forEach((entry, row) => out.push(JSON.stringify(entry) + (row < entries.length - 1 ? ',' : '')));
    out.push(index < chains.length - 1 ? ']},' : ']}');
  });
  out.push(']}');
  return out.join('\n') + '\n';
}

// Writes the verified record to `file`, which must not exist. Rows go out as
// they are read, through a buffer, into a private temporary file next to the
// destination; it is linked into place only when every row is written, so a
// failed export leaves nothing. Only the rows the verification covered are
// written: rows a worker appends meanwhile wait for the next export, and a
// chain that no longer matches what was verified is refused.
async function exportToFile({home, ownData = null, sdk, file, validateRow = () => {}, now}) {
  const result = await manifest({home, ownData, sdk, now});
  if (result.refused) return result.refused;
  const destination = path.resolve(file);
  if (fs.existsSync(destination)) throw Object.assign(new Error('Destination exists.'), {code: 'EEXIST'});
  const temporary = path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.${crypto.randomUUID()}.partial`);
  const fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  let pending = '', closed = false;
  const write = text => { pending += text; if (pending.length >= WRITE_BUFFER_BYTES) { fs.writeSync(fd, pending); pending = ''; } };
  try {
    write(headerLine(result.header) + '\n');
    for (const [index, chain] of result.chains.entries()) {
      write(chainLine(chain) + '\n');
      const count = chain.entryCount;
      let at = 0, previous = sdk.GENESIS_PREVIOUS_HASH;
      await result.sources[index].scan(async entry => {
        if (at >= count) return;
        if (entry?.sequence !== at || entry.previousHash !== previous || (at === count - 1 && entry.entryHash !== chain.lastEntryHash)) throw new Error('chain_changed');
        validateRow(entry);
        write(JSON.stringify(entry) + (at < count - 1 ? ',' : '') + '\n');
        previous = entry.entryHash; at++;
      });
      if (at !== count) throw new Error('chain_changed');
      write((index < result.chains.length - 1 ? ']},' : ']}') + '\n');
    }
    write(']}\n');
    fs.writeSync(fd, pending); pending = '';
    fs.fsyncSync(fd); fs.closeSync(fd); closed = true;
    // link refuses an existing destination, so a file that appeared meanwhile is never replaced.
    fs.linkSync(temporary, destination);
  } catch (error) {
    if (error.code === 'EEXIST') throw error;
    if (error.message === 'chain_changed') return refusal('chain_changed_during_export');
    throw error;
  } finally {
    if (!closed) { try { fs.closeSync(fd); } catch { /* Already closed. */ } }
    try { fs.unlinkSync(temporary); } catch { /* Already gone. */ }
  }
  // The destination as the caller gave it: a resolved path would carry the folder and user name into the answer.
  return {ok: true, exported: file, chains: result.chains.length, entries: result.header.summary.entries};
}

// Key order does not matter when a summary is compared with what the rows show.
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const SUMMARY_FIELDS = ['entryCount', 'lastEntryHash', 'hosts', 'firstTimestamp', 'lastTimestamp'];

// The offline check of an exported file: the same verifier as
// verify_machine_record, fed by a scan over the file. Two reads: one to check
// the layout and find each chain's lines, then one per chain for its rows.
// The file must also agree with itself: every chain header carries its row
// count, last hash, hosts and first and last time, the header's summary is
// what the verifier computes from the rows, and the record says it is
// complete. The header is not signed: this catches a header that disagrees
// with the rows, not one edited to match after a chain no other chain
// anchored was removed.
async function verifyFile(file, {sdk, timeline = false} = {}) {
  const layout = {header: null, chains: [], done: false, error: null};
  let lineNumber = 0, current = null, lastRowHadComma = false, expectChain = true;
  const fail = () => { if (!layout.error) layout.error = lineNumber; };
  try {
    await scanLedger(file, async line => {
      lineNumber++;
      if (layout.error) return;
      if (layout.done) return fail();
      if (!layout.header) {
        if (!line.endsWith('"chains":[')) return fail();
        try { layout.header = JSON.parse(line + ']}'); } catch { return fail(); }
        if (!layout.header || typeof layout.header !== 'object' || Array.isArray(layout.header)) return fail();
        return;
      }
      if (!current) {
        if (line === ']}' && (layout.chains.length === 0 || !expectChain)) { layout.done = true; return; }
        if (!expectChain || !line.endsWith('"entries":[')) return fail();
        let meta;
        try { meta = JSON.parse(line + ']}'); } catch { return fail(); }
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return fail();
        current = {meta, firstLine: lineNumber + 1, rows: 0};
        lastRowHadComma = false;
        return;
      }
      if (line === ']}' || line === ']},') {
        if (current.rows > 0 && lastRowHadComma) return fail();
        layout.chains.push(current); current = null; expectChain = line === ']},';
        return;
      }
      if (current.rows > 0 && !lastRowHadComma) return fail();
      lastRowHadComma = line.endsWith(',');
      current.rows++;
    });
  } catch { return refusal('bundle_file_unreadable'); }
  if (layout.error || !layout.done) return refusal('invalid_bundle_file', {line: layout.error ?? lineNumber});
  const {chains: _ignored, ...header} = layout.header;
  const chains = layout.chains.map(({meta, firstLine, rows}) => {
    const {entries: _none, ...fields} = meta;
    return {...fields, scan: async visit => {
      let at = 0;
      await scanLedger(file, async line => {
        at++;
        if (at < firstLine || at >= firstLine + rows) return;
        await visit(JSON.parse(line.endsWith(',') ? line.slice(0, -1) : line));
      });
    }};
  });
  // Every chain header states its head; a missing field is a refusal, never a skipped check.
  for (const chain of chains) {
    const missing = SUMMARY_FIELDS.find(field => chain[field] === undefined);
    const shaped = !missing && validHead(chain.entryCount, chain.lastEntryHash) && Array.isArray(chain.hosts);
    if (!shaped) return refusal('chain_summary_mismatch', {signerFingerprint: typeof chain.signerFingerprint === 'string' && HEX16.test(chain.signerFingerprint) ? chain.signerFingerprint : null});
  }
  const verification = await machineVerify.verifyMachineRecord({...header, chains}, {sdk, timeline});
  if (verification.ok !== true) return verification;
  if (verification.complete !== true) return refusal('incomplete_machine_record');
  // What the file says about each chain must be what its rows show.
  const reports = new Map(verification.chains.map(chain => [chain.signerFingerprint, chain]));
  for (const chain of chains) {
    const report = reports.get(chain.signerFingerprint);
    if (JSON.stringify(chain.hosts) !== JSON.stringify(report.hosts) || chain.firstTimestamp !== report.firstTimestamp || chain.lastTimestamp !== report.lastTimestamp) {
      return refusal('chain_summary_mismatch', {signerFingerprint: chain.signerFingerprint});
    }
  }
  // The header's summary must be exactly what the rows show.
  const computed = {chains: verification.chains.length, entries: verification.chains.reduce((sum, chain) => sum + chain.entries, 0),
    decisions: verification.chains.reduce((sum, chain) => sum + chain.decisions, 0), hosts: verification.hosts, crossAnchorsVerified: verification.crossAnchorsVerified,
    unanchoredTailByChain: verification.unanchoredTailByChain, clockSkewWarnings: verification.clockSkewWarnings};
  if (!same(header.summary, computed)) return refusal('bundle_summary_mismatch');
  return {...verification, exportedAt: typeof header.exportedAt === 'string' ? header.exportedAt : null};
}

module.exports = {PAGE_FORMAT, PAGE_LIMIT, exportManifest, exportPage, exportToFile, serializeBundle, verifyFile};
