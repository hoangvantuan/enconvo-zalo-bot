# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

## Reporting a vulnerability

Do not open a public GitHub issue for security vulnerabilities.

Instead, report suspected vulnerabilities privately using GitHub Security Advisories for this repository:

`https://github.com/hoangvantuan/enconvo-zalo-bot/security/advisories/new`

Include:

- A clear description of the issue and its potential impact.
- Reproduction steps or a minimal proof of concept.
- The plugin version, Enconvo version, and operating system.
- Any suggested fix or mitigation, if known.

Never include real bot tokens, webhook secrets, private chat IDs, or real user message content in a report.

## Security model summary

- **Credentials:** Bot tokens and generated webhook secrets are stored encrypted through Enconvo's native storage with a sealed per-bot guard. They are never returned by status routes or written to logs.
- **Explicit owner pairing:** Inbound messages are ignored until a private chat completes the single-use pairing code and the operator explicitly confirms the pending owner.
- **Private operator surface:** `zalo_bot/operator`, `zalo_bot/confirm_owner`, `zalo_bot/compatibility`, and lifecycle routes are loopback-only Enconvo Local API routes and must not be exposed to the public internet. Only `zalo_bot/webhook` (authenticated with `X-Bot-Api-Secret-Token`) is designed to sit behind a reverse proxy or tunnel when using webhook mode.
- **Isolation:** Each conversation binds explicitly to one Enconvo Project and Agent. Missing or ambiguous evidence blocks execution instead of falling back to the Personal Workspace.
