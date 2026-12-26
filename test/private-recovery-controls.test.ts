import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { botTokenKey } from "../src/pairing/bot-storage.ts";
import { FakeEnconvoHost, ownerWords } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    privateText,
    startMultiHarness,
    waitFor,
    type MultiHarness,
} from "./support/test-doubles.ts";

const TOKEN_A = "secret-recovery-token-a-7f31";
const TOKEN_B = "secret-recovery-token-b-9c42";
const BOT_A = "recovery-bot-a";
const BOT_B = "recovery-bot-b";
const OWNER_A = "recovery-owner-a";
const OWNER_B = "recovery-owner-b";
const CHAT_A = "recovery-chat-a";
const CHAT_B = "recovery-chat-b";
const SHARED_CHAT = "recovery-shared-chat";
const AGENT = "shared_agent|chat_command";
const PREFERENCE_KEY = "zalo_bot|zalo_bot";

function hostWithTwoProjects(): FakeEnconvoHost {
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

async function pairAndBind(
    harness: MultiHarness,
    input: {
        botId: string;
        token: string;
        ownerId: string;
        chatId: string;
        projectId: string;
        fake: FakeMultiZalo;
        enconvo: FakeEnconvoNative;
    },
): Promise<void> {
    assert.equal(
        (await harness.call({ action: "token", botId: input.botId, token: input.token })).status,
        200,
    );
    assert.equal((await harness.call({ action: "polling/start", botId: input.botId })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: input.botId });
    assert.equal(pairing.status, 200);
    const code = pairing.body.pairing.code as string;
    input.fake.enqueue(
        input.token,
        privateText(code, input.ownerId, input.chatId, input.ownerId, `m-pair-${input.botId}`),
    );
    await waitFor(async () => {
        const status = await harness.call({ action: "status", botId: input.botId });
        return status.body.pendingOwner?.userId === input.ownerId;
    }, `pending owner ${input.botId}`);
    input.enconvo.alertAction = "confirm";
    const confirmed = await harness.confirmOwner({ botId: input.botId });
    assert.equal(confirmed.body.confirmed, true);
    const binding = await harness.call({
        action: "binding/set",
        botId: input.botId,
        chatId: input.chatId,
        projectId: input.projectId,
        agentKey: AGENT,
    });
    assert.equal(binding.status, 200, JSON.stringify(binding.body));
}

async function statusFor(harness: MultiHarness, botId: string): Promise<any> {
    return (await harness.call({ action: "status", botId })).body;
}

function sendTexts(fake: FakeMultiZalo, token: string): string[] {
    return fake
        .callsFor("sendMessage", token)
        .map((call) => (typeof call.body?.text === "string" ? call.body.text : ""));
}

function chunkedAnswer(): string {
    return "A".repeat(2000) + "B".repeat(2000) + "C".repeat(500);
}

function twoChunkAnswer(): string {
    return "A".repeat(2000) + "B".repeat(1000);
}

function countOf(texts: string[], value: string): number {
    return texts.filter((entry) => entry === value).length;
}

function listDeliveries(harness: MultiHarness, botId: string) {
    return harness.call({ action: "delivery/list", botId });
}

function reconcile(
    harness: MultiHarness,
    botId: string,
    input: Record<string, unknown>,
) {
    return harness.call({ action: "delivery/reconcile", botId, ...input });
}

function removeTokenPreference(enconvo: FakeEnconvoNative, botId: string): () => void {
    const config = (enconvo.preferences[PREFERENCE_KEY] ??= {});
    const key = botTokenKey(botId);
    const saved = config[key];
    delete config[key];
    return () => {
        config[key] = saved;
    };
}

test("lists redacted delivery state and reconciles an uncertain chunk only after proof and authorization", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-uncertain-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    const answer = chunkedAnswer();
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            deliveryRetryBaseMs: 10,
        });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = () => answer;
        fake.sendMessageBehavior = ({ callIndex }) => {
            if (callIndex === 2) return { dropResponse: true };
            return undefined;
        };
        fake.enqueue(TOKEN_A, privateText("lose second chunk", OWNER_A, CHAT_A, "Owner A", "m-rec-uncertain"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.uncertain === 1,
            "uncertain chunk recorded",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);

        const listed = await listDeliveries(harness, BOT_A);
        assert.equal(listed.status, 200);
        const items = listed.body.deliveries as Array<Record<string, unknown>>;
        assert.equal(items.length, 3);
        assert.deepEqual(
            items.map((item) => [item.chunkIndex, item.status]),
            [
                [0, "delivered"],
                [1, "uncertain"],
                [2, "pending"],
            ],
        );
        for (const item of items) {
            assert.equal("text" in item, false);
            assert.equal("chatId" in item, false);
            assert.equal("token" in item, false);
        }
        const listedText = JSON.stringify(listed.body);
        assert.equal(listedText.includes(answer), false);
        assert.equal(listedText.includes(TOKEN_A), false);
        assert.equal(listedText.includes("/tmp/fake"), false);
        assert.equal(listedText.includes("proj-alpha"), false);

        host.setAgentConfig(AGENT, { tool_access: { mode: "manual" } });
        const blockedPermissions = await reconcile(harness, BOT_A, {
            messageId: "m-rec-uncertain",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(blockedPermissions.status, 409);
        assert.equal(blockedPermissions.body.error, "permissions_changed");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        host.setAgentConfig(AGENT, { tool_access: { mode: "auto" } });

        const session = host.sessions.values().next().value;
        assert.ok(session);
        host.sessions.delete(session.sessionId);
        const blockedSession = await reconcile(harness, BOT_A, {
            messageId: "m-rec-uncertain",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(blockedSession.status, 409);
        assert.equal(blockedSession.body.error, "session_lost");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        host.sessions.set(session.sessionId, session);

        const restoreToken = removeTokenPreference(enconvo, BOT_A);
        const blockedToken = await reconcile(harness, BOT_A, {
            messageId: "m-rec-uncertain",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(blockedToken.status, 409);
        assert.equal(blockedToken.body.error, "token_unavailable");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        restoreToken();

        const results = await Promise.all([
            reconcile(harness, BOT_A, { messageId: "m-rec-uncertain", chunkIndex: 1, outcome: "not_delivered" }),
            reconcile(harness, BOT_A, { messageId: "m-rec-uncertain", chunkIndex: 1, outcome: "not_delivered" }),
            reconcile(harness, BOT_A, { messageId: "m-rec-uncertain", chunkIndex: 1, outcome: "not_delivered" }),
        ]);
        for (const result of results) assert.equal(result.status, 200, JSON.stringify(result.body));
        assert.equal(results.filter((result) => result.body.outcome === "requeued").length, 1);
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "reconciled chunks delivered",
        );
        assert.equal(host.agentCalls().length, 1);
        const sent = sendTexts(fake, TOKEN_A);
        assert.equal(sent.length, 4);
        assert.equal(countOf(sent, "A".repeat(2000)), 1);
        assert.equal(countOf(sent, "B".repeat(2000)), 2);
        assert.equal(countOf(sent, "C".repeat(500)), 1);

        const repeated = await reconcile(harness, BOT_A, {
            messageId: "m-rec-uncertain",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(repeated.status, 200);
        assert.equal(repeated.body.outcome, "unchanged");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 4);

        await harness.stop();
        harness = null;
        restarted = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            deliveryRetryBaseMs: 10,
        });
        const startup = await restarted.startup();
        assert.equal(startup.status, 200);
        await new Promise((resolve) => setTimeout(resolve, 120));
        const replay = await reconcile(restarted, BOT_A, {
            messageId: "m-rec-uncertain",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(replay.status, 200);
        assert.equal(replay.body.outcome, "unchanged");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 4);
        assert.equal(host.agentCalls().length, 1);
        const finalStatus = await statusFor(restarted, BOT_A);
        assert.equal(finalStatus.conversation.delivered, 1);
        assert.equal(finalStatus.conversation.uncertain, 0);
        const finalList = await listDeliveries(restarted, BOT_A);
        assert.deepEqual(
            (finalList.body.deliveries as Array<Record<string, unknown>>).map((item) => item.status),
            ["delivered", "delivered", "delivered"],
        );
        const logs = JSON.stringify(restarted.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes("A".repeat(100)), false);
        assert.equal(logs.includes("/tmp/fake"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("confirms a delivered uncertain chunk without resending it and rechecks binding changes", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-confirm-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    const answer = chunkedAnswer();
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = () => answer;
        fake.sendMessageBehavior = ({ callIndex }) => {
            if (callIndex === 2) return { dropResponse: true };
            return undefined;
        };
        fake.enqueue(TOKEN_A, privateText("confirm chunk", OWNER_A, CHAT_A, "Owner A", "m-rec-confirm"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.uncertain === 1,
            "uncertain recorded",
        );
        host.setAgentConfig(AGENT, { tool_access: { mode: "manual" } });
        const changedPermission = await reconcile(harness, BOT_A, {
            messageId: "m-rec-confirm",
            chunkIndex: 1,
            outcome: "delivered",
            receiptId: "operator-receipt-1",
        });
        assert.equal(changedPermission.status, 200);
        assert.equal(changedPermission.body.outcome, "marked_delivered");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        host.setAgentConfig(AGENT, { tool_access: { mode: "auto" } });

        const changedBinding = await harness.call({
            action: "binding/set",
            botId: BOT_A,
            chatId: CHAT_A,
            projectId: "proj-beta",
            agentKey: AGENT,
        });
        assert.equal(changedBinding.status, 200);
        const staleRetry = await reconcile(harness, BOT_A, {
            messageId: "m-rec-confirm",
            chunkIndex: 2,
            outcome: "not_delivered",
        });
        assert.equal(staleRetry.status, 409);
        assert.equal(staleRetry.body.error, "binding_changed");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("confirms a delivered uncertain chunk then delivers only the next chunk once", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-partial-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    const answer = chunkedAnswer();
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = () => answer;
        fake.sendMessageBehavior = ({ callIndex }) => {
            if (callIndex === 2) return { dropResponse: true };
            return undefined;
        };
        fake.enqueue(TOKEN_A, privateText("confirm delivered", OWNER_A, CHAT_A, "Owner A", "m-rec-delivered"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.uncertain === 1,
            "uncertain recorded",
        );

        const confirmed = await reconcile(harness, BOT_A, {
            messageId: "m-rec-delivered",
            chunkIndex: 1,
            outcome: "delivered",
            receiptId: "operator-receipt-1",
        });
        assert.equal(confirmed.status, 200);
        assert.equal(confirmed.body.outcome, "marked_delivered");
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "next chunk delivered after confirmation",
        );
        assert.equal(host.agentCalls().length, 1);
        const sent = sendTexts(fake, TOKEN_A);
        assert.equal(sent.length, 3);
        assert.equal(countOf(sent, "A".repeat(2000)), 1);
        assert.equal(countOf(sent, "B".repeat(2000)), 1);
        assert.equal(countOf(sent, "C".repeat(500)), 1);

        const repeated = await reconcile(harness, BOT_A, {
            messageId: "m-rec-delivered",
            chunkIndex: 1,
            outcome: "delivered",
            receiptId: "operator-receipt-1",
        });
        assert.equal(repeated.status, 200);
        assert.equal(repeated.body.outcome, "unchanged");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 3);

        await harness.stop();
        harness = null;
        restarted = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        assert.equal((await restarted.startup()).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 100));
        const afterRestart = await reconcile(restarted, BOT_A, {
            messageId: "m-rec-delivered",
            chunkIndex: 1,
            outcome: "delivered",
            receiptId: "operator-receipt-1",
        });
        assert.equal(afterRestart.status, 200);
        assert.equal(afterRestart.body.outcome, "unchanged");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 3);
        assert.equal(host.agentCalls().length, 1);
        const list = await listDeliveries(restarted, BOT_A);
        const chunkOne = (list.body.deliveries as Array<Record<string, unknown>>).find(
            (item) => item.chunkIndex === 1,
        );
        assert.equal(chunkOne?.status, "delivered");
        assert.equal(chunkOne?.receiptId, "operator-receipt-1");
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("surfaces withheld chunks and requires an authorized per-chunk retry without rerunning the agent", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-withheld-"));
    let harness: MultiHarness | null = null;
    const answer = twoChunkAnswer();
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentCallOverride = (params) => {
            host.setAgentConfig(AGENT, { tool_access: { mode: "manual" } });
            return {
                sessionId: params.sessionId,
                agent: AGENT,
                status: "done",
                answer,
            };
        };
        fake.enqueue(TOKEN_A, privateText("withheld chunks", OWNER_A, CHAT_A, "Owner A", "m-rec-withheld"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.withheld === 1,
            "delivery withheld",
        );
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        assert.equal(host.agentCalls().length, 1);

        const listed = await listDeliveries(harness, BOT_A);
        const withheldItems = listed.body.deliveries as Array<Record<string, unknown>>;
        assert.deepEqual(
            withheldItems.map((item) => [item.chunkIndex, item.status]),
            [
                [0, "withheld"],
                [1, "withheld"],
            ],
        );
        assert.equal(JSON.stringify(listed.body).includes(answer), false);

        const blocked = await reconcile(harness, BOT_A, {
            messageId: "m-rec-withheld",
            chunkIndex: 0,
            outcome: "not_delivered",
        });
        assert.equal(blocked.status, 409);
        assert.equal(blocked.body.error, "permissions_changed");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);

        host.setAgentConfig(AGENT, { tool_access: { mode: "auto" } });
        const outOfOrder = await reconcile(harness, BOT_A, {
            messageId: "m-rec-withheld",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(outOfOrder.status, 409);
        assert.equal(outOfOrder.body.error, "earlier_chunk_unresolved");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);

        const first = await reconcile(harness, BOT_A, {
            messageId: "m-rec-withheld",
            chunkIndex: 0,
            outcome: "not_delivered",
        });
        assert.equal(first.status, 200);
        assert.equal(first.body.outcome, "requeued");
        await waitFor(
            async () => fake.callsFor("sendMessage", TOKEN_A).length === 1,
            "first withheld chunk retried",
        );
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.withheld === 1,
            "remaining withheld chunk still visible",
        );
        const between = await listDeliveries(harness, BOT_A);
        assert.deepEqual(
            (between.body.deliveries as Array<Record<string, unknown>>).map((item) => item.status),
            ["delivered", "withheld"],
        );

        const second = await reconcile(harness, BOT_A, {
            messageId: "m-rec-withheld",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(second.status, 200);
        assert.equal(second.body.outcome, "requeued");
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "remaining withheld chunk delivered",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.deepEqual(sendTexts(fake, TOKEN_A), ["A".repeat(2000), "B".repeat(1000)]);
        const repeated = await reconcile(harness, BOT_A, {
            messageId: "m-rec-withheld",
            chunkIndex: 1,
            outcome: "not_delivered",
        });
        assert.equal(repeated.status, 200);
        assert.equal(repeated.body.outcome, "unchanged");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes(answer), false);
        assert.equal(logs.includes("/tmp/fake"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("operator reconciliation requires explicit bot selection and keeps two bots isolated", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.RecoveryB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-isolation-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: SHARED_CHAT,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        await pairAndBind(harness, {
            botId: BOT_B,
            token: TOKEN_B,
            ownerId: OWNER_B,
            chatId: SHARED_CHAT,
            projectId: "proj-beta",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = (_token, params) =>
            params.sessionId.includes("alpha") ? "A" : "B";
        fake.sendMessageBehavior = ({ token }) => {
            if (token === TOKEN_A && fake.callsFor("sendMessage", TOKEN_A).length === 1) {
                return { dropResponse: true };
            }
            return undefined;
        };
        const ambiguousList = await harness.call({ action: "delivery/list" });
        assert.equal(ambiguousList.status, 409);
        assert.equal(ambiguousList.body.error, "bot_selection_required");
        const ambiguousReconcile = await harness.call({
            action: "delivery/reconcile",
            messageId: "m-shared-rec",
            chunkIndex: 0,
            outcome: "not_delivered",
        });
        assert.equal(ambiguousReconcile.status, 409);
        assert.equal(ambiguousReconcile.body.error, "bot_selection_required");

        fake.enqueue(TOKEN_A, privateText("A only", OWNER_A, SHARED_CHAT, "Owner A", "m-shared-rec"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.uncertain === 1,
            "bot A uncertain",
        );
        const listB = await listDeliveries(harness, BOT_B);
        assert.equal(listB.status, 200);
        assert.deepEqual(listB.body.deliveries, []);
        const retried = await reconcile(harness, BOT_A, {
            messageId: "m-shared-rec",
            chunkIndex: 0,
            outcome: "not_delivered",
        });
        assert.equal(retried.status, 200);
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "bot A delivered",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        assert.equal(fake.callsFor("sendMessage", TOKEN_B).length, 0);
        assert.equal((await statusFor(harness, BOT_B)).conversation.accepted, 0);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("Maintenance keeps durable intake without agent or sends across restart and reconciles before resume", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-maintenance-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    let finalHarness: MultiHarness | null = null;
    const longAnswer = chunkedAnswer();
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = (_token, params) => {
            const message = ownerWords(params.message);
            if (message === "first uncertain") return longAnswer;
            return `reply:${message}`;
        };
        fake.sendMessageBehavior = ({ callIndex }) => {
            if (callIndex === 1) return { dropResponse: true };
            return undefined;
        };
        fake.enqueue(TOKEN_A, privateText("first uncertain", OWNER_A, CHAT_A, "Owner A", "m-maint-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.uncertain === 1,
            "uncertain before maintenance",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 1);

        const paused = await harness.call({ action: "maintenance/pause", botId: BOT_A });
        assert.equal(paused.status, 200);
        assert.equal(paused.body.maintenance, true);
        const pausedStatus = await statusFor(harness, BOT_A);
        assert.equal(pausedStatus.conversation.maintenance, true);

        fake.enqueue(TOKEN_A, privateText("paused one", OWNER_A, CHAT_A, "Owner A", "m-maint-2"));
        fake.enqueue(TOKEN_A, privateText("paused two", OWNER_A, CHAT_A, "Owner A", "m-maint-3"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.accepted === 3,
            "paused intake persisted",
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 1);

        await harness.stop();
        harness = null;
        restarted = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        assert.equal((await restarted.startup()).status, 200);
        assert.equal((await statusFor(restarted, BOT_A)).conversation.maintenance, true);
        fake.enqueue(TOKEN_A, privateText("paused three", OWNER_A, CHAT_A, "Owner A", "m-maint-4"));
        await waitFor(
            async () => (await statusFor(restarted!, BOT_A)).conversation?.accepted === 4,
            "paused intake persisted after restart",
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 1);

        const resumed = await restarted.call({ action: "maintenance/resume", botId: BOT_A });
        assert.equal(resumed.status, 200);
        assert.equal(resumed.body.maintenance, false);
        assert.ok(resumed.body.reconciled.uncertain >= 1);
        await waitFor(
            async () => (await statusFor(restarted!, BOT_A)).conversation?.delivered === 3,
            "queued work delivered after resume",
        );
        assert.equal(host.agentCalls().length, 4);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.message),
            ["first uncertain", "paused one", "paused two", "paused three"],
        );
        const sent = sendTexts(fake, TOKEN_A);
        assert.equal(sent.length, 4);
        assert.equal(sent[0], longAnswer.slice(0, 2000));
        assert.deepEqual(sent.slice(1), ["reply:paused one", "reply:paused two", "reply:paused three"]);
        const after = await statusFor(restarted, BOT_A);
        assert.equal(after.conversation.delivered, 3);
        assert.equal(after.conversation.uncertain, 1);
        assert.equal(after.conversation.maintenance, false);
        const list = await listDeliveries(restarted, BOT_A);
        const statuses = list.body.deliveries as Array<Record<string, unknown>>;
        assert.equal(statuses.find((item) => item.messageId === "m-maint-1" && item.chunkIndex === 0)?.status, "uncertain");
        assert.equal(statuses.find((item) => item.messageId === "m-maint-1" && item.chunkIndex === 1)?.status, "pending");

        const repeated = await restarted.call({ action: "maintenance/resume", botId: BOT_A });
        assert.equal(repeated.status, 200);
        assert.equal(repeated.body.maintenance, false);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(host.agentCalls().length, 4);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 4);

        await restarted.stop();
        restarted = null;
        finalHarness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        assert.equal((await finalHarness.startup()).status, 200);
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(host.agentCalls().length, 4);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 4);
        const finalStatus = await statusFor(finalHarness, BOT_A);
        assert.equal(finalStatus.conversation.delivered, 3);
        assert.equal(finalStatus.conversation.uncertain, 1);
        const logs = JSON.stringify(finalHarness.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes("reply:paused three"), false);
        assert.equal(logs.includes("/tmp/fake"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        if (finalHarness) await finalHarness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("status reply is safe and read-only and replayed status is deduplicated across restart", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-status-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        const beforeStatus = (await statusFor(harness, BOT_A)).polling.processedUpdates;
        const statusUpdate = privateText("/status", OWNER_A, CHAT_A, "Owner A", "m-status-1");
        fake.enqueue(TOKEN_A, statusUpdate);
        fake.enqueue(TOKEN_A, statusUpdate);
        fake.enqueue(TOKEN_A, statusUpdate);
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).polling.processedUpdates >= beforeStatus + 3,
            "status updates processed",
        );
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "status reply delivered",
        );
        assert.equal(host.agentCalls().length, 0);
        assert.equal(host.answeredTurns.length, 0);
        const statusReply = sendTexts(fake, TOKEN_A);
        assert.equal(statusReply.length, 1);
        assert.match(statusReply[0]!, /^Conversation conv-[0-9a-f]{12}: idle$/);
        assert.equal(statusReply[0]!.includes("proj-alpha"), false);
        assert.equal(statusReply[0]!.includes("Alpha Project"), false);
        assert.equal(statusReply[0]!.includes(AGENT), false);
        assert.equal(statusReply[0]!.includes(TOKEN_A), false);
        assert.equal(statusReply[0]!.includes(OWNER_A), false);
        assert.equal(statusReply[0]!.includes(CHAT_A), false);

        host.agentAnswerOverride = () => "normal reply";
        const beforeMessage = (await statusFor(harness, BOT_A)).polling.processedUpdates;
        fake.enqueue(TOKEN_A, privateText("hello", OWNER_A, CHAT_A, "Owner A", "m-status-2"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).polling.processedUpdates >= beforeMessage + 1,
            "normal message processed",
        );
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 2,
            "normal reply delivered",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);

        await harness.stop();
        harness = null;
        restarted = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        assert.equal((await restarted.startup()).status, 200);
        fake.enqueue(TOKEN_A, statusUpdate);
        await waitFor(
            async () => (await statusFor(restarted!, BOT_A)).polling.processedUpdates >= 1,
            "replayed status update processed",
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        const after = await statusFor(restarted, BOT_A);
        assert.equal(after.conversation.accepted, 2);
        assert.equal(after.conversation.delivered, 2);
        const logs = JSON.stringify(restarted.logs);
        assert.equal(logs.includes("normal reply"), false);
        assert.equal(logs.includes(TOKEN_A), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("new resets generation during active work, holds older work, keeps the original Project and Memory, and deduplicates replay", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RecoveryA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-recovery-new-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = (_token, params) => `answer:${ownerWords(params.message)}`;
        let releaseGate: (() => void) | null = null;
        host.agentCallGate = new Promise<void>((resolve) => {
            releaseGate = resolve;
        });
        fake.enqueue(TOKEN_A, privateText("old active", OWNER_A, CHAT_A, "Owner A", "m-new-old-1"));
        await waitFor(() => host.agentCalls().length === 1, "old active call started");
        fake.enqueue(TOKEN_A, privateText("older queued", OWNER_A, CHAT_A, "Owner A", "m-new-old-2"));
        const newUpdate = privateText("/new", OWNER_A, CHAT_A, "Owner A", "m-new-cmd-1");
        fake.enqueue(TOKEN_A, newUpdate);
        fake.enqueue(TOKEN_A, newUpdate);
        await waitFor(async () => {
            const binding = await harness!.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
            return binding.body.binding?.generation === 2;
        }, "generation advanced during active work");
        const resetBinding = await harness.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
        assert.equal(resetBinding.body.binding.generation, 2);
        assert.equal(resetBinding.body.binding.revision, 1);
        assert.equal(resetBinding.body.binding.projectId, "proj-alpha");
        assert.equal(resetBinding.body.binding.agentKey, AGENT);
        assert.equal(resetBinding.body.binding.hostSessionId, null);

        releaseGate!();
        await waitFor(
            async () => {
                const status = await statusFor(harness!, BOT_A);
                return status.conversation?.held === 2 && status.conversation?.pending === 0;
            },
            "older work held and stale turn discarded",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        assert.equal(host.agentCallGate !== null, true);

        const firstSessions = [...host.sessions.keys()];
        assert.equal(firstSessions.length, 1);
        const oldSession = host.sessions.get(firstSessions[0]!)!;
        assert.equal(oldSession.history.length, 2);
        assert.equal(oldSession.history[0]!.content, "old active");

        const beforeAfter = (await statusFor(harness, BOT_A)).polling.processedUpdates;
        fake.enqueue(TOKEN_A, privateText("after reset", OWNER_A, CHAT_A, "Owner A", "m-new-after-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).polling.processedUpdates >= beforeAfter + 1,
            "after reset processed",
        );
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 2,
            "after reset delivered",
        );
        assert.equal(host.agentCalls().length, 2);
        assert.equal(host.answeredTurns.length, 2);
        const callOne = host.agentCalls()[0]!;
        const callTwo = host.agentCalls()[1]!;
        assert.notEqual(callOne.params.sessionId, callTwo.params.sessionId);
        const newSession = host.sessions.get(String(callTwo.params.sessionId))!;
        assert.equal(newSession.projectId, "proj-alpha");
        assert.equal(newSession.extensionName, "shared_agent");
        assert.equal(newSession.commandName, "chat_command");
        assert.equal(host.sessions.has(oldSession.sessionId), true);
        assert.equal(host.sessions.get(oldSession.sessionId)!.history.length, 2);
        assert.equal(host.memoryReads, 0);
        assert.equal(host.calls.some((call) => /delete/i.test(call.route)), false);
        const bindingAfter = await harness.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
        assert.equal(bindingAfter.body.binding.generation, 2);
        assert.equal(bindingAfter.body.binding.revision, 1);
        assert.equal(bindingAfter.body.binding.hostSessionId, newSession.sessionId);
        assert.deepEqual(sendTexts(fake, TOKEN_A), ["answer:after reset"]);
        const afterStatus = await statusFor(harness, BOT_A);
        assert.equal(afterStatus.conversation.accepted, 4);
        assert.equal(afterStatus.conversation.delivered, 2);
        assert.equal(afterStatus.conversation.held, 2);

        await harness.stop();
        harness = null;
        restarted = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        assert.equal((await restarted.startup()).status, 200);
        fake.enqueue(TOKEN_A, newUpdate);
        await waitFor(
            async () => (await statusFor(restarted!, BOT_A)).polling.processedUpdates >= 1,
            "replayed new processed",
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        const replayedBinding = await restarted.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
        assert.equal(replayedBinding.body.binding.generation, 2);
        assert.equal(host.agentCalls().length, 2);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 1);
        assert.equal((await statusFor(restarted, BOT_A)).conversation.accepted, 4);
        const logs = JSON.stringify(restarted.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes("after reset"), false);
        assert.equal(logs.includes("old active"), false);
        assert.equal(logs.includes("/tmp/fake"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
