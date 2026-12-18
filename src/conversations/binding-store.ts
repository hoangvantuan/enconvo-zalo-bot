import type { EnconvoEncryptApi, EnconvoKvApi } from "../pairing/enconvo-adapters.ts";
import { botBindingsKey } from "../pairing/bot-storage.ts";
import type { BindingStore, ConversationBinding } from "./types.ts";

interface StoredBindings {
    version: 1;
    bindings: ConversationBinding[];
}

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function verifiedBindings(raw: unknown, botId: string): ConversationBinding[] {
    if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.bindings)) throw new Error("Invalid Binding store");
    const chats = new Set<string>();
    for (const entry of raw.bindings) {
        if (!isRecord(entry) || entry.schemaVersion !== 1 || entry.botId !== botId ||
            typeof entry.chatId !== "string" || !entry.chatId || entry.chatId.trim() !== entry.chatId ||
            chats.has(entry.chatId) || !["PRIVATE", "GROUP"].includes(entry.chatType) ||
            typeof entry.projectId !== "string" || !entry.projectId.trim() ||
            typeof entry.workspaceId !== "string" || !entry.workspaceId.trim() ||
            typeof entry.agentKey !== "string" || !entry.agentKey.trim() ||
            (entry.hostSessionId !== null && (typeof entry.hostSessionId !== "string" || !entry.hostSessionId.trim()))) {
            throw new Error("Invalid conversation Binding");
        }
        if (isRecord(entry.group)) delete entry.group.enabled;
        chats.add(entry.chatId);
    }
    return raw.bindings;
}

/**
 * Encrypted per-bot binding store in Enconvo native KV. Each bot has its own
 * key and value; no binding is written into the legacy single-bot state slot.
 */
export class EnconvoKvBindingStore implements BindingStore {
    private readonly native: Pick<{ KV: EnconvoKvApi; EncryptUtils: EnconvoEncryptApi }, "KV" | "EncryptUtils">;
    private readonly keyForBot: (botId: string) => string;

    constructor(
        native: { KV: EnconvoKvApi; EncryptUtils: EnconvoEncryptApi },
        keyForBot: (botId: string) => string = botBindingsKey,
    ) {
        this.native = native;
        this.keyForBot = keyForBot;
    }

    async load(botId: string): Promise<ConversationBinding[]> {
        const stored = await this.native.KV.get(this.keyForBot(botId), null);
        if (stored === null) return [];
        const plaintext = String(await this.native.EncryptUtils.decrypt(stored));
        const parsed: unknown = JSON.parse(plaintext);
        return verifiedBindings(parsed, botId);
    }

    async save(botId: string, bindings: ConversationBinding[]): Promise<void> {
        const payload: StoredBindings = { version: 1, bindings };
        const encrypted = String(await this.native.EncryptUtils.encrypt(JSON.stringify(payload)));
        await this.native.KV.set(this.keyForBot(botId), encrypted);
    }
}

export function createEnconvoKvBindingStore(
    native: { KV: EnconvoKvApi; EncryptUtils: EnconvoEncryptApi },
    keyForBot: (botId: string) => string = botBindingsKey,
): EnconvoKvBindingStore {
    return new EnconvoKvBindingStore(native, keyForBot);
}
