import assert from "node:assert/strict";
import { test } from "node:test";

import { getZaloBotPluginRuntime, setZaloBotPluginRuntime, type ZaloBotPluginRuntime } from "../src/plugin/runtime.ts";

function fakeRuntime(name: string, events: string[]): ZaloBotPluginRuntime {
    return {
        app: {} as ZaloBotPluginRuntime["app"],
        handleWebhookRequest: async () => new Response(null),
        restorePollingOnStartup: async () => {
            events.push(`${name}:restore`);
            return Response.json({ restored: true });
        },
        confirmPendingOwner: async () => ({ confirmed: false, action: "none", status: null }) as never,
        close: async () => {
            events.push(`${name}:close`);
        },
    };
}

test("a plugin update restores polling on the replacement runtime after closing the old one (#35)", async (t) => {
    setZaloBotPluginRuntime(null);
    t.after(() => setZaloBotPluginRuntime(null));
    const events: string[] = [];
    let stamp = "bundle-0.1.1";
    let built = 0;
    const deps = {
        create: async () => fakeRuntime(`r${++built}`, events),
        readStamp: () => stamp,
    };

    const first = await getZaloBotPluginRuntime(deps);
    assert.deepEqual(events, [], "first build leaves restore to the startup hook");
    assert.equal(await getZaloBotPluginRuntime(deps), first, "same bundle reuses the runtime");

    stamp = "bundle-0.2.0";
    const second = await getZaloBotPluginRuntime(deps);
    assert.notEqual(second, first);
    assert.deepEqual(events, ["r1:close", "r2:restore"]);
});

test("a failed restore after an update still hands back the new runtime (#35)", async (t) => {
    setZaloBotPluginRuntime(null);
    t.after(() => setZaloBotPluginRuntime(null));
    let stamp = "a";
    let built = 0;
    const deps = {
        create: async () => {
            const runtime = fakeRuntime(`r${++built}`, []);
            runtime.restorePollingOnStartup = async () => {
                throw new Error("restore failed");
            };
            return runtime;
        },
        readStamp: () => stamp,
    };
    await getZaloBotPluginRuntime(deps);
    stamp = "b";
    const second = await getZaloBotPluginRuntime(deps);
    assert.ok(second);
    assert.equal(built, 2);
});
