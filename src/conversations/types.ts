/** Public types for per-bot and per-conversation Bindings. */

export interface ConversationBlocker {
    code: string;
    detail: string;
}

export interface BindingSources {
    kbScope: string;
    attachedKnowledgeBases: string[];
    usedKnowledgeBases: string[];
    forceUseKb: boolean;
    webOnMiss: boolean;
}

export interface BindingMemoryPermissions {
    read: boolean;
    write: false;
    scope: string | null;
}

/** Policy snapshot verified from the native Enconvo agent configuration. */
export interface BindingPermissions {
    memory: BindingMemoryPermissions;
    toolsMode: string;
    toolsPolicyHash: string;
    sources: BindingSources;
}

export interface GroupAccessPolicy {
    enabled: true;
    clearedKnowledgeBases: string[];
}

/**
 * A verified association of one bot + conversation to one Project and Agent.
 * The plugin keeps only routing metadata and the host session reference; the
 * host owns conversation histories, sessions and Memory.
 */
export interface ConversationBinding {
    schemaVersion: 1;
    botId: string;
    chatId: string;
    chatType: "PRIVATE" | "GROUP";
    workspaceId: string;
    projectId: string;
    agentKey: string;
    permissions: BindingPermissions;
    revision: number;
    generation: number;
    hostSessionId: string | null;
    group?: GroupAccessPolicy;
    lastResetCommandId?: string | null;
    createdAt: number;
    updatedAt: number;
}

export interface BindingSetInput {
    botId: string;
    chatId: string;
    projectId: string;
    agentKey: string;
    workspaceId?: string;
    chatType?: string;
    groupClearedKnowledgeBases?: string[];
}

export type BindingSetResult =
    | { ok: true; binding: ConversationBinding }
    | { ok: false; blocker: ConversationBlocker };

import type { HostQuestion } from "./clarification.ts";

export interface AgentAttachmentOutput {
    fileName?: string;
    mimeType?: string;
    dataBase64?: string;
}

export type ConversationOutcome =
    | {
          status: "completed";
          botId: string;
          chatId: string;
          projectId: string;
          agentKey: string;
          hostSessionId: string;
          bindingRevision: number;
          bindingGeneration: number;
          answer: string;
          attachments?: AgentAttachmentOutput[];
      }
    | {
          status: "question";
          botId: string;
          chatId: string;
          projectId: string;
          agentKey: string;
          hostSessionId: string;
          bindingRevision: number;
          bindingGeneration: number;
          question: HostQuestion;
      }
    | {
          status: "awaiting_approval";
          botId: string;
          chatId: string;
          projectId: string;
          agentKey: string;
          hostSessionId: string;
          bindingRevision: number;
          bindingGeneration: number;
          questionId: string | null;
      }
    | {
          status: "overdue";
          botId: string;
          chatId: string;
          projectId: string;
          agentKey: string;
          hostSessionId: string;
          bindingRevision: number;
          bindingGeneration: number;
      }
    | {
          status: "closed_question";
          botId: string;
          chatId: string;
          projectId: string;
          agentKey: string;
          hostSessionId: string;
          bindingRevision: number;
          bindingGeneration: number;
      }
    | {
          status: "paused";
          botId: string;
          chatId: string;
          projectId: string;
          agentKey: string;
          hostSessionId: string;
          bindingRevision: number;
          bindingGeneration: number;
          blocker: ConversationBlocker;
      }
    | {
          status: "blocked";
          botId: string;
          chatId: string;
          projectId?: string;
          agentKey?: string;
          hostSessionId?: string;
          bindingRevision?: number;
          bindingGeneration?: number;
          blocker: ConversationBlocker;
          /** True when the agent call was attempted before a response failed isolation checks. */
          agentCalled: boolean;
      };

export interface DeliveryRecheckInput {
    botId: string;
    chatId: string;
    projectId: string;
    agentKey: string;
    bindingRevision: number;
    bindingGeneration: number;
    hostSessionId: string;
    ownerUserId: string;
    itemKind?: "answer" | "command" | "notice";
}

export type DeliveryRecheckResult =
    | { ok: true }
    | { ok: false; blocker: ConversationBlocker };

export interface QuestionContinuationScope {
    botId: string;
    chatId: string;
    ownerUserId: string;
    ownerChatId: string;
    projectId: string;
    agentKey: string;
    bindingRevision: number;
    bindingGeneration: number;
    hostSessionId: string;
    questionId: string;
}

export interface QuestionAnswerInput {
    text: string;
    values?: string[];
}

export interface PendingFollowupInput {
    botId: string;
    chatId: string;
    ownerUserId: string;
    ownerChatId: string;
    fromId: string;
    fromDisplayName: string;
    isBot: boolean;
    eventName: string;
    eventDate: number;
    text: string;
    sourceMessageId: string;
    now: number;
}

export interface PendingQuestionInput {
    botId: string;
    chatId: string;
    ownerUserId: string;
    ownerChatId: string;
    projectId: string;
    agentKey: string;
    bindingRevision: number;
    bindingGeneration: number;
    hostSessionId: string;
    questionId: string;
    originSeq: number;
    kind: "host" | "approval" | "overdue" | "attachment";
    status: "awaiting_question" | "awaiting_approval" | "closed_prompt" | "paused";
    title: string;
    message: string;
    mode: string;
    options: Array<{ label: string; value: string; description?: string }>;
    multiple: boolean;
    now: number;
}

export interface StoredPendingQuestion {
    id: number;
    botId: string;
    chatId: string;
    ownerUserId: string;
    ownerChatId: string;
    projectId: string;
    agentKey: string;
    bindingRevision: number;
    bindingGeneration: number;
    hostSessionId: string;
    questionId: string;
    originSeq: number;
    kind: "host" | "approval" | "overdue" | "attachment";
    status: "awaiting_question" | "awaiting_approval" | "closed_prompt" | "paused";
    title: string;
    message: string;
    mode: string;
    options: Array<{ label: string; value: string; description?: string }>;
    multiple: boolean;
    createdAt: number;
    updatedAt: number;
}

export interface StoredPendingFollowup {
    id: number;
    botId: string;
    chatId: string;
    ownerUserId: string;
    ownerChatId: string;
    fromId: string;
    fromDisplayName: string;
    isBot: boolean;
    eventName: string;
    eventDate: number;
    text: string;
    sourceMessageId: string;
}

export interface StoredAttachment {
    id: number;
    attachmentRef: string;
    botId: string;
    chatId: string;
    chatType: string;
    messageId: string;
    eventKind: string;
    sourceUrlCipher: string;
    fileName: string;
    state: "pending" | "downloading" | "secured" | "rejected" | "expired";
    errorCode: string | null;
    mimeType: string | null;
    mediaKind: "image" | "document" | null;
    sizeBytes: number | null;
    width: number | null;
    height: number | null;
    pageCount: number | null;
    sha256: string | null;
    cipherFile: string | null;
    extractCipher: string | null;
    retentionMs: number;
    receivedAt: number;
    expiresAt: number;
    securedAt: number | null;
    updatedAt: number;
    bindingRevision: number;
    bindingGeneration: number;
}

export interface BindingStore {
    load(botId: string): Promise<ConversationBinding[]>;
    save(botId: string, bindings: ConversationBinding[]): Promise<void>;
}
