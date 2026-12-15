import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { build as esbuild } from "esbuild";

import { DEFAULT_MEMORY_POLICY } from "../src/compatibility/index.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const RUNNER = path.join(ROOT, "test", "support", "sdk-context-runner.cjs");
const TOKEN = "secret-bot-token-sdk-context-7f3a";
const OWNER_ID = "owner-sdk-context-1";
const BOT_ID = "bot-sdk-context";

function resolveInstalledSdk(): string {
    const candidates: string[] = [];
    if (process.env.ENCONVO_INSTALLED_API) candidates.push(process.env.ENCONVO_INSTALLED_API);
    try {
        candidates.push(
            path.join(
                os.userInfo().homedir,
                ".config",
                "enconvo",
                "extension",
                "node_modules",
                "@enconvo",
                "api",
                "index.js",
            ),
        );
    } catch {}
    candidates.push(path.join(ROOT, "node_modules", "@enconvo", "api", "index.js"));
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    assert.ok(found, "an @enconvo/api package must be installed for the SDK context check");
    return found;
}

async function buildIsolatedRoutes(homeDir: string): Promise<string> {
    const extDir = path.join(homeDir, ".config", "enconvo", "extension", "zalo_bot");
    fs.mkdirSync(extDir, { recursive: true });
    await esbuild({
        entryPoints: {
            operator: path.join(ROOT, "src", "api", "operator.ts"),
            confirm_owner: path.join(ROOT, "src", "api", "confirm_owner.ts"),
            on_api_server_started: path.join(ROOT, "src", "api", "on_api_server_started.ts"),
        },
        outdir: extDir,
        bundle: true,
        platform: "node",
        format: "cjs",
        target: "node20",
        external: ["@enconvo/api"],
        logLevel: "silent",
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    fs.writeFileSync(path.join(extDir, "package.json"), JSON.stringify(manifest, null, 2));
    const configRoot = path.join(homeDir, ".config", "enconvo");
    fs.mkdirSync(path.join(configRoot, "installed_commands"), { recursive: true });
    fs.mkdirSync(path.join(configRoot, "installed_extensions"), { recursive: true });
    const commands = (manifest.commands as Array<Record<string, unknown>>).map((command, index) => ({
        ...command,
        commandType: command.commandType ?? "command",
        mode: command.mode ?? "no-view",
        preferences: command.preferences ?? [],
        sort: index,
        isDefault: false,
        extensionName: "zalo_bot",
        commandKey: `zalo_bot|${String(command.name)}`,
        author: manifest.author,
        from: "custom",
    }));
    const tokenCommand = commands.find((command) => command.name === "zalo_bot");
    assert.ok(tokenCommand, "zalo_bot command manifest is required");
    fs.writeFileSync(
        path.join(configRoot, "installed_commands", "zalo_bot|zalo_bot.json"),
        JSON.stringify(tokenCommand),
    );
    fs.writeFileSync(
        path.join(configRoot, "installed_extensions", "zalo_bot.json"),
        JSON.stringify({ ...manifest, commands, from: "custom" }),
    );
    return extDir;
}

function runIsolated(
    mode: "worker-flow" | "worker-restore" | "main-thread",
    options: { home: string; sdkPath: string; kvFile: string; resultFile: string },
): Record<string, any> {
    const env: Record<string, string | undefined> = { ...process.env, HOME: options.home };
    delete env.NODE_TEST_CONTEXT;
    delete env.VITEST;
    delete env.JEST_WORKER_ID;
    const child = spawnSync(
        process.execPath,
        [RUNNER, mode, options.sdkPath, options.resultFile, options.kvFile],
        { env, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(
        child.status,
        0,
        `isolated SDK context runner failed for ${mode}: ${child.stderr || child.stdout}`,
    );
    return JSON.parse(fs.readFileSync(options.resultFile, "utf8")) as Record<string, any>;
}

test("installed SDK route context runs built route bundles in a local API worker for pairing and restore", async () => {
    const sdkPath = resolveInstalledSdk();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-sdk-context-"));
    const home = path.join(tempRoot, "home");
    fs.mkdirSync(home, { recursive: true });
    const kvFile = path.join(home, "kv-store.json");
    const resultFile = path.join(tempRoot, "result.json");
    try {
        const extDir = await buildIsolatedRoutes(home);

        const phase1 = runIsolated("worker-flow", { home, sdkPath, kvFile, resultFile });
        assert.equal(phase1.error, undefined, `phase 1 failed: ${JSON.stringify(phase1.error)}`);
        assert.deepEqual(phase1.workerContext, { callId: "api|local_server", hasParentPort: true });
        assert.equal(phase1.initialStatus.status, 200);
        assert.equal(phase1.initialStatus.tokenConfigured, false);
        assert.equal(phase1.initialStatus.cacheControl, "no-store");

        assert.equal(phase1.badToken.status, 502);
        assert.equal(phase1.badToken.error, "token_verification_failed");
        assert.equal(phase1.badToken.leaksBadToken, false);
        assert.equal(phase1.afterBadToken.tokenConfigured, false);

        assert.equal(phase1.configured.status, 200);
        assert.equal(phase1.configured.tokenConfigured, true);
        assert.equal(phase1.configured.botId, BOT_ID);
        assert.equal(phase1.configured.botAccountName, "bot.SdkContext");
        assert.equal(phase1.configured.leaksToken, false);
        assert.equal(phase1.configured.cacheControl, "no-store");

        assert.equal(phase1.pollingStart.status, 200);
        assert.equal(phase1.pollingStart.running, true);
        assert.equal(phase1.pairingStart.status, 200);
        assert.equal(phase1.pairingStart.codeFormat, true);
        assert.deepEqual(phase1.groupAttempt, { owner: null, pending: null, codeUnchanged: true });
        assert.deepEqual(phase1.privateCode, {
            owner: null,
            pendingUserId: OWNER_ID,
            pairingCleared: true,
            leaksCode: false,
        });

        assert.equal(phase1.cancelConfirm.status, 200);
        assert.equal(phase1.cancelConfirm.confirmed, false);
        assert.equal(phase1.cancelConfirm.action, "cancel");
        assert.equal(phase1.cancelConfirm.owner, null);
        assert.equal(phase1.cancelConfirm.alertCount, 1);
        assert.equal(phase1.cancelConfirm.alertHasIdentity, true);
        assert.equal(phase1.cancelConfirm.alertLeaksCode, false);
        assert.equal(phase1.cancelConfirm.alertLeaksToken, false);

        assert.equal(phase1.confirm.status, 200);
        assert.equal(phase1.confirm.confirmed, true);
        assert.equal(phase1.confirm.action, "confirm");
        assert.equal(phase1.confirm.ownerUserId, OWNER_ID);
        assert.equal(phase1.confirm.pendingCleared, true);
        assert.equal(phase1.confirm.alertCount, 2);

        assert.equal(phase1.statusAfter.status, 200);
        assert.equal(phase1.statusAfter.tokenConfigured, true);
        assert.equal(phase1.statusAfter.botId, BOT_ID);
        assert.equal(phase1.statusAfter.ownerUserId, OWNER_ID);
        assert.equal(phase1.statusAfter.running, true);
        assert.equal(phase1.statusAfter.leaksToken, false);
        assert.equal(phase1.statusAfter.leaksCode, false);
        assert.ok(phase1.nativeCalls.encrypt >= 1, "token/state encryption must use SDK EncryptUtils");
        assert.ok(phase1.nativeCalls.decrypt >= 1, "token/state decryption must use SDK EncryptUtils");
        assert.ok(phase1.nativeCalls.getKV >= 1, "state must load through SDK KV");
        assert.ok(phase1.nativeCalls.setKV >= 1, "state must save through SDK KV");
        assert.equal(phase1.nativeCalls.showAlert, 2, "confirmation must use Enconvo Alert.show");
        if (!sdkPath.startsWith(path.join(ROOT, "node_modules"))) {
            assert.ok(phase1.nativeCalls.sealRequested >= 1, "installed SDK must ask Enconvo to seal secrets");
        }
        assert.deepEqual(phase1.unexpectedNativeCalls, []);
        assert.equal(phase1.zaloCalls.setWebhook, 0);
        assert.equal(phase1.zaloCalls.deleteWebhook, 0);
        assert.equal(phase1.zaloCalls.sendMessage, 0);

        const builtOperator = fs.readFileSync(path.join(extDir, "operator.js"), "utf8");
        assert.equal(
            /import\s*\(\s*["']@enconvo\/api["']\s*\)/.test(builtOperator),
            false,
            "the route bundle must not use a dynamic import that vm.runInThisContext rejects",
        );

        const preferenceFile = phase1.preferenceFile as string;
        assert.equal(fs.existsSync(preferenceFile), true);
        const preferenceText = fs.readFileSync(preferenceFile, "utf8");
        assert.equal(preferenceText.includes(TOKEN), false);
        const storedPreference = JSON.parse(preferenceText) as { bot_token?: string };
        assert.equal(String(storedPreference.bot_token).startsWith("enc2:"), true);
        const kvText = fs.readFileSync(kvFile, "utf8");
        assert.equal(kvText.includes(TOKEN), false);
        assert.equal(kvText.includes(OWNER_ID), false);
        const kvRaw = JSON.parse(kvText) as Record<string, string>;
        assert.equal(typeof kvRaw["zalo_bot:state"], "string");
        assert.equal(kvRaw["zalo_bot:state"]!.startsWith("enc2:"), true);

        const phase2 = runIsolated("worker-restore", { home, sdkPath, kvFile, resultFile });
        assert.equal(phase2.error, undefined, `phase 2 failed: ${JSON.stringify(phase2.error)}`);
        assert.deepEqual(phase2.workerContext, { callId: "api|local_server", hasParentPort: true });
        assert.equal(phase2.blockedRestore.status, 409);
        assert.equal(phase2.blockedRestore.error, "webhook_conflict");
        assert.equal(phase2.blockedRestore.restored, false);
        assert.equal(phase2.blockedRestore.running, false);
        assert.equal(phase2.blockedRestore.conflict, "webhook");
        assert.equal(phase2.blockedRestore.getUpdates, 0);
        assert.equal(phase2.blockedRestore.setWebhook, 0);
        assert.equal(phase2.blockedRestore.deleteWebhook, 0);
        assert.equal(phase2.blockedRestore.webhookUnchanged, true);

        assert.equal(phase2.restored.status, 200);
        assert.equal(phase2.restored.restored, true);
        assert.equal(phase2.restored.running, true);
        assert.equal(phase2.restored.conflict, null);
        assert.equal(phase2.again.status, 200);
        assert.equal(phase2.again.restored, true);
        assert.equal(phase2.again.running, true);
        assert.equal(phase2.statusAfterRestore.status, 200);
        assert.equal(phase2.statusAfterRestore.tokenConfigured, true);
        assert.equal(phase2.statusAfterRestore.botId, BOT_ID);
        assert.equal(phase2.statusAfterRestore.ownerUserId, OWNER_ID);
        assert.equal(phase2.statusAfterRestore.running, true);
        assert.equal(phase2.statusAfterRestore.leaksToken, false);
        assert.equal(phase2.stopped.status, 200);
        assert.equal(phase2.stopped.running, false);
        assert.ok(phase2.nativeCalls.decrypt >= 1, "restart must decrypt the protected token through SDK");
        assert.ok(phase2.nativeCalls.getKV >= 1, "restart must load state through SDK KV");
        assert.equal(phase2.nativeCalls.showAlert, 0);
        assert.deepEqual(phase2.unexpectedNativeCalls, []);
        assert.equal(phase2.zaloCalls.setWebhook, 0);
        assert.equal(phase2.zaloCalls.deleteWebhook, 0);
        assert.equal(phase2.zaloCalls.getUpdates >= 1, true);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("missing Enconvo worker context blocks private routes without storing token, confirming owner or restoring polling", async () => {
    const sdkPath = resolveInstalledSdk();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-sdk-context-main-"));
    const home = path.join(tempRoot, "home");
    fs.mkdirSync(home, { recursive: true });
    const kvFile = path.join(home, "kv-store.json");
    const resultFile = path.join(tempRoot, "result.json");
    try {
        await buildIsolatedRoutes(home);
        const result = runIsolated("main-thread", { home, sdkPath, kvFile, resultFile });
        assert.equal(result.error, undefined, `main-thread runner failed: ${JSON.stringify(result.error)}`);
        assert.deepEqual(result.context, { isMainThread: true, workerDataNull: true, parentPortNull: true });
        assert.equal(result.token.status, 500);
        assert.equal(result.token.error, "operator_request_failed");
        assert.equal(result.token.leaksToken, false);
        assert.equal(result.confirmOwner.status, 500);
        assert.equal(result.confirmOwner.confirmed, false);
        assert.equal(result.confirmOwner.action, "none");
        assert.equal(result.confirmOwner.error, "confirmation_failed");
        assert.equal(result.startup.status, 500);
        assert.equal(result.startup.error, "polling_restore_failed");
        assert.equal(result.startup.restored, false);
        assert.equal(result.preferenceFileExists, false);
        assert.equal(fs.existsSync(kvFile), false);
        assert.deepEqual(DEFAULT_MEMORY_POLICY, { read: false, write: false });
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
