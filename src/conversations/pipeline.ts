import { createHash } from "node:crypto";

import type { LogEntry, LogSink } from "../pairing/types.ts";
import type {
    AuthorizedMessageContext,
    NormalizedInboundMessage,
    OwnerRecord,
    VerifiedBot,
} from "../pairing/types.ts";
import {
    ambiguousNotice,
    approvalNotice,
    buildQuestionPrompt,
    classifyPendingReply,
    closedQuestionNotice,
    heldRequestNotice,
    isDeclineReply,
    isResumeReply,
    isSkipReply,
    overdueNotice,
    resolveNewTimeReply,
    resolveTimeZone,
} from "./clarification.ts";
import type { ConversationOutcome, QuestionContinuationScope, StoredPendingQuestion } from "./types.ts";
import type { ConversationService } from "./service.ts";
import { classifyDeliveryFailure, extractReceiptId, splitUnicodeText } from "./delivery.ts";
import type {
    ConversationSummary,
    DeliveryItemView,
    EnqueueInboundInput,
    ReconcileResumeSummary,
    ResultRouting,
    SqliteConversationStore,
    StoredInboundMessage,
    StoredOutboxItem,
} from "./sqlite-store.ts";

export interface AuthorizationSnapshot {
    bot: VerifiedBot | null;
    owner: OwnerRecord | null;
}

export interface ConversationPipelineOptions {
    store: SqliteConversationStore;
    conversations: ConversationService;
    sendMessage: (input: {
        botId: string;
        token: string;
        chatId: string;
        text: string;
        messageId: string;
        chunkIndex: number;
    }) => Promise<unknown>;
    getAuthorization: (botId: string) => Promise<AuthorizationSnapshot | null>;
    getToken: (botId: string) => Promise<string | null>;
    logger?: LogSink;
    onConversationOutcome?: (outcome: ConversationOutcome) => void;
    now?: () => number;
    retryBaseMs?: number;
    maxAttempts?: number;
    processingEnabled?: boolean;
    timeZone?: string;
}

export interface DeliveryListResult {
    ok: true;
    maintenance: boolean;
    deliveries: DeliveryItemView[];
    conversation: ConversationSummary;
}

export interface ReconcileDeliveryInput {
    messageId?: unknown;
    chunkIndex?: unknown;
    outcome?: unknown;
    receiptId?: unknown;
}

export interface ReconcileDeliveryResult {
    ok: boolean;
    error?: string;
    detail?: string;
    outcome?: "requeued" | "marked_delivered" | "unchanged";
    delivery?: DeliveryItemView | null;
    conversation?: ConversationSummary;
}

export interface MaintenanceResult {
    ok: boolean;
    error?: string;
    maintenance: boolean;
    reconciled?: ReconcileResumeSummary;
    conversation: ConversationSummary;
}

type DeliveryStepResult = "continue" | "stop";

function chatKey(botId: string, chatId: string): string {
    return `${botId}\u0000${chatId}`;
}

function defaultLogger(entry: LogEntry): void {
    process.stderr.write(`${JSON.stringify(entry)}\n`);
}

function detectCommand(text: string): "status" | "new" | null {
    const trimmed = text.trim();
    if (trimmed === "/status") return "status";
    if (trimmed === "/new") return "new";
    return null;
}

function conversationAlias(botId: string, chatId: string): string {
    const digest = createHash("sha256").update(`${botId}\u0000${chatId}`).digest("hex").slice(0, 12);
    return `conv-${digest}`;
}

export class ConversationPipeline {
    private readonly store: SqliteConversationStore;
    private readonly conversations: ConversationService;
    private readonly sendMessage: ConversationPipelineOptions["sendMessage"];
    private readonly getAuthorization: ConversationPipelineOptions["getAuthorization"];
    private readonly getToken: ConversationPipelineOptions["getToken"];
    private readonly logger: LogSink;
    private readonly onConversationOutcome?: (outcome: ConversationOutcome) => void;
    private readonly now: () => number;
    private readonly retryBaseMs: number;
    private readonly maxAttempts: number;
    private readonly processingEnabled: boolean;
    private readonly timeZone: string;
    private readonly activeChats = new Map<string, Promise<void>>();
    private readonly activeCommands = new Map<string, Promise<void>>();
    private readonly controlLocks = new Map<string, Promise<void>>();
    private timer: NodeJS.Timeout | null = null;
    private pendingSchedule = false;
    private stopping = false;

    constructor(options: ConversationPipelineOptions) {
        this.store = options.store;
        this.conversations = options.conversations;
        this.sendMessage = options.sendMessage;
        this.getAuthorization = options.getAuthorization;
        this.getToken = options.getToken;
        this.logger = options.logger ?? defaultLogger;
        this.onConversationOutcome = options.onConversationOutcome;
        this.now = options.now ?? Date.now;
        this.retryBaseMs = Math.max(1, options.retryBaseMs ?? 100);
        this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
        this.processingEnabled = options.processingEnabled !== false;
        this.timeZone = resolveTimeZone(options.timeZone);
        if (this.store.exists()) this.store.recover(this.now());
        if (this.processingEnabled) this.requestSchedule();
    }

    async enqueue(
        message: NormalizedInboundMessage,
        context: AuthorizedMessageContext,
    ): Promise<"accepted" | "duplicate" | "ignored"> {
        const botId = typeof context.botId === "string" ? context.botId.trim() : "";
        const owner = context.owner;
        if (!botId || !owner) return "ignored";
        if (message.chat?.type !== "PRIVATE") return "ignored";
        if (message.from?.isBot === true) return "ignored";
        if (message.from?.id !== owner.userId) return "ignored";
        if (message.chat?.id !== owner.chatId) return "ignored";
        if (message.eventName !== "message.text.received") return "ignored";
        if (typeof message.text !== "string") return "ignored";
        const input: EnqueueInboundInput = {
            botId,
            messageId: message.messageId,
            chatId: message.chat.id,
            chatType: message.chat.type,
            fromId: message.from.id,
            fromDisplayName: message.from.displayName,
            isBot: message.from.isBot,
            eventName: message.eventName,
            eventDate: message.date,
            text: message.text,
            ownerUserId: owner.userId,
            ownerChatId: owner.chatId,
            command: detectCommand(message.text),
            now: this.now(),
        };
        const result = this.store.enqueueInbound(input);
        if (!result.accepted) return "duplicate";
        this.requestSchedule();
        return "accepted";
    }

    summary(botId: string): ConversationSummary {
        return this.store.summary(botId);
    }

    listDeliveries(botId: string): DeliveryListResult {
        const id = typeof botId === "string" ? botId.trim() : "";
        return {
            ok: true,
            maintenance: id ? this.store.isMaintenance(id) : false,
            deliveries: id ? this.store.listDeliveries(id) : [],
            conversation: this.store.summary(id),
        };
    }

    async reconcileDelivery(botId: string, input: ReconcileDeliveryInput): Promise<ReconcileDeliveryResult> {
        const id = typeof botId === "string" ? botId.trim() : "";
        if (!id) return { ok: false, error: "bot_id_required" };
        const messageId = typeof input.messageId === "string" ? input.messageId.trim() : "";
        if (!messageId) return { ok: false, error: "message_id_required" };
        const chunkIndex = input.chunkIndex;
        if (typeof chunkIndex !== "number" || !Number.isInteger(chunkIndex) || chunkIndex < 0) {
            return { ok: false, error: "invalid_chunk_index" };
        }
        const outcome = input.outcome;
        if (outcome !== "delivered" && outcome !== "not_delivered") {
            return { ok: false, error: "invalid_outcome" };
        }
        let receiptId: string | null = null;
        if (input.receiptId !== undefined && input.receiptId !== null) {
            if (typeof input.receiptId !== "string") return { ok: false, error: "invalid_receipt_id" };
            receiptId = input.receiptId.trim().slice(0, 200) || null;
        }
        const lockKey = `${id}\u0000${messageId}\u0000${chunkIndex}`;
        return this.serializeControl(lockKey, async () => {
            const item = this.store.getOutboxItem(id, messageId, chunkIndex);
            if (!item) {
                return {
                    ok: false,
                    error: "delivery_not_found",
                    detail: "The delivery item was not found for this bot.",
                    conversation: this.store.summary(id),
                };
            }
            if (outcome === "delivered") {
                const result = this.store.confirmChunkDelivered({
                    botId: id,
                    messageId,
                    chunkIndex,
                    receiptId: receiptId ?? "operator_confirmed",
                    now: this.now(),
                });
                if (!result.found) {
                    return {
                        ok: false,
                        error: "delivery_not_found",
                        detail: "The delivery item was not found for this bot.",
                        conversation: this.store.summary(id),
                    };
                }
                if (result.changed) {
                    this.log("info", "delivery_reconciled", {
                        botId: id,
                        chunkIndex,
                        outcome: "marked_delivered",
                    });
                    this.requestSchedule();
                }
                return {
                    ok: true,
                    outcome: result.changed ? "marked_delivered" : "unchanged",
                    delivery: this.deliveryView(id, messageId, chunkIndex),
                    conversation: this.store.summary(id),
                };
            }
            if (item.status === "pending" || item.status === "sending" || item.status === "delivered") {
                return {
                    ok: true,
                    outcome: "unchanged",
                    delivery: this.deliveryView(id, messageId, chunkIndex),
                    conversation: this.store.summary(id),
                };
            }
            const authorized = await this.authorizeDelivery(item);
            if (!authorized.ok) {
                this.log("warn", "delivery_reconcile_blocked", {
                    botId: id,
                    chunkIndex,
                    code: authorized.code,
                });
                return {
                    ok: false,
                    error: authorized.code,
                    detail: "Delivery authorization could not be verified.",
                    delivery: this.deliveryView(id, messageId, chunkIndex),
                    conversation: this.store.summary(id),
                };
            }
            const result = this.store.requeueChunk({
                botId: id,
                messageId,
                chunkIndex,
                now: this.now(),
            });
            if (!result.found) {
                return {
                    ok: false,
                    error: "delivery_not_found",
                    detail: "The delivery item was not found for this bot.",
                    conversation: this.store.summary(id),
                };
            }
            if (result.earlierUnresolved) {
                return {
                    ok: false,
                    error: "earlier_chunk_unresolved",
                    detail: "Earlier chunks must be reconciled before this chunk.",
                    delivery: this.deliveryView(id, messageId, chunkIndex),
                    conversation: this.store.summary(id),
                };
            }
            if (result.changed) {
                this.log("info", "delivery_reconciled", {
                    botId: id,
                    chunkIndex,
                    outcome: "requeued",
                });
                if (!this.store.isMaintenance(id)) this.requestSchedule();
            }
            return {
                ok: true,
                outcome: result.changed ? "requeued" : "unchanged",
                delivery: this.deliveryView(id, messageId, chunkIndex),
                conversation: this.store.summary(id),
            };
        });
    }

    pauseMaintenance(botId: string): MaintenanceResult {
        const id = typeof botId === "string" ? botId.trim() : "";
        if (!id) {
            return { ok: false, error: "bot_id_required", maintenance: false, conversation: this.store.summary("") };
        }
        this.store.setMaintenance(id, true, this.now());
        this.log("info", "maintenance_paused", { botId: id });
        return { ok: true, maintenance: true, conversation: this.store.summary(id) };
    }

    resumeMaintenance(botId: string): MaintenanceResult {
        const id = typeof botId === "string" ? botId.trim() : "";
        if (!id) {
            return { ok: false, error: "bot_id_required", maintenance: false, conversation: this.store.summary("") };
        }
        const activeChatIds: string[] = [];
        for (const key of this.activeChats.keys()) {
            const separator = key.indexOf("\u0000");
            if (separator > 0 && key.slice(0, separator) === id) {
                activeChatIds.push(key.slice(separator + 1));
            }
        }
        const reconciled = this.store.reconcileBeforeResume(id, activeChatIds, this.now());
        this.store.setMaintenance(id, false, this.now());
        this.log("info", "maintenance_resumed", { botId: id });
        if (this.processingEnabled) this.requestSchedule();
        return {
            ok: true,
            maintenance: false,
            reconciled,
            conversation: this.store.summary(id),
        };
    }

    private deliveryView(botId: string, messageId: string, chunkIndex: number): DeliveryItemView | null {
        return (
            this.store
                .listDeliveries(botId)
                .find((entry) => entry.messageId === messageId && entry.chunkIndex === chunkIndex) ?? null
        );
    }

    private requestSchedule(): void {
        if (!this.processingEnabled || this.stopping) return;
        if (this.pendingSchedule) return;
        this.pendingSchedule = true;
        queueMicrotask(() => {
            this.pendingSchedule = false;
            if (!this.stopping) this.schedule();
        });
    }

    private schedule(): void {
        if (!this.processingEnabled || this.stopping) return;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        for (const pair of this.store.listPendingCommandChats()) {
            if (this.store.isMaintenance(pair.botId)) continue;
            const key = chatKey(pair.botId, pair.chatId);
            if (this.activeCommands.has(key)) continue;
            this.spawnCommand(key, pair.botId, pair.chatId);
        }
        const now = this.now();
        for (const pair of this.store.listQueuedFollowupChats()) {
            if (this.store.isMaintenance(pair.botId)) continue;
            const promoted = this.store.promoteFollowups(pair.botId, pair.chatId, now);
            if (promoted > 0) {
                this.log("info", "followup_queued", { botId: pair.botId, promoted });
            }
        }
        let earliest: number | null = null;
        for (const chat of this.store.listActiveChats()) {
            if (this.store.isMaintenance(chat.botId)) continue;
            const key = chatKey(chat.botId, chat.chatId);
            if (this.activeChats.has(key)) continue;
            const work = this.store.nextChatWork(chat.botId, chat.chatId, now);
            if (!work) continue;
            if (work.kind === "wait") {
                earliest = earliest === null ? work.dueAt : Math.min(earliest, work.dueAt);
                continue;
            }
            this.spawnChat(key, chat.botId, chat.chatId);
        }
        if (earliest !== null) {
            const delay = Math.max(1, earliest - now);
            this.timer = setTimeout(() => {
                this.timer = null;
                this.schedule();
            }, delay);
            this.timer.unref?.();
        }
    }

    private spawnChat(key: string, botId: string, chatId: string): void {
        const promise = this.runChat(botId, chatId)
            .catch(() => {
                this.log("warn", "conversation_worker_failed", { botId });
            })
            .finally(() => {
                this.activeChats.delete(key);
                this.requestSchedule();
            });
        this.activeChats.set(key, promise);
    }

    private spawnCommand(key: string, botId: string, chatId: string): void {
        const promise = this.runCommands(botId, chatId)
            .catch(() => {
                this.log("warn", "command_worker_failed", { botId });
            })
            .finally(() => {
                this.activeCommands.delete(key);
                this.requestSchedule();
            });
        this.activeCommands.set(key, promise);
    }

    private async runCommands(botId: string, chatId: string): Promise<void> {
        while (!this.stopping && !this.store.isMaintenance(botId)) {
            const row = this.store.claimNextCommand(botId, chatId, this.now());
            if (!row) break;
            await this.processCommand(row);
        }
    }

    private async processCommand(row: StoredInboundMessage): Promise<void> {
        const auth = await this.getAuthorization(row.botId);
        if (this.store.isMaintenance(row.botId)) {
            this.store.releaseCommandClaim(row.seq, this.now());
            return;
        }
        if (!this.matchesInboundAuthorization(row, auth)) {
            this.store.finishInbox(row.seq, "blocked", "owner_changed", this.now());
            this.emit({
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                blocker: { code: "owner_changed", detail: "The current bot owner no longer matches this message." },
                agentCalled: false,
            });
            this.log("warn", "command_blocked", { botId: row.botId, code: "owner_changed" });
            return;
        }
        if (row.command === "status") {
            await this.processStatusCommand(row);
            return;
        }
        if (row.command === "new") {
            await this.processNewCommand(row);
            return;
        }
        this.store.finishInbox(row.seq, "blocked", "unknown_command", this.now());
    }

    private async processStatusCommand(row: StoredInboundMessage): Promise<void> {
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        if (this.store.isMaintenance(row.botId)) {
            this.store.releaseCommandClaim(row.seq, this.now());
            return;
        }
        const alias = conversationAlias(row.botId, row.chatId);
        const state = !binding
            ? "unbound"
            : this.store.hasOtherActiveWork(row.botId, row.chatId, row.seq)
              ? "busy"
              : "idle";
        const chunks = splitUnicodeText(`Conversation ${alias}: ${state}`, 2000);
        const routing: ResultRouting = binding
            ? {
                  botId: row.botId,
                  chatId: row.chatId,
                  messageId: row.messageId,
                  ownerUserId: row.ownerUserId,
                  ownerChatId: row.ownerChatId,
                  projectId: binding.projectId,
                  agentKey: binding.agentKey,
                  bindingRevision: binding.revision,
                  bindingGeneration: binding.generation,
                  hostSessionId: binding.hostSessionId ?? "",
              }
            : {
                  botId: row.botId,
                  chatId: row.chatId,
                  messageId: row.messageId,
                  ownerUserId: row.ownerUserId,
                  ownerChatId: row.ownerChatId,
                  projectId: "",
                  agentKey: "",
                  bindingRevision: 0,
                  bindingGeneration: 0,
                  hostSessionId: "",
              };
        const now = this.now();
        try {
            this.store.saveCommandReply(row.seq, routing, chunks, now);
        } catch {
            this.store.finishInbox(row.seq, "failed", "result_persist_failed", now);
            this.log("warn", "command_reply_persist_failed", { botId: row.botId });
            return;
        }
        this.log("info", "status_command_queued", { botId: row.botId });
    }

    private async processNewCommand(row: StoredInboundMessage): Promise<void> {
        const now = this.now();
        this.store.clearPendingQuestions(row.botId, row.chatId, now);
        this.store.cancelQueuedFollowups(row.botId, row.chatId, now);
        this.store.clearChatPaused(row.botId, row.chatId, now);
        const held = this.store.holdOlderWork(row.botId, row.chatId, row.seq, now);
        const reset = await this.conversations.resetConversation(row.botId, row.chatId, row.messageId);
        if (!reset.ok) {
            this.store.finishInbox(row.seq, "blocked", reset.blocker.code, now);
            this.log("warn", "conversation_reset_blocked", { botId: row.botId, code: reset.blocker.code });
            return;
        }
        this.store.finishInbox(row.seq, "delivered", null, now);
        this.log("info", "conversation_reset", { botId: row.botId, held });
    }

    private async runChat(botId: string, chatId: string): Promise<void> {
        while (!this.stopping && !this.store.isMaintenance(botId)) {
            const work = this.store.nextChatWork(botId, chatId, this.now());
            if (!work || work.kind === "wait") break;
            if (work.kind === "process") {
                await this.processMessage(work.seq);
                continue;
            }
            const result = await this.deliverItem(work.item);
            if (result === "stop") break;
        }
    }

    private async processMessage(seq: number): Promise<void> {
        const row = this.store.claimAccepted(seq, this.now());
        if (!row) return;
        if (this.store.isMaintenance(row.botId) || this.store.isChatPaused(row.botId, row.chatId)) {
            this.store.releaseInboxClaim(seq, this.now());
            return;
        }
        if (row.text === null) {
            this.store.finishInbox(row.seq, "blocked", "text_unavailable", this.now());
            return;
        }
        const auth = await this.getAuthorization(row.botId);
        if (this.store.isMaintenance(row.botId)) {
            this.store.releaseInboxClaim(seq, this.now());
            return;
        }
        const current = this.store.getInbox(seq);
        if (!current || current.status !== "running") return;
        if (!this.matchesInboundAuthorization(row, auth)) {
            this.store.finishInbox(row.seq, "blocked", "owner_changed", this.now());
            this.emit({
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                blocker: { code: "owner_changed", detail: "The current bot owner no longer matches this message." },
                agentCalled: false,
            });
            this.log("warn", "conversation_blocked", { botId: row.botId, code: "owner_changed" });
            return;
        }
        const pending = this.store.getActivePendingQuestion(row.botId, row.chatId);
        if (pending) {
            const scoped = await this.pendingScopeIsCurrent(row, pending);
            if (!scoped) {
                const now = this.now();
                this.store.clearPendingQuestions(row.botId, row.chatId, now, "scope_mismatch");
                this.store.finishAwaitingOrigin(pending.originSeq, now);
                this.log("warn", "pending_question_scope_mismatch", { botId: row.botId });
                await this.processFreshTurn(row, auth!);
                return;
            }
            await this.processPendingReply(row, pending, auth!);
            return;
        }
        await this.processFreshTurn(row, auth!);
    }

    private async pendingScopeIsCurrent(row: StoredInboundMessage, pending: StoredPendingQuestion): Promise<boolean> {
        if (pending.botId !== row.botId || pending.chatId !== row.chatId) return false;
        if (pending.ownerUserId !== row.ownerUserId || pending.ownerChatId !== row.ownerChatId) return false;
        if (pending.ownerChatId !== pending.chatId) return false;
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        if (!binding) return false;
        if (binding.projectId !== pending.projectId || binding.agentKey !== pending.agentKey) return false;
        if (binding.revision !== pending.bindingRevision || binding.generation !== pending.bindingGeneration) return false;
        return binding.hostSessionId === pending.hostSessionId;
    }

    private async processFreshTurn(row: StoredInboundMessage, auth: AuthorizationSnapshot): Promise<void> {
        const message: NormalizedInboundMessage = {
            eventName: row.eventName,
            messageId: row.messageId,
            date: row.eventDate,
            from: { id: row.fromId, displayName: row.fromDisplayName, isBot: row.isBot },
            chat: { id: row.chatId, type: row.chatType },
            text: row.text,
        };
        const context: AuthorizedMessageContext = {
            botId: row.botId,
            bot: auth.bot,
            owner: auth.owner,
        };
        let outcome: ConversationOutcome;
        try {
            outcome = await this.conversations.handleMessage(message, context);
        } catch {
            outcome = {
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                blocker: {
                    code: "isolation_check_failed",
                    detail: "Isolation could not be verified; the turn was withheld.",
                },
                agentCalled: false,
            };
        }
        await this.applyOutcome(row, outcome, null);
    }

    private scopeFromPending(row: StoredInboundMessage, pending: StoredPendingQuestion): QuestionContinuationScope {
        return {
            botId: pending.botId,
            chatId: pending.chatId,
            ownerUserId: pending.ownerUserId,
            ownerChatId: pending.ownerChatId,
            projectId: pending.projectId,
            agentKey: pending.agentKey,
            bindingRevision: pending.bindingRevision,
            bindingGeneration: pending.bindingGeneration,
            hostSessionId: pending.hostSessionId,
            questionId: pending.questionId,
        };
    }

    private routingFromScope(
        row: StoredInboundMessage,
        scope: {
            projectId: string;
            agentKey: string;
            bindingRevision: number;
            bindingGeneration: number;
            hostSessionId: string;
        },
    ): ResultRouting {
        return {
            botId: row.botId,
            chatId: row.chatId,
            messageId: row.messageId,
            ownerUserId: row.ownerUserId,
            ownerChatId: row.ownerChatId,
            projectId: scope.projectId,
            agentKey: scope.agentKey,
            bindingRevision: scope.bindingRevision,
            bindingGeneration: scope.bindingGeneration,
            hostSessionId: scope.hostSessionId,
        };
    }

    private persistReply(
        row: StoredInboundMessage,
        routing: ResultRouting,
        text: string,
        now: number,
    ): boolean {
        const chunks = splitUnicodeText(text, 2000);
        if (chunks.length === 0) {
            this.store.finishInbox(row.seq, "delivered", null, now);
            return true;
        }
        try {
            this.store.saveResultAndMarkReady(row.seq, routing, chunks, now);
            return true;
        } catch {
            this.store.finishInbox(row.seq, "failed", "result_persist_failed", this.now());
            this.emit({
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                blocker: { code: "result_persist_failed", detail: "The reply could not be persisted for delivery." },
                agentCalled: true,
            });
            this.log("warn", "result_persist_failed", { botId: row.botId });
            return false;
        }
    }

    private persistPrompt(
        row: StoredInboundMessage,
        routing: ResultRouting,
        text: string,
        status: "awaiting_question" | "awaiting_approval",
        now: number,
    ): boolean {
        const chunks = splitUnicodeText(text, 2000);
        try {
            this.store.saveQuestionPrompt(row.seq, routing, chunks, status, now);
            return true;
        } catch {
            this.store.finishInbox(row.seq, "failed", "result_persist_failed", this.now());
            this.emit({
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                blocker: { code: "result_persist_failed", detail: "The reply could not be persisted for delivery." },
                agentCalled: true,
            });
            this.log("warn", "result_persist_failed", { botId: row.botId });
            return false;
        }
    }

    private saveNoticeReply(
        row: StoredInboundMessage,
        pending: StoredPendingQuestion,
        text: string,
    ): void {
        const now = this.now();
        const routing = this.routingFromScope(row, pending);
        this.persistReply(row, routing, text, now);
    }

    private async safeContinuation(
        work: () => Promise<ConversationOutcome>,
        row: StoredInboundMessage,
        pending: StoredPendingQuestion,
    ): Promise<ConversationOutcome> {
        try {
            return await work();
        } catch {
            return {
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                projectId: pending.projectId,
                agentKey: pending.agentKey,
                hostSessionId: pending.hostSessionId,
                bindingRevision: pending.bindingRevision,
                bindingGeneration: pending.bindingGeneration,
                blocker: { code: "isolation_check_failed", detail: "Isolation could not be verified; the turn was withheld." },
                agentCalled: false,
            };
        }
    }

    private answerInputFor(pending: StoredPendingQuestion, text: string) {
        const normalized = text.trim().toLowerCase();
        const match = pending.options.find(
            (option) => option.value.trim().toLowerCase() === normalized || option.label.trim().toLowerCase() === normalized,
        );
        return match ? { text, values: [match.value] } : { text };
    }

    private queueFollowup(row: StoredInboundMessage, text: string): number {
        return this.store.queueFollowup({
            botId: row.botId,
            chatId: row.chatId,
            ownerUserId: row.ownerUserId,
            ownerChatId: row.ownerChatId,
            fromId: row.fromId,
            fromDisplayName: row.fromDisplayName,
            isBot: row.isBot,
            eventName: row.eventName,
            eventDate: row.eventDate,
            text,
            sourceMessageId: row.messageId,
            now: this.now(),
        });
    }

    private async processPendingReply(
        row: StoredInboundMessage,
        pending: StoredPendingQuestion,
        auth: AuthorizationSnapshot,
    ): Promise<void> {
        const text = row.text ?? "";
        if (pending.status === "paused") {
            this.store.setChatPaused(row.botId, row.chatId, "continuation_paused", this.now());
            this.store.finishInbox(row.seq, "blocked", "continuation_paused", this.now());
            return;
        }
        const scope = this.scopeFromPending(row, pending);
        if (pending.status === "closed_prompt") {
            if (isResumeReply(text)) {
                const outcome = await this.safeContinuation(
                    () => this.conversations.resumeEarlierTask(scope),
                    row,
                    pending,
                );
                await this.applyOutcome(row, outcome, pending);
                return;
            }
            if (isDeclineReply(text)) {
                const now = this.now();
                this.store.clearPendingQuestions(row.botId, row.chatId, now, "declined");
                this.store.finishAwaitingOrigin(pending.originSeq, now);
                if (this.persistReply(row, this.routingFromScope(row, pending), "Okay. The earlier task will not be resumed.", now)) {
                    this.log("info", "closed_question_declined", { botId: row.botId });
                }
                return;
            }
            this.saveNoticeReply(row, pending, closedQuestionNotice());
            this.log("info", "closed_question_reasked", { botId: row.botId });
            return;
        }
        if (pending.status === "awaiting_approval") {
            const outcome = await this.safeContinuation(
                () => this.conversations.reconcileQuestion(scope),
                row,
                pending,
            );
            if (outcome.status === "awaiting_approval") {
                const now = this.now();
                this.store.updatePendingQuestion(pending.id, { status: "awaiting_approval", updatedAt: now });
                if (this.persistReply(row, this.routingFromScope(row, pending), approvalNotice(), now)) {
                    this.emit(outcome);
                    this.log("info", "host_approval_waiting", { botId: row.botId });
                }
                return;
            }
            await this.applyOutcome(row, outcome, pending);
            return;
        }
        if (pending.kind === "overdue") {
            if (isSkipReply(text)) {
                const now = this.now();
                this.store.clearPendingQuestions(row.botId, row.chatId, now, "skipped");
                this.store.finishAwaitingOrigin(pending.originSeq, now);
                if (this.persistReply(row, this.routingFromScope(row, pending), "Skipped that question.", now)) {
                    this.log("info", "overdue_request_skipped", { botId: row.botId });
                }
                return;
            }
            const resolved = resolveNewTimeReply(text, this.now(), this.timeZone);
            if (!resolved || resolved.overdue) {
                this.saveNoticeReply(row, pending, overdueNotice());
                this.log("info", "overdue_request_reasked", { botId: row.botId });
                return;
            }
            const origin = this.store.getInbox(pending.originSeq);
            const originalText = origin?.text ?? "";
            if (!originalText) {
                const blocked: ConversationOutcome = {
                    status: "blocked",
                    botId: row.botId,
                    chatId: row.chatId,
                    projectId: pending.projectId,
                    agentKey: pending.agentKey,
                    hostSessionId: pending.hostSessionId,
                    bindingRevision: pending.bindingRevision,
                    bindingGeneration: pending.bindingGeneration,
                    blocker: { code: "overdue_context_missing", detail: "The earlier request is no longer available." },
                    agentCalled: false,
                };
                await this.applyOutcome(row, blocked, pending);
                return;
            }
            const outcome = await this.safeContinuation(
                () => this.conversations.resumeOverdueRequest(scope, originalText, text),
                row,
                pending,
            );
            await this.applyOutcome(row, outcome, pending);
            return;
        }
        const classified = classifyPendingReply(text, {
            title: pending.title,
            message: pending.message,
            mode: pending.mode,
            options: pending.options,
        });
        if (classified.kind === "skip") {
            const outcome = await this.safeContinuation(
                () => this.conversations.skipQuestion(scope),
                row,
                pending,
            );
            await this.applyOutcome(row, outcome, pending);
            return;
        }
        if (classified.kind === "new_request") {
            this.queueFollowup(row, text);
            this.saveNoticeReply(row, pending, heldRequestNotice());
            this.log("info", "request_held_for_question", { botId: row.botId });
            return;
        }
        if (classified.kind === "ambiguous") {
            this.saveNoticeReply(row, pending, ambiguousNotice());
            this.log("info", "clarification_ambiguous", { botId: row.botId });
            return;
        }
        if (classified.kind === "mixed") {
            this.queueFollowup(row, classified.followUp);
            if (!classified.answer) {
                this.saveNoticeReply(row, pending, ambiguousNotice());
                this.log("info", "clarification_ambiguous", { botId: row.botId });
                return;
            }
            const outcome = await this.safeContinuation(
                () => this.conversations.answerQuestion(scope, this.answerInputFor(pending, classified.answer)),
                row,
                pending,
            );
            await this.applyOutcome(row, outcome, pending);
            this.log("info", "mixed_reply_processed", { botId: row.botId });
            return;
        }
        const outcome = await this.safeContinuation(
            () => this.conversations.answerQuestion(scope, this.answerInputFor(pending, classified.answer)),
            row,
            pending,
        );
        await this.applyOutcome(row, outcome, pending);
    }

    private async applyOutcome(
        row: StoredInboundMessage,
        outcome: ConversationOutcome,
        pending: StoredPendingQuestion | null,
    ): Promise<void> {
        const afterTurn = this.store.getInbox(row.seq);
        if (!afterTurn || afterTurn.status !== "running") return;
        const now = this.now();
        if (outcome.status === "blocked") {
            if (pending) {
                this.store.setChatPaused(row.botId, row.chatId, outcome.blocker.code, now);
                this.store.updatePendingQuestion(pending.id, { status: "paused", updatedAt: now });
            }
            this.store.finishInbox(row.seq, "blocked", outcome.blocker.code, now);
            this.emit(outcome);
            this.log("warn", "conversation_blocked", { botId: row.botId, code: outcome.blocker.code });
            return;
        }
        if (outcome.status === "paused") {
            this.store.setChatPaused(row.botId, row.chatId, outcome.blocker.code, now);
            if (pending) {
                this.store.updatePendingQuestion(pending.id, { status: "paused", originSeq: row.seq, updatedAt: now });
                if (pending.originSeq !== row.seq) this.store.finishAwaitingOrigin(pending.originSeq, now);
            }
            const routing = this.routingFromScope(row, outcome);
            const notice =
                "This conversation is paused because safe continuation could not be verified. Please review it in Enconvo or start a new conversation with /new.";
            if (this.persistReply(row, routing, notice, now)) {
                this.emit(outcome);
                this.log("warn", "conversation_paused", { botId: row.botId, code: outcome.blocker.code });
            }
            return;
        }
        if (outcome.status === "completed") {
            if (pending) {
                const resolvedOrigin = pending.originSeq;
                this.store.clearPendingQuestions(row.botId, row.chatId, now, "resolved");
                if (resolvedOrigin !== row.seq) this.store.finishAwaitingOrigin(resolvedOrigin, now);
            }
            const routing = this.routingFromScope(row, outcome);
            if (!this.persistReply(row, routing, outcome.answer, now)) return;
            this.emit(outcome);
            this.log("info", "conversation_completed", { botId: row.botId });
            return;
        }
        if (outcome.status === "question") {
            if (pending && pending.originSeq !== row.seq) this.store.finishAwaitingOrigin(pending.originSeq, now);
            const prompt = buildQuestionPrompt(outcome.question);
            const routing = this.routingFromScope(row, outcome);
            if (!this.persistPrompt(row, routing, prompt, "awaiting_question", now)) return;
            this.store.createPendingQuestion({
                botId: row.botId,
                chatId: row.chatId,
                ownerUserId: row.ownerUserId,
                ownerChatId: row.ownerChatId,
                projectId: outcome.projectId,
                agentKey: outcome.agentKey,
                bindingRevision: outcome.bindingRevision,
                bindingGeneration: outcome.bindingGeneration,
                hostSessionId: outcome.hostSessionId,
                questionId: outcome.question.questionId,
                originSeq: row.seq,
                kind: "host",
                status: "awaiting_question",
                title: outcome.question.title,
                message: outcome.question.message,
                mode: outcome.question.mode,
                options: outcome.question.options,
                multiple: outcome.question.multiple,
                now,
            });
            this.emit(outcome);
            this.log("info", "clarification_asked", { botId: row.botId });
            return;
        }
        if (outcome.status === "overdue") {
            const routing = this.routingFromScope(row, outcome);
            if (!this.persistPrompt(row, routing, overdueNotice(), "awaiting_question", now)) return;
            this.store.createPendingQuestion({
                botId: row.botId,
                chatId: row.chatId,
                ownerUserId: row.ownerUserId,
                ownerChatId: row.ownerChatId,
                projectId: outcome.projectId,
                agentKey: outcome.agentKey,
                bindingRevision: outcome.bindingRevision,
                bindingGeneration: outcome.bindingGeneration,
                hostSessionId: outcome.hostSessionId,
                questionId: `overdue:${row.messageId}`,
                originSeq: row.seq,
                kind: "overdue",
                status: "awaiting_question",
                title: "",
                message: "",
                mode: "text",
                options: [],
                multiple: false,
                now,
            });
            this.emit(outcome);
            this.log("info", "request_overdue", { botId: row.botId });
            return;
        }
        if (outcome.status === "awaiting_approval") {
            if (pending && pending.originSeq !== row.seq) this.store.finishAwaitingOrigin(pending.originSeq, now);
            const routing = this.routingFromScope(row, outcome);
            if (!this.persistPrompt(row, routing, approvalNotice(), "awaiting_approval", now)) return;
            this.store.createPendingQuestion({
                botId: row.botId,
                chatId: row.chatId,
                ownerUserId: row.ownerUserId,
                ownerChatId: row.ownerChatId,
                projectId: outcome.projectId,
                agentKey: outcome.agentKey,
                bindingRevision: outcome.bindingRevision,
                bindingGeneration: outcome.bindingGeneration,
                hostSessionId: outcome.hostSessionId,
                questionId: outcome.questionId ?? `approval:${row.messageId}`,
                originSeq: row.seq,
                kind: "approval",
                status: "awaiting_approval",
                title: "",
                message: "",
                mode: "approval",
                options: [],
                multiple: false,
                now,
            });
            this.emit(outcome);
            this.log("info", "host_approval_required", { botId: row.botId });
            return;
        }
        if (outcome.status === "closed_question") {
            if (pending && pending.originSeq !== row.seq) this.store.finishAwaitingOrigin(pending.originSeq, now);
            if (pending) {
                this.store.updatePendingQuestion(pending.id, { status: "closed_prompt", originSeq: row.seq, updatedAt: now });
            }
            const routing = this.routingFromScope(row, outcome);
            if (this.persistReply(row, routing, closedQuestionNotice(), now)) {
                this.emit(outcome);
                this.log("info", "question_closed", { botId: row.botId });
            }
        }
    }

    private matchesInboundAuthorization(
        row: StoredInboundMessage,
        auth: AuthorizationSnapshot | null,
    ): boolean {
        if (!auth || !auth.bot || auth.bot.id !== row.botId) return false;
        if (!auth.owner || auth.owner.userId !== row.ownerUserId || auth.owner.chatId !== row.ownerChatId) {
            return false;
        }
        if (row.chatType !== "PRIVATE" || row.isBot) return false;
        if (row.fromId !== row.ownerUserId || row.chatId !== row.ownerChatId) return false;
        return true;
    }

    private matchesOutboundAuthorization(item: StoredOutboxItem, auth: AuthorizationSnapshot | null): boolean {
        if (!auth || !auth.bot || auth.bot.id !== item.botId) return false;
        if (!auth.owner || auth.owner.userId !== item.ownerUserId || auth.owner.chatId !== item.ownerChatId) {
            return false;
        }
        if (item.chatId !== item.ownerChatId) return false;
        return true;
    }

    private async authorizeDelivery(
        item: StoredOutboxItem,
    ): Promise<{ ok: true; token: string } | { ok: false; code: string }> {
        const auth = await this.getAuthorization(item.botId);
        if (!this.matchesOutboundAuthorization(item, auth)) {
            return { ok: false, code: "owner_changed" };
        }
        const token = await this.getToken(item.botId);
        if (typeof token !== "string" || token.trim().length === 0) {
            return { ok: false, code: "token_unavailable" };
        }
        let recheck: Awaited<ReturnType<ConversationService["recheckDelivery"]>>;
        try {
            recheck = await this.conversations.recheckDelivery({
                botId: item.botId,
                chatId: item.chatId,
                projectId: item.projectId,
                agentKey: item.agentKey,
                bindingRevision: item.bindingRevision,
                bindingGeneration: item.bindingGeneration,
                hostSessionId: item.hostSessionId,
                ownerUserId: item.ownerUserId,
                itemKind: item.itemKind,
            });
        } catch {
            recheck = {
                ok: false,
                blocker: { code: "access_recheck_failed", detail: "Access could not be verified before delivery." },
            };
        }
        if (!recheck.ok) return { ok: false, code: recheck.blocker.code };
        return { ok: true, token };
    }

    private async deliverItem(item: StoredOutboxItem): Promise<DeliveryStepResult> {
        if (this.store.isMaintenance(item.botId)) return "stop";
        const authorized = await this.authorizeDelivery(item);
        if (!authorized.ok) return this.withholdItem(item, authorized.code);
        if (this.store.isMaintenance(item.botId)) return "stop";
        if (!this.store.markChunkSending(item.id, item.botId, item.messageId, this.now())) return "stop";
        try {
            const result = await this.sendMessage({
                botId: item.botId,
                token: authorized.token,
                chatId: item.chatId,
                text: item.text,
                messageId: item.messageId,
                chunkIndex: item.chunkIndex,
            });
            const receiptId = extractReceiptId(result);
            const delivered = this.store.markChunkDelivered({
                botId: item.botId,
                messageId: item.messageId,
                chunkIndex: item.chunkIndex,
                receiptId,
                now: this.now(),
            });
            if (delivered.complete) {
                this.log("info", "reply_delivered", { botId: item.botId, items: item.chunkTotal });
            }
            return "continue";
        } catch (error) {
            const failure = classifyDeliveryFailure(error);
            const now = this.now();
            if (failure.kind === "transient") {
                const attempt = item.attempts + 1;
                if (attempt >= this.maxAttempts) {
                    this.store.markChunkTerminal({
                        itemId: item.id,
                        botId: item.botId,
                        messageId: item.messageId,
                        chunkIndex: item.chunkIndex,
                        chunkStatus: "failed",
                        errorCode: "delivery_retries_exhausted",
                        inboxStatus: "delivery_failed",
                        now,
                    });
                    this.log("warn", "delivery_failed", { botId: item.botId, code: "delivery_retries_exhausted" });
                    return "stop";
                }
                const delay = Math.min(this.retryBaseMs * 2 ** (attempt - 1), 30_000);
                this.store.markChunkRetry(item.id, failure.code, now + delay, now);
                this.log("warn", "delivery_retry_scheduled", {
                    botId: item.botId,
                    chunkIndex: item.chunkIndex,
                    attempt,
                    code: failure.code,
                });
                return "stop";
            }
            if (failure.kind === "ambiguous") {
                this.store.markChunkTerminal({
                    itemId: item.id,
                    botId: item.botId,
                    messageId: item.messageId,
                    chunkIndex: item.chunkIndex,
                    chunkStatus: "uncertain",
                    errorCode: failure.code,
                    inboxStatus: "delivery_uncertain",
                    now,
                });
                this.log("warn", "delivery_uncertain", {
                    botId: item.botId,
                    chunkIndex: item.chunkIndex,
                    code: failure.code,
                });
                return "stop";
            }
            this.store.markChunkTerminal({
                itemId: item.id,
                botId: item.botId,
                messageId: item.messageId,
                chunkIndex: item.chunkIndex,
                chunkStatus: "failed",
                errorCode: failure.code,
                inboxStatus: "delivery_failed",
                now,
            });
            this.log("warn", "delivery_failed", { botId: item.botId, code: failure.code });
            return "stop";
        }
    }

    private withholdItem(item: StoredOutboxItem, code: string): DeliveryStepResult {
        this.store.markChunkTerminal({
            itemId: item.id,
            botId: item.botId,
            messageId: item.messageId,
            chunkIndex: item.chunkIndex,
            chunkStatus: "withheld",
            errorCode: code,
            inboxStatus: "delivery_withheld",
            now: this.now(),
        });
        this.log("warn", "delivery_withheld", { botId: item.botId, code });
        return "stop";
    }

    private emit(outcome: ConversationOutcome): void {
        if (!this.onConversationOutcome) return;
        try {
            this.onConversationOutcome(outcome);
        } catch {
            this.log("warn", "conversation_outcome_callback_failed", { botId: outcome.botId });
        }
    }

    private serializeControl<T>(key: string, work: () => Promise<T>): Promise<T> {
        const previous = this.controlLocks.get(key) ?? Promise.resolve();
        const run = previous.then(work, work);
        const tail = run.then(
            () => undefined,
            () => undefined,
        );
        this.controlLocks.set(key, tail);
        return run.finally(() => {
            if (this.controlLocks.get(key) === tail) this.controlLocks.delete(key);
        });
    }

    private log(level: LogEntry["level"], event: string, fields?: LogEntry["fields"]): void {
        this.logger({ level, event, ...(fields ? { fields } : {}) });
    }

    async close(options: { abandonInFlight?: boolean } = {}): Promise<void> {
        this.stopping = true;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (!options.abandonInFlight) {
            await Promise.allSettled([...this.activeChats.values(), ...this.activeCommands.values()]);
        }
        this.activeChats.clear();
        this.activeCommands.clear();
        this.store.close();
    }
}
