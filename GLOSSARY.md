# Enconvo Zalo Bot

Private and group conversations with an Enconvo agent through Zalo.

## Language

**Bot owner**:
The person whose verified Zalo identity is the only permitted sender in v1.
_Avoid_: First sender, administrator

**Binding**:
An optional, verified association between a Zalo conversation and a Project in the bot’s Workspace. A **Binding** does not grant permission to use the bot or share Project content.
_Avoid_: Active window, session

**Standard session**:
An Enconvo session without a Project, specific to one bot and one authorized Zalo conversation.
_Avoid_: Default Project, fallback session

**Group**:
A Zalo conversation where the **Bot owner** can address the bot and other members can see its replies. Each group has its own conversation history even when it shares a Project with another group.
_Avoid_: Project, private chat

**Accepted message**:
A message retained for processing, not proof that its attachments are available or its task has finished.
_Avoid_: Completed request

**Maintenance pause**:
A state in which intake continues but new agent calls and outgoing replies wait for resumption.
_Avoid_: Disconnect

**Clarification**:
A question about missing information for the current request, distinct from permission to act.
_Avoid_: Approval
