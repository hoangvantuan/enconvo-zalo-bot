import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
    DEFAULT_MEMORY_POLICY,
    FileCompatibilityStateStore,
    formatCompatibilityReport,
    isActivationAllowed,
    runCompatibilityCheck,
    type CompatibilityReport,
    type CompatibilityRequest,
    type CompatibilityRuntimeOptions,
} from "../../src/compatibility/index.ts";
import { FakeEnconvoHost } from "./fake-enconvo-host.ts";

const TARGET = {
    workspaceId: "ws-test",
    projectId: "proj-isolated",
    agentKey: "chat_with_ai|chat_command",
    isolatedTestProject: true,
};

function tempStateFile(t: any): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-bot-compat-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return path.join(dir, "compatibility-state.json");
}

function runtimeFor(
    host: FakeEnconvoHost,
    stateFile: string,
    overrides: Partial<CompatibilityRuntimeOptions> = {},
): CompatibilityRuntimeOptions {
    return {
        host,
        store: new FileCompatibilityStateStore(stateFile),
        hostVersion: "2.5.12",
        pluginVersion: "0.1.0",
        ...overrides,
    };
}

async function start(
    host: FakeEnconvoHost,
    stateFile: string,
    target: any = TARGET,
    runtimeOverrides: Partial<CompatibilityRuntimeOptions> = {},
): Promise<CompatibilityReport> {
    return runCompatibilityCheck(runtimeFor(host, stateFile, runtimeOverrides), {
        action: "start",
        target,
    });
}

async function resume(
    host: FakeEnconvoHost,
    stateFile: string,
    runtimeOverrides: Partial<CompatibilityRuntimeOptions> = {},
    request: Partial<CompatibilityRequest> = {},
): Promise<CompatibilityReport> {
    return runCompatibilityCheck(runtimeFor(host, stateFile, runtimeOverrides), {
        action: "resume",
        ...request,
    });
}

function isSessionCreateCall(call: { route: string }): boolean {
    return call.route === "search/create_chat_session" || call.route === "api/search/create_chat_session";
}

test("separate Memory read/write defaults are both off", () => {
    assert.deepEqual(DEFAULT_MEMORY_POLICY, { read: false, write: false });
    assert.notEqual(DEFAULT_MEMORY_POLICY, undefined);
});

test("resolves Workspace, Project, agent, tools, sources and Memory policy, then runs a correlated synthetic turn", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);

    const report = await start(host, stateFile);

    assert.equal(report.result, "awaiting_resume");
    assert.deepEqual(report.resolved, {
        workspace: { id: "ws-test", name: "Test Workspace", scope: "client" },
        project: {
            id: "proj-isolated",
            title: "Zalo Bot Compatibility Test",
            exists: true,
            isolatedTestProject: true,
        },
        agent: {
            key: "chat_with_ai|chat_command",
            extensionName: "chat_with_ai",
            commandName: "chat_command",
        },
        tools: { mode: "auto", policy: { mode: "auto" } },
        sources: {
            kbScope: "only_chosen",
            attachedKnowledgeBases: ["kb-cleared"],
            usedKnowledgeBases: ["kb-cleared"],
            forceUseKb: true,
            webOnMiss: false,
        },
        memory: {
            read: false,
            write: false,
            scope: "all",
            defaults: { read: false, write: false },
            controls: { readKey: "enable_memory", writeKey: "memory_write" },
        },
    });
    assert.equal(report.assertions.workspaceResolved, true);
    assert.equal(report.assertions.projectResolved, true);
    assert.equal(report.assertions.agentResolved, true);
    assert.equal(report.assertions.toolsResolved, true);
    assert.equal(report.assertions.sourcesResolved, true);
    assert.equal(report.assertions.memoryControlsSeparate, true);
    assert.equal(report.assertions.memoryPolicyMatches, true);
    assert.equal(report.assertions.disabledAccessProven, true);
    assert.equal(report.assertions.readOnlyNonLearningProven, false);
    assert.equal(report.assertions.sessionCreatedInProject, true);
    assert.equal(report.assertions.syntheticTurnCompleted, true);
    assert.equal(report.assertions.outputCorrelated, true);
    assert.equal(report.assertions.agentIdentityMatched, true);
    assert.equal(report.assertions.restartResumed, false);
    assert.equal(report.assertions.sessionContinued, false);

    const creates = host.sessionCalls();
    assert.equal(creates.length, 1);
    assert.equal(creates[0]!.route, "api/search/create_chat_session");
    assert.equal(creates[0]!.params.projectId, "proj-isolated");
    assert.equal(creates[0]!.params.extensionName, "chat_with_ai");
    assert.equal(creates[0]!.params.commandName, "chat_command");
    const sessionId = host.createdSessionIds[0]!;
    assert.ok(sessionId);

    const calls = host.agentCalls();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.params.sessionId, sessionId);
    assert.equal(calls[0]!.params.projectId, undefined);
    assert.equal(calls[0]!.params.agentId, undefined);
    assert.match(calls[0]!.params.message, /ZB-COMPAT-/);
    assert.equal(host.memoryReads, 0);
    assert.equal(host.memoryWrites.length, 0);

    assert.equal(report.evidence.turnCount, 1);
    assert.match(report.evidence.targetProjectHash, /^[0-9a-f]{64}$/);
    assert.match(report.evidence.agentKeyHash, /^[0-9a-f]{64}$/);
    assert.match(report.evidence.workspaceIdHash, /^[0-9a-f]{64}$/);
    assert.match(report.evidence.sessionIdHash ?? "", /^[0-9a-f]{64}$/);
    assert.match(report.evidence.turn1CodeHash ?? "", /^[0-9a-f]{64}$/);
    assert.match(report.evidence.turn1AnswerHash ?? "", /^[0-9a-f]{64}$/);
    const serialized = JSON.stringify(report);
    assert.equal(serialized.includes("ZB-COMPAT-"), false);
    assert.equal(serialized.includes("Acknowledged"), false);
    assert.equal(JSON.stringify(report.evidence).includes("/tmp/fake"), false);
    assert.ok(fs.existsSync(stateFile));
});

test("resumes the same Project session after a worker restart and a UI Project switch", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    host.projects.find((project) => project.id === "proj-isolated")!.fact = "ISOLATED-PROJECT-FACT";
    host.projects.find((project) => project.id === "proj-other")!.fact = "OTHER-PROJECT-FACT";

    const first = await start(host, stateFile);
    assert.equal(first.result, "awaiting_resume");
    const sessionId = host.createdSessionIds[0]!;
    const firstAgentCall = host.agentCalls()[0]!;
    const turn1Code = /ZB-COMPAT-[A-Za-z0-9-]+/.exec(firstAgentCall.params.message)?.[0];
    assert.ok(turn1Code);
    const callsAfterStart = host.calls.length;

    // User switches the UI to another Project. Its row becomes the most recent
    // and first in project/list; the compatibility session stays in its own Project.
    host.uiActiveProjectId = "proj-other";
    const other = host.projects.find((project) => project.id === "proj-other")!;
    other.lastActivityTime = 999;

    const second = await resume(host, stateFile);
    assert.equal(second.result, "passed");
    assert.equal(second.reason, undefined);
    assert.equal(second.checkId, first.checkId);
    assert.deepEqual(second.blockers, []);
    assert.equal(second.resolved?.project.id, "proj-isolated");
    assert.equal(second.resolved?.workspace.id, "ws-test");
    assert.equal(second.assertions.restartResumed, true);
    assert.equal(second.assertions.uiProjectSwitchIgnored, true);
    assert.equal(second.assertions.sessionContinued, true);
    assert.equal(second.assertions.outputCorrelated, true);
    assert.equal(second.assertions.memoryPolicyMatches, true);
    assert.equal(second.evidence.turnCount, 2);
    assert.match(second.evidence.turn2PromptHash ?? "", /^[0-9a-f]{64}$/);
    assert.match(second.evidence.turn2AnswerHash ?? "", /^[0-9a-f]{64}$/);
    assert.match(second.evidence.turn1CodeHash ?? "", /^[0-9a-f]{64}$/);

    const resumeAgentCalls = host.calls.slice(callsAfterStart).filter((call) => call.route === "agent/call");
    assert.equal(resumeAgentCalls.length, 1);
    assert.equal(resumeAgentCalls[0]!.params.sessionId, sessionId);
    assert.equal(resumeAgentCalls[0]!.params.projectId, undefined);
    assert.equal(resumeAgentCalls[0]!.params.agentId, undefined);
    // The follow-up never restates the code; only host session history can answer it.
    assert.match(resumeAgentCalls[0]!.params.message, /previous message/);
    assert.equal(resumeAgentCalls[0]!.params.message.includes(turn1Code), false);
    const followUpAnswer = host.answeredTurns.at(-1)?.answer ?? "";
    assert.equal(followUpAnswer.includes(turn1Code), true);
    assert.equal(followUpAnswer.includes("ISOLATED-PROJECT-FACT"), true);
    assert.equal(followUpAnswer.includes("OTHER-PROJECT-FACT"), false);
    assert.equal(host.sessions.get(sessionId)?.projectId, "proj-isolated");

    assert.equal(host.calls.slice(callsAfterStart).some(isSessionCreateCall), false);
    assert.deepEqual(isActivationAllowed(second, { hostVersion: "2.5.12", pluginVersion: "0.1.0" }), {
        allowed: true,
    });

    const savedAfterPass = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(savedAfterPass.turn1Code, null);
    assert.equal(JSON.stringify(second).includes(turn1Code), false);

    const statusCallsBefore = host.calls.length;
    const status = await runCompatibilityCheck(runtimeFor(host, stateFile), { action: "status" });
    assert.equal(status.result, "passed");
    assert.equal(status.checkId, first.checkId);
    assert.equal(host.calls.length, statusCallsBefore);
});

test("blocks resume when the checkpoint cannot verify host session history", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    const first = await start(host, stateFile);
    assert.equal(first.result, "awaiting_resume");
    const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    delete state.turn1Code;
    fs.writeFileSync(stateFile, JSON.stringify(state));
    const callsAfterStart = host.calls.length;

    const second = await resume(host, stateFile);
    assert.equal(second.result, "blocked");
    assert.equal(second.reason, "session_history_unverified");
    assert.equal(second.assertions.sessionContinued, false);
    assert.equal(host.calls.slice(callsAfterStart).some((call) => call.route === "agent/call"), false);
    assert.equal(host.calls.slice(callsAfterStart).some(isSessionCreateCall), false);

    const status = await runCompatibilityCheck(runtimeFor(host, stateFile), { action: "status" });
    assert.equal(status.result, "blocked");
    assert.equal(status.reason, "session_history_unverified");
});

test("blocks an uncorrelated follow-up and persists the block without retrying", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    await start(host, stateFile);
    // Simulate host session history being unavailable after a restart.
    const sessionId = host.createdSessionIds[0]!;
    host.sessions.get(sessionId)!.history = [];
    const callsAfterStart = host.calls.length;

    const second = await resume(host, stateFile);
    assert.equal(second.result, "blocked");
    assert.equal(second.reason, "output_not_correlated");
    assert.equal(second.assertions.outputCorrelated, false);
    assert.equal(second.assertions.sessionContinued, false);
    const firstResumeCalls = host.calls.length;
    assert.equal(firstResumeCalls - callsAfterStart > 0, true);
    assert.equal(host.calls.slice(callsAfterStart).some(isSessionCreateCall), false);

    const status = await runCompatibilityCheck(runtimeFor(host, stateFile), { action: "status" });
    assert.equal(status.result, "blocked");
    assert.equal(status.reason, "output_not_correlated");

    const again = await resume(host, stateFile);
    assert.equal(again.result, "blocked");
    assert.equal(again.reason, "output_not_correlated");
    assert.equal(host.calls.length, firstResumeCalls);
});

test("blocks missing or unconfirmed isolated test Project and never calls an agent", async (t) => {
    for (const scenario of [
        {
            name: "missing project id",
            target: { ...TARGET, projectId: "" },
            code: "project_id_required",
        },
        {
            name: "isolation not confirmed",
            target: { ...TARGET, isolatedTestProject: false },
            code: "isolated_project_not_confirmed",
        },
        {
            name: "invalid agent key",
            target: { ...TARGET, agentKey: "not-a-command" },
            code: "agent_key_invalid",
        },
    ]) {
        await t.test(scenario.name, async (subtest) => {
            const host = new FakeEnconvoHost();
            const stateFile = tempStateFile(subtest);
            const report = await start(host, stateFile, scenario.target);
            assert.equal(report.result, "blocked");
            assert.equal(report.reason, scenario.code);
            assert.equal(report.blockers[0]?.code, scenario.code);
            assert.equal(host.agentCalls().length, 0);
            assert.equal(host.sessionCalls().length, 0);
        });
    }
});

test("blocks unresolved, archived or mismatched Workspace/Project without Personal fallback", async (t) => {
    await t.test("unknown Project", async (subtest) => {
        const host = new FakeEnconvoHost();
        const report = await start(host, tempStateFile(subtest), { ...TARGET, projectId: "proj-missing" });
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "project_unresolved");
        assert.equal(host.sessionCalls().length, 0);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("archived Project", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.projects[0]!.archivedAt = 123;
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "project_archived");
        assert.equal(host.sessionCalls().length, 0);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("Workspace mismatch", async (subtest) => {
        const host = new FakeEnconvoHost();
        const report = await start(host, tempStateFile(subtest), { ...TARGET, workspaceId: "ws-other" });
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "workspace_mismatch");
        assert.equal(host.sessionCalls().length, 0);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("missing Workspace resolution", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.workspace.id = "";
        const report = await start(host, tempStateFile(subtest), { ...TARGET, workspaceId: undefined });
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "workspace_unresolved");
        assert.equal(host.sessionCalls().length, 0);
        assert.equal(host.agentCalls().length, 0);
    });
});

test("blocks wrong or missing session placement without handoff substitution", async (t) => {
    for (const scenario of [
        { name: "other Project", override: "proj-other" },
        { name: "Personal placement", override: null },
    ]) {
        await t.test(scenario.name, async (subtest) => {
            const host = new FakeEnconvoHost();
            host.createSessionProjectOverride = scenario.override;
            const report = await start(host, tempStateFile(subtest));
            assert.equal(report.result, "blocked");
            assert.equal(report.reason, "session_placement_mismatch");
            assert.equal(report.assertions.sessionCreatedInProject, false);
            assert.equal(host.sessionCalls().length, 1);
            assert.equal(host.agentCalls().length, 0);
        });
    }

    await t.test("creation response omits placement", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.omitPlacementFromCreateResponse = true;
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "session_placement_mismatch");
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("creation response echoes the Project but host stored it elsewhere", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.storedSessionProjectOverride = "proj-other";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "session_placement_mismatch");
        assert.equal(report.assertions.sessionCreatedInProject, false);
        assert.equal(host.agentCalls().length, 0);
    });
});

test("blocks failed, questioned, misidentified or uncorrelated synthetic turns with no retry", async (t) => {
    await t.test("agent identity mismatch", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.agentIdentityOverride = "chat_with_ai|another_agent";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "agent_identity_mismatch");
        assert.equal(host.agentCalls().length, 1);
        assert.equal(host.sessions.size, 1);
    });

    await t.test("uncorrelated answer", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.agentAnswerOverride = () => "Something else entirely";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "output_not_correlated");
        assert.equal(report.assertions.outputCorrelated, false);
        assert.equal(host.agentCalls().length, 1);
    });

    await t.test("failed status", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.agentStatusOverride = "failed";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "synthetic_turn_failed");
        assert.equal(host.agentCalls().length, 1);
    });

    await t.test("agent asks a question", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.agentQuestionOverride = { id: "q-1", text: "Which file?" };
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "synthetic_turn_question");
        assert.equal(host.agentCalls().length, 1);
    });
});

test("blocks a lost session on resume without creating a replacement chat", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    const first = await start(host, stateFile);
    assert.equal(first.result, "awaiting_resume");
    const sessionId = host.createdSessionIds[0]!;
    const callsAfterStart = host.calls.length;
    host.sessions.delete(sessionId);

    const second = await resume(host, stateFile);
    assert.equal(second.result, "blocked");
    assert.equal(second.reason, "session_lost");
    assert.equal(second.assertions.sessionContinued, false);
    assert.equal(host.calls.slice(callsAfterStart).some(isSessionCreateCall), false);
    assert.equal(host.calls.slice(callsAfterStart).some((call) => call.route === "agent/call"), false);
});

test("blocks wrong or missing Agent identity in the created or stored session before any model call", async (t) => {
    await t.test("creation response names search|create_chat_session", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.createSessionAgentOverride = "search|create_chat_session";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "session_placement_mismatch");
        assert.equal(report.assertions.sessionCreatedInProject, false);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("creation response omits Agent identity", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.omitAgentFromCreateResponse = true;
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "session_placement_mismatch");
        assert.equal(report.assertions.sessionCreatedInProject, false);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("stored session belongs to a different Agent", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.storedSessionAgentOverride = "search|create_chat_session";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "session_placement_mismatch");
        assert.equal(report.assertions.sessionCreatedInProject, false);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("stored session omits Agent identity", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.storedSessionAgentOverride = "";
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "session_placement_mismatch");
        assert.equal(report.assertions.sessionCreatedInProject, false);
        assert.equal(host.agentCalls().length, 0);
    });
});

test("blocks resume across host or plugin upgrade and activation requires matching versions", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    await start(host, stateFile);
    const callsAfterStart = host.calls.length;

    const upgraded = await resume(host, stateFile, { hostVersion: "2.5.13" });
    assert.equal(upgraded.result, "blocked");
    assert.equal(upgraded.reason, "upgrade_requires_recheck");
    assert.equal(host.calls.slice(callsAfterStart).some((call) => call.route === "agent/call"), false);

    const host2 = new FakeEnconvoHost();
    const stateFile2 = tempStateFile(t);
    await start(host2, stateFile2);
    const passed = await resume(host2, stateFile2);
    assert.equal(passed.result, "passed");
    assert.deepEqual(isActivationAllowed(passed, { hostVersion: "2.5.12", pluginVersion: "0.1.0" }), {
        allowed: true,
    });
    assert.deepEqual(isActivationAllowed(passed, { hostVersion: "2.5.13", pluginVersion: "0.1.0" }), {
        allowed: false,
        reason: "recheck_required_upgrade",
    });
    assert.deepEqual(isActivationAllowed(passed, { hostVersion: "2.5.12", pluginVersion: "0.2.0" }), {
        allowed: false,
        reason: "recheck_required_upgrade",
    });
    assert.deepEqual(
        isActivationAllowed({ ...passed, result: "blocked", reason: "x" }, { hostVersion: "2.5.12", pluginVersion: "0.1.0" }),
        { allowed: false, reason: "not_passed" },
    );
});

test("auto rechecks from a new synthetic session after a host upgrade instead of reusing old pass", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    const first = await start(host, stateFile);
    const passed = await resume(host, stateFile);
    assert.equal(passed.result, "passed");
    const oldCheckId = passed.checkId;
    const oldSessionId = host.createdSessionIds[0]!;

    const recheck = await runCompatibilityCheck(
        runtimeFor(host, stateFile, { hostVersion: "2.5.13" }),
        { action: "auto", target: TARGET },
    );
    assert.equal(recheck.result, "awaiting_resume");
    assert.notEqual(recheck.checkId, oldCheckId);
    assert.equal(recheck.checkId, first.checkId === recheck.checkId ? "unexpected" : recheck.checkId);
    assert.equal(host.createdSessionIds.length, 2);
    assert.notEqual(host.createdSessionIds[1], oldSessionId);
    assert.equal(recheck.evidence.turnCount, 1);
    assert.equal(
        host.sessionCalls().at(-1)?.params.projectId,
        "proj-isolated",
    );
});

test("enforces independent Memory controls: default disabled access blocks mismatch and unsupported hosts", async (t) => {
    await t.test("disabled access by default", async (subtest) => {
        const host = new FakeEnconvoHost();
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.resolved?.memory.read, false);
        assert.equal(report.resolved?.memory.write, false);
        assert.deepEqual(report.resolved?.memory.defaults, { read: false, write: false });
        assert.equal(report.assertions.disabledAccessProven, true);
        assert.equal(report.assertions.readOnlyNonLearningProven, false);
        assert.equal(host.memoryReads, 0);
        assert.equal(host.memoryWrites.length, 0);
    });

    await t.test("read-only non-learning", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.setAgentConfig("chat_with_ai|chat_command", {
            enable_memory: true,
            memory_write: false,
            memory_scope: "none",
        });
        const stateFile = tempStateFile(subtest);
        const first = await start(host, stateFile, {
            ...TARGET,
            memory: { read: true, write: false },
        });
        assert.equal(first.result, "awaiting_resume");
        assert.equal(first.resolved?.memory.read, true);
        assert.equal(first.resolved?.memory.write, false);
        assert.equal(first.resolved?.memory.scope, "none");
        assert.equal(first.assertions.disabledAccessProven, false);
        assert.equal(first.assertions.readOnlyNonLearningProven, true);
        const passed = await resume(host, stateFile);
        assert.equal(passed.result, "passed");
        assert.equal(passed.assertions.readOnlyNonLearningProven, true);
        assert.equal(host.memoryReads, 2);
        assert.equal(host.memoryWrites.length, 0);
    });

    await t.test("blocks shared, missing or unclear Memory scope for read-only Project policy", async (subtest) => {
        for (const scenario of [
            { name: "shared scope", patch: { memory_scope: "all" }, code: "memory_policy_not_disabled" },
            { name: "missing scope value", patch: { memory_scope: undefined }, code: "memory_controls_mismatch" },
            { name: "empty scope value", patch: { memory_scope: "" }, code: "memory_controls_mismatch" },
            { name: "unknown scope value", patch: { memory_scope: "team" }, code: "memory_policy_not_disabled" },
            { name: "missing scope control", patch: { memory_scope: "none" }, code: "memory_controls_unsupported", removeScopeControl: true },
        ]) {
            await subtest.test(scenario.name, async (st) => {
                const host = new FakeEnconvoHost();
                host.setAgentConfig("chat_with_ai|chat_command", {
                    enable_memory: true,
                    memory_write: false,
                    ...scenario.patch,
                });
                if (scenario.removeScopeControl) {
                    host.preferenceDefinitions = host.preferenceDefinitions.filter((pref) => pref.name !== "memory_scope");
                }
                const report = await start(host, tempStateFile(st), {
                    ...TARGET,
                    memory: { read: true, write: false },
                });
                assert.equal(report.result, "blocked");
                assert.equal(report.reason, scenario.code);
                assert.equal(report.assertions.memoryPolicyMatches, false);
                assert.equal(report.assertions.disabledAccessProven, false);
                assert.equal(report.assertions.readOnlyNonLearningProven, false);
                assert.equal(host.sessionCalls().length, 0);
                assert.equal(host.agentCalls().length, 0);
            });
        }
    });

    await t.test("blocks resume when Project read-only Memory scope changes", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.setAgentConfig("chat_with_ai|chat_command", {
            enable_memory: true,
            memory_write: false,
            memory_scope: "none",
        });
        const stateFile = tempStateFile(subtest);
        const first = await start(host, stateFile, {
            ...TARGET,
            memory: { read: true, write: false },
        });
        assert.equal(first.result, "awaiting_resume");
        host.setAgentConfig("chat_with_ai|chat_command", { memory_scope: "all" });
        const callsBefore = host.calls.length;
        const second = await resume(host, stateFile);
        assert.equal(second.result, "blocked");
        assert.equal(second.reason, "memory_policy_not_disabled");
        assert.equal(second.assertions.disabledAccessProven, false);
        assert.equal(second.assertions.readOnlyNonLearningProven, false);
        assert.equal(host.calls.slice(callsBefore).some((call) => call.route === "agent/call"), false);
    });

    await t.test("memory_scope=none with read on and write off is only the isolated read-only Project check", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.setAgentConfig("chat_with_ai|chat_command", {
            enable_memory: true,
            memory_write: false,
            memory_scope: "none",
        });
        const stateFile = tempStateFile(subtest);
        const first = await start(host, stateFile, {
            ...TARGET,
            memory: { read: true, write: false },
        });
        assert.equal(first.result, "awaiting_resume");
        assert.equal(first.resolved?.memory.read, true);
        assert.equal(first.resolved?.memory.write, false);
        assert.equal(first.resolved?.memory.scope, "none");
        assert.equal(first.resolved?.project.isolatedTestProject, true);
        assert.equal(first.assertions.disabledAccessProven, false);
        assert.equal(first.assertions.readOnlyNonLearningProven, true);
        assert.equal(first.assertions.sessionCreatedInProject, true);
        assert.equal(host.memoryReads, 1);
        assert.equal(host.memoryWrites.length, 0);
        const passed = await resume(host, stateFile);
        assert.equal(passed.result, "passed");
        assert.equal(passed.assertions.disabledAccessProven, false);
        assert.equal(passed.assertions.readOnlyNonLearningProven, true);
        assert.equal(host.memoryReads, 2);
        assert.equal(host.memoryWrites.length, 0);

        const unconfirmedHost = new FakeEnconvoHost();
        unconfirmedHost.setAgentConfig("chat_with_ai|chat_command", {
            enable_memory: true,
            memory_write: false,
            memory_scope: "none",
        });
        const unconfirmed = await start(unconfirmedHost, tempStateFile(subtest), {
            ...TARGET,
            isolatedTestProject: false,
            memory: { read: true, write: false },
        });
        assert.equal(unconfirmed.result, "blocked");
        assert.equal(unconfirmed.reason, "isolated_project_not_confirmed");
        assert.equal(unconfirmedHost.sessionCalls().length, 0);
        assert.equal(unconfirmedHost.agentCalls().length, 0);

        const disabledHost = new FakeEnconvoHost();
        disabledHost.setAgentConfig("chat_with_ai|chat_command", {
            enable_memory: true,
            memory_write: false,
            memory_scope: "none",
        });
        const notDisabled = await start(disabledHost, tempStateFile(subtest));
        assert.equal(notDisabled.result, "blocked");
        assert.equal(notDisabled.reason, "memory_controls_mismatch");
        assert.equal(notDisabled.assertions.disabledAccessProven, false);
        assert.equal(disabledHost.sessionCalls().length, 0);
        assert.equal(disabledHost.agentCalls().length, 0);
    });

    await t.test("host config differs from requested policy", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.setAgentConfig("chat_with_ai|chat_command", { enable_memory: true, memory_write: false });
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "memory_controls_mismatch");
        assert.equal(report.assertions.memoryPolicyMatches, false);
        assert.equal(host.sessionCalls().length, 0);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("host silently ignores write-off", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.setAgentConfig("chat_with_ai|chat_command", { enable_memory: true, memory_write: true });
        const report = await start(host, tempStateFile(subtest), {
            ...TARGET,
            memory: { read: true, write: false },
        });
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "memory_controls_mismatch");
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("host lacks a separate write control", async (subtest) => {
        const host = new FakeEnconvoHost();
        host.preferenceDefinitions = host.preferenceDefinitions.filter((pref) => pref.name !== "memory_write");
        const report = await start(host, tempStateFile(subtest));
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "memory_controls_unsupported");
        assert.equal(report.assertions.memoryControlsSeparate, false);
        assert.equal(host.agentCalls().length, 0);
    });

    await t.test("requested write-enabled policy is not allowed", async (subtest) => {
        const host = new FakeEnconvoHost();
        const report = await start(host, tempStateFile(subtest), {
            ...TARGET,
            memory: { read: true, write: true },
        });
        assert.equal(report.result, "blocked");
        assert.equal(report.reason, "memory_write_not_allowed");
        assert.equal(host.sessionCalls().length, 0);
        assert.equal(host.agentCalls().length, 0);
    });
});

test("redacted report stays reproducible and formatted text shows resolved facts", async (t) => {
    const host = new FakeEnconvoHost();
    const stateFile = tempStateFile(t);
    await start(host, stateFile);
    const passed = await resume(host, stateFile);
    assert.equal(passed.result, "passed");

    const text = formatCompatibilityReport(passed);
    assert.match(text, /PASSED/);
    assert.match(text, /Workspace: Test Workspace \(ws-test\)/);
    assert.match(text, /Project: Zalo Bot Compatibility Test \(proj-isolated\)/);
    assert.match(text, /Agent: chat_with_ai\|chat_command/);
    assert.match(text, /Tools: mode=auto/);
    assert.match(text, /Sources: kb_scope=only_chosen/);
    assert.match(text, /Memory read: false \(default false\)/);
    assert.match(text, /Memory write: false \(default false\)/);
    assert.match(text, /Memory scope: all/);
    assert.equal(text.includes("ZB-"), false);
    assert.equal(text.includes("Acknowledged"), false);
    const evidenceText = JSON.stringify(passed.evidence);
    assert.equal(evidenceText.includes("ZB-"), false);
    assert.equal(evidenceText.includes("Acknowledged"), false);
    assert.equal(evidenceText.includes("/tmp/fake"), false);
    assert.equal(evidenceText.includes(host.createdSessionIds[0]!), false);

    const blockedHost = new FakeEnconvoHost();
    blockedHost.projects[0]!.archivedAt = 42;
    const blocked = await start(blockedHost, tempStateFile(t));
    const blockedText = formatCompatibilityReport(blocked);
    assert.match(blockedText, /BLOCKED/);
    assert.match(blockedText, /project_archived/);
});
