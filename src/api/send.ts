import { proactiveJson, readProactiveParams } from "../plugin/proactive-route.ts";
import { getZaloBotPluginRuntime } from "../plugin/runtime.ts";

/** Body for `zalo_bot/send`. */
interface SendParams {
    /** "owner" or a Group label from `zalo_bot/conversations`. Raw chat ids are not accepted. */
    to?: string;
    /** Markdown text, sent with `parse_mode: markdown`; above 2000 characters it is split into several messages. */
    text?: string;
    /** Absolute local path of a JPEG, PNG or WebP image (at most 10 MB). */
    image?: string;
    /** Absolute local path of a file Zalo accepts (pdf, doc(x), xls(x), ppt(x), odt, ods, odp, rtf, txt, csv, zip, rar, 7z, gz, png, jpg, gif, webp, mp3, m4a, aac, wav, mp4, mov; at most 50 MB). */
    file?: string;
    /** Verified Zalo bot id; required when more than one bot is configured. */
    botId?: string;
    /** Id of an earlier send that answered pending; give it without `to` to check its state. */
    id?: string;
}

/**
 * Sends ONE Proactive message from any Enconvo session, Agent or scheduled
 * task to Zalo, without a Binding: `to` is "owner" (the Bot owner's private
 * chat) or a Group label listed by `zalo_bot/conversations`. The message is
 * Markdown `text`, optionally with one `image` or one `file` given as a local
 * path. Zalo has no mention field, so `@name` stays plain text. Waits about
 * 15 s for Zalo: answers `{sent: true, id, to, parts}`, or
 * `{sent: false, pending: true, id, note}` when Zalo has not confirmed yet or
 * the bot is in a Maintenance pause (call again with only `id` to check). A
 * refused request answers `sent: false` with a `note` and sends nothing; a
 * Zalo failure answers `sent: false` with an `error`. If Zalo refuses a Group
 * (HTTP 410/422) the Group is forgotten and nothing is resent. Every message
 * counts against the bot's monthly Zalo quota.
 *
 * @param {Request} request - Request object, body is {@link SendParams}
 */
export default async function main(request: Request): Promise<Response> {
    const params = await readProactiveParams(request);
    if (params instanceof Response) return params;
    try {
        const runtime = await getZaloBotPluginRuntime();
        return await runtime.handleProactiveRequest("send", params as SendParams as Record<string, unknown>);
    } catch {
        return proactiveJson(503, { error: "zalo_bot_unavailable", note: "The Zalo Bot plugin is not ready." });
    }
}
