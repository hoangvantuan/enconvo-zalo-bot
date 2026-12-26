# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.1] - 2026-12-26

### Fixed

- Zalo now gets only the final answer of a turn: what the Agent says between tool calls is no longer sent, and the Agent is told on every message that its reply is read in a Zalo chat, possibly by students: say only the result, ask briefly when someone must decide, state plainly what failed, and leave out progress and status report blocks. When the final reply cannot be identified in the chat's history, Zalo gets a short notice instead and the reply stays readable in Enconvo; the task is not run again.

## [0.3.0] - 2026-12-23

### Added

- Proactive messages: the public routes `zalo_bot/send` and `zalo_bot/conversations` let any Enconvo session, Agent or scheduled task send Markdown text, an image or a file to the Bot owner or to a labelled Known Group, without a Binding (ADR 0008, #39).
- `/name <label>` in a Group sets that Group's label for Proactive messages.
- Operator action `webhook/test` asks Zalo to call the webhook now and reports its `outcome` and `hint`, for webhook troubleshooting (#43).
- Zalo shows "typing" in the private chat or Group while the Agent answers (`sendChatAction`, repeated every 4 s). A refused status is logged once and never blocks the answer (#42).
- Link messages reach the Agent as text: the owner's caption, the page title and the URL (#45).
- A voice message now gets a reply asking the owner to type instead; before, the bot stayed silent. Voice transcription is not available yet (#44).

### Fixed

- `/status` in a Group now replies in that Group instead of being withheld as `owner_changed`.
- `/status`, `/new` and `/name` now work in a Group when the text starts with the bot mention (`@Bot /status`), which is how Zalo delivers Group messages. Before, they went to the Agent as normal text.
- Webhook mode now passes an image caption to the Agent, as polling already did.
- `zalo_bot/confirm_owner` answers `409 confirmation_unavailable` when Enconvo could not show the dialog (headless Enconvo with no browser tab open), instead of reporting it as the owner's cancel (#41).

## [0.2.1] - 2026-12-23

### Fixed

- Polling no longer stops after a plugin update or reinstall: the replacement runtime restores polling the operator left running, as startup does (#35).

## [0.2.0] - 2026-12-23

### Added

- Group chats: the bot answers its verified owner in any Group it belongs to, when the owner mentions it or replies to it. Other members are ignored before downloads or Agent calls. Each Group has its own session (ADR 0007).
- Standard sessions: a verified chat without a Project Binding uses an ordinary Enconvo session for the bot's Agent.
- Bot settings can add, edit, enable and disable bots and select one Agent per bot; several bots may share one Agent while Projects, sessions and permission checks stay per conversation.
- **Apply** button in **Apply Zalo Bot Settings**, backed by the private route `zalo_bot/apply_bot_settings`, so saved settings can be applied from Enconvo web.
- Side-by-side dev builds with an isolated plugin ID via `ZALO_BOT_PLUGIN_TAG` (`npm run build:dev`).

### Changed

- Project conversations honour the Agent's native Enconvo Memory settings instead of plugin-specific Memory limits.
- Changing a Binding or a bot's Agent starts a fresh session and retires pending work for that chat.
- Groups need no per-Group enabling and no whole-Group source clearance; to stop the bot in a Group, remove it from the Group.

### Fixed

- Group events from the owner were rejected because real Zalo payloads carry no mention field.
- The webhook validator dropped events whose undocumented `reply_to_message` field had an unexpected shape.

## [0.1.1] - 2026-12-18

### Added

- Automated GitHub Actions release workflow (`.github/workflows/release.yml`) that verifies, builds, validates, packs `zalo_bot-<version>.zip`, publishes the prebuilt plugin to orphan branch `dist`, and creates a GitHub Release when `package.json` version is bumped on `main`.

### Changed

- Updated `README.md` to recommend installing from `hoangvantuan/enconvo-zalo-bot@dist` (no Node.js or build required) and updating via Enconvo **Updates** or `enconvo plugin update zalo_bot`.
- Narrowed `CI` workflow to pull requests targeting `main` (plus manual dispatch) to avoid duplicate runs alongside `Build and release`.

## [0.1.0] - 2026-12-18

### Added

- Host compatibility check command and route (`zalo_bot/compatibility`) verifying Workspace, Project, Agent, Memory controls, and session resume across restarts.
- Encrypted bot token storage with `getMe` verification, sealed per-bot guards, and multi-bot isolation keyed by verified bot ID.
- Private owner pairing with single-use codes and explicit native confirmation (`zalo_bot/confirm_owner` or `pairing/confirm`).
- Long-polling intake with startup restore (`zalo_bot/on_api_server_started`), single-listener lease protection, and webhook conflict detection.
- Authenticated HTTPS webhook receiver (`zalo_bot/webhook`) with `X-Bot-Api-Secret-Token` validation and safe mode switching (implemented and tested against local doubles; public ingress not yet verified live).
- Durable SQLite inbox/outbox for private 1:1 conversations with `(botId, message_id)` deduplication, ordered 2,000-character Unicode-safe reply chunking, transient retry backoff, and operator delivery reconciliation (`delivery/list`, `delivery/reconcile`, `maintenance/pause`, `maintenance/resume`).
- Inbound media handling for PNG, JPEG, WebP (up to 10 MB / 25 MP) and PDF (up to 50 MB / 100 pages) with caption support, 7-day default retention, `/new` revocation, and bounded retry with redacted diagnostics for transient Zalo upload readiness responses (such as HTTP 202).
- Native Zalo Markdown formatting (`parse_mode: "markdown"`) on outgoing replies with automatic plain-text fallback on format rejection.
- Private chat slash commands `/status` (read-only status) and `/new` (starts a fresh host session while holding older queued work).
- Bundled Enconvo Agent skill (`skills/zalo_bot/SKILL.md`), MIT license, user-facing README, security policy, contributing guide, issue/PR templates, and GitHub Actions CI workflow.
