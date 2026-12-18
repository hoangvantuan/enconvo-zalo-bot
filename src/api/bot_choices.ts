import operator from "./operator.ts";

/** @private */
export default async function main(): Promise<Response> {
    const result = await operator(new Request("http://enconvo.local/operator", {
        method: "POST", body: JSON.stringify({ action: "bots/list" }),
    }));
    if (!result.ok) return result;
    const { bots } = await result.json() as { bots: Array<{ id: string; enabled: boolean }> };
    return Response.json(bots.map(({ id, enabled }) => ({
        title: id + " · " + (enabled ? "Enabled" : "Disabled"), value: id,
    })), { headers: { "cache-control": "no-store" } });
}
