# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
