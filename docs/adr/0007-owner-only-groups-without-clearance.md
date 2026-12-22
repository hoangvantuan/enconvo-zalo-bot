# Owner-only Groups are always on, without whole-Group source clearance

Accepted. This supersedes the Group disclosure safeguards and the per-Group enabling in [ADR 0006](0006-optional-project-binding.md), and the real-bot release gate in [ADR 0005](0005-conversation-project-binding.md). Owner verification and the mention-or-reply trigger still apply.

The Bot owner is the only person who uses the bot, and accepts that Group members can read what the Agent replies. The plugin had no host check for "cleared for the whole Group", so every Group turn failed closed and Groups could not be used at all.

## Decision

- Groups work in every build, in every Group the bot belongs to. There is no per-Group enable or disable setting. To stop the bot in a Group, the owner removes the bot from that Group.
- Only the verified owner's mention of the bot or reply to a bot message starts a turn. Zalo delivers only mentions and replies in Groups and the payload has no mention field, so the plugin treats each delivered Group event as addressed and checks only the sender. Other members are rejected before downloads or Agent calls.
- The plugin does not check which knowledge bases, web search or Memory the Agent uses, and does not withhold Group results.
- A Group Binding still chooses a Project for that Group. `groupClearedKnowledgeBases` is still accepted by the operator API for compatibility, but it has no effect.

## Consequences

Anything the Agent can read may appear in any Group where the owner mentions the bot. The owner chooses an Agent whose sources are fine for those Groups. Group enable records saved by earlier versions are ignored.
