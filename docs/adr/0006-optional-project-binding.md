# Separate bot access from Project selection

Group disclosure safeguards and Group enabling are superseded in part by [ADR 0007](0007-owner-only-groups-without-clearance.md).

Accepted. This supersedes the mandatory Binding in [ADR 0005](0005-conversation-project-binding.md), not its owner verification, group rollout or disclosure safeguards. Requiring a Project merely to authorize a conversation prevented ordinary Enconvo chats.

## Access and sessions

The verified Bot owner can use private chat and must enable each Group separately for each bot. In an enabled Group, only the verified owner's mention or reply to that bot qualifies. A Binding alone never enables a Group.

Without a Binding, open or continue a Standard session. If a configured Binding cannot be verified, stop; never silently switch to a Standard session. Keep sessions distinct per bot and chat, even with a shared Agent or Project.

Adding, changing or removing a Binding starts a fresh session for that chat. Changing a bot's Agent does so for all its chats. Keep previous histories in their original sessions; never resume them on switching back. Do not carry over pending work or deliver stale replies.

## Memory and sharing

This supersedes the requirement in [ADR 0004](0004-project-compatibility.md) to enforce independent Memory controls with reads and writes off by default. The other host compatibility checks still apply.

Use Enconvo's user-configured Memory reads and writes in both session types. Do not require writes to be off or impose a plugin-specific read scope. Separate sessions do not imply separate Memory. Only use sources cleared for the entire Group; when uncertain, withhold the content and give a neutral notice.

## Bot settings

Preserve the existing bot configuration on upgrade. In plugin settings, list bots and allow the owner to add, edit, enable or disable each independently. Each bot selects one Agent; several bots may select the same Agent without sharing credentials, group permissions, Bindings or sessions.
