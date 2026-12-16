import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import type {
    PendingFollowupInput,
    PendingQuestionInput,
    StoredPendingFollowup,
    StoredPendingQuestion,
} from "./types.ts";

export type InboxStatus =
    | "accepted"
    | "running"
    | "result_ready"
    | "delivering"
    | "delivered"
    | "blocked"
    | "failed"
    | "uncertain"
    | "delivery_uncertain"
    | "delivery_failed"
    | "delivery_withheld"
    | "awaiting_question"
    | "awaiting_approval"
    | "held";

export type OutboxStatus = "pending" | "sending" | "delivered" | "failed" | "uncertain" | "withheld";

export type OutboxItemKind = "answer" | "command";

export interface DeliveryItemView {
    messageId: string;
    chunkIndex: number;
    chunkTotal: number;
    status: OutboxStatus;
    attempts: number;
    receiptId: string | null;
    errorCode: string | null;
    nextAttemptAt: number;
    createdAt: number;
    updatedAt: number;
    inboxStatus: InboxStatus;
    itemKind: OutboxItemKind;
}

export interface StoredInboundMessage {
    seq: number;
    botId: string;
    messageId: string;
    chatId: string;
    chatType: string;
    fromId: string;
    fromDisplayName: string;
    isBot: boolean;
    eventName: string;
    eventDate: number;
    text: string | null;
    ownerUserId: string;
    ownerChatId: string;
    status: InboxStatus;
    outcomeCode: string | null;
    command: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface StoredOutboxItem {
    id: number;
    botId: string;
    chatId: string;
    messageId: string;
    ownerUserId: string;
    ownerChatId: string;
    projectId: string;
    agentKey: string;
    bindingRevision: number;
    bindingGeneration: number;
    hostSessionId: string;
    chunkIndex: number;
    chunkTotal: number;
    text: string;
    status: OutboxStatus;
    itemKind: OutboxItemKind;
    attempts: number;
    nextAttemptAt: number;
    receiptId: string | null;
    errorCode: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface EnqueueInboundInput {
    botId: string;
    messageId: string;
    chatId: string;
    chatType: string;
    fromId: string;
    fromDisplayName: string;
    isBot: boolean;
    eventName: string;
    eventDate: number;
    text: string;
    ownerUserId: string;
    ownerChatId: string;
    command?: string | null;
    now: number;
}

export interface ResultRouting {
    botId: string;
    chatId: string;
    messageId: string;
    ownerUserId: string;
    ownerChatId: string;
    projectId: string;
    agentKey: string;
    bindingRevision: number;
    bindingGeneration: number;
    hostSessionId: string;
}

export type ChatWork =
    | { kind: "process"; seq: number }
    | { kind: "deliver"; inboxSeq: number; item: StoredOutboxItem }
    | { kind: "wait"; dueAt: number }
    | null;

export interface ConversationSummary {
    accepted: number;
    pending: number;
    delivered: number;
    uncertain: number;
    failed: number;
    blocked: number;
    withheld: number;
    held: number;
    maintenance: boolean;
    oldestPendingAt: number | null;
}

export interface ReconciliationResult {
    found: boolean;
    changed: boolean;
    status: OutboxStatus | null;
    earlierUnresolved?: boolean;
    item: StoredOutboxItem | null;
}

export interface ReconcileResumeSummary {
    uncertain: number;
    withheld: number;
    failed: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    chat_type TEXT NOT NULL,
    from_id TEXT NOT NULL,
    from_display_name TEXT NOT NULL,
    is_bot INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    event_date INTEGER NOT NULL,
    text TEXT,
    owner_user_id TEXT NOT NULL,
    owner_chat_id TEXT NOT NULL,
    status TEXT NOT NULL,
    outcome_code TEXT,
    command TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(bot_id, message_id)
);
CREATE INDEX IF NOT EXISTS inbox_chat_seq ON inbox(bot_id, chat_id, seq);
CREATE INDEX IF NOT EXISTS inbox_status ON inbox(bot_id, status);
CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    owner_chat_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    binding_revision INTEGER NOT NULL,
    binding_generation INTEGER NOT NULL,
    host_session_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    chunk_total INTEGER NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL,
    item_kind TEXT NOT NULL DEFAULT 'answer',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    receipt_id TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(bot_id, message_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS outbox_message ON outbox(bot_id, message_id, chunk_index);
CREATE TABLE IF NOT EXISTS bot_state (
    bot_id TEXT PRIMARY KEY,
    maintenance INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS pending_questions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    owner_chat_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    agent_key TEXT NOT NULL,
    binding_revision INTEGER NOT NULL,
    binding_generation INTEGER NOT NULL,
    host_session_id TEXT NOT NULL,
    question_id TEXT NOT NULL,
    origin_seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    mode TEXT NOT NULL,
    options_json TEXT NOT NULL,
    multiple INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_questions_chat ON pending_questions(bot_id, chat_id, id);
CREATE TABLE IF NOT EXISTS pending_followups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    owner_user_id TEXT NOT NULL,
    owner_chat_id TEXT NOT NULL,
    from_id TEXT NOT NULL,
    from_display_name TEXT NOT NULL,
    is_bot INTEGER NOT NULL,
    event_name TEXT NOT NULL,
    event_date INTEGER NOT NULL,
    text TEXT NOT NULL,
    source_message_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS pending_followups_chat ON pending_followups(bot_id, chat_id, status, id);
CREATE TABLE IF NOT EXISTS chat_state (
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    paused_reason TEXT,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_id, chat_id)
);
`;

export class SqliteConversationStore {
    private database: DatabaseSync | null = null;
    private closed = false;
    private readonly databasePath: string;

    constructor(databasePath: string) {
        this.databasePath = databasePath;
    }

    exists(): boolean {
        return this.database !== null || fs.existsSync(this.databasePath);
    }

    private ensureDb(): DatabaseSync {
        if (this.closed) throw new Error("store_closed");
        if (this.database) return this.database;
        fs.mkdirSync(path.dirname(this.databasePath), { recursive: true, mode: 0o700 });
        const db = new DatabaseSync(this.databasePath);
        try {
            fs.chmodSync(this.databasePath, 0o600);
        } catch {
            void 0;
        }
        db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;");
        db.exec(SCHEMA);
        const inboxColumns = db.prepare("PRAGMA table_info(inbox)").all() as Array<{ name: string }>;
        if (!inboxColumns.some((column) => column.name === "command")) {
            db.exec("ALTER TABLE inbox ADD COLUMN command TEXT");
        }
        const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all() as Array<{ name: string }>;
        if (!outboxColumns.some((column) => column.name === "item_kind")) {
            db.exec("ALTER TABLE outbox ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'answer'");
        }
        this.database = db;
        return db;
    }

    private get db(): DatabaseSync {
        return this.ensureDb();
    }

    private transaction<T>(work: () => T): T {
        const db = this.ensureDb();
        db.exec("BEGIN IMMEDIATE");
        try {
            const result = work();
            db.exec("COMMIT");
            return result;
        } catch (error) {
            try {
                db.exec("ROLLBACK");
            } catch {
                void 0;
            }
            throw error;
        }
    }

    enqueueInbound(input: EnqueueInboundInput): { accepted: boolean; seq: number | null } {
        const result = this.db
            .prepare(
                `INSERT OR IGNORE INTO inbox (
                    bot_id, message_id, chat_id, chat_type, from_id, from_display_name,
                    is_bot, event_name, event_date, text, owner_user_id, owner_chat_id,
                    status, outcome_code, command, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, ?, ?, ?)`,
            )
            .run(
                input.botId,
                input.messageId,
                input.chatId,
                input.chatType,
                input.fromId,
                input.fromDisplayName,
                input.isBot ? 1 : 0,
                input.eventName,
                input.eventDate,
                input.text,
                input.ownerUserId,
                input.ownerChatId,
                input.command ?? null,
                input.now,
                input.now,
            );
        if (Number(result.changes) === 1) return { accepted: true, seq: Number(result.lastInsertRowid) };
        const row = this.db
            .prepare("SELECT seq FROM inbox WHERE bot_id = ? AND message_id = ?")
            .get(input.botId, input.messageId) as { seq: number } | undefined;
        return { accepted: false, seq: row ? Number(row.seq) : null };
    }

    getInbox(seq: number): StoredInboundMessage | null {
        const row = this.db.prepare("SELECT * FROM inbox WHERE seq = ?").get(seq) as Record<string, any> | undefined;
        return row ? mapInbox(row) : null;
    }

    claimAccepted(seq: number, now: number): StoredInboundMessage | null {
        const result = this.db
            .prepare(
                "UPDATE inbox SET status = 'running', updated_at = ? WHERE seq = ? AND status = 'accepted' AND command IS NULL",
            )
            .run(now, seq);
        if (Number(result.changes) !== 1) return null;
        return this.getInbox(seq);
    }

    releaseInboxClaim(seq: number, now: number): void {
        this.db
            .prepare(
                "UPDATE inbox SET status = 'accepted', updated_at = ? WHERE seq = ? AND status = 'running' AND command IS NULL",
            )
            .run(now, seq);
    }

    finishInbox(seq: number, status: InboxStatus, outcomeCode: string | null, now: number): void {
        const clearBody = status === "delivered";
        this.db
            .prepare(
                "UPDATE inbox SET status = ?, outcome_code = ?, text = CASE WHEN ? = 1 THEN NULL ELSE text END, updated_at = ? WHERE seq = ? AND status != 'held'",
            )
            .run(status, outcomeCode, clearBody ? 1 : 0, now, seq);
    }

    saveResultAndMarkReady(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
    ): void {
        this.saveQueuedReply(seq, routing, chunks, now, "answer");
    }

    saveQuestionPrompt(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        status: "awaiting_question" | "awaiting_approval",
        now: number,
    ): void {
        this.saveReplyWithStatus(seq, routing, chunks, now, "answer", status);
    }

    saveCommandReply(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
    ): void {
        this.saveQueuedReply(seq, routing, chunks, now, "command");
    }

    private saveQueuedReply(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
        itemKind: OutboxItemKind,
    ): void {
        this.saveReplyWithStatus(seq, routing, chunks, now, itemKind, "result_ready");
    }

    private saveReplyWithStatus(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
        itemKind: OutboxItemKind,
        targetStatus: "result_ready" | "awaiting_question" | "awaiting_approval",
    ): void {
        this.transaction(() => {
            const result = this.db
                .prepare(
                    "UPDATE inbox SET status = ?, outcome_code = NULL, updated_at = ? WHERE seq = ? AND status = 'running' AND (command IS NOT NULL) = ?",
                )
                .run(targetStatus, now, seq, itemKind === "command" ? 1 : 0);
            if (Number(result.changes) !== 1) throw new Error("inbox_not_running");
            const insert = this.db.prepare(
                `INSERT INTO outbox (
                    bot_id, chat_id, message_id, owner_user_id, owner_chat_id, project_id,
                    agent_key, binding_revision, binding_generation, host_session_id,
                    chunk_index, chunk_total, text, status, item_kind, attempts, next_attempt_at,
                    receipt_id, error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, 0, NULL, NULL, ?, ?)`,
            );
            for (let index = 0; index < chunks.length; index += 1) {
                insert.run(
                    routing.botId,
                    routing.chatId,
                    routing.messageId,
                    routing.ownerUserId,
                    routing.ownerChatId,
                    routing.projectId,
                    routing.agentKey,
                    routing.bindingRevision,
                    routing.bindingGeneration,
                    routing.hostSessionId,
                    index,
                    chunks.length,
                    chunks[index]!,
                    itemKind,
                    now,
                    now,
                );
            }
        });
    }

    finishAwaitingOrigin(seq: number, now: number): void {
        this.db
            .prepare(
                "UPDATE inbox SET status = 'delivered', outcome_code = NULL, text = NULL, updated_at = ? WHERE seq = ? AND status IN ('awaiting_question', 'awaiting_approval')",
            )
            .run(now, seq);
    }

    getOutboxForMessage(botId: string, messageId: string): StoredOutboxItem[] {
        const rows = this.db
            .prepare("SELECT * FROM outbox WHERE bot_id = ? AND message_id = ? ORDER BY chunk_index ASC")
            .all(botId, messageId) as Array<Record<string, any>>;
        return rows.map(mapOutbox);
    }

    markChunkSending(itemId: number, botId: string, messageId: string, now: number): boolean {
        return this.transaction(() => {
            const result = this.db
                .prepare(
                    "UPDATE outbox SET status = 'sending', attempts = attempts + 1, error_code = NULL, updated_at = ? WHERE id = ? AND status = 'pending'",
                )
                .run(now, itemId);
            if (Number(result.changes) !== 1) return false;
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'delivering', updated_at = ? WHERE bot_id = ? AND message_id = ? AND status IN ('result_ready', 'delivering')",
                )
                .run(now, botId, messageId);
            return true;
        });
    }

    markChunkDelivered(input: {
        botId: string;
        messageId: string;
        chunkIndex: number;
        receiptId: string | null;
        now: number;
    }): { complete: boolean } {
        return this.transaction(() => {
            const result = this.db
                .prepare(
                    "UPDATE outbox SET status = 'delivered', receipt_id = ?, error_code = NULL, updated_at = ? WHERE bot_id = ? AND message_id = ? AND chunk_index = ? AND status = 'sending'",
                )
                .run(input.receiptId, input.now, input.botId, input.messageId, input.chunkIndex);
            if (Number(result.changes) !== 1) throw new Error("outbox_not_sending");
            const remaining = this.db
                .prepare("SELECT COUNT(*) AS count FROM outbox WHERE bot_id = ? AND message_id = ? AND status != 'delivered'")
                .get(input.botId, input.messageId) as { count: number | bigint };
            this.recalculateInboxForMessage(input.botId, input.messageId, input.now);
            return { complete: Number(remaining.count) === 0 };
        });
    }

    confirmChunkDelivered(input: {
        botId: string;
        messageId: string;
        chunkIndex: number;
        receiptId: string | null;
        now: number;
    }): ReconciliationResult {
        return this.transaction(() => {
            const row = this.db
                .prepare(
                    "SELECT * FROM outbox WHERE bot_id = ? AND message_id = ? AND chunk_index = ?",
                )
                .get(input.botId, input.messageId, input.chunkIndex) as Record<string, any> | undefined;
            if (!row) return { found: false, changed: false, status: null, item: null };
            const item = mapOutbox(row);
            if (item.status === "delivered") {
                return { found: true, changed: false, status: item.status, item };
            }
            if (item.status !== "uncertain") {
                return { found: true, changed: false, status: item.status, item };
            }
            this.db
                .prepare(
                    "UPDATE outbox SET status = 'delivered', receipt_id = ?, error_code = NULL, updated_at = ? WHERE id = ? AND status = 'uncertain'",
                )
                .run(input.receiptId, input.now, item.id);
            this.recalculateInboxForMessage(input.botId, input.messageId, input.now);
            const updated = this.getOutboxItem(input.botId, input.messageId, input.chunkIndex);
            return { found: true, changed: true, status: "delivered", item: updated };
        });
    }

    requeueChunk(input: {
        botId: string;
        messageId: string;
        chunkIndex: number;
        now: number;
    }): ReconciliationResult {
        return this.transaction(() => {
            const row = this.db
                .prepare(
                    "SELECT * FROM outbox WHERE bot_id = ? AND message_id = ? AND chunk_index = ?",
                )
                .get(input.botId, input.messageId, input.chunkIndex) as Record<string, any> | undefined;
            if (!row) return { found: false, changed: false, status: null, item: null };
            const item = mapOutbox(row);
            if (item.status === "pending" || item.status === "sending" || item.status === "delivered") {
                return { found: true, changed: false, status: item.status, item };
            }
            const earlier = this.db
                .prepare(
                    "SELECT COUNT(*) AS count FROM outbox WHERE bot_id = ? AND message_id = ? AND chunk_index < ? AND status != 'delivered'",
                )
                .get(input.botId, input.messageId, input.chunkIndex) as { count: number | bigint };
            if (Number(earlier.count) > 0) {
                return {
                    found: true,
                    changed: false,
                    status: item.status,
                    earlierUnresolved: true,
                    item,
                };
            }
            this.db
                .prepare(
                    "UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = 0, receipt_id = NULL, error_code = NULL, updated_at = ? WHERE id = ? AND status = ?",
                )
                .run(input.now, item.id, item.status);
            this.recalculateInboxForMessage(input.botId, input.messageId, input.now);
            const updated = this.getOutboxItem(input.botId, input.messageId, input.chunkIndex);
            return { found: true, changed: true, status: "pending", item: updated };
        });
    }

    private recalculateInboxForMessage(botId: string, messageId: string, now: number): void {
        const inbox = this.db
            .prepare("SELECT status FROM inbox WHERE bot_id = ? AND message_id = ?")
            .get(botId, messageId) as { status: string } | undefined;
        if (!inbox) return;
        const rows = this.db
            .prepare("SELECT status, error_code FROM outbox WHERE bot_id = ? AND message_id = ? ORDER BY chunk_index ASC")
            .all(botId, messageId) as Array<{ status: string; error_code: string | null }>;
        if (rows.length === 0) return;
        if (rows.every((row) => row.status === "delivered")) {
            this.db
                .prepare("UPDATE outbox SET text = '', updated_at = ? WHERE bot_id = ? AND message_id = ?")
                .run(now, botId, messageId);
            if (inbox.status === "held" || inbox.status === "awaiting_question" || inbox.status === "awaiting_approval") {
                this.db
                    .prepare("UPDATE inbox SET updated_at = ? WHERE bot_id = ? AND message_id = ? AND status = ?")
                    .run(now, botId, messageId, inbox.status);
            } else {
                this.db
                    .prepare(
                        "UPDATE inbox SET status = 'delivered', outcome_code = NULL, text = NULL, updated_at = ? WHERE bot_id = ? AND message_id = ?",
                    )
                    .run(now, botId, messageId);
            }
            return;
        }
        if (inbox.status === "held") return;
        const pending = rows.find((row) => row.status === "pending" || row.status === "sending");
        if (pending) {
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'result_ready', outcome_code = NULL, updated_at = ? WHERE bot_id = ? AND message_id = ?",
                )
                .run(now, botId, messageId);
            return;
        }
        const uncertain = rows.find((row) => row.status === "uncertain");
        if (uncertain) {
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'delivery_uncertain', outcome_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ?",
                )
                .run(uncertain.error_code ?? "delivery_confirmation_lost", now, botId, messageId);
            return;
        }
        const withheld = rows.find((row) => row.status === "withheld");
        if (withheld) {
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'delivery_withheld', outcome_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ?",
                )
                .run(withheld.error_code ?? "delivery_withheld", now, botId, messageId);
            return;
        }
        const failed = rows.find((row) => row.status === "failed");
        this.db
            .prepare(
                "UPDATE inbox SET status = 'delivery_failed', outcome_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ?",
            )
            .run(failed?.error_code ?? "delivery_failed", now, botId, messageId);
    }

    getOutboxItem(botId: string, messageId: string, chunkIndex: number): StoredOutboxItem | null {
        const row = this.db
            .prepare("SELECT * FROM outbox WHERE bot_id = ? AND message_id = ? AND chunk_index = ?")
            .get(botId, messageId, chunkIndex) as Record<string, any> | undefined;
        return row ? mapOutbox(row) : null;
    }

    listDeliveries(botId: string): DeliveryItemView[] {
        if (!this.exists() || !botId) return [];
        const rows = this.db
            .prepare(
                `SELECT outbox.*, inbox.status AS inbox_status
                 FROM outbox
                 LEFT JOIN inbox
                   ON inbox.bot_id = outbox.bot_id AND inbox.message_id = outbox.message_id
                 WHERE outbox.bot_id = ?
                 ORDER BY outbox.id ASC`,
            )
            .all(botId) as Array<Record<string, any>>;
        return rows.map((row) => ({
            messageId: String(row.message_id),
            chunkIndex: Number(row.chunk_index),
            chunkTotal: Number(row.chunk_total),
            status: String(row.status) as OutboxStatus,
            attempts: Number(row.attempts),
            receiptId: row.receipt_id === null || row.receipt_id === undefined ? null : String(row.receipt_id),
            errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
            nextAttemptAt: Number(row.next_attempt_at),
            createdAt: Number(row.created_at),
            updatedAt: Number(row.updated_at),
            inboxStatus: String(row.inbox_status ?? "unknown") as InboxStatus,
            itemKind: (String(row.item_kind ?? "answer") === "command" ? "command" : "answer") as OutboxItemKind,
        }));
    }

    markChunkRetry(itemId: number, errorCode: string, nextAttemptAt: number, now: number): void {
        this.db
            .prepare(
                "UPDATE outbox SET status = 'pending', error_code = ?, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'sending'",
            )
            .run(errorCode, nextAttemptAt, now, itemId);
    }

    markChunkTerminal(input: {
        itemId: number;
        botId: string;
        messageId: string;
        chunkIndex: number;
        chunkStatus: "uncertain" | "failed" | "withheld";
        errorCode: string;
        inboxStatus: InboxStatus;
        now: number;
    }): void {
        this.transaction(() => {
            if (input.chunkStatus === "withheld") {
                this.db
                    .prepare(
                        "UPDATE outbox SET status = 'withheld', error_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ? AND chunk_index >= ? AND status IN ('pending', 'sending')",
                    )
                    .run(input.errorCode, input.now, input.botId, input.messageId, input.chunkIndex);
            } else {
                this.db
                    .prepare(
                        "UPDATE outbox SET status = ?, error_code = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'sending')",
                    )
                    .run(input.chunkStatus, input.errorCode, input.now, input.itemId);
                if (input.chunkStatus === "failed") {
                    this.db
                        .prepare(
                            "UPDATE outbox SET status = 'withheld', error_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ? AND chunk_index > ? AND status = 'pending'",
                        )
                        .run(input.errorCode, input.now, input.botId, input.messageId, input.chunkIndex);
                }
            }
            this.db
                .prepare(
                    "UPDATE inbox SET status = ?, outcome_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ? AND status NOT IN ('delivered', 'held')",
                )
                .run(input.inboxStatus, input.errorCode, input.now, input.botId, input.messageId);
        });
    }

    claimNextCommand(botId: string, chatId: string, now: number): StoredInboundMessage | null {
        return this.transaction(() => {
            const row = this.db
                .prepare(
                    "SELECT seq FROM inbox WHERE bot_id = ? AND chat_id = ? AND status = 'accepted' AND command IS NOT NULL ORDER BY seq ASC LIMIT 1",
                )
                .get(botId, chatId) as { seq: number | bigint } | undefined;
            if (!row) return null;
            const result = this.db
                .prepare(
                    "UPDATE inbox SET status = 'running', updated_at = ? WHERE seq = ? AND status = 'accepted' AND command IS NOT NULL",
                )
                .run(now, row.seq);
            if (Number(result.changes) !== 1) return null;
            return this.getInbox(Number(row.seq));
        });
    }

    releaseCommandClaim(seq: number, now: number): void {
        this.db
            .prepare(
                "UPDATE inbox SET status = 'accepted', updated_at = ? WHERE seq = ? AND status = 'running' AND command IS NOT NULL",
            )
            .run(now, seq);
    }

    listPendingCommandChats(): Array<{ botId: string; chatId: string }> {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare(
                "SELECT DISTINCT bot_id, chat_id FROM inbox WHERE status = 'accepted' AND command IS NOT NULL ORDER BY bot_id ASC, chat_id ASC",
            )
            .all() as Array<{ bot_id: string; chat_id: string }>;
        return rows.map((row) => ({ botId: row.bot_id, chatId: row.chat_id }));
    }

    hasOtherActiveWork(botId: string, chatId: string, excludeSeq: number): boolean {
        const row = this.db
            .prepare(
                `SELECT COUNT(*) AS count FROM inbox
                 WHERE bot_id = ? AND chat_id = ? AND seq != ? AND command IS NULL
                   AND status IN ('accepted', 'running', 'result_ready', 'delivering', 'awaiting_question', 'awaiting_approval')`,
            )
            .get(botId, chatId, excludeSeq) as { count: number | bigint };
        return Number(row.count) > 0;
    }

    holdOlderWork(botId: string, chatId: string, beforeSeq: number, now: number): number {
        return this.transaction(() => {
            const rows = this.db
                .prepare(
                    `SELECT seq, message_id FROM inbox
                     WHERE bot_id = ? AND chat_id = ? AND seq < ? AND command IS NULL
                       AND status IN ('accepted', 'running', 'result_ready', 'delivering', 'awaiting_question', 'awaiting_approval')`,
                )
                .all(botId, chatId, beforeSeq) as Array<{ seq: number | bigint; message_id: string }>;
            if (rows.length === 0) return 0;
            const holdInbox = this.db.prepare(
                "UPDATE inbox SET status = 'held', outcome_code = 'reset_by_new', updated_at = ? WHERE seq = ? AND status != 'held'",
            );
            const holdOutbox = this.db.prepare(
                "UPDATE outbox SET status = 'withheld', error_code = 'stale_generation', updated_at = ? WHERE bot_id = ? AND message_id = ? AND status = 'pending'",
            );
            for (const row of rows) {
                holdInbox.run(now, row.seq);
                holdOutbox.run(now, botId, row.message_id);
            }
            return rows.length;
        });
    }

    getActivePendingQuestion(botId: string, chatId: string): StoredPendingQuestion | null {
        if (!this.exists()) return null;
        const row = this.db
            .prepare(
                `SELECT * FROM pending_questions
                 WHERE bot_id = ? AND chat_id = ?
                   AND status IN ('awaiting_question', 'awaiting_approval', 'closed_prompt', 'paused')
                 ORDER BY id DESC LIMIT 1`,
            )
            .get(botId, chatId) as Record<string, any> | undefined;
        return row ? mapPendingQuestion(row) : null;
    }

    createPendingQuestion(input: PendingQuestionInput): number {
        return this.transaction(() => {
            this.db
                .prepare(
                    `UPDATE pending_questions SET status = 'replaced', updated_at = ?
                     WHERE bot_id = ? AND chat_id = ?
                       AND status IN ('awaiting_question', 'awaiting_approval', 'closed_prompt', 'paused')`,
                )
                .run(input.now, input.botId, input.chatId);
            const result = this.db
                .prepare(
                    `INSERT INTO pending_questions (
                        bot_id, chat_id, owner_user_id, owner_chat_id, project_id, agent_key,
                        binding_revision, binding_generation, host_session_id, question_id,
                        origin_seq, kind, status, title, message, mode, options_json, multiple,
                        created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    input.botId,
                    input.chatId,
                    input.ownerUserId,
                    input.ownerChatId,
                    input.projectId,
                    input.agentKey,
                    input.bindingRevision,
                    input.bindingGeneration,
                    input.hostSessionId,
                    input.questionId,
                    input.originSeq,
                    input.kind,
                    input.status,
                    input.title,
                    input.message,
                    input.mode,
                    JSON.stringify(input.options),
                    input.multiple ? 1 : 0,
                    input.now,
                    input.now,
                );
            return Number(result.lastInsertRowid);
        });
    }

    updatePendingQuestion(
        id: number,
        patch: {
            status?: StoredPendingQuestion["status"];
            questionId?: string;
            originSeq?: number;
            hostSessionId?: string;
            kind?: StoredPendingQuestion["kind"];
            title?: string;
            message?: string;
            mode?: string;
            options?: Array<{ label: string; value: string; description?: string }>;
            multiple?: boolean;
            updatedAt: number;
        },
    ): boolean {
        const current = this.db.prepare("SELECT * FROM pending_questions WHERE id = ?").get(id) as Record<string, any> | undefined;
        if (!current) return false;
        const result = this.db
            .prepare(
                `UPDATE pending_questions SET
                    status = ?, question_id = ?, origin_seq = ?, host_session_id = ?, kind = ?,
                    title = ?, message = ?, mode = ?, options_json = ?, multiple = ?, updated_at = ?
                 WHERE id = ?`,
            )
            .run(
                patch.status ?? String(current.status),
                patch.questionId ?? String(current.question_id),
                patch.originSeq ?? Number(current.origin_seq),
                patch.hostSessionId ?? String(current.host_session_id),
                patch.kind ?? String(current.kind),
                patch.title ?? String(current.title),
                patch.message ?? String(current.message),
                patch.mode ?? String(current.mode),
                patch.options ? JSON.stringify(patch.options) : String(current.options_json),
                (patch.multiple ?? Number(current.multiple) === 1) ? 1 : 0,
                patch.updatedAt,
                id,
            );
        return Number(result.changes) === 1;
    }

    clearPendingQuestions(botId: string, chatId: string, now: number, status = "cancelled"): number {
        if (!this.exists()) return 0;
        const result = this.db
            .prepare(
                `UPDATE pending_questions SET status = ?, updated_at = ?
                 WHERE bot_id = ? AND chat_id = ?
                   AND status IN ('awaiting_question', 'awaiting_approval', 'closed_prompt', 'paused')`,
            )
            .run(status, now, botId, chatId);
        return Number(result.changes);
    }

    queueFollowup(input: PendingFollowupInput): number {
        const result = this.db
            .prepare(
                `INSERT INTO pending_followups (
                    bot_id, chat_id, owner_user_id, owner_chat_id, from_id, from_display_name,
                    is_bot, event_name, event_date, text, source_message_id, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
            )
            .run(
                input.botId,
                input.chatId,
                input.ownerUserId,
                input.ownerChatId,
                input.fromId,
                input.fromDisplayName,
                input.isBot ? 1 : 0,
                input.eventName,
                input.eventDate,
                input.text,
                input.sourceMessageId,
                input.now,
                input.now,
            );
        return Number(result.lastInsertRowid);
    }

    listQueuedFollowupChats(): Array<{ botId: string; chatId: string }> {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare(
                "SELECT DISTINCT bot_id, chat_id FROM pending_followups WHERE status = 'queued' ORDER BY bot_id ASC, chat_id ASC",
            )
            .all() as Array<{ bot_id: string; chat_id: string }>;
        return rows.map((row) => ({ botId: row.bot_id, chatId: row.chat_id }));
    }

    promoteFollowups(botId: string, chatId: string, now: number): number {
        if (!this.exists()) return 0;
        return this.transaction(() => {
            const active = this.db
                .prepare(
                    `SELECT COUNT(*) AS count FROM pending_questions
                     WHERE bot_id = ? AND chat_id = ?
                       AND status IN ('awaiting_question', 'awaiting_approval', 'closed_prompt', 'paused')`,
                )
                .get(botId, chatId) as { count: number | bigint };
            if (Number(active.count) > 0) return 0;
            const paused = this.db
                .prepare("SELECT paused_reason FROM chat_state WHERE bot_id = ? AND chat_id = ?")
                .get(botId, chatId) as { paused_reason: string | null } | undefined;
            if (paused?.paused_reason) return 0;
            const rows = this.db
                .prepare(
                    `SELECT * FROM pending_followups
                     WHERE bot_id = ? AND chat_id = ? AND status = 'queued'
                     ORDER BY id ASC`,
                )
                .all(botId, chatId) as Array<Record<string, any>>;
            let promoted = 0;
            const insert = this.db.prepare(
                `INSERT OR IGNORE INTO inbox (
                    bot_id, message_id, chat_id, chat_type, from_id, from_display_name,
                    is_bot, event_name, event_date, text, owner_user_id, owner_chat_id,
                    status, outcome_code, command, created_at, updated_at
                ) VALUES (?, ?, ?, 'PRIVATE', ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, NULL, ?, ?)`,
            );
            const mark = this.db.prepare(
                "UPDATE pending_followups SET status = 'dispatched', text = '', updated_at = ? WHERE id = ? AND status = 'queued'",
            );
            for (const row of rows) {
                const messageId = `followup:${String(row.source_message_id)}:${Number(row.id)}`;
                const result = insert.run(
                    String(row.bot_id),
                    messageId,
                    String(row.chat_id),
                    String(row.from_id),
                    String(row.from_display_name),
                    Number(row.is_bot) === 1 ? 1 : 0,
                    String(row.event_name),
                    Number(row.event_date),
                    String(row.text),
                    String(row.owner_user_id),
                    String(row.owner_chat_id),
                    now,
                    now,
                );
                mark.run(now, Number(row.id));
                promoted += Number(result.changes);
            }
            return promoted;
        });
    }

    cancelQueuedFollowups(botId: string, chatId: string, now: number): number {
        if (!this.exists()) return 0;
        const result = this.db
            .prepare(
                "UPDATE pending_followups SET status = 'cancelled', text = '', updated_at = ? WHERE bot_id = ? AND chat_id = ? AND status = 'queued'",
            )
            .run(now, botId, chatId);
        return Number(result.changes);
    }

    setChatPaused(botId: string, chatId: string, reason: string, now: number): void {
        this.db
            .prepare(
                `INSERT INTO chat_state (bot_id, chat_id, paused_reason, updated_at) VALUES (?, ?, ?, ?)
                 ON CONFLICT(bot_id, chat_id) DO UPDATE SET paused_reason = excluded.paused_reason, updated_at = excluded.updated_at`,
            )
            .run(botId, chatId, reason, now);
    }

    clearChatPaused(botId: string, chatId: string, now: number): void {
        if (!this.exists()) return;
        this.db
            .prepare("UPDATE chat_state SET paused_reason = NULL, updated_at = ? WHERE bot_id = ? AND chat_id = ?")
            .run(now, botId, chatId);
    }

    isChatPaused(botId: string, chatId: string): boolean {
        if (!this.exists()) return false;
        const row = this.db
            .prepare("SELECT paused_reason FROM chat_state WHERE bot_id = ? AND chat_id = ?")
            .get(botId, chatId) as { paused_reason: string | null } | undefined;
        return Boolean(row?.paused_reason);
    }

    isMaintenance(botId: string): boolean {
        if (!this.exists() || !botId) return false;
        const row = this.db
            .prepare("SELECT maintenance FROM bot_state WHERE bot_id = ?")
            .get(botId) as { maintenance: number | bigint } | undefined;
        return row ? Number(row.maintenance) === 1 : false;
    }

    setMaintenance(botId: string, enabled: boolean, now: number): void {
        this.db
            .prepare(
                `INSERT INTO bot_state (bot_id, maintenance, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(bot_id) DO UPDATE SET maintenance = excluded.maintenance, updated_at = excluded.updated_at`,
            )
            .run(botId, enabled ? 1 : 0, now);
    }

    reconcileBeforeResume(
        botId: string,
        activeChatIds: string[],
        now: number,
    ): ReconcileResumeSummary {
        const active = new Set(activeChatIds);
        return this.transaction(() => {
            const running = this.db
                .prepare(
                    "SELECT seq, chat_id FROM inbox WHERE bot_id = ? AND status = 'running' AND command IS NULL",
                )
                .all(botId) as Array<{ seq: number | bigint; chat_id: string }>;
            const markInboxUncertain = this.db.prepare(
                "UPDATE inbox SET status = 'uncertain', outcome_code = 'agent_outcome_unknown', updated_at = ? WHERE seq = ? AND status = 'running'",
            );
            for (const row of running) {
                if (!active.has(row.chat_id)) markInboxUncertain.run(now, row.seq);
            }
            const sending = this.db
                .prepare(
                    "SELECT DISTINCT message_id, chat_id FROM outbox WHERE bot_id = ? AND status = 'sending'",
                )
                .all(botId) as Array<{ message_id: string; chat_id: string }>;
            const markOutboxUncertain = this.db.prepare(
                "UPDATE outbox SET status = 'uncertain', error_code = 'delivery_confirmation_lost', updated_at = ? WHERE bot_id = ? AND message_id = ? AND status = 'sending'",
            );
            const markInboxDeliveryUncertain = this.db.prepare(
                "UPDATE inbox SET status = 'delivery_uncertain', outcome_code = 'delivery_confirmation_lost', updated_at = ? WHERE bot_id = ? AND message_id = ? AND status IN ('result_ready', 'delivering')",
            );
            for (const row of sending) {
                if (active.has(row.chat_id)) continue;
                markOutboxUncertain.run(now, botId, row.message_id);
                markInboxDeliveryUncertain.run(now, botId, row.message_id);
            }
            this.db
                .prepare(
                    `UPDATE inbox SET status = 'delivery_uncertain',
                        outcome_code = COALESCE(outcome_code, 'delivery_confirmation_lost'),
                        updated_at = ?
                     WHERE bot_id = ? AND status IN ('result_ready', 'delivering')
                       AND EXISTS (
                           SELECT 1 FROM outbox
                           WHERE outbox.bot_id = inbox.bot_id
                             AND outbox.message_id = inbox.message_id
                             AND outbox.status = 'uncertain'
                       )`,
                )
                .run(now, botId);
            const counts = this.db
                .prepare("SELECT status, COUNT(*) AS count FROM outbox WHERE bot_id = ? GROUP BY status")
                .all(botId) as Array<{ status: string; count: number | bigint }>;
            const byStatus = new Map(counts.map((row) => [row.status, Number(row.count)]));
            return {
                uncertain: byStatus.get("uncertain") ?? 0,
                withheld: byStatus.get("withheld") ?? 0,
                failed: byStatus.get("failed") ?? 0,
            };
        });
    }

    recover(now: number): void {
        this.transaction(() => {
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'accepted', updated_at = ? WHERE status = 'running' AND command IS NOT NULL",
                )
                .run(now);
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'uncertain', outcome_code = 'agent_outcome_unknown', updated_at = ? WHERE status = 'running' AND command IS NULL",
                )
                .run(now);
            const sending = this.db
                .prepare("SELECT DISTINCT bot_id, message_id FROM outbox WHERE status = 'sending'")
                .all() as Array<{ bot_id: string; message_id: string }>;
            if (sending.length > 0) {
                this.db
                    .prepare(
                        "UPDATE outbox SET status = 'uncertain', error_code = 'delivery_confirmation_lost', updated_at = ? WHERE status = 'sending'",
                    )
                    .run(now);
                const updateInbox = this.db.prepare(
                    "UPDATE inbox SET status = 'delivery_uncertain', outcome_code = 'delivery_confirmation_lost', updated_at = ? WHERE bot_id = ? AND message_id = ? AND status IN ('result_ready', 'delivering')",
                );
                for (const entry of sending) updateInbox.run(now, entry.bot_id, entry.message_id);
            }
            this.db
                .prepare(
                    `UPDATE inbox SET status = 'delivery_uncertain',
                        outcome_code = COALESCE(outcome_code, 'delivery_confirmation_lost'),
                        updated_at = ?
                     WHERE status IN ('result_ready', 'delivering')
                       AND EXISTS (
                           SELECT 1 FROM outbox
                           WHERE outbox.bot_id = inbox.bot_id
                             AND outbox.message_id = inbox.message_id
                             AND outbox.status = 'uncertain'
                       )`,
                )
                .run(now);
        });
    }

    listActiveChats(): Array<{ botId: string; chatId: string }> {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare(
                `SELECT DISTINCT bot_id, chat_id FROM inbox
                 WHERE status NOT IN ('delivered', 'blocked', 'failed', 'held', 'delivery_uncertain', 'delivery_withheld')
                   AND (command IS NULL OR status IN ('result_ready', 'delivering'))`,
            )
            .all() as Array<{ bot_id: string; chat_id: string }>;
        return rows.map((row) => ({ botId: row.bot_id, chatId: row.chat_id }));
    }

    nextChatWork(botId: string, chatId: string, now: number): ChatWork {
        if (!this.exists()) return null;
        const rows = this.db
            .prepare(
                `SELECT * FROM inbox
                 WHERE bot_id = ? AND chat_id = ?
                   AND status IN ('accepted', 'result_ready', 'delivering', 'awaiting_question', 'awaiting_approval')
                 ORDER BY seq ASC`,
            )
            .all(botId, chatId) as Array<Record<string, any>>;
        const paused = this.isChatPaused(botId, chatId);
        let waitAt: number | null = null;
        for (const row of rows) {
            const inbox = mapInbox(row);
            if (inbox.status === "accepted") {
                if (paused) continue;
                return { kind: "process", seq: inbox.seq };
            }
            const outbox = this.getOutboxForMessage(botId, inbox.messageId);
            const next = outbox.find((item) => item.status !== "delivered" && item.status !== "withheld");
            if (!next) continue;
            if (next.status === "pending") {
                if (next.nextAttemptAt > now) {
                    waitAt = waitAt === null ? next.nextAttemptAt : Math.min(waitAt, next.nextAttemptAt);
                    continue;
                }
                return { kind: "deliver", inboxSeq: inbox.seq, item: next };
            }
        }
        if (waitAt !== null) return { kind: "wait", dueAt: waitAt };
        return null;
    }

    summary(botId: string): ConversationSummary {
        const empty = (): ConversationSummary => ({
            accepted: 0,
            pending: 0,
            delivered: 0,
            uncertain: 0,
            failed: 0,
            blocked: 0,
            withheld: 0,
            held: 0,
            maintenance: botId ? this.isMaintenance(botId) : false,
            oldestPendingAt: null,
        });
        if (!botId) return empty();
        if (!this.exists()) return empty();
        const rows = this.db
            .prepare("SELECT status, COUNT(*) AS count, MIN(created_at) AS oldest FROM inbox WHERE bot_id = ? GROUP BY status")
            .all(botId) as Array<{ status: string; count: number | bigint; oldest: number | bigint | null }>;
        const counts = new Map<string, number>();
        let accepted = 0;
        let oldestPendingAt: number | null = null;
        const pendingStatuses = new Set([
            "accepted",
            "running",
            "result_ready",
            "delivering",
            "awaiting_question",
            "awaiting_approval",
            "uncertain",
            "delivery_uncertain",
        ]);
        for (const row of rows) {
            const count = Number(row.count);
            counts.set(row.status, count);
            accepted += count;
            if (pendingStatuses.has(row.status) && row.oldest !== null) {
                const oldest = Number(row.oldest);
                if (oldestPendingAt === null || oldest < oldestPendingAt) oldestPendingAt = oldest;
            }
        }
        const delivered = counts.get("delivered") ?? 0;
        const uncertain = (counts.get("uncertain") ?? 0) + (counts.get("delivery_uncertain") ?? 0);
        const failed = (counts.get("failed") ?? 0) + (counts.get("delivery_failed") ?? 0);
        const blocked = counts.get("blocked") ?? 0;
        const withheld = counts.get("delivery_withheld") ?? 0;
        const held = counts.get("held") ?? 0;
        const pending =
            (counts.get("accepted") ?? 0) +
            (counts.get("running") ?? 0) +
            (counts.get("result_ready") ?? 0) +
            (counts.get("delivering") ?? 0) +
            (counts.get("awaiting_question") ?? 0) +
            (counts.get("awaiting_approval") ?? 0) +
            uncertain;
        return {
            accepted,
            pending,
            delivered,
            uncertain,
            failed,
            blocked,
            withheld,
            held,
            maintenance: this.isMaintenance(botId),
            oldestPendingAt,
        };
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        if (this.database) {
            this.database.close();
            this.database = null;
        }
    }
}

function mapPendingQuestion(row: Record<string, any>): StoredPendingQuestion {
    let options: Array<{ label: string; value: string; description?: string }> = [];
    try {
        const parsed = JSON.parse(String(row.options_json ?? "[]"));
        if (Array.isArray(parsed)) {
            options = parsed
                .filter((entry) => entry && typeof entry === "object")
                .map((entry) => ({
                    label: String(entry.label ?? ""),
                    value: String(entry.value ?? entry.label ?? ""),
                    ...(typeof entry.description === "string" ? { description: entry.description } : {}),
                }));
        }
    } catch {
        options = [];
    }
    return {
        id: Number(row.id),
        botId: String(row.bot_id),
        chatId: String(row.chat_id),
        ownerUserId: String(row.owner_user_id),
        ownerChatId: String(row.owner_chat_id),
        projectId: String(row.project_id),
        agentKey: String(row.agent_key),
        bindingRevision: Number(row.binding_revision),
        bindingGeneration: Number(row.binding_generation),
        hostSessionId: String(row.host_session_id),
        questionId: String(row.question_id),
        originSeq: Number(row.origin_seq),
        kind: (String(row.kind) === "approval" || String(row.kind) === "overdue" ? String(row.kind) : "host") as StoredPendingQuestion["kind"],
        status: String(row.status) as StoredPendingQuestion["status"],
        title: String(row.title ?? ""),
        message: String(row.message ?? ""),
        mode: String(row.mode ?? "select_or_input"),
        options,
        multiple: Number(row.multiple) === 1,
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

function mapInbox(row: Record<string, any>): StoredInboundMessage {
    return {
        seq: Number(row.seq),
        botId: String(row.bot_id),
        messageId: String(row.message_id),
        chatId: String(row.chat_id),
        chatType: String(row.chat_type),
        fromId: String(row.from_id),
        fromDisplayName: String(row.from_display_name),
        isBot: Number(row.is_bot) === 1,
        eventName: String(row.event_name),
        eventDate: Number(row.event_date),
        text: row.text === null || row.text === undefined ? null : String(row.text),
        ownerUserId: String(row.owner_user_id),
        ownerChatId: String(row.owner_chat_id),
        status: String(row.status) as InboxStatus,
        outcomeCode: row.outcome_code === null || row.outcome_code === undefined ? null : String(row.outcome_code),
        command: row.command === null || row.command === undefined ? null : String(row.command),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

function mapOutbox(row: Record<string, any>): StoredOutboxItem {
    return {
        id: Number(row.id),
        botId: String(row.bot_id),
        chatId: String(row.chat_id),
        messageId: String(row.message_id),
        ownerUserId: String(row.owner_user_id),
        ownerChatId: String(row.owner_chat_id),
        projectId: String(row.project_id),
        agentKey: String(row.agent_key),
        bindingRevision: Number(row.binding_revision),
        bindingGeneration: Number(row.binding_generation),
        hostSessionId: String(row.host_session_id),
        chunkIndex: Number(row.chunk_index),
        chunkTotal: Number(row.chunk_total),
        text: String(row.text ?? ""),
        status: String(row.status) as OutboxStatus,
        itemKind: (String(row.item_kind ?? "answer") === "command" ? "command" : "answer") as OutboxItemKind,
        attempts: Number(row.attempts),
        nextAttemptAt: Number(row.next_attempt_at),
        receiptId: row.receipt_id === null || row.receipt_id === undefined ? null : String(row.receipt_id),
        errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}
