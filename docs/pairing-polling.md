# Pairing and polling module

This module owns the Zalo Bot owner pairing flow and long-polling listener for
issue #4. It is intentionally separate from the host bootstrap and plugin
manifest owned by #3: it has no plugin entrypoint, no manifest change and no
agent execution of its own. Native Enconvo SDK boundaries replace the old local
file-backed token and state stores; no companion service is introduced.

## Public surface

Import from `src/pairing/index.ts`.

- `createZaloBotApp(options)` creates the operator-controlled pairing and
  polling application.
- `startOperatorServer(app, { host?, port? })` serves the operator HTTP
  interface on loopback (`127.0.0.1` by default) for local runs and tests. #3
  should mount `handleOperatorRequest` on Enconvo's private Local API surface
  instead of exposing a separate service.
- `createEnconvoProtectedSettings(native, { commandKey?, tokenKey? })` stores the
  token through Enconvo's protected preference API:
  `PreferenceManageUtils.updatePreference({ encrypt: true })`,
  `CommandManageUtils.loadCommandConfig({ decrypt: true })` and
  `PreferenceManageUtils.removePreferenceKeys`. The default command key is
  `zalo_bot|zalo_bot` and the token key is `bot_token`.
- `createEnconvoKvStateStore(native, key?)` persists pairing state in Enconvo's
  native KV store, encrypting the JSON with `EncryptUtils` before saving. The
  token never enters this state. The default key is `zalo_bot:state`.
- `confirmPendingOwnerInEnconvo(app, alert)` shows the pending sender's display
  name, user ID and chat ID through Enconvo `Alert.show`; only an explicit
  `confirm` action calls the operator confirmation route with the exact pending
  `candidateId` and `userId`.
- `restorePollingOnHostStartup(app)` calls the operator restore route from the
  Enconvo plugin lifecycle hook. It restores polling only when the operator
  previously left polling running and still refuses webhook or listener
  conflicts.
- `createZaloBotApp` accepts:
  - `zaloBaseUrl` — official Zalo Bot Platform API base or a service double.
- The app also exposes `handleWebhookRequest(request)` for the receiver route,
  enforcing the per-bot secret, payload shape, verified bot identity and the
  shared single-consumer lease before durable intake.
  - `dataDir` — directory for the single-listener lease file.
  - `protectedSettings` — required protected token adapter.
  - `stateStore` — required durable state adapter.
  - `logger?` — structured log sink; fixed event names only, never tokens, codes
    or message bodies.
  - `onAuthorizedMessage?` — downstream intake/agent port called only for a
    verified Bot owner's private message. Issue #5 owns the real turn flow.
  - `now?`, `fetchImpl?`, polling timing options and `pairingCodeTtlMs?`.

The host passes the real exports from `@enconvo/api` (`CommandManageUtils`,
`PreferenceManageUtils`, `KV`, `EncryptUtils`, `Alert`). Tests pass a local
service double implementing the same boundaries.

## Operator HTTP interface

Every response is JSON with `cache-control: no-store`. Status never contains the
token. Mutating routes serialize state changes.

| Method | Route | Purpose |
| --- | --- | --- |
| `POST` | `/operator/token` | Body `{ token }`. Calls `getMe` first; stores the token only after verification and displays the verified bot identity. |
| `GET` | `/operator/status` | Shows verified bot identity, `tokenConfigured`, polling state (`running`, `conflict`, redacted `lastError`, `processedUpdates`), active pairing code, pending candidate and verified Bot owner. |
| `POST` | `/operator/webhook/start` | Body `{ url, replaceExisting? }`. Requires a verified bot token, HTTPS public URL, and explicit `replaceExisting: true` before replacing any existing Zalo webhook. Generates and encrypts a per-bot secret, calls `setWebhook`, verifies the returned URL and verification result, and keeps polling stopped. |
| `POST` | `/operator/webhook/stop` | Calls `deleteWebhook` only when Zalo's current webhook matches this bot's stored URL, then clears local webhook state and releases the consumer lease. Never deletes an unrelated webhook. |
| `POST` | `/operator/polling/start` | Acquires the single-listener lease and calls `getWebhookInfo`. Refuses with `409 webhook_conflict` when a webhook exists (never deletes or replaces it), when local webhook mode is active, and `409 listener_conflict` when another listener holds the lease. Persists the operator's polling intent. |
| `POST` | `/operator/polling/restore` | Used by host startup. Restores polling only when polling was previously running; refuses webhook/listener conflicts without replacing anything. |
| `POST` | `/operator/polling/stop` | Stops the poll loop and releases the listener lease; clears polling intent and keeps the token and pairing state. |
| `POST` | `/operator/pairing/start` | Creates an 8-character single-use code shown in the operator interface. Refuses when the bot is not configured or an owner is already paired. |
| `POST` | `/operator/pairing/confirm` | Body `{ candidateId, userId }`. Requires explicit matching identity confirmation before persisting the owner. |
| `POST` | `/operator/pairing/reject` | Body `{ candidateId }`. Drops a pending candidate without creating an owner; its code stays consumed. |
| `POST` | `/operator/disconnect` | Stops polling, deletes the protected token and clears bot, owner, pairing and polling intent state without logging secrets. |

Multi-bot operator actions accept `{ "botId": "<verified id>" }`. When only one bot is configured, `botId` may be omitted for compatibility. With two or more bots, `botId` is required and omitted selectors return `409 bot_selection_required`; an unknown explicit id returns `404 bot_not_found`. `token` verifies `getMe` and refuses a mismatched explicit `botId` with `409 bot_id_mismatch` before storing anything. Each bot uses `bot_token:<hash>` and `zalo_bot:state:<hash>`; the legacy `bot_token` and `zalo_bot:state` slots are read and written only for a legacy single bot and are never overwritten by new bots.

Binding actions on `zalo_bot/operator` are `binding/set` (`chatId`, `projectId`, `agentKey`, optional `workspaceId`, `chatType`), `binding/get` (`chatId`), `binding/list`, and `binding/remove` (`chatId`). Bindings are keyed by verified `botId` and `chatId`, verified against native Enconvo Workspace/Project/Agent with either Memory disabled or native Project read-only Memory (`enable_memory=true`, `memory_scope=none`, `memory_write=false`), and use native host sessions and `agent/call`; the plugin never stores conversation history or manages Memory. Groups stay disabled (`groups_disabled`) and group traffic never reaches a Binding. See `docs/multi-bot-isolation.md`.

Private recovery controls on `zalo_bot/operator` are `delivery/list` (redacted per-chunk state, no text, path, token or destination), `delivery/reconcile` (`messageId`, `chunkIndex`, `outcome: "delivered" | "not_delivered"`, optional `receiptId`), `maintenance/pause` and `maintenance/resume`. Reconciliation rechecks bot, token, owner, Binding, Project, host session and permissions before requeueing only a proven-undelivered chunk to the original destination without calling the Agent; it is idempotent under repetition, concurrency and restart. Maintenance persists in SQLite, keeps accepting durable intake, starts no new Agent calls or sends, and reconciles uncertain/withheld states before resume. Owner private `/status` and `/new` commands are handled by the durable pipeline without bypassing deduplication or authorization.

Pairing rules:

- Only a private-chat text message matching the active single-use code creates a
  pending candidate. Group attempts are rejected without consuming the code.
- The code is consumed on the first valid private attempt and stored as a hash
  in `usedCodeHashes`; later messages with that code are rejected.
- A pending candidate, an unconfirmed sender, a non-owner, a bot sender and any
  group message never reach `onAuthorizedMessage` and never send Zalo messages.
- The owner is persisted only after `pairing/confirm` includes both the pending
  `candidateId` and matching `userId`.
- After confirmation, only the owner's private chat reaches
  `onAuthorizedMessage`. The module never calls `sendMessage`, `setWebhook` or
  `deleteWebhook`.

## Zalo transport assumptions

The adapter follows the official Bot Platform HTTP API:

- `POST {baseUrl}/bot{token}/getMe`
- `POST {baseUrl}/bot{token}/getWebhookInfo`
- `POST {baseUrl}/bot{token}/setWebhook` with `{ url, secret_token }` (secret 8–256 characters)
- `POST {baseUrl}/bot{token}/deleteWebhook`
- `POST {baseUrl}/bot{token}/getUpdates` with `{ timeout }`

A non-empty `getWebhookInfo.result.url` is a webhook conflict. Polling requires
one active local lease per data directory (`polling-listener.lock`); stale
leases from dead processes are removed, live owners are rejected. Tokens only
appear inside encoded request URLs and are redacted from error details and logs.
All service boundaries are substituted by local doubles in tests; no real Zalo
bot or token is used.

## Integration points

The plugin integration is implemented in `src/plugin/runtime.ts`, `src/api/operator.ts`,
`src/api/confirm_owner.ts`, `src/api/on_api_server_started.ts`, `src/zalo_bot.ts`
and `package.json`:

- The `zalo_bot` command declares the encrypted password preference `bot_token`,
  stored under `zalo_bot|zalo_bot`. `createZaloBotPluginRuntime` wires
  `createEnconvoProtectedSettings` and `createEnconvoKvStateStore` into
  `createZaloBotApp`. Each token key has a sealed per-bot update guard in
  encrypted Enconvo KV, written and verified before a token write and checked
  on every token read; a guard that cannot be saved or read, or that remains
  after a failed write, restore or cleanup, blocks status, manual polling,
  pairing and startup restore for that bot until re-entering a token passes
  `getMe` and verified encrypted read-back clears the guard. The default Zalo
  API base is the official `https://bot-api.zaloplatforms.com`.
- The private Local API route `zalo_bot/operator` mounts `handleOperatorRequest`
  without starting `startOperatorServer`. `zalo_bot/webhook` is the dedicated
  authenticated webhook receiver (`handleWebhookRequest`); it accepts only POST
  with the configured `X-Bot-Api-Secret-Token` and does not expose operator
  actions. `zalo_bot/confirm_owner` calls `confirmPendingOwnerInEnconvo`, and
  `lifecycle.onApiServerStarted` calls `restorePollingOnHostStartup` through
  `zalo_bot/on_api_server_started`.
- The runtime is shared by the bundled route files through a `globalThis` slot
  because Enconvo bundles each route separately in the Local API server process.
- #5 and later intake: supply `onAuthorizedMessage` to consume verified owner
  private messages. Unauthorized, group and pairing traffic does not call it;
  intake rejects malformed payloads and stores accepted events in the existing
  SQLite inbox before acknowledging the webhook.
- Persistence: protected token lives in Enconvo preferences; pairing and owner
  state live encrypted in Enconvo KV; only the single-listener lease lives under
  `dataDir`.

## Enconvo SDK worker context

The installed `@enconvo/api` in the Enconvo 2.5.12 host seals secrets through
`EncryptUtils` / `PreferenceManageUtils` and routes `KV` and `Alert` through
`Commander`, which requires `worker_threads` `workerData.callId` and
`parentPort`. Enconvo runs its Local API server as the `api|local_server`
worker, and its route loader evaluates API route files with
`vm.runInThisContext` inside that worker. Routes therefore have the worker
channel available, but `vm.runInThisContext` rejects dynamic `import()` without
an import callback. The plugin route bundle statically imports `@enconvo/api`
so it resolves through the route loader's `require`; `createDefaultRuntime`
also verifies the worker context and the required SDK methods before using the
token, KV or Alert boundaries, and fails closed when either is missing. No
separate server or command-worker bounce is used.

## Test evidence

Run:

```sh
npm test
```

This runs `test/pairing-polling.test.ts`, `test/multi-bot.test.ts`, `test/conversation-isolation.test.ts`, `test/private-conversation-flow.test.ts`, `test/private-recovery-controls.test.ts`, `test/webhook-mode.test.ts`, `test/sdk-context.test.ts`, `test/compatibility/*.test.ts` and `test/plugin-integration.test.ts`. The webhook-mode suite drives the plugin runtime through the private receiver route with fake Zalo and Enconvo boundaries; it covers the HTTPS `setWebhook` payload, secret/payload rejection, owner/pairing/group/outsider checks, webhook conflict and explicit replacement, single-consumer mode switching/restart, two bots, storage failure before acknowledgment, duplicate `/new` and Maintenance handling, and replay across both transports with one Agent call and one reply. Real public HTTPS ingress, the target Enconvo host listener and live Zalo verification remain unverified until the target-host gate runs. The multi-bot suite runs two fake bots with token-scoped update queues, verifies verified-`getMe` selection, cross-code rejection, per-bot owner confirmation, per-bot listener locks, restart restore and one-bot disconnect without affecting the other, and verifies legacy single-bot data is untouched when another bot is added. The conversation isolation suite uses the same Agent across bots/chats, same chat id across bots, two chats on one bot and even the same Project, proving distinct host sessions/histories, disabled and Project read-only scope-none Memory policy enforcement, shared/missing scope blocks, native API usage, rebind isolation and fail-closed blocks for missing Memory/permission/session/Agent evidence. The SDK
context suite builds isolated route bundles and loads them through the installed
SDK `Router` in a worker with the `api|local_server` `workerData` and a
`parentPort` native-channel double; it verifies token sealing, KV, Alert
confirmation and lifecycle restore across a worker restart. It also proves the
routes fail closed when run without the Enconvo worker context. The plugin
integration suite drives the real route entrypoints (`operator`,
`confirm_owner`, `on_api_server_started`) with Enconvo and Zalo doubles and
covers protected token storage, invalid tokens, webhook and listener conflicts,
single-use codes, group and impostor rejection, explicit confirmation, startup
polling restore after restart and disconnect.

The suite substitutes both external boundaries with local doubles: a local HTTP
service double for Zalo and `FakeEnconvoNative` for the Enconvo SDK APIs. It
drives the real operator HTTP server and covers:

- token verification and encrypted Enconvo protected-preference storage; token
  absent from status, bodies, KV state and logs; invalid token refused and not
  stored;
- webhook conflict refusal without replacing the webhook; second listener
  refusal and handoff after the first stops;
- single-use private code, group attempt rejection, unconfirmed sender
  rejection, explicit identity confirmation, impostor/mismatch rejection,
  rejected candidate reuse rejection and owner forwarding only after confirmation;
- Enconvo native confirmation through `Alert.show` only on explicit `confirm`,
  with cancel leaving the owner unset and secrets absent from the dialog and
  encrypted state;
- persistence of token and owner across restart; redacted polling errors;
  disconnect clearing token/owner/bot and stopping polling;
- host startup restore after restart, including refusal on webhook conflict
  without deleting or replacing the existing webhook.

Live checks not performed in this ticket (no real Zalo, secrets, host changes or
deployment):

- Real official Zalo bot `getMe`, `getWebhookInfo` and `getUpdates` behavior
  against a real token and account limits.
- The actual Enconvo host behavior of the installed plugin: real password
  preference encryption and decryption in the Local API server process, real
  `Alert.show` dialog, `KV`/`EncryptUtils`/`PreferenceManageUtils` behavior on
  the target host and the real lifecycle hook restoring polling after a host
  restart.
- Real host process restart/listener recovery with the actual Enconvo plugin
  lifecycle and release-gate checks.
