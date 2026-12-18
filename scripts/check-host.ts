import os from "node:os";
import path from "node:path";
import { createHttpHostClient } from "../src/compatibility/host.ts";
import { executeCompatibilityRequest } from "../src/compatibility/runner.ts";
import { PLUGIN_VERSION } from "../src/compatibility/version.ts";

function usage(): string {
    return [
        "Usage: node scripts/check-host.ts [options]",
        "",
        "Runs the same compatibility check as the plugin route, directly over Enconvo's Local API.",
        "",
        "Options:",
        "  --action <auto|start|resume|status>   Action to run (default: auto)",
        "  --target-json <json>                  Full target object as JSON",
        "  --workspace-id <id>                   Expected Workspace id (default: current only)",
        "  --project-id <id>                     Explicit isolated test Project id",
        "  --agent-key <ext|cmd>                 Agent command key",
        "  --isolated-test-project               Confirm the Project is an isolated test Project",
        "  --memory-read[=<bool>]                Requested Memory read access; read=true requires memory_scope=none (default: false)",
        "  --memory-write[=<bool>]               Requested Memory write access (must stay false)",
        "  --model <label>                       Model label recorded for reproducibility",
        "  --host-url <url>                      Local API base URL (default: http://127.0.0.1:54535)",
        "  --host-version <version>              Host version evidence; defaults to ENCONVO_HOST_VERSION",
        "  --plugin-version <version>            Plugin version evidence (default: package version)",
        "  --state-file <path>                   Check checkpoint file",
        "  --format <text|json>                  Output format (default: text)",
        "  --help                                Show this help",
    ].join("\n");
}

function readFlags(argv: string[]): Map<string, string | true> {
    const flags = new Map<string, string | true>();
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index]!;
        if (!arg.startsWith("--")) continue;
        const withoutPrefix = arg.slice(2);
        const equals = withoutPrefix.indexOf("=");
        if (equals >= 0) {
            flags.set(withoutPrefix.slice(0, equals), withoutPrefix.slice(equals + 1));
            continue;
        }
        const next = argv[index + 1];
        if (next !== undefined && !next.startsWith("--")) {
            flags.set(withoutPrefix, next);
            index += 1;
        } else {
            flags.set(withoutPrefix, true);
        }
    }
    return flags;
}

function stringFlag(flags: Map<string, string | true>, name: string): string | undefined {
    const value = flags.get(name);
    return typeof value === "string" ? value : undefined;
}

async function main(): Promise<void> {
    const flags = readFlags(process.argv.slice(2));
    if (flags.has("help")) {
        console.log(usage());
        return;
    }

    const action = stringFlag(flags, "action") ?? "auto";
    const input: Record<string, unknown> = { action };
    const targetJson = stringFlag(flags, "target-json");
    if (targetJson) {
        try {
            input.target = JSON.parse(targetJson);
        } catch {
            console.error("Invalid --target-json: expected a JSON object.");
            process.exitCode = 2;
            return;
        }
    } else {
        const flatFields: Array<[string, string]> = [
            ["workspaceId", "workspace-id"],
            ["projectId", "project-id"],
            ["agentKey", "agent-key"],
            ["model", "model"],
        ];
        for (const [field, flag] of flatFields) {
            const value = stringFlag(flags, flag);
            if (value !== undefined) input[field] = value;
        }
        if (flags.has("isolated-test-project")) {
            const value = flags.get("isolated-test-project");
            input.isolatedTestProject = value === true || value === "true";
        }
        if (flags.has("memory-read")) {
            const value = flags.get("memory-read");
            input.memoryRead = value === true || value === "true";
        }
        if (flags.has("memory-write")) {
            const value = flags.get("memory-write");
            input.memoryWrite = value === true || value === "true";
        }
    }

    const defaultStateRoot = process.env.XDG_STATE_HOME ?? path.join(os.homedir(), ".local", "state");
    const stateFilePath =
        stringFlag(flags, "state-file") ??
        process.env.ZALO_BOT_COMPAT_STATE ??
        path.join(defaultStateRoot, "zalo_bot", "compatibility-state.json");
    const envelope = await executeCompatibilityRequest(input, {
        host: createHttpHostClient(stringFlag(flags, "host-url") ?? process.env.ENCONVO_LOCAL_API ?? "http://127.0.0.1:54535"),
        hostVersion: stringFlag(flags, "host-version") ?? process.env.ENCONVO_HOST_VERSION ?? "unknown",
        pluginVersion: stringFlag(flags, "plugin-version") ?? PLUGIN_VERSION,
        stateFilePath,
    });

    if (stringFlag(flags, "format") === "json") {
        console.log(JSON.stringify(envelope, null, 2));
    } else {
        console.log(envelope.formatted);
    }
}

main().catch((error) => {
    console.error("Compatibility check failed closed:", error instanceof Error ? error.name : "unknown");
    process.exitCode = 1;
});
