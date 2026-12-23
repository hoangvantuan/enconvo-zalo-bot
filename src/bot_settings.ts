import { EnconvoResponse, NativeAPI, PreferenceManageUtils } from "@enconvo/api";
import { PLUGIN_ID } from "./plugin/id.ts";

/** Where Enconvo saves the `bot_settings` preferences. */
export const BOT_SETTINGS_KEY = PLUGIN_ID + "|bot_settings";

/** The `bot_settings` preferences that choose and carry an action. */
export const BOT_SETTINGS_FIELDS = ["bot_action", "selected_bot", "connection_token", "agent_key", "conversation_id", "project_id"] as const;

export type BotSettingsResult = { ok: boolean; message: string };

const done = (message: string): BotSettingsResult => ({ ok: true, message });
const fail = (message: string): BotSettingsResult => ({ ok: false, message });

export default async function main(request: Request): Promise<EnconvoResponse> {
    return EnconvoResponse.text((await applyBotSettings(await request.json().catch(() => undefined))).message);
}

/**
 * Apply one Bot settings action. Never throws, and the message never contains the token.
 * Clears the saved token after an add or edit that carries one.
 */
export async function applyBotSettings(input: Record<string, any> | undefined): Promise<BotSettingsResult> {
    try {
        if (!input) throw new Error("unreadable_request");
        const { bot_action: action, selected_bot: botId, connection_token: token, conversation_id, project_id, agent_key } = input;
        if (!action || action === "list") {
            const response = await NativeAPI.localApi(PLUGIN_ID + "/bot_choices", {});
            const choices = await response.json();
            if (!response.ok || !Array.isArray(choices)) throw new Error();
            return done(choices.length ? choices.map(item => item.title).join("\n") : "No bots configured. Choose Add bot.");
        }
        if (action === "agent") {
            if (!botId?.trim()) return fail("Select a bot in settings first.");
            const agentKey = agent_key?.trim();
            if (!agentKey) return fail("Enter an Agent key.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
                botId, action: "agent/set", agentKey, enabled: true,
            });
            const result = await response.json();
            if (!response.ok || result.botId !== botId || result.enabled !== true) {
                return fail("Could not select Agent. Check the Agent key and Project destinations.");
            }
            return done("Selected Agent " + agentKey + " for " + botId + ".");
        }
        if (action === "group_bind") {
            const chatId = conversation_id?.trim();
            if (!botId || !chatId) return fail("Select a bot and enter the Group ID.");
            if (!project_id?.trim()) return fail("Enter the Project ID.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
                botId, chatId, action: "binding/set", chatType: "GROUP", projectId: project_id.trim(),
            });
            const result = await response.json();
            if (!response.ok || result.error || result.binding?.chatType !== "GROUP") {
                return fail("Could not change Group settings.");
            }
            return done("Bound Group to Project.");
        }
        if (action === "bind" || action === "unbind") {
            if (!botId) return fail("Select a bot in settings first.");
            const chatId = conversation_id?.trim();
            const projectId = project_id?.trim();
            if (!chatId || (action === "bind" && !projectId)) return fail("Check the conversation and Project IDs.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
                botId, chatId, ...(action === "bind" ? { action: "binding/set", projectId } : { action: "binding/remove" }),
            });
            const result = await response.json();
            if (!response.ok || result.error || (action === "bind" ? result.binding?.projectId !== projectId : !result.removed)) {
                return fail("Could not change Binding. Check the selected Agent and destination.");
            }
            return done(action === "bind" ? "Bound conversation to Project." : "Removed Project Binding.");
        }
        if (action === "enable" || action === "disable") {
            if (!botId) return fail("Select a bot in settings first.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", { action: "bots/" + action, botId });
            const result = await response.json();
            if (!response.ok || result.error || result.enabled !== (action === "enable")) throw new Error();
            return done((result.enabled ? "Enabled " : "Disabled ") + botId + ". Refresh bots in settings.");
        }
        if ((action === "add" || action === "edit") && token) {
            await PreferenceManageUtils.removePreferenceKeys({
                preferenceKey: BOT_SETTINGS_KEY, keys: ["connection_token"],
            });
        }
        if (action === "edit" && !botId) return fail("Select a bot in settings first.");
        if ((action !== "add" && action !== "edit") || !token) return fail("Check the action and enter a token in settings.");
        const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
            action: "bots/" + action, token, ...(action === "edit" ? { botId } : {}),
        });
        const result = await response.json();
        if (result.error === "token_updated_polling_stopped") {
            return fail("Token updated but polling stopped. Check for a webhook or another listener, then enable this bot again.");
        }
        if (!response.ok || result.error || !result.bot?.id) throw new Error();
        return done((action === "edit" ? "Updated " : "Added ") + result.bot.id + ". Refresh bots in settings.");
    } catch {
        return fail("Could not apply bot settings. Check the selection and token, then refresh.");
    }
}
