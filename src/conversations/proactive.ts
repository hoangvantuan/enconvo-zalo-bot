import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { ZaloApiError } from "../pairing/zalo-client.ts";
import type { LogEntry, LogSink } from "../pairing/types.ts";
import { classifyDeliveryFailure, splitUnicodeText } from "./delivery.ts";
import type { AuthorizationSnapshot } from "./pipeline.ts";
import {
    RESERVED_GROUP_LABELS,
    groupLabelKey,
    normalizeGroupLabel,
    type ProactiveSendRecord,
    type SqliteConversationStore,
} from "./sqlite-store.ts";

/** Zalo sendPhoto multipart limit (https://bot.zaloplatforms.com/docs/apis/sendPhoto/). */
export const PROACTIVE_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** Zalo sendFile multipart limit (https://bot.zaloplatforms.com/docs/apis/sendFile/). */
export const PROACTIVE_FILE_MAX_BYTES = 50 * 1024 * 1024;
export const PROACTIVE_TEXT_CHUNK = 2000;
export const DEFAULT_PROACTIVE_WAIT_MS = 15_000;
const DEFAULT_MAINTENANCE_POLL_MS = 1_000;

/** File extensions Zalo sendFile accepts, with the MIME type sent for each. */
const FILE_TYPES: Readonly<Record<string, string>> = Object.freeze({
    pdf: "application/pdf",
    doc: "application/msword",
    docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    xls: "application/vnd.ms-excel",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ppt: "application/vnd.ms-powerpoint",
    pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    odt: "application/vnd.oasis.opendocument.text",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    odp: "application/vnd.oasis.opendocument.presentation",
    rtf: "application/rtf",
    txt: "text/plain",
    csv: "text/csv",
    zip: "application/zip",
    rar: "application/vnd.rar",
    "7z": "application/x-7z-compressed",
    gz: "application/gzip",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    mp3: "audio/mpeg",
    m4a: "audio/mp4",
    aac: "audio/aac",
    wav: "audio/wav",
    mp4: "video/mp4",
    mov: "video/quicktime",
});

export interface ProactiveMediaSendInput {
    botId: string;
    token: string;
    chatId: string;
    bytes: Uint8Array;
    fileName: string;
    mimeType: string;
}

export interface ProactiveMessengerOptions {
    store: SqliteConversationStore;
    getAuthorization: (botId: string) => Promise<AuthorizationSnapshot | null>;
    getToken: (botId: string) => Promise<string | null>;
    sendText: (input: { botId: string; token: string; chatId: string; text: string }) => Promise<unknown>;
    sendPhoto: (input: ProactiveMediaSendInput) => Promise<unknown>;
    sendFile: (input: ProactiveMediaSendInput) => Promise<unknown>;
    groupsMode?: "disabled" | "enabled";
    waitMs?: number;
    maintenancePollMs?: number;
    logger?: LogSink;
    now?: () => number;
}

export type ProactiveDestination = { to: "owner"; type: "owner" } | { to: string | null; type: "group"; label: string };

export type ProactiveResult =
    | { sent: true; id: string; to: string; parts: number }
    | { sent: false; pending: true; id: string; to: string; note: string }
    | { sent: false; id: string; to: string; error: string; partsSent: number; note?: string }
    | { sent: false; note: string };

type Part =
    | { kind: "text"; text: string }
    | { kind: "image" | "file"; bytes: Uint8Array; fileName: string; mimeType: string };

type Target = { to: string; kind: "owner" } | { to: string; kind: "group"; chatId: string };

const UNLABELLED = "unlabelled";

function refuse(note: string): ProactiveResult {
    return { sent: false, note };
}

function isRefusedGroup(error: unknown): boolean {
    if (!(error instanceof ZaloApiError)) return false;
    if (error.errorCode === 410 || error.errorCode === 422) return true;
    return error.code === "http_error" && /HTTP\s+(410|422)\b/.test(error.safeDetail);
}

function sniffImage(bytes: Uint8Array): string | null {
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return "image/png";
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
    if (
        bytes.length >= 12 &&
        Buffer.from(bytes.subarray(0, 4)).toString("latin1") === "RIFF" &&
        Buffer.from(bytes.subarray(8, 12)).toString("latin1") === "WEBP"
    ) {
        return "image/webp";
    }
    return null;
}

function readLocalFile(raw: unknown, field: "image" | "file", maxBytes: number): Uint8Array | string {
    if (typeof raw !== "string" || raw.trim().length === 0) return `\`${field}\` must be a local file path.`;
    const filePath = raw.trim();
    if (!path.isAbsolute(filePath)) return `\`${field}\` must be an absolute local path.`;
    let stat: fs.Stats;
    try {
        stat = fs.statSync(filePath);
    } catch {
        return `The \`${field}\` file was not found or cannot be read.`;
    }
    if (!stat.isFile()) return `The \`${field}\` path is not a file.`;
    if (stat.size === 0) return `The \`${field}\` file is empty.`;
    if (stat.size > maxBytes) {
        return `The \`${field}\` file is larger than Zalo allows (${Math.round(maxBytes / 1024 / 1024)} MB).`;
    }
    try {
        return new Uint8Array(fs.readFileSync(filePath));
    } catch {
        return `The \`${field}\` file was not found or cannot be read.`;
    }
}

/**
 * Sends one Proactive message to the Bot owner's private chat or to one
 * labelled Known Group (ADR 0008). Message bodies and files stay in memory;
 * only a redacted status row (id, destination label, counts, error code) is stored.
 */
export class ProactiveMessenger {
    private readonly options: ProactiveMessengerOptions;
    private readonly store: SqliteConversationStore;
    private readonly waitMs: number;
    private readonly pollMs: number;
    private readonly now: () => number;
    private readonly jobs = new Set<Promise<unknown>>();
    private stopping = false;

    constructor(options: ProactiveMessengerOptions) {
        this.options = options;
        this.store = options.store;
        this.waitMs = Math.max(0, options.waitMs ?? DEFAULT_PROACTIVE_WAIT_MS);
        this.pollMs = Math.max(1, options.maintenancePollMs ?? DEFAULT_MAINTENANCE_POLL_MS);
        this.now = options.now ?? Date.now;
    }

    /** Lists the destinations a Proactive message can use, never raw chat ids. */
    conversations(botId: string): { destinations: ProactiveDestination[] } {
        const destinations: ProactiveDestination[] = [{ to: "owner", type: "owner" }];
        if (this.groupsEnabled()) {
            for (const group of this.store.listKnownGroups(botId)) {
                destinations.push(
                    group.label
                        ? { to: group.label, type: "group", label: group.label }
                        : { to: null, type: "group", label: UNLABELLED },
                );
            }
        }
        return { destinations };
    }

    /** Reports the current state of an earlier send by its id. */
    check(botId: string, id: unknown): ProactiveResult {
        if (typeof id !== "string" || id.trim().length === 0) return refuse("`id` must be the id of an earlier send.");
        const record = this.store.getProactiveSend(botId, id.trim());
        if (!record) return refuse("No send with this id is known for this bot.");
        return this.resultFor(record);
    }

    async send(botId: string, params: Record<string, unknown>): Promise<ProactiveResult> {
        if (this.stopping) return refuse("The Zalo Bot is restarting. Try again shortly.");
        const target = this.resolveTarget(botId, params.to);
        if ("note" in target) return target;
        const parts = this.buildParts(params);
        if (typeof parts === "string") return refuse(parts);
        const id = `pm-${randomUUID()}`;
        this.store.createProactiveSend({ id, botId, destination: target.to, partsTotal: parts.length }, this.now());
        this.log("info", "proactive_send_started", { botId, parts: parts.length, destination: target.kind });
        const progress = { sent: 0 };
        const job = this.deliver(id, botId, target, parts, progress).catch(() => {
            this.finish(id, botId, "failed", progress.sent, "send_failed");
        });
        this.jobs.add(job);
        void job.finally(() => this.jobs.delete(job));
        let timer: NodeJS.Timeout | undefined;
        const timedOut = new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), this.waitMs);
            timer.unref?.();
        });
        await Promise.race([job, timedOut]);
        if (timer) clearTimeout(timer);
        const record = this.store.getProactiveSend(botId, id);
        if (!record) return refuse("The send could not be recorded.");
        return this.resultFor(record);
    }

    async close(): Promise<void> {
        this.stopping = true;
        await Promise.allSettled([...this.jobs]);
    }

    private groupsEnabled(): boolean {
        return this.options.groupsMode !== "disabled";
    }

    private resolveTarget(botId: string, raw: unknown): Target | { sent: false; note: string } {
        if (typeof raw !== "string" || raw.trim().length === 0) {
            return { sent: false, note: '`to` is required: "owner" or a Group label from zalo_bot/conversations.' };
        }
        const to = normalizeGroupLabel(raw);
        const key = groupLabelKey(to);
        if (key === "owner") return { to: "owner", kind: "owner" };
        if (RESERVED_GROUP_LABELS.has(key)) {
            return {
                sent: false,
                note: "An unlabelled Group cannot be chosen. Ask the owner to send /name <label> in that Group.",
            };
        }
        const group = this.groupsEnabled() ? this.store.findGroupByLabel(botId, to) : null;
        if (!group?.label) {
            return {
                sent: false,
                note: "No Known Group has this label. Use zalo_bot/conversations to see the labels, or ask the owner to send /name <label> in the Group.",
            };
        }
        return { to: group.label, kind: "group", chatId: group.chatId };
    }

    private buildParts(params: Record<string, unknown>): Part[] | string {
        const text = params.text;
        if (text !== undefined && text !== null && typeof text !== "string") return "`text` must be a string.";
        const hasImage = params.image !== undefined && params.image !== null && params.image !== "";
        const hasFile = params.file !== undefined && params.file !== null && params.file !== "";
        if (hasImage && hasFile) return "Send either `image` or `file`, not both.";
        const parts: Part[] = [];
        const body = typeof text === "string" && text.trim().length > 0 ? text.trimEnd() : "";
        for (const chunk of splitUnicodeText(body, PROACTIVE_TEXT_CHUNK)) {
            parts.push({ kind: "text", text: chunk });
        }
        if (hasImage) {
            const bytes = readLocalFile(params.image, "image", PROACTIVE_IMAGE_MAX_BYTES);
            if (typeof bytes === "string") return bytes;
            const mimeType = sniffImage(bytes);
            if (!mimeType) return "Zalo accepts only JPEG, PNG and WebP images. Send other files with `file`.";
            const fileName = path.basename(String(params.image).trim());
            parts.push({ kind: "image", bytes, fileName, mimeType });
        }
        if (hasFile) {
            const fileName = typeof params.file === "string" ? path.basename(params.file.trim()) : "";
            const extension = path.extname(fileName).slice(1).toLowerCase();
            const mimeType = FILE_TYPES[extension];
            if (!mimeType) {
                return `Zalo does not accept this file type. Allowed: ${Object.keys(FILE_TYPES).map((ext) => "." + ext).join(", ")}.`;
            }
            const bytes = readLocalFile(params.file, "file", PROACTIVE_FILE_MAX_BYTES);
            if (typeof bytes === "string") return bytes;
            parts.push({ kind: "file", bytes, fileName, mimeType });
        }
        if (parts.length === 0) return "Nothing to send: give `text`, `image` or `file`.";
        return parts;
    }

    private async waitForResume(botId: string): Promise<boolean> {
        while (this.store.isMaintenance(botId)) {
            if (this.stopping) return false;
            await new Promise((resolve) => setTimeout(resolve, this.pollMs));
        }
        return !this.stopping;
    }

    private async deliver(id: string, botId: string, target: Target, parts: Part[], progress: { sent: number }): Promise<void> {
        let sent = 0;
        for (const part of parts) {
            if (!(await this.waitForResume(botId))) {
                this.finish(id, botId, "failed", sent, "interrupted");
                return;
            }
            const auth = await this.options.getAuthorization(botId);
            const owner = auth?.bot?.id === botId ? auth.owner : null;
            if (!owner) {
                this.finish(id, botId, "failed", sent, "owner_unavailable");
                return;
            }
            let chatId = owner.chatId;
            if (target.kind === "group") {
                const group = this.groupsEnabled() ? this.store.findGroupByLabel(botId, target.to) : null;
                if (!group || group.chatId !== target.chatId) {
                    this.finish(id, botId, "failed", sent, "group_unavailable");
                    return;
                }
                chatId = group.chatId;
            }
            const token = await this.options.getToken(botId);
            if (!token) {
                this.finish(id, botId, "failed", sent, "token_unavailable");
                return;
            }
            try {
                if (part.kind === "text") {
                    await this.options.sendText({ botId, token, chatId, text: part.text });
                } else {
                    const send = part.kind === "image" ? this.options.sendPhoto : this.options.sendFile;
                    await send({ botId, token, chatId, bytes: part.bytes, fileName: part.fileName, mimeType: part.mimeType });
                }
            } catch (error) {
                if (target.kind === "group" && isRefusedGroup(error)) {
                    this.store.forgetGroup(botId, target.chatId);
                    this.log("warn", "known_group_forgotten", { botId });
                    this.finish(id, botId, "failed", sent, "group_unavailable");
                    return;
                }
                const code = error instanceof Error && error.message === "bot_disabled" ? "bot_disabled" : classifyDeliveryFailure(error).code;
                this.finish(id, botId, "failed", sent, code);
                return;
            }
            sent += 1;
            progress.sent = sent;
            this.store.updateProactiveSend(id, { status: "pending", partsSent: sent }, this.now());
        }
        this.finish(id, botId, "sent", sent, null);
    }

    private finish(id: string, botId: string, status: "sent" | "failed", partsSent: number, errorCode: string | null): void {
        try {
            this.store.updateProactiveSend(id, { status, partsSent, errorCode }, this.now());
        } catch {
            void 0;
        }
        this.log(status === "sent" ? "info" : "warn", status === "sent" ? "proactive_sent" : "proactive_failed", {
            botId,
            partsSent,
            ...(errorCode ? { code: errorCode } : {}),
        });
    }

    private resultFor(record: ProactiveSendRecord): ProactiveResult {
        if (record.status === "sent") return { sent: true, id: record.id, to: record.destination, parts: record.partsSent };
        if (record.status === "pending") {
            const paused = this.store.isMaintenance(record.botId);
            return {
                sent: false,
                pending: true,
                id: record.id,
                to: record.destination,
                note: paused
                    ? "The bot is in a Maintenance pause. The message will be sent after it resumes. Check later with zalo_bot/send and this id."
                    : "Zalo has not confirmed yet. Check later with zalo_bot/send and this id.",
            };
        }
        const error = record.errorCode ?? "send_failed";
        return {
            sent: false,
            id: record.id,
            to: record.destination,
            error,
            partsSent: record.partsSent,
            ...(error === "group_unavailable"
                ? {
                      note: "Zalo refused this Group, so it is no longer known. The owner must address the bot there again and set a label with /name.",
                  }
                : {}),
        };
    }

    private log(level: LogEntry["level"], event: string, fields?: LogEntry["fields"]): void {
        this.options.logger?.({ level, event, ...(fields ? { fields } : {}) });
    }
}
