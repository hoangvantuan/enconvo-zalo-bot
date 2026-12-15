import type { HostClient } from "../compatibility/types.ts";
import {
    ConversationService,
    createEnconvoKvBindingStore,
    type ConversationOutcome,
} from "../conversations/index.ts";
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
}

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
        this.conversations = options.host
            ? new ConversationService({
                  host: options.host,
                  store: createEnconvoKvBindingStore(options.native),
                  now: options.now,
              })
            : null;
    }

    private async authorizedHandler(
        message: NormalizedInboundMessage,
        context: AuthorizedMessageContext,
    ): Promise<void> {
        if (this.conversations) {
            let outcome: ConversationOutcome;
            try {
                outcome = await this.conversations.handleMessage(message, context);
            } catch {
                outcome = {
                    status: "blocked",
                    botId: context.botId,
                    chatId: message.chat.id,
                    blocker: {
                        code: "isolation_check_failed",
                        detail: "Isolation could not be verified; the turn was withheld.",
                    },
                    agentCalled: false,
                };
            }
            this.options.onConversationOutcome?.(outcome);
            if (outcome.status === "blocked") {
                this.log("warn", "conversation_blocked", {
                    botId: context.botId,
                    blocker: outcome.blocker.code,
                });
            } else {
                this.log("info", "conversation_completed", { botId: context.botId });
            }
        }
        await this.options.onAuthorizedMessage?.(message, context);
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

    async handleOperatorRequest(request: Request): Promise<Response> {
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

        if (request.method === "POST" && pathname === "/operator/token") {
            return this.handleToken(request, rawText, body, bodyParsed, selectorProvided, selector);
        }

        if (pathname.startsWith("/operator/binding/")) {
            return this.handleBindingPath(pathname, body, selectorProvided, selector);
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

        if (pathname === "/operator/binding/set") {
            const result = await this.conversations.setBinding({
                botId,
                chatId: typeof params.chatId === "string" ? params.chatId : "",
                projectId: typeof params.projectId === "string" ? params.projectId : "",
                agentKey: typeof params.agentKey === "string" ? params.agentKey : "",
                workspaceId: typeof params.workspaceId === "string" ? params.workspaceId : undefined,
                chatType: typeof params.chatType === "string" ? params.chatType : undefined,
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

    async close(): Promise<void> {
        const apps = [...this.scopedApps.values(), ...(this.legacyApp ? [this.legacyApp] : [])];
        this.scopedApps.clear();
        this.legacyApp = null;
        await Promise.allSettled(apps.map((app) => app.close()));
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
