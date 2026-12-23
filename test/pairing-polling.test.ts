import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import {
    createEnconvoKvStateStore,
    createEnconvoProtectedSettings,
    createZaloBotApp,
    confirmPendingOwnerInEnconvo,
    restorePollingOnHostStartup,
    startOperatorServer,
    type LogEntry,
    type NormalizedInboundMessage,
    type ZaloBotApp,
    type RunningOperatorServer,
} from "../src/pairing/index.ts";

const TOKEN = "secret-bot-token-abc123";
const OWNER_ID = "owner-user-1";
const BOT_ID = "bot-id-1";

type RecordedCall = { method: string; token: string; body: any };

/** A local stand-in for the Zalo Bot Platform HTTP service. */
class FakeZalo {
    private server: http.Server | null = null;
    url = "";
    calls: RecordedCall[] = [];
    validToken = TOKEN;
    webhookUrl = "";
    updates: any[] = [];
    getUpdatesError: string | null = null;

    async start(): Promise<void> {
        this.server = http.createServer(async (req, res) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const rawBody = Buffer.concat(chunks).toString("utf8");
            let body: any = {};
            if (rawBody) body = JSON.parse(rawBody);

            const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? "");
            if (!match) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "not found" }));
                return;
            }
            const token = decodeURIComponent(match[1]!);
            const method = match[2]!;
            this.calls.push({ method, token, body });

            const send = (value: any) => {
                if (res.destroyed || res.writableEnded) return;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(value));
            };

            if (method === "getMe") {
                if (token !== this.validToken) {
                    send({ ok: false, error: `invalid token ${token}` });
                    return;
                }
                send({
                    ok: true,
                    result: {
                        id: BOT_ID,
                        account_name: "bot.TestOwner",
                        account_type: "BASIC",
                        can_join_groups: false,
                    },
                });
                return;
            }
            if (method === "getWebhookInfo") {
                send({ ok: true, result: { url: this.webhookUrl } });
                return;
            }
            if (method === "getUpdates") {
                if (this.getUpdatesError) {
                    send({ ok: false, error: this.getUpdatesError });
                    return;
                }
                if (this.updates.length === 0) {
                    await new Promise((resolve) => setTimeout(resolve, 30));
                }
                if (this.updates.length > 0) {
                    send({ ok: true, result: this.updates.shift() });
                } else {
                    send({ ok: true, result: null });
                }
                return;
            }
            // Record calls such as deleteWebhook, setWebhook, sendMessage without acting.
            send({ ok: true, result: {} });
        });
        await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
        const address = this.server.address();
        if (!address || typeof address === "string") throw new Error("fake Zalo did not bind a TCP port");
        this.url = `http://127.0.0.1:${address.port}`;
    }

    enqueue(update: any): void {
        this.updates.push(update);
    }

    callsFor(method: string): RecordedCall[] {
        return this.calls.filter((call) => call.method === method);
    }

    async close(): Promise<void> {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise<void>((resolve) => this.server!.close(() => resolve()));
        this.server = null;
    }
}

/** Local double for the Enconvo native SDK used by the host bootstrap. */
class FakeEnconvoNative {
    preferences: Record<string, Record<string, unknown>> = {};
    kv: Record<string, string> = {};
    alertCalls: Array<{ title: string; message: string; confirm_button_text?: string; cancel_button_text?: string }> = [];
    alertAction: "confirm" | "cancel" = "cancel";

    readonly EncryptUtils = {
        encrypt: async (text: string): Promise<string> => `enc:${Buffer.from(text, "utf8").toString("base64")}`,
        decrypt: async (text: string): Promise<string> => {
            if (!text.startsWith("enc:")) return text;
            return Buffer.from(text.slice(4), "base64").toString("utf8");
        },
    };

    readonly KV = {
        get: async (key: string, defaultValue: string | null = null): Promise<string | null> => {
            const value = this.kv[key];
            return value === undefined ? defaultValue : value;
        },
        set: async (key: string, value: string): Promise<void> => {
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
            const config = (this.preferences[params.preferenceKey] ??= {});
            let value = params.value;
            if (params.encrypt && typeof value === "string" && value.length > 0) {
                value = await this.EncryptUtils.encrypt(value);
            }
            let cursor: Record<string, unknown> = config;
            for (let index = 0; index < params.keys.length - 1; index += 1) {
                const key = params.keys[index]!;
                if (typeof cursor[key] !== "object" || cursor[key] === null) cursor[key] = {};
                cursor = cursor[key] as Record<string, unknown>;
            }
            cursor[params.keys[params.keys.length - 1]!] = value;
            return { ...config };
        },
        removePreferenceKeys: async (params: { preferenceKey: string; keys: string[] }): Promise<Record<string, unknown>> => {
            const config = this.preferences[params.preferenceKey];
            if (!config) return {};
            delete config[params.keys[0]!];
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

type Harness = {
    app: ZaloBotApp;
    server: RunningOperatorServer;
    url: string;
    fake: FakeZalo;
    enconvo: FakeEnconvoNative;
    dataDir: string;
    agentCalls: NormalizedInboundMessage[];
    logs: LogEntry[];
    api: (route: string, options?: { method?: string; body?: unknown }) => Promise<{ status: number; body: any }>;
    stop: () => Promise<void>;
};

async function startHarness(options: { dataDir?: string; fake?: FakeZalo; enconvo?: FakeEnconvoNative } = {}): Promise<Harness> {
    const fake = options.fake ?? new FakeZalo();
    if (!options.fake) await fake.start();
    const enconvo = options.enconvo ?? new FakeEnconvoNative();
    const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "zalo-pairing-test-"));
    const agentCalls: NormalizedInboundMessage[] = [];
    const logs: LogEntry[] = [];
    const app = await createZaloBotApp({
        zaloBaseUrl: fake.url,
        dataDir,
        protectedSettings: createEnconvoProtectedSettings(enconvo, { commandKey: "zalo_bot|zalo_bot" }),
        stateStore: createEnconvoKvStateStore(enconvo),
        logger: (entry) => logs.push(entry),
        onAuthorizedMessage: async (message) => {
            agentCalls.push(message);
        },
        pollTimeoutSeconds: 1,
        retryDelayMs: 10,
        idleDelayMs: 10,
        pairingCodeTtlMs: 60_000,
        now: Date.now,
    });
    const server = await startOperatorServer(app);
    const api = async (route: string, opts: { method?: string; body?: unknown } = {}) => {
        const response = await fetch(`${server.url}${route}`, {
            method: opts.method ?? "GET",
            headers: opts.body === undefined ? undefined : { "content-type": "application/json" },
            body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        });
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : null };
    };
    return {
        app,
        server,
        url: server.url,
        fake,
        enconvo,
        dataDir,
        agentCalls,
        logs,
        api,
        stop: async () => {
            await server.close();
            await app.close();
            if (!options.fake) await fake.close();
            // A dataDir passed in is shared across restarts; its test removes it.
            if (!options.dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${what}`);
}

function privateText(text: string, fromId: string, displayName = "Owner", messageId = `m-${Math.random()}`) {
    return {
        event_name: "message.text.received",
        message: {
            message_id: messageId,
            date: Date.now(),
            message_type: "CHAT_TEXT",
            from: { id: fromId, display_name: displayName, is_bot: false },
            chat: { id: fromId, chat_type: "PRIVATE" },
            text,
        },
    };
}

function groupText(text: string, fromId: string, chatId = "group-1") {
    return {
        event_name: "message.text.received",
        message: {
            message_id: `m-${Math.random()}`,
            date: Date.now(),
            message_type: "CHAT_TEXT",
            from: { id: fromId, display_name: "Owner", is_bot: false },
            chat: { id: chatId, chat_type: "GROUP" },
            text,
        },
    };
}

test("operator configures a token in protected settings and sees the verified bot identity without exposing the token", async () => {
    const h = await startHarness();
    try {
        const configured = await h.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        assert.equal(configured.status, 200);
        assert.equal(configured.body.tokenConfigured, true);
        assert.deepEqual(configured.body.bot, {
            id: BOT_ID,
            accountName: "bot.TestOwner",
            accountType: "BASIC",
            canJoinGroups: false,
        });
        assert.equal(JSON.stringify(configured.body).includes(TOKEN), false);

        const status = await h.api("/operator/status");
        assert.equal(status.status, 200);
        assert.equal(status.body.bot.id, BOT_ID);
        assert.equal(status.body.bot.accountName, "bot.TestOwner");
        assert.equal(status.body.tokenConfigured, true);
        assert.equal(status.body.owner, null);
        assert.equal(JSON.stringify(status.body).includes(TOKEN), false);
        assert.equal(JSON.stringify(h.logs).includes(TOKEN), false);
        assert.equal(h.logs.some((entry) => entry.event === "token_verified"), true);
    } finally {
        await h.stop();
    }
});

test("polling refuses a bot with an existing webhook and never replaces it, then starts when clear", async () => {
    const h = await startHarness();
    try {
        await h.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        h.fake.webhookUrl = "https://existing.example.test/hook";

        const refused = await h.api("/operator/polling/start", { method: "POST" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, "webhook_conflict");
        assert.equal(refused.body.status.polling.running, false);
        assert.equal(refused.body.status.polling.conflict, "webhook");
        assert.equal(h.fake.callsFor("getUpdates").length, 0);
        assert.equal(h.fake.callsFor("deleteWebhook").length, 0);
        assert.equal(h.fake.callsFor("setWebhook").length, 0);
        assert.equal(h.fake.webhookUrl, "https://existing.example.test/hook");

        h.fake.webhookUrl = "";
        const started = await h.api("/operator/polling/start", { method: "POST" });
        assert.equal(started.status, 200);
        assert.equal(started.body.polling.running, true);
        assert.equal(started.body.polling.conflict, null);
        await waitFor(() => h.fake.callsFor("getUpdates").length >= 1, "first getUpdates call");
        assert.equal(h.fake.callsFor("getUpdates")[0]!.token, TOKEN);

        const stopped = await h.api("/operator/polling/stop", { method: "POST" });
        assert.equal(stopped.status, 200);
        assert.equal(stopped.body.polling.running, false);
        const countAfterStop = h.fake.callsFor("getUpdates").length;
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(h.fake.callsFor("getUpdates").length, countAfterStop);
    } finally {
        await h.stop();
    }
});

test("an invalid token is refused, not stored, and its value is redacted from errors and logs", async () => {
    const h = await startHarness();
    const badToken = "wrong-token-xyz-789";
    try {
        const refused = await h.api("/operator/token", { method: "POST", body: { token: badToken } });
        assert.equal(refused.status, 502);
        assert.equal(refused.body.error, "token_verification_failed");
        assert.equal(JSON.stringify(refused.body).includes(badToken), false);
        assert.equal(JSON.stringify(h.logs).includes(badToken), false);

        const status = await h.api("/operator/status");
        assert.equal(status.body.tokenConfigured, false);
        assert.equal(status.body.bot, null);
        assert.equal(h.fake.callsFor("getMe").length, 1);
    } finally {
        await h.stop();
    }
});

test("group attempts, rejected candidates and reused codes never pair or call the agent", async () => {
    const h = await startHarness();
    try {
        await h.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        await h.api("/operator/polling/start", { method: "POST" });
        const code: string = (await h.api("/operator/pairing/start", { method: "POST" })).body.pairing.code;

        h.fake.enqueue(groupText(code, OWNER_ID, "group-1"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 1, "group code attempt");
        let status = (await h.api("/operator/status")).body;
        assert.equal(status.owner, null);
        assert.equal(status.pendingOwner, null);
        assert.equal(status.pairing.code, code);
        assert.equal(h.agentCalls.length, 0);

        h.fake.enqueue(privateText("không phải mã", OWNER_ID, "Anh Tuấn", "m-noise"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 2, "noise message");
        status = (await h.api("/operator/status")).body;
        assert.equal(status.pendingOwner, null);
        assert.equal(status.pairing.code, code);
        assert.equal(h.agentCalls.length, 0);

        h.fake.enqueue(privateText(code, "stranger-1", "Người lạ", "m-stranger-code"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 3, "stranger code");
        status = (await h.api("/operator/status")).body;
        assert.equal(status.owner, null);
        assert.equal(status.pendingOwner.userId, "stranger-1");
        assert.equal(status.pairing, null);
        assert.equal(h.agentCalls.length, 0);

        const rejected = await h.api("/operator/pairing/reject", {
            method: "POST",
            body: { candidateId: status.pendingOwner.candidateId },
        });
        assert.equal(rejected.status, 200);
        assert.equal(rejected.body.pendingOwner, null);
        assert.equal(rejected.body.owner, null);

        h.fake.enqueue(privateText(code, "stranger-1", "Người lạ", "m-stranger-reuse"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 4, "reused code");
        status = (await h.api("/operator/status")).body;
        assert.equal(status.owner, null);
        assert.equal(status.pendingOwner, null);
        assert.equal(h.agentCalls.length, 0);
        assert.equal(h.fake.callsFor("sendMessage").length, 0);
    } finally {
        await h.stop();
    }
});

test("pairing uses a single private code, requires explicit confirmation, and only then admits the owner", async () => {
    const h = await startHarness();
    try {
        await h.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        assert.equal((await h.api("/operator/polling/start", { method: "POST" })).status, 200);

        const created = await h.api("/operator/pairing/start", { method: "POST" });
        assert.equal(created.status, 200);
        const code: string = created.body.pairing.code;
        assert.match(code, /^[A-Z0-9]{8}$/);
        assert.equal(created.body.pairing.expiresAt > Date.now(), true);

        h.fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-code-1"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 1, "code processing");
        let status = (await h.api("/operator/status")).body;
        assert.equal(status.owner, null);
        assert.equal(status.pairing, null);
        assert.equal(status.pendingOwner.userId, OWNER_ID);
        assert.equal(status.pendingOwner.displayName, "Anh Tuấn");
        assert.equal(status.pendingOwner.chatId, OWNER_ID);
        assert.equal(h.agentCalls.length, 0);
        assert.equal(h.fake.callsFor("sendMessage").length, 0);

        h.fake.enqueue(privateText("chưa xác nhận", OWNER_ID, "Anh Tuấn", "m-unconfirmed"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 2, "unconfirmed message");
        assert.equal((await h.api("/operator/status")).body.owner, null);
        assert.equal(h.agentCalls.length, 0);

        const candidateId: string = status.pendingOwner.candidateId;
        const mismatch = await h.api("/operator/pairing/confirm", {
            method: "POST",
            body: { candidateId, userId: "someone-else" },
        });
        assert.equal(mismatch.status, 409);
        assert.equal(mismatch.body.error, "identity_mismatch");
        assert.equal((await h.api("/operator/status")).body.owner, null);
        assert.equal(h.agentCalls.length, 0);

        const missing = await h.api("/operator/pairing/confirm", { method: "POST", body: { candidateId } });
        assert.equal(missing.status, 400);
        assert.equal(missing.body.error, "confirmation_required");

        const confirmed = await h.api("/operator/pairing/confirm", {
            method: "POST",
            body: { candidateId, userId: OWNER_ID },
        });
        assert.equal(confirmed.status, 200);
        assert.equal(confirmed.body.owner.userId, OWNER_ID);
        assert.equal(confirmed.body.owner.displayName, "Anh Tuấn");
        assert.equal(confirmed.body.owner.chatId, OWNER_ID);
        assert.equal(confirmed.body.pendingOwner, null);
        assert.equal(h.agentCalls.length, 0);

        h.fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-reused-code"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 3, "reused code");
        assert.equal((await h.api("/operator/status")).body.owner.userId, OWNER_ID);
        assert.equal(h.agentCalls.length, 0);

        h.fake.enqueue(privateText("xin chào", OWNER_ID, "Anh Tuấn", "m-owner-hello"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 4, "owner message");
        assert.equal(h.agentCalls.length, 1);
        assert.equal(h.agentCalls[0]!.text, "xin chào");
        assert.equal(h.agentCalls[0]!.from.id, OWNER_ID);
        assert.equal(h.agentCalls[0]!.chat.type, "PRIVATE");
        assert.equal(h.agentCalls[0]!.messageId, "m-owner-hello");

        h.fake.enqueue(privateText("giả danh", "stranger-2", "Anh Tuấn", "m-impostor"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 5, "impostor message");
        assert.equal((await h.api("/operator/status")).body.owner.userId, OWNER_ID);
        assert.equal(h.agentCalls.length, 1);

        h.fake.enqueue(groupText("hello group", OWNER_ID, "group-1"));
        await waitFor(async () => (await h.api("/operator/status")).body.polling.processedUpdates >= 6, "group message");
        assert.equal(h.agentCalls.length, 1);

        const serializedLogs = JSON.stringify(h.logs);
        assert.equal(serializedLogs.includes(TOKEN), false);
        assert.equal(serializedLogs.includes(code), false);
        assert.equal(serializedLogs.includes("xin chào"), false);
    } finally {
        await h.stop();
    }
});

test("native Enconvo adapters keep token and state protected and confirm identity only through Alert confirm", async () => {
    const h = await startHarness();
    try {
        await h.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        const rawTokenPreference = h.enconvo.preferences["zalo_bot|zalo_bot"]?.bot_token;
        assert.equal(typeof rawTokenPreference, "string");
        assert.equal((rawTokenPreference as string).startsWith("enc:"), true);
        assert.equal(JSON.stringify(h.enconvo.preferences).includes(TOKEN), false);

        assert.equal((await h.api("/operator/polling/start", { method: "POST" })).status, 200);
        const code: string = (await h.api("/operator/pairing/start", { method: "POST" })).body.pairing.code;
        h.fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-alert-code"));
        await waitFor(async () => (await h.api("/operator/status")).body.pendingOwner !== null, "pending candidate for alert");

        h.enconvo.alertAction = "cancel";
        // The owner reads the dialog for 5 s, then presses Hủy.
        let clock = 0;
        const slowAlert = {
            show: async (params: Parameters<typeof h.enconvo.Alert.show>[0]) => {
                clock += 5000;
                return h.enconvo.Alert.show(params);
            },
        };
        const cancelled = await confirmPendingOwnerInEnconvo(h.app, slowAlert, { now: () => clock });
        assert.equal(cancelled.confirmed, false);
        assert.equal(cancelled.action, "cancel");
        assert.equal(cancelled.error, undefined);
        assert.equal((await h.api("/operator/status")).body.owner, null);
        assert.equal(h.enconvo.alertCalls.length, 1);
        assert.equal(h.enconvo.alertCalls[0]!.message.includes("Anh Tuấn"), true);
        assert.equal(h.enconvo.alertCalls[0]!.message.includes(OWNER_ID), true);
        assert.equal(h.enconvo.alertCalls[0]!.message.includes(code), false);
        assert.equal(h.enconvo.alertCalls[0]!.message.includes(TOKEN), false);

        // Headless Enconvo with no browser tab answers "cancel" at once: the dialog was never shown.
        const unavailable = await confirmPendingOwnerInEnconvo(h.app, h.enconvo.Alert, { now: () => clock });
        assert.equal(unavailable.confirmed, false);
        assert.equal(unavailable.action, "none");
        assert.equal(unavailable.error, "confirmation_unavailable");
        assert.equal((await h.api("/operator/status")).body.owner, null);
        assert.equal((await h.api("/operator/status")).body.pendingOwner?.userId, OWNER_ID);

        h.enconvo.alertAction = "confirm";
        const confirmed = await confirmPendingOwnerInEnconvo(h.app, h.enconvo.Alert);
        assert.equal(confirmed.confirmed, true);
        assert.equal(confirmed.action, "confirm");
        assert.equal(confirmed.status?.owner?.userId, OWNER_ID);
        assert.equal(h.enconvo.alertCalls.length, 3);

        const rawState = h.enconvo.kv["zalo_bot:state"];
        assert.equal(typeof rawState, "string");
        assert.equal(rawState!.startsWith("enc:"), true);
        assert.equal((await h.enconvo.EncryptUtils.decrypt(rawState!)).includes(OWNER_ID), true);
        assert.equal(JSON.stringify(h.enconvo.kv).includes(TOKEN), false);
        assert.equal(JSON.stringify(h.enconvo.kv).includes(code), false);
        assert.equal(JSON.stringify(h.enconvo.kv).includes(OWNER_ID), false);
        assert.equal(h.agentCalls.length, 0);
    } finally {
        await h.stop();
    }
});

test("owner and protected token survive restart, poll errors are redacted, and disconnect clears both", async () => {
    const fake = new FakeZalo();
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-pairing-restart-"));
    const first = await startHarness({ fake, enconvo, dataDir });
    let second: Harness | null = null;
    let third: Harness | null = null;
    try {
        await first.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        await first.api("/operator/polling/start", { method: "POST" });
        const code: string = (await first.api("/operator/pairing/start", { method: "POST" })).body.pairing.code;
        fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-persist-code"));
        await waitFor(async () => (await first.api("/operator/status")).body.pendingOwner !== null, "pending candidate");
        const candidateId = (await first.api("/operator/status")).body.pendingOwner.candidateId;
        const confirmed = await first.api("/operator/pairing/confirm", {
            method: "POST",
            body: { candidateId, userId: OWNER_ID },
        });
        assert.equal(confirmed.status, 200);
        await first.stop();

        second = await startHarness({ fake, enconvo, dataDir });
        let status = (await second.api("/operator/status")).body;
        assert.equal(status.bot.id, BOT_ID);
        assert.equal(status.tokenConfigured, true);
        assert.equal(status.owner.userId, OWNER_ID);
        assert.equal(status.owner.chatId, OWNER_ID);
        assert.equal(status.polling.running, false);
        assert.equal(JSON.stringify(status).includes(TOKEN), false);

        const resumed = await second.api("/operator/polling/start", { method: "POST" });
        assert.equal(resumed.status, 200);
        await waitFor(() => fake.callsFor("getUpdates").some((call) => call.token === TOKEN), "persisted token polling");
        fake.getUpdatesError = `bad request for bot${TOKEN}`;
        await waitFor(async () => (await second!.api("/operator/status")).body.polling.lastError !== null, "redacted poll error");
        status = (await second.api("/operator/status")).body;
        assert.equal(String(status.polling.lastError).includes(TOKEN), false);
        assert.equal(JSON.stringify(second.logs).includes(TOKEN), false);
        fake.getUpdatesError = null;

        const disconnected = await second.api("/operator/disconnect", { method: "POST" });
        assert.equal(disconnected.status, 200);
        assert.equal(disconnected.body.tokenConfigured, false);
        assert.equal(disconnected.body.bot, null);
        assert.equal(disconnected.body.owner, null);
        assert.equal(disconnected.body.polling.running, false);
        assert.equal(JSON.stringify(disconnected.body).includes(TOKEN), false);
        assert.equal(JSON.stringify(second.logs).includes(TOKEN), false);
        assert.equal(JSON.stringify(second.logs).includes(code), false);
        await second.stop();
        second = null;

        third = await startHarness({ fake, enconvo, dataDir });
        status = (await third.api("/operator/status")).body;
        assert.equal(status.tokenConfigured, false);
        assert.equal(status.bot, null);
        assert.equal(status.owner, null);
        const refused = await third.api("/operator/polling/start", { method: "POST" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, "token_not_configured");
    } finally {
        if (third) await third.stop();
        if (second) await second.stop();
        await first.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("host startup lifecycle restores polling after restart and refuses webhook conflicts without replacing them", async () => {
    const fake = new FakeZalo();
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-pairing-lifecycle-"));
    const first = await startHarness({ fake, enconvo, dataDir });
    let second: Harness | null = null;
    try {
        await first.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        assert.equal((await first.api("/operator/polling/start", { method: "POST" })).status, 200);
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "first listener before restart");
        await first.stop();
        const beforeRestartCalls = fake.callsFor("getUpdates").length;

        second = await startHarness({ fake, enconvo, dataDir });
        assert.equal((await second.api("/operator/status")).body.polling.running, false);

        fake.webhookUrl = "https://existing.example.test/hook";
        const blockedResponse = await restorePollingOnHostStartup(second.app);
        assert.equal(blockedResponse.status, 409);
        const blocked = (await blockedResponse.json()) as any;
        assert.equal(blocked.error, "webhook_conflict");
        assert.equal(blocked.restored, false);
        assert.equal(blocked.status.polling.running, false);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.webhookUrl, "https://existing.example.test/hook");
        assert.equal(fake.callsFor("getUpdates").length, beforeRestartCalls);

        fake.webhookUrl = "";
        const restoredResponse = await restorePollingOnHostStartup(second.app);
        assert.equal(restoredResponse.status, 200);
        const restored = (await restoredResponse.json()) as any;
        assert.equal(restored.restored, true);
        assert.equal(restored.status.polling.running, true);
        assert.equal(restored.status.polling.conflict, null);
        await waitFor(() => fake.callsFor("getUpdates").length > beforeRestartCalls, "restored listener polling");
    } finally {
        if (second) await second.stop();
        await first.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("a second listener for the same bot is refused until the first stops", async () => {
    const fake = new FakeZalo();
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-pairing-test-"));
    const first = await startHarness({ fake, enconvo, dataDir });
    let second: Harness | null = null;
    try {
        await first.api("/operator/token", { method: "POST", body: { token: TOKEN } });
        const started = await first.api("/operator/polling/start", { method: "POST" });
        assert.equal(started.status, 200);
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "first listener polling");

        second = await startHarness({ fake, enconvo, dataDir });
        const refused = await second.api("/operator/polling/start", { method: "POST" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, "listener_conflict");
        assert.equal(refused.body.status.polling.running, false);
        assert.equal(refused.body.status.polling.conflict, "listener");
        assert.equal(fake.callsFor("getWebhookInfo").length, 1);

        const stopped = await first.api("/operator/polling/stop", { method: "POST" });
        assert.equal(stopped.status, 200);
        const acquired = await second.api("/operator/polling/start", { method: "POST" });
        assert.equal(acquired.status, 200);
        assert.equal(acquired.body.polling.running, true);
        assert.equal(acquired.body.polling.conflict, null);
    } finally {
        if (second) await second.stop();
        await first.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
