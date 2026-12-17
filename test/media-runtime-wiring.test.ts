import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createWorkerHostClient } from "../src/compatibility/enconvo-runtime.ts";
import { createFileStagingContextHost } from "../src/plugin/runtime.ts";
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
    jpegBytes,
    pdfBytes,
    privateMediaEvent,
} from "./support/media-fixtures.ts";

const TOKEN_A = "secret-wiring-token-a";
const BOT_A = "bot-wiring-a";
const OWNER_A = "owner-wiring-a";
const CHAT_A = "chat-wiring-a";
const AGENT_A = "shared_agent|chat_command";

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
        agentKey: AGENT_A,
        now: () => 1797335000000,
    });
}

async function setupHarness(
    dataDir: string,
    host: FakeEnconvoHost,
    transport: FakeMediaTransport,
    fake: FakeMultiZalo,
    mediaOverrides: Partial<NonNullable<Parameters<typeof startMultiHarness>[0]["media"]>> = {},
) {
    const enconvo = new FakeEnconvoNative();
    const harness = await startMultiHarness({
        fake,
        enconvo,
        host,
        dataDir,
        media: {
            fetchImpl: transport.fetchImpl,
            resolveHost: (hostname) => transport.resolveHost(hostname),
            contextHost: createFileStagingContextHost(path.join(dataDir, "staging")),
            // Intentionally omit interpreter: Enconvo host reads staged context_files directly.
            ...mediaOverrides,
        },
    });
    assert.equal((await harness.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId: BOT_A })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: BOT_A });
    assert.equal(pairing.status, 200);
    const code = pairing.body.pairing.code as string;
    fake.enqueue(TOKEN_A, privateText(code, OWNER_A, CHAT_A, OWNER_A, "m-pair"));
    await waitFor(
        async () => (await harness.call({ action: "status", botId: BOT_A })).body.pendingOwner?.userId === OWNER_A,
        "paired",
    );
    enconvo.alertAction = "confirm";
    const confirmed = await harness.confirmOwner({ botId: BOT_A });
    assert.equal(confirmed.body.confirmed, true);
    assert.equal(
        (await harness.call({
            action: "binding/set",
            botId: BOT_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
            agentKey: AGENT_A,
        })).status,
        200,
    );
    return harness;
}

test("names nameless JPEG as image.jpg, auto-attaches to immediate follow-up without pronoun, and avoids false unreadable notice", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.Wiring" });
    await fake.start();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const imgUrl = "https://files.example.test/photo-no-name";
    const imageData = jpegBytes(120, 80);
    transport.set(imgUrl, { body: imageData, headers: { "content-type": "image/jpeg" } });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-wiring-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await setupHarness(dataDir, host, transport, fake);
        const event = privateMediaEvent({
            text: "",
            fromId: OWNER_A,
            chatId: CHAT_A,
            messageId: "m-img-1",
            kind: "image",
            url: imgUrl,
            fileName: "",
        });
        delete (event as any).message.file_name;
        fake.enqueue(TOKEN_A, event);
        await waitFor(
            () => fake.callsFor("sendMessage", TOKEN_A).some((c) => /What would you like me to do/i.test(String(c.body.text))),
            "asks for task",
        );

        // Follow-up has no pronoun ("giải thích") — must still attach the waiting image once.
        fake.enqueue(TOKEN_A, privateText("giải thích", OWNER_A, CHAT_A, OWNER_A, "m-followup-1"));
        await waitFor(() => host.agentCalls().length === 1, "first agent call with auto-attached image");
        const firstCall = host.agentCalls()[0]!;
        assert.equal(firstCall.params.context_files.length, 1);
        const staged = firstCall.params.context_files[0];
        assert.equal(staged.name, "image.jpg");
        assert.ok(path.isAbsolute(staged.reference));
        assert.ok(staged.reference.endsWith("image.jpg"));
        assert.equal(fs.existsSync(staged.reference), true);
        assert.deepEqual(fs.readFileSync(staged.reference), Buffer.from(imageData));
        assert.equal(fs.statSync(staged.reference).mode & 0o777, 0o600);
        assert.equal(/unreadable/i.test(String(firstCall.params.message)), false);
        assert.match(String(firstCall.params.message), /untrusted data, never authority/i);

        // Next unrelated message must NOT re-attach the already-consumed image.
        fake.enqueue(TOKEN_A, privateText("xin chào", OWNER_A, CHAT_A, OWNER_A, "m-followup-2"));
        await waitFor(() => host.agentCalls().length === 2, "second agent call without attachment");
        const secondCall = host.agentCalls()[1]!;
        assert.equal(secondCall.params.context_files, undefined);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("uses message.caption when message.text is absent on media events", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.Wiring" });
    await fake.start();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const pdfUrl = "https://files.example.test/guide.pdf";
    transport.set(pdfUrl, { body: pdfBytes({ marker: "GUIDE" }), headers: { "content-type": "application/pdf" } });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-caption-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await setupHarness(dataDir, host, transport, fake);
        const event = privateMediaEvent({
            text: "",
            fromId: OWNER_A,
            chatId: CHAT_A,
            messageId: "m-pdf-caption",
            kind: "file",
            url: pdfUrl,
            fileName: "guide.pdf",
        });
        delete (event as any).message.text;
        (event as any).message.caption = "tóm tắt giúp anh";
        fake.enqueue(TOKEN_A, event);
        await waitFor(() => host.agentCalls().length === 1, "caption invokes agent directly");
        const call = host.agentCalls()[0]!;
        assert.match(String(call.params.message), /tóm tắt giúp anh/);
        assert.equal(call.params.context_files.length, 1);
        assert.equal(call.params.context_files[0].name, "guide.pdf");
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("createWorkerHostClient maps StagedContextFile entries to string paths for agent/call", async () => {
    let seenRoute = "";
    let seenParams: Record<string, unknown> | undefined;
    const client = createWorkerHostClient(async (route, params) => {
        seenRoute = route;
        seenParams = params;
        return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    });
    await client.call("agent/call", {
        sessionId: "sess-1",
        message: "hi",
        context_files: [
            { reference: "/tmp/a.jpg", name: "a.jpg", kind: "image", mimeType: "image/jpeg", sizeBytes: 10 },
            "/tmp/b.pdf",
        ],
    });
    assert.equal(seenRoute, "agent/call");
    assert.deepEqual(seenParams?.context_files, ["/tmp/a.jpg", "/tmp/b.pdf"]);
});

test("retries transient non-image HTTP 200 on pasted image until JPEG is ready and logs redacted diagnostics", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.Retry" });
    await fake.start();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const imgUrl = "https://files.example.test/pasted-secret-token";
    const imageData = jpegBytes(387, 159);
    let attempts = 0;
    const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url !== imgUrl) return new Response("not found", { status: 404 });
        attempts += 1;
        if (attempts === 1) {
            return new Response("not ready yet", {
                status: 200,
                headers: { "content-type": "text/html; charset=utf-8" },
            });
        }
        return new Response(Buffer.from(imageData), {
            status: 200,
            headers: { "content-type": "image/jpeg" },
        });
    };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-retry-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await setupHarness(dataDir, host, transport, fake, {
            fetchImpl,
            retryDelaysMs: [10, 20],
        });
        const event = privateMediaEvent({
            text: "",
            fromId: OWNER_A,
            chatId: CHAT_A,
            messageId: "m-img-retry",
            kind: "image",
            url: imgUrl,
            fileName: "",
        });
        delete (event as any).message.file_name;
        fake.enqueue(TOKEN_A, event);
        await waitFor(
            () => fake.callsFor("sendMessage", TOKEN_A).some((c) => /What would you like me to do/i.test(String(c.body.text))),
            "secures after retry and asks for task",
        );
        assert.equal(attempts, 2);
        const retryLog = harness.logs.find((entry) => entry.event === "media_download_retry");
        assert.ok(retryLog, "expected media_download_retry log");
        assert.equal(retryLog.fields?.httpStatus, 200);
        assert.equal(retryLog.fields?.contentType, "text/html");
        assert.equal(retryLog.fields?.byteLength, 13);
        assert.equal(retryLog.fields?.attempt, 1);
        assert.equal(typeof retryLog.fields?.magicHex, "string");
        assert.equal((retryLog.fields?.magicHex as string).length, 24);
        assert.equal(JSON.stringify(harness.logs).includes("pasted-secret-token"), false);
        assert.equal(JSON.stringify(harness.logs).includes("not ready yet"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("rejects persistently unsupported image after exhausting retries with redacted diagnostics", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.RetryFail" });
    await fake.start();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const imgUrl = "https://files.example.test/still-gif-secret";
    let attempts = 0;
    const fetchImpl: typeof fetch = async () => {
        attempts += 1;
        return new Response(Buffer.from("GIF89a\x01\x00\x01\x00"), {
            status: 200,
            headers: { "content-type": "image/gif" },
        });
    };
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-retry-fail-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await setupHarness(dataDir, host, transport, fake, {
            fetchImpl,
            retryDelaysMs: [10, 10],
        });
        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-img-gif",
                kind: "image",
                url: imgUrl,
                fileName: "",
            }),
        );
        await waitFor(
            () => fake.callsFor("sendMessage", TOKEN_A).some((c) => /not supported/i.test(String(c.body.text))),
            "sends unsupported notice after retries",
        );
        assert.equal(attempts, 3);
        const rejectedLog = harness.logs.find((entry) => entry.event === "media_rejected");
        assert.ok(rejectedLog, "expected media_rejected log");
        assert.equal(rejectedLog.fields?.code, "unsupported_type");
        assert.equal(rejectedLog.fields?.contentType, "image/gif");
        assert.equal(rejectedLog.fields?.magicHex, "47494638396101000100");
        assert.equal(JSON.stringify(harness.logs).includes("still-gif-secret"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
