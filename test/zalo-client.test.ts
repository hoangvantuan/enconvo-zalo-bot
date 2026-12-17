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
