# Zalo Bot

Enconvo plugin that pairs Zalo bot owners privately and isolates multiple verified bots and per-conversation Project Bindings after the host compatibility gate passes.

## Host compatibility check

The check resolves the selected Workspace, Project, Agent, tools, knowledge sources and separate Memory controls. Memory read and write default to **off**; Memory write stays off. It accepts either both Memory controls off or native Enconvo Project read-only Memory with `enable_memory=true`, `memory_scope=none` and `memory_write=false`; shared, missing or unclear Memory scope blocks. It creates a synthetic chat session in the selected Project, verifies the host stored it there for the selected Agent (not only the creation echo) and returned a correlated answer, then resumes the same saved session after a worker restart even if the UI switches Projects. The resume turn asks a short follow-up without restating the turn-1 code; only the host session's own history can answer it.

Any missing confirmation, placement mismatch, wrong Agent identity, failed/questioning turn, lost session or session history, unsupported Memory controls, Memory policy or scope mismatch, or host/plugin version change blocks activation. A failed resume is persisted as blocked and is not retried as a new synthetic turn. It never substitutes another chat handoff or falls back to the Personal Workspace.

### Verification evidence and remaining target-host gate

The automated suite runs only against an isolated fake Project and the in-memory host boundary; it spends no Cloud Points and does not call Zalo or a live Enconvo host. It covers resolved settings, stored session placement, UI Project switch, correlated follow-up from host session history, restart/resume, disabled and Project read-only non-learning Memory policy configuration (which is configuration acceptance, not proof of runtime Memory behavior), persisted blocks without retry, upgrade recheck and redacted output.

A pass on the real target host still requires an operator run with an isolated test Project containing synthetic data and a zero-cost verification model (no Cloud Points):

1. Configure the Agent in that isolated Project with Memory read and write both off, or with native Project read-only Memory (`enable_memory=true`, `memory_scope=none`, `memory_write=false`).
2. Run `zalo_bot/compatibility` or **Check Host Compatibility** with `action: "start"`, the explicit `projectId`, `agentKey`, `isolatedTestProject: true`, `memoryRead`/`memoryWrite` as intended and `model` recorded for reproducibility.
3. Switch the UI to another Project, restart the plugin worker and run `action: "resume"` with the same state file.
4. Confirm `status` reports `passed` with redacted hashes only, or `blocked` with its reason and blocker. Run `action: "auto"` after an upgrade so a fresh synthetic check is required.

The compatibility report contains hashes and resolved target facts, never the synthetic code, answer text, raw session id or local file paths. The checkpoint holds the synthetic turn-1 code only while awaiting resume and clears it on pass or block.

## Owner pairing and polling

The plugin connects the #4 pairing module to the Enconvo plugin lifecycle without creating a separate service:

- The **Zalo Bot** command owns the `bot_token` password preference under command key `zalo_bot|zalo_bot`. The token is verified with `getMe` before being stored encrypted and is never returned by status, restored state or logs.
- Multiple verified bots are isolated by their `getMe` bot id: each has its own encrypted token slot, encrypted KV state, listener lock, polling loop, owner pairing and startup restore. The legacy single-bot slots stay compatible and are not overwritten when another bot is added. Because the manifest declares only `bot_token`, the installed SDK does not decrypt undeclared scoped token keys through `loadCommandConfig`; scoped tokens are opened explicitly with native `EncryptUtils.decrypt` and fail closed when missing or unreadable. Before any token write, a sealed per-bot guard is stored and verified in encrypted Enconvo KV; if the guard cannot be saved or read, or remains after a failed write, restore or cleanup, that bot's token is withheld from status, manual start, pairing and restart restore until re-entering a token passes `getMe` and verified read-back clears the guard. When more than one bot exists, private operator routes require an explicit `botId`; ambiguous requests return `409 bot_selection_required`.
- Private Local API route `zalo_bot/operator` accepts `{ "action": ..., "botId"?: ... }` with actions `status`, `token` (`{ token }`), `webhook/start` (`{ url, replaceExisting? }`), `webhook/stop`, `polling/start`, `polling/restore`, `polling/stop`, `pairing/start`, `pairing/confirm` (`candidateId`, `userId`), `pairing/reject` (`candidateId`), `disconnect`, per-bot/per-chat Binding actions `binding/set`, `binding/get`, `binding/list`, `binding/remove`, delivery actions `delivery/list`, `delivery/reconcile`, and `maintenance/pause`, `maintenance/resume`. Responses never contain tokens, webhook secrets, message bodies, file paths or raw chat ids.
- Private Local API route `zalo_bot/confirm_owner` accepts an optional `{ botId }`, shows the pending Zalo identity through Enconvo `Alert.show` for that bot and persists the owner only on explicit confirm.
- The `lifecycle.onApiServerStarted` hook calls `zalo_bot/on_api_server_started`, which restores polling per bot only when the operator previously left polling running. A webhook or second-listener conflict is refused without replacing the webhook or running a second consumer, and one bot's conflict does not stop another bot's restore.
- Owner messages reach the downstream `onAuthorizedMessage` port only after the single-use private pairing code and explicit confirmation, for the confirmed owner's private chat, with `{ botId, bot, owner }` context. Bindings are keyed by verified bot and chat, recheck Project/Agent/Memory policy and scope evidence through native Enconvo APIs and block on missing or unclear evidence. Private Bindings accept either both Memory controls off or native Project read-only Memory (`enable_memory=true`, `memory_scope=none`, `memory_write=false`), record the effective `read`, `write` and `scope` snapshot, and never enable host permissions; group Bindings and group traffic stay disabled. See `docs/multi-bot-isolation.md`.

The integration tests drive the built route entrypoints with local Enconvo and Zalo doubles; no real token, Zalo account, host restart or Cloud Points are used.

## Private owner text delivery slice

The default plugin runtime with an Enconvo host client wires the paired owner's private text through a durable delivery path:

- Accepted private text from the verified owner is committed to a durable SQLite inbox/outbox database at `<pairing data dir>/state/conversations.sqlite` before intake acknowledges it. Events are deduplicated by verified bot id and original message id across restarts and transport resets, and one chat's work runs in arrival order.
- The turn uses the existing Binding and `ConversationService` with native Enconvo Workspace, Project, Agent, session and permission checks. Before processing and again before every outgoing item, the runtime verifies the current bot owner, Binding revision/generation, Workspace, exact Project, Agent, Memory policy/scope and permission snapshot, and host session; insufficient evidence withholds the work without Personal fallback. Groups stay disabled. Each conversation keeps its own host session, while chats bound to the same Project may use that Project's shared Memory through Enconvo's native Memory; the plugin adds no separate Memory isolation layer and does not change host configuration.
- The SQLite store holds only inbox items, result chunks and receipts; host sessions and Memory remain owned by Enconvo. Replies are persisted before sending, split into ordered Unicode-safe chunks of at most 2,000 characters, and sent with `sendMessage` using the same bot's T-13 protected token to the original private chat id.
- Known transient send failures use bounded exponential backoff without re-running the Agent. Lost confirmation, a crash during an Agent call, or a crash during a send becomes uncertain and is never automatically repeated after restart. Pending accepted work resumes in order after restart, and delivered queue bodies are cleared while identifiers and status remain for deduplication.
- Operator `delivery/list` returns content-free per-chunk delivery state (`messageId`, `chunkIndex`, `chunkTotal`, `status`, `attempts`, `receiptId`, `errorCode`, timestamps, inbox status and item kind) with no text, path, token or destination. `delivery/reconcile` requires an explicit `outcome` per chunk: `delivered` records an operator-confirmed receipt and advances only later chunks after recheck; `not_delivered` proves a chunk was not delivered, rechecks bot, token, owner, Binding, Project, session and permissions, preserves the original destination, and requeues only that chunk without calling the Agent. Uncertain chunks are never retried automatically, withheld chunks stay visible and require the same per-chunk authorization, repeated or concurrent reconciliation is idempotent, and replay after restart never duplicates a confirmed chunk.
- `maintenance/pause` persists per bot in SQLite: intake continues to be accepted and deduplicated, while no new Agent calls or outgoing replies start. `maintenance/resume` reconciles orphaned running/sending work into uncertain/withheld state before resuming, never auto-retries uncertain or withheld chunks, and then processes queued work in order. Maintenance state survives restart. The operator `status` response includes a body-free `conversation` summary (`accepted`, `pending`, `delivered`, `uncertain`, `failed`, `blocked`, `withheld`, `held`, `maintenance`, `oldestPendingAt`).
- Verified owner private `/status` returns only a stable safe alias and state without invoking the Agent. `/new` is deduplicated by original message id, advances the Binding generation once even during active work, invalidates the binding session reference while keeping the same Project/Agent via native host session creation without deleting host history or Memory, holds older queued work and suppresses stale replies. Commands and replies use the same durable inbox/outbox and per-chunk authorization.

`test/private-conversation-flow.test.ts` drives fake Zalo updates through the runtime to the fake Zalo transport for replay deduplication across restart, ten queued messages across restart, 4,500-character Unicode splitting, transient retry, lost confirmation, permission revocation before delivery, wrong owner rejection, two-bot isolation and unknown in-flight Agent recovery. `test/media-intake.test.ts` covers atomic attachment intake, Maintenance capture, safe HTTPS downloads and rejections, restart recovery, retention purge and `/new` revocation. `test/media-context-delivery.test.ts` covers captioned images, missing captions, same-name PDF versions, context after restart, bounded page-attributed OCR, untrusted embedded text, private multipart `sendPhoto`/`sendFile`, lower limits, per-item receipts, partial failure and lost confirmation. `test/group-isolation.test.ts` covers simulated two-Group plus private isolation, owner mention/reply gates, independent rebind, whole-Group source clearance, payroll withholding/revocation and default-off real Groups. `test/event-accounting-diagnostics.test.ts` covers event accounting and redacted diagnostics plus one shared Agent across two bots. `test/private-recovery-controls.test.ts` covers redacted per-chunk listing, uncertain reconciliation without duplicate sends across repeated/concurrent/restarted calls, withheld per-chunk retries, authorization rechecks, two-bot control isolation, Maintenance across restart with reconcile-before-resume, `/status` read-only deduplication, and `/new` during active work. `test/webhook-mode.test.ts` drives the private webhook receiver with fake Zalo and Enconvo boundaries for HTTPS `setWebhook` contract checks, secret and payload rejection, pairing/owner/group/outsider gates, webhook conflict refusal and explicit replacement, one-consumer mode switching and restart, two-bot isolation, SQLite storage failure before acknowledgment, duplicate `/new` and Maintenance deduplication, and one agent call with one reply across repeated webhook/polling delivery. Only local doubles and simulated SQLite/restart conditions are used; real Zalo `sendMessage`, `getWebhookInfo` and `setWebhook` behavior, provider retries/limits, real host install/restart, public HTTPS ingress and attachment or group delivery remain unverified.

## Webhook intake and safe mode switching

The preferred remote intake is Zalo's official HTTPS webhook. `webhook/start` accepts the operator-supplied public HTTPS receiver URL, validates that it is HTTPS and not a loopback/private destination, appends the verified `botId` selector, generates a 32-byte secret and stores it only in encrypted Enconvo KV state. It calls the official `setWebhook` contract with `{ url, secret_token }` (8–256 characters), checks the returned URL and `verification.ok`, and records only the verification outcome in status. Secrets never appear in status, logs, responses or raw state.

The plugin exposes one dedicated receiver route, `zalo_bot/webhook` (`src/api/webhook.ts`), which accepts only POST requests. The operator Local API routes, including `zalo_bot/operator`, `zalo_bot/confirm_owner` and lifecycle routes, stay private and are not intended for public exposure. In the installed Enconvo 2.5.12 SDK, Local API routes are loopback-bound and there is no separate public ingress metadata; HTTPS termination and forwarding only to the receiver route, if used, must be supplied by the operator's network tunnel. No listener or real port is opened by the plugin.

The receiver authenticates `X-Bot-Api-Secret-Token` before reading or validating the payload, rejects malformed or unsupported payloads with 400 and unauthenticated requests with 403, and requires a configured verified bot and token. Owner, pairing code, private-chat, group and reused-code checks run before durable intake; only then does the existing T-15 SQLite inbox persist the event atomically with `(botId, message_id)` deduplication before the 200 acknowledgment. A storage failure returns 503 and never calls the Agent. Duplicate replay across webhook and polling, reset, Maintenance and restart returns success without a second Agent call or reply. Authenticated empty or `{}` verification pings are acknowledged without intake because Zalo's public API documents the verification result but not its request body.

Polling remains available only through explicit operator `polling/start` for local setup. It refuses a non-empty Zalo webhook with `409 webhook_conflict` and never calls `deleteWebhook`. `webhook/start` refuses any existing webhook unless the operator sends `replaceExisting: true`; changing mode stops the old consumer and shares the single-listener lease so two plugin processes cannot consume the same bot. Webhook state persists across restart while polling stays stopped until explicitly started.

## Run

The command **Check Host Compatibility** and the Local API route `zalo_bot/compatibility` accept the same JSON fields:

```json
{
  "action": "start",
  "workspaceId": "workspace-id",
  "projectId": "isolated-test-project-id",
  "agentKey": "chat_with_ai|chat_command",
  "isolatedTestProject": true,
  "memoryRead": false,
  "memoryWrite": false,
  "model": "model-label"
}
```

Use `"action": "resume"` after restarting the plugin worker, `"status"` to read saved redacted evidence, or `"auto"` to resume or recheck after an upgrade.

You can run the same check outside the plugin while it is not installed:

```sh
node scripts/check-host.ts --host-version 2.5.12 --format text
```

When no isolated test Project is supplied, the script reports a redacted **blocked** result without creating a session or calling an Agent.

## Develop

```sh
npm install
npm test
npm run typecheck
npm run validate
```

`npm test` runs the pairing suite, the multi-bot isolation suite, the conversation Binding isolation suite, the private conversation flow suite, the private recovery controls suite, the SDK route-context suite, the compatibility suites and the plugin integration suite.

`npm run build` installs the plugin into the running Enconvo and reloads it, so only run it when installing is intended. To verify a local build without touching the host, point `HOME` at a scratch directory and disable the Local API reload call:

```sh
HOME=/tmp/zalo-bot-build ENCONVO_LOCAL_API_BASE=http://127.0.0.1:42040 npm run build
```
