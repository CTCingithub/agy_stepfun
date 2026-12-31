import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { candidateRoot } from "../test-utils/helpers.mjs";
import {
  mergeMcpDocument,
  parseCliArgs,
  resolveInstallTarget,
  runPluginAction,
  usageText
} from "../scripts/manage-plugin.mjs";

// Installation targets must be outside the source tree, including in overlap tests.
async function makeTempDir(t, prefix) {
  const directory = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, "utf8"));
}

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

test("plugin status exposes only documented non-sensitive environment values", async (t) => {
  const target = await makeTempDir(t, "status-redaction-");
  await writeFile(path.join(target, "plugin.json"), JSON.stringify({ name: "antigravity-stepfun", version: "0.1.1" }));
  await writeFile(path.join(target, "mcp_config.json"), JSON.stringify({
    mcpServers: {
      stepfun: {
        env: {
          STEPFUN_ALLOWED_MODELS: "step-5",
          STEPFUN_LOG_DIR: "/tmp/stepfun-logs",
          STEPFUN_CUSTOM_FLAG: "not-public",
          STEPFUN_API_KEY: "synthetic-secret-value",
          STEPFUN_AUTHORIZATION: "synthetic-authorization",
          STEPFUN_SESSION_ID: "synthetic-session",
          STEPFUN_TOKEN_LIMIT: "not-public-either",
          OTHER_TOKEN: "also-hidden"
        }
      }
    }
  }));

  const summary = await runPluginAction("status", { target }, { sourceRoot: candidateRoot });
  assert.deepEqual(summary.env, {
    STEPFUN_ALLOWED_MODELS: "step-5",
    STEPFUN_LOG_DIR: "/tmp/stepfun-logs"
  });
  for (const hidden of ["synthetic-secret-value", "synthetic-authorization", "synthetic-session", "not-public", "also-hidden"]) {
    assert.equal(JSON.stringify(summary).includes(hidden), false);
  }
});

test("install --force and upgrade refuse foreign or unidentified directories without changing them", async (t) => {
  const target = path.join(await makeTempDir(t, "foreign-target-"), "antigravity-stepfun");
  const manifest = path.join(target, "plugin.json");
  const sentinel = path.join(target, "keep.txt");
  await mkdir(target);
  await writeFile(sentinel, "untouched");
  await writeJson(manifest, { name: "other-plugin" });

  for (const action of ["install", "upgrade"]) {
    const options = action === "install" ? { target, force: true } : { target };
    await assert.rejects(
      runPluginAction(action, options, { sourceRoot: candidateRoot }),
      /plugin\.json name/
    );
    assert.equal(await readFile(sentinel, "utf8"), "untouched");
    assert.deepEqual(await readJson(manifest), { name: "other-plugin" });
  }

  await writeFile(manifest, "invalid JSON");
  await assert.rejects(runPluginAction("upgrade", { target }, { sourceRoot: candidateRoot }), /plugin\.json name/);
  assert.equal(await readFile(manifest, "utf8"), "invalid JSON");
  await rm(manifest);
  await assert.rejects(runPluginAction("install", { target, force: true }, { sourceRoot: candidateRoot }), /plugin\.json name/);
  assert.equal(await readFile(sentinel, "utf8"), "untouched");
});

test("install and upgrade reject overlapping source and target paths, including symlink aliases", async (t) => {
  const root = await makeTempDir(t, "overlap-");
  const parent = path.join(root, "parent");
  const source = path.join(parent, "bundle");
  const alias = path.join(root, "alias");
  const sentinel = path.join(source, "keep.txt");
  await runPluginAction("install", { target: source }, { sourceRoot: candidateRoot });
  await writeJson(path.join(parent, "plugin.json"), { name: "antigravity-stepfun" });
  await writeFile(sentinel, "untouched");
  await symlink(source, alias, process.platform === "win32" ? "junction" : "dir");

  for (const [sourceRoot, target] of [
    [source, source],
    [source, alias],
    [source, path.join(source, "nested", "target")],
    [alias, path.join(alias, "nested", "target")],
    [source, parent]
  ]) {
    const dryRun = !(await exists(target));
    for (const action of ["install", "upgrade"]) {
      await assert.rejects(
        runPluginAction(action, { source: sourceRoot, target, force: true, installIfMissing: true, dryRun }, { cwd: root }),
        /Source and target.*overlap/i
      );
      assert.equal(await readFile(sentinel, "utf8"), "untouched");
      assert.equal(await exists(path.join(source, "nested")), false);
    }
  }

  const sibling = await runPluginAction("install", {
    target: `${source}-copy`, dryRun: true
  }, { sourceRoot: source });
  assert.equal(sibling.dryRun, true);
});

test("install and upgrade anchor executable overrides to the caller and keep bare commands on PATH", async (t) => {
  const cwd = await makeTempDir(t, "plugin-caller-");
  const context = { sourceRoot: candidateRoot, cwd };
  const target = path.join(cwd, "installed");
  const stepBin = path.join(cwd, "tools", "step");
  const nodeBin = path.join(cwd, "runtime", "node");

  for (const action of ["install", "upgrade"]) {
    const summary = await runPluginAction(action, {
      target, installIfMissing: true, dryRun: true, stepBin: "./tools/step", nodeBin: "./runtime/node"
    }, context);
    assert.equal(summary.env.STEPFUN_STEP_BIN, stepBin);
    assert.equal(summary.command, nodeBin);
    assert.equal(summary.hookCommand, `${/\s/u.test(nodeBin) ? `"${nodeBin}"` : nodeBin} ./hooks/slash-gate.mjs`);
    assert.equal(summary.sidecarCommand, nodeBin);
  }

  const bare = await runPluginAction("install", {
    target, dryRun: true, stepBin: "custom-step", nodeBin: "node"
  }, context);
  assert.equal(bare.env.STEPFUN_STEP_BIN, "custom-step");
  assert.equal(bare.command, "node");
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

test("upgrade preserves a legacy effort alias without adding a conflicting template default", async (t) => {
  const target = path.join(await makeTempDir(t, "upgrade-alias-"), "plugin");
  const context = { sourceRoot: candidateRoot };
  await runPluginAction("install", { target }, context);
  for (const name of ["mcp_config.json", "mcp.json"]) {
    const file = path.join(target, name);
    const doc = await readJson(file);
    delete doc.mcpServers.stepfun.env.STEPFUN_DEFAULT_EFFORT;
    doc.mcpServers.stepfun.env.STEPFUN_DEFAULT_THINKING = "low";
    await writeJson(file, doc);
  }
  await runPluginAction("upgrade", { target }, context);
  for (const name of ["mcp_config.json", "mcp.json"]) {
    const { env } = (await readJson(path.join(target, name))).mcpServers.stepfun;
    assert.equal(env.STEPFUN_DEFAULT_THINKING, "low");
    assert.equal(env.STEPFUN_DEFAULT_EFFORT, undefined);
  }
  await runPluginAction("upgrade", { target, effort: "high" }, context);
  for (const name of ["mcp_config.json", "mcp.json"]) {
    const { env } = (await readJson(path.join(target, name))).mcpServers.stepfun;
    assert.equal(env.STEPFUN_DEFAULT_THINKING, undefined);
    assert.equal(env.STEPFUN_DEFAULT_EFFORT, "high");
  }
  await runPluginAction("upgrade", { target }, context);
});

test("upgrade merges custom MCP settings and hooks without exposing them in summaries", async (t) => {
  const target = path.join(await makeTempDir(t, "upgrade-merge-"), "plugin");
  const context = { sourceRoot: candidateRoot };
  await runPluginAction("install", { target }, context);
  const otherServer = { command: "other-server", args: ["--custom"], env: { PRIVATE_LABEL: "not-for-summary" } };
  const configNames = ["mcp_config.json", "mcp.json"];
  for (const name of configNames) {
    const file = path.join(target, name);
    const doc = await readJson(file);
    const entry = doc.mcpServers.stepfun;
    entry.command = `/opt/${name}-node`;
    entry.args = ["old-server.mjs", "--stale"];
    entry.cwd = "/stale";
    entry.metadata = { owner: "user" };
    entry.env.STEPFUN_CUSTOM_FLAG = "not-for-summary";
    entry.env.STEPFUN_API_KEY = "redact-me";
    entry.env.STEPFUN_CANDIDATE_ID = "legacy";
    doc.mcpServers.other = otherServer;
    await writeJson(file, doc);
  }
  await writeJson(path.join(target, "sidecars", "stepfun_settings", "sidecar.json"), {
    command: "/opt/sidecar-node",
    env: { STEPFUN_STATE_DIR: "/custom/state" }
  });

  const gate = "step-worker-slash-gate";
  const hooksPath = path.join(target, "hooks.json");
  const hooks = await readJson(hooksPath);
  const group = hooks[gate].PreToolUse[0];
  const before = { type: "command", command: "node before.mjs" };
  const extra = { type: "command", command: "node user-hook.mjs" };
  const extraGroup = { matcher: "other-tool", hooks: [extra] };
  group.matcher = "outdated";
  group.hooks = [
    before,
    { type: "command", command: '"/opt/hook node" ./hooks/slash-gate.mjs --stale', timeout: 23 },
    extra
  ];
  hooks[gate].PreToolUse.push(extraGroup);
  hooks[gate].PostToolUse = [extraGroup];
  hooks["user-hooks"] = { PreToolUse: [extraGroup] };
  await writeJson(hooksPath, hooks);

  for (const options of [{}, { nodeBin: "/opt/override node" }]) {
    const preview = await runPluginAction("upgrade", { target, ...options, dryRun: true }, context);
    const upgraded = await runPluginAction("upgrade", { target, ...options }, context);
    const hookCommand = options.nodeBin ? '"/opt/override node" ./hooks/slash-gate.mjs' : '"/opt/hook node" ./hooks/slash-gate.mjs';
    for (const summary of [preview, upgraded]) {
      assert.equal(summary.hookCommand, hookCommand);
      assert.equal(summary.sidecarCommand, options.nodeBin ?? "/opt/sidecar-node");
      assert.equal(summary.env.STEPFUN_CUSTOM_FLAG, undefined);
      assert.equal(summary.env.STEPFUN_API_KEY, undefined);
      assert.doesNotMatch(JSON.stringify(summary), /not-for-summary|redact-me|user-hook\.mjs/);
    }
    for (const name of configNames) {
      const doc = await readJson(path.join(target, name));
      const template = await readJson(path.join(candidateRoot, name));
      const entry = doc.mcpServers.stepfun;
      assert.deepEqual(entry.metadata, { owner: "user" });
      assert.deepEqual(doc.mcpServers.other, otherServer);
      assert.equal(entry.command, options.nodeBin ?? `/opt/${name}-node`);
      assert.deepEqual(entry.args, template.mcpServers.stepfun.args);
      assert.equal(entry.cwd, template.mcpServers.stepfun.cwd);
      assert.equal(entry.env.STEPFUN_CUSTOM_FLAG, "not-for-summary");
      assert.equal(entry.env.STEPFUN_CANDIDATE_ID, undefined);
    }
    const merged = await readJson(hooksPath);
    const template = await readJson(path.join(candidateRoot, "hooks.json"));
    assert.equal(merged[gate].PreToolUse[0].matcher, template[gate].PreToolUse[0].matcher);
    assert.deepEqual(merged[gate].PreToolUse[0].hooks, [
      before, { type: "command", command: hookCommand, timeout: 23 }, extra
    ]);
    assert.deepEqual(merged[gate].PreToolUse.slice(1), [extraGroup]);
    assert.deepEqual(merged[gate].PostToolUse, [extraGroup]);
    assert.deepEqual(merged["user-hooks"], hooks["user-hooks"]);
    const status = await runPluginAction("status", { target }, context);
    assert.equal(status.hookCommand, hookCommand);
    const mergedSidecar = await readJson(path.join(target, "sidecars", "stepfun_settings", "sidecar.json"));
    assert.equal(mergedSidecar.env.STEPFUN_STATE_DIR, "/custom/state");
    assert.equal(mergedSidecar.env.STEPFUN_LOG_DIR, "${PLUGIN_DATA}/logs");
    assert.doesNotMatch(JSON.stringify(status), /not-for-summary|redact-me|before\.mjs|user-hook\.mjs/);
  }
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
  const forced = await runPluginAction("uninstall", { target: foreignDir, force: true }, { sourceRoot: candidateRoot });
  assert.equal(forced.removed, true);
  assert.equal(await exists(foreignDir), false);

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
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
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
  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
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

test("installed upgrade.mjs isolates workspace and custom self-upgrades from global unless redirected", async (t) => {
  const root = await makeTempDir(t, "upgrade-isolation-");
  const home = path.join(root, "home");
  const workspace = path.join(root, "workspace");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const context = { sourceRoot: candidateRoot, env };
  const global = await runPluginAction("install", {}, context);
  const local = await runPluginAction("install", { scope: "workspace", workspace }, context);
  const custom = await runPluginAction("install", { target: path.join(root, "custom") }, context);
  const globalConfig = path.join(global.target, "mcp_config.json");
  const globalSentinel = path.join(global.target, "keep.txt");
  const before = await readFile(globalConfig, "utf8");
  await writeFile(globalSentinel, "global only");

  const runUpgrade = (target, ...args) => spawnSync(
    process.execPath,
    [path.join(target, "scripts", "upgrade.mjs"), ...args],
    { cwd: home, env, encoding: "utf8" }
  );
  for (const [installed, concurrency] of [[local, "7"], [custom, "8"]]) {
    const result = runUpgrade(installed.target, "--concurrency", concurrency);
    assert.equal(result.status, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.target, installed.target);
    assert.equal(summary.scope, installed.scope);
    assert.equal(summary.sourceDir, candidateRoot);
    const config = JSON.parse(await readFile(path.join(installed.target, "mcp_config.json"), "utf8"));
    assert.equal(config.mcpServers.stepfun.env.STEPFUN_MAX_CONCURRENCY, concurrency);
    assert.equal(await readFile(globalConfig, "utf8"), before);
    assert.equal(await readFile(globalSentinel, "utf8"), "global only");
  }

  const otherWorkspace = path.join(root, "other");
  for (const [args, target] of [
    [["--target", custom.target], custom.target],
    [["--scope", "global"], global.target],
    [["--scope", "workspace", "--workspace", otherWorkspace, "--install-if-missing"],
      path.join(otherWorkspace, ".agents", "plugins", "antigravity-stepfun")]
  ]) {
    const result = runUpgrade(local.target, ...args, "--dry-run");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).target, target);
  }
  const conflict = runUpgrade(local.target, "--target", custom.target, "--scope", "global");
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /cannot be combined/);
  const missingScope = runUpgrade(local.target, "--workspace", workspace);
  assert.equal(missingScope.status, 1);
  assert.match(missingScope.stderr, /requires --scope workspace/);

  await writeJson(path.join(local.target, ".install-meta.json"), { pluginName: "other-plugin" });
  const invalid = runUpgrade(local.target, "--dry-run");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /\.install-meta\.json/);
  assert.equal(await readFile(globalConfig, "utf8"), before);

  const fromSource = spawnSync(process.execPath, [path.join(candidateRoot, "scripts", "upgrade.mjs"), "--dry-run"], {
    cwd: root, env, encoding: "utf8"
  });
  assert.equal(fromSource.status, 0, fromSource.stderr);
  assert.equal(JSON.parse(fromSource.stdout).target, global.target);
});
