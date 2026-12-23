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
import type {
    ConversationBinding,
    ConversationOutcome,
    QuestionContinuationScope,
    StoredAttachment,
    StoredPendingQuestion,
} from "./types.ts";
import type { ConversationService } from "./service.ts";
import { classifyDeliveryFailure, extractReceiptId, splitUnicodeText } from "./delivery.ts";
import {
    inspectMediaBytes,
    mediaLimitFor,
    type StagedContextFile,
    type ZaloBotMediaOptions,
} from "./media.ts";
import { ConversationMedia } from "./media-runtime.ts";
import type { EnconvoNativeApi } from "../pairing/enconvo-adapters.ts";
import { RESERVED_GROUP_LABELS, groupLabelKey, normalizeGroupLabel } from "./sqlite-store.ts";
import type {
    ConversationSummary,
    DeliveryItemView,
    EnqueueInboundInput,
    OutboxMediaInput,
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

export interface OutboundMediaSendInput {
    botId: string;
    token: string;
    chatId: string;
    bytes: Uint8Array;
    fileName: string;
    mimeType: string;
    messageId: string;
    chunkIndex: number;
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
    sendPhoto?: (input: OutboundMediaSendInput) => Promise<unknown>;
    sendFile?: (input: OutboundMediaSendInput) => Promise<unknown>;
    /** Shows "typing" in the chat while an Agent turn runs; optional, and its failures never affect the turn. */
    sendChatAction?: (input: { botId: string; token: string; chatId: string; action: "typing" }) => Promise<unknown>;
    /** How often the typing status is repeated during an Agent turn; 4 s by default. */
    typingIntervalMs?: number;
    native?: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">;
    dataDir?: string;
    media?: ZaloBotMediaOptions;
    groupsMode?: "disabled" | "enabled";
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

function detectCommand(text: string): "status" | "new" | "name" | null {
    const trimmed = text.trim();
    if (trimmed === "/status") return "status";
    if (trimmed === "/new") return "new";
    if (/^\/name(?:\s|$)/.test(trimmed)) return "name";
    return null;
}

/**
 * In a Group, Zalo delivers only messages where the owner typed @ and picked the bot, and the
 * mention stays in the text ("@Bot name /status"). Returns the text from the command on, so
 * commands work there; any other text is returned unchanged.
 */
function withoutLeadingMention(text: string): string {
    const trimmed = text.trim();
    if (!trimmed.startsWith("@")) return text;
    const match = /\s\/(?:status|new|name)(?:\s|$)/.exec(trimmed);
    return match ? trimmed.slice(match.index + 1) : text;
}

const GROUP_LABEL_MAX_LENGTH = 50;

/** Validates the label in `/name <label>`; null when it cannot be used. */
function parseGroupLabel(text: string): string | null {
    const label = normalizeGroupLabel(text.trim().replace(/^\/name/, ""));
    if (label.length === 0 || label.length > GROUP_LABEL_MAX_LENGTH) return null;
    if (/[\u0000-\u001f\u007f]/.test(label)) return null;
    if (RESERVED_GROUP_LABELS.has(groupLabelKey(label))) return null;
    return label;
}

function conversationAlias(botId: string, chatId: string): string {
    const digest = createHash("sha256").update(`${botId}\u0000${chatId}`).digest("hex").slice(0, 12);
    return `conv-${digest}`;
}

export class ConversationPipeline {
    private readonly store: SqliteConversationStore;
    private readonly conversations: ConversationService;
    private readonly sendMessage: ConversationPipelineOptions["sendMessage"];
    private readonly sendPhoto?: ConversationPipelineOptions["sendPhoto"];
    private readonly sendFile?: ConversationPipelineOptions["sendFile"];
    private readonly sendChatAction?: ConversationPipelineOptions["sendChatAction"];
    private readonly typingIntervalMs: number;
    private readonly getAuthorization: ConversationPipelineOptions["getAuthorization"];
    private readonly media: ConversationMedia | null;
    private readonly groupsMode: "disabled" | "enabled";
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
        this.sendPhoto = options.sendPhoto;
        this.sendFile = options.sendFile;
        this.sendChatAction = options.sendChatAction;
        this.typingIntervalMs = Math.max(1, options.typingIntervalMs ?? 4000);
        this.getAuthorization = options.getAuthorization;
        this.groupsMode = options.groupsMode === "disabled" ? "disabled" : "enabled";
        this.getToken = options.getToken;
        this.logger = options.logger ?? defaultLogger;
        this.onConversationOutcome = options.onConversationOutcome;
        this.now = options.now ?? Date.now;
        this.retryBaseMs = Math.max(1, options.retryBaseMs ?? 100);
        this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
        this.processingEnabled = options.processingEnabled !== false;
        this.timeZone = resolveTimeZone(options.timeZone);
        if (this.store.exists()) this.store.recover(this.now());
        this.media =
            options.native && options.dataDir
                ? new ConversationMedia({
                      store: this.store,
                      native: options.native,
                      dataDir: options.dataDir,
                      media: options.media,
                      now: this.now,
                      logger: this.logger,
                      onWork: () => this.requestSchedule(),
                  })
                : null;
        if (this.processingEnabled) this.requestSchedule();
        this.media?.start();
    }

    async enqueue(
        message: NormalizedInboundMessage,
        context: AuthorizedMessageContext,
    ): Promise<"accepted" | "duplicate" | "ignored"> {
        const botId = typeof context.botId === "string" ? context.botId.trim() : "";
        const owner = context.owner;
        if (!botId || !owner) return "ignored";
        if (message.chat?.type !== "PRIVATE" && message.chat?.type !== "GROUP") return "ignored";
        if (message.from?.isBot === true) return "ignored";
        if (message.from?.id !== owner.userId) return "ignored";
        const isGroup = message.chat.type === "GROUP";
        const allowedEvents = new Set([
            "message.text.received",
            "message.image.received",
            "message.file.received",
            "message.link.received",
            "message.voice.received",
        ]);
        if (!allowedEvents.has(message.eventName)) return "ignored";
        // The bot cannot hear voice messages yet (issue #44), so it answers with a request for text.
        const isVoice = message.eventName === "message.voice.received";
        const mediaDescriptor =
            message.media && typeof message.media.url === "string" && message.media.url.length > 0
                ? {
                      kind: message.media.kind,
                      url: message.media.url,
                      ...(typeof message.media.fileName === "string" && message.media.fileName.trim().length > 0
                          ? { fileName: message.media.fileName }
                          : {}),
                  }
                : undefined;
        if (message.eventName === "message.image.received" || message.eventName === "message.file.received") {
            if (!mediaDescriptor) return "ignored";
        }
        if (!isVoice && !mediaDescriptor && typeof message.text !== "string") return "ignored";
        let binding = null;
        if (isGroup) {
            if (this.groupsMode !== "enabled") {
                this.log("warn", "group_message_rejected", { botId, code: "groups_disabled" });
                return "ignored";
            }
            // Zalo delivers Group events only when someone mentions the bot or replies to it,
            // and the payload has no mention field, so a delivered Group event is already addressed.
            if (!this.conversations.groupAllowed()) {
                this.log("warn", "group_message_rejected", { botId, code: "group_disabled" });
                return "ignored";
            }
            this.store.rememberGroup(botId, message.chat.id, this.now());
        } else if (message.chat.id !== owner.chatId) {
            return "ignored";
        }
        if (mediaDescriptor) {
            binding = await this.conversations.getBinding(botId, message.chat.id);
        }
        const rawText = !isVoice && typeof message.text === "string" ? message.text : "";
        const textValue = isGroup ? withoutLeadingMention(rawText) : rawText;
        const now = this.now();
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
            text: textValue,
            ownerUserId: owner.userId,
            ownerChatId: owner.chatId,
            command: isVoice ? "voice" : mediaDescriptor ? null : detectCommand(textValue),
            now,
        };
        let attachmentRows: ReturnType<ConversationMedia["prepareAttachments"]> = [];
        if (mediaDescriptor && this.media) {
            const prepared = this.media.prepareAttachments(
                {
                    message,
                    botId,
                    chatId: message.chat.id,
                    chatType: isGroup ? "GROUP" : "PRIVATE",
                    messageId: message.messageId,
                    now,
                    binding,
                },
                mediaDescriptor,
            );
            attachmentRows = await this.media.encryptSources(prepared, mediaDescriptor);
        } else if (mediaDescriptor && !this.media) {
            this.log("warn", "attachment_intake_unavailable", { botId });
            return "ignored";
        }
        const result = this.store.enqueueInbound(input, attachmentRows);
        if (!result.accepted) return "duplicate";
        this.requestSchedule();
        if (attachmentRows.length > 0) this.media?.requestDownloads();
        return "accepted";
    }

    summary(botId: string): ConversationSummary {
        this.media?.purgeExpired();
        return this.store.summary(botId);
    }

    setRetention(
        botId: string,
        value: unknown,
        unit: unknown,
    ): { ok: boolean; error?: string; media: ReturnType<SqliteConversationStore["mediaSummary"]> } {
        const id = typeof botId === "string" ? botId.trim() : "";
        if (!id) return { ok: false, error: "bot_id_required", media: this.store.mediaSummary("") };
        if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
            return { ok: false, error: "invalid_retention_value", media: this.store.mediaSummary(id) };
        }
        const normalizedUnit = typeof unit === "string" ? unit.trim().toLowerCase() : "";
        if (normalizedUnit !== "hours" && normalizedUnit !== "days") {
            return { ok: false, error: "invalid_retention_unit", media: this.store.mediaSummary(id) };
        }
        const retentionMs = value * (normalizedUnit === "days" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000);
        if (!Number.isSafeInteger(retentionMs) || retentionMs <= 0) {
            return { ok: false, error: "invalid_retention_value", media: this.store.mediaSummary(id) };
        }
        this.store.setRetentionMs(id, retentionMs, this.now());
        this.media?.scheduleExpiryTimer();
        return { ok: true, media: this.store.mediaSummary(id) };
    }

    purgeMedia(botId: string): { ok: true; purged: number; media: ReturnType<SqliteConversationStore["mediaSummary"]> } {
        const id = typeof botId === "string" ? botId.trim() : "";
        const purged = this.media ? this.media.purgeExpired() : 0;
        return { ok: true, purged, media: this.store.mediaSummary(id) };
    }

    listDeliveries(botId: string): DeliveryListResult {
        const id = typeof botId === "string" ? botId.trim() : "";
        this.media?.purgeExpired();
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
                    this.media?.deleteCipherFiles(result.clearedMediaFiles);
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
        this.media?.purgeExpired();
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
        if (row.command === "name") {
            await this.processNameCommand(row);
            return;
        }
        if (row.command === "voice") {
            await this.processVoiceMessage(row);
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
        const routing = this.commandRouting(row, binding);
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

    private commandRouting(row: StoredInboundMessage, binding: ConversationBinding | null): ResultRouting {
        const chatType = row.chatType === "GROUP" ? "GROUP" : "PRIVATE";
        return binding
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
                  chatType,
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
                  chatType,
              };
    }

    private async processVoiceMessage(row: StoredInboundMessage): Promise<void> {
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        if (this.store.isMaintenance(row.botId)) {
            this.store.releaseCommandClaim(row.seq, this.now());
            return;
        }
        const reply = "I can't listen to voice messages yet. Please type your message instead.";
        try {
            this.store.saveCommandReply(row.seq, this.commandRouting(row, binding), splitUnicodeText(reply, 2000), this.now());
        } catch {
            this.store.finishInbox(row.seq, "failed", "result_persist_failed", this.now());
            this.log("warn", "command_reply_persist_failed", { botId: row.botId });
            return;
        }
        this.log("info", "voice_message_unsupported", { botId: row.botId });
    }

    private async processNameCommand(row: StoredInboundMessage): Promise<void> {
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        if (this.store.isMaintenance(row.botId)) {
            this.store.releaseCommandClaim(row.seq, this.now());
            return;
        }
        const now = this.now();
        let reply: string;
        let outcome = "group_labelled";
        if (row.chatType !== "GROUP") {
            reply = "Use /name <label> inside a Group to name that Group.";
            outcome = "group_label_private_chat";
        } else {
            const label = parseGroupLabel(row.text ?? "");
            if (!label) {
                reply = `Use /name <label> with 1-${GROUP_LABEL_MAX_LENGTH} characters. "owner" and "unlabelled" are reserved.`;
                outcome = "group_label_invalid";
            } else {
                this.store.rememberGroup(row.botId, row.chatId, now);
                const result = this.store.setGroupLabel(row.botId, row.chatId, label, now);
                if (result.ok) {
                    reply = `This Group is now labelled "${label}". Enconvo can send messages here with zalo_bot/send.`;
                } else {
                    reply = `The label "${label}" is already used by another Group. Choose a different label.`;
                    outcome = "group_label_taken";
                }
            }
        }
        try {
            this.store.saveCommandReply(row.seq, this.commandRouting(row, binding), splitUnicodeText(reply, 2000), this.now());
        } catch {
            this.store.finishInbox(row.seq, "failed", "result_persist_failed", this.now());
            this.log("warn", "command_reply_persist_failed", { botId: row.botId });
            return;
        }
        this.log("info", outcome, { botId: row.botId });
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
        this.media?.invalidateConversation(row.botId, row.chatId);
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
            if (this.store.getInbox(row.seq)?.status !== "running") return;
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

    private routingForRow(row: StoredInboundMessage, binding: ConversationBinding | null): ResultRouting {
        return {
            botId: row.botId,
            chatId: row.chatId,
            chatType: row.chatType === "GROUP" ? "GROUP" : "PRIVATE",
            messageId: row.messageId,
            ownerUserId: row.ownerUserId,
            ownerChatId: row.ownerChatId,
            projectId: binding?.projectId ?? "",
            agentKey: binding?.agentKey ?? "",
            bindingRevision: binding?.revision ?? 0,
            bindingGeneration: binding?.generation ?? 0,
            hostSessionId: binding?.hostSessionId ?? "",
        };
    }

    private async persistPluginReply(
        row: StoredInboundMessage,
        binding: ConversationBinding | null,
        text: string,
        blockCode: string | null = null,
        itemKind: "answer" | "command" | "notice" = "command",
    ): Promise<void> {
        if (this.store.getInbox(row.seq)?.status !== "running") return;
        const chunks = splitUnicodeText(text, 2000);
        this.store.savePluginReply(row.seq, this.routingForRow(row, binding), chunks, this.now(), blockCode, itemKind);
        if (blockCode) {
            this.emit({
                status: "blocked",
                botId: row.botId,
                chatId: row.chatId,
                ...(binding ? { projectId: binding.projectId, agentKey: binding.agentKey, bindingRevision: binding.revision, bindingGeneration: binding.generation } : {}),
                ...(binding?.hostSessionId ? { hostSessionId: binding.hostSessionId } : {}),
                blocker: { code: blockCode, detail: "The message could not be processed; a neutral notice was sent." },
                agentCalled: false,
            });
        }
        this.requestSchedule();
    }

    private async validateAttachmentsForRow(
        row: StoredInboundMessage,
        attachments: StoredAttachment[],
    ): Promise<{ ok: true; binding: ConversationBinding } | { ok: false }> {
        if (!this.media || attachments.length === 0) return { ok: false };
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        const validation = this.media.validateForMessage(attachments, binding, {
            botId: row.botId,
            chatId: row.chatId,
            ownerUserId: row.ownerUserId,
            ownerChatId: row.ownerChatId,
        });
        if (!validation.ok) {
            const message =
                validation.code === "attachment_expired"
                    ? "That attachment has expired. Please resend it."
                    : validation.code === "attachment_rejected"
                      ? this.attachmentRejectionNotice(attachments)
                      : "That attachment is no longer available in this conversation. Please resend it.";
            this.media.purgeExpired();
            await this.persistPluginReply(row, binding, message, validation.code);
            this.log("warn", "attachment_unavailable", { botId: row.botId, code: validation.code });
            return { ok: false };
        }
        if (!binding) return { ok: false };
        return { ok: true, binding };
    }

    private attachmentRejectionNotice(attachments: StoredAttachment[]): string {
        const reason = attachments.find((item) => item.state === "rejected")?.errorCode ?? null;
        const limits = this.media?.limits();
        if (reason === "too_many_pages" && limits) {
            return `That PDF exceeds the ${limits.maxPages}-page limit. Please resend a smaller file.`;
        }
        if (reason === "too_large" && limits) {
            const fmt = (bytes: number) =>
                bytes >= 1024 * 1024 ? `${Math.round(bytes / (1024 * 1024))} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
            return `That attachment exceeds the size limit (${fmt(limits.imageBytes)} for images, ${fmt(limits.documentBytes)} for PDFs). Please resend a smaller file.`;
        }
        if (reason === "too_many_pixels") {
            return "That image resolution is too high. Please resend a smaller image.";
        }
        if (reason === "unsupported_type") {
            return "That file type is not supported (PNG, JPEG, WebP, or PDF only). Please resend a supported file.";
        }
        return "That attachment could not be secured. Please resend it.";
    }

    private async askAttachmentChoice(
        row: StoredInboundMessage,
        binding: ConversationBinding,
        candidates: StoredAttachment[],
    ): Promise<void> {
        const limited = candidates.slice(0, 5);
        const options = limited.map((attachment, index) => ({
            label: `version ${index + 1}: ${attachment.fileName}`,
            value: attachment.attachmentRef,
            description: `${attachment.mediaKind ?? "file"}, ${attachment.sizeBytes ?? 0} bytes`,
        }));
        const prompt =
            limited.length > 1
                ? `I found ${limited.length} matching attachments. Which version should I use?`
                : "I found a matching attachment. Is this the version you mean?";
        const now = this.now();
        const routing = this.routingForRow(row, binding);
        this.store.savePluginPrompt(row.seq, routing, splitUnicodeText(prompt, 2000), now);
        this.store.createPendingQuestion({
            botId: row.botId,
            chatId: row.chatId,
            ownerUserId: row.ownerUserId,
            ownerChatId: row.ownerChatId,
            projectId: binding.projectId,
            agentKey: binding.agentKey,
            bindingRevision: binding.revision,
            bindingGeneration: binding.generation,
            hostSessionId: binding.hostSessionId ?? "",
            questionId: `attachment:${row.messageId}`,
            originSeq: row.seq,
            kind: "attachment",
            status: "awaiting_question",
            title: "Attachment choice",
            message: prompt,
            mode: "select_or_input",
            options,
            multiple: false,
            now,
        });
        this.requestSchedule();
        this.log("info", "attachment_choice_asked", { botId: row.botId, candidates: limited.length });
    }

    private async pendingScopeIsCurrent(row: StoredInboundMessage, pending: StoredPendingQuestion): Promise<boolean> {
        if (pending.botId !== row.botId || pending.chatId !== row.chatId) return false;
        if (pending.ownerUserId !== row.ownerUserId || pending.ownerChatId !== row.ownerChatId) return false;
        if (row.chatType !== "GROUP" && pending.kind !== "attachment" && pending.ownerChatId !== pending.chatId) return false;
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        if (!binding) return !pending.projectId && !!pending.hostSessionId;
        if (binding.projectId !== pending.projectId || binding.agentKey !== pending.agentKey) return false;
        if (binding.revision !== pending.bindingRevision || binding.generation !== pending.bindingGeneration) return false;
        if (pending.kind === "attachment") {
            return !binding.hostSessionId || pending.hostSessionId === "" || binding.hostSessionId === pending.hostSessionId;
        }
        return binding.hostSessionId === pending.hostSessionId;
    }

    private async processFreshTurn(
        row: StoredInboundMessage,
        auth: AuthorizationSnapshot,
        overrides?: { text?: string; attachments?: StoredAttachment[] },
    ): Promise<void> {
        const isCurrent = () => this.store.getInbox(row.seq)?.status === "running";
        if (!isCurrent()) return;
        const storedAttachments = this.store.getAttachmentsForMessage(row.botId, row.messageId);
        let selectedAttachments = overrides?.attachments ?? storedAttachments;
        let effectiveText = overrides?.text ?? row.text ?? "";
        if (selectedAttachments.length > 0) {
            const validated = await this.validateAttachmentsForRow(row, selectedAttachments);
            if (!validated.ok || !isCurrent()) return;
            const binding = validated.binding;
            if (effectiveText.trim().length === 0) {
                const refs = selectedAttachments.map((entry) => entry.attachmentRef);
                this.media!.recordContext({
                    botId: row.botId,
                    chatId: row.chatId,
                    attachmentRefs: refs,
                    binding,
                    awaitingTask: true,
                });
                await this.persistPluginReply(row, binding, "What would you like me to do with this attachment?");
                this.log("info", "attachment_task_requested", { botId: row.botId });
                return;
            }
        } else if (this.media && overrides?.attachments === undefined) {
            const binding = await this.conversations.getBinding(row.botId, row.chatId);
            if (binding) {
                const selection = await this.media.selectAttachments(effectiveText, {
                    botId: row.botId,
                    chatId: row.chatId,
                    binding,
                });
                if (!isCurrent()) return;
                if (selection.kind === "ambiguous") {
                    await this.askAttachmentChoice(row, binding, selection.candidates);
                    return;
                }
                if (selection.kind === "missing") {
                    await this.persistPluginReply(
                        row,
                        binding,
                        "No available attachment matched that request. Please resend the file or say which version you mean.",
                        "attachment_missing",
                    );
                    this.log("info", "attachment_reference_missing", { botId: row.botId });
                    return;
                }
                if (selection.kind === "selected") {
                    selectedAttachments = selection.attachments;
                }
            }
        }
        const message: NormalizedInboundMessage = {
            eventName: row.eventName,
            messageId: row.messageId,
            date: row.eventDate,
            from: { id: row.fromId, displayName: row.fromDisplayName, isBot: row.isBot },
            chat: { id: row.chatId, type: row.chatType },
            text: effectiveText,
        };
        const context: AuthorizedMessageContext = {
            botId: row.botId,
            bot: auth.bot,
            owner: auth.owner,
        };
        let outcome: ConversationOutcome;
        try {
            if (selectedAttachments.length > 0 && this.media) {
                const media = this.media;
                const attachmentsForTurn = selectedAttachments;
                const baseText = effectiveText;
                outcome = await this.withTyping(row.botId, row.chatId, () => this.conversations.handleMessage(message, context, {
                    isCurrent,
                    contextBuilder: async ({ binding, sessionId }) => {
                        const built = await media.buildTurnContext({
                            baseText,
                            attachments: attachmentsForTurn,
                            binding,
                            sessionId,
                            ownerUserId: row.ownerUserId,
                        });
                        if (!built.ok) return { ok: false, code: built.code };
                        return {
                            ok: true,
                            messageText: built.message,
                            contextFiles: built.contextFiles,
                        };
                    },
                }));
            } else {
                outcome = await this.withTyping(row.botId, row.chatId, () =>
                    this.conversations.handleMessage(message, context, { isCurrent }),
                );
            }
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
        if (!isCurrent()) return;
        if (outcome.status === "completed" && selectedAttachments.length > 0 && this.media) {
            const binding = await this.conversations.getBinding(row.botId, row.chatId);
            if (binding && isCurrent()) {
                this.media.recordContext({
                    botId: row.botId,
                    chatId: row.chatId,
                    attachmentRefs: selectedAttachments.map((entry) => entry.attachmentRef),
                    binding,
                    awaitingTask: false,
                });
            }
        }
        if (outcome.status === "blocked" && row.chatType === "GROUP" && outcome.blocker.code === "group_source_not_cleared") {
            const binding = await this.conversations.getBinding(row.botId, row.chatId);
            await this.persistPluginReply(
                row,
                binding,
                "This result is withheld pending review in Enconvo.",
                "group_source_not_cleared",
                "notice",
            );
            return;
        }
        if (outcome.status === "blocked" && outcome.blocker.code.startsWith("attachment_")) {
            const binding = await this.conversations.getBinding(row.botId, row.chatId);
            const messageText =
                outcome.blocker.code === "attachment_expired"
                    ? "That attachment has expired. Please resend it."
                    : "That attachment could not be prepared securely. Please resend it.";
            await this.persistPluginReply(row, binding, messageText, outcome.blocker.code);
            return;
        }
        if (outcome.status === "blocked" && outcome.blocker.code === "context_staging_unavailable") {
            const binding = await this.conversations.getBinding(row.botId, row.chatId);
            await this.persistPluginReply(
                row,
                binding,
                "The attachment could not be staged securely for the Agent. Please resend it.",
                "context_staging_unavailable",
            );
            return;
        }
        await this.applyOutcome(row, outcome, null);
    }

    private scopeFromPending(row: StoredInboundMessage, pending: StoredPendingQuestion): QuestionContinuationScope {
        return {
            botId: pending.botId,
            chatId: pending.chatId,
            chatType: row.chatType,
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
            chatType: row.chatType === "GROUP" ? "GROUP" : "PRIVATE",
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
        media: OutboxMediaInput[] = [],
    ): boolean {
        const chunks = splitUnicodeText(text, 2000);
        if (chunks.length === 0 && media.length === 0) {
            this.store.finishInbox(row.seq, "delivered", null, now);
            return true;
        }
        try {
            if (media.length > 0) this.store.saveResultWithMedia(row.seq, routing, chunks, media, now);
            else this.store.saveResultAndMarkReady(row.seq, routing, chunks, now);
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

    /**
     * Runs an Agent turn while showing "typing" in the chat, repeated every
     * `typingIntervalMs` until the turn settles. A refused or failed status is
     * logged once by code and not retried in that turn; it never affects the turn.
     */
    private async withTyping<T>(botId: string, chatId: string, work: () => Promise<T>): Promise<T> {
        const sendChatAction = this.sendChatAction;
        if (!sendChatAction) return work();
        let active = true;
        let timer: NodeJS.Timeout | null = null;
        const tick = async (): Promise<void> => {
            if (!active) return;
            try {
                const token = await this.getToken(botId);
                if (!token || !active) return;
                await sendChatAction({ botId, token, chatId, action: "typing" });
            } catch (error) {
                active = false;
                this.log("warn", "typing_status_failed", { botId, code: classifyDeliveryFailure(error).code });
                return;
            }
            if (active) timer = setTimeout(() => void tick(), this.typingIntervalMs);
        };
        void tick();
        try {
            return await work();
        } finally {
            active = false;
            if (timer) clearTimeout(timer);
        }
    }

    private async safeContinuation(
        work: () => Promise<ConversationOutcome>,
        row: StoredInboundMessage,
        pending: StoredPendingQuestion,
    ): Promise<ConversationOutcome> {
        try {
            return await this.withTyping(row.botId, row.chatId, work);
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

    private async processAttachmentChoiceReply(
        row: StoredInboundMessage,
        pending: StoredPendingQuestion,
        auth: AuthorizationSnapshot,
    ): Promise<void> {
        if (!this.media) return;
        const binding = await this.conversations.getBinding(row.botId, row.chatId);
        if (!binding) {
            this.store.finishInbox(row.seq, "blocked", "binding_missing", this.now());
            return;
        }
        const candidates: StoredAttachment[] = [];
        for (const option of pending.options) {
            const attachment = this.media.getScopedByRef(option.value, binding);
            if (attachment) candidates.push(attachment);
        }
        const resolution = this.media.resolvePendingSelection({ replyText: row.text ?? "", candidates });
        if (!resolution.selected) {
            await this.persistPluginReply(
                row,
                binding,
                "Please tell me which attachment version you mean, for example version 1 or version 2.",
            );
            return;
        }
        const selected = resolution.selected;
        const now = this.now();
        this.media.recordContext({
            botId: row.botId,
            chatId: row.chatId,
            attachmentRefs: [selected.attachmentRef],
            binding,
            awaitingTask: resolution.remainingText.trim().length === 0,
        });
        this.store.clearPendingQuestions(row.botId, row.chatId, now, "resolved");
        this.store.finishAwaitingOrigin(pending.originSeq, now);
        if (resolution.remainingText.trim().length === 0) {
            await this.persistPluginReply(
                row,
                binding,
                "What would you like me to do with the selected attachment?",
            );
            return;
        }
        await this.processFreshTurn(row, auth, {
            text: resolution.remainingText,
            attachments: [selected],
        });
    }

    private async processPendingReply(
        row: StoredInboundMessage,
        pending: StoredPendingQuestion,
        auth: AuthorizationSnapshot,
    ): Promise<void> {
        const text = row.text ?? "";
        if (pending.kind === "attachment") {
            await this.processAttachmentChoiceReply(row, pending, auth);
            return;
        }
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
                if (row.createdAt < pending.createdAt) {
                    this.store.finishInbox(row.seq, "delivered", null, this.now());
                    this.log("info", "overdue_request_reask_suppressed", { botId: row.botId });
                    return;
                }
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
        if (outcome.status === "blocked" && row.chatType === "GROUP" && outcome.blocker.code === "group_source_not_cleared") {
            const now = this.now();
            this.store.setChatPaused(row.botId, row.chatId, "group_source_not_cleared", now);
            if (pending) this.store.updatePendingQuestion(pending.id, { status: "paused", updatedAt: now });
            const binding = await this.conversations.getBinding(row.botId, row.chatId);
            await this.persistPluginReply(
                row,
                binding,
                "This result is withheld pending review in Enconvo.",
                "group_source_not_cleared",
                "notice",
            );
            return;
        }
        await this.applyOutcome(row, outcome, pending);
    }

    private async applyOutcome(
        row: StoredInboundMessage,
        outcome: ConversationOutcome,
        pending: StoredPendingQuestion | null,
    ): Promise<void> {
        if (row.chatType === "GROUP" && (outcome.status === "completed" || outcome.status === "question")) {
            const denial = await this.conversations.groupBlocker(row.botId, row.chatId);
            if (denial && this.store.getInbox(row.seq)?.status === "running") {
                if (pending) this.store.clearPendingQuestions(row.botId, row.chatId, this.now());
                const binding = await this.conversations.getBinding(row.botId, row.chatId);
                await this.persistPluginReply(row, binding, "This result is withheld pending review in Enconvo.",
                    denial.code, "notice");
                return;
            }
        }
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
            let answerText = outcome.answer;
            const mediaItems: OutboxMediaInput[] = [];
            if (outcome.attachments && outcome.attachments.length > 0 && this.media) {
                const limits = this.media.limits();
                const maxBytes = Math.max(limits.imageBytes, limits.documentBytes);
                let rejected = false;
                for (const entry of outcome.attachments) {
                    try {
                        if (!entry.dataBase64 || entry.dataBase64.length > Math.ceil(maxBytes / 3) * 4 + 8) {
                            rejected = true;
                            continue;
                        }
                        const bytes = new Uint8Array(Buffer.from(entry.dataBase64, "base64"));
                        if (bytes.byteLength === 0) {
                            rejected = true;
                            continue;
                        }
                        const inspected = inspectMediaBytes(bytes, limits);
                        if (!inspected.ok || bytes.byteLength > mediaLimitFor(inspected.kind, limits)) {
                            rejected = true;
                            this.log("warn", "outbound_media_rejected", { botId: row.botId, code: inspected.ok ? "too_large" : inspected.code });
                            continue;
                        }
                        const stored = await this.media.storeOutboundMedia({
                            kind: inspected.kind,
                            mimeType: inspected.mimeType,
                            fileName: entry.fileName ?? "",
                            bytes,
                        });
                        mediaItems.push({
                            kind: inspected.kind,
                            mimeType: inspected.mimeType,
                            fileName: stored.fileName,
                            cipherFile: stored.cipherFile,
                            sizeBytes: stored.sizeBytes,
                            sha256: stored.sha256,
                        });
                    } catch {
                        rejected = true;
                    }
                }
                if (rejected) {
                    answerText = `${answerText}\n\nOne or more requested attachments could not be delivered.`;
                }
            }
            if (!this.persistReply(row, routing, answerText, now, mediaItems)) {
                for (const item of mediaItems) this.media?.deleteCipherFile(item.cipherFile);
                return;
            }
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
        if (row.isBot) return false;
        if (row.fromId !== row.ownerUserId) return false;
        if (row.chatType === "PRIVATE") return row.chatId === row.ownerChatId;
        if (row.chatType === "GROUP") return this.groupsMode === "enabled";
        return false;
    }

    private matchesOutboundAuthorization(item: StoredOutboxItem, auth: AuthorizationSnapshot | null): boolean {
        if (!auth || !auth.bot || auth.bot.id !== item.botId) return false;
        if (!auth.owner || auth.owner.userId !== item.ownerUserId || auth.owner.chatId !== item.ownerChatId) {
            return false;
        }
        if (item.chatType === "GROUP") return this.groupsMode === "enabled";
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
                chatType: item.chatType,
                itemKind: item.itemKind,
            });
        } catch {
            recheck = {
                ok: false,
                blocker: { code: "access_recheck_failed", detail: "Access could not be verified before delivery." },
            };
        }
        if (!recheck.ok) return { ok: false, code: recheck.blocker.code };
        if (item.chatType === "GROUP" && item.itemKind === "answer") {
            const denial = await this.conversations.groupBlocker(item.botId, item.chatId);
            if (denial) return { ok: false, code: denial.code };
        }
        return { ok: true, token };
    }

    private async deliverItem(item: StoredOutboxItem): Promise<DeliveryStepResult> {
        if (this.store.isMaintenance(item.botId)) return "stop";
        const authorized = await this.authorizeDelivery(item);
        if (!authorized.ok) {
            const result = this.withholdItem(item, authorized.code);
            await this.maybeNotifyGroupWithhold(item, authorized.code);
            return result;
        }
        if (this.store.isMaintenance(item.botId)) return "stop";
        if (!this.store.markChunkSending(item.id, item.botId, item.messageId, this.now())) return "stop";
        try {
            let result: unknown;
            if (item.mediaKind) {
                if (!this.media) throw new Error("media_transport_unavailable");
                const bytes = await this.media.readCipherFile(item.mediaCipherFile);
                if (!bytes) throw new Error("media_payload_missing");
                const refreshed = await this.authorizeDelivery(item);
                if (!refreshed.ok) return this.withholdItem(item, refreshed.code);
                const sender = item.mediaKind === "image" ? this.sendPhoto : this.sendFile;
                if (!sender) throw new Error("media_transport_unavailable");
                result = await sender({
                    botId: item.botId,
                    token: refreshed.token,
                    chatId: item.chatId,
                    bytes,
                    fileName: item.mediaFileName ?? (item.mediaKind === "image" ? "image.jpg" : "document.pdf"),
                    mimeType: item.mediaMime ?? (item.mediaKind === "image" ? "image/jpeg" : "application/pdf"),
                    messageId: item.messageId,
                    chunkIndex: item.chunkIndex,
                });
            } else {
                result = await this.sendMessage({
                    botId: item.botId,
                    token: authorized.token,
                    chatId: item.chatId,
                    text: item.text,
                    messageId: item.messageId,
                    chunkIndex: item.chunkIndex,
                });
            }
            const receiptId = extractReceiptId(result);
            const delivered = this.store.markChunkDelivered({
                botId: item.botId,
                messageId: item.messageId,
                chunkIndex: item.chunkIndex,
                receiptId,
                now: this.now(),
            });
            this.media?.deleteCipherFiles(delivered.clearedMediaFiles);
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

    private async maybeNotifyGroupWithhold(item: StoredOutboxItem, code: string): Promise<void> {
        if (item.chatType !== "GROUP") return;
        if (
            !["group_source_not_cleared", "permissions_changed", "session_isolation_unproven", "session_changed"].includes(
                code,
            )
        ) {
            return;
        }
        const auth = await this.getAuthorization(item.botId);
        if (!this.matchesOutboundAuthorization(item, auth)) return;
        const token = await this.getToken(item.botId);
        if (!token) return;
        let binding: ConversationBinding | null = null;
        try {
            binding = await this.conversations.getBinding(item.botId, item.chatId);
        } catch {
            binding = null;
        }
        if (binding ? binding.chatType !== "GROUP" || binding.revision !== item.bindingRevision ||
            binding.generation !== item.bindingGeneration : item.projectId !== "" || item.bindingRevision !== 0) return;
        if (!this.conversations.groupAllowed()) return;
        try {
            await this.sendMessage({
                botId: item.botId,
                token,
                chatId: item.chatId,
                text: "This result is withheld pending review in Enconvo.",
                messageId: `${item.messageId}:review-notice`,
                chunkIndex: item.chunkIndex,
            });
            this.log("info", "withheld_notice_sent", { botId: item.botId });
        } catch {
            this.log("warn", "withheld_notice_failed", { botId: item.botId });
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
