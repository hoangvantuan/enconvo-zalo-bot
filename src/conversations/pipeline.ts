import type { LogEntry, LogSink } from "../pairing/types.ts";
import type {
    AuthorizedMessageContext,
    NormalizedInboundMessage,
    OwnerRecord,
    VerifiedBot,
} from "../pairing/types.ts";
import type { ConversationOutcome } from "./types.ts";
import type { ConversationService } from "./service.ts";
import { classifyDeliveryFailure, extractReceiptId, splitUnicodeText } from "./delivery.ts";
import type {
    ConversationSummary,
    EnqueueInboundInput,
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
}

type DeliveryStepResult = "continue" | "stop";

function chatKey(botId: string, chatId: string): string {
    return `${botId}\u0000${chatId}`;
}

function defaultLogger(entry: LogEntry): void {
    process.stderr.write(`${JSON.stringify(entry)}\n`);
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
    private readonly activeChats = new Map<string, Promise<void>>();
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
        const now = this.now();
        let earliest: number | null = null;
        for (const chat of this.store.listActiveChats()) {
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

    private async runChat(botId: string, chatId: string): Promise<void> {
        while (!this.stopping) {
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
        if (row.text === null) {
            this.store.finishInbox(row.seq, "blocked", "text_unavailable", this.now());
            return;
        }
        const auth = await this.getAuthorization(row.botId);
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
            bot: auth!.bot,
            owner: auth!.owner,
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
        if (outcome.status === "blocked") {
            this.store.finishInbox(row.seq, "blocked", outcome.blocker.code, this.now());
            this.emit(outcome);
            this.log("warn", "conversation_blocked", { botId: row.botId, code: outcome.blocker.code });
            return;
        }
        const chunks = splitUnicodeText(outcome.answer, 2000);
        const now = this.now();
        if (chunks.length === 0) {
            this.store.finishInbox(row.seq, "delivered", null, now);
            this.emit(outcome);
            this.log("info", "conversation_completed", { botId: row.botId });
            return;
        }
        const routing: ResultRouting = {
            botId: row.botId,
            chatId: row.chatId,
            messageId: row.messageId,
            ownerUserId: row.ownerUserId,
            ownerChatId: row.ownerChatId,
            projectId: outcome.projectId,
            agentKey: outcome.agentKey,
            bindingRevision: outcome.bindingRevision,
            bindingGeneration: outcome.bindingGeneration,
            hostSessionId: outcome.hostSessionId,
        };
        try {
            this.store.saveResultAndMarkReady(row.seq, routing, chunks, now);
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
            return;
        }
        this.emit(outcome);
        this.log("info", "conversation_completed", { botId: row.botId });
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

    private async deliverItem(item: StoredOutboxItem): Promise<DeliveryStepResult> {
        const auth = await this.getAuthorization(item.botId);
        if (!this.matchesOutboundAuthorization(item, auth)) {
            return this.withholdItem(item, "owner_changed");
        }
        const token = await this.getToken(item.botId);
        if (typeof token !== "string" || token.trim().length === 0) {
            return this.withholdItem(item, "token_unavailable");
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
            });
        } catch {
            recheck = {
                ok: false,
                blocker: { code: "access_recheck_failed", detail: "Access could not be verified before delivery." },
            };
        }
        if (!recheck.ok) return this.withholdItem(item, recheck.blocker.code);
        if (!this.store.markChunkSending(item.id, item.botId, item.messageId, this.now())) return "stop";
        try {
            const result = await this.sendMessage({
                botId: item.botId,
                token,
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
            await Promise.allSettled([...this.activeChats.values()]);
        }
        this.activeChats.clear();
        this.store.close();
    }
}
