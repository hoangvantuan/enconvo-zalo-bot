/**
 * In-memory stand-in for the Enconvo Local API routes the compatibility check
 * calls. It keeps the semantics that matter here: a created chat session has a
 * projectId, `agent/call` continues the session named by `sessionId`, and
 * Memory access follows the Agent's effective `enable_memory` / `memory_write`
 * flags. Tests inject it as the public host boundary.
 */

import { CHAT_REPLY_NOTE } from "../../src/conversations/service.ts";
import { createHash } from "node:crypto";

export interface FakeProject {
    id: string;
    title: string;
    path?: string;
    exists?: boolean;
    archivedAt?: number | null;
    lastActivityTime?: number;
    /** A Project-specific fact the fake Agent can answer from its session's Project. */
    fact?: string;
}

export interface FakeSessionMessage {
    role: "user" | "assistant";
    content: string;
}

export interface FakeSession {
    id: string;
    sessionId: string;
    extensionName: string;
    commandName: string;
    title: string;
    status: string;
    projectId: string | null;
    worktreeId: string | null;
    archivedAt: number | null;
    createdAt: number;
    updatedAt: number;
    /** Host-owned conversation history, kept per session and never by the plugin. */
    history: FakeSessionMessage[];
}

export interface FakeAnsweredTurn {
    sessionId: string;
    projectId: string | null;
    message: string;
    answer: string;
}

export interface RecordedHostCall {
    route: string;
    params: any;
}

export interface FakeStagedContextFile {
    attachmentRef: string;
    fileName: string;
    mimeType: string;
    kind: "image" | "document";
    sizeBytes: number;
    sha256: string;
    stagedReference: string;
}

export interface FakeEnconvoHostOptions {
    workspaceId?: string;
    workspaceName?: string;
    projects?: FakeProject[];
    agentKey?: string;
    agentConfig?: Record<string, any>;
    preferenceDefinitions?: Array<Record<string, any>>;
    now?: () => number;
}

const DEFAULT_PREFERENCE_DEFINITIONS: Array<Record<string, any>> = [
    { name: "enable_memory", type: "checkbox", title: "Enable Memory", default: true },
    { name: "memory_write", type: "checkbox", title: "Remember new things", default: true },
    { name: "memory_scope", type: "dropdown", title: "Other Memories", default: "all" },
    { name: "memory_keep_pinned", type: "checkbox", title: "Still include pinned Memories", default: true },
    { name: "tool_access", type: "object", title: "Tools & Skills", default: { mode: "auto" } },
    { name: "kb_scope", type: "dropdown", title: "Where it looks", default: "all" },
    { name: "attached_knowledge_base", type: "attached_knowledge_base", title: "Chosen knowledge bases", default: [] },
    { name: "used_knowledge_bases", type: "tags", title: "Used Knowledge Bases", default: [] },
    { name: "force_use_kb", type: "checkbox", title: "Read them before every reply", default: false },
    { name: "kb_web_on_miss", type: "checkbox", title: "Search the web when they don’t have it", default: true },
];

/** The message without the Zalo reply note the plugin appends to it. */
export function ownerWords(message: unknown): string {
    return String(message ?? "").replace(`\n\n${CHAT_REPLY_NOTE}`, "");
}

export class FakeEnconvoHost {
    calls: RecordedHostCall[] = [];
    createdSessionIds: string[] = [];
    sessions = new Map<string, FakeSession>();
    memoryWrites: Array<{ sessionId: string; text: string }> = [];
    memoryReads = 0;
    answeredTurns: FakeAnsweredTurn[] = [];

    workspace: { id: string; name: string };
    projects: FakeProject[];
    agentConfigs = new Map<string, Record<string, any>>();
    preferenceDefinitions: Array<Record<string, any>>;
    uiActiveProjectId: string | null;

    createSessionProjectOverride: string | null | undefined = undefined;
    storedSessionProjectOverride: string | null | undefined = undefined;
    createSessionAgentOverride: string | null | undefined = undefined;
    storedSessionAgentOverride: string | null | undefined = undefined;
    agentAnswerOverride: ((token: string | null, params: any) => string) | null = null;
    agentCallOverride: ((params: any, session: FakeSession) => any) | null = null;
    stagedContextFiles: FakeStagedContextFile[] = [];
    contextStageFailure: string | null = null;
    mediaInterpretOverride: ((input: any) => any) | null = null;
    mediaInterpretCalls: Array<{ fileName: string; kind: string; sizeBytes: number; mimeType: string }> = [];
    agentCallGate: Promise<void> | null = null;
    agentIdentityOverride: string | null = null;
    agentStatusOverride: string | null = null;
    agentQuestionOverride: unknown = undefined;
    agentErrorOverride: string | undefined = undefined;
    agentNewChatOverride: boolean | null = null;
    omitPlacementFromCreateResponse = false;
    omitAgentFromCreateResponse = false;

    private clock: () => number;

    constructor(options: FakeEnconvoHostOptions = {}) {
        this.workspace = { id: options.workspaceId ?? "ws-test", name: options.workspaceName ?? "Test Workspace" };
        this.projects = options.projects ?? [
            {
                id: "proj-isolated",
                title: "Zalo Bot Compatibility Test",
                path: "/tmp/fake/isolated-test",
                exists: true,
                archivedAt: null,
                lastActivityTime: 1,
            },
            {
                id: "proj-other",
                title: "Other Project",
                path: "/tmp/fake/other",
                exists: true,
                archivedAt: null,
                lastActivityTime: 2,
            },
        ];
        this.uiActiveProjectId = this.projects[0]?.id ?? null;
        const agentKey = options.agentKey ?? "chat_with_ai|chat_command";
        const [extensionName = "chat_with_ai", commandName = "chat_command"] = agentKey.split("|");
        this.agentConfigs.set(agentKey, {
            extensionName,
            commandName,
            enable_memory: false,
            memory_write: false,
            memory_scope: "all",
            memory_keep_pinned: false,
            tool_access: { mode: "auto" },
            kb_scope: "only_chosen",
            attached_knowledge_base: ["kb-cleared"],
            used_knowledge_bases: ["kb-cleared"],
            force_use_kb: true,
            kb_web_on_miss: false,
            working_directory: "default",
            ...(options.agentConfig ?? {}),
        });
        this.preferenceDefinitions = structuredClone(options.preferenceDefinitions ?? DEFAULT_PREFERENCE_DEFINITIONS);
        this.clock = options.now ?? (() => 1797335000000);
    }

    setAgentConfig(agentKey: string, patch: Record<string, any>): void {
        const current = this.agentConfigs.get(agentKey) ?? {};
        this.agentConfigs.set(agentKey, { ...current, ...patch });
    }

    sessionCalls(): RecordedHostCall[] {
        return this.calls.filter(
            (call) => call.route === "search/create_chat_session" || call.route === "api/search/create_chat_session",
        );
    }

    agentCalls(): RecordedHostCall[] {
        return this.calls.filter((call) => call.route === "agent/call");
    }

    async stageContextFiles(input: {
        botId: string;
        chatId: string;
        sessionId: string;
        bindingRevision: number;
        bindingGeneration: number;
        ownerUserId: string;
        files: Array<{
            attachmentRef: string;
            fileName: string;
            mimeType: string;
            kind: "image" | "document";
            sizeBytes: number;
            bytes: Uint8Array;
        }>;
    }): Promise<{ ok: true; contextFiles: Array<{ reference: string; name: string; kind: "image" | "document"; mimeType: string; sizeBytes: number }> } | { ok: false; code: string }> {
        this.calls.push({ route: "media/stage_context_files", params: { botId: input.botId, sessionId: input.sessionId, bindingRevision: input.bindingRevision, bindingGeneration: input.bindingGeneration, ownerUserId: input.ownerUserId, count: input.files.length } });
        if (this.contextStageFailure) return { ok: false, code: this.contextStageFailure };
        const contextFiles = [];
        for (const file of input.files) {
            const digest = createHash("sha256").update(file.bytes).digest("hex");
            const reference = `ctx-${createHash("sha256").update(`${input.sessionId}\u0000${file.attachmentRef}`).digest("hex").slice(0, 16)}`;
            this.stagedContextFiles.push({
                attachmentRef: file.attachmentRef,
                fileName: file.fileName,
                mimeType: file.mimeType,
                kind: file.kind,
                sizeBytes: file.sizeBytes,
                sha256: digest,
                stagedReference: reference,
            });
            contextFiles.push({ reference, name: file.fileName, kind: file.kind, mimeType: file.mimeType, sizeBytes: file.sizeBytes });
        }
        return { ok: true, contextFiles };
    }

    async interpret(input: any): Promise<any> {
        this.mediaInterpretCalls.push({ fileName: String(input.fileName ?? ""), kind: String(input.kind ?? ""), sizeBytes: input.bytes?.byteLength ?? 0, mimeType: String(input.mimeType ?? "") });
        if (this.mediaInterpretOverride) return this.mediaInterpretOverride(input);
        return { readable: false, reason: "fake_unreadable" };
    }

    /** The answer each chat's latest turn gave, served back as that turn's history. */
    latestAnswers = new Map<string, string>();

    async call(route: string, params: Record<string, any> = {}): Promise<unknown> {
        const response: any = await this.dispatch(route, params);
        this.noteAnswer(route, params, response);
        return response;
    }

    noteAnswer(route: string, params: Record<string, any>, response: any): void {
        if (/^agent\/call(\/answer|\/read)?$/.test(route) && typeof response?.answer === "string") {
            this.latestAnswers.set(String(params.sessionId ?? response.sessionId), response.answer);
        }
    }

    private async dispatch(route: string, params: Record<string, any>): Promise<unknown> {
        const safeParams = structuredClone(params ?? {});
        this.calls.push({ route, params: safeParams });

        switch (route) {
            case "enconvo/workspaces/index":
                return {
                    current: this.workspace.id,
                    workspaces: [
                        {
                            id: this.workspace.id,
                            name: this.workspace.name,
                            order: this.workspace.id === "personal" ? 0 : 1,
                        },
                    ],
                };

            case "search/project/list": {
                // A UI Project switch changes which Project is first/most recent.
                const ordered = [...this.projects].sort((left, right) => {
                    if (left.id === this.uiActiveProjectId) return -1;
                    if (right.id === this.uiActiveProjectId) return 1;
                    return (right.lastActivityTime ?? 0) - (left.lastActivityTime ?? 0);
                });
                return { projects: structuredClone(ordered) };
            }

            case "enconvo/get_command_config": {
                const commandKey = String(params.commandKey ?? "");
                const config = this.agentConfigs.get(commandKey);
                if (!config) throw new Error(`unknown command key: ${commandKey}`);
                return structuredClone(config);
            }

            case "config/preferences": {
                const commandKey = String(params.commandKey ?? "");
                return {
                    commandKey,
                    preferences: structuredClone(this.preferenceDefinitions),
                };
            }

            case "search/create_chat_session":
            case "api/search/create_chat_session": {
                const sessionId = String(params.sessionId ?? params.id ?? "");
                if (!sessionId) throw new Error("sessionId is required");
                this.createdSessionIds.push(sessionId);
                const responsePlacement =
                    this.createSessionProjectOverride !== undefined
                        ? this.createSessionProjectOverride
                        : (params.projectId ?? null);
                const storedPlacement =
                    this.storedSessionProjectOverride !== undefined
                        ? this.storedSessionProjectOverride
                        : responsePlacement;
                const apiScopedRoute = route === "api/search/create_chat_session";
                const effectiveAgent =
                    this.storedSessionAgentOverride !== undefined
                        ? this.storedSessionAgentOverride
                        : apiScopedRoute
                          ? `${String(params.extensionName ?? "")}|${String(params.commandName ?? "")}`
                          : "search|create_chat_session";
                const [storedExtensionName = "", storedCommandName = ""] = (effectiveAgent ?? "").split("|");
                const responseAgent =
                    this.createSessionAgentOverride !== undefined
                        ? this.createSessionAgentOverride
                        : effectiveAgent;
                const [responseExtensionName = "", responseCommandName = ""] = (responseAgent ?? "").split("|");
                const now = this.clock();
                const session: FakeSession = {
                    id: sessionId,
                    sessionId,
                    extensionName: storedExtensionName,
                    commandName: storedCommandName,
                    title: String(params.title ?? ""),
                    status: String(params.status ?? "idle"),
                    projectId: storedPlacement,
                    worktreeId: null,
                    archivedAt: null,
                    createdAt: now,
                    updatedAt: now,
                    history: [],
                };
                this.sessions.set(sessionId, session);
                const publicSession = { ...session } as Partial<FakeSession>;
                delete publicSession.history;
                const response: Record<string, any> = {
                    ...structuredClone(publicSession),
                    extensionName: responseExtensionName,
                    commandName: responseCommandName,
                    projectId: responsePlacement,
                    commandKey: sessionId,
                    runtimeCommandKey: `${responseExtensionName}|${responseCommandName}`,
                    runStatus: session.status,
                    window: "",
                    parentSessionId: null,
                    subagentRole: null,
                    sideOfSessionId: null,
                    temporary: false,
                    runMode: null,
                    knowledgeSources: [],
                    continuedOn: undefined,
                    fixedKey: "",
                };
                if (this.omitPlacementFromCreateResponse) delete response.projectId;
                if (this.omitAgentFromCreateResponse) {
                    delete response.extensionName;
                    delete response.commandName;
                    delete response.commandKey;
                    delete response.runtimeCommandKey;
                }
                return response;
            }

            case "search/get_chat_session":
            case "api/search/get_chat_session": {
                const sessionId = String(params.sessionId ?? "");
                const session = this.sessions.get(sessionId);
                if (!session) return null;
                const publicSession = { ...session } as Partial<FakeSession>;
                delete publicSession.history;
                return {
                    ...structuredClone(publicSession),
                    commandKey: sessionId,
                    runtimeCommandKey: `${session.extensionName}|${session.commandName}`,
                    runStatus: session.status,
                    window: "",
                    parentSessionId: null,
                    subagentRole: null,
                    sideOfSessionId: null,
                    temporary: false,
                    runMode: null,
                    knowledgeSources: [],
                    continuedOn: undefined,
                    fixedKey: "",
                };
            }

            case "agent/call": {
                const sessionId = String(params.sessionId ?? "");
                const session = this.sessions.get(sessionId);
                if (!session) throw new Error("called chat not found");
                if (this.agentCallGate) await this.agentCallGate;
                if (this.agentCallOverride) {
                    return structuredClone(this.agentCallOverride(safeParams, session));
                }
                const message = ownerWords(params.message);
                const codePattern = /ZB-(?:COMPAT|RESUME)-[A-Za-z0-9-]+/;
                const messageCode = codePattern.exec(message)?.[0] ?? null;
                const historyCode =
                    [...session.history]
                        .reverse()
                        .map((entry) => codePattern.exec(entry.content)?.[0] ?? null)
                        .find((code) => code !== null) ?? null;
                const projectFact = this.projects.find((project) => project.id === session.projectId)?.fact ?? "";
                const agentKey = `${session.extensionName}|${session.commandName}`;
                const config = this.agentConfigs.get(agentKey) ?? {};
                if (config.enable_memory === true || config.enable_memory === "true") {
                    this.memoryReads += 1;
                    if (config.memory_write !== false && config.memory_write !== "false") {
                        this.memoryWrites.push({ sessionId, text: message });
                    }
                }
                const defaultAnswer = messageCode
                    ? `Acknowledged ${messageCode}.`
                    : historyCode
                      ? `Previous session code ${historyCode}${projectFact ? `; project fact ${projectFact}` : ""}.`
                      : `Acknowledged without a compatibility token.${projectFact ? ` Project fact ${projectFact}.` : ""}`;
                const answer = this.agentAnswerOverride?.(messageCode ?? historyCode, safeParams) ?? defaultAnswer;
                session.history.push({ role: "user", content: message }, { role: "assistant", content: answer });
                session.updatedAt = this.clock();
                this.answeredTurns.push({ sessionId, projectId: session.projectId, message, answer });
                const response: Record<string, any> = {
                    sessionId,
                    agent: this.agentIdentityOverride ?? agentKey,
                    agentName: "Compatibility Agent",
                    newChat: this.agentNewChatOverride ?? false,
                    status: this.agentStatusOverride ?? "done",
                    answer,
                };
                if (this.agentQuestionOverride !== undefined) response.question = this.agentQuestionOverride;
                if (this.agentErrorOverride !== undefined) response.error = this.agentErrorOverride;
                return response;
            }

            case "message_manager/get_messages": {
                const answer = this.latestAnswers.get(String(params.sessionId ?? ""));
                return {
                    messages: answer === undefined ? [] : [
                        { role: "user", content: [{ type: "text", text: "the request" }] },
                        { role: "assistant", content: [{ type: "text", text: answer }] },
                    ],
                    pagination: { hasNextPage: false },
                };
            }

            default:
                throw new Error(`unexpected route: ${route}`);
        }
    }
}
