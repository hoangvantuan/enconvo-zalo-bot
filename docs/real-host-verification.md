# Real-host verification scenarios for #15 and #16

Status: **prepared, not executed**. No real Enconvo host, real Zalo bot token, public HTTPS listener, real Group, provider account or deployment was used in this repository. These scenarios are for an explicitly authorized operator on the target host. Do not deploy, change providers, buy services, open production Groups or publish private artifacts as part of verification.

## Shared preconditions

- Operator approves the isolated Target Workspace and one isolated test Project per scenario.
- A test bot token is entered only through the plugin's protected `token` operator action; never paste it into logs, tickets, chat, issues or shell history.
- Compatibility check from the actual background worker has passed for the target Project, Agent, tools, sources and Memory policy (both controls off, or native Project read-only `enable_memory=true`, `memory_scope=none`, `memory_write=false`).
- For #15, the operator accepts temporary private-chat traffic to the test bot. For #16, the operator has a real bot eligible for Group access and two controlled test Groups; until all checks pass, Group bindings remain disabled.
- Evidence is recorded as hashes, counts, timestamps, redacted error codes and operator observations. Never record message bodies, tokens, secret-bearing URLs, local paths, extracts, member identities outside the approved test record, or private file contents.

## #15 — 24-hour private-chat release trial

Run only with a test bot and controlled owner account. This scenario is independent of Group eligibility.

1. **Preflight**
   - Run the plugin `compatibility_check` command against the isolated test Project and confirm a reproducible passed result with redacted evidence.
   - Confirm the Agent uses either both Memory controls off or native Project read-only Memory (`enable_memory=true`, `memory_scope=none`, `memory_write=false`); observe the bound Agent turns on the real host to confirm reads stay within the Project and writes stay off, because fake-host checks do not prove runtime Memory behavior.
   - Record host version, plugin version, provider/model label, account plan limits and the provider's documented retry/429/5xx behavior.
2. **Intake and transport**
   - Exercise private text through authenticated webhook and then deliberately switch to polling; confirm only one consumer is active, conflicting webhooks are refused, and replay of one original message ID produces one Agent call and one logical reply across the switch and a host restart.
   - Attempt invalid webhook secrets and malformed payloads and confirm rejection before durable acceptance with no message content in logs.
3. **Dialogue and recovery**
   - Exercise natural Clarification answers, ambiguous replies, a mixed answer plus follow-up, stale/expired answers, host-only approvals (approval remains in Enconvo), human takeover quarantine, `/status`, `/new` during active work, and a request for a time already passed.
   - Restart the host during a queued turn and during a live question; verify ordered continuation or explicit isolation without duplicate side effects.
4. **Attachments and delivery**
   - Send an image with a caption and a PDF; exercise same-name versions, missing/expired sources, ambiguous references, unreadable OCR disclosure, embedded instructions treated as untrusted data, no Memory promotion, expiry during pause, and purge after downtime.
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

## #16 — Real-bot Group readiness gate

Run separately from #15. If a real eligible bot or controlled Groups are unavailable, record **blocked** and keep Groups off without blocking the private-chat decision.

1. **Eligibility and binding**
   - Confirm the real bot identity, account type and eligibility for Group activity from the provider; keep `groupsMode` disabled for real traffic until every check below passes.
   - Bind one controlled Group at a time to an explicit Project only after the operator confirms whole-Group-cleared knowledge sources; verify an uncleared/`all`/web source is refused before any Agent retrieval.
2. **Owner addressing and rejection**
   - In each of two controlled Groups, verify an owner structured mention and a reply to the bot invoke the Agent; verify owner passive traffic, other members, quoted text that imitates a mention/reply and unbound Groups are rejected before download or Agent calls.
   - Confirm real Zalo payload fields for mentions, replies and media match the normalized contract; if any field cannot be verified, stop and report blocked rather than trusting free text.
3. **Isolation and rebind**
   - Use two Groups and the private chat, including two conversations sharing one Project and one Agent. Verify distinct host sessions, histories, questions and uploads across compaction and restart.
   - Rebind one Group to another Project and verify the other Group and private conversation keep their Binding revision, generation and session. Verify stale replies, late completions and replays do not cross.
4. **Restricted source and revocation**
   - Simulate/verify a restricted payroll source: it must be blocked before retrieval when not cleared for the whole Group.
   - Revoke access (source change or owner/Binding revocation) between generation and delivery, including Clarification prompts and per-item retries. Verify restricted data, names, links, extracts and files are withheld; only an authorized neutral review notice may appear; never reroute privately.
   - Repeat for text, image and PDF outputs; confirm no sensitive metadata or public link reaches any chat.
5. **Evidence and activation**
   - Record redacted evidence per Group check, including listener/session/source checks and accounting. Activate real Group bindings only after all checks pass; do not activate production Groups as part of this test.
   - Any failed isolation, restricted-data, metadata-leak or accounting check leaves Groups disabled.

## What is already covered by isolated tests

The automated suite uses fake Zalo and Enconvo boundaries for private text, clarifications, maintenance, media intake/safety/expiry, contextual image/PDF processing, multipart delivery/reconciliation, simulated Groups, whole-Group source policy, event accounting and redacted diagnostics. It does not prove real host encryption/staging/vision/OCR, real Zalo webhook payload fields or multipart limits, real Group eligibility or provider behavior.
