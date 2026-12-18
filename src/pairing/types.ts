/** Public types for the pairing and polling module. */

export interface VerifiedBot {
    id: string;
    accountName: string;
    accountType: string;
    canJoinGroups: boolean;
}

export interface OwnerRecord {
    userId: string;
    displayName: string;
    chatId: string;
    pairedAt: number;
}

export interface PendingOwnerCandidate {
    candidateId: string;
    userId: string;
    displayName: string;
    chatId: string;
    requestedAt: number;
}

export interface ActivePairingCode {
    code: string;
    expiresAt: number;
}

export interface WebhookConfig {
    url: string;
    secret: string;
    updatedAt: number;
    verificationOutcome: string | null;
}

export interface WebhookStatus {
    configured: boolean;
    active: boolean;
    url: string | null;
    verificationOutcome: string | null;
    lastError: string | null;
    processedEvents: number;
    lastEventAt: number | null;
}

export interface NormalizedInboundMessage {
    eventName: string;
    messageId: string;
    date: number;
    from: { id: string; displayName: string; isBot: boolean };
    chat: { id: string; type: string };
    text: string | null;
    media?: {
        kind: "image" | "file";
        url: string;
        fileName?: string;
    };
    mentions?: Array<{ id: string; isBot: boolean }>;
    replyTo?: { messageId?: string; fromId: string; isBot: boolean };
}

export interface AuthorizedMessageContext {
    botId: string;
    bot: VerifiedBot | null;
    owner: OwnerRecord | null;
}

export type AuthorizedMessageHandler = (
    message: NormalizedInboundMessage,
    context: AuthorizedMessageContext,
) => void | boolean | Promise<void | boolean>;

export interface PersistedState {
    version: 1;
    bot: VerifiedBot | null;
    owner: OwnerRecord | null;
    pairing: ActivePairingCode | null;
    pendingOwner: PendingOwnerCandidate | null;
    usedCodeHashes: string[];
    /** True while the operator expects polling to run, including across host restarts. */
    enabled: boolean;
    pollingDesired: boolean;
    webhook: WebhookConfig | null;
}

export type LogEntry = {
    level: "info" | "warn" | "error";
    event: string;
    fields?: Record<string, string | number | boolean | null>;
};

export type LogSink = (entry: LogEntry) => void;

export interface ProtectedSettings {
    getToken(): Promise<string | null>;
    setToken(token: string): Promise<void>;
    deleteToken(): Promise<void>;
}

export interface OperatorStatus {
    enabled: boolean;
    bot: VerifiedBot | null;
    tokenConfigured: boolean;
    polling: {
        running: boolean;
        conflict: "webhook" | "listener" | null;
        lastError: string | null;
        processedUpdates: number;
    };
    webhook: WebhookStatus;
    intakeMode: "webhook" | "polling" | "none";
    pairing: ActivePairingCode | null;
    pendingOwner: PendingOwnerCandidate | null;
    owner: OwnerRecord | null;
    conversation?: Record<string, unknown>;
}

export interface ZaloBotApp {
    handleOperatorRequest(request: Request): Promise<Response>;
    handleWebhookRequest(request: Request): Promise<Response>;
    close(): Promise<void>;
    isEnabled?(): boolean;
    authorizes?(botId: string, userId: string, chatId: string): boolean;
    getAuthorizationSnapshot?(): Promise<{ bot: VerifiedBot | null; owner: OwnerRecord | null }>;
    getProtectedToken?(): Promise<string | null>;
}
