import assert from "node:assert/strict";
import { test } from "node:test";

import { botTokenKey, createEnconvoProtectedSettings } from "../src/pairing/index.ts";

const COMMAND_KEY = "zalo_bot|zalo_bot";
const LEGACY_TOKEN = "secret-legacy-token-protected-1a2b";
const SCOPED_TOKEN = "secret-scoped-token-protected-3c4d";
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
    readonly declaredKeys = new Set(["bot_token"]);

    readonly EncryptUtils = {
        encrypt: async (text: string): Promise<string> => `enc:${Buffer.from(text, "utf8").toString("base64")}`,
        decrypt: async (text: string): Promise<string> => {
            if (this.decryptMode === "throw") throw new Error("keychain_locked");
            if (this.decryptMode === "empty") return "";
            if (this.decryptMode === "same") return text;
            if (!text.startsWith("enc:")) return text;
            return Buffer.from(text.slice(4), "base64").toString("utf8");
        },
    };

    readonly CommandManageUtils = {
        loadCommandConfig: async (params: { commandKey: string; decrypt?: boolean }): Promise<Record<string, unknown>> => {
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
            const config = (this.preferences[params.preferenceKey] ??= {});
            let value = params.value;
            if (params.encrypt && typeof value === "string" && value.length > 0) {
                value = await this.EncryptUtils.encrypt(value);
            }
            config[params.keys[params.keys.length - 1]!] = value;
            return { ...config };
        },
        removePreferenceKeys: async (params: { preferenceKey: string; keys: string[] }): Promise<Record<string, unknown>> => {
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
