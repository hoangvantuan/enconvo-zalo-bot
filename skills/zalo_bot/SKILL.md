---
name: zalo_bot
description: Connect Enconvo Projects to Zalo through an explicitly paired bot owner.
metadata:
  author: hoangvantuan
  version: "0.1.0"
---

# Zalo Bot

The Zalo Bot plugin connects official Zalo Bot accounts to Enconvo Projects and Agents over loopback-only Local API routes. In `0.1.0`, private 1:1 chats over long polling are supported; group chats remain disabled, and HTTPS webhook mode requires the user's own external HTTPS tunnel forwarding only `zalo_bot/webhook`.

## Safety rules

- **Never ask the user to paste a raw bot token into chat** when a terminal command is available. Give them the `read -rs` command below so they enter the token directly without saving it to chat history or shell history.
- **Never print, log, or echo** bot tokens, webhook secrets, or raw private message contents.
- **Ask before disruptive or irreversible actions** such as `disconnect`, `binding/remove`, `media/purge`, `webhook/start` with `replaceExisting: true`, or `delivery/reconcile`.
- **Keep operator routes private.** Only `zalo_bot/webhook` is designed to be exposed behind an external HTTPS reverse proxy or tunnel.

## Routes

All calls go through Enconvo's Local API (`zalo_bot/operator`, `zalo_bot/confirm_owner`, `zalo_bot/compatibility`). When more than one verified bot is configured, include `botId` in every request.

### `zalo_bot/operator`

Send a JSON body with `action` (required) and optional `botId`:

- **Status & disconnect:** `status`, `disconnect`
- **Token:** `token` (`{ token }`) — verifies with `getMe` and stores encrypted with a sealed guard.
- **Polling:** `polling/start`, `polling/restore`, `polling/stop`
- **Webhook:** `webhook/start` (`{ url, replaceExisting? }`), `webhook/stop`
- **Pairing:** `pairing/start`, `pairing/confirm` (`{ candidateId, userId }`), `pairing/reject` (`{ candidateId }`)
- **Bindings:** `binding/set` (`{ chatId, projectId, agentKey, workspaceId? }`), `binding/get` (`{ chatId }`), `binding/list`, `binding/remove` (`{ chatId }`)
- **Delivery:** `delivery/list` (redacted per-chunk state), `delivery/reconcile` (`{ messageId, chunkIndex, outcome: "delivered" | "not_delivered", receiptId? }`)
- **Maintenance:** `maintenance/pause`, `maintenance/resume`
- **Media:** `retention/set` (`{ retentionValue, retentionUnit: "hours" | "days" }`), `media/purge`

### `zalo_bot/confirm_owner`

Opens Enconvo's native confirmation dialog for the pending paired owner. Body: `{}` (or `{ "botId": "..." }`).

## Guided first-time setup (private 1:1 over long polling)

1. **Check current status** with `zalo_bot/operator` (`{"action":"status"}`).
2. **If `tokenConfigured` is false**, ask the user to run this command in their terminal so the token never enters chat or shell history:

   ```sh
   read -rs -p "Zalo Bot token: " ZALO_BOT_TOKEN; echo
   curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/operator \
     -H "Content-Type: application/json" \
     -d "$(node -e 'console.log(JSON.stringify({action:"token",token:process.argv[1]}))' "$ZALO_BOT_TOKEN")"
   unset ZALO_BOT_TOKEN
   ```

3. **Start polling** with `{"action":"polling/start"}`. If it returns `409 webhook_conflict`, explain that an existing webhook is set on Zalo and ask the user whether they want to stop/replace it or use webhook mode instead.
4. **If `owner` is not paired**, run `{"action":"pairing/start"}`, share the one-time code, ask the user to send it to the bot in a **1:1 Zalo chat**, and once sent call `zalo_bot/confirm_owner` so they can approve in Enconvo's native dialog.
5. **Bind the chat to a Project and Agent:**
   - Ask the user which Enconvo Project and Agent they want to connect, and look up the exact `projectId` and `agentKey` (`<extension>|<command>`) via Enconvo's workspace/agent Local API routes if available.
   - Check the Agent's **Memory** policy: `binding/set` requires either **both** Memory controls off, or native Project **read-only** Memory (`enable_memory=true`, `memory_scope=none`, `memory_write=false`). Shared memory scopes or `memory_write=true` are blocked.
   - Call `binding/set` with `chatId` (the paired owner's Zalo `userId` for 1:1), `projectId`, and `agentKey`.
6. **Verify** by asking the user to send `/status` or a short message to the bot in Zalo, then inspect `status` if needed.

## Troubleshooting

- **Binding blocked on Memory:** Check the target Agent's Memory settings (`enable_memory`, `memory_scope`, `memory_write`). Switch to Memory off or `memory_scope=none` + `memory_write=false`.
- **No reply after pairing:** Call `status` and `binding/list` to confirm `polling.running` is true, `owner` is set, a binding exists, and `maintenance` is not paused.
- **Stuck or uncertain delivery:** Call `delivery/list`. Never auto-reconcile as `not_delivered` without confirming with the user whether the message already appeared in Zalo (to avoid duplicate sends).
- **Attachment rejected:** Only PNG, JPEG, WebP (<= 10 MB, <= 25 MP) and PDF (<= 50 MB, <= 100 pages) are supported.
