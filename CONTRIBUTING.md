# Contributing

Contributions are welcome. Keep changes small, focused, and verified before opening a pull request.

## Prerequisites

- Node.js `>= 22.18.0` (Node 24 recommended; tests rely on built-in `node:sqlite` and native TypeScript execution).
- npm `>= 10`.
- Enconvo desktop app (optional for unit/integration tests; required for live host verification).

## Development workflow

1. Fork or branch from `main`.
2. Install dependencies:

   ```sh
   npm install
   ```

3. Make your changes and add or update tests.
4. Run checks:

   ```sh
   npm run typecheck
   npm test
   npm run validate
   ```

5. To verify the build without overwriting your production `zalo_bot` installation, run `npm run build:check` (scratch `HOME`) or install a separate dev copy side-by-side with `npm run build:dev` (`ZALO_BOT_PLUGIN_TAG=dev` → `zalo_bot_dev`, using a separate Zalo test bot).

## Safety rules

- Never commit bot tokens, webhook secrets, API keys, `.env` files, or local machine paths.
- Never include real Zalo user IDs, chat IDs, private messages, or customer data in tests, docs, issues, or pull requests.
- Keep `zalo_bot/operator` and other operator routes private (loopback-only).
- Automated tests should not spend Cloud Points or call external network services.

## Pull requests and issues

- Open a GitHub issue for bugs or feature proposals using the provided templates.
- Reference the related issue in your pull request description and state what was verified (commands run and live host checks, if any).
- Note any risky changes, breaking behavior, or follow-up steps in the PR description.
