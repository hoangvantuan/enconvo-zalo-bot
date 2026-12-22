import { CommandManageUtils } from "@enconvo/api";
import { applyBotSettings, BOT_SETTINGS_FIELDS, BOT_SETTINGS_KEY } from "../bot_settings.ts";

/**
 * The Apply button of Bot settings. Enconvo web calls it with no form values,
 * so it applies the saved settings; a field in the request body overrides the saved one.
 * A failure answers non-OK with a plain message, which Enconvo web shows as an error toast.
 * @private
 */
export default async function main(request: Request): Promise<Response> {
    const body = await request.json().catch(() => ({}));
    let input: Record<string, unknown>;
    try {
        const saved = await CommandManageUtils.loadCommandConfig({ commandKey: BOT_SETTINGS_KEY, decrypt: true });
        input = Object.fromEntries(BOT_SETTINGS_FIELDS.map(field => [field, body?.[field] ?? saved[field]]));
    } catch {
        return text(false, "Could not read bot settings. Save them again, then apply.");
    }
    // Enconvo web shows nothing on success, so a list would be invisible there.
    if (!input.bot_action || input.bot_action === "list") {
        return text(false, "Choose an Action other than List bots, then click Apply.");
    }
    const result = await applyBotSettings(input);
    return text(result.ok, result.message);
}

function text(ok: boolean, message: string): Response {
    return new Response(message, {
        status: ok ? 200 : 400,
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
}
