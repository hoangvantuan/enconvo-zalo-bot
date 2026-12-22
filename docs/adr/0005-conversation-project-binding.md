# Bind Projects to conversations, not to the bot

The Group release gate is superseded by [ADR 0007](0007-owner-only-groups-without-clearance.md).

The same bot serves multiple groups and the owner's private chat. Bind each explicitly in Enconvo by verified bot and chat identity, never by group name or the last active Project. Keep one agent per bot and one session per conversation, even when two conversations share a Project.

## Consequences for issue #1

Group support is in scope for v1. Replace blanket group rejection with rejection of unbound groups, non-owner senders and unsolicited group traffic. Only the verified owner can invoke the bot by mentioning it or replying to its message. The audience is the group, not just the caller.

Verify the original chat and binding before execution and delivery. Never carry pending questions, attachments, summaries or replies between chats. Rebinding one group invalidates its prior session without resetting other groups. Project resources are not isolated by separate sessions alone.

Private chat can ship independently. Enable group support only after a real bot demonstrates group access, owner identification, mention and reply handling and correct routing. See [Zalo group guide](https://bot.zaloplatforms.com/docs/build-bot-interaction-with-group/).

Test two groups and a private chat with distinct facts, including two chats bound to the same Project. Verify that non-owner mentions, quoted owner text and unbound groups trigger no agent call, and that stale results cannot reach another chat after a rebind.

## Group disclosure boundary

An owner's right to invoke the bot does not authorize disclosure to the group. Project binding grants no blanket sharing rights. Use only sources explicitly cleared for the entire destination group. Enforce scope before retrieval and recheck it before sending any text, clarification or attachment, including retries.

If permission is missing or uncertain, withhold the result and send only a neutral notice asking the owner to review in Enconvo. Do not expose restricted names, excerpts, figures, links or files. Test with a restricted payroll document and with access revoked between generation and delivery: neither case may reveal the document or its contents.
