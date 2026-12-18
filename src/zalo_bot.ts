import { EnconvoResponse, NativeAPI } from "@enconvo/api";

import { PLUGIN_ID } from "./plugin/id.ts";

/**
 * Shows the safe Zalo Bot operator status: verified bot identity, token
 * configuration flag, polling state, pairing state and owner. Configure the
 * bot token in this command's protected settings; use the private Local API
 * routes for operator actions. The token is never read or printed here.
 */
export default async function main(request: Request): Promise<EnconvoResponse> {
    const options = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const input = typeof options.input_text === "string" ? options.input_text.trim().toLowerCase() : "";
    if (input && input !== "status") {
        return EnconvoResponse.text(
            `Use the private local API route ${PLUGIN_ID}/operator with an explicit action to control Zalo Bot.`,
        );
    }
    try {
        const response = await NativeAPI.localApi(`${PLUGIN_ID}/operator`, { action: "status" });
        const status = (await response.json().catch(() => ({}))) as Record<string, any>;
        if (!response.ok || status?.error) {
            const error = typeof status?.error === "string" ? status.error : `HTTP ${response.status}`;
            return EnconvoResponse.text(`Zalo Bot status failed: ${error}`);
        }
        const lines: string[] = [];
        lines.push(status.bot ? `Bot: ${status.bot.accountName || status.bot.id} (${status.bot.id})` : "Bot: not verified");
        lines.push(`Token configured: ${status.tokenConfigured === true ? "yes" : "no"}`);
        const polling = status.polling ?? {};
        lines.push(`Polling: ${polling.running === true ? "running" : "stopped"}`);
        if (polling.conflict) lines.push(`Polling conflict: ${polling.conflict}`);
        if (polling.lastError) lines.push(`Last polling error: ${polling.lastError}`);
        lines.push(status.owner ? `Owner: ${status.owner.displayName} (${status.owner.userId})` : "Owner: not paired");
        if (status.pendingOwner) lines.push(`Pending owner confirmation: ${status.pendingOwner.userId}`);
        if (status.pairing) lines.push("Pairing code: active (shown only in the operator interface)");
        return EnconvoResponse.text(lines.join("\n"));
    } catch (error) {
        return EnconvoResponse.text(
            `Zalo Bot status failed: ${error instanceof Error ? error.name : "unknown error"}`,
        );
    }
}
