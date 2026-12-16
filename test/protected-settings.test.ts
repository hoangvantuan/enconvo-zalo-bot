import assert from "node:assert/strict";
import { test } from "node:test";

import { botTokenKey, createEnconvoProtectedSettings } from "../src/pairing/index.ts";

const COMMAND_KEY = "zalo_bot|zalo_bot";
const LEGACY_TOKEN = "secret-legacy-token-protected-1a2b";
const SCOPED_TOKEN = "secret-scoped-token-protected-3c4d";
const NEXT_TOKEN = "secret-updated-token-protected-5e6f";
const WRONG_TOKEN = "wrong-decrypted-token";
const BOT_ID = "bot-protected-readback";

/**
 * Mirrors the installed @enconvo/api contract: loadCommandConfig decrypts only
 * preferences declared in the command manifest (here only bot_token), while an
 * undeclared dynamic preference stays in the returned config still sealed.
 */
class InstalledSdkSemanticsNative {
    preferences: Record<string, Record<string, unknown>> = {};
    hideDynamicKeys = false;
    decryptMode: "ok" | "empty" | "same" | "throw" = "ok";
    decryptFaults: Array<"throw" | "empty" | "same" | "wrong"> = [];
    throwOnLoadCommandConfig = false;
    updatePreferenceCalls = 0;
    removePreferenceCalls = 0;
    failUpdatePreferenceOn: number[] = [];
    removePreferenceFailure: (() => boolean) | null = null;
    afterUpdatePreference: ((params: { value: unknown }) => void) | null = null;
    kv: Record<string, string> = {};
    kvGetFailure: ((key: string) => boolean) | null = null;
    kvSetFailure: ((key: string, value: string) => boolean) | null = null;
    readonly declaredKeys = new Set(["bot_token"]);

    readonly KV = {
        get: async (key: string, defaultValue: string | null = null): Promise<string | null> => {
            if (this.kvGetFailure?.(key)) throw new Error("kv_get_failed");
            const value = this.kv[key];
            return value === undefined ? defaultValue : value;
        },
        set: async (key: string, value: string): Promise<void> => {
            if (this.kvSetFailure?.(key, String(value))) throw new Error("kv_set_failed");
            this.kv[key] = String(value);
        },
    };

    readonly EncryptUtils = {
        encrypt: async (text: string): Promise<string> => `enc:${Buffer.from(text, "utf8").toString("base64")}`,
        decrypt: async (text: string): Promise<string> => {
            const fault = this.decryptFaults.shift();
            if (fault === "throw") throw new Error("transient_decrypt_failure");
            if (fault === "empty") return "";
            if (fault === "same") return text;
            if (fault === "wrong") return WRONG_TOKEN;
            if (this.decryptMode === "throw") throw new Error("keychain_locked");
            if (this.decryptMode === "empty") return "";
            if (this.decryptMode === "same") return text;
            if (!text.startsWith("enc:")) return text;
            return Buffer.from(text.slice(4), "base64").toString("utf8");
        },
    };

    readonly CommandManageUtils = {
        loadCommandConfig: async (params: { commandKey: string; decrypt?: boolean }): Promise<Record<string, unknown>> => {
            if (this.throwOnLoadCommandConfig) throw new Error("config_unavailable");
            const stored = this.preferences[params.commandKey] ?? {};
            const config: Record<string, unknown> = {};
            for (const [key, value] of Object.entries(stored)) {
                if (this.hideDynamicKeys && !this.declaredKeys.has(key)) continue;
                config[key] = value;
            }
            if (params.decrypt !== false) {
                for (const key of this.declaredKeys) {
                    const value = config[key];
                    if (typeof value === "string" && value.length > 0) {
                        config[key] = await this.EncryptUtils.decrypt(value);
                    }
                }
            }
            return config;
        },
    };

    readonly PreferenceManageUtils = {
        updatePreference: async (params: {
            preferenceKey: string;
            keys: string[];
            value: unknown;
            encrypt?: boolean;
        }): Promise<Record<string, unknown>> => {
            this.updatePreferenceCalls += 1;
            if (this.failUpdatePreferenceOn.includes(this.updatePreferenceCalls)) {
                throw new Error("update_preference_failed");
            }
            const config = (this.preferences[params.preferenceKey] ??= {});
            let value = params.value;
            if (params.encrypt && typeof value === "string" && value.length > 0) {
                value = await this.EncryptUtils.encrypt(value);
            }
            config[params.keys[params.keys.length - 1]!] = value;
            this.afterUpdatePreference?.(params);
            return { ...config };
        },
        removePreferenceKeys: async (params: { preferenceKey: string; keys: string[] }): Promise<Record<string, unknown>> => {
            this.removePreferenceCalls += 1;
            if (this.removePreferenceFailure?.()) throw new Error("remove_preference_failed");
            const config = this.preferences[params.preferenceKey];
            if (!config) return {};
            delete config[params.keys[params.keys.length - 1]!];
            return { ...config };
        },
    };
}

test("declared legacy bot_token still decrypts through loadCommandConfig", async () => {
    const native = new InstalledSdkSemanticsNative();
    native.preferences[COMMAND_KEY] = {
        bot_token: await native.EncryptUtils.encrypt(LEGACY_TOKEN),
    };
    const settings = createEnconvoProtectedSettings(native);
    assert.equal(await settings.getToken(), LEGACY_TOKEN);
});

test("scoped token reads back via explicit native decrypt, never via legacy slot, and fails closed when the dynamic key is removed", async () => {
    const native = new InstalledSdkSemanticsNative();
    native.preferences[COMMAND_KEY] = {
        bot_token: await native.EncryptUtils.encrypt(LEGACY_TOKEN),
    };
    const settings = createEnconvoProtectedSettings(native, { tokenKey: botTokenKey(BOT_ID) });

    await settings.setToken(SCOPED_TOKEN);
    const stored = native.preferences[COMMAND_KEY]![botTokenKey(BOT_ID)];
    assert.equal(typeof stored, "string");
    assert.notEqual(stored, SCOPED_TOKEN);
    assert.equal(await settings.getToken(), SCOPED_TOKEN);

    native.hideDynamicKeys = true;
    assert.equal(await settings.getToken(), null, "a missing dynamic key must not fall back to the legacy token");
    assert.equal(await settings.getToken() !== LEGACY_TOKEN, true);
});

test("scoped setToken fails closed and removes the dynamic key when read-back cannot be proven", async () => {
    for (const mode of ["empty", "same", "throw"] as const) {
        const native = new InstalledSdkSemanticsNative();
        native.decryptMode = mode;
        const key = botTokenKey(BOT_ID);
        const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
        await assert.rejects(() => settings.setToken(SCOPED_TOKEN));
        assert.equal(native.preferences[COMMAND_KEY]?.[key], undefined, `stored key must be rolled back for ${mode}`);
        assert.equal(await settings.getToken(), null);
    }

    const native = new InstalledSdkSemanticsNative();
    native.hideDynamicKeys = true;
    const settings = createEnconvoProtectedSettings(native, { tokenKey: botTokenKey(BOT_ID) });
    await assert.rejects(() => settings.setToken(SCOPED_TOKEN));
    assert.equal(native.preferences[COMMAND_KEY]?.[botTokenKey(BOT_ID)], undefined);
});

test("scoped getToken rejects plaintext dynamic storage and failed decryption without leaking the value", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    native.preferences[COMMAND_KEY] = { [key]: SCOPED_TOKEN };
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    assert.equal(await settings.getToken(), null);

    native.preferences[COMMAND_KEY] = { [key]: await native.EncryptUtils.encrypt(SCOPED_TOKEN) };
    native.decryptMode = "empty";
    assert.equal(await settings.getToken(), null);
    native.decryptMode = "throw";
    assert.equal(await settings.getToken(), null);
});

test("scoped token update replaces a valid token only after verified encrypted read-back", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    await settings.setToken(SCOPED_TOKEN);
    await settings.setToken(NEXT_TOKEN);
    assert.equal(await settings.getToken(), NEXT_TOKEN);
    const stored = native.preferences[COMMAND_KEY]![key];
    assert.equal(typeof stored, "string");
    assert.notEqual(stored, NEXT_TOKEN);
    assert.equal(JSON.stringify(native.preferences).includes(NEXT_TOKEN), false);
    assert.equal(JSON.stringify(native.preferences).includes(SCOPED_TOKEN), false);
});

test("scoped token update keeps the previous token when read-back transiently fails or returns a wrong value", async () => {
    for (const fault of ["throw", "wrong"] as const) {
        const native = new InstalledSdkSemanticsNative();
        const key = botTokenKey(BOT_ID);
        const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
        await settings.setToken(SCOPED_TOKEN);
        native.afterUpdatePreference = (params) => {
            if (params.value === NEXT_TOKEN) {
                native.decryptFaults.push(fault);
                native.afterUpdatePreference = null;
            }
        };
        await assert.rejects(
            () => settings.setToken(NEXT_TOKEN),
            (error: unknown) =>
                error instanceof Error && error.message === "protected_token_storage_verification_failed",
        );
        assert.equal(await settings.getToken(), SCOPED_TOKEN, `old token must survive ${fault}`);
        assert.equal(native.removePreferenceCalls, 0, `old token slot must not be deleted after ${fault}`);
        assert.equal(typeof native.preferences[COMMAND_KEY]![key], "string");
        assert.equal(JSON.stringify(native.preferences).includes(NEXT_TOKEN), false);
        assert.equal(JSON.stringify(native.preferences).includes(SCOPED_TOKEN), false);
    }
});

test("scoped token update refuses to overwrite when the previous state cannot be determined", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    await settings.setToken(SCOPED_TOKEN);
    const rawBefore = native.preferences[COMMAND_KEY]![key];
    const updatesBefore = native.updatePreferenceCalls;
    native.decryptFaults.push("throw");
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_state_unreadable/);
    assert.equal(native.updatePreferenceCalls, updatesBefore);
    assert.equal(native.preferences[COMMAND_KEY]![key], rawBefore);
    native.throwOnLoadCommandConfig = true;
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_state_unreadable/);
    assert.equal(native.updatePreferenceCalls, updatesBefore);
    assert.equal(native.preferences[COMMAND_KEY]![key], rawBefore);
});

test("scoped token update fails closed with a clear error when the old token cannot be verified after restoration", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    await settings.setToken(SCOPED_TOKEN);
    native.afterUpdatePreference = (params) => {
        if (params.value === NEXT_TOKEN) {
            native.decryptFaults.push("wrong", "wrong");
            native.afterUpdatePreference = null;
        }
    };
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_restore_verification_failed/);
    assert.equal(native.preferences[COMMAND_KEY]?.[key], undefined);
    assert.equal(await settings.getToken(), null);
});

test("scoped token update fails closed with a clear error when restoration cannot be written", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    await settings.setToken(SCOPED_TOKEN);
    native.failUpdatePreferenceOn.push(native.updatePreferenceCalls + 2);
    native.afterUpdatePreference = (params) => {
        if (params.value === NEXT_TOKEN) {
            native.decryptFaults.push("throw");
            native.afterUpdatePreference = null;
        }
    };
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_restore_failed/);
    assert.equal(native.preferences[COMMAND_KEY]?.[key], undefined);
    assert.equal(await settings.getToken(), null);
});

test("legacy token update keeps the previous token on read-back failure and replaces it when verified", async () => {
    const native = new InstalledSdkSemanticsNative();
    const settings = createEnconvoProtectedSettings(native);
    await settings.setToken(LEGACY_TOKEN);
    native.afterUpdatePreference = (params) => {
        if (params.value === NEXT_TOKEN) {
            native.decryptFaults.push("wrong");
            native.afterUpdatePreference = null;
        }
    };
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_storage_verification_failed/);
    assert.equal(await settings.getToken(), LEGACY_TOKEN);
    assert.equal(JSON.stringify(native.preferences).includes(NEXT_TOKEN), false);
    await settings.setToken(NEXT_TOKEN);
    assert.equal(await settings.getToken(), NEXT_TOKEN);
});

test("token guard save or read failure blocks token writes and reads without changing a verified token", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    await settings.setToken(SCOPED_TOKEN);
    const rawBefore = native.preferences[COMMAND_KEY]![key];
    const updatesBefore = native.updatePreferenceCalls;

    native.kvSetFailure = () => true;
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_guard_save_failed/);
    assert.equal(native.updatePreferenceCalls, updatesBefore);
    assert.equal(native.preferences[COMMAND_KEY]![key], rawBefore);
    assert.equal(await settings.getToken(), SCOPED_TOKEN);
    native.kvSetFailure = null;

    native.kvGetFailure = () => true;
    assert.equal(await settings.getToken(), null);
    await assert.rejects(() => settings.setToken(NEXT_TOKEN), /protected_token_state_unreadable/);
    assert.equal(native.updatePreferenceCalls, updatesBefore);
    assert.equal(native.preferences[COMMAND_KEY]![key], rawBefore);
    native.kvGetFailure = null;
    assert.equal(await settings.getToken(), SCOPED_TOKEN);
});

test("unverifiable guard clear keeps the stored key readable but blocked until verified re-entry", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    await settings.setToken(SCOPED_TOKEN);
    native.kvSetFailure = (_key, value) => value === "";

    await assert.rejects(
        () => settings.setToken(NEXT_TOKEN),
        (error: unknown) =>
            error instanceof Error && error.message === "protected_token_guard_clear_failed",
    );
    const raw = native.preferences[COMMAND_KEY]![key];
    assert.equal(typeof raw, "string");
    assert.equal(await native.EncryptUtils.decrypt(String(raw)), NEXT_TOKEN);
    assert.equal(await settings.getToken(), null);

    native.kvSetFailure = null;
    await settings.setToken(NEXT_TOKEN);
    assert.equal(await settings.getToken(), NEXT_TOKEN);
    assert.equal(JSON.stringify(native.kv).includes(NEXT_TOKEN), false);
});

test("failed first save with failed cleanup stays blocked even when the encrypted key remains readable", async () => {
    const native = new InstalledSdkSemanticsNative();
    const key = botTokenKey(BOT_ID);
    const settings = createEnconvoProtectedSettings(native, { tokenKey: key });
    native.afterUpdatePreference = (params) => {
        if (params.value === SCOPED_TOKEN) {
            native.decryptFaults.push("wrong");
            native.afterUpdatePreference = null;
        }
    };
    native.removePreferenceFailure = () => true;

    await assert.rejects(
        () => settings.setToken(SCOPED_TOKEN),
        /protected_token_storage_verification_failed_cleanup_failed/,
    );
    const raw = native.preferences[COMMAND_KEY]![key];
    assert.equal(typeof raw, "string");
    assert.equal(await native.EncryptUtils.decrypt(String(raw)), SCOPED_TOKEN);
    assert.equal(await settings.getToken(), null);

    native.removePreferenceFailure = null;
    await settings.setToken(SCOPED_TOKEN);
    assert.equal(await settings.getToken(), SCOPED_TOKEN);
});
