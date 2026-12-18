export const READ_MEMORY_KEY = "enable_memory" as const;
export const WRITE_MEMORY_KEY = "memory_write" as const;
export const SCOPE_MEMORY_KEY = "memory_scope" as const;
export const PROJECT_MEMORY_SCOPE = "none" as const;

export type MemoryPolicyBlockerCode =
    | "memory_controls_unsupported"
    | "memory_controls_mismatch"
    | "memory_policy_not_disabled";

export interface EffectiveMemoryPolicy {
    read: boolean;
    write: false;
    scope: string | null;
}

export type MemoryPolicyResult =
    | { ok: true; policy: EffectiveMemoryPolicy }
    | { ok: false; code: MemoryPolicyBlockerCode; detail: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapValue(value: unknown): unknown {
    if (isRecord(value) && "value" in value) return value.value;
    return value;
}

function toBooleanStrict(value: unknown): boolean | null {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
    return null;
}

function normalizeScope(value: unknown): string | null {
    const raw = unwrapValue(value);
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed ? trimmed : null;
}

export function evaluateMemoryPolicy(input: {
    config: Record<string, unknown>;
    preferences: Array<Record<string, unknown>>;
    allowProjectReadOnly: boolean;
    requested?: { read: boolean; write: boolean };
}): MemoryPolicyResult {
    const hasReadControl = input.preferences.some((pref) => pref.name === READ_MEMORY_KEY);
    const hasWriteControl = input.preferences.some((pref) => pref.name === WRITE_MEMORY_KEY);
    if (!hasReadControl || !hasWriteControl) {
        return {
            ok: false,
            code: "memory_controls_unsupported",
            detail: "The host does not expose separate Memory read and write controls.",
        };
    }
    const effectiveRead = toBooleanStrict(unwrapValue(input.config[READ_MEMORY_KEY]));
    const effectiveWrite = toBooleanStrict(unwrapValue(input.config[WRITE_MEMORY_KEY]));
    if (effectiveRead === null || effectiveWrite === null) {
        return {
            ok: false,
            code: "memory_controls_mismatch",
            detail: "Memory read/write values could not be read as booleans.",
        };
    }
    if (
        input.requested &&
        (effectiveRead !== input.requested.read || effectiveWrite !== input.requested.write)
    ) {
        return {
            ok: false,
            code: "memory_controls_mismatch",
            detail: "The host's effective Memory read/write settings do not match the requested policy.",
        };
    }
    if (effectiveWrite === true) {
        return {
            ok: false,
            code: "memory_policy_not_disabled",
            detail: "Memory write must be disabled before this conversation may run.",
        };
    }
    const scope = normalizeScope(input.config[SCOPE_MEMORY_KEY]);
    if (!effectiveRead) {
        return { ok: true, policy: { read: false, write: false, scope } };
    }
    if (!input.allowProjectReadOnly) {
        return {
            ok: false,
            code: "memory_policy_not_disabled",
            detail: "Memory read and write must both be disabled for this conversation.",
        };
    }
    const hasScopeControl = input.preferences.some((pref) => pref.name === SCOPE_MEMORY_KEY);
    if (!hasScopeControl) {
        return {
            ok: false,
            code: "memory_controls_unsupported",
            detail: "The host does not expose the Memory scope control.",
        };
    }
    const rawScope = unwrapValue(input.config[SCOPE_MEMORY_KEY]);
    if (typeof rawScope !== "string" || rawScope.trim() === "") {
        return {
            ok: false,
            code: "memory_controls_mismatch",
            detail: "Memory scope could not be read as a known value.",
        };
    }
    if (scope !== PROJECT_MEMORY_SCOPE) {
        return {
            ok: false,
            code: "memory_policy_not_disabled",
            detail: "Only Project-scoped read-only Memory (memory_scope=none) is allowed when Memory read is enabled.",
        };
    }
    return { ok: true, policy: { read: true, write: false, scope: PROJECT_MEMORY_SCOPE } };
}
