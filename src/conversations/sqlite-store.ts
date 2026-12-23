import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncInstance } from "node:sqlite";

// `enconvo plugin build` strips the `node:` prefix from static imports, and Node
// resolves `sqlite` only as `node:sqlite`. Load it at runtime so the bundle keeps
// the prefix (see test/build-safety.test.ts).
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
type DatabaseSync = DatabaseSyncInstance;

import type {
    PendingFollowupInput,
    PendingQuestionInput,
    StoredAttachment,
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

export type OutboxItemKind = "answer" | "command" | "notice";

export interface KnownGroup {
    chatId: string;
    label: string | null;
}

export type GroupLabelResult = { ok: true } | { ok: false; code: "label_taken" | "group_unknown" };

export type ProactiveStatus = "pending" | "sent" | "failed";

export interface ProactiveSendRecord {
    id: string;
    botId: string;
    destination: string;
    status: ProactiveStatus;
    partsTotal: number;
    partsSent: number;
    errorCode: string | null;
}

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
    mediaKind: "image" | "document" | null;
    sizeBytes: number | null;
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
    chatType: "PRIVATE" | "GROUP";
    mediaKind: "image" | "document" | null;
    mediaMime: string | null;
    mediaFileName: string | null;
    mediaCipherFile: string | null;
    mediaSize: number | null;
    mediaSha256: string | null;
    attempts: number;
    nextAttemptAt: number;
    receiptId: string | null;
    errorCode: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface EnqueueAttachmentInput {
    attachmentRef: string;
    sourceUrlCipher: string;
    fileName: string;
    retentionMs: number;
    expiresAt: number;
    bindingRevision: number;
    bindingGeneration: number;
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
    chatType?: "PRIVATE" | "GROUP";
}

export interface OutboxMediaInput {
    kind: "image" | "document";
    mimeType: string;
    fileName: string;
    cipherFile: string;
    sizeBytes: number;
    sha256: string;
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
    lastDeliveryAt?: number | null;
    lastErrorCode?: string | null;
    accounting?: ConversationAccounting;
    media?: MediaSummary;
}

export interface ConversationAccounting {
    accepted: number;
    delivered: number;
    pending: number;
    failed: number;
    uncertain: number;
    balanced: boolean;
}

export interface MediaSummary {
    secured: number;
    pending: number;
    rejected: number;
    expired: number;
    retentionMs: number;
}

export interface PurgeExpiredResult {
    expired: number;
    cipherFiles: string[];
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

/** Words that name other destinations and so cannot be a Group label. */
export const RESERVED_GROUP_LABELS: ReadonlySet<string> = new Set(["owner", "unlabelled"]);

/** Trims, collapses whitespace and NFC-normalises a Group label as typed. */
export function normalizeGroupLabel(raw: string): string {
    return raw.trim().replace(/\s+/g, " ").normalize("NFC");
}

/** Case-insensitive comparison key for a Group label. */
export function groupLabelKey(label: string): string {
    return normalizeGroupLabel(label).toLocaleLowerCase("und");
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
    chat_type TEXT NOT NULL DEFAULT 'PRIVATE',
    media_kind TEXT,
    media_mime TEXT,
    media_file_name TEXT,
    media_cipher_file TEXT,
    media_size INTEGER,
    media_sha256 TEXT,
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
CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attachment_ref TEXT NOT NULL UNIQUE,
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    chat_type TEXT NOT NULL,
    message_id TEXT NOT NULL,
    event_kind TEXT NOT NULL,
    source_url_cipher TEXT NOT NULL,
    file_name TEXT NOT NULL,
    state TEXT NOT NULL,
    error_code TEXT,
    mime_type TEXT,
    media_kind TEXT,
    size_bytes INTEGER,
    width INTEGER,
    height INTEGER,
    page_count INTEGER,
    sha256 TEXT,
    cipher_file TEXT,
    extract_cipher TEXT,
    retention_ms INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    secured_at INTEGER,
    updated_at INTEGER NOT NULL,
    binding_revision INTEGER NOT NULL DEFAULT 0,
    binding_generation INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS attachments_message ON attachments(bot_id, message_id, id);
CREATE INDEX IF NOT EXISTS attachments_state ON attachments(state, expires_at, id);
CREATE TABLE IF NOT EXISTS media_settings (
    bot_id TEXT PRIMARY KEY,
    retention_ms INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_media_context (
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    attachment_refs_json TEXT NOT NULL,
    binding_revision INTEGER NOT NULL,
    binding_generation INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, chat_id)
);
CREATE TABLE IF NOT EXISTS known_groups (
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    label TEXT,
    label_key TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, chat_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS known_groups_label ON known_groups(bot_id, label_key) WHERE label_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS proactive_sends (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    destination TEXT NOT NULL,
    status TEXT NOT NULL,
    parts_total INTEGER NOT NULL,
    parts_sent INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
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
        const hadKnownGroups =
            db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'known_groups'").get() !== undefined;
        const hadInbox = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbox'").get() !== undefined;
        db.exec(SCHEMA);
        if (!hadKnownGroups && hadInbox) {
            // Groups the owner addressed before Known Groups were recorded become known once.
            db.prepare(
                `INSERT OR IGNORE INTO known_groups (bot_id, chat_id, label, label_key, updated_at)
                 SELECT bot_id, chat_id, NULL, NULL, MAX(created_at) FROM inbox
                 WHERE chat_type = 'GROUP' GROUP BY bot_id, chat_id`,
            ).run();
        }
        const inboxColumns = db.prepare("PRAGMA table_info(inbox)").all() as Array<{ name: string }>;
        if (!inboxColumns.some((column) => column.name === "command")) {
            db.exec("ALTER TABLE inbox ADD COLUMN command TEXT");
        }
        const outboxColumns = db.prepare("PRAGMA table_info(outbox)").all() as Array<{ name: string }>;
        if (!outboxColumns.some((column) => column.name === "item_kind")) {
            db.exec("ALTER TABLE outbox ADD COLUMN item_kind TEXT NOT NULL DEFAULT 'answer'");
        }
        const addOutboxColumn = (name: string, definition: string): void => {
            if (!outboxColumns.some((column) => column.name === name)) {
                db.exec(`ALTER TABLE outbox ADD COLUMN ${name} ${definition}`);
            }
        };
        addOutboxColumn("chat_type", "TEXT NOT NULL DEFAULT 'PRIVATE'");
        addOutboxColumn("media_kind", "TEXT");
        addOutboxColumn("media_mime", "TEXT");
        addOutboxColumn("media_file_name", "TEXT");
        addOutboxColumn("media_cipher_file", "TEXT");
        addOutboxColumn("media_size", "INTEGER");
        addOutboxColumn("media_sha256", "TEXT");
        const mediaContextColumns = db.prepare("PRAGMA table_info(chat_media_context)").all() as Array<{ name: string }>;
        if (!mediaContextColumns.some((column) => column.name === "awaiting_task")) {
            db.exec("ALTER TABLE chat_media_context ADD COLUMN awaiting_task INTEGER NOT NULL DEFAULT 0");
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

    enqueueInbound(
        input: EnqueueInboundInput,
        attachments: EnqueueAttachmentInput[] = [],
    ): { accepted: boolean; seq: number | null } {
        return this.transaction(() => {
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
            if (Number(result.changes) !== 1) {
                const row = this.db
                    .prepare("SELECT seq FROM inbox WHERE bot_id = ? AND message_id = ?")
                    .get(input.botId, input.messageId) as { seq: number } | undefined;
                return { accepted: false, seq: row ? Number(row.seq) : null };
            }
            const seq = Number(result.lastInsertRowid);
            const insertAttachment = this.db.prepare(
                `INSERT INTO attachments (
                    attachment_ref, bot_id, chat_id, chat_type, message_id, event_kind,
                    source_url_cipher, file_name, state, error_code, mime_type, media_kind,
                    size_bytes, width, height, page_count, sha256, cipher_file, extract_cipher,
                    retention_ms, received_at, expires_at, secured_at, updated_at,
                    binding_revision, binding_generation
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?, ?, NULL, ?, ?, ?)`,
            );
            for (const attachment of attachments) {
                insertAttachment.run(
                    attachment.attachmentRef,
                    input.botId,
                    input.chatId,
                    input.chatType,
                    input.messageId,
                    input.eventName,
                    attachment.sourceUrlCipher,
                    attachment.fileName,
                    attachment.retentionMs,
                    input.now,
                    attachment.expiresAt,
                    input.now,
                    attachment.bindingRevision,
                    attachment.bindingGeneration,
                );
            }
            return { accepted: true, seq };
        });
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

    saveResultWithMedia(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        media: OutboxMediaInput[],
        now: number,
    ): void {
        this.saveReplyWithStatus(seq, routing, chunks, now, "answer", "result_ready", media);
    }

    savePluginReply(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
        blockCode: string | null = null,
        itemKind: OutboxItemKind = "command",
    ): void {
        this.transaction(() => {
            const row = this.db.prepare("SELECT status FROM inbox WHERE seq = ?").get(seq) as { status: string } | undefined;
            if (!row || row.status !== "running") throw new Error("inbox_not_running");
            const insert = this.db.prepare(
                `INSERT INTO outbox (
                    bot_id, chat_id, chat_type, message_id, owner_user_id, owner_chat_id, project_id,
                    agent_key, binding_revision, binding_generation, host_session_id,
                    chunk_index, chunk_total, text, status, item_kind, attempts, next_attempt_at,
                    receipt_id, error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0, 0, NULL, ?, ?, ?)`,
            );
            const chatType = routing.chatType ?? "PRIVATE";
            for (let index = 0; index < chunks.length; index += 1) {
                insert.run(
                    routing.botId,
                    routing.chatId,
                    chatType,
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
                    blockCode,
                    now,
                    now,
                );
            }
            this.db
                .prepare(
                    "UPDATE inbox SET status = ?, outcome_code = ?, text = NULL, updated_at = ? WHERE seq = ? AND status = 'running'",
                )
                .run(blockCode ? "blocked" : "result_ready", blockCode, now, seq);
        });
    }

    savePluginPrompt(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        now: number,
    ): void {
        this.transaction(() => {
            const row = this.db.prepare("SELECT status FROM inbox WHERE seq = ?").get(seq) as { status: string } | undefined;
            if (!row || row.status !== "running") throw new Error("inbox_not_running");
            const insert = this.db.prepare(
                `INSERT INTO outbox (
                    bot_id, chat_id, chat_type, message_id, owner_user_id, owner_chat_id, project_id,
                    agent_key, binding_revision, binding_generation, host_session_id,
                    chunk_index, chunk_total, text, status, item_kind, attempts, next_attempt_at,
                    receipt_id, error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'command', 0, 0, NULL, NULL, ?, ?)`,
            );
            const chatType = routing.chatType ?? "PRIVATE";
            for (let index = 0; index < chunks.length; index += 1) {
                insert.run(
                    routing.botId,
                    routing.chatId,
                    chatType,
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
            this.db
                .prepare(
                    "UPDATE inbox SET status = 'awaiting_question', outcome_code = NULL, updated_at = ? WHERE seq = ? AND status = 'running'",
                )
                .run(now, seq);
        });
    }

    saveOutcomeNotice(
        seq: number,
        routing: ResultRouting,
        chunks: string[],
        status: "blocked" | "failed",
        outcomeCode: string,
        now: number,
    ): void {
        this.transaction(() => {
            const row = this.db.prepare("SELECT status FROM inbox WHERE seq = ?").get(seq) as { status: string } | undefined;
            if (!row || row.status !== "running") throw new Error("inbox_not_running");
            const insert = this.db.prepare(
                `INSERT INTO outbox (
                    bot_id, chat_id, chat_type, message_id, owner_user_id, owner_chat_id, project_id,
                    agent_key, binding_revision, binding_generation, host_session_id,
                    chunk_index, chunk_total, text, status, item_kind, attempts, next_attempt_at,
                    receipt_id, error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'answer', 0, 0, NULL, NULL, ?, ?)`,
            );
            const chatType = routing.chatType ?? "PRIVATE";
            for (let index = 0; index < chunks.length; index += 1) {
                insert.run(
                    routing.botId,
                    routing.chatId,
                    chatType,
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
            this.db
                .prepare(
                    "UPDATE inbox SET status = ?, outcome_code = ?, text = NULL, updated_at = ? WHERE seq = ? AND status = 'running'",
                )
                .run(status, outcomeCode, now, seq);
        });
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
        media: OutboxMediaInput[] = [],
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
                    bot_id, chat_id, chat_type, message_id, owner_user_id, owner_chat_id, project_id,
                    agent_key, binding_revision, binding_generation, host_session_id,
                    chunk_index, chunk_total, text, status, item_kind, media_kind, media_mime,
                    media_file_name, media_cipher_file, media_size, media_sha256,
                    attempts, next_attempt_at, receipt_id, error_code, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?)`,
            );
            const total = chunks.length + media.length;
            const chatType = routing.chatType ?? "PRIVATE";
            for (let index = 0; index < chunks.length; index += 1) {
                insert.run(
                    routing.botId,
                    routing.chatId,
                    chatType,
                    routing.messageId,
                    routing.ownerUserId,
                    routing.ownerChatId,
                    routing.projectId,
                    routing.agentKey,
                    routing.bindingRevision,
                    routing.bindingGeneration,
                    routing.hostSessionId,
                    index,
                    total,
                    chunks[index]!,
                    itemKind,
                    null,
                    null,
                    null,
                    null,
                    null,
                    null,
                    now,
                    now,
                );
            }
            for (let index = 0; index < media.length; index += 1) {
                const entry = media[index]!;
                insert.run(
                    routing.botId,
                    routing.chatId,
                    chatType,
                    routing.messageId,
                    routing.ownerUserId,
                    routing.ownerChatId,
                    routing.projectId,
                    routing.agentKey,
                    routing.bindingRevision,
                    routing.bindingGeneration,
                    routing.hostSessionId,
                    chunks.length + index,
                    total,
                    "",
                    itemKind,
                    entry.kind,
                    entry.mimeType,
                    entry.fileName,
                    entry.cipherFile,
                    entry.sizeBytes,
                    entry.sha256,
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
    }): { complete: boolean; clearedMediaFiles: string[] } {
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
            const complete = Number(remaining.count) === 0;
            const clearedMediaFiles = complete ? this.clearDeliveredMediaFiles(input.botId, input.messageId) : [];
            return { complete, clearedMediaFiles };
        });
    }

    private clearDeliveredMediaFiles(botId: string, messageId: string): string[] {
        const rows = this.db
            .prepare(
                "SELECT media_cipher_file FROM outbox WHERE bot_id = ? AND message_id = ? AND media_cipher_file IS NOT NULL",
            )
            .all(botId, messageId) as Array<{ media_cipher_file: string }>;
        if (rows.length > 0) {
            this.db
                .prepare(
                    "UPDATE outbox SET media_cipher_file = NULL WHERE bot_id = ? AND message_id = ? AND media_cipher_file IS NOT NULL",
                )
                .run(botId, messageId);
        }
        return rows.map((row) => row.media_cipher_file);
    }

    confirmChunkDelivered(input: {
        botId: string;
        messageId: string;
        chunkIndex: number;
        receiptId: string | null;
        now: number;
    }): ReconciliationResult & { clearedMediaFiles?: string[] } {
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
            const remaining = this.db
                .prepare("SELECT COUNT(*) AS count FROM outbox WHERE bot_id = ? AND message_id = ? AND status != 'delivered'")
                .get(input.botId, input.messageId) as { count: number | bigint };
            const clearedMediaFiles =
                Number(remaining.count) === 0 ? this.clearDeliveredMediaFiles(input.botId, input.messageId) : [];
            const updated = this.getOutboxItem(input.botId, input.messageId, input.chunkIndex);
            return { found: true, changed: true, status: "delivered", item: updated, clearedMediaFiles };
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
            if (
                inbox.status === "held" ||
                inbox.status === "awaiting_question" ||
                inbox.status === "awaiting_approval"
            ) {
                this.db
                    .prepare("UPDATE inbox SET updated_at = ? WHERE bot_id = ? AND message_id = ? AND status = ?")
                    .run(now, botId, messageId, inbox.status);
            } else if (inbox.status === "blocked" || inbox.status === "failed") {
                this.db
                    .prepare("UPDATE inbox SET text = NULL, updated_at = ? WHERE bot_id = ? AND message_id = ? AND status = ?")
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
            itemKind: (String(row.item_kind ?? "answer") === "command" ? "command" : String(row.item_kind ?? "answer") === "notice" ? "notice" : "answer") as OutboxItemKind,
            mediaKind: row.media_kind === "image" || row.media_kind === "document" ? row.media_kind : null,
            sizeBytes: row.media_size === null || row.media_size === undefined ? null : Number(row.media_size),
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

    invalidateContext(botId: string, chatId: string | null, now: number): void {
        if (!this.exists()) return;
        this.transaction(() => {
            const chats = chatId === null
                ? this.db.prepare("SELECT DISTINCT chat_id FROM inbox WHERE bot_id = ?").all(botId)
                : [{ chat_id: chatId }];
            for (const row of chats) this.retireChat(botId, String(row.chat_id), now);
        });
    }

    private retireChat(botId: string, chatId: string, now: number): void {
        this.db.prepare(
            `UPDATE inbox SET status = 'held', outcome_code = 'binding_changed', updated_at = ?
             WHERE bot_id = ? AND chat_id = ? AND status IN ('accepted', 'running', 'awaiting_question', 'awaiting_approval')`,
        ).run(now, botId, chatId);
        this.clearPendingQuestions(botId, chatId, now, "binding_changed");
        this.cancelQueuedFollowups(botId, chatId, now);
        this.clearChatPaused(botId, chatId, now);
        this.db.prepare("DELETE FROM chat_media_context WHERE bot_id = ? AND chat_id = ?").run(botId, chatId);
        this.db.prepare("UPDATE attachments SET binding_generation = -1 WHERE bot_id = ? AND chat_id = ?").run(botId, chatId);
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

    /** Records that the owner addressed the bot in this Group; keeps an existing label. */
    rememberGroup(botId: string, chatId: string, now: number): void {
        this.db
            .prepare(
                `INSERT INTO known_groups (bot_id, chat_id, label, label_key, updated_at) VALUES (?, ?, NULL, NULL, ?)
                 ON CONFLICT(bot_id, chat_id) DO UPDATE SET updated_at = excluded.updated_at`,
            )
            .run(botId, chatId, now);
    }

    /** Sets a Known Group's label; labels are unique per bot, compared case-insensitively. */
    setGroupLabel(botId: string, chatId: string, label: string, now: number): GroupLabelResult {
        const key = groupLabelKey(label);
        return this.transaction(() => {
            const taken = this.db
                .prepare("SELECT chat_id FROM known_groups WHERE bot_id = ? AND label_key = ?")
                .get(botId, key) as { chat_id: string } | undefined;
            if (taken && taken.chat_id !== chatId) return { ok: false, code: "label_taken" } as const;
            const result = this.db
                .prepare("UPDATE known_groups SET label = ?, label_key = ?, updated_at = ? WHERE bot_id = ? AND chat_id = ?")
                .run(label, key, now, botId, chatId);
            return Number(result.changes) > 0 ? ({ ok: true } as const) : ({ ok: false, code: "group_unknown" } as const);
        });
    }

    listKnownGroups(botId: string): KnownGroup[] {
        const rows = this.db
            .prepare(
                "SELECT chat_id, label FROM known_groups WHERE bot_id = ? ORDER BY label_key IS NULL, label_key, updated_at",
            )
            .all(botId) as Array<{ chat_id: string; label: string | null }>;
        return rows.map((row) => ({ chatId: row.chat_id, label: row.label }));
    }

    findGroupByLabel(botId: string, label: string): KnownGroup | null {
        const row = this.db
            .prepare("SELECT chat_id, label FROM known_groups WHERE bot_id = ? AND label_key = ?")
            .get(botId, groupLabelKey(label)) as { chat_id: string; label: string | null } | undefined;
        return row ? { chatId: row.chat_id, label: row.label } : null;
    }

    /** Forgets a Known Group and its label after Zalo refused it. */
    forgetGroup(botId: string, chatId: string): void {
        this.db.prepare("DELETE FROM known_groups WHERE bot_id = ? AND chat_id = ?").run(botId, chatId);
    }

    createProactiveSend(record: Omit<ProactiveSendRecord, "status" | "partsSent" | "errorCode">, now: number): void {
        this.db
            .prepare(
                `INSERT INTO proactive_sends (id, bot_id, destination, status, parts_total, parts_sent, error_code, created_at, updated_at)
                 VALUES (?, ?, ?, 'pending', ?, 0, NULL, ?, ?)`,
            )
            .run(record.id, record.botId, record.destination, record.partsTotal, now, now);
    }

    updateProactiveSend(
        id: string,
        update: { status: ProactiveStatus; partsSent: number; errorCode?: string | null },
        now: number,
    ): void {
        this.db
            .prepare("UPDATE proactive_sends SET status = ?, parts_sent = ?, error_code = ?, updated_at = ? WHERE id = ?")
            .run(update.status, update.partsSent, update.errorCode ?? null, now, id);
    }

    getProactiveSend(botId: string, id: string): ProactiveSendRecord | null {
        const row = this.db
            .prepare(
                "SELECT id, bot_id, destination, status, parts_total, parts_sent, error_code FROM proactive_sends WHERE bot_id = ? AND id = ?",
            )
            .get(botId, id) as
            | {
                  id: string;
                  bot_id: string;
                  destination: string;
                  status: ProactiveStatus;
                  parts_total: number | bigint;
                  parts_sent: number | bigint;
                  error_code: string | null;
              }
            | undefined;
        if (!row) return null;
        return {
            id: row.id,
            botId: row.bot_id,
            destination: row.destination,
            status: row.status,
            partsTotal: Number(row.parts_total),
            partsSent: Number(row.parts_sent),
            errorCode: row.error_code,
        };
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
            // Proactive message bodies live only in memory, so a send cut off by a restart cannot continue.
            this.db
                .prepare("UPDATE proactive_sends SET status = 'failed', error_code = 'interrupted', updated_at = ? WHERE status = 'pending'")
                .run(now);
        });
    }

    listAttachmentDownloadJobs(limit = 1): StoredAttachment[] {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare("SELECT * FROM attachments WHERE state = 'pending' ORDER BY id ASC LIMIT ?")
            .all(Math.max(1, Math.min(limit, 16))) as Array<Record<string, any>>;
        return rows.map(mapAttachment);
    }

    claimAttachmentDownload(id: number, now: number): StoredAttachment | null {
        return this.transaction(() => {
            const result = this.db
                .prepare("UPDATE attachments SET state = 'downloading', updated_at = ? WHERE id = ? AND state = 'pending'")
                .run(now, id);
            if (Number(result.changes) !== 1) return null;
            const row = this.db.prepare("SELECT * FROM attachments WHERE id = ?").get(id) as Record<string, any> | undefined;
            return row ? mapAttachment(row) : null;
        });
    }

    resetDownloadingAttachments(now: number): void {
        if (!this.exists()) return;
        this.db
            .prepare("UPDATE attachments SET state = 'pending', updated_at = ? WHERE state = 'downloading'")
            .run(now);
    }

    markAttachmentSecured(
        attachmentRef: string,
        input: {
            mediaKind: "image" | "document";
            mimeType: string;
            fileName: string;
            sizeBytes: number;
            width: number | null;
            height: number | null;
            pageCount: number | null;
            sha256: string;
            cipherFile: string;
        },
        now: number,
    ): StoredAttachment | null {
        return this.transaction(() => {
            const result = this.db
                .prepare(
                    `UPDATE attachments SET state = 'secured', error_code = NULL, media_kind = ?, mime_type = ?,
                        file_name = ?, size_bytes = ?, width = ?, height = ?, page_count = ?, sha256 = ?,
                        cipher_file = ?, secured_at = ?, updated_at = ?
                     WHERE attachment_ref = ? AND state = 'downloading'`,
                )
                .run(
                    input.mediaKind,
                    input.mimeType,
                    input.fileName,
                    input.sizeBytes,
                    input.width,
                    input.height,
                    input.pageCount,
                    input.sha256,
                    input.cipherFile,
                    now,
                    now,
                    attachmentRef,
                );
            if (Number(result.changes) !== 1) return null;
            const row = this.db
                .prepare("SELECT * FROM attachments WHERE attachment_ref = ?")
                .get(attachmentRef) as Record<string, any> | undefined;
            return row ? mapAttachment(row) : null;
        });
    }

    markAttachmentRejected(attachmentRef: string, errorCode: string, now: number): void {
        this.db
            .prepare(
                "UPDATE attachments SET state = 'rejected', error_code = ?, updated_at = ? WHERE attachment_ref = ? AND state IN ('pending', 'downloading', 'secured')",
            )
            .run(errorCode.slice(0, 80), now, attachmentRef);
    }

    saveAttachmentExtract(attachmentRef: string, extractCipher: string, now: number): void {
        this.db
            .prepare(
                "UPDATE attachments SET extract_cipher = ?, updated_at = ? WHERE attachment_ref = ? AND state = 'secured'",
            )
            .run(extractCipher, now, attachmentRef);
    }

    getAttachmentsForMessage(botId: string, messageId: string): StoredAttachment[] {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare("SELECT * FROM attachments WHERE bot_id = ? AND message_id = ? ORDER BY id ASC")
            .all(botId, messageId) as Array<Record<string, any>>;
        return rows.map(mapAttachment);
    }

    getAttachmentByRef(attachmentRef: string): StoredAttachment | null {
        if (!this.exists()) return null;
        const row = this.db
            .prepare("SELECT * FROM attachments WHERE attachment_ref = ?")
            .get(attachmentRef) as Record<string, any> | undefined;
        return row ? mapAttachment(row) : null;
    }

    getScopedAttachments(
        botId: string,
        chatId: string,
        bindingRevision: number,
        bindingGeneration: number,
        now: number,
        limit = 20,
    ): StoredAttachment[] {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare(
                `SELECT * FROM attachments
                 WHERE bot_id = ? AND chat_id = ? AND state = 'secured'
                   AND binding_revision = ? AND binding_generation = ? AND expires_at > ?
                 ORDER BY id ASC LIMIT ?`,
            )
            .all(botId, chatId, bindingRevision, bindingGeneration, now, Math.max(1, Math.min(limit, 50))) as Array<
            Record<string, any>
        >;
        return rows.map(mapAttachment);
    }

    purgeExpiredAttachments(now: number): PurgeExpiredResult {
        if (!this.exists()) return { expired: 0, cipherFiles: [] };
        return this.transaction(() => {
            const rows = this.db
                .prepare(
                    "SELECT attachment_ref, cipher_file FROM attachments WHERE expires_at <= ? AND state != 'expired'",
                )
                .all(now) as Array<{ attachment_ref: string; cipher_file: string | null }>;
            if (rows.length === 0) return { expired: 0, cipherFiles: [] };
            this.db
                .prepare(
                    `UPDATE attachments SET state = 'expired', error_code = 'attachment_expired',
                        cipher_file = NULL, extract_cipher = NULL, updated_at = ?
                     WHERE expires_at <= ? AND state != 'expired'`,
                )
                .run(now, now);
            return {
                expired: rows.length,
                cipherFiles: rows
                    .map((row) => row.cipher_file)
                    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
            };
        });
    }

    nextAttachmentExpiry(now: number): number | null {
        if (!this.exists()) return null;
        const row = this.db
            .prepare("SELECT MIN(expires_at) AS next FROM attachments WHERE expires_at > ? AND state != 'expired'")
            .get(now) as { next: number | bigint | null } | undefined;
        if (!row || row.next === null || row.next === undefined) return null;
        return Number(row.next);
    }

    hasPendingDownloadAttachments(botId: string, messageId: string): boolean {
        if (!this.exists()) return false;
        const row = this.db
            .prepare(
                "SELECT COUNT(*) AS count FROM attachments WHERE bot_id = ? AND message_id = ? AND state IN ('pending', 'downloading')",
            )
            .get(botId, messageId) as { count: number | bigint };
        return Number(row.count) > 0;
    }

    invalidateConversationAttachments(botId: string, chatId: string, now: number): PurgeExpiredResult {
        if (!this.exists()) return { expired: 0, cipherFiles: [] };
        return this.transaction(() => {
            const rows = this.db
                .prepare(
                    "SELECT cipher_file FROM attachments WHERE bot_id = ? AND chat_id = ? AND state != 'expired'",
                )
                .all(botId, chatId) as Array<{ cipher_file: string | null }>;
            if (rows.length > 0) {
                this.db
                    .prepare(
                        `UPDATE attachments SET state = 'expired', error_code = 'attachment_scope_invalidated',
                            cipher_file = NULL, extract_cipher = NULL, updated_at = ?
                         WHERE bot_id = ? AND chat_id = ? AND state != 'expired'`,
                    )
                    .run(now, botId, chatId);
            }
            this.db
                .prepare("DELETE FROM chat_media_context WHERE bot_id = ? AND chat_id = ?")
                .run(botId, chatId);
            return {
                expired: rows.length,
                cipherFiles: rows
                    .map((row) => row.cipher_file)
                    .filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
            };
        });
    }

    getRetentionMs(botId: string): number {
        if (!this.exists() || !botId) return 7 * 24 * 60 * 60 * 1000;
        const row = this.db.prepare("SELECT retention_ms FROM media_settings WHERE bot_id = ?").get(botId) as
            | { retention_ms: number | bigint }
            | undefined;
        if (!row) return 7 * 24 * 60 * 60 * 1000;
        return Number(row.retention_ms);
    }

    setRetentionMs(botId: string, retentionMs: number, now: number): void {
        this.db
            .prepare(
                `INSERT INTO media_settings (bot_id, retention_ms, updated_at) VALUES (?, ?, ?)
                 ON CONFLICT(bot_id) DO UPDATE SET retention_ms = excluded.retention_ms, updated_at = excluded.updated_at`,
            )
            .run(botId, retentionMs, now);
    }

    mediaSummary(botId: string): MediaSummary {
        const summary: MediaSummary = {
            secured: 0,
            pending: 0,
            rejected: 0,
            expired: 0,
            retentionMs: this.getRetentionMs(botId),
        };
        if (!this.exists() || !botId) return summary;
        const rows = this.db
            .prepare("SELECT state, COUNT(*) AS count FROM attachments WHERE bot_id = ? GROUP BY state")
            .all(botId) as Array<{ state: string; count: number | bigint }>;
        for (const row of rows) {
            const count = Number(row.count);
            if (row.state === "pending" || row.state === "downloading") summary.pending += count;
            else if (row.state === "secured") summary.secured += count;
            else if (row.state === "rejected") summary.rejected += count;
            else if (row.state === "expired") summary.expired += count;
        }
        return summary;
    }

    setChatMediaContext(
        input: {
            botId: string;
            chatId: string;
            attachmentRefs: string[];
            bindingRevision: number;
            bindingGeneration: number;
            awaitingTask?: boolean;
            now: number;
        },
    ): void {
        this.db
            .prepare(
                `INSERT INTO chat_media_context (
                    bot_id, chat_id, attachment_refs_json, binding_revision, binding_generation, awaiting_task, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT(bot_id, chat_id) DO UPDATE SET
                    attachment_refs_json = excluded.attachment_refs_json,
                    binding_revision = excluded.binding_revision,
                    binding_generation = excluded.binding_generation,
                    awaiting_task = excluded.awaiting_task,
                    updated_at = excluded.updated_at`,
            )
            .run(
                input.botId,
                input.chatId,
                JSON.stringify(input.attachmentRefs.slice(0, 5)),
                input.bindingRevision,
                input.bindingGeneration,
                input.awaitingTask ? 1 : 0,
                input.now,
            );
    }

    getChatMediaContext(
        botId: string,
        chatId: string,
    ): { attachmentRefs: string[]; bindingRevision: number; bindingGeneration: number; awaitingTask: boolean } | null {
        if (!this.exists()) return null;
        const row = this.db
            .prepare("SELECT * FROM chat_media_context WHERE bot_id = ? AND chat_id = ?")
            .get(botId, chatId) as Record<string, any> | undefined;
        if (!row) return null;
        let refs: string[] = [];
        try {
            const parsed = JSON.parse(String(row.attachment_refs_json ?? "[]"));
            if (Array.isArray(parsed)) refs = parsed.filter((entry): entry is string => typeof entry === "string");
        } catch {
            refs = [];
        }
        return {
            attachmentRefs: refs,
            bindingRevision: Number(row.binding_revision),
            bindingGeneration: Number(row.binding_generation),
            awaitingTask: Number(row.awaiting_task ?? 0) === 1,
        };
    }

    listActiveChats(): Array<{ botId: string; chatId: string }> {
        if (!this.exists()) return [];
        const rows = this.db
            .prepare(
                `SELECT DISTINCT bot_id, chat_id FROM inbox
                 WHERE (status NOT IN ('delivered', 'blocked', 'failed', 'held', 'delivery_uncertain', 'delivery_withheld')
                        AND (command IS NULL OR status IN ('result_ready', 'delivering')))
                    OR EXISTS (
                        SELECT 1 FROM outbox
                        WHERE outbox.bot_id = inbox.bot_id
                          AND outbox.message_id = inbox.message_id
                          AND outbox.status IN ('pending', 'sending')
                    )`,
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
                   AND status IN ('accepted', 'result_ready', 'delivering', 'awaiting_question', 'awaiting_approval', 'blocked', 'failed')
                 ORDER BY seq ASC`,
            )
            .all(botId, chatId) as Array<Record<string, any>>;
        const paused = this.isChatPaused(botId, chatId);
        let waitAt: number | null = null;
        for (const row of rows) {
            const inbox = mapInbox(row);
            if (inbox.status === "accepted") {
                if (paused) continue;
                if (this.hasPendingDownloadAttachments(botId, inbox.messageId)) continue;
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
            lastDeliveryAt: null,
            lastErrorCode: null,
            accounting: {
                accepted: 0,
                delivered: 0,
                pending: 0,
                failed: 0,
                uncertain: 0,
                balanced: true,
            },
            media: {
                secured: 0,
                pending: 0,
                rejected: 0,
                expired: 0,
                retentionMs: this.getRetentionMs(botId),
            },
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
        const failedAccounting = failed + blocked;
        const pendingAccounting = Math.max(0, accepted - delivered - failedAccounting);
        const media = this.mediaSummary(botId);
        const lastDeliveryRow = this.db
            .prepare("SELECT MAX(updated_at) AS last FROM inbox WHERE bot_id = ? AND status = 'delivered'")
            .get(botId) as { last: number | bigint | null } | undefined;
        const lastErrorRow = this.db
            .prepare(
                "SELECT outcome_code FROM inbox WHERE bot_id = ? AND outcome_code IS NOT NULL AND outcome_code != '' ORDER BY updated_at DESC, seq DESC LIMIT 1",
            )
            .get(botId) as { outcome_code: string } | undefined;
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
            lastDeliveryAt: lastDeliveryRow?.last === null || lastDeliveryRow?.last === undefined ? null : Number(lastDeliveryRow.last),
            lastErrorCode: lastErrorRow?.outcome_code ?? null,
            accounting: {
                accepted,
                delivered,
                pending: pendingAccounting,
                failed: failedAccounting,
                uncertain,
                balanced: accepted === delivered + pendingAccounting + failedAccounting,
            },
            media,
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
        kind: (String(row.kind) === "approval" || String(row.kind) === "overdue" || String(row.kind) === "attachment"
            ? String(row.kind)
            : "host") as StoredPendingQuestion["kind"],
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
        itemKind: (String(row.item_kind ?? "answer") === "command" ? "command" : String(row.item_kind ?? "answer") === "notice" ? "notice" : "answer") as OutboxItemKind,
        chatType: row.chat_type === "GROUP" ? "GROUP" : "PRIVATE",
        mediaKind: row.media_kind === "image" || row.media_kind === "document" ? row.media_kind : null,
        mediaMime: row.media_mime === null || row.media_mime === undefined ? null : String(row.media_mime),
        mediaFileName: row.media_file_name === null || row.media_file_name === undefined ? null : String(row.media_file_name),
        mediaCipherFile: row.media_cipher_file === null || row.media_cipher_file === undefined ? null : String(row.media_cipher_file),
        mediaSize: row.media_size === null || row.media_size === undefined ? null : Number(row.media_size),
        mediaSha256: row.media_sha256 === null || row.media_sha256 === undefined ? null : String(row.media_sha256),
        attempts: Number(row.attempts),
        nextAttemptAt: Number(row.next_attempt_at),
        receiptId: row.receipt_id === null || row.receipt_id === undefined ? null : String(row.receipt_id),
        errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
    };
}

function mapAttachment(row: Record<string, any>): StoredAttachment {
    const state = String(row.state);
    return {
        id: Number(row.id),
        attachmentRef: String(row.attachment_ref),
        botId: String(row.bot_id),
        chatId: String(row.chat_id),
        chatType: String(row.chat_type),
        messageId: String(row.message_id),
        eventKind: String(row.event_kind),
        sourceUrlCipher: String(row.source_url_cipher),
        fileName: String(row.file_name),
        state: (state === "downloading" || state === "secured" || state === "rejected" || state === "expired" ? state : "pending") as StoredAttachment["state"],
        errorCode: row.error_code === null || row.error_code === undefined ? null : String(row.error_code),
        mimeType: row.mime_type === null || row.mime_type === undefined ? null : String(row.mime_type),
        mediaKind: row.media_kind === "image" || row.media_kind === "document" ? row.media_kind : null,
        sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
        width: row.width === null || row.width === undefined ? null : Number(row.width),
        height: row.height === null || row.height === undefined ? null : Number(row.height),
        pageCount: row.page_count === null || row.page_count === undefined ? null : Number(row.page_count),
        sha256: row.sha256 === null || row.sha256 === undefined ? null : String(row.sha256),
        cipherFile: row.cipher_file === null || row.cipher_file === undefined ? null : String(row.cipher_file),
        extractCipher: row.extract_cipher === null || row.extract_cipher === undefined ? null : String(row.extract_cipher),
        retentionMs: Number(row.retention_ms),
        receivedAt: Number(row.received_at),
        expiresAt: Number(row.expires_at),
        securedAt: row.secured_at === null || row.secured_at === undefined ? null : Number(row.secured_at),
        updatedAt: Number(row.updated_at),
        bindingRevision: Number(row.binding_revision),
        bindingGeneration: Number(row.binding_generation),
    };
}
