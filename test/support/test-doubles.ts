import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import confirmOwnerRoute from "../../src/api/confirm_owner.ts";
import onApiServerStartedRoute from "../../src/api/on_api_server_started.ts";
import operatorRoute from "../../src/api/operator.ts";
import webhookRoute from "../../src/api/webhook.ts";
import {
    createZaloBotPluginRuntime,
    setZaloBotPluginRuntime,
    type ZaloBotPluginRuntime,
} from "../../src/plugin/runtime.ts";
import type {
    AuthorizedMessageContext,
    LogEntry,
    NormalizedInboundMessage,
} from "../../src/pairing/index.ts";
import type { ConversationOutcome } from "../../src/conversations/index.ts";
import type { HostClient } from "../../src/compatibility/index.ts";
import type { ZaloBotMediaOptions } from "../../src/conversations/media.ts";

export type FakeBotAccount = {
    token: string;
    botId: string;
    accountName?: string;
    accountType?: string;
    canJoinGroups?: boolean;
    webhookUrl?: string;
    webhookSecret?: string;
};

export type RecordedZaloCall = {
    method: string;
    token: string;
    body: any;
    file?: { field: string; fileName: string; mimeType: string; bytes: Uint8Array };
};

export type FakeSendMessageOutcome = {
    dropResponse?: boolean;
    invalidJson?: boolean;
    httpStatus?: number;
    ok?: boolean;
    error?: string;
    /** Zalo `error_code` sent with `ok: false`. */
    errorCode?: number;
    result?: unknown;
};

export type FakeSendMessageBehavior = (input: {
    token: string;
    bot: FakeBotAccount;
    body: any;
    callIndex: number;
}) => FakeSendMessageOutcome | undefined | Promise<FakeSendMessageOutcome | undefined>;

export type FakeSendMediaBehavior = (input: {
    method: "sendPhoto" | "sendFile";
    token: string;
    bot: FakeBotAccount;
    body: any;
    file: { field: string; fileName: string; mimeType: string; bytes: Uint8Array };
    callIndex: number;
}) => FakeSendMessageOutcome | undefined | Promise<FakeSendMessageOutcome | undefined>;

/** Local Zalo Bot Platform HTTP double serving multiple token-scoped bots. */
export class FakeMultiZalo {
    private server: http.Server | null = null;
    url = "";
    calls: RecordedZaloCall[] = [];
    bots = new Map<string, FakeBotAccount>();
    updates = new Map<string, any[]>();
    getUpdatesErrors = new Map<string, string>();
    sendMessageBehavior: FakeSendMessageBehavior | null = null;
    /** When false, testWebhook reports that the endpoint refused Zalo's request with 403. */
    testWebhookOk = true;
    /** When false, sendChatAction answers `{ok: false}` like a Zalo refusal. */
    chatActionOk = true;
    sendMediaBehavior: FakeSendMediaBehavior | null = null;
    setWebhookVerificationOk = true;
    private multipartIndex = 0;

    addBot(account: FakeBotAccount): void {
        this.bots.set(account.token, {
            accountType: "BASIC",
            canJoinGroups: false,
            accountName: `bot.${account.botId}`,
            webhookUrl: "",
            webhookSecret: "",
            ...account,
        });
        this.updates.set(account.token, []);
    }

    async start(): Promise<void> {
        this.server = http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const rawBuffer = Buffer.concat(chunks);
            const contentType = String(req.headers["content-type"] ?? "");
            let body: any = {};
            let file: { field: string; fileName: string; mimeType: string; bytes: Uint8Array } | undefined;
            if (contentType.startsWith("multipart/form-data")) {
                const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
                const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? "";
                if (boundary) {
                    const parts = rawBuffer.toString("latin1").split(`--${boundary}`);
                    for (const part of parts) {
                        const headerEnd = part.indexOf("\r\n\r\n");
                        if (headerEnd < 0) continue;
                        const headers = part.slice(0, headerEnd);
                        const valueText = part.slice(headerEnd + 4).replace(/\r\n$/, "");
                        const nameMatch = /name="([^"]+)"/.exec(headers);
                        if (!nameMatch) continue;
                        const filenameMatch = /filename="([^"]*)"/.exec(headers);
                        if (filenameMatch) {
                            const mimeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
                            const startInPart = headerEnd + 4;
                            const bytes = new Uint8Array(Buffer.from(part.slice(startInPart).replace(/\r\n$/, ""), "latin1"));
                            file = {
                                field: nameMatch[1]!,
                                fileName: filenameMatch[1]!,
                                mimeType: mimeMatch?.[1]?.trim() ?? "application/octet-stream",
                                bytes,
                            };
                        } else {
                            body[nameMatch[1]!] = Buffer.from(valueText, "latin1").toString("utf8");
                        }
                    }
                }
            } else {
                const rawBody = rawBuffer.toString("utf8");
                body = rawBody ? JSON.parse(rawBody) : {};
            }
            const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? "");
            if (!match) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "not found" }));
                return;
            }
            const token = decodeURIComponent(match[1]!);
            const method = match[2]!;
            this.calls.push({ method, token, body, ...(file ? { file } : {}) });
            const send = (value: unknown) => {
                if (res.destroyed || res.writableEnded) return;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(value));
            };
            const bot = this.bots.get(token);
            if (!bot) {
                send({ ok: false, error: `invalid token ${token}` });
                return;
            }
            if (method === "getMe") {
                send({
                    ok: true,
                    result: {
                        id: bot.botId,
                        account_name: bot.accountName,
                        account_type: bot.accountType,
                        can_join_groups: bot.canJoinGroups === true,
                    },
                });
                return;
            }
            if (method === "getWebhookInfo") {
                send({ ok: true, result: { url: bot.webhookUrl ?? "", updated_at: Date.now() } });
                return;
            }
            if (method === "setWebhook") {
                const url = typeof body?.url === "string" ? body.url : "";
                const secret = typeof body?.secret_token === "string" ? body.secret_token : "";
                if (!/^https:\/\//.test(url) || secret.length < 8 || secret.length > 256) {
                    send({ ok: false, error: "invalid_webhook_parameters" });
                    return;
                }
                bot.webhookUrl = url;
                bot.webhookSecret = secret;
                send({
                    ok: true,
                    result: {
                        url,
                        updated_at: Date.now(),
                        verification: {
                            ok: this.setWebhookVerificationOk,
                            url,
                            outcome: this.setWebhookVerificationOk ? "webhook.ok" : "webhook.http.403",
                            hint: this.setWebhookVerificationOk
                                ? "Your endpoint responded successfully."
                                : "Your server or CDN rejected the request with 403.",
                        },
                    },
                });
                return;
            }
            if (method === "deleteWebhook") {
                bot.webhookUrl = "";
                bot.webhookSecret = "";
                send({ ok: true, result: { url: "", updated_at: Date.now() } });
                return;
            }
            if (method === "testWebhook") {
                send({
                    ok: true,
                    result: this.testWebhookOk
                        ? { ok: true, url: bot.webhookUrl ?? "", outcome: "webhook.ok", hint: "Your endpoint responded successfully." }
                        : {
                              ok: false,
                              url: bot.webhookUrl ?? "",
                              outcome: "webhook.http.403",
                              hint: "Your server or CDN rejected the request with 403. Check WAF / Cloudflare rules.",
                          },
                });
                return;
            }
            if (method === "sendChatAction") {
                send(this.chatActionOk ? { ok: true } : { ok: false, error: "chat action rejected", error_code: 400 });
                return;
            }
            if (method === "getUpdates") {
                const error = this.getUpdatesErrors.get(token);
                if (error) {
                    send({ ok: false, error });
                    return;
                }
                const queue = this.updates.get(token) ?? [];
                let closed =
                    res.destroyed || res.closed || res.writableEnded || Boolean(res.socket?.destroyed);
                if (!closed && queue.length === 0) {
                    await new Promise<void>((resolve) => {
                        const done = () => {
                            clearTimeout(timer);
                            res.off("close", onClose);
                            resolve();
                        };
                        const onClose = () => {
                            closed = true;
                            done();
                        };
                        const timer = setTimeout(done, 15);
                        res.once("close", onClose);
                    });
                }
                if (closed || res.destroyed || res.closed || res.writableEnded || res.socket?.destroyed) {
                    return;
                }
                if (queue.length > 0) {
                    send({ ok: true, result: queue.shift() });
                } else {
                    send({ ok: true, result: null });
                }
                return;
            }
            if (method === "sendPhoto" || method === "sendFile") {
                const callIndex = this.multipartIndex;
                this.multipartIndex += 1;
                const outcome = this.sendMediaBehavior
                    ? await this.sendMediaBehavior({
                          method,
                          token,
                          bot,
                          body,
                          file: file ?? { field: method === "sendPhoto" ? "photo" : "file", fileName: "", mimeType: "", bytes: new Uint8Array() },
                          callIndex,
                      })
                    : undefined;
                if (outcome?.dropResponse) {
                    res.destroy();
                    return;
                }
                if (outcome?.invalidJson) {
                    if (!res.destroyed && !res.writableEnded) {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end("not-json");
                    }
                    return;
                }
                if (outcome?.httpStatus) {
                    if (!res.destroyed && !res.writableEnded) {
                        res.writeHead(outcome.httpStatus, { "content-type": "application/json" });
                        res.end(JSON.stringify(outcome.result ?? { ok: false, error: "http_error" }));
                    }
                    return;
                }
                if (outcome?.ok === false) {
                    send({ ok: false, error: outcome.error ?? "rejected", ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}) });
                    return;
                }
                send({
                    ok: true,
                    result: outcome?.result ?? { message_id: `zm-${method}-${callIndex}`, chat_id: body?.chat_id ?? null },
                });
                return;
            }
            if (method === "sendMessage") {
                const callIndex = this.calls.filter((call) => call.method === "sendMessage").length;
                const outcome = this.sendMessageBehavior
                    ? await this.sendMessageBehavior({ token, bot, body, callIndex })
                    : undefined;
                if (outcome?.dropResponse) {
                    res.destroy();
                    return;
                }
                if (outcome?.invalidJson) {
                    if (!res.destroyed && !res.writableEnded) {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end("not-json");
                    }
                    return;
                }
                if (outcome?.httpStatus) {
                    if (!res.destroyed && !res.writableEnded) {
                        res.writeHead(outcome.httpStatus, { "content-type": "application/json" });
                        res.end(JSON.stringify(outcome.result ?? { ok: false, error: "http_error" }));
                    }
                    return;
                }
                if (outcome?.ok === false) {
                    send({ ok: false, error: outcome.error ?? "rejected", ...(outcome.errorCode ? { error_code: outcome.errorCode } : {}) });
                    return;
                }
                send({
                    ok: true,
                    result: outcome?.result ?? { message_id: `zm-${callIndex}`, chat_id: body?.chat_id ?? null },
                });
                return;
            }
            send({ ok: true, result: {} });
        });
        await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
        const address = this.server.address();
        if (!address || typeof address === "string") throw new Error("fake Zalo did not bind a TCP port");
        this.url = `http://127.0.0.1:${address.port}`;
    }

    enqueue(token: string, update: any): void {
        const queue = this.updates.get(token);
        if (!queue) throw new Error(`unknown fake bot token ${token}`);
        queue.push(update);
    }

    callsFor(method: string, token?: string): RecordedZaloCall[] {
        return this.calls.filter((call) => call.method === method && (token === undefined || call.token === token));
    }

    setWebhook(token: string, url: string): void {
        const bot = this.bots.get(token);
        if (!bot) throw new Error(`unknown fake bot token ${token}`);
        bot.webhookUrl = url;
    }

    async close(): Promise<void> {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise<void>((resolve) => this.server!.close(() => resolve()));
        this.server = null;
    }
}

/** In-memory Enconvo native SDK double with encrypted preferences and KV. */
export class FakeEnconvoNative {
    preferences: Record<string, Record<string, unknown>> = {};
    kv: Record<string, string> = {};
    alertCalls: Array<{ title: string; message: string; confirm_button_text?: string; cancel_button_text?: string }> = [];
    alertAction: "confirm" | "cancel" = "cancel";
    decryptFaults: Array<"throw" | "empty" | "same" | "wrong"> = [];
    afterUpdatePreference: ((params: { preferenceKey: string; keys: string[]; value: unknown }) => void) | null = null;
    updatePreferenceFailure: ((params: { preferenceKey: string; keys: string[]; value: unknown }) => boolean) | null = null;
    removePreferenceKeysFailure: ((params: { preferenceKey: string; keys: string[] }) => boolean) | null = null;
    kvGetFailure: ((key: string) => boolean) | null = null;
    kvSetFailure: ((key: string, value: string) => boolean) | null = null;

    readonly EncryptUtils = {
        encrypt: async (text: string): Promise<string> => `enc:${Buffer.from(text, "utf8").toString("base64")}`,
        decrypt: async (text: string): Promise<string> => {
            const fault = this.decryptFaults.shift();
            if (fault === "throw") throw new Error("transient_decrypt_failure");
            if (fault === "empty") return "";
            if (fault === "same") return text;
            if (fault === "wrong") return "wrong-decrypted-token";
            if (!text.startsWith("enc:")) return text;
            return Buffer.from(text.slice(4), "base64").toString("utf8");
        },
    };

    readonly KV = {
        get: async (key: string, defaultValue: string | null = null): Promise<string | null> => {
            if (this.kvGetFailure?.(key)) throw new Error("kv_get_failed");
            const value = this.kv[key];
            return value === undefined ? defaultValue : value;
        },
        set: async (key: string, value: string): Promise<void> => {
            if (this.kvSetFailure?.(key, String(value))) throw new Error("kv_set_failed");
            this.kv[key] = String(value);
        },
    };

    readonly CommandManageUtils = {
        loadCommandConfig: async (params: { commandKey: string; decrypt?: boolean }): Promise<Record<string, unknown>> => {
            const stored = this.preferences[params.commandKey];
            if (!stored) return {};
            const config: Record<string, unknown> = { ...stored };
            if (params.decrypt !== false) {
                for (const [key, value] of Object.entries(config)) {
                    if (typeof value === "string" && value.startsWith("enc:")) {
                        config[key] = await this.EncryptUtils.decrypt(value);
                    }
                }
            }
            return config;
        },
    };

    readonly PreferenceManageUtils = {
        updatePreference: async (params: {
            preferenceKey: string;
            keys: string[];
            value: unknown;
            encrypt?: boolean;
            storeType?: string;
        }): Promise<Record<string, unknown>> => {
            if (this.updatePreferenceFailure?.(params)) throw new Error("update_preference_failed");
            const config = (this.preferences[params.preferenceKey] ??= {});
            let value = params.value;
            if (params.encrypt && typeof value === "string" && value.length > 0) {
                value = await this.EncryptUtils.encrypt(value);
            }
            config[params.keys[params.keys.length - 1]!] = value;
            this.afterUpdatePreference?.(params);
            return { ...config };
        },
        removePreferenceKeys: async (params: { preferenceKey: string; keys: string[] }): Promise<Record<string, unknown>> => {
            if (this.removePreferenceKeysFailure?.(params)) throw new Error("remove_preference_keys_failed");
            const config = this.preferences[params.preferenceKey];
            if (!config) return {};
            delete config[params.keys[params.keys.length - 1]!];
            return { ...config };
        },
    };

    readonly Alert = {
        show: async (params: {
            title: string;
            message: string;
            confirm_button_text?: string;
            cancel_button_text?: string;
        }): Promise<"confirm" | "cancel"> => {
            this.alertCalls.push(params);
            return this.alertAction;
        },
    };
}

export type AuthorizedRecord = {
    message: NormalizedInboundMessage;
    context: AuthorizedMessageContext;
};

export type MultiHarness = {
    runtime: ZaloBotPluginRuntime;
    fake: FakeMultiZalo;
    enconvo: FakeEnconvoNative;
    dataDir: string;
    agentCalls: AuthorizedRecord[];
    outcomes: ConversationOutcome[];
    logs: LogEntry[];
    call: (params: Record<string, unknown>) => Promise<{ status: number; body: any; headers: Headers }>;
    webhook: (request: Request) => Promise<{ status: number; body: any; headers: Headers }>;
    startup: () => Promise<{ status: number; body: any }>;
    confirmOwner: (body?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
    stop: () => Promise<void>;
};

export async function startMultiHarness(options: {
    fake: FakeMultiZalo;
    enconvo: FakeEnconvoNative;
    dataDir?: string;
    host?: HostClient;
    onAuthorizedMessage?: (record: AuthorizedRecord) => void | Promise<void>;
    inboxProcessing?: "auto" | "paused";
    deliveryRetryBaseMs?: number;
    deliveryMaxAttempts?: number;
    inboxPath?: string;
    now?: () => number;
    timeZone?: string;
    groupsMode?: "disabled" | "enabled";
    media?: ZaloBotMediaOptions;
    proactiveWaitMs?: number;
    proactiveMaintenancePollMs?: number;
    typingIntervalMs?: number;
}): Promise<MultiHarness> {
    const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "zalo-multi-bot-"));
    const agentCalls: AuthorizedRecord[] = [];
    const outcomes: ConversationOutcome[] = [];
    const logs: LogEntry[] = [];
    const runtime = await createZaloBotPluginRuntime({
        native: options.enconvo,
        zaloBaseUrl: options.fake.url,
        dataDir,
        host: options.host,
        inboxProcessing: options.inboxProcessing,
        inboxPath: options.inboxPath,
        deliveryRetryBaseMs: options.deliveryRetryBaseMs,
        deliveryMaxAttempts: options.deliveryMaxAttempts,
        now: options.now,
        timeZone: options.timeZone,
        groupsMode: options.groupsMode,
        media: options.media,
        proactiveWaitMs: options.proactiveWaitMs,
        proactiveMaintenancePollMs: options.proactiveMaintenancePollMs ?? 10,
        typingIntervalMs: options.typingIntervalMs,
        onConversationOutcome: (outcome) => outcomes.push(outcome),
        logger: (entry) => logs.push(entry),
        onAuthorizedMessage: async (message, context) => {
            const record = { message, context };
            agentCalls.push(record);
            await options.onAuthorizedMessage?.(record);
        },
        pollTimeoutSeconds: 1,
        retryDelayMs: 10,
        idleDelayMs: 10,
        pairingCodeTtlMs: 60_000,
    });
    const install = () => setZaloBotPluginRuntime(runtime);
    const read = async (response: Response) => {
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
    };
    const call: MultiHarness["call"] = async (params) => {
        install();
        const response = await operatorRoute(
            new Request("http://enconvo.local/api/zalo_bot/operator", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(params),
            }),
        );
        return read(response);
    };
    const webhook: MultiHarness["webhook"] = async (request) => {
        install();
        const response = await webhookRoute(request);
        return read(response);
    };
    const startup: MultiHarness["startup"] = async () => {
        install();
        const response = await onApiServerStartedRoute(
            new Request("http://enconvo.local/api/zalo_bot/on_api_server_started", { method: "POST" }),
        );
        const { status, body } = await read(response);
        return { status, body };
    };
    const confirmOwner: MultiHarness["confirmOwner"] = async (body = {}) => {
        install();
        const response = await confirmOwnerRoute(
            new Request("http://enconvo.local/api/zalo_bot/confirm_owner", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
            }),
        );
        const { status, body: responseBody } = await read(response);
        return { status, body: responseBody };
    };
    return {
        runtime,
        fake: options.fake,
        enconvo: options.enconvo,
        dataDir,
        agentCalls,
        outcomes,
        logs,
        call,
        webhook,
        startup,
        confirmOwner,
        stop: async () => {
            setZaloBotPluginRuntime(null);
            await runtime.close();
        },
    };
}

export async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 4000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`timed out waiting for ${what}`);
}

export function privateText(
    text: string,
    fromId: string,
    chatId = fromId,
    displayName = "Owner",
    messageId = `m-${Math.random().toString(36).slice(2)}`,
) {
    return {
        event_name: "message.text.received",
        message: {
            message_id: messageId,
            date: Date.now(),
            message_type: "CHAT_TEXT",
            from: { id: fromId, display_name: displayName, is_bot: false },
            chat: { id: chatId, chat_type: "PRIVATE" },
            text,
        },
    };
}

export function groupText(text: string, fromId: string, chatId = "group-1", messageId = `m-${Math.random().toString(36).slice(2)}`) {
    return {
        event_name: "message.text.received",
        message: {
            message_id: messageId,
            date: Date.now(),
            message_type: "CHAT_TEXT",
            from: { id: fromId, display_name: "Owner", is_bot: false },
            chat: { id: chatId, chat_type: "GROUP" },
            text,
        },
    };
}

export { assert };
