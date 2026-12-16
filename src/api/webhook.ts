import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/**
 * Authenticated Zalo Bot webhook receiver. Only a POST carrying the configured
 * `X-Bot-Api-Secret-Token` and a valid provider payload reaches durable intake.
 * Operator controls stay on the private Local API routes.
 *
 * @param {Request} request - Inbound Zalo webhook request
 * @private
 */
export default async function main(request: Request): Promise<Response> {
    try {
        const runtime = await getZaloBotPluginRuntime();
        return await runtime.handleWebhookRequest(request);
    } catch {
        return new Response(JSON.stringify({ error: "webhook_unavailable" }), {
            status: 503,
            headers: {
                "content-type": "application/json; charset=utf-8",
                "cache-control": "no-store",
            },
        });
    }
}
