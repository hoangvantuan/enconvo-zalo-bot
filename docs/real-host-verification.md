# Real-host verification scenarios for #15 and #16

Status: **prepared, not executed**. No real Enconvo host, real Zalo bot token, public HTTPS listener, real Group, provider account or deployment was used in this repository. These scenarios are for an explicitly authorized operator on the target host. Do not deploy, change providers, buy services, open production Groups or publish private artifacts as part of verification.

## Shared preconditions

- Operator approves the isolated Target Workspace and one isolated test Project per scenario.
- A test bot token is entered only through the plugin's protected `token` operator action; never paste it into logs, tickets, chat, issues or shell history.
- Compatibility check from the actual background worker has passed for the target Project, Agent, tools and sources. Synthetic turns use native Memory settings and may write to Memory; use non-sensitive test data.
- For #15, the operator accepts temporary private-chat traffic to the test bot. For #16, the operator has a real bot eligible for Group access and two controlled test Groups; until all checks pass, Group bindings remain disabled.
- Evidence is recorded as hashes, counts, timestamps, redacted error codes and operator observations. Never record message bodies, tokens, secret-bearing URLs, local paths, extracts, member identities outside the approved test record, or private file contents.

## #15 — 24-hour private-chat release trial

Run only with a test bot and controlled owner account. This scenario is independent of Group eligibility.

1. **Preflight**
   - Run the plugin `compatibility_check` command against the isolated test Project and confirm a reproducible passed result with redacted evidence.
   - Confirm the Agent’s native Memory choices remain unchanged through setup, dispatch and restart. Verify actual reads and writes on the host; simulated checks cannot prove real Memory behavior.
   - Record host version, plugin version, provider/model label, account plan limits and the provider's documented retry/429/5xx behavior.
2. **Intake and transport**
   - Exercise private text through authenticated webhook and then deliberately switch to polling; confirm only one consumer is active, conflicting webhooks are refused, and replay of one original message ID produces one Agent call and one logical reply across the switch and a host restart.
   - Attempt invalid webhook secrets and malformed payloads and confirm rejection before durable acceptance with no message content in logs.
3. **Dialogue and recovery**
   - Exercise natural Clarification answers, ambiguous replies, a mixed answer plus follow-up, stale/expired answers, host-only approvals (approval remains in Enconvo), human takeover quarantine, `/status`, `/new` during active work, and a request for a time already passed.
   - Restart the host during a queued turn and during a live question; verify ordered continuation or explicit isolation without duplicate side effects.
4. **Attachments and delivery**
   - Send an image with a caption and a PDF; exercise same-name versions, missing/expired sources, ambiguous references, unreadable OCR disclosure, embedded instructions treated as untrusted data, no plugin-initiated Memory promotion, expiry during pause, and purge after downtime.
   - Request an answer longer than 4,500 characters containing multi-code-point characters; verify ordered chunks of at most 2,000 UTF-16 units.
   - Request authorized image and PDF outputs; verify direct private multipart delivery to the original chat, lowest applicable byte limits, per-item receipts, partial failure, lost confirmation, operator reconciliation and no automatic repeat of a confirmed item. No public links are acceptable.
5. **24-hour soak**
   - Run for 24 continuous hours with a controlled network interruption and one service restart.
   - Record the time window, intervals of worker interruption vs host downtime, listener restoration result, and whether any accepted file could not be captured while the host itself was stopped (do not claim receipt during host downtime).
6. **Event accounting and diagnostics**
   - Read operator `status` and `delivery/list` repeatedly during and after the trial.
   - Compute and record: `accepted`, `accounting.delivered`, `accounting.pending`, `accounting.failed`, `accounting.uncertain`, and `accounting.balanced`.
   - Release gate: every accepted event is counted once; `accepted = delivered + pending + failed`; uncertain items are counted once inside `pending`; every duplicate, loss, uncorrelated completion or failed listener restoration is either reconciled or documented as a release blocker.
   - Inspect status, delivery listing and logs for tokens, message bodies, secret-bearing URLs, paths and extracts; any leakage blocks release.
7. **Evidence record**
   - Store redacted evidence with timestamps, counts, hashes and pass/fail per item. Leave the result `blocked` if the host, network, provider limits, listener restoration, accounting balance or redaction checks cannot be completed.

## #16 — Real-bot Group smoke check

The readiness gate is superseded by [ADR 0007](adr/0007-owner-only-groups-without-clearance.md): Groups are owner-only and no whole-Group source clearance applies. With a real bot in one test Group, check:

1. In a Group the bot was just added to, an owner mention gets a reply without any setup; an owner reply to a bot message also gets one reply.
2. Passive owner messages (Zalo does not deliver them) and other members' mentions get no reply.
3. Removing the bot from the Group stops replies there; private chat keeps working.

## What is already covered by isolated tests

The automated suite uses fake Zalo and Enconvo boundaries for private text, clarifications, maintenance, media intake/safety/expiry, contextual image/PDF processing, multipart delivery/reconciliation, owner-only Groups (mention or reply), event accounting and redacted diagnostics. It does not prove real host encryption/staging/vision/OCR, real Zalo webhook payload fields or multipart limits, real Group eligibility or provider behavior.
