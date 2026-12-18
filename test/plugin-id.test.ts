import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { resolvePluginTarget } from "../scripts/build-plugin.mjs";
import { BOT_REGISTRY_KEY, LEGACY_STATE_KEY, botBindingsKey, botStateKey } from "../src/pairing/bot-storage.ts";
import { DEFAULT_ZALO_BOT_COMMAND_KEY } from "../src/pairing/enconvo-adapters.ts";
import { PLUGIN_ID } from "../src/plugin/id.ts";
import { ZALO_BOT_RUNTIME_SLOT, resolveZaloBotPairingDataDir } from "../src/plugin/runtime.ts";

test("default PLUGIN_ID in source is zalo_bot with matching scoped keys and paths", () => {
    assert.equal(PLUGIN_ID, "zalo_bot");
    assert.equal(DEFAULT_ZALO_BOT_COMMAND_KEY, "zalo_bot|zalo_bot");
    assert.equal(LEGACY_STATE_KEY, "zalo_bot:state");
    assert.equal(BOT_REGISTRY_KEY, "zalo_bot:registry");
    assert.ok(botStateKey("bot-1").startsWith("zalo_bot:state:"));
    assert.ok(botBindingsKey("bot-1").startsWith("zalo_bot:bindings:"));
    assert.equal(ZALO_BOT_RUNTIME_SLOT, "__enconvo_zalo_bot_plugin_runtime__");
    assert.equal(
        resolveZaloBotPairingDataDir("/tmp/example-home"),
        path.join("/tmp/example-home", ".config", "enconvo", ".support", "zalo_bot", "pairing"),
    );
});

test("resolvePluginTarget maps prod/empty to zalo_bot and custom tags to zalo_bot_<tag>", () => {
    assert.deepEqual(resolvePluginTarget(undefined), { tag: "prod", pluginId: "zalo_bot", label: null });
    assert.deepEqual(resolvePluginTarget(""), { tag: "prod", pluginId: "zalo_bot", label: null });
    assert.deepEqual(resolvePluginTarget("prod"), { tag: "prod", pluginId: "zalo_bot", label: null });
    assert.deepEqual(resolvePluginTarget("  PROD  "), { tag: "prod", pluginId: "zalo_bot", label: null });
    assert.deepEqual(resolvePluginTarget("dev"), { tag: "dev", pluginId: "zalo_bot_dev", label: "dev" });
    assert.deepEqual(resolvePluginTarget("staging"), { tag: "staging", pluginId: "zalo_bot_staging", label: "staging" });
    assert.deepEqual(resolvePluginTarget("pr-42"), { tag: "pr-42", pluginId: "zalo_bot_pr-42", label: "pr-42" });
});

test("resolvePluginTarget rejects invalid tags", () => {
    for (const bad of ["../bad", "dev space", "a/b", "-leading", "_leading", "a".repeat(22)]) {
        assert.throws(() => resolvePluginTarget(bad), /Invalid ZALO_BOT_PLUGIN_TAG/);
    }
});
