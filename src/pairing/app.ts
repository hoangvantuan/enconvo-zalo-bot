import path from "node:path";
import { createHash, randomInt, randomUUID } from "node:crypto";

import { ListenerLease } from "./lease.ts";
import { PollingRunner } from "./poller.ts";
import type { StateStore } from "./state-store.ts";
import type {
    AuthorizedMessageHandler,
    LogEntry,
    LogSink,
    NormalizedInboundMessage,
    OperatorStatus,
    PersistedState,
    ProtectedSettings,
    VerifiedBot,
    ZaloBotApp,
} from "./types.ts";
import { ZaloApiError, ZaloBotApi } from "./zalo-client.ts";

export interface ZaloBotAppOptions {
    zaloBaseUrl: string;
    dataDir: string;
    /** Native Enconvo protected token adapter (or test service double). */
    protectedSettings: ProtectedSettings;
    /** Native Enconvo state adapter (or test service double). */
    stateStore: StateStore;
    logger?: LogSink;
    onAuthorizedMessage?: AuthorizedMessageHandler;
    fetchImpl?: typeof fetch;
    now?: () => number;
    pollTimeoutSeconds?: number;
    retryDelayMs?: number;
    idleDelayMs?: number;
    pairingCodeTtlMs?: number;
    requestTimeoutMs?: number;
    /** Listener lease filename inside dataDir; defaults to the legacy single-bot lock. */
    leaseFileName?: string;
    /**
     * When a multi-bot runtime verifies a token, the app accepts the identity
     * only when `getMe` returns this exact bot id and skips a second `getMe`.
     */
    expectedBotId?: string;
    preverifiedBot?: VerifiedBot;
    conversationStatus?: (
        botId: string | null,
    ) => Record<string, unknown> | undefined | Promise<Record<string, unknown> | undefined>;
}

const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const PAIRING_CODE_LENGTH = 8;

export async function createZaloBotApp(options: ZaloBotAppOptions): Promise<ZaloBotApp> {
    const logger = options.logger ?? defaultLogger;
    const now = options.now ?? Date.now;
    const settings = options.protectedSettings;
    const store = options.stateStore;
    const lease = new ListenerLease(path.join(options.dataDir, options.leaseFileName ?? "polling-listener.lock"));
    let state = await store.load();
    const zalo = new ZaloBotApi({
        baseUrl: options.zaloBaseUrl,
        fetchImpl: options.fetchImpl,
        requestTimeoutMs: options.requestTimeoutMs,
    });

    let queue: Promise<void> = Promise.resolve();
    function serialize<T>(work: () => Promise<T>): Promise<T> {
        const run = queue.then(work, work);
        queue = run.then(
            () => undefined,
            () => undefined,
        );
        return run;
    }

    let processedUpdates = 0;
    const polling = new PollingRunner({
        zalo,
        lease,
        logger,
        timeoutSeconds: options.pollTimeoutSeconds ?? 25,
        retryDelayMs: options.retryDelayMs ?? 1000,
        idleDelayMs: options.idleDelayMs ?? 100,
        onUpdate: async (update) => {
            await serialize(async () => {
                await handleInboundUpdate(update);
                processedUpdates += 1;
            });
        },
    });

    async function persistDraft(mutate: (draft: PersistedState) => void): Promise<void> {
        const draft = structuredClone(state);
        mutate(draft);
        await store.save(draft);
        state = draft;
    }

    async function handleInboundUpdate(update: unknown): Promise<void> {
        const message = normalizeInboundMessage(update);
        if (!message) {
            log("info", "update_ignored", { reason: "unsupported_event" });
            return;
        }
        const isTextEvent = message.eventName === "message.text.received" && message.text !== null;
        const normalizedText = isTextEvent ? normalizeCode(message.text ?? "") : null;
        const textHash = normalizedText ? hashCode(normalizedText) : null;
        if (textHash && state.usedCodeHashes.includes(textHash)) {
            log("warn", "pairing_rejected", { reason: "reused_code" });
            return;
        }

        if (state.owner) {
            if (message.chat.type !== "PRIVATE") {
                log("warn", "message_rejected", { reason: "non_private" });
                return;
            }
            if (message.from.isBot) {
                log("warn", "message_rejected", { reason: "bot_sender" });
                return;
            }
            if (message.from.id !== state.owner.userId || message.chat.id !== state.owner.chatId) {
                log("warn", "message_rejected", { reason: "not_owner" });
                return;
            }
            try {
                const forwarded = await options.onAuthorizedMessage?.(message, {
                    botId: state.bot?.id ?? options.expectedBotId ?? "",
                    bot: state.bot,
                    owner: state.owner,
                });
                if (forwarded === false) {
                    log("info", "owner_message_not_accepted");
                } else {
                    log("info", "owner_message_forwarded");
                }
            } catch {
                log("warn", "owner_message_forward_failed");
                throw new Error("owner_message_forward_failed");
            }
            return;
        }

        if (message.chat.type !== "PRIVATE") {
            const matchesCode = Boolean(state.pairing && normalizedText === state.pairing.code);
            log("warn", "pairing_rejected", { reason: matchesCode ? "group_attempt" : "non_private" });
            return;
        }
        if (message.from.isBot) {
            log("warn", "pairing_rejected", { reason: "bot_sender" });
            return;
        }
        if (!isTextEvent || !normalizedText) {
            log("warn", "pairing_rejected", { reason: "non_text_pairing" });
            return;
        }
        const pairing = state.pairing;
        if (!pairing) {
            log("warn", "pairing_rejected", { reason: "no_active_pairing" });
            return;
        }
        if (now() > pairing.expiresAt) {
            await persistDraft((draft) => {
                draft.pairing = null;
            });
            log("warn", "pairing_rejected", { reason: "code_expired" });
            return;
        }
        if (normalizedText !== pairing.code) {
            log("warn", "pairing_rejected", { reason: "invalid_code" });
            return;
        }

        const candidate = {
            candidateId: randomUUID(),
            userId: message.from.id,
            displayName: message.from.displayName,
            chatId: message.chat.id,
            requestedAt: now(),
        };
        await persistDraft((draft) => {
            draft.usedCodeHashes = [...draft.usedCodeHashes, hashCode(pairing.code)].slice(-100);
            draft.pairing = null;
            draft.pendingOwner = candidate;
        });
        log("info", "pairing_candidate_pending");
    }

    async function status(): Promise<OperatorStatus> {
        const token = await settings.getToken().catch(() => null);
        const botId = state.bot?.id ?? options.expectedBotId ?? null;
        const conversation = options.conversationStatus ? await options.conversationStatus(botId) : undefined;
        return {
            bot: state.bot,
            tokenConfigured: Boolean(token),
            polling: {
                running: polling.isRunning,
                conflict: polling.conflict,
                lastError: polling.lastError,
                processedUpdates,
            },
            pairing: state.pairing,
            pendingOwner: state.pendingOwner,
            owner: state.owner,
            ...(conversation ? { conversation } : {}),
        };
    }

    function log(level: LogEntry["level"], event: string, fields?: LogEntry["fields"]): void {
        logger({ level, event, ...(fields ? { fields } : {}) });
    }

    async function handle(request: Request): Promise<Response> {
        const pathname = new URL(request.url).pathname;
        if (request.method === "GET" && pathname === "/operator/status") {
            return serialize(async () => json(200, await status()));
        }
        if (request.method === "POST" && pathname === "/operator/token") {
            const parsed = await parseJson(request);
            if (!parsed.ok) return json(400, { error: "invalid_json" });
            const rawToken = parsed.body && typeof parsed.body === "object" ? (parsed.body as any).token : undefined;
            if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
                return json(400, { error: "token_required" });
            }
            const token = rawToken.trim();
            let verified: VerifiedBot;
            if (options.preverifiedBot) {
                verified = options.preverifiedBot;
            } else {
                try {
                    verified = await zalo.getMe(token);
                } catch (error) {
                    const detail = error instanceof ZaloApiError ? error.safeDetail : "token verification failed";
                    log("warn", "token_verification_failed");
                    return json(502, { error: "token_verification_failed", detail: redactDetail(detail, token) });
                }
            }
            if (options.expectedBotId && verified.id !== options.expectedBotId) {
                log("warn", "token_bot_mismatch");
                return json(409, { error: "bot_id_mismatch" });
            }
            const wasPolling = polling.isRunning;
            await polling.stop();
            polling.conflict = null;
            polling.lastError = null;
            return serialize(async () => {
                try {
                    await settings.setToken(token);
                } catch (error) {
                    const reason =
                        error instanceof Error && error.message.startsWith("protected_token_")
                            ? error.message
                            : "token_storage_failed";
                    log("warn", "token_storage_failed", { reason });
                    if (wasPolling) {
                        const previousToken = await settings.getToken().catch(() => null);
                        if (previousToken) {
                            const restored = await polling.start(previousToken);
                            if (!restored.ok) {
                                log("warn", "token_update_polling_restore_failed", { reason: restored.reason });
                            }
                        }
                    }
                    return json(500, { error: reason });
                }
                const changedBot = state.bot !== null && state.bot.id !== verified.id;
                await persistDraft((draft) => {
                    draft.bot = verified;
                    draft.pollingDesired = false;
                    if (changedBot) {
                        draft.owner = null;
                        draft.pairing = null;
                        draft.pendingOwner = null;
                    }
                });
                log("info", "token_verified");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/polling/start") {
            return serialize(async () => {
                const token = await settings.getToken().catch(() => null);
                if (!token || !state.bot) return json(409, { error: "token_not_configured", status: await status() });
                const result = await polling.start(token);
                if (!result.ok) {
                    log("warn", "polling_refused", { reason: result.reason });
                    if (result.reason === "webhook_check_failed") {
                        return json(502, { error: "webhook_check_failed", detail: result.detail, status: await status() });
                    }
                    return json(409, { error: result.reason, status: await status() });
                }
                await persistDraft((draft) => {
                    draft.pollingDesired = true;
                });
                log("info", "polling_started");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/polling/restore") {
            return serialize(async () => {
                if (!state.pollingDesired) return json(200, { restored: false, status: await status() });
                if (polling.isRunning) return json(200, { restored: true, status: await status() });
                const token = await settings.getToken().catch(() => null);
                if (!token || !state.bot) return json(409, { error: "token_not_configured", restored: false, status: await status() });
                const result = await polling.start(token);
                if (!result.ok) {
                    log("warn", "polling_refused", { reason: result.reason });
                    if (result.reason === "webhook_check_failed") {
                        return json(502, {
                            error: "webhook_check_failed",
                            detail: result.detail,
                            restored: false,
                            status: await status(),
                        });
                    }
                    return json(409, { error: result.reason, restored: false, status: await status() });
                }
                log("info", "polling_restored");
                return json(200, { restored: true, status: await status() });
            });
        }
        if (request.method === "POST" && pathname === "/operator/polling/stop") {
            await polling.stop();
            return serialize(async () => {
                await persistDraft((draft) => {
                    draft.pollingDesired = false;
                });
                log("info", "polling_stopped");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/disconnect") {
            await polling.stop();
            polling.conflict = null;
            polling.lastError = null;
            return serialize(async () => {
                await settings.deleteToken();
                await persistDraft((draft) => {
                    draft.bot = null;
                    draft.owner = null;
                    draft.pairing = null;
                    draft.pendingOwner = null;
                    draft.pollingDesired = false;
                });
                log("info", "disconnected");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/pairing/start") {
            return serialize(async () => {
                const token = await settings.getToken().catch(() => null);
                if (!token || !state.bot) return json(409, { error: "token_not_configured", status: await status() });
                if (state.owner) return json(409, { error: "owner_already_paired", status: await status() });
                const code = generatePairingCode(state.usedCodeHashes);
                const expiresAt = now() + (options.pairingCodeTtlMs ?? 10 * 60_000);
                await persistDraft((draft) => {
                    if (draft.pairing) {
                        draft.usedCodeHashes = [...draft.usedCodeHashes, hashCode(draft.pairing.code)].slice(-100);
                    }
                    draft.pendingOwner = null;
                    draft.pairing = { code, expiresAt };
                });
                log("info", "pairing_started");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/pairing/confirm") {
            const parsed = await parseJson(request);
            if (!parsed.ok) return json(400, { error: "invalid_json" });
            const body = parsed.body && typeof parsed.body === "object" ? (parsed.body as any) : {};
            const candidateId = typeof body.candidateId === "string" ? body.candidateId : "";
            const userId = typeof body.userId === "string" ? body.userId : "";
            if (!candidateId || !userId) return json(400, { error: "confirmation_required" });
            return serialize(async () => {
                const pending = state.pendingOwner;
                if (!pending) return json(409, { error: "no_pending_pairing", status: await status() });
                if (pending.candidateId !== candidateId || pending.userId !== userId) {
                    log("warn", "pairing_confirmation_rejected", { reason: "identity_mismatch" });
                    return json(409, { error: "identity_mismatch", status: await status() });
                }
                await persistDraft((draft) => {
                    draft.owner = {
                        userId: pending.userId,
                        displayName: pending.displayName,
                        chatId: pending.chatId,
                        pairedAt: now(),
                    };
                    draft.pendingOwner = null;
                    draft.pairing = null;
                });
                log("info", "owner_paired");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/pairing/reject") {
            const parsed = await parseJson(request);
            if (!parsed.ok) return json(400, { error: "invalid_json" });
            const candidateId = parsed.body && typeof parsed.body === "object" ? (parsed.body as any).candidateId : undefined;
            return serialize(async () => {
                const pending = state.pendingOwner;
                if (!pending || typeof candidateId !== "string" || pending.candidateId !== candidateId) {
                    return json(409, { error: "no_pending_pairing", status: await status() });
                }
                await persistDraft((draft) => {
                    draft.pendingOwner = null;
                });
                log("warn", "pairing_rejected", { reason: "operator_rejected" });
                return json(200, await status());
            });
        }
        return json(404, { error: "not_found" });
    }

    return {
        handleOperatorRequest: handle,
        async close() {
            await polling.stop();
            await queue;
        },
        async getAuthorizationSnapshot() {
            return { bot: state.bot, owner: state.owner };
        },
        async getProtectedToken() {
            try {
                return await settings.getToken();
            } catch {
                return null;
            }
        },
    };
}

function defaultLogger(entry: LogEntry): void {
    process.stderr.write(`${JSON.stringify(entry)}\n`);
}

function json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
        },
    });
}

async function parseJson(request: Request): Promise<{ ok: true; body: unknown } | { ok: false }> {
    try {
        return { ok: true, body: await request.json() };
    } catch {
        return { ok: false };
    }
}

function redactDetail(detail: string, token: string): string {
    if (!token) return detail;
    return detail.split(token).join("[redacted]").split(encodeURIComponent(token)).join("[redacted]");
}

function normalizeInboundMessage(raw: unknown): NormalizedInboundMessage | null {
    if (!isRecord(raw)) return null;
    const eventName = raw.event_name;
    if (typeof eventName !== "string" || !eventName.startsWith("message.")) return null;
    const message = raw.message;
    if (!isRecord(message)) return null;
    const from = message.from;
    const chat = message.chat;
    if (!isRecord(from) || typeof from.id !== "string" || from.id.length === 0) return null;
    if (!isRecord(chat) || typeof chat.id !== "string" || chat.id.length === 0) return null;
    if (typeof message.message_id !== "string" || message.message_id.length === 0) return null;
    return {
        eventName,
        messageId: message.message_id,
        date: typeof message.date === "number" ? message.date : 0,
        from: {
            id: from.id,
            displayName: typeof from.display_name === "string" && from.display_name.length > 0 ? from.display_name : from.id,
            isBot: from.is_bot === true,
        },
        chat: {
            id: chat.id,
            type: typeof chat.chat_type === "string" ? chat.chat_type : "",
        },
        text: typeof message.text === "string" ? message.text : null,
    };
}

function normalizeCode(text: string): string {
    return text.trim().toUpperCase();
}

function hashCode(code: string): string {
    return createHash("sha256").update(code).digest("hex");
}

function generatePairingCode(usedHashes: string[]): string {
    for (let attempt = 0; attempt < 100; attempt += 1) {
        let code = "";
        for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
            code += PAIRING_ALPHABET[randomInt(PAIRING_ALPHABET.length)];
        }
        if (!usedHashes.includes(hashCode(code))) return code;
    }
    throw new Error("could not generate a unique pairing code");
}

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
