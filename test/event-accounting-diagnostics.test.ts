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
    mediaOptions,
    pngBytes,
    privateMediaEvent,
} from "./support/media-fixtures.ts";

const TOKEN_A = "secret-account-token-a-62fa";
const TOKEN_B = "secret-account-token-b-17cd";
const BOT_A = "account-bot-a";
const BOT_B = "account-bot-b";
const OWNER_A = "account-owner-a";
const OWNER_B = "account-owner-b";
const CHAT_A = "account-chat-a";
const CHAT_B = "account-chat-b";
const AGENT = "shared_agent|chat_command";

function makeHost(): FakeEnconvoHost {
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
    fake: FakeMultiZalo,
    enconvo: FakeEnconvoNative,
    input: { botId: string; token: string; ownerId: string; chatId: string; projectId: string },
): Promise<void> {
    assert.equal((await harness.call({ action: "token", botId: input.botId, token: input.token })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId: input.botId })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: input.botId });
    const code = pairing.body.pairing.code as string;
    fake.enqueue(input.token, privateText(code, input.ownerId, input.chatId, input.ownerId, `m-pair-${input.botId}`));
    await waitFor(async () => {
        const status = await harness.call({ action: "status", botId: input.botId });
        return status.body.pendingOwner?.userId === input.ownerId;
    }, `pending owner ${input.botId}`);
    enconvo.alertAction = "confirm";
    assert.equal((await harness.confirmOwner({ botId: input.botId })).body.confirmed, true);
    assert.equal(
        (
            await harness.call({
                action: "binding/set",
                botId: input.botId,
                chatId: input.chatId,
                projectId: input.projectId,
                agentKey: AGENT,
            })
        ).status,
        200,
    );
}

test("accounts every accepted event once as delivered, pending or failed while diagnostics stay redacted", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.AccountA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-accounting-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, media: mediaOptions(host, transport) });
        await pairAndBind(harness, fake, enconvo, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        host.agentAnswerOverride = () => "answer-body-secret";
        fake.enqueue(TOKEN_A, privateText("deliver me", OWNER_A, CHAT_A, "Owner", "m-acc-1"));
        await waitFor(async () => (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.delivered === 1, "first delivered");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 1);

        fake.sendMessageBehavior = ({ callIndex }) => (callIndex === 2 ? { dropResponse: true } : undefined);
        fake.enqueue(TOKEN_A, privateText("uncertain me", OWNER_A, CHAT_A, "Owner", "m-acc-2"));
        await waitFor(async () => (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.uncertain === 1, "uncertain recorded");
        fake.sendMessageBehavior = null;

        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-acc-3",
                kind: "image",
                url: "https://files.example.test/missing-secret.png",
                fileName: "secret-report.png",
            }),
        );
        await waitFor(async () => (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.blocked === 1, "blocked attachment recorded");
        assert.equal(host.agentCalls().length, 2);
        await waitFor(async () => {
            const status = (await harness!.call({ action: "status", botId: BOT_A })).body;
            return status.conversation.accepted === 3 && status.conversation.media.rejected === 1;
        }, "resend notice delivered");

        host.agentCallOverride = (params: any) => {
            host.setAgentConfig(AGENT, { tool_access: { mode: "manual" } });
            return {
                sessionId: params.sessionId,
                agent: AGENT,
                status: "done",
                answer: "RESTRICTED-ANSWER-BODY",
            };
        };
        fake.enqueue(TOKEN_A, privateText("revoke me", OWNER_A, CHAT_A, "Owner", "m-acc-4"));
        await waitFor(async () => (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.withheld === 1, "withheld delivery recorded");
        const status = (await harness.call({ action: "status", botId: BOT_A })).body;
        const summary = status.conversation;
        assert.equal(summary.accepted, 4);
        assert.equal(summary.delivered, 1);
        assert.equal(summary.uncertain, 1);
        assert.equal(summary.blocked, 1);
        assert.equal(summary.withheld, 1);
        assert.equal(summary.accounting.accepted, 4);
        assert.equal(summary.accounting.delivered, 1);
        assert.equal(summary.accounting.failed, 1);
        assert.equal(summary.accounting.pending, 2);
        assert.equal(summary.accounting.uncertain, 1);
        assert.equal(summary.accounting.balanced, true);
        assert.equal(
            summary.accounting.accepted,
            summary.accounting.delivered + summary.accounting.pending + summary.accounting.failed,
        );
        assert.ok(typeof summary.lastDeliveryAt === "number" && summary.lastDeliveryAt > 0);
        assert.ok(typeof summary.lastErrorCode === "string" && summary.lastErrorCode.length > 0);
        assert.equal(summary.media.rejected, 1);
        assert.equal(summary.media.retentionMs, 7 * 24 * 60 * 60 * 1000);

        const listed = await harness.call({ action: "delivery/list", botId: BOT_A });
        assert.equal(listed.status, 200);
        const diagnostics = JSON.stringify({
            status,
            listed: listed.body,
            logs: harness.logs,
        });
        for (const secret of [
            "deliver me",
            "uncertain me",
            "answer-body-secret",
            "RESTRICTED-ANSWER-BODY",
            "secret-report.png",
            "missing-secret.png",
            "files.example.test",
            TOKEN_A,
            "/tmp/fake",
            "proj-alpha",
        ]) {
            assert.equal(diagnostics.includes(secret), false, `leaked ${secret}`);
        }
        for (const item of listed.body.deliveries as Array<Record<string, unknown>>) {
            assert.equal("text" in item, false);
            assert.equal("fileName" in item, false);
            assert.equal("url" in item, false);
            assert.equal("path" in item, false);
        }
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("shares one Agent across two bots while Projects, sessions, Memory and permission revalidation stay per conversation", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.AccountA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.AccountB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-shared-agent-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({ fake, enconvo, host, dataDir });
        await pairAndBind(harness, fake, enconvo, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        await pairAndBind(harness, fake, enconvo, {
            botId: BOT_B,
            token: TOKEN_B,
            ownerId: OWNER_B,
            chatId: CHAT_B,
            projectId: "proj-beta",
        });
        host.agentAnswerOverride = (_token, params) => {
            const session = host.sessions.get(String(params.sessionId));
            return `project:${session?.projectId}`;
        };
        fake.enqueue(TOKEN_A, privateText("from bot a", OWNER_A, CHAT_A, "Owner A", "m-shared-1"));
        fake.enqueue(TOKEN_B, privateText("from bot b", OWNER_B, CHAT_B, "Owner B", "m-shared-1"));
        await waitFor(async () => {
            const a = (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.delivered;
            const b = (await harness!.call({ action: "status", botId: BOT_B })).body.conversation?.delivered;
            return a === 1 && b === 1;
        }, "both bots delivered with shared agent");
        assert.equal(host.agentCalls().length, 2);
        const sessions = host.agentCalls().map((call) => String(call.params.sessionId));
        assert.equal(new Set(sessions).size, 2);
        const sessionA = sessions.find((id) => host.sessions.get(id)?.projectId === "proj-alpha")!;
        const sessionB = sessions.find((id) => host.sessions.get(id)?.projectId === "proj-beta")!;
        assert.ok(sessionA && sessionB && sessionA !== sessionB);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.projectId).sort(),
            ["proj-alpha", "proj-beta"],
        );
        assert.equal(host.sessions.get(sessionA)!.extensionName, "shared_agent");
        assert.equal(host.sessions.get(sessionB)!.extensionName, "shared_agent");
        assert.equal(host.sessions.get(sessionA)!.projectId, "proj-alpha");
        assert.equal(host.sessions.get(sessionB)!.projectId, "proj-beta");
        assert.equal(fake.callsFor("sendMessage", TOKEN_A)[0]!.body.chat_id, CHAT_A);
        assert.equal(fake.callsFor("sendMessage", TOKEN_B)[0]!.body.chat_id, CHAT_B);
        assert.match(fake.callsFor("sendMessage", TOKEN_A)[0]!.body.text, /proj-alpha/);
        assert.match(fake.callsFor("sendMessage", TOKEN_B)[0]!.body.text, /proj-beta/);
        assert.equal(host.memoryReads, 0);
        assert.equal(host.memoryWrites.length, 0);

        host.setAgentConfig(AGENT, { tool_access: { mode: "manual" } });
        fake.enqueue(TOKEN_A, privateText("blocked a", OWNER_A, CHAT_A, "Owner A", "m-shared-2"));
        fake.enqueue(TOKEN_B, privateText("blocked b", OWNER_B, CHAT_B, "Owner B", "m-shared-2"));
        await waitFor(async () => {
            const a = (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.blocked;
            const b = (await harness!.call({ action: "status", botId: BOT_B })).body.conversation?.blocked;
            return a === 1 && b === 1;
        }, "changed agent permissions blocked both conversations");
        assert.equal(host.agentCalls().length, 2);

        const revalidated = await harness.call({
            action: "binding/set",
            botId: BOT_B,
            chatId: CHAT_B,
            projectId: "proj-beta",
            agentKey: AGENT,
        });
        assert.equal(revalidated.status, 200);
        assert.equal(revalidated.body.binding.permissions.toolsMode, "manual");
        fake.enqueue(TOKEN_B, privateText("allowed b", OWNER_B, CHAT_B, "Owner B", "m-shared-3"));
        await waitFor(async () => (await harness!.call({ action: "status", botId: BOT_B })).body.conversation?.delivered === 2, "revalidated bot B delivered");
        assert.equal(host.agentCalls().length, 3);
        const lastCall = host.agentCalls()[2]!;
        assert.equal(String(lastCall.params.sessionId), sessionB);
        fake.enqueue(TOKEN_A, privateText("still blocked a", OWNER_A, CHAT_A, "Owner A", "m-shared-4"));
        await waitFor(async () => (await harness!.call({ action: "status", botId: BOT_A })).body.conversation?.blocked === 2, "bot A remained blocked");
        assert.equal(host.agentCalls().length, 3);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes(TOKEN_B), false);
        assert.equal(logs.includes("allowed b"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
