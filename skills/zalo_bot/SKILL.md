---
name: zalo_bot
description: Connect Enconvo Projects to Zalo through an explicitly paired bot owner.
metadata:
  author: hoangvantuan
  version: "0.3.1"
---

# Zalo Bot

The Zalo Bot plugin connects official Zalo Bot accounts to Enconvo Projects and Agents over loopback-only Local API routes. In `0.1.0`, private 1:1 chats over long polling are supported; group chats are owner-only (mention or reply to the bot) in any Group the bot belongs to, and HTTPS webhook mode requires the user's own external HTTPS tunnel forwarding only `zalo_bot/webhook`.

## Safety rules

- **Never ask the user to paste a raw bot token into chat** when a terminal command is available. Give them the `read -rs` command below so they enter the token directly without saving it to chat history or shell history.
- **Never print, log, or echo** bot tokens, webhook secrets, or raw private message contents.
- **Ask before disruptive or irreversible actions** such as `disconnect`, `binding/remove`, `media/purge`, `webhook/start` with `replaceExisting: true`, or `delivery/reconcile`.
- **Keep operator routes private.** Only `zalo_bot/webhook` is designed to be exposed behind an external HTTPS reverse proxy or tunnel. `zalo_bot/send` and `zalo_bot/conversations` are for local Enconvo sessions only.
- **Send only what the user asked for.** Every `zalo_bot/send` reaches a real person or Group; never send to a Group the user did not name.

## Routes

All calls go through Enconvo's Local API (`zalo_bot/operator`, `zalo_bot/confirm_owner`, `zalo_bot/compatibility`, `zalo_bot/conversations`, `zalo_bot/send`). When more than one verified bot is configured, include `botId` in every request.

### `zalo_bot/operator`

Send a JSON body with `action` (required) and optional `botId`:

- **Status & disconnect:** `status`, `disconnect`
- **Token:** `token` (`{ token }`) — verifies with `getMe` and stores encrypted with a sealed guard.
- **Polling:** `polling/start`, `polling/restore`, `polling/stop`
- **Webhook:** `webhook/start` (`{ url, replaceExisting? }`), `webhook/stop`, `webhook/test` (asks Zalo to call the webhook now; answers `ok`, `outcome` such as `webhook.ok` or `webhook.http.403`, and `hint`; the webhook stays set). `webhook/start` already checks the URL once, through Zalo's `setWebhook` verification.
- **Pairing:** `pairing/start`, `pairing/confirm` (`{ candidateId, userId }`), `pairing/reject` (`{ candidateId }`)
- **Bindings:** `binding/set` (`{ chatId, projectId, agentKey, workspaceId? }`), `binding/get` (`{ chatId }`), `binding/list`, `binding/remove` (`{ chatId }`)
- **Delivery:** `delivery/list` (redacted per-chunk state), `delivery/reconcile` (`{ messageId, chunkIndex, outcome: "delivered" | "not_delivered", receiptId? }`)
- **Maintenance:** `maintenance/pause`, `maintenance/resume`
- **Media:** `retention/set` (`{ retentionValue, retentionUnit: "hours" | "days" }`), `media/purge`

### `zalo_bot/confirm_owner`

Opens Enconvo's native confirmation dialog for the pending paired owner. Body: `{}` (or `{ "botId": "..." }`).

Answers:

- `{ "confirmed": true }`: the user pressed Xác nhận; the owner is paired.
- `{ "action": "cancel" }`: the user pressed Hủy; the owner stays unpaired.
- `409 { "error": "confirmation_unavailable" }`: the dialog could not be shown. Headless Enconvo shows it only in an open Enconvo browser tab. Never report this as a cancel. Ask the user to open Enconvo in the browser and call again, or show the user the pending owner's display name from `status.pendingOwner`, ask them in this chat whether it is them, and on a clear yes call operator `pairing/confirm` with that `candidateId` and `userId`.

## Proactive messages

Any Enconvo session, Agent or scheduled task can send one message to Zalo with `zalo_bot/send`. No Binding is needed, and the message does not enter any bot session. There are two kinds of destination:

- `owner`: the Bot owner's private chat.
- A **Group label**: a Group where the owner has addressed the bot and then sent `/name <label>` (for example `/name Family`). Labels are unique per bot and case-insensitive. A new `/name` replaces the old label. A label already used by another Group is refused in the Group. `owner` and `unlabelled` are reserved.

Raw chat IDs are never accepted or returned. Zalo has no mention field, so mentions are not supported: an `@name` in the text stays plain text.

### `zalo_bot/conversations`

Body: `{}` (or `{ "botId": "..." }`). Answers `{ "destinations": [...] }` with `{ "to": "owner", "type": "owner" }`, one `{ "to": "<label>", "type": "group", "label": "<label>" }` per labelled Group, and `{ "to": null, "type": "group", "label": "unlabelled" }` per Group without a label. An unlabelled Group cannot be chosen until the owner sends `/name <label>` in it.

### `zalo_bot/send`

Body fields:

- `to` (required): `"owner"` or a Group label.
- `text`: Markdown, sent with `parse_mode: markdown`. Text above 2000 characters is split into several messages.
- `image`: absolute local path of a JPEG, PNG or WebP image, at most 10 MB.
- `file`: absolute local path of a file type Zalo accepts (`.pdf`, `.doc(x)`, `.xls(x)`, `.ppt(x)`, `.odt`, `.ods`, `.odp`, `.rtf`, `.txt`, `.csv`, `.zip`, `.rar`, `.7z`, `.gz`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.mp3`, `.m4a`, `.aac`, `.wav`, `.mp4`, `.mov`), at most 50 MB.
- `botId`: required when more than one bot is configured.

Give `text`, `image` or `file`; `image` and `file` cannot be combined. Text is sent first, then the attachment.

Answers:

- `{ "sent": true, "id", "to", "parts" }`: Zalo confirmed every part.
- `{ "sent": false, "pending": true, "id", "note" }`: Zalo did not confirm within about 15 seconds, or the bot is in a Maintenance pause (the message waits for resumption). Check later with `{ "id": "<id>" }` and no `to`.
- `{ "sent": false, "note" }`: refused (unknown, unlabelled or ambiguous destination, bad attachment, missing `botId`). Nothing was sent.
- `{ "sent": false, "id", "error", "partsSent" }`: Zalo failed. `group_unavailable` means Zalo refused the Group (410 or 422): the Group is forgotten and nothing is resent until the owner addresses the bot there again. Quota errors are reported as they come; every message counts against the bot's monthly Zalo quota. `interrupted` (the plugin restarted), `network_error`, `invalid_response` and `send_unconfirmed` mean Zalo may have received some parts: ask the user to check Zalo before sending again.

### Recipe: remind later

To remind the owner at a set time, create a one-time scheduled task with `cron/jobs/create` that calls `zalo_bot/send`:

```json
{
  "name": "Zalo reminder: call the bank",
  "cron_expression": "2026-12-24T09:00",
  "max_runs": 1,
  "path": "zalo_bot/send",
  "params": { "to": "owner", "text": "**Reminder:** call the bank" }
}
```

The task calls `zalo_bot/send` directly, with no Agent turn; checked on a real bot on 2026-12-23. The cron skill calls `path` + `params` legacy, so if `cron/jobs/create` refuses it, create an agent task whose `message` asks the Agent to call `zalo_bot/send` with these params. Use a Group label in `to` to remind a Group. For a 5-field cron expression (for example `0 9 * * 1`), the reminder repeats; leave out `max_runs`.

## Guided first-time setup (private 1:1 over long polling)

1. **Check current status** with `zalo_bot/operator` (`{"action":"status"}`).
2. **If `tokenConfigured` is false**, ask the user to run this command in their terminal so the token never enters chat or shell history:

   It works in bash and zsh (zsh has no `read -p`, so the prompt is printed first):

   ```sh
   printf 'Zalo Bot token: '; IFS= read -rs ZALO_BOT_TOKEN; echo
   curl --noproxy '*' -sS -X POST http://127.0.0.1:54535/api/zalo_bot/operator \
     -H "Content-Type: application/json" \
     -d "$(node -e 'console.log(JSON.stringify({action:"token",token:process.argv[1]}))' "$ZALO_BOT_TOKEN")"
   unset ZALO_BOT_TOKEN
   ```

3. **Start polling** with `{"action":"polling/start"}`. If it returns `409 webhook_conflict`, explain that an existing webhook is set on Zalo and ask the user whether they want to stop/replace it or use webhook mode instead.
4. **If `owner` is not paired**, run `{"action":"pairing/start"}`, share the one-time code, ask the user to send it to the bot in a **1:1 Zalo chat**, and once sent call `zalo_bot/confirm_owner` so they can approve in Enconvo's native dialog. On `confirmation_unavailable`, follow the fallback under `zalo_bot/confirm_owner`.
5. **Bind the chat to a Project and Agent:**
   - Ask the user which Enconvo Project and Agent they want to connect, and look up the exact `projectId` and `agentKey` (`<extension>|<command>`) via Enconvo's workspace/agent Local API routes if available.
   - Leave Memory to Enconvo. Separate sessions do not isolate Memory, and synthetic compatibility turns may write to it.
   - Call `binding/set` with `chatId` (the paired owner's Zalo `userId` for 1:1), `projectId`, and `agentKey`.
6. **Verify** by asking the user to send `/status` or a short message to the bot in Zalo, then inspect `status` if needed.

## Troubleshooting


- **Webhook mode stopped receiving messages:** Call `webhook/test` and explain its `outcome` and `hint` (for example the tunnel is down, or a WAF/CDN answers 403).
- **No reply after pairing:** Call `status` and `binding/list` to confirm `polling.running` is true, `owner` is set, a binding exists, and `maintenance` is not paused.
- **Stuck or uncertain delivery:** Call `delivery/list`. Never auto-reconcile as `not_delivered` without confirming with the user whether the message already appeared in Zalo (to avoid duplicate sends).
- **Attachment rejected:** Only PNG, JPEG, WebP (<= 10 MB, <= 25 MP) and PDF (<= 50 MB, <= 100 pages) are supported.
- **Voice message gets "type instead":** The bot cannot transcribe voice yet; it asks the owner to type. Stickers are ignored on purpose. Links reach the Agent as text.
