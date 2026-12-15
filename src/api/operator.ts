import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/** Body for the private Zalo Bot operator route. */
interface OperatorParams {
    /** Operator action to run through the private pairing/polling boundary. */
    action:
        | "status"
        | "token"
        | "polling/start"
        | "polling/restore"
        | "polling/stop"
        | "pairing/start"
        | "pairing/confirm"
        | "pairing/reject"
        | "disconnect";
    /** Official Zalo Bot token for the `token` action. */
    token?: string;
    /** Pending candidate id for `pairing/confirm` and `pairing/reject`. */
    candidateId?: string;
    /** Pending Zalo user id that must match the candidate for `pairing/confirm`. */
    userId?: string;
}

type ActionRoute = {
    method: "GET" | "POST";
    path: string;
    bodyKeys?: Array<"token" | "candidateId" | "userId">;
};

const ACTION_ROUTES: Record<OperatorParams["action"], ActionRoute> = {
    status: { method: "GET", path: "/operator/status" },
    token: { method: "POST", path: "/operator/token", bodyKeys: ["token"] },
    "polling/start": { method: "POST", path: "/operator/polling/start" },
    "polling/restore": { method: "POST", path: "/operator/polling/restore" },
    "polling/stop": { method: "POST", path: "/operator/polling/stop" },
    "pairing/start": { method: "POST", path: "/operator/pairing/start" },
    "pairing/confirm": { method: "POST", path: "/operator/pairing/confirm", bodyKeys: ["candidateId", "userId"] },
    "pairing/reject": { method: "POST", path: "/operator/pairing/reject", bodyKeys: ["candidateId"] },
    disconnect: { method: "POST", path: "/operator/disconnect" },
};

function noStoreJson(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
        },
    });
}

/**
 * Private operator control for the Zalo Bot bot owner pairing and polling.
 * Actions: `status`, `token`, `polling/start`, `polling/restore`,
 * `polling/stop`, `pairing/start`, `pairing/confirm`, `pairing/reject` and
 * `disconnect`. Responses never contain the bot token.
 *
 * @param {Request} request - Request object, body is {@link OperatorParams}
 * @private
 */
export default async function main(request: Request): Promise<Response> {
    let raw: unknown;
    try {
        raw = await request.json();
    } catch {
        return noStoreJson(400, { error: "invalid_json" });
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return noStoreJson(400, { error: "invalid_request" });
    }
    const params = raw as Partial<OperatorParams>;
    const action = params.action;
    if (typeof action !== "string" || !(action in ACTION_ROUTES)) {
        return noStoreJson(400, { error: "invalid_action" });
    }
    const route = ACTION_ROUTES[action as OperatorParams["action"]];
    let body: Record<string, unknown> | undefined;
    if (route.method === "POST") {
        body = {};
        for (const key of route.bodyKeys ?? []) {
            if (params[key] !== undefined) body[key] = params[key];
        }
    }
    try {
        const runtime = await getZaloBotPluginRuntime();
        const internal = new Request(`http://enconvo.local${route.path}`, {
            method: route.method,
            headers: body === undefined ? undefined : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return await runtime.app.handleOperatorRequest(internal);
    } catch {
        return noStoreJson(500, { error: "operator_request_failed" });
    }
}
