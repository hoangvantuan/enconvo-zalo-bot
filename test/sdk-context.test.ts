import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { build as esbuild } from "esbuild";

import { botLeaseFileName, botTokenKey } from "../src/pairing/bot-storage.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const RUNNER = path.join(ROOT, "test", "support", "sdk-context-runner.cjs");
const TOKEN = "secret-bot-token-sdk-context-7f3a";
const OWNER_ID = "owner-sdk-context-1";
const BOT_ID = "bot-sdk-context";
const TOKEN_A = "secret-bot-token-sdk-multi-a-5a6b";
const TOKEN_B = "secret-bot-token-sdk-multi-b-7c8d";
const BOT_A = "bot-sdk-multi-a";
const BOT_B = "bot-sdk-multi-b";

function hasHostRuntimeSdk(): boolean {
    if (process.env.ENCONVO_INSTALLED_API) return fs.existsSync(process.env.ENCONVO_INSTALLED_API);
    try {
        return fs.existsSync(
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
    } catch {
        return false;
    }
}

const SKIP_WITHOUT_HOST_SDK = hasHostRuntimeSdk()
    ? false
    : "requires installed Enconvo desktop runtime SDK (~/.config/enconvo/extension/node_modules/@enconvo/api/index.js)";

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
    mode:
        | "worker-flow"
        | "worker-restore"
        | "main-thread"
        | "sdk-probe"
        | "multi-flow"
        | "multi-restart"
        | "multi-missing-key",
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

test("installed SDK route context runs built route bundles in a local API worker for pairing and restore", { skip: SKIP_WITHOUT_HOST_SDK }, async () => {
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

        // The fake dialog answers "cancel" at once, as headless Enconvo does with no browser tab (#41).
        assert.equal(phase1.cancelConfirm.status, 409);
        assert.equal(phase1.cancelConfirm.confirmed, false);
        assert.equal(phase1.cancelConfirm.action, "none");
        assert.equal(phase1.cancelConfirm.error, "confirmation_unavailable");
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

test("installed SDK loadCommandConfig decrypts declared bot_token but leaves undeclared dynamic bot keys sealed", { skip: SKIP_WITHOUT_HOST_SDK }, async () => {
    const sdkPath = resolveInstalledSdk();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-sdk-manifest-"));
    const home = path.join(tempRoot, "home");
    fs.mkdirSync(home, { recursive: true });
    const kvFile = path.join(home, "kv-store.json");
    const resultFile = path.join(tempRoot, "result.json");
    try {
        await buildIsolatedRoutes(home);
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
        const zaloCommand = (manifest.commands as Array<Record<string, any>>).find((command) => command.name === "zalo_bot");
        assert.deepEqual(
            (zaloCommand?.preferences ?? []).map((preference: any) => preference.name),
            ["bot_token"],
            "the manifest declares only the legacy bot_token password preference",
        );

        const probe = runIsolated("sdk-probe", { home, sdkPath, kvFile, resultFile });
        assert.equal(probe.error, undefined, `sdk probe failed: ${JSON.stringify(probe.error)}`);
        assert.equal(probe.probe.declaredDecryptedEquals, true, "declared bot_token must decrypt through loadCommandConfig");
        assert.equal(probe.probe.dynamicKeyPresent, true, "the undeclared dynamic key is still returned in config");
        assert.equal(probe.probe.dynamicLoadDecrypted, false, "loadCommandConfig must not decrypt the undeclared dynamic key");
        assert.equal(probe.probe.dynamicStillSealed, true);
        assert.equal(probe.probe.rawDynamicSealed, true);
        assert.equal(probe.probe.explicitDecryptEquals, true, "native EncryptUtils.decrypt opens the sealed dynamic key");
        assert.equal(probe.probe.decryptedContainsPlainB, false);
        assert.equal(probe.preference.containsPlainA, false);
        assert.equal(probe.preference.containsPlainB, false);
        assert.equal(probe.preference.legacySealed, true);
        assert.equal(probe.preference.dynamicSealed, true);
        assert.equal(probe.preference.hasLegacy, true);
        assert.equal(probe.preference.hasDynamic, true);
        assert.deepEqual(probe.unexpectedNativeCalls, []);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("built routes run two fake bots in an isolated SDK worker, restore after worker restart, isolate listeners and disconnect while preserving the legacy bot", { skip: SKIP_WITHOUT_HOST_SDK }, async () => {
    const sdkPath = resolveInstalledSdk();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-sdk-multi-"));
    const home = path.join(tempRoot, "home");
    fs.mkdirSync(home, { recursive: true });
    const kvFile = path.join(home, "kv-store.json");
    const resultFile = path.join(tempRoot, "result.json");
    const preferenceFile = path.join(home, ".config", "enconvo", "installed_preferences", "zalo_bot|zalo_bot.json");
    const expectedLocks = ["polling-listener.lock", botLeaseFileName(BOT_B)].sort();
    try {
        await buildIsolatedRoutes(home);

        const phase1 = runIsolated("multi-flow", { home, sdkPath, kvFile, resultFile });
        assert.equal(phase1.error, undefined, `multi phase 1 failed: ${JSON.stringify(phase1.error)}`);
        assert.deepEqual(phase1.workerContext, { callId: "api|local_server", hasParentPort: true });
        assert.deepEqual(phase1.legacyToken, {
            status: 200,
            tokenConfigured: true,
            botId: BOT_A,
            leaksToken: false,
        });
        assert.deepEqual(phase1.scopedToken, {
            status: 200,
            tokenConfigured: true,
            botId: BOT_B,
            leaksToken: false,
        });
        assert.deepEqual(phase1.preferences, {
            containsPlainA: false,
            containsPlainB: false,
            legacySealed: true,
            dynamicSealed: true,
            hasLegacy: true,
            hasDynamic: true,
        });
        assert.equal(phase1.kv.containsPlainA, false);
        assert.equal(phase1.kv.containsPlainB, false);
        assert.equal(phase1.kv.hasRegistry, true);
        assert.equal(phase1.startA.status, 200);
        assert.equal(phase1.startA.running, true);
        assert.equal(phase1.startB.status, 200);
        assert.equal(phase1.startB.running, true);
        assert.deepEqual(phase1.lockFiles, expectedLocks);
        assert.equal(phase1.zaloCalls.usedA, true);
        assert.equal(phase1.zaloCalls.usedB, true);
        assert.equal(phase1.zaloCalls.unexpectedTokenUsed, false);
        assert.equal(phase1.zaloCalls.getUpdatesA >= 1, true);
        assert.equal(phase1.zaloCalls.getUpdatesB >= 1, true);
        assert.equal(phase1.zaloCalls.setWebhook, 0);
        assert.equal(phase1.zaloCalls.deleteWebhook, 0);
        assert.deepEqual(phase1.homeSecrets, { hasPlainA: false, hasPlainB: false });
        assert.deepEqual(phase1.unexpectedNativeCalls, []);
        const preferencePhase1 = JSON.parse(fs.readFileSync(preferenceFile, "utf8"));
        assert.equal(typeof preferencePhase1.bot_token, "string");
        assert.equal(typeof preferencePhase1[botTokenKey(BOT_B)], "string");

        const phase2 = runIsolated("multi-restart", { home, sdkPath, kvFile, resultFile });
        assert.equal(phase2.error, undefined, `multi phase 2 failed: ${JSON.stringify(phase2.error)}`);
        assert.equal(phase2.ambiguousBefore.status, 409);
        assert.equal(phase2.ambiguousBefore.error, "bot_selection_required");
        assert.equal(phase2.beforeA.status, 200);
        assert.equal(phase2.beforeA.tokenConfigured, true);
        assert.equal(phase2.beforeA.botId, BOT_A);
        assert.equal(phase2.beforeA.running, false);
        assert.equal(phase2.beforeB.status, 200);
        assert.equal(phase2.beforeB.tokenConfigured, true);
        assert.equal(phase2.beforeB.botId, BOT_B);
        assert.equal(phase2.beforeB.running, false);
        assert.equal(phase2.restore.status, 200);
        assert.equal(phase2.restore.restored, true);
        const restoredA = phase2.restore.bots.find((entry: any) => entry.botId === BOT_A);
        const restoredB = phase2.restore.bots.find((entry: any) => entry.botId === BOT_B);
        assert.equal(restoredA.status, 200);
        assert.equal(restoredA.restored, true);
        assert.equal(restoredB.status, 200);
        assert.equal(restoredB.restored, true);
        assert.equal(phase2.afterRestoreA.status, 200);
        assert.equal(phase2.afterRestoreA.tokenConfigured, true);
        assert.equal(phase2.afterRestoreA.running, true);
        assert.equal(phase2.afterRestoreA.leaksTokenA, false);
        assert.equal(phase2.afterRestoreA.leaksTokenB, false);
        assert.equal(phase2.afterRestoreB.status, 200);
        assert.equal(phase2.afterRestoreB.tokenConfigured, true);
        assert.equal(phase2.afterRestoreB.running, true);
        assert.equal(phase2.afterRestoreB.leaksTokenB, false);
        assert.deepEqual(phase2.lockFilesAfterRestore, expectedLocks);
        assert.deepEqual(phase2.homeSecretsAfterRestore, { hasPlainA: false, hasPlainB: false });
        assert.equal(phase2.zaloAfterRestore.usedA, true);
        assert.equal(phase2.zaloAfterRestore.usedB, true);
        assert.equal(phase2.zaloAfterRestore.unexpectedTokenUsed, false);
        assert.equal(phase2.zaloAfterRestore.getUpdatesA >= 1, true);
        assert.equal(phase2.zaloAfterRestore.getUpdatesB >= 1, true);

        assert.equal(phase2.disconnectB.status, 200);
        assert.equal(phase2.disconnectB.tokenConfigured, false);
        assert.equal(phase2.disconnectB.bot, null);
        assert.equal(phase2.disconnectB.owner, null);
        assert.equal(phase2.disconnectB.running, false);
        assert.equal(phase2.disconnectB.leaksTokenA, false);
        assert.equal(phase2.disconnectB.leaksTokenB, false);
        assert.deepEqual(phase2.afterDisconnect, {
            legacyTokenPreserved: true,
            legacyTokenStillSealed: true,
            scopedTokenRemoved: true,
            legacyStatePreserved: true,
            preferenceHasPlainA: false,
            preferenceHasPlainB: false,
        });
        assert.equal(phase2.statusAAfterDisconnect.status, 200);
        assert.equal(phase2.statusAAfterDisconnect.tokenConfigured, true);
        assert.equal(phase2.statusAAfterDisconnect.botId, BOT_A);
        assert.equal(phase2.statusAAfterDisconnect.running, true);
        assert.equal(phase2.aContinuesAfterBDisconnect, true);
        assert.equal(phase2.bStoppedAfterDisconnect, true);
        assert.deepEqual(phase2.lockFilesAfterDisconnect, ["polling-listener.lock"]);
        assert.equal(phase2.zaloAfterDisconnect.unexpectedTokenUsed, false);
        assert.ok(phase2.nativeCalls.decrypt >= 1, "restart must open sealed tokens through native EncryptUtils");
        assert.deepEqual(phase2.unexpectedNativeCalls, []);
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});

test("built routes fail closed when the dynamic scoped token key is removed and never fall back to the legacy bot token", { skip: SKIP_WITHOUT_HOST_SDK }, async () => {
    const sdkPath = resolveInstalledSdk();
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zalo-sdk-multi-missing-"));
    const home = path.join(tempRoot, "home");
    fs.mkdirSync(home, { recursive: true });
    const kvFile = path.join(home, "kv-store.json");
    const resultFile = path.join(tempRoot, "result.json");
    const preferenceFile = path.join(home, ".config", "enconvo", "installed_preferences", "zalo_bot|zalo_bot.json");
    const dataDir = path.join(home, ".config", "enconvo", ".support", "zalo_bot", "pairing");
    try {
        await buildIsolatedRoutes(home);
        const phase1 = runIsolated("multi-flow", { home, sdkPath, kvFile, resultFile });
        assert.equal(phase1.error, undefined, `multi setup failed: ${JSON.stringify(phase1.error)}`);
        assert.equal(phase1.startA.status, 200);
        assert.equal(phase1.startB.status, 200);

        const preference = JSON.parse(fs.readFileSync(preferenceFile, "utf8"));
        const dynamicKey = botTokenKey(BOT_B);
        assert.equal(typeof preference[dynamicKey], "string");
        delete preference[dynamicKey];
        fs.writeFileSync(preferenceFile, JSON.stringify(preference, null, 2), { mode: 0o600 });
        fs.rmSync(dataDir, { recursive: true, force: true });

        const missing = runIsolated("multi-missing-key", { home, sdkPath, kvFile, resultFile });
        assert.equal(missing.error, undefined, `multi missing-key failed: ${JSON.stringify(missing.error)}`);
        assert.equal(missing.statusA.status, 200);
        assert.equal(missing.statusA.tokenConfigured, true);
        assert.equal(missing.statusA.botId, BOT_A);
        assert.equal(missing.statusB.status, 200);
        assert.equal(missing.statusB.tokenConfigured, false, "missing dynamic key must not read as configured");
        assert.equal(missing.statusB.leaksTokenA, false);
        assert.equal(missing.statusB.leaksTokenB, false);
        assert.equal(missing.restore.status, 409);
        assert.equal(missing.restore.restored, false);
        assert.equal(missing.restore.error, "polling_restore_incomplete");
        const restoredA = missing.restore.bots.find((entry: any) => entry.botId === BOT_A);
        const restoredB = missing.restore.bots.find((entry: any) => entry.botId === BOT_B);
        assert.equal(restoredA.status, 200);
        assert.equal(restoredA.restored, true);
        assert.equal(restoredB.status, 409);
        assert.equal(restoredB.error, "token_not_configured");
        assert.equal(restoredB.restored, false);
        assert.equal(missing.zaloCalls.usedA, true);
        assert.equal(missing.zaloCalls.usedB, false, "missing scoped token must not fall back to the legacy token");
        assert.equal(missing.zaloCalls.unexpectedTokenUsed, false);
        assert.deepEqual(missing.lockFiles, ["polling-listener.lock"]);
        assert.deepEqual(missing.unexpectedNativeCalls, []);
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
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
});
