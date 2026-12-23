import path from "node:path";
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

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
    allowGroups?: boolean;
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
    let webhookProcessedEvents = 0;
    let webhookLastEventAt: number | null = null;
    let webhookLastError: string | null = null;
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

    async function handleMessage(message: NormalizedInboundMessage): Promise<void> {
        if (!state.enabled) return;
        const isTextEvent = message.eventName === "message.text.received" && message.text !== null;
        const normalizedText = isTextEvent ? normalizeCode(message.text ?? "") : null;
        const textHash = normalizedText ? hashCode(normalizedText) : null;
        if (textHash && state.usedCodeHashes.includes(textHash)) {
            log("warn", "pairing_rejected", { reason: "reused_code" });
            return;
        }

        if (state.owner) {
            if (message.chat.type !== "PRIVATE" && message.chat.type !== "GROUP") {
                log("warn", "message_rejected", { reason: "non_private" });
                return;
            }
            if (message.from.isBot) {
                log("warn", "message_rejected", { reason: "bot_sender" });
                return;
            }
            if (message.from.id !== state.owner.userId) {
                log("warn", "message_rejected", { reason: "not_owner" });
                return;
            }
            if (message.chat.type === "PRIVATE" && message.chat.id !== state.owner.chatId) {
                log("warn", "message_rejected", { reason: "not_owner" });
                return;
            }
            if (message.chat.type === "GROUP" && options.allowGroups !== true) {
                log("warn", "message_rejected", { reason: "non_private" });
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

    async function handleInboundUpdate(update: unknown): Promise<void> {
        const message = normalizeInboundMessage(update);
        if (!message) {
            log("info", "update_ignored", { reason: "unsupported_event" });
            return;
        }
        await handleMessage(message);
    }

    async function status(): Promise<OperatorStatus> {
        const token = await settings.getToken().catch(() => null);
        const botId = state.bot?.id ?? options.expectedBotId ?? null;
        const conversation = options.conversationStatus ? await options.conversationStatus(botId) : undefined;
        return {
            bot: state.bot,
            enabled: state.enabled,
            tokenConfigured: Boolean(token),
            polling: {
                running: polling.isRunning,
                conflict: polling.conflict,
                lastError: polling.lastError,
                processedUpdates,
            },
            webhook: {
                configured: state.webhook !== null,
                active: state.enabled && state.webhook !== null,
                url: state.webhook?.url ?? null,
                verificationOutcome: state.webhook?.verificationOutcome ?? null,
                lastError: webhookLastError,
                processedEvents: webhookProcessedEvents,
                lastEventAt: webhookLastEventAt,
            },
            intakeMode: !state.enabled ? "none" : polling.isRunning || state.pollingDesired ? "polling" : state.webhook ? "webhook" : "none",
            pairing: state.pairing,
            pendingOwner: state.pendingOwner,
            owner: state.owner,
            ...(conversation ? { conversation } : {}),
        };
    }

    function log(level: LogEntry["level"], event: string, fields?: LogEntry["fields"]): void {
        logger({ level, event, ...(fields ? { fields } : {}) });
    }

    async function persistSnapshot(next: PersistedState): Promise<void> {
        await store.save(next);
        state = next;
    }

    async function rollbackWebhookFailure(
        previousState: PersistedState,
        clearWebhook: boolean,
        wasPolling: boolean,
        token: string,
    ): Promise<void> {
        const next = structuredClone(previousState);
        if (clearWebhook) next.webhook = null;
        try {
            await persistSnapshot(next);
        } catch {
            state = next;
        }
        if (wasPolling && next.pollingDesired && !next.webhook) {
            const restored = await polling.start(token).catch(() => null);
            if (!restored || !restored.ok) await lease.release();
        } else if (!next.webhook && !polling.isRunning) {
            await lease.release();
        }
    }

    async function startWebhook(request: Request): Promise<Response> {
        const parsed = await parseJson(request);
        if (!parsed.ok) return json(400, { error: "invalid_json" });
        const body = isRecord(parsed.body) ? parsed.body : {};
        if (typeof body.url !== "string" || body.url.trim().length === 0) {
            return json(400, { error: "webhook_url_required" });
        }
        if (body.replaceExisting !== undefined && typeof body.replaceExisting !== "boolean") {
            return json(400, { error: "invalid_request" });
        }
        const replaceExisting = body.replaceExisting === true;
        return serialize(async () => {
            const token = await settings.getToken().catch(() => null);
            if (!token || !state.bot) {
                return json(409, { error: "token_not_configured", status: await status() });
            }
            const targetUrl = normalizeWebhookUrl(body.url as string, state.bot.id);
            if (!targetUrl) {
                log("warn", "webhook_url_rejected");
                return json(400, { error: "invalid_webhook_url", status: await status() });
            }
            let info;
            try {
                info = await zalo.getWebhookInfo(token);
            } catch (error) {
                const detail = error instanceof ZaloApiError ? error.safeDetail : "webhook check failed";
                log("warn", "webhook_check_failed");
                return json(502, {
                    error: "webhook_check_failed",
                    detail: redactDetail(detail, token),
                    status: await status(),
                });
            }
            const existingUrl = info.url.trim();
            const alreadyActive = state.webhook !== null && state.webhook.url === targetUrl;
            if (existingUrl.length > 0) {
                if (alreadyActive && existingUrl === targetUrl && !replaceExisting) {
                    if (!(await lease.acquire())) {
                        log("warn", "webhook_listener_conflict");
                        return json(409, { error: "listener_conflict", status: await status() });
                    }
                    return json(200, await status());
                }
                if (!replaceExisting) {
                    log("warn", "webhook_conflict");
                    return json(409, { error: "webhook_conflict", status: await status() });
                }
            }
            const wasPolling = polling.isRunning;
            if (wasPolling) await polling.stop();
            if (!(await lease.acquire())) {
                if (wasPolling) await polling.start(token).catch(() => null);
                log("warn", "webhook_listener_conflict");
                return json(409, { error: "listener_conflict", status: await status() });
            }
            const previousState = structuredClone(state);
            const secret = generateWebhookSecret();
            try {
                await persistDraft((draft) => {
                    draft.webhook = {
                        url: targetUrl,
                        secret,
                        updatedAt: now(),
                        verificationOutcome: null,
                    };
                    draft.pollingDesired = false;
                });
            } catch {
                if (wasPolling) await polling.start(token).catch(() => null);
                if (!wasPolling || !polling.isRunning) await lease.release();
                log("warn", "webhook_state_save_failed");
                return json(500, { error: "webhook_state_save_failed", status: await status() });
            }
            let result;
            try {
                result = await zalo.setWebhook(token, targetUrl, secret);
            } catch (error) {
                const detail = error instanceof ZaloApiError ? error.safeDetail : "webhook setup failed";
                await rollbackWebhookFailure(previousState, previousState.webhook !== null, wasPolling, token);
                log("warn", "webhook_setup_failed", { reason: error instanceof ZaloApiError ? error.code : "unknown" });
                return json(502, {
                    error: "webhook_setup_failed",
                    detail: redactDetail(detail, token),
                    status: await status(),
                });
            }
            if (result.url !== targetUrl) {
                try {
                    await zalo.deleteWebhook(token);
                } catch {
                    void 0;
                }
                await rollbackWebhookFailure(previousState, true, wasPolling, token);
                log("warn", "webhook_setup_failed", { reason: "url_mismatch" });
                return json(502, {
                    error: "webhook_setup_failed",
                    detail: "registered webhook url did not match",
                    status: await status(),
                });
            }
            if (!result.verification || result.verification.ok !== true) {
                try {
                    await zalo.deleteWebhook(token);
                } catch {
                    void 0;
                }
                const outcome = result.verification?.outcome || "verification_unconfirmed";
                await rollbackWebhookFailure(previousState, true, wasPolling, token);
                log("warn", "webhook_verification_failed", { reason: outcome });
                return json(502, {
                    error: "webhook_verification_failed",
                    outcome,
                    status: await status(),
                });
            }
            try {
                await persistDraft((draft) => {
                    if (draft.webhook && draft.webhook.url === targetUrl && draft.webhook.secret === secret) {
                        draft.webhook.updatedAt = now();
                        draft.webhook.verificationOutcome = result.verification?.outcome || null;
                    }
                });
            } catch {
                await rollbackWebhookFailure(previousState, true, wasPolling, token);
                log("warn", "webhook_state_save_failed");
                return json(500, { error: "webhook_state_save_failed", status: await status() });
            }
            log("info", "webhook_started");
            return json(200, await status());
        });
    }

    /** Asks Zalo to call the configured webhook now and records the outcome; the webhook stays set either way. */
    async function testWebhook(): Promise<Response> {
        return serialize(async () => {
            if (!state.webhook) return json(409, { error: "webhook_not_configured", status: await status() });
            const token = await settings.getToken().catch(() => null);
            if (!token) return json(409, { error: "token_missing", status: await status() });
            let verification;
            try {
                verification = await zalo.testWebhook(token);
            } catch (error) {
                const detail = error instanceof ZaloApiError ? error.safeDetail : "webhook test failed";
                log("warn", "webhook_test_failed", { reason: error instanceof ZaloApiError ? error.code : "unknown" });
                return json(502, { error: "webhook_test_failed", detail: redactDetail(detail, token), status: await status() });
            }
            const outcome = verification.outcome || null;
            const configuredUrl = state.webhook.url;
            await persistDraft((draft) => {
                if (draft.webhook && draft.webhook.url === configuredUrl) draft.webhook.verificationOutcome = outcome;
            }).catch(() => log("warn", "webhook_state_save_failed"));
            log(verification.ok ? "info" : "warn", "webhook_tested", { reason: outcome ?? "unknown" });
            return json(200, {
                ok: verification.ok,
                outcome,
                hint: redactDetail(verification.hint, token),
                status: await status(),
            });
        });
    }

    async function stopWebhook(): Promise<Response> {
        return serialize(async () => {
            const previous = structuredClone(state);
            if (!previous.webhook) {
                const current = await status();
                return json(200, { ...current, deleted: false });
            }
            const token = await settings.getToken().catch(() => null);
            let deleted = false;
            let conflict = false;
            let failureDetail: string | null = null;
            if (token) {
                try {
                    const info = await zalo.getWebhookInfo(token);
                    const existingUrl = info.url.trim();
                    if (existingUrl.length > 0 && existingUrl === previous.webhook.url) {
                        await zalo.deleteWebhook(token);
                        deleted = true;
                    } else if (existingUrl.length > 0) {
                        conflict = true;
                    }
                } catch (error) {
                    failureDetail = error instanceof ZaloApiError ? error.safeDetail : "webhook delete failed";
                }
            }
            await persistDraft((draft) => {
                draft.webhook = null;
            });
            if (!polling.isRunning) await lease.release();
            if (conflict) {
                log("warn", "webhook_stop_conflict");
                return json(409, { error: "webhook_conflict", deleted: false, status: await status() });
            }
            if (failureDetail) {
                log("warn", "webhook_stop_failed");
                return json(502, {
                    error: "webhook_cleanup_failed",
                    detail: redactDetail(failureDetail, token ?? ""),
                    deleted: false,
                    status: await status(),
                });
            }
            log("info", "webhook_stopped");
            return json(200, { ...(await status()), deleted });
        });
    }

    async function handleWebhook(request: Request): Promise<Response> {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
        const config = state.webhook;
        if (!state.enabled || !config || !state.bot) {
            log("warn", "webhook_rejected", { reason: "not_configured" });
            return json(403, { error: "invalid_secret" });
        }
        let requestUrl: URL;
        try {
            requestUrl = new URL(request.url);
        } catch {
            return json(400, { error: "invalid_request" });
        }
        const selectedBot = requestUrl.searchParams.get("botId");
        if (selectedBot !== null && selectedBot !== state.bot.id) {
            log("warn", "webhook_rejected", { reason: "bot_mismatch" });
            return json(403, { error: "invalid_secret" });
        }
        const provided = request.headers.get("x-bot-api-secret-token");
        if (!provided || !secretsEqual(provided, config.secret)) {
            log("warn", "webhook_rejected", { reason: "invalid_secret" });
            return json(403, { error: "invalid_secret" });
        }
        const token = await settings.getToken().catch(() => null);
        if (!token) {
            log("warn", "webhook_rejected", { reason: "token_unavailable" });
            return json(503, { error: "token_unavailable" });
        }
        const declaredLength = request.headers.get("content-length");
        if (declaredLength !== null) {
            const length = Number(declaredLength);
            if (Number.isFinite(length) && length > MAX_WEBHOOK_BODY_BYTES) {
                return json(413, { error: "payload_too_large" });
            }
        }
        let rawText: string;
        try {
            rawText = await request.text();
        } catch {
            return json(400, { error: "invalid_json" });
        }
        if (Buffer.byteLength(rawText, "utf8") > MAX_WEBHOOK_BODY_BYTES) {
            return json(413, { error: "payload_too_large" });
        }
        if (rawText.trim().length === 0) {
            return json(200, { ok: true });
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(rawText);
        } catch {
            return json(400, { error: "invalid_json" });
        }
        if (isRecord(parsed) && Object.keys(parsed).length === 0) {
            return json(200, { ok: true });
        }
        const message = validateWebhookPayload(parsed);
        if (!message) {
            log("warn", "webhook_rejected", { reason: "invalid_payload" });
            return json(400, { error: "invalid_payload" });
        }
        try {
            await serialize(async () => {
                if (!state.enabled || !state.webhook || state.webhook.secret !== config.secret) {
                    throw new WebhookRejectedError("not_configured");
                }
                if (!(await lease.acquire())) throw new WebhookRejectedError("listener_conflict");
                await handleMessage(message);
                webhookProcessedEvents += 1;
                webhookLastEventAt = now();
                webhookLastError = null;
            });
        } catch (error) {
            if (error instanceof WebhookRejectedError) {
                if (error.code === "listener_conflict") {
                    log("warn", "webhook_rejected", { reason: "listener_conflict" });
                    return json(503, { error: "listener_conflict" });
                }
                log("warn", "webhook_rejected", { reason: "not_configured" });
                return json(403, { error: "invalid_secret" });
            }
            webhookLastError = "intake_failed";
            log("warn", "webhook_processing_failed");
            return json(503, { error: "intake_failed" });
        }
        return json(200, { ok: true });
    }

    async function handle(request: Request): Promise<Response> {
        const pathname = new URL(request.url).pathname;
        if (request.method === "GET" && pathname === "/operator/status") {
            return serialize(async () => json(200, await status()));
        }
        if (request.method === "POST" && pathname === "/operator/bots/disable") {
            await serialize(() => persistDraft(draft => { draft.enabled = false; }));
            await polling.stop();
            return json(200, { enabled: false });
        }
        if (request.method === "POST" && pathname === "/operator/bots/enable") {
            return serialize(async () => {
                const enable = async () => {
                    if (!state.enabled) await persistDraft(draft => { draft.enabled = true; });
                };
                if (state.pollingDesired && !polling.isRunning) {
                    const token = await settings.getToken().catch(() => null);
                    if (!token || !state.bot) return json(409, { error: "token_not_configured" });
                    const result = await polling.start(token, enable);
                    if (!result.ok) return json(409, { error: result.reason });
                } else {
                    await enable();
                }
                return json(200, { enabled: true });
            });
        }
        if (!state.enabled && pathname === "/operator/polling/restore") {
            return json(200, { restored: false, status: await status() });
        }
        if (!state.enabled && (pathname.endsWith("/start") || pathname === "/operator/pairing/confirm")) {
            return json(409, { error: "bot_disabled" });
        }
        const editing = pathname === "/operator/bots/edit";
        if (request.method === "POST" && (pathname === "/operator/token" || editing)) {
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
                    if (!editing) draft.pollingDesired = false;
                    if (changedBot) {
                        draft.owner = null;
                        draft.pairing = null;
                        draft.pendingOwner = null;
                        draft.webhook = null;
                    }
                });
                if (editing && wasPolling && state.enabled) {
                    const restarted = await polling.start(token);
                    if (!restarted.ok) return json(409, { error: "token_updated_polling_stopped" });
                }
                log("info", "token_verified");
                return json(200, await status());
            });
        }
        if (request.method === "POST" && pathname === "/operator/polling/start") {
            return serialize(async () => {
                if (state.webhook) {
                    log("warn", "polling_refused", { reason: "webhook_conflict" });
                    return json(409, { error: "webhook_conflict", status: await status() });
                }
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
        if (request.method === "POST" && pathname === "/operator/webhook/start") {
            return startWebhook(request);
        }
        if (request.method === "POST" && pathname === "/operator/webhook/stop") {
            return stopWebhook();
        }
        if (request.method === "POST" && pathname === "/operator/webhook/test") {
            return testWebhook();
        }
        if (request.method === "POST" && pathname === "/operator/disconnect") {
            await polling.stop();
            polling.conflict = null;
            polling.lastError = null;
            return serialize(async () => {
                const previousToken = await settings.getToken().catch(() => null);
                if (previousToken && state.webhook) {
                    try {
                        const info = await zalo.getWebhookInfo(previousToken);
                        if (info.url.trim() === state.webhook.url) await zalo.deleteWebhook(previousToken);
                    } catch {
                        log("warn", "webhook_cleanup_failed");
                    }
                }
                await settings.deleteToken();
                await persistDraft((draft) => {
                    draft.enabled = true;
                    draft.bot = null;
                    draft.owner = null;
                    draft.pairing = null;
                    draft.pendingOwner = null;
                    draft.pollingDesired = false;
                    draft.webhook = null;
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
        handleWebhookRequest: handleWebhook,
        async close() {
            await polling.stop();
            await queue;
        },
        isEnabled: () => state.enabled,
        authorizes: (botId, userId, chatId) => state.enabled && state.bot?.id === botId &&
            state.owner?.userId === userId && state.owner.chatId === chatId,
        async getAuthorizationSnapshot() {
            return { bot: state.bot, owner: state.enabled ? state.owner : null };
        },
        async getProtectedToken() {
            if (!state.enabled) return null;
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
    const media = extractNormalizedMedia(eventName, message);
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
        text: inboundText(eventName, message),
        ...(media ? { media } : {}),
    };
}

/**
 * The text the Agent sees. A link message carries the owner's words in `caption` and the link in
 * `link_url` and `title`, so all three are joined; other messages use `text`, then `caption`.
 */
function inboundText(eventName: string, message: Record<string, any>): string | null {
    if (eventName === "message.link.received") {
        const parts = [message.caption, message.title, message.link_url]
            .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
            .map((part) => part.trim());
        return parts.length > 0 ? parts.join("\n") : null;
    }
    if (typeof message.text === "string" && message.text.length > 0) return message.text;
    if (typeof message.caption === "string") return message.caption;
    return typeof message.text === "string" ? message.text : null;
}

function extractNormalizedMedia(
    eventName: string,
    message: Record<string, any>,
): NormalizedInboundMessage["media"] | undefined {
    let kind: "image" | "file" | null = null;
    let url: string | null = null;
    if (typeof message.photo_url === "string" && message.photo_url.trim().length > 0) {
        kind = eventName === "message.file.received" ? "file" : "image";
        url = message.photo_url.trim();
    } else if (typeof message.file_url === "string" && message.file_url.trim().length > 0) {
        kind = "file";
        url = message.file_url.trim();
    }
    if (!kind || !url) return undefined;
    return {
        kind,
        url,
        ...(typeof message.file_name === "string" && message.file_name.trim().length > 0
            ? { fileName: message.file_name.trim() }
            : {}),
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

class WebhookRejectedError extends Error {
    readonly code: string;

    constructor(code: string) {
        super(code);
        this.name = "WebhookRejectedError";
        this.code = code;
    }
}

const MAX_WEBHOOK_BODY_BYTES = 1024 * 1024;
const WEBHOOK_EVENTS = new Set([
    "message.text.received",
    "message.image.received",
    "message.sticker.received",
    "message.voice.received",
    "message.file.received",
    "message.link.received",
    "message.unsupported.received",
]);

function generateWebhookSecret(): string {
    return randomBytes(32).toString("base64url");
}

function secretsEqual(left: string, right: string): boolean {
    const leftHash = createHash("sha256").update(left, "utf8").digest();
    const rightHash = createHash("sha256").update(right, "utf8").digest();
    return timingSafeEqual(leftHash, rightHash);
}

function normalizeWebhookUrl(raw: string, botId: string): string | null {
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.length > 2048) return null;
    let url: URL;
    try {
        url = new URL(trimmed);
    } catch {
        return null;
    }
    if (url.protocol !== "https:") return null;
    if (url.username || url.password || url.hash) return null;
    if (!url.hostname || isPrivateWebhookHost(url.hostname)) return null;
    const selectors = url.searchParams.getAll("botId");
    if (selectors.length > 1) return null;
    if (selectors.length === 1 && selectors[0] !== botId) return null;
    url.searchParams.set("botId", botId);
    return url.toString();
}

function isPrivateWebhookHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    if (host.includes(":")) {
        return host === "::1" || host === "::" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:");
    }
    const parts = host.split(".");
    if (parts.length === 4 && parts.every((part) => /^\d+$/.test(part))) {
        const numbers = parts.map(Number);
        const first = numbers[0]!;
        const second = numbers[1]!;
        if (numbers.some((value) => value < 0 || value > 255)) return true;
        return (
            first === 0 ||
            first === 10 ||
            first === 127 ||
            (first === 169 && second === 254) ||
            (first === 172 && second >= 16 && second <= 31) ||
            (first === 192 && second === 168)
        );
    }
    return false;
}

function validateWebhookPayload(raw: unknown): NormalizedInboundMessage | null {
    if (!isRecord(raw)) return null;
    if (typeof raw.event_name !== "string" || !WEBHOOK_EVENTS.has(raw.event_name)) return null;
    const message = raw.message;
    if (!isRecord(message)) return null;
    const from = message.from;
    const chat = message.chat;
    if (!isRecord(from) || !isRecord(chat)) return null;
    if (typeof message.message_id !== "string" || message.message_id.trim().length === 0 || message.message_id.length > 256) {
        return null;
    }
    if (typeof message.date !== "number" || !Number.isFinite(message.date) || message.date < 0) return null;
    if (typeof from.id !== "string" || from.id.trim().length === 0 || from.id.length > 256) return null;
    if (typeof from.display_name !== "string" || from.display_name.length > 512) return null;
    if (typeof from.is_bot !== "boolean") return null;
    if (typeof chat.id !== "string" || chat.id.trim().length === 0 || chat.id.length > 256) return null;
    if (chat.chat_type !== "PRIVATE" && chat.chat_type !== "GROUP") return null;
    if (raw.event_name === "message.text.received" && typeof message.text !== "string") return null;
    if (message.text !== undefined && typeof message.text !== "string") return null;
    if (typeof message.text === "string" && message.text.length > 200_000) return null;
    if (message.caption !== undefined && (typeof message.caption !== "string" || message.caption.length > 200_000)) return null;
    if (message.photo_url !== undefined && (typeof message.photo_url !== "string" || message.photo_url.length > 4096)) return null;
    if (message.file_url !== undefined && (typeof message.file_url !== "string" || message.file_url.length > 4096)) return null;
    if (message.file_name !== undefined && (typeof message.file_name !== "string" || message.file_name.length > 512)) return null;
    if (message.link_url !== undefined && (typeof message.link_url !== "string" || message.link_url.length > 4096)) return null;
    if (message.title !== undefined && (typeof message.title !== "string" || message.title.length > 2048)) return null;
    if (raw.event_name === "message.link.received" && !(typeof message.link_url === "string" && message.link_url.trim())) return null;
    const hasMedia =
        (typeof message.photo_url === "string" && message.photo_url.trim().length > 0) ||
        (typeof message.file_url === "string" && message.file_url.trim().length > 0);
    if ((raw.event_name === "message.image.received" || raw.event_name === "message.file.received") && !hasMedia) {
        return null;
    }
    const media = extractNormalizedMedia(raw.event_name, message);
    return {
        eventName: raw.event_name,
        messageId: message.message_id,
        date: message.date,
        from: {
            id: from.id,
            displayName: from.display_name.length > 0 ? from.display_name : from.id,
            isBot: from.is_bot,
        },
        chat: { id: chat.id, type: chat.chat_type },
        text: inboundText(raw.event_name, message),
        ...(media ? { media } : {}),
    };
}
