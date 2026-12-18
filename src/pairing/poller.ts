import type { LogEntry, LogSink } from "./types.ts";
import type { ListenerLease } from "./lease.ts";
import { ZaloApiError, ZaloBotApi } from "./zalo-client.ts";

export type PollingStartResult =
    | { ok: true }
    | { ok: false; reason: "listener_conflict" }
    | { ok: false; reason: "webhook_conflict" }
    | { ok: false; reason: "webhook_check_failed"; detail: string };

export interface PollingRunnerOptions {
    zalo: ZaloBotApi;
    lease: ListenerLease;
    logger: LogSink;
    onUpdate: (update: unknown) => Promise<void>;
    timeoutSeconds: number;
    retryDelayMs: number;
    idleDelayMs: number;
}

export class PollingRunner {
    private readonly options: PollingRunnerOptions;
    private controller: AbortController | null = null;
    private loopPromise: Promise<void> | null = null;
    private token: string | null = null;
    private running = false;
    conflict: "webhook" | "listener" | null = null;
    lastError: string | null = null;

    constructor(options: PollingRunnerOptions) {
        this.options = options;
    }

    get isRunning(): boolean {
        return this.running;
    }

    async start(token: string, beforeStart?: () => Promise<void>): Promise<PollingStartResult> {
        if (this.running) return { ok: true };
        this.token = token;
        if (!(await this.options.lease.acquire())) {
            this.conflict = "listener";
            return { ok: false, reason: "listener_conflict" };
        }
        let webhookUrl: string;
        try {
            webhookUrl = (await this.options.zalo.getWebhookInfo(token)).url;
        } catch (error) {
            await this.options.lease.release();
            this.conflict = null;
            const detail = error instanceof ZaloApiError ? error.safeDetail : "webhook check failed";
            return { ok: false, reason: "webhook_check_failed", detail };
        }
        if (webhookUrl.trim().length > 0) {
            await this.options.lease.release();
            this.conflict = "webhook";
            return { ok: false, reason: "webhook_conflict" };
        }
        try {
            await beforeStart?.();
        } catch (error) {
            await this.options.lease.release();
            throw error;
        }
        this.conflict = null;
        this.lastError = null;
        this.running = true;
        const controller = new AbortController();
        this.controller = controller;
        this.loopPromise = this.loop(controller.signal);
        return { ok: true };
    }

    async stop(): Promise<void> {
        const controller = this.controller;
        if (controller) controller.abort();
        const loopPromise = this.loopPromise;
        if (loopPromise) await loopPromise.catch(() => {});
        this.controller = null;
        this.loopPromise = null;
        this.running = false;
        await this.options.lease.release();
    }

    private async loop(signal: AbortSignal): Promise<void> {
        while (!signal.aborted) {
            let result: unknown;
            try {
                const token = this.token;
                if (!token) break;
                result = await this.options.zalo.getUpdates(token, this.options.timeoutSeconds, signal);
                if (signal.aborted) break;
                this.lastError = null;
            } catch (error) {
                if (signal.aborted) break;
                const detail = error instanceof ZaloApiError ? error.safeDetail : "polling request failed";
                this.lastError = detail;
                this.log("warn", "polling_error", { detail });
                await abortableSleep(this.options.retryDelayMs, signal);
                continue;
            }
            const updates = Array.isArray(result) ? result : result === null || result === undefined ? [] : [result];
            for (const update of updates) {
                if (signal.aborted) break;
                try {
                    await this.options.onUpdate(update);
                } catch {
                    this.log("warn", "update_processing_failed");
                }
            }
            if (updates.length === 0) {
                await abortableSleep(this.options.idleDelayMs, signal);
            }
        }
    }

    private log(level: LogEntry["level"], event: string, fields?: LogEntry["fields"]): void {
        this.options.logger({ level, event, ...(fields ? { fields } : {}) });
    }
}

async function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
        }
        signal.addEventListener("abort", done, { once: true });
    });
}
