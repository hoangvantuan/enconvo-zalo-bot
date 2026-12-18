import { createHash } from "node:crypto";

import { PLUGIN_ID } from "../plugin/id.ts";
import type { EnconvoNativeApi } from "./enconvo-adapters.ts";

/** Legacy single-bot keys; new per-bot storage never writes these slots. */
export const LEGACY_STATE_KEY = `${PLUGIN_ID}:state`;
export const LEGACY_TOKEN_KEY = "bot_token";
export const LEGACY_LEASE_FILE = "polling-listener.lock";

/** Encrypted registry that lists bots stored in their own scoped namespaces. */
export const BOT_REGISTRY_KEY = `${PLUGIN_ID}:registry`;

export function botStorageHash(botId: string): string {
    return createHash("sha256").update(botId).digest("hex").slice(0, 32);
}

/** KV key for one verified bot's encrypted persisted state. */
export function botStateKey(botId: string): string {
    return `${PLUGIN_ID}:state:${botStorageHash(botId)}`;
}

/** Preference key for one verified bot's encrypted token. */
export function botTokenKey(botId: string): string {
    return `bot_token:${botStorageHash(botId)}`;
}

/** Single-listener lease filename for one verified bot. */
export function botLeaseFileName(botId: string): string {
    return `polling-listener-${botStorageHash(botId)}.lock`;
}

/** KV key for one verified bot's encrypted conversation binding records. */
export function botBindingsKey(botId: string): string {
    return `${PLUGIN_ID}:bindings:${botStorageHash(botId)}`;
}

export interface BotRegistry {
    version: 1;
    botIds: string[];
}

export function emptyBotRegistry(): BotRegistry {
    return { version: 1, botIds: [] };
}

export function normalizeBotRegistry(raw: unknown): BotRegistry {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyBotRegistry();
    const value = raw as Partial<BotRegistry>;
    const botIds = Array.isArray(value.botIds)
        ? [...new Set(value.botIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0))]
        : [];
    return { version: 1, botIds };
}

/**
 * Encrypted registry of bots whose token/state live in their own bot-scoped
 * Enconvo preference and KV slots. A pre-existing legacy bot is discovered from
 * the untouched legacy state and is never written into this registry.
 */
export class EnconvoBotRegistryStore {
    private readonly native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">;
    private readonly key: string;

    constructor(native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">, key = BOT_REGISTRY_KEY) {
        this.native = native;
        this.key = key;
    }

    async load(): Promise<BotRegistry> {
        const stored = await this.native.KV.get(this.key, null);
        if (stored === null || stored === undefined || stored === "") return emptyBotRegistry();
        const plaintext = String(await this.native.EncryptUtils.decrypt(stored));
        return normalizeBotRegistry(JSON.parse(plaintext));
    }

    async save(registry: BotRegistry): Promise<void> {
        const normalized = normalizeBotRegistry(registry);
        const encrypted = String(await this.native.EncryptUtils.encrypt(JSON.stringify(normalized)));
        await this.native.KV.set(this.key, encrypted);
    }

    async add(botId: string): Promise<BotRegistry> {
        const registry = await this.load();
        if (!registry.botIds.includes(botId)) {
            registry.botIds.push(botId);
            await this.save(registry);
        }
        return registry;
    }

    async remove(botId: string): Promise<BotRegistry> {
        const registry = await this.load();
        if (registry.botIds.includes(botId)) {
            registry.botIds = registry.botIds.filter((item) => item !== botId);
            await this.save(registry);
        }
        return registry;
    }
}

export function createEnconvoBotRegistryStore(
    native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">,
    key = BOT_REGISTRY_KEY,
): EnconvoBotRegistryStore {
    return new EnconvoBotRegistryStore(native, key);
}
