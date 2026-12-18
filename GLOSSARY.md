# Enconvo Zalo Bot

Private and group conversations with an Enconvo agent through Zalo.

## Language

**Bot owner**:
The person whose verified Zalo identity is the only permitted sender in v1.
_Avoid_: First sender, administrator

**Binding**:
The verified association of one Zalo conversation with a Project in the bot’s Workspace. Each **Group** and the **Bot owner**’s private chat have independent bindings to the bot’s agent.
_Avoid_: Active window, session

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
