import { createHash } from "node:crypto";

import { emptyState, normalizeState, serializeState, type StateStore } from "./state-store.ts";
import { PLUGIN_ID } from "../plugin/id.ts";
import type { OperatorStatus, PersistedState, ProtectedSettings, ZaloBotApp } from "./types.ts";

/** Default Enconvo command key that owns the Zalo Bot preferences. */
export const DEFAULT_ZALO_BOT_COMMAND_KEY = `${PLUGIN_ID}|zalo_bot`;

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

type ProtectedSettingsNative = Pick<EnconvoNativeApi, "CommandManageUtils" | "PreferenceManageUtils"> &
    Partial<Pick<EnconvoNativeApi, "EncryptUtils" | "KV">>;

/**
 * Stores the Zalo Bot token as an encrypted Enconvo password preference.
 * Saving calls `PreferenceManageUtils.updatePreference({ encrypt: true })`.
 * The declared legacy `bot_token` is decrypted by
 * `CommandManageUtils.loadCommandConfig({ decrypt: true })`, but the installed
 * SDK only decrypts preferences declared as `type: "password"` in the manifest.
 * Per-bot `bot_token:<hash>` keys are dynamic and undeclared, so they are read
 * raw and explicitly opened through the native `EncryptUtils.decrypt`; missing,
 * plaintext, empty or unreadable dynamic values fail closed without falling back
 * to the legacy slot.
 */
export class EnconvoProtectedSettings implements ProtectedSettings {
    private readonly native: ProtectedSettingsNative;
    private readonly commandKey: string;
    private readonly tokenKey: string;
    private readonly guardKey: string;

    constructor(native: ProtectedSettingsNative, options: EnconvoProtectedSettingsOptions = {}) {
        this.native = native;
        this.commandKey = options.commandKey ?? DEFAULT_ZALO_BOT_COMMAND_KEY;
        this.tokenKey = options.tokenKey ?? "bot_token";
        this.guardKey = `${PLUGIN_ID}:token_guard:${createHash("sha256").update(this.tokenKey).digest("hex").slice(0, 32)}`;
    }

    private isScopedToken(): boolean {
        return this.tokenKey !== "bot_token";
    }

    private async decryptScopedToken(raw: string): Promise<string | null> {
        const encryptUtils = this.native.EncryptUtils;
        if (!encryptUtils || typeof encryptUtils.decrypt !== "function") return null;
        let decrypted: unknown;
        try {
            decrypted = await encryptUtils.decrypt(raw);
        } catch {
            return null;
        }
        if (typeof decrypted !== "string" || decrypted.length === 0) return null;
        // A stored scoped token that did not change when opened was not sealed
        // or could not be opened; never pass it to the Zalo API.
        if (decrypted === raw) return null;
        return decrypted.trim().length > 0 ? decrypted : null;
    }

    private async readTokenGuardState(): Promise<"clear" | "blocked"> {
        const kv = this.native.KV;
        if (!kv || typeof kv.get !== "function") {
            throw new Error("protected_token_state_unreadable");
        }
        let stored: string | null | undefined;
        try {
            stored = await kv.get(this.guardKey, null);
        } catch {
            throw new Error("protected_token_state_unreadable");
        }
        if (stored === null || stored === undefined || stored === "") return "clear";
        return "blocked";
    }

    private async writeTokenGuard(): Promise<void> {
        const kv = this.native.KV;
        const encryptUtils = this.native.EncryptUtils;
        if (
            !kv ||
            typeof kv.get !== "function" ||
            typeof kv.set !== "function" ||
            !encryptUtils ||
            typeof encryptUtils.encrypt !== "function"
        ) {
            throw new Error("protected_token_guard_save_failed");
        }
        const marker = JSON.stringify({ version: 1, blocked: true });
        let raw: unknown;
        try {
            raw = await encryptUtils.encrypt(marker);
        } catch {
            throw new Error("protected_token_guard_save_failed");
        }
        if (raw === null || raw === undefined) throw new Error("protected_token_guard_save_failed");
        const sealed = String(raw);
        if (sealed.length === 0 || sealed === marker) throw new Error("protected_token_guard_save_failed");
        try {
            await kv.set(this.guardKey, sealed);
            const readBack = await kv.get(this.guardKey, null);
            if (readBack !== sealed) throw new Error("protected_token_guard_save_failed");
        } catch {
            throw new Error("protected_token_guard_save_failed");
        }
    }

    private async clearTokenGuard(): Promise<void> {
        const kv = this.native.KV;
        if (!kv || typeof kv.get !== "function" || typeof kv.set !== "function") {
            throw new Error("protected_token_guard_clear_failed");
        }
        try {
            await kv.set(this.guardKey, "");
            const readBack = await kv.get(this.guardKey, null);
            if (readBack !== null && readBack !== undefined && readBack !== "") {
                throw new Error("protected_token_guard_clear_failed");
            }
        } catch {
            throw new Error("protected_token_guard_clear_failed");
        }
    }

    private async readStoredToken(): Promise<string | null> {
        if (!this.isScopedToken()) {
            const config = await this.native.CommandManageUtils.loadCommandConfig({
                commandKey: this.commandKey,
                decrypt: true,
            });
            const value = config[this.tokenKey];
            return typeof value === "string" && value.trim().length > 0 ? value : null;
        }
        const config = await this.native.CommandManageUtils.loadCommandConfig({
            commandKey: this.commandKey,
            decrypt: false,
        });
        const raw = config[this.tokenKey];
        if (typeof raw !== "string" || raw.length === 0) return null;
        return this.decryptScopedToken(raw);
    }

    async getToken(): Promise<string | null> {
        try {
            if ((await this.readTokenGuardState()) === "blocked") return null;
        } catch {
            return null;
        }
        try {
            return await this.readStoredToken();
        } catch {
            return null;
        }
    }

    private async readRawStoredToken(): Promise<{ present: boolean; raw: unknown }> {
        const config = await this.native.CommandManageUtils.loadCommandConfig({
            commandKey: this.commandKey,
            decrypt: false,
        });
        if (!config || typeof config !== "object" || Array.isArray(config)) {
            throw new Error("protected_token_state_unreadable");
        }
        if (!Object.prototype.hasOwnProperty.call(config, this.tokenKey) || config[this.tokenKey] === undefined) {
            return { present: false, raw: undefined };
        }
        return { present: true, raw: config[this.tokenKey] };
    }

    private async readExistingToken(): Promise<string | null> {
        let stored: { present: boolean; raw: unknown };
        try {
            stored = await this.readRawStoredToken();
        } catch {
            throw new Error("protected_token_state_unreadable");
        }
        if (!stored.present) return null;
        if (this.isScopedToken()) {
            if (typeof stored.raw !== "string" || stored.raw.length === 0) {
                throw new Error("protected_token_state_unreadable");
            }
            const token = await this.decryptScopedToken(stored.raw);
            if (!token) throw new Error("protected_token_state_unreadable");
            return token;
        }
        let token: string | null;
        try {
            token = await this.readStoredToken();
        } catch {
            token = null;
        }
        if (!token) throw new Error("protected_token_state_unreadable");
        return token;
    }

    private async clearUnverifiedToken(errorCode: string): Promise<never> {
        try {
            await this.native.PreferenceManageUtils.removePreferenceKeys({
                preferenceKey: this.commandKey,
                keys: [this.tokenKey],
            });
        } catch {
            throw new Error(`${errorCode}_cleanup_failed`);
        }
        throw new Error(errorCode);
    }

    private async restorePreviousToken(previousToken: string): Promise<void> {
        try {
            await this.native.PreferenceManageUtils.updatePreference({
                preferenceKey: this.commandKey,
                keys: [this.tokenKey],
                value: previousToken,
                encrypt: true,
            });
        } catch {
            return this.clearUnverifiedToken("protected_token_restore_failed");
        }
        let restored: string | null;
        try {
            restored = await this.readStoredToken();
        } catch {
            restored = null;
        }
        if (restored !== previousToken) {
            return this.clearUnverifiedToken("protected_token_restore_verification_failed");
        }
    }

    async setToken(token: string): Promise<void> {
        let guardState: "clear" | "blocked";
        try {
            guardState = await this.readTokenGuardState();
        } catch {
            throw new Error("protected_token_state_unreadable");
        }
        const previousToken = guardState === "blocked" ? null : await this.readExistingToken();
        await this.writeTokenGuard();
        let writeFailed = false;
        try {
            await this.native.PreferenceManageUtils.updatePreference({
                preferenceKey: this.commandKey,
                keys: [this.tokenKey],
                value: token,
                encrypt: true,
            });
        } catch {
            writeFailed = true;
        }
        let readBack: string | null;
        try {
            readBack = await this.readStoredToken();
        } catch {
            readBack = null;
        }
        if (!writeFailed && readBack === token) {
            await this.clearTokenGuard();
            return;
        }
        const errorCode = writeFailed
            ? "protected_token_storage_write_failed"
            : "protected_token_storage_verification_failed";
        if (previousToken === null) {
            return this.clearUnverifiedToken(errorCode);
        }
        if (readBack === previousToken) {
            await this.clearTokenGuard();
            throw new Error(errorCode);
        }
        await this.restorePreviousToken(previousToken);
        await this.clearTokenGuard();
        throw new Error(errorCode);
    }

    async deleteToken(): Promise<void> {
        await this.native.PreferenceManageUtils.removePreferenceKeys({
            preferenceKey: this.commandKey,
            keys: [this.tokenKey],
        });
        await this.clearTokenGuard();
    }
}

export function createEnconvoProtectedSettings(
    native: ProtectedSettingsNative,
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
        key = `${PLUGIN_ID}:state`,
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
    key = `${PLUGIN_ID}:state`,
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
/**
 * An Alert answer of "cancel" faster than a person can read the dialog and press Hủy means the
 * dialog was never shown: Enconvo's SDK turns "no answer" into "cancel", and headless Enconvo
 * answers at once when no browser tab is open to show it in (issue #41).
 */
const MIN_HUMAN_ANSWER_MS = 1500;

export async function confirmPendingOwnerInEnconvo(
    app: ZaloBotApp,
    alert: EnconvoAlertApi,
    options: { now?: () => number } = {},
): Promise<EnconvoConfirmationOutcome> {
    const now = options.now ?? Date.now;
    const statusResponse = await app.handleOperatorRequest(
        new Request("http://enconvo.local/operator/status", { method: "GET" }),
    );
    const current = await readJson<OperatorStatus>(statusResponse);
    const pending = current?.pendingOwner;
    if (!pending) {
        return { confirmed: false, action: "none", status: current };
    }

    const displayName = oneLine(pending.displayName) || oneLine(pending.userId);
    const shownAt = now();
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
        if (now() - shownAt < MIN_HUMAN_ANSWER_MS) {
            return { confirmed: false, action: "none", status: current, error: "confirmation_unavailable" };
        }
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
