---
name: agentguard-verify
description: Verify the AgentGuard signed chain and export a content-free receipt bundle to an operator-authorized location for a records custodian, free on every tier.
---

# AgentGuard verify

Prefer the read-only MCP tools. For `get_status`, include the known host
session ID. Claude Code supplies `${CLAUDE_SESSION_ID}` in this skill; Codex
may supply `CODEX_THREAD_ID`. Do not invent an ID.

1. Call the optional AgentGuard MCP server's `verify_chain` tool with `{}`.
   Report signature and chain failures exactly; never repair or truncate a
   ledger to produce a passing verification. Verification is free.
2. Export is free on every plan, with or without a license, whatever the seat
   state; no license check is needed. A chain that does not verify is never
   exported: report the verification failure instead. Do not reconstruct an
   export through `list_decisions` or direct ledger reads.
3. Call `export_receipts` starting at `fromSequence: 0`. Its read-only response
   is a JSON page with format `agentguard-signed-receipts-v1`, `publicKeyHex`,
   `verified`, `complete`, `entries`, `nextSequence`, `totalEntries`, and
   `lastEntryHash`. Follow `nextSequence` until the complete chain is included.
4. Preserve entry ordering, hashes, signatures, and verification metadata.
   A partial page is not a complete chain export. If the ledger grows during
   export, identify the final included sequence and hash and verify that
   precise exported prefix before describing it as verified.
5. When the user requests a file export, write the returned bundle only to
   their authorized destination. The MCP server does not write files. Do not
   send the bundle to email, chat, storage services, or another person unless
   the user explicitly requested that destination/action.
6. Include the verification public key and advise retaining its fingerprint
   separately through a trusted channel. Never export the signing private
   key, tool inputs, output text, transcripts, or document bodies.

## Local helper when MCP is disabled

Choose the current host's command. Verification and export are free. For an
authorized export, append `export RECEIPTS_FILE`, replacing `RECEIPTS_FILE`
with the operator's destination. The helper writes the signed bundle only
when the chain verifies, and never over an existing file. Neither path
refreshes the license over the network.

### Codex verification

```sh
PLUGIN_ROOT="${PLUGIN_ROOT}" PLUGIN_DATA="${PLUGIN_DATA}" node "${PLUGIN_ROOT}/runtime/verify.cjs"
```

Export needs no session ID: run the command as it is, with or without
`CODEX_THREAD_ID`.

### Claude Code verification

```sh
CLAUDE_PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT}" CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" CLAUDE_SESSION_ID="${CLAUDE_SESSION_ID}" node "${CLAUDE_PLUGIN_ROOT}/runtime/verify.cjs"
```

Claude Code substitutes those exact placeholders when loading this skill.
Bash does not inherit the plugin variables; retain the explicit assignments.
Do not run either host's command with empty or unresolved paths. Identify the
installed plugin root and data directory before an export; export needs no
session.

The bundle can be checked independently with the published Spend SDK's
`verifyChain`. A valid signature proves the records match the retained key;
it does not independently identify the key holder, establish completeness
outside the recorded prefix, or prove a tool outcome was correct. Distinguish
signed fail-open events and missing post-tool outcomes from successful calls.

Report the exported date/sequence range, entry count, last hash, verification
result, destination, and any missing records or unavailable components. If
MCP is disabled or verification cannot run, say so and do not claim success.
