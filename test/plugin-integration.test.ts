import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import confirmOwnerRoute from "../src/api/confirm_owner.ts";
import onApiServerStartedRoute from "../src/api/on_api_server_started.ts";
import operatorRoute from "../src/api/operator.ts";
import {
    createZaloBotPluginRuntime,
    setZaloBotPluginRuntime,
    type ZaloBotPluginRuntime,
} from "../src/plugin/runtime.ts";
import type { LogEntry, NormalizedInboundMessage } from "../src/pairing/index.ts";

const TOKEN = "secret-bot-token-integration-42";
const OWNER_ID = "owner-user-1";
const BOT_ID = "bot-id-integration";

type RecordedCall = { method: string; token: string; body: any };

/** Local HTTP double for the official Zalo Bot Platform API. */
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
            const body = rawBody ? JSON.parse(rawBody) : {};
            const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? "");
            if (!match) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "not found" }));
                return;
            }
            const token = decodeURIComponent(match[1]!);
            const method = match[2]!;
            this.calls.push({ method, token, body });
            const send = (value: unknown) => {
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
                        account_name: "bot.IntegrationOwner",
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

/** In-memory Enconvo native SDK double matching the injected adapters. */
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
            config[params.keys[params.keys.length - 1]!] = value;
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
    runtime: ZaloBotPluginRuntime;
    fake: FakeZalo;
    enconvo: FakeEnconvoNative;
    dataDir: string;
    agentCalls: NormalizedInboundMessage[];
    logs: LogEntry[];
    install: () => void;
    call: (params: Record<string, unknown>) => Promise<{ status: number; body: any; headers: Headers }>;
    startup: () => Promise<{ status: number; body: any }>;
    confirmOwner: () => Promise<{ status: number; body: any }>;
    stop: () => Promise<void>;
};

async function startPluginHarness(options: {
    fake: FakeZalo;
    enconvo: FakeEnconvoNative;
    dataDir?: string;
}): Promise<Harness> {
    const dataDir = options.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "zalo-plugin-integration-"));
    const agentCalls: NormalizedInboundMessage[] = [];
    const logs: LogEntry[] = [];
    const runtime = await createZaloBotPluginRuntime({
        native: options.enconvo,
        zaloBaseUrl: options.fake.url,
        dataDir,
        logger: (entry) => logs.push(entry),
        onAuthorizedMessage: async (message) => {
            agentCalls.push(message);
        },
        pollTimeoutSeconds: 1,
        retryDelayMs: 10,
        idleDelayMs: 10,
        pairingCodeTtlMs: 60_000,
    });
    const install = () => setZaloBotPluginRuntime(runtime);
    install();
    const read = async (response: Response) => {
        const text = await response.text();
        return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
    };
    const call: Harness["call"] = async (params) => {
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
    const startup: Harness["startup"] = async () => {
        install();
        const response = await onApiServerStartedRoute(
            new Request("http://enconvo.local/api/zalo_bot/on_api_server_started", { method: "POST" }),
        );
        const { status, body } = await read(response);
        return { status, body };
    };
    const confirmOwner: Harness["confirmOwner"] = async () => {
        install();
        const response = await confirmOwnerRoute(
            new Request("http://enconvo.local/api/zalo_bot/confirm_owner", { method: "POST" }),
        );
        const { status, body } = await read(response);
        return { status, body };
    };
    return {
        runtime,
        fake: options.fake,
        enconvo: options.enconvo,
        dataDir,
        agentCalls,
        logs,
        install,
        call,
        startup,
        confirmOwner,
        stop: async () => {
            setZaloBotPluginRuntime(null);
            await runtime.close();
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

function privateText(text: string, fromId: string, displayName = "Anh Tuấn", messageId = `m-${Math.random()}`) {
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
            from: { id: fromId, display_name: "Anh Tuấn", is_bot: false },
            chat: { id: chatId, chat_type: "GROUP" },
            text,
        },
    };
}

async function withHarness(
    run: (context: { harness: Harness; fake: FakeZalo; enconvo: FakeEnconvoNative; dataDir: string }) => Promise<void>,
): Promise<void> {
    const fake = new FakeZalo();
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-plugin-integration-"));
    const harness = await startPluginHarness({ fake, enconvo, dataDir });
    try {
        await run({ harness, fake, enconvo, dataDir });
    } finally {
        await harness.stop().catch(() => {});
        setZaloBotPluginRuntime(null);
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
}

test("plugin manifest connects the protected bot_token preference, private routes and startup hook", () => {
    const root = path.resolve(import.meta.dirname, "..");
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
        commands: Array<{ name: string; preferences?: Array<{ name: string; type: string }> }>;
        lifecycle?: Record<string, { type?: string; path?: string }>;
        scripts: Record<string, string>;
    };
    const command = manifest.commands.find((item) => item.name === "zalo_bot");
    assert.ok(command, "zalo_bot command owns the zalo_bot|zalo_bot preference key");
    const tokenPreference = command.preferences?.find((preference) => preference.name === "bot_token");
    assert.equal(tokenPreference?.type, "password");
    assert.equal(manifest.lifecycle?.onApiServerStarted?.type, "api");
    assert.equal(manifest.lifecycle?.onApiServerStarted?.path, "zalo_bot/on_api_server_started");
    assert.match(manifest.scripts.test ?? "", /test\/\*\.test\.ts/);
    assert.match(manifest.scripts.test ?? "", /test\/compatibility\/\*\.test\.ts/);

    const privateRoutes = ["src/api/operator.ts", "src/api/on_api_server_started.ts", "src/api/confirm_owner.ts"];
    for (const routeFile of privateRoutes) {
        const source = fs.readFileSync(path.join(root, routeFile), "utf8");
        assert.match(source, /@private/, `${routeFile} must be a private Local API route`);
        assert.equal(source.includes("startOperatorServer"), false, `${routeFile} must not start a separate service`);
    }
});

test("plugin Local API stores the token in protected settings and refuses invalid tokens without leaks", async () => {
    await withHarness(async ({ harness, fake, enconvo }) => {
        const badToken = "wrong-integration-token-999";
        const refused = await harness.call({ action: "token", token: badToken });
        assert.equal(refused.status, 502);
        assert.equal(refused.body.error, "token_verification_failed");
        assert.equal(JSON.stringify(refused.body).includes(badToken), false);
        assert.equal(JSON.stringify(harness.logs).includes(badToken), false);
        assert.equal((await harness.call({ action: "status" })).body.tokenConfigured, false);

        const configured = await harness.call({ action: "token", token: TOKEN });
        assert.equal(configured.status, 200);
        assert.equal(configured.headers.get("cache-control"), "no-store");
        assert.equal(configured.body.tokenConfigured, true);
        assert.equal(configured.body.bot.id, BOT_ID);
        assert.equal(configured.body.bot.accountName, "bot.IntegrationOwner");
        assert.equal(JSON.stringify(configured.body).includes(TOKEN), false);

        const rawPreference = enconvo.preferences["zalo_bot|zalo_bot"]?.bot_token;
        assert.equal(typeof rawPreference, "string");
        assert.equal((rawPreference as string).startsWith("enc:"), true);
        assert.equal(JSON.stringify(enconvo.preferences).includes(TOKEN), false);
        assert.equal(JSON.stringify(harness.logs).includes(TOKEN), false);

        const status = await harness.call({ action: "status" });
        assert.equal(status.status, 200);
        assert.equal(status.body.bot.id, BOT_ID);
        assert.equal(status.body.tokenConfigured, true);
        assert.equal(status.body.owner, null);
        assert.equal((await harness.call({ action: "not-an-action" })).status, 400);
        assert.equal(fake.callsFor("sendMessage").length, 0);
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
    });
});

test("plugin detects webhook and listener conflicts without replacing the webhook or running two listeners", async () => {
    await withHarness(async ({ harness, fake, enconvo, dataDir }) => {
        await harness.call({ action: "token", token: TOKEN });
        fake.webhookUrl = "https://existing.example.test/hook";

        const blocked = await harness.call({ action: "polling/start" });
        assert.equal(blocked.status, 409);
        assert.equal(blocked.body.error, "webhook_conflict");
        assert.equal(blocked.body.status.polling.running, false);
        assert.equal(blocked.body.status.polling.conflict, "webhook");
        assert.equal(fake.callsFor("getUpdates").length, 0);
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
        assert.equal(fake.webhookUrl, "https://existing.example.test/hook");

        fake.webhookUrl = "";
        const started = await harness.call({ action: "polling/start" });
        assert.equal(started.status, 200);
        assert.equal(started.body.polling.running, true);
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "first listener polling");

        const second = await startPluginHarness({ fake, enconvo, dataDir });
        let firstStopped = false;
        try {
            const webhookChecksBefore = fake.callsFor("getWebhookInfo").length;
            const listenerBlocked = await second.call({ action: "polling/start" });
            assert.equal(listenerBlocked.status, 409);
            assert.equal(listenerBlocked.body.error, "listener_conflict");
            assert.equal(listenerBlocked.body.status.polling.running, false);
            assert.equal(listenerBlocked.body.status.polling.conflict, "listener");
            assert.equal(fake.callsFor("getWebhookInfo").length, webhookChecksBefore);

            const stopped = await harness.call({ action: "polling/stop" });
            assert.equal(stopped.status, 200);
            assert.equal(stopped.body.polling.running, false);
            firstStopped = true;

            const acquired = await second.call({ action: "polling/start" });
            assert.equal(acquired.status, 200);
            assert.equal(acquired.body.polling.running, true);
            assert.equal(acquired.body.polling.conflict, null);
            await second.call({ action: "polling/stop" });
        } finally {
            await second.stop();
            if (!firstStopped) await harness.call({ action: "polling/stop" });
        }
    });
});

test("plugin pairing uses a single private code, explicit Enconvo confirmation and rejects impostors, groups and reused codes", async () => {
    await withHarness(async ({ harness, fake, enconvo }) => {
        await harness.call({ action: "token", token: TOKEN });
        assert.equal((await harness.call({ action: "polling/start" })).status, 200);
        const created = await harness.call({ action: "pairing/start" });
        assert.equal(created.status, 200);
        const code: string = created.body.pairing.code;
        assert.match(code, /^[A-Z0-9]{8}$/);

        fake.enqueue(groupText(code, OWNER_ID, "group-1"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 1, "group attempt");
        let status = (await harness.call({ action: "status" })).body;
        assert.equal(status.owner, null);
        assert.equal(status.pendingOwner, null);
        assert.equal(status.pairing.code, code);
        assert.equal(harness.agentCalls.length, 0);

        fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-code"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 2, "private code");
        status = (await harness.call({ action: "status" })).body;
        assert.equal(status.owner, null);
        assert.equal(status.pairing, null);
        assert.equal(status.pendingOwner.userId, OWNER_ID);
        assert.equal(harness.agentCalls.length, 0);

        fake.enqueue(privateText("chưa xác nhận", OWNER_ID, "Anh Tuấn", "m-unconfirmed"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 3, "unconfirmed sender");
        assert.equal((await harness.call({ action: "status" })).body.owner, null);
        assert.equal(harness.agentCalls.length, 0);

        fake.enqueue(privateText(code, "impostor-1", "Anh Tuấn", "m-impostor-code"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 4, "impostor with code");
        assert.equal((await harness.call({ action: "status" })).body.owner, null);
        assert.equal(harness.agentCalls.length, 0);

        const candidateId: string = status.pendingOwner.candidateId;
        const mismatch = await harness.call({
            action: "pairing/confirm",
            candidateId,
            userId: "someone-else",
        });
        assert.equal(mismatch.status, 409);
        assert.equal(mismatch.body.error, "identity_mismatch");
        assert.equal((await harness.call({ action: "status" })).body.owner, null);
        assert.equal(harness.agentCalls.length, 0);

        enconvo.alertAction = "cancel";
        // The fake dialog answers "cancel" at once, as headless Enconvo does with no browser tab (#41).
        const cancelled = await harness.confirmOwner();
        assert.equal(cancelled.status, 409);
        assert.equal(cancelled.body.confirmed, false);
        assert.equal(cancelled.body.action, "none");
        assert.equal(cancelled.body.error, "confirmation_unavailable");
        assert.equal((await harness.call({ action: "status" })).body.owner, null);
        assert.equal(enconvo.alertCalls.length, 1);
        assert.equal(enconvo.alertCalls[0]!.message.includes("Anh Tuấn"), true);
        assert.equal(enconvo.alertCalls[0]!.message.includes(OWNER_ID), true);
        assert.equal(enconvo.alertCalls[0]!.message.includes(code), false);
        assert.equal(enconvo.alertCalls[0]!.message.includes(TOKEN), false);

        enconvo.alertAction = "confirm";
        const confirmed = await harness.confirmOwner();
        assert.equal(confirmed.status, 200);
        assert.equal(confirmed.body.confirmed, true);
        assert.equal(confirmed.body.action, "confirm");
        assert.equal(confirmed.body.status.owner.userId, OWNER_ID);
        assert.equal(confirmed.body.status.pendingOwner, null);
        assert.equal(enconvo.alertCalls.length, 2);
        assert.equal(harness.agentCalls.length, 0);

        fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-reused-code"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 5, "reused code");
        assert.equal(harness.agentCalls.length, 0);

        fake.enqueue(privateText("xin chào", OWNER_ID, "Anh Tuấn", "m-owner"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 6, "owner message");
        assert.equal(harness.agentCalls.length, 1);
        assert.equal(harness.agentCalls[0]!.text, "xin chào");
        assert.equal(harness.agentCalls[0]!.from.id, OWNER_ID);

        fake.enqueue(privateText("giả danh", "impostor-2", "Anh Tuấn", "m-impostor-owner"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 7, "impostor after pairing");
        assert.equal(harness.agentCalls.length, 1);

        fake.enqueue(groupText("hello group", OWNER_ID, "group-1"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 8, "group after pairing");
        assert.equal(harness.agentCalls.length, 1);

        const rawState = enconvo.kv["zalo_bot:state"];
        assert.equal(typeof rawState, "string");
        assert.equal(rawState!.startsWith("enc:"), true);
        assert.equal(rawState!.includes(TOKEN), false);
        assert.equal(rawState!.includes(OWNER_ID), false);
        assert.equal(rawState!.includes(code), false);
        assert.equal(JSON.stringify(enconvo.kv).includes(TOKEN), false);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(TOKEN), false);
        assert.equal(logs.includes(code), false);
        assert.equal(logs.includes("xin chào"), false);
        assert.equal(fake.callsFor("sendMessage").length, 0);
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
    });
});

test("startup lifecycle hook restores polling after restart and refuses a conflicting webhook without replacing it", async () => {
    const fake = new FakeZalo();
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-plugin-restart-"));
    const first = await startPluginHarness({ fake, enconvo, dataDir });
    let second: Harness | null = null;
    try {
        await first.call({ action: "token", token: TOKEN });
        assert.equal((await first.call({ action: "polling/start" })).status, 200);
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "initial polling");
        await first.stop();
        const callsBeforeRestart = fake.callsFor("getUpdates").length;

        second = await startPluginHarness({ fake, enconvo, dataDir });
        assert.equal((await second.call({ action: "status" })).body.polling.running, false);

        fake.webhookUrl = "https://existing.example.test/hook";
        const blocked = await second.startup();
        assert.equal(blocked.status, 409);
        assert.equal(blocked.body.error, "webhook_conflict");
        assert.equal(blocked.body.restored, false);
        assert.equal(blocked.body.status.polling.running, false);
        assert.equal(blocked.body.status.polling.conflict, "webhook");
        assert.equal(fake.callsFor("getUpdates").length, callsBeforeRestart);
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
        assert.equal(fake.webhookUrl, "https://existing.example.test/hook");

        fake.webhookUrl = "";
        const restored = await second.startup();
        assert.equal(restored.status, 200);
        assert.equal(restored.body.restored, true);
        assert.equal(restored.body.status.polling.running, true);
        assert.equal(restored.body.status.polling.conflict, null);
        await waitFor(() => fake.callsFor("getUpdates").length > callsBeforeRestart, "restored polling");

        const again = await second.startup();
        assert.equal(again.status, 200);
        assert.equal(again.body.restored, true);
        assert.equal(again.body.status.polling.running, true);
        assert.equal(JSON.stringify(second.logs).includes(TOKEN), false);
        await second.call({ action: "polling/stop" });
    } finally {
        if (second) await second.stop().catch(() => {});
        await first.stop().catch(() => {});
        setZaloBotPluginRuntime(null);
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("disconnect through the plugin stops polling and clears protected token, owner and derived state", async () => {
    await withHarness(async ({ harness, fake, enconvo }) => {
        await harness.call({ action: "token", token: TOKEN });
        assert.equal((await harness.call({ action: "polling/start" })).status, 200);
        const code: string = (await harness.call({ action: "pairing/start" })).body.pairing.code;
        fake.enqueue(privateText(code, OWNER_ID, "Anh Tuấn", "m-code-disconnect"));
        await waitFor(async () => (await harness.call({ action: "status" })).body.pendingOwner !== null, "pending owner");
        enconvo.alertAction = "confirm";
        const confirmed = await harness.confirmOwner();
        assert.equal(confirmed.body.confirmed, true);
        assert.equal(confirmed.body.status.owner.userId, OWNER_ID);

        const disconnected = await harness.call({ action: "disconnect" });
        assert.equal(disconnected.status, 200);
        assert.equal(disconnected.body.tokenConfigured, false);
        assert.equal(disconnected.body.bot, null);
        assert.equal(disconnected.body.owner, null);
        assert.equal(disconnected.body.pendingOwner, null);
        assert.equal(disconnected.body.pairing, null);
        assert.equal(disconnected.body.polling.running, false);
        assert.equal(JSON.stringify(disconnected.body).includes(TOKEN), false);
        assert.equal(JSON.stringify(disconnected.body).includes(code), false);
        assert.equal(JSON.stringify(harness.logs).includes(TOKEN), false);
        assert.equal(JSON.stringify(harness.logs).includes(code), false);
        assert.equal(enconvo.preferences["zalo_bot|zalo_bot"]?.bot_token, undefined);
        assert.equal(JSON.stringify(enconvo.preferences).includes(TOKEN), false);
        const state = JSON.parse(await enconvo.EncryptUtils.decrypt(enconvo.kv["zalo_bot:state"]!));
        assert.equal(state.owner, null);
        assert.equal(state.bot, null);
        assert.equal(state.pollingDesired, false);
        assert.equal(JSON.stringify(state).includes(TOKEN), false);

        const pollCalls = fake.callsFor("getUpdates").length;
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("getUpdates").length, pollCalls);
        const refused = await harness.call({ action: "polling/start" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, "token_not_configured");
    });
});
