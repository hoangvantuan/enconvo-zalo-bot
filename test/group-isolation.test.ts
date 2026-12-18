import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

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

test("isolates two Groups and private chat on one shared Project, accepts only owner mentions or replies, and rebinds one Group", async () => {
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
            groupsMode: "enabled",
            media: mediaOptions(host, transport),
        });
        await pairOwner(harness, fake, enconvo);
        assert.equal((await bindConversation(harness, { chatId: PRIVATE_CHAT, projectId: "proj-alpha", chatType: "PRIVATE" })).status, 200);
        assert.equal((await bindConversation(harness, { chatId: GROUP_1, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);
        assert.equal((await bindConversation(harness, { chatId: GROUP_2, projectId: "proj-alpha", chatType: "GROUP" })).status, 200);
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
        await waitFor(
            async () => (await statusFor(harness!)).polling.processedUpdates >= beforeRejected + 4,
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

test("two Standard Groups and a private chat resume separate sessions with native Memory", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    host.setAgentConfig(AGENT, { enable_memory: true, memory_write: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-standard-groups-"));
    const start = () => startMultiHarness({ fake, enconvo, host, dataDir, groupsMode: "enabled" });
    let harness = await start();
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairOwner(harness, fake, enconvo);
    assert.equal((await harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled: true })).status, 200);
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

test("any Group answers the owner's mention without setup or whole-Group source clearance", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.GroupA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    host.setAgentConfig(AGENT, { kb_scope: "all", kb_web_on_miss: true, used_knowledge_bases: ["kb-payroll"] });
    const harness = await startMultiHarness({ fake, enconvo, host });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(harness.dataDir, { recursive: true, force: true });
    });
    await pairOwner(harness, fake, enconvo);
    assert.equal((await harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled: true })).status, 200);
    assert.equal((await bindConversation(harness, { chatId: GROUP_2, projectId: "proj-alpha", chatType: "GROUP", cleared: [] })).status, 200);
    host.agentAnswerOverride = () => "Payroll summary for Jane";
    for (const chatId of [GROUP_1, GROUP_2]) {
        fake.enqueue(TOKEN_A, groupMediaEvent({ text: "payroll?", fromId: OWNER_A, chatId, messageId: "ask-" + chatId,
            mentions: [{ id: BOT_A, isBot: true }] }));
        await waitFor(() => messagesTo(fake, chatId).length > 0, "reply in " + chatId);
        assert.equal(messagesTo(fake, chatId).at(-1)?.text, "Payroll summary for Jane");
    }
});

