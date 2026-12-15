import { FileCompatibilityStateStore } from "./store.ts";
import {
    formatCompatibilityReport,
    isActivationAllowed,
    runCompatibilityCheck,
} from "./index.ts";
import { parseCompatibilityInput } from "./request.ts";
import type { CompatibilityReport, HostClient } from "./types.ts";

export interface CompatibilityRunnerDeps {
    host: HostClient;
    hostVersion: string;
    pluginVersion: string;
    stateFilePath: string;
    now?: () => string;
    createId?: () => string;
    createNonce?: () => string;
}

export interface CompatibilityEnvelope {
    report: CompatibilityReport;
    formatted: string;
    activation: { allowed: true } | { allowed: false; reason: string };
}

/** Shared entrypoint for the plugin command, Local API route and CLI script. */
export async function executeCompatibilityRequest(
    input: unknown,
    deps: CompatibilityRunnerDeps,
): Promise<CompatibilityEnvelope> {
    const request = parseCompatibilityInput(input);
    const store = new FileCompatibilityStateStore(deps.stateFilePath);
    const report = await runCompatibilityCheck(
        {
            host: deps.host,
            store,
            hostVersion: deps.hostVersion,
            pluginVersion: deps.pluginVersion,
            now: deps.now,
            createId: deps.createId,
            createNonce: deps.createNonce,
        },
        request,
    );
    return {
        report,
        formatted: formatCompatibilityReport(report),
        activation: isActivationAllowed(report, {
            hostVersion: deps.hostVersion,
            pluginVersion: deps.pluginVersion,
        }),
    };
}
