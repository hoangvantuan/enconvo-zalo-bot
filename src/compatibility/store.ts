import fs from "node:fs/promises";
import path from "node:path";
import type { CompatibilityStateStore, PersistedCompatibilityState } from "./types.ts";

/** File-backed checkpoint so the check can resume after the plugin worker restarts. */
export class FileCompatibilityStateStore implements CompatibilityStateStore {
    filePath: string;

    constructor(filePath: string) {
        this.filePath = filePath;
    }

    async load(): Promise<PersistedCompatibilityState | null> {
        try {
            const text = await fs.readFile(this.filePath, "utf8");
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1) return null;
            return parsed as PersistedCompatibilityState;
        } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
            throw error;
        }
    }

    async save(state: PersistedCompatibilityState): Promise<void> {
        await fs.mkdir(path.dirname(this.filePath), { recursive: true });
        const temporary = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
        await fs.writeFile(temporary, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
        await fs.rename(temporary, this.filePath);
    }
}
