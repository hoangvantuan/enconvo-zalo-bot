import { runWorkerCompatibilityCheck } from "../compatibility/enconvo-runtime.ts";

/**
 * Runs the Enconvo host compatibility check for the Zalo Bot and returns a
 * redacted pass, blocked or awaiting-resume report. Use action "start" with an
 * explicitly confirmed isolated test Project to create the first synthetic
 * turn, "resume" after a worker restart to continue the same session, "status"
 * to read saved evidence, or "auto" to resume or recheck after an upgrade.
 * Memory read and write both default to false; write stays off.
 * Read enabled requires Project-only memory_scope=none; shared or unclear scope blocks.
 *
 * @param {Request} request - Request object, body is {@link CompatibilityParams}
 */
interface CompatibilityParams {
    /** Action to run. @default "auto" */
    action?: "auto" | "start" | "resume" | "status";
    /** Optional nested target object; otherwise use the flat fields below. */
    target?: Record<string, unknown>;
    /** Expected Workspace id; omitted resolves the current Workspace only. */
    workspaceId?: string;
    /** Explicit Project id of the isolated synthetic test Project. */
    projectId?: string;
    /** Agent command key in <extension>|<command> form. */
    agentKey?: string;
    /** Operator confirmation that the Project is an isolated test Project. @default false */
    isolatedTestProject?: boolean;
    /** Requested Memory read access. @default false */
    memoryRead?: boolean;
    /** Requested Memory write access; must stay false. @default false */
    memoryWrite?: boolean;
    /** Optional model label recorded for reproducibility. */
    model?: string;
}

export default async function main(request: Request) {
    try {
        const params = (await request.json().catch(() => ({}))) as CompatibilityParams;
        const envelope = await runWorkerCompatibilityCheck(params);
        return Response.json(envelope);
    } catch (error) {
        return Response.json(
            {
                error: "compatibility_check_failed",
                message: "The compatibility check failed closed; activation stays blocked.",
                detail: error instanceof Error ? error.name : "unknown",
            },
            { status: 500 },
        );
    }
}
