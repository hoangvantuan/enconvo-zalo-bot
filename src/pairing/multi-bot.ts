import path from "node:path";

import type { HostClient } from "../compatibility/types.ts";
import { StandardSessions } from "../conversations/standard.ts";
import {
    ConversationService,
    createEnconvoKvBindingStore,
    type ConversationOutcome,
} from "../conversations/index.ts";
import { ConversationPipeline } from "../conversations/pipeline.ts";
import { ProactiveMessenger } from "../conversations/proactive.ts";
import { SqliteConversationStore } from "../conversations/sqlite-store.ts";
import type { ZaloBotMediaOptions } from "../conversations/media.ts";
import { createZaloBotApp } from "./app.ts";
import {
    LEGACY_LEASE_FILE,
    botLeaseFileName,
    botStateKey,
    botTokenKey,
    createEnconvoBotRegistryStore,
} from "./bot-storage.ts";
import {
    confirmPendingOwnerInEnconvo,
    createEnconvoKvStateStore,
    createEnconvoProtectedSettings,
    type EnconvoConfirmationOutcome,
    type EnconvoNativeApi,
} from "./enconvo-adapters.ts";
import type {
    AuthorizedMessageContext,
    AuthorizedMessageHandler,
    LogEntry,
    LogSink,
    NormalizedInboundMessage,
    VerifiedBot,
    ZaloBotApp,
} from "./types.ts";
import { ZaloApiError, ZaloBotApi } from "./zalo-client.ts";

export interface ZaloBotMultiRuntimeOptions {
    native: EnconvoNativeApi;
    zaloBaseUrl: string;
    dataDir: string;
    logger?: LogSink;
    onAuthorizedMessage?: AuthorizedMessageHandler;
    onConversationOutcome?: (outcome: ConversationOutcome) => void;
    host?: HostClient;
    fetchImpl?: typeof fetch;
    now?: () => number;
    pollTimeoutSeconds?: number;
    retryDelayMs?: number;
    idleDelayMs?: number;
    pairingCodeTtlMs?: number;
    requestTimeoutMs?: number;
    inboxProcessing?: "auto" | "paused";
    inboxPath?: string;
    deliveryRetryBaseMs?: number;
    deliveryMaxAttempts?: number;
    timeZone?: string;
    groupsMode?: "disabled" | "enabled";
    media?: ZaloBotMediaOptions;
    /** How long `zalo_bot/send` waits for Zalo before answering pending; 15 s by default. */
    proactiveWaitMs?: number;
    /** How often a Proactive message checks whether a Maintenance pause ended; 1 s by default. */
    proactiveMaintenancePollMs?: number;
    /** How often "typing" is repeated during an Agent turn; 4 s by default. */
    typingIntervalMs?: number;
}

export type ProactiveAction = "conversations" | "send";

type DiscoveredBots = {
    legacyBotId: string | null;
    scopedBotIds: string[];
};

type BotSelection =
    | { kind: "legacy"; botId: string | null; app: ZaloBotApp }
    | { kind: "scoped"; botId: string; app: ZaloBotApp };

/**
 * Runs multiple verified Zalo bots in one plugin process. Each bot gets its
 * own Enconvo protected token slot, encrypted state slot, listener lease,
 * polling runner, owner confirmation and lifecycle restore. A pre-existing
 * single-bot legacy slot is read in place and never overwritten by new bots.
 */
export class ZaloBotMultiRuntime implements ZaloBotApp {
    private readonly options: ZaloBotMultiRuntimeOptions;
    private readonly logger: LogSink;
    private readonly registry;
    private readonly legacyStateStore;
    private readonly zalo: ZaloBotApi;
    private readonly conversations: ConversationService | null;
    private readonly pipeline: ConversationPipeline | null;
    private readonly proactive: ProactiveMessenger;
    private legacyApp: ZaloBotApp | null = null;
    private readonly scopedApps = new Map<string, ZaloBotApp>();

    constructor(options: ZaloBotMultiRuntimeOptions) {
        this.options = options;
        this.logger = options.logger ?? defaultLogger;
        this.registry = createEnconvoBotRegistryStore(options.native);
        this.legacyStateStore = createEnconvoKvStateStore(options.native);
        this.zalo = new ZaloBotApi({
            baseUrl: options.zaloBaseUrl,
            fetchImpl: options.fetchImpl,
            requestTimeoutMs: options.requestTimeoutMs,
        });
        const store = new SqliteConversationStore(
            options.inboxPath ?? path.join(options.dataDir, "state", "conversations.sqlite"),
        );
        this.conversations = options.host
            ? new ConversationService({
                  host: options.host,
                  invalidateContext: (botId, chatId, now) => store.invalidateContext(botId, chatId, now),
                  standard: new StandardSessions(options.native, options.host),
                  authorizes: (botId, userId, chatId) =>
                      (this.scopedApps.get(botId) ?? this.legacyApp)?.authorizes?.(botId, userId, chatId) === true,
                  store: createEnconvoKvBindingStore(options.native),
                  now: options.now,
                  timeZone: options.timeZone,
                  groupsMode: options.groupsMode === "disabled" ? "disabled" : "enabled",
                  logger: this.logger,
              })
            : null;
        if (this.conversations) {
            this.pipeline = new ConversationPipeline({
                store,
                conversations: this.conversations,
                sendMessage: async (input) => this.enabledTransport(input.botId).sendMessage(input.token, input.chatId, input.text),
                sendPhoto: async (input) =>
                    this.enabledTransport(input.botId).sendPhoto(input.token, input.chatId, input.bytes, input.fileName, input.mimeType),
                sendFile: async (input) =>
                    this.enabledTransport(input.botId).sendFile(input.token, input.chatId, input.bytes, input.fileName, input.mimeType),
                sendChatAction: async (input) => this.enabledTransport(input.botId).sendChatAction(input.token, input.chatId, input.action),
                typingIntervalMs: options.typingIntervalMs,
                native: options.native,
                dataDir: options.dataDir,
                media: options.media,
                groupsMode: options.groupsMode,
                getAuthorization: (botId) => this.getBotAuthorization(botId),
                getToken: (botId) => this.getBotToken(botId),
                logger: this.logger,
                onConversationOutcome: options.onConversationOutcome,
                now: options.now,
                retryBaseMs: options.deliveryRetryBaseMs,
                maxAttempts: options.deliveryMaxAttempts,
                processingEnabled: options.inboxProcessing !== "paused",
                timeZone: options.timeZone,
            });
        } else {
            this.pipeline = null;
        }
        this.proactive = new ProactiveMessenger({
            store,
            getAuthorization: (botId) => this.getBotAuthorization(botId),
            getToken: (botId) => this.getBotToken(botId),
            sendText: async (input) => this.enabledTransport(input.botId).sendMessage(input.token, input.chatId, input.text),
            sendPhoto: async (input) =>
                this.enabledTransport(input.botId).sendPhoto(input.token, input.chatId, input.bytes, input.fileName, input.mimeType),
            sendFile: async (input) =>
                this.enabledTransport(input.botId).sendFile(input.token, input.chatId, input.bytes, input.fileName, input.mimeType),
            groupsMode: options.groupsMode,
            waitMs: options.proactiveWaitMs,
            maintenancePollMs: options.proactiveMaintenancePollMs,
            logger: this.logger,
            now: options.now,
        });
    }

    /**
     * Public Proactive message routes (ADR 0008). `botId` is required when
     * more than one bot is configured. Responses carry no token, raw chat id
     * or message body.
     */
    async handleProactiveRequest(action: ProactiveAction, params: Record<string, unknown>): Promise<Response> {
        let selector = "";
        if (params.botId !== undefined && params.botId !== null) {
            if (typeof params.botId !== "string" || params.botId.trim().length === 0) {
                return json(400, { sent: false, error: "invalid_bot_selection", note: "`botId` must be a non-empty string." });
            }
            selector = params.botId.trim();
        }
        const discovered = await this.discoverBots();
        const selection = await this.resolveExistingSelection(discovered, selector.length > 0, selector);
        if (selection instanceof Response) {
            const body = (await selection.json()) as { error?: string; bots?: string[] };
            const note =
                body.error === "bot_selection_required"
                    ? "More than one Zalo bot is configured. Give `botId` (one of `bots`)."
                    : "No Zalo bot has this `botId`.";
            return json(selection.status, { sent: false, ...body, note });
        }
        if (!selection.botId) {
            return json(409, { sent: false, error: "bot_not_configured", note: "Configure and verify a Zalo bot first." });
        }
        if (selection.app.isEnabled?.() === false) {
            return json(409, { sent: false, error: "bot_disabled", note: "This Zalo bot is disabled. Enable it first." });
        }
        const botId = selection.botId;
        if (action === "conversations") return json(200, this.proactive.conversations(botId));
        if (params.id !== undefined) {
            if (params.to !== undefined) {
                return json(200, { sent: false, note: "Give `id` alone to check an earlier send, or `to` without `id` to send." });
            }
            return json(200, this.proactive.check(botId, params.id));
        }
        return json(200, await this.proactive.send(botId, params));
    }

    private enabledTransport(botId: string): ZaloBotApi {
        const app = this.scopedApps.get(botId) ?? this.legacyApp;
        if (!app?.isEnabled?.()) throw new Error("bot_disabled");
        return this.zalo;
    }

    private async resolveAppForBotId(botId: string): Promise<ZaloBotApp | null> {
        if (!botId) return null;
        const scoped = this.scopedApps.get(botId);
        if (scoped) return scoped;
        if (this.legacyApp) {
            const snapshot = await this.legacyApp.getAuthorizationSnapshot?.();
            if (snapshot?.bot?.id === botId) return this.legacyApp;
        }
        const discovered = await this.discoverBots();
        if (discovered.legacyBotId === botId) return this.getLegacyApp();
        if (discovered.scopedBotIds.includes(botId)) return this.getScopedApp(botId);
        return null;
    }

    private async getBotAuthorization(botId: string) {
        const app = await this.resolveAppForBotId(botId);
        if (!app?.getAuthorizationSnapshot) return null;
        return app.getAuthorizationSnapshot();
    }

    private async getBotToken(botId: string): Promise<string | null> {
        const app = await this.resolveAppForBotId(botId);
        if (!app?.getProtectedToken || !app.getAuthorizationSnapshot) return null;
        const snapshot = await app.getAuthorizationSnapshot();
        if (!snapshot.bot || snapshot.bot.id !== botId) return null;
        try {
            const token = await app.getProtectedToken();
            return typeof token === "string" && token.trim().length > 0 ? token : null;
        } catch {
            return null;
        }
    }

    private async authorizedHandler(
        message: NormalizedInboundMessage,
        context: AuthorizedMessageContext,
    ): Promise<boolean> {
        if (this.pipeline) {
            const result = await this.pipeline.enqueue(message, context);
            if (result === "accepted") {
                await this.options.onAuthorizedMessage?.(message, context);
                return true;
            }
            this.log("info", "owner_message_not_accepted", { botId: context.botId, reason: result });
            return false;
        }
        await this.options.onAuthorizedMessage?.(message, context);
        return true;
    }

    private log(level: LogEntry["level"], event: string, fields?: LogEntry["fields"]): void {
        this.logger({ level, event, ...(fields ? { fields } : {}) });
    }

    private commonAppOptions() {
        return {
            zaloBaseUrl: this.options.zaloBaseUrl,
            dataDir: this.options.dataDir,
            logger: this.options.logger,
            fetchImpl: this.options.fetchImpl,
            now: this.options.now,
            pollTimeoutSeconds: this.options.pollTimeoutSeconds,
            retryDelayMs: this.options.retryDelayMs,
            idleDelayMs: this.options.idleDelayMs,
            pairingCodeTtlMs: this.options.pairingCodeTtlMs,
            requestTimeoutMs: this.options.requestTimeoutMs,
            onAuthorizedMessage: this.authorizedHandler.bind(this),
            allowGroups: this.pipeline !== null && this.options.groupsMode !== "disabled",
            conversationStatus: async (botId: string | null) => {
                if (!this.pipeline || !botId) return undefined;
                return this.pipeline.summary(botId) as unknown as Record<string, unknown>;
            },
        };
    }

    private async getLegacyApp(preverifiedBot?: VerifiedBot): Promise<ZaloBotApp> {
        if (this.legacyApp) return this.legacyApp;
        this.legacyApp = await createZaloBotApp({
            ...this.commonAppOptions(),
            protectedSettings: createEnconvoProtectedSettings(this.options.native),
            stateStore: this.legacyStateStore,
            leaseFileName: LEGACY_LEASE_FILE,
            preverifiedBot,
        });
        return this.legacyApp;
    }

    private async getScopedApp(botId: string, preverifiedBot?: VerifiedBot): Promise<ZaloBotApp> {
        const existing = this.scopedApps.get(botId);
        if (existing) return existing;
        const app = await createZaloBotApp({
            ...this.commonAppOptions(),
            protectedSettings: createEnconvoProtectedSettings(this.options.native, {
                tokenKey: botTokenKey(botId),
            }),
            stateStore: createEnconvoKvStateStore(this.options.native, botStateKey(botId)),
            leaseFileName: botLeaseFileName(botId),
            expectedBotId: botId,
            preverifiedBot,
        });
        this.scopedApps.set(botId, app);
        return app;
    }

    private async discoverBots(): Promise<DiscoveredBots> {
        const legacyState = await this.legacyStateStore.load();
        const legacyBotId = legacyState.bot?.id ?? null;
        const registry = await this.registry.load();
        const scopedBotIds = registry.botIds.filter((botId) => botId !== legacyBotId);
        return { legacyBotId, scopedBotIds };
    }

    private allBotIds(discovered: DiscoveredBots): string[] {
        return [
            ...(discovered.legacyBotId ? [discovered.legacyBotId] : []),
            ...discovered.scopedBotIds,
        ];
    }

    private async forward(app: ZaloBotApp, request: Request, rawText: string): Promise<Response> {
        const init: RequestInit = { method: request.method, headers: request.headers };
        if (request.method !== "GET" && request.method !== "HEAD" && rawText.length > 0) {
            init.body = rawText;
        }
        return app.handleOperatorRequest(new Request(request.url, init));
    }

    async handleWebhookRequest(request: Request): Promise<Response> {
        if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
        let url: URL;
        try {
            url = new URL(request.url);
        } catch {
            return json(400, { error: "invalid_request" });
        }
        const rawSelector = url.searchParams.get("botId");
        let selector: string | null = null;
        if (rawSelector !== null) {
            const trimmed = rawSelector.trim();
            if (!trimmed) return json(403, { error: "invalid_secret" });
            selector = trimmed;
        }
        let discovered: DiscoveredBots;
        try {
            discovered = await this.discoverBots();
        } catch {
            return json(503, { error: "webhook_unavailable" });
        }
        const allIds = this.allBotIds(discovered);
        let app: ZaloBotApp;
        if (selector) {
            if (discovered.legacyBotId === selector) {
                app = await this.getLegacyApp();
            } else if (discovered.scopedBotIds.includes(selector)) {
                app = await this.getScopedApp(selector);
            } else {
                this.log("warn", "webhook_rejected", { reason: "unknown_bot" });
                return json(403, { error: "invalid_secret" });
            }
        } else {
            if (allIds.length === 0) return json(403, { error: "invalid_secret" });
            if (allIds.length > 1) return json(400, { error: "bot_selection_required" });
            const only = allIds[0]!;
            app = discovered.legacyBotId === only ? await this.getLegacyApp() : await this.getScopedApp(only);
        }
        try {
            return await app.handleWebhookRequest(request);
        } catch {
            this.log("warn", "webhook_processing_failed");
            return json(503, { error: "intake_failed" });
        }
    }

    private changes = Promise.resolve();

    async handleOperatorRequest(request: Request): Promise<Response> {
        const path = new URL(request.url).pathname;
        if (request.method !== "POST" || !/^\/operator\/(bots\/|token$|disconnect$|polling\/|webhook\/)/.test(path)) {
            return this.handleRequest(request);
        }
        const result = this.changes.then(() => this.handleRequest(request));
        this.changes = result.then(() => undefined, () => undefined);
        return result;
    }

    private async handleRequest(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const pathname = url.pathname;
        const rawText =
            request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
        let body: unknown = undefined;
        let bodyParsed = true;
        if (rawText.length > 0) {
            try {
                body = JSON.parse(rawText);
            } catch {
                bodyParsed = false;
            }
        }

        let selectorProvided = false;
        let selector = "";
        if (url.searchParams.has("botId")) {
            selectorProvided = true;
            selector = (url.searchParams.get("botId") ?? "").trim();
            if (!selector) return json(400, { error: "invalid_bot_selection" });
        } else if (isRecord(body) && body.botId !== undefined && body.botId !== null) {
            if (typeof body.botId !== "string" || body.botId.trim().length === 0) {
                return json(400, { error: "invalid_bot_selection" });
            }
            selectorProvided = true;
            selector = body.botId.trim();
        }

        if (request.method === "GET" && pathname === "/operator/bots/list") {
            const ids = this.allBotIds(await this.discoverBots()).sort();
            const bots = await Promise.all(ids.map(async id => {
                const app = await this.resolveAppForBotId(id);
                if (!app?.isEnabled) throw new Error("bot_not_found");
                return { id, enabled: app.isEnabled() };
            }));
            return json(200, { bots });
        }
        if (pathname.startsWith("/operator/bots/") && pathname !== "/operator/bots/add" && !selectorProvided) {
            return json(409, { error: "bot_selection_required" });
        }
        if (request.method === "POST" && pathname === "/operator/bots/edit") {
            if (!this.allBotIds(await this.discoverBots()).includes(selector)) {
                return json(404, { error: "bot_not_found" });
            }
            return this.handleToken(request, rawText, body, bodyParsed, true, selector);
        }
        if (request.method === "POST" && pathname === "/operator/bots/add") {
            if (selectorProvided) return json(400, { error: "invalid_bot_selection" });
            const tokenRequest = new Request("http://enconvo.local/operator/token", { method: "POST" });
            return this.handleToken(tokenRequest, rawText, body, bodyParsed, false, "", true);
        }
        if (request.method === "POST" && pathname === "/operator/token") {
            return this.handleToken(request, rawText, body, bodyParsed, selectorProvided, selector);
        }

        if (pathname.startsWith("/operator/group/") || pathname === "/operator/agent/set" || pathname.startsWith("/operator/binding/")) {
            return this.handleBindingPath(pathname, body, selectorProvided, selector);
        }

        if (
            pathname.startsWith("/operator/delivery/") ||
            pathname.startsWith("/operator/maintenance/") ||
            pathname === "/operator/retention/set" ||
            pathname === "/operator/media/purge"
        ) {
            return this.handleDeliveryControl(pathname, body, selectorProvided, selector);
        }

        const discovered = await this.discoverBots();
        const selection = await this.resolveExistingSelection(discovered, selectorProvided, selector);
        if (selection instanceof Response) return selection;

        const response = await this.forward(selection.app, request, rawText);
        if (
            request.method === "POST" &&
            pathname === "/operator/disconnect" &&
            response.ok &&
            selection.kind === "scoped"
        ) {
            await this.registry.remove(selection.botId);
            this.scopedApps.delete(selection.botId);
            await selection.app.close();
        }
        return response;
    }

    private async resolveExistingSelection(
        discovered: DiscoveredBots,
        selectorProvided: boolean,
        selector: string,
    ): Promise<BotSelection | Response> {
        const allIds = this.allBotIds(discovered);
        if (selectorProvided) {
            if (discovered.legacyBotId === selector) {
                return {
                    kind: "legacy",
                    botId: selector,
                    app: await this.getLegacyApp(),
                };
            }
            if (discovered.scopedBotIds.includes(selector)) {
                return { kind: "scoped", botId: selector, app: await this.getScopedApp(selector) };
            }
            return json(404, { error: "bot_not_found" });
        }
        if (allIds.length > 1) {
            return json(409, { error: "bot_selection_required", bots: [...allIds].sort() });
        }
        if (allIds.length === 0) {
            return { kind: "legacy", botId: null, app: await this.getLegacyApp() };
        }
        if (discovered.legacyBotId) {
            return {
                kind: "legacy",
                botId: discovered.legacyBotId,
                app: await this.getLegacyApp(),
            };
        }
        const only = discovered.scopedBotIds[0]!;
        return { kind: "scoped", botId: only, app: await this.getScopedApp(only) };
    }

    private async handleToken(
        request: Request,
        rawText: string,
        body: unknown,
        bodyParsed: boolean,
        selectorProvided: boolean,
        selector: string,
        addOnly = false,
    ): Promise<Response> {
        if (!bodyParsed) {
            return this.forward(await this.getLegacyApp(), request, rawText);
        }
        if (!isRecord(body) || Array.isArray(body)) {
            return this.forward(await this.getLegacyApp(), request, rawText);
        }
        const rawToken = body.token;
        if (typeof rawToken !== "string" || rawToken.trim().length === 0) {
            return this.forward(await this.getLegacyApp(), request, rawText);
        }
        const token = rawToken.trim();
        let verified: VerifiedBot;
        try {
            verified = await this.zalo.getMe(token);
        } catch (error) {
            const detail = error instanceof ZaloApiError ? error.safeDetail : "token verification failed";
            this.log("warn", "token_verification_failed");
            return json(502, { error: "token_verification_failed", detail: redactDetail(detail, token) });
        }
        if (selectorProvided && selector !== verified.id) {
            this.log("warn", "token_bot_mismatch");
            return json(409, { error: "bot_id_mismatch" });
        }

        const discovered = await this.discoverBots();
        const allIds = this.allBotIds(discovered);
        if (!addOnly && !selectorProvided && allIds.length > 1) {
            return json(409, { error: "bot_selection_required" });
        }
        if (addOnly && allIds.includes(verified.id)) return json(409, { error: "bot_already_exists" });
        const isLegacy = verified.id === discovered.legacyBotId;
        const isScoped = discovered.scopedBotIds.includes(verified.id);
        const useLegacy =
            isLegacy || (!isScoped && !selectorProvided && discovered.legacyBotId === null && allIds.length === 0);
        let app: ZaloBotApp;
        if (useLegacy) {
            app = await this.getLegacyApp(verified);
        } else {
            app = await this.getScopedApp(verified.id, verified);
        }
        const response = await this.forward(app, request, rawText);
        if (response.ok && !useLegacy) {
            await this.registry.add(verified.id);
        }
        return response;
    }

    private async handleBindingPath(
        pathname: string,
        body: unknown,
        selectorProvided: boolean,
        selector: string,
    ): Promise<Response> {
        if (!this.conversations) return json(503, { error: "host_unavailable" });
        const discovered = await this.discoverBots();
        const selection = await this.resolveExistingSelection(discovered, selectorProvided, selector);
        if (selection instanceof Response) return selection;
        if (!selection.botId) {
            return json(409, { error: "bot_not_configured", detail: "Configure and verify a bot token first." });
        }
        if (!isRecord(body)) return json(400, { error: "invalid_request" });
        const botId = selection.botId;
        const params = body;

        if (pathname === "/operator/agent/set") {
            if (typeof params.agentKey !== "string" || typeof params.enabled !== "boolean") {
                return json(400, { error: "invalid_agent_settings" });
            }
            const saved = await this.conversations.setAgent(botId, params.agentKey.trim(), params.enabled);
            return saved ? json(200, { botId, enabled: params.enabled }) : json(409, { error: "agent_unresolved" });
        }
        if (pathname === "/operator/binding/set") {
            const result = await this.conversations.setBinding({
                botId,
                chatId: typeof params.chatId === "string" ? params.chatId : "",
                projectId: typeof params.projectId === "string" ? params.projectId : "",
                agentKey: typeof params.agentKey === "string" ? params.agentKey : "",
                workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
                chatType: typeof params.chatType === "string" ? params.chatType : undefined,
                groupClearedKnowledgeBases: Array.isArray(params.groupClearedKnowledgeBases)
                    ? params.groupClearedKnowledgeBases.filter((entry): entry is string => typeof entry === "string")
                    : undefined,
            });
            if (!result.ok) {
                return json(409, { error: result.blocker.code, detail: result.blocker.detail });
            }
            return json(200, { binding: result.binding });
        }
        if (pathname === "/operator/binding/get") {
            const chatId = typeof params.chatId === "string" ? params.chatId.trim() : "";
            if (!chatId) return json(400, { error: "chat_id_required" });
            const binding = await this.conversations.getBinding(botId, chatId);
            return json(200, { binding });
        }
        if (pathname === "/operator/binding/list") {
            const bindings = await this.conversations.listBindings(botId);
            return json(200, { bindings });
        }
        if (pathname === "/operator/binding/remove") {
            const chatId = typeof params.chatId === "string" ? params.chatId.trim() : "";
            if (!chatId) return json(400, { error: "chat_id_required" });
            const removed = await this.conversations.removeBinding(botId, chatId);
            return json(200, { removed });
        }
        return json(404, { error: "not_found" });
    }

    private async handleDeliveryControl(
        pathname: string,
        body: unknown,
        selectorProvided: boolean,
        selector: string,
    ): Promise<Response> {
        if (!this.pipeline) return json(503, { error: "host_unavailable" });
        const discovered = await this.discoverBots();
        const selection = await this.resolveExistingSelection(discovered, selectorProvided, selector);
        if (selection instanceof Response) return selection;
        if (!selection.botId) {
            return json(409, { error: "bot_not_configured", detail: "Configure and verify a bot token first." });
        }
        const botId = selection.botId;
        if (pathname === "/operator/delivery/list") {
            return json(200, this.pipeline.listDeliveries(botId));
        }
        if (pathname === "/operator/delivery/reconcile") {
            if (!isRecord(body)) return json(400, { error: "invalid_request" });
            const result = await this.pipeline.reconcileDelivery(botId, {
                messageId: body.messageId,
                chunkIndex: body.chunkIndex,
                outcome: body.outcome,
                receiptId: body.receiptId,
            });
            if (result.ok) return json(200, result);
            const error = result.error ?? "delivery_reconcile_failed";
            const status = error === "delivery_not_found" ? 404 : error.startsWith("invalid_") || error === "message_id_required" ? 400 : 409;
            return json(status, result);
        }
        if (pathname === "/operator/maintenance/pause") {
            const result = this.pipeline.pauseMaintenance(botId);
            return json(result.ok ? 200 : 400, result);
        }
        if (pathname === "/operator/maintenance/resume") {
            const result = this.pipeline.resumeMaintenance(botId);
            return json(result.ok ? 200 : 400, result);
        }
        if (pathname === "/operator/retention/set") {
            if (!isRecord(body)) return json(400, { error: "invalid_request" });
            const result = this.pipeline.setRetention(botId, body.retentionValue, body.retentionUnit);
            return json(result.ok ? 200 : 400, result);
        }
        if (pathname === "/operator/media/purge") {
            const result = this.pipeline.purgeMedia(botId);
            return json(200, result);
        }
        return json(404, { error: "not_found" });
    }

    /** Restores polling per bot on the Enconvo host startup hook. */
    async restorePollingOnStartup(): Promise<Response> {
        const discovered = await this.discoverBots();
        const allIds = this.allBotIds(discovered);
        if (allIds.length <= 1) {
            const selection = await this.resolveExistingSelection(discovered, false, "");
            if (selection instanceof Response) return selection;
            const response = await selection.app.handleOperatorRequest(
                new Request("http://enconvo.local/operator/polling/restore", { method: "POST" }),
            );
            return response;
        }
        const results: Array<{ botId: string; status: number; body: any }> = [];
        for (const botId of [...allIds].sort()) {
            let status = 500;
            let parsedBody: any = null;
            try {
                const app =
                    botId === discovered.legacyBotId
                        ? await this.getLegacyApp()
                        : await this.getScopedApp(botId);
                const response = await app.handleOperatorRequest(
                    new Request("http://enconvo.local/operator/polling/restore", { method: "POST" }),
                );
                status = response.status;
                const text = await response.text();
                try {
                    parsedBody = text ? JSON.parse(text) : null;
                } catch {
                    parsedBody = { error: "invalid_restore_response" };
                }
            } catch {
                status = 500;
                parsedBody = { error: "polling_restore_failed", restored: false };
            }
            results.push({ botId, status, body: parsedBody });
        }
        const allOk = results.every((entry) => entry.status === 200);
        const any502 = results.some((entry) => entry.status === 502);
        const restored = allOk && results.some((entry) => entry.body?.restored === true);
        return json(allOk ? 200 : any502 ? 502 : 409, {
            restored,
            ...(allOk ? {} : { error: "polling_restore_incomplete" }),
            bots: results,
        });
    }

    /** Shows the pending owner dialog for one explicitly selected (or single) bot. */
    async confirmPendingOwner(botId?: string): Promise<EnconvoConfirmationOutcome> {
        const discovered = await this.discoverBots();
        const explicit = typeof botId === "string" && botId.trim().length > 0 ? botId.trim() : undefined;
        const allIds = this.allBotIds(discovered);
        let app: ZaloBotApp | null = null;
        if (explicit) {
            if (discovered.legacyBotId === explicit) app = await this.getLegacyApp();
            else if (discovered.scopedBotIds.includes(explicit)) app = await this.getScopedApp(explicit);
            else {
                return { confirmed: false, action: "none", status: null, error: "bot_not_found" };
            }
        } else {
            if (allIds.length > 1) {
                return { confirmed: false, action: "none", status: null, error: "bot_selection_required" };
            }
            if (allIds.length === 0 || discovered.legacyBotId) {
                app = await this.getLegacyApp();
            } else {
                app = await this.getScopedApp(discovered.scopedBotIds[0]!);
            }
        }
        return confirmPendingOwnerInEnconvo(app, this.options.native.Alert);
    }

    async close(options: { abandonInFlight?: boolean } = {}): Promise<void> {
        const apps = [...this.scopedApps.values(), ...(this.legacyApp ? [this.legacyApp] : [])];
        this.scopedApps.clear();
        this.legacyApp = null;
        await this.proactive.close();
        await Promise.allSettled(apps.map((app) => app.close()));
        if (this.pipeline) await this.pipeline.close(options);
    }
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

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactDetail(detail: string, token: string): string {
    if (!token) return detail;
    return detail.split(token).join("[redacted]").split(encodeURIComponent(token)).join("[redacted]");
}

export async function createZaloBotMultiRuntime(options: ZaloBotMultiRuntimeOptions): Promise<ZaloBotMultiRuntime> {
    return new ZaloBotMultiRuntime(options);
}
