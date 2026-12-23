/** Shared body parsing for the public Proactive message routes. */

export function proactiveJson(status: number, body: Record<string, unknown>): Response {
    return new Response(JSON.stringify({ sent: false, ...body }), {
        status,
        headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
        },
    });
}

/** Reads a JSON object body; an empty body counts as `{}`. */
export async function readProactiveParams(request: Request): Promise<Record<string, unknown> | Response> {
    let text = "";
    try {
        text = await request.text();
    } catch {
        return proactiveJson(400, { error: "invalid_request", note: "The request body could not be read." });
    }
    if (text.trim().length === 0) return {};
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch {
        return proactiveJson(400, { error: "invalid_json", note: "The body must be a JSON object." });
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return proactiveJson(400, { error: "invalid_request", note: "The body must be a JSON object." });
    }
    return raw as Record<string, unknown>;
}
