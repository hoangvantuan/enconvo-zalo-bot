import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import {
    Alert,
    CommandManageUtils,
    EncryptUtils,
    KV,
    PreferenceManageUtils,
} from "@enconvo/api";

import { createWorkerHostClient } from "../compatibility/enconvo-runtime.ts";
import type { HostClient } from "../compatibility/types.ts";
import type { ConversationOutcome } from "../conversations/index.ts";
import type {
    AuthorizedMessageHandler,
    EnconvoConfirmationOutcome,
    EnconvoNativeApi,
    LogSink,
    ZaloBotApp,
} from "../pairing/index.ts";
import { createZaloBotMultiRuntime } from "../pairing/multi-bot.ts";

/** Official Zalo Bot Platform API base (https://bot.zapps.me/docs/apis/getMe/). */
export const DEFAULT_ZALO_BOT_BASE_URL = "https://bot-api.zaloplatforms.com";

export const ZALO_BOT_RUNTIME_SLOT = "__enconvo_zalo_bot_plugin_runtime__";

export interface ZaloBotPluginRuntimeOptions {
    /** Enconvo native adapters, or a service double in tests. */
    native: EnconvoNativeApi;
    zaloBaseUrl?: string;
    /** Directory that holds only the per-bot listener lease files. */
    dataDir: string;
    logger?: LogSink;
    onAuthorizedMessage?: AuthorizedMessageHandler;
    onConversationOutcome?: (outcome: ConversationOutcome) => void;
    /** Native Enconvo Local API client for conversation Bindings; service double in tests. */
    host?: HostClient;
    fetchImpl?: typeof fetch;
    now?: () => number;
    pollTimeoutSeconds?: number;
    retryDelayMs?: number;
    idleDelayMs?: number;
    pairingCodeTtlMs?: number;
    requestTimeoutMs?: number;
    inboxProcessing?: "auto" | "paused";
    inboxPath?: string;
    deliveryRetryBaseMs?: number;
    deliveryMaxAttempts?: number;
    timeZone?: string;
    groupsMode?: "disabled" | "simulated";
    media?: import("../conversations/media.ts").ZaloBotMediaOptions;
}

export interface ZaloBotPluginRuntime {
    app: ZaloBotApp;
    /** Handles an authenticated inbound Zalo webhook request. */
    handleWebhookRequest(request: Request): Promise<Response>;
    /** Restores polling on the Enconvo plugin startup lifecycle hook, per bot. */
    restorePollingOnStartup(): Promise<Response>;
    /** Shows the pending identity in Enconvo for the selected bot and confirms only on explicit confirm. */
    confirmPendingOwner(botId?: string): Promise<EnconvoConfirmationOutcome>;
    /** Stops polling and releases every listener lease held by this runtime. */
    close(options?: { abandonInFlight?: boolean }): Promise<void>;
}

type RuntimeSlot = {
    runtime?: ZaloBotPluginRuntime | null;
    pending?: Promise<ZaloBotPluginRuntime>;
    stamp?: string;
};

function runtimeSlot(): RuntimeSlot {
    const store = globalThis as Record<string, unknown>;
    const existing = store[ZALO_BOT_RUNTIME_SLOT];
    if (existing && typeof existing === "object") return existing as RuntimeSlot;
    const slot: RuntimeSlot = {};
    store[ZALO_BOT_RUNTIME_SLOT] = slot;
    return slot;
}

/** Default lease directory used by the plugin server process. */
export function resolveZaloBotPairingDataDir(homeDir = os.homedir()): string {
    return path.join(homeDir, ".config", "enconvo", ".support", "zalo_bot", "pairing");
}

/**
 * Builds the multi-bot plugin runtime from per-bot protected token slots, the
 * encrypted Enconvo KV state, the Zalo API and the Enconvo Alert API.
 * No separate HTTP server or companion service is created.
 */
export async function createZaloBotPluginRuntime(
    options: ZaloBotPluginRuntimeOptions,
): Promise<ZaloBotPluginRuntime> {
    const multi = await createZaloBotMultiRuntime({
        native: options.native,
        zaloBaseUrl: options.zaloBaseUrl ?? DEFAULT_ZALO_BOT_BASE_URL,
        dataDir: options.dataDir,
        logger: options.logger,
        onAuthorizedMessage: options.onAuthorizedMessage,
        onConversationOutcome: options.onConversationOutcome,
        host: options.host,
        fetchImpl: options.fetchImpl,
        now: options.now,
        pollTimeoutSeconds: options.pollTimeoutSeconds,
        retryDelayMs: options.retryDelayMs,
        idleDelayMs: options.idleDelayMs,
        pairingCodeTtlMs: options.pairingCodeTtlMs,
        requestTimeoutMs: options.requestTimeoutMs,
        inboxProcessing: options.inboxProcessing,
        inboxPath: options.inboxPath,
        deliveryRetryBaseMs: options.deliveryRetryBaseMs,
        deliveryMaxAttempts: options.deliveryMaxAttempts,
        timeZone: options.timeZone,
        groupsMode: options.groupsMode,
        media: options.media,
    });
    const app: ZaloBotApp = {
        handleOperatorRequest: (request) => multi.handleOperatorRequest(request),
        handleWebhookRequest: (request) => multi.handleWebhookRequest(request),
        close: async () => {
            await multi.close();
        },
    };
    return {
        app,
        handleWebhookRequest: (request) => multi.handleWebhookRequest(request),
        restorePollingOnStartup: () => multi.restorePollingOnStartup(),
        confirmPendingOwner: (botId?: string) => multi.confirmPendingOwner(botId),
        close: (closeOptions) => multi.close(closeOptions),
    };
}

/**
 * Installs the process-wide runtime shared by the bundled Local API routes.
 * Production leaves it unset so the first route call builds it from the real
 * Enconvo SDK; tests install a runtime built with service doubles.
 */
export function setZaloBotPluginRuntime(runtime: ZaloBotPluginRuntime | null): void {
    const slot = runtimeSlot();
    slot.runtime = runtime;
    slot.pending = undefined;
    slot.stamp = undefined;
}

function requireEnconvoWorkerContext(): void {
    const callId = (workerData as { callId?: unknown } | null | undefined)?.callId;
    if (!parentPort || typeof callId !== "string" || callId.trim() === "") {
        throw new Error("enconvo_worker_context_required");
    }
}

function nativeSdk(): EnconvoNativeApi {
    const native = {
        CommandManageUtils,
        PreferenceManageUtils,
        KV,
        EncryptUtils,
        Alert,
    } as unknown as EnconvoNativeApi;
    const supported =
        typeof native.CommandManageUtils?.loadCommandConfig === "function" &&
        typeof native.PreferenceManageUtils?.updatePreference === "function" &&
        typeof native.PreferenceManageUtils?.removePreferenceKeys === "function" &&
        typeof native.KV?.get === "function" &&
        typeof native.KV?.set === "function" &&
        typeof native.EncryptUtils?.encrypt === "function" &&
        typeof native.EncryptUtils?.decrypt === "function" &&
        typeof native.Alert?.show === "function";
    if (!supported) {
        throw new Error("enconvo_sdk_unsupported");
    }
    return native;
}

async function createDefaultRuntime(): Promise<ZaloBotPluginRuntime> {
    requireEnconvoWorkerContext();
    return createZaloBotPluginRuntime({
        native: nativeSdk(),
        zaloBaseUrl: DEFAULT_ZALO_BOT_BASE_URL,
        dataDir: resolveZaloBotPairingDataDir(),
        host: createWorkerHostClient(),
    });
}

function readBundleStamp(): string | undefined {
    try {
        const dir =
            typeof __filename === "string" && __filename.length > 0
                ? path.dirname(__filename)
                : path.join(os.homedir(), ".config", "enconvo", "extension", "zalo_bot");
        const stat = fs.statSync(path.join(dir, "operator.js"));
        return `${stat.mtimeMs}:${stat.size}`;
    } catch {
        return undefined;
    }
}

/** Returns the runtime shared by the plugin's private Local API routes. */
export async function getZaloBotPluginRuntime(): Promise<ZaloBotPluginRuntime> {
    const slot = runtimeSlot();
    if (slot.runtime) return slot.runtime;
    const stamp = readBundleStamp();
    const stale = Boolean(slot.pending && stamp && slot.stamp !== stamp);
    if (!slot.pending || stale) {
        const previous = stale ? slot.pending : undefined;
        slot.stamp = stamp;
        slot.pending = (async () => {
            if (previous) {
                await previous.then((runtime) => runtime.close({ abandonInFlight: true })).catch(() => {});
            }
            return createDefaultRuntime();
        })().catch((error) => {
            if (slot.pending) slot.pending = undefined;
            slot.stamp = undefined;
            throw error;
        });
    }
    return slot.pending;
}
