import assert from "node:assert/strict";
import { test } from "node:test";

import { ZaloApiError, ZaloBotApi } from "../src/pairing/zalo-client.ts";

function fakeFetch(status: number, body: unknown): typeof fetch {
    return (async () =>
        new Response(JSON.stringify(body), {
            status,
            headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;
}

test("getWebhookInfo treats HTTP 200 API error_code 404 (Not Found) as no webhook configured", async () => {
    const api = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: fakeFetch(200, { ok: false, description: "Not Found", error_code: 404 }),
    });
    const info = await api.getWebhookInfo("123:secret");
    assert.deepEqual(info, { url: "", updatedAt: null });
});

test("getWebhookInfo still throws on other API errors and non-2xx HTTP status", async () => {
    const unauthorized = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: fakeFetch(200, { ok: false, description: "Unauthorized", error_code: 401 }),
    });
    await assert.rejects(
        () => unauthorized.getWebhookInfo("123:secret"),
        (err: unknown) => err instanceof ZaloApiError && err.code === "api_error" && err.errorCode === 401,
    );

    const httpNotFound = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: fakeFetch(404, { ok: false, description: "Not Found", error_code: 404 }),
    });
    await assert.rejects(
        () => httpNotFound.getWebhookInfo("123:secret"),
        (err: unknown) => err instanceof ZaloApiError && err.code === "http_error",
    );
});

test("getUpdates treats HTTP 200 API error_code 408 (Request timeout) as empty poll", async () => {
    const api = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: fakeFetch(200, { ok: false, description: "Request timeout", error_code: 408 }),
    });
    const result = await api.getUpdates("123:secret", 1);
    assert.equal(result, null);
});

test("getUpdates still throws on other API errors and HTTP 408", async () => {
    const rateLimited = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: fakeFetch(200, { ok: false, description: "Too Many Requests", error_code: 429 }),
    });
    await assert.rejects(
        () => rateLimited.getUpdates("123:secret", 1),
        (err: unknown) => err instanceof ZaloApiError && err.code === "api_error" && err.errorCode === 429,
    );

    const httpTimeout = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: fakeFetch(408, { ok: false, description: "Request timeout", error_code: 408 }),
    });
    await assert.rejects(
        () => httpTimeout.getUpdates("123:secret", 1),
        (err: unknown) => err instanceof ZaloApiError && err.code === "http_error",
    );
});

test("sendMessage sends parse_mode markdown by default and omits it when null", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl: typeof fetch = (async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(JSON.stringify({ ok: true, result: { message_id: "m1" } }), {
            status: 200,
            headers: { "content-type": "application/json" },
        });
    }) as typeof fetch;
    const api = new ZaloBotApi({ baseUrl: "https://bot-api.example.test", fetchImpl });
    await api.sendMessage("123:secret", "chat-1", "**hello**");
    await api.sendMessage("123:secret", "chat-1", "plain", null);
    assert.deepEqual(bodies, [
        { chat_id: "chat-1", text: "**hello**", parse_mode: "markdown" },
        { chat_id: "chat-1", text: "plain" },
    ]);
});

test("sendMessage falls back to plain text on parse_mode error but not on unrelated errors", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    const apiFallback = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: (async (_url: unknown, init?: RequestInit) => {
            bodies.push(JSON.parse(String(init?.body ?? "{}")));
            attempt += 1;
            if (attempt === 1) {
                return new Response(
                    JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: invalid parse_mode" }),
                    { status: 200, headers: { "content-type": "application/json" } },
                );
            }
            return new Response(JSON.stringify({ ok: true, result: { message_id: "m2" } }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        }) as typeof fetch,
    });
    const res = await apiFallback.sendMessage("123:secret", "chat-1", "**broken");
    assert.deepEqual(res, { message_id: "m2" });
    assert.deepEqual(bodies, [
        { chat_id: "chat-1", text: "**broken", parse_mode: "markdown" },
        { chat_id: "chat-1", text: "**broken" },
    ]);

    let rateCalls = 0;
    const apiRate = new ZaloBotApi({
        baseUrl: "https://bot-api.example.test",
        fetchImpl: (async () => {
            rateCalls += 1;
            return new Response(
                JSON.stringify({ ok: false, error_code: 429, description: "Too Many Requests" }),
                { status: 200, headers: { "content-type": "application/json" } },
            );
        }) as typeof fetch,
    });
    await assert.rejects(() => apiRate.sendMessage("123:secret", "chat-1", "**hi**"));
    assert.equal(rateCalls, 1);
});
