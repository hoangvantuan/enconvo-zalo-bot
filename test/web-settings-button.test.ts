import assert from "node:assert/strict";
import fs from "node:fs";
import { test, type TestContext } from "node:test";
import { CommandManageUtils, NativeAPI, PreferenceManageUtils } from "@enconvo/api";
import operator from "../src/api/operator.ts";
import manifest from "../package.json" with { type: "json" };
import { FakeEnconvoHost } from "./compatibility/fake-enconvo-host.ts";
import { FakeEnconvoNative, FakeMultiZalo, privateText, startMultiHarness, waitFor } from "./support/test-doubles.ts";

const SETTINGS_KEY = "zalo_bot|bot_settings";

async function setup(t: TestContext) {
    const fake = new FakeMultiZalo();
    const enconvo = new FakeEnconvoNative();
    fake.addBot({ token: "fake-first", botId: "first", accountName: "First" });
    fake.addBot({ token: "fake-second", botId: "second", accountName: "Second" });
    await fake.start();
    t.after(() => fake.close());
    const agentKey = "shared_agent|chat_command";
    const host = new FakeEnconvoHost({
        agentKey, projects: [{ id: "project", title: "Project", path: "/tmp/fake/project", exists: true,
            archivedAt: null, lastActivityTime: 10, fact: "test" }],
    });
    const harness = await startMultiHarness({ fake, enconvo, host });
    t.after(async () => {
        await harness.stop();
        fs.rmSync(harness.dataDir, { recursive: true, force: true });
    });
    assert.equal((await harness.call({ action: "token", token: "fake-first" })).status, 200);
    t.mock.method(NativeAPI, "localApi", (route: string, params: unknown) => {
        assert.equal(route, "zalo_bot/operator");
        return operator(new Request("http://local", { method: "POST", body: JSON.stringify(params) }));
    });
    t.mock.method(PreferenceManageUtils, "removePreferenceKeys", enconvo.PreferenceManageUtils.removePreferenceKeys);
    t.mock.method(CommandManageUtils, "loadCommandConfig", enconvo.CommandManageUtils.loadCommandConfig);
    const command = manifest.commands.find(item => item.name === "bot_settings");
    const button = command?.preferences.find(item => item.type === "button") as { executeProxy?: string } | undefined;
    assert.ok(button?.executeProxy, "bot_settings has a button preference with an executeProxy");
    const [plugin, route] = button.executeProxy.split("/");
    assert.equal(plugin, "zalo_bot");
    const target = (await import("../src/api/" + route + ".ts")).default;
    async function save(settings: Record<string, unknown>) {
        enconvo.preferences[SETTINGS_KEY] = { ...settings };
        if (typeof settings.connection_token === "string") {
            enconvo.preferences[SETTINGS_KEY].connection_token = await enconvo.EncryptUtils.encrypt(settings.connection_token);
        }
    }
    async function click(body: Record<string, unknown> = {}) {
        const response: Response = await target(new Request("http://local", { method: "POST", body: JSON.stringify(body) }));
        return { ok: response.ok, text: await response.text() };
    }
    return { fake, enconvo, harness, host, agentKey, save, click };
}

test("the settings button adds a bot from saved settings and clears the saved token", async (t) => {
    const { enconvo, harness, save, click } = await setup(t);
    await save({ bot_action: "add", connection_token: "fake-second" });
    const result = await click();
    assert.deepEqual(result, { ok: true, text: "Added second. Refresh bots in settings." });
    assert.equal((await harness.call({ action: "status", botId: "second" })).status, 200);
    assert.equal(enconvo.preferences[SETTINGS_KEY]?.connection_token, undefined);
    assert.equal(enconvo.preferences[SETTINGS_KEY]?.bot_action, "add");
});

test("the settings button answers non-OK with the readable message and never echoes the token", async (t) => {
    const { enconvo, harness, save, click } = await setup(t);
    await save({ bot_action: "add" });
    assert.deepEqual(await click(), { ok: false, text: "Check the action and enter a token in settings." });
    await save({ bot_action: "add", connection_token: "bad-token-never-echo" });
    const rejected = await click();
    assert.deepEqual(rejected, { ok: false, text: "Could not apply bot settings. Check the selection and token, then refresh." });
    assert.doesNotMatch(rejected.text + JSON.stringify(harness.logs), /bad-token-never-echo/);
    assert.equal(enconvo.preferences[SETTINGS_KEY]?.connection_token, undefined);
    await save({ bot_action: "disable" });
    assert.deepEqual(await click(), { ok: false, text: "Select a bot in settings first." });
    for (const settings of [{}, { bot_action: "list" }]) {
        await save(settings);
        assert.deepEqual(await click(), { ok: false, text: "Choose an Action other than List bots, then click Apply." });
    }
});

test("the settings button runs the saved Agent, Binding and enable actions like a desktop run", async (t) => {
    const { fake, enconvo, harness, host, agentKey, save, click } = await setup(t);
    const status = async () => (await harness.call({ action: "status", botId: "first" })).body;
    const binding = async () => (await harness.call({ action: "binding/get", botId: "first", chatId: "shared" })).body.binding;
    assert.equal((await harness.call({ action: "polling/start", botId: "first" })).status, 200);
    const { body } = await harness.call({ action: "pairing/start", botId: "first" });
    fake.enqueue("fake-first", privateText(body.pairing.code, "owner-first", "shared"));
    await waitFor(async () => !!(await status()).pendingOwner, "owner candidate");
    enconvo.alertAction = "confirm";
    assert.equal((await harness.confirmOwner({ botId: "first" })).body.confirmed, true);

    await save({ bot_action: "agent", selected_bot: "first", agent_key: agentKey });
    assert.deepEqual(await click(), { ok: true, text: "Selected Agent " + agentKey + " for first." });
    await save({ bot_action: "bind", selected_bot: "first", conversation_id: "shared", project_id: "project" });
    assert.deepEqual(await click(), { ok: true, text: "Bound conversation to Project." });
    assert.equal((await binding()).projectId, "project");
    await save({ bot_action: "unbind", selected_bot: "first", conversation_id: "shared" });
    assert.deepEqual(await click(), { ok: true, text: "Removed Project Binding." });
    assert.equal(await binding(), null);

    const replacement = "other|chat_command";
    host.setAgentConfig(replacement, { extensionName: "other", commandName: "chat_command" });
    await save({ bot_action: "agent", selected_bot: "first", agent_key: agentKey });
    assert.deepEqual(await click({ agent_key: replacement }), { ok: true, text: "Selected Agent " + replacement + " for first." });

    await save({ bot_action: "disable", selected_bot: "first" });
    assert.deepEqual(await click(), { ok: true, text: "Disabled first. Refresh bots in settings." });
    assert.equal((await status()).enabled, false);
    assert.deepEqual(await click({ bot_action: "enable" }), { ok: true, text: "Enabled first. Refresh bots in settings." });
    assert.equal((await status()).enabled, true);
});
