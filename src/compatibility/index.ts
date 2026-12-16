import crypto from "node:crypto";
import type {
    CompatibilityAssertions,
    CompatibilityBlocker,
    CompatibilityEvidence,
    CompatibilityReport,
    CompatibilityRequest,
    CompatibilityRuntimeOptions,
    CompatibilityStateStore,
    CompatibilityTarget,
    HostClient,
    MemoryPolicy,
    NormalizedCompatibilityTarget,
    PersistedCompatibilityState,
    ResolvedCompatibilityTarget,
} from "./types.ts";

export { DEFAULT_MEMORY_POLICY, REQUIRED_PASSED_ASSERTIONS } from "./types.ts";
export type {
    CompatibilityAssertions,
    CompatibilityBlocker,
    CompatibilityEvidence,
    CompatibilityPhase,
    CompatibilityReport,
    CompatibilityRequest,
    CompatibilityRuntimeOptions,
    CompatibilityStateStore,
    CompatibilityTarget,
    CompatibilityTarget as CompatibilityTargetInput,
    HostClient,
    MemoryPolicy,
    NormalizedCompatibilityTarget,
    PersistedCompatibilityState,
    ResolvedCompatibilityTarget,
} from "./types.ts";
export { FileCompatibilityStateStore } from "./store.ts";
export { createHttpHostClient, HostRouteError } from "./host.ts";
export { PLUGIN_VERSION } from "./version.ts";

import { DEFAULT_MEMORY_POLICY } from "./types.ts";

const READ_MEMORY_KEY = "enable_memory" as const;
const WRITE_MEMORY_KEY = "memory_write" as const;

function sha256(value: string): string {
    return crypto.createHash("sha256").update(value).digest("hex");
}

function emptyAssertions(): CompatibilityAssertions {
    return {
        workspaceResolved: false,
        projectResolved: false,
        agentResolved: false,
        toolsResolved: false,
        sourcesResolved: false,
        memoryControlsSeparate: false,
        memoryPolicyMatches: false,
        disabledAccessProven: false,
        readOnlyNonLearningProven: false,
        sessionCreatedInProject: false,
        syntheticTurnCompleted: false,
        outputCorrelated: false,
        agentIdentityMatched: false,
        restartResumed: false,
        uiProjectSwitchIgnored: false,
        sessionContinued: false,
    };
}

function defaultNow(): string {
    return new Date().toISOString();
}

function defaultCreateId(): string {
    return crypto.randomUUID();
}

function defaultCreateNonce(): string {
    return crypto.randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unwrapValue(value: unknown): unknown {
    if (isRecord(value) && "value" in value) return value.value;
    return value;
}

function toBoolean(value: unknown): boolean {
    if (value === true || value === "true") return true;
    if (value === false || value === "false" || value === undefined || value === null) return false;
    return Boolean(value);
}

function toBooleanStrict(value: unknown): boolean | null {
    if (value === true || value === "true") return true;
    if (value === false || value === "false") return false;
    return null;
}

function toStringArray(value: unknown): string[] {
    const unwrapped = unwrapValue(value);
    if (!Array.isArray(unwrapped)) return [];
    return unwrapped.filter((entry): entry is string => typeof entry === "string");
}

function normalizeTarget(raw: unknown): { target: NormalizedCompatibilityTarget } | { blocker: CompatibilityBlocker } {
    if (!isRecord(raw)) {
        return { blocker: { code: "project_id_required", detail: "A Project id must be selected explicitly." } };
    }
    const projectId = typeof raw.projectId === "string" ? raw.projectId.trim() : "";
    if (!projectId) {
        return { blocker: { code: "project_id_required", detail: "A Project id must be selected explicitly." } };
    }
    if (raw.isolatedTestProject !== true) {
        return {
            blocker: {
                code: "isolated_project_not_confirmed",
                detail: "The operator must confirm the selected Project is an isolated synthetic test Project.",
            },
        };
    }
    const agentKey = typeof raw.agentKey === "string" ? raw.agentKey.trim() : "";
    const agentMatch = /^([^|]+)\|([^|]+)$/.exec(agentKey);
    if (!agentMatch) {
        return {
            blocker: {
                code: "agent_key_invalid",
                detail: "The agent must be named as one command key in <extension>|<command> form.",
            },
        };
    }
    const workspaceId =
        typeof raw.workspaceId === "string" && raw.workspaceId.trim() ? raw.workspaceId.trim() : undefined;
    const model = typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : undefined;
    const memoryInput = isRecord(raw.memory) ? raw.memory : {};
    const read = memoryInput.read === undefined ? DEFAULT_MEMORY_POLICY.read : toBoolean(memoryInput.read);
    const write = memoryInput.write === undefined ? DEFAULT_MEMORY_POLICY.write : toBoolean(memoryInput.write);
    return {
        target: {
            workspaceId,
            projectId,
            agentKey,
            isolatedTestProject: true,
            model,
            memory: { read, write },
        },
    };
}

interface ResolveOutcome {
    resolved?: ResolvedCompatibilityTarget;
    assertions: CompatibilityAssertions;
    blocker?: CompatibilityBlocker;
}

async function resolveTarget(
    host: HostClient,
    target: NormalizedCompatibilityTarget,
): Promise<ResolveOutcome> {
    const assertions = emptyAssertions();

    // Workspace: resolve only the explicitly expected or current Workspace.
    let workspaceResponse: unknown;
    try {
        workspaceResponse = await host.call("enconvo/workspaces/index", {});
    } catch {
        return {
            assertions,
            blocker: { code: "workspace_unresolved", detail: "The host did not answer the Workspace lookup." },
        };
    }
    const workspaceCurrent =
        isRecord(workspaceResponse) && typeof workspaceResponse.current === "string"
            ? workspaceResponse.current.trim()
            : "";
    const workspaces =
        isRecord(workspaceResponse) && Array.isArray(workspaceResponse.workspaces)
            ? workspaceResponse.workspaces.filter(isRecord)
            : [];
    if (target.workspaceId !== undefined && workspaceCurrent !== target.workspaceId) {
        return {
            assertions,
            blocker: {
                code: "workspace_mismatch",
                detail: "The current Workspace does not match the requested Workspace; no fallback was attempted.",
            },
        };
    }
    const workspaceId = workspaceCurrent;
    if (!workspaceId) {
        return {
            assertions,
            blocker: { code: "workspace_unresolved", detail: "The host did not resolve a Workspace id." },
        };
    }
    const workspaceEntry = workspaces.find((entry) => entry.id === workspaceId);
    const workspaceName =
        workspaceEntry && typeof workspaceEntry.name === "string" && workspaceEntry.name.trim()
            ? workspaceEntry.name.trim()
            : workspaceId;
    assertions.workspaceResolved = true;

    // Project: match the explicitly selected Project by id, never the first or
    // most recently active row that a UI switch could change.
    let projectsResponse: unknown;
    try {
        projectsResponse = await host.call("search/project/list", {});
    } catch {
        return {
            assertions,
            blocker: { code: "project_unresolved", detail: "The host did not answer the Project lookup." },
        };
    }
    const projects =
        isRecord(projectsResponse) && Array.isArray(projectsResponse.projects)
            ? projectsResponse.projects.filter(isRecord)
            : [];
    const project = projects.find((entry) => entry.id === target.projectId);
    if (!project) {
        return {
            assertions,
            blocker: {
                code: "project_unresolved",
                detail: "The selected Project was not found; Personal was not used as a fallback.",
            },
        };
    }
    if (project.archivedAt !== null && project.archivedAt !== undefined && project.archivedAt !== 0) {
        return {
            assertions,
            blocker: { code: "project_archived", detail: "The selected Project is archived." },
        };
    }
    assertions.projectResolved = true;

    // Agent config and Memory preference definitions.
    let configResponse: unknown;
    let preferencesResponse: unknown;
    try {
        configResponse = await host.call("enconvo/get_command_config", { commandKey: target.agentKey });
        preferencesResponse = await host.call("config/preferences", { commandKey: target.agentKey });
    } catch {
        return {
            assertions,
            blocker: { code: "agent_unresolved", detail: "The host did not return the selected Agent's settings." },
        };
    }
    if (!isRecord(configResponse)) {
        return {
            assertions,
            blocker: { code: "agent_unresolved", detail: "The host returned no settings for the selected Agent." },
        };
    }
    const [extensionName, commandName] = target.agentKey.split("|") as [string, string];
    assertions.agentResolved = true;

    const rawToolAccess = unwrapValue(configResponse.tool_access);
    const toolPolicy: Record<string, unknown> = isRecord(rawToolAccess) ? { ...rawToolAccess } : { mode: "auto" };
    const toolMode = typeof toolPolicy.mode === "string" && toolPolicy.mode.trim() ? toolPolicy.mode.trim() : "auto";
    assertions.toolsResolved = true;

    const kbScopeRaw = unwrapValue(configResponse.kb_scope);
    const sources = {
        kbScope: typeof kbScopeRaw === "string" && kbScopeRaw.trim() ? kbScopeRaw.trim() : "all",
        attachedKnowledgeBases: toStringArray(configResponse.attached_knowledge_base),
        usedKnowledgeBases: toStringArray(configResponse.used_knowledge_bases),
        forceUseKb: toBoolean(unwrapValue(configResponse.force_use_kb)),
        webOnMiss: toBoolean(unwrapValue(configResponse.kb_web_on_miss)),
    };
    assertions.sourcesResolved = true;

    const preferences =
        isRecord(preferencesResponse) && Array.isArray(preferencesResponse.preferences)
            ? preferencesResponse.preferences.filter(isRecord)
            : [];
    const hasReadControl = preferences.some((pref) => pref.name === READ_MEMORY_KEY);
    const hasWriteControl = preferences.some((pref) => pref.name === WRITE_MEMORY_KEY);
    assertions.memoryControlsSeparate = hasReadControl && hasWriteControl;
    if (!assertions.memoryControlsSeparate) {
        return {
            assertions,
            blocker: {
                code: "memory_controls_unsupported",
                detail: "The host does not expose separate Memory read and write controls.",
            },
        };
    }

    const effectiveRead = toBooleanStrict(unwrapValue(configResponse[READ_MEMORY_KEY]));
    const effectiveWrite = toBooleanStrict(unwrapValue(configResponse[WRITE_MEMORY_KEY]));
    const requestedRead = target.memory.read;
    const requestedWrite = target.memory.write;
    if (effectiveRead === null || effectiveWrite === null) {
        return {
            assertions,
            blocker: {
                code: "memory_controls_mismatch",
                detail: "The host's effective Memory read/write values could not be read as booleans.",
            },
        };
    }
    if (effectiveRead !== requestedRead || effectiveWrite !== requestedWrite) {
        return {
            assertions,
            blocker: {
                code: "memory_controls_mismatch",
                detail: "The host's effective Memory read/write settings do not match the requested policy.",
            },
        };
    }
    assertions.memoryPolicyMatches = true;
    assertions.disabledAccessProven = requestedRead === false && requestedWrite === false;
    assertions.readOnlyNonLearningProven = requestedRead === true && requestedWrite === false;

    const resolved: ResolvedCompatibilityTarget = {
        workspace: {
            id: workspaceId,
            name: workspaceName,
            scope: workspaceId === "personal" ? "personal" : "client",
        },
        project: {
            id: target.projectId,
            title: typeof project.title === "string" ? project.title : target.projectId,
            exists: project.exists !== false,
            isolatedTestProject: target.isolatedTestProject,
        },
        agent: {
            key: target.agentKey,
            extensionName,
            commandName,
        },
        tools: {
            mode: toolMode,
            policy: toolPolicy,
        },
        sources,
        memory: {
            read: requestedRead,
            write: requestedWrite,
            defaults: { read: DEFAULT_MEMORY_POLICY.read, write: DEFAULT_MEMORY_POLICY.write },
            controls: { readKey: READ_MEMORY_KEY, writeKey: WRITE_MEMORY_KEY },
        },
    };
    return { resolved, assertions };
}

function baseEvidence(input: {
    checkId: string;
    target: NormalizedCompatibilityTarget;
    workspaceId: string;
    hostVersion: string;
    pluginVersion: string;
    startedAt: string;
    updatedAt: string;
}): CompatibilityEvidence {
    return {
        schemaVersion: 1,
        checkIdHash: sha256(input.checkId),
        targetProjectHash: sha256(input.target.projectId),
        agentKeyHash: sha256(input.target.agentKey),
        workspaceIdHash: sha256(input.workspaceId),
        turnCount: 0,
        hostVersion: input.hostVersion,
        pluginVersion: input.pluginVersion,
        startedAt: input.startedAt,
        updatedAt: input.updatedAt,
    };
}

function blockedReport(input: {
    checkId: string;
    hostVersion: string;
    pluginVersion: string;
    startedAt: string;
    updatedAt: string;
    target?: NormalizedCompatibilityTarget;
    workspaceId?: string;
    resolved?: ResolvedCompatibilityTarget;
    assertions: CompatibilityAssertions;
    evidence?: CompatibilityEvidence;
    blocker: CompatibilityBlocker;
}): CompatibilityReport {
    const evidence =
        input.evidence ??
        baseEvidence({
            checkId: input.checkId,
            target:
                input.target ??
                ({
                    projectId: "",
                    agentKey: "",
                    isolatedTestProject: false,
                    memory: { ...DEFAULT_MEMORY_POLICY },
                } as NormalizedCompatibilityTarget),
            workspaceId: input.workspaceId ?? "",
            hostVersion: input.hostVersion,
            pluginVersion: input.pluginVersion,
            startedAt: input.startedAt,
            updatedAt: input.updatedAt,
        });
    evidence.updatedAt = input.updatedAt;
    return {
        schemaVersion: 1,
        checkId: input.checkId,
        result: "blocked",
        reason: input.blocker.code,
        hostVersion: input.hostVersion,
        pluginVersion: input.pluginVersion,
        startedAt: input.startedAt,
        updatedAt: input.updatedAt,
        resolved: input.resolved,
        assertions: input.assertions,
        evidence,
        blockers: [input.blocker],
    };
}

interface TurnOutcome {
    answer?: string;
    assertions: CompatibilityAssertions;
    blocker?: CompatibilityBlocker;
}

function verifyAgentTurn(
    response: unknown,
    expectedAgentKey: string,
    expectedCode: string,
    assertions: CompatibilityAssertions,
): TurnOutcome {
    if (!isRecord(response)) {
        return {
            assertions,
            blocker: { code: "synthetic_turn_failed", detail: "The host returned no agent response." },
        };
    }
    if (response.agent !== expectedAgentKey) {
        return {
            assertions,
            blocker: {
                code: "agent_identity_mismatch",
                detail: "The correlated response named a different Agent than the selected Agent.",
            },
        };
    }
    assertions.agentIdentityMatched = true;
    if (typeof response.error === "string" && response.error.trim()) {
        return {
            assertions,
            blocker: { code: "synthetic_turn_failed", detail: "The synthetic turn returned an error." },
        };
    }
    if (response.status !== "done") {
        return {
            assertions,
            blocker: { code: "synthetic_turn_failed", detail: "The synthetic turn did not finish with done status." },
        };
    }
    if (response.question !== undefined && response.question !== null) {
        return {
            assertions,
            blocker: { code: "synthetic_turn_question", detail: "The synthetic turn asked a question instead of finishing." },
        };
    }
    const answer = typeof response.answer === "string" ? response.answer : "";
    if (!answer.includes(expectedCode)) {
        return {
            assertions,
            blocker: {
                code: "output_not_correlated",
                detail: "The final output did not contain the synthetic turn's correlation code.",
            },
        };
    }
    assertions.syntheticTurnCompleted = true;
    assertions.outputCorrelated = true;
    return { answer, assertions };
}

async function saveState(
    store: CompatibilityStateStore,
    phase: PersistedCompatibilityState["phase"],
    report: CompatibilityReport,
    target: NormalizedCompatibilityTarget,
    workspaceId: string,
    sessionId: string | null,
    turn1Code: string | null = null,
): Promise<void> {
    if (!workspaceId && !report.resolved?.workspace.id) return;
    const state: PersistedCompatibilityState = {
        schemaVersion: 1,
        phase,
        checkId: report.checkId,
        target,
        workspaceId: report.resolved?.workspace.id ?? workspaceId,
        sessionId,
        turn1Code,
        hostVersion: report.hostVersion,
        pluginVersion: report.pluginVersion,
        startedAt: report.startedAt,
        updatedAt: report.updatedAt,
        report,
    };
    await store.save(state);
}

export async function runCompatibilityCheck(
    runtime: CompatibilityRuntimeOptions,
    request: CompatibilityRequest = {},
): Promise<CompatibilityReport> {
    const now = runtime.now ?? defaultNow;
    const createId = runtime.createId ?? defaultCreateId;
    const createNonce = runtime.createNonce ?? defaultCreateNonce;
    const action = request.action ?? "auto";
    const existing = await runtime.store.load();

    // Status is a pure read of the saved, redacted report.
    if (action === "status") {
        if (existing) return existing.report;
        const at = now();
        const checkId = createId();
        return blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: at,
            updatedAt: at,
            assertions: emptyAssertions(),
            blocker: { code: "no_check_state", detail: "No compatibility check has been started yet." },
        });
    }

    const versionsMatch = (state: PersistedCompatibilityState | null): boolean =>
        state !== null &&
        state.hostVersion === runtime.hostVersion &&
        state.pluginVersion === runtime.pluginVersion;

    if (action === "resume") {
        if (!existing) {
            const at = now();
            return blockedReport({
                checkId: createId(),
                hostVersion: runtime.hostVersion,
                pluginVersion: runtime.pluginVersion,
                startedAt: at,
                updatedAt: at,
                assertions: emptyAssertions(),
                blocker: { code: "no_check_state", detail: "There is no compatibility check to resume." },
            });
        }
        const outcome = await resumePersisted(runtime, existing, now);
        return persistBlockedResume(runtime, existing, outcome);
    }

    if (action === "auto" && existing) {
        if (!versionsMatch(existing)) {
            // Host or plugin upgrade: never reuse old evidence. Start a fresh
            // synthetic check if a target is available.
            const targetSource = request.target ?? existing.target;
            return startCheck(runtime, targetSource, now, createId, createNonce);
        }
        if (existing.phase === "awaiting_resume") {
            const outcome = await resumePersisted(runtime, existing, now);
            return persistBlockedResume(runtime, existing, outcome);
        }
        if (existing.phase === "completed") {
            return existing.report;
        }
        return existing.report;
    }


    // start (and auto with no state or blocked state)
    const targetSource = request.target ?? existing?.target;
    return startCheck(runtime, targetSource, now, createId, createNonce);
}

async function startCheck(
    runtime: CompatibilityRuntimeOptions,
    rawTarget: unknown,
    now: () => string,
    createId: () => string,
    createNonce: () => string,
): Promise<CompatibilityReport> {
    const startedAt = now();
    const checkId = createId();
    const normalized = normalizeTarget(rawTarget);
    if ("blocker" in normalized) {
        return blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt,
            updatedAt: now(),
            assertions: emptyAssertions(),
            blocker: normalized.blocker,
        });
    }
    const target = normalized.target;

    // Fail closed before touching a session when the operator asks for learning.
    if (target.memory.write) {
        return blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt,
            updatedAt: now(),
            target,
            assertions: emptyAssertions(),
            blocker: {
                code: "memory_write_not_allowed",
                detail: "Memory write (learning) is not allowed for this compatibility check.",
            },
        });
    }

    const resolution = await resolveTarget(runtime.host, target);
    if (resolution.blocker || !resolution.resolved) {
        const report = blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt,
            updatedAt: now(),
            target,
            resolved: resolution.resolved,
            assertions: resolution.assertions,
            blocker:
                resolution.blocker ?? {
                    code: "target_unresolved",
                    detail: "The selected compatibility target could not be resolved.",
                },
        });
        await saveState(runtime.store, "blocked", report, target, "", null);
        return report;
    }
    const resolved = resolution.resolved;
    const assertions: CompatibilityAssertions = { ...resolution.assertions };

    const sessionId = createId();
    const nonce = createNonce();
    const token = `ZB-COMPAT-${nonce}`;
    const startedUpdate = now();
    let evidence = baseEvidence({
        checkId,
        target,
        workspaceId: resolved.workspace.id,
        hostVersion: runtime.hostVersion,
        pluginVersion: runtime.pluginVersion,
        startedAt,
        updatedAt: startedUpdate,
    });

    // Create the session explicitly in the selected Project and selected Agent.
    let createResponse: unknown;
    try {
        createResponse = await runtime.host.call("api/search/create_chat_session", {
            sessionId,
            extensionName: resolved.agent.extensionName,
            commandName: resolved.agent.commandName,
            title: "Zalo Bot compatibility check",
            status: "idle",
            projectId: resolved.project.id,
        });
    } catch {
        createResponse = null;
    }
    const createdProjectId =
        isRecord(createResponse) && typeof createResponse.projectId === "string" ? createResponse.projectId : null;
    const createdAgentKey = isRecord(createResponse)
        ? `${String(createResponse.extensionName ?? "")}|${String(createResponse.commandName ?? "")}`
        : "";
    if (
        !isRecord(createResponse) ||
        createdProjectId !== resolved.project.id ||
        createdAgentKey !== resolved.agent.key
    ) {
        const report = blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt,
            updatedAt: now(),
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence,
            blocker: {
                code: "session_placement_mismatch",
                detail:
                    "The host did not confirm the synthetic session was placed in the selected Project for the selected Agent.",
            },
        });
        await saveState(runtime.store, "blocked", report, target, resolved.workspace.id, null);
        return report;
    }
    // Verify the actual host-stored session, not just the creation echo.
    let storedSession: unknown;
    try {
        storedSession = await runtime.host.call("api/search/get_chat_session", { sessionId });
    } catch {
        storedSession = null;
    }
    const storedProjectId =
        isRecord(storedSession) && typeof storedSession.projectId === "string" ? storedSession.projectId : null;
    const storedAgentKey = isRecord(storedSession)
        ? `${String(storedSession.extensionName ?? "")}|${String(storedSession.commandName ?? "")}`
        : "";
    if (
        !isRecord(storedSession) ||
        storedProjectId !== resolved.project.id ||
        storedAgentKey !== target.agentKey
    ) {
        const report = blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt,
            updatedAt: now(),
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence,
            blocker: {
                code: "session_placement_mismatch",
                detail:
                    "The host did not confirm the synthetic session was stored in the selected Project for the selected Agent.",
            },
        });
        await saveState(runtime.store, "blocked", report, target, resolved.workspace.id, null);
        return report;
    }
    assertions.sessionCreatedInProject = true;
    evidence = { ...evidence, sessionIdHash: sha256(sessionId) };

    // Turn 1: run through the created session only, never re-specifying a
    // Project or Agent on agent/call (the host must correlate by session).
    let callResponse: unknown;
    try {
        callResponse = await runtime.host.call("agent/call", {
            sessionId,
            message: `Zalo Bot compatibility check. Remember this code for my next message and reply with it now: ${token}`,
        });
    } catch {
        callResponse = null;
    }
    const turn = verifyAgentTurn(callResponse, target.agentKey, token, assertions);
    if (turn.blocker || typeof turn.answer !== "string") {
        const report = blockedReport({
            checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt,
            updatedAt: now(),
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence,
            blocker:
                turn.blocker ?? {
                    code: "synthetic_turn_failed",
                    detail: "The synthetic turn did not produce a correlated answer.",
                },
        });
        await saveState(runtime.store, "blocked", report, target, resolved.workspace.id, sessionId);
        return report;
    }

    const updatedAt = now();
    evidence = {
        ...evidence,
        turnCount: 1,
        turn1CodeHash: sha256(token),
        turn1AnswerHash: sha256(turn.answer),
        updatedAt,
    };
    const report: CompatibilityReport = {
        schemaVersion: 1,
        checkId,
        result: "awaiting_resume",
        hostVersion: runtime.hostVersion,
        pluginVersion: runtime.pluginVersion,
        startedAt,
        updatedAt,
        resolved,
        assertions,
        evidence,
        blockers: [],
    };
    await saveState(runtime.store, "awaiting_resume", report, target, resolved.workspace.id, sessionId, token);
    return report;
}

async function resumePersisted(
    runtime: CompatibilityRuntimeOptions,
    state: PersistedCompatibilityState,
    now: () => string,
): Promise<CompatibilityReport> {
    const updatedAt = now();
    const target = state.target;

    if (state.hostVersion !== runtime.hostVersion || state.pluginVersion !== runtime.pluginVersion) {
        return {
            ...state.report,
            result: "blocked",
            reason: "upgrade_requires_recheck",
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            updatedAt,
            assertions: { ...state.report.assertions, restartResumed: false, sessionContinued: false },
            blockers: [
                {
                    code: "upgrade_requires_recheck",
                    detail: "The host or plugin version changed; a new synthetic check is required.",
                },
            ],
        };
    }

    if (state.phase === "blocked") {
        return state.report;
    }

    // Even a completed check that is resumed directly is verified through a
    // fresh host pass: a lost session still blocks.
    const resolution = await resolveTarget(runtime.host, target);
    if (resolution.blocker || !resolution.resolved) {
        const assertions: CompatibilityAssertions = {
            ...emptyAssertions(),
            ...resolution.assertions,
            sessionCreatedInProject: state.report.assertions.sessionCreatedInProject,
            syntheticTurnCompleted: state.report.assertions.syntheticTurnCompleted,
            outputCorrelated: state.report.assertions.outputCorrelated,
            agentIdentityMatched: state.report.assertions.agentIdentityMatched,
            restartResumed: false,
            sessionContinued: false,
        };
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt,
            target,
            workspaceId: state.workspaceId,
            resolved: resolution.resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt },
            blocker:
                resolution.blocker ?? {
                    code: "target_unresolved",
                    detail: "The selected compatibility target no longer resolves.",
                },
        });
    }
    const resolved = resolution.resolved;
    const assertions: CompatibilityAssertions = {
        ...state.report.assertions,
        ...resolution.assertions,
        // Keep turn-1 assertions from the checkpoint.
        sessionCreatedInProject: state.report.assertions.sessionCreatedInProject,
        syntheticTurnCompleted: state.report.assertions.syntheticTurnCompleted,
        outputCorrelated: state.report.assertions.outputCorrelated,
        agentIdentityMatched: state.report.assertions.agentIdentityMatched,
        restartResumed: false,
        uiProjectSwitchIgnored: false,
        sessionContinued: false,
    };

    const expectedCode = state.turn1Code;
    if (typeof expectedCode !== "string" || !expectedCode) {
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt,
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt },
            blocker: {
                code: "session_history_unverified",
                detail: "The checkpoint has no turn-1 code to verify the saved session history; no substitute was used.",
            },
        });
    }

    const sessionId = state.sessionId;
    if (!sessionId) {
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt,
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt },
            blocker: { code: "session_lost", detail: "The checkpoint does not name a session to resume." },
        });
    }

    let sessionResponse: unknown;
    try {
        sessionResponse = await runtime.host.call("api/search/get_chat_session", { sessionId });
    } catch {
        sessionResponse = null;
    }
    if (!isRecord(sessionResponse)) {
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt,
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt },
            blocker: {
                code: "session_lost",
                detail: "The saved synthetic session was not found; no replacement session was created.",
            },
        });
    }
    const sessionProjectId = typeof sessionResponse.projectId === "string" ? sessionResponse.projectId : null;
    if (sessionProjectId !== resolved.project.id) {
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt,
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt },
            blocker: {
                code: "session_placement_mismatch",
                detail: "The saved synthetic session is no longer in the selected Project; no fallback was attempted.",
            },
        });
    }
    const sessionAgentKey = `${String(sessionResponse.extensionName ?? "")}|${String(sessionResponse.commandName ?? "")}`;
    if (sessionAgentKey !== resolved.agent.key) {
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt,
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt },
            blocker: {
                code: "agent_identity_mismatch",
                detail: "The saved synthetic session belongs to a different Agent.",
            },
        });
    }
    assertions.uiProjectSwitchIgnored = true;

    // Turn 2 resumes the exact saved session, even if the UI switched Projects,
    // and asks a short follow-up that never restates the turn-1 code. Only the
    // host session's own history can answer it correctly; the plugin keeps no
    // conversation memory of its own.
    const followUpPrompt =
        "Follow-up compatibility check: reply with the exact code from my previous message, without asking questions.";
    let callResponse: unknown;
    try {
        callResponse = await runtime.host.call("agent/call", {
            sessionId,
            message: followUpPrompt,
        });
    } catch {
        callResponse = null;
    }
    assertions.syntheticTurnCompleted = false;
    assertions.outputCorrelated = false;
    assertions.agentIdentityMatched = false;
    const turn = verifyAgentTurn(callResponse, resolved.agent.key, expectedCode, assertions);
    if (turn.blocker || typeof turn.answer !== "string") {
        return blockedReport({
            checkId: state.checkId,
            hostVersion: runtime.hostVersion,
            pluginVersion: runtime.pluginVersion,
            startedAt: state.startedAt,
            updatedAt: now(),
            target,
            workspaceId: resolved.workspace.id,
            resolved,
            assertions,
            evidence: { ...state.report.evidence, updatedAt: now() },
            blocker:
                turn.blocker ?? {
                    code: "synthetic_turn_failed",
                    detail: "The resume turn did not produce a correlated answer.",
                },
        });
    }

    assertions.restartResumed = true;
    assertions.sessionContinued = true;
    const finishedAt = now();
    const evidence: CompatibilityEvidence = {
        ...state.report.evidence,
        turnCount: 2,
        turn1CodeHash: state.report.evidence.turn1CodeHash,
        turn1AnswerHash: state.report.evidence.turn1AnswerHash,
        turn2PromptHash: sha256(followUpPrompt),
        turn2AnswerHash: sha256(turn.answer),
        updatedAt: finishedAt,
    };
    const report: CompatibilityReport = {
        schemaVersion: 1,
        checkId: state.checkId,
        result: "passed",
        hostVersion: runtime.hostVersion,
        pluginVersion: runtime.pluginVersion,
        startedAt: state.startedAt,
        updatedAt: finishedAt,
        resolved,
        assertions,
        evidence,
        blockers: [],
    };
    await saveState(runtime.store, "completed", report, target, resolved.workspace.id, sessionId);
    return report;
}

async function persistBlockedResume(
    runtime: CompatibilityRuntimeOptions,
    existing: PersistedCompatibilityState,
    report: CompatibilityReport,
): Promise<CompatibilityReport> {
    if (
        report.result !== "blocked" ||
        existing.phase === "blocked" ||
        existing.hostVersion !== runtime.hostVersion ||
        existing.pluginVersion !== runtime.pluginVersion
    ) {
        return report;
    }
    await saveState(
        runtime.store,
        "blocked",
        report,
        existing.target,
        report.resolved?.workspace.id ?? existing.workspaceId,
        existing.sessionId,
    );
    return report;
}

export function isActivationAllowed(
    report: CompatibilityReport,
    versions: { hostVersion: string; pluginVersion: string },
): { allowed: true } | { allowed: false; reason: string } {
    if (report.result !== "passed" || report.blockers.length > 0) {
        return { allowed: false, reason: "not_passed" };
    }
    if (report.assertions.restartResumed !== true || report.assertions.sessionContinued !== true) {
        return { allowed: false, reason: "not_passed" };
    }
    if (report.hostVersion !== versions.hostVersion || report.pluginVersion !== versions.pluginVersion) {
        return { allowed: false, reason: "recheck_required_upgrade" };
    }
    return { allowed: true };
}

export function formatCompatibilityReport(report: CompatibilityReport): string {
    const lines: string[] = [];
    lines.push(`Zalo Bot host compatibility: ${report.result.toUpperCase()}`);
    if (report.reason) lines.push(`Reason: ${report.reason}`);
    lines.push(`Versions: host=${report.hostVersion}, plugin=${report.pluginVersion}`);
    lines.push(`Check: ${report.checkId}`);
    if (report.resolved) {
        const { workspace, project, agent, tools, sources, memory } = report.resolved;
        lines.push(`Workspace: ${workspace.name} (${workspace.id})`);
        lines.push(`Project: ${project.title} (${project.id}), isolatedTestProject=${project.isolatedTestProject}`);
        lines.push(`Agent: ${agent.key}`);
        lines.push(`Tools: mode=${tools.mode}`);
        lines.push(
            `Sources: kb_scope=${sources.kbScope}, attached=${sources.attachedKnowledgeBases.join(",") || "none"}, used=${sources.usedKnowledgeBases.join(",") || "none"}, forceUseKb=${sources.forceUseKb}, webOnMiss=${sources.webOnMiss}`,
        );
        lines.push(`Memory read: ${memory.read} (default ${memory.defaults.read})`);
        lines.push(`Memory write: ${memory.write} (default ${memory.defaults.write})`);
    }
    lines.push(`Synthetic turns: ${report.evidence.turnCount}`);
    lines.push(
        `Evidence hashes: project=${report.evidence.targetProjectHash}, agent=${report.evidence.agentKeyHash}, workspace=${report.evidence.workspaceIdHash}${report.evidence.sessionIdHash ? `, session=${report.evidence.sessionIdHash}` : ""}`,
    );
    if (report.blockers.length > 0) {
        lines.push("Blockers:");
        for (const blocker of report.blockers) {
            lines.push(`- ${blocker.code}: ${blocker.detail}`);
        }
    }
    return lines.join("\n");
}
