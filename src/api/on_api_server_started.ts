import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/**
 * Lifecycle route called by Enconvo when the Local API server starts. It
 * restores Zalo Bot polling only when the operator previously left polling
 * running and still refuses webhook or listener conflicts without replacing
 * anything. Safe to call more than once per launch.
 *
 * @private
 */
export default async function main(_request: Request): Promise<Response> {
    try {
        const runtime = await getZaloBotPluginRuntime();
        return await runtime.restorePollingOnStartup();
    } catch {
        return new Response(
            JSON.stringify({
                error: "polling_restore_failed",
                restored: false,
                message: "Zalo Bot runtime failed to start; polling was not restored.",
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
