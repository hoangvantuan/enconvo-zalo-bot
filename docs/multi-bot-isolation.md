# Multi-bot and per-conversation isolation

The plugin runs several verified Zalo bots in one Enconvo plugin process without sharing tokens, pairing codes, owner confirmations, listener leases, persisted state, or conversation Bindings.

## Per-bot runtime and storage

- A bot is identified only by the `id` returned from Zalo `getMe`. The operator route accepts an optional `botId`; when it is supplied, `token` refuses a mismatch with `409 bot_id_mismatch` before writing anything.
- With one verified bot configured, routes without `botId` keep the single-bot-compatible behavior. With two or more, `status`, polling, pairing, disconnect, binding and owner-confirmation routes without `botId` return `409 bot_selection_required`. An explicit unknown id returns `404 bot_not_found`.
- Each new bot uses its own encrypted Enconvo preference key (`bot_token:<hash>`), encrypted KV state key (`zalo_bot:state:<hash>`), encrypted binding key (`zalo_bot:bindings:<hash>`), and listener lock (`polling-listener-<hash>.lock`). The hash is derived from the verified bot id.
- The manifest declares only the legacy `bot_token` password preference. The installed SDK's `loadCommandConfig` decrypts only declared password preferences and leaves undeclared `bot_token:<hash>` values sealed, so scoped tokens are read raw (`decrypt: false`) and opened explicitly with native `EncryptUtils.decrypt`. A missing, plaintext, empty or unreadable scoped value yields no token and never falls back to the legacy slot. A token update refuses to overwrite when the previous state cannot be determined, verifies the encrypted read-back, restores the previous encrypted token on failure, and fails closed with a clear error if restoration cannot be verified; a failed first token save is removed so it cannot activate.
- The pre-existing single-bot slots (`bot_token`, `zalo_bot:state`, `polling-listener.lock`) stay in place. An old single-bot installation continues to load and write them; adding another bot writes only the new scoped slots and leaves the old data unchanged. A discovered list of scoped bots is held encrypted at `zalo_bot:registry`.
- Polling, webhook conflicts, listener leases, owner pairing, pending confirmation, startup restore and disconnect are all per bot. Stopping or disconnecting one bot releases only its listener and clears only its token/state; another bot keeps polling and keeps its owner.

## Per-bot and per-chat Bindings

A Binding is keyed by verified `botId` plus `chatId`, so the same chat id on two bots and two chats for one bot are distinct records. Each Binding stores only routing metadata, a permission snapshot, revision/generation counters and the host session reference. The plugin does not manage session history or Memory.

- Bindings are created or inspected through the private `zalo_bot/operator` route with actions `binding/set`, `binding/get`, `binding/list` and `binding/remove`, using an explicit `botId` when needed.
- A Binding requires the exact Project to exist in the current Workspace and the selected Agent command key to exist with separate Memory `enable_memory` and `memory_write` controls. Both effective Memory read and write values must be `false`; missing controls, non-boolean values or either enabled control block the Binding (`memory_controls_unsupported`, `memory_controls_mismatch`, `memory_policy_not_disabled`).
- Groups stay disabled in this task: `chatType: "GROUP"` is refused with `groups_disabled`, and group inbound traffic is still rejected before dispatch.
- On each owner turn the Binding rechecks Workspace, Project, Agent configuration, Memory-disabled policy and the permission snapshot before doing anything. A change blocks with `permissions_changed` until the operator revalidates the Binding.
- The session is created and read back through the native Enconvo Local API routes `search/create_chat_session` and `search/get_chat_session`, then the turn uses `agent/call` with only `sessionId` and the message. Any missing Project/Workspace evidence, session placement mismatch, lost session, shared session id between Bindings, wrong Agent identity or incomplete turn blocks delivery. Two chats bound to the same Project (and the same Agent) always receive separate host sessions and histories.
- Rebinding one chat increments only that chat's revision and generation, clears only its host session reference and leaves other chats and other bots untouched.

## Evidence limits

The automated suite uses local service doubles: `FakeMultiZalo` for Zalo HTTP, `FakeEnconvoNative` for sealed Enconvo preferences/KV/Alert, and `FakeEnconvoHost` for the native Local API routes. The SDK route-context tests additionally load the built route bundles with the installed `@enconvo/api` SDK in an isolated worker and a scratch HOME, with sealed preference/KV replies and two local fake Zalo bots. No real Zalo token, real group, live Enconvo host install, host restart, deploy or GitHub write is used. Real host encryption of per-bot preference keys, real `search/*` and `agent/call` behavior, real group access and real Zalo limits still require a separate authorized target-host verification.
