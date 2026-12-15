import type { PersistedState } from "./types.ts";

export function emptyState(): PersistedState {
    return {
        version: 1,
        bot: null,
        owner: null,
        pairing: null,
        pendingOwner: null,
        usedCodeHashes: [],
        pollingDesired: false,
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
    return {
        ...base,
        bot: value.bot ?? null,
        owner: value.owner ?? null,
        pairing: value.pairing ?? null,
        pendingOwner: value.pendingOwner ?? null,
        usedCodeHashes: Array.isArray(value.usedCodeHashes)
            ? value.usedCodeHashes.filter((item): item is string => typeof item === "string")
            : [],
        pollingDesired: value.pollingDesired === true,
    };
}

export function serializeState(state: PersistedState): string {
    return JSON.stringify(state);
}
