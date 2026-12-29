# Changelog

## 0.7.22 (2026-12-29)

- The spend gate reads more of a tool call. In enforce mode it can stop calls that match a blocking owner rule or a built-in stop.
- In enforce mode AgentGuard holds calls it cannot read. It can also hold shell commands that are too long to check or have substitutions nested too deeply to check. In shadow mode AgentGuard can warn about rule matches. The ledger records the reason when it can be written.

## 0.7.21 (2026-12-28)

If you use AgentGuard in Codex, update.

- Edits made with Codex's own edit tool are checked. Codex passes an edit to hooks under a field name this plugin did not read, so the protection of AgentGuard's and Burn's own files, the rules for secret files (GP009) and system files (GP013) and the page guard (GP020) did not see those edits. Now they do, also when Codex takes the edit out of a shell command.
- A file name in an edit is judged from the folder the edit runs in, in Codex and Claude Code: `hosts` in `/etc`, `config` in `.ssh`, or a link to AgentGuard's policy.
- GP009 lets you edit source files and templates that only sound secret, such as `src/wallet.ts`, `src/wallet/index.ts` and `.env.local.example`. Wallet data, credential stores, `.env` files, `.ssh` and `.aws` stay protected.
- The page guard reads and applies a Codex patch by Codex's own rules, over several files and moves. In Claude Code it follows quotes that differ only in style, Windows line ends, UTF-16 pages and the text editor tool's current insert field.
- The page guard has three seconds for an edit instead of 100 ms, and room for 64 MB of pages instead of 32 files. If it still cannot finish, your GP020 setting (ask, stop or warn) applies to the edit. Before, the edit went through with a notice. A page with a very long unclosed link no longer slows it down.
- Making or deleting an empty `robots.txt`, `_redirects` or other indexing file counts as a change. A page in a remote Codex environment is reported as not checked, instead of being compared with the file of that name on this machine.
- When the worker does not answer, a held page edit also says what it removes.
- After updating in Codex, run the setup command again, start a new session and review `/hooks`.

## 0.7.20 (2026-12-28)

- Sub-agent limits hold when the worker does not answer. The hook counts the launch in Burn's own store, so launches made at the same moment still stop at the limit. Launch depth, a helper over its token budget and a launch that another agent's message asked for are checked too.
- Spending caps and the team's shared caps hold when the worker does not answer. A call that is over a cap by itself, or any call after the team cap is reached, is refused. When only the worker knows the running total, a priced call is put to you: asked in Claude Code, held in Codex. Calls with no price run as before.
- A message to another agent is put to you while the worker does not answer. A message that arrives in that time still marks the session.
- A call with no price is never stopped by a spending cap, with or without the worker. Before, lowering a cap below what was already spent also stopped free calls.
- When the worker finishes a call after the hook has answered it, the hook's answer is the one recorded.
- The usage gate has fifteen seconds in Codex and Claude Code, like the spend gate. An ordinary call does not wait longer than before.
- The hook definitions changed. After updating in Codex, run the setup command again, start a new session and review `/hooks`.

## 0.7.19 (2026-12-28)

- When the worker does not answer, the spend gate also holds calls in a session that another agent's message marked. It reads the mark from this machine.
- In Claude Code, a call that needs your approval is asked in the permission prompt even when the worker does not answer. In Codex it is held.
- The spend gate has fifteen seconds in Codex and Claude Code. It still answers by itself within a few seconds; the rest is room for a machine that is slow to start it.
- The hook definitions changed. After updating in Codex, run the setup command again, start a new session and review `/hooks`.

## 0.7.18 (2026-12-27)

- The spend gate has five seconds in Codex and Claude Code. If the worker takes too long, the gate applies local rules in enforce mode and holds calls that need approval. Shadow mode still only warns. If the policy or the command scan cannot be read, only the default Guard Pack stops apply, in either mode.
- The worker skips expired spend requests and records the answer the hook gave. An approval stays available when the worker skips a request.
- The spend gate waits 1,500 ms for a running worker by default. A saved `hookBudgetMs` of 250 uses that default. Values from 251 to 3,500 set the wait in milliseconds.
- The hook definitions changed. After updating in Codex, run the setup command again, start a new session and review `/hooks`.

## 0.7.17 (2026-12-27)

- Long commands are checked in time that grows with their length, not with its square. A command of 20,000 parts is checked several times faster, and the same holds when the parts sit inside `eval`, `sh -c` or a `$( )` substitution. Decisions are unchanged: the previous and the new check were compared on the repository's command fixtures and on 20,000 generated commands, with identical results.
- Parts of a nested command are queued one at a time. A nested command of more than 65,536 parts is still examined part by part and is also treated as cut short, as before.
- Lockfile dependencies unchanged from 0.7.16.

## 0.7.16 (2026-12-27)

- Codex: the owner commands (`node runtime/policy-cli.cjs pending`, `approve`, `clear-origin`, `show`, `preset`, `push`, and `node runtime/control.cjs stop`) run bare from the installed Codex plugin folder now find Codex's plugin data folder by themselves, using the worker's recorded path spelling when a worker has run there so the command reaches the running worker, or the existing writable Codex data folder otherwise, and say `(found from this installation)` wherever `policy-cli.cjs` names the folder. An explicit `PLUGIN_DATA` or `CLAUDE_PLUGIN_DATA` still wins, managed installs with `PLUGIN_ROOT` set keep the existing fallback folder, and Claude Code layouts never derive a Codex folder and use the Claude Code command prefix when run bare.
- `node runtime/policy-cli.cjs pending` now ends with `Docs: https://agentguard.run/docs/codex#held-calls` on Codex, whether or not anything is held (never on Claude Code), and leaves out the "If your host uses another folder" hint when the folder was found from this installation. `show` ends with `Data folder: <folder> (found from this installation)` in that case. A record left behind by a data folder that no longer exists is not used.
- README and status skill: the Codex install block now uses the paste-ready `cd ~/.codex/plugins/cache/agentguard/agentguard/*/ && node scripts/setup.cjs` command with a note for `CODEX_HOME` and multiple version folders, adds the `codex plugin marketplace upgrade` update steps, notes in the requests-from-other-agents section that bare owner commands in the installed Codex folder find the data folder from 0.7.16 while hold messages still carry `PLUGIN_DATA`, and `skills/agentguard-status/SKILL.md` tells you where to run `node runtime/policy-cli.cjs show`.
- Lockfile dependencies unchanged from 0.7.15.

## 0.7.15 (2026-12-26)

- Setup, hold messages and operator CLI polish:
  - `scripts/setup.cjs` now checks for Node.js 22 or newer before touching disk, stops immediately with a clear note if run inside a Claude Code installation (including installs under a custom `CLAUDE_CONFIG_DIR`), names the exact folder in every folder error, names the likely cause first when npm fails (network, permissions or disk space), adds a note to run outside Codex when run inside a Codex session shell, and prints a managed-install next step in place of `/hooks` when run with a `PLUGIN_DATA` other than Codex's own data folder.
  - Missing-dependencies notices and MCP launchers now carry the exact setup command (including `PLUGIN_DATA` when using a managed or custom data folder), `get_status` checks the plugin folder only for real Codex cache installations (never for Claude Code or an explicit managed `PLUGIN_ROOT`), and the status skill prints `pluginFolder.warning` first when present.
  - Codex startup lines no longer show Claude Code's `!` prefix: the first-run line and preset hint tell you to run the command in your own terminal, and the older-worker notice explains that the old worker stays up for a few minutes after the last old session closes and prints the `control.cjs stop` command to switch immediately.
  - Combined holds and long folder or tool names no longer get their trailing `pending` command cut off (`deny` limit raised to 2000 characters, displayed tool names capped at 80 characters). Allow-once holds (`page-delete` and other website rules) and ask rules use plain wording (explaining `network` as shell and connector calls), approving and running an allow-once hold that was requested while the session was marked records `approved_by: "owner"` and clears the mark (an approval given before the mark lets that one call run and leaves the mark), a refusal caused only by another agent's message no longer starts with the raw `untrusted_origin` word on Codex, and Claude Code block refusals now name what marked the session and point to `pending`.
  - `approve` gives clear next-step messages for bad format, missing or already-used tokens (naming the data folder), already-approved calls and expired calls instead of raw file errors; `pending` shows the cause and per-session `clear-origin` command whenever that session is marked regardless of rule, and notes the five-minute hold expiry when nothing is held; `clear-origin <id>` reports when other sessions are marked in that folder.
  - Dependency validation caches its validated resolver once per process per plugin root and data folder, reducing lockfile and package checks on hook startup. README, policy skill and enterprise installation docs match current 0.7.15 behavior.
- Codex: installing no longer changes the installed plugin folder. Since October 2026 Codex pins hook trust to the contents of that folder and checks them each time a hook runs. The old step, `npm ci` inside the folder, added `node_modules` with two links, and Codex 0.179 then skipped every AgentGuard hook ("failed to fingerprint plugin contents") or refused them ("plugin contents changed; hook approval required"). The new step is `node scripts/setup.cjs` in the installed version folder: it saves the locked dependencies in the plugin data folder, leaves the installed folder as Codex installed it, removes a `node_modules` left there by the old step, and tells you to review `/hooks`. Run it again after every plugin update. `get_status` says when the installed folder holds a `node_modules` folder, a link, or a part it cannot read; it does not compare every file with the release. Claude Code installs are unchanged.
- A held call can be resolved from the text on the screen. Every Codex hold now ends with one command that runs as pasted from any folder in your own terminal: it names this installation's data folder and the full path of its `policy-cli.cjs`. Before, the text said `node runtime/policy-cli.cjs pending`, which failed outside the plugin folder and read the wrong data folder inside it. `pending` names the folder it read, shows how long each call has been held, and prints the exact approve command; for a hold caused by another agent's message it also says what marked the session and prints the command that clears the mark. To decline, do nothing. Hook output never carries the approval token or a clear command.
- An approval lasts five minutes from the moment you approve. Before, the five minutes ran from the hold, so a call approved late could not be retried in time.
- With requests from other agents set to `block`, the Codex refusal no longer says to send your own message (in Codex a prompt never clears the mark); it points to `pending`.
- The README no longer marks a session that reads it: its examples of the default markers are described in words. The same section now says what is held while a session is marked: every shell, connector, web, browser and computer call, as well as calls that move money, deploy, delete or launch sub-agents.
- The rule that keeps the agent off the owner commands also catches a script name split by quotes inside a wrapper command.
- Locked dependencies: Burn 0.7.6 and the Spend SDK 0.22.1 (0.7.14 was locked at Burn 0.7.5 and Spend 0.22.0). This is the lockfile update the 0.7.14 note said would follow; it brings the Spend SDK's faster verification. Because the lockfile changed, run the setup step again after updating (`node scripts/setup.cjs` in Codex; Claude Code installs its dependencies by itself).
- The quick model switch knows Fable 5.2, Opus 5.6 and Sonnet 5.6 by their full names, so a session on one of them gets the cheaper-model suggestion when plan usage reaches 80%. Before, it got none. The four buttons are unchanged.
- Where Burn's walk is used, a command that names Burn and holds a part the walk reads only in part (Burn 0.7.7's `opaque` answer) is an override attempt, and changes the install count switch when it mentions telemetry, as Burn's own hook decides. The walk-path test runs the spellings property and the consent tests in their own test run (they had run nothing of their own under the parent's runner, the recheck's B8) and requires their passing count; read with Burn's walk, a command past 200,000 characters that names Burn gets the cautious answer.
- Where the installed Burn is 0.7.7 or later, the two Burn checks read a shell command with Burn's own walk (`@agentguard-run/burn/shell-walk`): an agent running Burn with `resume`, `shadow` or `calibrate`, and an agent changing Burn's install count switch (`telemetry` with anything but `status`, or a verb the walk cannot read). The final check before Burn 0.7.3 (Nov 27 2026) found the plugin's own reading let the switch change through an invoked alias, a pipe into a shell, `env -S`, a call option written with `=` and a glob verb, and refused text that was only printed (a here string, an array, a function or alias never called, `command -v`, a node one-liner printing a path). Those cases are in `tests/burn-walk-path.test.cjs`, and the existing spellings property and consent tests run again on this path. With an older Burn installed the plugin reads commands as before.

## 0.7.14 (2026-12-05)

- Solo is now Builder: $7 a month, billed $84 a year. The weekly line after a refused action names Builder and points to agentguard.run/pricing with no figure, so a price change on the site never leaves an installed plugin showing an old price. README, the policy skill and the directory documents give the new name and price, say existing Solo keys keep working as Builder keys, and name Enterprise (custom price). No code path, license check or tier id changes: the tier is still `solo`.
- Runs Burn `^0.7.5` and the Spend SDK `^0.22.0`, locked at 0.22.0. The Spend SDK 0.22.1 verification speed-up comes in a later release that updates the lockfile.

## 0.7.13 (2026-12-05)

- License: free at any call volume for individuals and for organizations of up to ten people, and anyone may verify an exported record without fee. A commercial license (a paid plan that covers your users counts) is needed above ten people, or to run it as a service for others, redistribute, sublicense, host publicly or republish. The plugin's license covers Burn when Burn is used through the plugin; Burn's own license text with the same terms ships with Burn's next release. This replaces the 10,000 enforcement calls a month threshold.
- New free, read-only MCP tool `export_machine_record`: every host ledger on this computer as one bundle in the format `verify_machine_record` checks (`agentguard-machine-record-v1`: each chain's key, hosts, row count, first and last time, last hash and its exact signed rows from 0, plus a summary). Called with no arguments it verifies the whole record and returns the manifest; called with a chain's fingerprint and the manifest's `entryCount` and `lastEntryHash` for it, it returns that chain's rows in pages of up to 200, never past the manifest's row count, each row's number and link checked from row 0, each returned row's signature checked and the manifest's last hash confirmed (a page does not check the other chains or the anchors; the manifest call does). A manifest call on a record that does not verify or is incomplete is refused, with the verification answer. For a large record, `node runtime/verify.cjs machine-export FILE` writes the whole bundle to a new private file one row at a time (never over an existing file, nothing left on failure), and `node runtime/verify.cjs machine-verify FILE` checks such a file offline through the same verifier as `verify_machine_record`, reading it a row at a time; it also refuses a file whose chain headers or summary do not match its rows. The header is not signed, so a chain no other chain anchored can still be removed with the summary edited to match. No folder, user name or home folder is in the file, and the file export prints the destination as given.
- Reader first: a future `chain_retired` control row is read by every tool and never counted as a decision; nothing writes one yet.
- Receipt export is free on every plan. `export_receipts` and `node runtime/verify.cjs export FILE` no longer read the license: no key, a key that cannot be checked, an expired key and `seat_limit` all export. Everything else is unchanged: a chain that does not verify is still refused, pages and the bundle format are the same, and nothing is written by the MCP tool. The `sessionId` argument is still accepted and ignored. The weekly Solo line after a refused action no longer offers export and shows the live price ($8 a month billed yearly). README, the verify and policy skills and the directory documents now give the live prices (Solo $96 a year, shown as $8 a month, billed yearly only; Team $19.90 per seat per month or $199 per seat per year, three seats minimum) and say paid plans add policy sync, the dashboard, email support, org policy and team management.
- Runs Burn `^0.7.5`.

## 0.7.12 (2026-12-05)

- One record across your agent hosts (see the README section of that name). With `AGENTGUARD_CROSS_ANCHOR=1`, each host's worker signs a cross anchor into its own ledger: the public key, row number and hash of every other AgentGuard host ledger's last saved row on this computer (Claude Code and Codex, for example). It reads the other ledger's public key and saved-head file and, read only and never past that saved head, at most its last 64 rows to tell real rows from anchors; it writes only into its own ledger, and the row holds no path or user name. It is written at start, after a session's work receipt, every five minutes and at stop, only when another ledger gained a row that is not itself an anchor (so two idle hosts stop once each has anchored the other), and never on a tool call's reply path; a failure is counted, never part of a decision. At stop the signed rows are saved first and the last anchor is skipped while a hook is being answered. It is off unless that variable is `1`: a session still running a plugin before this version cannot read a ledger that holds an anchor row until it restarts, so this release reads the rows and a later one turns writing on.
- New free, read-only MCP tool `verify_machine_record`: checks every host ledger on this computer together, every signature and link as `verify_chain` does, and every cross anchor against the ledger it names, so a ledger deleted, cut back or rewritten after another host anchored it is refused. It reports per-host and per-ledger counts, anchors verified, rows not yet anchored, clock warnings, whether every registered ledger could be read, and how many registered folders are gone (a count only: a folder another ledger anchored is refused by that anchor, one nobody anchored proves nothing either way). More than 256 pointers make the answer incomplete. `verify_chain` and `export_receipts` are unchanged.
- Fixes found while building it, each shown failing first: rows signed from callers the worker does not wait for (a benchmark consent, the clear-origin command) could take the same row number as a hook decision, and the later one was refused; every signed row now goes through one queue. `public-key.hex` was rewritten in place at every worker start, so a reader at that moment could see an empty file; it is now written only when missing or different, whole, by a rename. `get_status` counted a benchmark consent row as a decision; it no longer does, nor a cross anchor. The optional v1 receipt journal never records a cross anchor.
- Runs Burn `^0.7.5`.

## 0.7.11 (2026-12-04)

- Memory watch, fixes from an outside review of 0.7.10 (each reproduced before it was fixed). A Stop now names one process by an id of its own, so it cannot reach another program that later holds the same process number and name. A helper that is the parent of another agent session is never stopped, and a Claude or Codex session started with unusual node options is recognised. A stop is accepted only for what the fresh list shows (twelve entries, sampled within 90 seconds). The shown script name no longer takes a loader's value or a word after an empty argument for the script. The pane drops a list older than 90 seconds and disarms a Stop line when a read fails; an unreadable size is not republished; "growing" is said only of growth measured in the last few samples; one load seen across missed samples is not growth. The list is written off the worker's reply path. When the worker does not confirm a stop, the answer is "not known", not "nothing was sent". Sizes are decimal gigabytes, as on the band.
- `runtime/growth-stop.cjs` now takes the listing's id and the shown name: `growth-stop.cjs <id> <name>`.
- Runs Burn `^0.7.5`.

## 0.7.10 (2026-12-04)

- Memory held under your agent sessions (see the README section of that name). While a session is open the worker watches the processes started under your Claude Code and Codex sessions. One whose memory climbs for two straight minutes is named once in a desktop notice (macOS), in red on the band and in the `/agentguard` pane; a large steady one is listed in the pane only, while the computer is short of memory. Each has a Stop line in the pane: two presses send that one process an ordinary quit request, once, after the worker has checked it is still the program you were shown. Nothing is stopped automatically and nothing stronger is ever sent. Only the program and, where certain, its script name are shown; arguments never leave the worker. `AGENTGUARD_GROWTH_WATCH=0` turns it off. Free on every plan.
- New program `runtime/growth-stop.cjs <process number> <name>`: the pane's Stop line runs it, and you can run it yourself. It can name only a process on the list.
- When there is no safe cache folder for the machine reading (a full disk, or a shared temporary folder others can rewrite), the status program still reads memory, swap and disk, without a cache, so the low-disk part is not lost when it matters most. A shared temporary folder is used only if it has the sticky bit.
- The README says the band shows the plan limits your Claude plan reports: a plan with a 5-hour window shows it, a plan without one shows weekly only.
- Runs Burn `^0.7.4`.

## 0.7.9 (2026-12-04)

- The status band shows this machine: `N% memory free` always (macOS and Linux), `swap N GB` when swap is heavy, and `disk N GB free` first when free disk is low. Memory turns yellow at 15% available and red at 10%. The reading comes from Burn 0.7.3 (`readStatusMachine`); the plugin rebuilds it from checked values before the band draws it, and shows nothing extra where the installed Burn is older.
- Reading status still changes nothing in the plugin's data or in Burn's home: the reading's five-second cache lives in this user's own private folder under the temporary folder.
- Display only: nothing here denies a launch, signals a process or deletes a file. Free on every plan.
- Runs Burn `^0.7.3`.

## 0.7.8 (2026-11-26)

- The check that keeps an agent from lifting a Burn STOP reads a command that names the Burn package with a version, a tag or a range the same as the bare name. It reads it that way however the name and the verb are quoted, whichever launcher and flags come first, and whether the command is a line, a list of words or a string carried inside another command.
- Each test run generates 2,000 command shapes and checks every one with `resume`, `shadow` and `calibrate` (6,000 spellings, all refused), and 2,000 more with other Burn verbs, which are not refused and get the answer the plain spelling gets.

## 0.7.7 (2026-11-25)

- Fixed: 0.7.5 answered the burn gate in time for a session that is slow to read, and then read the session at once, on top of the same call's spend gate, which timed out behind the read. With calls sixteen seconds apart, as in the real session it was built for, the spend gate was allowed unchecked 9 times in 14. The 0.7.5 measurement used calls 0.3 seconds apart, where that happened once in 60, and missed it.
- A session's read after an answer now waits for a quiet moment: two seconds with no call arriving at the worker. A call is two gates at once and then its receipt, answered one after the other, so the read no longer sits on top of any of them. A session whose calls never pause is still read: a read is not put off for more than thirty seconds.
- The longest gap between two reads of one session is two minutes, where it was fifteen seconds. The gap is 25 times what the last read took, so that reading takes at most about a twenty-fifth of the worker's time; a fifteen second limit broke that for a session whose read takes over half a second. Between launches such a session's count on the band can be that far behind. A launch is still decided on counts read before its answer.
- Measured with real hooks and a real worker on a scratch session with 363 sub-agent transcripts and about 70,000 turns: calls sixteen seconds apart, 0 of 14 allowed unchecked on either gate (9 of 14 on the spend gate before); calls 0.3 seconds apart, 0 of 60; the same token count to the token in both.

## 0.7.6 (2026-11-25)

- Burn 0.7.2 (was 0.7.1). The dependency range is `@agentguard-run/burn ^0.7.2` and the lockfile resolves Burn 0.7.2 from the npm registry. No other locked package changed.
- The first-session line now ends with `! npx agentguard-burn@latest models`, Burn's per-model view, where it ended with `! npx agentguard-burn compare` while the plugin shipped Burn 0.7.1. Since 0.7.0 the plugin names `models` when the Burn it loads has `modelsReport`, and Burn 0.7.2 has it. Both hosts' lines end that way.
- The line asks for `agentguard-burn@latest` because a copy npx cached from an earlier `npx agentguard-burn` keeps its old Burn, and a Burn before 0.7.2 answers `models` with its help. The `compare` ending, shown only when the loaded Burn has no per-model view, is unchanged.
- Burn 0.7.2 prices Claude Fable 5.2 (`claude-fable-5-2`) in its API list price table: $8 input, $10 five-minute and $16 one-hour cache writes, $0.20 cache hits and $40 output per million tokens. Burn 0.7.1 returned no price for that model.
- The lockfile changed. In Codex and ChatGPT Work, run `npm ci` in the plugin folder again after updating, as after any changed lockfile: the plugin refuses a dependency set that does not match its lockfile.

## 0.7.5 (2026-11-25)

- Fixed: in a long session with many sub-agents, a large share of calls were allowed unchecked on a worker timeout. On every call the worker read the session for Burn (its tokens, its sub-agents and Burn's pace notes) before it answered, and that read costs time in proportion to the session: 455 to 735 ms a call for a session with 363 sub-agents and about 70,000 turns, against the quarter of a second a hook waits. Both gates of a call queue behind the read, so the spend gate's rules went unchecked too. Seen on a real machine: about 4 in 10 gate calls of one such session.
- An ordinary call in a session that has become slow to read (a read over 40 ms, or transcripts over 8 MB that this worker has not read yet) is now answered first and the session is read afterwards, no sooner after the last read than 25 times what that read took (at least one second, at most fifteen), one session at a time. A session that is quick to read is read before every answer, as before.
- A sub-agent launch is still decided on counts read before its answer, in every session. Its hooks now wait up to 1.5 seconds for a running worker, the wait a cold start already had, where they waited a quarter of a second.
- The worker no longer copies its whole reading position for a session on every call, or writes it to disk on every call. It is written the first time, then after 1,000 events or ten seconds, and when the worker stops. A worker that dies reads the last stretch again, and the gateway ignores what it has already counted.
- Measured with real hooks and a real worker on a scratch session of that shape, 60 calls: before, all 60 were allowed unchecked on both gates, and the launch too; after, 1 of 60, a median hook time of 58 to 85 ms, the launch decided in 547 ms, and the same token count to the token.
- What changes for a slow session: between launches its token count and Burn's notes can be up to fifteen seconds behind; a note Burn finds is given with the session's next answer; a failed read is reported at the session's next call, as a failed read always was.
- Known limit: a read still occupies the worker for as long as it takes (about half a second for the session above, every ten to fifteen seconds), so a call that arrives in the first part of a read can still time out: 1 in 60 measured. Making a read cost the same whatever the session's size is work in Burn itself.
- Sessions opened before this version keep the short launch wait until they are restarted. The rest takes effect as soon as this version's worker is the one deciding.

## 0.7.4 (2026-11-25)

- Fixed: every time a worker started, calls were allowed unchecked until it had checked every signature in the ledger, about 0.75 ms a row. On a 2,000 row ledger that was 1.7 seconds, longer than a call waits, so the first call of a session was allowed unchecked; on 30,000 rows it was 23 seconds; on a 434,000 row ledger about six minutes. A worker now works out every row's hash again and follows every link before it answers, and checks the signatures of the newest 32 rows: about 20 microseconds a row: 0.3 seconds on 2,000 rows and 0.8 seconds on 30,000, with the first call checked on both, and 9 seconds on a 434,000 row, 748 MB ledger, where the calls made in those seconds are still allowed unchecked and recorded.
- What that start still guarantees: a row whose content was changed no longer matches its own hash, a hash changed to match no longer matches the link in the next row, and so on to the newest row, whose signature cannot be made without the key. So a ledger with changed content still never gets a worker. 1,000 generated ledgers, each with up to two changes, are checked against the signing library: the worker accepts exactly the ledgers the library accepts.
- Every other signature is still checked, with the signing library's own check, in the background straight after the start, giving way to waiting calls. A bad signature stops the worker and leaves a note beside the ledger; every later start then runs the full check first and refuses that ledger, as every start did before, until the ledger is put right. What changed for a ledger whose only fault is a damaged signature on an old row: the worker runs for the time the background check takes, then stops, where before it never started.
- New: Switch in the /agentguard pane (press w), offered only while an older worker is the one deciding on the machine. One worker serves the whole machine and outlives an update, so until now the only way to get this version's worker was to close every session that had started the old one. On your press the old worker finishes its writes and stops, and this version's worker takes over for every open session, at this session's next prompt or tool call. Hooks of older versions in sessions still open go on being answered by the new worker.
- What the switch never does: it never runs by itself (it takes your press, or the same request program run from a shell; the program only leaves a request, valid for fifteen minutes, in the worker's private folder, and like the existing stop command it is not kept from an agent); it never stops a worker of this version or a newer one; it never signals a process (the old worker is asked through its mailbox, the way `node runtime/control.cjs stop` asks, and is left running if it does not answer or does not stop); and it gives up after three tries if a session on an older version keeps starting its own worker, saying so in the pane.
- A session that starts while an older worker is deciding is told so in one line, with the way to switch.
- Known limit: while a worker starts, calls are allowed unchecked and recorded as such afterwards. That time is now seconds on a very large ledger and well under a call's wait on an ordinary one, and the pane says how long before you press Switch. A session on an older plugin version keeps its older hooks until it is restarted; only the worker changes.

## 0.7.3 (2026-11-25)

- Fixed: a newer hook could make an older worker sign a field that is never meant to be signed, and every reader then refused the ledger. One worker serves the whole machine and keeps running while any session that uses it is open, so after an update a 0.6.0 to 0.7.2 hook can be talking to a worker from before 0.6.0. That worker signs every field it is handed, including the three a hook works out only for the decision (the categories a command falls in, the evidence that another agent's message entered the session, the model a Codex call named). Seen on a real machine: one such row, and the band, the pane, `verify_chain` and the export all answered that the ledger could not be read. From this version a hook sends those three beside the part of the message a worker signs, never inside it, so no worker of any version can sign them, and a failure line kept for later never holds them either. The worker reads them from either place.
- The rows already signed that way stay in the chain, so the readers now read them. Each of the three fields is held to values that cannot carry text: lower-case category names, digests, whole numbers, flags and short identifiers, at most three levels deep. Anything else under those names is refused as before, any other unknown field is refused as before, and no tool returns these fields.
- The band says `ledger not readable` in yellow, and the pane says that nothing is counted or checked, when the status program cannot read the ledger. Before, the count vanished and the pane's ledger line was missing, with no word about why, and pressing v did nothing visible.
- The pane's three actions (Refresh, Verify signatures, Close) are each on their own line. In one row, the arrow keys reached only the first.
- The worker announces its version, and the pane has a yellow `Worker:` line when an older worker is still the one deciding on the machine. This version takes over when the sessions that started the old worker are closed.
- Known limit: while an older worker is deciding, the checks added since its version do not run for any session, new ones included. This release makes that visible; it does not replace a running worker.

## 0.7.2 (2026-11-25)

- The band says how many rows are in the signed ledger on this machine: `433K signed`, before the `/agentguard` hint. "Signed" is a count and claims nothing more. After a signature check has run in the session the band reads `433K verified 14:10` (the rows that check covered, and when), it says `checking signatures` while one runs, and a failed check is red. A narrow terminal keeps the limits and leaves the count out.
- Fixed before it reached a busy machine: with the size limit gone in 0.7.1, the status program behind the band read the whole ledger five times on every redraw. On a 430,000 row ledger that took 21 seconds, against a 15 second limit and a redraw every 20 seconds, for every open session. It now reads the newest rows from the end of the file: 0.13 seconds on the same ledger, the same for any size. The row count is the last row's sequence plus one; nothing in this read checks the chain or says it did.
- The signature check no longer shares the 15 second limit of a plain read or holds up the band. It gets four times its expected time, at least a minute and at most the ten minutes Claude Code allows a mod's program. Opening the pane checks by itself up to 20,000 rows; a larger ledger is checked when you press v. A ledger past about 685,000 rows cannot finish inside ten minutes, so the pane does not start it and names the two ways that have no time limit (`verify_chain`, or the status program run in a terminal with its verify option).
- A plain read never turns into a claim: the band and pane say verified only for a check this session ran, and a check that could not run is shown as not finished, never as verified.
- The pane's work receipt line looks for the last receipt among the newest 32 MB of the ledger (about 27,000 rows), not the whole file.

## 0.7.1 (2026-11-25)

- The ledger readers have no size limit. Through 0.7.0, `get_status`, `list_decisions`, `verify_chain`, `get_work_receipt`, `export_receipts`, the status pane and `attest` loaded the whole ledger and refused a file above 64 MB or 100,000 rows. The hooks kept signing past that point, so on a busy machine every one of them stopped answering for good. They now read the ledger in one pass with one row in memory at a time. The signed format and the writer are unchanged, and an existing ledger needs nothing done to it.
- Every row is still read: a line that cannot be decoded or parsed fails the whole read, so a damaged ledger is never reported as a shorter valid one. A single line longer than 8 MiB is not a row and fails the read.
- A read is the snapshot taken when the file is opened. A row the worker appends during the read is outside it and is no longer an error; a file that is cut or replaced during the read is. Attestation stays strict: any change before the signature and nothing is signed.
- The chain is checked row by row with the signing library's own three checks (sequence, link, signature). 1,000 generated damaged, reordered and cut chains get the same answer as the library's whole-chain check.
- An export checks the chain in the same pass that collects the page, so the rows returned are rows that were verified.
- A reader failure now names itself to the caller (for example "Ledger contains malformed JSON." or "Ledger changed while reading; retry."). Nothing from the file is quoted, and any other error stays behind the general message.
- Checking every signature takes time that grows with the ledger: see the README. No result is cached.
- A test that read the real clock against a fixed fixture date had been failing since Nov 8 2026; it now dates its row from the clock.

## 0.7.0 (2026-11-13)

- Model switches in Claude Code (2.1.251 and later). Before a switch while the prompt cache is warm, one line shows what re-sending the conversation to the new model costs, from Claude Code's own estimate (shown from ten cents). Asking is opt-in: at or above `modelSwitch.askAboveCents` (off by default, `null`), the hook answers `ask` from `/model` and the picker, never for an Agent SDK or Remote Control request and never in shadow, because Claude Code treats an ask from `/config` or fast mode as a refusal. The PreModelSwitch hook has a ten-second timeout, since Claude Code blocks a switch whose hook times out. It never answers `allow` or `deny`. After every switch, including automatic fallbacks and the model restored on resume, the worker signs one `model_switch` ledger row: time, model before and after, source, tokens re-sent, cache state and lifetime, and the estimate in millionths of a dollar. A switch counts as session activity, so a fresh work receipt follows it. The first session on a model this machine has not run shows one line pointing at Claude Code's `/doctor prompt-audit` and `agentguard-burn compare`; the first model ever seen sets the baseline silently. New: `hooks/model-switch.cjs`, `runtime/model-switch.cjs`. The read-only reader accepts the new row fields.
- Codex model switches. Codex has no switch event but names the active model on every hook call. The worker compares the main thread's model with the last one seen for the session and signs a `model_switch` row with `switchSource: "observed"` (no estimate) when it changed; sub-agent calls (which carry `agent_id` and the parent's session id) and a session's first model are not switches. The last model per session is kept in `session-models.json` (latest 1,000 sessions), so a worker restart misses nothing. The model never reaches a row. Codex shows the first-session line at session start in its own words. Codex hooks files are unchanged.
- The first-session line ends with `! npx agentguard-burn models` (Burn's per-model view) when the shipped Burn has `modelsReport`, else with `compare`.
- Still runs Burn 0.7.1, so the line names `compare` for now. Burn 0.7.2 (the `models` view and the Claude Fable 5.2 price) ships to npm separately, and a plugin release that moves to it follows.

## 0.6.2 (2026-11-02)

- Remove the optional Team daily counts upload and the optional Team weekly waste upload, both off by default. The plugin no longer contacts either address. Gone with them: `runtime/counts-sync.cjs` and its `on`, `off`, `status`, `sync` and `waste` commands, the `AGENTGUARD_TEAM_COUNTS` and `AGENTGUARD_TEAM_WASTE` flags, the worker's daily and weekly upload scheduling, the weekly upload contract (`runtime/week-figures.cjs`) and the command guards for the sharing settings files. Settings files left by earlier versions (`team-counts.json`, `team-waste.json`, `waste-share.json`) are no longer read.
- The local week view moves to `node runtime/week.cjs [YYYY-MM-DD]`. It prints and saves Burn's own week report, the same as `agentguard-burn week`, and sends nothing.
- The README lists every network destination in one table, with when it is contacted and what is sent: license validation, seats, shared policy, Team caps reserve and release, and AgentGuard Score only when you ask. A new FAQ entry tells Claude desktop app users what to do before November 30, 2026.

## 0.6.1 (2026-10-29)

- Burn 0.7.1: the copies of a recorded run are painted on the brand ramp, and the locked dependencies move to `ajv` 8.18.0 and `fast-uri` 3.1.9.
- Team counts one seat per person. Enter the member ID the license owner reads from the dashboard's Members panel (`set member <ID>` through the policy skill, the `member_id` plugin option in Claude Code, or `AGENTGUARD_MEMBER_ID`), and every machine and session that sends it shares one seat. The seat heartbeat carries `member_id` for Team keys only; Solo and Free send exactly what they sent before. Status shows `seatUnit`, `memberStatus` and `memberMachines`, never the ID, which stays out of receipts, the ledger and logs like the key. A person refused because every seat is taken selects shadow with `seat_limit` and tries again at the next heartbeat.
- Team shared caps. The owner publishes `teamCaps` (tokens and priced tool calls per UTC day and month) with the org policy; the worker reserves allowance blocks from `POST /api/team/reserve` in the background, gates every call against its cached block, debits tokens as Burn records them and `unitCostCents` for priced calls, and returns unused allowance with `POST /api/team/release` at session end, at the UTC day change, when the caps change and when it stops. A reached cap refuses calls and launches with `team_cap_reached` in enforce and records them in shadow until the window resets. When agentguard.run cannot be reached, the plugin keeps working on its cached allowance, then fails open with one signed `team_caps_unavailable` row and asks again at most once a minute; local caps still apply. `get_status` reports the cached allowance as `teamCaps`. Hooks never make these requests. See docs/TEAM_CAPS_CONTRACT.md.
- The org policy contract module gains `teamCaps`, `distributedEnvelope` and `teamCapsSha256` from the site's copy while keeping the plugin's newer rules (GP015 to GP020, page guard, `allowOnce`, the payment match). A Solo push never uploads `teamCaps`.

## 0.6.0 (2026-10-28)

- Burn 0.7.0: `agentguard-burn install` sets up every agent host on the machine from one command (plan first, then its yes flag).
- Requests from other agents are untrusted. Once another agent's message enters a session (an agent inbox tool such as Reason Network's, a file another agent sent, a Reason Network frame or notice in a prompt or a tool result, a Claude Code transcript entry from another session, or a marker another hook added to a Codex transcript), calls that move money, deploy, publish, delete, send or launch sub-agents wait for the owner: Claude Code asks in its own permission prompt, Codex holds the call for `policy-cli approve`. Only evidence that the owner is back clears the mark: in Claude Code a prompt the transcript records as the owner's, on both hosts an approved held call that runs, or `policy-cli clear-origin`. A new UserPromptSubmit hook tests prompts in memory and never stores them. Configure it with the `untrustedOrigin` policy block (`ask` by default, `block` or `off`).
- An agent network's own send (Reason Network's `send_message`) runs as a plain reply to the agent that last messaged the session; with files, a notification or another recipient it waits for the owner. An `ask_user` answer never counts as the owner's approval.
- Each mark starts with a signed, chained `delegation` row (what brought the message in, a keyed digest of the sender's address when known, the session and agent), and each clear is an `origin_cleared` row. Decision rows written while marked link to the delegation with `origin` and `delegation_entry_hash`; a held call that then runs records `approved_by: "owner"`. Work receipts count `delegations`. No message content is stored. The session transcript is now protected plugin state.
- Decision rows carry a keyed input digest (`inputDigest`, HMAC-SHA256 under a local key in `digest-key.hex`, 0600, that hooks create and the agent cannot read) in place of an unkeyed SHA-256 of the tool input, which a short input lets anyone recover by guessing. Older rows keep `inputSha256` and still verify; approval tickets bind to the keyed digest, and `pending` shows it.
- Add the `payment` command match: a shell command that can move money, today `stripe pay` with its yes flag or with no review flag (a dry run, JSON or agent review run stays allowed). The careful and strict presets ask before it, and requests from other agents hold it as money. The default `paymentPattern` also covers refunds, payouts, finalized invoices, dispute updates and subscription cancellations, and no longer classifies read-only list, retrieve, get and search tools as payments.

## 0.5.0 (2026-10-18)

- The band and the pane count down to Claude Code's auto-compaction point: "28% to auto-compact" after the token figure, yellow at 30% of context left and red at 10%, from Claude Code's own figures (the session usage read with the summary breakdown, once per two minutes; nothing is shown when the host reports no compaction point or auto-compaction is off). At 10% left, one toast and one native notification say so, armed again once a compaction has brought the context back down. Display only: nothing is decided or blocked.
- A session past its token ceiling no longer reads "tokens 24B of 5B". The band says "tokens 24B, past the 5B limit: sub-agents wait for your yes" ("past the 5B limit" beside "watching only" in shadow mode), and the pane explains the same, in English, Spanish and Portuguese.
- Add Free offline AgentGuard Verified attestations for 7 or 30 days, current policy limits, content-free counts, whole-ledger verification, Ed25519 signing with the existing local key, an offline verify command and a reusable pure verifier. Map "attest my agent" through the policy skill.
- Add separate local weekly sharing choices: off, team totals only, or a per-seat top waste cause. Both sharing choices upload the same signed weekly figures under a hashed seat id (tokens and list-price dollars by cause, no text); the choice decides what the manager view may show for the seat, and it never shows a seat's shares, tokens or dollars. Only previously viewed Burn figures can be uploaded, with signed content-free payloads, strict arithmetic and the shared pinned receipt signer.
- Send a signed removal request immediately when weekly sharing turns off, and retry failed removals in the worker. Add local week viewing and keep daily sync results unchanged.
- Add the website preset: careful limits, approval before deploys and package publishing, and shell page deletion blocks with operator one-use approval.
- Add opt-in page guard GP020 for edit and write tools, with human removal lists, canonical and indexing checks, configurable internal link thresholds, content-free counts, bounded scans and file-state-bound Codex approvals.
- Measure the website preset through real warm hooks, including a 2 MB page, with a 250 ms budget regression.
- Stop credential directory and private key uploads through more file transfer tools. Allow project template copies into environment files while keeping other credential writes and uploads guarded.
- Add GP015 through GP019 for secret sends, disk wipes, system authentication changes, database wipes and recursive home or server-data deletion. Recognize downloaded process substitutions and allow read-only policy inspection.
- Add model buttons that fill the prompt, one suggestion per plan-limit crossing and an observational model-switch cache price notice.
- Refresh host plan usage every 20 seconds, retain readings on error, label stale readings and list all reported limits in the panel.
- Add optional pace, API list cost, prefix rewrite and daily Spend status fields with a shared formatter, width fitting, panel details and localized Burn labels.

## 0.4.0 - 2026-10-06

New in 0.4.0:

- Add opt-in launch depth with the Copies ask before launching copies preset,
  host lineage, native Claude Code permission requests and signed depth records.
- Route selected helper launches through Spend's token budget downgrade policy,
  preserving keep types and recording the requested and selected models.
- Recognize Codex 0.160 collaboration launch hooks and its cumulative usage
  record through Burn as the sole usage owner. Document missing lineage and role limitations.
- Sign fresh linked summaries after resumed activity and ingest standalone Burn
  admissions only after checking their signatures, call IDs, chain and head.
- Run optional Team daily count sync in the detached worker after durable
  receipts, combining opted-in host directories under one machine lock.
- The session tip after a finished session can lead with that session's verified tally.
- `npm test` and `npm run test:claude` run through a launcher that gives every
  test and spawned worker a fresh temporary AgentGuard home with notifications
  suppressed, and fails the run if the real `~/.agentguard` changed.
- Depend on Spend 0.21.0 and Burn 0.4.0.

Also in 0.4.0, the changes made for the review by Anthropic's plugin directory
in 0.3.20 and 0.3.21 (details under those versions below):

- The mod (AgentGuard Live) lives in its own folder, `live/agentguard-live.mjs`,
  named by `live/agentguard-live.json`, which `.claude-plugin/plugin.json` loads
  with its `hooks` field. `hooks/hooks.json` holds only command hooks, and
  nothing else in the plugin points at the `live` folder. The mod is unchanged
  by the 0.4.0 features: depth limits and helper routing live in the hooks.
- The mod's one permission hook (`tool.check` on Task and Agent launches)
  refreshes the counts and then returns `next(e)`; it and `classic.SessionStart`
  pass the event on unchanged if anything in them fails. A launch's stamp comes
  only from the gate's signed ledger row.
- In Claude Code, a paid license key can be set as the sensitive plugin option
  `license_key`, which comes before `AGENTGUARD_LICENSE_KEY` and the key saved by
  activation. It is also the key the optional Team counts upload uses.
- `assets/logo.svg` is a plain SVG and is the manifest icon.
- The public plugin does not ship `scripts/sync-public.sh`, nor the two 0.4.0
  maintainer scripts `scripts/canary-launch-policy.cjs` (it drives the `claude`
  and `codex` command lines) and `scripts/stage-branch-spend.cjs` (it works only
  inside the source repository). Nothing in the plugin runs them; they stay in
  the source repository.
- README: "What this plugin runs, sends and decides" now also covers the 0.4.0
  additions: the optional Team daily counts upload behind its flag, the depth
  limit's ask or deny, and helper model routing, which changes only the `model`
  field of a launch it routes.

## 0.3.21 - 2026-10-06

Changes for the review by Anthropic's plugin directory.

- The public plugin no longer ships `scripts/sync-public.sh`. It is the maintainers' tool for copying a reviewed release into this repository, it writes the plugin's files including the mod, and nothing in the plugin runs it. It stays in the source repository.

## 0.3.20 - 2026-10-06

Changes for the review by Anthropic's plugin directory.

- The mod's one permission hook (`tool.check` on Task and Agent launches) now refreshes the counts first and then returns Claude Code's decision with `return next(e)`, so its code shows that the permission decision always stays with Claude Code and you. Its `classic.SessionStart` hook and this one also pass the event on unchanged if anything in them fails.
- The stamp under a sub-agent launch now comes only from the gate's signed ledger row. A launch with no signed row (for example while the ledger cannot be read) gets no stamp, where before it showed Claude Code's own decision.
- The mod moved from `hooks/agentguard-live.mjs` to its own folder, `live/agentguard-live.mjs`, named by `live/agentguard-live.json`, which `.claude-plugin/plugin.json` loads with its `hooks` field. `hooks/hooks.json` now holds only the settings hooks. Nothing else in the plugin points at the `live` folder. Codex is unchanged.
- In Claude Code, a paid license key can now be set as the plugin option `license_key`, which Claude Code keeps in the system credential store and hands to the hooks and the MCP server. It comes before `AGENTGUARD_LICENSE_KEY` and the key saved by activation, which keep working as before.
- `assets/logo.svg` is now a plain SVG (the fill is written on the shape, with no style block), and `.claude-plugin/plugin.json` names it as the directory icon.
- README: a new section, "What this plugin runs, sends and decides", lists every network request with its destination, every program the plugin runs and why, what each hook decides and changes, and what the mod runs and sends (nothing). It links to agentguard.run for docs and pricing.

## 0.3.19 - 2026-10-05

- macOS STOP notifications now name what was stopped: a sub-agent launch for a recognized Burn limit, or a tool call for a spend cap or policy rule. Burn limits and known spend windows have reasons in plain words; policy stops use the engine's summary, which can still contain technical reason codes. The body gives the next step: the person types Burn's resume command for one launch with a reason, raises a spend cap or waits for its reset, or changes the policy rule if the action was intended.
- Alerts are limited to one every 10 minutes per plugin data folder. Stops suppressed by that cooldown are counted in the next eligible STOP alert. There is no scheduled catch-up alert, and stops while muted or turned off are not counted. The notifier app replaces its previous alert instead of stacking another.
- The app offers Mute 10 minutes, Mute 5 minutes, Mute 30 minutes, Mute 1 hour and Turn off AgentGuard alerts. macOS puts the actions after the first under Options. The choice is saved in `notify-state.json` in the plugin data folder. Muting leaves the 10-minute cooldown in place. `notifyOnStop: false` still disables both notification paths; notification settings do not change enforcement.
- The small notifier app is built from bundled source on the person's Mac into `~/Library/Application Support/AgentGuard/AgentGuard.app`. The first eligible STOP starts a background build when the Xcode command line tools are available. Until a current build is ready, or without the tools, AppleScript shows the same words with the reason and next step together, without the app's buttons or replacement identifier. The app requests macOS notification permission. The notifier and its build make no network requests.
- Test runs no longer post desktop notifications or write into the real `~/.agentguard`. `NODE_TEST_CONTEXT` with a value or `AGENTGUARD_NOTIFY_SUPPRESS=1` suppresses real notification calls, and the suite gives tests and their subprocesses temporary homes and plugin data folders.

## 0.3.18 - 2026-10-03

- Work receipts. At the end of each session, AgentGuard adds one signed, hash-chained row to its ledger that sums the session up in counts only: first and last activity time, the tokens Burn recorded, sub-agents started, finished and ended without finishing, AgentGuard's decisions by result (allowed, asked, said yes, said no, stopped), Burn's policy mode and the plugin version. No prompts, paths, commands or other content, and a count that cannot be proved is left out, never guessed. One receipt per session, kept on your computer. See "Work receipts" in the README.
- New read-only MCP tool `get_work_receipt`: a session's receipt (the latest by default) with its signature and the chain status. `verify_chain`, `list_decisions` and `export_receipts` cover receipts, the reader refuses a receipt with any field outside its schema, and `get_status` does not count receipts as decisions.
- The `/agentguard` pane shows the last finished session's receipt.
- SessionEnd asks the running worker for the receipt as it ends the session and waits at most one second. With no worker running, the request waits for the next worker, which writes the receipt from the ledger alone. Codex runs the same hook; its receipts leave out tokens and sub-agent counts for now.

## 0.3.17 - 2026-10-02

- AgentGuard Live in color: AgentGuard's name is a teal pill in the band, and a sub-agent count turns into a yellow pill near its limit and a red one at it.
- Under each sub-agent launch in the conversation, AgentGuard stamps its word on Claude Code's own row: ALLOWED, ASKED YOU, YOU SAID YES or YOU SAID NO, or STOPPED, with the sub-agent count at launch and the number of its signed ledger row. Rows of other tools are left as Claude Code draws them.
- While Claude works, the spinner carries the sub-agent count, for example "Thinking · sub-agents 9/15…".
- The /agentguard pane shows each launch, ask and stop as the same pills, with its ledger row number.
- Runs Burn 0.3.27 (the plugin now depends on `@agentguard-run/burn ^0.3.27`). When AgentGuard asks before the next sub-agent launch, the question now also says how many of this session's sub-agents ended without finishing and how many tokens they used, next to what the finished ones averaged. Burn also reads a session file over 256 MB in pieces, so a very long session no longer stops it.

## 0.3.16 - 2026-10-02

- AgentGuard Live, for Claude Code 2.1.287 and later: the plugin now ships a Claude Code mod, so there is nothing more to install. A band above the prompt shows how close the session is to its sub-agent limits (15 in 15 active minutes, 40 in 120) and its 5B token limit, the share of tokens that went to sub-agents, and your plan limit, for example "AgentGuard  sub-agents 12 of 15 · tokens 1.2B of 5B · weekly 76% · /agentguard". A count turns yellow at 70% of its limit and red at the limit.
- `/agentguard` opens a pane with this session's sub-agent launches, asks and stops, newest first, each a row in AgentGuard's signed ledger, and a key that verifies every signature on this machine.
- The mod reads the numbers the gates decide on, with Burn's own window sums, and decides nothing itself: enforcement stays in the plugin's hooks, so Codex, older Claude Code and `claude -p` behave as before, and where nothing is drawn the mod does no work. `AGENTGUARD_LIVE=0` turns the band and pane off.
- Verification and the MCP tools now read every kind of row the gates write in Claude Code: a launch with its permission mode, an asked launch, the Burn policy seeded by the first enforced launch, and an agent's attempt to lift a STOP. Any other field is still refused.

## 0.3.15 - 2026-09-27

- Runs Burn 0.3.21 (the plugin now depends on `@agentguard-run/burn ^0.3.21`).
- In Claude Code, the tokens your sub-agents use now count toward "Session so far" and toward the session's token limit (5B by default), as they do in Burn's own hook. Before, only the main conversation counted: a session Burn put at 4.0M tokens showed 102K here, so the 5B limit came later than it should.
- The plugin reads each sub-agent's transcript beside the session's own, each from where it stopped last time, so a later tool call reads only new lines. A worker that restarts picks up where the last one stopped.
- When a STOP holds a launch for your yes, or refuses it, the prompt and the box now end with Burn's line about the session's finished sub-agents, word for word as Burn prints it, for example: "The 3 sub-agents that finished in this session averaged 1.3M tokens each ($1.70 at API prices, not a bill). This one could differ."
- When a session ends, the plugin keeps the one tip `npx agentguard-burn why` would end it with, and the next new session shows it once, for example: "AgentGuard tip from your last session: sub-agents used 48.9% of this session's tokens. Give related work to one sub-agent instead of several." Where `why` would point you to this plugin, which you already run, the tip names that action instead, the one a STOP shows for too many sub-agents. A separate process reads the transcript after the session ends (with its sub-agents in Claude Code, the rollout in Codex), so ending or starting a session waits for nothing: session start reads one small file. The tip shows only when there is one, only in a new session (a startup or `/clear`, not a resume or a compaction), after every other startup line, and never the same words twice within a day. `quiet on` hides it.
- If Burn ignores your `burn-policy.json` because of a mistake (bad JSON, no "mode", no "thresholds"), it falls back to defaults that only watch, so enforcement is off. Session start now says so first, in Burn's words, even with `quiet on`, for example: "AgentGuard ignored ~/.agentguard/burn-policy.json: it has no "mode". Using the defaults, which only watch. Add "mode": "enforce" to turn limits back on." The "AgentGuard is on" line waits until the file is fixed.
- The sub-agent counting is for Claude Code; the tip and the policy line work in Claude Code and Codex.
- Known limit: the tips use `why`'s words, which are written for Claude Code, so after a Codex session a tip can say "Claude" or name `/compact` and `/clear`.

## 0.3.14 - 2026-09-27

- Runs Burn 0.3.20 (the plugin now depends on `@agentguard-run/burn ^0.3.20`). `npx agentguard-burn calendar` shows tokens per day for every Claude Code and Codex session on this machine, and `npx agentguard-burn why` now ends with the one change that matters most for that session.
- Burn's help and version flags work: `npx agentguard-burn help` prints the help and `npx agentguard-burn -v` prints the version, and both exit cleanly.
- A new social card, which says AgentGuard asks before runaway sub-agents start.

## 0.3.13 - 2026-09-27

- Claude Code installs the plugin's dependencies by itself, so installing there is now just the two `claude plugin` commands. If AgentGuard says its dependencies are missing, run `npm ci` in the plugin folder it names. Codex and ChatGPT Work still need `npm ci` after installing.
- When the plugin's dependencies are missing, session start says "AgentGuard can't start: its dependencies are missing." and names the plugin folder to run `npm ci` in. The once-per-machine lines wait until the dependencies are installed.
- The README now opens with what AgentGuard does, how to install it in each app and what it sends over the network, and its Burn commands use the short `npx agentguard-burn` name.
- The first time AgentGuard starts on a machine, the "AgentGuard is on" line now comes first, ahead of the longer preset command, and says "Your sessions stay on this machine."
- The plugin and package descriptions are now plain language, and the author and developer name are AgentGuard.
- The package no longer ships a video file. The AgentGuard Burn clip is at agentguard.run/burn.

## 0.3.12 - 2026-09-27

- A fresh install now enforces the sub-agent limits. Burn's own first-run default is shadow, so a machine with no Burn policy file recorded every STOP and refused none. When the plugin enforces and `burn-policy.json` is missing from the AgentGuard home, it writes Burn's shipped policy there in enforce mode, once, before the first spawn it gates (file 0600, directory 0700), and records that in its signed ledger. An existing policy file is never changed: if you chose shadow, you keep shadow.
- In Claude Code's default, accept edits, auto and plan modes, a launch past a limit now waits for your yes in Claude Code's own permission prompt. The prompt names the one limit that fired and the session so far; Claude Code shows it to you, not to Claude. Say no and nothing starts. Bypass permissions, don't ask, print mode and Codex refuse with the STOP box, and `"stopStyle": "deny"` in `burn-policy.json` refuses everywhere. The signed decision records that it asked and in which permission mode.
- The STOP box is Burn 0.3.19's: the limit that fired with its real number and window, the session so far, what to do, and how to continue once with `npx agentguard-burn resume` and your reason, typed with `!` in front in Claude Code or run in a terminal for Codex. It works on a plugin-only install, which never puts `agentguard-burn` on your PATH. The box keeps its lines instead of being folded into one line and cut short.
- The agent cannot lift a STOP itself. While Burn enforces, an agent shell command that runs Burn's `resume`, `shadow` or `calibrate` in any form, or names `override.json` or `burn-policy.json` in the AgentGuard home, is refused, and so is a file tool writing either file. The agent is told to ask you. Your own `!` command never passes through a hook. The command text stays in the hook; the ledger records only which kind of attempt it was.
- After you override a STOP, the line that follows names the limit it passed. It used to quote the first finding in the list, which could be a different limit.
- Session start: the preset hint is a command you can paste, with this installation's absolute paths. Once per machine, a line says AgentGuard is on, lists the limits and shows `! npx agentguard-burn why`; it respects quiet and waits while the machine is in shadow.
- Depends on `@agentguard-run/burn ^0.3.19` (was ^0.2.3). The lockfile lists Burn's optional native canvas package for every platform; npm installs the one for your machine, and the dependency check accepts the others as absent.
- The macOS STOP notification ends with the override command the box prints. `npx agentguard-burn` is Burn's short unscoped launcher on npm: it works on a plugin-only install, and it has no "@" for X to turn into a mention when you quote it.

## 0.3.11 - 2026-09-24

- The weekly line after a refused action on a free machine now says Free stays enforced there and points at Solo (the same policy on up to three machines, signed receipts export) instead of Team, and says how to dismiss it.

## 0.3.10 - 2026-09-24

- One yes, then it just happens: when the user asks for the full visual report, the score tool opens it in the default browser the moment the score is ready, through the platform opener with the report address as a single argument. Only on request, only on the consented origin, never on a failure; AGENTGUARD_NO_BROWSER=1 turns it off and a Linux session without a display never tries.
- The terminal keeps the summary; the browser carries the full report.

## 0.3.9 - 2026-09-24

- After an AgentGuard Score, the skill offers to open the full visual report in the browser (score ring, breakdown bars, every fix) at the agentguard.run report address, and opens nothing unless asked.
- The report question says what the link shows and where it is stored; the probe-mode note no longer points at a page that does not exist.

## 0.3.8 - 2026-09-24

- AgentGuard Score names its real destination. `agent_score_questions` returns `serviceOrigin`, the validated origin the answers would go to (https only, no credentials, path, query or fragment; https://agentguard.run unless `AGENTGUARD_SCORE_URL` is set), the consent wording in the skill names that origin, and an unusable `AGENTGUARD_SCORE_URL` makes `agent_score` refuse with `invalid_origin` instead of falling back.
- A hosted report link is a separate choice. `agent_score` takes `createShare` (default false), forwards it in the request, and returns `shareUrl` only when the user asked for a link and it is on the consented origin.
- The request refuses redirects, sends no credentials or referrer, reads at most 64 KB of response, and keeps one timeout across the request and the body read. A result is accepted only when it is complete and well formed (ok, an integer score from 0 to 100, a known tier, integer breakdown values, well-typed factors, parseable dates); anything else is `service_error` with no result to display. `assessmentType`, `questionnaireVersion` and `rubricVersion` pass through when present.
- Failure semantics: a network failure reports that no usable result was received and the service may have processed the request, and the tool never retries on its own. "Nothing was sent" is said only for refusals before any request (origin, consent, answers). Every refused or failed score call is returned as an MCP tool error with its structured reason, and a missing consent produces a score-specific message.
- Privacy wording: local policy enforcement and decision records stay on your machine; AgentGuard Score is the only MCP tool that makes a hosted request; paid licensing, seat renewal and optional policy sync are separate network features; score requests do not include your local policy, decision ledger or signing key.
- `get_status` reports `displayPreferences.quiet`, and the status skill never mentions the score when quiet is on or unknown. The free invitation is once per install and waits for a session start with nothing else to say. Version announcements are keyed by version.
- The questionnaire asks about four controls in plain words (an accountable human, where the money sits, limits the agent cannot change, a log the agent cannot edit), the wallet options cover custodial accounts, multi-sig, virtual cards and card-issuing APIs, bank accounts, personal wallets and none yet, and every question must be answered before anything is sent. The plugin collects no email address.
- The directory submission pack names the shipped version and all four skills.

## 0.3.7 - 2026-09-24

- Add AgentGuard Score to the plugin: a new `agentguard-score` skill and two MCP tools. `agent_score_questions` returns the five-question payment-readiness questionnaire offline; `agent_score` sends the answers, with the user's explicit consent, to the hosted AgentGuard Score service and returns the score, tier, category breakdown, factors with recommendations and a share link.
- `agent_score` is the only tool in the package that transmits anything off the machine. It refuses without `consent: true`, refuses answers outside the published questions and options before any request, reads no ledger, policy or key, writes nothing, and returns an error object rather than an estimated score when the service cannot be reached.
- Tool annotations mark `agent_score` open-world and non-idempotent; the other five tools keep their offline read-only annotations.

## 0.3.6 - 2026-09-23

- Add local policy presets, validated CLI customization, plain-language status and a once-only setup hint on both hosts.
- Add the optional inbox-reset-codes guard and strict approval for network-capable tools, with native Claude prompts and an operator-approved single call on Codex.
- Add Solo personal policy push and pull using the existing Team contract, hash, endpoint and refresh cadence. Sync state lives in one status file for the hook and the worker: a refused push touches nothing, a failed upload selects the local policy on both sides, and a pushed personal policy can only tighten Guard Pack rules.
- Add a weekly Free STOP invitation outside block reasons, one announcement per plugin version, and permanent quiet dismissal shared with the local Burn monthly summary.
- Held Codex calls are approved only from the operator's own terminal: a new policy-cli pending command lists them, the approval token is never shown to the model, and the show and explain helpers stay usable under strict only in their exact packaged form.
- A built-in STOP on every host covers tool calls that reach the plugin's own data directory, the Burn home or the hook IPC directory, and policy-cli commands that change policy or approvals.
- Command rules keep working when a command cannot be fully parsed: pattern rules run on the raw text, built-in matches use a conservative fallback, and the scan is recorded as scan_incomplete.
- Command patterns are validated as linear (no backreferences, nested quantifiers or quantified alternations) and the scanned text is capped, so a pattern can never take a hook past its budget.
- Built-in command matches cover more ordinary spellings: force-push flag clusters and the mirror flag, timeout, nohup, exec, time, xargs and eval prefixes, cd with a tilde or HOME, the env and sudo change-directory options, subshells, pushd, find with delete, unlink, rmdir, vercel with a path, vc, bunx vercel, firebase deploy, npm run deploy, bun publish and gh release create.
- Burn joins unsigned gateway decisions to their plugin mirror once and carries the monthly Team line on the summary so a JSON status prints what it consumed.
- Preserve failed-license fallbacks, paid receipt export and Team authority. Hooks and the policy CLI remain offline.
- Benchmark mode applies only with the operator's signed consent for the run (policy-cli benchmark on <run-id> writes one signed ledger row; the hook verifies it and falls through to normal enforcement otherwise). The environment switch alone never weakens Enforce.
- hookBudgetMs is validated at 250 ms or more and floored in the warm deadline, so a policy file cannot make every hook time out and fail open.
- A policy the worker cannot read keeps a definite built-in STOP as a stop; a block already decided survives a ledger append failure (the row is kept beside the ledger); MCP move, copy and rename tools count as writes for the plugin-state stop.
- Org policy refresh: a 204 after a ready snapshot withdraws to shadow with a reason instead of unbinding; an older version with a different hash and a published_at from the future are refused.
- The command-rule validator refuses a repeated group whose inner quantifier can consume its own separator (the (?:.*,)* family), and keeps ordinary idioms valid.
- Guard pack scanner: reserved words and wrapper commands on one line no longer hide the command; command substitutions and backticks stay inside their word and are scanned as nested commands, including inside double quotes and as arguments to a shell, eval or interpreter (the installer one-liner shape is GP001); here-strings feeding a shell are scanned; ANSI-C quoting is decoded; a carriage return stays in a word so CRLF heredocs close; nested shell bodies held in a literal variable resolve; long inputs are bounded and linear.
- GP002 resolves variable-built delete targets (HOME, PWD, pwd, mktemp, literals assigned earlier in the command); an unknown expansion is read both as a path component and as nothing, so a bare variable stops while a deep literal suffix is allowed; a wildcard confined to a generated build or cache directory, or over a generated-artifact extension, is cleanup.
- GP009 treats credentials.<code extension> as source and .env.example, .env.sample, .env.template and .env.dist as templates; every other env and credential file stays protected.
- GP010 requires a token boundary before a secret shape (sk- inside task-rest is an identifier) and ignores documented placeholders (EXAMPLE keys, runs of one character); realistic tokens anywhere still stop.
- GP014 treats a local path or an editable install as a local source; owner/repo shorthand is a GitHub source for the npm family only.
- Editor tools (str_replace_editor, str_replace_based_edit_tool and any tool named ...editor or ...edit_tool) are write tools; their view command is a read.
- Evals tooling (scripts/evals, never shipped in the package): the round-two harness, a release mapping in the replay, 236 red-team probes and a metamorphic suite as regression tests, and a freeze manifest at evals/manifest-round2.json.

## 0.3.5 - 2026-09-22

- Parse shell heredoc delimiters and bodies while scanning the surrounding commands, including nested shell calls.
- Retain local guard rule enforcement when incomplete parsing recovers a match. Clean command and patch data remain allowed.
- Add heredoc regression cases and measure decisions against pinned public Next.js eval transcripts.

## 0.3.4 - 2026-09-22

- On an enforced STOP on macOS, post a local notification with the rule ids and the resume command (policy flag notifyOnStop, default true; no-op elsewhere; never network). The notifier is detached so the hook never waits on it; AGENTGUARD_NOTIFY_SUPPRESS=1 silences it for tests and rehearsals.
- Team licenses carry the Stripe seat quantity: three or more seats, validated, cached and registered as paid seats.

## 0.3.2

## 0.3.3 - 2026-09-21

- Free Enforce follows the local policy on one machine with no account or key.
- Solo adds up to three machines, dashboard, receipts export and email support.
- Failed configured keys, seat denials and refresh failures retain shadow fallback and their reasons. Paid export and Team org policy gates remain.
- Update both hosts, status guidance and the Codex compatibility build for the new ladder.


- Add 14 built-in local guard rules across seven categories. Raw arguments stay in hook memory; signed records contain rule IDs and applied modes. Free/shadow warns, paid enforce stops, and only org/team policy can authorize downgrades.
- Measure hook overhead locally with scripts/measure-overhead.cjs; the result is written to docs/overhead.json for the site.

## 0.3.1

- Fetch the organization policy published in the dashboard through the detached worker and merge it as the root layer above team and local policy files; org enforce cannot be loosened locally.
- Report the loaded org policy hash in the seat heartbeat so admins can see which seats run the current policy. Heartbeats carry only license, machine, process and policy-hash identifiers.
- Revoked seats select shadow with seat_revoked at the next heartbeat; restoring a seat takes effect on a successful heartbeat.
- Team licenses cover ten seats.

## 0.3.0

- Add Claude Code packaging and host metadata to the shared runtime, signed decisions and status.
- Record failed Claude Code tools, preserve native permission prompts on allowed calls, and defer spawn accounting when a standalone Burn hook owns the call.
- Keep the Codex repository and package names, compatibility installation, license split and existing signed chains.

## 0.2.2

- Add directory review metadata, reproducible positive and negative cases, and public policy links. MCP status omits private worker fingerprints while preserving license and seat evidence.

- Count live seats across machines in the shared license KV store, with a fifteen minute active window and twenty four hour key expiry.
- Renew each live session every five minutes from the worker. Hook processes never send heartbeats, and heartbeat failures never change the current mode.
- Report seats used, the limit, storage and verification state through status and MCP. Memory fallback counts are marked unverified.
- Retain the startup seat limit check and a stable machine plus session process identity. Stop renewal on SessionEnd or host exit, with an activity lease when the host cannot be identified.

## 0.2.1

- Reply after signing and writing each plugin ledger row, then sync asynchronously and reconcile unconfirmed tails with signed integrity events on restart.
- Raise the warm response budget to 250 ms and accept `hookBudgetMs`, capped at 1900 ms below the host timeout; preserve the 1500 ms cold budget.
- Keep the Burn gateway inside that budget because its public API combines decisions, reservations and receipt writes.
- Report fail-open counts, rates and causes over the last hour and since worker start, with a warning above 5 percent.
- Reject every unexpected fail-open in normal hook tests and add isolated warm probes with delayed disk operations.

## 0.2.0

- Keep free sessions in signed shadow mode and license paid enforcement, team policies, and receipt export.
- Resolve licenses outside tool hooks with a two second deadline, cached offline grace, and existing seat metering.
- Report license tier, seats, expiry, effective mode, and shadow reasons in status tools.
- Replace local socket IPC with private files while retaining bounded fail-open hooks and signed recovery events.

## 0.1.1

- Adapt allowed hook responses to Codex 0.154 without changing signed decisions.
- Refresh the plugin version so existing installs can receive the compatibility fix.

## 0.1.0

- Preserve explicitly provisioned registry dependencies across Codex cache refreshes.

- Add public standalone distribution, portable packaging tests, and a reviewed sync workflow.
- Require the published Spend 0.20 series for actor attribution and per-agent cap selectors.

- Add local Codex and ChatGPT Work tool policy hooks, Burn delegation, signed content-free records, read-only MCP inspection, and operator skills.
