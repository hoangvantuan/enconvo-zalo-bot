import type { CompatibilityRequest, CompatibilityTarget } from "./types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
    return typeof value === "string" ? value : undefined;
}

function optionalBoolean(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (value === "true") return true;
    if (value === "false") return false;
    return undefined;
}

/**
 * Maps a Local API route body or command input to the core request. Accepts
 * either a nested `target` object or flat fields for convenience, and never
 * invents an isolated test Project confirmation.
 */
export function parseCompatibilityInput(raw: unknown): CompatibilityRequest {
    const input = isRecord(raw) ? raw : {};
    const actionRaw = input.action;
    const action =
        actionRaw === "start" || actionRaw === "resume" || actionRaw === "status" || actionRaw === "auto"
            ? actionRaw
            : "auto";

    if ("target" in input) {
        if (input.target === null) return { action, target: null };
        if (isRecord(input.target)) {
            return { action, target: { ...(input.target as Partial<CompatibilityTarget>) } };
        }
    }

    const hasFlatTarget =
        "projectId" in input ||
        "agentKey" in input ||
        "workspaceId" in input ||
        "isolatedTestProject" in input ||
        "model" in input ||
        "memoryRead" in input ||
        "memoryWrite" in input;
    if (!hasFlatTarget) return { action };

    const memoryRead = optionalBoolean(input.memoryRead);
    const memoryWrite = optionalBoolean(input.memoryWrite);
    const target: Partial<CompatibilityTarget> = {
        workspaceId: optionalString(input.workspaceId),
        projectId: optionalString(input.projectId) ?? "",
        agentKey: optionalString(input.agentKey) ?? "",
        isolatedTestProject: optionalBoolean(input.isolatedTestProject) === true,
        model: optionalString(input.model),
    };
    if (memoryRead !== undefined || memoryWrite !== undefined) {
        target.memory = { read: memoryRead, write: memoryWrite };
    }
    return { action, target };
}
