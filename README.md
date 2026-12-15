# Zalo Bot

Enconvo plugin that pairs one Zalo bot owner privately and connects Enconvo Projects to that chat only after the host compatibility gate passes.

## Host compatibility check

The check resolves the selected Workspace, Project, Agent, tools, knowledge sources and separate Memory controls. Memory read and write default to **off**; Memory write stays off. It creates a synthetic chat session in the selected Project, verifies the host stored it there for the selected Agent (not only the creation echo) and returned a correlated answer, then resumes the same saved session after a worker restart even if the UI switches Projects. The resume turn asks a short follow-up without restating the turn-1 code; only the host session's own history can answer it.

Any missing confirmation, placement mismatch, wrong Agent identity, failed/questioning turn, lost session or session history, unsupported Memory controls, Memory policy mismatch, or host/plugin version change blocks activation. A failed resume is persisted as blocked and is not retried as a new synthetic turn. It never substitutes another chat handoff or falls back to the Personal Workspace.

### Verification evidence and remaining target-host gate

The automated suite runs only against an isolated fake Project and the in-memory host boundary; it spends no Cloud Points and does not call Zalo or a live Enconvo host. It covers resolved settings, stored session placement, UI Project switch, correlated follow-up from host session history, restart/resume, disabled and read-only non-learning Memory policies, persisted blocks without retry, upgrade recheck and redacted output.

A pass on the real target host still requires an operator run with an isolated test Project containing synthetic data and a zero-cost verification model (no Cloud Points):

1. Configure the Agent in that isolated Project with Memory read and write both off (or read-only with write off).
2. Run `zalo_bot/compatibility` or **Check Host Compatibility** with `action: "start"`, the explicit `projectId`, `agentKey`, `isolatedTestProject: true`, `memoryRead`/`memoryWrite` as intended and `model` recorded for reproducibility.
3. Switch the UI to another Project, restart the plugin worker and run `action: "resume"` with the same state file.
4. Confirm `status` reports `passed` with redacted hashes only, or `blocked` with its reason and blocker. Run `action: "auto"` after an upgrade so a fresh synthetic check is required.

The compatibility report contains hashes and resolved target facts, never the synthetic code, answer text, raw session id or local file paths. The checkpoint holds the synthetic turn-1 code only while awaiting resume and clears it on pass or block.

## Run

The command **Check Host Compatibility** and the Local API route `zalo_bot/compatibility` accept the same JSON fields:

```json
{
  "action": "start",
  "workspaceId": "workspace-id",
  "projectId": "isolated-test-project-id",
  "agentKey": "chat_with_ai|chat_command",
  "isolatedTestProject": true,
  "memoryRead": false,
  "memoryWrite": false,
  "model": "model-label"
}
```

Use `"action": "resume"` after restarting the plugin worker, `"status"` to read saved redacted evidence, or `"auto"` to resume or recheck after an upgrade.

You can run the same check outside the plugin while it is not installed:

```sh
node scripts/check-host.ts --host-version 2.5.12 --format text
```

When no isolated test Project is supplied, the script reports a redacted **blocked** result without creating a session or calling an Agent.

## Develop

```sh
npm install
npm test
npm run typecheck
npm run validate
```

`npm run build` installs the plugin into the running Enconvo and reloads it; only run it when installing is intended.
