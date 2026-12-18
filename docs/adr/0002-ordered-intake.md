# Keep intake independent of execution

A maintenance pause retains incoming messages but suspends new agent calls and outgoing replies until resumption. A clarification also holds later requests in order: remind the owner to answer or skip the question rather than treating an unrelated request as an answer. This trades immediate processing for continuity without silently dropping requests.
