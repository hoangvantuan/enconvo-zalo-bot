import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

import * as conversations from "../src/conversations/index.ts";
import type { ConversationOutcome, QuestionContinuationScope } from "../src/conversations/index.ts";
import { FakeEnconvoHost } from "./compatibility/fake-enconvo-host.ts";
import {
    FakeEnconvoNative,
    FakeMultiZalo,
    groupText,
    privateText,
    startMultiHarness,
    waitFor,
} from "./support/test-doubles.ts";

const { ConversationService, createEnconvoKvBindingStore } = conversations;
// Read through the namespace so the tests also run, and fail on behavior, without the note.
const CHAT_REPLY_NOTE = (conversations as { CHAT_REPLY_NOTE?: string }).CHAT_REPLY_NOTE;

const TOKEN = "secret-final-answer-token-5c1e";
const BOT = "final-answer-bot";
const OWNER = "final-answer-owner";
const PRIVATE_CHAT = "final-answer-chat";
const GROUP_CHAT = "final-answer-group";
const AGENT = "shared_agent|chat_command";

const STEPS = ["I am checking the calendar.", "Now I am checking the free slots."];
// Real content that looks like the noise: lists, a rule, paragraphs and a decision for the owner.
const FINAL_PARTS = [
    "Two slots are free:\n\n- Monday 09:00\n- Tuesday 14:00\n\n---\n\nStatus: the room is not booked yet.",
    "Do not move the lesson.\n\nWhich one should I take?",
];
const FINAL = FINAL_PARTS.join("\n\n");
const FULL = [...STEPS, FINAL].join("\n\n");

type Item = Record<string, unknown>;
type Message = { role: "user" | "assistant"; content: Item[] };

function text(value: string, phase?: "commentary" | "final_answer"): Item {
    return {
        type: "text", text: value,
        ...(phase ? { thought_signature: JSON.stringify({ provider: "openai_responses", phase }) } : {}),
    };
}
const step = (path = "file_system/read_file"): Item => ({
    type: "flow_step", flowName: "local_api", flowRunStatus: "success", flowParams: JSON.stringify({ path }),
});
const user = (): Message => ({ role: "user", content: [text("find a slot")] });
const assistant = (...content: Item[]): Message => ({ role: "assistant", content });
/** A turn as the host stores it: one message for each step, then the final reply. */
const turn = (): Message[] => [
    user(),
    ...STEPS.map((value) => assistant(text(value, "commentary"), step())),
    assistant(...FINAL_PARTS.map((value) => text(value, "final_answer"))),
];

/** A host whose turn narrates between tool calls: agent/call joins everything, the history keeps the steps. */
class NarratingHost extends FakeEnconvoHost {
    answer_ = FULL;
    history: () => Message[] = turn;
    /** What the host's own final report would say; the plugin must not depend on it. */
    report = "Do not move the lesson.";
    ask = false;
    pageSize = 100;

    override async call<T = unknown>(route: string, params: Record<string, any> = {}): Promise<T> {
        return await this.reply(route, params) as T;
    }

    private async reply(route: string, params: Record<string, any>): Promise<unknown> {
        const reply = { sessionId: params.sessionId, agent: AGENT, status: "done" };
        if (route === "agent/call") {
            const response = await super.call(route, params) as Record<string, unknown>;
            if (!this.ask) return { ...response, answer: this.answer_ };
            this.ask = false;
            return { ...response, answer: STEPS[0], question: { questionId: "q-slot", title: "Slot", message: "Which day?", mode: "input" } };
        }
        if (route === "agent/call/answer") return { ...reply, answer: this.answer_ };
        if (route === "agent/call/read") {
            this.calls.push({ route, params: structuredClone(params) });
            return { ...reply, answer: params.__report ? this.report : this.answer_ };
        }
        if (route === "message_manager/get_messages") {
            this.calls.push({ route, params: structuredClone(params) });
            const all = this.history();
            const end = all.length - (params.page - 1) * this.pageSize;
            const start = Math.max(0, end - this.pageSize);
            return { messages: all.slice(start, Math.max(0, end)), pagination: { hasNextPage: start > 0 } };
        }
        return super.call(route, params);
    }
}

function narratingHost(): NarratingHost {
    return new NarratingHost({
        projects: [{
            id: "proj-alpha", title: "Alpha Project", path: "/tmp/fake/alpha",
            exists: true, archivedAt: null, lastActivityTime: 10, fact: "ALPHA-FACT",
        }],
        agentKey: AGENT,
        now: () => 1797335000000,
    });
}

for (const destination of ["Standard", "Project"]) for (const chat of ["private", "Group"]) {
    test(`a ${chat} ${destination} chat receives only the final answer, in new and continued chats`, async (t) => {
        const fake = new FakeMultiZalo();
        fake.addBot({ token: TOKEN, botId: BOT, accountName: "bot.Final" });
        await fake.start();
        const enconvo = new FakeEnconvoNative();
        const host = narratingHost();
        const harness = await startMultiHarness({ fake, enconvo, host, groupsMode: "enabled" });
        t.after(async () => {
            await harness.stop();
            await fake.close();
            fs.rmSync(harness.dataDir, { recursive: true, force: true });
        });
        assert.equal((await harness.call({ action: "token", botId: BOT, token: TOKEN })).status, 200);
        assert.equal((await harness.call({ action: "polling/start", botId: BOT })).status, 200);
        const code = (await harness.call({ action: "pairing/start", botId: BOT })).body.pairing.code as string;
        fake.enqueue(TOKEN, privateText(code, OWNER, PRIVATE_CHAT));
        await waitFor(async () => (await harness.call({ action: "status", botId: BOT })).body.pendingOwner?.userId === OWNER, "pending owner");
        enconvo.alertAction = "confirm";
        assert.equal((await harness.confirmOwner({ botId: BOT })).body.confirmed, true);
        const chatId = chat === "Group" ? GROUP_CHAT : PRIVATE_CHAT;
        assert.equal((await harness.call({ action: "agent/set", botId: BOT, agentKey: AGENT, enabled: true })).status, 200);
        if (destination === "Project") {
            const bound = await harness.call({
                action: "binding/set", botId: BOT, chatId, projectId: "proj-alpha", agentKey: AGENT,
                ...(chat === "Group" ? { chatType: "GROUP" } : {}),
            });
            assert.equal(bound.status, 200, JSON.stringify(bound.body));
        }
        const replies = () => fake.callsFor("sendMessage", TOKEN)
            .filter((call) => String(call.body?.chat_id) === chatId)
            .map((call) => String(call.body?.text));
        const before = replies().length;

        for (const text of ["first request", "second request"]) {
            const sent = replies().length;
            fake.enqueue(TOKEN, chat === "Group" ? groupText(text, OWNER, chatId) : privateText(text, OWNER, chatId));
            await waitFor(() => replies().length > sent, text);
        }

        assert.deepEqual(replies().slice(before), [FINAL, FINAL]);
        assert.deepEqual(
            host.agentCalls().map((call) => call.params.message),
            [`first request\n\n${CHAT_REPLY_NOTE}`, `second request\n\n${CHAT_REPLY_NOTE}`],
        );
    });
}

async function boundService() {
    const host = narratingHost();
    const logged: string[] = [];
    const service = new ConversationService({
        host,
        logger: (entry) => logged.push(entry.event),
        store: createEnconvoKvBindingStore(new FakeEnconvoNative()),
        now: () => 1797335000000,
    });
    const bound = await service.setBinding({
        botId: BOT, chatId: PRIVATE_CHAT, projectId: "proj-alpha", agentKey: AGENT, chatType: "PRIVATE",
    });
    assert.equal(bound.ok, true, JSON.stringify(bound));
    const send = () => service.handleMessage(
        {
            eventName: "message.text.received", messageId: "m-1", date: 1797335000000, text: "find a slot",
            from: { id: OWNER, displayName: "Owner", isBot: false },
            chat: { id: PRIVATE_CHAT, type: "PRIVATE" },
        },
        {
            botId: BOT,
            bot: { id: BOT, accountName: "bot.Final", accountType: "BASIC", canJoinGroups: false },
            owner: { userId: OWNER, displayName: "Owner", chatId: PRIVATE_CHAT, pairedAt: 1000 },
        },
    );
    return { host, service, send, logged };
}

function answerOf(outcome: ConversationOutcome): string {
    assert.equal(outcome.status, "completed", JSON.stringify(outcome));
    return (outcome as { answer: string }).answer;
}

function scopeOf(outcome: ConversationOutcome): QuestionContinuationScope {
    return {
        ...(outcome as unknown as QuestionContinuationScope),
        chatType: "PRIVATE", ownerUserId: OWNER, ownerChatId: PRIVATE_CHAT, questionId: "q-slot",
    };
}

test("turns resumed after a question, a new time or a read-back answer with the final answer only", async () => {
    const { host, service, send } = await boundService();
    host.ask = true;
    const asked = await send();
    assert.equal(asked.status, "question");
    const scope = scopeOf(asked);

    assert.equal(answerOf(await service.answerQuestion(scope, { text: "Monday" })), FINAL);
    assert.equal(answerOf(await service.reconcileQuestion(scope)), FINAL);
    assert.equal(answerOf(await service.resumeEarlierTask(scope)), FINAL);
    assert.equal(answerOf(await service.resumeOverdueRequest(scope, "find a slot", "tomorrow")), FINAL);
    for (const call of host.agentCalls()) assert.ok(String(call.params.message).endsWith(CHAT_REPLY_NOTE));
});

async function replyFor(history: Message[], answer: string): Promise<string> {
    const { host, send } = await boundService();
    host.history = () => history;
    host.answer_ = answer;
    return answerOf(await send());
}

test("the final reply is picked from the turn's own steps", async () => {
    const cases: Array<[string, Message[], string, string]> = [
        ["no phase: the text after the last tool step",
            [user(), assistant(text("Looking."), step()), assistant(text("Done."))], "Looking.\n\nDone.", "Done."],
        ["no phase: a turn that ends in tool steps",
            [user(), assistant(text("Looking."), step()), assistant(text("Done."), step()), assistant(step())],
            "Looking.\n\nDone.", "Done."],
        ["a single text part is its own final reply", [user(), assistant(text("Done."))], "Done.", "Done."],
        ["a delivered file's line stays",
            [user(), assistant(text("Making it.", "commentary"), step("delivery/present_artifacts")), assistant(text("Here it is.", "final_answer"))],
            "Making it.\n\nPlan: /tmp/plan.pdf\n\nHere it is.", "Plan: /tmp/plan.pdf\n\nHere it is."],
        ["a newer turn has started in the chat",
            [...turn(), user(), assistant(text("Working on the next one.", "commentary"), step())], FULL, FINAL],
    ];
    for (const [name, history, answer, expected] of cases) {
        assert.equal(await replyFor(history, answer), expected, name);
    }
});

const card = () => step("delivery/present_artifacts");
const note = (value: string) => text(value, "commentary");
const closing = (value: string) => text(value, "final_answer");

test("a card whose wording repeats the text after it keeps the reply and the file line", async () => {
    for (const [answer, last, expected] of [
        ["Making it.\n\nDone. File: /tmp/plan.pdf\n\nDone.", "Done.", "Done. File: /tmp/plan.pdf\n\nDone."],
        ["Making it.\n\nExported: Finished.\n\nFinished.", "Finished.", "Exported: Finished.\n\nFinished."],
    ] as const) {
        const history = [user(), assistant(note("Making it."), card()), assistant(closing(last))];
        assert.equal(await replyFor(history, answer), expected, last);
    }
    const two = [user(), assistant(card()), assistant(note("Checking."), card()), assistant(closing("Here."))];
    assert.equal(await replyFor(two, "A: /tmp/a\n\nChecking.\n\nB: /tmp/b\n\nHere."), "A: /tmp/a\n\nB: /tmp/b\n\nHere.");
});

test("a notice goes out when the answer splits two ways and one would carry narration", async () => {
    const history = [user(), assistant(card()), assistant(note("Checking."), card()), assistant(closing("Here."))];
    const answer = "A: Checking.\n\nChecking.\n\nB: /tmp/b\n\nHere.";
    assert.equal(await replyFor(history, answer), conversations.REPLY_UNAVAILABLE_NOTICE);
});

test("line endings that differ between the answer and the history still match", async () => {
    const history = [user(), assistant(note("Looking."), step()), assistant(closing("One.\nTwo."))];
    assert.equal(await replyFor(history, "Looking.\r\n\r\nOne.\r\nTwo."), "One.\nTwo.");
});

test("a long history is read page by page, and a turn saved late is read again", async () => {
    const paged = await boundService();
    paged.host.pageSize = 2;
    assert.equal(answerOf(await paged.send()), FINAL);

    const late = await boundService();
    let reads = 0;
    late.host.history = () => (reads++ === 0 ? turn().slice(0, -1) : turn());
    assert.equal(answerOf(await late.send()), FINAL);
});

test("a short notice goes out, never the steps, when the final reply cannot be identified", async () => {
    const complete = turn();
    const cases: Array<[string, () => Message[]]> = [
        ["another turn", () => [user(), assistant(text("An answer to another message.", "final_answer"))]],
        ["a final part is missing", () => [...complete.slice(0, -1), assistant(text(FINAL_PARTS[0]!, "final_answer"))]],
        ["one word differs", () => [...complete.slice(0, -1), assistant(
            text(FINAL_PARTS[0]!, "final_answer"), text(FINAL_PARTS[1]!.replace("Do not move", "Do move"), "final_answer"))]],
        ["the read fails", () => { throw new Error("read failed"); }],
        ["the turn is still running", () => complete.slice(0, 2)],
        ["the history is empty", () => []],
    ];
    await Promise.all(cases.map(async ([name, history]) => {
        const { host, send, logged } = await boundService();
        host.history = history;
        assert.equal(answerOf(await send()), conversations.REPLY_UNAVAILABLE_NOTICE, name);
        assert.deepEqual(logged, ["final_reply_unavailable"], name);
        assert.equal(host.agentCalls().length, 1, `${name}: the task is not run again`);
    }));
});
