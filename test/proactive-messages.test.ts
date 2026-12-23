import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import conversationsRoute from "../src/api/conversations.ts";
import sendRoute from "../src/api/send.ts";
import { setZaloBotPluginRuntime } from "../src/plugin/runtime.ts";
import { FakeEnconvoHost } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    groupText,
    privateText,
    startMultiHarness,
    waitFor,
    type MultiHarness,
} from "./support/test-doubles.ts";
import { pngBytes } from "./support/media-fixtures.ts";

const TOKEN_A = "secret-proactive-token-a-91c4";
const TOKEN_B = "secret-proactive-token-b-77d2";
const BOT_A = "proactive-bot-a";
const BOT_B = "proactive-bot-b";
const OWNER = "proactive-owner";
const PRIVATE_CHAT = "proactive-private-chat";
const GROUP_1 = "proactive-group-chat-1";
const GROUP_2 = "proactive-group-chat-2";
const RAW_IDS = [TOKEN_A, TOKEN_B, PRIVATE_CHAT, GROUP_1, GROUP_2, OWNER];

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
        ],
        agentKey: "shared_agent|chat_command",
        now: () => 1797335000000,
    });
}

type Env = {
    harness: MultiHarness;
    fake: FakeMultiZalo;
    dataDir: string;
    conversations: (params?: Record<string, unknown>) => Promise<{ status: number; body: any }>;
    send: (params: Record<string, unknown>) => Promise<{ status: number; body: any }>;
    groupSay: (chatId: string, text: string) => Promise<void>;
    stop: () => Promise<void>;
};

async function read(response: Response): Promise<{ status: number; body: any }> {
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
}

function assertNoSecrets(value: unknown, extra: string[] = []): void {
    const text = JSON.stringify(value);
    for (const secret of [...RAW_IDS, ...extra]) {
        assert.equal(text.includes(secret), false, `leaked ${secret}`);
    }
}

async function pair(harness: MultiHarness, fake: FakeMultiZalo, enconvo: FakeEnconvoNative, botId: string, token: string) {
    assert.equal((await harness.call({ action: "token", botId, token })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId });
    const code = pairing.body.pairing.code as string;
    fake.enqueue(token, privateText(code, OWNER, PRIVATE_CHAT, "Owner", `m-pair-${botId}`));
    await waitFor(async () => (await harness.call({ action: "status", botId })).body.pendingOwner?.userId === OWNER, "pending owner");
    enconvo.alertAction = "confirm";
    assert.equal((await harness.confirmOwner({ botId })).body.confirmed, true);
}

async function start(options: { twoBots?: boolean; proactiveWaitMs?: number } = {}): Promise<Env> {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A });
    if (options.twoBots) fake.addBot({ token: TOKEN_B, botId: BOT_B });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-proactive-"));
    const harness = await startMultiHarness({
        fake,
        enconvo,
        host: makeHost(),
        dataDir,
        groupsMode: "enabled",
        proactiveWaitMs: options.proactiveWaitMs,
    });
    await pair(harness, fake, enconvo, BOT_A, TOKEN_A);
    if (options.twoBots) await pair(harness, fake, enconvo, BOT_B, TOKEN_B);
    const install = () => setZaloBotPluginRuntime(harness.runtime);
    let counter = 0;
    return {
        harness,
        fake,
        dataDir,
        conversations: async (params = {}) => {
            install();
            return read(await conversationsRoute(new Request("http://enconvo.local/api/zalo_bot/conversations", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(params),
            })));
        },
        send: async (params) => {
            install();
            return read(await sendRoute(new Request("http://enconvo.local/api/zalo_bot/send", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(params),
            })));
        },
        groupSay: async (chatId, text) => {
            counter += 1;
            const before = groupMessages(fake, chatId).length;
            fake.enqueue(TOKEN_A, groupText(text, OWNER, chatId, `m-group-${counter}`));
            await waitFor(() => groupMessages(fake, chatId).length > before, `reply to ${text}`);
        },
        stop: async () => {
            await harness.stop();
            await fake.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        },
    };
}

function groupMessages(fake: FakeMultiZalo, chatId: string): string[] {
    return fake
        .callsFor("sendMessage")
        .filter((call) => String(call.body?.chat_id ?? "") === chatId)
        .map((call) => String(call.body?.text ?? ""));
}

function lastText(fake: FakeMultiZalo, chatId: string): string {
    const all = groupMessages(fake, chatId);
    return all[all.length - 1] ?? "";
}

test("/name labels a Known Group, renames it, refuses a duplicate label, and conversations lists destinations without raw ids", async () => {
    const env = await start();
    try {
        await env.groupSay(GROUP_1, "/name Team A");
        assert.match(lastText(env.fake, GROUP_1), /Team A/);
        await env.groupSay(GROUP_2, "/name team a");
        assert.match(lastText(env.fake, GROUP_2), /already used/i);

        let listed = await env.conversations();
        assert.equal(listed.status, 200);
        assert.deepEqual(listed.body.destinations, [
            { to: "owner", type: "owner" },
            { to: "Team A", type: "group", label: "Team A" },
            { to: null, type: "group", label: "unlabelled" },
        ]);
        assertNoSecrets(listed.body);

        await env.groupSay(GROUP_1, "/name Ops");
        await env.groupSay(GROUP_2, "/name Team A");
        assert.match(lastText(env.fake, GROUP_2), /Team A/);
        listed = await env.conversations();
        assert.deepEqual(
            listed.body.destinations.map((entry: any) => entry.label ?? entry.to).sort(),
            ["Ops", "Team A", "owner"],
        );
    } finally {
        await env.stop();
    }
});

test("Group commands work when the text starts with the bot mention, as Zalo delivers it", async () => {
    // Zalo delivers a Group event only when the owner types @ and picks the bot, and the
    // mention stays in the text as plain "@<bot name> " before the command.
    const env = await start();
    try {
        await env.groupSay(GROUP_1, "@Bot Thử /status");
        await env.groupSay(GROUP_1, "@Bot Thử /name Team A");
        assert.match(lastText(env.fake, GROUP_1), /labelled "Team A"/);
        const listed = await env.conversations();
        assert.deepEqual(listed.body.destinations, [
            { to: "owner", type: "owner" },
            { to: "Team A", type: "group", label: "Team A" },
        ]);
    } finally {
        await env.stop();
    }
});

function writeTemp(dir: string, name: string, bytes: Uint8Array | string): string {
    const file = path.join(dir, name);
    fs.writeFileSync(file, bytes);
    return file;
}

const PDF_BYTES = "%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF\n";

test("sends Markdown text, an image and a PDF to the owner and to a labelled Group, splitting text above 2000 chars", async () => {
    const env = await start();
    try {
        await env.groupSay(GROUP_1, "/name Team A");
        const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-proactive-files-"));
        const image = writeTemp(filesDir, "chart.png", pngBytes());
        const pdf = writeTemp(filesDir, "report.pdf", PDF_BYTES);
        const body = "**Reminder** call the bank";

        const toOwner = await env.send({ to: "owner", text: body });
        assert.equal(toOwner.status, 200);
        assert.equal(toOwner.body.sent, true);
        assert.equal(toOwner.body.to, "owner");
        assert.equal(toOwner.body.parts, 1);
        const ownerCall = env.fake.callsFor("sendMessage").at(-1)!;
        assert.equal(ownerCall.body.chat_id, PRIVATE_CHAT);
        assert.equal(ownerCall.body.text, body);
        assert.equal(ownerCall.body.parse_mode, "markdown");

        const long = "a".repeat(2000) + "b".repeat(10);
        const toGroup = await env.send({ to: "team a", text: long, image });
        assert.equal(toGroup.body.sent, true);
        assert.equal(toGroup.body.to, "Team A");
        assert.equal(toGroup.body.parts, 3);
        assert.deepEqual(groupMessages(env.fake, GROUP_1).slice(-2), ["a".repeat(2000), "b".repeat(10)]);
        const photo = env.fake.callsFor("sendPhoto").at(-1)!;
        assert.equal(photo.body.chat_id, GROUP_1);
        assert.equal(photo.file?.fileName, "chart.png");
        assert.equal(photo.file?.mimeType, "image/png");

        const withPdf = await env.send({ to: "owner", file: pdf });
        assert.equal(withPdf.body.sent, true);
        const fileCall = env.fake.callsFor("sendFile").at(-1)!;
        assert.equal(fileCall.body.chat_id, PRIVATE_CHAT);
        assert.equal(fileCall.file?.fileName, "report.pdf");
        assert.equal(fileCall.file?.mimeType, "application/pdf");

        for (const response of [toOwner, toGroup, withPdf]) assertNoSecrets(response.body, [body, filesDir]);
        const logs = JSON.stringify(env.harness.logs);
        for (const secret of [...RAW_IDS, body, filesDir]) assert.equal(logs.includes(secret), false, `log leaked ${secret}`);
        fs.rmSync(filesDir, { recursive: true, force: true });
    } finally {
        await env.stop();
    }
});

test("refuses unknown, unlabelled and raw-id destinations and bad attachments with a note, sending nothing", async () => {
    const env = await start();
    try {
        await env.groupSay(GROUP_1, "/status");
        const filesDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-proactive-files-"));
        const exe = writeTemp(filesDir, "tool.exe", "MZ");
        const fakeImage = writeTemp(filesDir, "fake.png", "not an image");
        const sendsBefore = env.fake.calls.filter((call) => call.method.startsWith("send")).length;
        const cases: Array<Record<string, unknown>> = [
            { to: "Nowhere", text: "x" },
            { to: "unlabelled", text: "x" },
            { to: GROUP_1, text: "x" },
            { text: "x" },
            { to: "owner" },
            { to: "owner", file: exe },
            { to: "owner", image: fakeImage },
            { to: "owner", file: "relative/report.pdf" },
            { to: "owner", image: fakeImage, file: exe },
        ];
        for (const params of cases) {
            const response = await env.send(params);
            assert.equal(response.body.sent, false, JSON.stringify(params));
            assert.equal(typeof response.body.note, "string", JSON.stringify(params));
            assert.equal(response.body.id, undefined);
            assertNoSecrets(response.body);
        }
        assert.equal(env.fake.calls.filter((call) => call.method.startsWith("send")).length, sendsBefore);
        fs.rmSync(filesDir, { recursive: true, force: true });
    } finally {
        await env.stop();
    }
});

test("requires botId when two bots are configured", async () => {
    const env = await start({ twoBots: true });
    try {
        const sendsBefore = env.fake.calls.filter((call) => call.method.startsWith("send")).length;
        const refused = await env.send({ to: "owner", text: "x" });
        assert.equal(refused.status, 409);
        assert.equal(refused.body.sent, false);
        assert.equal(refused.body.error, "bot_selection_required");
        assert.equal(typeof refused.body.note, "string");
        assert.equal((await env.conversations()).status, 409);
        assert.equal(env.fake.calls.filter((call) => call.method.startsWith("send")).length, sendsBefore);
        const chosen = await env.send({ to: "owner", text: "x", botId: BOT_B });
        assert.equal(chosen.body.sent, true);
        assert.equal(env.fake.callsFor("sendMessage").at(-1)!.token, TOKEN_B);
    } finally {
        await env.stop();
    }
});

test("answers pending with an id when Zalo is slower than the wait, and the id later reports sent", async () => {
    const env = await start({ proactiveWaitMs: 100 });
    try {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => (release = resolve));
        env.fake.sendMessageBehavior = async () => {
            await gate;
            return undefined;
        };
        const pending = await env.send({ to: "owner", text: "slow" });
        assert.equal(pending.body.sent, false);
        assert.equal(pending.body.pending, true);
        assert.match(pending.body.id, /^pm-/);
        assert.equal(typeof pending.body.note, "string");
        assert.equal((await env.send({ id: pending.body.id })).body.pending, true);
        const mixed = await env.send({ id: pending.body.id, to: "owner", text: "again" });
        assert.equal(mixed.body.sent, false);
        assert.equal(typeof mixed.body.note, "string");
        release();
        await waitFor(async () => (await env.send({ id: pending.body.id })).body.sent === true, "pending send confirmed");
        assert.equal(env.fake.callsFor("sendMessage").filter((call) => call.body.text === "slow").length, 1);
        const unknown = await env.send({ id: "pm-unknown" });
        assert.equal(unknown.body.sent, false);
        assert.equal(typeof unknown.body.note, "string");
    } finally {
        await env.stop();
    }
});

test("waits during a Maintenance pause and sends after resume", async () => {
    const env = await start({ proactiveWaitMs: 100 });
    try {
        assert.equal((await env.harness.call({ action: "maintenance/pause", botId: BOT_A })).status, 200);
        const pending = await env.send({ to: "owner", text: "after pause" });
        assert.equal(pending.body.pending, true);
        assert.match(pending.body.note, /Maintenance pause/);
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(env.fake.callsFor("sendMessage").some((call) => call.body.text === "after pause"), false);
        assert.equal((await env.harness.call({ action: "maintenance/resume", botId: BOT_A })).status, 200);
        await waitFor(async () => (await env.send({ id: pending.body.id })).body.sent === true, "sent after resume");
        assert.equal(env.fake.callsFor("sendMessage").filter((call) => call.body.text === "after pause").length, 1);
    } finally {
        await env.stop();
    }
});

test("forgets a Group that Zalo refuses with 410 or 422, reports the error and does not resend", async () => {
    const env = await start();
    try {
        await env.groupSay(GROUP_1, "/name Gone");
        await env.groupSay(GROUP_2, "/name Left");
        env.fake.sendMessageBehavior = ({ body }) => {
            if (body.chat_id === GROUP_1) return { httpStatus: 410, result: { ok: false, error_code: 410, description: "gone" } };
            if (body.chat_id === GROUP_2) return { ok: false, error: "bot not in group", errorCode: 422 };
            return undefined;
        };
        const before = env.fake.callsFor("sendMessage").length;
        for (const label of ["Gone", "Left"]) {
            const response = await env.send({ to: label, text: "ping" });
            assert.equal(response.body.sent, false);
            assert.equal(response.body.error, "group_unavailable");
            assert.equal(typeof response.body.note, "string");
            assertNoSecrets(response.body);
        }
        assert.equal(env.fake.callsFor("sendMessage").length, before + 2);
        assert.deepEqual((await env.conversations()).body.destinations, [{ to: "owner", type: "owner" }]);
        const again = await env.send({ to: "Gone", text: "ping" });
        assert.equal(again.body.sent, false);
        assert.equal(again.body.id, undefined);
        assert.equal(env.fake.callsFor("sendMessage").length, before + 2);
    } finally {
        await env.stop();
    }
});
