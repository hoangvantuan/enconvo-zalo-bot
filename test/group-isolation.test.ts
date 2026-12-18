import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { NativeAPI } from "@enconvo/api";
import settings from "../src/bot_settings.ts";
import operator from "../src/api/operator.ts";
import manifest from "../package.json" with { type: "json" };
import { FakeEnconvoHost } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    privateText,
    startMultiHarness,
    waitFor,
    type MultiHarness,
} from "./support/test-doubles.ts";
import {
    FakeMediaTransport,
    groupMediaEvent,
    mediaOptions,
    pngBytes,
} from "./support/media-fixtures.ts";

const TOKEN_A = "secret-group-token-a-3b71";
const BOT_A = "group-bot-a";
const OWNER_A = "group-owner-a";
const PRIVATE_CHAT = "group-private-chat";
const GROUP_1 = "group-chat-1";
const GROUP_2 = "group-chat-2";
const GROUP_3 = "group-chat-unbound";
const AGENT = "shared_agent|chat_command";
const CLEARED = ["kb-cleared"];

function makeHost(): FakeEnconvoHost {
    const host = new FakeEnconvoHost({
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
    host.authorizeGroup = async ({ botId, chatId }) => botId === BOT_A && [GROUP_1, GROUP_2, GROUP_3].includes(chatId);
    return host;
}

async function pairOwner(harness: MultiHarness, fake: FakeMultiZalo, enconvo: FakeEnconvoNative): Promise<void> {
    assert.equal((await harness.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId: BOT_A })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: BOT_A });
    const code = pairing.body.pairing.code as string;
    fake.enqueue(TOKEN_A, privateText(code, OWNER_A, PRIVATE_CHAT, OWNER_A, "m-pair"));
    await waitFor(async () => {
        const status = await harness.call({ action: "status", botId: BOT_A });
        return status.body.pendingOwner?.userId === OWNER_A;
    }, "pending group owner");
    enconvo.alertAction = "confirm";
    assert.equal((await harness.confirmOwner({ botId: BOT_A })).body.confirmed, true);
}

async function bindConversation(
    harness: MultiHarness,
    input: { chatId: string; projectId: string; chatType: "PRIVATE" | "GROUP"; cleared?: string[] },
): Promise<{ status: number; body: any }> {
    const response = await harness.call({
        action: "binding/set",
        botId: BOT_A,
        chatId: input.chatId,
        projectId: input.projectId,
        agentKey: AGENT,
        chatType: input.chatType,
        ...(input.chatType === "GROUP" ? { groupClearedKnowledgeBases: input.cleared ?? CLEARED } : {}),
    });
    return { status: response.status, body: response.body };
}

function statusFor(harness: MultiHarness): Promise<any> {
    return harness.call({ action: "status", botId: BOT_A }).then((result) => result.body);
}

function messagesTo(fake: FakeMultiZalo, chatId?: string): Array<{ chatId: string; text: string }> {
    return fake
        .callsFor("sendMessage", TOKEN_A)
        .map((call) => ({ chatId: String(call.body?.chat_id ?? ""), text: String(call.body?.text ?? "") }))
        .filter((item) => chatId === undefined || item.chatId === chatId);
}

test("isolates two simulated Groups and private chat on one shared Project, accepts only owner mentions or replies, and rebinds one Group", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const passiveMediaUrl = "https://files.example.test/passive-group.png";
    transport.set(passiveMediaUrl, { body: pngBytes() });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-groups-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            groupsMode: "simulated",
            media: mediaOptions(host, transport),
        });
        await pairOwner(harness, fake, enconvo);
        assert.equal((await bindConversation(harness, { chatId: PRIVATE_CHAT, projectId: "proj-alpha", chatType: "PRIVATE" })).status, 200);
        assert.equal((await bindConversation(harness, { chatId: GROUP_1, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);
        assert.equal((await bindConversation(harness, { chatId: GROUP_2, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);
        const before = (await statusFor(harness)).polling.processedUpdates;
        fake.enqueue(TOKEN_A, groupMediaEvent({
            text: "bound but not authorized", fromId: OWNER_A, chatId: GROUP_1, messageId: "disabled-bound",
            mentions: [{ id: BOT_A, isBot: true }],
        }));
        await waitFor(async () => (await statusFor(harness!)).polling.processedUpdates > before, "disabled Group processed");
        assert.equal((await statusFor(harness)).conversation.accepted, 0);
        for (const chatId of [GROUP_1, GROUP_2]) {
            assert.equal((await harness.call({ action: "group/set", botId: BOT_A, chatId, enabled: true,
                groupClearedKnowledgeBases: CLEARED })).status, 200);
        }
        const g1BindingBefore = (await harness.call({ action: "binding/get", botId: BOT_A, chatId: GROUP_1 })).body.binding;
        const g2BindingBefore = (await harness.call({ action: "binding/get", botId: BOT_A, chatId: GROUP_2 })).body.binding;
        const privateBindingBefore = (await harness.call({ action: "binding/get", botId: BOT_A, chatId: PRIVATE_CHAT })).body.binding;
        assert.equal(g1BindingBefore.chatType, "GROUP");
        assert.deepEqual(g1BindingBefore.group, { clearedKnowledgeBases: CLEARED });
        host.agentAnswerOverride = (_token, params) => `reply:${String(params.message).split("\n")[0]}`;

        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "from group one",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-g1-1",
                mentions: [{ id: BOT_A, isBot: true }],
            }),
        );
        await waitFor(() => host.answeredTurns.length === 1, "group one owner mention called agent");
        await waitFor(() => messagesTo(fake, GROUP_1).length === 1, "group one reply delivered");

        const beforeRejected = (await statusFor(harness)).polling.processedUpdates;
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "passive traffic",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-passive-1",
                media: { kind: "image", url: passiveMediaUrl, fileName: "passive.png" },
            }),
        );
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "other member mention",
                fromId: "other-member",
                chatId: GROUP_1,
                messageId: "m-other-1",
                mentions: [{ id: BOT_A, isBot: true }],
                media: { kind: "image", url: passiveMediaUrl, fileName: "other.png" },
            }),
        );
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "@bot quoted impersonation",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-quoted-1",
                media: { kind: "image", url: passiveMediaUrl, fileName: "quoted.png" },
            }),
        );
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "wrong mention target",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-wrong-mention",
                mentions: [{ id: "some-other-bot", isBot: true }],
            }),
        );
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "unbound group",
                fromId: OWNER_A,
                chatId: GROUP_3,
                messageId: "m-unbound-1",
                mentions: [{ id: BOT_A, isBot: true }],
                media: { kind: "image", url: passiveMediaUrl, fileName: "unbound.png" },
            }),
        );
        await waitFor(
            async () => (await statusFor(harness!)).polling.processedUpdates >= beforeRejected + 5,
            "rejected group events processed",
        );
        assert.equal(host.answeredTurns.length, 1);
        assert.equal(host.agentCalls().length, 1);
        assert.equal(transport.requests.length, 0);
        assert.equal(messagesTo(fake).length, 1);
        assert.equal((await statusFor(harness)).conversation.accepted, 1);

        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "from group two",
                fromId: OWNER_A,
                chatId: GROUP_2,
                messageId: "m-g2-1",
                replyTo: { fromId: BOT_A, isBot: true, messageId: "bot-msg-1" },
            }),
        );
        await waitFor(() => host.answeredTurns.length === 2, "group two reply called agent");
        fake.enqueue(TOKEN_A, privateText("private hello", OWNER_A, PRIVATE_CHAT, "Owner", "m-private-1"));
        await waitFor(() => host.answeredTurns.length === 3, "private chat called agent");
        await waitFor(() => messagesTo(fake).length === 3, "all three replies delivered");

        const sessions = host.agentCalls().map((call) => String(call.params.sessionId));
        assert.equal(new Set(sessions).size, 3);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.projectId),
            ["proj-alpha", "proj-alpha", "proj-alpha"],
        );
        const g1Session = sessions[0]!;
        const g2Session = sessions[1]!;
        const privateSession = sessions[2]!;
        assert.equal(host.sessions.get(g1Session)!.history[0]!.content, "from group one");
        assert.equal(host.sessions.get(g2Session)!.history[0]!.content, "from group two");
        assert.equal(host.sessions.get(privateSession)!.history[0]!.content, "private hello");
        assert.equal(host.sessions.get(g1Session)!.history[0]!.content.includes("from group two"), false);
        assert.deepEqual(
            messagesTo(fake).map((entry) => [entry.chatId, entry.text]),
            [
                [GROUP_1, "reply:from group one"],
                [GROUP_2, "reply:from group two"],
                [PRIVATE_CHAT, "reply:private hello"],
            ],
        );

        const rebind = await bindConversation(harness, {
            chatId: GROUP_2,
            projectId: "proj-beta",
            chatType: "GROUP",
        });
        assert.equal(rebind.status, 200);
        const g1After = (await harness.call({ action: "binding/get", botId: BOT_A, chatId: GROUP_1 })).body.binding;
        const g2After = (await harness.call({ action: "binding/get", botId: BOT_A, chatId: GROUP_2 })).body.binding;
        const privateAfter = (await harness.call({ action: "binding/get", botId: BOT_A, chatId: PRIVATE_CHAT })).body.binding;
        assert.equal(g1After.revision, g1BindingBefore.revision);
        assert.equal(g1After.generation, g1BindingBefore.generation);
        assert.equal(g1After.hostSessionId, g1Session);
        assert.equal(privateAfter.revision, privateBindingBefore.revision);
        assert.equal(privateAfter.generation, privateBindingBefore.generation);
        assert.equal(privateAfter.hostSessionId, privateSession);
        assert.equal(g2After.revision, g2BindingBefore.revision + 1);
        assert.equal(g2After.generation, g2BindingBefore.generation + 1);
        assert.equal(g2After.projectId, "proj-beta");
        assert.equal(g2After.hostSessionId, null);

        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "after rebind",
                fromId: OWNER_A,
                chatId: GROUP_2,
                messageId: "m-g2-2",
                mentions: [{ id: BOT_A, isBot: true }],
            }),
        );
        await waitFor(() => host.answeredTurns.length === 4, "rebound group two called agent");
        const reboundSession = String(host.agentCalls()[3]!.params.sessionId);
        assert.notEqual(reboundSession, g2Session);
        assert.notEqual(reboundSession, g1Session);
        assert.notEqual(reboundSession, privateSession);
        assert.equal(host.answeredTurns[3]!.projectId, "proj-beta");
        assert.equal(host.sessions.get(g2Session)!.history.length, 2);
        assert.equal(host.sessions.get(g2Session)!.history[0]!.content, "from group two");
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "still group one",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-g1-2",
                replyTo: { fromId: BOT_A, isBot: true },
            }),
        );
        await waitFor(() => host.answeredTurns.length === 5, "group one kept original session");
        assert.equal(String(host.agentCalls()[4]!.params.sessionId), g1Session);
        assert.equal(host.answeredTurns[4]!.projectId, "proj-alpha");
        await waitFor(() => messagesTo(fake).length === 5, "rebound replies delivered");
        assert.equal(messagesTo(fake, GROUP_2).length, 2);
        assert.equal(messagesTo(fake, GROUP_1).length, 2);
        assert.equal(messagesTo(fake, PRIVATE_CHAT).length, 1);

        const logs = JSON.stringify(harness.logs);
        for (const secret of ["from group one", "private hello", "after rebind", TOKEN_A, OWNER_A]) {
            assert.equal(logs.includes(secret), false);
        }
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("enforces whole-Group source clearance before retrieval and delivery, withholds payroll data, and rechecks Clarifications and retries", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-groups-sources-"));
    let harness: MultiHarness | null = null;
    const neutral = "This result is withheld pending review in Enconvo.";
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            groupsMode: "simulated",
            media: mediaOptions(host, transport),
        });
        await pairOwner(harness, fake, enconvo);
        assert.equal((await bindConversation(harness, { chatId: PRIVATE_CHAT, projectId: "proj-alpha", chatType: "PRIVATE" })).status, 200);

        host.setAgentConfig(AGENT, {
            attached_knowledge_base: ["kb-cleared", "kb-payroll"],
            used_knowledge_bases: ["kb-cleared", "kb-payroll"],
        });
        const unsafeBind = await bindConversation(harness, {
            chatId: GROUP_1,
            projectId: "proj-alpha",
            chatType: "GROUP",
            cleared: CLEARED,
        });
        assert.equal(unsafeBind.status, 409);
        for (const chatId of [GROUP_1, GROUP_2]) {
            assert.equal((await harness.call({ action: "group/set", botId: BOT_A, chatId, enabled: true,
                groupClearedKnowledgeBases: CLEARED })).status, 200);
        }
        assert.equal(unsafeBind.body.error, "group_source_not_cleared");
        assert.equal((await harness.call({ action: "binding/get", botId: BOT_A, chatId: GROUP_1 })).body.binding, null);
        host.setAgentConfig(AGENT, {
            attached_knowledge_base: ["kb-cleared"],
            used_knowledge_bases: ["kb-cleared"],
        });
        assert.equal((await bindConversation(harness, { chatId: GROUP_1, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);
        assert.equal((await bindConversation(harness, { chatId: GROUP_2, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);

        host.setAgentConfig(AGENT, {
            attached_knowledge_base: ["kb-cleared", "kb-payroll"],
            used_knowledge_bases: ["kb-cleared", "kb-payroll"],
        });
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "Show payroll summary",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-g-restricted-before",
                mentions: [{ id: BOT_A, isBot: true }],
            }),
        );
        await waitFor(() => messagesTo(fake, GROUP_1).length === 1, "neutral notice before retrieval");
        assert.equal(host.agentCalls().length, 0);
        assert.equal(messagesTo(fake, GROUP_1)[0]!.text, neutral);
        assert.equal((await statusFor(harness)).conversation.blocked, 1);
        assert.equal(JSON.stringify(messagesTo(fake)).includes("payroll"), false);
        assert.equal(JSON.stringify(messagesTo(fake)).includes("kb-payroll"), false);
        host.setAgentConfig(AGENT, {
            attached_knowledge_base: ["kb-cleared"],
            used_knowledge_bases: ["kb-cleared"],
        });

        host.agentCallOverride = (params: any) => {
            host.setAgentConfig(AGENT, {
                attached_knowledge_base: ["kb-cleared", "kb-payroll"],
                used_knowledge_bases: ["kb-cleared", "kb-payroll"],
            });
            return {
                sessionId: params.sessionId,
                agent: AGENT,
                status: "done",
                answer: "PAYROLL-123 Alice salary 999",
            };
        };
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "Run payroll report",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-g-payroll",
                mentions: [{ id: BOT_A, isBot: true }],
            }),
        );
        await waitFor(() => messagesTo(fake, GROUP_1).length === 2, "neutral notice instead of revoked delivery");
        assert.equal(messagesTo(fake, GROUP_1)[1]!.text, neutral);
        await waitFor(async () => (await statusFor(harness!)).conversation.withheld >= 1, "payroll answer withheld");
        assert.equal(host.agentCalls().length, 1);
        const afterRevoke = JSON.stringify({
            sent: messagesTo(fake),
            logs: harness.logs,
            status: await statusFor(harness),
            list: await harness.call({ action: "delivery/list", botId: BOT_A }),
        });
        for (const sensitive of ["PAYROLL-123", "Alice", "salary", "kb-payroll", TOKEN_A]) {
            assert.equal(afterRevoke.includes(sensitive), false);
        }
        const blockedRetry = await harness.call({
            action: "delivery/reconcile",
            botId: BOT_A,
            messageId: "m-g-payroll",
            chunkIndex: 0,
            outcome: "not_delivered",
        });
        assert.equal(blockedRetry.status, 409);
        assert.equal(blockedRetry.body.error, "group_source_not_cleared");
        assert.equal(messagesTo(fake, GROUP_1).length, 2);
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        host.agentCallOverride = null;
        host.setAgentConfig(AGENT, {
            attached_knowledge_base: ["kb-cleared"],
            used_knowledge_bases: ["kb-cleared"],
        });

        host.agentCallOverride = (params: any) => ({
            sessionId: params.sessionId,
            agent: AGENT,
            status: "done",
            answer: "",
            question: {
                questionId: "q-group-1",
                title: "Choose report",
                message: "Which report should I use?",
                mode: "select_or_input",
                options: [{ label: "Report A", value: "a" }],
                multiple: false,
            },
        });
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "Which report should I use?",
                fromId: OWNER_A,
                chatId: GROUP_2,
                messageId: "m-g-question",
                mentions: [{ id: BOT_A, isBot: true }],
            }),
        );
        await waitFor(() => messagesTo(fake, GROUP_2).length === 1, "group clarification prompt delivered");
        assert.match(messagesTo(fake, GROUP_2)[0]!.text, /Which report should I use\?/);
        assert.equal(host.agentCalls().length, 2);

        host.setAgentConfig(AGENT, {
            attached_knowledge_base: ["kb-cleared", "kb-payroll"],
            used_knowledge_bases: ["kb-cleared", "kb-payroll"],
        });
        const beforeAnswerCalls = host.agentCalls().length;
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "Report A",
                fromId: OWNER_A,
                chatId: GROUP_2,
                messageId: "m-g-answer-revoked",
                mentions: [{ id: BOT_A, isBot: true }],
            }),
        );
        await waitFor(async () => (await statusFor(harness!)).polling.processedUpdates >= 1, "revoked answer processed");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(host.agentCalls().length, beforeAnswerCalls);
        assert.equal(messagesTo(fake, GROUP_2).length, 2);
        assert.equal(messagesTo(fake, GROUP_2)[1]!.text, neutral);
        assert.equal(messagesTo(fake, GROUP_2).join(" ").includes("payroll"), false);
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("sendFile", TOKEN_A).length, 0);
        assert.equal(JSON.stringify(harness.logs).includes("PAYROLL-123"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

for (const denied of ["retrieval", "answer", "question", "attachment", "delivery"]) {
    test("Group requires trusted whole-audience clearance for " + denied, async (t) => {
        const fake = new FakeMultiZalo();
        fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
        await fake.start();
        const enconvo = new FakeEnconvoNative();
        const host = makeHost();
        host.setAgentConfig(AGENT, { enable_memory: true, memory_write: true });
        host.authorizeGroup = denied === "retrieval" ? undefined : async request =>
            request.chatId === GROUP_1 && (request.phase === "retrieval" ||
                (request.phase === "result" && denied === "delivery"));
        const harness = await startMultiHarness({ fake, enconvo, host, groupsMode: "simulated",
            media: mediaOptions(host, new FakeMediaTransport()) });
        t.after(async () => {
            await harness.stop();
            await fake.close();
            fs.rmSync(harness.dataDir, { recursive: true, force: true });
        });
        await pairOwner(harness, fake, enconvo);
        assert.equal((await harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled: true })).status, 200);
        assert.equal((await harness.call({ action: "group/set", botId: BOT_A, chatId: GROUP_1,
            enabled: true, groupClearedKnowledgeBases: CLEARED })).status, 200);
        if (denied !== "retrieval") host.agentCallOverride = params => ({
            sessionId: params.sessionId, agent: AGENT, status: "done", newChat: false,
            answer: "Restricted salary", groupCleared: true,
            ...(denied === "question" ? { question: { questionId: "salary", title: "Secret", message: "Salary?", mode: "input" } } : {}),
            ...(denied === "attachment" ? { attachments: [{ fileName: "salary.png", mimeType: "image/png",
                dataBase64: Buffer.from(pngBytes()).toString("base64") }] } : {}),
        });
        fake.enqueue(TOKEN_A, groupMediaEvent({ text: "report", fromId: OWNER_A, chatId: GROUP_1,
            messageId: "restricted", mentions: [{ id: BOT_A, isBot: true }] }));
        await waitFor(() => messagesTo(fake, GROUP_1).length > 0, "neutral notice");
        assert.equal(host.agentCalls().length, denied === "retrieval" ? 0 : 1);
        assert.equal(host.memoryReads, 0);
        assert.equal(messagesTo(fake, GROUP_1)[0]?.text, "This result is withheld pending review in Enconvo.");
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        if (denied === "delivery") {
            const retry = await harness.call({ action: "delivery/reconcile", botId: BOT_A, messageId: "restricted",
                chunkIndex: 0, outcome: "not_delivered" });
            assert.equal(retry.body.error, "group_source_not_cleared");
        }
    });
}

test("two Standard Groups and a private chat resume separate sessions with native Memory", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    host.setAgentConfig(AGENT, { enable_memory: true, memory_write: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-standard-groups-"));
    const start = () => startMultiHarness({ fake, enconvo, host, dataDir, groupsMode: "simulated" });
    let harness = await start();
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairOwner(harness, fake, enconvo);
    assert.equal((await harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled: true })).status, 200);
    for (const chatId of [GROUP_1, GROUP_2]) {
        assert.equal((await harness.call({ action: "group/set", botId: BOT_A, chatId, enabled: true,
            groupClearedKnowledgeBases: CLEARED })).status, 200);
    }
    const send = async (chatId: string, messageId: string) => {
        const before = messagesTo(fake, chatId).length;
        fake.enqueue(TOKEN_A, chatId === PRIVATE_CHAT ? privateText(messageId, OWNER_A, chatId, "Owner", messageId) :
            groupMediaEvent({ text: messageId, fromId: OWNER_A, chatId, messageId, mentions: [{ id: BOT_A, isBot: true }] }));
        await waitFor(() => messagesTo(fake, chatId).length > before, messageId);
    };
    for (const id of [GROUP_1, GROUP_2, PRIVATE_CHAT]) await send(id, "first-" + id);
    const ids = host.answeredTurns.map(turn => turn.sessionId);
    assert.equal(new Set(ids).size, 3);
    assert.equal(host.memoryWrites.length, 3);
    await harness.stop();
    harness = await start();
    assert.equal((await harness.startup()).status, 200);
    host.setAgentConfig(AGENT, { memory_write: false });
    for (const id of [GROUP_1, GROUP_2, PRIVATE_CHAT]) await send(id, "next-" + id);
    assert.deepEqual(host.answeredTurns.slice(3).map(turn => turn.sessionId), ids);
    assert.ok(host.answeredTurns.every(turn => turn.projectId === null));
    assert.equal(host.memoryWrites.length, 3);
    assert.equal(host.memoryReads, 6);
    host.setAgentConfig(AGENT, { used_knowledge_bases: ["kb-payroll"] });
    await send(GROUP_1, "restricted-before");
    assert.equal(host.agentCalls().length, 6);
    assert.equal(messagesTo(fake, GROUP_1).at(-1)?.text, "This result is withheld pending review in Enconvo.");
    host.setAgentConfig(AGENT, { used_knowledge_bases: CLEARED });
    host.agentAnswerOverride = () => {
        host.setAgentConfig(AGENT, { used_knowledge_bases: ["kb-payroll"] });
        return "Payroll Jane https://private.example.test/salary.xlsx";
    };
    await send(GROUP_2, "restricted-during");
    assert.equal(host.agentCalls().length, 7);
    assert.equal(messagesTo(fake, GROUP_2).at(-1)?.text, "This result is withheld pending review in Enconvo.");
    const retry = await harness.call({ action: "delivery/reconcile", botId: BOT_A, messageId: "restricted-during",
        chunkIndex: 0, outcome: "not_delivered" });
    assert.equal(retry.status, 409);
    assert.equal(retry.body.error, "group_source_not_cleared");
    assert.doesNotMatch(JSON.stringify(messagesTo(fake)), /Jane|private.example|salary/);
    host.setAgentConfig(AGENT, { used_knowledge_bases: CLEARED });
    assert.equal((await harness.call({ action: "group/set", botId: BOT_A, chatId: GROUP_2, enabled: false })).status, 200);
    const revoked = await harness.call({ action: "delivery/reconcile", botId: BOT_A, messageId: "restricted-during",
        chunkIndex: 0, outcome: "not_delivered" });
    assert.equal(revoked.status, 409);
    assert.equal(revoked.body.error, "group_disabled");
    assert.equal(messagesTo(fake, GROUP_2).length, 3);
    host.agentAnswerOverride = null;
    host.agentQuestionOverride = { questionId: "group-report", title: "Report", message: "Which month?", mode: "input" };
    await send(GROUP_1, "new-report");
    assert.match(messagesTo(fake, GROUP_1).at(-1)!.text, /Which month/);
    const call = host.call.bind(host);
    t.mock.method(host, "call", async (route, params) => {
        if (route !== "agent/call/answer") return call(route, params);
        assert.equal(params.sessionId, ids[0]);
        assert.equal(params.questionId, "group-report");
        return { sessionId: ids[0], agent: AGENT, status: "done", answer: "Continued original report" };
    });
    host.agentQuestionOverride = undefined;
    await send(GROUP_1, "February");
    assert.equal(messagesTo(fake, GROUP_1).at(-1)!.text, "Continued original report");
});

for (const result of ["reply", "Clarification", "attachment"]) {
    test("revoking Group access retires a delayed " + result + " even after re-enabling", async (t) => {
        const fake = new FakeMultiZalo();
        fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
        await fake.start();
        const enconvo = new FakeEnconvoNative();
        const host = makeHost();
        const gate = Promise.withResolvers<void>();
        const harness = await startMultiHarness({ fake, enconvo, host, groupsMode: "simulated",
            media: mediaOptions(host, new FakeMediaTransport()) });
        t.after(async () => {
            gate.resolve();
            await harness.stop();
            await fake.close();
            fs.rmSync(harness.dataDir, { recursive: true, force: true });
        });
        await pairOwner(harness, fake, enconvo);
        assert.equal((await harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled: true })).status, 200);
        if (result !== "reply") {
            assert.equal((await bindConversation(harness, { chatId: GROUP_1, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);
        }
        const setAccess = async (enabled: boolean) => {
            const response = await harness.call({ action: "group/set", botId: BOT_A, chatId: GROUP_1,
                enabled, groupClearedKnowledgeBases: CLEARED });
            assert.equal(response.body.enabled, enabled);
        };
        await setAccess(true);
        host.agentCallGate = gate.promise;
        host.agentCallOverride = params => ({
            sessionId: params.sessionId, agent: AGENT, status: "done", newChat: false, answer: "Restricted result",
            ...(result === "Clarification" ? { question: { questionId: "restricted", title: "Secret", message: "Which file?", mode: "input" } } : {}),
            ...(result === "attachment" ? { attachments: [{ fileName: "salary.png", mimeType: "image/png",
                dataBase64: Buffer.from(pngBytes()).toString("base64") }] } : {}),
        });
        const send = (messageId: string) => fake.enqueue(TOKEN_A, groupMediaEvent({ text: messageId,
            fromId: OWNER_A, chatId: GROUP_1, messageId, mentions: [{ id: BOT_A, isBot: true }] }));
        send("old");
        await waitFor(() => host.agentCalls().length === 1, "delayed Group turn");
        await setAccess(false);
        gate.resolve();
        await setAccess(true);
        host.agentCallOverride = null;
        send("fresh");
        await waitFor(() => messagesTo(fake, GROUP_1).length === 1, "fresh reply");
        assert.equal(host.agentCalls().length, 2);
        assert.notEqual(host.agentCalls()[0]!.params.sessionId, host.agentCalls()[1]!.params.sessionId);
        assert.doesNotMatch(JSON.stringify(messagesTo(fake)), /Restricted|Which file|Secret|salary/);
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("sendFile", TOKEN_A).length, 0);
        assert.equal(host.calls.some(call => call.route === "agent/call/answer"), false);
    });
}

test("Group settings enable only the selected bot and do not require a Project", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    fake.addBot({ token: "fake-group-b", botId: "bot-b", accountName: "bot.GroupB" });
    await fake.start();
    t.after(() => fake.close());
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const harness = await startMultiHarness({ fake, enconvo, host, groupsMode: "simulated" });
    t.after(async () => {
        await harness.stop();
        fs.rmSync(harness.dataDir, { recursive: true, force: true });
    });
    await pairOwner(harness, fake, enconvo);
    assert.equal((await harness.call({ action: "bots/add", token: "fake-group-b" })).status, 200);
    t.mock.method(NativeAPI, "localApi", (route, params) => {
        assert.equal(route, "zalo_bot/operator");
        return operator(new Request("http://local", { method: "POST", body: JSON.stringify(params) }));
    });
    const actions = manifest.commands.find(command => command.name === "bot_settings")!.preferences!
        .find(item => item.name === "bot_action")!.data!;
    const apply = async (title: string) => {
        const action = actions.find(item => item.title === title);
        assert.ok(action);
        return JSON.stringify(await settings(new Request("http://local", { method: "POST", body: JSON.stringify({
            selected_bot: BOT_A, conversation_id: GROUP_1, bot_action: action.value, group_sources: "kb-cleared",
        }) })));
    };
    const policy = async (botId: string) => (await harness.call({ action: "group/get", botId, chatId: GROUP_1 })).body;
    assert.equal(JSON.stringify(await policy(BOT_A)).includes(GROUP_1), false);
    assert.equal((await policy(BOT_A)).enabled, false);
    assert.match(await apply("Enable Group"), /Enabled Group/);
    assert.equal((await policy(BOT_A)).enabled, true);
    assert.deepEqual((await policy(BOT_A)).groupClearedKnowledgeBases, CLEARED);
    assert.equal((await policy("bot-b")).enabled, false);
    const other = { botId: "bot-b" };
    assert.equal((await harness.call({ action: "polling/start", ...other })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", ...other });
    fake.enqueue("fake-group-b", privateText(pairing.body.pairing.code, OWNER_A, PRIVATE_CHAT, OWNER_A, "pair-b"));
    const status = async () => (await harness.call({ action: "status", ...other })).body;
    await waitFor(async () => (await status()).pendingOwner?.userId === OWNER_A, "second owner verified");
    assert.equal((await harness.confirmOwner(other)).body.confirmed, true);
    assert.equal((await harness.call({ action: "agent/set", ...other, enabled: true, agentKey: AGENT })).status, 200);
    const before = (await status()).polling.processedUpdates;
    fake.enqueue("fake-group-b", groupMediaEvent({ text: "same Group", fromId: OWNER_A, chatId: GROUP_1,
        messageId: "other-bot", mentions: [{ id: "bot-b", isBot: true }] }));
    await waitFor(async () => (await status()).polling.processedUpdates > before, "disabled second bot Group");
    assert.equal((await status()).conversation.accepted, 0);
    assert.equal(host.agentCalls().length, 0);
    assert.equal(fake.callsFor("sendMessage", "fake-group-b").length, 0);
    assert.match(await apply("Disable Group"), /Disabled Group/);
    assert.equal((await policy(BOT_A)).enabled, false);
});

test("keeps real Group bindings and traffic disabled by default", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const groupMediaUrl = "https://files.example.test/real-group.png";
    transport.set(groupMediaUrl, { body: pngBytes() });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-groups-disabled-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, media: mediaOptions(host, transport) });
        await pairOwner(harness, fake, enconvo);
        assert.equal((await bindConversation(harness, { chatId: PRIVATE_CHAT, projectId: "proj-alpha", chatType: "PRIVATE" })).status, 200);
        const gate = await harness.call({ action: "group/set", botId: BOT_A, chatId: GROUP_1, enabled: true });
        assert.equal(gate.status, 409);
        assert.equal(gate.body.error, "groups_disabled");
        const refused = await bindConversation(harness, {
            chatId: GROUP_1,
            projectId: "proj-alpha",
            chatType: "GROUP",
        });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.error, "groups_disabled");
        assert.equal((await harness.call({ action: "binding/get", botId: BOT_A, chatId: GROUP_1 })).body.binding, null);
        const before = (await statusFor(harness)).polling.processedUpdates;
        fake.enqueue(
            TOKEN_A,
            groupMediaEvent({
                text: "hello real group",
                fromId: OWNER_A,
                chatId: GROUP_1,
                messageId: "m-real-group-1",
                mentions: [{ id: BOT_A, isBot: true }],
                media: { kind: "image", url: groupMediaUrl, fileName: "real-group.png" },
            }),
        );
        await waitFor(async () => (await statusFor(harness!)).polling.processedUpdates >= before + 1, "group update rejected");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(transport.requests.length, 0);
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("sendFile", TOKEN_A).length, 0);
        assert.equal((await statusFor(harness)).conversation.accepted, 0);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
