import { emptyState, normalizeState, serializeState, type StateStore } from "./state-store.ts";
import type { OperatorStatus, PersistedState, ProtectedSettings, ZaloBotApp } from "./types.ts";

/** Default Enconvo command key that owns the Zalo Bot preferences. */
export const DEFAULT_ZALO_BOT_COMMAND_KEY = "zalo_bot|zalo_bot";

/**
 * Minimal shape of the Enconvo SDK APIs used by the pairing module. The host
 * passes the real exports from `@enconvo/api`; tests pass a service double.
 */
export interface EnconvoCommandManageApi {
    loadCommandConfig(params: { commandKey: string; decrypt?: boolean }): Promise<Record<string, unknown>>;
}

export interface EnconvoPreferenceManageApi {
    updatePreference(params: {
        keys: string[];
        value: any;
        storeType?: "native-kv" | "file" | `file://${string}` | `preference-key:${string}` | `command-key:${string}`;
        preferenceKey: string;
        encrypt?: boolean;
        defaultObject?: object;
    }): Promise<unknown>;
    removePreferenceKeys(params: { keys: string[]; preferenceKey: string }): Promise<unknown>;
}

export interface EnconvoKvApi {
    get(key: string, defaultValue?: string | null): Promise<string | null>;
    set(key: string, value: string, type?: string): Promise<void>;
}

export interface EnconvoEncryptApi {
    encrypt(text: string): Promise<unknown>;
    decrypt(text: string): Promise<unknown>;
}

export interface EnconvoAlertApi {
    show(params: {
        title: string;
        message: string;
        confirm_button_text?: string;
        cancel_button_text?: string;
    }): Promise<"confirm" | "cancel">;
}

export interface EnconvoNativeApi {
    CommandManageUtils: EnconvoCommandManageApi;
    PreferenceManageUtils: EnconvoPreferenceManageApi;
    Alert: EnconvoAlertApi;
    KV: EnconvoKvApi;
    EncryptUtils: EnconvoEncryptApi;
}

export interface EnconvoProtectedSettingsOptions {
    commandKey?: string;
    tokenKey?: string;
}

/**
 * Stores the Zalo Bot token as an encrypted Enconvo password preference.
 * Saving calls `PreferenceManageUtils.updatePreference({ encrypt: true })`
 * and loading calls `CommandManageUtils.loadCommandConfig({ decrypt: true })`,
 * which decrypts preferences declared with `type: "password"`.
 */
export class EnconvoProtectedSettings implements ProtectedSettings {
    private readonly native: Pick<EnconvoNativeApi, "CommandManageUtils" | "PreferenceManageUtils">;
    private readonly commandKey: string;
    private readonly tokenKey: string;

    constructor(
        native: Pick<EnconvoNativeApi, "CommandManageUtils" | "PreferenceManageUtils">,
        options: EnconvoProtectedSettingsOptions = {},
    ) {
        this.native = native;
        this.commandKey = options.commandKey ?? DEFAULT_ZALO_BOT_COMMAND_KEY;
        this.tokenKey = options.tokenKey ?? "bot_token";
    }

    async getToken(): Promise<string | null> {
        const config = await this.native.CommandManageUtils.loadCommandConfig({
            commandKey: this.commandKey,
            decrypt: true,
        });
        const value = config[this.tokenKey];
        return typeof value === "string" && value.trim().length > 0 ? value : null;
    }

    async setToken(token: string): Promise<void> {
        await this.native.PreferenceManageUtils.updatePreference({
            preferenceKey: this.commandKey,
            keys: [this.tokenKey],
            value: token,
            encrypt: true,
        });
    }

    async deleteToken(): Promise<void> {
        await this.native.PreferenceManageUtils.removePreferenceKeys({
            preferenceKey: this.commandKey,
            keys: [this.tokenKey],
        });
    }
}

export function createEnconvoProtectedSettings(
    native: Pick<EnconvoNativeApi, "CommandManageUtils" | "PreferenceManageUtils">,
    options: EnconvoProtectedSettingsOptions = {},
): EnconvoProtectedSettings {
    return new EnconvoProtectedSettings(native, options);
}

/**
 * Stores pairing state in Enconvo's native KV store, encrypting the JSON value
 * with `EncryptUtils` before saving it. The token never lives in this state.
 */
export class EnconvoKvStateStore implements StateStore {
    private readonly native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">;
    private readonly key: string;

    constructor(
        native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">,
        key = "zalo_bot:state",
    ) {
        this.native = native;
        this.key = key;
    }

    async load(): Promise<PersistedState> {
        const stored = await this.native.KV.get(this.key, null);
        if (stored === null || stored === undefined || stored === "") return emptyState();
        const plaintext = String(await this.native.EncryptUtils.decrypt(stored));
        return normalizeState(JSON.parse(plaintext));
    }

    async save(state: PersistedState): Promise<void> {
        const plaintext = serializeState(state);
        const encrypted = String(await this.native.EncryptUtils.encrypt(plaintext));
        await this.native.KV.set(this.key, encrypted);
    }
}

export function createEnconvoKvStateStore(
    native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">,
    key = "zalo_bot:state",
): EnconvoKvStateStore {
    return new EnconvoKvStateStore(native, key);
}

export interface EnconvoConfirmationOutcome {
    confirmed: boolean;
    action: "confirm" | "cancel" | "none";
    status: OperatorStatus | null;
    error?: string;
}

/**
 * Shows the pending Zalo identity in Enconvo's native confirmation dialog.
 * Only an explicit `confirm` action calls the operator confirmation route with
 * the exact pending `candidateId` and `userId`.
 */
export async function confirmPendingOwnerInEnconvo(
    app: ZaloBotApp,
    alert: EnconvoAlertApi,
): Promise<EnconvoConfirmationOutcome> {
    const statusResponse = await app.handleOperatorRequest(
        new Request("http://enconvo.local/operator/status", { method: "GET" }),
    );
    const current = await readJson<OperatorStatus>(statusResponse);
    const pending = current?.pendingOwner;
    if (!pending) {
        return { confirmed: false, action: "none", status: current };
    }

    const displayName = oneLine(pending.displayName) || oneLine(pending.userId);
    const action = await alert.show({
        title: "Xác nhận Bot owner",
        message:
            `Xác nhận danh tính Bot owner?\n` +
            `Tên hiển thị: ${displayName}\n` +
            `Zalo user ID: ${oneLine(pending.userId)}\n` +
            `Chat ID: ${oneLine(pending.chatId)}\n` +
            `Chỉ xác nhận nếu các thông tin này khớp với người đã gửi mã ghép đôi.`,
        confirm_button_text: "Xác nhận",
        cancel_button_text: "Hủy",
    });
    if (action !== "confirm") {
        return { confirmed: false, action: "cancel", status: current };
    }

    const confirmResponse = await app.handleOperatorRequest(
        new Request("http://enconvo.local/operator/pairing/confirm", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ candidateId: pending.candidateId, userId: pending.userId }),
        }),
    );
    const body = await readJson<OperatorStatus & { error?: string; status?: OperatorStatus }>(confirmResponse);
    if (!confirmResponse.ok) {
        return {
            confirmed: false,
            action: "confirm",
            status: body?.status ?? current,
            error: typeof body?.error === "string" ? body.error : "confirmation_failed",
        };
    }
    return { confirmed: true, action: "confirm", status: body };
}

/**
 * Called by the Enconvo plugin lifecycle API route declared as
 * `lifecycle.onApiServerStarted` in package.json. Restores polling when the
 * operator previously had it running, while keeping webhook and listener
 * conflict refusals intact.
 */
export async function restorePollingOnHostStartup(app: ZaloBotApp): Promise<Response> {
    return app.handleOperatorRequest(
        new Request("http://enconvo.local/operator/polling/restore", { method: "POST" }),
    );
}

function oneLine(value: string, maxLength = 160): string {
    return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

async function readJson<T>(response: Response): Promise<T | null> {
    const text = await response.text();
    if (!text) return null;
    try {
        return JSON.parse(text) as T;
    } catch {
        return null;
    }
}
