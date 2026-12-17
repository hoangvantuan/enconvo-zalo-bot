export type PendingReplyClassification =
    | { kind: "skip" }
    | { kind: "answer"; answer: string }
    | { kind: "mixed"; answer: string; followUp: string }
    | { kind: "new_request" }
    | { kind: "ambiguous" };

export type HostQuestionOption = {
    label: string;
    value: string;
    description?: string;
};

export type HostQuestion = {
    questionId: string;
    title: string;
    message: string;
    mode: string;
    options: HostQuestionOption[];
    multiple: boolean;
    kind: string | null;
    hostOnly: boolean;
};

export type PendingQuestionContext = {
    title?: string;
    message?: string;
    mode?: string;
    options?: HostQuestionOption[];
};

const SKIP_PATTERN =
    /^(?:skip|skip\s+(?:this|it|that|the\s+question)|pass|next|b[ỏo]\s+qua(?:\s+c[âa]u(?:\s+(?:h[ỏo]i|n[àa]y))?)?|b[ỏo]\s+c[âa]u\s+n[àa]y|kh[ôo]ng\s+tr[ảa]\s+l[ờo]i(?:\s+c[âa]u\s+n[àa]y)?|qua\s+c[âa]u(?:\s+n[àa]y)?)[.!]*$/iu;

const AMBIGUOUS_PATTERN =
    /^(?:h+m+|uh+|um+|maybe|not\s+sure|i\s+don'?t\s+know|kh[ôo]ng\s+bi[ếe]t|ch[ưu]a\s+bi[ếe]t|g[ìi]\s+[đd][óo]?|what|which|how|why|when|where|th[ếe]\s+n[àa]o|c[áa]i\s+g[ìi]|b[ạa]n\s+mu[ốo]n\s+g[ìi]|\?+)[.!?]*$/iu;

const CLARIFY_BACK_PATTERN =
    /^(?:what|which|how|why|when|where|do\s+you\s+mean|ý\s+bạn\s+là\s+gì|bạn\s+nói\s+gì)\b.*\?$/iu;

const REQUEST_PATTERN =
    /(?:^|\s)(?:can\s+you|could\s+you|would\s+you|translate|write|create|send|fix|summarize|schedule|book|delete|deploy|remind\s+me|gi[úu]p|h[ãa]y|l[àa]m\s+[ơo]n|d[ịi]ch|vi[ếe]t|t[ạa]o|g[ửu]i|s[ửu]a|t[óo]m\s+t[ắa]t|nh[ắa]c|the[êe]m|\u0111[ặa]t|x[óo]a|ki[ểe]m\s+tra|t[ìi]m|ch[ạa]y)(?:\s|$|[,.!?:;])/iu;

const MIXED_BOUNDARY =
    /\s*(?:[;,.!?]\s*)?(?:and\s+then|after\s+that|and\s+also|also|then|sau\s+[đd][óo]|[đd][ồo]ng\s+th[ờo]i|ngo[àa]i\s+ra|th[êe]m\s+n[ữu]a|ti[ếe]p\s+theo|sau\s+n[àa]y)\b[\s,:\-]*/iu;

function normalizeText(text: string): string {
    return text.replace(/\s+/gu, " ").trim();
}

function comparable(text: string): string {
    return normalizeText(text).toLowerCase().replace(/[.!?,;:]+$/u, "");
}

function matchesOption(text: string, context?: PendingQuestionContext): boolean {
    if (!context?.options || context.options.length === 0) return false;
    const needle = comparable(text);
    if (!needle) return false;
    return context.options.some((option) => {
        const label = comparable(option.label);
        const value = comparable(option.value);
        return (label.length > 0 && needle === label) || (value.length > 0 && needle === value);
    });
}

export function classifyPendingReply(
    input: string,
    context?: PendingQuestionContext,
): PendingReplyClassification {
    const text = normalizeText(input);
    if (!text) return { kind: "ambiguous" };
    if (matchesOption(text, context)) return { kind: "answer", answer: text };
    if (SKIP_PATTERN.test(text)) return { kind: "skip" };
    if (AMBIGUOUS_PATTERN.test(text) || CLARIFY_BACK_PATTERN.test(text)) return { kind: "ambiguous" };
    const boundary = MIXED_BOUNDARY.exec(text);
    if (boundary && boundary.index > 0) {
        const answer = normalizeText(text.slice(0, boundary.index).replace(/[\s,;:.\-]+$/u, ""));
        const followUp = normalizeText(text.slice(boundary.index + boundary[0].length));
        if (
            answer &&
            followUp &&
            REQUEST_PATTERN.test(followUp) &&
            (matchesOption(answer, context) || !REQUEST_PATTERN.test(answer))
        ) {
            return { kind: "mixed", answer, followUp };
        }
    }
    if (REQUEST_PATTERN.test(text) && text.length > 12) return { kind: "new_request" };
    if (text.length < 2) return { kind: "ambiguous" };
    return { kind: "answer", answer: text };
}

export function isSkipReply(text: string): boolean {
    return SKIP_PATTERN.test(normalizeText(text));
}

export function isResumeReply(text: string): boolean {
    const value = normalizeText(text);
    return /^(?:resume|continue|yes|yes\s+please|ti[ếe]p\s+t[ụu]c|c[óo]|[đd][ồo]ng\s+[ýy]|v[âa]ng|ti[ếe]p)$/iu.test(
        value,
    );
}

export function isDeclineReply(text: string): boolean {
    const value = normalizeText(text);
    return /^(?:no|don'?t|do\s+not|cancel|stop|kh[ôo]ng|th[ôo]i|h[ủu]y|d[ừu]ng)$/iu.test(value);
}

const MAX_TITLE = 120;
const MAX_MESSAGE = 480;
const MAX_OPTION = 80;
const MAX_OPTIONS = 8;

function stripSensitive(input: string): string {
    return input
        .replace(/```[\s\S]*?```/gu, "[omitted]")
        .replace(/`[^`\n]{20,}`/gu, "[omitted]")
        .replace(/(?:token|secret|password|passwd|api[_-]?key|authorization)\s*[:=]\s*\S+/giu, "[redacted]")
        .replace(/\bbearer\s+[a-z0-9._\-]+/giu, "[redacted]")
        .replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{8,}\b/gu, "[redacted]")
        .replace(/\b[a-f0-9]{32,}\b/giu, "[redacted]")
        .replace(/\b[A-Za-z0-9+/=_-]{40,}\b/gu, "[redacted]");
}

export function sanitizeBoundedText(input: unknown, maxLength: number): string {
    if (typeof input !== "string") return "";
    const cleaned = stripSensitive(input).replace(/\s+/gu, " ").trim();
    if (cleaned.length <= maxLength) return cleaned;
    return `${cleaned.slice(0, Math.max(0, maxLength - 3))}...`;
}

export function sanitizeQuestion(question: HostQuestion): HostQuestion {
    const options = Array.isArray(question.options) ? question.options : [];
    const safeOptions = options
        .filter((option) => option && typeof option.label === "string" && typeof option.value === "string")
        .slice(0, MAX_OPTIONS)
        .map((option) => ({
            label: sanitizeBoundedText(option.label, MAX_OPTION),
            value: sanitizeBoundedText(option.value, MAX_OPTION),
            ...(option.description ? { description: sanitizeBoundedText(option.description, MAX_OPTION) } : {}),
        }))
        .filter((option) => option.label.length > 0 || option.value.length > 0);
    return {
        questionId: sanitizeBoundedText(question.questionId, 160),
        title: sanitizeBoundedText(question.title, MAX_TITLE),
        message: sanitizeBoundedText(question.message, MAX_MESSAGE),
        mode: sanitizeBoundedText(question.mode, 40) || "select_or_input",
        options: safeOptions,
        multiple: question.multiple === true,
        kind: question.kind ? sanitizeBoundedText(question.kind, 40) : null,
        hostOnly: question.hostOnly === true,
    };
}

export function buildQuestionPrompt(question: HostQuestion): string {
    const safe = sanitizeQuestion(question);
    const parts: string[] = [];
    const heading = safe.title && safe.message && !safe.message.includes(safe.title) ? `${safe.title}: ${safe.message}` : safe.message || safe.title;
    if (heading) parts.push(`The Agent asks: ${heading}`);
    else parts.push("The Agent asks one question before it can continue.");
    if (safe.options.length > 0) {
        const labels = safe.options.map((option) => option.label || option.value).filter(Boolean).slice(0, MAX_OPTIONS);
        if (labels.length > 0) parts.push(`Options: ${labels.join(" | ")}`);
    }
    parts.push("Reply with your answer, or say skip.");
    return parts.join("\n");
}

export function approvalNotice(): string {
    return "This request needs your approval in Enconvo. Zalo replies cannot approve it. Please review it in Enconvo.";
}

export function overdueNotice(): string {
    return "The requested time has already passed by the time this request was processed. Please send a new time for this request.";
}

export function closedQuestionNotice(): string {
    return "The earlier question has closed. Should I resume the earlier task? Reply resume or skip.";
}

export function ambiguousNotice(): string {
    return "I could not tell whether this answers the pending question or starts a new request. Please reply to the pending question, or send the new request after it is resolved.";
}

export function heldRequestNotice(): string {
    return "I will hold this new request in order until the pending question is resolved. Please answer or skip the pending question first.";
}

const DEFAULT_TIME_ZONE = "UTC";

export function resolveTimeZone(value?: string): string {
    const candidate = typeof value === "string" && value.trim() ? value.trim() : Intl.DateTimeFormat().resolvedOptions().timeZone;
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date(0));
        return candidate;
    } catch {
        return DEFAULT_TIME_ZONE;
    }
}

type LocalParts = {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
};

function localParts(timestamp: number, timeZone: string): LocalParts {
    const formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
    });
    const parts = formatter.formatToParts(new Date(timestamp));
    const value = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? "0");
    return {
        year: value("year"),
        month: value("month"),
        day: value("day"),
        hour: value("hour"),
        minute: value("minute"),
        second: value("second"),
    };
}

function offsetAt(timestamp: number, timeZone: string): number {
    const parts = localParts(timestamp, timeZone);
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return asUtc - Math.floor(timestamp / 1000) * 1000;
}

function zonedToUtc(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    timeZone: string,
): number | null {
    if (
        !Number.isInteger(year) ||
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > 31 ||
        hour < 0 ||
        hour > 23 ||
        minute < 0 ||
        minute > 59
    ) {
        return null;
    }
    const wall = Date.UTC(year, month - 1, day, hour, minute, 0);
    let guess = wall - offsetAt(wall, timeZone);
    guess = wall - offsetAt(guess, timeZone);
    const check = localParts(guess, timeZone);
    if (check.year !== year || check.month !== month || check.day !== day || check.hour !== hour || check.minute !== minute) {
        return null;
    }
    return guess;
}

function addLocalDays(parts: LocalParts, days: number): { year: number; month: number; day: number } {
    const base = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
    return { year: base.getUTCFullYear(), month: base.getUTCMonth() + 1, day: base.getUTCDate() };
}

function extractClock(text: string): { hour: number; minute: number; index: number } | null {
    const colon = /(?:^|[^\d])([01]?\d|2[0-3])\s*[:h]\s*([0-5]\d)(?:\b|$)/iu.exec(text);
    if (colon) {
        const hour = Number(colon[1]);
        const minute = Number(colon[2]);
        const start = colon.index + colon[0].indexOf(colon[1]!);
        let adjusted = hour;
        const after = text.slice(start, start + 24).toLowerCase();
        if (/(?:chi[ềe]u|t[ốo]i|pm)/iu.test(after) && adjusted < 12) adjusted += 12;
        if (/(?:s[áa]ng|am)/iu.test(after) && adjusted === 12) adjusted = 0;
        return { hour: adjusted, minute, index: start };
    }
    const ampm = /(?:^|[^\d])(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\b/iu.exec(text);
    if (ampm) {
        let hour = Number(ampm[1]);
        const minute = ampm[2] ? Number(ampm[2]) : 0;
        const marker = ampm[3]!.toLowerCase();
        if (hour < 1 || hour > 12) return null;
        if (marker === "pm" && hour < 12) hour += 12;
        if (marker === "am" && hour === 12) hour = 0;
        return { hour, minute, index: ampm.index };
    }
    const word = /(?:^|[^\d])([01]?\d|2[0-3])\s*(?:gi[ờo]|h)\b(?:\s*([0-5]\d))?/iu.exec(text);
    if (word) {
        let hour = Number(word[1]);
        const minute = word[2] ? Number(word[2]) : 0;
        const start = word.index + word[0].indexOf(word[1]!);
        const after = text.slice(start, start + 24).toLowerCase();
        if (/(?:chi[ềe]u|t[ốo]i)/iu.test(after) && hour < 12) hour += 12;
        if (/s[áa]ng/iu.test(after) && hour === 12) hour = 0;
        return { hour, minute, index: start };
    }
    return null;
}

function extractDayOffset(text: string): number | null {
    const lower = text.toLowerCase();
    if (/(?:day\s+after\s+tomorrow|ng[àa]y\s+kia|ng[àa]y\s+m[ốo]t|m[ốo]t)\b/iu.test(lower)) return 2;
    if (/(?:tomorrow|ng[àa]y\s+mai|\bmai\b)/iu.test(lower)) return 1;
    if (/(?:today|h[ôo]m\s+nay|\bnay\b)/iu.test(lower)) return 0;
    return null;
}

export type LocalTimeResolution = {
    targetAt: number;
    overdue: boolean;
};

export function resolveRequestedEventTime(
    text: string,
    eventDate: number,
    now: number,
    timeZoneInput?: string,
): LocalTimeResolution | null {
    const timeZone = resolveTimeZone(timeZoneInput);
    const dayOffset = extractDayOffset(text);
    if (dayOffset === null) return null;
    const clock = extractClock(text);
    if (!clock) return null;
    const reference = Number.isFinite(eventDate) && eventDate > 0 ? eventDate : now;
    const local = localParts(reference, timeZone);
    const day = addLocalDays(local, dayOffset);
    const targetAt = zonedToUtc(day.year, day.month, day.day, clock.hour, clock.minute, timeZone);
    if (targetAt === null) return null;
    return { targetAt, overdue: targetAt > reference && targetAt <= now };
}

export function resolveNewTimeReply(
    text: string,
    now: number,
    timeZoneInput?: string,
): LocalTimeResolution | null {
    const timeZone = resolveTimeZone(timeZoneInput);
    const clock = extractClock(text);
    if (!clock) return null;
    const dayOffset = extractDayOffset(text) ?? 0;
    const local = localParts(now, timeZone);
    const day = addLocalDays(local, dayOffset);
    const targetAt = zonedToUtc(day.year, day.month, day.day, clock.hour, clock.minute, timeZone);
    if (targetAt === null) return null;
    return { targetAt, overdue: targetAt <= now };
}

export function parseNativeQuestion(raw: unknown): HostQuestion | null {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const questionId =
        typeof record.questionId === "string"
            ? record.questionId
            : typeof record.question_id === "string"
              ? record.question_id
              : typeof record.id === "string"
                ? record.id
                : "";
    if (!questionId.trim()) return null;
    const rawOptions = Array.isArray(record.options) ? record.options : [];
    const options = rawOptions
        .filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
        .map((entry) => {
            const label = typeof entry.label === "string" ? entry.label : "";
            const value = typeof entry.value === "string" && entry.value ? entry.value : label;
            return {
                label,
                value,
                ...(typeof entry.description === "string" ? { description: entry.description } : {}),
            };
        })
        .filter((entry) => entry.label || entry.value);
    const kind = typeof record.kind === "string" ? record.kind : null;
    return {
        questionId: questionId.trim(),
        title: typeof record.title === "string" ? record.title : "",
        message: typeof record.message === "string" ? record.message : "",
        mode: typeof record.mode === "string" && record.mode ? record.mode : "select_or_input",
        options,
        multiple: record.multiple === true || record.allowsMultipleSelection === true,
        kind,
        hostOnly: record.hostOnly === true || record.requiresHostApproval === true || kind === "approval",
    };
}
