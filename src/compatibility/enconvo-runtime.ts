import os from "node:os";
import { PLUGIN_ID } from "../plugin/id.ts";
import path from "node:path";
import { NativeAPI, environment } from "@enconvo/api";
import { PLUGIN_VERSION } from "./version.ts";
import { executeCompatibilityRequest, type CompatibilityEnvelope } from "./runner.ts";
import type { HostClient } from "./types.ts";

type LocalApiFn = (route: string, params?: Record<string, unknown>) => Promise<Response>;

/** Host client used inside an Enconvo plugin worker through NativeAPI.localApi. */
export function createWorkerHostClient(localApi?: LocalApiFn): HostClient {
    const callLocalApi: LocalApiFn =
        localApi ??
        ((route, params) =>
            NativeAPI.localApi(route, params as Parameters<typeof NativeAPI.localApi>[1]) as Promise<Response>);
    return {
        async call<T = unknown>(route: string, params: Record<string, unknown> = {}): Promise<T> {
            let outboundParams: Record<string, unknown> = params ?? {};
            if (route === "agent/call" && Array.isArray(outboundParams.context_files)) {
                const normalizedFiles = outboundParams.context_files
                    .map((entry) => {
                        if (typeof entry === "string") return entry;
                        if (entry && typeof entry === "object" && typeof (entry as { reference?: unknown }).reference === "string") {
                            return (entry as { reference: string }).reference;
                        }
                        return null;
                    })
                    .filter((entry): entry is string => entry !== null && entry.length > 0);
                outboundParams = { ...outboundParams, context_files: normalizedFiles };
            }
            const response = await callLocalApi(route, outboundParams);
            const contentType = response.headers?.get?.("content-type") ?? "";
            let body: unknown;
            if (contentType.includes("application/json")) {
                body = await response.json();
            } else {
                const text = await response.text();
                if (!text) {
                    body = {};
                } else {
                    try {
                        body = JSON.parse(text);
                    } catch {
                        body = { message: text };
                    }
                }
            }
            if (!response.ok) {
                const message =
                    body && typeof body === "object"
                        ? String((body as Record<string, unknown>).error || (body as Record<string, unknown>).message || `HTTP ${response.status}`)
                        : `HTTP ${response.status}`;
                throw new Error(`Host route ${route} failed: ${message}`);
            }
            return body as T;
        },
    };
}

export function getWorkerHostVersion(): string {
    const candidate = (environment as { enconvoVersion?: unknown } | undefined)?.enconvoVersion ?? process.env.enconvoVersion;
    return typeof candidate === "string" && candidate.trim() ? candidate.trim() : "unknown";
}

export function getWorkerStateFilePath(): string {
    const supportPath =
        typeof environment.supportPath === "string" && environment.supportPath.trim()
            ? environment.supportPath.trim()
            : path.join(os.homedir(), ".config", "enconvo", ".support", PLUGIN_ID);
    return path.join(supportPath, "compatibility-state.json");
}

export async function runWorkerCompatibilityCheck(input: unknown): Promise<CompatibilityEnvelope> {
    return executeCompatibilityRequest(input, {
        host: createWorkerHostClient(),
        hostVersion: getWorkerHostVersion(),
        pluginVersion: PLUGIN_VERSION,
        stateFilePath: getWorkerStateFilePath(),
    });
}
