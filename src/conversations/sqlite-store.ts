import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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
    | "delivery_withheld";

export type OutboxStatus = "pending" | "sending" | "delivered" | "failed" | "uncertain" | "withheld";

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
    oldestPendingAt: number | null;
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
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    receipt_id TEXT,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(bot_id, message_id, chunk_index)
);
CREATE INDEX IF NOT EXISTS outbox_message ON outbox(bot_id, message_id, chunk_index);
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
                    status, outcome_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', NULL, ?, ?)`,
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
            .prepare("UPDATE inbox SET status = 'running', updated_at = ? WHERE seq = ? AND status = 'accepted'")
            .run(now, seq);
        if (Number(result.changes) !== 1) return null;
        return this.getInbox(seq);
    }

    finishInbox(seq: number, status: InboxStatus, outcomeCode: string | null, now: number): void {
        const clearBody = status === "delivered";
        this.db
            .prepare(
                "UPDATE inbox SET status = ?, outcome_code = ?, text = CASE WHEN ? = 1 THEN NULL ELSE text END, updated_at = ? WHERE seq = ?",
            )
            .run(status, outcomeCode, clearBody ? 1 : 0, now, seq);
    }

    saveResultAndMarkReady(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
    ): void {
        this.transaction(() => {
            const result = this.db
                .prepare("UPDATE inbox SET status = 'result_ready', outcome_code = NULL, updated_at = ? WHERE seq = ? AND status = 'running'")
                .run(now, seq);
            if (Number(result.changes) !== 1) throw new Error("inbox_not_running");
            const insert = this.db.prepare(
                `INSERT INTO outbox (
                    bot_id, chat_id, message_id, owner_user_id, owner_chat_id, project_id,
                    agent_key, binding_revision, binding_generation, host_session_id,
                    chunk_index, chunk_total, text, status, attempts, next_attempt_at,
                    receipt_id, error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, NULL, NULL, ?, ?)`,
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
                    now,
                    now,
                );
            }
        });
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
            if (Number(remaining.count) > 0) return { complete: false };
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'delivered', outcome_code = NULL, text = NULL, updated_at = ? WHERE bot_id = ? AND message_id = ?",
                )
                .run(input.now, input.botId, input.messageId);
            this.db
                .prepare("UPDATE outbox SET text = '', updated_at = ? WHERE bot_id = ? AND message_id = ?")
                .run(input.now, input.botId, input.messageId);
            return { complete: true };
        });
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
                    "UPDATE inbox SET status = ?, outcome_code = ?, updated_at = ? WHERE bot_id = ? AND message_id = ? AND status != 'delivered'",
                )
                .run(input.inboxStatus, input.errorCode, input.now, input.botId, input.messageId);
        });
    }

    recover(now: number): void {
        this.transaction(() => {
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'uncertain', outcome_code = 'agent_outcome_unknown', updated_at = ? WHERE status = 'running'",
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
                "SELECT DISTINCT bot_id, chat_id FROM inbox WHERE status NOT IN ('delivered', 'blocked', 'failed')",
            )
            .all() as Array<{ bot_id: string; chat_id: string }>;
        return rows.map((row) => ({ botId: row.bot_id, chatId: row.chat_id }));
    }

    nextChatWork(botId: string, chatId: string, now: number): ChatWork {
        if (!this.exists()) return null;
        const inboxRow = this.db
            .prepare(
                "SELECT * FROM inbox WHERE bot_id = ? AND chat_id = ? AND status NOT IN ('delivered', 'blocked', 'failed') ORDER BY seq ASC LIMIT 1",
            )
            .get(botId, chatId) as Record<string, any> | undefined;
        if (!inboxRow) return null;
        const inbox = mapInbox(inboxRow);
        if (inbox.status === "accepted") return { kind: "process", seq: inbox.seq };
        if (inbox.status === "result_ready" || inbox.status === "delivering") {
            const outbox = this.getOutboxForMessage(botId, inbox.messageId);
            const next = outbox.find((item) => item.status !== "delivered");
            if (!next) return null;
            if (next.status === "pending") {
                if (next.nextAttemptAt > now) return { kind: "wait", dueAt: next.nextAttemptAt };
                return { kind: "deliver", inboxSeq: inbox.seq, item: next };
            }
            return null;
        }
        return null;
    }

    summary(botId: string): ConversationSummary {
        if (!botId) {
            return {
                accepted: 0,
                pending: 0,
                delivered: 0,
                uncertain: 0,
                failed: 0,
                blocked: 0,
                withheld: 0,
                oldestPendingAt: null,
            };
        }
        if (!this.exists()) {
            return {
                accepted: 0,
                pending: 0,
                delivered: 0,
                uncertain: 0,
                failed: 0,
                blocked: 0,
                withheld: 0,
                oldestPendingAt: null,
            };
        }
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
        const pending =
            (counts.get("accepted") ?? 0) +
            (counts.get("running") ?? 0) +
            (counts.get("result_ready") ?? 0) +
            (counts.get("delivering") ?? 0) +
            uncertain;
        return {
            accepted,
            pending,
            delivered,
            uncertain,
            failed,
            blocked,
            withheld,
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
        attempts: Number(row.attempts),
        nextAttemptAt: Number(row.next_attempt_at),
        receiptId: row.receipt_id === null || row.receipt_id === undefined ? null : String(row.receipt_id),
        errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}
