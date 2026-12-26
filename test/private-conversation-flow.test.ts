import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { botBindingsKey } from "../src/pairing/bot-storage.ts";
import { FakeEnconvoHost, ownerWords } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    privateText,
    startMultiHarness,
    waitFor,
    type MultiHarness,
} from "./support/test-doubles.ts";

const TOKEN_A = "secret-private-flow-token-a-91ac";
const TOKEN_B = "secret-private-flow-token-b-42bd";
const BOT_A = "private-flow-bot-a";
const BOT_B = "private-flow-bot-b";
const OWNER_A = "private-flow-owner-a";
const OWNER_B = "private-flow-owner-b";
const CHAT_A = "private-flow-chat-a";
const CHAT_B = "private-flow-chat-b";
const SHARED_CHAT = "private-flow-shared-chat";
const AGENT = "shared_agent|chat_command";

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
        projectId?: string;
        enabled?: boolean;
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
    if (!input.projectId) {
        const settings = await harness.call({
            action: "agent/set", botId: input.botId, agentKey: AGENT, enabled: input.enabled ?? true,
        });
        assert.equal(settings.status, 200, JSON.stringify(settings.body));
        return;
    }
    const binding = await harness.call({
        action: "binding/set",
        botId: input.botId,
        chatId: input.chatId,
        projectId: input.projectId,
        agentKey: AGENT,
    });
    assert.equal(binding.status, 200, JSON.stringify(binding.body));
}

for (const destination of ["Project", "Agent"]) for (const result of ["reply", "Clarification"]) {
    test("late " + result + " cannot restore an old session after returning to the same " + destination, async (t) => {
        const fake = new FakeMultiZalo();
        fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
        await fake.start();
        const enconvo = new FakeEnconvoNative();
        const host = hostWithTwoProjects();
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-late-"));
        let harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        const gate = Promise.withResolvers<void>();
        t.after(async () => {
            gate.resolve();
            await harness.stop();
            await fake.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        });
        const scope = { botId: BOT_A, chatId: CHAT_A };
        await pairAndBind(harness, { ...scope, token: TOKEN_A, ownerId: OWNER_A, fake, enconvo, projectId: "proj-alpha" });
        host.agentCallGate = gate.promise;
        if (result === "Clarification") {
            host.agentQuestionOverride = { questionId: "old-question", title: "Old Project", message: "Which file?", mode: "input" };
        }
        fake.enqueue(TOKEN_A, privateText("old summary", OWNER_A, CHAT_A));
        await waitFor(() => host.agentCalls().length === 1, "old turn started");
        if (destination === "Agent") {
            host.setAgentConfig("other|chat", { extensionName: "other", commandName: "chat" });
            for (const agentKey of ["other|chat", AGENT]) {
                assert.equal((await harness.call({ action: "agent/set", botId: BOT_A, agentKey, enabled: true })).status, 200);
            }
        } else {
            assert.equal((await harness.call({ ...scope, action: "binding/remove" })).body.removed, true);
            assert.equal((await harness.call({ ...scope, action: "binding/set", agentKey: AGENT, projectId: "proj-alpha" })).status, 200);
        }
        gate.resolve();
        await harness.stop();
        host.agentQuestionOverride = undefined;
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await harness.startup();
        fake.enqueue(TOKEN_A, privateText("new request", OWNER_A, CHAT_A));
        await waitFor(() => host.answeredTurns.length === 2 && sendTexts(fake, TOKEN_A).length >= 1, "fresh turn");
        assert.notEqual(host.answeredTurns[0]!.sessionId, host.answeredTurns[1]!.sessionId);
        assert.equal(sendTexts(fake, TOKEN_A).length, 1);
        assert.equal(host.calls.some(call => call.route === "agent/call/answer"), false);
    });
}

for (const mode of ["Standard", "Project"]) test("changing Agent retires queued " + mode + " requests before restart", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-agent-"));
    let harness = await startMultiHarness({ fake, enconvo, host, dataDir, inboxProcessing: "paused" });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo });
    if (mode === "Project") {
        assert.equal((await harness.call({ action: "binding/set", botId: BOT_A, chatId: CHAT_A, projectId: "proj-beta" })).status, 200);
    }
    fake.enqueue(TOKEN_A, privateText("old " + mode, OWNER_A, CHAT_A));
    await waitFor(async () => (await statusFor(harness, BOT_A)).conversation.accepted === 1, "queued");
    host.setAgentConfig("other|chat", { extensionName: "other", commandName: "chat" });
    const selection = { action: "agent/set", botId: BOT_A, agentKey: "other|chat", enabled: true };
    assert.equal((await harness.call(selection)).status, 200);
    fake.enqueue(TOKEN_A, privateText("new request", OWNER_A, CHAT_A));
    await waitFor(async () => (await statusFor(harness, BOT_A)).polling.processedUpdates >= 3, "accepted after change");
    assert.equal((await harness.call(selection)).status, 200);
    await harness.stop();
    harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    await harness.startup();
    await waitFor(() => host.answeredTurns.some(turn => turn.message === "new request"), "new request");
    assert.deepEqual(host.answeredTurns.map(turn => turn.message), ["new request"]);
});

test("queued turns cannot cross a Binding change and restart", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-queue-"));
    let harness = await startMultiHarness({ fake, enconvo, host, dataDir, inboxProcessing: "paused" });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo });
    fake.enqueue(TOKEN_A, privateText("old request", OWNER_A, CHAT_A));
    await waitFor(async () => (await statusFor(harness, BOT_A)).conversation.accepted === 1, "queued");
    const binding = { action: "binding/set", botId: BOT_A, chatId: CHAT_A, projectId: "proj-alpha" };
    assert.equal((await harness.call(binding)).status, 200);
    fake.enqueue(TOKEN_A, privateText("fresh request", OWNER_A, CHAT_A));
    await waitFor(async () => (await statusFor(harness, BOT_A)).polling.processedUpdates >= 3, "accepted after change");
    assert.equal((await harness.call(binding)).status, 200);
    await harness.stop();
    harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    await harness.startup();
    await waitFor(() => host.answeredTurns.some(turn => turn.message === "fresh request"), "fresh request");
    assert.deepEqual(host.answeredTurns.map(turn => turn.message), ["fresh request"]);
});

test("Binding changes preserve history but never resume an earlier Standard or Project session", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-transition-"));
    let harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo });
    const destinations = [null, "proj-alpha", "proj-beta", null, "proj-alpha"];
    for (const [index, projectId] of destinations.entries()) {
        if (index) {
            const action = projectId ? "binding/set" : "binding/remove";
            assert.equal((await harness.call({ action, botId: BOT_A, chatId: CHAT_A, projectId })).status, 200);
        }
        if (index === 3) {
            await harness.stop();
            harness = await startMultiHarness({ fake, enconvo, host, dataDir });
            await harness.startup();
        }
        fake.enqueue(TOKEN_A, privateText("turn " + index, OWNER_A, CHAT_A, "Owner A", "transition-" + index));
        await waitFor(() => sendTexts(fake, TOKEN_A).length === index + 1, "fresh reply " + index);
        assert.equal(host.answeredTurns[index]?.projectId, projectId);
    }
    const ids = host.answeredTurns.map(turn => turn.sessionId);
    assert.equal(new Set(ids).size, 5);
    assert.ok(ids.every(id => host.sessions.has(id)));
    host.agentCallOverride = () => ({ sessionId: "other-session", agent: AGENT, status: "done", answer: "wrong context" });
    const before = harness.outcomes.length;
    fake.enqueue(TOKEN_A, privateText("verify result", OWNER_A, CHAT_A));
    await waitFor(() => harness.outcomes.length > before, "Project result checked");
    assert.equal(harness.outcomes.at(-1)?.status, "blocked");
    assert.equal(sendTexts(fake, TOKEN_A).length, 5);
});

for (const projectId of [undefined, "proj-alpha"]) test("disable during preparation prevents dispatch: " + (projectId ?? "Standard"), async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const harness = await startMultiHarness({ fake, enconvo, host });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(harness.dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo, projectId });
    const call = host.call.bind(host);
    host.call = async (route, params) => {
        const response = await call(route, params);
        if (route === "api/search/create_chat_session") {
            assert.equal((await harness.call({ action: "bots/disable", botId: BOT_A })).status, 200);
        }
        return response;
    };
    fake.enqueue(TOKEN_A, privateText("secret", OWNER_A, CHAT_A));
    await waitFor(async () => host.agentCalls().length > 0 || (await harness.call({ action: "status", botId: BOT_A })).body.conversation.blocked > 0, "dispatch settled");
    assert.equal(host.agentCalls().length, 0);
});

test("private Standard chat uses the selected Agent and native Memory without a Project", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    Object.assign(host.agentConfigs.get(AGENT)!, { enable_memory: true, memory_write: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-standard-"));
    let harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo });
    fake.enqueue(TOKEN_A, privateText("hello", OWNER_A, CHAT_A, "Owner A", "standard-1"));
    await waitFor(() => sendTexts(fake, TOKEN_A).length === 1, "Standard reply");
    assert.equal(host.answeredTurns[0]?.projectId, null);
    assert.equal(host.memoryWrites[0]?.text, "hello");
    assert.equal(host.sessions.get(host.answeredTurns[0]!.sessionId)?.extensionName, "shared_agent");
    assert.equal((await harness.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A })).body.binding, null);
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.PrivateB" });
    await pairAndBind(harness, { botId: BOT_B, token: TOKEN_B, ownerId: OWNER_B, chatId: CHAT_A, fake, enconvo });
    fake.enqueue(TOKEN_B, privateText("hello B", OWNER_B, CHAT_A, "Owner B", "standard-1"));
    await waitFor(() => sendTexts(fake, TOKEN_B).length === 1, "independent Standard reply");
    assert.notEqual(host.answeredTurns[0]!.sessionId, host.answeredTurns[1]!.sessionId);
    await harness.stop();
    harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    assert.equal((await harness.startup()).status, 200);
    fake.enqueue(TOKEN_A, privateText("follow-up", OWNER_A, CHAT_A, "Owner A", "standard-2"));
    await waitFor(() => sendTexts(fake, TOKEN_A).length === 2, "resumed Standard reply");
    assert.equal(host.answeredTurns[2]!.sessionId, host.answeredTurns[0]!.sessionId);
    assert.equal(host.createdSessionIds.length, 2);
    fake.enqueue(TOKEN_A, privateText("/new", OWNER_A, CHAT_A, "Owner A", "standard-reset"));
    fake.enqueue(TOKEN_A, privateText("fresh", OWNER_A, CHAT_A, "Owner A", "standard-3"));
    await waitFor(() => sendTexts(fake, TOKEN_A).length === 3, "fresh Standard reply");
    assert.notEqual(host.answeredTurns[3]!.sessionId, host.answeredTurns[0]!.sessionId);
    assert.equal(host.createdSessionIds.length, 3);
});

for (const mode of ["Standard", "Project"]) test(mode + " refuses conflicting host session and runtime Agent identities", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const call = host.call.bind(host);
    let conflict: Record<string, string> = { runtimeCommandKey: "other|agent" };
    host.call = async <T>(route: string, params?: Record<string, unknown>): Promise<T> => {
        const result = await call<T>(route, params);
        return route === "api/search/create_chat_session" ? { ...result, ...conflict } : result;
    };
    const harness = await startMultiHarness({ fake, enconvo, host });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(harness.dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo,
        projectId: mode === "Project" ? "proj-alpha" : undefined });
    fake.enqueue(TOKEN_A, privateText("wrong runtime", OWNER_A, CHAT_A));
    await waitFor(() => harness.outcomes.length === 1, "runtime check");
    assert.equal(host.agentCalls().length, 0);
    conflict = { id: "wrong-session" };
    fake.enqueue(TOKEN_A, privateText("wrong session", OWNER_A, CHAT_A));
    await waitFor(() => harness.outcomes.length === 2, "session check");
    assert.equal(host.agentCalls().length, 0);
    assert.equal(sendTexts(fake, TOKEN_A).length, 0);
});

test("private Standard chat withholds answers for a different session or Agent", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const call = host.call.bind(host);
    host.call = async <T>(route: string, params?: Record<string, unknown>): Promise<T> => {
        const result = await call<T>(route, params);
        return route === "agent/call" && ownerWords(params?.message) === "wrong session" ? { ...result, sessionId: "other" } : result;
    };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-standard-"));
    const harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo });
    fake.enqueue(TOKEN_A, privateText("wrong session", OWNER_A, CHAT_A, "Owner A", "bad-session"));
    await waitFor(() => harness.outcomes.length === 1, "session check");
    assert.equal(harness.outcomes[0]?.status, "blocked");
    host.agentIdentityOverride = "other|agent";
    fake.enqueue(TOKEN_A, privateText("wrong agent", OWNER_A, CHAT_A, "Owner A", "bad-agent"));
    await waitFor(() => harness.outcomes.length === 2, "Agent check");
    assert.equal(harness.outcomes[1]?.status, "blocked");
    assert.equal(sendTexts(fake, TOKEN_A).length, 0);
});

test("private routing rejects disabled bots, strangers and unverified destinations without Standard fallback", async (t) => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-standard-"));
    const harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    t.after(async () => {
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    await pairAndBind(harness, { botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, fake, enconvo, enabled: false });
    const send = (id: string, owner = OWNER_A) => fake.enqueue(TOKEN_A, privateText(id, owner, CHAT_A, owner, id));
    send("disabled");
    await waitFor(() => harness.outcomes.length === 1, "disabled bot");
    assert.equal(host.agentCalls().length, 0);
    const select = (enabled: boolean) => harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled });
    assert.equal((await select(true)).status, 200);
    send("stranger", OWNER_B);
    host.omitPlacementFromCreateResponse = true;
    send("unknown placement");
    await waitFor(() => harness.outcomes.length === 2, "unconfirmed Standard placement");
    assert.equal(host.agentCalls().length, 0);
    host.omitPlacementFromCreateResponse = false;
    assert.equal((await harness.call({ action: "binding/set", botId: BOT_A, chatId: CHAT_A,
        agentKey: AGENT, projectId: "proj-alpha" })).status, 200);
    send("bound");
    await waitFor(() => sendTexts(fake, TOKEN_A).length === 1, "Project reply");
    assert.equal(host.answeredTurns[0]?.projectId, "proj-alpha");
    host.projects[0]!.exists = false;
    send("missing Project");
    await waitFor(() => harness.outcomes.length === 4, "missing Project");
    assert.equal(host.agentCalls().length, 1);
    host.projects[0]!.exists = true;
    assert.equal((await select(false)).status, 200);
    send("disabled Project");
    await waitFor(() => harness.outcomes.length === 5, "disabled bound bot");
    assert.equal(host.agentCalls().length, 1);
    assert.equal((await select(true)).status, 200);
    const read = enconvo.KV.get.bind(enconvo.KV);
    enconvo.KV.get = async (key, fallback) => key === botBindingsKey(BOT_A)
        ? enconvo.EncryptUtils.encrypt("{}") : read(key, fallback);
    send("unreadable Binding");
    await waitFor(() => harness.outcomes.length === 6, "malformed Binding");
    assert.equal(host.agentCalls().length, 1);
});

async function statusFor(harness: MultiHarness, botId: string): Promise<any> {
    return (await harness.call({ action: "status", botId })).body;
}

function sendTexts(fake: FakeMultiZalo, token: string): string[] {
    return fake
        .callsFor("sendMessage", token)
        .map((call) => (typeof call.body?.text === "string" ? call.body.text : ""));
}

for (const [read, write, expectedReads, expectedWrites] of [
    [false, false, 0, 0],
    [false, true, 0, 0],
    [true, false, 1, 0],
    [true, true, 1, 1],
    [undefined, undefined, 0, 0],
] as const) {
    test(`Project preserves native Memory (read=${read}, write=${write}) through setup and restart`, async () => {
        const fake = new FakeMultiZalo();
        fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
        await fake.start();
        const enconvo = new FakeEnconvoNative();
        const host = hostWithTwoProjects();
        host.setAgentConfig(AGENT, { enable_memory: read, memory_write: write, memory_scope: read === undefined ? undefined : "all" });
        host.preferenceDefinitions = [];
        const settings = structuredClone(host.agentConfigs.get(AGENT));
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-native-memory-"));
        let harness: MultiHarness | null = null;
        try {
            harness = await startMultiHarness({ fake, enconvo, host, dataDir });
            await pairAndBind(harness, {
                botId: BOT_A, token: TOKEN_A, ownerId: OWNER_A, chatId: CHAT_A, projectId: "proj-alpha", fake, enconvo,
            });
            assert.deepEqual(host.agentConfigs.get(AGENT), settings);
            for (const turn of [1, 2]) {
                if (turn === 2) {
                    await harness.stop();
                    harness = await startMultiHarness({ fake, enconvo, host, dataDir });
                    assert.equal((await harness.startup()).status, 200);
                }
                fake.enqueue(TOKEN_A, privateText("native memory", OWNER_A, CHAT_A, "Owner A", "native-" + turn));
                await waitFor(() => fake.callsFor("sendMessage", TOKEN_A).length === turn, "Project reply");
                assert.equal(host.memoryReads, expectedReads * turn);
                assert.equal(host.memoryWrites.length, expectedWrites * turn);
                assert.match(fake.callsFor("sendMessage", TOKEN_A)[turn - 1]!.body.text, /ALPHA-FACT/);
                assert.deepEqual(host.agentConfigs.get(AGENT), settings);
            }
            assert.equal(host.createdSessionIds.length, 1);
            assert.equal(host.calls.some(({ route }) => /memory|knowledge|config\/preferences/i.test(route)), false);
        } finally {
            await harness?.stop();
            await fake.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        }
    });
}

test("replays one private update three times and after restart with one agent call and one reply", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-flow-"));
    let harness: MultiHarness | null = null;
    let restarted: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        const update = privateText("hello once", OWNER_A, CHAT_A, "Owner A", "m-replay-1");
        fake.enqueue(TOKEN_A, update);
        fake.enqueue(TOKEN_A, update);
        fake.enqueue(TOKEN_A, update);
        await waitFor(async () => (await statusFor(harness!, BOT_A)).polling.processedUpdates >= 3, "three updates processed");
        await waitFor(async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1, "first delivery");

        assert.equal(host.agentCalls().length, 1);
        assert.equal(host.answeredTurns.length, 1);
        const sent = fake.callsFor("sendMessage", TOKEN_A);
        assert.equal(sent.length, 1);
        assert.equal(sent[0]!.body.chat_id, CHAT_A);
        assert.match(sent[0]!.body.text, /ALPHA-FACT/);
        const status = await statusFor(harness!, BOT_A);
        assert.equal(status.conversation.accepted, 1);
        assert.equal(status.conversation.delivered, 1);
        assert.equal(status.conversation.uncertain, 0);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes("hello once"), false);
        assert.equal(logs.includes("ALPHA-FACT"), false);

        await harness.stop();
        harness = null;
        restarted = await startMultiHarness({ fake, enconvo, host, dataDir });
        const startup = await restarted.startup();
        assert.equal(startup.status, 200);
        fake.enqueue(TOKEN_A, update);
        await waitFor(async () => (await statusFor(restarted!, BOT_A)).polling.processedUpdates >= 1, "replay after restart processed");
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 1);
        const after = await statusFor(restarted, BOT_A);
        assert.equal(after.conversation.accepted, 1);
        assert.equal(after.conversation.delivered, 1);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("accepts ten private messages while processing is stopped, then delivers them in order after restart", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-queue-"));
    let stopping: MultiHarness | null = null;
    let resumed: MultiHarness | null = null;
    try {
        stopping = await startMultiHarness({ fake, enconvo, host, dataDir, inboxProcessing: "paused" });
        await pairAndBind(stopping, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentAnswerOverride = (_token, params) => `reply:${ownerWords(params.message)}`;
        for (let index = 1; index <= 10; index += 1) {
            fake.enqueue(
                TOKEN_A,
                privateText(`message-${index}`, OWNER_A, CHAT_A, "Owner A", `m-queue-${index}`),
            );
        }
        await waitFor(
            async () => (await statusFor(stopping!, BOT_A)).conversation?.accepted === 10,
            "ten messages accepted",
        );
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        await stopping.stop();
        stopping = null;

        resumed = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        const startup = await resumed.startup();
        assert.equal(startup.status, 200);
        await waitFor(
            async () => (await statusFor(resumed!, BOT_A)).conversation?.delivered === 10,
            "ten messages delivered after restart",
        );
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.message),
            Array.from({ length: 10 }, (_value, index) => `message-${index + 1}`),
        );
        assert.deepEqual(
            sendTexts(fake, TOKEN_A),
            Array.from({ length: 10 }, (_value, index) => `reply:message-${index + 1}`),
        );
        for (const call of fake.callsFor("sendMessage", TOKEN_A)) {
            assert.equal(call.body.chat_id, CHAT_A);
        }
        const status = await statusFor(resumed, BOT_A);
        assert.equal(status.conversation.accepted, 10);
        assert.equal(status.conversation.delivered, 10);
        assert.equal(status.conversation.pending, 0);
        const logs = JSON.stringify(resumed.logs);
        assert.equal(logs.includes("message-10"), false);
        assert.equal(logs.includes(TOKEN_A), false);
    } finally {
        if (stopping) await stopping.stop().catch(() => {});
        if (resumed) await resumed.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("splits a 4,500 character Unicode reply into ordered <=2,000 character delivery items", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-long-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        const units = ["A", "é", "e\u0301", "😀", "👨‍👩‍👧‍👦"];
        let answer = "";
        let count = 0;
        while (count < 4500) {
            const unit = units[count % units.length]!;
            if (Array.from(answer + unit).length > 4500 && count >= 4500) break;
            answer += unit;
            count += 1;
        }
        host.agentAnswerOverride = () => answer;
        fake.enqueue(TOKEN_A, privateText("long answer please", OWNER_A, CHAT_A, "Owner A", "m-long-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "long reply delivered",
        );
        const texts = sendTexts(fake, TOKEN_A);
        assert.ok(texts.length > 1);
        for (const text of texts) {
            assert.ok(text.length <= 2000, `chunk length ${text.length}`);
            assert.equal(Buffer.from(text, "utf8").toString("utf8"), text);
        }
        assert.equal(texts.join(""), answer);
        assert.equal(host.agentCalls().length, 1);
        assert.equal(harness.outcomes.length >= 1, true);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(answer.slice(0, 40)), false);
        assert.equal(logs.includes(TOKEN_A), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("retries a known transient send failure with backoff without rerunning the agent", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-retry-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            deliveryRetryBaseMs: 10,
            deliveryMaxAttempts: 3,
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
        let attempts = 0;
        fake.sendMessageBehavior = () => {
            attempts += 1;
            if (attempts === 1) return { ok: false, error: "rate limit temporarily unavailable" };
            return undefined;
        };
        fake.enqueue(TOKEN_A, privateText("retry me", OWNER_A, CHAT_A, "Owner A", "m-retry-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "delivered after transient retry",
        );
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        assert.equal(sendTexts(fake, TOKEN_A)[1], sendTexts(fake, TOKEN_A)[0]);
        const status = await statusFor(harness, BOT_A);
        assert.equal(status.conversation.delivered, 1);
        assert.equal(status.conversation.failed, 0);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("treats lost confirmation as uncertain and never resends the chunk or later chunks after restart", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-uncertain-"));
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
        const answer = "x".repeat(4500);
        host.agentAnswerOverride = () => answer;
        fake.sendMessageBehavior = ({ callIndex }) => {
            if (callIndex === 2) return { dropResponse: true };
            return undefined;
        };
        fake.enqueue(TOKEN_A, privateText("lose confirmation", OWNER_A, CHAT_A, "Owner A", "m-uncertain-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.uncertain === 1,
            "uncertain delivery recorded",
        );
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 2);
        const chunks = sendTexts(fake, TOKEN_A);
        assert.equal(chunks[0]!.length, 2000);
        assert.equal(chunks[1]!.length, 2000);
        const status = await statusFor(harness, BOT_A);
        assert.equal(status.conversation.delivered, 0);
        assert.equal(status.conversation.pending, 1);
        assert.equal(status.conversation.uncertain, 1);
        assert.equal(status.conversation.failed, 0);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes(answer.slice(0, 40)), false);

        await harness.stop();
        harness = null;
        const callsBeforeRestart = fake.callsFor("sendMessage", TOKEN_A).length;
        restarted = await startMultiHarness({ fake, enconvo, host, dataDir, deliveryRetryBaseMs: 10 });
        const startup = await restarted.startup();
        assert.equal(startup.status, 200);
        await new Promise((resolve) => setTimeout(resolve, 180));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, callsBeforeRestart);
        assert.equal(host.agentCalls().length, 1);
        const after = await statusFor(restarted, BOT_A);
        assert.equal(after.conversation.uncertain, 1);
        assert.equal(after.conversation.delivered, 0);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        if (restarted) await restarted.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("withholds delivery when access is revoked between generation and sending", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-revoke-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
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
                answer: "restricted answer body",
            };
        };
        fake.enqueue(TOKEN_A, privateText("revoked after answer", OWNER_A, CHAT_A, "Owner A", "m-revoke-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.withheld === 1,
            "delivery withheld",
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        assert.equal(host.memoryReads, 0);
        const status = await statusFor(harness, BOT_A);
        assert.equal(status.conversation.delivered, 0);
        assert.equal(status.conversation.withheld, 1);
        assert.equal(status.conversation.uncertain, 0);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes("restricted answer body"), false);
        assert.equal(logs.includes("revoked after answer"), false);
        assert.equal(logs.includes(TOKEN_A), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("rejects a non-owner private sender before persisting, invoking the agent or sending", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-owner-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await pairAndBind(harness, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        const before = (await statusFor(harness, BOT_A)).polling.processedUpdates;
        fake.enqueue(TOKEN_A, privateText("intruder", "not-owner", CHAT_A, "Intruder", "m-wrong-1"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).polling.processedUpdates > before,
            "wrong owner processed",
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        const status = await statusFor(harness, BOT_A);
        assert.equal(status.conversation.accepted, 0);
        assert.equal(JSON.stringify(harness.logs).includes("intruder"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("isolates two bots with the same chat id and message id and sends each reply with its own token", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.PrivateB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-isolation-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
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
        fake.enqueue(TOKEN_A, privateText("from A", OWNER_A, SHARED_CHAT, "Owner A", "m-shared-id"));
        fake.enqueue(TOKEN_B, privateText("from B", OWNER_B, SHARED_CHAT, "Owner B", "m-shared-id"));
        await waitFor(
            async () => (await statusFor(harness!, BOT_A)).conversation?.delivered === 1,
            "bot A delivered",
        );
        await waitFor(
            async () => (await statusFor(harness!, BOT_B)).conversation?.delivered === 1,
            "bot B delivered",
        );
        const sentA = fake.callsFor("sendMessage", TOKEN_A);
        const sentB = fake.callsFor("sendMessage", TOKEN_B);
        assert.equal(sentA.length, 1);
        assert.equal(sentB.length, 1);
        assert.equal(sentA[0]!.body.chat_id, SHARED_CHAT);
        assert.equal(sentB[0]!.body.chat_id, SHARED_CHAT);
        assert.match(sentA[0]!.body.text, /ALPHA-FACT/);
        assert.equal(sentA[0]!.body.text.includes("BETA-FACT"), false);
        assert.match(sentB[0]!.body.text, /BETA-FACT/);
        assert.equal(sentB[0]!.body.text.includes("ALPHA-FACT"), false);
        assert.equal(host.answeredTurns.length, 2);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.projectId).sort(),
            ["proj-alpha", "proj-beta"],
        );
        const statusA = await statusFor(harness, BOT_A);
        const statusB = await statusFor(harness, BOT_B);
        assert.equal(statusA.conversation.accepted, 1);
        assert.equal(statusB.conversation.accepted, 1);
        assert.notEqual(
            host.agentCalls()[0]!.params.sessionId,
            host.agentCalls()[1]!.params.sessionId,
        );
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("recovers an unknown in-flight agent invocation without calling the agent again", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.PrivateA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-private-running-"));
    let first: MultiHarness | null = null;
    let second: MultiHarness | null = null;
    try {
        first = await startMultiHarness({ fake, enconvo, host, dataDir });
        await pairAndBind(first, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            fake,
            enconvo,
        });
        host.agentCallGate = new Promise<void>(() => {});
        fake.enqueue(TOKEN_A, privateText("in flight", OWNER_A, CHAT_A, "Owner A", "m-running-1"));
        await waitFor(() => host.agentCalls().length === 1, "agent call started");
        await first.runtime.close({ abandonInFlight: true });
        first = null;
        second = await startMultiHarness({ fake, enconvo, host, dataDir });
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        const status = await statusFor(second, BOT_A);
        assert.equal(status.conversation.accepted, 1);
        assert.equal(status.conversation.uncertain, 1);
        assert.equal(status.conversation.delivered, 0);
        const logs = JSON.stringify(second.logs);
        assert.equal(logs.includes("in flight"), false);
        assert.equal(logs.includes(TOKEN_A), false);
    } finally {
        if (first) await first.stop().catch(() => {});
        if (second) await second.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
