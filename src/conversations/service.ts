import { createHash, randomUUID } from "node:crypto";

import type { HostClient } from "../compatibility/types.ts";
import type { AuthorizedMessageContext, NormalizedInboundMessage } from "../pairing/types.ts";
import {
    parseNativeQuestion,
    resolveRequestedEventTime,
    sanitizeQuestion,
    type HostQuestion,
} from "./clarification.ts";
import type {
    AgentAttachmentOutput,
    BindingPermissions,
    BindingSetInput,
    BindingSetResult,
    BindingStore,
    ConversationBinding,
    ConversationBlocker,
    ConversationOutcome,
    DeliveryRecheckInput,
    DeliveryRecheckResult,
    QuestionAnswerInput,
    QuestionContinuationScope,
} from "./types.ts";
import type { StagedContextFile } from "./media.ts";

import { matchesSession, type StandardSessions } from "./standard.ts";

export interface ConversationServiceOptions {
    invalidateContext?: (botId: string, chatId: string | null, now: number) => void;
    standard?: StandardSessions;
    authorizes?: (botId: string, userId: string, chatId: string) => boolean;
    host: HostClient;
    store: BindingStore;
    now?: () => number;
    createId?: () => string;
    timeZone?: string;
    groupsMode?: "disabled" | "simulated";
}

interface ResolvedIsolation {
    workspaceId: string;
    projectTitle: string;
    agentKey: string;
    extensionName: string;
    commandName: string;
    permissions: BindingPermissions;
}

type IsolationResult =
    | { ok: true; value: ResolvedIsolation }
    | { ok: false; blocker: ConversationBlocker };

function isRecord(value: unknown): value is Record<string, any> {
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

function toStringArray(value: unknown): string[] {
    const unwrapped = unwrapValue(value);
    if (!Array.isArray(unwrapped)) return [];
    return unwrapped.filter((entry): entry is string => typeof entry === "string");
}

function stableValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stableValue);
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = stableValue(value[key]);
    return out;
}

function sha256(value: string): string {
    return createHash("sha256").update(value).digest("hex");
}

function samePermissions(left: BindingPermissions, right: BindingPermissions): boolean {
    const { memory: _legacy, ...stored } = right as BindingPermissions & { memory?: unknown };
    return JSON.stringify(left) === JSON.stringify(stored);
}

function blocker(code: string, detail: string): ConversationBlocker {
    return { code, detail };
}

function groupSourcesCleared(permissions: BindingPermissions, cleared: string[]): boolean {
    const allowed = new Set(cleared);
    const sources = permissions.sources;
    if (sources.kbScope === "all" || sources.webOnMiss) return false;
    if (sources.kbScope !== "only_chosen" && sources.kbScope !== "none") return false;
    const used = [...sources.attachedKnowledgeBases, ...sources.usedKnowledgeBases];
    if (used.some((entry) => !allowed.has(entry))) return false;
    return true;
}

type OutcomeScope = {
    botId: string;
    chatId: string;
    projectId: string;
    agentKey: string;
    hostSessionId: string;
    bindingRevision: number;
    bindingGeneration: number;
};

function scopeFields(scope: QuestionContinuationScope | OutcomeScope): OutcomeScope {
    return {
        botId: scope.botId,
        chatId: scope.chatId,
        projectId: scope.projectId,
        agentKey: scope.agentKey,
        hostSessionId: scope.hostSessionId,
        bindingRevision: scope.bindingRevision,
        bindingGeneration: scope.bindingGeneration,
    };
}

function blockedFor(
    scope: QuestionContinuationScope | OutcomeScope,
    code: string,
    detail: string,
    agentCalled: boolean,
): ConversationOutcome {
    return {
        status: "blocked",
        ...scopeFields(scope),
        blocker: blocker(code, detail),
        agentCalled,
    };
}

function isActiveStatus(status: unknown): boolean {
    return typeof status === "string" && /^(running|queued|waiting|awaiting|in_progress|active)$/i.test(status.trim());
}

function hostErrorInfo(error: unknown): {
    approval: boolean;
    closedQuestion: boolean;
    contextPressure: boolean;
} {
    const record = isRecord(error) ? error : {};
    const status = typeof record.status === "number" ? record.status : null;
    const text = [
        typeof record.code === "string" ? record.code : "",
        typeof record.errorCode === "string" ? record.errorCode : "",
        typeof record.error === "string" ? record.error : "",
        typeof record.message === "string" ? record.message : "",
        error instanceof Error ? error.message : typeof error === "string" ? error : "",
    ]
        .join(" ")
        .toLowerCase();
    return {
        approval: status === 403 || /approval|only the user answers|user answers it/.test(text),
        closedQuestion: status === 404 || /no open question|question[^.]*closed|answered_elsewhere|no .*question/.test(text),
        contextPressure: /context[_\s-]*(?:full|pressure|window|limit)/.test(text),
    };
}

function isContextPressureResponse(response: Record<string, any>): boolean {
    if (response.contextPressure === true) return true;
    if (typeof response.contextPressure === "string" && /^(high|full|critical)$/i.test(response.contextPressure)) {
        return true;
    }
    const status = typeof response.status === "string" ? response.status.toLowerCase() : "";
    if (status === "context_full" || status === "context_pressure") return true;
    const error = [response.error, response.errorCode, response.code].filter((entry) => typeof entry === "string").join(" ");
    return /context[_\s-]*(?:full|pressure|window|limit)/i.test(error);
}

function isApprovalResponse(response: Record<string, any>): boolean {
    const status = typeof response.status === "string" ? response.status.toLowerCase() : "";
    if (status === "awaiting_approval" || status === "approval_required" || status === "waiting_approval") return true;
    if (response.approval !== undefined && response.approval !== null && response.approval !== false) return true;
    if (response.requiresApproval === true || response.hostApproval === true || response.hostOnly === true) return true;
    if (isRecord(response.question)) {
        const kind = typeof response.question.kind === "string" ? response.question.kind : "";
        const mode = typeof response.question.mode === "string" ? response.question.mode : "";
        if (kind === "approval" || mode === "approval") return true;
        if (response.question.hostOnly === true || response.question.requiresHostApproval === true) return true;
    }
    return false;
}

function approvalQuestionId(response: Record<string, any>): string | null {
    if (isRecord(response.question)) {
        const raw =
            typeof response.question.questionId === "string"
                ? response.question.questionId
                : typeof response.question.id === "string"
                  ? response.question.id
                  : "";
        if (raw.trim()) return raw.trim().slice(0, 160);
    }
    if (typeof response.questionId === "string" && response.questionId.trim()) return response.questionId.trim().slice(0, 160);
    if (typeof response.approvalId === "string" && response.approvalId.trim()) return response.approvalId.trim().slice(0, 160);
    return null;
}

function interpretAgentResponse(response: unknown, scope: OutcomeScope): ConversationOutcome {
    if (!isRecord(response)) {
        return blockedFor(scope, "agent_call_failed", "The host did not return an Agent response.", true);
    }
    if (response.agent !== scope.agentKey) {
        return blockedFor(scope, "agent_identity_mismatch", "The correlated answer came from a different Agent.", true);
    }
    if (isContextPressureResponse(response)) {
        return {
            status: "paused",
            ...scopeFields(scope),
            blocker: blocker("context_pressure", "The host reported context pressure."),
        };
    }
    if (isApprovalResponse(response)) {
        return {
            status: "awaiting_approval",
            ...scopeFields(scope),
            questionId: approvalQuestionId(response),
        };
    }
    if (response.question !== undefined && response.question !== null) {
        const parsed: HostQuestion | null = parseNativeQuestion(response.question);
        if (!parsed) {
            return blockedFor(scope, "agent_turn_question", "The Agent asked a question without a usable identity.", true);
        }
        const safe = sanitizeQuestion(parsed);
        if (safe.hostOnly || safe.kind === "approval") {
            return {
                status: "awaiting_approval",
                ...scopeFields(scope),
                questionId: safe.questionId,
            };
        }
        return {
            status: "question",
            ...scopeFields(scope),
            question: safe,
        };
    }
    if (typeof response.error === "string" && response.error.trim()) {
        const info = hostErrorInfo({ error: response.error, code: response.errorCode, status: response.status });
        if (info.contextPressure) {
            return {
                status: "paused",
                ...scopeFields(scope),
                blocker: blocker("context_pressure", "The host reported context pressure."),
            };
        }
        if (info.approval) {
            return { status: "awaiting_approval", ...scopeFields(scope), questionId: approvalQuestionId(response) };
        }
        if (info.closedQuestion) {
            return { status: "closed_question", ...scopeFields(scope) };
        }
        return blockedFor(scope, "agent_turn_failed", "The Agent turn returned an error.", true);
    }
    if (response.status !== "done") {
        return blockedFor(scope, "agent_turn_incomplete", "The Agent turn did not finish with done status.", true);
    }
    if (typeof response.answer !== "string") {
        return blockedFor(scope, "agent_turn_failed", "The Agent response did not contain an answer.", true);
    }
    let attachments: AgentAttachmentOutput[] | undefined;
    if (Array.isArray(response.attachments)) {
        const parsed = response.attachments
            .filter(isRecord)
            .map((entry) => ({
                ...(typeof entry.fileName === "string" ? { fileName: entry.fileName } : {}),
                ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
                ...(typeof entry.dataBase64 === "string" ? { dataBase64: entry.dataBase64 } : {}),
            }))
            .filter((entry) => typeof entry.dataBase64 === "string" && entry.dataBase64.length > 0);
        if (parsed.length > 0) attachments = parsed;
    }
    return {
        status: "completed",
        ...scopeFields(scope),
        answer: response.answer,
        ...(attachments ? { attachments } : {}),
    };
}

async function resolveIsolation(
    host: HostClient,
    expected: { workspaceId?: string; projectId: string; agentKey: string },
): Promise<IsolationResult> {
    // Workspace: resolve current only and reject an explicit mismatch, never fall back.
    let workspaceResponse: unknown;
    try {
        workspaceResponse = await host.call("enconvo/workspaces/index", {});
    } catch {
        return { ok: false, blocker: blocker("workspace_unresolved", "The host did not answer the Workspace lookup.") };
    }
    const currentWorkspace =
        isRecord(workspaceResponse) && typeof workspaceResponse.current === "string"
            ? workspaceResponse.current.trim()
            : "";
    if (!currentWorkspace) {
        return { ok: false, blocker: blocker("workspace_unresolved", "The host did not resolve a Workspace id.") };
    }
    if (expected.workspaceId !== undefined && currentWorkspace !== expected.workspaceId) {
        return {
            ok: false,
            blocker: blocker("workspace_mismatch", "The current Workspace does not match the bound Workspace."),
        };
    }

    // Project: require the exact bound Project, not the active UI Project.
    let projectResponse: unknown;
    try {
        projectResponse = await host.call("search/project/list", {});
    } catch {
        return { ok: false, blocker: blocker("project_unresolved", "The host did not answer the Project lookup.") };
    }
    const projects =
        isRecord(projectResponse) && Array.isArray(projectResponse.projects)
            ? projectResponse.projects.filter(isRecord)
            : [];
    const project = projects.find((entry) => entry.id === expected.projectId);
    if (!project || project.exists === false) {
        return {
            ok: false,
            blocker: blocker("project_unresolved", "The bound Project was not found; no fallback was used."),
        };
    }
    if (project.archivedAt !== null && project.archivedAt !== undefined && project.archivedAt !== 0) {
        return { ok: false, blocker: blocker("project_archived", "The bound Project is archived.") };
    }

    const agentMatch = /^([^|]+)\|([^|]+)$/.exec(expected.agentKey);
    if (!agentMatch) {
        return { ok: false, blocker: blocker("agent_key_invalid", "The Agent key must be <extension>|<command>.") };
    }
    const extensionName = agentMatch[1]!;
    const commandName = agentMatch[2]!;
    let configResponse: unknown;
    try {
        configResponse = await host.call("enconvo/get_command_config", { commandKey: expected.agentKey });
    } catch {
        return { ok: false, blocker: blocker("agent_unresolved", "The host did not return the bound Agent settings.") };
    }
    if (!isRecord(configResponse)) {
        return { ok: false, blocker: blocker("agent_unresolved", "The host returned no settings for the bound Agent.") };
    }
    if (configResponse.extensionName !== extensionName || configResponse.commandName !== commandName) {
        return { ok: false, blocker: blocker("agent_unresolved", "The Agent settings name a different command.") };
    }

    const rawTools = unwrapValue(configResponse.tool_access);
    const toolPolicy: Record<string, unknown> = isRecord(rawTools) ? { ...rawTools } : { mode: "auto" };
    const toolsMode = typeof toolPolicy.mode === "string" && toolPolicy.mode.trim() ? toolPolicy.mode.trim() : "auto";
    const kbScopeRaw = unwrapValue(configResponse.kb_scope);
    const permissions: BindingPermissions = {
        toolsMode,
        toolsPolicyHash: sha256(JSON.stringify(stableValue(toolPolicy))),
        sources: {
            kbScope: typeof kbScopeRaw === "string" && kbScopeRaw.trim() ? kbScopeRaw.trim() : "all",
            attachedKnowledgeBases: toStringArray(configResponse.attached_knowledge_base),
            usedKnowledgeBases: toStringArray(configResponse.used_knowledge_bases),
            forceUseKb: toBoolean(unwrapValue(configResponse.force_use_kb)),
            webOnMiss: toBoolean(unwrapValue(configResponse.kb_web_on_miss)),
        },
    };

    return {
        ok: true,
        value: {
            workspaceId: currentWorkspace,
            projectTitle: typeof project.title === "string" ? project.title : expected.projectId,
            agentKey: expected.agentKey,
            extensionName,
            commandName,
            permissions,
        },
    };
}

export class ConversationService {
    private readonly invalidateContext?: ConversationServiceOptions["invalidateContext"];
    private readonly standard?: StandardSessions;
    private readonly authorizes?: (botId: string, userId: string, chatId: string) => boolean;
    private readonly host: HostClient;
    private readonly store: BindingStore;
    private readonly now: () => number;
    private readonly createId: () => string;
    private readonly timeZone?: string;
    private readonly groupsMode: "disabled" | "simulated";
    private readonly locks = new Map<string, Promise<void>>();

    constructor(options: ConversationServiceOptions) {
        this.host = options.host;
        this.standard = options.standard;
        this.authorizes = options.authorizes;
        this.invalidateContext = options.invalidateContext;
        this.store = options.store;
        this.now = options.now ?? Date.now;
        this.createId = options.createId ?? randomUUID;
        this.timeZone = options.timeZone;
        this.groupsMode = options.groupsMode === "simulated" ? "simulated" : "disabled";
    }

    private serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        const run = previous.then(work, work);
        const tail = run.then(
            () => undefined,
            () => undefined,
        );
        this.locks.set(key, tail);
        return run.finally(() => {
            if (this.locks.get(key) === tail) this.locks.delete(key);
        });
    }

    async setAgent(botId: string, agentKey: string, enabled: boolean): Promise<boolean> {
        const standard = this.standard;
        if (!standard) return false;
        return this.serialize(botId, async () => {
            const selected = await standard.load(botId);
            const bindings = await this.store.load(botId);
            const changed = (selected && selected.agentKey !== agentKey) || bindings.some(row => row.agentKey !== agentKey);
            if (!changed) return standard.select(botId, agentKey, enabled, selected);
            const next: ConversationBinding[] = [];
            const now = this.now();
            for (const binding of bindings) {
                const resolved = await resolveIsolation(this.host, {
                    workspaceId: binding.workspaceId, projectId: binding.projectId, agentKey,
                });
                if (!resolved.ok || (binding.chatType === "GROUP" &&
                    !groupSourcesCleared(resolved.value.permissions, binding.group?.clearedKnowledgeBases ?? []))) return false;
                next.push({
                    ...binding, agentKey, permissions: resolved.value.permissions,
                    revision: binding.revision + 1, generation: binding.generation + 1,
                    hostSessionId: null, lastResetCommandId: null, updatedAt: now,
                });
            }
            if (next.length) await this.store.save(botId, next);
            const saved = await standard.select(botId, agentKey, enabled, selected, () => {
                this.invalidateContext?.(botId, null, now);
            }).catch(() => false);
            if (!saved && next.length) await this.store.save(botId, bindings);
            return saved;
        }).catch(() => false);
    }

    async groupPolicy(botId: string, chatId: string): Promise<string[] | null> {
        if (!this.standard || this.groupsMode !== "simulated") return null;
        return this.standard.groupPolicy(botId, chatId).catch(() => null);
    }

    async groupBlocker(
        botId: string, chatId: string, agentKey: string, projectId: string, sessionId: string,
        output?: { phase: "result"; outcome: ConversationOutcome } |
            { phase: "delivery"; text: string; fileName: string | null; sha256: string | null },
    ): Promise<ConversationBlocker | null> {
        const cleared = await this.groupPolicy(botId, chatId);
        if (!cleared) return blocker("group_disabled", "Group access is disabled.");
        const uncertain = blocker("group_source_not_cleared", "Whole-Group clearance could not be established.");
        const audience = { botId, chatId, agentKey, projectId: projectId || null, sessionId, clearedKnowledgeBases: cleared };
        if (output) {
            try {
                return await this.host.authorizeGroup?.({ ...audience, ...output }) === true ? null : uncertain;
            } catch {
                return uncertain;
            }
        }
        const config = await this.host.call("enconvo/get_command_config", { commandKey: agentKey }).catch(() => null);
        if (!isRecord(config) || config.extensionName + "|" + config.commandName !== agentKey) return uncertain;
        const scope = unwrapValue(config.kb_scope);
        const web = unwrapValue(config.kb_web_on_miss);
        if ((scope !== "none" && scope !== "only_chosen") || (web !== false && web !== "false")) return uncertain;
        for (const field of [config.attached_knowledge_base, config.used_knowledge_bases]) {
            const sources = unwrapValue(field);
            if (!Array.isArray(sources) || sources.some(id => typeof id !== "string" || !cleared.includes(id))) return uncertain;
        }
        try {
            const allowed = await this.host.authorizeGroup?.({
                ...audience, phase: "retrieval", allSourcesIncludingMemory: true, config,
            });
            return allowed === true ? null : uncertain;
        } catch {
            return uncertain;
        }
    }

    async setGroup(botId: string, chatId: string, enabled: boolean, sources: string[]): Promise<boolean> {
        const standard = this.standard;
        if (!standard || (enabled && this.groupsMode !== "simulated")) return false;
        return this.serialize(botId, async () => {
            const cleared = [...new Set(sources.map(source => source.trim()))].sort();
            const previous = await standard.groupPolicy(botId, chatId);
            if (JSON.stringify(previous) === JSON.stringify(enabled ? cleared : null)) return true;
            if (previous) await standard.saveGroup(botId, chatId, false, []);
            this.invalidateContext?.(botId, chatId, this.now());
            await standard.invalidate(botId, chatId);
            const bindings = await this.store.load(botId);
            const binding = bindings.find(entry => entry.botId === botId && entry.chatId === chatId);
            if (binding?.chatType === "GROUP" && binding.hostSessionId) {
                await this.store.save(botId, bindings.map(entry => entry === binding ? {
                    ...entry, hostSessionId: null, generation: entry.generation + 1, updatedAt: this.now(),
                } : entry));
            }
            if (enabled) await standard.saveGroup(botId, chatId, true, cleared);
            return true;
        }).catch(() => false);
    }

    async setBinding(input: BindingSetInput): Promise<BindingSetResult> {
        const botId = typeof input.botId === "string" ? input.botId.trim() : "";
        const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
        const projectId = typeof input.projectId === "string" ? input.projectId.trim() : "";
        let agentKey = typeof input.agentKey === "string" ? input.agentKey.trim() : "";
        const workspaceId =
            typeof input.workspaceId === "string" && input.workspaceId.trim() ? input.workspaceId.trim() : undefined;
        if (!botId) return { ok: false, blocker: blocker("bot_id_required", "A verified bot id is required.") };
        if (!chatId) return { ok: false, blocker: blocker("chat_id_required", "A chat id is required.") };
        if (!projectId) return { ok: false, blocker: blocker("project_id_required", "A Project id is required.") };
        const requestedChatType = input.chatType === undefined ? "PRIVATE" : input.chatType;
        if (requestedChatType === "GROUP" && this.groupsMode !== "simulated") {
            return {
                ok: false,
                blocker: blocker("groups_disabled", "Group bindings stay disabled until real Group access is verified."),
            };
        }
        if (requestedChatType !== "PRIVATE" && requestedChatType !== "GROUP") {
            return { ok: false, blocker: blocker("chat_type_unsupported", "Only private or simulated group bindings are enabled.") };
        }
        let groupCleared: string[] | null = null;
        if (requestedChatType === "GROUP") {
            if (!Array.isArray(input.groupClearedKnowledgeBases)) {
                return {
                    ok: false,
                    blocker: blocker("group_sources_required", "Group bindings require explicitly cleared knowledge bases."),
                };
            }
            const normalized = input.groupClearedKnowledgeBases
                .filter((entry): entry is string => typeof entry === "string")
                .map((entry) => entry.trim())
                .filter((entry) => entry.length > 0);
            if (normalized.length !== input.groupClearedKnowledgeBases.length) {
                return {
                    ok: false,
                    blocker: blocker("group_sources_invalid", "Cleared group knowledge bases must be non-empty strings."),
                };
            }
            groupCleared = [...new Set(normalized)];
        }

        return this.serialize(botId, async () => {
            if (this.standard) {
                const selected = await this.standard.load(botId).catch(() => undefined);
                if (selected === undefined || (selected && agentKey && selected.agentKey !== agentKey)) {
                    return { ok: false, blocker: blocker("agent_unavailable", "Check the bot's selected Agent.") };
                }
                agentKey ||= selected?.agentKey ?? "";
            }
            if (!/^([^|]+)\|([^|]+)$/.test(agentKey)) {
                return { ok: false, blocker: blocker("agent_key_invalid", "The Agent key must be <extension>|<command>.") };
            }
            const isolation = await resolveIsolation(
                this.host,
                { workspaceId, projectId, agentKey },
            );
            if (!isolation.ok) {
                return { ok: false, blocker: isolation.blocker };
            }
            const resolved = isolation.value;
            if (requestedChatType === "GROUP" && !groupSourcesCleared(resolved.permissions, groupCleared ?? [])) {
                return {
                    ok: false,
                    blocker: blocker(
                        "group_source_not_cleared",
                        "The Agent's sources are not limited to sources explicitly cleared for the whole Group.",
                    ),
                };
            }
            let bindings: ConversationBinding[];
            try {
                bindings = await this.store.load(botId);
            } catch {
                return {
                    ok: false,
                    blocker: blocker("binding_store_unavailable", "Stored bindings could not be read."),
                };
            }
            if (bindings.some(entry => entry.agentKey !== agentKey)) {
                return { ok: false, blocker: blocker("agent_unavailable", "Change the Agent for the whole bot first.") };
            }
            const existing = bindings.find((entry) => entry.botId === botId && entry.chatId === chatId);
            const now = this.now();
            const groupJson = groupCleared === null ? null : JSON.stringify([...groupCleared].sort());
            const existingGroupJson = existing?.group ? JSON.stringify([...existing.group.clearedKnowledgeBases].sort()) : null;
            const targetChanged =
                !existing ||
                existing.projectId !== projectId ||
                existing.agentKey !== agentKey ||
                existing.workspaceId !== resolved.workspaceId ||
                existing.chatType !== requestedChatType ||
                existingGroupJson !== groupJson;
            const binding: ConversationBinding = {
                schemaVersion: 1,
                botId,
                chatId,
                chatType: requestedChatType,
                workspaceId: resolved.workspaceId,
                projectId,
                agentKey,
                permissions: resolved.permissions,
                ...(requestedChatType === "GROUP" && groupCleared
                    ? { group: { clearedKnowledgeBases: groupCleared } }
                    : {}),
                revision: existing ? (targetChanged ? existing.revision + 1 : existing.revision) : 1,
                generation: existing ? (targetChanged ? existing.generation + 1 : existing.generation) : 1,
                hostSessionId: existing && !targetChanged ? existing.hostSessionId : null,
                lastResetCommandId: existing && !targetChanged ? existing.lastResetCommandId ?? null : null,
                createdAt: existing ? existing.createdAt : now,
                updatedAt: now,
            };
            const next = existing
                ? bindings.map((entry) =>
                      entry.botId === botId && entry.chatId === chatId ? binding : entry,
                  )
                : [...bindings, binding];
            try {
                if (targetChanged) this.invalidateContext?.(botId, chatId, now);
                await this.store.save(botId, next);
            } catch {
                return {
                    ok: false,
                    blocker: blocker("binding_store_unavailable", "The binding could not be stored."),
                };
            }
            return { ok: true, binding };
        });
    }

    async resetConversation(
        botIdInput: string,
        chatIdInput: string,
        commandMessageId: string,
    ): Promise<{ ok: true; binding: ConversationBinding | null } | { ok: false; blocker: ConversationBlocker }> {
        const botId = botIdInput.trim();
        const chatId = chatIdInput.trim();
        if (!botId || !chatId) {
            return { ok: false, blocker: blocker("binding_missing", "The conversation has no Binding to reset.") };
        }
        if (!commandMessageId.trim()) {
            return { ok: false, blocker: blocker("reset_id_required", "A reset command id is required.") };
        }
        return this.serialize(botId, async () => {
            let bindings: ConversationBinding[];
            try {
                bindings = await this.store.load(botId);
            } catch {
                return {
                    ok: false,
                    blocker: blocker("binding_store_unavailable", "Stored bindings could not be read."),
                };
            }
            const existing = bindings.find((entry) => entry.botId === botId && entry.chatId === chatId);
            if (!existing) {
                if (this.standard) {
                    try {
                        const settings = await this.standard.load(botId);
                        if (settings?.enabled) {
                            await this.standard.invalidate(botId, chatId, settings);
                            return { ok: true, binding: null };
                        }
                    } catch {
                        return { ok: false, blocker: blocker("standard_unavailable", "The Standard session could not be reset.") };
                    }
                }
                return { ok: false, blocker: blocker("binding_missing", "This conversation has no verified Binding.") };
            }
            if (existing.lastResetCommandId === commandMessageId) {
                return { ok: true, binding: existing };
            }
            const updated: ConversationBinding = {
                ...existing,
                generation: existing.generation + 1,
                hostSessionId: null,
                lastResetCommandId: commandMessageId,
                updatedAt: this.now(),
            };
            const next = bindings.map((entry) =>
                entry.botId === botId && entry.chatId === chatId ? updated : entry,
            );
            try {
                await this.store.save(botId, next);
            } catch {
                return {
                    ok: false,
                    blocker: blocker("binding_store_unavailable", "The reset Binding could not be stored."),
                };
            }
            return { ok: true, binding: updated };
        });
    }

    async getBinding(botId: string, chatId: string): Promise<ConversationBinding | null> {
        if (!botId || !chatId) return null;
        return this.serialize(botId, async () => {
            try {
                const bindings = await this.store.load(botId);
                return bindings.find((entry) => entry.botId === botId && entry.chatId === chatId) ?? null;
            } catch {
                return null;
            }
        });
    }

    async listBindings(botId: string): Promise<ConversationBinding[]> {
        if (!botId.trim()) return [];
        try {
            return await this.store.load(botId);
        } catch {
            return [];
        }
    }

    async removeBinding(botId: string, chatId: string): Promise<boolean> {
        if (!botId.trim() || !chatId.trim()) return false;
        return this.serialize(botId, async () => {
            try {
                const bindings = await this.store.load(botId);
                const next = bindings.filter((entry) => !(entry.botId === botId && entry.chatId === chatId));
                if (next.length === bindings.length) return false;
                this.invalidateContext?.(botId, chatId, this.now());
                await this.standard?.invalidate(botId, chatId);
                await this.store.save(botId, next);
                return true;
            } catch {
                return false;
            }
        });
    }

    async handleMessage(
        message: NormalizedInboundMessage,
        context: AuthorizedMessageContext,
        options?: {
            isCurrent?: () => boolean;
            contextBuilder?: (input: {
                binding: ConversationBinding;
                sessionId: string;
            }) => Promise<
                | { ok: true; messageText: string; contextFiles: StagedContextFile[] }
                | { ok: false; code: string }
            >;
        },
    ): Promise<ConversationOutcome> {
        const botId = typeof context.botId === "string" ? context.botId.trim() : "";
        const chatId = typeof message.chat?.id === "string" ? message.chat.id : "";
        const blocked = (code: string, detail: string, agentCalled = false): ConversationOutcome => ({
            status: "blocked",
            botId,
            chatId,
            blocker: blocker(code, detail),
            agentCalled,
        });

        if (!context.owner || message.from?.isBot === true || message.from?.id !== context.owner.userId) {
            return blocked("not_owner", "Only the verified Bot owner may invoke the Agent.");
        }
        if (message.chat?.type !== "PRIVATE" && message.chat?.type !== "GROUP") {
            return blocked("chat_not_allowed", "Only authorized conversations are enabled.");
        }
        if (message.chat?.type === "GROUP" && this.groupsMode !== "simulated") {
            return blocked("chat_not_allowed", "Only authorized private chats are enabled; Groups stay off.");
        }
        if (!botId) return blocked("bot_id_required", "A verified bot id is required.");
        if (!chatId) return blocked("chat_id_required", "A chat id is required.");

        let bindings: ConversationBinding[];
        let binding: ConversationBinding | undefined;
        try {
            const loaded = await this.serialize(botId, async () => {
                const current = await this.store.load(botId);
                return {
                    current,
                    match: current.find((entry) => entry.botId === botId && entry.chatId === chatId),
                };
            });
            bindings = loaded.current;
            if (bindings.some(entry => entry.agentKey !== bindings[0]?.agentKey)) {
                return blocked("agent_unavailable", "Select one Agent for this bot before continuing.");
            }
            binding = loaded.match;
            if (binding && this.standard) {
                const selected = await this.standard.load(botId);
                if (selected && (!selected.enabled || selected.agentKey !== binding.agentKey)) {
                    return blocked("agent_unavailable", "The selected Agent is disabled or differs from the Binding.");
                }
            }
        } catch {
            return blocked("binding_store_unavailable", "Stored bindings could not be read.");
        }
        if (!binding && this.standard && context.bot?.id === botId &&
            (message.chat.type === "GROUP" || context.owner.chatId === chatId) && typeof message.text === "string" && !options?.contextBuilder) {
            const ownerId = context.owner.userId;
            const standard = this.standard;
            const route = await this.serialize(botId, async () => {
                const settings = await standard.load(botId);
                if (!settings?.enabled) return null;
                const hostSessionId = await standard.open(settings, chatId, ownerId);
                if (!hostSessionId || (await this.store.load(botId)).some(entry => entry.chatId === chatId)) return null;
                return { botId, chatId, projectId: "", agentKey: settings.agentKey, hostSessionId,
                    bindingRevision: 0, bindingGeneration: 0 };
            }).catch(() => null);
            if (options?.isCurrent && !options.isCurrent()) return blocked("binding_changed", "The request was retired.");
            if (!route) return blocked("standard_unavailable", "No verified Standard session is available.");
            if (message.chat.type === "GROUP") {
                const denial = await this.groupBlocker(botId, chatId, route.agentKey, route.projectId, route.hostSessionId);
                if (denial) return blocked(denial.code, denial.detail);
                if (options?.isCurrent && !options.isCurrent()) return blocked("binding_changed", "The request was retired.");
            }
            if (this.authorizes && !this.authorizes(botId, ownerId, context.owner.chatId)) {
                return blocked("owner_changed", "Bot access is no longer verified.");
            }
            const response = await this.host.call("agent/call", {
                sessionId: route.hostSessionId, message: message.text,
            }).catch(() => null);
            if (!isRecord(response) || response.sessionId !== route.hostSessionId || response.newChat !== false) {
                return blocked("session_isolation_unproven", "The answer did not confirm the Standard session.", true);
            }
            return interpretAgentResponse(response, route);
        }
        if (!binding) {
            return blocked("binding_missing", "This bot and chat have no verified Project Binding.");
        }
        if (binding.chatType === "GROUP") {
            if (this.groupsMode !== "simulated") {
                return blocked("groups_disabled", "Group bindings stay disabled until real Group access is verified.");
            }
            if (message.chat.type !== "GROUP") {
                return blocked("chat_type_mismatch", "The Group Binding cannot be used by a private chat.");
            }
            if (!binding.group || !groupSourcesCleared(binding.permissions, binding.group.clearedKnowledgeBases)) {
                return blocked(
                    "group_source_not_cleared",
                    "The Agent's sources are not limited to sources explicitly cleared for the whole Group.",
                );
            }
        } else if (message.chat.type !== "PRIVATE") {
            return blocked("chat_type_mismatch", "The private Binding cannot be used by a Group chat.");
        }
        if (
            binding.hostSessionId &&
            bindings.some(
                (entry) =>
                    !(entry.botId === botId && entry.chatId === chatId) &&
                    entry.hostSessionId === binding.hostSessionId,
            )
        ) {
            return blocked(
                "session_isolation_unproven",
                "The bound host session is shared with another conversation Binding.",
            );
        }

        const isolation = await resolveIsolation(
            this.host,
            {
                workspaceId: binding.workspaceId,
                projectId: binding.projectId,
                agentKey: binding.agentKey,
            },
        );
        if (!isolation.ok) return blocked(isolation.blocker.code, isolation.blocker.detail);
        if (
            binding.chatType === "GROUP" &&
            (!binding.group || !groupSourcesCleared(isolation.value.permissions, binding.group.clearedKnowledgeBases))
        ) {
            return blocked(
                "group_source_not_cleared",
                "The Agent's sources are no longer limited to sources cleared for the whole Group.",
            );
        }
        if (!samePermissions(isolation.value.permissions, binding.permissions)) {
            return blocked(
                "permissions_changed",
                "The Agent's permissions changed since the Binding was verified; revalidate the Binding.",
            );
        }

        let hostSessionId = binding.hostSessionId;
        let bindingsToSave: ConversationBinding[] | null = null;
        if (hostSessionId) {
            let stored: unknown;
            try {
                stored = await this.host.call("api/search/get_chat_session", { sessionId: hostSessionId });
            } catch {
                stored = null;
            }
            if (!isRecord(stored)) {
                return blocked("session_lost", "The bound host session was not found; no replacement was created.");
            }
            if (!this.sessionMatches(stored, binding, hostSessionId)) {
                return blocked(
                    "session_isolation_unproven",
                    "The host session placement or Agent no longer matches this Binding.",
                );
            }
        } else {
            const sessionId = this.createId();
            if (bindings.some((entry) => entry.hostSessionId === sessionId)) {
                return blocked(
                    "session_isolation_unproven",
                    "The new host session id is already bound to another conversation.",
                );
            }
            let createResponse: unknown;
            try {
                createResponse = await this.host.call("api/search/create_chat_session", {
                    sessionId,
                    extensionName: isolation.value.extensionName,
                    commandName: isolation.value.commandName,
                    title: `Zalo Bot: ${botId} / ${chatId}`,
                    status: "idle",
                    projectId: binding.projectId,
                });
            } catch {
                createResponse = null;
            }
            if (
                !isRecord(createResponse) ||
                !this.sessionMatches(createResponse, binding, sessionId)
            ) {
                return blocked(
                    "session_placement_mismatch",
                    "The host did not confirm the new session was placed in the bound Project for the bound Agent.",
                );
            }
            let stored: unknown;
            try {
                stored = await this.host.call("api/search/get_chat_session", { sessionId });
            } catch {
                stored = null;
            }
            if (!isRecord(stored)) {
                return blocked("session_lost", "The new host session could not be read back for verification.");
            }
            if (!this.sessionMatches(stored, binding, sessionId)) {
                return blocked(
                    "session_placement_mismatch",
                    "The host stored the new session in a different Project or Agent than the Binding.",
                );
            }
            hostSessionId = sessionId;
            const updated: ConversationBinding = { ...binding, hostSessionId, updatedAt: this.now() };
            bindingsToSave = bindings.map((entry) =>
                entry.botId === botId && entry.chatId === chatId ? updated : entry,
            );
        }

        const stillCurrent = await this.serialize(botId, async () => {
            try {
                const currentBindings = await this.store.load(botId);
                const current = currentBindings.find(
                    (entry) => entry.botId === botId && entry.chatId === chatId,
                );
                if (!current) return false;
                if (current.revision !== binding.revision || current.generation !== binding.generation) {
                    return false;
                }
                if (bindingsToSave) return current.hostSessionId === null;
                return current.hostSessionId === hostSessionId;
            } catch {
                return false;
            }
        });
        if (!stillCurrent) {
            return blocked(
                "binding_changed",
                "The conversation Binding changed while the turn was being prepared.",
                false,
            );
        }

        const saveSessionIfNeeded = async (): Promise<boolean> => {
            if (!bindingsToSave) return true;
            try {
                const saved = await this.serialize(botId, async () => {
                    const currentBindings = await this.store.load(botId);
                    const current = currentBindings.find(
                        (entry) => entry.botId === botId && entry.chatId === chatId,
                    );
                    if (
                        !current ||
                        current.revision !== binding.revision ||
                        current.generation !== binding.generation ||
                        (options?.isCurrent && !options.isCurrent()) ||
                        current.hostSessionId !== null
                    ) {
                        return false;
                    }
                    const updated: ConversationBinding = { ...current, hostSessionId, updatedAt: this.now() };
                    const next = currentBindings.map((entry) =>
                        entry.botId === botId && entry.chatId === chatId ? updated : entry,
                    );
                    await this.store.save(botId, next);
                    return true;
                });
                if (saved) bindingsToSave = null;
                return saved;
            } catch {
                return false;
            }
        };
        let effectiveMessage = message.text ?? "";
        let contextFiles: StagedContextFile[] = [];
        if (options?.contextBuilder) {
            if (message.chat.type === "GROUP") {
                const denial = await this.groupBlocker(botId, chatId, binding.agentKey, binding.projectId, hostSessionId);
                if (denial) return blocked(denial.code, denial.detail);
            }
            let built: Awaited<ReturnType<NonNullable<typeof options.contextBuilder>>>;
            try {
                built = await options.contextBuilder({ binding, sessionId: hostSessionId });
            } catch {
                built = { ok: false, code: "context_staging_failed" };
            }
            if (!built.ok) {
                return blockedFor(
                    {
                        botId,
                        chatId,
                        projectId: binding.projectId,
                        agentKey: binding.agentKey,
                        hostSessionId,
                        bindingRevision: binding.revision,
                        bindingGeneration: binding.generation,
                    },
                    built.code,
                    "The attachment context could not be prepared securely; no Agent call was made.",
                    false,
                );
            }
            effectiveMessage = built.messageText;
            contextFiles = built.contextFiles;
        }
        const overdue = resolveRequestedEventTime(
            message.text ?? "",
            message.date,
            this.now(),
            this.timeZone,
        );
        if (overdue?.overdue) {
            if (!(await saveSessionIfNeeded())) {
                return blocked(
                    "binding_changed",
                    "The conversation Binding changed while the turn was being prepared.",
                    false,
                );
            }
            return {
                status: "overdue",
                botId,
                chatId,
                projectId: binding.projectId,
                agentKey: binding.agentKey,
                hostSessionId,
                bindingRevision: binding.revision,
                bindingGeneration: binding.generation,
            };
        }

        if (options?.contextBuilder) {
            const verified = await resolveIsolation(this.host, binding);
            if (!verified.ok) return blocked(verified.blocker.code, verified.blocker.detail);
            if (!samePermissions(verified.value.permissions, binding.permissions)) {
                return blocked("permissions_changed", "Agent permissions changed during staging.");
            }
            const stored = await this.host.call("api/search/get_chat_session", { sessionId: hostSessionId });
            if (!isRecord(stored) || !this.sessionMatches(stored, binding, hostSessionId)) {
                return blocked("session_changed", "The host session changed during staging.");
            }
        }
        if (message.chat.type === "GROUP") {
            const denial = await this.groupBlocker(botId, chatId, binding.agentKey, binding.projectId, hostSessionId);
            if (denial) return blocked(denial.code, denial.detail);
        }
        if (options?.isCurrent && !options.isCurrent()) return blocked("binding_changed", "The request was retired.");
        if (this.authorizes && !this.authorizes(botId, context.owner.userId, context.owner.chatId)) {
            return blocked("owner_changed", "Bot access is no longer verified.");
        }
        let callResponse: unknown;
        try {
            callResponse = await this.host.call("agent/call", {
                sessionId: hostSessionId,
                message: effectiveMessage,
                ...(contextFiles.length > 0 ? { context_files: contextFiles } : {}),
            });
        } catch (error) {
            const info = hostErrorInfo(error);
            if (info.contextPressure) {
                return {
                    status: "paused",
                    botId,
                    chatId,
                    projectId: binding.projectId,
                    agentKey: binding.agentKey,
                    hostSessionId,
                    bindingRevision: binding.revision,
                    bindingGeneration: binding.generation,
                    blocker: { code: "context_pressure", detail: "The host reported context pressure." },
                };
            }
            callResponse = null;
        }
        if (!isRecord(callResponse)) {
            return blocked("agent_call_failed", "The host did not return an Agent response.", true);
        }
        if (callResponse.sessionId !== hostSessionId || callResponse.newChat === true) {
            return blocked("session_isolation_unproven", "The answer did not confirm the Project session.", true);
        }
        const interpreted = interpretAgentResponse(callResponse, {
            botId,
            chatId,
            projectId: binding.projectId,
            agentKey: binding.agentKey,
            hostSessionId,
            bindingRevision: binding.revision,
            bindingGeneration: binding.generation,
        });
        if (interpreted.status === "completed") {
            if (bindingsToSave) {
                if (!(await saveSessionIfNeeded())) {
                    return blocked(
                        "binding_changed",
                        "The conversation Binding changed while the Agent turn was running.",
                        true,
                    );
                }
            }
            return interpreted;
        }
        if (interpreted.status === "question" || interpreted.status === "awaiting_approval" || interpreted.status === "paused") {
            if (bindingsToSave && !(await saveSessionIfNeeded())) {
                return blocked(
                    "binding_changed",
                    "The conversation Binding changed while the Agent turn was running.",
                    true,
                );
            }
        }
        return interpreted;
    }

    async answerQuestion(
        scope: QuestionContinuationScope,
        input: QuestionAnswerInput,
    ): Promise<ConversationOutcome> {
        const checked = await this.verifyContinuation(scope);
        if (!checked.ok) return checked.outcome;
        if (this.authorizes && !this.authorizes(scope.botId, scope.ownerUserId, scope.ownerChatId)) {
            return blockedFor(scope, "owner_changed", "Bot access is no longer verified.", false);
        }
        let response: unknown;
        try {
            response = await this.host.call("agent/call/answer", {
                sessionId: scope.hostSessionId,
                questionId: scope.questionId,
                ...(input.values && input.values.length > 0 ? { values: input.values } : { text: input.text }),
                wait: true,
            });
        } catch (error) {
            const info = hostErrorInfo(error);
            if (info.approval) {
                return {
                    status: "awaiting_approval",
                    ...scopeFields(scope),
                    questionId: scope.questionId,
                };
            }
            if (info.closedQuestion) {
                return { status: "closed_question", ...scopeFields(scope) };
            }
            if (info.contextPressure) {
                return {
                    status: "paused",
                    ...scopeFields(scope),
                    blocker: { code: "context_pressure", detail: "The host reported context pressure." },
                };
            }
            return blockedFor(scope, "question_answer_failed", "The host did not accept the answer.", true);
        }
        return interpretAgentResponse(response, scopeFields(scope));
    }

    async skipQuestion(scope: QuestionContinuationScope): Promise<ConversationOutcome> {
        const checked = await this.verifyContinuation(scope);
        if (!checked.ok) return checked.outcome;
        if (this.authorizes && !this.authorizes(scope.botId, scope.ownerUserId, scope.ownerChatId)) {
            return blockedFor(scope, "owner_changed", "Bot access is no longer verified.", false);
        }
        try {
            await this.host.call("agent/call/stop", { sessionId: scope.hostSessionId });
        } catch {
            return blockedFor(scope, "skip_stop_failed", "The host did not confirm stopping the pending question.", true);
        }
        let readResponse: unknown;
        try {
            readResponse = await this.host.call("agent/call/read", { sessionId: scope.hostSessionId, wait: false });
        } catch {
            return blockedFor(scope, "skip_unreconciled", "The pending question could not be reconciled after a skip.", true);
        }
        if (!isRecord(readResponse)) {
            return blockedFor(scope, "skip_unreconciled", "The pending question could not be reconciled after a skip.", true);
        }
        const stillQuestion = parseNativeQuestion(readResponse.question);
        if ((stillQuestion && stillQuestion.questionId === scope.questionId) || isActiveStatus(readResponse.status)) {
            return blockedFor(scope, "skip_unreconciled", "The pending question is still active after a skip.", true);
        }
        const rechecked = await this.verifyContinuation(scope);
        if (!rechecked.ok) return rechecked.outcome;
        return {
            status: "completed",
            ...scopeFields(scope),
            answer: "Skipped that question.",
        };
    }

    async resumeEarlierTask(scope: QuestionContinuationScope): Promise<ConversationOutcome> {
        const checked = await this.verifyContinuation(scope);
        if (!checked.ok) return checked.outcome;
        if (this.authorizes && !this.authorizes(scope.botId, scope.ownerUserId, scope.ownerChatId)) {
            return blockedFor(scope, "owner_changed", "Bot access is no longer verified.", false);
        }
        let response: unknown;
        try {
            response = await this.host.call("agent/call", {
                sessionId: scope.hostSessionId,
                message: "Resume the earlier task.",
            });
        } catch (error) {
            const info = hostErrorInfo(error);
            if (info.contextPressure) {
                return {
                    status: "paused",
                    ...scopeFields(scope),
                    blocker: { code: "context_pressure", detail: "The host reported context pressure." },
                };
            }
            return blockedFor(scope, "resume_failed", "The host did not resume the earlier task.", true);
        }
        return interpretAgentResponse(response, scopeFields(scope));
    }

    async reconcileQuestion(scope: QuestionContinuationScope): Promise<ConversationOutcome> {
        const checked = await this.verifyContinuation(scope);
        if (!checked.ok) return checked.outcome;
        if (this.authorizes && !this.authorizes(scope.botId, scope.ownerUserId, scope.ownerChatId)) {
            return blockedFor(scope, "owner_changed", "Bot access is no longer verified.", false);
        }
        let response: unknown;
        try {
            response = await this.host.call("agent/call/read", { sessionId: scope.hostSessionId, wait: false });
        } catch (error) {
            const info = hostErrorInfo(error);
            if (info.contextPressure) {
                return {
                    status: "paused",
                    ...scopeFields(scope),
                    blocker: { code: "context_pressure", detail: "The host reported context pressure." },
                };
            }
            return blockedFor(scope, "reconcile_failed", "The host did not return the question state.", true);
        }
        if (!isRecord(response)) {
            return blockedFor(scope, "reconcile_failed", "The host did not return the question state.", true);
        }
        if (isApprovalResponse(response)) {
            return {
                status: "awaiting_approval",
                ...scopeFields(scope),
                questionId: scope.questionId,
            };
        }
        if (response.question === undefined || response.question === null) {
            if (isActiveStatus(response.status)) {
                return {
                    status: "awaiting_approval",
                    ...scopeFields(scope),
                    questionId: scope.questionId,
                };
            }
            if (response.status === "done" && typeof response.answer === "string") {
                return {
                    status: "completed",
                    ...scopeFields(scope),
                    answer: response.answer,
                };
            }
            return { status: "closed_question", ...scopeFields(scope) };
        }
        return interpretAgentResponse(response, scopeFields(scope));
    }

    async resumeOverdueRequest(
        scope: QuestionContinuationScope,
        originalText: string,
        newTimeText: string,
    ): Promise<ConversationOutcome> {
        const checked = await this.verifyContinuation(scope);
        if (!checked.ok) return checked.outcome;
        if (this.authorizes && !this.authorizes(scope.botId, scope.ownerUserId, scope.ownerChatId)) {
            return blockedFor(scope, "owner_changed", "Bot access is no longer verified.", false);
        }
        let response: unknown;
        try {
            response = await this.host.call("agent/call", {
                sessionId: scope.hostSessionId,
                message: `${originalText}\nUpdated requested time: ${newTimeText}`,
            });
        } catch (error) {
            const info = hostErrorInfo(error);
            if (info.contextPressure) {
                return {
                    status: "paused",
                    ...scopeFields(scope),
                    blocker: { code: "context_pressure", detail: "The host reported context pressure." },
                };
            }
            return blockedFor(scope, "agent_call_failed", "The host did not return an Agent response.", true);
        }
        return interpretAgentResponse(response, scopeFields(scope));
    }

    private async verifyContinuation(
        scope: QuestionContinuationScope,
    ): Promise<{ ok: true } | { ok: false; outcome: ConversationOutcome }> {
        let recheck: DeliveryRecheckResult;
        try {
            recheck = await this.recheckDelivery({
                botId: scope.botId,
                chatId: scope.chatId,
                projectId: scope.projectId,
                agentKey: scope.agentKey,
                bindingRevision: scope.bindingRevision,
                bindingGeneration: scope.bindingGeneration,
                hostSessionId: scope.hostSessionId,
                ownerUserId: scope.ownerUserId,
                chatType: scope.chatType,
                itemKind: "answer",
            });
        } catch {
            recheck = {
                ok: false,
                blocker: { code: "question_scope_unverified", detail: "The pending question scope could not be verified." },
            };
        }
        if (!recheck.ok) {
            return { ok: false, outcome: blockedFor(scope, recheck.blocker.code, recheck.blocker.detail, false) };
        }
        if (scope.chatType !== "GROUP" && scope.ownerChatId !== scope.chatId) {
            return {
                ok: false,
                outcome: blockedFor(scope, "question_scope_mismatch", "The pending question belongs to another owner chat.", false),
            };
        }
        return { ok: true };
    }

    async recheckDelivery(input: DeliveryRecheckInput): Promise<DeliveryRecheckResult> {
        const botId = typeof input.botId === "string" ? input.botId.trim() : "";
        const chatId = typeof input.chatId === "string" ? input.chatId.trim() : "";
        if (!botId || !chatId) {
            return { ok: false, blocker: blocker("binding_missing", "The delivery has no bound conversation.") };
        }
        return this.serialize(botId, async () => {
            let bindings: ConversationBinding[];
            try {
                bindings = await this.store.load(botId);
            } catch {
                return {
                    ok: false,
                    blocker: blocker("binding_store_unavailable", "Stored bindings could not be read."),
                };
            }
            const binding = bindings.find((entry) => entry.botId === botId && entry.chatId === chatId);
            const commandReply = input.itemKind === "command";
            let settings;
            try {
                settings = await this.standard?.load(botId);
                if ((settings && (!settings.enabled || (input.agentKey && input.agentKey !== settings.agentKey))) ||
                    (input.agentKey && bindings.some(entry => entry.agentKey !== input.agentKey))) {
                    return { ok: false, blocker: blocker("agent_unavailable", "The selected Agent is unavailable.") };
                }
            } catch {
                return { ok: false, blocker: blocker("agent_unavailable", "Agent settings could not be verified.") };
            }
            const noticeReply = input.itemKind === "notice";
            if (input.chatType === "GROUP" || binding?.chatType === "GROUP") {
                if (!(await this.groupPolicy(botId, chatId))) {
                    return { ok: false, blocker: blocker("group_disabled", "Group access is disabled.") };
                }
                if (!noticeReply && input.agentKey) {
                    const denial = await this.groupBlocker(botId, chatId, input.agentKey, input.projectId, input.hostSessionId);
                    if (denial) return { ok: false, blocker: denial };
                }
            }
            const unboundCommandSnapshot =
                (commandReply || noticeReply) &&
                input.projectId === "" &&
                input.agentKey === "" &&
                input.bindingRevision === 0 &&
                input.bindingGeneration === 0;
            if (!binding) {
                if (unboundCommandSnapshot) return { ok: true };
                if (this.standard && !input.projectId && input.hostSessionId) {
                    try {
                        if (settings?.sessions?.some(entry => entry.chatId === chatId && entry.ownerId === input.ownerUserId &&
                            entry.sessionId === input.hostSessionId) &&
                            settings.agentKey === input.agentKey && await this.standard.verify(settings, input.hostSessionId)) {
                            return { ok: true };
                        }
                    } catch {
                        return { ok: false, blocker: blocker("standard_unavailable", "Standard session verification failed.") };
                    }
                }
                return {
                    ok: false,
                    blocker: blocker("binding_missing", "The conversation Binding no longer exists."),
                };
            }
            if (unboundCommandSnapshot) {
                return {
                    ok: false,
                    blocker: blocker("binding_changed", "The conversation Binding changed after generation."),
                };
            }
            if (
                binding.projectId !== input.projectId ||
                binding.agentKey !== input.agentKey ||
                binding.revision !== input.bindingRevision ||
                binding.generation !== input.bindingGeneration
            ) {
                return {
                    ok: false,
                    blocker: blocker("binding_changed", "The conversation Binding changed after generation."),
                };
            }
            if (noticeReply) {
                if (binding.chatId !== chatId) {
                    return {
                        ok: false,
                        blocker: blocker("binding_changed", "The conversation Binding changed after generation."),
                    };
                }
                if (binding.chatType === "GROUP" && this.groupsMode !== "simulated") {
                    return {
                        ok: false,
                        blocker: blocker("groups_disabled", "Group bindings stay disabled until real Group access is verified."),
                    };
                }
                return { ok: true };
            }
            if (!commandReply) {
                if (!binding.hostSessionId || binding.hostSessionId !== input.hostSessionId) {
                    return {
                        ok: false,
                        blocker: blocker("session_changed", "The bound host session changed after generation."),
                    };
                }
                if (
                    bindings.some(
                        (entry) =>
                            !(entry.botId === botId && entry.chatId === chatId) &&
                            entry.hostSessionId === binding.hostSessionId,
                    )
                ) {
                    return {
                        ok: false,
                        blocker: blocker(
                            "session_isolation_unproven",
                            "The bound host session is shared with another conversation Binding.",
                        ),
                    };
                }
            }
            const isolation = await resolveIsolation(
                this.host,
                {
                    workspaceId: binding.workspaceId,
                    projectId: binding.projectId,
                    agentKey: binding.agentKey,
                },
            );
            if (!isolation.ok) return { ok: false, blocker: isolation.blocker };
            if (binding.chatType === "GROUP") {
                if (this.groupsMode !== "simulated") {
                    return {
                        ok: false,
                        blocker: blocker("groups_disabled", "Group bindings stay disabled until real Group access is verified."),
                    };
                }
                if (
                    !binding.group ||
                    !groupSourcesCleared(isolation.value.permissions, binding.group.clearedKnowledgeBases)
                ) {
                    return {
                        ok: false,
                        blocker: blocker(
                            "group_source_not_cleared",
                            "The Agent's sources are not limited to sources explicitly cleared for the whole Group.",
                        ),
                    };
                }
            }
            if (!samePermissions(isolation.value.permissions, binding.permissions)) {
                return {
                    ok: false,
                    blocker: blocker(
                        "permissions_changed",
                        "The Agent's permissions changed since the Binding was verified.",
                    ),
                };
            }
            if (commandReply) return { ok: true };
            const bindingSessionId = binding.hostSessionId;
            if (!bindingSessionId) {
                return {
                    ok: false,
                    blocker: blocker("session_changed", "The bound host session changed after generation."),
                };
            }
            let stored: unknown;
            try {
                stored = await this.host.call("api/search/get_chat_session", { sessionId: bindingSessionId });
            } catch {
                stored = null;
            }
            if (!isRecord(stored)) {
                return {
                    ok: false,
                    blocker: blocker("session_lost", "The bound host session was not found; delivery was withheld."),
                };
            }
            if (!this.sessionMatches(stored, binding, bindingSessionId)) {
                return {
                    ok: false,
                    blocker: blocker(
                        "session_isolation_unproven",
                        "The host session placement or Agent no longer matches this Binding.",
                    ),
                };
            }
            return { ok: true };
        });
    }

    private sessionMatches(session: Record<string, any>, binding: ConversationBinding, sessionId: string): boolean {
        return matchesSession(session, sessionId, binding.agentKey, binding.projectId);
    }
}
