import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FakeEnconvoHost } from "./compatibility/fake-enconvo-host.ts";
import { botBindingsKey, botStateKey } from "../src/pairing/bot-storage.ts";
import {
    ConversationService,
    createEnconvoKvBindingStore,
    type ConversationOutcome,
} from "../src/conversations/index.ts";
import type { AuthorizedMessageContext, NormalizedInboundMessage } from "../src/pairing/index.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    groupText,
    privateText,
    startMultiHarness,
    waitFor,
} from "./support/test-doubles.ts";

const TOKEN_A = "secret-conv-token-a-51fa";
const TOKEN_B = "secret-conv-token-b-72cb";
const BOT_A = "conv-bot-a";
const BOT_B = "conv-bot-b";
const OWNER_A = "conv-owner-a";
const OWNER_B = "conv-owner-b";
const SHARED_CHAT = "dup-chat-conv-1";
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

function normalizedMessage(
    text: string,
    fromId: string,
    chatId: string,
    chatType: "PRIVATE" | "GROUP" = "PRIVATE",
    messageId = `m-${Math.random().toString(36).slice(2)}`,
): NormalizedInboundMessage {
    return {
        eventName: "message.text.received",
        messageId,
        date: 1797335000000,
        from: { id: fromId, displayName: fromId, isBot: false },
        chat: { id: chatId, type: chatType },
        text,
    };
}

function ownerContext(botId: string, ownerId: string, pairedChatId: string): AuthorizedMessageContext {
    return {
        botId,
        bot: { id: botId, accountName: `bot.${botId}`, accountType: "BASIC", canJoinGroups: false },
        owner: { userId: ownerId, displayName: ownerId, chatId: pairedChatId, pairedAt: 1000 },
    };
}

function expectCompleted(outcome: ConversationOutcome): Extract<ConversationOutcome, { status: "completed" }> {
    assert.equal(outcome.status, "completed", `expected completed, got ${JSON.stringify(outcome)}`);
    return outcome as Extract<ConversationOutcome, { status: "completed" }>;
}

function expectBlocked(outcome: ConversationOutcome): Extract<ConversationOutcome, { status: "blocked" }> {
    assert.equal(outcome.status, "blocked", `expected blocked, got ${JSON.stringify(outcome)}`);
    return outcome as Extract<ConversationOutcome, { status: "blocked" }>;
}

test("two bots sharing one Agent bind the same chat id to isolated Projects, sessions and disabled Memory", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.ConvA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.ConvB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = hostWithTwoProjects();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-conv-runtime-"));
    const harness = await startMultiHarness({ fake, enconvo, dataDir, host });
    try {
        assert.equal((await harness.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
        assert.equal((await harness.call({ action: "token", botId: BOT_B, token: TOKEN_B })).status, 200);

        for (const [botId, token, ownerId] of [
            [BOT_A, TOKEN_A, OWNER_A],
            [BOT_B, TOKEN_B, OWNER_B],
        ] as const) {
            assert.equal((await harness.call({ action: "polling/start", botId })).status, 200);
            const code: string = (await harness.call({ action: "pairing/start", botId })).body.pairing.code;
            fake.enqueue(token, privateText(code, ownerId, SHARED_CHAT, ownerId, `m-pair-${botId}`));
            await waitFor(
                async () => (await harness.call({ action: "status", botId })).body.pendingOwner?.userId === ownerId,
                `pending ${botId}`,
            );
            enconvo.alertAction = "confirm";
            const confirmed = await harness.confirmOwner({ botId });
            assert.equal(confirmed.body.confirmed, true);
        }

        const ambiguous = await harness.call({
            action: "binding/set",
            chatId: SHARED_CHAT,
            projectId: "proj-alpha",
            agentKey: AGENT,
        });
        assert.equal(ambiguous.status, 409);
        assert.equal(ambiguous.body.error, "bot_selection_required");
        const unknown = await harness.call({
            action: "binding/set",
            botId: "unknown-bot",
            chatId: SHARED_CHAT,
            projectId: "proj-alpha",
            agentKey: AGENT,
        });
        assert.equal(unknown.status, 404);
        assert.equal(unknown.body.error, "bot_not_found");
        const groupBinding = await harness.call({
            action: "binding/set",
            botId: BOT_A,
            chatId: "group-1",
            projectId: "proj-alpha",
            agentKey: AGENT,
            chatType: "GROUP",
        });
        assert.equal(groupBinding.status, 409);
        assert.equal(groupBinding.body.error, "groups_disabled");
        const badProject = await harness.call({
            action: "binding/set",
            botId: BOT_A,
            chatId: SHARED_CHAT,
            projectId: "proj-missing",
            agentKey: AGENT,
        });
        assert.equal(badProject.status, 409);
        assert.equal(badProject.body.error, "project_unresolved");

        // Both bots use the same Agent and even the same Project, with the same chat id.
        const bindingA = await harness.call({
            action: "binding/set",
            botId: BOT_A,
            chatId: SHARED_CHAT,
            projectId: "proj-alpha",
            agentKey: AGENT,
        });
        assert.equal(bindingA.status, 200);
        assert.equal(bindingA.body.binding.botId, BOT_A);
        assert.equal(bindingA.body.binding.chatId, SHARED_CHAT);
        assert.equal(bindingA.body.binding.projectId, "proj-alpha");
        assert.equal(bindingA.body.binding.agentKey, AGENT);
        assert.equal(bindingA.body.binding.revision, 1);
        assert.equal(bindingA.body.binding.generation, 1);
        assert.equal(bindingA.body.binding.hostSessionId, null);
        assert.deepEqual(bindingA.body.binding.permissions.memory, { read: false, write: false, scope: "all" });

        const bindingB = await harness.call({
            action: "binding/set",
            botId: BOT_B,
            chatId: SHARED_CHAT,
            projectId: "proj-alpha",
            agentKey: AGENT,
        });
        assert.equal(bindingB.status, 200);
        assert.equal(bindingB.body.binding.botId, BOT_B);

        assert.equal(typeof enconvo.kv[botBindingsKey(BOT_A)], "string");
        assert.equal(typeof enconvo.kv[botBindingsKey(BOT_B)], "string");
        assert.notEqual(botBindingsKey(BOT_A), botBindingsKey(BOT_B));
        assert.equal(enconvo.kv[botBindingsKey(BOT_A)]!.startsWith("enc:"), true);
        assert.equal(JSON.stringify(enconvo.kv).includes("proj-alpha"), false);

        const processedA0 = (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates;
        const processedB0 = (await harness.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates;
        fake.enqueue(TOKEN_A, privateText("first from A", OWNER_A, SHARED_CHAT, "Owner A", "m-a-first"));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates > processedA0, "A processed");
        await waitFor(() => harness.outcomes.length >= 1, "outcome A first");
        fake.enqueue(TOKEN_B, privateText("first from B", OWNER_B, SHARED_CHAT, "Owner B", "m-b-first"));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates > processedB0, "B processed");
        await waitFor(() => harness.outcomes.length >= 2, "outcome B first");

        const firstA = expectCompleted(harness.outcomes[0]!);
        const firstB = expectCompleted(harness.outcomes[1]!);
        assert.equal(firstA.botId, BOT_A);
        assert.equal(firstB.botId, BOT_B);
        assert.equal(firstA.projectId, "proj-alpha");
        assert.equal(firstB.projectId, "proj-alpha");
        assert.equal(firstA.hostSessionId !== firstB.hostSessionId, true, "same Project still gets distinct host sessions");
        assert.equal(firstA.answer.includes("ALPHA-FACT"), true);
        assert.equal(firstB.answer.includes("ALPHA-FACT"), true);
        const sessionA1 = host.sessions.get(firstA.hostSessionId)!;
        const sessionB1 = host.sessions.get(firstB.hostSessionId)!;
        assert.equal(sessionA1.projectId, "proj-alpha");
        assert.equal(sessionB1.projectId, "proj-alpha");
        assert.equal(sessionA1.history.length, 2);
        assert.equal(sessionB1.history.length, 2);
        assert.equal(sessionA1.history[0]!.content, "first from A");
        assert.equal(sessionB1.history[0]!.content, "first from B");
        assert.equal(sessionA1.extensionName + "|" + sessionA1.commandName, AGENT);
        assert.equal(sessionB1.extensionName + "|" + sessionB1.commandName, AGENT);
        assert.equal(host.memoryReads, 0);
        assert.equal(host.memoryWrites.length, 0);
        for (const call of host.agentCalls()) {
            assert.equal(call.params.projectId, undefined);
            assert.equal(call.params.agentId, undefined);
        }

        // Rebinding bot A's chat only invalidates bot A's chat session.
        const reboundA = await harness.call({
            action: "binding/set",
            botId: BOT_A,
            chatId: SHARED_CHAT,
            projectId: "proj-beta",
            agentKey: AGENT,
        });
        assert.equal(reboundA.status, 200);
        assert.equal(reboundA.body.binding.revision, 2);
        assert.equal(reboundA.body.binding.generation, 2);
        assert.equal(reboundA.body.binding.hostSessionId, null);
        const bindingBAfter = await harness.call({ action: "binding/get", botId: BOT_B, chatId: SHARED_CHAT });
        assert.equal(bindingBAfter.body.binding.projectId, "proj-alpha");
        assert.equal(bindingBAfter.body.binding.revision, 1);
        assert.equal(bindingBAfter.body.binding.hostSessionId, firstB.hostSessionId);

        const processedA1 = (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates;
        fake.enqueue(TOKEN_A, privateText("after rebind A", OWNER_A, SHARED_CHAT, "Owner A", "m-a-after-rebind"));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates > processedA1, "A after rebind processed");
        await waitFor(() => harness.outcomes.length >= 3, "outcome A rebind");
        const secondA = expectCompleted(harness.outcomes[2]!);
        assert.equal(secondA.projectId, "proj-beta");
        assert.equal(secondA.hostSessionId !== firstA.hostSessionId, true);
        assert.equal(secondA.answer.includes("BETA-FACT"), true);
        assert.equal(host.sessions.get(firstA.hostSessionId)!.history.length, 2, "stale session stays untouched");

        const processedB1 = (await harness.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates;
        fake.enqueue(TOKEN_B, privateText("second from B", OWNER_B, SHARED_CHAT, "Owner B", "m-b-second"));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates > processedB1, "B second processed");
        await waitFor(() => harness.outcomes.length >= 4, "outcome B second");
        const secondB = expectCompleted(harness.outcomes[3]!);
        assert.equal(secondB.hostSessionId, firstB.hostSessionId);
        assert.equal(secondB.projectId, "proj-alpha");
        assert.equal(secondB.answer.includes("ALPHA-FACT"), true);
        assert.equal(sessionB1.history.length, 4);
        assert.equal(sessionB1.history.some((entry) => entry.content === "after rebind A"), false);
        assert.equal(host.sessions.get(secondA.hostSessionId)!.history.length, 2);

        // Memory enabled later blocks agent work before any call.
        const turnsBeforeBlocked = host.answeredTurns.length;
        host.setAgentConfig(AGENT, { enable_memory: true });
        const processedA2 = (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates;
        fake.enqueue(TOKEN_A, privateText("blocked by memory", OWNER_A, SHARED_CHAT, "Owner A", "m-a-memory"));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates > processedA2, "blocked memory processed");
        await waitFor(() => harness.outcomes.length >= 5, "outcome blocked memory");
        const blocked = expectBlocked(harness.outcomes[4]!);
        assert.equal(blocked.blocker.code, "memory_policy_not_disabled");
        assert.equal(blocked.agentCalled, false);
        assert.equal(host.answeredTurns.length, turnsBeforeBlocked);
        host.setAgentConfig(AGENT, { enable_memory: false });

        // Group traffic never reaches bindings, the host or agent calls.
        const callsBeforeGroup = host.calls.length;
        const outcomesBeforeGroup = harness.outcomes.length;
        const sendCallsBeforeGroup = fake.callsFor("sendMessage").length;
        const processedA3 = (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates;
        fake.enqueue(TOKEN_A, groupText("group hello", OWNER_A, "group-1"));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates > processedA3, "group processed");
        assert.equal(host.calls.length, callsBeforeGroup);
        assert.equal(harness.outcomes.length, outcomesBeforeGroup);
        assert.equal(fake.callsFor("sendMessage").length, sendCallsBeforeGroup);

        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes(TOKEN_B), false);
        assert.equal(logs.includes("first from A"), false);
    } finally {
        await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("one bot keeps separate bindings, host sessions and histories for two chats even with the same Project", async () => {
    const host = hostWithTwoProjects();
    const native = new FakeEnconvoNative();
    const store = createEnconvoKvBindingStore(native);
    const service = new ConversationService({ host, store, now: () => 1797335000000 });
    const contextA = ownerContext(BOT_A, OWNER_A, "chat-1");
    const contextB = ownerContext(BOT_B, OWNER_B, "chat-1");

    for (const input of [
        { botId: BOT_A, chatId: "chat-1", projectId: "proj-alpha", agentKey: AGENT, chatType: "PRIVATE" as const },
        { botId: BOT_A, chatId: "chat-2", projectId: "proj-alpha", agentKey: AGENT, chatType: "PRIVATE" as const },
        { botId: BOT_B, chatId: "chat-1", projectId: "proj-alpha", agentKey: AGENT, chatType: "PRIVATE" as const },
    ]) {
        const result = await service.setBinding(input);
        assert.equal(result.ok, true, JSON.stringify(result));
    }

    const outA1 = expectCompleted(
        await service.handleMessage(normalizedMessage("from A chat 1", OWNER_A, "chat-1"), contextA),
    );
    const outA2 = expectCompleted(
        await service.handleMessage(normalizedMessage("from A chat 2", OWNER_A, "chat-2"), contextA),
    );
    const outB1 = expectCompleted(
        await service.handleMessage(normalizedMessage("from B chat 1", OWNER_B, "chat-1"), contextB),
    );
    assert.equal(new Set([outA1.hostSessionId, outA2.hostSessionId, outB1.hostSessionId]).size, 3);
    assert.equal(outA1.projectId, "proj-alpha");
    assert.equal(outA2.projectId, "proj-alpha");
    assert.equal(outB1.projectId, "proj-alpha");
    assert.equal(host.sessions.get(outA1.hostSessionId)!.history.length, 2);
    assert.equal(host.sessions.get(outA2.hostSessionId)!.history.length, 2);
    assert.equal(host.sessions.get(outB1.hostSessionId)!.history.length, 2);
    assert.equal(host.sessions.get(outA1.hostSessionId)!.history[0]!.content, "from A chat 1");
    assert.equal(host.sessions.get(outA2.hostSessionId)!.history[0]!.content, "from A chat 2");
    assert.equal(host.sessions.get(outB1.hostSessionId)!.history[0]!.content, "from B chat 1");
    assert.equal(host.memoryReads, 0);
    assert.equal(host.memoryWrites.length, 0);

    const answeredBefore = host.answeredTurns.length;
    const callsBefore = host.calls.length;
    const notOwner = expectBlocked(
        await service.handleMessage(normalizedMessage("intruder", "intruder", "chat-1"), contextA),
    );
    assert.equal(notOwner.blocker.code, "not_owner");
    const group = expectBlocked(
        await service.handleMessage(normalizedMessage("group hi", OWNER_A, "chat-1", "GROUP"), contextA),
    );
    assert.equal(group.blocker.code, "chat_not_allowed");
    const missing = expectBlocked(
        await service.handleMessage(normalizedMessage("no binding", OWNER_A, "chat-unbound"), contextA),
    );
    assert.equal(missing.blocker.code, "binding_missing");
    assert.equal(host.answeredTurns.length, answeredBefore);
    assert.equal(host.calls.length, callsBefore);

    // Rebinding chat-1 only changes chat-1.
    const rebind = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-1",
        projectId: "proj-beta",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(rebind.ok, true);
    assert.equal(rebind.ok && rebind.binding.revision, 2);
    assert.equal(rebind.ok && rebind.binding.hostSessionId, null);
    const chat2Binding = await service.getBinding(BOT_A, "chat-2");
    const botBBinding = await service.getBinding(BOT_B, "chat-1");
    assert.equal(chat2Binding?.projectId, "proj-alpha");
    assert.equal(chat2Binding?.revision, 1);
    assert.equal(chat2Binding?.hostSessionId, outA2.hostSessionId);
    assert.equal(botBBinding?.projectId, "proj-alpha");
    assert.equal(botBBinding?.hostSessionId, outB1.hostSessionId);

    const outA1Rebound = expectCompleted(
        await service.handleMessage(normalizedMessage("A chat 1 rebound", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(outA1Rebound.projectId, "proj-beta");
    assert.equal(outA1Rebound.hostSessionId !== outA1.hostSessionId, true);
    assert.equal(outA1Rebound.answer.includes("BETA-FACT"), true);
    assert.equal(host.sessions.get(outA1.hostSessionId)!.history.length, 2, "old session untouched");

    const outA2Again = expectCompleted(
        await service.handleMessage(normalizedMessage("A chat 2 again", OWNER_A, "chat-2"), contextA),
    );
    assert.equal(outA2Again.hostSessionId, outA2.hostSessionId);
    assert.equal(host.sessions.get(outA2.hostSessionId)!.history.length, 4);
    const outB1Again = expectCompleted(
        await service.handleMessage(normalizedMessage("B chat 1 again", OWNER_B, "chat-1"), contextB),
    );
    assert.equal(outB1Again.hostSessionId, outB1.hostSessionId);
    assert.equal(host.sessions.get(outB1.hostSessionId)!.history.length, 4);

    // Host session ids are references only; a fresh store reader resumes them via the host.
    const restarted = new ConversationService({ host, store, now: () => 1797335000000 });
    const persisted = await restarted.getBinding(BOT_A, "chat-2");
    assert.equal(persisted?.hostSessionId, outA2.hostSessionId);
    const resumed = expectCompleted(
        await restarted.handleMessage(normalizedMessage("after service restart", OWNER_A, "chat-2"), contextA),
    );
    assert.equal(resumed.hostSessionId, outA2.hostSessionId);
    assert.equal(native.kv[botBindingsKey(BOT_A)]!.includes("from A chat 2"), false);
    assert.equal(native.kv[botStateKey(BOT_A)], undefined, "bindings use their own encrypted namespace");
});

test("blocks bindings and turns whenever isolation or Memory-disabled evidence is missing", async () => {
    const host = hostWithTwoProjects();
    const native = new FakeEnconvoNative();
    const store = createEnconvoKvBindingStore(native);
    const service = new ConversationService({ host, store, now: () => 1797335000000 });
    const contextA = ownerContext(BOT_A, OWNER_A, "chat-1");
    const input = { botId: BOT_A, chatId: "chat-1", projectId: "proj-alpha", agentKey: AGENT, chatType: "PRIVATE" as const };

    const originalPreferences = structuredClone(host.preferenceDefinitions);
    host.preferenceDefinitions = originalPreferences.filter((pref) => pref.name !== "memory_write");
    const noWriteControl = await service.setBinding(input);
    assert.equal(noWriteControl.ok, false);
    assert.equal(noWriteControl.ok === false && noWriteControl.blocker.code, "memory_controls_unsupported");
    host.preferenceDefinitions = structuredClone(originalPreferences);

    host.setAgentConfig(AGENT, { enable_memory: true });
    const readOn = await service.setBinding(input);
    assert.equal(readOn.ok, false);
    assert.equal(readOn.ok === false && readOn.blocker.code, "memory_policy_not_disabled");
    host.setAgentConfig(AGENT, { enable_memory: false });
    host.setAgentConfig(AGENT, { memory_write: true });
    const writeOn = await service.setBinding(input);
    assert.equal(writeOn.ok, false);
    assert.equal(writeOn.ok === false && writeOn.blocker.code, "memory_policy_not_disabled");
    host.setAgentConfig(AGENT, { memory_write: false });
    host.setAgentConfig(AGENT, { memory_scope: "none", enable_memory: true, memory_write: false });
    const scopeNone = await service.setBinding(input);
    assert.equal(scopeNone.ok, true);
    assert.deepEqual(
        scopeNone.ok && scopeNone.binding.permissions.memory,
        { read: true, write: false, scope: "none" },
    );
    host.setAgentConfig(AGENT, { memory_scope: "all", enable_memory: false, memory_write: false });

    const created = await service.setBinding(input);
    assert.equal(created.ok, true);

    // Policy change before a turn blocks it with no agent call.
    host.setAgentConfig(AGENT, { enable_memory: true });
    const blockedTurn = expectBlocked(
        await service.handleMessage(normalizedMessage("should not run", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(blockedTurn.blocker.code, "memory_policy_not_disabled");
    assert.equal(blockedTurn.agentCalled, false);
    assert.equal(host.answeredTurns.length, 0);
    host.setAgentConfig(AGENT, { memory_scope: "none", enable_memory: true, memory_write: false });
    const blockedScopeNoneTurn = expectBlocked(
        await service.handleMessage(normalizedMessage("scope none must not run", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(blockedScopeNoneTurn.blocker.code, "permissions_changed");
    assert.equal(blockedScopeNoneTurn.agentCalled, false);
    assert.equal(host.answeredTurns.length, 0);
    host.setAgentConfig(AGENT, { memory_scope: "all", enable_memory: false, memory_write: false });

    // Creation placement mismatch is blocked before any agent call and stores no session.
    host.createSessionProjectOverride = "proj-beta";
    const blockedPlacement = expectBlocked(
        await service.handleMessage(normalizedMessage("bad placement", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(blockedPlacement.blocker.code, "session_placement_mismatch");
    assert.equal(blockedPlacement.agentCalled, false);
    assert.equal(host.answeredTurns.length, 0);
    assert.equal((await service.getBinding(BOT_A, "chat-1"))?.hostSessionId, null);
    host.createSessionProjectOverride = undefined;

    const okTurn = expectCompleted(
        await service.handleMessage(normalizedMessage("valid turn", OWNER_A, "chat-1"), contextA),
    );
    const session = host.sessions.get(okTurn.hostSessionId)!;
    assert.equal(session.projectId, "proj-alpha");
    assert.equal(host.sessionCalls().at(-1)?.route, "api/search/create_chat_session");
    assert.equal(host.memoryReads, 0);

    // A permission snapshot change blocks until the Binding is explicitly revalidated.
    host.setAgentConfig(AGENT, { tool_access: { mode: "manual" } });
    const permissionChanged = expectBlocked(
        await service.handleMessage(normalizedMessage("permission change", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(permissionChanged.blocker.code, "permissions_changed");
    assert.equal(permissionChanged.agentCalled, false);
    assert.equal(host.answeredTurns.length, 1);
    host.setAgentConfig(AGENT, { tool_access: { mode: "auto" } });
    const revalidated = await service.setBinding(input);
    assert.equal(revalidated.ok, true);
    assert.equal(revalidated.ok && revalidated.binding.revision, 1);
    assert.equal(revalidated.ok && revalidated.binding.hostSessionId, okTurn.hostSessionId);
    const afterRevalidate = expectCompleted(
        await service.handleMessage(normalizedMessage("after revalidate", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(afterRevalidate.hostSessionId, okTurn.hostSessionId);
    assert.equal(host.sessions.get(okTurn.hostSessionId)!.history.length, 4);

    // Stored session placement mismatch blocks reuse.
    const answeredBeforeMismatch = host.answeredTurns.length;
    session.projectId = "proj-beta";
    const storedMismatch = expectBlocked(
        await service.handleMessage(normalizedMessage("stored moved", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(storedMismatch.blocker.code, "session_isolation_unproven");
    assert.equal(host.answeredTurns.length, answeredBeforeMismatch);
    session.projectId = "proj-alpha";

    // Wrong agent identity in a correlated response is never delivered.
    host.agentIdentityOverride = "other_agent|chat_command";
    const identityMismatch = expectBlocked(
        await service.handleMessage(normalizedMessage("wrong agent", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(identityMismatch.blocker.code, "agent_identity_mismatch");
    assert.equal(identityMismatch.agentCalled, true);
    host.agentIdentityOverride = null;

    // Lost host session blocks instead of silently creating a replacement.
    const createdBeforeLost = host.createdSessionIds.length;
    host.sessions.delete(okTurn.hostSessionId);
    const answeredBeforeLost = host.answeredTurns.length;
    const lost = expectBlocked(
        await service.handleMessage(normalizedMessage("lost session", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(lost.blocker.code, "session_lost");
    assert.equal(lost.agentCalled, false);
    assert.equal(host.createdSessionIds.length, createdBeforeLost);
    assert.equal(host.answeredTurns.length, answeredBeforeLost);

    // Missing Project evidence blocks binding and dispatch.
    const alpha = host.projects.find((project) => project.id === "proj-alpha")!;
    host.projects = host.projects.filter((project) => project.id !== "proj-alpha");
    const missingProjectBinding = await service.setBinding({ ...input, chatId: "chat-2" });
    assert.equal(missingProjectBinding.ok, false);
    assert.equal(missingProjectBinding.ok === false && missingProjectBinding.blocker.code, "project_unresolved");
    const missingProjectTurn = expectBlocked(
        await service.handleMessage(normalizedMessage("project gone", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(missingProjectTurn.blocker.code, "project_unresolved");
    assert.equal(missingProjectTurn.agentCalled, false);
    host.projects.push(alpha);
});

test("private bindings accept native Project read-only Memory and block shared or unclear scope", async () => {
    const host = hostWithTwoProjects();
    const native = new FakeEnconvoNative();
    const store = createEnconvoKvBindingStore(native);
    const service = new ConversationService({ host, store, now: () => 1797335000000 });
    const contextA = ownerContext(BOT_A, OWNER_A, "chat-1");
    host.setAgentConfig(AGENT, { enable_memory: true, memory_write: false, memory_scope: "none" });

    const firstBinding = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-1",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(firstBinding.ok, true);
    assert.deepEqual(
        firstBinding.ok && firstBinding.binding.permissions.memory,
        { read: true, write: false, scope: "none" },
    );
    const storedFirst = await service.getBinding(BOT_A, "chat-1");
    assert.deepEqual(storedFirst?.permissions.memory, { read: true, write: false, scope: "none" });
    const secondBinding = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-2",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(secondBinding.ok, true);

    const out1 = expectCompleted(
        await service.handleMessage(normalizedMessage("project read one", OWNER_A, "chat-1"), contextA),
    );
    const out2 = expectCompleted(
        await service.handleMessage(normalizedMessage("project read two", OWNER_A, "chat-2"), contextA),
    );
    assert.notEqual(out1.hostSessionId, out2.hostSessionId);
    assert.equal(out1.projectId, "proj-alpha");
    assert.equal(out2.projectId, "proj-alpha");
    assert.equal(out1.answer.includes("ALPHA-FACT"), true);
    assert.equal(out2.answer.includes("ALPHA-FACT"), true);
    assert.equal(host.sessions.get(out1.hostSessionId)!.history[0]!.content, "project read one");
    assert.equal(host.sessions.get(out2.hostSessionId)!.history[0]!.content, "project read two");
    assert.equal(host.memoryReads, 2);
    assert.equal(host.memoryWrites.length, 0);

    const answeredBefore = host.answeredTurns.length;
    host.setAgentConfig(AGENT, { memory_scope: "all" });
    const sharedTurn = expectBlocked(
        await service.handleMessage(normalizedMessage("shared scope", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(sharedTurn.blocker.code, "memory_policy_not_disabled");
    assert.equal(sharedTurn.agentCalled, false);
    assert.equal(host.answeredTurns.length, answeredBefore);

    const sharedBinding = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-3",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(sharedBinding.ok, false);
    assert.equal(sharedBinding.ok === false && sharedBinding.blocker.code, "memory_policy_not_disabled");

    for (const scope of [undefined, ""] as const) {
        host.setAgentConfig(AGENT, { memory_scope: scope });
        const unclear = await service.setBinding({
            botId: BOT_A,
            chatId: "chat-3",
            projectId: "proj-alpha",
            agentKey: AGENT,
            chatType: "PRIVATE",
        });
        assert.equal(unclear.ok, false);
        assert.equal(unclear.ok === false && unclear.blocker.code, "memory_controls_mismatch");
    }

    host.setAgentConfig(AGENT, { memory_scope: "team" });
    const unknownScope = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-3",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(unknownScope.ok, false);
    assert.equal(unknownScope.ok === false && unknownScope.blocker.code, "memory_policy_not_disabled");

    host.setAgentConfig(AGENT, { memory_scope: "none", memory_write: true });
    const writeEnabled = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-3",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(writeEnabled.ok, false);
    assert.equal(writeEnabled.ok === false && writeEnabled.blocker.code, "memory_policy_not_disabled");

    host.setAgentConfig(AGENT, { memory_scope: "none", memory_write: false });
    const current = await service.getBinding(BOT_A, "chat-1");
    assert.ok(current);
    const recheckInput = {
        botId: BOT_A,
        chatId: "chat-1",
        projectId: "proj-alpha",
        agentKey: AGENT,
        bindingRevision: current.revision,
        bindingGeneration: current.generation,
        hostSessionId: out1.hostSessionId,
        ownerUserId: OWNER_A,
    };
    host.setAgentConfig(AGENT, { memory_scope: "all" });
    const recheckShared = await service.recheckDelivery(recheckInput);
    assert.equal(recheckShared.ok, false);
    assert.equal(recheckShared.ok === false && recheckShared.blocker.code, "memory_policy_not_disabled");

    host.setAgentConfig(AGENT, { memory_scope: "none", enable_memory: false, memory_write: false });
    const recheckDisabled = await service.recheckDelivery(recheckInput);
    assert.equal(recheckDisabled.ok, false);
    assert.equal(recheckDisabled.ok === false && recheckDisabled.blocker.code, "permissions_changed");
    const changedTurn = expectBlocked(
        await service.handleMessage(normalizedMessage("changed to disabled", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(changedTurn.blocker.code, "permissions_changed");
    assert.equal(changedTurn.agentCalled, false);

    const revalidated = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-1",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(revalidated.ok, true);
    assert.deepEqual(
        revalidated.ok && revalidated.binding.permissions.memory,
        { read: false, write: false, scope: "none" },
    );
    const afterRevalidate = expectCompleted(
        await service.handleMessage(normalizedMessage("disabled after revalidate", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(afterRevalidate.hostSessionId, out1.hostSessionId);
    assert.equal(host.memoryReads, 2);
    assert.equal(host.memoryWrites.length, 0);

    host.setAgentConfig(AGENT, { enable_memory: true, memory_write: false, memory_scope: "none" });
    const originalPreferences = structuredClone(host.preferenceDefinitions);
    host.preferenceDefinitions = originalPreferences.filter((pref) => pref.name !== "memory_scope");
    const noScopeControl = await service.setBinding({
        botId: BOT_A,
        chatId: "chat-4",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "PRIVATE",
    });
    assert.equal(noScopeControl.ok, false);
    assert.equal(noScopeControl.ok === false && noScopeControl.blocker.code, "memory_controls_unsupported");
    host.preferenceDefinitions = originalPreferences;

    const groupService = new ConversationService({
        host,
        store: createEnconvoKvBindingStore(new FakeEnconvoNative()),
        now: () => 1797335000000,
        groupsMode: "simulated",
    });
    const groupBinding = await groupService.setBinding({
        botId: BOT_A,
        chatId: "group-1",
        projectId: "proj-alpha",
        agentKey: AGENT,
        chatType: "GROUP",
        groupClearedKnowledgeBases: ["kb-cleared"],
    });
    assert.equal(groupBinding.ok, false);
    assert.equal(groupBinding.ok === false && groupBinding.blocker.code, "memory_policy_not_disabled");
});

test("blocks a second chat when the host session id would be shared with another Binding", async () => {
    const host = hostWithTwoProjects();
    const native = new FakeEnconvoNative();
    const store = createEnconvoKvBindingStore(native);
    const service = new ConversationService({
        host,
        store,
        now: () => 1797335000000,
        createId: () => "fixed-session-id",
    });
    const contextA = ownerContext(BOT_A, OWNER_A, "chat-1");
    assert.equal(
        (
            await service.setBinding({
                botId: BOT_A,
                chatId: "chat-1",
                projectId: "proj-alpha",
                agentKey: AGENT,
                chatType: "PRIVATE",
            })
        ).ok,
        true,
    );
    assert.equal(
        (
            await service.setBinding({
                botId: BOT_A,
                chatId: "chat-2",
                projectId: "proj-alpha",
                agentKey: AGENT,
                chatType: "PRIVATE",
            })
        ).ok,
        true,
    );
    const first = expectCompleted(
        await service.handleMessage(normalizedMessage("first chat", OWNER_A, "chat-1"), contextA),
    );
    assert.equal(first.hostSessionId, "fixed-session-id");
    const answeredBefore = host.answeredTurns.length;
    const createdBefore = host.createdSessionIds.length;
    const shared = expectBlocked(
        await service.handleMessage(normalizedMessage("second chat", OWNER_A, "chat-2"), contextA),
    );
    assert.equal(shared.blocker.code, "session_isolation_unproven");
    assert.equal(shared.agentCalled, false);
    assert.equal(host.answeredTurns.length, answeredBefore);
    assert.equal(host.createdSessionIds.length, createdBefore);
    assert.equal((await service.getBinding(BOT_A, "chat-2"))?.hostSessionId, null);
});
