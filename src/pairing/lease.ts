import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Single-listener lease shared by every app instance using the same data directory.
 * A stale lease left by a dead process is removed; a live owner remains a conflict.
 */
export class ListenerLease {
    private readonly filePath: string;
    private readonly instanceId = randomUUID();
    private held = false;

    constructor(filePath: string) {
        this.filePath = filePath;
    }

    async acquire(): Promise<boolean> {
        if (this.held) return true;
        await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
        for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
                const handle = await fs.promises.open(this.filePath, "wx", 0o600);
                try {
                    await handle.writeFile(JSON.stringify({ pid: process.pid, instanceId: this.instanceId, startedAt: Date.now() }));
                } finally {
                    await handle.close();
                }
                this.held = true;
                return true;
            } catch (error) {
                if (!isCode(error, "EEXIST")) throw error;
                const owner = await this.readOwner();
                if (owner && isProcessAlive(owner.pid)) return false;
                await fs.promises.rm(this.filePath, { force: true }).catch(() => {});
            }
        }
        return false;
    }

    async release(): Promise<void> {
        if (!this.held) return;
        this.held = false;
        const owner = await this.readOwner();
        if (owner && owner.instanceId === this.instanceId) {
            await fs.promises.rm(this.filePath, { force: true }).catch(() => {});
        }
    }

    private async readOwner(): Promise<{ pid: number; instanceId: string } | null> {
        try {
            const raw = JSON.parse(await fs.promises.readFile(this.filePath, "utf8")) as { pid?: unknown; instanceId?: unknown };
            if (typeof raw.pid !== "number" || typeof raw.instanceId !== "string") return null;
            return { pid: raw.pid, instanceId: raw.instanceId };
        } catch {
            return null;
        }
    }
}

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return !isCode(error, "ESRCH");
    }
}

function isCode(error: unknown, code: string): boolean {
    return typeof error === "object" && error !== null && (error as { code?: string }).code === code;
}
