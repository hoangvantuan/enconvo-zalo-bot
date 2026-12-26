import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { FakeEnconvoHost, ownerWords } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    groupText,
    privateText,
    startMultiHarness,
    waitFor,
    type MultiHarness,
} from "./support/test-doubles.ts";

const TOKEN_A = "secret-webhook-token-a-71ce";
const TOKEN_B = "secret-webhook-token-b-93df";
const BOT_A = "webhook-bot-a";
const BOT_B = "webhook-bot-b";
const OWNER_A = "webhook-owner-a";
const OWNER_B = "webhook-owner-b";
const CHAT_A = "webhook-chat-a";
const CHAT_B = "webhook-chat-b";
const AGENT = "chat_with_ai|chat_command";
const HOOK = "https://hooks.example.test/api/zalo_bot/webhook";

function hostWithProjects(): FakeEnconvoHost {
    return new FakeEnconvoHost({
        projects: [
            {
                id: "proj-alpha",
                title: "Alpha Project",
                path: "/tmp/fake/alpha",
                exists: true,
                archivedAt: null,
                lastActivityTime: 10,
                fact: "ALPHA-FACT",
            },
            {
                id: "proj-beta",
                title: "Beta Project",
                path: "/tmp/fake/beta",
                exists: true,
                archivedAt: null,
                lastActivityTime: 20,
                fact: "BETA-FACT",
            },
        ],
        agentKey: AGENT,
        now: () => 1797335000000,
    });
}

function webhookRequest(input: {
    url?: string;
    secret?: string;
    body?: unknown;
    method?: string;
    rawBody?: string;
    headers?: Record<string, string>;
}): Request {
    const headers: Record<string, string> = { ...(input.headers ?? {}) };
    if (input.secret !== undefined) headers["x-bot-api-secret-token"] = input.secret;
    let body: string | undefined;
    if (input.rawBody !== undefined) {
        body = input.rawBody;
        headers["content-type"] ??= "application/json";
    } else if (input.body !== undefined) {
        body = JSON.stringify(input.body);
        headers["content-type"] ??= "application/json";
    }
    const method = input.method ?? "POST";
    return new Request(input.url ?? HOOK, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
    });
}

function webhookUrl(fake: FakeMultiZalo, token: string): string {
    const url = fake.bots.get(token)?.webhookUrl;
    assert.ok(url, "expected fake Zalo to hold a registered webhook URL");
    return url;
}

function webhookSecret(fake: FakeMultiZalo, token: string): string {
    const secret = fake.bots.get(token)?.webhookSecret;
    assert.ok(secret, "expected fake Zalo to hold a registered webhook secret");
    return secret;
}

async function sendWebhook(
    harness: MultiHarness,
    fake: FakeMultiZalo,
    token: string,
    update: unknown,
    overrides: { secret?: string | null; botId?: string } = {},
): Promise<{ status: number; body: any }> {
    const url = new URL(webhookUrl(fake, token));
    if (overrides.botId !== undefined) url.searchParams.set("botId", overrides.botId);
    const secret = overrides.secret === null ? undefined : (overrides.secret ?? webhookSecret(fake, token));
    return harness.webhook(webhookRequest({ url: url.toString(), secret, body: update }));
}

function botParams(botId: string | undefined, params: Record<string, unknown>): Record<string, unknown> {
    return botId ? { ...params, botId } : params;
}

async function completePairAndBindViaWebhook(
    harness: MultiHarness,
    fake: FakeMultiZalo,
    enconvo: FakeEnconvoNative,
    input: { botId?: string; token: string; ownerId: string; chatId: string; projectId: string },
): Promise<void> {
    const pairing = await harness.call(botParams(input.botId, { action: "pairing/start" }));
    assert.equal(pairing.status, 200, JSON.stringify(pairing.body));
    const code = pairing.body.pairing.code as string;
    const pairEvent = privateText(
        code,
        input.ownerId,
        input.chatId,
        "Owner",
        `m-pair-${input.token}`,
    );
    const accepted = await sendWebhook(harness, fake, input.token, pairEvent);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    await waitFor(async () => {
        const status = await harness.call(botParams(input.botId, { action: "status" }));
        return status.body.pendingOwner?.userId === input.ownerId;
    }, `pending owner ${input.token}`);
    enconvo.alertAction = "confirm";
    const confirmed = await harness.confirmOwner(input.botId ? { botId: input.botId } : {});
    assert.equal(confirmed.body.confirmed, true, JSON.stringify(confirmed.body));
    const binding = await harness.call(
        botParams(input.botId, {
            action: "binding/set",
            chatId: input.chatId,
            projectId: input.projectId,
            agentKey: AGENT,
        }),
    );
    assert.equal(binding.status, 200, JSON.stringify(binding.body));
}

async function setupWebhookBot(
    harness: MultiHarness,
    fake: FakeMultiZalo,
    enconvo: FakeEnconvoNative,
    input: { botId?: string; token: string; ownerId: string; chatId: string; projectId: string },
): Promise<void> {
    const token = await harness.call(botParams(input.botId, { action: "token", token: input.token }));
    assert.equal(token.status, 200, JSON.stringify(token.body));
    const started = await harness.call(botParams(input.botId, { action: "webhook/start", url: HOOK }));
    assert.equal(started.status, 200, JSON.stringify(started.body));
    await completePairAndBindViaWebhook(harness, fake, enconvo, input);
}

test("webhook uses the HTTPS setWebhook contract and rejects invalid secrets and payloads without leaks", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-contract-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        assert.equal((await harness.call({ action: "token", token: TOKEN_A })).status, 200);
        for (const invalid of [
            "http://hooks.example.test/api/zalo_bot/webhook",
            "https://localhost/api/zalo_bot/webhook",
            "https://127.0.0.1/api/zalo_bot/webhook",
            "https://10.0.0.5/api/zalo_bot/webhook",
        ]) {
            const refused = await harness.call({ action: "webhook/start", url: invalid });
            assert.equal(refused.status, 400);
            assert.equal(refused.body.error, "invalid_webhook_url");
        }
        assert.equal(fake.callsFor("setWebhook").length, 0);

        const started = await harness.call({ action: "webhook/start", url: HOOK });
        assert.equal(started.status, 200, JSON.stringify(started.body));
        assert.equal(started.body.webhook.configured, true);
        assert.equal(started.body.webhook.active, true);
        assert.equal(started.body.intakeMode, "webhook");
        const configuredUrl = `https://hooks.example.test/api/zalo_bot/webhook?botId=${BOT_A}`;
        assert.equal(started.body.webhook.url, configuredUrl);
        const setCalls = fake.callsFor("setWebhook");
        assert.equal(setCalls.length, 1);
        assert.equal(setCalls[0]!.body.url, configuredUrl);
        assert.equal(typeof setCalls[0]!.body.secret_token, "string");
        assert.ok(setCalls[0]!.body.secret_token.length >= 8);
        assert.ok(setCalls[0]!.body.secret_token.length <= 256);
        const secret = webhookSecret(fake, TOKEN_A);
        assert.equal(secret, setCalls[0]!.body.secret_token);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);

        const status = await harness.call({ action: "status" });
        assert.equal(JSON.stringify(status.body).includes(secret), false);
        assert.equal(JSON.stringify(harness.logs).includes(secret), false);
        assert.equal(JSON.stringify(harness.logs).includes(TOKEN_A), false);
        assert.equal(JSON.stringify(enconvo.kv).includes(secret), false);
        assert.equal(JSON.stringify(enconvo.preferences).includes(secret), false);

        const wrongMethod = await harness.webhook(webhookRequest({ url: configuredUrl, secret, method: "GET" }));
        assert.equal(wrongMethod.status, 405);
        const emptyPing = await harness.webhook(webhookRequest({ url: configuredUrl, secret, rawBody: "" }));
        assert.equal(emptyPing.status, 200);
        const jsonPing = await harness.webhook(webhookRequest({ url: configuredUrl, secret, body: {} }));
        assert.equal(jsonPing.status, 200);
        assert.equal(host.agentCalls().length, 0);
        const missingSecret = await harness.webhook(
            webhookRequest({ url: configuredUrl, body: privateText("hi", OWNER_A, CHAT_A, "A", "m-1") }),
        );
        assert.equal(missingSecret.status, 403);
        const wrongSecretValue = "wrong-secret-123";
        const wrongSecret = await harness.webhook(
            webhookRequest({
                url: configuredUrl,
                secret: wrongSecretValue,
                body: privateText("hi", OWNER_A, CHAT_A, "A", "m-2"),
            }),
        );
        assert.equal(wrongSecret.status, 403);
        assert.equal(wrongSecret.body.error, "invalid_secret");
        assert.equal(JSON.stringify(wrongSecret.body).includes(wrongSecretValue), false);
        assert.equal(JSON.stringify(harness.logs).includes(wrongSecretValue), false);
        const wrongBot = await harness.webhook(
            webhookRequest({
                url: "https://hooks.example.test/api/zalo_bot/webhook?botId=other-bot",
                secret,
                body: privateText("hi", OWNER_A, CHAT_A, "A", "m-3"),
            }),
        );
        assert.equal(wrongBot.status, 403);
        const badPayload = await harness.webhook(
            webhookRequest({
                url: configuredUrl,
                secret,
                body: { event_name: "message.text.received", message: { message_id: "", from: { id: OWNER_A } } },
            }),
        );
        assert.equal(badPayload.status, 400);
        assert.equal(badPayload.body.error, "invalid_payload");
        const badJson = await harness.webhook(
            webhookRequest({ url: configuredUrl, secret, rawBody: "{not-json" }),
        );
        assert.equal(badJson.status, 400);
        assert.equal(badJson.body.error, "invalid_json");
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage").length, 0);
        assert.equal(JSON.stringify(harness.logs).includes("hi"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook pairing enforces owner, reused code, outsider and group checks before intake", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-pairing-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        assert.equal((await harness.call({ action: "token", token: TOKEN_A })).status, 200);
        assert.equal((await harness.call({ action: "webhook/start", url: HOOK })).status, 200);
        const code = (await harness.call({ action: "pairing/start" })).body.pairing.code as string;

        const groupAttempt = await sendWebhook(harness, fake, TOKEN_A, groupText(code, OWNER_A, "group-1", "m-group-code"));
        assert.equal(groupAttempt.status, 200);
        let status = (await harness.call({ action: "status" })).body;
        assert.equal(status.owner, null);
        assert.equal(status.pendingOwner, null);
        assert.equal(status.pairing.code, code);

        const privateCode = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            privateText(code, OWNER_A, CHAT_A, "Owner", "m-private-code"),
        );
        assert.equal(privateCode.status, 200);
        await waitFor(async () => (await harness.call({ action: "status" })).body.pendingOwner !== null, "pending candidate");
        status = (await harness.call({ action: "status" })).body;
        assert.equal(status.owner, null);
        assert.equal(status.pairing, null);
        assert.equal(status.pendingOwner.userId, OWNER_A);

        await sendWebhook(harness, fake, TOKEN_A, privateText("chưa xác nhận", OWNER_A, CHAT_A, "Owner", "m-unconfirmed"));
        await sendWebhook(harness, fake, TOKEN_A, privateText("người ngoài", "outsider-1", "outsider-chat", "Outsider", "m-outsider"));
        assert.equal((await harness.call({ action: "status" })).body.owner, null);
        assert.equal(host.agentCalls().length, 0);

        const candidateId = status.pendingOwner.candidateId as string;
        const mismatch = await harness.call({ action: "pairing/confirm", candidateId, userId: "someone-else" });
        assert.equal(mismatch.status, 409);
        assert.equal((await harness.call({ action: "status" })).body.owner, null);
        enconvo.alertAction = "confirm";
        const confirmed = await harness.confirmOwner();
        assert.equal(confirmed.body.confirmed, true);
        assert.equal(confirmed.body.status.owner.userId, OWNER_A);
        const binding = await harness.call({
            action: "binding/set",
            chatId: CHAT_A,
            projectId: "proj-alpha",
            agentKey: AGENT,
        });
        assert.equal(binding.status, 200);

        const reused = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            privateText(code, "outsider-2", "outsider-chat-2", "Outsider", "m-reused-code"),
        );
        assert.equal(reused.status, 200);
        const afterReuse = await harness.call({ action: "status" });
        assert.equal(afterReuse.body.owner.userId, OWNER_A);
        assert.equal(afterReuse.body.pendingOwner, null);
        assert.equal(host.agentCalls().length, 0);

        const outsider = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            privateText("giả danh", "outsider-3", CHAT_A, "Owner", "m-outsider-owner"),
        );
        assert.equal(outsider.status, 200);
        const groupAfterOwner = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            groupText("hello group", OWNER_A, "group-1", "m-group-owner"),
        );
        assert.equal(groupAfterOwner.status, 200);
        assert.equal(host.agentCalls().length, 0);

        const ownerMessage = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            privateText("xin chào", OWNER_A, CHAT_A, "Owner", "m-owner-hello"),
        );
        assert.equal(ownerMessage.status, 200);
        await waitFor(async () => (await harness.call({ action: "status" })).body.conversation?.delivered === 1, "delivery");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage").length, 1);
        assert.equal(harness.logs.some((entry) => JSON.stringify(entry).includes("xin chào")), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook activation fails closed when Zalo verification is not confirmed", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-verify-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        assert.equal((await harness.call({ action: "token", token: TOKEN_A })).status, 200);
        fake.setWebhookVerificationOk = false;
        const failed = await harness.call({ action: "webhook/start", url: HOOK });
        assert.equal(failed.status, 502);
        assert.equal(failed.body.error, "webhook_verification_failed");
        assert.equal(failed.body.outcome, "webhook.http.403");
        assert.equal(failed.body.status.webhook.configured, false);
        assert.equal(failed.body.status.polling.running, false);
        assert.equal(fake.bots.get(TOKEN_A)!.webhookUrl, "");
        assert.equal(fake.callsFor("deleteWebhook").length, 1);
        const status = (await harness.call({ action: "status" })).body;
        assert.equal(status.webhook.configured, false);
        assert.equal(status.webhook.url, null);
        assert.equal(JSON.stringify(harness.logs).includes(TOKEN_A), false);
        assert.equal(host.agentCalls().length, 0);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook/test asks Zalo to call the webhook now and reports the outcome without dropping the webhook", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-test-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host: hostWithProjects(), dataDir });
        assert.equal((await harness.call({ action: "token", token: TOKEN_A })).status, 200);
        const before = await harness.call({ action: "webhook/test" });
        assert.equal(before.status, 409);
        assert.equal(before.body.error, "webhook_not_configured");
        assert.equal(fake.callsFor("testWebhook").length, 0);

        assert.equal((await harness.call({ action: "webhook/start", url: HOOK })).status, 200);
        const healthy = await harness.call({ action: "webhook/test" });
        assert.equal(healthy.status, 200);
        assert.equal(healthy.body.ok, true);
        assert.equal(healthy.body.outcome, "webhook.ok");
        assert.equal(healthy.body.status.webhook.verificationOutcome, "webhook.ok");

        fake.testWebhookOk = false;
        const refused = await harness.call({ action: "webhook/test" });
        assert.equal(refused.status, 200);
        assert.equal(refused.body.ok, false);
        assert.equal(refused.body.outcome, "webhook.http.403");
        assert.match(refused.body.hint, /403/);
        assert.equal(refused.body.status.webhook.verificationOutcome, "webhook.http.403");
        assert.equal(refused.body.status.webhook.configured, true);
        assert.ok(fake.bots.get(TOKEN_A)!.webhookUrl.startsWith(HOOK), "webhook still registered at Zalo");
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
        const exposed = JSON.stringify([healthy.body, refused.body, harness.logs]);
        assert.equal(exposed.includes(TOKEN_A), false);
        assert.equal(exposed.includes(fake.bots.get(TOKEN_A)!.webhookSecret), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook conflicts refuse replacement and mode switches keep one consumer per bot", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-mode-"));
    let harness: MultiHarness | null = null;
    let second: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        assert.equal((await harness.call({ action: "token", token: TOKEN_A })).status, 200);
        fake.setWebhook(TOKEN_A, "https://existing.example.test/hook");
        const refused = await harness.call({ action: "webhook/start", url: HOOK });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, "webhook_conflict");
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
        assert.equal(fake.bots.get(TOKEN_A)!.webhookUrl, "https://existing.example.test/hook");

        const replaced = await harness.call({ action: "webhook/start", url: HOOK, replaceExisting: true });
        assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
        assert.equal(fake.callsFor("setWebhook").length, 1);
        assert.equal(fake.bots.get(TOKEN_A)!.webhookUrl, `https://hooks.example.test/api/zalo_bot/webhook?botId=${BOT_A}`);

        const pollingWhileWebhook = await harness.call({ action: "polling/start" });
        assert.equal(pollingWhileWebhook.status, 409);
        assert.equal(pollingWhileWebhook.body.error, "webhook_conflict");
        assert.equal(fake.callsFor("getUpdates").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);

        const stopped = await harness.call({ action: "webhook/stop" });
        assert.equal(stopped.status, 200);
        assert.equal(stopped.body.webhook.configured, false);
        assert.equal(fake.callsFor("deleteWebhook").length, 1);
        assert.equal(fake.bots.get(TOKEN_A)!.webhookUrl, "");

        const polling = await harness.call({ action: "polling/start" });
        assert.equal(polling.status, 200);
        await waitFor(() => fake.callsFor("getUpdates").length >= 1, "polling listener");
        const switched = await harness.call({ action: "webhook/start", url: HOOK });
        assert.equal(switched.status, 200, JSON.stringify(switched.body));
        assert.equal(switched.body.polling.running, false);
        assert.equal(switched.body.webhook.configured, true);
        const pollCalls = fake.callsFor("getUpdates").length;
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(fake.callsFor("getUpdates").length, pollCalls);

        const conflictAgain = await harness.call({ action: "polling/start" });
        assert.equal(conflictAgain.status, 409);
        assert.equal(conflictAgain.body.error, "webhook_conflict");
        assert.equal(fake.callsFor("getUpdates").length, pollCalls);

        const setCalls = fake.callsFor("setWebhook").length;
        second = await startMultiHarness({ fake, enconvo, host, dataDir });
        assert.equal((await second.call({ action: "status" })).status, 200);
        const secondConflict = await second.call({ action: "webhook/start", url: HOOK });
        assert.equal(secondConflict.status, 409);
        assert.equal(secondConflict.body.error, "listener_conflict");
        assert.equal(fake.callsFor("setWebhook").length, setCalls);
        assert.equal((await harness.call({ action: "webhook/stop" })).status, 200);
        const secondAcquired = await second.call({ action: "webhook/start", url: HOOK });
        assert.equal(secondAcquired.status, 200, JSON.stringify(secondAcquired.body));
        assert.equal(fake.callsFor("setWebhook").length, setCalls + 1);
    } finally {
        if (second) await second.stop().catch(() => {});
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("replaying one event three times across webhook and polling yields one agent call and one reply", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-replay-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await setupWebhookBot(harness, fake, enconvo, {
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const update = privateText("replay once", OWNER_A, CHAT_A, "Owner", "m-replay-webhook-1");
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const response = await sendWebhook(harness, fake, TOKEN_A, update);
            assert.equal(response.status, 200);
        }
        await waitFor(
            async () => (await harness.call({ action: "status" })).body.conversation?.delivered === 1,
            "first reply delivered",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(host.answeredTurns.length, 1);
        assert.equal(fake.callsFor("sendMessage").length, 1);

        const staleUrl = webhookUrl(fake, TOKEN_A);
        const staleSecret = webhookSecret(fake, TOKEN_A);
        const stopped = await harness.call({ action: "webhook/stop" });
        assert.equal(stopped.status, 200);
        const polling = await harness.call({ action: "polling/start" });
        assert.equal(polling.status, 200, JSON.stringify(polling.body));
        fake.enqueue(TOKEN_A, update);
        await waitFor(
            async () => (await harness.call({ action: "status" })).body.polling.processedUpdates >= 1,
            "polled replay processed",
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(host.answeredTurns.length, 1);
        assert.equal(fake.callsFor("sendMessage").length, 1);
        const status = (await harness.call({ action: "status" })).body;
        assert.equal(status.conversation.accepted, 1);
        assert.equal(status.conversation.delivered, 1);
        const staleWebhook = await harness.webhook(
            webhookRequest({ url: staleUrl, secret: staleSecret, body: update }),
        );
        assert.equal(staleWebhook.status, 403);
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage").length, 1);
        assert.equal(JSON.stringify(harness.logs).includes("replay once"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook configuration persists across restart without starting polling and duplicate replay stays one turn", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-restart-"));
    let first: MultiHarness | null = null;
    let second: MultiHarness | null = null;
    try {
        first = await startMultiHarness({ fake, enconvo, host, dataDir });
        await setupWebhookBot(first, fake, enconvo, {
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const update = privateText("restart replay", OWNER_A, CHAT_A, "Owner", "m-restart-replay");
        assert.equal((await sendWebhook(first, fake, TOKEN_A, update)).status, 200);
        await waitFor(
            async () => (await first!.call({ action: "status" })).body.conversation?.delivered === 1,
            "first delivery before restart",
        );
        const secret = webhookSecret(fake, TOKEN_A);
        await first.stop();
        first = null;

        second = await startMultiHarness({ fake, enconvo, host, dataDir });
        const startup = await second.startup();
        assert.equal(startup.status, 200);
        const status = (await second.call({ action: "status" })).body;
        assert.equal(status.webhook.configured, true);
        assert.equal(status.polling.running, false);
        assert.equal(status.intakeMode, "webhook");
        assert.equal(fake.callsFor("getUpdates").length, 0);
        assert.equal(JSON.stringify(status).includes(secret), false);
        assert.equal(JSON.stringify(second.logs).includes(secret), false);
        const replay = await sendWebhook(second, fake, TOKEN_A, update);
        assert.equal(replay.status, 200);
        const next = privateText("new after restart", OWNER_A, CHAT_A, "Owner", "m-after-restart");
        assert.equal((await sendWebhook(second, fake, TOKEN_A, next)).status, 200);
        await waitFor(
            async () => (await second!.call({ action: "status" })).body.conversation?.delivered === 2,
            "second delivery after restart",
        );
        assert.equal(host.agentCalls().length, 2);
        assert.equal(fake.callsFor("sendMessage").length, 2);
        assert.equal(fake.callsFor("getUpdates").length, 0);
    } finally {
        if (first) await first.stop().catch(() => {});
        if (second) await second.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("two bots keep separate webhook secrets, URLs, owners and replies without cross-talk", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.WebhookB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-two-bots-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        assert.equal((await harness.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
        assert.equal((await harness.call({ action: "token", botId: BOT_B, token: TOKEN_B })).status, 200);
        assert.equal((await harness.call({ action: "status" })).status, 409);
        assert.equal((await harness.call({ action: "webhook/start", url: HOOK })).status, 409);

        fake.setWebhook(TOKEN_A, "https://existing.example.test/hook");
        const refusedA = await harness.call({ action: "webhook/start", botId: BOT_A, url: HOOK });
        assert.equal(refusedA.status, 409);
        assert.equal(refusedA.body.error, "webhook_conflict");
        const startedB = await harness.call({ action: "webhook/start", botId: BOT_B, url: HOOK });
        assert.equal(startedB.status, 200, JSON.stringify(startedB.body));
        assert.equal(fake.callsFor("setWebhook", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("setWebhook", TOKEN_B).length, 1);
        fake.setWebhook(TOKEN_A, "");
        const startedA = await harness.call({ action: "webhook/start", botId: BOT_A, url: HOOK });
        assert.equal(startedA.status, 200, JSON.stringify(startedA.body));

        const secretA = webhookSecret(fake, TOKEN_A);
        const secretB = webhookSecret(fake, TOKEN_B);
        assert.notEqual(secretA, secretB);
        assert.equal(webhookUrl(fake, TOKEN_A), `https://hooks.example.test/api/zalo_bot/webhook?botId=${BOT_A}`);
        assert.equal(webhookUrl(fake, TOKEN_B), `https://hooks.example.test/api/zalo_bot/webhook?botId=${BOT_B}`);
        assert.equal(JSON.stringify(harness.logs).includes(secretA), false);
        assert.equal(JSON.stringify(harness.logs).includes(secretB), false);

        await completePairAndBindViaWebhook(harness, fake, enconvo, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        await completePairAndBindViaWebhook(harness, fake, enconvo, {
            botId: BOT_B,
            token: TOKEN_B,
            ownerId: OWNER_B,
            chatId: CHAT_B,
            projectId: "proj-beta",
        });
        host.agentAnswerOverride = (_token, params) => `answer:${ownerWords(params.message)}`;

        const crossAtoB = await harness.webhook(
            webhookRequest({
                url: webhookUrl(fake, TOKEN_B),
                secret: secretA,
                body: privateText("cross", OWNER_A, CHAT_A, "Owner A", "m-cross-a"),
            }),
        );
        assert.equal(crossAtoB.status, 403);
        const crossBtoA = await harness.webhook(
            webhookRequest({
                url: webhookUrl(fake, TOKEN_A),
                secret: secretB,
                body: privateText("cross", OWNER_B, CHAT_B, "Owner B", "m-cross-b"),
            }),
        );
        assert.equal(crossBtoA.status, 403);
        assert.equal(host.agentCalls().length, 0);

        assert.equal(
            (await sendWebhook(harness, fake, TOKEN_A, privateText("for A", OWNER_A, CHAT_A, "Owner A", "m-shared-id"))).status,
            200,
        );
        assert.equal(
            (await sendWebhook(harness, fake, TOKEN_B, privateText("for B", OWNER_B, CHAT_B, "Owner B", "m-shared-id"))).status,
            200,
        );
        await waitFor(async () => {
            const a = (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.delivered;
            const b = (await harness!.call({ action: "status", botId: BOT_B })).body.conversation?.delivered;
            return a === 1 && b === 1;
        }, "both bots delivered");
        assert.equal(host.agentCalls().length, 2);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.message).sort(),
            ["for A", "for B"],
        );
        const sentA = fake.callsFor("sendMessage", TOKEN_A);
        const sentB = fake.callsFor("sendMessage", TOKEN_B);
        assert.equal(sentA.length, 1);
        assert.equal(sentB.length, 1);
        assert.equal(sentA[0]!.body.chat_id, CHAT_A);
        assert.equal(sentA[0]!.body.text, "answer:for A");
        assert.equal(sentB[0]!.body.chat_id, CHAT_B);
        assert.equal(sentB[0]!.body.text, "answer:for B");
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook storage failure never acknowledges or invokes the agent", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-storage-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await setupWebhookBot(harness, fake, enconvo, {
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const seeded = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            privateText("seed accepted", OWNER_A, CHAT_A, "Owner", "m-storage-seed"),
        );
        assert.equal(seeded.status, 200);
        await waitFor(
            async () => (await harness!.call({ action: "status" })).body.conversation?.delivered === 1,
            "seed message delivered",
        );
        const dbPath = path.join(dataDir, "state", "conversations.sqlite");
        assert.equal(fs.existsSync(dbPath), true);
        const db = new DatabaseSync(dbPath);
        try {
            db.exec("CREATE TRIGGER fail_inbox_insert BEFORE INSERT ON inbox BEGIN SELECT RAISE(ABORT, 'simulated_storage_failure'); END;");
        } finally {
            db.close();
        }
        const secret = webhookSecret(fake, TOKEN_A);
        const failed = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            privateText("must not persist", OWNER_A, CHAT_A, "Owner", "m-storage-fail"),
        );
        assert.equal(failed.status, 503);
        assert.equal(failed.body.error, "intake_failed");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage").length, 1);
        const after = (await harness.call({ action: "status" })).body;
        assert.equal(after.conversation.accepted, 1);
        assert.equal(after.conversation.delivered, 1);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(secret), false);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes("must not persist"), false);

        const restarted = await startMultiHarness({ fake, enconvo, host, dataDir });
        try {
            const status = (await restarted.call({ action: "status" })).body;
            assert.equal(status.conversation.accepted, 1);
            assert.equal(status.conversation.delivered, 1);
        } finally {
            await restarted.stop();
        }
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("duplicate reset and maintenance intake are deduplicated by bot and message id before commands", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-dedup-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await setupWebhookBot(harness, fake, enconvo, {
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const before = (await harness.call({ action: "binding/get", chatId: CHAT_A })).body.binding;
        assert.equal(before.generation, 1);
        assert.equal((await harness.call({ action: "maintenance/pause" })).status, 200);

        const reset = privateText("/new", OWNER_A, CHAT_A, "Owner", "m-reset-duplicate");
        for (let attempt = 0; attempt < 2; attempt += 1) {
            assert.equal((await sendWebhook(harness, fake, TOKEN_A, reset)).status, 200);
        }
        const paused = privateText("paused duplicate", OWNER_A, CHAT_A, "Owner", "m-paused-duplicate");
        for (let attempt = 0; attempt < 2; attempt += 1) {
            assert.equal((await sendWebhook(harness, fake, TOKEN_A, paused)).status, 200);
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage").length, 0);

        const resumed = await harness.call({ action: "maintenance/resume" });
        assert.equal(resumed.status, 200);
        await waitFor(
            async () => (await harness.call({ action: "status" })).body.conversation?.delivered === 2,
            "reset and paused reply delivered",
        );
        const after = (await harness.call({ action: "binding/get", chatId: CHAT_A })).body.binding;
        assert.equal(after.generation, before.generation + 1);
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage").length, 1);
        const status = (await harness.call({ action: "status" })).body;
        assert.equal(status.conversation.accepted, 2);
        assert.equal(status.conversation.delivered, 2);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("an owner Group reply over webhook is answered whatever shape Zalo gives the undocumented reply field", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-group-reply-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await setupWebhookBot(harness, fake, enconvo, { token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, projectId: "proj-alpha" });
        assert.equal((await harness.call({ action: "agent/set", agentKey: AGENT, enabled: true })).status, 200);
        const event = groupText("@bot.WebhookA tiếp tục", OWNER_A, "group-1", "m-group-reply");
        // Zalo documents no reply field; whatever it sends must not drop the owner's message.
        (event.message as Record<string, unknown>).reply_to_message = { message_id: "bot-msg", text: "quoted" };
        assert.equal((await sendWebhook(harness, fake, TOKEN_A, event)).status, 200);
        await waitFor(
            () => fake.callsFor("sendMessage", TOKEN_A).some((call) => call.body?.chat_id === "group-1"),
            "group reply delivered",
        );
    } finally {
        await harness?.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook delivers a link message to the Agent and refuses a link event without link_url", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.WebhookA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-webhook-link-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await setupWebhookBot(harness, fake, enconvo, { token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, projectId: "proj-alpha" });
        const linkEvent = (messageId: string, fields: Record<string, unknown>) => ({
            event_name: "message.link.received",
            message: {
                message_id: messageId,
                date: Date.now(),
                message_type: "CHAT_LINK",
                from: { id: OWNER_A, display_name: "Owner", is_bot: false },
                chat: { id: CHAT_A, chat_type: "PRIVATE" },
                ...fields,
            },
        });
        const missing = await sendWebhook(harness, fake, TOKEN_A, linkEvent("m-link-missing", { caption: "no link" }));
        assert.notEqual(missing.status, 200);
        const accepted = await sendWebhook(
            harness,
            fake,
            TOKEN_A,
            linkEvent("m-link", { link_url: "https://news.example.test/hook-link", title: "Hook Link", caption: "" }),
        );
        assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
        await waitFor(() => host.agentCalls().length === 1, "Agent called for the webhook link");
        assert.match(String(host.agentCalls()[0]!.params.message), /https:\/\/news\.example\.test\/hook-link/);
    } finally {
        await harness?.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
