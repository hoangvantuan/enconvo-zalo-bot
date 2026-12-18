import type { HostClient } from "./types.ts";

export class HostRouteError extends Error {
    route: string;
    status?: number;

    constructor(route: string, message: string, status?: number) {
        super(message);
        this.name = "HostRouteError";
        this.route = route;
        this.status = status;
    }
}

/** Host client for the out-of-worker runner: POSTs JSON to Enconvo's local server. */
export function createHttpHostClient(baseUrl = "http://127.0.0.1:54535"): HostClient {
    const base = baseUrl.replace(/\/+$/, "");
    return {
        async call<T = unknown>(route: string, params: Record<string, unknown> = {}): Promise<T> {
            let response: Response;
            try {
                response = await fetch(`${base}/${route.replace(/^\/+/, "")}`, {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify(params ?? {}),
                });
            } catch (error) {
                throw new HostRouteError(route, `route request failed: ${error instanceof Error ? error.message : String(error)}`);
            }
            const body = await response.json().catch(() => ({}));
            if (!response.ok) {
                const message =
                    body && typeof body === "object"
                        ? String((body as any).error || (body as any).message || `HTTP ${response.status}`)
                        : `HTTP ${response.status}`;
                throw new HostRouteError(route, message, response.status);
            }
            return body as T;
        },
    };
}
