import { randomUUID } from "node:crypto";
import type { HostClient } from "../compatibility/types.ts";
import type { EnconvoNativeApi } from "../pairing/enconvo-adapters.ts";
import { botStateKey } from "../pairing/bot-storage.ts";

export function matchesSession(
    value: Record<string, unknown>, sessionId: string, agentKey: string, projectId: string | null,
): boolean {
    const [extensionName, commandName] = agentKey.split("|");
    return value?.projectId === projectId &&
        (value.sessionId === undefined ? value.id : value.sessionId) === sessionId &&
        (value.id === undefined || value.id === sessionId) &&
        value.extensionName === extensionName && value.commandName === commandName &&
        (value.runtimeCommandKey === undefined || value.runtimeCommandKey === agentKey);
}

interface StandardSession {
    chatId: string;
    ownerId: string;
    sessionId: string;
}

interface Settings {
    botId: string;
    agentKey: string;
    enabled: boolean;
    session?: StandardSession;
    sessions?: StandardSession[];
}

export class StandardSessions {
    private readonly native: EnconvoNativeApi;
    private readonly host: HostClient;

    constructor(native: EnconvoNativeApi, host: HostClient) {
        this.native = native;
        this.host = host;
    }

    async load(botId: string): Promise<Settings | null> {
        const raw = await this.native.KV.get(botStateKey(botId) + ":agent", null);
        if (raw === null) return null;
        const value = JSON.parse(String(await this.native.EncryptUtils.decrypt(raw)));
        if (value?.botId !== botId || typeof value.enabled !== "boolean" || typeof value.agentKey !== "string") {
            throw new Error("Invalid Agent settings");
        }
        return { ...value, sessions: value.sessions ?? (value.session ? [value.session] : []), session: undefined };
    }

    async groupPolicy(botId: string, chatId: string): Promise<string[] | null> {
        const raw = await this.native.KV.get(botStateKey(botId) + ":group:" + encodeURIComponent(chatId), null);
        if (raw === null) return null;
        const policy = JSON.parse(String(await this.native.EncryptUtils.decrypt(raw)));
        if (policy?.botId !== botId || policy.chatId !== chatId || policy.enabled !== true ||
            !Array.isArray(policy.cleared) || policy.cleared.some((entry: unknown) => typeof entry !== "string" || !entry)) return null;
        return policy.cleared;
    }

    /** True once the Group was ever enabled or disabled for this bot. */
    async groupConfigured(botId: string, chatId: string): Promise<boolean> {
        return await this.native.KV.get(botStateKey(botId) + ":group:" + encodeURIComponent(chatId), null) !== null;
    }

    async saveGroup(botId: string, chatId: string, enabled: boolean, cleared: string[]): Promise<void> {
        const encrypted = await this.native.EncryptUtils.encrypt(JSON.stringify({ botId, chatId, enabled, cleared }));
        await this.native.KV.set(botStateKey(botId) + ":group:" + encodeURIComponent(chatId), String(encrypted));
    }

    private async save(settings: Settings): Promise<void> {
        const encrypted = await this.native.EncryptUtils.encrypt(JSON.stringify(settings));
        await this.native.KV.set(botStateKey(settings.botId) + ":agent", String(encrypted));
    }

    private async agent(agentKey: string) {
        if (!/^[^|\s]+\|[^|\s]+$/.test(agentKey)) return null;
        const [extensionName, commandName] = agentKey.split("|");
        const config = await this.host.call<Record<string, unknown>>("enconvo/get_command_config", { commandKey: agentKey });
        if (config?.extensionName !== extensionName || config.commandName !== commandName) return null;
        return { extensionName, commandName };
    }

    async select(botId: string, agentKey: string, enabled: boolean, previous: Settings | null, beforeSave?: () => void): Promise<boolean> {
        if (!(await this.agent(agentKey))) return false;
        beforeSave?.();
        await this.save({ botId, agentKey, enabled, sessions: previous?.agentKey === agentKey ? previous.sessions : [] });
        return true;
    }

    async invalidate(botId: string, chatId: string, current?: Settings): Promise<void> {
        const settings = current ?? await this.load(botId);
        if (settings?.sessions?.some(entry => entry.chatId === chatId)) {
            await this.save({ ...settings, sessions: settings.sessions.filter(entry => entry.chatId !== chatId) });
        }
    }

    async verify(settings: Settings, sessionId: string): Promise<boolean> {
        if (!settings.enabled || !settings.sessions?.some(entry => entry.sessionId === sessionId) || !(await this.agent(settings.agentKey))) return false;
        const stored = await this.host.call<Record<string, unknown>>("api/search/get_chat_session", { sessionId });
        return matchesSession(stored, sessionId, settings.agentKey, null);
    }

    async open(settings: Settings, chatId: string, ownerId: string): Promise<string | null> {
        const previous = settings.sessions?.find(entry => entry.chatId === chatId);
        if (previous && previous.chatId === chatId && previous.ownerId === ownerId) {
            return await this.verify(settings, previous.sessionId) ? previous.sessionId : null;
        }
        const agent = await this.agent(settings.agentKey);
        if (!agent) return null;
        const sessionId = randomUUID();
        const created = await this.host.call<Record<string, unknown>>("api/search/create_chat_session", {
            sessionId, ...agent, title: "Zalo Bot: " + settings.botId + " / " + chatId, status: "idle",
        });
        if (!matchesSession(created, sessionId, settings.agentKey, null)) return null;
        const sessions = (settings.sessions ?? []).filter(entry => entry.chatId !== chatId);
        const next = { ...settings, sessions: [...sessions, { chatId, ownerId, sessionId }] };
        if (!(await this.verify(next, sessionId))) return null;
        await this.save(next);
        return sessionId;
    }
}
