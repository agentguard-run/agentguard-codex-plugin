'use strict';
// Run on 0.7.17 only. Replays import the runner, never the captured answers.
require('../helper-test-env.cjs');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {Engine} = require('../../runtime/engine.cjs');
const {shellQuote} = require('../../runtime/common.cjs');
const {commandHash} = require('../../runtime/command-policy.cjs');
const approval = require('../../runtime/policy-approval.cjs');
const burn = require('@agentguard-run/burn');

function inputs() {
  let seed = 0x07170003;
  const next = n => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const pick = values => values[next(values.length)];
  const cases = [];
  for (let i = 0; i < 1200; i++) {
    const sessionId = 'session' + i, kind = i % 24;
    const meta = {gate: 'spend', host: pick(['codex', 'claude-code']), toolName: 'Bash',
      sessionId, toolUseId: 'call' + next(100000), inputDigest: createHash('sha256').update(sessionId).digest('hex')};
    const policy = {version: 1, mode: next(3) ? 'enforce' : 'shadow'};
    const license = {paid: true, tier: 'team', mode: next(9) ? 'enforce' : 'shadow', reason: null};
    const input = {meta, policy, license};
    const session = {};
    const scope = next(2) ? session : policy;
    if (kind < 5 || kind === 23) {
      meta.guardRuleIds = [pick(['GP001', 'GP002', 'GP009'])];
      const action = [null, 'off', 'warn', 'stop', 'off'][kind];
      if (action) {
        policy.teamPolicyFile = 'team.json';
        input.team = {version: 1, guardPack: {rules: {[meta.guardRuleIds[0]]: action}}};
        if (kind === 4) policy.guardPack = {rules: {[meta.guardRuleIds[0]]: 'stop'}};
      }
    }
    if (kind === 5 || kind === 6) {
      meta.guardRuleIds = [pick(['GP003', 'GP004'])];
      if (kind === 6) meta.guardRuleIds.push('GP001');
      meta.guardScanReason = 'guard_branch_unknown';
    }
    if (kind === 7 || kind === 23) meta.builtInStop = pick(['plugin_state', 'policy_cli']);
    if (kind === 8 || kind === 9) {
      meta.burnOverride = pick(['command', 'file']);
      input.burnMode = kind === 8 ? 'enforce' : 'shadow';
    }
    if ((kind >= 10 && kind <= 15) || kind === 23) {
      const id = 'rule' + next(250);
      const rule = {id, match: 'network', action: kind === 14 || kind === 15 ? 'ask' : 'block'};
      if ([12, 13, 23].includes(kind)) rule.allowOnce = true;
      policy.commandRules = [rule];
      meta.commandRuleIds = [id];
      meta.commandPolicyHash = commandHash(policy);
      input.approved = kind % 2 === 1;
    }
    if (kind === 16) scope.allowedTools = ['^Read$'];
    if (kind === 17 || kind === 23) scope.deniedTools = ['^bash$'];
    if (kind === 18 || (kind === 23 && next(2))) scope.ethicalWall = ['Bash'];
    if (kind === 19 || (kind === 23 && next(2))) scope.maxCapability = 'read_only';
    if (kind === 20) {
      meta.toolName = 'mcp__orders__checkout';
      policy.toolRules = [{pattern: 'checkout', capability: 'read_only'}];
      scope.maxCapability = 'data_write';
    }
    if (kind === 21) {
      meta.guardRuleIds = ['GP020'];
      policy.guardPack = {rules: {GP020: 'ask'}};
    }
    if (kind === 22) {
      meta.toolName = pick(['Read', 'Write', 'mcp__docs__list']);
      scope.allowedTools = ['^' + meta.toolName + '$'];
      policy.toolRules = [{pattern: '.*', unitCostCents: next(20)}];
    }
    if (Object.keys(session).length) policy.sessions = {[sessionId]: session};
    if (!next(10)) meta.commandScanIncomplete = true;
    cases.push(input);
  }
  return cases;
}

async function run(cases, check) {
  const data = process.env.PLUGIN_DATA, home = process.env.AGENTGUARD_HOME;
  delete process.env.AGENTGUARD_PLUGIN_POLICY;
  let license;
  const engine = new Engine({licenseReader: () => license, stopNotifier: () => {}});
  await engine.init();
  const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value), {mode: 0o600});
  const cli = path.resolve(__dirname, '../../runtime/policy-cli.cjs');
  try {
    for (const [index, input] of cases.entries()) {
      const {meta, policy, team, burnMode, approved} = input;
      license = input.license;
      write(path.join(data, 'policy.json'), policy);
      if (team) write(path.join(data, 'team.json'), team);
      if (burnMode) write(path.join(home, 'burn-policy.json'), {...burn.DEFAULT_POLICY, mode: burnMode});
      if (approved) {
        const token = approval.requestApproval(data, meta, engine.context(meta).config, Date.now(), meta.commandRuleIds[0]);
        approval.approve(data, token);
      }
      const {output} = await engine.spend(meta);
      const {action, reasons} = engine.completed.get('spend:' + JSON.stringify([meta.sessionId, meta.toolUseId]));
      const hook = output.hookSpecificOutput;
      if (hook.permissionDecisionReason) hook.permissionDecisionReason = hook.permissionDecisionReason
        .replaceAll(shellQuote(data), "'<data>'").replaceAll(shellQuote(cli), "'<cli>'");
      check({output, action, reasons}, index);
      if (meta.commandRuleIds || meta.guardRuleIds?.includes('GP020')) {
        fs.rmSync(path.join(data, 'policy-approvals'), {recursive: true, force: true});
      }
    }
  } finally { await engine.close(); }
}

async function generate() {
  const cases = inputs();
  await run(cases, (expected, i) => { cases[i].expected = expected; });
  const text = '[\n' + cases.map(item => JSON.stringify(item)).join(',\n') + '\n]\n';
  fs.writeFileSync(path.join(__dirname, 'spend-golden.json'), text);
  console.log(cases.length, createHash('sha256').update(text).digest('hex'));
}
module.exports = {inputs, run};
if (require.main === module) generate().catch(error => { console.error(error); process.exitCode = 1; });
