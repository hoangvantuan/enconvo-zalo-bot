# Owner dialogue for issue #1

Pairing is the only pre-activation private exchange. Enconvo displays a single-use code; the owner sends it privately to the bot and confirms the matching identity in Enconvo. Neither the first sender nor possession of the code alone authorizes agent access.

While a clarification is pending, infer from ordinary chat and the current question whether the owner is answering, skipping or making a new request. Require no command or question code. If intent is unclear, ask a short follow-up without consuming the pending question.

Match answers and skips internally to the live question, owner, session and generation. Keep new requests queued in order and remind the owner about the pending question. A skip does not cancel running actions; verify the previous turn is safe to leave before advancing. Never infer approval from chat. Approvals stay in Enconvo.

## Mixed and delayed messages

If one message answers a question and requests a follow-up, keep both intents. For “Bản 2, xong dịch sang tiếng Nhật luôn”, use the second PDF for the pending task, then translate that same version without asking the owner to repeat the request.

If a reply could belong to a closed question, explain that it closed and ask whether to resume the earlier task. Never apply the reply to a different question by default.

Resolve relative times against the original event time and time zone. If a reminder requested at 23:55 for 08:00 tomorrow is processed at 08:15 the next morning, explain that the time has passed and ask for a new time. Do not roll it forward automatically.

## Attachment retention

Configure retention per bot in hours or days, defaulting to 7 days from receipt. Reading an attachment does not extend its lifetime. Purge plugin-held images, PDFs, previews and extracted content at expiry, even during a maintenance pause or while work is queued. If the host was offline, purge expired copies before resuming work. Ask for a resend when needed. This setting does not control Enconvo chat history.

## Delivery and queue cleanup

After confirmed delivery of the complete reply, remove the request and reply bodies from the plugin queue. Keep only correlation identifiers and status for deduplication. Do not discard a queued follow-up from the same message before its own delivery.

If Zalo might have accepted a chunk or file but confirmation was lost, mark that item as “Chưa rõ đã gửi” in Enconvo. Do not retry automatically. Let the operator reconcile the outcome there without resending confirmed items or repeating agent actions.
