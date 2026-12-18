import { EnconvoResponse, NativeAPI, PreferenceManageUtils } from "@enconvo/api";
import { PLUGIN_ID } from "./plugin/id.ts";

export default async function main(request: Request): Promise<EnconvoResponse> {
    try {
        const { bot_action: action, selected_bot: botId, connection_token: token, conversation_id, project_id, agent_key, group_sources } = await request.json();
        if (!action || action === "list") {
            const response = await NativeAPI.localApi(PLUGIN_ID + "/bot_choices", {});
            const choices = await response.json();
            if (!response.ok || !Array.isArray(choices)) throw new Error();
            return EnconvoResponse.text(choices.length ? choices.map(item => item.title).join("\n") : "No bots configured. Choose Add bot.");
        }
        if (action === "agent") {
            if (!botId?.trim()) return EnconvoResponse.text("Select a bot in settings first.");
            const agentKey = agent_key?.trim();
            if (!agentKey) return EnconvoResponse.text("Enter an Agent key.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
                botId, action: "agent/set", agentKey, enabled: true,
            });
            const result = await response.json();
            if (!response.ok || result.botId !== botId || result.enabled !== true) {
                return EnconvoResponse.text("Could not select Agent. Check the Agent key and Project destinations.");
            }
            return EnconvoResponse.text("Selected Agent " + agentKey + " for " + botId + ".");
        }
        if (action === "group_enable" || action === "group_disable" || action === "group_bind") {
            const chatId = conversation_id?.trim();
            if (!botId || !chatId) return EnconvoResponse.text("Select a bot and enter the Group ID.");
            const groupClearedKnowledgeBases = (group_sources ?? "").split(",").map((id: string) => id.trim()).filter(Boolean);
            const enabled = action === "group_enable";
            const bind = action === "group_bind";
            if (bind && !project_id?.trim()) return EnconvoResponse.text("Enter the Project ID.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
                botId, chatId, groupClearedKnowledgeBases,
                ...(bind ? { action: "binding/set", chatType: "GROUP", projectId: project_id.trim() } : { action: "group/set", enabled }),
            });
            const result = await response.json();
            if (result.error === "groups_disabled") return EnconvoResponse.text("Groups remain disabled pending verification.");
            if (!response.ok || result.error || (bind ? result.binding?.chatType !== "GROUP" : result.enabled !== enabled)) {
                return EnconvoResponse.text("Could not change Group settings.");
            }
            if (bind) return EnconvoResponse.text("Bound Group to Project. Access unchanged.");
            return EnconvoResponse.text(enabled ? "Enabled Group." : "Disabled Group.");
        }
        if (action === "bind" || action === "unbind") {
            if (!botId) return EnconvoResponse.text("Select a bot in settings first.");
            const chatId = conversation_id?.trim();
            const projectId = project_id?.trim();
            if (!chatId || (action === "bind" && !projectId)) return EnconvoResponse.text("Check the conversation and Project IDs.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
                botId, chatId, ...(action === "bind" ? { action: "binding/set", projectId } : { action: "binding/remove" }),
            });
            const result = await response.json();
            if (!response.ok || result.error || (action === "bind" ? result.binding?.projectId !== projectId : !result.removed)) {
                return EnconvoResponse.text("Could not change Binding. Check the selected Agent and destination.");
            }
            return EnconvoResponse.text(action === "bind" ? "Bound conversation to Project." : "Removed Project Binding.");
        }
        if (action === "enable" || action === "disable") {
            if (!botId) return EnconvoResponse.text("Select a bot in settings first.");
            const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", { action: "bots/" + action, botId });
            const result = await response.json();
            if (!response.ok || result.error || result.enabled !== (action === "enable")) throw new Error();
            return EnconvoResponse.text((result.enabled ? "Enabled " : "Disabled ") + botId + ". Refresh bots in settings.");
        }
        if ((action === "add" || action === "edit") && token) {
            await PreferenceManageUtils.removePreferenceKeys({
                preferenceKey: PLUGIN_ID + "|bot_settings", keys: ["connection_token"],
            });
        }
        if (action === "edit" && !botId) return EnconvoResponse.text("Select a bot in settings first.");
        if ((action !== "add" && action !== "edit") || !token) return EnconvoResponse.text("Check the action and enter a token in settings.");
        const response = await NativeAPI.localApi(PLUGIN_ID + "/operator", {
            action: "bots/" + action, token, ...(action === "edit" ? { botId } : {}),
        });
        const result = await response.json();
        if (result.error === "token_updated_polling_stopped") {
            return EnconvoResponse.text("Token updated but polling stopped. Check for a webhook or another listener, then enable this bot again.");
        }
        if (!response.ok || result.error || !result.bot?.id) throw new Error();
        return EnconvoResponse.text((action === "edit" ? "Updated " : "Added ") + result.bot.id + ". Refresh bots in settings.");
    } catch {
        return EnconvoResponse.text("Could not apply bot settings. Check the selection and token, then refresh.");
    }
}
