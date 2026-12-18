import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

// Node exposes these builtins only under the `node:` prefix. `enconvo plugin build`
// strips that prefix from static imports, so a static import becomes
// `require("sqlite")` in the bundle and the route fails to load on the host.
// Load them at runtime with `process.getBuiltinModule("node:…")` instead.
const PREFIX_ONLY_BUILTINS = ["node:sqlite", "node:sea", "node:test", "node:test/reporters"];

function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return entry.name.endsWith(".ts") ? [full] : [];
    });
}

test("plugin sources never statically import prefix-only Node builtins", () => {
    const srcDir = path.join(import.meta.dirname, "..", "src");
    const offenders: string[] = [];
    for (const file of sourceFiles(srcDir)) {
        const lines = fs.readFileSync(file, "utf8").split("\n");
        lines.forEach((line, index) => {
            if (/^\s*import\s+type\b/.test(line)) return;
            for (const builtin of PREFIX_ONLY_BUILTINS) {
                const quoted = new RegExp(`(from|import|require\\()\\s*["']${builtin}["']`);
                if (quoted.test(line)) {
                    offenders.push(`${path.relative(srcDir, file)}:${index + 1} ${builtin}`);
                }
            }
        });
    }
    assert.deepEqual(offenders, []);
});
