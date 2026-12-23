# Any Enconvo session can send Proactive messages to the owner or a labelled Known Group

Accepted. Until now every outgoing message answered an owner message that the bot was processing. The owner wants reminders, reports and files to reach Zalo from any Enconvo session, the way `teams_bot/send` works, without first binding a chat to that session's Agent.

## Decision

- A public Local API route `zalo_bot/send` sends one **Proactive message** to exactly one destination. Any session, Agent or scheduled task may call it. No **Binding** is needed, and the message does not enter any bot session. The calling session keeps its own context.
- There are only two kinds of destination: `owner`, the **Bot owner**'s private chat, and a **Known Group** chosen by its **Group label**. The owner sets the label by addressing the bot in that Group with `/name <label>`. A label is unique per bot and case-insensitive. A Group without a label cannot be chosen, and raw chat IDs are never accepted or returned. `zalo_bot/conversations` lists the destinations.
- A message carries Markdown text, an image or a file. Files are given as local paths. Size limits and file types follow Zalo's own lists. Text over 2000 characters is split into several messages.
- The route waits about 15 seconds for Zalo's confirmation. After that it answers "pending" with an id that can be checked later. During a **Maintenance pause** the message waits for resumption.
- If Zalo refuses a Group (410 or 422), the route reports the error, the Group stops being known, and nothing is resent.
- There is no per-day cap. Every send counts against the bot's monthly Zalo quota (3,000 on the Basic plan), and quota errors are reported as they come.
- When more than one bot is configured, `botId` is required.

## Considered Options

- **Operator-only sending.** Rejected because scheduled tasks and other Agents could not notify the owner.
- **Any chat ID.** Rejected because it would break the owner-only rule ([ADR 0001](0001-owner-only.md)) and could send to a stranger by mistake.
- **Recording the message in the chat's bot session.** Rejected because Enconvo has no route to add a message to a session without running the Agent. Context belongs to the calling session.
- **Mentions.** Not offered. The Zalo Bot API has no mention field (checked 2026-12-23), so an `@name` would only be plain text.

## Consequences

Any session that can call Local API routes can post to the owner and to every labelled Group. Labelling a Group is the owner's explicit consent for that Group. Removing the bot from the Group withdraws it once the next send is refused.
