#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const {createReader} = require('./mcp.cjs');
// The machine record as one file, and the offline check of such a file
// (runtime/machine-export.cjs). Free on every plan; the file is never replaced.
async function machine(args, options) {
  if (args.length !== 2) throw new Error('Use verify.cjs machine-export FILE or verify.cjs machine-verify FILE.');
  const machineExport = require('./machine-export.cjs');
  const sdk = require('./dependencies.cjs').loadDependency('@agentguard-run/spend');
  if (args[0] === 'machine-verify') return machineExport.verifyFile(args[1], {sdk});
  const {locations} = require('./common.cjs');
  const home = options.agentguardHome || require('./upgrade-moments.cjs').homeDirectory();
  return machineExport.exportToFile({home, ownData: options.dataDir || locations().data, sdk, file: args[1], validateRow: require('./mcp.cjs').validateEntry});
}
async function run(args, options = {}) {
  if (['machine-export', 'machine-verify'].includes(args[0])) return machine(args, options);
  const reader = options.reader || createReader(options);
  const exporting = ['export', '--export'].includes(args[0]);
  if (args.length && (!exporting || args.length !== 2)) throw new Error('Use verify.cjs or verify.cjs export FILE.');
  const verification = await reader.call('verify_chain');
  if (!verification.ok) throw new Error('Chain verification failed.');
  if (!exporting) return verification;
  let fromSequence = 0, bundle, entries = [], pages = 0;
  do {
    bundle = await reader.call('export_receipts', {fromSequence, limit: 200});
    entries.push(...bundle.entries);
    // A hard bound: each page must move forward, and no ledger needs more pages than its rows allow.
    pages++;
    const next = bundle.nextSequence;
    if (next !== null && (!Number.isSafeInteger(next) || next <= fromSequence || pages > Math.ceil((bundle.totalEntries || 0) / 200) + 2)) throw new Error('Export paging did not advance.');
    fromSequence = next;
  } while (fromSequence !== null);
  const sdk = require('./dependencies.cjs').loadDependency('@agentguard-run/spend');
  if (entries.length && !(await sdk.verifyChain(entries, Buffer.from(bundle.publicKeyHex, 'hex'))).ok) throw new Error('Chain changed during export.');
  const result = {...bundle, entries, complete: true, nextSequence: null, totalEntries: entries.length};
  fs.writeFileSync(args[1], JSON.stringify(result, null, 2) + '\n', {flag: 'wx', mode: 0o600});
  return {ok: true, entries: entries.length, exported: args[1]};
}
module.exports = {run};
if (require.main === module) run(process.argv.slice(2)).then(value => { process.stdout.write(JSON.stringify(value) + '\n'); if (value?.ok === false) process.exitCode = 1; })
  .catch(() => {process.stderr.write('agentguard: verification or export failed; check the ledger and destination.\n');process.exitCode = 1;});
