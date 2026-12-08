import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { candidateRoot, makeTempDir } from "../test-utils/helpers.mjs";
import {
  mergeMcpDocument,
  parseCliArgs,
  resolveInstallTarget,
  runPluginAction,
  usageText
} from "../scripts/manage-plugin.mjs";

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("parseCliArgs parses actions, flags, --flag=value, and --help", () => {
  assert.match(usageText(), /manage-plugin\.mjs <install\|upgrade\|uninstall\|status>/);
  assert.deepEqual(parseCliArgs(["--help"]), { help: true, action: null });
  assert.deepEqual(parseCliArgs(["install", "-h"]), { help: true, action: "install" });

  const parsed = parseCliArgs([
    "install",
    "--scope=workspace",
    "--workspace", "./proj",
    "--models", "step-3.5-flash,step-3",
    "--effort=high",
    "--concurrency", "3",
    "--pin-node",
    "--force"
  ]);
  assert.equal(parsed.help, false);
  assert.equal(parsed.action, "install");
  assert.deepEqual(parsed.options, {
    scope: "workspace",
    workspace: "./proj",
    models: "step-3.5-flash,step-3",
    effort: "high",
    concurrency: "3",
    pinNode: true,
    force: true
  });

  assert.throws(() => parseCliArgs([]), /Missing action/);
  assert.throws(() => parseCliArgs(["deploy"]), /Unknown action/);
  assert.throws(() => parseCliArgs(["install", "--unknown"]), /Unknown option/);
  assert.throws(() => parseCliArgs(["install", "--models"]), /requires a value/);
  assert.throws(() => parseCliArgs(["install", "--force=yes"]), /does not accept a value/);
});

test("resolveInstallTarget maps global, workspace, and custom target paths across platforms", () => {
  const globalTarget = resolveInstallTarget({}, { cwd: "/tmp/work", env: { HOME: "/tmp/home-a" }, platform: "linux" });
  assert.equal(globalTarget.scope, "global");
  assert.equal(globalTarget.target, path.resolve("/tmp/home-a/.gemini/config/plugins/antigravity-stepfun"));

  const winTarget = resolveInstallTarget(
    {},
    { cwd: "/tmp/work", env: { HOME: "/tmp/msys-home", USERPROFILE: "/tmp/win-profile" }, platform: "win32" }
  );
  assert.equal(winTarget.scope, "global");
  assert.equal(winTarget.target, path.resolve("/tmp/win-profile/.gemini/config/plugins/antigravity-stepfun"));

  const workspaceTarget = resolveInstallTarget(
    { scope: "workspace", workspace: "app" },
    { cwd: "/tmp/work", env: { HOME: "/tmp/home-a" } }
  );
  assert.equal(workspaceTarget.scope, "workspace");
  assert.equal(workspaceTarget.workspaceDir, path.resolve("/tmp/work/app"));
  assert.equal(workspaceTarget.target, path.resolve("/tmp/work/app/.agents/plugins/antigravity-stepfun"));

  const customTarget = resolveInstallTarget({ target: "./custom-dir" }, { cwd: "/tmp/work" });
  assert.equal(customTarget.scope, "custom");
  assert.equal(customTarget.target, path.resolve("/tmp/work/custom-dir"));

  assert.throws(() => resolveInstallTarget({ target: "/tmp/x", scope: "global" }), /cannot be combined/);
  assert.throws(() => resolveInstallTarget({ workspace: "/tmp/w" }), /requires --scope workspace/);
  assert.throws(() => resolveInstallTarget({ scope: "org" }), /must be "global" or "workspace"/);
});

test("mergeMcpDocument preserves non-legacy env + command during upgrade and strips legacy keys", () => {
  const templateDoc = {
    mcpServers: {
      stepfun: {
        command: "node",
        args: ["${PLUGIN_ROOT}/src/server.mjs"],
        env: {
          STEPFUN_ALLOWED_MODELS: "",
          STEPFUN_DEFAULT_MODEL: "",
          STEPFUN_DEFAULT_EFFORT: "",
          STEPFUN_MAX_CONCURRENCY: "2"
        }
      }
    }
  };
  const existingDoc = {
    mcpServers: {
      stepfun: {
        command: "/opt/node/bin/node",
        env: {
          STEPFUN_CANDIDATE_ID: "legacy-candidate",
          STEPFUN_ALLOWED_ROOTS: "/repo/a,/repo/b",
          STEPFUN_ALLOWED_MODELS: "step-3.5-flash",
          STEPFUN_CUSTOM_FLAG: "keep-me"
        }
      }
    }
  };

  const upgraded = mergeMcpDocument({
    templateDoc,
    existingDoc,
    envOverrides: { STEPFUN_DEFAULT_EFFORT: "high" },
    commandOverride: undefined,
    preserveExisting: true
  });

  assert.equal(upgraded.mcpServers.stepfun.command, "/opt/node/bin/node");
  assert.equal(upgraded.mcpServers.stepfun.env.STEPFUN_CANDIDATE_ID, undefined);
  assert.equal(upgraded.mcpServers.stepfun.env.STEPFUN_ALLOWED_ROOTS, "/repo/a,/repo/b");
  assert.equal(upgraded.mcpServers.stepfun.env.STEPFUN_ALLOWED_MODELS, "step-3.5-flash");
  assert.equal(upgraded.mcpServers.stepfun.env.STEPFUN_DEFAULT_EFFORT, "high");
  assert.equal(upgraded.mcpServers.stepfun.env.STEPFUN_MAX_CONCURRENCY, "2");
  assert.equal(upgraded.mcpServers.stepfun.env.STEPFUN_CUSTOM_FLAG, "keep-me");
});

test("runPluginAction install stages clean bundle, writes configs, and checks collision / --force", async (t) => {
  const fakeHome = await makeTempDir(t, "plugin-home-");
  const workspace = await makeTempDir(t, "plugin-ws-");

  const drySummary = await runPluginAction("install", {
    scope: "workspace",
    workspace,
    models: "step-3.5-flash",
    effort: "medium",
    dryRun: true
  }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(drySummary.dryRun, true);
  assert.equal(drySummary.env.STEPFUN_ALLOWED_ROOTS, workspace);
  assert.equal(await exists(path.join(workspace, ".agents/plugins/antigravity-stepfun")), false);

  const summary = await runPluginAction("install", {
    scope: "workspace",
    workspace,
    models: "step-3.5-flash,step-3",
    defaultModel: "step-3.5-flash",
    effort: "low",
    concurrency: "3",
    pinNode: true
  }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });

  assert.equal(summary.ok, true);
  assert.equal(summary.verifiedEntrypoint, true);
  assert.equal(summary.command, process.execPath);
  assert.equal(summary.env.STEPFUN_ALLOWED_ROOTS, workspace);
  assert.equal(summary.env.STEPFUN_ALLOWED_MODELS, "step-3.5-flash,step-3");
  assert.equal(summary.env.STEPFUN_MAX_CONCURRENCY, "3");

  const target = summary.target;
  assert.equal(await exists(path.join(target, "plugin.json")), true);
  assert.equal(await exists(path.join(target, "src", "server.mjs")), true);
  assert.equal(await exists(path.join(target, "hooks", "slash-gate.mjs")), true);
  assert.equal(await exists(path.join(target, "scripts", "manage-plugin.mjs")), true);
  assert.equal(await exists(path.join(target, "scripts", "release-files.mjs")), true);
  assert.equal(await exists(path.join(target, "scripts", "upgrade.mjs")), true);
  assert.equal(await exists(path.join(target, "sidecars", "stepfun_settings", "sidecar.json")), true);
  assert.equal(await exists(path.join(target, "sidecars", "stepfun_settings", "server.mjs")), true);
  assert.equal(await exists(path.join(target, "sidecars", "stepfun_settings", "ui.html")), true);
  assert.equal(await exists(path.join(target, ".install-meta.json")), true);
  assert.equal(await exists(path.join(target, "test")), false);
  assert.equal(await exists(path.join(target, "dist")), false);
  assert.equal(await exists(path.join(fakeHome, ".gemini", "config", "config.json")), false);

  const nativeCfg = JSON.parse(await readFile(path.join(target, "mcp_config.json"), "utf8"));
  const specCfg = JSON.parse(await readFile(path.join(target, "mcp.json"), "utf8"));
  const hooksCfg = JSON.parse(await readFile(path.join(target, "hooks.json"), "utf8"));
  const sidecarCfg = JSON.parse(await readFile(path.join(target, "sidecars", "stepfun_settings", "sidecar.json"), "utf8"));
  assert.equal(nativeCfg.mcpServers.stepfun.command, process.execPath);
  assert.equal(specCfg.mcpServers.stepfun.command, process.execPath);
  assert.equal(sidecarCfg.command, process.execPath);
  assert.equal(specCfg.mcpServers.stepfun.env.STEPFUN_ALLOWED_MODELS, "step-3.5-flash,step-3");
  assert.equal(
    hooksCfg["step-worker-slash-gate"].PreToolUse[0].hooks[0].command,
    `${/\s/u.test(process.execPath) ? `"${process.execPath}"` : process.execPath} ./hooks/slash-gate.mjs`
  );

  await assert.rejects(
    () => runPluginAction("install", { scope: "workspace", workspace }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } }),
    /Plugin already exists/
  );

  const forced = await runPluginAction("install", {
    scope: "workspace",
    workspace,
    force: true,
    concurrency: "4"
  }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(forced.preservedExistingConfig, false);
  assert.equal(forced.env.STEPFUN_ALLOWED_MODELS, "");
  assert.equal(forced.env.STEPFUN_MAX_CONCURRENCY, "4");
});

test("runPluginAction upgrade preserves config, cleans legacy env, supports --install-if-missing, and rejects invalid config", async (t) => {
  const fakeHome = await makeTempDir(t, "upgrade-home-");
  const target = path.join(fakeHome, ".gemini", "config", "plugins", "antigravity-stepfun");

  await assert.rejects(
    () => runPluginAction("upgrade", {}, { sourceRoot: candidateRoot, env: { HOME: fakeHome } }),
    /Plugin is not installed/
  );

  const missingWorkspace = await makeTempDir(t, "upgrade-ws-missing-");
  const installedViaUpgrade = await runPluginAction("upgrade", {
    scope: "workspace",
    workspace: missingWorkspace,
    installIfMissing: true,
    models: "step-3.5-flash"
  }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(installedViaUpgrade.env.STEPFUN_ALLOWED_ROOTS, missingWorkspace);

  await runPluginAction("install", {
    roots: "/tmp/allowed-one",
    models: "step-3.5-flash",
    pinNode: true
  }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });

  const nativePath = path.join(target, "mcp_config.json");
  const rawNative = JSON.parse(await readFile(nativePath, "utf8"));
  rawNative.mcpServers.stepfun.env.STEPFUN_CANDIDATE_ID = "old-candidate";
  await writeFile(nativePath, `${JSON.stringify(rawNative, null, 2)}\n`);

  // Invalid config should fail before replacing existing installation.
  await assert.rejects(
    () => runPluginAction("upgrade", { effort: "bogus" }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } }),
    /STEPFUN_DEFAULT_EFFORT/
  );
  const stillThere = JSON.parse(await readFile(nativePath, "utf8"));
  assert.equal(stillThere.mcpServers.stepfun.env.STEPFUN_ALLOWED_ROOTS, "/tmp/allowed-one");

  const upgraded = await runPluginAction("upgrade", {
    concurrency: "5"
  }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(upgraded.preservedExistingConfig, true);
  assert.equal(upgraded.command, process.execPath);
  assert.equal(upgraded.env.STEPFUN_ALLOWED_ROOTS, "/tmp/allowed-one");
  assert.equal(upgraded.env.STEPFUN_ALLOWED_MODELS, "step-3.5-flash");
  assert.equal(upgraded.env.STEPFUN_MAX_CONCURRENCY, "5");
  assert.equal("STEPFUN_CANDIDATE_ID" in upgraded.env, false);
});

test("runPluginAction uninstall checks plugin.json identity, supports --dry-run and --if-present", async (t) => {
  const fakeHome = await makeTempDir(t, "uninstall-home-");
  const foreignDir = await makeTempDir(t, "foreign-dir-");
  await writeFile(path.join(foreignDir, "plugin.json"), JSON.stringify({ name: "other-plugin" }));

  await assert.rejects(
    () => runPluginAction("uninstall", { target: foreignDir }, { sourceRoot: candidateRoot }),
    /plugin\.json name is not "antigravity-stepfun"/
  );
  assert.equal(await exists(foreignDir), true);

  await runPluginAction("install", { models: "step-3.5-flash" }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  const target = path.join(fakeHome, ".gemini", "config", "plugins", "antigravity-stepfun");

  const dryUninstall = await runPluginAction("uninstall", { dryRun: true }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(dryUninstall.dryRun, true);
  assert.equal(dryUninstall.removed, false);
  assert.equal(await exists(target), true);

  const removed = await runPluginAction("uninstall", {}, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(removed.removed, true);
  assert.equal(await exists(target), false);

  await assert.rejects(
    () => runPluginAction("uninstall", {}, { sourceRoot: candidateRoot, env: { HOME: fakeHome } }),
    /Plugin is not installed/
  );
  const skipped = await runPluginAction("uninstall", { ifPresent: true }, { sourceRoot: candidateRoot, env: { HOME: fakeHome } });
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.removed, false);
});

test("node CLI scripts/manage-plugin.mjs install, upgrade, and uninstall work end-to-end with isolated HOME", async (t) => {
  const fakeHome = await makeTempDir(t, "node-cli-home-");
  const env = { ...process.env, HOME: fakeHome };
  const scriptPath = path.join(candidateRoot, "scripts", "manage-plugin.mjs");

  const helpRes = spawnSync(process.execPath, [scriptPath, "--help"], {
    cwd: candidateRoot,
    env,
    encoding: "utf8"
  });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /Actions:/);

  const installRes = spawnSync(
    process.execPath,
    [scriptPath, "install", "--models", "step-3.5-flash", "--effort", "medium"],
    { cwd: candidateRoot, env, encoding: "utf8" }
  );
  assert.equal(installRes.status, 0, installRes.stderr);
  const installJson = JSON.parse(installRes.stdout);
  assert.equal(installJson.action, "install");
  assert.equal(installJson.env.STEPFUN_ALLOWED_MODELS, "step-3.5-flash");

  const upgradeRes = spawnSync(
    process.execPath,
    [scriptPath, "upgrade", "--concurrency", "4"],
    { cwd: candidateRoot, env, encoding: "utf8" }
  );
  assert.equal(upgradeRes.status, 0, upgradeRes.stderr);
  const upgradeJson = JSON.parse(upgradeRes.stdout);
  assert.equal(upgradeJson.action, "upgrade");
  assert.equal(upgradeJson.env.STEPFUN_ALLOWED_MODELS, "step-3.5-flash");
  assert.equal(upgradeJson.env.STEPFUN_DEFAULT_EFFORT, "medium");
  assert.equal(upgradeJson.env.STEPFUN_MAX_CONCURRENCY, "4");

  const uninstallRes = spawnSync(
    process.execPath,
    [scriptPath, "uninstall"],
    { cwd: candidateRoot, env, encoding: "utf8" }
  );
  assert.equal(uninstallRes.status, 0, uninstallRes.stderr);
  const uninstallJson = JSON.parse(uninstallRes.stdout);
  assert.equal(uninstallJson.removed, true);
  assert.equal(await exists(installJson.target), false);
});

test("installed bundle supports self-upgrade via scripts/upgrade.mjs, status inspection, and quoted node paths", async (t) => {
  const fakeHome = await makeTempDir(t, "self-upgrade-home-");
  const env = { ...process.env, HOME: fakeHome };
  const installScript = path.join(candidateRoot, "scripts", "manage-plugin.mjs");

  const installRes = spawnSync(
    process.execPath,
    [installScript, "install", "--roots", "/tmp/root-a", "--node-bin", "/opt/node dir/bin/node"],
    { cwd: candidateRoot, env, encoding: "utf8" }
  );
  assert.equal(installRes.status, 0, installRes.stderr);
  const installed = JSON.parse(installRes.stdout);
  assert.equal(installed.hookCommand, '"/opt/node dir/bin/node" ./hooks/slash-gate.mjs');

  const installedUpgradeScript = path.join(installed.target, "scripts", "upgrade.mjs");
  const installedManageScript = path.join(installed.target, "scripts", "manage-plugin.mjs");

  const statusRes = spawnSync(
    process.execPath,
    [installedManageScript, "status"],
    { cwd: installed.target, env, encoding: "utf8" }
  );
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.equal(statusJson.installed, true);
  assert.equal(statusJson.sourceDir, candidateRoot);
  assert.equal(statusJson.command, "/opt/node dir/bin/node");
  assert.equal(statusJson.hookCommand, '"/opt/node dir/bin/node" ./hooks/slash-gate.mjs');
  assert.equal(statusJson.sidecarCommand, "/opt/node dir/bin/node");

  const selfUpgradeRes = spawnSync(
    process.execPath,
    [installedUpgradeScript, "--concurrency", "6"],
    { cwd: installed.target, env, encoding: "utf8" }
  );
  assert.equal(selfUpgradeRes.status, 0, selfUpgradeRes.stderr);
  const upgraded = JSON.parse(selfUpgradeRes.stdout);
  assert.equal(upgraded.action, "upgrade");
  assert.equal(upgraded.sourceDir, candidateRoot);
  assert.equal(upgraded.command, "/opt/node dir/bin/node");
  assert.equal(upgraded.hookCommand, '"/opt/node dir/bin/node" ./hooks/slash-gate.mjs');
  assert.equal(upgraded.sidecarCommand, "/opt/node dir/bin/node");
  assert.equal(upgraded.env.STEPFUN_ALLOWED_ROOTS, "/tmp/root-a");
  assert.equal(upgraded.env.STEPFUN_MAX_CONCURRENCY, "6");
});
