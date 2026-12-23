import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";

import { resolvePluginTarget, taggedManifest } from "../scripts/build-plugin.mjs";
import manifest from "../package.json" with { type: "json" };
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

test("tagged manifests point the Bot settings Apply button and Bot list at the tagged plugin id", () => {
    const settings = (pkg: { commands: Array<{ name: string; preferences?: Array<Record<string, unknown>> }> }) =>
        pkg.commands.find(command => command.name === "bot_settings")!.preferences!;
    const button = (pkg: Parameters<typeof settings>[0]) => settings(pkg).find(pref => pref.type === "button");
    assert.equal(button(manifest)?.executeProxy, "zalo_bot/apply_bot_settings");
    const dev = taggedManifest(manifest, resolvePluginTarget("dev"));
    assert.equal(button(dev)?.executeProxy, "zalo_bot_dev/apply_bot_settings");
    assert.equal(settings(dev).find(pref => pref.name === "selected_bot")?.dataProxy, "zalo_bot_dev/bot_choices");
    assert.equal(dev.name, "zalo_bot_dev");
    assert.equal(button(manifest)?.executeProxy, "zalo_bot/apply_bot_settings", "the source manifest is not changed");
});
