import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { executeCompatibilityRequest } from "../../src/compatibility/runner.ts";
import { parseCompatibilityInput } from "../../src/compatibility/request.ts";
import { FakeEnconvoHost } from "./fake-enconvo-host.ts";

function tempStateFile(t: any): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-bot-runner-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, "compatibility-state.json");
}

test("parseCompatibilityInput maps flat API fields without enabling Memory or isolation implicitly", () => {
    assert.deepEqual(parseCompatibilityInput({}), { action: "auto" });
    assert.deepEqual(
        parseCompatibilityInput({
            action: "start",
            workspaceId: "ws-1",
            projectId: "proj-1",
            agentKey: "chat_with_ai|chat_command",
            isolatedTestProject: "true",
            memoryRead: "true",
            memoryWrite: "false",
            model: "zero-point",
        }),
        {
            action: "start",
            target: {
                workspaceId: "ws-1",
                projectId: "proj-1",
                agentKey: "chat_with_ai|chat_command",
                isolatedTestProject: true,
                model: "zero-point",
                memory: { read: true, write: false },
            },
        },
    );
    const missingIsolation = parseCompatibilityInput({
        projectId: "proj-1",
        agentKey: "chat_with_ai|chat_command",
    });
    assert.equal(missingIsolation.target?.isolatedTestProject, false);
    assert.equal(missingIsolation.target?.memory, undefined);
});

test("executeCompatibilityRequest exposes awaiting_resume, then passed activation after resume", async (t) => {
    const host = new FakeEnconvoHost();
    const deps = {
        host,
        hostVersion: "2.5.12",
        pluginVersion: "0.1.0",
        stateFilePath: tempStateFile(t),
    };
    const start = await executeCompatibilityRequest(
        {
            action: "start",
            projectId: "proj-isolated",
            agentKey: "chat_with_ai|chat_command",
            isolatedTestProject: true,
        },
        deps,
    );
    assert.equal(start.report.result, "awaiting_resume");
    assert.deepEqual(start.activation, { allowed: false, reason: "not_passed" });
    assert.match(start.formatted, /AWAITING_RESUME/);
    assert.equal(JSON.stringify(start).includes("ZB-"), false);

    const resumed = await executeCompatibilityRequest({ action: "resume" }, deps);
    assert.equal(resumed.report.result, "passed");
    assert.deepEqual(resumed.activation, { allowed: true });
    assert.match(resumed.formatted, /PASSED/);
    assert.equal(resumed.report.evidence.turnCount, 2);
    assert.equal(host.createdSessionIds.length, 1);
});

test("executeCompatibilityRequest blocks a flat request without an explicit Project before any host write", async (t) => {
    const host = new FakeEnconvoHost();
    const envelope = await executeCompatibilityRequest(
        { action: "start", agentKey: "chat_with_ai|chat_command", isolatedTestProject: true },
        {
            host,
            hostVersion: "2.5.12",
            pluginVersion: "0.1.0",
            stateFilePath: tempStateFile(t),
        },
    );
    assert.equal(envelope.report.result, "blocked");
    assert.equal(envelope.report.reason, "project_id_required");
    assert.deepEqual(envelope.activation, { allowed: false, reason: "not_passed" });
    assert.equal(host.calls.length, 0);
    assert.equal(JSON.stringify(envelope).includes("/tmp/fake"), false);
});
