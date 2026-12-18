import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import fs from "node:fs";
import path from "node:path";

import { PLUGIN_ID } from "../plugin/id.ts";
import type { EnconvoNativeApi } from "../pairing/enconvo-adapters.ts";

export type MediaKind = "image" | "document";

export interface InboundMediaDescriptor {
    kind: "image" | "file" | "auto";
    url: string;
    fileName?: string;
}

export interface MediaLimits {
    imageBytes: number;
    documentBytes: number;
    maxPixels: number;
    maxPages: number;
    maxRedirects: number;
    timeoutMs: number;
    maxExtractChars: number;
    maxExtractCharsPerItem: number;
}

export const DEFAULT_MEDIA_LIMITS: Readonly<MediaLimits> = Object.freeze({
    imageBytes: 10 * 1024 * 1024,
    documentBytes: 50 * 1024 * 1024,
    maxPixels: 25_000_000,
    maxPages: 100,
    maxRedirects: 3,
    timeoutMs: 10_000,
    maxExtractChars: 12_000,
    maxExtractCharsPerItem: 4_000,
});

export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface MediaInterpretationPage {
    page: number;
    readable: boolean;
    text?: string;
}

export interface MediaInterpretation {
    readable: boolean;
    text?: string;
    pages?: MediaInterpretationPage[];
    reason?: string;
}

export interface MediaInterpreterInput {
    bytes: Uint8Array;
    kind: MediaKind;
    mimeType: string;
    fileName: string;
    limits: MediaLimits;
}

export interface MediaInterpreter {
    interpret(input: MediaInterpreterInput): Promise<MediaInterpretation>;
}

export interface ContextMediaFile {
    attachmentRef: string;
    fileName: string;
    mimeType: string;
    kind: MediaKind;
    sizeBytes: number;
    bytes: Uint8Array;
}

export interface StagedContextFile {
    reference: string;
    name: string;
    kind: MediaKind;
    mimeType: string;
    sizeBytes: number;
}

export interface MediaContextHost {
    stageContextFiles(input: {
        botId: string;
        chatId: string;
        sessionId: string;
        bindingRevision: number;
        bindingGeneration: number;
        ownerUserId: string;
        files: ContextMediaFile[];
    }): Promise<{ ok: true; contextFiles: StagedContextFile[] } | { ok: false; code: string }>;
}

export const DEFAULT_MEDIA_RETRY_DELAYS_MS: readonly number[] = Object.freeze([400, 1200, 2400]);

export interface ZaloBotMediaOptions {
    limits?: Partial<MediaLimits>;
    fetchImpl?: typeof fetch;
    resolveHost?: (hostname: string) => Promise<string[]>;
    interpreter?: MediaInterpreter;
    contextHost?: MediaContextHost;
    defaultRetentionMs?: number;
    retryDelaysMs?: readonly number[];
}

export interface ResolvedMediaOptions {
    limits: MediaLimits;
    fetchImpl: typeof fetch;
    resolveHost: (hostname: string) => Promise<string[]>;
    interpreter: MediaInterpreter | null;
    contextHost: MediaContextHost | null;
    defaultRetentionMs: number;
    retryDelaysMs: readonly number[];
}

export function resolveMediaOptions(options: ZaloBotMediaOptions = {}): ResolvedMediaOptions {
    const limits: MediaLimits = {
        ...DEFAULT_MEDIA_LIMITS,
        ...(options.limits ?? {}),
    };
    limits.imageBytes = Math.max(1, Math.min(limits.imageBytes, DEFAULT_MEDIA_LIMITS.imageBytes));
    limits.documentBytes = Math.max(1, Math.min(limits.documentBytes, DEFAULT_MEDIA_LIMITS.documentBytes));
    const retryDelaysMs = Array.isArray(options.retryDelaysMs)
        ? options.retryDelaysMs.filter((ms) => typeof ms === "number" && Number.isFinite(ms) && ms >= 0).slice(0, 5)
        : DEFAULT_MEDIA_RETRY_DELAYS_MS;
    return {
        limits,
        fetchImpl: options.fetchImpl ?? fetch,
        resolveHost: options.resolveHost ?? defaultResolveHost,
        interpreter: options.interpreter ?? null,
        contextHost: options.contextHost ?? null,
        defaultRetentionMs:
            typeof options.defaultRetentionMs === "number" && options.defaultRetentionMs > 0
                ? options.defaultRetentionMs
                : DEFAULT_RETENTION_MS,
        retryDelaysMs,
    };
}

async function defaultResolveHost(hostname: string): Promise<string[]> {
    const results = await dns.lookup(hostname, { all: true, verbatim: true });
    return results.map((entry) => entry.address);
}

export function mediaLimitFor(kind: MediaKind, limits: MediaLimits): number {
    return kind === "image" ? limits.imageBytes : limits.documentBytes;
}

export function sanitizeMediaFileName(raw: unknown, kind: MediaKind, mimeType: string): string {
    const fallbackExt =
        mimeType === "image/jpeg"
            ? "jpg"
            : mimeType === "image/png"
              ? "png"
              : mimeType === "image/webp"
                ? "webp"
                : "pdf";
    const fallback = `${kind === "image" ? "image" : "document"}.${fallbackExt}`;
    if (typeof raw !== "string" || raw.trim().length === 0) return fallback;
    const normalized = raw.replace(/\\/g, "/");
    const base = path.posix.basename(normalized);
    const cleaned = base
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/[<>:"/\\|?*]/g, "_")
        .replace(/^\.+/, "_")
        .trim()
        .slice(0, 120);
    return cleaned.length > 0 ? cleaned : fallback;
}

function isIpLiteral(hostname: string): boolean {
    const host = hostname.replace(/^\[|\]$/g, "");
    if (host.includes(":")) return /^[0-9a-f:]+$/i.test(host);
    const parts = host.split(".");
    return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

export function isPrivateAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
    if (normalized.includes(":")) {
        if (normalized === "::" || normalized === "::1") return true;
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
        if (mapped) return isPrivateAddress(mapped[1]!);
        if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
        if (normalized.startsWith("fe80") || normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) return true;
        if (normalized.startsWith("ff")) return true;
        return false;
    }
    const parts = normalized.split(".");
    if (parts.length !== 4) return true;
    const numbers = parts.map(Number);
    if (numbers.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return true;
    const [a, b] = numbers as [number, number, number, number];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 192 && b === 0 && numbers[2] === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
}

function isPrivateHostname(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
    if (host.endsWith(".internal") || host === "metadata" || host === "metadata.google.internal") return true;
    if (host.endsWith(".")) return true;
    return false;
}

export async function validateMediaUrl(
    raw: string,
    resolveHost: (hostname: string) => Promise<string[]>,
): Promise<{ ok: true; url: URL } | { ok: false; code: string }> {
    if (typeof raw !== "string" || raw.trim().length === 0 || raw.length > 4096) {
        return { ok: false, code: "unsafe_source" };
    }
    let url: URL;
    try {
        url = new URL(raw.trim());
    } catch {
        return { ok: false, code: "unsafe_source" };
    }
    if (url.protocol !== "https:") return { ok: false, code: "unsafe_source" };
    if (url.username || url.password) return { ok: false, code: "unsafe_source" };
    if (!url.hostname || url.port) return { ok: false, code: "unsafe_source" };
    const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (isPrivateHostname(hostname)) return { ok: false, code: "private_network_blocked" };
    if (isIpLiteral(hostname)) {
        if (isPrivateAddress(hostname)) return { ok: false, code: "private_network_blocked" };
        return { ok: true, url };
    }
    let addresses: string[];
    try {
        addresses = await resolveHost(hostname);
    } catch {
        return { ok: false, code: "source_unresolved" };
    }
    if (!Array.isArray(addresses) || addresses.length === 0) return { ok: false, code: "source_unresolved" };
    if (addresses.some((address) => isPrivateAddress(String(address)))) {
        return { ok: false, code: "private_network_blocked" };
    }
    return { ok: true, url };
}

export interface MediaRejectionDiagnostics {
    httpStatus?: number;
    contentType?: string | null;
    contentEncoding?: string | null;
    byteLength?: number;
    magicHex?: string;
}

export type MediaDownloadResult =
    | {
          ok: true;
          kind: MediaKind;
          mimeType: string;
          fileName: string;
          bytes: Uint8Array;
          width: number | null;
          height: number | null;
          pages: number | null;
          sha256: string;
      }
    | { ok: false; code: string; diagnostics?: MediaRejectionDiagnostics };

export type InspectedMedia =
    | {
          ok: true;
          kind: MediaKind;
          mimeType: string;
          width: number | null;
          height: number | null;
          pages: number | null;
      }
    | { ok: false; code: string };

function detectMime(bytes: Uint8Array): string | null {
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
    if (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
    ) {
        return "image/png";
    }
    if (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString("ascii") === "RIFF" &&
        buffer.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
        return "image/webp";
    }
    if (buffer.length >= 5 && buffer.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
    return null;
}

function pngDimensions(buffer: Buffer): { width: number; height: number } | null {
    if (buffer.length < 24) return null;
    if (buffer.subarray(12, 16).toString("ascii") !== "IHDR") return null;
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (width <= 0 || height <= 0) return null;
    return { width, height };
}

function jpegDimensions(buffer: Buffer): { width: number; height: number } | null {
    let offset = 2;
    const limit = Math.min(buffer.length, 65536);
    while (offset + 9 < limit) {
        if (buffer[offset] !== 0xff) {
            offset += 1;
            continue;
        }
        let marker = buffer[offset + 1]!;
        while (marker === 0xff) {
            offset += 1;
            marker = buffer[offset + 1]!;
        }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
            offset += 2;
            continue;
        }
        if (offset + 3 >= buffer.length) break;
        const length = buffer.readUInt16BE(offset + 2);
        if (length < 2) return null;
        if ((marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)) {
            if (offset + 8 >= buffer.length) return null;
            const height = buffer.readUInt16BE(offset + 5);
            const width = buffer.readUInt16BE(offset + 7);
            if (width <= 0 || height <= 0) return null;
            return { width, height };
        }
        offset += 2 + length;
    }
    return null;
}

function webpDimensions(buffer: Buffer): { width: number; height: number } | null {
    if (buffer.length < 30) return null;
    const chunk = buffer.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buffer.length >= 30) {
        const width = 1 + buffer.readUIntLE(24, 3);
        const height = 1 + buffer.readUIntLE(27, 3);
        return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8 " && buffer.length >= 30) {
        if (buffer[23] !== 0x9d || buffer[24] !== 0x01 || buffer[25] !== 0x2a) return null;
        const width = buffer.readUInt16LE(26) & 0x3fff;
        const height = buffer.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8L" && buffer.length >= 25) {
        if (buffer[20] !== 0x2f) return null;
        const bits = buffer.readUInt32LE(21);
        const width = 1 + (bits & 0x3fff);
        const height = 1 + ((bits >>> 14) & 0x3fff);
        return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
}

export function inspectMediaBytes(bytes: Uint8Array, limits: MediaLimits): InspectedMedia {
    const mimeType = detectMime(bytes);
    if (!mimeType) return { ok: false, code: "unsupported_type" };
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (mimeType === "application/pdf") {
        if (buffer.length > limits.documentBytes) return { ok: false, code: "too_large" };
        const latin = buffer.toString("latin1");
        if (/\/Encrypt\b/.test(latin)) return { ok: false, code: "encrypted_content" };
        if (/\/(JavaScript|JS|Launch|EmbeddedFile|RichMedia|OpenAction)\b/.test(latin)) {
            return { ok: false, code: "unsafe_content" };
        }
        const matches = latin.match(/\/Type\s*\/Page(?![sA-Za-z])/g);
        const pages = matches ? matches.length : 0;
        if (pages < 1) return { ok: false, code: "invalid_pdf" };
        if (pages > limits.maxPages) return { ok: false, code: "too_many_pages" };
        return { ok: true, kind: "document", mimeType, width: null, height: null, pages };
    }
    if (buffer.length > limits.imageBytes) return { ok: false, code: "too_large" };
    let dimensions: { width: number; height: number } | null = null;
    if (mimeType === "image/png") dimensions = pngDimensions(buffer);
    else if (mimeType === "image/jpeg") dimensions = jpegDimensions(buffer);
    else dimensions = webpDimensions(buffer);
    if (!dimensions) return { ok: false, code: "invalid_image" };
    const pixels = dimensions.width * dimensions.height;
    if (!Number.isFinite(pixels) || pixels <= 0) return { ok: false, code: "invalid_image" };
    if (pixels > limits.maxPixels) return { ok: false, code: "too_many_pixels" };
    return {
        ok: true,
        kind: "image",
        mimeType,
        width: dimensions.width,
        height: dimensions.height,
        pages: null,
    };
}

export async function downloadMediaSource(input: {
    url: string;
    expectedKind: "image" | "file" | "auto";
    resolveHost: (hostname: string) => Promise<string[]>;
    fetchImpl: typeof fetch;
    limits: MediaLimits;
}): Promise<MediaDownloadResult> {
    const { limits } = input;
    const deadline = Date.now() + limits.timeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), limits.timeoutMs);
    timer.unref?.();
    try {
        let current = await validateMediaUrl(input.url, input.resolveHost);
        if (!current.ok) return current;
        let response: Response | null = null;
        for (let redirect = 0; redirect <= limits.maxRedirects; redirect += 1) {
            if (controller.signal.aborted || Date.now() > deadline) return { ok: false, code: "download_timeout" };
            let next: Response | null = null;
            try {
                const remaining = Math.max(1, deadline - Date.now());
                const merged = AbortSignal.any([controller.signal, AbortSignal.timeout(remaining)]);
                next = await input.fetchImpl(current.url.toString(), {
                    method: "GET",
                    redirect: "manual",
                    signal: merged,
                    headers: { accept: "image/jpeg,image/png,image/webp,application/pdf,*/*;q=0.1" },
                });
            } catch (error) {
                if (controller.signal.aborted || (error instanceof Error && /abort|timeout/i.test(error.message))) {
                    return { ok: false, code: "download_timeout" };
                }
                return { ok: false, code: "source_unavailable" };
            }
            if (next.status >= 300 && next.status < 400) {
                const location = next.headers.get("location");
                if (!location || redirect === limits.maxRedirects) {
                    return { ok: false, code: redirect === limits.maxRedirects ? "too_many_redirects" : "unsafe_redirect" };
                }
                let resolved: string;
                try {
                    resolved = new URL(location, current.url).toString();
                } catch {
                    return { ok: false, code: "unsafe_redirect" };
                }
                const validated = await validateMediaUrl(resolved, input.resolveHost);
                if (!validated.ok) return { ok: false, code: validated.code };
                current = validated;
                continue;
            }
            response = next;
            break;
        }
        if (!response) return { ok: false, code: "too_many_redirects" };
        if (!response.ok) {
            if ([401, 403, 404, 410].includes(response.status)) return { ok: false, code: "expired_link" };
            if (response.status === 408 || response.status === 429 || response.status >= 500) {
                return { ok: false, code: "source_unavailable" };
            }
            return { ok: false, code: "source_rejected" };
        }
        const maxBytes = Math.max(limits.imageBytes, limits.documentBytes);
        const declared = response.headers.get("content-length");
        let declaredLength: number | null = null;
        if (declared !== null && declared.trim().length > 0) {
            const parsed = Number(declared);
            if (Number.isFinite(parsed) && parsed >= 0) {
                declaredLength = parsed;
                if (parsed > maxBytes) return { ok: false, code: "too_large" };
            }
        }
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
            if (response.body && typeof response.body.getReader === "function") {
                const reader = response.body.getReader();
                while (true) {
                    if (controller.signal.aborted || Date.now() > deadline) {
                        await reader.cancel().catch(() => undefined);
                        return { ok: false, code: "download_timeout" };
                    }
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value) continue;
                    total += value.byteLength;
                    if (total > maxBytes) {
                        await reader.cancel().catch(() => undefined);
                        return { ok: false, code: "too_large" };
                    }
                    chunks.push(value);
                }
            } else {
                const buffer = new Uint8Array(await response.arrayBuffer());
                total = buffer.byteLength;
                if (total > maxBytes) return { ok: false, code: "too_large" };
                chunks.push(buffer);
            }
        } catch (error) {
            if (controller.signal.aborted || (error instanceof Error && /abort|timeout/i.test(error.message))) {
                return { ok: false, code: "download_timeout" };
            }
            return { ok: false, code: "incomplete_download" };
        }
        if (declaredLength !== null && total !== declaredLength) return { ok: false, code: "incomplete_download" };
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        const inspected = inspectMediaBytes(bytes, limits);
        if (!inspected.ok) {
            if (inspected.code === "unsupported_type") {
                const rawType = response.headers.get("content-type");
                const contentType = rawType ? rawType.split(";")[0]!.trim().toLowerCase().slice(0, 64) || null : null;
                const rawEncoding = response.headers.get("content-encoding");
                const contentEncoding = rawEncoding ? rawEncoding.trim().toLowerCase().slice(0, 32) || null : null;
                const magicHex = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 12)).toString("hex");
                return {
                    ok: false,
                    code: inspected.code,
                    diagnostics: {
                        httpStatus: response.status,
                        contentType,
                        ...(contentEncoding ? { contentEncoding } : {}),
                        byteLength: bytes.byteLength,
                        magicHex,
                    },
                };
            }
            return inspected;
        }
        if (input.expectedKind === "image" && inspected.kind !== "image") {
            return { ok: false, code: "type_mismatch" };
        }
        const actualLimit = mediaLimitFor(inspected.kind, limits);
        if (bytes.byteLength > actualLimit) return { ok: false, code: "too_large" };
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const fileName = sanitizeMediaFileName(undefined, inspected.kind, inspected.mimeType);
        return {
            ok: true,
            kind: inspected.kind,
            mimeType: inspected.mimeType,
            fileName,
            bytes,
            width: inspected.width,
            height: inspected.height,
            pages: inspected.pages,
            sha256,
        };
    } finally {
        clearTimeout(timer);
    }
}

export class MediaVault {
    private readonly native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">;
    private readonly mediaDir: string;
    private keyPromise: Promise<Buffer> | null = null;

    constructor(native: Pick<EnconvoNativeApi, "KV" | "EncryptUtils">, dataDir: string) {
        this.native = native;
        this.mediaDir = path.join(dataDir, "state", "media");
    }

    private async loadKey(): Promise<Buffer> {
        const keyName = `${PLUGIN_ID}:media_key`;
        const stored = await this.native.KV.get(keyName, null);
        if (typeof stored === "string" && stored.length > 0) {
            const plain = String(await this.native.EncryptUtils.decrypt(stored));
            const key = Buffer.from(plain, "base64");
            if (key.length === 32) return key;
            throw new Error("media_key_unreadable");
        }
        const key = randomBytes(32);
        const sealed = String(await this.native.EncryptUtils.encrypt(key.toString("base64")));
        await this.native.KV.set(keyName, sealed);
        const readBack = await this.native.KV.get(keyName, null);
        if (readBack !== sealed) throw new Error("media_key_save_failed");
        return key;
    }

    private key(): Promise<Buffer> {
        if (!this.keyPromise) {
            this.keyPromise = this.loadKey().catch((error) => {
                this.keyPromise = null;
                throw error;
            });
        }
        return this.keyPromise;
    }

    async encryptText(text: string): Promise<string> {
        const key = await this.key();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([cipher.update(Buffer.from(text, "utf8")), cipher.final()]);
        const tag = cipher.getAuthTag();
        return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
    }

    async decryptText(payload: string): Promise<string> {
        const [version, ivRaw, tagRaw, dataRaw] = payload.split(".");
        if (version !== "v1" || !ivRaw || !tagRaw || !dataRaw) throw new Error("media_cipher_invalid");
        const key = await this.key();
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivRaw, "base64url"));
        decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
        const decrypted = Buffer.concat([
            decipher.update(Buffer.from(dataRaw, "base64url")),
            decipher.final(),
        ]);
        return decrypted.toString("utf8");
    }

    async encryptBytes(bytes: Uint8Array): Promise<Buffer> {
        const key = await this.key();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([cipher.update(Buffer.from(bytes)), cipher.final()]);
        const tag = cipher.getAuthTag();
        return Buffer.concat([iv, tag, encrypted]);
    }

    async decryptBytes(payload: Uint8Array): Promise<Buffer> {
        const buffer = Buffer.from(payload);
        if (buffer.length < 28) throw new Error("media_cipher_invalid");
        const key = await this.key();
        const iv = buffer.subarray(0, 12);
        const tag = buffer.subarray(12, 28);
        const data = buffer.subarray(28);
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(data), decipher.final()]);
    }

    async writeBytes(bytes: Uint8Array): Promise<string> {
        fs.mkdirSync(this.mediaDir, { recursive: true, mode: 0o700 });
        try {
            fs.chmodSync(this.mediaDir, 0o700);
        } catch {
            void 0;
        }
        const opaqueName = `${randomBytes(16).toString("hex")}.enc`;
        const sealed = await this.encryptBytes(bytes);
        const fullPath = path.join(this.mediaDir, opaqueName);
        fs.writeFileSync(fullPath, sealed, { mode: 0o600 });
        try {
            fs.chmodSync(fullPath, 0o600);
        } catch {
            void 0;
        }
        return opaqueName;
    }

    async readBytes(opaqueName: string): Promise<Buffer> {
        if (!/^[0-9a-f]{32}\.enc$/.test(opaqueName)) throw new Error("media_reference_invalid");
        const fullPath = path.join(this.mediaDir, opaqueName);
        const sealed = fs.readFileSync(fullPath);
        return this.decryptBytes(sealed);
    }

    deleteFile(opaqueName: string): void {
        if (!/^[0-9a-f]{32}\.enc$/.test(opaqueName)) return;
        const fullPath = path.join(this.mediaDir, opaqueName);
        try {
            fs.rmSync(fullPath, { force: true });
        } catch {
            void 0;
        }
    }
}

export async function interpretBounded(
    interpreter: MediaInterpreter | null,
    input: MediaInterpreterInput,
): Promise<{ ok: true; value: MediaInterpretation } | { ok: false; code: string }> {
    if (!interpreter) return { ok: true, value: { readable: false, reason: "interpreter_unavailable" } };
    let timer: NodeJS.Timeout | null = null;
    try {
        const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("media_interpret_timeout")), input.limits.timeoutMs);
            timer.unref?.();
        });
        const result = await Promise.race([interpreter.interpret(input), timeout]);
        if (!result || typeof result !== "object") return { ok: true, value: { readable: false, reason: "invalid_result" } };
        const maxItem = Math.max(1, input.limits.maxExtractCharsPerItem);
        if (Array.isArray(result.pages)) {
            const pages = result.pages.slice(0, input.limits.maxPages).map((page, index) => {
                const number = typeof page.page === "number" && page.page > 0 ? page.page : index + 1;
                const text = typeof page.text === "string" ? page.text.slice(0, maxItem) : undefined;
                return { page: number, readable: page.readable === true && typeof text === "string" && text.length > 0, ...(text !== undefined ? { text } : {}) };
            });
            return {
                ok: true,
                value: {
                    readable: result.readable === true || pages.some((page) => page.readable),
                    pages,
                    ...(typeof result.text === "string" ? { text: result.text.slice(0, input.limits.maxExtractChars) } : {}),
                    ...(typeof result.reason === "string" ? { reason: result.reason.slice(0, 120) } : {}),
                },
            };
        }
        const text = typeof result.text === "string" ? result.text.slice(0, input.limits.maxExtractCharsPerItem) : undefined;
        return {
            ok: true,
            value: {
                readable: result.readable === true && typeof text === "string" && text.length > 0,
                ...(text !== undefined ? { text } : {}),
                ...(typeof result.reason === "string" ? { reason: result.reason.slice(0, 120) } : {}),
            },
        };
    } catch {
        return { ok: false, code: "media_interpret_failed" };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

export function formatInterpretationForTurn(
    attachment: { fileName: string; kind: MediaKind },
    value: MediaInterpretation,
    maxChars: number,
): { text: string; disclosedUnreadable: boolean } {
    const lines: string[] = [];
    let remaining = maxChars;
    let unreadable = false;
    const append = (line: string): void => {
        if (remaining <= 0) return;
        const clipped = line.length > remaining ? line.slice(0, remaining) : line;
        lines.push(clipped);
        remaining -= clipped.length;
    };
    if (Array.isArray(value.pages) && value.pages.length > 0) {
        for (const page of value.pages) {
            if (!page.readable || !page.text) {
                unreadable = true;
                append(`[${attachment.kind} ${attachment.fileName} page ${page.page} unreadable]`);
            } else {
                append(`[${attachment.kind} ${attachment.fileName} page ${page.page}] ${page.text}`);
            }
        }
    } else if (value.readable && value.text) {
        append(`[${attachment.kind} ${attachment.fileName}] ${value.text}`);
    } else {
        unreadable = true;
        append(`[${attachment.kind} ${attachment.fileName} unreadable]`);
    }
    if (remaining < 0) unreadable = true;
    return { text: lines.join("\n"), disclosedUnreadable: unreadable };
}
