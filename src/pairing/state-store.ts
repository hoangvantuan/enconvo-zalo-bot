import type { PersistedState, WebhookConfig } from "./types.ts";

export function emptyState(): PersistedState {
    return {
        version: 1,
        bot: null,
        owner: null,
        pairing: null,
        pendingOwner: null,
        usedCodeHashes: [],
        enabled: true,
        pollingDesired: false,
        webhook: null,
    };
}

export interface StateStore {
    load(): Promise<PersistedState>;
    save(state: PersistedState): Promise<void>;
}

/** Normalizes a persisted state payload and fills fields added after it was written. */
export function normalizeState(raw: unknown): PersistedState {
    const base = emptyState();
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return base;
    const value = raw as Partial<PersistedState>;
    const pollingDesired = value.pollingDesired === true;
    const webhook = normalizeWebhook(value.webhook);
    return {
        ...base,
        enabled: value.enabled === undefined || value.enabled === true,
        bot: value.bot ?? null,
        owner: value.owner ?? null,
        pairing: value.pairing ?? null,
        pendingOwner: value.pendingOwner ?? null,
        usedCodeHashes: Array.isArray(value.usedCodeHashes)
            ? value.usedCodeHashes.filter((item): item is string => typeof item === "string")
            : [],
        pollingDesired,
        webhook: pollingDesired ? null : webhook,
    };
}

function normalizeWebhook(raw: unknown): WebhookConfig | null {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const value = raw as Partial<WebhookConfig>;
    if (typeof value.url !== "string" || value.url.trim().length === 0) return null;
    if (typeof value.secret !== "string" || value.secret.length < 8 || value.secret.length > 256) return null;
    if (typeof value.updatedAt !== "number" || !Number.isFinite(value.updatedAt)) return null;
    if (value.verificationOutcome !== null && typeof value.verificationOutcome !== "string") return null;
    return {
        url: value.url,
        secret: value.secret,
        updatedAt: value.updatedAt,
        verificationOutcome: value.verificationOutcome ?? null,
    };
}

export function serializeState(state: PersistedState): string {
    return JSON.stringify(state);
}
