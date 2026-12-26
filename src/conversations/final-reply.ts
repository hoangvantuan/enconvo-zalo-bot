import type { HostClient } from "../compatibility/types.ts";

/**
 * agent/call answers with everything the Agent wrote during a turn, steps included. The chat's
 * history keeps the same turn step by step, so the final reply is selected from there. A turn is
 * taken only when its parts add up to exactly the answer in hand, which proves both that it is
 * this turn and that nothing of the reply is missing.
 */

type Part = { kind: "text"; text: string; phase?: string } | { kind: "tool" } | { kind: "card"; text: string };
type StepPart = Extract<Part, { kind: "text" | "tool" }> | { kind: "card"; text: "" };

const RETRY_DELAYS_MS = [0, 500, 1500];
const PAGE_SIZE = 100;
const MAX_PAGES = 5;
/** Tool steps whose output the host writes into the answer. */
const CARD_ROUTE = /(^|\/|__)(render_native|render_live|present_artifacts|present_files)$/;

function parseJson(value: unknown): any {
    if (typeof value !== "string") return value;
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

function textPhase(signature: unknown): string | undefined {
    const parsed = parseJson(signature);
    return parsed?.provider === "openai_responses" && typeof parsed.phase === "string" ? parsed.phase : undefined;
}

function messageParts(message: any): StepPart[] {
    const content = parseJson(message?.content);
    if (typeof content === "string") return content.trim() ? [{ kind: "text", text: content }] : [];
    if (!Array.isArray(content)) return [];
    return content.flatMap((item: any): StepPart[] => {
        if (item?.type === "text") {
            const notice = item.additional?.notice;
            const text = String(item.text ?? "");
            if ((notice && notice.kind !== "command_output") || !text.trim()) return [];
            return [{ kind: "text", text, phase: textPhase(item.thought_signature) }];
        }
        if (item?.type !== "flow_step") return [];
        const succeeded = typeof item.flowRunStatus !== "string" || item.flowRunStatus === "success";
        const routes = [item.flowName, parseJson(item.flowParams)?.path];
        const card = succeeded && routes.some((route) => typeof route === "string" && CARD_ROUTE.test(route));
        return [card ? { kind: "card", text: "" } : { kind: "tool" }];
    });
}

const lineEndings = (text: string) => text.replaceAll("\r\n", "\n");

/** Where the run of `texts` ends when it starts at `start`, with only blank space between them; else -1. */
function runEnd(answer: string, texts: string[], start: number): number {
    let position = start;
    for (const [index, text] of texts.entries()) {
        while (index > 0 && /\s/.test(answer[position] ?? "")) position += 1;
        if (!answer.startsWith(text, position)) return -1;
        position += text.length;
    }
    return position;
}

/** Each run's start when every run is placed as early (step 1) or as late (step -1) as it can be. */
function placeRuns(answer: string, runs: string[][], cards: boolean[], step: 1 | -1): number[] | null {
    const starts: number[] = [];
    let edge = step === 1 ? 0 : answer.length;
    for (let count = 0; count < runs.length; count += 1) {
        const index = step === 1 ? count : runs.length - 1 - count;
        const texts = runs[index]!;
        const atStart = index === 0 && !cards[0];
        const atEnd = index === runs.length - 1 && !cards[runs.length];
        const find = (from: number) => (step === 1 ? answer.indexOf(texts[0]!, from) : answer.lastIndexOf(texts[0]!, from));
        let start = find(step === 1 ? edge : Math.max(edge - 1, 0));
        let found = -1;
        while (start >= 0 && found < 0) {
            const end = runEnd(answer, texts, start);
            const fits = end >= 0 && (step === 1 ? true : end <= edge);
            if (fits && (!atStart || start === 0) && (!atEnd || end === answer.length)) found = start;
            else if (step === -1 && start === 0) break;
            else start = find(start + step);
        }
        if (found < 0) return null;
        starts[index] = found;
        edge = step === 1 ? runEnd(answer, texts, found) : found;
    }
    return starts;
}

/**
 * The turn's parts when they make up `answer` in order; null when they do not. A card's wording is
 * the host's own, so it is taken from the answer: whatever stands between the texts around the card.
 * That wording may repeat a text next to it, so the answer is refused as "ambiguous" unless the
 * texts fit in one way only: another way could carry narration inside a card.
 */
function matchTurn(joined: string, parts: StepPart[]): Part[] | "ambiguous" | null {
    const answer = lineEndings(joined).trim();
    // Texts with no card between them form one run; cards[i] says a card stands before run i.
    const runs: string[][] = [];
    const cards: boolean[] = [false];
    for (const part of parts) {
        if (part.kind === "card") cards[runs.length] = true;
        if (part.kind !== "text") continue;
        const text = lineEndings(part.text).trim();
        if (runs.length > 0 && !cards[runs.length]) runs[runs.length - 1]!.push(text);
        else {
            runs.push([text]);
            cards[runs.length] = false;
        }
    }
    let starts: number[] = [];
    if (runs.length === 0) {
        if (answer && !cards[0]) return null;
    } else {
        const earliest = placeRuns(answer, runs, cards, 1);
        const latest = earliest && placeRuns(answer, runs, cards, -1);
        if (!earliest || !latest) return null;
        if (earliest.some((start, index) => start !== latest[index])) return "ambiguous";
        starts = earliest;
    }

    const matched: Part[] = [];
    let position = 0;
    let run = 0;
    let textsLeft = 0;
    let cardPending = false;
    const takeCard = (end: number) => {
        const text = answer.slice(position, end).trim();
        matched.push(text ? { kind: "card", text } : { kind: "tool" });
        cardPending = false;
    };
    for (const part of parts) {
        if (part.kind === "card") cardPending = true;
        if (part.kind === "tool") matched.push(part);
        if (part.kind !== "text") continue;
        if (textsLeft === 0) {
            if (cardPending) takeCard(starts[run]!);
            textsLeft = runs[run]!.length;
            position = runEnd(answer, runs[run]!, starts[run]!);
            run += 1;
        }
        textsLeft -= 1;
        matched.push(part);
    }
    if (cardPending) takeCard(answer.length);
    return matched;
}

/** The final reply among a turn's parts, by the same rules as the host's own final report. */
function selectFinal(parts: Part[]): string | null {
    let selected: Part[];
    if (parts.some((part) => part.kind === "text" && part.phase)) {
        selected = parts.filter((part) => part.kind === "card" || (part.kind === "text" && part.phase !== "commentary"));
    } else {
        let after = parts.findLastIndex((part) => part.kind === "tool");
        // A turn that ends in tool steps reported just before them.
        if (after >= 0 && parts.slice(after + 1).every((part) => part.kind === "tool")) {
            const lastText = parts.findLastIndex((part) => part.kind === "text");
            after = parts.slice(0, Math.max(lastText, 0)).findLastIndex((part) => part.kind === "tool");
        }
        selected = parts.filter((part, index) => part.kind !== "tool" && index > after);
    }
    const reply = selected.map((part) => (part.kind === "tool" ? "" : part.text.trim())).join("\n\n");
    return reply.trim() ? reply : null;
}

/** Looks through the chat's turns, newest first, so a turn started since does not hide this one. */
async function findFinalReply(host: HostClient, sessionId: string, answer: string): Promise<string | null> {
    let messages: any[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
        const read: any = await host.call("message_manager/get_messages", { sessionId, page, pageSize: PAGE_SIZE });
        if (!Array.isArray(read?.messages)) return null;
        messages = [...read.messages, ...messages];
        let end = messages.length;
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            if (messages[index]?.role !== "user" && messages[index]?.role !== "human") continue;
            const parts = messages.slice(index + 1, end).filter((message) => message?.role === "assistant").flatMap(messageParts);
            const turn = matchTurn(answer, parts);
            // The newest turn that accounts for the answer is the one, even when it cannot be split.
            if (turn) return turn === "ambiguous" ? null : selectFinal(turn);
            end = index;
        }
        if (!read.pagination?.hasNextPage) return null;
    }
    return null;
}

/** Null when the final reply of the turn that gave `answer` cannot be identified. */
export async function readFinalReply(host: HostClient, sessionId: string, answer: string): Promise<string | null> {
    for (const delay of RETRY_DELAYS_MS) {
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
        const reply = await findFinalReply(host, sessionId, answer).catch(() => null);
        if (reply !== null) return reply;
    }
    return null;
}
