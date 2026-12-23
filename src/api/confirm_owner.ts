import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/**
 * Shows the pending Zalo Bot owner identity in Enconvo's native confirmation
 * dialog and persists the owner only when the operator explicitly confirms.
 * The optional body field `botId` selects one verified bot; it is required
 * when more than one bot is configured and ambiguous requests are refused.
 * A missing pending identity or a cancel action leaves the owner unset.
 * When the dialog could not be shown (no Enconvo window or browser tab to show it in), it answers
 * 409 `confirmation_unavailable` instead of a cancel.
 *
 * @private
 */
export default async function main(request: Request): Promise<Response> {
    let botId: string | undefined;
    try {
        const raw = await request.json();
        if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
            const value = (raw as Record<string, unknown>).botId;
            if (typeof value === "string" && value.trim().length > 0) botId = value.trim();
        }
    } catch {
        // Routes without a body keep the single-bot-compatible behavior.
    }
    try {
        const runtime = await getZaloBotPluginRuntime();
        const outcome = await runtime.confirmPendingOwner(botId);
        const status =
            outcome.error === "bot_selection_required"
                ? 409
                : outcome.error === "bot_not_found"
                  ? 404
                  : outcome.error === "confirmation_unavailable"
                    ? 409
                    : 200;
        return new Response(JSON.stringify(outcome), {
            status,
            headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
            },
        });
    } catch {
        return new Response(
            JSON.stringify({
                confirmed: false,
                action: "none",
                status: null,
                error: "confirmation_failed",
            }),
            {
                status: 500,
                headers: {
                    "content-type": "application/json; charset=utf-8",
                    "cache-control": "no-store",
                },
            },
        );
    }
}
