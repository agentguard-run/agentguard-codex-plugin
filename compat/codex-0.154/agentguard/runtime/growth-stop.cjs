#!/usr/bin/env node
'use strict';
// The person's "Stop it" for one process on the memory list: node runtime/growth-stop.cjs <id> <name as listed>.
// The id names one process, not a process number: a number can pass to another program, an id cannot.
// It asks the worker, which re-checks that the process is still the one listed and sends one
// ordinary stop request (SIGTERM). Nothing stronger is ever sent, and nothing off the list can be named.
const { request, workerReady } = require('./client.cjs');
const { locations } = require('./common.cjs');
async function main(argv = process.argv.slice(2), send = request) {
  const id = /^[a-f0-9]{12}$/.test(argv[0] ?? '') ? argv[0] : null;
  const name = argv.slice(1).join(' ');
  if (id === null || !/^[A-Za-z0-9._@+ -]{1,90}$/.test(name)) return {ok: false, outcome: 'refused', reason: 'Usage: node runtime/growth-stop.cjs <id> <name>, both as the AgentGuard memory list gives them'};
  let warm = false;
  try { warm = workerReady(locations()); } catch { warm = false; }
  if (!warm) return {ok: false, outcome: 'refused', reason: 'The worker is not running. Nothing was sent.'};
  // From here the request may reach the worker. If no answer comes back, what happened is not known, and saying
  // "nothing was sent" would be a guess.
  const unknown = {ok: false, outcome: 'unknown', reason: 'The worker did not confirm. The process may or may not have been asked to stop: look at the list again.'};
  try {
    const answer = await send({ control: 'growth-stop', id, name }, { startWorker: false, timeoutMs: 6000 });
    return answer && typeof answer === 'object' && typeof answer.outcome === 'string' ? answer : unknown;
  } catch { return unknown; }
}
if (require.main === module) main().then(answer => { process.stdout.write(JSON.stringify(answer) + '\n'); process.exitCode = answer.ok ? 0 : 1; });
module.exports = {main};
