# Zalo Bot for Enconvo

Connect Enconvo Projects and Agents to the official [Zalo Bot Platform](https://bot.zapps.me/) with explicit owner pairing, per-conversation isolation, and durable message delivery.

## Current status (`0.2.x`)

| Capability | Status | Notes |
| --- | --- | --- |
| Private 1:1 chat (long polling) | Ready | Verified on Enconvo `2.5.20-beta-2` over a ~21h live run |
| Images & PDF attachments | Ready | PNG, JPEG, WebP, and PDF with captions and retry on transient Zalo HTTP 202 |
| Markdown formatting | Ready | Sends `parse_mode: "markdown"` with automatic plain-text fallback |
| Multiple isolated bots | Ready | Separate encrypted token slots, state, leases, and owner pairing per `botId` |
| Private chat commands | Ready | `/status` (read-only) and `/new` (fresh session) |
| Proactive messages | Tested against local doubles; live check pending | Any Enconvo session sends text, an image or a file to the owner or a labelled Group with `zalo_bot/send` ([ADR 0008](docs/adr/0008-proactive-messages.md)) |
| HTTPS webhook intake | Beta / unverified live | Implemented and tested against local doubles; public HTTPS ingress not yet tested live |
| Group chats | Owner-only: mention or reply to the bot in any Group it belongs to | See [ADR 0007](docs/adr/0007-owner-only-groups-without-clearance.md) |
| Native setup UI wizard | Not yet built | Initial setup runs via Enconvo's Local API or with an Enconvo Agent using the bundled skill; bot settings can be applied with the **Apply** button, including from Enconvo web |

## Requirements

- **Enconvo** `>= 2.5.12` (tested on `2.5.20-beta-2`).
- **Node.js** `>= 22.18.0` (Node 24 recommended) — *only* needed if you build from source or run tests (`node:sqlite` + native TypeScript support); not required when installing from `@dist`.
- An official **Zalo Bot token** created on the Zalo Bot Platform.

## Install & update

Install the latest prebuilt release from the `dist` branch (no Node.js, npm, or build needed):

```sh
enconvo plugin install hoangvantuan/enconvo-zalo-bot@dist
```

Keep `@dist`: it holds the built files of the latest release. Other branches hold source code, and pinned version tags (such as `@v0.1.1`) do not advance on update.

To update later, use Enconvo's **Updates** list or run:

```sh
enconvo plugin update zalo_bot
```

If you previously installed `zalo_bot` from source or a `.zip`, switch once so updates follow `@dist`: uninstall first (`enconvo plugin uninstall zalo_bot`), then run the install command above. (To build from source instead, see [Development](#development).)

## Quickstart (private 1:1 over long polling)

> **Setup note:** `0.2.x` does not ship a graphical setup wizard yet. You can run the steps below in a terminal against Enconvo's loopback-only Local API (`http://127.0.0.1:54535`), or ask an Enconvo Agent to walk you through setup using the bundled `zalo_bot` skill (still enter your bot token directly in your terminal rather than pasting it into chat).

### 1. Save your bot token

The plugin verifies the token with `getMe` and stores it encrypted in Enconvo with a per-bot guard. Use `read -rs` so the token is not saved to your shell history:

```sh
read -rs -p "Zalo Bot token: " ZALO_BOT_TOKEN; echo
curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/operator \
  -H "Content-Type: application/json" \
  -d "$(node -e 'console.log(JSON.stringify({action:"token",token:process.argv[1]}))' "$ZALO_BOT_TOKEN")"
unset ZALO_BOT_TOKEN
```

### 2. Start long polling

```sh
curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/operator \
  -H "Content-Type: application/json" \
  -d '{"action":"polling/start"}'
```

Polling refuses to start if the bot already has a Zalo webhook configured (`409 webhook_conflict`) and never calls `deleteWebhook`. Once left running, Enconvo automatically restores polling on startup.

### 3. Pair the bot owner

1. Generate a single-use pairing code:

   ```sh
   curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/operator \
     -H "Content-Type: application/json" \
     -d '{"action":"pairing/start"}'
   ```

2. Send the returned code directly to your bot in a **1:1 Zalo chat**.
3. Confirm the pending owner using Enconvo's native dialog:

   ```sh
   curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/confirm_owner \
     -H "Content-Type: application/json" \
     -d '{}'
   ```

   (Alternatively, call `zalo_bot/operator` with `{"action":"pairing/confirm","candidateId":"...","userId":"..."}`.)

### 4. Choose a session for the chat

With an enabled Agent selected via `agent/set`, an unbound private chat uses a Standard session. In **Apply Zalo Bot Settings**, select the bot, enter the **Conversation ID** and choose **Set Project Binding** with a **Project ID**, or **Remove Project Binding** to return to Standard. Run the command, or on Enconvo web click **Apply**, to apply the change.

Each change starts a fresh session, even when returning to a previous Project. Existing histories remain in Enconvo. Pending requests, Clarifications and attachment context do not move with you. If a configured Project cannot be verified, processing stops rather than switching to Standard.

Enconvo applies the Agent’s native **Memory** settings, including writes, to Project conversations and synthetic compatibility turns. The plugin does not inspect or change those settings. Separate sessions do not isolate Memory. Use non-sensitive data for compatibility checks.

Alternatively, bind the paired 1:1 chat via the operator (`chatId` is your paired Zalo user ID; `agentKey` has the form `<extension>|<command>`, e.g. `agent|<id>`):

```sh
curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/operator \
  -H "Content-Type: application/json" \
  -d '{
    "action": "binding/set",
    "chatId": "<zalo-chat-id>",
    "projectId": "<enconvo-project-id>",
    "agentKey": "<agent-key>"
  }'
```

When more than one verified bot is configured, include `"botId": "<bot-id>"` on operator requests.

### 5. Send a message

Send a message to your bot on Zalo, or run `/status` to verify the active connection without invoking the Agent.

## Using the bot in Zalo

- **`/status`** — Returns a safe, read-only status summary without invoking the Agent.
- **`/new`** — Starts a fresh Enconvo host session for the same Project and Agent, holds older queued work, and expires prior media context for that session. Existing host history and Memory are not deleted.
- **`/name <label>`** (in a Group) — Labels that Group so Enconvo can send Proactive messages to it with `zalo_bot/send`. Labels are unique per bot and case-insensitive; see the bundled skill for `zalo_bot/send` and `zalo_bot/conversations`.
- **Attachments** — Supports `PNG`, `JPEG`, and `WebP` (up to **10 MB** / **25 MP**) and `PDF` (up to **50 MB** / **100 pages**). Captions sent with an attachment are processed together in one turn. Transient Zalo upload readiness responses (such as `HTTP 202`) are retried automatically. Default media retention is **7 days** (configurable via `retention/set` or cleared with `media/purge`).
- **Replies & formatting** — Outgoing replies are persisted before sending, split into ordered Unicode-safe chunks of up to **2,000 characters**, and sent with `parse_mode: "markdown"`. If Zalo rejects the formatting, the chunk automatically falls back to plain text.

## Operator actions (`zalo_bot/operator`)

All operator routes are loopback-only and return redacted JSON (no bot tokens, webhook secrets, message bodies, file paths, or raw chat IDs).

| Group | Actions |
| --- | --- |
| Status & token | `status`, `token`, `disconnect` |
| Polling | `polling/start`, `polling/restore`, `polling/stop` |
| Webhook | `webhook/start` (`url`, `replaceExisting?`), `webhook/stop` |
| Pairing | `pairing/start`, `pairing/confirm`, `pairing/reject` |
| Bindings | `binding/set`, `binding/get`, `binding/list`, `binding/remove` |
| Delivery & maintenance | `delivery/list`, `delivery/reconcile`, `maintenance/pause`, `maintenance/resume` |
| Media | `retention/set` (`retentionValue`, `retentionUnit`), `media/purge` |

For webhook mode, only `zalo_bot/webhook` (which validates `X-Bot-Api-Secret-Token` on `POST`) should be forwarded by your external HTTPS reverse proxy or tunnel. Never expose `zalo_bot/operator`, `zalo_bot/confirm_owner`, `zalo_bot/compatibility`, or lifecycle routes publicly.

## Security & architecture docs

- [SECURITY.md](SECURITY.md) — Vulnerability reporting and security model summary.
- [docs/pairing-polling.md](docs/pairing-polling.md) — Pairing, polling, and lifecycle contract.
- [docs/multi-bot-isolation.md](docs/multi-bot-isolation.md) — Multi-bot token guards, bindings, and isolation details.
- [docs/real-host-verification.md](docs/real-host-verification.md) — Host compatibility check and live verification procedure.

## Development

```sh
npm install
npm run typecheck
npm test
npm run validate
```

To run a **dev** build side-by-side with the production `zalo_bot` (`@dist`) plugin on the same machine, set `ZALO_BOT_PLUGIN_TAG` (or use `build:dev`). Non-`prod` tags build from a temporary staging copy with an isolated plugin ID (`zalo_bot_<tag>`), routes (`zalo_bot_<tag>/*`), KV keys, preferences, runtime slot, and `.support/zalo_bot_<tag>` folder — always pair it with a separate Zalo test bot:

```sh
npm run build:dev                                   # installs zalo_bot_dev
ZALO_BOT_PLUGIN_TAG=staging npm run build:tag       # installs zalo_bot_staging
npm run build:check                                 # builds & validates prod in a scratch HOME
```

`npm run build` installs the production `zalo_bot` ID directly into your running Enconvo instance and reloads it (used by CI and releases, where `ZALO_BOT_PLUGIN_TAG=prod`).

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [CHANGELOG.md](CHANGELOG.md) for release history.

## License

[MIT](LICENSE)
