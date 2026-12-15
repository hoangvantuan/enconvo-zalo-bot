import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/**
 * Shows the pending Zalo Bot owner identity in Enconvo's native confirmation
 * dialog and persists the owner only when the operator explicitly confirms.
 * A missing pending identity or a cancel action leaves the owner unset.
 *
 * @private
 */
export default async function main(_request: Request): Promise<Response> {
    try {
        const runtime = await getZaloBotPluginRuntime();
        const outcome = await runtime.confirmPendingOwner();
        return new Response(JSON.stringify(outcome), {
            status: 200,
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
