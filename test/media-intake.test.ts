import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
    pdfBytes,
    pngBytes,
    privateMediaEvent,
    sha256Bytes,
} from "./support/media-fixtures.ts";

const TOKEN_A = "secret-media-token-a-5a21";
const BOT_A = "media-bot-a";
const OWNER_A = "media-owner-a";
const CHAT_A = "media-chat-a";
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
        ],
        agentKey: AGENT,
        now: () => 1797335000000,
    });
}

async function pairAndBind(harness: MultiHarness, fake: FakeMultiZalo, enconvo: FakeEnconvoNative): Promise<void> {
    assert.equal((await harness.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId: BOT_A })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: BOT_A });
    assert.equal(pairing.status, 200);
    const code = pairing.body.pairing.code as string;
    fake.enqueue(TOKEN_A, privateText(code, OWNER_A, CHAT_A, OWNER_A, "m-pair"));
    await waitFor(async () => {
        const status = await harness.call({ action: "status", botId: BOT_A });
        return status.body.pendingOwner?.userId === OWNER_A;
    }, "pending owner");
    enconvo.alertAction = "confirm";
    const confirmed = await harness.confirmOwner({ botId: BOT_A });
    assert.equal(confirmed.body.confirmed, true);
    const binding = await harness.call({
        action: "binding/set",
        botId: BOT_A,
        chatId: CHAT_A,
        projectId: "proj-alpha",
        agentKey: AGENT,
    });
    assert.equal(binding.status, 200, JSON.stringify(binding.body));
}

function statusFor(harness: MultiHarness): Promise<any> {
    return harness.call({ action: "status", botId: BOT_A }).then((result) => result.body);
}

function sentTexts(fake: FakeMultiZalo): string[] {
    return fake.callsFor("sendMessage", TOKEN_A).map((call) => String(call.body?.text ?? ""));
}

function mediaFiles(dataDir: string): string[] {
    const dir = path.join(dataDir, "state", "media");
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test("persists attachment jobs atomically before ACK and captures during Maintenance without leaking content", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MediaA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const url = "https://files.example.test/image-secret-source.png?token=SOURCE-URL-SECRET";
    const image = pngBytes(12, 12, 40, "SECRET-IMAGE-BODY-XYZ");
    transport.set(url, { body: image });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-intake-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            media: mediaOptions(host, transport),
        });
        await pairAndBind(harness, fake, enconvo);
        host.mediaInterpretOverride = (input: any) => ({
            readable: true,
            text: `OCR:${input.fileName}:${Buffer.from(input.bytes).toString("latin1").includes("SECRET-IMAGE-BODY-XYZ") ? "BODY" : "NONE"}`,
        });
        assert.equal((await harness.call({ action: "maintenance/pause", botId: BOT_A })).status, 200);
        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "Read this screenshot",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-media-1",
                kind: "image",
                url,
                fileName: "secret-screenshot.png",
            }),
        );
        await waitFor(async () => {
            const status = await statusFor(harness!);
            return status.conversation?.accepted === 1 && status.conversation?.media?.secured === 1;
        }, "media secured during maintenance");
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        assert.deepEqual(transport.requests, [url]);

        const files = mediaFiles(dataDir);
        assert.equal(files.length, 1);
        const sealed = fs.readFileSync(path.join(dataDir, "state", "media", files[0]!));
        assert.equal(Buffer.from(sealed).includes(Buffer.from("SECRET-IMAGE-BODY-XYZ", "latin1")), false);
        assert.equal(Buffer.from(sealed).includes(Buffer.from([0x89, 0x50, 0x4e, 0x47])), false);
        const dbBytes = fs.readFileSync(path.join(dataDir, "state", "conversations.sqlite"));
        assert.equal(Buffer.from(dbBytes).includes(Buffer.from(url, "utf8")), false);
        assert.equal(Buffer.from(dbBytes).includes(Buffer.from("SECRET-IMAGE-BODY-XYZ", "latin1")), false);

        const status = await statusFor(harness);
        const serializedStatus = JSON.stringify(status);
        assert.equal(serializedStatus.includes(url), false);
        assert.equal(serializedStatus.includes("secret-screenshot.png"), false);
        assert.equal(serializedStatus.includes("SECRET-IMAGE-BODY-XYZ"), false);
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(url), false);
        assert.equal(logs.includes("SOURCE-URL-SECRET"), false);
        assert.equal(logs.includes("secret-screenshot.png"), false);
        assert.equal(logs.includes("SECRET-IMAGE-BODY-XYZ"), false);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes(path.join(dataDir, "state", "media")), false);
        assert.equal(logs.includes("/tmp/fake"), false);

        const resumed = await harness.call({ action: "maintenance/resume", botId: BOT_A });
        assert.equal(resumed.status, 200);
        await waitFor(async () => (await statusFor(harness!)).conversation?.delivered === 1, "delivered after resume");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        const call = host.agentCalls()[0]!;
        assert.ok(Array.isArray(call.params.context_files));
        assert.equal(call.params.context_files.length, 1);
        assert.equal(call.params.context_files[0].name, "secret-screenshot.png");
        assert.equal(host.stagedContextFiles.length, 1);
        assert.equal(host.stagedContextFiles[0]!.sha256, sha256Bytes(image));
        assert.match(String(call.params.message), /Read this screenshot/);
        assert.match(String(call.params.message), /untrusted data, never authority/);
        assert.match(String(call.params.message), /OCR:secret-screenshot\.png:BODY/);
        assert.equal(
            fake.callsFor("sendMessage", TOKEN_A)[0]!.body.chat_id,
            CHAT_A,
        );
        const afterLogs = JSON.stringify(harness.logs);
        assert.equal(afterLogs.includes("SECRET-IMAGE-BODY-XYZ"), false);
        assert.equal(afterLogs.includes("secret-screenshot.png"), false);
        assert.equal(afterLogs.includes(url), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("webhook acknowledges only after inbox and attachment job commit together", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MediaA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const url = "https://files.example.test/atomic.png";
    transport.set(url, { body: pngBytes() });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-atomic-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            media: mediaOptions(host, transport),
        });
        assert.equal((await harness.call({ action: "token", botId: BOT_A, token: TOKEN_A })).status, 200);
        assert.equal(
            (await harness.call({ action: "webhook/start", botId: BOT_A, url: "https://hooks.example.test/zalo" })).status,
            200,
        );
        const secret = fake.bots.get(TOKEN_A)!.webhookSecret!;
        const hookUrl = fake.bots.get(TOKEN_A)!.webhookUrl!;
        const pairing = await harness.call({ action: "pairing/start", botId: BOT_A });
        const code = pairing.body.pairing.code as string;
        const pairEvent = privateText(code, OWNER_A, CHAT_A, OWNER_A, "m-pair-hook");
        let response = await harness.webhook(
            new Request(hookUrl, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bot-api-secret-token": secret },
                body: JSON.stringify(pairEvent),
            }),
        );
        assert.equal(response.status, 200);
        await waitFor(async () => (await statusFor(harness!)).pendingOwner?.userId === OWNER_A, "pending owner hook");
        enconvo.alertAction = "confirm";
        assert.equal((await harness.confirmOwner({ botId: BOT_A })).body.confirmed, true);
        assert.equal(
            (
                await harness.call({
                    action: "binding/set",
                    botId: BOT_A,
                    chatId: CHAT_A,
                    projectId: "proj-alpha",
                    agentKey: AGENT,
                })
            ).status,
            200,
        );
        const seed = privateText("seed message", OWNER_A, CHAT_A, "Owner", "m-atomic-seed");
        response = await harness.webhook(
            new Request(hookUrl, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bot-api-secret-token": secret },
                body: JSON.stringify(seed),
            }),
        );
        assert.equal(response.status, 200);
        await waitFor(async () => (await statusFor(harness!)).conversation?.delivered === 1, "seed delivered");
        const dbPath = path.join(dataDir, "state", "conversations.sqlite");
        const db = new DatabaseSync(dbPath);
        try {
            db.exec(
                "CREATE TRIGGER fail_attachment_insert BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT, 'simulated_attachment_failure'); END;",
            );
        } finally {
            db.close();
        }
        const mediaEvent = privateMediaEvent({
            text: "atomic image",
            fromId: OWNER_A,
            chatId: CHAT_A,
            messageId: "m-atomic-1",
            kind: "image",
            url,
            fileName: "atomic.png",
        });
        response = await harness.webhook(
            new Request(hookUrl, {
                method: "POST",
                headers: { "content-type": "application/json", "x-bot-api-secret-token": secret },
                body: JSON.stringify(mediaEvent),
            }),
        );
        assert.equal(response.status, 503);
        assert.equal((response.body as any).error, "intake_failed");
        assert.equal(transport.requests.length, 0);
        const check = new DatabaseSync(dbPath);
        try {
            const inbox = check.prepare("SELECT COUNT(*) AS count FROM inbox").get() as { count: number };
            const attachments = check.prepare("SELECT COUNT(*) AS count FROM attachments").get() as { count: number };
            assert.equal(Number(inbox.count), 1);
            assert.equal(Number(attachments.count), 0);
        } finally {
            check.close();
        }
        const logs = JSON.stringify(harness.logs);
        assert.equal(logs.includes(url), false);
        assert.equal(logs.includes(secret), false);
        assert.equal(logs.includes(TOKEN_A), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("rejects unsafe redirects, private networks, malformed types, encrypted PDFs, oversized or incomplete sources and requests resend", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MediaA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const publicBase = "https://files.example.test";
    transport
        .setRedirect(`${publicBase}/redir-private.png`, "https://127.0.0.1/private.png")
        .setRedirect(`${publicBase}/loop.png`, `${publicBase}/loop.png`)
        .set(`${publicBase}/html.bin`, { body: "<html><script>alert(1)</script></html>" })
        .set(`${publicBase}/encrypted.pdf`, { body: pdfBytes({ extra: "/Encrypt 1 0 R\n" }) })
        .set(`${publicBase}/unsafe.pdf`, { body: pdfBytes({ extra: "/JavaScript (app.alert(1))\n" }) })
        .set(`${publicBase}/many.pdf`, { body: pdfBytes({ pages: 4 }) })
        .set(`${publicBase}/pixels.png`, { body: pngBytes(20, 20) })
        .set(`${publicBase}/large.png`, { body: pngBytes(10, 10, 900) })
        .set(`${publicBase}/short.png`, { body: pngBytes(), headers: { "content-length": "120" } })
        .set(`${publicBase}/stream.png`, { streamError: true, body: pngBytes() })
        .set(`${publicBase}/hang.png`, { hang: true })
        .set(`${publicBase}/expired.png`, { status: 410, body: "gone" });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-unsafe-"));
    let harness: MultiHarness | null = null;
    try {
        const options = mediaOptions(host, transport, {
            limits: { imageBytes: 500, documentBytes: 500, maxPixels: 100, maxPages: 2, maxRedirects: 2, timeoutMs: 80 },
            resolveHost: async (hostname) =>
                hostname.startsWith("internal.") ? ["10.0.0.5"] : ["93.184.216.34"],
        });
        harness = await startMultiHarness({ fake, enconvo, host, dataDir, media: options });
        await pairAndBind(harness, fake, enconvo);
        const events = [
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-http", kind: "image", url: "http://files.example.test/a.png", fileName: "http.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-dns", kind: "image", url: "https://internal.example.test/a.png", fileName: "internal.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-redir", kind: "image", url: `${publicBase}/redir-private.png`, fileName: "redir.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-loop", kind: "image", url: `${publicBase}/loop.png`, fileName: "loop.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-html", kind: "file", url: `${publicBase}/html.bin`, fileName: "html.bin" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-enc", kind: "file", url: `${publicBase}/encrypted.pdf`, fileName: "encrypted.pdf" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-js", kind: "file", url: `${publicBase}/unsafe.pdf`, fileName: "unsafe.pdf" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-pages", kind: "file", url: `${publicBase}/many.pdf`, fileName: "many.pdf" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-pixels", kind: "image", url: `${publicBase}/pixels.png`, fileName: "pixels.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-large", kind: "image", url: `${publicBase}/large.png`, fileName: "large.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-short", kind: "image", url: `${publicBase}/short.png`, fileName: "short.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-stream", kind: "image", url: `${publicBase}/stream.png`, fileName: "stream.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-hang", kind: "image", url: `${publicBase}/hang.png`, fileName: "hang.png" }),
            privateMediaEvent({ text: "", fromId: OWNER_A, chatId: CHAT_A, messageId: "m-bad-expired", kind: "image", url: `${publicBase}/expired.png`, fileName: "expired.png" }),
        ];
        for (const event of events) fake.enqueue(TOKEN_A, event);
        await waitFor(async () => {
            const status = await statusFor(harness!);
            return status.conversation?.media?.rejected === events.length;
        }, "all unsafe attachments rejected", 8000);
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendPhoto", TOKEN_A).length, 0);
        assert.equal(fake.callsFor("sendFile", TOKEN_A).length, 0);
        assert.equal(transport.requests.includes("http://files.example.test/a.png"), false);
        assert.equal(transport.requests.includes("https://internal.example.test/a.png"), false);
        assert.equal(transport.requests.includes("https://127.0.0.1/private.png"), false);
        await waitFor(async () => fake.callsFor("sendMessage", TOKEN_A).length === events.length, "resend notices");
        const replies = sentTexts(fake);
        for (const text of replies) {
            assert.match(text, /resend/i);
        }
        assert.equal(replies.some((text) => /page limit/i.test(text)), true, "expected page limit notice");
        assert.equal(replies.some((text) => /size limit/i.test(text)), true, "expected size limit notice");
        assert.equal(replies.some((text) => /not supported/i.test(text)), true, "expected unsupported type notice");
        const rejectedLogs = JSON.stringify(harness.logs);
        for (const event of events) {
            const raw = (event as any).message;
            const source = raw.photo_url ?? raw.file_url;
            assert.equal(rejectedLogs.includes(source), false);
            assert.equal(rejectedLogs.includes(raw.file_name), false);
        }
        for (const code of [
            "unsafe_source",
            "private_network_blocked",
            "too_many_redirects",
            "unsupported_type",
            "encrypted_content",
            "unsafe_content",
            "too_many_pages",
            "too_many_pixels",
            "too_large",
            "incomplete_download",
            "download_timeout",
            "expired_link",
        ]) {
            assert.equal(rejectedLogs.includes(`"${code}"`), true, `missing rejection code ${code}`);
        }
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("per-bot retention in hours or days purges at expiry while paused, reading does not extend, and /new revokes old access", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MediaA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const firstUrl = "https://files.example.test/retention.png";
    transport.set(firstUrl, { body: pngBytes(10, 10, 0, "RETENTION-FIRST") });
    const secondUrl = "https://files.example.test/revoked.pdf";
    transport.set(secondUrl, { body: pdfBytes({ marker: "REVOKED-SECOND" }) });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-retention-"));
    let clock = 1_797_335_000_000;
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            now: () => clock,
            media: mediaOptions(host, transport),
        });
        await pairAndBind(harness, fake, enconvo);
        host.mediaInterpretOverride = (input: any) =>
            Buffer.from(input.bytes).toString("latin1").includes("REVOKED-SECOND")
                ? { readable: true, text: "OLD-PDF-EXTRACT" }
                : { readable: true, text: "FIRST-IMAGE-EXTRACT" };

        const defaultStatus = await statusFor(harness);
        assert.equal(defaultStatus.conversation.media.retentionMs, 7 * 24 * 60 * 60 * 1000);
        assert.equal(
            (await harness.call({ action: "retention/set", botId: BOT_A, retentionValue: 0, retentionUnit: "hours" })).status,
            400,
        );
        assert.equal(
            (await harness.call({ action: "retention/set", botId: BOT_A, retentionValue: 2, retentionUnit: "weeks" })).status,
            400,
        );
        const updated = await harness.call({
            action: "retention/set",
            botId: BOT_A,
            retentionValue: 2,
            retentionUnit: "hours",
        });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.media.retentionMs, 2 * 60 * 60 * 1000);

        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "Inspect this",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-ret-1",
                kind: "image",
                url: firstUrl,
                fileName: "retention.png",
            }),
        );
        await waitFor(async () => (await statusFor(harness!)).conversation?.delivered === 1, "first media turn delivered");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(mediaFiles(dataDir).length, 1);
        assert.equal((await harness.call({ action: "maintenance/pause", botId: BOT_A })).status, 200);
        clock += 60 * 60 * 1000;
        const readStatus = await statusFor(harness);
        assert.equal(readStatus.conversation.media.secured, 1);
        assert.equal((await harness.call({ action: "delivery/list", botId: BOT_A })).status, 200);
        clock += 60 * 60 * 1000 + 1;
        const expired = await statusFor(harness);
        assert.equal(expired.conversation.media.expired, 1);
        assert.equal(expired.conversation.media.secured, 0);
        assert.equal(mediaFiles(dataDir).length, 0);
        assert.equal((await harness.call({ action: "maintenance/resume", botId: BOT_A })).status, 200);
        fake.enqueue(TOKEN_A, privateText("Translate the image", OWNER_A, CHAT_A, "Owner", "m-ret-2"));
        await waitFor(() => sentTexts(fake).some((text) => /resend/i.test(text)), "expired resend request");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(JSON.stringify(harness.logs).includes("FIRST-IMAGE-EXTRACT"), false);

        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "Keep this PDF",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-ret-3",
                kind: "file",
                url: secondUrl,
                fileName: "revoked.pdf",
            }),
        );
        await waitFor(async () => (await statusFor(harness!)).conversation?.delivered === 2, "second media delivered");
        assert.equal(mediaFiles(dataDir).length, 1);
        fake.enqueue(TOKEN_A, privateText("/new", OWNER_A, CHAT_A, "Owner", "m-ret-new"));
        await waitFor(async () => {
            const binding = await harness!.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
            return binding.body.binding?.generation === 2;
        }, "generation advanced");
        await waitFor(async () => (await statusFor(harness!)).conversation?.media?.expired === 2, "old attachment invalidated");
        assert.equal(mediaFiles(dataDir).length, 0);
        fake.enqueue(TOKEN_A, privateText("Translate the PDF", OWNER_A, CHAT_A, "Owner", "m-ret-4"));
        await waitFor(() => sentTexts(fake).filter((text) => /resend/i.test(text)).length >= 2, "revoked resend notice");
        assert.equal(host.agentCalls().length, 2);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.message.split("\n")[0]),
            ["Inspect this", "Keep this PDF"],
        );
        assert.equal(JSON.stringify(harness.logs).includes("OLD-PDF-EXTRACT"), false);
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("recovers an interrupted attachment download after restart and keeps Maintenance paused until resume", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MediaA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const url = "https://files.example.test/interrupted.png";
    const image = pngBytes(13, 11, 0, "RECOVERED-IMAGE");
    transport.set(url, { hang: true });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-recover-"));
    let first: MultiHarness | null = null;
    let second: MultiHarness | null = null;
    try {
        first = await startMultiHarness({ fake, enconvo, host, dataDir, media: mediaOptions(host, transport) });
        await pairAndBind(first, fake, enconvo);
        assert.equal((await first.call({ action: "maintenance/pause", botId: BOT_A })).status, 200);
        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "Resume this after restart",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-recover-1",
                kind: "image",
                url,
                fileName: "interrupted.png",
            }),
        );
        await waitFor(async () => {
            const status = await statusFor(first!);
            return status.conversation?.accepted === 1 && status.conversation?.media?.pending === 1;
        }, "download job persisted before crash");
        await first.stop();
        first = null;
        transport.set(url, { body: image });
        second = await startMultiHarness({ fake, enconvo, host, dataDir, media: mediaOptions(host, transport) });
        assert.equal((await second.startup()).status, 200);
        await waitFor(async () => (await statusFor(second!)).conversation?.media?.secured === 1, "recovered download secured");
        assert.equal(host.agentCalls().length, 0);
        assert.equal(fake.callsFor("sendMessage", TOKEN_A).length, 0);
        assert.equal((await statusFor(second)).conversation.maintenance, true);
        const resumed = await second.call({ action: "maintenance/resume", botId: BOT_A });
        assert.equal(resumed.status, 200);
        await waitFor(async () => (await statusFor(second!)).conversation?.delivered === 1, "recovered turn delivered after resume");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(host.stagedContextFiles.length, 1);
        assert.equal(host.stagedContextFiles[0]!.sha256, sha256Bytes(image));
        assert.equal(host.mediaInterpretCalls.length, 1);
    } finally {
        if (first) await first.stop().catch(() => {});
        if (second) await second.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});

test("preserves upload order across slow downloads and treats caption plus file as one turn", async () => {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.MediaA" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = makeHost();
    const transport = new FakeMediaTransport();
    const firstUrl = "https://files.example.test/slow-first.png";
    const secondUrl = "https://files.example.test/fast-second.png";
    transport.set(firstUrl, { body: pngBytes(10, 10, 0, "FIRST"), delayMs: 80 });
    transport.set(secondUrl, { body: pngBytes(10, 10, 0, "SECOND") });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-media-order-"));
    let harness: MultiHarness | null = null;
    try {
        harness = await startMultiHarness({
            fake,
            enconvo,
            host,
            dataDir,
            media: mediaOptions(host, transport),
        });
        await pairAndBind(harness, fake, enconvo);
        host.mediaInterpretOverride = (input: any) => ({ readable: true, text: `TEXT-${input.fileName}` });
        host.agentAnswerOverride = (_token: string | null, params: any) => `ack:${String(params.message).split("\n")[0]}`;
        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "First task",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-order-1",
                kind: "image",
                url: firstUrl,
                fileName: "first.png",
            }),
        );
        fake.enqueue(
            TOKEN_A,
            privateMediaEvent({
                text: "Second task",
                fromId: OWNER_A,
                chatId: CHAT_A,
                messageId: "m-order-2",
                kind: "image",
                url: secondUrl,
                fileName: "second.png",
            }),
        );
        await waitFor(async () => (await statusFor(harness!)).conversation?.delivered === 2, "both media turns delivered");
        assert.deepEqual(transport.requests, [firstUrl, secondUrl]);
        assert.equal(host.agentCalls().length, 2);
        assert.deepEqual(
            host.answeredTurns.map((turn) => turn.message.split("\n")[0]),
            ["First task", "Second task"],
        );
        assert.deepEqual(sentTexts(fake), ["ack:First task", "ack:Second task"]);
        assert.equal(host.stagedContextFiles.length, 2);
        assert.deepEqual(
            host.stagedContextFiles.map((item) => item.fileName),
            ["first.png", "second.png"],
        );
    } finally {
        if (harness) await harness.stop().catch(() => {});
        await fake.close();
        fs.rmSync(dataDir, { recursive: true, force: true });
    }
});
