import { createHash } from "node:crypto";

import type { ZaloBotMediaOptions } from "../../src/conversations/media.ts";
import type { FakeEnconvoHost } from "../compatibility/fake-enconvo-host.ts";

export function pngBytes(width = 10, height = 10, extra = 0, marker = ""): Uint8Array {
    const header = Buffer.alloc(33);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
    header.writeUInt32BE(13, 8);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    header[24] = 8;
    header[25] = 6;
    const tail = Buffer.concat([Buffer.from(marker, "utf8"), Buffer.alloc(extra)]);
    return new Uint8Array(Buffer.concat([header, tail]));
}

export function jpegBytes(width = 8, height = 8): Uint8Array {
    const buffer = Buffer.alloc(32);
    buffer[0] = 0xff;
    buffer[1] = 0xd8;
    buffer[2] = 0xff;
    buffer[3] = 0xe0;
    buffer.writeUInt16BE(16, 4);
    buffer[20] = 0xff;
    buffer[21] = 0xc0;
    buffer.writeUInt16BE(17, 22);
    buffer[24] = 8;
    buffer.writeUInt16BE(height, 25);
    buffer.writeUInt16BE(width, 27);
    return new Uint8Array(buffer);
}

export function webpBytes(width = 10, height = 10): Uint8Array {
    const buffer = Buffer.alloc(30);
    buffer.write("RIFF", 0, "ascii");
    buffer.writeUInt32LE(22, 4);
    buffer.write("WEBP", 8, "ascii");
    buffer.write("VP8X", 12, "ascii");
    buffer.writeUInt32LE(10, 16);
    buffer.writeUIntLE(width - 1, 24, 3);
    buffer.writeUIntLE(height - 1, 27, 3);
    return new Uint8Array(buffer);
}

export function pdfBytes(options: { pages?: number; extra?: string; marker?: string } = {}): Uint8Array {
    const pages = Math.max(1, options.pages ?? 1);
    const parts = ["%PDF-1.4\n", options.marker ? `% ${options.marker}\n` : ""];
    for (let index = 0; index < pages; index += 1) {
        parts.push(`${index + 1} 0 obj\n<< /Type /Page /Page 1 >>\nendobj\n`);
    }
    if (options.extra) parts.push(options.extra);
    parts.push("%%EOF\n");
    return new Uint8Array(Buffer.from(parts.join(""), "latin1"));
}

export function sha256Bytes(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export type FakeMediaRoute = {
    status?: number;
    headers?: Record<string, string>;
    body?: Uint8Array | string;
    redirectTo?: string;
    streamError?: boolean;
    hang?: boolean;
    delayMs?: number;
};

export class FakeMediaTransport {
    routes = new Map<string, FakeMediaRoute>();
    requests: string[] = [];

    set(url: string, route: FakeMediaRoute): this {
        this.routes.set(url, route);
        return this;
    }

    setRedirect(url: string, target: string): this {
        return this.set(url, { status: 302, headers: { location: target } });
    }

    readonly fetchImpl: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        this.requests.push(url);
        const route = this.routes.get(url);
        if (!route) return new Response("not found", { status: 404 });
        if (route.hang) {
            return new Promise<Response>((_resolve, reject) => {
                const signal = init?.signal;
                if (!signal) return;
                if (signal.aborted) {
                    reject(new Error("aborted"));
                    return;
                }
                signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
            });
        }
        if (route.delayMs) await new Promise((resolve) => setTimeout(resolve, route.delayMs));
        if (route.streamError) {
            const bytes = typeof route.body === "string" ? Buffer.from(route.body) : (route.body ?? pngBytes());
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(new Uint8Array(bytes).slice(0, 4));
                    controller.error(new Error("stream incomplete"));
                },
            });
            return new Response(stream, { status: 200, headers: route.headers ?? {} });
        }
        if (route.redirectTo) {
            return new Response(null, {
                status: route.status ?? 302,
                headers: { ...(route.headers ?? {}), location: route.redirectTo },
            });
        }
        const status = route.status ?? 200;
        if (status >= 300 && status < 400) {
            return new Response(null, { status, headers: route.headers ?? {} });
        }
        const body = route.body;
        return new Response(body === undefined ? new Uint8Array() : typeof body === "string" ? body : Buffer.from(body), {
            status,
            headers: route.headers ?? {},
        });
    }) as typeof fetch;

    async resolveHost(_hostname: string): Promise<string[]> {
        return ["93.184.216.34"];
    }
}

export function mediaOptions(
    host: FakeEnconvoHost,
    transport: FakeMediaTransport,
    overrides: Partial<ZaloBotMediaOptions> = {},
): ZaloBotMediaOptions {
    return {
        fetchImpl: transport.fetchImpl,
        resolveHost: (hostname) => transport.resolveHost(hostname),
        interpreter: host as any,
        contextHost: host as any,
        ...overrides,
    };
}

export function privateMediaEvent(input: {
    text: string;
    fromId: string;
    chatId: string;
    messageId: string;
    kind: "image" | "file";
    url: string;
    fileName?: string;
    eventName?: string;
}) {
    return {
        event_name:
            input.eventName ?? (input.kind === "image" ? "message.image.received" : "message.file.received"),
        message: {
            message_id: input.messageId,
            date: Date.now(),
            message_type: input.kind === "image" ? "CHAT_IMAGE" : "CHAT_FILE",
            from: { id: input.fromId, display_name: "Owner", is_bot: false },
            chat: { id: input.chatId, chat_type: "PRIVATE" },
            text: input.text,
            ...(input.kind === "image" ? { photo_url: input.url } : { file_url: input.url }),
            ...(input.fileName ? { file_name: input.fileName } : {}),
        },
    };
}

export function groupMediaEvent(input: {
    text: string;
    fromId: string;
    chatId: string;
    messageId: string;
    mentions?: Array<{ id: string; isBot: boolean }>;
    replyTo?: { fromId: string; isBot: boolean; messageId?: string };
    media?: { kind: "image" | "file"; url: string; fileName?: string };
}) {
    const message: Record<string, unknown> = {
        message_id: input.messageId,
        date: Date.now(),
        message_type: input.media ? "CHAT_IMAGE" : "CHAT_TEXT",
        from: { id: input.fromId, display_name: "Owner", is_bot: false },
        chat: { id: input.chatId, chat_type: "GROUP" },
        text: input.text,
    };
    if (input.mentions) {
        message.mentions = input.mentions.map((entry) => ({ id: entry.id, is_bot: entry.isBot }));
    }
    if (input.replyTo) {
        message.reply_to_message = {
            ...(input.replyTo.messageId ? { message_id: input.replyTo.messageId } : {}),
            from: { id: input.replyTo.fromId, is_bot: input.replyTo.isBot },
        };
    }
    if (input.media) {
        message.photo_url = input.media.url;
        if (input.media.fileName) message.file_name = input.media.fileName;
    }
    return {
        event_name: input.media?.kind === "file" ? "message.file.received" : input.media?.kind === "image" ? "message.image.received" : "message.text.received",
        message,
    };
}
