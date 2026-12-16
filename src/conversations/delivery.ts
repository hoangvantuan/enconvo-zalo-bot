import { ZaloApiError } from "../pairing/zalo-client.ts";

export type DeliveryFailureKind = "transient" | "ambiguous" | "permanent";

export interface DeliveryFailure {
    kind: DeliveryFailureKind;
    code: string;
}

export function splitUnicodeText(text: string, maxLength = 2000): string[] {
    if (maxLength <= 0) throw new Error("invalid_chunk_limit");
    if (text.length === 0) return [];
    const segmenter =
        typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
            ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
            : null;
    const segments: string[] = [];
    if (segmenter) {
        for (const part of segmenter.segment(text)) segments.push(part.segment);
    } else {
        segments.push(...Array.from(text));
    }
    const chunks: string[] = [];
    let current = "";
    const flush = () => {
        if (current.length > 0) {
            chunks.push(current);
            current = "";
        }
    };
    for (const segment of segments) {
        if (segment.length <= maxLength) {
            if (current.length + segment.length > maxLength) flush();
            current += segment;
            continue;
        }
        flush();
        for (const codePoint of Array.from(segment)) {
            if (current.length + codePoint.length > maxLength) flush();
            current += codePoint;
        }
    }
    flush();
    return chunks;
}

export function classifyDeliveryFailure(error: unknown): DeliveryFailure {
    if (error instanceof ZaloApiError) {
        if (error.code === "network_error") return { kind: "ambiguous", code: "network_error" };
        if (error.code === "invalid_response") return { kind: "ambiguous", code: "invalid_response" };
        if (error.code === "http_error") {
            const status = /HTTP\s+(\d{3})/i.exec(error.safeDetail)?.[1];
            const numeric = status ? Number(status) : 0;
            if (numeric === 408 || numeric === 429 || (numeric >= 500 && numeric <= 599)) {
                return { kind: "transient", code: `http_${numeric || "error"}` };
            }
            return { kind: "permanent", code: `http_${numeric || "error"}` };
        }
        if (error.code === "api_error") {
            if (/(rate|limit|too many|temporar|timeout|unavailable|busy|retry|again)/i.test(error.safeDetail)) {
                return { kind: "transient", code: "api_transient" };
            }
            return { kind: "permanent", code: "api_rejected" };
        }
        return { kind: "ambiguous", code: "send_unconfirmed" };
    }
    return { kind: "ambiguous", code: "send_unconfirmed" };
}

export function extractReceiptId(result: unknown): string | null {
    if (typeof result === "string" || typeof result === "number") return String(result).slice(0, 200);
    if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
    const record = result as Record<string, unknown>;
    for (const key of ["message_id", "messageId", "msg_id", "id"]) {
        const value = record[key];
        if (typeof value === "string" || typeof value === "number") return String(value).slice(0, 200);
    }
    return null;
}
