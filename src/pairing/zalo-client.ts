import type { VerifiedBot } from "./types.ts";

export interface WebhookVerification {
    ok: boolean;
    url: string;
    outcome: string;
    hint: string;
}

export interface WebhookInfo {
    url: string;
    updatedAt: number | null;
}

export interface SetWebhookResult {
    url: string;
    updatedAt: number | null;
    verification: WebhookVerification | null;
}

export class ZaloApiError extends Error {
    readonly code: string;
    readonly safeDetail: string;
    readonly errorCode?: number;

    constructor(code: string, safeDetail: string, errorCode?: number) {
        super(`${code}: ${safeDetail}`);
        this.name = "ZaloApiError";
        this.code = code;
        this.safeDetail = safeDetail;
        if (errorCode !== undefined) this.errorCode = errorCode;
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

    async getWebhookInfo(token: string, signal?: AbortSignal): Promise<WebhookInfo> {
        let result: unknown;
        try {
            result = await this.call(token, "getWebhookInfo", {}, signal, this.requestTimeoutMs);
        } catch (error) {
            if (error instanceof ZaloApiError && error.code === "api_error" && error.errorCode === 404) {
                return { url: "", updatedAt: null };
            }
            throw error;
        }
        if (!isRecord(result) || typeof result.url !== "string") {
            throw new ZaloApiError("invalid_response", "getWebhookInfo did not return a webhook url");
        }
        const updatedAt = typeof result.updated_at === "number" ? result.updated_at : null;
        return { url: result.url, updatedAt };
    }

    async setWebhook(token: string, url: string, secretToken: string): Promise<SetWebhookResult> {
        const result = await this.call(
            token,
            "setWebhook",
            { url, secret_token: secretToken },
            undefined,
            this.requestTimeoutMs,
        );
        if (!isRecord(result) || typeof result.url !== "string" || result.url.length === 0) {
            throw new ZaloApiError("invalid_response", "setWebhook did not return the registered webhook url");
        }
        return {
            url: result.url,
            updatedAt: typeof result.updated_at === "number" ? result.updated_at : null,
            verification: parseVerification(result.verification),
        };
    }

    /** Asks Zalo to call the current webhook URL now; answers its verification result. */
    async testWebhook(token: string): Promise<WebhookVerification> {
        const result = await this.call(token, "testWebhook", {}, undefined, this.requestTimeoutMs);
        const verification = parseVerification(result);
        if (!verification) throw new ZaloApiError("invalid_response", "testWebhook did not return a verification result");
        return verification;
    }

    async deleteWebhook(token: string): Promise<WebhookInfo> {
        const result = await this.call(token, "deleteWebhook", {}, undefined, this.requestTimeoutMs);
        if (!isRecord(result)) return { url: "", updatedAt: null };
        return {
            url: typeof result.url === "string" ? result.url : "",
            updatedAt: typeof result.updated_at === "number" ? result.updated_at : null,
        };
    }

    async sendMessage(
        token: string,
        chatId: string,
        text: string,
        parseMode: "markdown" | "html" | null = "markdown",
    ): Promise<unknown> {
        const body: Record<string, unknown> = { chat_id: chatId, text };
        if (parseMode) body.parse_mode = parseMode;
        try {
            return await this.call(token, "sendMessage", body, undefined, this.requestTimeoutMs);
        } catch (error) {
            if (parseMode && isParseModeRejection(error)) {
                return this.call(token, "sendMessage", { chat_id: chatId, text }, undefined, this.requestTimeoutMs);
            }
            throw error;
        }
    }

    /** Shows a short status such as "typing" in the chat; answers `{ok: true}` and counts no quota per the Zalo docs. */
    async sendChatAction(token: string, chatId: string, action: "typing"): Promise<unknown> {
        return this.call(token, "sendChatAction", { chat_id: chatId, action }, undefined, this.requestTimeoutMs);
    }

    async sendPhoto(
        token: string,
        chatId: string,
        bytes: Uint8Array,
        fileName: string,
        mimeType: string,
    ): Promise<unknown> {
        return this.callMultipart(token, "sendPhoto", "photo", chatId, bytes, fileName, mimeType);
    }

    async sendFile(
        token: string,
        chatId: string,
        bytes: Uint8Array,
        fileName: string,
        mimeType: string,
    ): Promise<unknown> {
        return this.callMultipart(token, "sendFile", "file", chatId, bytes, fileName, mimeType);
    }

    private async callMultipart(
        token: string,
        method: string,
        fileField: string,
        chatId: string,
        bytes: Uint8Array,
        fileName: string,
        mimeType: string,
    ): Promise<unknown> {
        const form = new FormData();
        form.set("chat_id", chatId);
        form.set(fileField, new Blob([Buffer.from(bytes)], { type: mimeType }), fileName);
        return this.request(token, method, form, undefined, this.requestTimeoutMs);
    }

    async getUpdates(token: string, timeoutSeconds: number, signal?: AbortSignal): Promise<unknown> {
        const timeoutPromise = AbortSignal.timeout((timeoutSeconds + 5) * 1000);
        const combined = signal ? AbortSignal.any([signal, timeoutPromise]) : timeoutPromise;
        // A caller-supplied stop signal aborts the HTTP request immediately.
        let result: unknown;
        try {
            result = await this.call(token, "getUpdates", { timeout: timeoutSeconds }, combined, undefined);
        } catch (error) {
            if (error instanceof ZaloApiError && error.code === "api_error" && error.errorCode === 408) {
                return null;
            }
            throw error;
        }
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
        return this.request(token, method, JSON.stringify(body), signal, timeoutMs, true);
    }

    private async request(
        token: string,
        method: string,
        body: string | FormData,
        signal: AbortSignal | undefined,
        timeoutMs: number | undefined,
        json = false,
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
                ...(json ? { headers: { "content-type": "application/json" } } : {}),
                body,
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
            const errorCode =
                isRecord(payload) && typeof payload.error_code === "number" ? payload.error_code : undefined;
            throw new ZaloApiError("api_error", redact(detail, token).slice(0, 200), errorCode);
        }
        return payload.result;
    }
}

function isParseModeRejection(error: unknown): boolean {
    if (!(error instanceof ZaloApiError)) return false;
    if (error.code === "http_error" && error.safeDetail === "HTTP 400") return true;
    if (error.code === "api_error" && /\b(parse_mode|parse|markdown|html|markup|format|style)\b/i.test(error.safeDetail)) {
        return true;
    }
    return false;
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

function parseVerification(raw: unknown): WebhookVerification | null {
    if (!isRecord(raw) || typeof raw.ok !== "boolean") return null;
    return {
        ok: raw.ok,
        url: typeof raw.url === "string" ? raw.url : "",
        outcome: typeof raw.outcome === "string" ? raw.outcome.slice(0, 120) : "",
        hint: typeof raw.hint === "string" ? raw.hint.slice(0, 300) : "",
    };
}
