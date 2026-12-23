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

const TOKEN = "secret-voice-link-token-5a02";
const BOT = "voice-link-bot";
const OWNER = "voice-link-owner";
const CHAT = "voice-link-chat";
const AGENT = "voice_agent|chat_command";
const VOICE_URL = "https://voice.example.test/secret-voice-path.aac";

// Payload shapes follow the Zalo Bot webhook docs (https://docs.zaloplatforms.com/docs/BOT/webhook).
function privateEvent(eventName: string, messageType: string, fields: Record<string, unknown>) {
    return {
        event_name: eventName,
        message: {
            message_id: `m-${Math.random().toString(36).slice(2)}`,
            date: Date.now(),
            message_type: messageType,
            from: { id: OWNER, display_name: "Owner", is_bot: false },
            chat: { id: CHAT, chat_type: "PRIVATE" },
            ...fields,
        },
    };
}

async function start(t: { after: (fn: () => Promise<void>) => void }) {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN, botId: BOT, accountName: "bot.Voice" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = new FakeEnconvoHost({ projects: [], agentKey: AGENT, now: () => 1797335000000 });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-voice-link-"));
    const harness = await startMultiHarness({ fake, enconvo, host, dataDir });
    t.after(async () => {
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
    return { fake, host, harness };
}

const replies = (fake: FakeMultiZalo) =>
    fake.callsFor("sendMessage", TOKEN).filter((call) => call.body?.chat_id === CHAT).map((call) => String(call.body?.text ?? ""));

test("a voice message from the owner gets a reply asking for text, without calling the Agent or leaking the voice URL", async (t) => {
    const { fake, host, harness } = await start(t);
    const before = replies(fake).length;
    fake.enqueue(TOKEN, privateEvent("message.voice.received", "CHAT_VOICE", { voice_url: VOICE_URL }));
    await waitFor(() => replies(fake).length > before, "voice reply delivered");
    assert.match(replies(fake).at(-1)!, /voice message/i);
    assert.equal(host.agentCalls().length, 0);
    const logged = JSON.stringify(harness.logs);
    for (const secret of [TOKEN, CHAT, VOICE_URL]) assert.equal(logged.includes(secret), false, `leaked ${secret}`);
});

test("a link message reaches the Agent with the URL, its title and the owner's caption", async (t) => {
    const { fake, host } = await start(t);
    fake.enqueue(
        TOKEN,
        privateEvent("message.link.received", "CHAT_LINK", {
            link_url: "https://news.example.test/article-42",
            title: "Article 42",
            description: "A short preview",
            thumbnail_url: "https://news.example.test/thumb.jpg",
            caption: "summarise this",
        }),
    );
    await waitFor(() => host.agentCalls().length === 1, "Agent called for the link");
    const message = String(host.agentCalls()[0]!.params.message);
    assert.match(message, /summarise this/);
    assert.match(message, /https:\/\/news\.example\.test\/article-42/);
    assert.match(message, /Article 42/);
});

test("a link sent alone, with an empty caption, still reaches the Agent", async (t) => {
    const { fake, host } = await start(t);
    fake.enqueue(
        TOKEN,
        privateEvent("message.link.received", "CHAT_LINK", { link_url: "https://news.example.test/only-link", caption: "" }),
    );
    await waitFor(() => host.agentCalls().length === 1, "Agent called for the bare link");
    assert.match(String(host.agentCalls()[0]!.params.message), /https:\/\/news\.example\.test\/only-link/);
});

test("a sticker is ignored: no Agent call and no reply", async (t) => {
    const { fake, host } = await start(t);
    const before = replies(fake).length;
    fake.enqueue(
        TOKEN,
        privateEvent("message.sticker.received", "CHAT_STICKER", { sticker: "sticker-id-1", sticker_url: "https://s.example.test/1.png" }),
    );
    fake.enqueue(TOKEN, privateText("after the sticker", OWNER, CHAT));
    await waitFor(() => host.agentCalls().length === 1, "next text still answered");
    assert.match(String(host.agentCalls()[0]!.params.message), /after the sticker/);
    assert.doesNotMatch(String(host.agentCalls()[0]!.params.message), /sticker-id-1/);
    await waitFor(() => replies(fake).length > before, "answer delivered");
    assert.equal(replies(fake).length, before + 1);
});
