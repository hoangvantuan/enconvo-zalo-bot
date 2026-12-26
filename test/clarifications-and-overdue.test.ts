import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { FakeEnconvoHost, ownerWords, type FakeProject } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    privateText,
    startMultiHarness,
    waitFor,
    type MultiHarness,
} from "./support/test-doubles.ts";

const TOKEN_A = "secret-clarify-token-a-71ac";
const TOKEN_B = "secret-clarify-token-b-83bd";
const BOT_A = "clarify-bot-a";
const BOT_B = "clarify-bot-b";
const OWNER_A = "clarify-owner-a";
const OWNER_B = "clarify-owner-b";
const CHAT_A = "clarify-chat-a";
const CHAT_B = "clarify-chat-b";
const AGENT = "shared_agent|chat_command";
const TIME_ZONE = "Asia/Ho_Chi_Minh";

type ScriptRoute = "agent/call" | "agent/call/answer" | "agent/call/read" | "agent/call/stop";

class ScriptedHost extends FakeEnconvoHost {
    script: ((route: ScriptRoute, params: any, host: ScriptedHost) => any | Promise<any>) | null = null;

    callsTo(route: string): Array<{ route: string; params: any }> {
        return this.calls.filter((call) => call.route === route);
    }

    async call(route: string, params: Record<string, any> = {}): Promise<unknown> {
        if (
            route === "agent/call" ||
            route === "agent/call/answer" ||
            route === "agent/call/read" ||
            route === "agent/call/stop"
        ) {
            // Scripts match on the owner's words, without the Zalo reply note.
            if (route === "agent/call") params = { ...params, message: ownerWords(params.message) };
            this.calls.push({ route, params: structuredClone(params) });
            if (!this.script) throw new Error("script missing");
            const result = await this.script(route, params, this);
            if (result === undefined) throw new Error(`unscripted route ${route}`);
            this.noteAnswer(route, params, result);
            return structuredClone(result);
        }
        return super.call(route, params);
    }
}

function projects(): FakeProject[] {
    return [
        {
            id: "proj-alpha",
            title: "Alpha Project",
            path: "/tmp/fake/alpha",
            exists: true,
            archivedAt: null,
            lastActivityTime: 10,
            fact: "ALPHA-FACT",
        },
        {
            id: "proj-beta",
            title: "Beta Project",
            path: "/tmp/fake/beta",
            exists: true,
            archivedAt: null,
            lastActivityTime: 20,
            fact: "BETA-FACT",
        },
    ];
}

type HarnessSet = {
    fake: FakeMultiZalo;
    enconvo: FakeEnconvoNative;
    host: ScriptedHost;
    harness: MultiHarness;
    current: () => MultiHarness;
    dataDir: string;
    clock: { value: number };
    stop: () => Promise<void>;
    restart: () => Promise<MultiHarness>;
};

async function createSet(options: { clock: { value: number }; timeZone?: string }): Promise<HarnessSet> {
    const fake = new FakeMultiZalo();
    fake.addBot({ token: TOKEN_A, botId: BOT_A, accountName: "bot.ClarifyA" });
    fake.addBot({ token: TOKEN_B, botId: BOT_B, accountName: "bot.ClarifyB" });
    await fake.start();
    const enconvo = new FakeEnconvoNative();
    const host = new ScriptedHost({ projects: projects(), agentKey: AGENT, now: () => options.clock.value });
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-clarify-"));
    const base = {
        fake,
        enconvo,
        host,
        dataDir,
        clock: options.clock,
        timeZone: options.timeZone ?? TIME_ZONE,
    };
    const harness = await startMultiHarness({
        fake,
        enconvo,
        host,
        dataDir,
        now: () => options.clock.value,
        timeZone: options.timeZone ?? TIME_ZONE,
    });
    let active = harness;
    return {
        ...base,
        harness,
        current: () => active,
        stop: async () => {
            await active.stop();
            await fake.close();
            fs.rmSync(dataDir, { recursive: true, force: true });
        },
        restart: async () => {
            await active.stop();
            active = await startMultiHarness({
                fake,
                enconvo,
                host,
                dataDir,
                now: () => options.clock.value,
                timeZone: options.timeZone ?? TIME_ZONE,
            });
            const startup = await active.startup();
            assert.equal(startup.status, 200);
            return active;
        },
    };
}

async function pairAndBind(
    set: HarnessSet,
    input: { botId: string; token: string; ownerId: string; chatId: string; projectId: string },
): Promise<void> {
    const { harness } = set;
    assert.equal((await harness.call({ action: "token", botId: input.botId, token: input.token })).status, 200);
    assert.equal((await harness.call({ action: "polling/start", botId: input.botId })).status, 200);
    const pairing = await harness.call({ action: "pairing/start", botId: input.botId });
    assert.equal(pairing.status, 200);
    const code = pairing.body.pairing.code as string;
    set.fake.enqueue(
        input.token,
        privateText(code, input.ownerId, input.chatId, input.ownerId, `m-pair-${input.botId}`),
    );
    await waitFor(async () => {
        const status = await harness.call({ action: "status", botId: input.botId });
        return status.body.pendingOwner?.userId === input.ownerId;
    }, `pending owner ${input.botId}`);
    set.enconvo.alertAction = "confirm";
    const confirmed = await harness.confirmOwner({ botId: input.botId });
    assert.equal(confirmed.body.confirmed, true);
    const binding = await harness.call({
        action: "binding/set",
        botId: input.botId,
        chatId: input.chatId,
        projectId: input.projectId,
        agentKey: AGENT,
    });
    assert.equal(binding.status, 200, JSON.stringify(binding.body));
}

async function conversationStatus(harness: MultiHarness, botId: string): Promise<any> {
    const status = await harness.call({ action: "status", botId });
    return status.body.conversation ?? {};
}

function sentTexts(fake: FakeMultiZalo, token: string): string[] {
    return fake
        .callsFor("sendMessage", token)
        .map((call) => (typeof call.body?.text === "string" ? call.body.text : ""));
}

function question(questionId: string, title: string, message: string, options: Array<{ label: string; value: string }> = []) {
    return {
        questionId,
        title,
        message,
        mode: options.length > 0 ? "select_or_input" : "text",
        options,
        multiple: false,
    };
}

test("a private Standard Clarification resumes the original question after restart", async (t) => {
    const set = await createSet({ clock: { value: Date.now() } });
    t.after(() => set.stop());
    const scope = { botId: BOT_A, chatId: CHAT_A };
    await pairAndBind(set, { ...scope, token: TOKEN_A, ownerId: OWNER_A, projectId: "proj-alpha" });
    assert.equal((await set.harness.call({ action: "agent/set", botId: BOT_A, agentKey: AGENT, enabled: true })).status, 200);
    assert.equal((await set.harness.call({ action: "binding/remove", ...scope })).body.removed, true);
    set.host.script = (route, params) => {
        const context = { agent: AGENT, newChat: false, sessionId: params.sessionId };
        if (route === "agent/call") return { ...context, status: "running", answer: "",
            question: question("private-question", "Which file?", "Choose a file.") };
        if (route === "agent/call/answer") return { ...context, status: "done", answer: "File selected" };
    };
    set.fake.enqueue(TOKEN_A, privateText("Review", OWNER_A, CHAT_A, "Owner A", "request"));
    await waitFor(() => sentTexts(set.fake, TOKEN_A).length === 1, "question prompt");
    await set.restart();
    set.fake.enqueue(TOKEN_A, privateText("Alpha", OWNER_A, CHAT_A, "Owner A", "reply"));
    await waitFor(() => sentTexts(set.fake, TOKEN_A).length === 2, "reply delivered");
    assert.equal(set.host.callsTo("agent/call").length, 1);
    assert.equal(set.host.callsTo("agent/call/answer")[0]?.params.questionId, "private-question");
    assert.equal(sentTexts(set.fake, TOKEN_A)[1], "File selected");
});

test("matches a live question across restart and replay, rejects wrong scope, and resolves invalidated generation", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        await pairAndBind(set, {
            botId: BOT_B,
            token: TOKEN_B,
            ownerId: OWNER_B,
            chatId: CHAT_B,
            projectId: "proj-beta",
        });
        const host = set.host;
        let answered = 0;
        host.script = (route, params) => {
            if (route === "agent/call") {
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "running",
                    answer: "",
                    question: question("q-scope-1", "Which project?", "Choose one project for the report."),
                };
            }
            if (route === "agent/call/answer") {
                assert.equal(params.questionId, "q-scope-1");
                assert.equal(params.text, "Use Alpha");
                answered += 1;
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "done",
                    answer: `ANSWER-ONCE-${answered}`,
                };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Prepare the report", OWNER_A, CHAT_A, "Owner A", "m-scope-question"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which project?")), "question prompt");
        const prompt = sentTexts(set.fake, TOKEN_A).join("\n");
        assert.equal(prompt.includes("q-scope-1"), false);
        assert.equal((await conversationStatus(set.harness, BOT_A)).pending >= 1, true);

        set.fake.enqueue(TOKEN_B, privateText("Use Alpha", OWNER_B, CHAT_B, "Owner B", "m-other-bot"));
        await waitFor(() => set.host.callsTo("agent/call").some((call) => call.params.sessionId !== undefined && call.params.message === "Use Alpha"), "other bot request");
        assert.equal(host.callsTo("agent/call/answer").length, 0);

        let current = await set.restart();
        set.fake.enqueue(TOKEN_A, privateText("Use Alpha", OWNER_A, CHAT_A, "Owner A", "m-answer-restart"));
        const duplicate = privateText("Use Alpha", OWNER_A, CHAT_A, "Owner A", "m-answer-restart");
        set.fake.enqueue(TOKEN_A, duplicate);
        set.fake.enqueue(TOKEN_A, duplicate);
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("ANSWER-ONCE-1")), "answer after restart");
        await waitFor(async () => (await conversationStatus(current, BOT_A)).delivered >= 2, "restart delivered count");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(host.callsTo("agent/call/answer").length, 1);
        assert.equal(sentTexts(set.fake, TOKEN_A).filter((text) => text.includes("ANSWER-ONCE-1")).length, 1);
        assert.equal(answered, 1);

        let sawInvalidated = false;
        host.script = (route, params) => {
            if (route === "agent/call") {
                if (params.message === "Prepare another report") {
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question("q-generation-old", "Which format?", "Choose a format."),
                    };
                }
                if (params.message === "Plain follow-up") {
                    sawInvalidated = true;
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "FRESH-GENERATION-ANSWER" };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "FRESH-CALL" };
            }
            if (route === "agent/call/answer") {
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "SHOULD-NOT-CONSUME" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Prepare another report", OWNER_A, CHAT_A, "Owner A", "m-new-q"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which format?")), "second question");
        set.fake.enqueue(TOKEN_A, privateText("/new", OWNER_A, CHAT_A, "Owner A", "m-reset"));
        await waitFor(async () => {
            const status = await current.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
            return status.body.binding?.generation === 2;
        }, "generation bump");
        const answerCallsBefore = host.callsTo("agent/call/answer").length;
        set.fake.enqueue(TOKEN_A, privateText("Plain follow-up", OWNER_A, CHAT_A, "Owner A", "m-after-reset"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("FRESH-GENERATION-ANSWER")), "fresh generation answer");
        assert.equal(host.callsTo("agent/call/answer").length, answerCallsBefore);
        assert.equal(sawInvalidated, true);
    } finally {
        await set.stop();
    }
});

test("preserves a mixed answer and ordered follow-up exactly once", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const answerTexts: string[] = [];
        const newMessages: string[] = [];
        host.script = (route, params) => {
            if (route === "agent/call") {
                newMessages.push(String(params.message ?? ""));
                if (params.message === "Prepare the report") {
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question("q-mixed-1", "Which project?", "Choose a project.", [
                            { label: "Alpha", value: "alpha" },
                            { label: "Beta", value: "beta" },
                        ]),
                    };
                }
                if (params.message.includes("translate")) {
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "TRANSLATED-FOLLOWUP" };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "UNEXPECTED" };
            }
            if (route === "agent/call/answer") {
                answerTexts.push(
                    typeof params.text === "string"
                        ? params.text
                        : Array.isArray(params.values)
                          ? params.values.join(",")
                          : "",
                );
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "MIXED-ANSWER-DONE" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Prepare the report", OWNER_A, CHAT_A, "Owner A", "m-mixed-q"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which project?")), "mixed question");
        const mixed = privateText(
            "Alpha; also translate the report to French",
            OWNER_A,
            CHAT_A,
            "Owner A",
            "m-mixed-reply",
        );
        set.fake.enqueue(TOKEN_A, mixed);
        set.fake.enqueue(TOKEN_A, mixed);
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("TRANSLATED-FOLLOWUP")), "follow-up answer");
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.deepEqual(answerTexts, ["alpha"]);
        assert.equal(host.callsTo("agent/call/answer").length, 1);
        assert.equal(host.callsTo("agent/call/answer")[0]!.params.values[0], "alpha");
        assert.equal(newMessages.length, 2);
        assert.equal(newMessages.filter((message) => message.includes("translate")).length, 1);
        const texts = sentTexts(set.fake, TOKEN_A);
        const answerIndex = texts.findIndex((text) => text.includes("MIXED-ANSWER-DONE"));
        const followIndex = texts.findIndex((text) => text.includes("TRANSLATED-FOLLOWUP"));
        assert.equal(answerIndex >= 0 && followIndex > answerIndex, true);
        assert.equal(set.host.sessions.size, 1);
        const sessionId = host.agentCalls()[0]!.params.sessionId;
        assert.equal(host.agentCalls().every((call) => call.params.sessionId === sessionId), true);
    } finally {
        await set.stop();
    }
});

test("asks on ambiguity, holds new requests in order, and verifies safety before and after a skip", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const newMessages: string[] = [];
        let questionOpen = false;
        host.script = (route, params) => {
            if (route === "agent/call") {
                newMessages.push(String(params.message ?? ""));
                if (params.message === "Start task") {
                    questionOpen = true;
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question("q-hold-1", "Which project?", "Choose one."),
                    };
                }
                if (params.message.includes("translate")) {
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "HELD-FOLLOWUP-DONE" };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "PLAIN-DONE" };
            }
            if (route === "agent/call/answer") {
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "ANSWER-DONE" };
            }
            if (route === "agent/call/stop") {
                questionOpen = false;
                return { sessionId: params.sessionId, stopped: true };
            }
            if (route === "agent/call/read") {
                return { sessionId: params.sessionId, agent: AGENT, status: questionOpen ? "running" : "stopped", answer: "" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Start task", OWNER_A, CHAT_A, "Owner A", "m-hold-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which project?")), "hold question");

        set.fake.enqueue(TOKEN_A, privateText("Hmm?", OWNER_A, CHAT_A, "Owner A", "m-ambiguous"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("could not tell")), "ambiguity notice");
        assert.equal(host.callsTo("agent/call/answer").length, 0);

        set.fake.enqueue(TOKEN_A, privateText("Please translate the report", OWNER_A, CHAT_A, "Owner A", "m-held"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("hold this new request")), "held notice");
        assert.equal(newMessages.filter((message) => message.includes("translate")).length, 0);
        assert.equal(host.callsTo("agent/call/answer").length, 0);

        set.fake.enqueue(TOKEN_A, privateText("skip", OWNER_A, CHAT_A, "Owner A", "m-skip"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("HELD-FOLLOWUP-DONE")), "followup after skip");
        assert.equal(host.callsTo("agent/call/stop").length, 1);
        assert.equal(host.callsTo("agent/call/read").length >= 1, true);
        assert.equal(host.callsTo("agent/call/answer").length, 0);
        assert.equal(newMessages.filter((message) => message.includes("translate")).length, 1);
        const sent = sentTexts(set.fake, TOKEN_A);
        assert.equal(sent.some((text) => /cancelled/i.test(text) && text.includes("Skipped that question")), false);
        assert.equal(sent.some((text) => text.includes("Skipped that question")), true);
        const skipIndex = sent.findIndex((text) => text.includes("Skipped that question"));
        const followIndex = sent.findIndex((text) => text.includes("HELD-FOLLOWUP-DONE"));
        assert.equal(followIndex > skipIndex, true);

        const safetyMessages: string[] = [];
        host.script = (route, params, currentHost) => {
            if (route === "agent/call") {
                safetyMessages.push(String(params.message ?? ""));
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "running",
                    answer: "",
                    question: question("q-safety-1", "Continue?", "Choose one."),
                };
            }
            if (route === "agent/call/stop") {
                return { sessionId: params.sessionId, stopped: true };
            }
            if (route === "agent/call/read") {
                return { sessionId: params.sessionId, agent: AGENT, status: "stopped", answer: "" };
            }
            void currentHost;
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Second task", OWNER_A, CHAT_A, "Owner A", "m-safety-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Continue?")), "safety question");
        host.setAgentConfig(AGENT, { tool_access: { mode: "read_only" } });
        const stopsBefore = host.callsTo("agent/call/stop").length;
        set.fake.enqueue(TOKEN_A, privateText("skip", OWNER_A, CHAT_A, "Owner A", "m-safety-skip"));
        set.fake.enqueue(TOKEN_A, privateText("Please translate after revocation", OWNER_A, CHAT_A, "Owner A", "m-safety-followup"));
        await waitFor(async () => (await conversationStatus(set.harness, BOT_A)).blocked >= 1, "blocked unsafe skip");
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(host.callsTo("agent/call/stop").length, stopsBefore);
        assert.equal(safetyMessages.some((message) => message.includes("after revocation")), false);
        assert.equal(newMessages.some((message) => message.includes("after revocation")), false);
    } finally {
        await set.stop();
    }
});

test("asks before resuming after a closed question instead of consuming the answer elsewhere", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const callMessages: string[] = [];
        let first = true;
        host.script = (route, params) => {
            if (route === "agent/call") {
                callMessages.push(String(params.message ?? ""));
                if (first) {
                    first = false;
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question("q-closed-1", "Which file?", "Pick a file."),
                    };
                }
                if (params.message === "Resume the earlier task.") {
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "RESUMED-EARLIER-TASK" };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "OTHER-CALL" };
            }
            if (route === "agent/call/answer") {
                const error = new Error("That chat has no open question.");
                (error as any).status = 404;
                throw error;
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Find the file", OWNER_A, CHAT_A, "Owner A", "m-closed-q"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which file?")), "closed question prompt");
        set.fake.enqueue(TOKEN_A, privateText("Use Alpha", OWNER_A, CHAT_A, "Owner A", "m-closed-answer"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("earlier question has closed")), "closed notice");
        assert.equal(callMessages.includes("Use Alpha"), false);
        set.fake.enqueue(TOKEN_A, privateText("resume", OWNER_A, CHAT_A, "Owner A", "m-resume"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("RESUMED-EARLIER-TASK")), "resume answer");
        assert.equal(callMessages.filter((message) => message === "Resume the earlier task.").length, 1);
        assert.equal(callMessages.includes("Use Alpha"), false);
    } finally {
        await set.stop();
    }
});

test("keeps sensitive approvals host-only and never authorizes them from Zalo text", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        let approved = false;
        host.script = (route, params) => {
            if (route === "agent/call") {
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "awaiting_approval",
                    answer: "",
                    approval: { kind: "approval", title: "Delete production database", secret: "approval-secret-9931" },
                };
            }
            if (route === "agent/call/read") {
                if (!approved) {
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "awaiting_approval",
                        answer: "",
                        approval: { kind: "approval" },
                    };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "HOST-APPROVED-RESULT" };
            }
            if (route === "agent/call/answer") {
                throw new Error("Zalo must never answer approvals");
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Delete the old data", OWNER_A, CHAT_A, "Owner A", "m-approval-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("approval in Enconvo")), "approval notice");
        const notice = sentTexts(set.fake, TOKEN_A).join("\n");
        assert.equal(notice.includes("Delete production database"), false);
        assert.equal(notice.includes("approval-secret-9931"), false);
        assert.equal(notice.includes("approval in Enconvo"), true);
        set.fake.enqueue(TOKEN_A, privateText("approve yes", OWNER_A, CHAT_A, "Owner A", "m-approval-zalo"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).filter((text) => text.includes("approval in Enconvo")).length >= 2, "approval reminder");
        assert.equal(host.callsTo("agent/call/answer").length, 0);
        assert.equal(sentTexts(set.fake, TOKEN_A).some((text) => text.includes("HOST-APPROVED-RESULT")), false);
        approved = true;
        set.fake.enqueue(TOKEN_A, privateText("status please", OWNER_A, CHAT_A, "Owner A", "m-approval-after"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("HOST-APPROVED-RESULT")), "approved answer");
        assert.equal(host.callsTo("agent/call/answer").length, 0);
        assert.equal(sentTexts(set.fake, TOKEN_A).filter((text) => text.includes("HOST-APPROVED-RESULT")).length, 1);
    } finally {
        await set.stop();
    }
});

test("interprets 23:55 tomorrow 08:00 in the original zone and asks for a new time when processed at 08:15", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock, timeZone: TIME_ZONE });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const callMessages: string[] = [];
        host.script = (route, params) => {
            if (route === "agent/call") {
                callMessages.push(String(params.message ?? ""));
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "SCHEDULED-AFTER-NEW-TIME" };
            }
            return undefined;
        };
        const eventAt = Date.UTC(2026, 11, 15, 16, 55);
        const processedAt = Date.UTC(2026, 11, 16, 1, 15);
        clock.value = processedAt;
        const update = privateText(
            "Schedule the report for tomorrow at 08:00",
            OWNER_A,
            CHAT_A,
            "Owner A",
            "m-overdue",
        );
        update.message.date = eventAt;
        set.fake.enqueue(TOKEN_A, update);
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => /new time/i.test(text)), "new time request");
        assert.equal(host.callsTo("agent/call").length, 0);
        set.fake.enqueue(TOKEN_A, privateText("09:30", OWNER_A, CHAT_A, "Owner A", "m-new-time"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("SCHEDULED-AFTER-NEW-TIME")), "scheduled after new time");
        assert.equal(callMessages.length, 1);
        assert.equal(callMessages[0]!.includes("09:30"), true);
        assert.equal(callMessages[0]!.includes("Schedule the report"), true);
    } finally {
        await set.stop();
    }
});

test("does not flag a live message referencing an already-past time as overdue", async () => {
    const sentAt = Date.UTC(2026, 11, 17, 6, 50, 4); // 13:50:04+07:00
    const clock = { value: Date.UTC(2026, 11, 17, 6, 50, 40) }; // 13:50:40+07:00
    const set = await createSet({ clock, timeZone: TIME_ZONE });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const callMessages: string[] = [];
        set.host.script = (route, params) => {
            if (route === "agent/call") {
                callMessages.push(String(params.message ?? ""));
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "PAST-TIME-OK" };
            }
            return undefined;
        };
        const update = privateText("Hôm nay lúc 09:00 đã họp xong rồi", OWNER_A, CHAT_A, "Owner A", "m-past-live");
        update.message.date = sentAt;
        set.fake.enqueue(TOKEN_A, update);
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((t) => t.includes("PAST-TIME-OK")), "normal reply");
        assert.equal(callMessages.length, 1);
        assert.equal(sentTexts(set.fake, TOKEN_A).some((t) => /new time/i.test(t)), false);
    } finally {
        await set.stop();
    }
});

test("suppresses duplicate overdue re-ask notices for burst messages queued before the prompt", async () => {
    const eventAt = Date.UTC(2026, 11, 15, 16, 55); // 23:55+07:00
    const processedAt = Date.UTC(2026, 11, 16, 1, 15); // 08:15+07:00
    const clock = { value: eventAt };
    const set = await createSet({ clock, timeZone: TIME_ZONE });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const convStatus = async () =>
            (await set.harness.call({ action: "status", botId: BOT_A })).body.conversation ?? {};
        let releaseFirst!: () => void;
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        let firstStarted = false;
        set.host.script = async (route, params) => {
            if (route === "agent/call") {
                firstStarted = true;
                await firstGate;
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "FIRST-DONE" };
            }
            return undefined;
        };
        const mFirst = privateText("Start first turn", OWNER_A, CHAT_A, "Owner A", "m-burst-first");
        mFirst.message.date = eventAt;
        set.fake.enqueue(TOKEN_A, mFirst);
        await waitFor(() => firstStarted, "first turn started");

        const mOrigin = privateText("Schedule the report for tomorrow at 08:00", OWNER_A, CHAT_A, "Owner A", "m-burst-origin");
        mOrigin.message.date = eventAt;
        set.fake.enqueue(TOKEN_A, mOrigin);
        for (let i = 1; i <= 3; i += 1) {
            const chunk = privateText(`Trailing chunk ${i} without a time`, OWNER_A, CHAT_A, "Owner A", `m-burst-tail-${i}`);
            chunk.message.date = eventAt;
            set.fake.enqueue(TOKEN_A, chunk);
        }
        await waitFor(
            async () => (await convStatus()).accepted === 5,
            "all burst messages accepted while first turn busy",
        );

        clock.value = processedAt;
        releaseFirst();
        await waitFor(
            () => sentTexts(set.fake, TOKEN_A).some((t) => /new time/i.test(t)),
            "single overdue prompt sent",
        );
        await waitFor(
            async () => (await convStatus()).delivered === 4,
            "first turn and 3 burst chunks settled",
        );
        const promptsAfterBurst = sentTexts(set.fake, TOKEN_A).filter((t) => /new time/i.test(t));
        assert.equal(promptsAfterBurst.length, 1);
        assert.equal((await convStatus()).accounting?.balanced, true);

        // A reply arriving AFTER the prompt without a time still re-asks once.
        clock.value = processedAt + 60_000;
        const mAfter = privateText("still no time here", OWNER_A, CHAT_A, "Owner A", "m-burst-after");
        mAfter.message.date = processedAt + 60_000;
        set.fake.enqueue(TOKEN_A, mAfter);
        await waitFor(
            () => sentTexts(set.fake, TOKEN_A).filter((t) => /new time/i.test(t)).length === 2,
            "post-prompt invalid reply re-asks once",
        );
    } finally {
        await set.stop();
    }
});

test("bounds question content, excludes secrets and raw output, pauses on unsafe context pressure, and recovers with /new", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        let currentSession = "";
        const longMessage = `${"x".repeat(1200)} token=supersecret123 \`\`\`raw tool output sensitive\`\`\``;
        host.script = (route, params) => {
            if (route === "agent/call") {
                currentSession = params.sessionId;
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "running",
                    answer: "",
                    question: question("q-context-1", "Which project?", longMessage),
                };
            }
            if (route === "agent/call/answer") {
                return { sessionId: params.sessionId, agent: AGENT, status: "failed", error: "context_full" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Summarize the archive", OWNER_A, CHAT_A, "Owner A", "m-context-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which project?")), "bounded prompt");
        const prompt = sentTexts(set.fake, TOKEN_A).find((text) => text.includes("Which project?")) ?? "";
        assert.equal(prompt.includes("supersecret123"), false);
        assert.equal(prompt.includes("raw tool output sensitive"), false);
        assert.equal(prompt.length < 900, true);
        set.fake.enqueue(TOKEN_A, privateText("Please summarize the archive too", OWNER_A, CHAT_A, "Owner A", "m-context-held"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("hold this new request")), "held during context");
        set.fake.enqueue(TOKEN_A, privateText("Alpha", OWNER_A, CHAT_A, "Owner A", "m-context-answer"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("paused because safe continuation")), "paused notice");
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(host.callsTo("agent/call").length, 1);
        assert.equal(host.callsTo("agent/call").some((call) => String(call.params.message ?? "").includes("archive too")), false);

        const restarted = await set.restart();
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(host.callsTo("agent/call").length, 1);
        set.fake.enqueue(TOKEN_A, privateText("Another request", OWNER_A, CHAT_A, "Owner A", "m-context-paused"));
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(host.callsTo("agent/call").length, 1);

        host.script = (route, params) => {
            if (route === "agent/call") {
                currentSession = params.sessionId;
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "NEW-GENERATION-CONTEXT" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("/new", OWNER_A, CHAT_A, "Owner A", "m-context-new"));
        await waitFor(async () => {
            const status = await restarted.call({ action: "binding/get", botId: BOT_A, chatId: CHAT_A });
            return status.body.binding?.generation === 2;
        }, "context reset generation");
        const sessionsBefore = host.sessions.size;
        set.fake.enqueue(TOKEN_A, privateText("Start fresh", OWNER_A, CHAT_A, "Owner A", "m-context-fresh"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("NEW-GENERATION-CONTEXT")), "fresh answer");
        assert.equal(host.sessions.size, sessionsBefore + 1);
        assert.equal(currentSession === "", false);
        const logs = JSON.stringify([...set.harness.logs, ...restarted.logs]);
        assert.equal(logs.includes("supersecret123"), false);
        assert.equal(logs.includes("raw tool output sensitive"), false);
        assert.equal(logs.includes("Which project?"), false);
        assert.equal(logs.includes(TOKEN_A), false);
        assert.equal(logs.includes("Summarize the archive"), false);
    } finally {
        await set.stop();
    }
});


test("uses pending question context to tell an option answer from a new request", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const answerParams: any[] = [];
        const agentMessages: string[] = [];
        host.script = (route, params) => {
            if (route === "agent/call") {
                agentMessages.push(String(params.message ?? ""));
                if (params.message === "First task") {
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question("q-context-option-1", "Which action?", "Choose an action.", [
                            { label: "Translate the report", value: "translate" },
                        ]),
                    };
                }
                if (params.message === "Second task" || params.message === "Third task") {
                    const id = params.message === "Second task" ? "q-context-option-2" : "q-context-option-3";
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question(id, "Which project?", "Choose a project.", [
                            { label: "Alpha", value: "alpha" },
                            { label: "Beta", value: "beta" },
                        ]),
                    };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "UNEXPECTED" };
            }
            if (route === "agent/call/answer") {
                answerParams.push(params);
                if (params.questionId === "q-context-option-1") {
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "CONTEXT-OPTION-ANSWER" };
                }
                if (params.questionId === "q-context-option-2") {
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "CONTEXT-PLEASE-ANSWER" };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "SHOULD-NOT-ANSWER-CONTEXT" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("First task", OWNER_A, CHAT_A, "Owner A", "m-ctx-first"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which action?")), "context action question");
        set.fake.enqueue(TOKEN_A, privateText("Translate the report", OWNER_A, CHAT_A, "Owner A", "m-ctx-option-answer"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("CONTEXT-OPTION-ANSWER")), "option answer");
        assert.equal(answerParams.length, 1);
        assert.equal(answerParams[0]!.values[0], "translate");
        assert.equal(agentMessages.length, 1);

        set.fake.enqueue(TOKEN_A, privateText("Second task", OWNER_A, CHAT_A, "Owner A", "m-ctx-second"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which project?")), "context project question");
        set.fake.enqueue(TOKEN_A, privateText("Please use Alpha", OWNER_A, CHAT_A, "Owner A", "m-ctx-please-answer"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("CONTEXT-PLEASE-ANSWER")), "polite answer");
        assert.equal(answerParams.length, 2);
        assert.equal(answerParams[1]!.text, "Please use Alpha");
        assert.equal(agentMessages.length, 2);

        set.fake.enqueue(TOKEN_A, privateText("Third task", OWNER_A, CHAT_A, "Owner A", "m-ctx-third"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).filter((text) => text.includes("Which project?")).length >= 2, "third context question");
        set.fake.enqueue(TOKEN_A, privateText("Translate the report", OWNER_A, CHAT_A, "Owner A", "m-ctx-new-request"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("hold this new request")), "same text held as new request");
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(answerParams.length, 2);
        assert.equal(agentMessages.length, 3);
        assert.equal(agentMessages.includes("Translate the report"), false);

        set.fake.enqueue(TOKEN_A, privateText("What do you mean?", OWNER_A, CHAT_A, "Owner A", "m-ctx-clarify-back"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("could not tell")), "clarify back notice");
        await new Promise((resolve) => setTimeout(resolve, 100));
        assert.equal(answerParams.length, 2);
    } finally {
        await set.stop();
    }
});

test("does not advance queued work when a skip cannot be reconciled", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const agentMessages: string[] = [];
        const openQuestion = question("q-skip-unreconciled", "Continue?", "Choose one.");
        host.script = (route, params) => {
            if (route === "agent/call") {
                agentMessages.push(String(params.message ?? ""));
                if (params.message === "Reconcile task") {
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: openQuestion,
                    };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "UNEXPECTED" };
            }
            if (route === "agent/call/stop") {
                return { sessionId: params.sessionId, stopped: true };
            }
            if (route === "agent/call/read") {
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "running",
                    answer: "",
                    question: openQuestion,
                };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Reconcile task", OWNER_A, CHAT_A, "Owner A", "m-unreconciled-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Continue?")), "unreconciled question");
        set.fake.enqueue(
            TOKEN_A,
            privateText("Please translate after failed reconcile", OWNER_A, CHAT_A, "Owner A", "m-unreconciled-held"),
        );
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("hold this new request")), "held before skip");
        set.fake.enqueue(TOKEN_A, privateText("skip", OWNER_A, CHAT_A, "Owner A", "m-unreconciled-skip"));
        await waitFor(async () => (await conversationStatus(set.harness, BOT_A)).blocked >= 1, "skip blocked");
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(host.callsTo("agent/call/stop").length, 1);
        assert.equal(host.callsTo("agent/call/read").length >= 1, true);
        assert.equal(host.callsTo("agent/call/answer").length, 0);
        assert.equal(agentMessages.some((message) => message.includes("failed reconcile")), false);
        assert.equal(sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Skipped that question")), false);
    } finally {
        await set.stop();
    }
});

test("retains a held follow-up and pending question scope across restart", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        const agentMessages: string[] = [];
        const answerParams: any[] = [];
        host.script = (route, params) => {
            if (route === "agent/call") {
                agentMessages.push(String(params.message ?? ""));
                if (params.message === "Queued task") {
                    return {
                        sessionId: params.sessionId,
                        agent: AGENT,
                        status: "running",
                        answer: "",
                        question: question("q-queue-1", "Which project?", "Choose a project.", [
                            { label: "Alpha", value: "alpha" },
                            { label: "Beta", value: "beta" },
                        ]),
                    };
                }
                if (params.message.includes("translate")) {
                    return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "QUEUED-FOLLOWUP-DONE" };
                }
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "UNEXPECTED" };
            }
            if (route === "agent/call/answer") {
                answerParams.push(params);
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "QUEUED-ANSWER-DONE" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Queued task", OWNER_A, CHAT_A, "Owner A", "m-queue-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Which project?")), "queue question");
        set.fake.enqueue(
            TOKEN_A,
            privateText("Please translate the queued report", OWNER_A, CHAT_A, "Owner A", "m-queue-held"),
        );
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("hold this new request")), "queue held");
        const restarted = await set.restart();
        set.fake.enqueue(
            TOKEN_A,
            privateText("Please use Alpha", OWNER_A, CHAT_A, "Owner A", "m-queue-answer-after-restart"),
        );
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("QUEUED-FOLLOWUP-DONE")), "queued follow-up after restart");
        await waitFor(async () => (await conversationStatus(restarted, BOT_A)).delivered >= 2, "queue deliveries");
        await new Promise((resolve) => setTimeout(resolve, 120));
        assert.equal(answerParams.length, 1);
        assert.equal(answerParams[0]!.text, "Please use Alpha");
        assert.equal(agentMessages.filter((message) => message.includes("translate")).length, 1);
        const texts = sentTexts(set.fake, TOKEN_A);
        const answerIndex = texts.findIndex((text) => text.includes("QUEUED-ANSWER-DONE"));
        const followIndex = texts.findIndex((text) => text.includes("QUEUED-FOLLOWUP-DONE"));
        assert.equal(answerIndex >= 0 && followIndex > answerIndex, true);
        assert.equal(host.sessions.size, 1);
        assert.equal(host.callsTo("agent/call").every((call) => call.params.sessionId === host.callsTo("agent/call")[0]!.params.sessionId), true);
    } finally {
        await set.stop();
    }
});

test("pauses when mutable permissions change before answering a pending question", async () => {
    const clock = { value: Date.now() };
    const set = await createSet({ clock });
    try {
        await pairAndBind(set, {
            botId: BOT_A,
            token: TOKEN_A,
            ownerId: OWNER_A,
            chatId: CHAT_A,
            projectId: "proj-alpha",
        });
        const host = set.host;
        let answerCalls = 0;
        host.script = (route, params) => {
            if (route === "agent/call") {
                return {
                    sessionId: params.sessionId,
                    agent: AGENT,
                    status: "running",
                    answer: "",
                    question: question("q-evidence-1", "Continue?", "Choose one."),
                };
            }
            if (route === "agent/call/answer") {
                answerCalls += 1;
                return { sessionId: params.sessionId, agent: AGENT, status: "done", answer: "MUST-NOT-ANSWER" };
            }
            return undefined;
        };
        set.fake.enqueue(TOKEN_A, privateText("Check evidence", OWNER_A, CHAT_A, "Owner A", "m-evidence-start"));
        await waitFor(() => sentTexts(set.fake, TOKEN_A).some((text) => text.includes("Continue?")), "evidence question");
        host.setAgentConfig(AGENT, { tool_access: { mode: "read_only" } });
        set.fake.enqueue(TOKEN_A, privateText("Alpha", OWNER_A, CHAT_A, "Owner A", "m-evidence-answer"));
        await waitFor(async () => (await conversationStatus(set.harness, BOT_A)).blocked >= 1, "changed evidence blocked");
        set.fake.enqueue(TOKEN_A, privateText("Another after pause", OWNER_A, CHAT_A, "Owner A", "m-evidence-after"));
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(answerCalls, 0);
        assert.equal(host.callsTo("agent/call/answer").length, 0);
        assert.equal(host.callsTo("agent/call").length, 1);
    } finally {
        await set.stop();
    }
});
