import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/** Body for the private Zalo Bot operator route. */
interface OperatorParams {
    /** Operator action to run through the private pairing/polling/binding boundary. */
    action:
        | "status"
        | "bots/list"
        | "bots/add"
        | "bots/edit"
        | "bots/enable"
        | "bots/disable"
        | "token"
        | "polling/start"
        | "polling/restore"
        | "polling/stop"
        | "webhook/start"
        | "webhook/stop"
        | "pairing/start"
        | "pairing/confirm"
        | "pairing/reject"
        | "disconnect"
        | "agent/set"
        | "group/set"
        | "group/get"
        | "binding/set"
        | "binding/get"
        | "binding/list"
        | "binding/remove"
        | "delivery/list"
        | "delivery/reconcile"
        | "maintenance/pause"
        | "maintenance/resume"
        | "retention/set"
        | "media/purge";
    /** Verified Enconvo bot id; required when more than one bot is configured. */
    botId?: string;
    /** Official Zalo Bot token for the `token` action. */
    token?: string;
    /** Public HTTPS receiver URL for `webhook/start`. */
    url?: string;
    /** Explicit approval to replace an existing Zalo webhook for `webhook/start`. */
    replaceExisting?: boolean;
    /** Pending candidate id for `pairing/confirm` and `pairing/reject`. */
    candidateId?: string;
    /** Pending Zalo user id that must match the candidate for `pairing/confirm`. */
    userId?: string;
    /** Conversation chat id for binding actions. */
    chatId?: string;
    /** Explicit Project id for `binding/set`. */
    projectId?: string;
    /** Agent command key in <extension>|<command> form for `binding/set`. */
    agentKey?: string;
    enabled?: boolean;
    /** Expected Workspace id for `binding/set`; omitted resolves current only. */
    workspaceId?: string;
    /** Conversation type for `binding/set`; Groups stay disabled. */
    chatType?: string;
    /** Message id of a queued delivery chunk for `delivery/reconcile`. */
    messageId?: string;
    /** Chunk index within a queued delivery message for `delivery/reconcile`. */
    chunkIndex?: number;
    /** Operator reconciliation decision for `delivery/reconcile`. */
    outcome?: "delivered" | "not_delivered";
    /** Optional external receipt id when confirming a delivered chunk. */
    receiptId?: string;
    /** Positive integer retention amount for `retention/set`. */
    retentionValue?: number;
    /** "hours" or "days" for `retention/set`. */
    retentionUnit?: string;
    /** Explicit sources cleared for the whole destination Group on `binding/set`. */
    groupClearedKnowledgeBases?: string[];
}

type BodyKey =
    | "token"
    | "candidateId"
    | "userId"
    | "chatId"
    | "projectId"
    | "agentKey"
    | "enabled"
    | "workspaceId"
    | "chatType"
    | "messageId"
    | "chunkIndex"
    | "outcome"
    | "receiptId"
    | "url"
    | "replaceExisting"
    | "retentionValue"
    | "retentionUnit"
    | "groupClearedKnowledgeBases";

type ActionRoute = {
    method: "GET" | "POST";
    path: string;
    bodyKeys?: BodyKey[];
};

const ACTION_ROUTES: Record<OperatorParams["action"], ActionRoute> = {
    "bots/enable": { method: "POST", path: "/operator/bots/enable" },
    "bots/disable": { method: "POST", path: "/operator/bots/disable" },
    "bots/list": { method: "GET", path: "/operator/bots/list" },
    "bots/edit": { method: "POST", path: "/operator/bots/edit", bodyKeys: ["token"] },
    "bots/add": { method: "POST", path: "/operator/bots/add", bodyKeys: ["token"] },
    status: { method: "GET", path: "/operator/status" },
    token: { method: "POST", path: "/operator/token", bodyKeys: ["token"] },
    "polling/start": { method: "POST", path: "/operator/polling/start" },
    "polling/restore": { method: "POST", path: "/operator/polling/restore" },
    "polling/stop": { method: "POST", path: "/operator/polling/stop" },
    "webhook/start": { method: "POST", path: "/operator/webhook/start", bodyKeys: ["url", "replaceExisting"] },
    "webhook/stop": { method: "POST", path: "/operator/webhook/stop" },
    "pairing/start": { method: "POST", path: "/operator/pairing/start" },
    "pairing/confirm": { method: "POST", path: "/operator/pairing/confirm", bodyKeys: ["candidateId", "userId"] },
    "pairing/reject": { method: "POST", path: "/operator/pairing/reject", bodyKeys: ["candidateId"] },
    disconnect: { method: "POST", path: "/operator/disconnect" },
    "agent/set": { method: "POST", path: "/operator/agent/set", bodyKeys: ["agentKey", "enabled"] },
    "group/set": { method: "POST", path: "/operator/group/set", bodyKeys: ["chatId", "enabled", "groupClearedKnowledgeBases"] },
    "group/get": { method: "POST", path: "/operator/group/get", bodyKeys: ["chatId"] },
    "binding/set": {
        method: "POST",
        path: "/operator/binding/set",
        bodyKeys: ["chatId", "projectId", "agentKey", "workspaceId", "chatType", "groupClearedKnowledgeBases"],
    },
    "binding/get": { method: "POST", path: "/operator/binding/get", bodyKeys: ["chatId"] },
    "binding/list": { method: "POST", path: "/operator/binding/list" },
    "binding/remove": { method: "POST", path: "/operator/binding/remove", bodyKeys: ["chatId"] },
    "delivery/list": { method: "GET", path: "/operator/delivery/list" },
    "delivery/reconcile": {
        method: "POST",
        path: "/operator/delivery/reconcile",
        bodyKeys: ["messageId", "chunkIndex", "outcome", "receiptId"],
    },
    "maintenance/pause": { method: "POST", path: "/operator/maintenance/pause" },
    "maintenance/resume": { method: "POST", path: "/operator/maintenance/resume" },
    "retention/set": {
        method: "POST",
        path: "/operator/retention/set",
        bodyKeys: ["retentionValue", "retentionUnit"],
    },
    "media/purge": { method: "POST", path: "/operator/media/purge" },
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
 * Private operator control for the Zalo Bot bot owner pairing, polling,
 * per-bot/per-chat Project Bindings, redacted per-chunk delivery
 * reconciliation and persisted Maintenance pause/resume. Actions: `status`,
 * `token`, `polling/start`, `polling/restore`, `polling/stop`, `pairing/start`,
 * `pairing/confirm`, `pairing/reject`, `disconnect`, `binding/set`,
 * `binding/get`, `binding/list`, `binding/remove`, `delivery/list`,
 * `delivery/reconcile`, `maintenance/pause`, `maintenance/resume`,
 * `retention/set` and `media/purge`. Responses
 * never contain a bot token, message body, file path or raw chat id. When more
 * than one verified bot is configured, `botId` must be supplied explicitly;
 * ambiguous requests are refused.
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
    let selectorSuffix = "";
    if (params.botId !== undefined) {
        if (typeof params.botId !== "string" || params.botId.trim() === "") {
            return noStoreJson(400, { error: "invalid_bot_selection" });
        }
        selectorSuffix = `?botId=${encodeURIComponent(params.botId.trim())}`;
    }
    try {
        const runtime = await getZaloBotPluginRuntime();
        const internal = new Request(`http://enconvo.local${route.path}${selectorSuffix}`, {
            method: route.method,
            headers: body === undefined ? undefined : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        return await runtime.app.handleOperatorRequest(internal);
    } catch {
        return noStoreJson(500, { error: "operator_request_failed" });
    }
}
