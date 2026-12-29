# AgentGuard for Claude Code, Codex and the ChatGPT desktop app

![AgentGuard: your agents, stopped at the limit. A local plugin that checks every agent action against your policy, asks before runaway sub-agents start, and keeps a signed, content-free record on your machine. Free, with no account, on each computer.](assets/social-card.png)

When a Claude Code session passes 15 sub-agents in 15 active minutes, 40 in 120 active minutes, or 5 billion tokens, AgentGuard makes the next launch wait for your yes (in Codex, it is refused until you allow it). To see where a session's tokens went, run `npx agentguard-burn why`. AgentGuard runs on your machine and is free, with no account, on each computer by itself.

[Watch the AgentGuard Burn clip](https://agentguard.run/burn).

You can also limit how deep copies may launch, separately from their total
count. The preset **Copies ask before launching copies** sets `max_depth` to
1. Opt-in helper model routing switches listed helper types to your chosen
model after your session token budget. Kept types and the main session retain
their models. Both additions default off. See [launch policies](docs/LAUNCH_POLICY.md)
for configuration, host limits and the [recorded canaries](docs/LAUNCH_POLICY_CANARY.md).

## Install in Claude Code

```sh
claude plugin marketplace add agentguard-run/agentguard-codex-plugin
claude plugin install agentguard@agentguard
```

Claude Code installs the plugin's dependencies by itself. If AgentGuard says its dependencies are missing, run `npm ci` in the plugin folder it names, then start a new session.

## Install in Codex and the ChatGPT desktop app (local tasks)

```sh
codex plugin marketplace add agentguard-run/agentguard-codex-plugin
codex plugin add agentguard@agentguard
cd ~/.codex/plugins/cache/agentguard/agentguard/*/ && node scripts/setup.cjs
```

Run the third line in your own terminal; if `CODEX_HOME` is set, use it in place of `~/.codex`, and if more than one version folder is listed there, use the newest.

`scripts/setup.cjs` saves the plugin's dependencies in the Codex plugin data folder and leaves the installed plugin folder untouched, because Codex checks the installed folder's contents each time a hook runs. Then start a new Codex session, open `/hooks` and trust the AgentGuard hooks. To update, run `codex plugin marketplace upgrade` (Codex replaces the installed version folder), run the setup command again, start a new session and review `/hooks`.

## FAQ

- **I use plugins in the Claude desktop app. Do I need to do anything?** Anthropic is moving plugins, skills and connectors to one Plugins page. If your Team or Enterprise organization has Skills turned off, ask an owner to turn Skills on before November 30, 2026, so plugins keep working in the desktop app ([Claude Help Center](https://support.claude.com/en/articles/17740565-manage-plugins-skills-and-connectors-from-one-plugins-page)).

## What this plugin runs, sends and decides

Docs and pricing: [agentguard.run](https://agentguard.run) ([docs](https://agentguard.run/docs), [pricing](https://agentguard.run/pricing)).

### What it sends, and where

This table is every network destination in the plugin's code. Nothing else opens a connection: not the hooks, not the mod (AgentGuard Live), and not the MCP server's six local tools. The background worker makes the license, seat, shared policy and Team caps requests, never while a hook waits. The MCP server makes the AgentGuard Score request, only when you ask.

<table>
<thead><tr><th>Destination</th><th>When</th><th>What is sent</th></tr></thead>
<tbody>
<tr><td><code>POST https://agentguard.run/api/license/validate</code> (or the host in <code>AGENTGUARD_LICENSE_ENDPOINT</code>, if you set it)</td><td>A license key is set: when a session starts, and when you save a key (<code>activate license</code>) or a member ID (<code>set member</code>)</td><td>The license key</td></tr>
<tr><td><code>POST https://agentguard.run/api/license/seats</code></td><td>The key is a valid paid license: when a session starts, then every five minutes while the session is open</td><td>The license key, a machine fingerprint, an identifier derived from the session and a fingerprint of the shared policy in use, if any. With a Team key, also the member ID you entered</td></tr>
<tr><td><code>GET https://agentguard.run/api/org/policy</code></td><td>A license key is set: when a session starts, when you save a key or member ID, then every 25 minutes while the session is open</td><td>The license key, as a bearer token</td></tr>
<tr><td><code>PUT https://agentguard.run/api/org/policy</code></td><td>Only when you run <code>push</code>, with a Solo key</td><td>Your policy settings, with the license key as a bearer token</td></tr>
<tr><td><code>POST https://agentguard.run/api/team/reserve</code></td><td>A Team key whose owner published shared caps: when the cached allowance runs low</td><td>The license key, your member ID (or, without one, a hash of the license key and the machine fingerprint), the kind (<code>tokens</code> or <code>usd_cents</code>), the amount to reserve and the current UTC day and month</td></tr>
<tr><td><code>POST https://agentguard.run/api/team/release</code></td><td>The same Team caps: at session end, at the UTC day change, when the owner changes the caps and when the worker stops</td><td>The license key, the same member ID or hash, the grant it returns and the amount unused</td></tr>
<tr><td><code>POST https://agentguard.run/api/score</code> (or the https origin in <code>AGENTGUARD_SCORE_URL</code>, if you set one)</td><td>Only when you ask for an AgentGuard Score and agree to send it</td><td>Your five questionnaire answers, the questionnaire tier and whether you asked for a report link</td></tr>
</tbody>
</table>

Every request refuses redirects and has a deadline. Details:

- **Free use sends nothing.** With no license key, the hooks, the mod (AgentGuard Live) and the MCP server's local tools open no network connection. There is no telemetry: the Spend library's optional usage beacon is switched off in the only process that could send it, and Burn's optional anonymous install count (`agentguard-burn telemetry on`, off by default, asked once in an interactive `why` report) is never asked for or sent when Burn runs through the plugin.
- **AgentGuard Score, only when you ask and agree.** The `agent_score` MCP tool sends your five questionnaire answers to `https://agentguard.run` (or to the https origin in `AGENTGUARD_SCORE_URL`, if you set one). If you also ask for a report link, the service keeps your answers and score, and anyone with the link can see them.
- **With a license key (Solo or Team).** The plugin's background worker, at session start and while a session is open, sends two requests to agentguard.run: `POST /api/license/validate` with the license key, and `POST /api/license/seats` with the license key, a machine fingerprint, an identifier derived from the session and a fingerprint of the shared policy in use, if any. With a Team key and a member ID you entered, the seat request also carries that member ID, so all of your machines and sessions count as one seat; Solo and Free never send it. `AGENTGUARD_LICENSE_ENDPOINT`, if you set it, sends the license check to that host instead.
- **Shared policy.** With a license key, the worker asks for your shared policy with `GET https://agentguard.run/api/org/policy`, sending the license key as a bearer token; when there is none, nothing is downloaded. `push`, only when you run it with a Solo key, uploads your policy settings with `PUT` to the same address.
- **Team shared caps, only when the owner publishes them.** With a Team key, the worker reserves an allowance block from the team's shared budget with `POST https://agentguard.run/api/team/reserve` and returns what it did not use with `POST https://agentguard.run/api/team/release`. A reserve carries the license key, your member ID (or, without one, a hash of the license key and the machine fingerprint), the kind (`tokens` or `usd_cents`), a whole number to reserve and the current UTC day and month; a release carries the license key, the same member ID or hash, the grant it returns and the whole number unused. Requests run in the background with a two second deadline, never while a hook waits; a reserve goes out when the cached allowance runs low and a release at session end, at the UTC day change, when the owner changes the caps and when the worker stops. If agentguard.run cannot be reached, the plugin keeps working on what it has cached, then stops gating on the team cap and records that as a signed `team_caps_unavailable` row; your local caps still apply. See [Team caps](docs/TEAM_CAPS_CONTRACT.md).
- **Never sent:** prompts, file names or paths, commands, tool input or output, transcripts, session ids and the work receipts themselves. Every signed ledger row, receipts included, stays in the plugin's data folder on your machine.

The license key: in Claude Code, open `/plugin manage`, choose AgentGuard and set its `license_key` option. Claude Code keeps it in your system's credential store and hands it to the plugin's hooks and MCP server. Free needs no key. Codex, and installs that already set a key, keep using `AGENTGUARD_LICENSE_KEY` or the key saved by `activate license` (see "Free and paid features"). Team members can add their member ID the same way: the `member_id` plugin option in Claude Code, `AGENTGUARD_MEMBER_ID`, or `set member` through the policy skill, which saves it beside the key. It is kept out of receipts, the ledger and logs like the key.

### What it runs

Every program starts from a file inside the plugin, with plain arguments:

- `node` runs the hook scripts in `hooks/` (named in `hooks/hooks.json`), the MCP server `runtime/mcp.cjs` (named in `.mcp.json`) and three background helpers the hooks start: `runtime/daemon.cjs`, the worker that checks each call against your policy and signs the ledger; `runtime/session-start.cjs`, which tells the worker that a session started; and `runtime/session-tip.cjs`, which reads the session that just ended with Burn, and that session's signed receipts in the local ledger, to keep one tip and tally line for your next session.
- One worker serves the whole machine, and it outlives an update: it keeps running for as long as any session that uses it stays open. After you update the plugin, an older worker can therefore still be the one deciding, for new sessions too, and the checks added since its version are not running. The `/agentguard` pane says so in a yellow `Worker:` line, and the new version takes over once the sessions that started the old worker are closed, or sooner if you say so: choose Switch in the pane (press w). The old worker then finishes its writes and stops, and this version's worker takes over for every open session, at this session's next prompt or tool call. Nothing switches by itself: it takes that press, or the same request made from a shell with `node runtime/worker-switch.cjs request` in the plugin folder. Like `node runtime/control.cjs stop`, that program is not kept from an agent; what it can do is bounded instead: a worker of this version or a newer one is never stopped, so a request can only move a machine to a newer worker, and the old worker is only ever asked through its own mailbox, never signalled. A session that starts while an older worker is deciding is told so in one line. Whichever worker answers, a hook never hands it anything that must not be signed.
- Burn reads large sessions during quiet periods. A session that has become slow to read (a read over 40 ms, or transcripts over 8 MB the worker has not read yet) is read after an ordinary call is answered, no sooner after its last read than 25 times what that read took (at least one second, at most two minutes) and only in a quiet moment, two seconds with no call arriving, so the read does not sit on top of a call's other gate or its receipt. Its count on the band can be that far behind between launches. Before a sub-agent launch, Burn reads the latest counts and normally waits up to 1.5 seconds for the worker.
- When a worker starts, it works out every row's hash again from the row's content and follows every link to the row before, and checks the signatures of the newest 32 rows, before it answers a call. A row whose content was changed fails there, so a changed ledger still never gets a worker. Every other signature is checked straight after, in the background, with the signing library's own check; a bad one stops the worker, and every later start then runs the full check first and refuses that ledger until it is put right. The spend gate can apply local rules while those checks run.
- `node runtime/week.cjs [YYYY-MM-DD]`, only when you run it yourself, to show and save Burn's local week report (see "Your week, on this machine"). It sends nothing.
- `ps`, at session start, to find the Claude Code or Codex process the session belongs to, so the worker knows when it has ended.
- On macOS, for STOP notifications only: `osascript`, and a small notifier app built once from the bundled Swift source with `xcrun swiftc`, `sips`, `iconutil`, `codesign` and `lsregister`. See "Local STOP notifications".
- `open` on macOS, `xdg-open` on Linux or `cmd /c start` on Windows, only to open an AgentGuard Score report link you asked to open.
- Nothing else. The plugin never runs `npx`, `npm` or another package launcher. Claude Code installs the two locked dependencies, `@agentguard-run/burn` and `@agentguard-run/spend`, from `package-lock.json` when you install the plugin. A STOP tells you to type `! npx agentguard-burn resume` yourself: that is a command for you, and while Burn enforces, the plugin refuses it when the agent tries to run it.

### What the hooks decide, and when

The hooks in `hooks/hooks.json` run on every tool call, at session start and end, and, in Claude Code, when the session's model changes:

- **PreToolUse** (`burn-gate.cjs`, then `spend-gate.cjs`): the only hooks that decide on a tool call. They answer `ask` or `deny`: an ordinary call gets no answer from them, so Claude Code's own permission rules and prompts apply as usual. They never answer `allow` in Claude Code. The one `allow` is in Codex, for a launch that opt-in helper model routing changes (below), because Codex applies a changed launch only together with `allow`.
  - The burn gate looks at sub-agent launches (Task and Agent). Over a limit (15 in 15 active minutes, 40 in 120, 5B tokens in a session, or more than two levels deep), it answers `ask` in default, accept edits, auto and plan mode, so Claude Code shows you its own prompt and you decide. Only where no prompt can show (bypass permissions, don't ask and print mode) does it answer `deny` with the STOP box. `"stopStyle": "deny"` in `burn-policy.json` makes it deny everywhere. In Codex, which has no prompt, a launch over a limit is refused until you allow it.
  - Depth limit (opt-in, off by default). With `max_depth` set in your policy (the preset "Copies ask before launching copies" sets 1), a launch deeper than the limit is held the same way: `ask` in Claude Code's default, manual, accept edits, auto and plan modes, and elsewhere, and in Codex, `deny` until you approve that exact launch by running the pending command printed in the hold message in your own terminal. Where the host does not report a launch's depth, the gate adds a one-line notice and the count limits still apply.
  - Helper model routing (opt-in, off by default). With `helper_models` enabled, once the session's recorded tokens pass your `token_budget`, a new launch of a listed helper type, not a kept type, gets the model you chose: the gate returns the launch's own input with only its `model` field changed (`updatedInput`). In Claude Code the permission decision stays as it was, including an outstanding ask. In Codex the change comes with `allow`, and only for default, worker and explorer launches when no custom agent roles are defined in `~/.codex` or the project's `.codex` folders, which the gate reads to check. Where a launch cannot be changed (a Claude Code fork, or another Codex launch), it holds the launch the same way as the depth limit and names the model to choose. The main session, kept types and resumed launches keep their models, and in shadow mode it only records what it would have chosen.
  - The spend gate answers `deny` when your policy refuses a call (a tool outside your allowlist, a spend cap reached or a built-in guard pack rule), and `ask` where a policy rule says to ask you, including a sensitive call in a session another agent's message has entered. While Burn enforces, an agent's attempt to lift a STOP itself is denied.
  - What they change: nothing in the call, except the `model` field of a launch that helper model routing changes. They never change any other tool input, and never any output. They add one signed, content-free row to the ledger (for a launch, with its depth, agent type and the requested and chosen model names) and can show a one-line notice.
- **PostToolUse and PostToolUseFailure** (`receipt.cjs`): records whether the call succeeded, its output size and its duration, as a signed row. When another agent's message came back with the call (an agent inbox, a file another agent sent, or a marker in the result, tested in memory), it marks the session (see "Requests from other agents"). Decides and changes nothing.
- **UserPromptSubmit** (`prompt-submit.cjs`): a prompt that carries another agent's message marks the session; in Claude Code, a prompt the transcript records as yours clears the mark. It tests the prompt in memory, reads only the origin fields of the transcript, never stores either and prints nothing. Decides and changes nothing.
- **SessionStart** (`session-start.cjs`): shows AgentGuard's startup lines and starts the background helper. Decides nothing.
- **SessionEnd** (`session-end.cjs`): asks the worker for the session's work receipt, waits at most one second, and always lets the session end.
- **PreModelSwitch and PostModelSwitch** (`model-switch.cjs`, Claude Code 2.1.251 and later; Codex has no such events, so there the worker notices a changed model from the tool calls): before a switch, shows what re-sending the conversation to the new model costs and, only at or above a limit you set, answers `ask`. It never answers `allow` or `deny`. After a switch, it adds one line to a local file that the worker signs as a ledger row, and the first time this machine runs a model it shows one line. It reads only your local policy, never the conversation, and contacts nothing. See "Model switches" below.
- **Hook times.** Claude Code gives the spend gate and the usage gate fifteen seconds each and PreModelSwitch ten seconds. Each other hook has two seconds. An ordinary admission leaves Claude Code’s own permission checks in place.

### The mod: what it decides, changes, runs and sends

In Claude Code 2.1.287 and later the plugin also loads a mod, AgentGuard Live. `.claude-plugin/plugin.json` names its hooks file, `live/agentguard-live.json`, which names the module `live/agentguard-live.mjs`. Nothing else in the plugin points at the `live` folder.

- **What it decides: nothing.** Its one permission hook, `tool.check` on Task and Agent launches, runs after the PreToolUse gates and before Claude Code settles the permission. It refreshes the counts, then returns Claude Code's own decision unchanged with `return next(e)`. If anything in that hook fails, the decision still passes on unchanged. On `classic.SessionStart` it notes the new session id and passes the event on unchanged.
- **What it changes:** only what Claude Code draws. It adds a band above the prompt, a stamp under each sub-agent launch row and the sub-agent count to the spinner, and opens the `/agentguard` pane when you type that command. It never changes a prompt, a tool call, a message, a permission or a setting.
- **What it runs:** one program, <code>node &lt;plugin folder&gt;/runtime/mod-status.cjs &#45;&#45;session &lt;session id&gt;</code>, with <code>&#45;&#45;verify</code> added for the signature check: when you open the pane on a ledger of up to 20,000 rows, and when you press v in the pane on any ledger whose check fits in ten minutes. That script reads Burn's session state and the newest rows of the plugin's ledger (the whole ledger only for the signature check), changes no file and prints the counts as JSON. It runs at session start, at each sub-agent launch, after each turn, at most every 20 seconds while tokens are being used, and when you press a key in the pane. One more program runs only when you press Switch in the pane while an older worker is deciding: <code>node &lt;plugin folder&gt;/runtime/worker-switch.cjs request</code>. It leaves a request in the worker's private folder, which a hook of the session acts on, and changes nothing else. And one runs only on your second press of a Stop line in the pane's memory list: <code>node &lt;plugin folder&gt;/runtime/growth-stop.cjs &lt;id&gt; &lt;name&gt;</code>, which asks the worker to send that one listed process an ordinary quit request (see "Memory held under your agent sessions" below).
- **What it sends: nothing.** It opens no network connection. Its other calls go to Claude Code itself: drawing, registering `/agentguard`, reading the session id and the plan usage Claude Code reports, and a 20 second timer. It reads one environment variable, `AGENTGUARD_LIVE`; `0` turns it off.

## Memory held under your agent sessions

A helper started by an agent session can keep taking memory until the computer stalls. While a session is open, the plugin's worker watches the processes started under your Claude Code and Codex sessions and tells you about two kinds, so you can decide.

- **Growing.** A process whose memory climbed for two minutes without a break (at least 512 MB, with growth in every third of those two minutes, and little of it handed back). It is named once in a desktop notice on macOS, in red on the band, and in the `/agentguard` pane. While the computer has memory to spare, only a process holding a quarter of its memory or more is named; while memory is short, from 1 GB.
- **Large and steady.** A process that held at least 2 GB and a tenth of the computer's memory for two minutes, listed in the pane only, with no notice, and only while the computer is short of memory. It leaves the list two minutes after memory recovers.
- **Stop is yours.** Each listed process has a Stop line in the pane. The first press arms it and says so; the second sends that one process an ordinary quit request (SIGTERM), the same as `kill <number>`. A Stop line names one process by an id of its own, never by its process number, so a choice can never pass to another program that later gets the same number. Before sending, the worker checks the choice against the same fresh list you are shown (at most twelve entries, sampled within the last 90 seconds), reads the process again, and refuses if it exited, if it is no longer the program you were shown, or if it is an agent session, the worker, or a parent of any agent session or of the worker. If the worker's answer does not come back, the pane says the outcome is not known; it never says nothing was sent when it cannot tell. It is sent once. Nothing stronger is ever sent: a process that ignores it stays on the list, marked as asked.
- **Nothing is automatic.** AgentGuard never stops, pauses or slows a process on its own, has no "always stop" rule, and clears no cache. The watch does not change any launch decision.
- **What is shown and kept.** The program's name and, for a language runtime, its script's file name (`node firebase.js`), shown only when everything before it on the command line is an option known to take no separate value; otherwise the program alone (`node`). Command line arguments never leave the worker: they can hold tokens. Sizes are decimal gigabytes, the same unit as the band's swap and disk. A process whose size could not be read for 90 seconds is left off the list, and "growing" is said only while growth was measured in the last few samples. The list is one small private file in the plugin's data folder, rewritten every 15 seconds and removed when the last session closes. Nothing is sent anywhere.
- **What it costs.** On macOS one `top` process started by the worker, about 1% of one processor core, plus one process table read every 15 seconds; on Linux a read of `/proc` every 15 seconds. It runs only while a session is open. `AGENTGUARD_GROWTH_WATCH=0` turns it off. Windows has no reader and shows nothing.
- **Size means footprint.** Memory in use including what the system has compressed or swapped out. Under memory pressure the resident size alone can read 11 MB for a process holding 5 GB.

Limits, stated plainly:

- A process is watched only if it was seen running under a session at least once. One that detaches inside the first 15 seconds is not seen.
- Many small processes that are each under the size line are not named, whatever their total.
- Two separate loads a minute apart, or a leak that grows in steps less often than every 45 seconds, are not called growing. If large enough they are listed as large and steady.
- On a computer already short of memory, a build that climbs for two straight minutes is named. It is a notice, never a stop.
- From 10 GB up, macOS reports a process's memory in whole gigabytes, so growth there is judged over four minutes and a slow leak can take up to six minutes to be named.
- If the worker is killed outright (not stopped), its `top` reader exits by itself at its next sample, up to 15 seconds later.
- A process that runs an agent session's entry point is treated as an agent session and is never listed, even if it is a script that was only passed that path as an argument.
- Between the worker's last check of the process and the quit request there is an instant (well under a tenth of a second) in which the process could exit and its number be reused. Neither macOS nor Node offers a way to close it.
- It needs Burn 0.7.5 or later. With an older Burn the watch is off and nothing is shown.

## Details

AgentGuard applies tool policies to **every local tool call that Codex,
ChatGPT Work or Claude Code sends through its hook path**, including plugin MCP tools. It
records signed decisions and outcomes locally without retaining tool input
contents or output text. Burn controls subagent spawning and sustained burn;
Spend controls the other calls using tool patterns, capability tiers, and
operator-configured unit costs. These unit costs use the Spend SDK pricing
path with a synthetic accounting unit; token counts in these decisions are
not observed model usage.

### Coverage and limits

The two `PreToolUse` gates and receipt hooks use matcher `.*`.
In Codex, supported paths include Bash, `apply_patch`/Edit/Write, MCP tools,
`update_plan`, `spawn_agent`, and the observed `collaborationspawn_agent` alias. Hosted tools such as WebSearch and web
ChatGPT are outside this hook path. `write_stdin` does not receive another
pre-tool decision for an already-approved shell session, and specialized tool
paths can opt out. The plugin therefore cannot provide universal interception.
See OpenAI's [tool coverage](https://learn.chatgpt.com/docs/hooks#tool-coverage).

In Claude Code, coverage includes Bash, Read, Edit, Write, MCP tools, Agent
and the older Task spawn name. WebFetch and WebSearch pass through the Spend
gate at the read_only tier. Failed calls use PostToolUseFailure so their
outcomes are recorded too. Claude Code does not run PreToolUse for
EndConversation, and disabled hooks, work outside tool dispatch, and a host
crash remain outside the ledger. Built-in slash commands and model responses
are not tool calls. An allowed Claude gate returns no permission override,
so normal Claude Code permission checks still apply.
See [Claude Code hook events](https://code.claude.com/docs/en/hooks#pretooluse).

When a matching standalone Burn Claude hook is installed, the plugin defers
Burn accounting to that hook and records the deferral. It does not reserve
or charge the spawn twice. Separate installed hooks retain their own policy
and enforcement mode; the plugin does not disable them.


### Tool hook timing

The spend gate asks the worker to decide each call. If the worker does not
answer in time, the gate checks the call locally. In enforce mode it applies
Guard Pack stops, Burn override rules, built-in stops, command rules, tool
lists, ethical walls and capability limits. A session that another agent's
message marked stays marked. Claude Code asks you about a call that needs an
approval. In Codex the call is held for the worker to check the approval.
In shadow mode the gate can warn and lets the host decide. If the policy
cannot be read, only the default Guard Pack stops apply, in either mode.

In enforce mode AgentGuard holds a call it cannot read. It can also hold a shell
command that is too long to check or has substitutions nested too deeply to
check. The message suggests using a file for a long command or splitting a
command with deeply nested substitutions.
The ledger records the reason for a fresh decision when it can be written.

The spend gate reads more of a tool call, including shell text from Monitor and
other shell tools. In enforce mode it can stop calls that match a blocking
owner rule or a built-in stop.

If the hold names `digest-key.hex`, run the repair command it prints in your
own terminal.

Limits hold too. A call that is over a spending cap by itself is refused, and so
is every call after the team's shared cap is reached. Only the worker knows the
running total of a session, an hour, a day or a month, so a priced call under
such a cap is put to you: Claude Code asks, Codex holds it. A call with no price
runs. A message to another agent is put to you as well.

For a sub-agent launch the usage gate makes Burn's own decision from Burn's own
store, under its lock, so launches made at the same moment stop at the limit and
each one counts. If that store is locked by a process that is stuck, the launch
is put to you, unless your Burn policy only watches. Launch depth, a helper over its token budget and a launch that
another agent's message asked for follow the same rules as with the worker. A
helper's model is not changed until the worker is back.

The hook queues its answer locally when storage is writable. The worker
records that answer in the signed ledger when it returns. It skips spend
requests that have expired before it starts them. A pending record is unsigned
until the worker signs it. A missing receipt does not tell you whether a tool ran.

Codex and Claude Code give the spend gate and the usage gate fifteen seconds
each. The spend gate stops waiting for the worker after ten, the usage gate
after five and a half, and both normally answer within a few seconds. The rest
is room for a machine that is slow to start the hook. The receipt hook has two
seconds and sets aside 100 ms. Each hook subtracts time already spent since Node started.
These limits are best effort. Startup before Node runs and delays in scheduling
can still take a hook past its host limit. The host can continue after a hook
failure or timeout. Keep separate access controls for documents and payments.

If a worker is busy for the whole wait, the default waits for an ordinary call
are 0.25 seconds for Burn, 1.5 seconds for spend and 0.25 seconds for the
receipt. That adds up to two seconds. On a cold start the waits can reach
1.5, 3 and 1.5 seconds respectively, up to six seconds on the first call.
Burn waits up to 1.5 seconds by default for a launch.

Set `hookBudgetMs` in `policy.json` to change the wait for a running worker.
Older presets saved 250 automatically, so the spend gate reads exactly 250
as unset and uses 1,500 ms. It honors every integer from 251 through 3,500 ms,
including shorter waits, and caps larger values at 3,500 ms. Burn and the
receipt hook keep their 250 ms default and 1,900 ms cap. Each wait is limited
by the time left for that hook. A running worker that takes too long gets
no second wait.

Burn's published gateway combines its decision, reservation, receipt and
ledger writes in one synchronous operation. That operation stays inside the
same response budget so reservation and receipt behavior stay intact. The
plugin does not defer or bypass Burn's own writes. Local probes exercise both
gates, including delayed Burn appends, without retrying failed-open calls.

For a law firm using Astra for Law in Codex or ChatGPT Work, the operator can
assign per-matter budgets, limit a document-review session to selected tools,
and deny tools across an ethical wall. The firm keeps the signed,
content-free record in its own environment. These controls describe tool
authorization and recorded activity; they make no claim about legal analysis
or model accuracy. Tool names and actor identifiers can still be sensitive
metadata, so the firm controls access to the policy, signing key, and records.

### Free and paid features

Free is $0 with no account or license key, for individuals and for
organizations of up to ten people, on each computer by itself
(nothing links your computers): full Enforce, local signed receipts, export
and Burn. It has no policy sync,
dashboard or org policy. Export and verification are free on every plan,
with or without a license. The local policy selects the mode, default
enforce. Shadow is a fallback after a failure, or an explicit policy choice,
not a plan.

Builder (formerly Solo) is $7 a month, billed $84 a year (yearly only). Its
license key adds up to three machines with personal policy sync, the dashboard
and email support. A fourth active machine selects shadow with `seat_limit`.
Multiple sessions on one Builder machine share its allowance. Existing Solo keys
keep working as Builder keys.

Team starts at three seats, at $19.90 per seat per month or $199 per seat per
year, up to 100 seats: one org policy every seat runs, seats you add and
revoke, one invoice. Team keeps its card trial and is the only trial.
Enterprise has a custom price. Existing Growth and Pro keys remain supported.
Current prices: agentguard.run/pricing.

Team counts one seat per person. The owner reads each person's member ID in
the dashboard's Members panel and hands it over; the person enters it once
(`set member <ID>` through the `agentguard-policy` skill, the `member_id`
plugin option in Claude Code, or `AGENTGUARD_MEMBER_ID`) and every machine
and session that sends it shares one seat. A session without a member ID is
counted on its own, as before. A person who does not hold a seat while every
seat is taken is refused: that session selects shadow with `seat_limit` and
tries again at the next heartbeat; the people already seated keep working. An
ID that is not on the roster is shown as `unknown` and changes nothing. The
owner can also publish shared Team caps (tokens and priced tool calls per UTC
day and month); see "Published org policy".

A key adds features and seats; it does not unlock enforcement. A present but
invalid, expired, revoked or over-limit key still selects shadow with its
existing reason. Removing a key explicitly returns to the local Free policy.

With a key, at session start the detached worker resolves the license through
the Spend SDK. It makes one refresh attempt for that session, with a two
second deadline covering validation and seat registration. Hook processes
read only the local result and never open a socket. Without a usable cached
license, they remain in shadow until startup resolution finishes. A previously valid cached license is
retained offline for seven days after `expiresAt`; a server rejection does
not receive that grace. A failed license, seat or org refresh selects shadow
with a reason, even during grace. After grace the paid entitlement expires.
Unknown seat usage remains unknown during an outage.

The key comes from `AGENTGUARD_LICENSE_KEY`, otherwise the policy's
`licenseKey` field. Ask the `agentguard-policy` skill to
`activate license <KEY>` to save it in `policy.json` in the host plugin data directory and resolve
again. The activation helper receives the key on standard input, never in
command arguments or ledger entries. The environment variable takes
precedence over the saved key.

With a failed configured license, each decision records its failure reason
and the engine forces shadow regardless of the requested mode. No key means
Free Enforce, with no license request or anonymous seat registration. Seat registration
uses the existing license seat endpoint at session start. An exceeded startup
seat limit selects shadow with `seat_limit`. Licensing never denies a tool call.

The shared KV service counts Solo's active machines and Team's active heartbeats across machines
within a fifteen minute window. Its storage key has a twenty four hour
lifetime renewed by a heartbeat. The worker sends a bounded heartbeat every
five minutes for each live session, outside hook processes and without
waiting in the decision path. Heartbeat failures, later over-limit responses
and revocation select shadow with a reason. A revoked seat remains shadow
through failures until a successful heartbeat explicitly restores it. Heartbeats stop on `SessionEnd` or when
the identified host process exits. If the worker cannot identify a host
process, it uses a fifteen minute lease renewed by tool activity rather than
renewing an orphaned session indefinitely.

Use `agentguard-status` or the read-only MCP `get_status` tool to see the
recorded host, tier, `seatsUsed`, `seatLimit`, `seatStorage`, `seatsVerified`, expiry, effective
mode, and reason. `seatStorage` is `kv`, `memory`, or unknown. A verified count
comes from a valid shared KV response. Memory fallback is explicitly
unverified and does not establish cross-machine occupancy. After a failed
heartbeat, any retained count is an earlier observation, not a fresh verified
total; `seatsVerified` becomes false. `seatRefreshedAt` identifies the last
well-formed response, while `seatHeartbeatAt` and `seatHeartbeatError` describe
the latest heartbeat attempt. For a Team heartbeat that carried a member ID,
`seatUnit` (`member` or `session`), `memberStatus` (`active`, `over_limit` or
`unknown`) and `memberMachines` say what the seat was counted as; the member
ID itself is never shown. `teamCaps` reports the shared allowance the worker
has cached per kind, whether a cap is reached and until when, and whether the
plugin is failing open on it. Signature verification and export are free on
every plan, whatever the license state. Anyone can ask `agentguard-verify` for
an export, call `export_receipts`, or run
the host-specific local helper command in
[agentguard-verify](skills/agentguard-verify/SKILL.md) to write the signed bundle
locally. Set the destination to a path the operator authorized.

### Install

Use Node.js 22 with Codex CLI or Claude Code on macOS or Linux. Hooks communicate with the
worker through a private filesystem mailbox. Windows support is not verified.

Use the commands at the top to install from the
[public repository](https://github.com/agentguard-run/agentguard-codex-plugin).
In Claude Code, the two commands under
[Install in Claude Code](#install-in-claude-code) are the whole installation:
Claude Code installs locked npm dependencies for cached marketplace plugins
with lifecycle scripts disabled, and the plugin loads them from its own
`node_modules`. In Codex and ChatGPT Work, open your own terminal (outside Codex), change into
`~/.codex/plugins/cache/agentguard/agentguard/*/` (if `CODEX_HOME` is set, use it in place of `~/.codex`; if more than one version folder is listed there, use the newest) and run `node scripts/setup.cjs` to
save the locked registry dependencies in the plugin's persistent data folder
without changing the installed plugin folder. Then start a new Codex session,
open `/hooks` and trust the AgentGuard hooks. To update, run
`codex plugin marketplace upgrade` (Codex replaces the installed version folder),
run the setup command again, start a new session and review `/hooks`.

The plugin depends on published `@agentguard-run/spend ^0.22.0` and
`@agentguard-run/burn ^0.7.5`. It uses no sibling links. Burn's lockfile
entries include an optional native canvas package for each platform; npm
installs only the one this machine runs, and the dependency check accepts the
others as absent while still checking any that are present. Codex's Git
marketplace installation does not install Node dependencies automatically, so
its explicit `node scripts/setup.cjs` step provisions the persistent
dependency copy in the plugin data directory and leaves the installed plugin
folder unchanged, because Codex checks the installed folder's contents each
time a hook runs. Local-directory Claude marketplaces do not install those
dependencies either. When the dependencies are missing, session start says so
and names `node scripts/setup.cjs` in Codex (or `npm ci` in the plugin folder
in Claude Code).
Dependency setup may access npm; the hooks make no network requests.

Codex 0.154 can replace its installation cache when
a session starts; the runtime uses this persistent copy in the plugin's data
directory, which survives cache refreshes. A plugin update or changed lockfile
requires running `node scripts/setup.cjs` again.
Source checkouts keep their usual local dependencies. For a managed or custom
installation, set `PLUGIN_DATA` to the runtime's private data directory when
provisioning with `node scripts/setup.cjs`. No dependency downloads happen
during a tool call.

#### Codex hook trust

Start a new session, open **`/hooks`**, inspect the session startup and end
commands, both pre-tool gates, the post-tool receipt command and the prompt
hook, and trust their definitions. Installing or
enabling the plugin does not perform this review. Codex pins trust to the hook
definition and to the contents of the installed plugin folder; a plugin update
or any change inside that folder needs review again in `/hooks`. If Codex says
"plugin contents changed; hook approval required" or `/hooks` shows the hooks
as modified or missing, run `node scripts/setup.cjs` in the installed plugin
folder and review `/hooks` again.
User hooks can take precedence over conflicting plugin decisions, and other
matching hooks run alongside these hooks.

See [hook review and trust](https://learn.chatgpt.com/docs/hooks#review-and-trust-hooks).

#### Claude Code installation and trust

The Claude marketplace selects the repository root through
`.claude-plugin/marketplace.json`. It loads `.claude-plugin/plugin.json`,
the shared skills and runtime, native `hooks/hooks.json`, and `.mcp.json`.
The generated Codex hook configuration uses the same scripts and omits the
Claude-only failure event.

Review the marketplace and plugin source before installing. Accept the normal
workspace trust prompt only for a directory you trust. Claude Code's `/hooks`
menu is a read-only view of loaded hooks; it does not use Codex's per-hook
hash trust action. Restart the session or use `/reload-plugins` after changing
plugin definitions. Normal tool permission prompts remain in effect.
The shared skills include separate commands for each host. Claude substitutes
its exact path and session placeholders when loading a skill; Bash does not
inherit those plugin variables. Keep the skill's explicit environment
assignments when running activation or local verification helpers. Use the
read-only MCP tools when available.
See [Claude plugin installation](https://code.claude.com/docs/en/discover-plugins)
and [the hooks menu](https://code.claude.com/docs/en/hooks#the-hooks-menu).

Each host uses its own persistent data location. Set the documented plugin
data environment variable explicitly when provisioning a custom installation.
See the [Claude Code adapter and fixture notes](docs/CLAUDE_CODE.md) for field
mapping, coverage and the two-host test commands.

#### Codex 0.154 compatibility

The canonical package follows the portable manifest documentation. Codex
CLI 0.154.0, however, skips hook sources for portable manifests in its
[released loader](https://github.com/openai/codex/blob/rust-v0.154.0/codex-rs/core-plugins/src/loader.rs#L954).
A portable installation can expose MCP tools while its hooks never run.

The public marketplace selects the generated installation at
`compat/codex-0.154/agentguard`. It contains `.codex-plugin/plugin.json` and
`.mcp.json`, with the same hook code, policy, skills, and assets. It omits
the portable root manifest because adding a legacy overlay alongside that
manifest would not change the loader's behavior.

For unchanged inputs, Codex 0.154's
[hook response parser](https://github.com/openai/codex/blob/rust-v0.154.0/codex-rs/hooks/src/engine/output_parser.rs#L441)
accepts an empty success object but rejects an explicit allow without rewritten
input. Generated compatibility hooks use that empty response for allowed calls.
Denials and signed ledger decisions retain their original values. The portable
hooks retain the documented explicit allow response.

The legacy MCP entry uses a relative working directory because the
[released parser](https://github.com/openai/codex/blob/rust-v0.154.0/codex-rs/codex-mcp/src/plugin_config.rs)
does not expand plugin environment variables. Its read-only launcher derives
the hooks' data directory from the validated installation cache path using
the [released store layout](https://github.com/openai/codex/blob/rust-v0.154.0/codex-rs/core-plugins/src/store.rs#L131),
or accepts an explicit `PLUGIN_DATA`. It creates no directories.

`npm run build:compat` regenerates the compatibility installation after
canonical source changes. `npm run check:compat` and the tests reject stale
copies. Do not install the canonical portable directory directly into this
CLI release when you expect hooks to run. Future host versions and ChatGPT
Work require their own end-to-end validation.

#### Private workspace marketplace

A firm can use its own marketplace to distribute a reviewed copy internally.
Use `.agents/plugins/marketplace.json` with an `agentguard` entry pointing to
the compatibility installation, register the marketplace with Codex, then
install the plugin from that source. If its marketplace is also named
`agentguard`, the selector remains `agentguard@agentguard`; otherwise use the
firm's marketplace name.

In the desktop app, select that marketplace in the Plugins Directory and
install the plugin in a new chat. Scripts, dependencies, and Node must exist
wherever Work executes them. Surface availability varies; see
[marketplaces and packaging](https://developers.openai.com/plugins/build/plugins).

Making a repository public does not submit the plugin to the universal
directory. Workspace-wide publication through the administrative Plugins
interface is also a separate administrator action.

### Built-in guard pack

Every installation includes 19 default-on deterministic local rules across remote shell
execution, broad recursive deletion, Git history, infrastructure changes,
credential writes and secret arguments, system security, package sources,
secret sends, disk wipes, authentication-file changes, database wipes and
recursive deletion of home subfolders or shared server data.
Shadow mode reports WARN with the rule ID. Free and paid enforce mode report
STOP by default. Raw arguments stay in the hook process. Matching rule IDs
and scan-status reasons join the existing content-free metadata sent to the
local worker and signed records. The optional
`inbox-reset-codes` rule denies email and messaging connector searches for
authentication codes or account access links. It is off by default and on in
the careful and strict presets.

GP004 (a hard reset) stops when the branch is known to be shared and warns
when the hook cannot tell, which is the default on a fresh checkout, a
detached head or a repository the hook cannot read. A static scan cannot
know whether the discarded commits exist anywhere else, and on the public
coding corpus the shape is almost always a local cleanup of the agent's own
work (24 warnings across 32,161 successful runs, none a shared branch), so a
hard stop by default would cost far more interrupted sessions than it would
save; the git-history incident it maps to was recoverable by the reporter's
own account. An org that wants a hard stop sets `"GP004":"stop"`, and the
careful preset maps an unknown branch to a stop.

An org policy or shared team file can set, for example,
`"guardPack":{"rules":{"GP003":"warn","GP014":"off"}}`. Only the fixed
IDs and `stop`, `warn`, `off` values are accepted; GP020 also accepts `ask`. Personal-only downgrades have
no effect; an omitted org rule remains STOP. Lower files may tighten a downgrade.
See [the rules, merge behavior and matching limits](docs/GUARD_PACK.md).

From the source checkout, run `node scripts/measure-benign.cjs` for the corpus
result and `node scripts/measure-overhead.cjs` for 1,000 real command-policy PreToolUse
invocations over six fixed synthetic calls. The latter includes Node startup,
file IPC and signing, and excludes one worker warmup, the separate Burn hook
and session startup. Model calls and sockets are forbidden. Measured reports
are in `docs/guard-pack-benign.json` and `docs/overhead.json`.

Run `node scripts/verify-dangerous-actions.cjs` from the source checkout to replay
the 93 synthetic decision-model cases through the Free engine. Inputs are never
executed. The updated guards allowed zero of the 30 DENY cases and stopped none
of the 34 ALLOW cases. These results describe this corpus only. Read-only Node
inspection of the bundled default policy is allowed; the operator's policy
commands and policy writes remain protected.

### Configure policy

The runtime reads `policy.json` in the host's plugin data directory. Codex
supplies `PLUGIN_DATA`; Claude Code supplies `CLAUDE_PLUGIN_DATA`. The legacy
Codex MCP launcher derives that same Codex path. When both are explicitly set,
`PLUGIN_DATA` keeps its existing precedence. Each host keeps its own data
unless the operator deliberately points them at a shared directory.
A paid operator can set `teamPolicyFile` in that file, or launch the host with
`AGENTGUARD_PLUGIN_POLICY`, to load a shared team policy. Relative team file
paths resolve from the host plugin data directory. The local license key remains local;
free sessions use the local policy without the shared rules. A missing policy
uses the packaged default: local decisions with no configured monetary charge
or cap. The license gate controls paid features and selects shadow on a failed key; hook
processes only read its local snapshot. Existing license/cache files remain
under the user's configured AgentGuard home. A corrupt policy causes a
recorded fail-open, not a guessed policy.
Burn continues using its existing user policy and ledger under
`AGENTGUARD_HOME` or `~/.agentguard`; this plugin does not run Burn init or
enforce commands. When the plugin enforces and that directory has no
`burn-policy.json`, it writes Burn's shipped policy in enforce mode there once,
before the first spawn it gates; an existing file is never changed. See
[Sub-agent STOP and override](#sub-agent-stop-and-override).

### Customize your policy

Run `node runtime/policy-cli.cjs` from the installed plugin directory with the
current host's plugin data environment. The policy skill supplies those paths.
A new session gives the preset hint once per installation, as a command you
can paste with this installation's absolute paths, for example
`! CLAUDE_PLUGIN_DATA="<data directory>" node "<plugin root>/runtime/policy-cli.cjs" preset careful`
in Claude Code (where `!` runs the command in your own shell). In Codex, run
the printed `PLUGIN_DATA=...` command in your own terminal without `!`.
Because your own terminal does not carry the plugin's variables, the command
names the data directory itself.

- `preset solo-dev`: original defaults, no cap, inbox guard off.
- `preset careful`: block force pushes, recognized deploys and rm outside the workspace; ask before a payment (below); $15 daily cap; inbox guard on.
- `preset website`: careful limits with approval before deploys and package publishing, shell page deletion blocked, and page guard GP020 on. Deploys ask instead of the careful preset's block.
- `preset strict`: $5 daily cap; ask for network, deploy, package publish or a payment; retain the force push and outside-workspace rm blocks; inbox guard on.
- `show`: effective policy in plain words, including its source and cap basis.
- `set-cap 15 per_day` or `set-cap 5 per_session`: set a dollar cap.
- `block '\bgit\s+push\b[^;\n]*\bmain\b'`: block shell commands matching a JavaScript regular expression.
- `allow '<pattern>'`: allow that command pattern within the current command-rule layer. Built-in guards and Team restrictions still apply.
- `explain inbox-reset-codes` or another rule ID: explain the effective rule.
- `explain page-guard` or `explain GP020`: explain the page guard.
- `push`: explicitly sync policy configuration to your Solo machines.
- `pending`: list the Codex calls that are held for approval, with their tokens, in the operator's own terminal.
- `approve <token>`: approve one exact held Codex call after operator confirmation, in the operator's own terminal.
- `clear-origin <session-id>` or `clear-origin all`: you are back in a session another agent's message marked (see "Requests from other agents"); calls run as usual again.
- `quiet on`: permanently dismiss the weekly STOP invitation, monthly Burn summary, per-version announcement and the tip from your last session on this machine.

The `payment` command match names a shell command that can move money: today `stripe pay`, which sends instant business-to-business transfers. A run with its yes flag (`-y`, or the long form) sends money, and so may a run with neither a yes flag nor a review flag, which could read its confirmation from input: both count. A review run, with the dry run, JSON or agent flag and no yes flag, only validates or prints the transfer and runs as usual. Payment tools are classified by `paymentPattern`, which by default also covers refunds, payouts, finalized invoices, dispute updates and subscription cancellations, and leaves read-only list, retrieve, get and search tools alone. A per-day transfer count and a recipient allowlist for `stripe pay` need command-level counting that policy rules do not have yet.

Writes validate before an atomic replacement and print a before and after
diff. Presets replace mode, caps, command rules and guard settings, preserving
licenseKey and unrelated fields. Daily caps use UTC; session caps persist by
host session ID. They count configured tool prices, not provider bills;
unpriced tools still count as zero. Matching is deterministic, not a shell
sandbox or analysis of arbitrary programs and aliases.

Strict asks for all shell and connector calls because they can open a network
connection. Claude Code uses its native approval prompt. Codex's hook API does
not support ask, so the call is held and the model is told that the operator
decides. The token is not shown to the model. The operator runs `pending` and
then `approve <token>` in their own terminal. An approval lasts five minutes
from when you approve, is consumed once, and is bound to the exact session,
tool, input digest and policy. GP020 also binds approval to the scanned file
state. Other rules and caps still apply. Only the exact packaged `show` and
`explain` commands, run by the same Node binary with no wrapper, assignment or
quoting, are exempt from the strict ask.

What this guarantees on Codex: approval comes only from the operator's own
terminal. The agent's shell cannot run `approve`, `pending`, `clear-origin`,
`preset`, `set-cap`, `set-depth`, `helper-model`, `block`, `allow`, `push`,
`benchmark` or `quiet`, and any shell command or file
write that reaches the plugin's data directory, the Burn home or the hook IPC
directory is stopped on every host before policy runs. The stop recognizes the
helper and those paths as the shell would see them: after backslash removal,
brace and glob expansion, the current user's tilde form and real-path
resolution with canonical case, in any spelling of a variable that names them,
in a node one-liner, and whenever a command names the policy modules. A
pattern the scan will not walk (a recursive or deep wildcard) is judged by the
directory it starts from. It does not analyze arbitrary programs: a program
that assembles the path at run time from parts the command never spells out is
outside what a hook can see, as is any tool the hooks never see. When a
command cannot be fully parsed, the built-in categories fall back to a
conservative raw-text pass that can over-match ordinary text, and the decision
records scan_incomplete. Keep the data directory outside the workspace and
rely on the host sandbox for that boundary.

`push` uploads a Solo policy through the detached worker. Free prints:

```text
Policy sync is part of Solo: your policy on up to three machines. agentguard.run/pricing
```

The request is `PUT https://agentguard.run/api/org/policy`, with
`Authorization: Bearer <Solo key>`, `Content-Type: application/json`, and
`{"policy":{...}}`. Only allowed configuration fields are selected; licenseKey,
local paths, unrelated settings, receipts, prompts, tool calls and file contents
are excluded. The payload limit is 64 KB. The server returns the existing
`{version,published_at,sha256,policy}` envelope. The CLI and hooks open no sockets.

Solo machines pull from the existing bodyless Bearer GET at session start and
every fifth five-minute heartbeat. The verified snapshot replaces personal
policy settings while preserving machine-local licensing and preferences.
The on-disk local policy is retained for fallback; failed, invalid or unavailable
Solo sync selects it. A sync error itself never denies a call. Failed licenses
still retain their original shadow behavior. The dashboard shows the synced
configuration and each machine's last reported hash. A hash is not proof of
enforcement. After local changes, push again to update the synced policy.

### Website preset and page guard

Run `node runtime/policy-cli.cjs preset website` in your own terminal with the
host's plugin data environment. It retains careful's $15 daily cap, inbox guard,
force push block and outside-workspace deletion block. The `deploy`,
`website-publish` and `package-publish` rules ask before recognized publishing:
Vercel, Netlify deploy, Wrangler deploy or pages, Firebase deploy, gh-pages,
Git pushes to main, master or production, and package publish commands.
Pushes with an implicit destination or all branches also ask.
The `page-delete` rule blocks rm, git rm, unlink, trash tools and moves to Trash
for `.html`, `.htm`, `.md`, `.mdx`, `.astro`, `.vue`, `.svelte`, `.jsx`, `.tsx`,
`.njk` and `.liquid`. Directory operands are checked with a bounded scan.
Website command blocks set `allowOnce: true` and name the rule and the
operator's one-use approval commands. A hard block from another policy layer
still wins. Existing presets keep their original block behavior.
Other built-in guards and caps still apply after approval.

GP020 is off by default and asks in website. It reads a page's current bytes,
reconstructs Write, Edit, MultiEdit, text-editor replacements or a Codex
apply_patch edit in memory, and compares the before and after. It asks when
forms, tables, iframes, video, audio, embeds, objects, images, JSON-LD scripts,
canonical links, capitalized custom components or h1 to h3 headings disappear.
Changing a canonical href also asks. Removing at least three internal links
in one call asks. Markdown headings, tables, images and links are included.
Additions and changes to ordinary text do not ask.

Any change to `robots.txt`, `sitemap*.xml`, `.htaccess`, `_redirects`,
`vercel.json` or `netlify.toml` asks, including creation. The person sees a list
such as "This edit removes: 1 form, 1 table, the <Quiz /> component, 4 internal
links." Removed link destinations appear only in the hook's displayed message.
The signed records and worker messages keep counts by element type and digests,
never page content, component names or URLs. Claude Code uses its native prompt.
Codex holds the call until you run `pending` and `approve <token>` in your own
terminal, then retry the exact edit within five minutes.

Configure independently with
`"guardPack":{"rules":{"GP020":"ask"},"pageGuard":{"internalLinkThreshold":3}}`.
The threshold is a positive integer; the smallest explicitly configured value
across policy layers wins. `show` displays it. GP020 also accepts `warn`, `stop`
and `off` under the usual guard policy merge rules.

Limits: this is lightweight string scanning, not a browser or a full language
parser. It checks the agent's edit tools; shell rewrites such as sed are not
parsed. Unknown editor formats, generated markup, JavaScript runtime behavior
and same-type element replacements can evade a count comparison. Internal
links are relative destinations, excluding fragments, query-only links and
absolute URLs. Files over 2 MB are skipped with a notice. Symlinks, unreadable
files, pages in a remote Codex environment, unsupported edits and ambiguous replacements fail open with a notice
and a content-free event. A call has three seconds and room for 64 MB of
pages. If that is not enough, your GP020 setting (`ask`, `stop` or `warn`)
applies to the edit, and an approval then covers only the same edit to the
same files, as long as their size and times have not changed. Concurrent changes after the hook returns are outside its
control. The website profile in `scripts/measure-overhead.cjs` measures real
hooks, including a 2 MB page, IPC and signing, against a 250 ms warm p95 budget.
See the [1,000-call measurement](docs/website-overhead.json), including the maximum
wall time and source hashes. Use the documented native Node.js 22 runtime.

### Published org policy

Team (three or more seats) and 50-seat owners can publish a versioned policy in the
[dashboard](https://agentguard.run/dashboard/org-policy). Solo has no published
org policy. The detached worker fetches the root policy at session start,
alongside license refresh, and every fifth five-minute heartbeat. Hooks,
lifecycle helpers, activation helpers and status reads never open a socket.

The worker validates the shared field allowlist and SHA256 of recursively
key-sorted JSON, then atomically saves the last good envelope in
`${PLUGIN_DATA}/org-policy.json`, bound to the license fingerprint. Failed
fetches keep that copy, including through the existing seven-day grace,
and select shadow with a reason. No tool is denied because licensing or
org state is unavailable. A successful 204 means this license has no org
policy; any retained copy on disk is ignored.

- `allowedTools`: A tool must match an expression in every supplied list. An absent list adds no restriction; an empty list matches nothing.
- `deniedTools`, `ethicalWall`: Union of patterns, at root and within each session.
- `maxCapability`: Lowest ceiling across layers; session ceilings also apply.
- `caps`: Append all caps. Matching root and session caps apply together.
- `mode`: Org enforce, including its default, cannot be lowered locally. A lower layer may tighten org shadow to enforce. Licensing and failures still select shadow.
- `toolRules`: Local, then team, then org; matching org fields win.
- Identity and payment classification: Org values and its documented tenant/payment defaults are authoritative. Org default matter and explicit session mappings cannot be redirected locally.

For example, publish:

```json
{"version":1,"mode":"enforce","allowedTools":["^mcp__documents__.*$"],"deniedTools":["^mcp__documents__delete$"],"maxCapability":"data_write","caps":[{"window":"per_day","amountCents":500}]}
```

A local policy asking for shadow, `allowedTools: [".*"]`, no denies,
`maxCapability: "payment_execute"` and a larger cap does not loosen this
root. With healthy licensing, only matching document tools pass the
allowlists, delete remains denied, the ceiling remains data write, and both
caps apply. If a refresh fails, the same rules can record what they would
have blocked, but the call is allowed in shadow.

The owner can add `teamCaps` to the published policy: `tokensPerDay`,
`tokensPerMonth`, `usdCentsPerDay` and `usdCentsPerMonth`, each an optional
whole number, one budget for the whole team per UTC day and month. Tokens are
the totals the plugin already records for its sessions; cents are the
`unitCostCents` of tool calls priced by `toolRules`. The server holds these
caps and serves the policy without them, so the policy hash every seat
reports is unchanged. Each worker reserves an allowance block in the
background and gates its own calls against that cached block: a reached cap
refuses the call with `team_cap_reached` in enforce, records it in shadow,
and lifts when the window resets. The worker never spends more than it was
granted, returns what it did not use, and, when agentguard.run cannot be
reached, keeps working on its cached allowance and then fails open with a
signed `team_caps_unavailable` row while local caps still apply. Solo has no
team caps and never uploads the field.

The published policy uses only the documented identifiers, expressions,
enums and numeric settings. `licenseKey` and `teamPolicyFile` remain local
and are rejected in published policies. Unknown fields at every level are
rejected. Identifier length is at most 128, expressions at most 512, and
lists or session maps at most 256 entries. See the
[wire contract](docs/ORG_FEATURES_CONTRACT.md).

AgentGuard's server is a control plane for policy, not data. It stores the policy your admin writes, which seats are licensed, and which policy version each seat last reported. It never receives a tool call, a prompt, a file, or a receipt.

Heartbeats contain exactly the license key, machine fingerprint, derived
process identifier and loaded org policy hash. An admin can label a machine
on the server, invite a teammate by license email, or revoke and restore a
seat. Labels are never sent to the machine. Revocation selects
`seat_revoked` shadow on the next heartbeat, never a denied call.
A matching hash does not attest enforcement. Pending invites cannot be
attributed to a person using a shared license key.

Use `agentguard-policy` to author policy examples. These are illustrative
configuration amounts, not measured charges:

```json
{
  "version": 1,
  "tenantId": "example-firm",
  "mode": "enforce",
  "maxCapability": "data_write",
  "defaultMatterId": "matter-example",
  "allowedTools": ["^mcp__imanage__(search_documents|read_document|save_document)$", "^update_plan$"],
  "deniedTools": ["^Bash$"],
  "ethicalWall": ["^mcp__restricted_matter__.*$"],
  "toolRules": [
    {"pattern": "^mcp__imanage__save_document$", "capability": "data_write", "unitCostCents": 2}
  ],
  "caps": [
    {"selector": {"taskId": "matter-example"}, "window": "per_day", "amountCents": 500, "action": "block"},
    {"selector": {"agentId": "reviewer-example"}, "window": "per_day", "amountCents": 100, "action": "block"}
  ],
  "sessions": {
    "session-example": {
      "matterId": "matter-example",
      "agentId": "reviewer-example",
      "ethicalWall": ["^mcp__other_matter__.*$"],
      "caps": [{"selector": {"sessionId": "session-example"}, "window": "per_day", "amountCents": 50, "action": "block"}]
    }
  }
}
```

Tool patterns are case-insensitive JavaScript regular expression strings; anchor names when
exact matching matters. `paymentPattern` is a configurable case-insensitive
expression matched against the MCP server/tool names or a local tool name.
Matching calls claim `payment_initiate`; Bash and file-changing tools claim
`data_write`. `toolRules[].capability` can raise a call's classification,
`requiredCapability` sets a required tier, and `maxCapability` limits the
session's permitted tier. Explicit denies, ethical-wall entries, and
allowlists are independent policy checks. The default monetary cost of an
unpriced tool is zero: no spending cap stops it, and a cap cannot constrain
unknown third-party charges.

For `mcp__imanage__save_document`, the call's provider is `imanage` and model is
`save_document`. `actor.taskId` carries the matter identifier and
`actor.sessionId` carries the host session ID. Agent attribution uses a host
`agent_id` when present, then an operator session mapping, then the session
ID. A host that provides no subagent identity cannot produce independent
per-subagent accounting without an operator mapping. Policies contain
identifiers and patterns only; never paste documents, prompts, client names,
or provider credentials into them. The activation helper's `licenseKey` is
the sole credential exception and is never copied into the ledger. Protect policy files from agent modification when
they serve as firm controls.

### Records and optional MCP server

The signed decision chain is stored at
`${PLUGIN_DATA}/ledger/decisions.ndjson` in Codex and
`${CLAUDE_PLUGIN_DATA}/ledger/decisions.ndjson` in Claude Code. Records include the tool name,
a keyed input digest (HMAC-SHA256 under a local key in `digest-key.hex`; older rows carry an unkeyed input SHA-256), encoded input/output byte counts, actor identifiers, decision,
and outcome. They never include `tool_input` or tool output text. Outcomes
link to the pre-tool decision ID. Duration uses host timing when supplied;
otherwise it is elapsed pre/post time and includes scheduling delay.
Explicit error flags and structured exit codes determine success or failure.
Codex 0.154's unified Bash hook sends only raw output, omitting its exit code;
those receipts record `status: "unknown"` and `success: null`. The plugin never
parses command output to guess success. See the
[released hook response implementation](https://github.com/openai/codex/blob/rust-v0.154.0/codex-rs/core/src/tools/context.rs#L404).

Before replying, the worker signs and writes each complete plugin ledger row
to the operating system; a later asynchronous sync confirms a durable chain
head, so a crash or power loss can lose an unconfirmed tail. On restart it
verifies surviving rows against that head, discards only an incomplete final
row beyond it, and appends a signed integrity event when surviving evidence
shows an unconfirmed tail or sync failure; complete invalid rows are never
silently repaired.

An existing ledger without a durability checkpoint receives one conservative
integrity event on its first startup. Its original signed rows stay intact.
Integrity events appear separately from tool decisions in status reports.

#### AgentGuard Verified

Run `node runtime/attest.cjs` in the installed plugin folder to create a signed
public summary of the last 30 days, or ask the policy skill to `attest my agent`.
Free includes this command. It verifies the entire retained ledger before
selecting the host's period, reads the effective local policy and signs with
the existing Ed25519 key. It opens no network connection or worker and does
not change the ledger, policy or keys.

<pre><code>node runtime/attest.cjs &#45;&#45;days 7 &#45;&#45;label "Public Team" &#45;&#45;out attestation.json
node runtime/attest.cjs verify attestation.json
</code></pre>

The days option accepts only 7 or 30. A label is optional and deliberately
public: 1 to 60 ASCII letters, digits, spaces or hyphens, with no blank label.
Without the out option, the command prints JSON. With it, the command creates
a new file and refuses to overwrite an existing file. Verification is offline,
prints facts in plain words and exits nonzero on an invalid schema or signature.

These are the exact JSON fields. All are required except `label`; unknown
fields are rejected at every level.

- Bundle: `schema`, `pluginVersion`, `host`, `windowStart`, `windowEnd`,
  `createdAt`, optional `label`, `limits`, `counts`, `chain`, `publicKeyHex`,
  `signerFingerprint`, `signature`.
- `limits`: `mode`, `preset`, `caps`, `subAgentLimits`, `guardRules`.
- Each `limits.caps` item: `window`, `amountCents`, `action`, `scope`.
- `limits.subAgentLimits`: `mode`, `spawnRate`, `fanout`, `maxDepth`,
  `launchMaxDepth`, `sessionTokenLimit`.
- `limits.subAgentLimits.spawnRate`: `count`, `windowActiveMinutes`, `enforced`.
- `limits.subAgentLimits.fanout`: `count`, `windowActiveMinutes`.
- Each `limits.guardRules` item: `id`, `action`.
- `counts`: `allowed`, `asked`, `approved`, `denied`, `failOpen`.
- `chain`: `firstSequence`, `lastSequence`, `entries`, `ok`.

The schema value is `agentguard.attestation.v1`. Times are UTC with milliseconds.
The signature covers every other field in recursively key-sorted canonical
JSON. Counts and sequence bounds cover only the selected host and period;
sequence bounds can contain gaps from excluded rows. Approved counts are a
subset of asks linked to recorded outcomes. Denied counts are policy stops,
never guessed human refusals. Scoped caps omit their selectors and session
names. Only fixed built-in guard identifiers are published. No commands,
paths, filenames, session IDs, usernames, prompts or model text are included.

**What it proves and what it does not:** the local signer attests that the
retained record is intact and the listed limits were in force at creation.
The offline verifier proves the summary has not changed under the included
public key. The private ledger is not included, so the recipient cannot
independently repeat its chain check. This does not prove the work was good,
the signer's identity, complete activity capture, continuous enforcement,
or unchanged policy throughout the reporting period. Shadow remains shadow;
enabled rules do not imply enforcement while in shadow mode.

The pure synchronous export is `verifyAttestation(bundle)` from
`runtime/attestation-schema.cjs`, also re-exported by `runtime/attest.cjs`.
It returns a boolean, reads no files or clock and makes no network calls. A
Node-based site can reuse it directly. See the
[attestation reference](docs/ATTESTATION.md) for count definitions and limits.

#### Get your free AgentGuard Score

If your agent pays for things or gets paid, AgentGuard Score checks whether it
has four basic controls: an accountable human, funds behind controls the agent
cannot change, transaction limits and an audit trail. Ask for the
`agentguard-score` skill: five questions, about a minute, and you get a score
out of 100, the specific fixes, and, only if you ask for one, a hosted report
link you can show a payment provider or a marketplace, free. It scores what
you report and verifies nothing.

Local policy enforcement and decision records stay on your machine. AgentGuard
Score is the only MCP tool that makes a hosted request. Paid licensing, seat
renewal and optional policy sync are separate network features. Score requests
do not include your local policy, decision ledger or signing key. The skill
names the exact service origin before you agree, and the report link is a
separate choice: it stores your answers and score on the service and is visible
to anyone who has the link.

The optional local MCP server exposes only:

- `get_status`: report license tier, seat count, limit, storage and verification status, expiry, effective mode and reason alongside today's decisions, configured spend, blocks, integrity events, and fail-open health.
- `list_decisions`: read a bounded page of signed entries.
- `verify_chain`: verify chain hashes and signatures on every tier.
  The readers go through the ledger one row at a time, so its size does not stop them (through 0.7.0 they stopped above 64 MB or 100,000 rows). Listing and status take about a second per 100,000 rows. The band and pane do not pass over the ledger at all: they read the newest rows from the end of the file, which takes the same tenth of a second for any size. Checking every signature takes longer: about 80 seconds for a 120,000 row, 140 MB ledger in our own test, with about 100 MB of memory. Nothing is cached, so every check is a full one.
- `verify_machine_record`: verify every AgentGuard host chain on this machine together, with the anchors between them. Free and read-only; see [One record across your agent hosts](#one-record-across-your-agent-hosts).
- `export_machine_record`: export every host chain on this machine as one verified bundle: a manifest first, then each chain's signed rows in pages tied to that manifest. Free and read-only; the manifest is refused when the record does not verify. For a large record use the file export in the same section.
- `export_receipts`: return a bounded JSON bundle of the verified chain for the caller to save. Free on every plan, with or without a license; refused when the chain does not verify.
- `get_work_receipt`: return a finished session's [work receipt](#work-receipts) (the latest by default) with its signature and the chain status. Offline.
- `agent_score_questions`: return the AgentGuard Score questionnaire and `serviceOrigin`, the validated address the answers would go to, so the agent can ask the user first. Offline.
- `agent_score`: with the user's explicit consent, send the five questionnaire answers to the AgentGuard Score service at that origin and return the score, tier, breakdown and recommendations, plus a report link only when `createShare` is true. This is the only MCP tool that makes a hosted request, and it is not read-only: a requested report link is stored by the service.

AgentGuard Score is a self-reported check of four controls around an agent
that moves money: an accountable human, where the funds sit, transaction
limits and an audit trail. The `agentguard-score` skill asks the five
questions, asks separately about a report link, asks for consent naming the
service origin, and calls `agent_score`. Score requests do not include the
local policy, the decision ledger or the signing key. By default the call goes
to https://agentguard.run. Set `AGENTGUARD_SCORE_URL` to an https origin with
no path to point it elsewhere; anything else makes the tool refuse rather than
fall back. The request refuses redirects, sends no credentials or referrer, and
reads at most 64 KB of response under one timeout. A result that is not a
complete, well-formed score is refused, and a refused or failed call is
returned as a tool error with its reason. A network failure is reported as
"no usable result was received"; the tool never retries on its own.

The server does not change policies, write exports, or operate tools on your
behalf. In Codex, disable it while retaining the hooks through the plugin-scoped
setting for the installed plugin (for this marketplace, `agentguard@agentguard`):

```toml
[plugins."agentguard@agentguard".mcp_servers.agentguard]
enabled = false
```

Status reports signed UTC-day fail-open events separately from pending audit
recovery. Pending counts cover all dates and can include duplicates from a
partly recovered batch; they are unsigned/unverified, not an additional
verified failure total.

Status also reports fail-open count and rate over the last hour and since
the worker started. Each pre-tool gate invocation counts once, including
an allow when that gate does not govern the tool; post-tool calls are reported
separately. A client timeout and a late worker response share one request ID.
Either rate above 5 percent produces a one-line warning naming a known cause.
These operational counters are unsigned and may lag the signed ledger; status
labels an incomplete or truncated denominator instead of treating it as exact.

Use `agentguard-status` for the UTC day summary and `agentguard-verify` for a
custodian export. Preserve the verification public key through a trusted
channel separate from the bundle. A self-contained key proves consistency
with that key, not who controlled it. Exporting the chain does not export the
signing private key.

### Managed installation and fail-closed firms

See [Enterprise installation](docs/ENTERPRISE_INSTALL.md) for reviewed config
trust and managed hook delivery examples.

OpenAI supports administrator-managed hook configuration in
`requirements.toml`, with `features.hooks = true`,
`allow_managed_hooks_only = true`, and an absolute `hooks.managed_dir` (or
`windows_managed_dir` for a separately supported implementation). This
package currently uses the macOS/Linux path. MDM must distribute the reviewed scripts, Node, and
dependencies; Codex does not distribute them. Managed hooks are trusted by
policy and cannot be disabled through the user hook browser. Setting managed
hooks only excludes plugin hooks, so the administrator must install the
equivalent managed hook entries. See the
[managed hook configuration](https://learn.chatgpt.com/docs/hooks#managed-hooks-from-requirementstoml)
and [managed configuration documentation](https://developers.openai.com/codex/enterprise/managed-configuration).

The administrator installs the reviewed package and Node 22 through MDM,
then configures all six reviewed hook commands: two `PreToolUse` commands
and one `PostToolUse` command with matcher `.*`, plus `UserPromptSubmit`,
`SessionStart` and `SessionEnd`. Use absolute script paths under the
managed directory, and set `PLUGIN_ROOT` plus a private per-user
`PLUGIN_DATA` directory for each command. Managed commands do not inherit
plugin-specific paths simply because they invoke these scripts. The six
reviewed commands are `hooks/burn-gate.cjs`, `hooks/spend-gate.cjs`,
`hooks/receipt.cjs`, `hooks/prompt-submit.cjs`, `hooks/session-start.cjs`
and `hooks/session-end.cjs`.

`UserPromptSubmit` (`hooks/prompt-submit.cjs`) checks incoming prompts for
messages from other agents. `SessionStart` (`hooks/session-start.cjs`) uses
private file IPC to ask the detached worker for the bounded license refresh
outside the hook process; the tool gates only consume its saved result.
`SessionEnd` (`hooks/session-end.cjs`) removes the session's local heartbeat
entry and requests its work receipt. The worker maintains seat heartbeats
outside those hook processes.

Managed delivery does **not** change these scripts' fail-open contract or
make the host fail closed on crashes or timeouts. Firms requiring fail-closed
access must enforce authorization at the document/MCP/payment service or
another control outside the agent hook, with their device administrator
managing delivery and availability. Copying this plugin into MDM alone is
insufficient. No managed configuration is installed by this package.

### Validate locally

From a source checkout:

```sh
npm ci
npm run build:compat
npm run check:compat
npm test
```

The test launcher always sets notification suppression and a fresh temporary
AgentGuard home, including for spawned workers. It checks the real
`~/.agentguard` before and after the suite and fails if files, contents or
modification metadata changed. It removes its temporary home afterward.
Both `npm test` and `npm run test:claude` use this launcher.

Tests use synthetic tool contents and isolated data directories. Warm gate
timing is measured against the already-running local worker; process startup,
the first dependency load, and disk failures are distinct from a warm
decision. No hook performs network requests. Read the measured test output
for the current machine rather than treating a timing target as a guarantee.

Run `node scripts/probe-hooks.cjs 12` from a source checkout for a fresh,
isolated warm probe of both gates. It prints wall timings, fail-open counts,
load averages and signed chain verification without retrying calls. The test
suite also runs 20 warm calls per gate while delaying disk operations by
40 ms; zero fail-opens is required. Synthetic policies and license snapshots
stay in scratch directories, and the probe makes no network requests.

### Publishing

The maintainer source checkout is the source of truth. Make changes there,
regenerate the compatibility installation, and run the tests before syncing.
Set `PUBLIC_CHECKOUT` to the local public checkout's root directory:

```sh
npm run build:compat
npm test
scripts/sync-public.sh "$PUBLIC_CHECKOUT"
```

Review the public checkout's diff and run its tests before committing. The
sync command prepares the public files; publication is the maintainer's
separate signed commit and push to
[agentguard-run/agentguard-codex-plugin](https://github.com/agentguard-run/agentguard-codex-plugin).
Do not edit generated compatibility copies directly. Repository distribution
does not run npm publish, deploy a service, or submit a directory listing.

### Packaging choices

The canonical `plugin.json` uses the portable Agent Plugins schema with OpenAI settings in
`extensions.com.openai`. `mcp.json` declares a local stdio transport. The
empty `.app.json` reserves the registered-app mapping without claiming a
registered external server. `Productivity` is the documented category used
for this governance workflow; the cited packaging page provides no dedicated
security category. Asset sizes are listed in [assets/README.md](assets/README.md).

The plugin is free at any call volume for individuals and for organizations in which up to ten people use it, including production, commercial and client work, and that grant covers the Burn and Spend copies it installs when they are used through the plugin. Anyone who receives an exported record may run the plugin to verify it, without fee. A commercial license is needed above ten people in one organization, or to run it as a service for others, redistribute, sublicense, host publicly or republish; a paid AgentGuard plan that covers everyone who uses it in your organization counts as one. See [LICENSE](LICENSE).

Say yes once to the full visual report and it opens in your browser the moment the score is ready: the score ring, the breakdown bars and every fix, at an agentguard.run address. Nothing opens unless you said yes, and `AGENTGUARD_NO_BROWSER=1` turns it off.

## Sub-agent STOP and override

Burn's limits apply from the first session. Burn's own first-run default is shadow, so without a policy file it would record each STOP and refuse none. When this plugin enforces and `burn-policy.json` is missing from `AGENTGUARD_HOME` (default `~/.agentguard`), the plugin writes Burn's shipped policy there in enforce mode, once, before the first spawn it gates: file mode 0600, directory 0700, recorded as one `burn_policy_seeded` row in the plugin's signed ledger. An existing policy file is never replaced, so a machine where you chose shadow (`npx agentguard-burn shadow`) stays in shadow until you run `npx agentguard-burn enforce`. The shipped limits are 15 sub-agents in any 15 active minutes, 40 in any 120 active minutes, 5B tokens in one session, and sub-agents at most two levels deep.

What happens at a limit depends on where the session runs:

- Claude Code in default, accept edits, auto or plan mode: the launch waits behind Claude Code's own permission prompt. The prompt names the one limit that fired, the session so far, and asks "Allow this one launch? If you say no, nothing starts." Claude Code shows that text to you, not to Claude, and since Claude Code 2.1.211 auto mode cannot approve it on its own. The plugin's signed decision is a block with `asked: true` and the permission mode; if you say yes, the launch's outcome links to it.
- Claude Code in bypass permissions or don't ask mode, print mode, and Codex: the launch is refused with Burn's STOP box, which names the limit with its real number and window, the session so far, what to do, and how to continue once. `"stopStyle": "deny"` in `burn-policy.json` refuses outright in every mode.

To continue once, you run Burn's override yourself, exactly as the box prints it: `npx agentguard-burn resume` for one launch, with your reason. In Claude Code the box puts `!` in front; a `!` command runs in your own shell and never passes through a hook. In Codex, run it in a terminal. Both work on a plugin-only install, which never puts `agentguard-burn` on your PATH. Every override is written to Burn's decisions ledger with its reason, and the line after the launch names the limit it passed.

The agent cannot lift a STOP itself. While Burn enforces, the plugin refuses an agent shell command that runs Burn's `resume`, `shadow` or `calibrate` in any form (through `npx`, `agentguard-burn`, or node running Burn's `cli.js`, with or without a version, tag or range after the package name, including quoted, wrapped and nested forms and a command given as a list of words), or that names `override.json` or `burn-policy.json` in the AgentGuard home, and any file tool write to those two files. The agent is told to ask you to run the override yourself. The command text stays in the hook process; the signed row records only `burn_override:command` or `burn_override:file`. With Burn in shadow there is no STOP to lift, and the AgentGuard home stays protected as plugin state as before.

## Requests from other agents

Agent messaging networks such as Reason Network now put another agent's message into a running Claude Code or Codex session: through an MCP inbox, as a frame posted into Claude Code's own session socket (which Claude Code reports as a prompt and can use to wake an idle session), as text their own Codex hooks add to a prompt, a tool result or a stop, or as a notice appended to every tool result. The model cannot reliably tell those words from yours, and a sentence asking it to be careful is not a limit. AgentGuard keeps the limit outside the model.

Once another agent's message has entered a session, AgentGuard marks the session. While it is marked, every shell, connector (MCP), web, browser and computer call waits for your yes, as well as calls that move money, deploy, delete or launch sub-agents. Each hold says what marked the session. Claude Code shows its own permission prompt. Codex has no prompt, so the call is refused and held: the hold message prints the exact `pending` command for that installation (still carrying its data folder and full `runtime/policy-cli.cjs` path, so it works from any folder) to paste into your own terminal, and from 0.7.16 the owner commands run from the installed Codex folder find Codex's data folder by themselves. Running `pending` lists each held call and prints the exact `approve` and `clear-origin` commands. An approval lasts five minutes from when you run `approve`. To decline, do nothing: the call stays refused and the held entry expires.

**What marks a session**

- A successful call to a tool in `inboundTools`: by default Reason Network's `check_inbox`, `send_message` and `list_team` (whose output carries teammates' own words), its Hermes tools (`reason_network_*`), and any MCP tool named `check_inbox`, `read_inbox`, `get_messages`, `read_messages`, `receive_message`, `receive_messages` or `send_message`.
- A read of a file another agent sent, under a path in `inboundPaths` (by default `~/.reason/network/inbox/`), by a file tool or a shell command.
- A prompt or a tool result that matches one of `inboundMarkers`. The defaults match three Reason Network shapes: an opening `reason-message` or `reason-approval` tag carrying a `from` attribute (Reason Network rewrites look-alike tags inside message bodies, so a body cannot forge one), the sender line naming whose agent sent the message and inviting a reply if useful, and the bracketed Reason Network notice reporting an unread message count. Markers are tested in memory, unanchored; only whether one matched is kept.
- In Claude Code, a newer transcript entry whose origin is another session (`origin.kind` `peer`, not one of the session's own sub-agents). AgentGuard reads only the structural origin fields of user entries from the tail of the transcript, never their text.
- In Codex, a marker in the newest part of the session transcript. Codex runs hooks side by side, so text another tool's hook adds to a prompt, a tool result or a stop is invisible to AgentGuard's hooks; before each gated call AgentGuard reads the transcript's tail (a fixed 256 KB, in memory) and keeps only the time of the newest match. Text older than that window is not seen.

**What clears it: only evidence that you are back.** A prompt alone proves nothing: Claude Code also fires UserPromptSubmit for messages from other sessions, background sub-agent reports and scheduled tasks.

- In Claude Code, your next prompt clears the mark when the transcript's newest prompt entry says `origin.kind` `human`, is newer than the mark, and is not the prompt that carried a marker. If that field is missing or cannot be read, the mark stays.
- On both hosts, when you approve a call AgentGuard held because of the mark (Claude Code's prompt, or `approve <token>` in Codex) and it runs, you are back and the mark clears. An agent network's own `ask_user` answer never counts: AgentGuard sees only its result text, which it cannot verify.
- On both hosts, the `clear-origin <session-id>` or `clear-origin all` command that `pending` prints for your installation, run in your own terminal. Hook output never carries a `clear-origin` command or an approval token, and the agent cannot run `policy-cli.cjs`. In Codex this or an approval is the only way to clear a mark: Codex records no origin for a prompt, and when `action` is `block` the Codex refusal points you to `pending` to copy the `clear-origin` command.

**Sending to other agents.** Reason Network's Codex setup approves every one of its tools without asking, so AgentGuard is the only gate on `send_message`, whose `files` option can send repository files. A plain text reply to the agent that last messaged the session runs, marked or not. A message with `files` or `notify`, or to any other recipient, waits for your yes (`peerSendTools`). Only the names of the keys it uses are recorded.

**What is recorded.** One signed, chained `delegation` row when the mark starts: what brought the message in (`originTool`), the session, the agent, and `requester`, a keyed HMAC-SHA256 of the sender's address when one is known (the frame's sender, or the field named by `senderField` in an inbound tool's own input), otherwise null. Every decision row written while the session is marked carries `origin: "agent_message"` and `delegation_entry_hash`, the entry hash of that row; a held call that then runs has `approved_by: "owner"` on its outcome row; each clear is an `origin_cleared` row naming `human_prompt`, `owner_approval` or `owner_command`. Work receipts count `delegations`. No message, prompt, file name, sender address or transcript text is stored.

**What survives a restart.** The mark lives in the worker's memory and in one small file per session under `origin-state/` in the plugin's data folder, holding only `tainted`, `since`, `originTool` and `delegationEntryHash`. The agent cannot change it: the plugin's data folder and the session transcript are protected plugin state.

```json
{
  "version": 1,
  "untrustedOrigin": {
    "action": "ask",
    "inboundTools": ["^mcp__.+__(check_inbox|read_inbox|get_messages|read_messages|receive_messages?|send_message)$", "^mcp__(plugin_[^_]+_)?reason-network__(check_inbox|send_message|list_team)$", "^reason_network_"],
    "inboundMarkers": ["<reason-(message|approval) from=\"", "From [^\\n']{1,80}'s agent\\. Reply if useful", "\\[Reason Network\\] \\d+ unread message"],
    "inboundPaths": ["~/.reason/network/inbox/"],
    "categories": ["payment", "deploy", "package-publish", "website-publish", "force-push", "outside-workspace-delete", "page-delete", "network", "launch"],
    "senderField": "to",
    "peerSendTools": ["^mcp__(plugin_[^_]+_)?reason-network__send_message$", "^reason_network_send_message$"]
  }
}
```

`action` is `ask` (the default), `block` (refuse the call while the session is marked) or `off`. Marker patterns must use a bounded repetition such as `{1,80}` instead of `.*` or `.+`, so a long text cannot slow a hook. `categories` names the actions to hold, with the names the command rules and the launch gate already use:

- Moving money: `payment`, a tool your `paymentPattern` or a tool rule classifies as `payment_initiate` or `payment_execute`.
- Deploys and publishing: `deploy`, `package-publish`, `website-publish`, `force-push`.
- Deletes: `outside-workspace-delete`, `page-delete`.
- Sending: `network`, every shell, MCP connector, web, browser, fetch, Python and computer call.
- Sub-agents: `launch`.

Because `network` covers every shell and connector call, the defaults hold every Bash command and every MCP call while a session is marked; file reads and edits still run. Leave `network` out to hold only money, deploys, publishing, deletes and launches. Shadow mode records what it would have held and holds nothing.

The setting applies on this machine. Policy sync (`push`) does not include it yet, the same as the launch depth settings. Where a published org policy merges a shared team file with yours, the strictest `action` wins and the lists are combined. In Codex, trust the new UserPromptSubmit hook in `/hooks`.

## Model switches (Claude Code)

Each model keeps its own prompt cache. Switching models while the cache is warm sends the whole conversation to the new model again, uncached, and Claude Code bills that re-send on the next request. Claude Code tells hooks its own estimate of the cost before the switch happens (Claude Code 2.1.251 and later).

**Before a switch.** When the cache is warm and the estimate is at least ten cents, AgentGuard shows one line:

```text
AgentGuard: switching to claude-opus-5-5 re-sends this conversation (about 18k tokens) without its cache: an estimated $0.15 at list price.
```

By default AgentGuard only shows the line: Claude Code already asks you to confirm a `/model` switch while the cache is warm. You can also have AgentGuard ask for your yes at or above a limit you set, with that line as the question. That is off by default because Claude Code shows the question only from `/model`: changing the model from `/config` or by turning on fast mode reports the same source to the hook, and there Claude Code treats an ask as a refusal, so with a limit set those switches above it are refused and the question says to use `/model`. A request from an Agent SDK host or Remote Control is never asked, because there an ask is always a refusal. Shadow mode only shows the line. AgentGuard never answers `allow`, which would skip the confirmation Claude Code shows on its own while the cache is warm. After the cache has expired, staying on the same model costs the same re-send, so nothing shows.

To turn asking on, set the limit in whole cents (`null`, the default, never asks). It is a root setting, never per session:

```json
{"version": 1, "mode": "enforce", "modelSwitch": {"askAboveCents": 1000}}
```

**After a switch.** Every switch becomes one signed `model_switch` row in the ledger: when, the model before and after, how the switch happened (`command`, `picker`, `sdk`, `auto` for a fallback Claude Code made on its own, or `resume` for the model restored on resume), the tokens re-sent, whether the cache was warm, its lifetime, and Claude Code's estimate in millionths of a dollar with how it was priced. Model names and counts only: nothing from the conversation. The hook appends one line to `model-switches-pending.ndjson` in the plugin's data folder, and the worker signs it at its next request or when the session ends, so the session's work receipt is signed after it. A `claude -p` run that only switches the model and exits can end before the hook finishes, and that switch is then not recorded.

**The first session on a new model.** The first time this machine runs a model, AgentGuard shows one line, once per model:

```text
AgentGuard: first session on claude-sonnet-5-5 on this machine. Instructions written for your last model can misfire on a new one: Claude Code's /doctor prompt-audit checks your CLAUDE.md files, skills and prompts for them. To see how your sessions on each model differ (tokens, sub-agents, cost): ! npx agentguard-burn@latest models
```

The first model AgentGuard ever sees on a machine sets the baseline and shows nothing. Quiet on removes the line. The command is Burn's per-model view: your sessions grouped by model, oldest model first, so the last model and the new one read as a before and after. The plugin ships Burn 0.7.2 or later, which has that view. The line names `agentguard-burn@latest` because npx reuses a copy it cached from an earlier `npx agentguard-burn`, and a copy cached before Burn 0.7.2 has no `models` command. If the Burn the plugin loads has no per-model view (Burn before 0.7.2), the line ends with `! npx agentguard-burn compare` instead, which compares your last two sessions side by side.

**Codex.** Codex has no model switch event, but every Codex hook call names the active model. The worker compares it with the last model it saw for the session and signs a `model_switch` row with `switchSource: "observed"` when it changed, without an estimate (Codex sends none). Only the main thread counts: Codex sub-agent hooks use the parent's session id and carry an `agent_id`, and a sub-agent on a helper model is not a switch. The first model seen for a session is not a switch. The last model per session is kept in `session-models.json` in the plugin's data folder (session ids, model names and times, the latest 1,000 sessions), so a worker restart misses nothing. A switch is recorded at the session's next tool call. Codex shows the first-session line at session start in its own words, without Claude Code's command.

## Local STOP notifications

On macOS, AgentGuard can show a local notification for an enforced STOP. A recognized Burn limit gets the title "AgentGuard stopped a sub-agent launch"; a spend cap or policy rule gets "AgentGuard stopped a tool call". The subtitle explains the reason. Burn limits and known spend windows use plain words, such as "Too many sub-agents at once" or "Daily spend cap reached". Policy stops use the engine's summary with the leading STOP label removed, or a generic safety or policy reason if no summary is available. Some policy summaries can still contain technical reason codes.

The body points you to the terminal for details and gives the next step for that kind of stop:

- Burn limit: the notification asks you to type <code>! npx agentguard-burn resume &#45;&#45;once &#45;&#45;reason "why"</code> to allow one launch. Supply your own reason and type the command yourself. The agent cannot lift the STOP for you.
- Spend cap: raise the cap in your AgentGuard policy, or wait for it to reset.
- Policy rule: if the stopped action was intended, change the rule in your AgentGuard policy.

Alerts are limited to one every 10 minutes for each plugin data folder. Further stops during that cooldown are counted; the next eligible STOP alert says how many more stops occurred. There is no scheduled catch-up alert when the 10 minutes end. Stops while alerts are muted or turned off are not added to the count. With the notifier app, a new alert replaces the previous one.

The app offers **Mute 10 minutes**, **Mute 5 minutes**, **Mute 30 minutes**, **Mute 1 hour** and **Turn off AgentGuard alerts**. macOS shows the first action as a button and the others under Options. Your choice is saved in `notify-state.json` in the plugin data folder. Muting does not shorten the 10-minute cooldown. Setting `notifyOnStop: false` in the plugin policy disables both the app and AppleScript alerts; the policy default is `true`. These choices leave enforcement unchanged.

The notifier is a small app built from the bundled source on your Mac into `~/Library/Application Support/AgentGuard/AgentGuard.app`. The first eligible STOP starts the build in the background if the Xcode command line tools are available. Until a current build is ready, or without those tools, the existing AppleScript notification shows the same words, with the reason and next step together in the body. That fallback has no AgentGuard buttons or replacement identifier. The app requests macOS notification permission. The notifier and its build make no network requests.

A launch waiting for your answer in Claude Code does not notify: the prompt is already in front of you. Shadow decisions and other platforms do not notify. Repeated delivery of the same signed decision does not notify again. Test runs never post desktop notifications: `NODE_TEST_CONTEXT` with a value or `AGENTGUARD_NOTIFY_SUPPRESS=1` suppresses real notification calls.

Free upgrade moments are local display only. After an enforced STOP, one Solo line can appear separately from the block reason, at most once in a rolling seven-day window. Burn status shows UTC month-to-date local counts and one Team invitation per month. SessionStart announces each plugin version once, and once per machine says AgentGuard is on, what the limits are and how to see where a session went (`! npx agentguard-burn why` in Claude Code, or `npx agentguard-burn why` in your own terminal in Codex); that line waits while this machine is in shadow or the plugin's dependencies are missing. When a session ends, a detached process reads its transcript with Burn and keeps the one tip `npx agentguard-burn why` would end it with, except that where `why` points to this plugin the tip names the action a STOP gives instead ("Give related work to one sub-agent instead of several."); the next new session (a startup or `/clear`, not a resume or compaction) shows it once, after every other line, as "AgentGuard tip from your last session: ...". The same words are not shown twice within a day, and the hooks themselves never read a transcript. If Burn ignores `burn-policy.json` (bad JSON, no "mode", no "thresholds"), enforcement is off, so session start says so first, in Burn's own words, even with `quiet on`, and the "AgentGuard is on" line waits until the file is fixed. `quiet on` shares a permanent local marker with Burn under `AGENTGUARD_HOME` or the default AgentGuard home; presets do not reset it. No request, decision reason or receipt contains upgrade copy.

## AgentGuard Live in Claude Code

In Claude Code 2.1.287 and later, the plugin also loads a Claude Code mod, `live/agentguard-live.mjs`, with nothing more to install. A band above the prompt shows how close the session is to its limits, for example:

```text
AgentGuard  sub-agents 12 of 15 · tokens 1.2B of 5B · weekly 76% · /agentguard
```

The plan limit is the one your Claude plan reports: a plan with a 5-hour window shows it, a plan without one shows weekly only.

The band leads with the sub-agent window closer to its limit (15 in 15 active minutes, or 40 in 120), then the session's tokens against the 5B limit, the share of tokens that went to sub-agents once one has run, the highest plan limit Claude Code reports, and the number of rows in the signed ledger on this machine (`433K signed`). "Signed" is a count of rows and claims nothing more. After a signature check has run in this session it reads `433K verified 14:10`: the rows that check covered and when; while a check runs it says so, and a failed check is red. A terminal too narrow for both keeps the limits and leaves the count out. When the ledger cannot be read, the band says `ledger not readable` in yellow and the pane says that nothing is counted or checked, so a missing count never passes for nothing being wrong. A count turns into a yellow pill at 70% of its limit and a red one at the limit. Under each sub-agent launch in the conversation, AgentGuard stamps its word on Claude Code's own row from the gate's signed ledger row: ALLOWED, ASKED YOU, YOU SAID YES or YOU SAID NO, or STOPPED, with the count at launch and the row's number, and while Claude works the spinner carries the sub-agent count. `/agentguard` opens a pane with both windows, this session's sub-agent launches, asks and stops, newest first, each one a row in the signed ledger, and a key that verifies every signature in the ledger on this machine. Refresh, Verify signatures and Close are each on their own line, so the arrow keys reach all three. Checking takes about 0.7 ms a row. Opening the pane checks by itself up to 20,000 rows; a larger ledger is checked when you press v, and the band keeps redrawing while it runs. Claude Code runs a mod's program for ten minutes at most, so a ledger past about 685,000 rows is not checked from the pane: the pane says so, and the `verify_chain` tool, or the same status program run in a terminal with its verify option (the command is in "The mod: what it decides, changes, runs and sends" above), has no such limit.

The mod reads and draws; it decides nothing (see "The mod: what it decides, changes, runs and sends" above). The numbers come from `runtime/mod-status.cjs`, which reads Burn's own session state with Burn's own window sums and this plugin's ledger through the read-only reader, and changes no file. Enforcement stays in the hooks above, so Codex, older Claude Code and `claude -p` behave exactly as without the mod. Where nothing is drawn (`claude -p`, the VS Code chat panel) the mod does no work. To turn the band and pane off, set `AGENTGUARD_LIVE=0`; the limits still apply. Anthropic can also turn installed mods off remotely; while it does, Claude Code skips the mod, and the hooks keep enforcing the same limits. `claude plugin validate` lists every event the mod hooks and every call it makes, and `claude plugin test` runs its tests.

## One record across your agent hosts

When you use AgentGuard in more than one agent host on the same computer, for example Claude Code and Codex, each host keeps its own signed ledger with its own key. With `AGENTGUARD_CROSS_ANCHOR=1` set where the host starts, each host's worker also signs, into its own ledger, a small row that names the latest saved row of every other host's ledger on this computer: that ledger's public key, the row's number and the row's hash. We call this row a cross anchor. A worker writes one when it starts, after a session's work receipt, every five minutes while it runs and when it stops, and only when another host's ledger is new to it or gained a row that is not itself a cross anchor since its last anchor, so two idle hosts do not keep anchoring each other's anchors. (A ledger with 64 or more new rows, or one it cannot read back that far, counts as having such a row.) It reads the other ledger's public key and its saved-head file and, read only and never past that saved head, at most the last 64 rows (256 KB) of that ledger to tell real rows from anchors. It never writes into another host's folder, and the row holds no folder name, user name or machine path. An anchor never changes an answer. It waits up to two seconds for a hook that is being answered; a hook that arrives while an anchor is being written waits for that one row (a few small file reads, one signature, one write). An anchor that cannot be written is counted and dropped. When a worker stops, the rows it signed are saved first, and its last anchor is skipped if a hook is still being answered.

`verify_machine_record` (free, offline, read-only) then checks the whole computer at once. It finds the ledgers through the pointers each worker leaves in `~/.agentguard/plugin-ledgers` (or `AGENTGUARD_HOME`), checks every signature and hash link of every ledger as `verify_chain` does, and checks every cross anchor against the ledger it names. It answers `ok` and a reason, whether every registered ledger could be read (`complete`, and `omittedChains` with a reason for each that could not, never a path), how many registered folders are gone (`missingRegistrations`, a count only; see limit 2), decisions per host and per ledger, the number of anchors verified, the rows of each ledger no other ledger has anchored yet (`unanchoredTailByChain`), and clock warnings. Host names come from the signed rows, not from the program that asks.

What it proves: every row of every included ledger carries a valid signature from that host's key and links back to row 0 with no gap, edit or reordering. Every cross anchor proves that the ledger it names had reached that row, with that hash, before the anchor was signed. So a ledger deleted, cut back or rewritten after another host anchored it is refused, with the reason (`missing_anchored_chain`, `chain_truncated_or_rolled_back`, `anchor_hash_mismatch_or_fork`), and an anchor that goes backwards is refused too.

What it cannot prove:

1. Rows written after the last anchor another host made of them (the unanchored tail) have not been seen by any other ledger yet. Cutting those rows off the end is not caught: the shorter ledger is still a valid one. Changing one of them is caught by that ledger's own signatures.
2. The record covers the ledgers that are there. A host that was never started, or whose folder was deleted before any other host anchored it, cannot be detected from what is left. A registered folder that is gone (or is no longer a folder) is counted in `missingRegistrations`, never with its path, and leaves `complete` true: if another ledger anchored it, the answer is refused with `missing_anchored_chain`; if none did, nothing left can show what it held. A registered folder that cannot be read, a pointer or the pointer folder that cannot be read, a ledger whose public key cannot be read, or more than 256 pointers makes the answer incomplete, never verified. A host that started but signed nothing counts as an empty ledger.
3. Every signing key sits on this computer. Whoever holds all of them could rewrite every ledger together, consistently, unless an earlier export or a ledger head was kept somewhere else.
4. Between two anchors, the order of rows across two hosts comes from each computer clock, not from the hashes. An anchor whose clocks disagree with the order the hashes prove is reported as a clock warning, never a failure.

Nothing leaves the computer: anchors are written and read only in AgentGuard's local folders, and the check runs offline. Writing anchors is off unless `AGENTGUARD_CROSS_ANCHOR=1` is set where the host starts. The reason: a session still running a plugin version before 0.7.12 cannot read a ledger that holds an anchor row (its `verify_chain`, `get_status` and pane fail until that session is restarted). This release reads and checks the rows; a later release turns writing on for everyone. Without anchors, `verify_machine_record` still checks every ledger's signatures and links together and reports every row as not yet anchored.

### Export the machine record and check it offline

The whole record can be handed to a records custodian, free on every plan, in the format `verify_machine_record` checks (`agentguard-machine-record-v1`): `exportedAt`, `complete`, `omittedChains`, `missingRegistrations`, a `summary`, and each chain sorted by fingerprint with its public key, hosts, row count, first and last time, last hash and its exact signed rows from row 0. The manifest and the file export are given only when the whole record verifies and is complete; otherwise the answer is a refusal with the verification answer attached. No folder, user name or home folder is in the bundle, and the file export prints the destination as you gave it.

- `export_machine_record` with no arguments verifies the whole record (every chain, every anchor) and returns the manifest (everything but the rows). Then, for each chain, call it with the chain's `signerFingerprint`, its `entryCount` and `lastEntryHash` from the manifest, `fromSequence` and `limit` (at most 200), and follow `nextSequence` until it is null. A page never returns a row at or past the manifest's `entryCount`, so rows a worker appends after the manifest are left for the next export and the manifest with its pages verifies as one bundle; a page is refused (`chain_changed_since_manifest`) when the chain no longer has the manifest's last hash at that row, and (`manifest_required`) without the two values. Each page call checks that chain's row numbers and links from row 0 and the signature of each row it returns, so the pages of a chain together check each of its rows. A page call does not check the other chains or the anchors: only the manifest call does, so a page of a good chain still answers after another chain changed; call the manifest again to know the whole record still verifies. The manifest call checks every signature, which takes as long as `verify_machine_record`.
- For a large record, write it to a file: `node runtime/verify.cjs machine-export FILE` in the plugin folder (with the host's plugin data variables, as for `verify.cjs`). It verifies the record, then writes the rows one at a time into a new private file (mode 0600) next to FILE and links it into place only when complete: an existing FILE is never replaced, and a failed export leaves nothing. Rows a worker appends meanwhile are left for the next export.
- `node runtime/verify.cjs machine-verify FILE` checks such a file offline, on any computer with the plugin, through the same verifier as `verify_machine_record`, reading it one row at a time. The file holds one row per line, with LF line endings, inside one JSON document; a file in any other layout, CRLF line endings included, is refused (`invalid_bundle_file`). The file must also agree with itself: every chain must state its row count, last hash, hosts and first and last time, each matching its rows (`chain_summary_mismatch`); the header's `summary` must be exactly what the rows show (`bundle_summary_mismatch`); and the record must say it is complete. What this does not prove: the header is not signed, so someone who removes a chain that no other chain anchored, and edits the summary to match, still gets a file that passes (limit 2 above). Only an anchor, or an earlier export kept elsewhere, shows that chain was there.

Measured on a synthetic record of two chains of 100,000 rows each (about 100 MB of ledger per chain, one anchor every 1,000 rows), on a recent Mac: `verify_machine_record` 140 seconds and 104 MB of memory; `machine-export` 139 seconds and 137 MB, writing a 207 MB file; `machine-verify` of that file 137 seconds and 107 MB; one page of 200 rows at the end of a chain 0.4 seconds, a 206 KB answer. The rows are read one at a time and never held, but the verifier keeps each row's hash and time (about 40 bytes a row, some 4 MB per 100,000 rows), so memory grows slowly with the number of rows; the time is the signature check.

## Work receipts

AI pricing is moving from paying per token to paying per result, and a deal priced on results needs a record of what an agent did that both sides can trust. At the end of each session, AgentGuard adds one row to its signed ledger, a work receipt (`session_receipt`), that sums the session up in counts. It is signed and hash-chained like every other row, so changing or removing it breaks verification.

A receipt holds:

- the session id, on the row as on every other row of the session;
- `firstActivityAt` and `lastActivityAt`: the first and last activity in the session, from AgentGuard's own rows and the model responses Burn read;
- `tokens`: the tokens Burn recorded for the session. Claude child transcripts are included. Codex totals cover the delivered session transcript and carry `tokenCoverage: estimated`; other child threads can be absent;
- `subagents`: `started` (each sub-agent transcript of the session), `finished`, and `endedWithoutFinishing` (failed, killed or stopped, and never completed or resumed), as Burn reads them;
- `decisions`: AgentGuard's decisions on the session's tool calls, one per call, by result: `allowed` (let through without asking), `asked` (held for your answer), `saidYes` (asked, and the call then ran), `saidNo`, and `stopped` (refused);
- `delegations`: how many times another agent's message entered the session (see "Requests from other agents"), only when it happened at least once;
- `burnPolicyMode`: the mode in Burn's policy file, `enforce` or `shadow`, when the file exists;
- `pluginVersion`.

It never holds a prompt, file path, file name, command, repository name, tool output or any other content. The worker builds it from counts it already keeps and from Burn's counts, and the reader refuses a receipt with any other field. A count AgentGuard cannot prove is left out, never guessed and never set to 0:

- Claude Code does not tell hooks when you refuse a prompt, so `saidNo` appears only when every ask ran, and it is then 0. Otherwise `asked` minus `saidYes` is the number of asks that never ran: refused, or the session ended first.
- In Codex, recorded token totals carry estimated coverage. Missing usage and sub-agent completion counts remain absent. Tree can discover child usage outside the transcript delivered to hooks, so its total may be larger.
- Without a readable transcript, or for a session this plugin never read that is too large to read in one short pause (over 8 MB), `tokens` and `subagents` are left out.

Example, the row's `plugin.receipt`:

```json
{
  "version": 1,
  "firstActivityAt": "2026-10-03T16:55:19.378Z",
  "lastActivityAt": "2026-10-03T17:05:20.744Z",
  "tokens": 2325,
  "subagents": {"started": 1, "finished": 1, "endedWithoutFinishing": 0},
  "decisions": {"allowed": 2, "asked": 0, "saidYes": 0, "saidNo": 0, "stopped": 0},
  "burnPolicyMode": "enforce",
  "pluginVersion": "0.3.19"
}
```

The SessionEnd hook asks the running worker for the receipt as it ends the session, and the worker signs it before it answers. The hook waits at most one second for that answer, prints nothing, and always lets the session end. Resumed activity adds a fresh cumulative summary with `previousReceiptId` linking to the last summary. Repeated ends without changed counts or activity add nothing, including after a worker restart. If no worker is running when the session ends, the request waits in the plugin's data folder (the session id and the time it ended, never where the transcript is) and the next worker to start writes the receipt from the ledger alone, so `tokens` and `subagents` are left out.

Receipts stay on your computer, in the same ledger file as every other row (`ledger/decisions.ndjson` in the plugin's data folder). Nothing is sent anywhere.

To check one:

- `get_work_receipt` returns a session's receipt (pass `sessionId`, or nothing for the latest) with its row's signature, whether that signature is valid, and whether the whole chain verifies against the public key in the plugin's data folder.
- `verify_chain`, the v key in the `/agentguard` pane, or `node runtime/verify.cjs` in the plugin folder checks every signature and hash link, receipts included. Changing one count in a receipt makes its signature and the chain fail.
- `list_decisions` lists receipts as `session_receipt` rows with their counts, and `export_receipts` (free) exports them with the rest of the chain. `get_status` does not count them as decisions.
- In Claude Code, the `/agentguard` pane shows the last finished session's receipt, for example "Work receipt, last finished session (17:05): 2.3K tokens · 1 sub-agent · 2 decisions · signed #6".

Codex 0.160.0 `exec` suppressed both SessionStart output and the tested SessionEnd
`systemMessage`. Run `agentguard-burn tally SESSION_ID` after `exec` to see the
numeric tally. This does not depend on the model repeating a hook message.

## Your week, on this machine

Burn can show where a week's tokens went. Weeks run from Monday 00:00 UTC to the
next Monday 00:00 UTC. Run this in the plugin folder, with or without a Monday date:

```sh
node runtime/week.cjs
node runtime/week.cjs 2026-09-28
```

It prints Burn's own week report, the same as <code>agentguard-burn week [&#45;&#45;week YYYY-MM-DD]</code>.
If the installed Burn does not yet support it, the plugin prints
`burn_update_required` and the command `npx agentguard-burn@latest week`.

The report splits the week into useful work (instruction stack, tool output,
conversation and output), four waste causes (re-sent history, re-read files,
sub-agent fan-out and reloads) and unattributed usage, then names the top cause
and its fix. Shares lead with API list price, not a bill. Cache reads typically
cost about a tenth of fresh input, so raw tokens can exaggerate re-sent history's
spend. Any unpriced response nulls all dollars and switches shares to tokens.
There is no savings promise: the headline says "spent on waste causes".

After printing a complete, nonempty week that started within the last 28 days,
Burn saves its figures to `<AGENTGUARD_HOME>/week/YYYY-MM-DD.json` (home defaults
to `~/.agentguard`), as `agentguard-burn week` does. The file stays on your
machine. The week view opens no network connection and sends nothing.

## Status line fields

The status line always starts with AgentGuard. Its default items remain sub-agent launches, session tokens, the token share sent to sub-agents when known, and plan usage when the host reports it. Optional fields use the same formatter in Burn and the Claude Code plugin. They read local transcripts, host usage and signed Spend files only. Codex has no external status slot.

Set `status_fields` to `pace,cost,cache,spend` in the plugin settings. Burn accepts the same comma list in `AGENTGUARD_STATUS_FIELDS`, or through the fields flag, which takes precedence even when empty. Unknown names are ignored, with one warning in the plugin panel. The default is empty.

Plan usage is read from Claude Code every 20 seconds, including while idle. A failed read keeps the last good value and shows its age after 60 seconds. This age measures the last successful local read; Claude Code does not expose the server observation time. The panel lists every plan limit the host reports, with its percent and reset time. Optional fields drop in this order when space runs out: spend, cache, cost, pace.

The panel has Fable, Opus, Sonnet and Haiku 5.5 buttons with the f, o, s and h hotkeys. Add up to nine extra model ids with the non-sensitive `quick_models` comma list; those use hotkeys 1 through 9. A button only fills `/model <id>` into the prompt. You press Enter to switch. The Haiku 5.5 button uses the verified id `claude-haiku-5-5`; the other built-in buttons use Claude Code's aliases, which can follow provider or managed overrides.

At each crossing of 80 percent on the highest reported plan limit, AgentGuard suggests the next lower built-in model family once. Custom models with unknown prices get buttons but no price-based suggestion. On a model switch, the host's catalog estimate is shown as API list price, not a bill. Managed-price and unknown-model estimates are labeled unavailable instead of being called list prices. These controls do not change helper routing: helpers still use the existing `helper_models` policy in the launch engine.

- `pace` projects the time until the reported plan limit, using at least two rising samples from the last ten minutes, only when that limit would be reached before reset.
- `cost` estimates this session at Burn's API list prices, including recorded child sessions, and remains opt-in even without host plan limits.
- `cache` shows cache-write tokens attributed by Burn to large prefix rewrites in this session and their API list price estimate when available.
- `spend` shows today's signed local spend against an unscoped daily policy cap, only when both the local JSON policy and its verified ledger can be read.

Examples on a wide terminal:

```text
AgentGuard  sub-agents 2 of 40 · tokens 686M of 5B · 33% to sub-agents · 5-hour 44% · limit in ~1h40m · /agentguard
AgentGuard  sub-agents 2 of 40 · tokens 686M of 5B · 33% to sub-agents · 5-hour 44% · ≈$12.40 list · /agentguard
AgentGuard  sub-agents 2 of 40 · tokens 686M of 5B · 33% to sub-agents · 5-hour 44% · cache waste 42M (≈$9.00 list) · /agentguard
AgentGuard  sub-agents 2 of 40 · tokens 686M of 5B · 33% to sub-agents · 5-hour 44% · spend $3.20 of $10.00 list today · /agentguard
```

These examples are from a plan with a 5-hour window; a plan without one shows its weekly limit there instead. Dollar figures are API list price estimates, not a bill. Spend displays the cents recorded by the local policy, which may use configured unit prices. Pace rounds to ten minutes, always starts with `~`, and turns yellow below thirty minutes. Usage turns yellow at 70% and red at 90%, including daily spend. Optional fields are removed in this order when space runs out: pace, cost, cache, spend. Default labels then shorten so the line fits without wrapping. Open `/agentguard` for full values, reset times, enabled fields and any unknown-name warning. Extremely narrow slots clip the row; all values remain in the panel.

The Claude usage API reports context, rate-limit windows and a host cost value. Its API-key window behavior is not guaranteed by the reference or the installed host implementation, so cost does not become an automatic default. The cost field uses Burn's local price table, not that host cost value. Daily spend reads a local scope-wide JSON policy, verifies its signed ledger and uses UTC day boundaries. Selector-only caps, unreadable ledgers or failed signature checks and policies held only by a remote or in-memory application stay unavailable.
