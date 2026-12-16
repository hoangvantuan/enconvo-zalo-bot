import type { VerifiedBot } from "./types.ts";

export class ZaloApiError extends Error {
    readonly code: string;
    readonly safeDetail: string;

    constructor(code: string, safeDetail: string) {
        super(`${code}: ${safeDetail}`);
        this.name = "ZaloApiError";
        this.code = code;
        this.safeDetail = safeDetail;
    }
}

export interface ZaloBotApiOptions {
    baseUrl: string;
    fetchImpl?: typeof fetch;
    requestTimeoutMs?: number;
}

/** Official Zalo Bot Platform HTTP adapter. The token stays inside the request URL. */
export class ZaloBotApi {
    private readonly baseUrl: string;
    private readonly fetchImpl: typeof fetch;
    private readonly requestTimeoutMs: number;

    constructor(options: ZaloBotApiOptions) {
        this.baseUrl = options.baseUrl.replace(/\/+$/, "");
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    }

    async getMe(token: string): Promise<VerifiedBot> {
        const result = await this.call(token, "getMe", {}, undefined, this.requestTimeoutMs);
        if (!isRecord(result) || typeof result.id !== "string" || result.id.length === 0) {
            throw new ZaloApiError("invalid_response", "getMe did not return a bot identity");
        }
        return {
            id: result.id,
            accountName: typeof result.account_name === "string" ? result.account_name : "",
            accountType: typeof result.account_type === "string" ? result.account_type : "",
            canJoinGroups: result.can_join_groups === true,
        };
    }

    async getWebhookInfo(token: string, signal?: AbortSignal): Promise<{ url: string }> {
        const result = await this.call(token, "getWebhookInfo", {}, signal, this.requestTimeoutMs);
        const url = isRecord(result) && typeof result.url === "string" ? result.url : "";
        return { url };
    }

    async sendMessage(token: string, chatId: string, text: string): Promise<unknown> {
        return this.call(token, "sendMessage", { chat_id: chatId, text }, undefined, this.requestTimeoutMs);
    }

    async getUpdates(token: string, timeoutSeconds: number, signal?: AbortSignal): Promise<unknown> {
        const timeoutPromise = AbortSignal.timeout((timeoutSeconds + 5) * 1000);
        const combined = signal ? AbortSignal.any([signal, timeoutPromise]) : timeoutPromise;
        // A caller-supplied stop signal aborts the HTTP request immediately.
        const result = await this.call(token, "getUpdates", { timeout: timeoutSeconds }, combined, undefined);
        if (result === null || result === undefined) return null;
        if (Array.isArray(result)) return result;
        return result;
    }

    private async call(
        token: string,
        method: string,
        body: Record<string, unknown>,
        signal: AbortSignal | undefined,
        timeoutMs: number | undefined,
    ): Promise<unknown> {
        const url = `${this.baseUrl}/bot${encodeURIComponent(token)}/${method}`;
        const effectiveSignal = signal && timeoutMs
            ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
            : timeoutMs
              ? AbortSignal.timeout(timeoutMs)
              : signal;
        let response: Response;
        try {
            response = await this.fetchImpl(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
                signal: effectiveSignal,
            });
        } catch (error) {
            throw new ZaloApiError("network_error", redact(errorMessage(error), token));
        }
        let payload: unknown;
        try {
            payload = await response.json();
        } catch {
            throw new ZaloApiError("invalid_response", `HTTP ${response.status} without JSON body`);
        }
        if (!response.ok) {
            throw new ZaloApiError("http_error", `HTTP ${response.status}`);
        }
        if (!isRecord(payload) || payload.ok !== true) {
            const detail = isRecord(payload)
                ? String(payload.error ?? payload.message ?? payload.description ?? "Zalo API refused the request")
                : "Zalo API returned an invalid response";
            throw new ZaloApiError("api_error", redact(detail, token).slice(0, 200));
        }
        return payload.result;
    }
}

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
}

function redact(text: string, token: string): string {
    if (!token) return text;
    return text.split(token).join("[redacted]").split(encodeURIComponent(token)).join("[redacted]");
}
