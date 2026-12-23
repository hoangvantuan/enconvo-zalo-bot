import { proactiveJson, readProactiveParams } from "../plugin/proactive-route.ts";
import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/** Body for `zalo_bot/conversations`. */
interface ConversationsParams {
    /** Verified Zalo bot id; required when more than one bot is configured. */
    botId?: string;
}

/**
 * Lists where `zalo_bot/send` can deliver a Proactive message for one Zalo bot:
 * `owner` (the Bot owner's private chat) and each Known Group, shown by its
 * Group label or as "unlabelled". An unlabelled Group (`to: null`) cannot be
 * chosen until the owner sends `/name <label>` in it. Answers
 * `{destinations: [{to, type, label?}]}`. Raw chat ids are never returned.
 *
 * @param {Request} request - Request object, body is {@link ConversationsParams}
 */
export default async function main(request: Request): Promise<Response> {
    const params = await readProactiveParams(request);
    if (params instanceof Response) return params;
    const selection = { botId: (params as ConversationsParams).botId };
    try {
        const runtime = await getZaloBotPluginRuntime();
        return await runtime.handleProactiveRequest("conversations", selection);
    } catch {
        return proactiveJson(503, { error: "zalo_bot_unavailable", note: "The Zalo Bot plugin is not ready." });
    }
}
