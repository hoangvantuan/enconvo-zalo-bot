import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { botStateKey, botTokenKey } from "../src/pairing/bot-storage.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    privateText,
    startMultiHarness,
    waitFor,
} from "./support/test-doubles.ts";

const TOKEN_A = "secret-bot-token-multi-a-7f3a";
const TOKEN_B = "secret-bot-token-multi-b-9d1c";
const TOKEN_LEGACY = "secret-bot-token-legacy-3c2e";
const TOKEN_NEW = "secret-bot-token-new-4e8d";
const TOKEN_A_NEXT = "secret-bot-token-multi-a-next-2b7c";
const TOKEN_C = "secret-bot-token-multi-c-6f1a";
const BOT_A = "bot-multi-a";
const BOT_B = "bot-multi-b";
const BOT_C = "bot-multi-c";
const OWNER_A = "owner-multi-a";
const OWNER_B = "owner-multi-b";
const SHARED_CHAT = "dup-chat-9001";

function addTwoBots(fake: FakeMultiZalo): void {
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.MultiB" });
}

test("two fake bots keep token, pairing, owner, listener, state, restart and disconnect isolated", async () => {
    const fake = new FakeMultiZalo();
    addTwoBots(fake);
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-multi-bot-"));
    const first = await startMultiHarness({ fake, enconvo, dataDir });
    let second: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    let third: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    try {
        const mismatch = await first.call({ action: "token", botId: BOT_B, token: TOKEN_A });
        assert.equal(mismatch.status, 409);
        assert.equal(mismatch.body.error, "bot_id_mismatch");
        assert.deepEqual(enconvo.preferences, {});
        assert.deepEqual(enconvo.kv, {});

        const configuredA = await first.call({ action: "token", botId: BOT_A, token: TOKEN_A });
        assert.equal(configuredA.status, 200);
        assert.equal(configuredA.body.bot.id, BOT_A);
        assert.equal(configuredA.body.tokenConfigured, true);
        const snapshotAfterA = JSON.stringify({ preferences: enconvo.preferences, kv: enconvo.kv });

        const configuredB = await first.call({ action: "token", botId: BOT_B, token: TOKEN_B });
        assert.equal(configuredB.status, 200);
        assert.equal(configuredB.body.bot.id, BOT_B);
        assert.equal(configuredB.body.tokenConfigured, true);
        assert.equal(JSON.stringify({ preferences: enconvo.preferences, kv: enconvo.kv }).includes(TOKEN_A), false);
        assert.equal(JSON.stringify({ preferences: enconvo.preferences, kv: enconvo.kv }).includes(TOKEN_B), false);

        const preferences = enconvo.preferences["zalo_bot|zalo_bot"]!;
        assert.equal(preferences.bot_token, undefined, "legacy shared token slot must stay untouched");
        assert.equal(typeof preferences[botTokenKey(BOT_A)], "string");
        assert.equal(typeof preferences[botTokenKey(BOT_B)], "string");
        assert.notEqual(botTokenKey(BOT_A), botTokenKey(BOT_B));
        assert.equal(String(preferences[botTokenKey(BOT_A)]).startsWith("enc:"), true);
        assert.equal(String(preferences[botTokenKey(BOT_B)]).startsWith("enc:"), true);
        assert.equal(typeof enconvo.kv[botStateKey(BOT_A)], "string");
        assert.equal(typeof enconvo.kv[botStateKey(BOT_B)], "string");
        assert.notEqual(botStateKey(BOT_A), botStateKey(BOT_B));
        assert.equal(enconvo.kv["zalo_bot:state"], undefined, "legacy shared state slot must stay untouched");
        assert.equal(typeof enconvo.kv["zalo_bot:registry"], "string");
        assert.equal(enconvo.kv["zalo_bot:registry"]!.startsWith("enc:"), true);
        // Adding bot B did not overwrite bot A's state.
        const prefA = preferences[botTokenKey(BOT_A)];
        const stateA = enconvo.kv[botStateKey(BOT_A)];
        assert.equal(snapshotAfterA.includes(String(prefA)), true);
        assert.equal(snapshotAfterA.includes(String(stateA)), true);

        const ambiguousStatus = await first.call({ action: "status" });
        assert.equal(ambiguousStatus.status, 409);
        assert.equal(ambiguousStatus.body.error, "bot_selection_required");
        assert.deepEqual([...ambiguousStatus.body.bots].sort(), [BOT_A, BOT_B]);
        const ambiguousPoll = await first.call({ action: "polling/start" });
        assert.equal(ambiguousPoll.status, 409);
        assert.equal(ambiguousPoll.body.error, "bot_selection_required");
        const unknownStatus = await first.call({ action: "status", botId: "bot-unknown" });
        assert.equal(unknownStatus.status, 404);
        assert.equal(unknownStatus.body.error, "bot_not_found");

        fake.setWebhook(TOKEN_A, "https://existing.example.test/hook");
        const blockedWebhookA = await first.call({ action: "polling/start", botId: BOT_A });
        assert.equal(blockedWebhookA.status, 409);
        assert.equal(blockedWebhookA.body.error, "webhook_conflict");
        assert.equal(blockedWebhookA.body.status.polling.conflict, "webhook");
        const startedB = await first.call({ action: "polling/start", botId: BOT_B });
        assert.equal(startedB.status, 200);
        assert.equal(startedB.body.polling.running, true);
        assert.equal(fake.callsFor("getUpdates", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("setWebhook").length, 0);
        assert.equal(fake.callsFor("deleteWebhook").length, 0);
        assert.equal(fake.bots.get(TOKEN_A)!.webhookUrl, "https://existing.example.test/hook");
        fake.setWebhook(TOKEN_A, "");
        const startedA = await first.call({ action: "polling/start", botId: BOT_A });
        assert.equal(startedA.status, 200);
        assert.equal(startedA.body.polling.running, true);
        await waitFor(
            () =>
                fake.callsFor("getUpdates", TOKEN_A).length >= 1 &&
                fake.callsFor("getUpdates", TOKEN_B).length >= 1,
            "both bots polling with their own tokens",
        );

        const pairingA = await first.call({ action: "pairing/start", botId: BOT_A });
        const pairingB = await first.call({ action: "pairing/start", botId: BOT_B });
        assert.equal(pairingA.status, 200);
        assert.equal(pairingB.status, 200);
        const codeA: string = pairingA.body.pairing.code;
        const codeB: string = pairingB.body.pairing.code;
        assert.notEqual(codeA, codeB);

        // Cross-bot code use is rejected and does not consume or replace the target bot's code.
        fake.enqueue(TOKEN_B, privateText(codeA, OWNER_B, SHARED_CHAT, "Owner B", "m-cross-code-b"));
        await waitFor(async () => (await first.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates >= 1, "bot B invalid cross code");
        let statusB = (await first.call({ action: "status", botId: BOT_B })).body;
        assert.equal(statusB.pendingOwner, null);
        assert.equal(statusB.owner, null);
        assert.equal(statusB.pairing.code, codeB);
        let statusA = (await first.call({ action: "status", botId: BOT_A })).body;
        assert.equal(statusA.pendingOwner, null);
        assert.equal(statusA.owner, null);
        assert.equal(statusA.pairing.code, codeA);

        fake.enqueue(TOKEN_A, privateText(codeB, OWNER_A, SHARED_CHAT, "Owner A", "m-cross-code-a"));
        await waitFor(async () => (await first.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates >= 1, "bot A invalid cross code");
        statusA = (await first.call({ action: "status", botId: BOT_A })).body;
        assert.equal(statusA.pendingOwner, null);
        assert.equal(statusA.pairing.code, codeA);

        // Each bot accepts only its own code in its own private update stream.
        fake.enqueue(TOKEN_A, privateText(codeA, OWNER_A, SHARED_CHAT, "Owner A", "m-code-a"));
        await waitFor(async () => (await first.call({ action: "status", botId: BOT_A })).body.pendingOwner !== null, "bot A pending code");
        statusA = (await first.call({ action: "status", botId: BOT_A })).body;
        assert.equal(statusA.pendingOwner.userId, OWNER_A);
        assert.equal(statusA.pendingOwner.chatId, SHARED_CHAT);
        statusB = (await first.call({ action: "status", botId: BOT_B })).body;
        assert.equal(statusB.pendingOwner, null);
        assert.equal(statusB.pairing.code, codeB);

        fake.enqueue(TOKEN_B, privateText(codeB, OWNER_B, SHARED_CHAT, "Owner B", "m-code-b"));
        await waitFor(async () => (await first.call({ action: "status", botId: BOT_B })).body.pendingOwner !== null, "bot B pending code");
        statusB = (await first.call({ action: "status", botId: BOT_B })).body;
        const candidateA = (await first.call({ action: "status", botId: BOT_A })).body.pendingOwner.candidateId;
        const candidateB = statusB.pendingOwner.candidateId;
        assert.notEqual(candidateA, candidateB);

        enconvo.alertAction = "confirm";
        const ambiguousConfirm = await first.confirmOwner({});
        assert.equal(ambiguousConfirm.status, 409);
        assert.equal(ambiguousConfirm.body.error, "bot_selection_required");
        assert.equal(enconvo.alertCalls.length, 0);

        const confirmedA = await first.confirmOwner({ botId: BOT_A });
        assert.equal(confirmedA.status, 200);
        assert.equal(confirmedA.body.confirmed, true);
        assert.equal(confirmedA.body.status.owner.userId, OWNER_A);
        assert.equal(confirmedA.body.status.owner.chatId, SHARED_CHAT);
        assert.equal(enconvo.alertCalls.length, 1);
        assert.equal(enconvo.alertCalls[0]!.message.includes("Owner A"), true);
        assert.equal(enconvo.alertCalls[0]!.message.includes(OWNER_B), false);
        statusB = (await first.call({ action: "status", botId: BOT_B })).body;
        assert.equal(statusB.owner, null, "confirming bot A must not confirm bot B");

        const confirmedB = await first.confirmOwner({ botId: BOT_B });
        assert.equal(confirmedB.status, 200);
        assert.equal(confirmedB.body.confirmed, true);
        assert.equal(confirmedB.body.status.owner.userId, OWNER_B);
        assert.equal(confirmedB.body.status.owner.chatId, SHARED_CHAT);
        assert.equal(enconvo.alertCalls.length, 2);
        assert.equal(enconvo.alertCalls[1]!.message.includes("Owner B"), true);
        assert.equal(enconvo.alertCalls[1]!.message.includes(OWNER_A), false);
        statusA = (await first.call({ action: "status", botId: BOT_A })).body;
        assert.equal(statusA.owner.userId, OWNER_A);

        // Same chat id and even the owner A identity on bot B must be rejected.
        const processedBBefore = statusB.polling.processedUpdates;
        fake.enqueue(TOKEN_B, privateText("intruder on B", OWNER_A, SHARED_CHAT, "Owner A", "m-intruder-b"));
        await waitFor(
            async () => (await first.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates > processedBBefore,
            "bot B rejects owner A in same chat id",
        );
        assert.equal(first.agentCalls.length, 0);

        fake.enqueue(TOKEN_A, privateText("hello bot A", OWNER_A, SHARED_CHAT, "Owner A", "m-owner-a"));
        await waitFor(() => first.agentCalls.some((record) => record.message.messageId === "m-owner-a"), "owner A on bot A");
        fake.enqueue(TOKEN_B, privateText("hello bot B", OWNER_B, SHARED_CHAT, "Owner B", "m-owner-b"));
        await waitFor(() => first.agentCalls.some((record) => record.message.messageId === "m-owner-b"), "owner B on bot B");
        assert.equal(first.agentCalls.length, 2);
        assert.equal(first.agentCalls[0]!.context.botId, BOT_A);
        assert.equal(first.agentCalls[0]!.context.owner?.userId, OWNER_A);
        assert.equal(first.agentCalls[1]!.context.botId, BOT_B);
        assert.equal(first.agentCalls[1]!.context.owner?.userId, OWNER_B);
        assert.equal(first.agentCalls[0]!.message.chat.id, SHARED_CHAT);
        assert.equal(first.agentCalls[1]!.message.chat.id, SHARED_CHAT);

        // Stopping one bot's listener leaves the other bot polling and processing.
        const stoppedA = await first.call({ action: "polling/stop", botId: BOT_A });
        assert.equal(stoppedA.status, 200);
        assert.equal(stoppedA.body.polling.running, false);
        assert.equal((await first.call({ action: "status", botId: BOT_B })).body.polling.running, true);
        const processedAAtStop = (await first.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates;
        const processedBAtStop = (await first.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates;
        fake.enqueue(TOKEN_B, privateText("bot B still alive", OWNER_B, SHARED_CHAT, "Owner B", "m-b-still-live"));
        await waitFor(
            async () => (await first.call({ action: "status", botId: BOT_B })).body.polling.processedUpdates > processedBAtStop,
            "bot B continues after bot A stopped",
        );
        assert.equal((await first.call({ action: "status", botId: BOT_A })).body.polling.processedUpdates, processedAAtStop);

        // Listener locks are per bot: a second runtime gets B's lock but can take A's free lock.
        second = await startMultiHarness({ fake, enconvo, dataDir });
        const conflictB = await second.call({ action: "polling/start", botId: BOT_B });
        assert.equal(conflictB.status, 409);
        assert.equal(conflictB.body.error, "listener_conflict");
        const startA2 = await second.call({ action: "polling/start", botId: BOT_A });
        assert.equal(startA2.status, 200);
        assert.equal(startA2.body.polling.running, true);
        await second.call({ action: "polling/stop", botId: BOT_A });
        await second.stop();
        second = null;

        await first.stop();

        // Restart: per-bot state survives, ambiguous routes stay blocked, startup restores per bot.
        third = await startMultiHarness({ fake, enconvo, dataDir });
        const restartAmbiguous = await third.call({ action: "status" });
        assert.equal(restartAmbiguous.status, 409);
        assert.equal(restartAmbiguous.body.error, "bot_selection_required");
        statusA = (await third.call({ action: "status", botId: BOT_A })).body;
        statusB = (await third.call({ action: "status", botId: BOT_B })).body;
        assert.equal(statusA.tokenConfigured, true);
        assert.equal(statusA.owner.userId, OWNER_A);
        assert.equal(statusA.polling.running, false);
        assert.equal(statusB.tokenConfigured, true);
        assert.equal(statusB.owner.userId, OWNER_B);
        assert.equal(statusB.polling.running, false);

        const getUpdatesABefore = fake.callsFor("getUpdates", TOKEN_A).length;
        const getUpdatesBBefore = fake.callsFor("getUpdates", TOKEN_B).length;
        const restored = await third.startup();
        assert.equal(restored.status, 200);
        assert.equal(restored.body.restored, true);
        const resultA = restored.body.bots.find((entry: any) => entry.botId === BOT_A);
        const resultB = restored.body.bots.find((entry: any) => entry.botId === BOT_B);
        assert.equal(resultA.status, 200);
        assert.equal(resultA.body.restored, false, "bot A's desired polling was stopped before restart");
        assert.equal(resultB.status, 200);
        assert.equal(resultB.body.restored, true);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_B).length > getUpdatesBBefore, "bot B restored polling");
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.equal(fake.callsFor("getUpdates", TOKEN_A).length, getUpdatesABefore);

        assert.equal((await third.call({ action: "polling/start", botId: BOT_A })).status, 200);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_A).length > getUpdatesABefore, "bot A polling restarted explicitly");

        // Disconnect only bot A; bot B keeps its token, owner, state and polling.
        const disconnectedA = await third.call({ action: "disconnect", botId: BOT_A });
        assert.equal(disconnectedA.status, 200);
        assert.equal(disconnectedA.body.tokenConfigured, false);
        assert.equal(disconnectedA.body.bot, null);
        assert.equal(disconnectedA.body.owner, null);
        assert.equal(disconnectedA.body.polling.running, false);
        assert.equal(enconvo.preferences["zalo_bot|zalo_bot"]![botTokenKey(BOT_A)], undefined);
        assert.equal(typeof enconvo.preferences["zalo_bot|zalo_bot"]![botTokenKey(BOT_B)], "string");
        statusB = (await third.call({ action: "status", botId: BOT_B })).body;
        assert.equal(statusB.tokenConfigured, true);
        assert.equal(statusB.bot.id, BOT_B);
        assert.equal(statusB.owner.userId, OWNER_B);
        assert.equal(statusB.polling.running, true);
        assert.equal(JSON.stringify(third.logs).includes(TOKEN_A), false);
        assert.equal(JSON.stringify(third.logs).includes(TOKEN_B), false);
        const getUpdatesBAfterDisconnect = fake.callsFor("getUpdates", TOKEN_B).length;
        fake.enqueue(TOKEN_B, privateText("after A disconnect", OWNER_B, SHARED_CHAT, "Owner B", "m-after-a-disconnect"));
        await waitFor(() => third!.agentCalls.some((record) => record.message.messageId === "m-after-a-disconnect"), "bot B alive after A disconnect");
        assert.equal(fake.callsFor("getUpdates", TOKEN_B).length >= getUpdatesBAfterDisconnect, true);
        await third.stop();
        third = null;

        // Restart after A disconnect: only B remains, so single-bot default routes resolve to B.
        const fourth = await startMultiHarness({ fake, enconvo, dataDir });
        try {
            const single = await fourth.call({ action: "status" });
            assert.equal(single.status, 200);
            assert.equal(single.body.bot.id, BOT_B);
            assert.equal(single.body.owner.userId, OWNER_B);
            const goneA = await fourth.call({ action: "status", botId: BOT_A });
            assert.equal(goneA.status, 404);
            assert.equal(goneA.body.error, "bot_not_found");
        } finally {
            await fourth.stop();
        }
    } finally {
        if (third) await third.stop().catch(() => {});
        if (second) await second.stop().catch(() => {});
        await first.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("legacy single-bot storage keeps working and adding a bot never overwrites the old data", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_LEGACY, botId: "bot-legacy", accountName: "bot.Legacy" });
    fake.addBot({ token: TOKEN_NEW, botId: "bot-new", accountName: "bot.New" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-multi-legacy-"));
    const legacyState = {
        version: 1,
        bot: { id: "bot-legacy", accountName: "bot.Legacy", accountType: "BASIC", canJoinGroups: false },
        owner: { userId: "owner-legacy", displayName: "Legacy Owner", chatId: "legacy-chat", pairedAt: 1000 },
        pairing: null,
        pendingOwner: null,
        usedCodeHashes: [],
        pollingDesired: true,
    };
    enconvo.preferences["zalo_bot|zalo_bot"] = {
        bot_token: await enconvo.EncryptUtils.encrypt(TOKEN_LEGACY),
    };
    enconvo.kv["zalo_bot:state"] = await enconvo.EncryptUtils.encrypt(JSON.stringify(legacyState));
    const legacyPreferenceBefore = enconvo.preferences["zalo_bot|zalo_bot"]!.bot_token;
    const legacyStateBefore = enconvo.kv["zalo_bot:state"];

    const harness = await startMultiHarness({ fake, enconvo, dataDir });
    let second: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    try {
        const legacyStatus = await harness.call({ action: "status" });
        assert.equal(legacyStatus.status, 200);
        assert.equal(legacyStatus.body.bot.id, "bot-legacy");
        assert.equal(legacyStatus.body.owner.userId, "owner-legacy");
        assert.equal(legacyStatus.body.tokenConfigured, true);

        const addNew = await harness.call({ action: "token", botId: "bot-new", token: TOKEN_NEW });
        assert.equal(addNew.status, 200);
        assert.equal(addNew.body.bot.id, "bot-new");
        assert.equal(enconvo.preferences["zalo_bot|zalo_bot"]!.bot_token, legacyPreferenceBefore);
        assert.equal(enconvo.kv["zalo_bot:state"], legacyStateBefore);
        assert.equal(typeof enconvo.preferences["zalo_bot|zalo_bot"]![botTokenKey("bot-new")], "string");
        assert.equal(typeof enconvo.kv[botStateKey("bot-new")], "string");

        assert.equal((await harness.call({ action: "status" })).status, 409);
        assert.equal((await harness.call({ action: "status", botId: "bot-legacy" })).body.owner.userId, "owner-legacy");
        assert.equal((await harness.call({ action: "status", botId: "bot-new" })).body.owner, null);

        const startup = await harness.startup();
        assert.equal(startup.status, 200);
        assert.equal(startup.body.restored, true);
        const legacyResult = startup.body.bots.find((entry: any) => entry.botId === "bot-legacy");
        const newResult = startup.body.bots.find((entry: any) => entry.botId === "bot-new");
        assert.equal(legacyResult.body.restored, true);
        assert.equal(newResult.body.restored, false);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_LEGACY).length >= 1, "legacy polling restored");
        assert.equal(enconvo.kv["zalo_bot:state"], legacyStateBefore);

        // Disconnecting the new bot leaves legacy data untouched; legacy is the only bot again.
        await harness.call({ action: "disconnect", botId: "bot-new" });
        assert.equal(enconvo.kv["zalo_bot:state"], legacyStateBefore);
        assert.equal(enconvo.preferences["zalo_bot|zalo_bot"]!.bot_token, legacyPreferenceBefore);
        const afterDisconnect = await harness.call({ action: "status" });
        assert.equal(afterDisconnect.status, 200);
        assert.equal(afterDisconnect.body.bot.id, "bot-legacy");
        await harness.stop();

        second = await startMultiHarness({ fake, enconvo, dataDir });
        const legacyRestarted = await second.call({ action: "status", botId: "bot-legacy" });
        assert.equal(legacyRestarted.body.owner.userId, "owner-legacy");
    } finally {
        if (second) await second.stop().catch(() => {});
        await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("failed token update preserves the old token, leaves other bots untouched and survives restart", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_A_NEXT, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.MultiB" });
    fake.addBot({ token: TOKEN_C, botId: BOT_C, accountName: "bot.MultiC" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-multi-token-update-"));
    const first = await startMultiHarness({ fake, enconvo, dataDir });
    let second: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    let third: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    try {
        assert.equal((await first.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
        assert.equal((await first.call({ action: "token", botId: BOT_B, token: TOKEN_B })).status, 200);
        const commandPreferences = () => enconvo.preferences["zalo_bot|zalo_bot"]!;
        const prefKeyA = botTokenKey(BOT_A);
        const prefKeyB = botTokenKey(BOT_B);
        const prefKeyC = botTokenKey(BOT_C);
        const preferenceB = commandPreferences()[prefKeyB];
        assert.equal((await first.call({ action: "polling/start", botId: BOT_A })).status, 200);
        assert.equal((await first.call({ action: "polling/start", botId: BOT_B })).status, 200);
        await waitFor(
            () => fake.callsFor("getUpdates", TOKEN_A).length >= 1 && fake.callsFor("getUpdates", TOKEN_B).length >= 1,
            "both bots polling before update",
        );
        const updatesABeforeFailure = fake.callsFor("getUpdates", TOKEN_A).length;
        const updatesBBeforeFailure = fake.callsFor("getUpdates", TOKEN_B).length;

        enconvo.afterUpdatePreference = (params) => {
            if (params.keys.includes(prefKeyA) && params.value === TOKEN_A_NEXT) {
                enconvo.decryptFaults.push("wrong");
                enconvo.afterUpdatePreference = null;
            }
        };
        const failedUpdate = await first.call({ action: "token", botId: BOT_A, token: TOKEN_A_NEXT });
        assert.equal(failedUpdate.status, 500);
        assert.equal(failedUpdate.body.error, "protected_token_storage_verification_failed");
        assert.equal(JSON.stringify(failedUpdate.body).includes(TOKEN_A_NEXT), false);
        assert.equal(JSON.stringify(first.logs).includes(TOKEN_A), false);
        assert.equal(JSON.stringify(first.logs).includes(TOKEN_A_NEXT), false);
        assert.equal(JSON.stringify(enconvo.preferences).includes(TOKEN_A), false);
        assert.equal(JSON.stringify(enconvo.preferences).includes(TOKEN_A_NEXT), false);
        const rawA = commandPreferences()[prefKeyA];
        assert.equal(typeof rawA, "string");
        assert.equal(await enconvo.EncryptUtils.decrypt(String(rawA)), TOKEN_A);
        assert.equal(commandPreferences()[prefKeyB], preferenceB);
        const statusA = await first.call({ action: "status", botId: BOT_A });
        assert.equal(statusA.status, 200);
        assert.equal(statusA.body.tokenConfigured, true);
        assert.equal(statusA.body.polling.running, true);
        const statusB = await first.call({ action: "status", botId: BOT_B });
        assert.equal(statusB.status, 200);
        assert.equal(statusB.body.tokenConfigured, true);
        assert.equal(statusB.body.polling.running, true);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_A).length > updatesABeforeFailure, "bot A keeps polling with old token");
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_B).length > updatesBBeforeFailure, "bot B keeps polling");
        assert.equal(fake.callsFor("getUpdates", TOKEN_A_NEXT).length, 0);

        enconvo.afterUpdatePreference = (params) => {
            if (params.keys.includes(prefKeyC) && params.value === TOKEN_C) {
                enconvo.decryptFaults.push("throw");
                enconvo.afterUpdatePreference = null;
            }
        };
        const failedAdd = await first.call({ action: "token", botId: BOT_C, token: TOKEN_C });
        assert.equal(failedAdd.status, 500);
        assert.equal(failedAdd.body.error, "protected_token_storage_verification_failed");
        assert.equal(commandPreferences()[prefKeyC], undefined);
        assert.equal((await first.call({ action: "status", botId: BOT_C })).status, 404);
        assert.equal((await first.call({ action: "status", botId: BOT_B })).body.tokenConfigured, true);
        enconvo.afterUpdatePreference = null;

        await first.stop();
        second = await startMultiHarness({ fake, enconvo, dataDir });
        const restartedStatusA = await second.call({ action: "status", botId: BOT_A });
        assert.equal(restartedStatusA.status, 200);
        assert.equal(restartedStatusA.body.tokenConfigured, true);
        const updatesABeforeRestore = fake.callsFor("getUpdates", TOKEN_A).length;
        const startup = await second.startup();
        assert.equal(startup.status, 200);
        const restoredA = startup.body.bots.find((entry: any) => entry.botId === BOT_A);
        assert.equal(restoredA.body.restored, true);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_A).length > updatesABeforeRestore, "old token restored after restart");
        assert.equal(fake.callsFor("getUpdates", TOKEN_A_NEXT).length, 0);
        const restartedStatusB = await second.call({ action: "status", botId: BOT_B });
        assert.equal(restartedStatusB.status, 200);
        assert.equal(restartedStatusB.body.tokenConfigured, true);

        const updated = await second.call({ action: "token", botId: BOT_A, token: TOKEN_A_NEXT });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.tokenConfigured, true);
        assert.equal(
            await enconvo.EncryptUtils.decrypt(String(commandPreferences()[prefKeyA])),
            TOKEN_A_NEXT,
        );
        assert.equal(commandPreferences()[prefKeyB], preferenceB);
        assert.equal((await second.call({ action: "polling/start", botId: BOT_A })).status, 200);
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_A_NEXT).length >= 1, "new token used for polling");
        await second.stop();
        second = null;

        third = await startMultiHarness({ fake, enconvo, dataDir });
        const finalStatusA = await third.call({ action: "status", botId: BOT_A });
        assert.equal(finalStatusA.status, 200);
        assert.equal(finalStatusA.body.tokenConfigured, true);
        assert.equal(
            await enconvo.EncryptUtils.decrypt(String(commandPreferences()[prefKeyA])),
            TOKEN_A_NEXT,
        );
        assert.equal((await third.call({ action: "status", botId: BOT_B })).body.tokenConfigured, true);
    } finally {
        if (third) await third.stop().catch(() => {});
        if (second) await second.stop().catch(() => {});
        await first.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("failed token write and rollback with failed cleanup block use until verified token is entered again", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_A_NEXT, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.MultiB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-multi-token-double-failure-"));
    const first = await startMultiHarness({ fake, enconvo, dataDir });
    let second: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    try {
        assert.equal((await first.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
        assert.equal((await first.call({ action: "token", botId: BOT_B, token: TOKEN_B })).status, 200);
        assert.equal((await first.call({ action: "polling/start", botId: BOT_A })).status, 200);
        assert.equal((await first.call({ action: "polling/start", botId: BOT_B })).status, 200);
        await waitFor(
            () => fake.callsFor("getUpdates", TOKEN_A).length >= 1 && fake.callsFor("getUpdates", TOKEN_B).length >= 1,
            "both bots polling before double failure",
        );
        const commandPreferences = () => enconvo.preferences["zalo_bot|zalo_bot"]!;
        const prefKeyA = botTokenKey(BOT_A);
        const prefKeyB = botTokenKey(BOT_B);
        const preferenceB = commandPreferences()[prefKeyB];
        let restoreAttempted = false;
        enconvo.afterUpdatePreference = (params) => {
            if (params.keys.includes(prefKeyA) && params.value === TOKEN_A_NEXT) {
                enconvo.decryptFaults.push("throw");
                enconvo.afterUpdatePreference = null;
                restoreAttempted = true;
            }
        };
        enconvo.updatePreferenceFailure = (params) =>
            restoreAttempted && params.keys.includes(prefKeyA) && params.value === TOKEN_A;
        enconvo.removePreferenceKeysFailure = (params) => params.keys.includes(prefKeyA);

        const failedUpdate = await first.call({ action: "token", botId: BOT_A, token: TOKEN_A_NEXT });
        assert.equal(failedUpdate.status, 500);
        assert.equal(failedUpdate.body.error, "protected_token_restore_failed_cleanup_failed");
        assert.equal(JSON.stringify(failedUpdate.body).includes(TOKEN_A_NEXT), false);
        assert.equal(JSON.stringify(first.logs).includes(TOKEN_A_NEXT), false);
        assert.equal(JSON.stringify(first.logs).includes(TOKEN_A), false);
        const rawA = commandPreferences()[prefKeyA];
        assert.equal(typeof rawA, "string");
        assert.equal(await enconvo.EncryptUtils.decrypt(String(rawA)), TOKEN_A_NEXT);
        assert.equal(commandPreferences()[prefKeyB], preferenceB);

        const updatesNextAfterFailure = fake.callsFor("getUpdates", TOKEN_A_NEXT).length;
        await new Promise((resolve) => setTimeout(resolve, 80));
        assert.equal(fake.callsFor("getUpdates", TOKEN_A_NEXT).length, updatesNextAfterFailure);
        const statusA = await first.call({ action: "status", botId: BOT_A });
        assert.equal(statusA.status, 200);
        assert.equal(statusA.body.tokenConfigured, false);
        assert.equal(statusA.body.polling.running, false);
        const manualStartA = await first.call({ action: "polling/start", botId: BOT_A });
        assert.equal(manualStartA.status, 409);
        assert.equal(manualStartA.body.error, "token_not_configured");
        const statusB = await first.call({ action: "status", botId: BOT_B });
        assert.equal(statusB.status, 200);
        assert.equal(statusB.body.tokenConfigured, true);
        assert.equal(statusB.body.polling.running, true);
        const updatesBBefore = fake.callsFor("getUpdates", TOKEN_B).length;
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_B).length > updatesBBefore, "bot B keeps polling");

        await first.stop();
        second = await startMultiHarness({ fake, enconvo, dataDir });
        const restartedStatusA = await second.call({ action: "status", botId: BOT_A });
        assert.equal(restartedStatusA.status, 200);
        assert.equal(restartedStatusA.body.tokenConfigured, false);
        const startup = await second.startup();
        assert.equal(startup.status, 409);
        const restoredA = startup.body.bots.find((entry: any) => entry.botId === BOT_A);
        const restoredB = startup.body.bots.find((entry: any) => entry.botId === BOT_B);
        assert.equal(restoredA.status, 409);
        assert.equal(restoredA.body.error, "token_not_configured");
        assert.equal(restoredA.body.restored, false);
        assert.equal(restoredB.status, 200);
        assert.equal(restoredB.body.restored, true);
        await waitFor(
            () => fake.callsFor("getUpdates", TOKEN_B).length > updatesBBefore,
            "bot B restored without bot A",
        );
        assert.equal(fake.callsFor("getUpdates", TOKEN_A_NEXT).length, 0);
        assert.equal((await second.call({ action: "polling/start", botId: BOT_A })).status, 409);

        enconvo.updatePreferenceFailure = null;
        enconvo.removePreferenceKeysFailure = null;
        const badRecovery = await second.call({ action: "token", botId: BOT_A, token: "secret-bad-recovery-token" });
        assert.equal(badRecovery.status, 502);
        assert.equal((await second.call({ action: "status", botId: BOT_A })).body.tokenConfigured, false);
        assert.equal((await second.call({ action: "polling/start", botId: BOT_A })).status, 409);

        const recovered = await second.call({ action: "token", botId: BOT_A, token: TOKEN_A_NEXT });
        assert.equal(recovered.status, 200);
        assert.equal(recovered.body.tokenConfigured, true);
        assert.equal(commandPreferences()[prefKeyB], preferenceB);
        assert.equal(
            await enconvo.EncryptUtils.decrypt(String(commandPreferences()[prefKeyA])),
            TOKEN_A_NEXT,
        );
        assert.equal(JSON.stringify(enconvo.kv).includes(TOKEN_A_NEXT), false);
        assert.equal(JSON.stringify(second.logs).includes(TOKEN_A_NEXT), false);
        assert.equal((await second.call({ action: "status", botId: BOT_B })).body.polling.running, true);
        const recoveredStart = await second.call({ action: "polling/start", botId: BOT_A });
        assert.equal(recoveredStart.status, 200);
        assert.equal(recoveredStart.body.polling.running, true);
        await waitFor(
            () => fake.callsFor("getUpdates", TOKEN_A_NEXT).length >= 1,
            "recovered token starts polling",
        );
    } finally {
        if (second) await second.stop().catch(() => {});
        await first.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("failed rollback verification with failed cleanup keeps legacy bot blocked while a new bot stays healthy", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_A_NEXT, botId: BOT_A, accountName: "bot.MultiA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.MultiB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-multi-legacy-rollback-failure-"));
    const first = await startMultiHarness({ fake, enconvo, dataDir });
    let second: Awaited<ReturnType<typeof startMultiHarness>> | null = null;
    try {
        assert.equal((await first.call({ action: "token", token: TOKEN_A })).status, 200);
        assert.equal((await first.call({ action: "token", botId: BOT_B, token: TOKEN_B })).status, 200);
        assert.equal((await first.call({ action: "polling/start", botId: BOT_A })).status, 200);
        assert.equal((await first.call({ action: "polling/start", botId: BOT_B })).status, 200);
        await waitFor(
            () => fake.callsFor("getUpdates", TOKEN_A).length >= 1 && fake.callsFor("getUpdates", TOKEN_B).length >= 1,
            "legacy and new bots polling before failure",
        );
        const commandPreferences = () => enconvo.preferences["zalo_bot|zalo_bot"]!;
        const prefKeyB = botTokenKey(BOT_B);
        const preferenceB = commandPreferences()[prefKeyB];
        enconvo.afterUpdatePreference = (params) => {
            if (params.keys.includes("bot_token") && params.value === TOKEN_A_NEXT) {
                enconvo.decryptFaults.push("wrong", "wrong", "wrong", "wrong");
                enconvo.afterUpdatePreference = null;
            }
        };
        enconvo.removePreferenceKeysFailure = (params) => params.keys.includes("bot_token");

        const failedUpdate = await first.call({ action: "token", botId: BOT_A, token: TOKEN_A_NEXT });
        assert.equal(failedUpdate.status, 500);
        assert.equal(failedUpdate.body.error, "protected_token_restore_verification_failed_cleanup_failed");
        assert.equal(JSON.stringify(failedUpdate.body).includes(TOKEN_A_NEXT), false);
        assert.equal(JSON.stringify(first.logs).includes(TOKEN_A_NEXT), false);
        const rawLegacy = commandPreferences().bot_token;
        assert.equal(typeof rawLegacy, "string");
        assert.equal(await enconvo.EncryptUtils.decrypt(String(rawLegacy)), TOKEN_A);

        const statusA = await first.call({ action: "status", botId: BOT_A });
        assert.equal(statusA.status, 200);
        assert.equal(statusA.body.tokenConfigured, false);
        assert.equal(statusA.body.bot.id, BOT_A);
        assert.equal(statusA.body.polling.running, false);
        assert.equal((await first.call({ action: "polling/start", botId: BOT_A })).status, 409);
        const statusB = await first.call({ action: "status", botId: BOT_B });
        assert.equal(statusB.body.tokenConfigured, true);
        assert.equal(statusB.body.polling.running, true);
        assert.equal(commandPreferences()[prefKeyB], preferenceB);
        const updatesBBefore = fake.callsFor("getUpdates", TOKEN_B).length;
        await waitFor(() => fake.callsFor("getUpdates", TOKEN_B).length > updatesBBefore, "new bot keeps polling");

        await first.stop();
        second = await startMultiHarness({ fake, enconvo, dataDir });
        const startup = await second.startup();
        assert.equal(startup.status, 409);
        const restoredA = startup.body.bots.find((entry: any) => entry.botId === BOT_A);
        const restoredB = startup.body.bots.find((entry: any) => entry.botId === BOT_B);
        assert.equal(restoredA.status, 409);
        assert.equal(restoredA.body.error, "token_not_configured");
        assert.equal(restoredA.body.restored, false);
        assert.equal(restoredB.status, 200);
        assert.equal(restoredB.body.restored, true);
        assert.equal(fake.callsFor("getUpdates", TOKEN_A_NEXT).length, 0);

        enconvo.removePreferenceKeysFailure = null;
        const recovered = await second.call({ action: "token", botId: BOT_A, token: TOKEN_A_NEXT });
        assert.equal(recovered.status, 200);
        assert.equal(recovered.body.tokenConfigured, true);
        assert.equal(commandPreferences()[botTokenKey(BOT_B)], preferenceB);
        assert.equal((await second.call({ action: "status", botId: BOT_B })).body.polling.running, true);
        assert.equal((await second.call({ action: "polling/start", botId: BOT_A })).status, 200);
        await waitFor(
            () => fake.callsFor("getUpdates", TOKEN_A_NEXT).length >= 1,
            "legacy bot recovered with new token",
        );
    } finally {
        if (second) await second.stop().catch(() => {});
        await first.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
