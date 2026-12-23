/*
 * Isolated runner for the SDK route-context checks.
 *
 * It reproduces the Enconvo local API worker (workerData.callId and parentPort)
 * and loads route bundles through the installed @enconvo/api Router, which runs
 * route files with vm.runInThisContext. Only the Zalo HTTP service and the
 * host native-channel replies are local doubles; the plugin bundle and the
 * installed SDK are real.
 */
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { Worker } = require("node:worker_threads");

const TOKEN = "secret-bot-token-sdk-context-7f3a";
const BAD_TOKEN = "wrong-bot-token-sdk-context-9d1c";
const OWNER_ID = "owner-sdk-context-1";
const OWNER_NAME = "Anh Tuấn SDK";
const BOT_ID = "bot-sdk-context";
const TOKEN_A = "secret-bot-token-sdk-multi-a-5a6b";
const TOKEN_B = "secret-bot-token-sdk-multi-b-7c8d";
const BOT_A = "bot-sdk-multi-a";
const BOT_B = "bot-sdk-multi-b";
const DYNAMIC_KEY_B = "bot_token:" + crypto.createHash("sha256").update(BOT_B).digest("hex").slice(0, 32);

const TEST_SEAL_KEY = crypto.createHash("sha256").update("sdk-context-seal-test-key").digest();
const TEST_SEAL_IV = crypto.createHash("sha256").update("sdk-context-seal-iv").digest().subarray(0, 12);

function seal(text) {
    const cipher = crypto.createCipheriv("aes-256-gcm", TEST_SEAL_KEY, TEST_SEAL_IV);
    const ciphertext = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return "enc2:" + Buffer.concat([tag, ciphertext]).toString("hex");
}

function unseal(value) {
    if (typeof value !== "string" || !value.startsWith("enc2:")) return null;
    const raw = Buffer.from(value.slice(5), "hex");
    if (raw.length < 16) return null;
    try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", TEST_SEAL_KEY, TEST_SEAL_IV);
        decipher.setAuthTag(raw.subarray(0, 16));
        return Buffer.concat([decipher.update(raw.subarray(16)), decipher.final()]).toString("utf8");
    } catch {
        return null;
    }
}

class FakeZalo {
    constructor() {
        this.server = null;
        this.url = "";
        this.validToken = TOKEN;
        this.webhookUrl = "";
        this.updates = [];
        this.calls = [];
    }

    async start() {
        this.server = http.createServer(async (req, res) => {
            const chunks = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = raw ? JSON.parse(raw) : {};
            const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? "");
            if (!match) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "not found" }));
                return;
            }
            const token = decodeURIComponent(match[1] ?? "");
            const method = match[2] ?? "";
            this.calls.push({ method, body });
            const send = (value) => {
                if (res.destroyed || res.writableEnded) return;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(value));
            };
            if (method === "getMe") {
                if (token !== this.validToken) {
                    send({ ok: false, error: "invalid token" });
                    return;
                }
                send({
                    ok: true,
                    result: {
                        id: BOT_ID,
                        account_name: "bot.SdkContext",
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
                if (this.updates.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
                if (this.updates.length > 0) send({ ok: true, result: this.updates.shift() });
                else send({ ok: true, result: null });
                return;
            }
            send({ ok: true, result: {} });
        });
        await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        const address = this.server.address();
        if (!address || typeof address === "string") throw new Error("fake Zalo did not bind");
        this.url = `http://127.0.0.1:${address.port}`;
    }

    enqueue(update) {
        this.updates.push(update);
    }

    callsFor(method) {
        return this.calls.filter((call) => call.method === method);
    }

    async close() {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise((resolve) => this.server.close(() => resolve()));
        this.server = null;
    }
}

function privateText(text, fromId, displayName, messageId) {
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

function groupText(text, fromId, chatId) {
    return {
        event_name: "message.text.received",
        message: {
            message_id: `m-${crypto.randomUUID()}`,
            date: Date.now(),
            message_type: "CHAT_TEXT",
            from: { id: fromId, display_name: "Anh Tuấn SDK", is_bot: false },
            chat: { id: chatId, chat_type: "GROUP" },
            text,
        },
    };
}

function createNativeDouble(kvFile) {
    let kv = {};
    if (kvFile && fs.existsSync(kvFile)) {
        kv = JSON.parse(fs.readFileSync(kvFile, "utf8"));
    }
    const state = {
        alertAction: "cancel",
        alerts: [],
        calls: { encrypt: 0, decrypt: 0, getKV: 0, setKV: 0, showAlert: 0, sealRequested: 0 },
        unexpected: [],
    };
    const persist = () => {
        if (kvFile) fs.writeFileSync(kvFile, JSON.stringify(kv), { mode: 0o600 });
    };
    const attach = (worker) => {
        worker.on("message", (message) => {
            if (!message || message.type !== "request") return;
            const payloads = {};
            if (message.method === "encrypt") {
                state.calls.encrypt += 1;
                if (message.payloads && message.payloads.seal === true) state.calls.sealRequested += 1;
                payloads.data = seal(String(message.payloads?.text ?? ""));
            } else if (message.method === "decrypt") {
                state.calls.decrypt += 1;
                const plain = unseal(message.payloads?.text);
                if (plain === null) payloads.unreadable = "not_allowed";
                else payloads.data = plain;
            } else if (message.method === "getKV") {
                state.calls.getKV += 1;
                const value = kv[message.payloads?.key];
                payloads.data = value === undefined ? null : value;
            } else if (message.method === "setKV") {
                state.calls.setKV += 1;
                kv[message.payloads?.key] = message.payloads?.value;
                persist();
            } else if (message.method === "showAlert") {
                state.calls.showAlert += 1;
                state.alerts.push({
                    title: String(message.payloads?.title ?? ""),
                    message: String(message.payloads?.message ?? ""),
                });
                payloads.action = state.alertAction;
            } else {
                state.unexpected.push(String(message.method ?? "unknown"));
            }
            worker.postMessage({
                stateId: message.stateId,
                callId: message.callId,
                requestId: message.requestId,
                sendId: message.sendId,
                method: message.method,
                type: "response",
                payloads,
            });
        });
    };
    return { attach, state };
}

function localServerWorkerData() {
    return {
        method: "start",
        callId: "api|local_server",
        requestId: "sdk-context-request",
        sendId: "",
        stateId: "",
        payloads: {
            runType: "api",
            env: {
                extensionName: "api",
                commandName: "local_server",
                commandType: "service",
                commandMode: "no-view",
            },
        },
    };
}

function spawnRouteWorker(sdkPath, native, fakeZaloUrl) {
    process.env.ENCONVO_FAKE_ZALO_URL = fakeZaloUrl;
    const workerCode = `
const { parentPort, workerData } = require("node:worker_threads");
const sdk = require(${JSON.stringify(sdkPath)});
const realFetch = globalThis.fetch;
const fakeBase = process.env.ENCONVO_FAKE_ZALO_URL;
globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input && input.url;
    if (typeof url === "string" && url.startsWith("https://bot-api.zaloplatforms.com")) {
        return realFetch(url.replace("https://bot-api.zaloplatforms.com", fakeBase), init);
    }
    return Promise.reject(new Error("blocked network call in isolated SDK context test"));
};
async function runRoute(routeDir, body) {
    const extensionName = "zalo_bot";
    const payload = { extensionName, commandName: routeDir, ...body, runType: "api", runtimeSource: "http_api" };
    const request = new Request("http://enconvo/" + extensionName + "/" + routeDir, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
    });
    const response = await sdk.Router.route(request, { extensionName, routeDir });
    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch {}
    return {
        status: response.status,
        body: parsed === null ? text : parsed,
        contentType: response.headers.get("content-type"),
        cacheControl: response.headers.get("cache-control"),
    };
}
parentPort.postMessage({
    type: "worker-ready",
    callId: workerData && workerData.callId,
    hasParentPort: !!parentPort,
});
parentPort.on("message", async (message) => {
    if (!message || message.type !== "command") return;
    try {
        const result = await runRoute(message.routeDir, message.body || {});
        parentPort.postMessage({ type: "command-result", id: message.id, ok: true, ...result });
    } catch (error) {
        parentPort.postMessage({
            type: "command-result",
            id: message.id,
            ok: false,
            status: 0,
            errorName: error && error.name ? error.name : "Error",
            errorCode: error && error.code ? String(error.code) : "",
            errorMessage: String(error && error.message ? error.message : error),
        });
    }
});
`;
    const worker = new Worker(workerCode, {
        eval: true,
        name: "api|local_server",
        workerData: localServerWorkerData(),
    });
    native.attach(worker);
    let nextId = 1;
    const pending = new Map();
    let readyResolve;
    const ready = new Promise((resolve) => {
        readyResolve = resolve;
    });
    worker.on("message", (message) => {
        if (!message) return;
        if (message.type === "worker-ready") {
            readyResolve({ callId: message.callId, hasParentPort: message.hasParentPort });
            return;
        }
        if (message.type === "command-result") {
            const entry = pending.get(message.id);
            if (!entry) return;
            pending.delete(message.id);
            entry.resolve(message);
        }
    });
    worker.on("error", (error) => {
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
    });
    const call = async (routeDir, body = {}) => {
        const id = nextId++;
        const promise = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
        worker.postMessage({ type: "command", id, routeDir, body });
        return await promise;
    };
    return { worker, ready, call };
}

async function waitFor(check, what, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
    }
    throw new Error(`timed out waiting for ${what}`);
}

function jsonHas(body, secret) {
    return JSON.stringify(body ?? null).includes(secret);
}

async function runWorkerFlow(sdkPath, kvFile, result) {
    const fake = new FakeZalo();
    await fake.start();
    const native = createNativeDouble(kvFile);
    const route = spawnRouteWorker(sdkPath, native, fake.url);
    try {
        const ready = await route.ready;
        result.workerContext = ready;

        const initial = await route.call("operator", { action: "status" });
        result.initialStatus = {
            status: initial.status,
            tokenConfigured: initial.body && initial.body.tokenConfigured,
            cacheControl: initial.cacheControl,
        };

        const bad = await route.call("operator", { action: "token", token: BAD_TOKEN });
        result.badToken = {
            status: bad.status,
            error: bad.body && bad.body.error,
            leaksBadToken: jsonHas(bad.body, BAD_TOKEN) || jsonHas(bad.body, TOKEN),
        };
        const afterBad = await route.call("operator", { action: "status" });
        result.afterBadToken = { tokenConfigured: afterBad.body && afterBad.body.tokenConfigured };

        const configured = await route.call("operator", { action: "token", token: TOKEN });
        result.configured = {
            status: configured.status,
            tokenConfigured: configured.body && configured.body.tokenConfigured,
            botId: configured.body && configured.body.bot && configured.body.bot.id,
            botAccountName: configured.body && configured.body.bot && configured.body.bot.accountName,
            leaksToken: jsonHas(configured.body, TOKEN),
            cacheControl: configured.cacheControl,
        };

        const started = await route.call("operator", { action: "polling/start" });
        result.pollingStart = {
            status: started.status,
            running: started.body && started.body.polling && started.body.polling.running,
            error: started.body && started.body.error,
        };
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "initial polling");

        const created = await route.call("operator", { action: "pairing/start" });
        const code = created.body && created.body.pairing && created.body.pairing.code;
        result.pairingStart = { status: created.status, codeFormat: typeof code === "string" && /^[A-Z0-9]{8}$/.test(code) };

        fake.enqueue(groupText(code, OWNER_ID, "group-sdk-1"));
        await waitFor(async () => {
            const res = await route.call("operator", { action: "status" });
            return res.body && res.body.polling && res.body.polling.processedUpdates >= 1;
        }, "group attempt");
        const afterGroup = await route.call("operator", { action: "status" });
        result.groupAttempt = {
            owner: afterGroup.body && afterGroup.body.owner,
            pending: afterGroup.body && afterGroup.body.pendingOwner,
            codeUnchanged: !!(afterGroup.body && afterGroup.body.pairing && afterGroup.body.pairing.code === code),
        };

        fake.enqueue(privateText(code, OWNER_ID, OWNER_NAME, "m-sdk-code"));
        await waitFor(async () => {
            const res = await route.call("operator", { action: "status" });
            return res.body && res.body.pendingOwner !== null && res.body.polling.processedUpdates >= 2;
        }, "private code");
        const afterCode = await route.call("operator", { action: "status" });
        result.privateCode = {
            owner: afterCode.body && afterCode.body.owner,
            pendingUserId: afterCode.body && afterCode.body.pendingOwner && afterCode.body.pendingOwner.userId,
            pairingCleared: !!(afterCode.body && afterCode.body.pairing === null),
            leaksCode: jsonHas(afterCode.body, code),
        };

        native.state.alertAction = "cancel";
        const cancelled = await route.call("confirm_owner", {});
        const afterCancel = await route.call("operator", { action: "status" });
        const firstAlert = native.state.alerts[0];
        result.cancelConfirm = {
            status: cancelled.status,
            confirmed: cancelled.body && cancelled.body.confirmed,
            action: cancelled.body && cancelled.body.action,
            error: cancelled.body && cancelled.body.error,
            owner: afterCancel.body && afterCancel.body.owner,
            alertCount: native.state.alerts.length,
            alertHasIdentity: !!firstAlert && firstAlert.message.includes(OWNER_NAME) && firstAlert.message.includes(OWNER_ID),
            alertLeaksCode: !!firstAlert && firstAlert.message.includes(code),
            alertLeaksToken: !!firstAlert && firstAlert.message.includes(TOKEN),
        };

        native.state.alertAction = "confirm";
        const confirmed = await route.call("confirm_owner", {});
        const afterConfirm = await route.call("operator", { action: "status" });
        result.confirm = {
            status: confirmed.status,
            confirmed: confirmed.body && confirmed.body.confirmed,
            action: confirmed.body && confirmed.body.action,
            ownerUserId: confirmed.body && confirmed.body.status && confirmed.body.status.owner && confirmed.body.status.owner.userId,
            pendingCleared: !!(afterConfirm.body && afterConfirm.body.pendingOwner === null),
            alertCount: native.state.alerts.length,
        };

        result.statusAfter = {
            status: afterConfirm.status,
            tokenConfigured: afterConfirm.body && afterConfirm.body.tokenConfigured,
            botId: afterConfirm.body && afterConfirm.body.bot && afterConfirm.body.bot.id,
            ownerUserId: afterConfirm.body && afterConfirm.body.owner && afterConfirm.body.owner.userId,
            running: afterConfirm.body && afterConfirm.body.polling && afterConfirm.body.polling.running,
            leaksToken: jsonHas(afterConfirm.body, TOKEN),
            leaksCode: jsonHas(afterConfirm.body, code),
        };
        result.nativeCalls = { ...native.state.calls };
        result.unexpectedNativeCalls = [...native.state.unexpected];
        result.zaloCalls = {
            getMe: fake.callsFor("getMe").length,
            getWebhookInfo: fake.callsFor("getWebhookInfo").length,
            getUpdates: fake.callsFor("getUpdates").length,
            setWebhook: fake.callsFor("setWebhook").length,
            deleteWebhook: fake.callsFor("deleteWebhook").length,
            sendMessage: fake.callsFor("sendMessage").length,
        };
        result.preferenceFile = preferenceFilePath();
    } finally {
        await route.worker.terminate().catch(() => {});
        await fake.close().catch(() => {});
    }
}

function preferenceFilePath() {
    return path.join(process.env.HOME || "", ".config", "enconvo", "installed_preferences", "zalo_bot|zalo_bot.json");
}

function pairingDataDir() {
    return path.join(process.env.HOME || "", ".config", "enconvo", ".support", "zalo_bot", "pairing");
}

function readPreferenceSnapshot() {
    const file = preferenceFilePath();
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readKvSnapshot(kvFile) {
    if (!fs.existsSync(kvFile)) return {};
    return JSON.parse(fs.readFileSync(kvFile, "utf8"));
}

function homeContainsSecret(secret) {
    const root = process.env.HOME || "";
    if (!root || !fs.existsSync(root)) return false;
    const stack = [root];
    while (stack.length > 0) {
        const current = stack.pop();
        let entries;
        try {
            entries = fs.readdirSync(current, { withFileTypes: true });
        } catch {
            continue;
        }
        for (const entry of entries) {
            const target = path.join(current, entry.name);
            if (entry.isDirectory()) {
                stack.push(target);
            } else if (entry.isFile()) {
                try {
                    if (fs.readFileSync(target).includes(Buffer.from(secret, "utf8"))) return true;
                } catch {}
            }
        }
    }
    return false;
}

/** Local Zalo Bot Platform double serving two token-scoped fake bots. */
class FakeMultiZalo {
    constructor() {
        this.server = null;
        this.url = "";
        this.bots = new Map();
        this.webhooks = new Map();
        this.updates = new Map();
        this.calls = [];
    }

    addBot({ token, botId, accountName, webhookUrl = "" }) {
        this.bots.set(token, {
            botId,
            accountName: accountName || `bot.${botId}`,
            accountType: "BASIC",
            canJoinGroups: false,
        });
        this.webhooks.set(token, webhookUrl);
        this.updates.set(token, []);
    }

    async start() {
        this.server = http.createServer(async (req, res) => {
            const chunks = [];
            for await (const chunk of req) chunks.push(Buffer.from(chunk));
            const raw = Buffer.concat(chunks).toString("utf8");
            const body = raw ? JSON.parse(raw) : {};
            const match = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(req.url ?? "");
            if (!match) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ ok: false, error: "not found" }));
                return;
            }
            const token = decodeURIComponent(match[1] ?? "");
            const method = match[2] ?? "";
            this.calls.push({ method, token, body });
            const send = (value) => {
                if (res.destroyed || res.writableEnded) return;
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(value));
            };
            const bot = this.bots.get(token);
            if (!bot) {
                send({ ok: false, error: "invalid token" });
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
                send({ ok: true, result: { url: this.webhooks.get(token) || "" } });
                return;
            }
            if (method === "getUpdates") {
                const queue = this.updates.get(token);
                if (queue.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
                if (queue.length > 0) send({ ok: true, result: queue.shift() });
                else send({ ok: true, result: null });
                return;
            }
            send({ ok: true, result: {} });
        });
        await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        const address = this.server.address();
        if (!address || typeof address === "string") throw new Error("fake multi Zalo did not bind");
        this.url = `http://127.0.0.1:${address.port}`;
    }

    enqueue(token, update) {
        const queue = this.updates.get(token);
        if (!queue) throw new Error("unknown fake bot");
        queue.push(update);
    }

    setWebhook(token, url) {
        this.webhooks.set(token, url);
    }

    callsFor(method, token) {
        return this.calls.filter((call) => call.method === method && (token === undefined || call.token === token));
    }

    tokenUsage() {
        return {
            usedA: this.calls.some((call) => call.token === TOKEN_A),
            usedB: this.calls.some((call) => call.token === TOKEN_B),
            unexpectedTokenUsed: this.calls.some((call) => call.token !== TOKEN_A && call.token !== TOKEN_B),
            getMe: this.callsFor("getMe").length,
            getWebhookInfo: this.callsFor("getWebhookInfo").length,
            getUpdatesA: this.callsFor("getUpdates", TOKEN_A).length,
            getUpdatesB: this.callsFor("getUpdates", TOKEN_B).length,
            setWebhook: this.callsFor("setWebhook").length,
            deleteWebhook: this.callsFor("deleteWebhook").length,
            sendMessage: this.callsFor("sendMessage").length,
        };
    }

    async close() {
        if (!this.server) return;
        this.server.closeAllConnections();
        await new Promise((resolve) => this.server.close(() => resolve()));
        this.server = null;
    }
}

async function runSdkManifestProbe(sdkPath, result) {
    const native = createNativeDouble(null, "");
    const workerCode = `
const { parentPort } = require("node:worker_threads");
const sdk = require(${JSON.stringify(sdkPath)});
const commandKey = "zalo_bot|zalo_bot";
const tokenA = ${JSON.stringify(TOKEN_A)};
const tokenB = ${JSON.stringify(TOKEN_B)};
const dynamicKey = ${JSON.stringify(DYNAMIC_KEY_B)};
(async () => {
    await sdk.PreferenceManageUtils.updatePreference({
        preferenceKey: commandKey,
        keys: ["bot_token"],
        value: tokenA,
        encrypt: true,
    });
    await sdk.PreferenceManageUtils.updatePreference({
        preferenceKey: commandKey,
        keys: [dynamicKey],
        value: tokenB,
        encrypt: true,
    });
    const decrypted = await sdk.CommandManageUtils.loadCommandConfig({ commandKey, decrypt: true });
    const raw = await sdk.CommandManageUtils.loadCommandConfig({ commandKey, decrypt: false });
    const explicit = await sdk.EncryptUtils.decrypt(raw[dynamicKey]);
    parentPort.postMessage({
        type: "probe-result",
        data: {
            declaredDecryptedEquals: decrypted.bot_token === tokenA,
            dynamicKeyPresent: Object.prototype.hasOwnProperty.call(decrypted, dynamicKey),
            dynamicLoadDecrypted: decrypted[dynamicKey] === tokenB,
            dynamicStillSealed:
                typeof decrypted[dynamicKey] === "string" &&
                decrypted[dynamicKey] !== tokenB &&
                decrypted[dynamicKey].startsWith("enc2:"),
            rawDynamicSealed: typeof raw[dynamicKey] === "string" && raw[dynamicKey].startsWith("enc2:"),
            explicitDecryptEquals: explicit === tokenB,
            decryptedContainsPlainB: JSON.stringify(decrypted).includes(tokenB),
        },
    });
})().catch((error) => {
    parentPort.postMessage({ type: "probe-error", message: String(error && error.message ? error.message : error) });
});
`;
    const worker = new Worker(workerCode, { eval: true, workerData: localServerWorkerData() });
    native.attach(worker);
    try {
        result.probe = await new Promise((resolve, reject) => {
            worker.on("message", (message) => {
                if (message && message.type === "probe-result") resolve(message.data);
                if (message && message.type === "probe-error") reject(new Error(message.message));
            });
            worker.on("error", reject);
            worker.on("exit", (code) => {
                if (code !== 0) reject(new Error(`probe worker exited with ${code}`));
            });
        });
        result.nativeCalls = { ...native.state.calls };
        result.unexpectedNativeCalls = [...native.state.unexpected];
        const prefText = fs.readFileSync(preferenceFilePath(), "utf8");
        const pref = JSON.parse(prefText);
        result.preference = {
            containsPlainA: prefText.includes(TOKEN_A),
            containsPlainB: prefText.includes(TOKEN_B),
            legacySealed: typeof pref.bot_token === "string" && pref.bot_token.startsWith("enc2:"),
            dynamicSealed: typeof pref[DYNAMIC_KEY_B] === "string" && pref[DYNAMIC_KEY_B].startsWith("enc2:"),
            hasLegacy: typeof pref.bot_token === "string",
            hasDynamic: typeof pref[DYNAMIC_KEY_B] === "string",
        };
    } finally {
        await worker.terminate().catch(() => {});
    }
}

async function runWorkerMultiFlow(sdkPath, kvFile, result) {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.SdkMultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.SdkMultiB" });
    await fake.start();
    const native = createNativeDouble(kvFile, "");
    const route = spawnRouteWorker(sdkPath, native, fake.url);
    try {
        result.workerContext = await route.ready;
        const legacy = await route.call("operator", { action: "token", token: TOKEN_A });
        result.legacyToken = {
            status: legacy.status,
            tokenConfigured: legacy.body && legacy.body.tokenConfigured,
            botId: legacy.body && legacy.body.bot && legacy.body.bot.id,
            leaksToken: jsonHas(legacy.body, TOKEN_A),
        };
        const scoped = await route.call("operator", { action: "token", botId: BOT_B, token: TOKEN_B });
        result.scopedToken = {
            status: scoped.status,
            tokenConfigured: scoped.body && scoped.body.tokenConfigured,
            botId: scoped.body && scoped.body.bot && scoped.body.bot.id,
            leaksToken: jsonHas(scoped.body, TOKEN_B),
        };

        const prefText = fs.readFileSync(preferenceFilePath(), "utf8");
        const pref = JSON.parse(prefText);
        result.preferences = {
            containsPlainA: prefText.includes(TOKEN_A),
            containsPlainB: prefText.includes(TOKEN_B),
            legacySealed: typeof pref.bot_token === "string" && pref.bot_token.startsWith("enc2:"),
            dynamicSealed: typeof pref[DYNAMIC_KEY_B] === "string" && pref[DYNAMIC_KEY_B].startsWith("enc2:"),
            hasLegacy: typeof pref.bot_token === "string",
            hasDynamic: typeof pref[DYNAMIC_KEY_B] === "string",
        };
        const kvText = fs.existsSync(kvFile) ? fs.readFileSync(kvFile, "utf8") : "{}";
        result.kv = {
            containsPlainA: kvText.includes(TOKEN_A),
            containsPlainB: kvText.includes(TOKEN_B),
            hasRegistry: typeof JSON.parse(kvText)["zalo_bot:registry"] === "string",
        };

        const startA = await route.call("operator", { action: "polling/start", botId: BOT_A });
        const startB = await route.call("operator", { action: "polling/start", botId: BOT_B });
        result.startA = {
            status: startA.status,
            error: startA.body && startA.body.error,
            running: startA.body && startA.body.polling && startA.body.polling.running,
        };
        result.startB = {
            status: startB.status,
            error: startB.body && startB.body.error,
            running: startB.body && startB.body.polling && startB.body.polling.running,
        };
        if (startA.status === 200 && startB.status === 200) {
            await waitFor(
                () => fake.callsFor("getUpdates", TOKEN_A).length >= 1 && fake.callsFor("getUpdates", TOKEN_B).length >= 1,
                "both worker multi bots polling",
            );
        }
        result.lockFiles = fs.existsSync(pairingDataDir()) ? fs.readdirSync(pairingDataDir()).sort() : [];
        result.homeSecrets = {
            hasPlainA: homeContainsSecret(TOKEN_A),
            hasPlainB: homeContainsSecret(TOKEN_B),
        };
        result.zaloCalls = fake.tokenUsage();
        result.nativeCalls = { ...native.state.calls };
        result.unexpectedNativeCalls = [...native.state.unexpected];
    } finally {
        await route.worker.terminate().catch(() => {});
        await fake.close().catch(() => {});
    }
}

function summarizeRestoreBody(httpStatus, body) {
    if (!body) return null;
    const list = Array.isArray(body.bots) ? body.bots : [];
    return {
        status: httpStatus,
        restored: body.restored,
        error: body.error,
        bots: list.map((entry) => ({
            botId: entry.botId,
            status: entry.status,
            restored: entry.body && entry.body.restored,
            error: entry.body && entry.body.error,
            running: entry.body && entry.body.status && entry.body.status.polling && entry.body.status.polling.running,
        })),
    };
}

function summarizeStatus(response) {
    const body = response.body;
    return {
        status: response.status,
        error: body && body.error,
        tokenConfigured: body && body.tokenConfigured,
        botId: body && body.bot && body.bot.id,
        owner: body && body.owner,
        running: body && body.polling && body.polling.running,
        processedUpdates: body && body.polling && body.polling.processedUpdates,
        leaksTokenA: jsonHas(body, TOKEN_A),
        leaksTokenB: jsonHas(body, TOKEN_B),
    };
}

async function runWorkerMultiRestart(sdkPath, kvFile, result) {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.SdkMultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.SdkMultiB" });
    await fake.start();
    const native = createNativeDouble(kvFile, "");
    const route = spawnRouteWorker(sdkPath, native, fake.url);
    try {
        result.workerContext = await route.ready;
        result.ambiguousBefore = summarizeStatus(await route.call("operator", { action: "status" }));
        result.beforeA = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_A }));
        result.beforeB = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_B }));

        const restored = await route.call("on_api_server_started", {});
        result.restore = summarizeRestoreBody(restored.status, restored.body);
        if (restored.status === 200) {
            await waitFor(
                () => fake.callsFor("getUpdates", TOKEN_A).length >= 1 && fake.callsFor("getUpdates", TOKEN_B).length >= 1,
                "both worker multi bots restored",
            );
        }
        result.afterRestoreA = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_A }));
        result.afterRestoreB = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_B }));
        result.lockFilesAfterRestore = fs.existsSync(pairingDataDir()) ? fs.readdirSync(pairingDataDir()).sort() : [];
        result.homeSecretsAfterRestore = {
            hasPlainA: homeContainsSecret(TOKEN_A),
            hasPlainB: homeContainsSecret(TOKEN_B),
        };
        result.zaloAfterRestore = fake.tokenUsage();

        const prefBefore = readPreferenceSnapshot() || {};
        const kvBefore = readKvSnapshot(kvFile);
        const legacyTokenBefore = prefBefore.bot_token;
        const legacyStateBefore = kvBefore["zalo_bot:state"];
        const scopedTokenBefore = prefBefore[DYNAMIC_KEY_B];

        const getUpdatesABeforeDisconnect = fake.callsFor("getUpdates", TOKEN_A).length;
        const getUpdatesBBeforeDisconnect = fake.callsFor("getUpdates", TOKEN_B).length;
        const disconnected = await route.call("operator", { action: "disconnect", botId: BOT_B });
        result.disconnectB = {
            status: disconnected.status,
            tokenConfigured: disconnected.body && disconnected.body.tokenConfigured,
            bot: disconnected.body && disconnected.body.bot,
            owner: disconnected.body && disconnected.body.owner,
            running: disconnected.body && disconnected.body.polling && disconnected.body.polling.running,
            leaksTokenA: jsonHas(disconnected.body, TOKEN_A),
            leaksTokenB: jsonHas(disconnected.body, TOKEN_B),
        };
        const prefAfter = readPreferenceSnapshot() || {};
        const kvAfter = readKvSnapshot(kvFile);
        result.afterDisconnect = {
            legacyTokenPreserved: prefAfter.bot_token === legacyTokenBefore,
            legacyTokenStillSealed: typeof prefAfter.bot_token === "string" && prefAfter.bot_token.startsWith("enc2:"),
            scopedTokenRemoved: prefAfter[DYNAMIC_KEY_B] === undefined && scopedTokenBefore !== undefined,
            legacyStatePreserved: kvAfter["zalo_bot:state"] === legacyStateBefore,
            preferenceHasPlainA: fs.readFileSync(preferenceFilePath(), "utf8").includes(TOKEN_A),
            preferenceHasPlainB: fs.readFileSync(preferenceFilePath(), "utf8").includes(TOKEN_B),
        };
        result.statusAAfterDisconnect = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_A }));

        fake.enqueue(
            TOKEN_A,
            privateText("still alive on legacy bot", "owner-not-paired", "owner-not-paired", "Legacy", "m-multi-after-disconnect"),
        );
        await waitFor(async () => {
            const res = await route.call("operator", { action: "status", botId: BOT_A });
            return res.body && res.body.polling && res.body.polling.processedUpdates >= 1;
        }, "legacy bot keeps polling after scoped disconnect");
        result.lockFilesAfterDisconnect = fs.existsSync(pairingDataDir()) ? fs.readdirSync(pairingDataDir()).sort() : [];
        result.aContinuesAfterBDisconnect = fake.callsFor("getUpdates", TOKEN_A).length > getUpdatesABeforeDisconnect;
        await new Promise((resolve) => setTimeout(resolve, 120));
        result.bStoppedAfterDisconnect = fake.callsFor("getUpdates", TOKEN_B).length === getUpdatesBBeforeDisconnect;
        result.zaloAfterDisconnect = fake.tokenUsage();
        result.nativeCalls = { ...native.state.calls };
        result.unexpectedNativeCalls = [...native.state.unexpected];
    } finally {
        await route.worker.terminate().catch(() => {});
        await fake.close().catch(() => {});
    }
}

async function runWorkerMultiMissingKey(sdkPath, kvFile, result) {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.SdkMultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.SdkMultiB" });
    await fake.start();
    const native = createNativeDouble(kvFile, "");
    const route = spawnRouteWorker(sdkPath, native, fake.url);
    try {
        result.workerContext = await route.ready;
        result.statusA = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_A }));
        result.statusB = summarizeStatus(await route.call("operator", { action: "status", botId: BOT_B }));
        const restored = await route.call("on_api_server_started", {});
        result.restore = summarizeRestoreBody(restored.status, restored.body);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_A).length >= 1, "legacy bot restored when scoped key missing");
        result.zaloCalls = fake.tokenUsage();
        result.lockFiles = fs.existsSync(pairingDataDir()) ? fs.readdirSync(pairingDataDir()).sort() : [];
        result.nativeCalls = { ...native.state.calls };
        result.unexpectedNativeCalls = [...native.state.unexpected];
    } finally {
        await route.worker.terminate().catch(() => {});
        await fake.close().catch(() => {});
    }
}

async function runWorkerRestore(sdkPath, kvFile, result) {
    const fake = new FakeZalo();
    fake.webhookUrl = "https://existing.example.test/hook";
    await fake.start();
    const native = createNativeDouble(kvFile);
    const route = spawnRouteWorker(sdkPath, native, fake.url);
    try {
        result.workerContext = await route.ready;

        const blocked = await route.call("on_api_server_started", {});
        result.blockedRestore = {
            status: blocked.status,
            error: blocked.body && blocked.body.error,
            restored: blocked.body && blocked.body.restored,
            running: blocked.body && blocked.body.status && blocked.body.status.polling && blocked.body.status.polling.running,
            conflict: blocked.body && blocked.body.status && blocked.body.status.polling && blocked.body.status.polling.conflict,
            getUpdates: fake.callsFor("getUpdates").length,
            setWebhook: fake.callsFor("setWebhook").length,
            deleteWebhook: fake.callsFor("deleteWebhook").length,
            webhookUnchanged: fake.webhookUrl === "https://existing.example.test/hook",
        };

        fake.webhookUrl = "";
        const restored = await route.call("on_api_server_started", {});
        result.restored = {
            status: restored.status,
            restored: restored.body && restored.body.restored,
            running: restored.body && restored.body.status && restored.body.status.polling && restored.body.status.polling.running,
            conflict: restored.body && restored.body.status && restored.body.status.polling && restored.body.status.polling.conflict,
        };
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "restored polling");

        const again = await route.call("on_api_server_started", {});
        const status = await route.call("operator", { action: "status" });
        result.again = {
            status: again.status,
            restored: again.body && again.body.restored,
            running: again.body && again.body.status && again.body.status.polling && again.body.status.polling.running,
        };
        result.statusAfterRestore = {
            status: status.status,
            tokenConfigured: status.body && status.body.tokenConfigured,
            botId: status.body && status.body.bot && status.body.bot.id,
            ownerUserId: status.body && status.body.owner && status.body.owner.userId,
            running: status.body && status.body.polling && status.body.polling.running,
            leaksToken: jsonHas(status.body, TOKEN),
        };
        const stopped = await route.call("operator", { action: "polling/stop" });
        result.stopped = { status: stopped.status, running: stopped.body && stopped.body.polling && stopped.body.polling.running };
        result.nativeCalls = { ...native.state.calls };
        result.unexpectedNativeCalls = [...native.state.unexpected];
        result.zaloCalls = {
            getUpdates: fake.callsFor("getUpdates").length,
            setWebhook: fake.callsFor("setWebhook").length,
            deleteWebhook: fake.callsFor("deleteWebhook").length,
        };
    } finally {
        await route.worker.terminate().catch(() => {});
        await fake.close().catch(() => {});
    }
}

async function runMainThread(sdkPath, result) {
    globalThis.fetch = () => Promise.reject(new Error("blocked network call in isolated SDK context test"));
    const sdk = require(sdkPath);
    const workerThreads = require("node:worker_threads");
    result.context = {
        isMainThread: workerThreads.isMainThread,
        workerDataNull: workerThreads.workerData === null,
        parentPortNull: workerThreads.parentPort === null,
    };
    const call = async (routeDir, body) => {
        const extensionName = "zalo_bot";
        const payload = { extensionName, commandName: routeDir, ...body, runType: "api", runtimeSource: "http_api" };
        const request = new Request("http://enconvo/" + extensionName + "/" + routeDir, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
        });
        const response = await sdk.Router.route(request, { extensionName, routeDir });
        const text = await response.text();
        let parsed = null;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {}
        return { status: response.status, body: parsed === null ? text : parsed };
    };
    const token = await call("operator", { action: "token", token: TOKEN });
    result.token = {
        status: token.status,
        error: token.body && token.body.error,
        leaksToken: jsonHas(token.body, TOKEN),
    };
    const confirm = await call("confirm_owner", {});
    result.confirmOwner = {
        status: confirm.status,
        confirmed: confirm.body && confirm.body.confirmed,
        action: confirm.body && confirm.body.action,
        error: confirm.body && confirm.body.error,
    };
    const startup = await call("on_api_server_started", {});
    result.startup = {
        status: startup.status,
        error: startup.body && startup.body.error,
        restored: startup.body && startup.body.restored,
    };
    result.preferenceFileExists = fs.existsSync(preferenceFilePath());
}

async function main() {
    const mode = process.argv[2];
    const sdkPath = process.argv[3];
    const resultFile = process.argv[4];
    const kvFile = process.argv[5];
    const result = { mode };
    try {
        if (mode === "worker-flow") await runWorkerFlow(sdkPath, kvFile, result);
        else if (mode === "worker-restore") await runWorkerRestore(sdkPath, kvFile, result);
        else if (mode === "main-thread") await runMainThread(sdkPath, result);
        else if (mode === "sdk-probe") await runSdkManifestProbe(sdkPath, result);
        else if (mode === "multi-flow") await runWorkerMultiFlow(sdkPath, kvFile, result);
        else if (mode === "multi-restart") await runWorkerMultiRestart(sdkPath, kvFile, result);
        else if (mode === "multi-missing-key") await runWorkerMultiMissingKey(sdkPath, kvFile, result);
        else throw new Error(`unknown mode: ${mode}`);
    } catch (error) {
        result.error = {
            name: error && error.name ? error.name : "Error",
            code: error && error.code ? String(error.code) : "",
            message: String(error && error.message ? error.message : error),
        };
    }
    fs.writeFileSync(resultFile, JSON.stringify(result, null, 2), { mode: 0o600 });
}

main().then(() => process.exit(0)).catch((error) => {
    process.stderr.write(String(error && error.stack ? error.stack : error) + "\n");
    process.exit(1);
});
