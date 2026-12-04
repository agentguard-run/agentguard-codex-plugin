#!/usr/bin/env node
'use strict';
// The person's "Stop it" for one process on the memory list: node runtime/growth-stop.cjs <pid> <name as listed>.
// It asks the worker, which re-checks that the process is still the one listed and sends one
// ordinary stop request (SIGTERM). Nothing stronger is ever sent, and nothing off the list can be named.
const { request } = require('./client.cjs');
async function main(argv = process.argv.slice(2)) {
  const pid = /^[1-9]\d{0,9}$/.test(argv[0] ?? '') ? Number(argv[0]) : null;
  const name = argv.slice(1).join(' ');
  if (pid === null || !/^[A-Za-z0-9._@+ -]{1,90}$/.test(name)) return {ok: false, outcome: 'refused', reason: 'Usage: node runtime/growth-stop.cjs <process number> <name>, both as shown in the AgentGuard memory list'};
  try {
    const answer = await request({ control: 'growth-stop', pid, name }, { startWorker: false, timeoutMs: 6000 });
    return answer && typeof answer === 'object' && typeof answer.outcome === 'string' ? answer : {ok: false, outcome: 'refused', reason: 'The worker did not answer. Nothing was sent.'};
  } catch { return {ok: false, outcome: 'refused', reason: 'The worker is not running. Nothing was sent.'}; }
}
if (require.main === module) main().then(answer => { process.stdout.write(JSON.stringify(answer) + '\n'); process.exitCode = answer.ok ? 0 : 1; });
module.exports = {main};
