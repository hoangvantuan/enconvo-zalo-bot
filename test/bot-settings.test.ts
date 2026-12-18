import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeAPI, PreferenceManageUtils } from "@enconvo/api";
import operator from "../src/api/operator.ts";
import { FakeEnconvoHost } from "./compatibility/fake-enconvo-host.ts";
import fs from "node:fs";
import manifest from "../package.json" with { type: "json" };
import { FakeEnconvoNative, FakeMultiZalo, startMultiHarness, waitFor, privateText, groupText } from "./support/test-doubles.ts";

test("native bot settings list the existing bot and add a distinct verified bot", async (t) => {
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
    let harness = await startMultiHarness({ fake, enconvo, host });
    t.after(async () => {
        await harness.stop();
        fs.rmSync(harness.dataDir, { recursive: true, force: true });
    });
    assert.equal((await harness.call({ action: "token", token: "fake-first" })).status, 200);
    const command = manifest.commands.find(item => item.name === "bot_settings");
    assert.ok(command?.preferences);
    const target = command.preferences.find(item => item.type === "dropdown");
    assert.ok(target?.dataProxy);
    const list = (await import("../src/api/" + target.dataProxy.split("/")[1] + ".ts")).default;
    t.mock.method(NativeAPI, "localApi", (route, params) => {
        if (route === target.dataProxy) return list();
        assert.equal(route, "zalo_bot/operator");
        return operator(new Request("http://local", { method: "POST", body: JSON.stringify(params) }));
    });
    const clear = t.mock.method(PreferenceManageUtils, "removePreferenceKeys", enconvo.PreferenceManageUtils.removePreferenceKeys);
    const choices = async () => (await list(new Request("http://local"))).json();
    assert.deepEqual(await choices(), [{ title: "first · Enabled", value: "first" }]);
    const settings = (await import("../src/" + command.name + ".ts")).default;
    const operation = command.preferences.find(item => item.data);
    const password = command.preferences.find(item => item.type === "password");
    assert.ok(operation?.data && password);
    async function apply(label: string, id?: string, token?: string) {
        const choice = operation!.data!.find(item => item.title === label);
        assert.ok(choice);
        const request = new Request("http://local", { method: "POST", body: JSON.stringify({
            [target!.name]: id, [operation!.name]: choice.value, [password!.name]: token,
        }) });
        return JSON.stringify(await settings(request));
    }
    assert.match(await apply("Add bot", undefined, "fake-second"), /Added/);
    assert.deepEqual(await choices(), [
        { title: "first · Enabled", value: "first" }, { title: "second · Enabled", value: "second" },
    ]);
    assert.equal((await harness.call({ action: "token", token: "fake-first" })).status, 409);
    assert.equal((await harness.call({ action: "bots/edit", token: "fake-second" })).status, 409);
    const status = async (botId: string) => (await harness.call({ action: "status", botId })).body;
    for (const botId of ["first", "second"]) {
        assert.equal((await harness.call({ action: "polling/start", botId })).status, 200);
    }
    for (const botId of ["first", "second"]) {
        const { body } = await harness.call({ action: "pairing/start", botId });
        fake.enqueue("fake-" + botId, privateText(body.pairing.code, "owner-" + botId, "shared"));
        await waitFor(async () => !!(await status(botId)).pendingOwner, "owner candidate");
        enconvo.alertAction = "confirm";
        assert.equal((await harness.confirmOwner({ botId })).body.confirmed, true);
        const bound = await harness.call({ action: "binding/set", botId, chatId: "shared", agentKey, projectId: "project" });
        assert.equal(bound.status, 200);
    }
    const beforeGroup = (await status("second")).polling.processedUpdates;
    fake.enqueue("fake-second", groupText("other member mention", "not-the-owner", "shared"));
    await waitFor(async () => (await status("second")).polling.processedUpdates > beforeGroup, "group checked");
    assert.equal(harness.agentCalls.length, 0);
    assert.match(await apply("Disable bot"), /Select a bot/);
    assert.equal((await status("first")).polling.running, true);
    assert.equal((await status("second")).polling.running, true);
    const gate = Promise.withResolvers<void>();
    host.agentCallGate = gate.promise;
    fake.enqueue("fake-first", privateText("late reply", "owner-first", "shared"));
    try {
        await waitFor(() => host.agentCalls().length === 1, "first bot started");
        assert.match(await apply("Disable bot", "first"), /Disabled first/);
    } finally {
        gate.resolve();
        host.agentCallGate = null;
    }
    await waitFor(async () => (await status("first")).conversation.withheld === 1, "late reply withheld");
    fake.enqueue("fake-second", privateText("unaffected", "owner-second", "shared"));
    await waitFor(() => fake.callsFor("sendMessage", "fake-second").length === 1, "other bot still delivers");
    assert.equal(fake.callsFor("sendMessage", "fake-first").length, 0);
    assert.equal((await status("first")).polling.running, false);
    assert.equal((await harness.call({ action: "polling/start", botId: "first" })).status, 409);
    assert.equal((await status("second")).polling.running, true);
    await harness.stop();
    harness = await startMultiHarness({ fake, enconvo, host, dataDir: harness.dataDir });
    assert.equal((await harness.startup()).status, 200);
    assert.deepEqual(await choices(), [
        { title: "first · Disabled", value: "first" }, { title: "second · Enabled", value: "second" },
    ]);
    assert.equal((await status("first")).polling.running, false);
    assert.equal((await status("second")).polling.running, true);
    fake.bots.get("fake-first")!.webhookUrl = "https://example.invalid/conflict";
    assert.match(await apply("Enable bot", "first"), /Could not/);
    assert.equal((await status("first")).enabled, false);
    assert.equal((await status("first")).polling.running, false);
    fake.bots.get("fake-first")!.webhookUrl = "";
    const checks = fake.callsFor("getWebhookInfo", "fake-first").length;
    const enabled = await Promise.all([apply("Enable bot", "first"), apply("Enable bot", "first")]);
    for (const result of enabled) assert.match(result, /Enabled first/);
    assert.equal(fake.callsFor("getWebhookInfo", "fake-first").length, checks + 1);
    assert.equal((await status("first")).polling.running, true);
    assert.match(await apply("Add bot", undefined, "fake-second"), /Could not/);
    assert.match(await apply("Edit connection", "first", "fake-second"), /Could not/);
    const error = await apply("Edit connection", "first", "bad-token-never-echo");
    assert.match(error, /Could not/);
    assert.doesNotMatch(error + JSON.stringify(harness.logs), /bad-token-never-echo/);
    assert.deepEqual(clear.mock.calls.at(-1)?.arguments[0], {
        preferenceKey: "zalo_bot|bot_settings", keys: ["connection_token"],
    });
    fake.addBot({ token: "failed-write", botId: "first", accountName: "First" });
    let fail = true;
    enconvo.updatePreferenceFailure = () => {
        const current = fail;
        fail = false;
        return current;
    };
    const failed = await apply("Edit connection", "first", "failed-write");
    assert.match(failed, /Could not/);
    assert.doesNotMatch(failed + JSON.stringify(harness.logs), /failed-write/);
    fake.enqueue("fake-first", privateText("still working", "owner-first", "shared"));
    await waitFor(() => harness.agentCalls.length === 1, "old credentials still work");
    fake.addBot({ token: "rotated", botId: "first", accountName: "First" });
    assert.match(await apply("Edit connection", "first", "rotated"), /Updated first/);
    fake.enqueue("rotated", privateText("not authorized", "owner-second", "shared"));
    fake.enqueue("rotated", privateText("after edit", "owner-first", "shared"));
    await waitFor(() => harness.agentCalls.length >= 2, "rotated credentials work");
    assert.deepEqual(harness.agentCalls.map(call => call.message.text), ["still working", "after edit"]);
    assert.equal((await status("second")).owner.userId, "owner-second");
    const chat = command.preferences.find(item => item.title === "Conversation ID");
    const project = command.preferences.find(item => item.title === "Project ID");
    assert.ok(chat && project);
    async function bind(label: string, projectId?: string) {
        const choice = operation!.data!.find(item => item.title === label);
        assert.ok(choice);
        return JSON.stringify(await settings(new Request("http://local", { method: "POST", body: JSON.stringify({
            [target!.name]: "second", [operation!.name]: choice.value,
            [chat!.name]: "shared", [project!.name]: projectId,
        }) })));
    }
    const agent = command.preferences.find(item => item.title === "Agent key");
    const select = operation.data.find(item => item.title === "Select Agent");
    assert.ok(agent && select);
    async function choose(key: string, botId?: string) {
        return JSON.stringify(await settings(new Request("http://local", { method: "POST", body: JSON.stringify({
            [target!.name]: botId, [operation!.name]: select!.value, [agent!.name]: key,
        }) })));
    }
    assert.match(await choose(agentKey), /Select a bot/);
    assert.match(await choose("missing|agent", "second"), /Could not/);
    assert.match(await choose(agentKey, "second"), /Selected Agent/);
    assert.match(await bind("Remove Project Binding"), /Removed/);
    assert.match(await bind("Set Project Binding", "missing"), /Could not/);
    assert.match(await bind("Set Project Binding", "project"), /Bound/);
    const second = await harness.call({ action: "binding/get", botId: "second", chatId: "shared" });
    assert.equal(second.body.binding.projectId, "project");
    assert.match(await choose(agentKey, "first"), /Selected Agent/);
    const replacement = "other|chat_command";
    host.setAgentConfig(replacement, { extensionName: "other", commandName: "chat_command" });
    async function turn(bot: string, text: string) {
        const token = bot === "first" ? "rotated" : "fake-second";
        const before = fake.callsFor("sendMessage", token).length;
        fake.enqueue(token, privateText(text, "owner-" + bot, "shared"));
        await waitFor(() => fake.callsFor("sendMessage", token).length > before, text);
        return host.agentCalls().at(-1)!.params.sessionId as string;
    }
    const firstId = await turn("first", "first shared session");
    const original = await turn("second", "second shared session");
    const additional = { botId: "second", chatId: "another" };
    assert.equal((await harness.call({ ...additional, action: "binding/set", projectId: "project" })).status, 200);
    host.setAgentConfig("wrong|chat", { extensionName: "other", commandName: "chat" });
    assert.match(await choose("wrong|chat", "second"), /Could not/);
    assert.equal(await turn("second", "rejected selection preserves session"), original);
    assert.notEqual(firstId, original);
    assert.match(await choose(replacement, "second"), /Selected Agent/);
    const changed = await harness.call({ action: "binding/get", botId: "second", chatId: "shared" });
    assert.equal(changed.body.binding.agentKey, replacement);
    assert.equal((await harness.call({ ...additional, action: "binding/get" })).body.binding.agentKey, replacement);
    assert.equal(changed.body.binding.projectId, "project");
    const fresh = await turn("second", "new Agent session");
    assert.notEqual(fresh, original);
    assert.equal(host.sessions.get(fresh)?.extensionName, "other");
    await harness.stop();
    harness = await startMultiHarness({ fake, enconvo, host, dataDir: harness.dataDir });
    assert.equal((await harness.startup()).status, 200);
    assert.equal(await turn("first", "unaffected continuity"), firstId);
    assert.equal(await turn("second", "selected Agent survives restart"), fresh);
    assert.match(await choose(agentKey, "second"), /Selected Agent/);
    const returned = await turn("second", "return to shared Agent");
    assert.equal(new Set([original, fresh, returned]).size, 3);
    assert.ok(host.sessions.get(original)?.history.length);
    const [switched, staleBinding] = await Promise.all([
        harness.call({ action: "agent/set", botId: "second", agentKey: replacement, enabled: true }),
        harness.call({ action: "binding/set", botId: "second", chatId: "shared", agentKey, projectId: "project" }),
    ]);
    assert.equal(switched.status, 200);
    assert.equal(staleBinding.status, 409);
    assert.equal((await harness.call({ action: "binding/get", botId: "second", chatId: "shared" })).body.binding.agentKey, replacement);
    await waitFor(() => fake.callsFor("sendMessage", "rotated").length > 0, "edited bot delivers");
});
