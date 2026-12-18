import { EnconvoResponse, type RequestOptions } from "@enconvo/api";
import { runWorkerCompatibilityCheck } from "./compatibility/enconvo-runtime.ts";

/**
 * The Check Host Compatibility command. Accepts the same JSON fields as the
 * `zalo_bot/compatibility` Local API route, either directly in the request
 * options or as a JSON object / action word in `input_text`.
 */
export default async function main(request: Request) {
    const options = ((await request.json().catch(() => ({}))) as RequestOptions & Record<string, unknown>) ?? {};
    let input: unknown = options;
    const inputText = typeof options.input_text === "string" ? options.input_text.trim() : "";
    if (inputText) {
        try {
            input = JSON.parse(inputText);
        } catch {
            if (inputText === "auto" || inputText === "start" || inputText === "resume" || inputText === "status") {
                input = { action: inputText };
            }
        }
    }
    const envelope = await runWorkerCompatibilityCheck(input);
    return EnconvoResponse.text(envelope.formatted);
}
