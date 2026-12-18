/**
 * Plugin identifier compiled into this build.
 *
 * Production builds (including `main`, CI, and GitHub releases) always keep
 * `"zalo_bot"`. Tagged local builds created by `scripts/build-plugin.mjs`
 * (for example `ZALO_BOT_PLUGIN_TAG=dev`) rewrite this file inside a temporary
 * staging directory to `"zalo_bot_<tag>"` so code, routes, KV keys,
 * preferences, runtime slots, and `.support/` directories stay isolated from
 * production on the same machine.
 */
export const PLUGIN_ID = "zalo_bot";
