# Owner-only Groups run without whole-Group source clearance

Accepted. This supersedes the Group disclosure safeguards kept by [ADR 0006](0006-optional-project-binding.md) and the real-bot release gate in [ADR 0005](0005-conversation-project-binding.md). Owner verification and the mention-or-reply trigger still apply.

The Bot owner is the only person who uses the bot, and accepts that Group members can read what the Agent replies. The plugin had no host check for "cleared for the whole Group", so every Group turn failed closed and Groups could not be used at all.

## Decision

- Groups work in every build. Zalo sends no event when the bot joins a Group, so a Group the operator never configured is enabled for that bot by the verified owner's first mention or reply. A Group the operator disabled stays off until the operator enables it again; a Binding alone never enables it.
- In an enabled Group, only the verified owner's mention of the bot or reply to a bot message starts a turn. Other members, passive traffic and quoted impersonation are rejected before downloads or Agent calls.
- The plugin does not check which knowledge bases, web search or Memory the Agent uses, and does not withhold Group results. Disabling a Group still retires pending replies, Clarifications and retries for it.
- `groupClearedKnowledgeBases` is still accepted by the operator API for compatibility, but it has no effect.

## Consequences

Anything the Agent can read may appear in a Group the owner enabled. Before enabling a Group, the owner chooses an Agent whose sources are fine for that Group.
