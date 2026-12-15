import http from "node:http";

import type { ZaloBotApp } from "./types.ts";

export interface OperatorServerOptions {
    host?: string;
    port?: number;
}

export interface RunningOperatorServer {
    url: string;
    host: string;
    port: number;
    close(): Promise<void>;
}

/** Serves the operator request handler on a loopback address for local use and tests. */
export async function startOperatorServer(app: ZaloBotApp, options: OperatorServerOptions = {}): Promise<RunningOperatorServer> {
    const host = options.host ?? "127.0.0.1";
    let boundPort = 0;
    const server = http.createServer(async (nodeRequest, nodeResponse) => {
        try {
            const chunks: Buffer[] = [];
            for await (const chunk of nodeRequest) chunks.push(Buffer.from(chunk));
            const method = nodeRequest.method ?? "GET";
            const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
            const headers = new Headers();
            for (const [key, value] of Object.entries(nodeRequest.headers)) {
                if (Array.isArray(value)) {
                    for (const item of value) headers.append(key, item);
                } else if (value !== undefined) {
                    headers.set(key, value);
                }
            }
            const request = new Request(`http://${host}:${boundPort}${nodeRequest.url ?? "/"}`, {
                method,
                headers,
                body: method === "GET" || method === "HEAD" ? undefined : body,
            });
            const response = await app.handleOperatorRequest(request);
            const responseBody = Buffer.from(await response.arrayBuffer());
            const responseHeaders: Record<string, string> = {};
            response.headers.forEach((value, key) => {
                responseHeaders[key] = value;
            });
            nodeResponse.writeHead(response.status, responseHeaders);
            nodeResponse.end(responseBody);
        } catch {
            if (!nodeResponse.headersSent) {
                nodeResponse.writeHead(500, { "content-type": "application/json; charset=utf-8" });
            }
            nodeResponse.end(JSON.stringify({ error: "internal_error" }));
        }
    });
    await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("operator server did not bind a TCP port");
    boundPort = address.port;
    return {
        url: `http://${host}:${address.port}`,
        host: address.address,
        port: address.port,
        async close() {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}
