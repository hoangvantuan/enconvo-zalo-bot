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
} from "./support/test-doubles.ts";

const TOKEN = "secret-typing-token-7f31";
const BOT = "typing-bot";
const OWNER = "typing-owner";
const CHAT = "typing-chat";
const AGENT = "typing_agent|chat_command";

async function start(t: { after: (fn: () => Promise<void>) => void }) {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN, botId: BOT, accountName: "bot.Typing" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = new FakeEnconvoHost({
        projects: [],
        agentKey: AGENT,
        now: () => 1797335000000,
    });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-typing-"));
    const harness = await startMultiHarness({ fake, enconvo, host, dataDir, typingIntervalMs: 20 });
    const gate = Promise.withResolvers<void>();
    t.after(async () => {
        gate.resolve();
        await harness.stop();
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    });
    assert.equal((await harness.call({ action: "token", botId: BOT, token: TOKEN })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId: BOT })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: BOT });
    fake.enqueue(TOKEN, privateText(pairing.body.pairing.code, OWNER, CHAT, OWNER, "m-pair"));
    await waitFor(async () => (await harness.call({ action: "status", botId: BOT })).body.pendingOwner?.userId === OWNER, "pending owner");
    enconvo.alertAction = "confirm";
    assert.equal((await harness.confirmOwner({ botId: BOT })).body.confirmed, true);
    assert.equal((await harness.call({ action: "agent/set", botId: BOT, agentKey: AGENT, enabled: true })).status, 200);
    host.agentCallGate = gate.promise;
    return { fake, host, harness, gate };
}

const typingCalls = (fake: FakeMultiZalo) => fake.callsFor("sendChatAction", TOKEN);
const answers = (fake: FakeMultiZalo) => fake.callsFor("sendMessage", TOKEN).filter((call) => call.body?.chat_id === CHAT);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("shows typing in the chat while the Agent answers, repeats it, and stops after the answer", async (t) => {
    const { fake, host, gate } = await start(t);
    const answersBefore = answers(fake).length;
    fake.enqueue(TOKEN, privateText("what is on today?", OWNER, CHAT));
    await waitFor(() => host.agentCalls().length === 1, "Agent turn started");
    await waitFor(() => typingCalls(fake).length >= 2, "typing repeated while the Agent works");
    assert.deepEqual(typingCalls(fake)[0]!.body, { chat_id: CHAT, action: "typing" });

    gate.resolve();
    await waitFor(() => answers(fake).length > answersBefore, "answer delivered");
    const afterAnswer = typingCalls(fake).length;
    await sleep(100);
    assert.equal(typingCalls(fake).length, afterAnswer, "no typing after the turn ended");
});

test("a refused typing status never blocks the answer and is not retried in the same turn", async (t) => {
    const { fake, host, harness, gate } = await start(t);
    fake.chatActionOk = false;
    const answersBefore = answers(fake).length;
    fake.enqueue(TOKEN, privateText("hello", OWNER, CHAT));
    await waitFor(() => host.agentCalls().length === 1, "Agent turn started");
    await waitFor(() => typingCalls(fake).length >= 1, "typing tried");
    await sleep(100);
    assert.equal(typingCalls(fake).length, 1, "stops after the first refusal");

    gate.resolve();
    await waitFor(() => answers(fake).length > answersBefore, "answer delivered");
    const logged = JSON.stringify(harness.logs);
    assert.equal(logged.includes(TOKEN), false);
    assert.equal(logged.includes(CHAT), false);
});
