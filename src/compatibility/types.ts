/** Public types for the host compatibility gate (issue #3 / ADR 0004). */

export interface MemoryPolicy {
    read: boolean;
    write: boolean;
}

/**
 * Plugin-owned safe default: Memory read and write are separate controls and
 * both start off. A check may explicitly request the read-only mode, but write
 * stays disabled for v1 and read-only requires Project-scoped memory_scope=none.
 */
export const DEFAULT_MEMORY_POLICY: Readonly<MemoryPolicy> = Object.freeze({
    read: false,
    write: false,
});

export interface CompatibilityTarget {
    /** Expected Workspace id. Omitted: resolve the current Workspace, never substitute another. */
    workspaceId?: string;
    /** The isolated test Project the operator explicitly selected. */
    projectId: string;
    /** One agent command key in `<extension>|<command>` form. */
    agentKey: string;
    /** The operator confirms this Project is an isolated synthetic test Project. */
    isolatedTestProject: boolean;
    /** Optional model label, recorded for operator reproducibility. */
    model?: string;
    /** Requested effective Memory policy. Defaults to both controls off. */
    memory?: Partial<MemoryPolicy>;
}

export interface NormalizedCompatibilityTarget {
    workspaceId?: string;
    projectId: string;
    agentKey: string;
    isolatedTestProject: boolean;
    model?: string;
    memory: MemoryPolicy;
}

/** Minimal external boundary: Enconvo's Local API, called by route name. */
export interface HostClient {
    call<T = unknown>(route: string, params?: Record<string, unknown>): Promise<T>;
}

export interface ResolvedCompatibilityTarget {
    workspace: {
        id: string;
        name: string;
        scope: "personal" | "client";
    };
    project: {
        id: string;
        title: string;
        exists: boolean;
        isolatedTestProject: boolean;
    };
    agent: {
        key: string;
        extensionName: string;
        commandName: string;
    };
    tools: {
        mode: string;
        policy: Record<string, unknown>;
    };
    sources: {
        kbScope: string;
        attachedKnowledgeBases: string[];
        usedKnowledgeBases: string[];
        forceUseKb: boolean;
        webOnMiss: boolean;
    };
    memory: {
        read: boolean;
        write: boolean;
        scope: string | null;
        defaults: MemoryPolicy;
        controls: {
            readKey: "enable_memory";
            writeKey: "memory_write";
        };
    };
}

export interface CompatibilityAssertions {
    workspaceResolved: boolean;
    projectResolved: boolean;
    agentResolved: boolean;
    toolsResolved: boolean;
    sourcesResolved: boolean;
    memoryControlsSeparate: boolean;
    memoryPolicyMatches: boolean;
    disabledAccessProven: boolean;
    readOnlyNonLearningProven: boolean;
    sessionCreatedInProject: boolean;
    syntheticTurnCompleted: boolean;
    outputCorrelated: boolean;
    agentIdentityMatched: boolean;
    restartResumed: boolean;
    uiProjectSwitchIgnored: boolean;
    sessionContinued: boolean;
}

export interface CompatibilityEvidence {
    schemaVersion: 1;
    checkIdHash: string;
    targetProjectHash: string;
    agentKeyHash: string;
    workspaceIdHash: string;
    sessionIdHash?: string;
    turn1CodeHash?: string;
    turn1AnswerHash?: string;
    turn2PromptHash?: string;
    turn2AnswerHash?: string;
    turnCount: number;
    hostVersion: string;
    pluginVersion: string;
    startedAt: string;
    updatedAt: string;
}

export interface CompatibilityBlocker {
    code: string;
    detail: string;
}

export type CompatibilityResult = "passed" | "blocked" | "awaiting_resume";

export interface CompatibilityReport {
    schemaVersion: 1;
    checkId: string;
    result: CompatibilityResult;
    reason?: string;
    hostVersion: string;
    pluginVersion: string;
    startedAt: string;
    updatedAt: string;
    resolved?: ResolvedCompatibilityTarget;
    assertions: CompatibilityAssertions;
    evidence: CompatibilityEvidence;
    blockers: CompatibilityBlocker[];
}

export type CompatibilityPhase = "awaiting_resume" | "completed" | "blocked";

export interface PersistedCompatibilityState {
    schemaVersion: 1;
    phase: CompatibilityPhase;
    checkId: string;
    target: NormalizedCompatibilityTarget;
    workspaceId: string;
    sessionId: string | null;
    /**
     * Synthetic turn-1 code held only in the checkpoint so resume can ask a
     * short follow-up and verify the host session still knows it. It is never
     * part of the report and is cleared once the check passes.
     */
    turn1Code?: string | null;
    hostVersion: string;
    pluginVersion: string;
    startedAt: string;
    updatedAt: string;
    report: CompatibilityReport;
}

export interface CompatibilityStateStore {
    load(): Promise<PersistedCompatibilityState | null>;
    save(state: PersistedCompatibilityState): Promise<void>;
}

export interface CompatibilityRuntimeOptions {
    host: HostClient;
    store: CompatibilityStateStore;
    hostVersion: string;
    pluginVersion: string;
    now?: () => string;
    createId?: () => string;
    createNonce?: () => string;
}

export interface CompatibilityRequest {
    action?: "auto" | "start" | "resume" | "status";
    target?: Partial<CompatibilityTarget> | null;
}

export const REQUIRED_PASSED_ASSERTIONS: ReadonlyArray<keyof CompatibilityAssertions> = [
    "workspaceResolved",
    "projectResolved",
    "agentResolved",
    "toolsResolved",
    "sourcesResolved",
    "memoryControlsSeparate",
    "memoryPolicyMatches",
    "sessionCreatedInProject",
    "syntheticTurnCompleted",
    "outputCorrelated",
    "agentIdentityMatched",
    "restartResumed",
    "uiProjectSwitchIgnored",
    "sessionContinued",
];
