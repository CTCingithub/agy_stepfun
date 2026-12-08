#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { auditReleaseFiles, replaceDirectory, stagePluginTree } from "./release-files.mjs";

const defaultSourceRoot = fileURLToPath(new URL("../", import.meta.url));
const PLUGIN_NAME = "antigravity-stepfun";
const LEGACY_ENV_KEYS = new Set(["STEPFUN_CANDIDATE_ID"]);
const INSTALL_META_FILE = ".install-meta.json";

const VALUE_FLAGS = new Map([
  ["--scope", "scope"],
  ["--workspace", "workspace"],
  ["--target", "target"],
  ["--source", "source"],
  ["--roots", "roots"],
  ["--models", "models"],
  ["--default-model", "defaultModel"],
  ["--effort", "effort"],
  ["--concurrency", "concurrency"],
  ["--step-bin", "stepBin"],
  ["--node-bin", "nodeBin"]
]);

const BOOLEAN_FLAGS = new Map([
  ["--pin-node", "pinNode"],
  ["--force", "force"],
  ["--install-if-missing", "installIfMissing"],
  ["--if-present", "ifPresent"],
  ["--dry-run", "dryRun"]
]);

export function usageText() {
  return `Usage:
  node scripts/manage-plugin.mjs <install|upgrade|uninstall|status> [options]

Actions:
  install     Install the clean plugin bundle to Antigravity Desktop global or workspace plugins dir
  upgrade     Atomically upgrade an existing installation while preserving user MCP env customizations (alias: update)
  uninstall   Safely remove an installed antigravity-stepfun plugin directory
  status      Inspect the current installation state, paths, and non-sensitive configuration

Options:
  --scope <global|workspace>  Target scope (default: global)
  --workspace <dir>           Workspace root when --scope workspace (default: cwd)
  --target <dir>              Explicit installation directory (overrides --scope/--workspace)
  --source <dir>              Source antigravity-stepfun directory for install/upgrade
  --roots <d1,d2,...>         Set STEPFUN_ALLOWED_ROOTS (workspace install defaults to workspace dir)
  --models <m1,m2,...>        Set STEPFUN_ALLOWED_MODELS (base StepFun model names)
  --default-model <model>     Set STEPFUN_DEFAULT_MODEL
  --effort <level>            Set STEPFUN_DEFAULT_EFFORT (auto|off|minimal|low|medium|high|xhigh|max)
  --concurrency <1..20>       Set STEPFUN_MAX_CONCURRENCY (default: 2)
  --step-bin <path>           Set STEPFUN_STEP_BIN
  --node-bin <path>           Set MCP server, hook & sidecar command executable path
  --pin-node                  Pin MCP server, hook & sidecar commands to the current Node binary
  --force                     install: overwrite existing dir; uninstall: skip plugin.json name check
  --install-if-missing        upgrade: install cleanly if target does not exist yet
  --if-present                uninstall: exit 0 cleanly if target does not exist
  --dry-run                   Validate and print planned action without writing disk
  -h, --help                  Show this help
`;
}

export function parseCliArgs(argv) {
  const options = {};
  let action = null;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "-h" || token === "--help") {
      return { help: true, action };
    }
    if (!token.startsWith("-")) {
      if (action !== null) {
        throw new Error(`Unexpected positional argument: ${token}`);
      }
      if (!["install", "upgrade", "update", "uninstall", "status"].includes(token)) {
        throw new Error(`Unknown action "${token}". Expected install, upgrade, or uninstall.`);
      }
      action = token === "update" ? "upgrade" : token;
      continue;
    }

    const eq = token.indexOf("=");
    const flag = eq >= 0 ? token.slice(0, eq) : token;
    if (BOOLEAN_FLAGS.has(flag)) {
      if (eq >= 0) throw new Error(`${flag} does not accept a value.`);
      options[BOOLEAN_FLAGS.get(flag)] = true;
      continue;
    }
    if (VALUE_FLAGS.has(flag)) {
      const key = VALUE_FLAGS.get(flag);
      let value;
      if (eq >= 0) {
        value = token.slice(eq + 1);
      } else {
        if (index + 1 >= argv.length) throw new Error(`${flag} requires a value.`);
        value = argv[++index];
      }
      options[key] = value;
      continue;
    }
    throw new Error(`Unknown option: ${flag}`);
  }
  if (!action) {
    throw new Error("Missing action. Expected install, upgrade, or uninstall.");
  }
  return { help: false, action, options };
}

export function resolveInstallTarget(options, {
  cwd = process.cwd(),
  env = process.env,
  platform = process.platform
} = {}) {
  if (options.target !== undefined) {
    if (options.target.trim() === "") throw new Error("--target must not be empty.");
    if (options.scope !== undefined || options.workspace !== undefined) {
      throw new Error("--target cannot be combined with --scope or --workspace.");
    }
    return { scope: "custom", target: path.resolve(cwd, options.target), workspaceDir: null };
  }

  const scope = options.scope ?? "global";
  if (scope !== "global" && scope !== "workspace") {
    throw new Error(`--scope must be "global" or "workspace", got "${scope}".`);
  }
  if (scope === "global") {
    if (options.workspace !== undefined) {
      throw new Error("--workspace requires --scope workspace.");
    }
    const driveHome = env.HOMEDRIVE && env.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : "";
    const home = platform === "win32"
      ? (env.USERPROFILE || driveHome || env.HOME || os.homedir())
      : (env.HOME || env.USERPROFILE || os.homedir());
    if (!home) throw new Error("Cannot determine user home directory for global plugin install.");
    return {
      scope: "global",
      target: path.join(path.resolve(home), ".gemini", "config", "plugins", PLUGIN_NAME),
      workspaceDir: null
    };
  }

  const workspaceDir = path.resolve(cwd, options.workspace ?? ".");
  return {
    scope: "workspace",
    target: path.join(workspaceDir, ".agents", "plugins", PLUGIN_NAME),
    workspaceDir
  };
}

async function pathExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

function buildExplicitOverrides(options, { scope, workspaceDir, action }) {
  const envOverrides = {};
  if (options.roots !== undefined) envOverrides.STEPFUN_ALLOWED_ROOTS = options.roots;
  else if (action === "install" && scope === "workspace" && workspaceDir) {
    envOverrides.STEPFUN_ALLOWED_ROOTS = workspaceDir;
  }
  if (options.models !== undefined) envOverrides.STEPFUN_ALLOWED_MODELS = options.models;
  if (options.defaultModel !== undefined) envOverrides.STEPFUN_DEFAULT_MODEL = options.defaultModel;
  if (options.effort !== undefined) envOverrides.STEPFUN_DEFAULT_EFFORT = options.effort;
  if (options.concurrency !== undefined) envOverrides.STEPFUN_MAX_CONCURRENCY = options.concurrency;
  if (options.stepBin !== undefined) envOverrides.STEPFUN_STEP_BIN = options.stepBin;

  let commandOverride;
  if (options.nodeBin !== undefined) {
    if (options.nodeBin.trim() === "") throw new Error("--node-bin must not be empty.");
    commandOverride = options.nodeBin.trim();
  } else if (options.pinNode) {
    commandOverride = process.execPath;
  }
  return { envOverrides, commandOverride };
}

export function mergeMcpDocument({ templateDoc, existingDoc, envOverrides, commandOverride, preserveExisting }) {
  const nextDoc = structuredClone(templateDoc);
  const templateEntry = nextDoc?.mcpServers?.stepfun;
  const existingEntry = existingDoc?.mcpServers?.stepfun;
  if (!templateEntry || typeof templateEntry !== "object") {
    throw new Error("Template MCP configuration is missing mcpServers.stepfun.");
  }

  const mergedEnv = { ...(templateEntry.env ?? {}) };
  if (preserveExisting && existingEntry?.env && typeof existingEntry.env === "object") {
    for (const [key, value] of Object.entries(existingEntry.env)) {
      if (LEGACY_ENV_KEYS.has(key)) continue;
      if (typeof value === "string") mergedEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    mergedEnv[key] = value;
  }
  templateEntry.env = mergedEnv;

  if (commandOverride) {
    templateEntry.command = commandOverride;
  } else if (preserveExisting && typeof existingEntry?.command === "string" && existingEntry.command.trim() !== "") {
    templateEntry.command = existingEntry.command;
  }
  return nextDoc;
}

export function formatHookNodeCommand(nodeBin) {
  const trimmed = typeof nodeBin === "string" ? nodeBin.trim() : "";
  if (!trimmed || trimmed === "node") return "node ./hooks/slash-gate.mjs";
  const escaped = trimmed.replaceAll('"', '\\"');
  const quoted = /\s/u.test(trimmed) ? `"${escaped}"` : escaped;
  return `${quoted} ./hooks/slash-gate.mjs`;
}

function extractHookNodeCommand(hooksDoc) {
  const command = hooksDoc?.["step-worker-slash-gate"]?.PreToolUse?.[0]?.hooks?.[0]?.command;
  if (typeof command !== "string") return undefined;
  const suffix = " ./hooks/slash-gate.mjs";
  if (!command.endsWith(suffix)) return undefined;
  let prefix = command.slice(0, -suffix.length).trim();
  if (prefix.startsWith('"') && prefix.endsWith('"') && prefix.length >= 2) {
    prefix = prefix.slice(1, -1).replaceAll('\\"', '"');
  }
  return prefix && prefix !== "node" ? prefix : undefined;
}

export function mergeHooksDocument({
  templateHooks,
  existingHooks,
  existingMcpCommand,
  commandOverride,
  preserveExisting
}) {
  const nextHooks = structuredClone(templateHooks);
  const hookEntry = nextHooks?.["step-worker-slash-gate"]?.PreToolUse?.[0]?.hooks?.[0];
  if (!hookEntry || typeof hookEntry !== "object") {
    throw new Error("Template hooks.json is missing step-worker-slash-gate PreToolUse command.");
  }
  const pinnedNode = commandOverride
    || (preserveExisting ? (existingMcpCommand || extractHookNodeCommand(existingHooks)) : undefined);
  if (pinnedNode && pinnedNode !== "node") {
    hookEntry.command = formatHookNodeCommand(pinnedNode);
  }
  return nextHooks;
}

export function mergeSidecarDocument({
  templateSidecar,
  existingSidecar,
  existingMcpCommand,
  commandOverride,
  preserveExisting
}) {
  const nextSidecar = structuredClone(templateSidecar);
  if (!nextSidecar || typeof nextSidecar !== "object") {
    throw new Error("Template sidecar.json must be an object.");
  }
  const existingCmd = typeof existingSidecar?.command === "string" && existingSidecar.command.trim() !== ""
    ? existingSidecar.command.trim()
    : undefined;
  const pinnedNode = commandOverride
    || (preserveExisting ? (existingCmd && existingCmd !== "node" ? existingCmd : existingMcpCommand) : undefined);
  if (pinnedNode && pinnedNode !== "node") {
    nextSidecar.command = pinnedNode;
  }
  return nextSidecar;
}

async function resolveEffectiveSource({
  options,
  defaultSource,
  target,
  effectiveAction,
  cwd
}) {
  let effectiveSource = defaultSource;
  if (options.source !== undefined) {
    if (options.source.trim() === "") throw new Error("--source must not be empty.");
    effectiveSource = path.resolve(cwd, options.source);
  } else if (effectiveAction === "upgrade" && path.resolve(defaultSource) === path.resolve(target)) {
    const meta = await readJsonSafe(path.join(target, INSTALL_META_FILE));
    if (typeof meta?.sourceDir === "string" && meta.sourceDir.trim() !== "") {
      effectiveSource = path.resolve(meta.sourceDir);
    } else {
      throw new Error(
        `Cannot upgrade in-place from ${target} without ${INSTALL_META_FILE}. Pass --source <path/to/antigravity-stepfun>.`
      );
    }
  }

  if (path.resolve(effectiveSource) === path.resolve(target)) {
    throw new Error(`Source directory ${effectiveSource} matches target ${target}. Pass --source <path/to/antigravity-stepfun>.`);
  }
  const sourceManifest = await readJsonSafe(path.join(effectiveSource, "plugin.json"));
  if (sourceManifest?.name !== PLUGIN_NAME || !(await pathExists(path.join(effectiveSource, "src", "server.mjs")))) {
    throw new Error(`Source directory ${effectiveSource} is not a valid ${PLUGIN_NAME} source bundle.`);
  }
  return effectiveSource;
}

function validateConfigFromEnv(env, sourceRoot) {
  const expanded = {};
  for (const [key, value] of Object.entries(env)) {
    expanded[key] = String(value)
      .replaceAll("${PLUGIN_ROOT}", sourceRoot)
      .replaceAll("${PLUGIN_DATA}", os.tmpdir());
  }
  return loadConfig(expanded);
}

function verifyInstalledServer(pluginDir, envConfig) {
  const requests = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "install-verify", version: "1" } }
    },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }
  ];
  const expandedEnv = { ...process.env };
  for (const [key, value] of Object.entries(envConfig)) {
    expandedEnv[key] = String(value)
      .replaceAll("${PLUGIN_ROOT}", pluginDir)
      .replaceAll("${PLUGIN_DATA}", os.tmpdir());
  }
  expandedEnv.STEPFUN_LOG_LEVEL = "silent";
  const result = spawnSync(process.execPath, [path.join(pluginDir, "src", "server.mjs")], {
    cwd: pluginDir,
    env: expandedEnv,
    input: `${requests.map((item) => JSON.stringify(item)).join("\n")}\n`,
    encoding: "utf8",
    timeout: 5000
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Installed server verification failed (exit ${result.status}): ${result.stderr}`);
  }
  const replies = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const tools = replies.find((reply) => reply.id === 2)?.result?.tools;
  const names = Array.isArray(tools) ? tools.map((tool) => tool.name).sort() : [];
  if (names[0] !== "stepfun_delegate" || names[1] !== "stepfun_status" || names.length !== 2) {
    throw new Error(`Installed server reported unexpected tools: ${JSON.stringify(names)}`);
  }
}

export async function runPluginAction(action, options = {}, {
  sourceRoot = defaultSourceRoot,
  cwd = process.cwd(),
  env = process.env
} = {}) {
  const resolvedDefaultSource = path.resolve(sourceRoot);
  const { scope, target, workspaceDir } = resolveInstallTarget(options, { cwd, env });
  const targetExists = await pathExists(target);

  if (action === "status") {
    if (!targetExists) {
      return { ok: true, action, installed: false, scope, target };
    }
    const manifest = await readJsonSafe(path.join(target, "plugin.json"));
    const nativeCfg = await readJsonSafe(path.join(target, "mcp_config.json"));
    const hooksCfg = await readJsonSafe(path.join(target, "hooks.json"));
    const sidecarCfg = await readJsonSafe(path.join(target, "sidecars", "stepfun_settings", "sidecar.json"));
    const meta = await readJsonSafe(path.join(target, INSTALL_META_FILE));
    return {
      ok: true,
      action,
      installed: true,
      scope,
      target,
      name: manifest?.name ?? null,
      version: manifest?.version ?? null,
      sourceDir: meta?.sourceDir ?? null,
      updatedAt: meta?.updatedAt ?? null,
      command: nativeCfg?.mcpServers?.stepfun?.command ?? null,
      hookCommand: hooksCfg?.["step-worker-slash-gate"]?.PreToolUse?.[0]?.hooks?.[0]?.command ?? null,
      sidecarCommand: sidecarCfg?.command ?? null,
      env: nativeCfg?.mcpServers?.stepfun?.env ?? {}
    };
  }

  if (action === "uninstall") {
    if (!targetExists) {
      if (options.ifPresent) {
        return { ok: true, action, scope, target, removed: false, skipped: true, restartRequired: false };
      }
      throw new Error(`Plugin is not installed at ${target}. Pass --if-present to ignore missing installations.`);
    }
    const targetStat = await stat(target);
    if (!targetStat.isDirectory()) {
      throw new Error(`Refusing to uninstall non-directory target: ${target}`);
    }
    if (!options.force) {
      const manifest = await readJsonSafe(path.join(target, "plugin.json"));
      if (manifest?.name !== PLUGIN_NAME) {
        throw new Error(`Refusing to remove ${target}: plugin.json name is not "${PLUGIN_NAME}". Pass --force to override.`);
      }
    }
    if (!options.dryRun) {
      await rm(target, { recursive: true, force: true });
    }
    return {
      ok: true,
      action,
      scope,
      target,
      removed: !options.dryRun,
      dryRun: options.dryRun === true,
      restartRequired: true
    };
  }

  let isUpgrade = action === "upgrade";
  if (action === "install" && targetExists && !options.force) {
    throw new Error(`Plugin already exists at ${target}. Use "upgrade" to update while preserving config, or pass --force.`);
  }
  if (action === "upgrade" && !targetExists) {
    if (!options.installIfMissing) {
      throw new Error(`Plugin is not installed at ${target}. Run "install" first or pass --install-if-missing.`);
    }
    isUpgrade = false;
  }

  const preserveExisting = isUpgrade;
  const effectiveAction = isUpgrade ? "upgrade" : "install";
  const resolvedSource = await resolveEffectiveSource({
    options,
    defaultSource: resolvedDefaultSource,
    target,
    effectiveAction,
    cwd
  });
  const pkg = JSON.parse(await readFile(path.join(resolvedSource, "package.json"), "utf8"));
  const templateNative = JSON.parse(await readFile(path.join(resolvedSource, "mcp_config.json"), "utf8"));
  const templateSpec = JSON.parse(await readFile(path.join(resolvedSource, "mcp.json"), "utf8"));
  const templateHooks = JSON.parse(await readFile(path.join(resolvedSource, "hooks.json"), "utf8"));
  const templateSidecar = await readJsonSafe(path.join(resolvedSource, "sidecars", "stepfun_settings", "sidecar.json"));
  const existingNative = targetExists ? await readJsonSafe(path.join(target, "mcp_config.json")) : null;
  const existingSpec = targetExists ? await readJsonSafe(path.join(target, "mcp.json")) : null;
  const existingHooks = targetExists ? await readJsonSafe(path.join(target, "hooks.json")) : null;
  const existingSidecar = targetExists
    ? await readJsonSafe(path.join(target, "sidecars", "stepfun_settings", "sidecar.json"))
    : null;

  const { envOverrides, commandOverride } = buildExplicitOverrides(options, {
    scope,
    workspaceDir,
    action: effectiveAction
  });
  const nextNative = mergeMcpDocument({
    templateDoc: templateNative,
    existingDoc: existingNative,
    envOverrides,
    commandOverride,
    preserveExisting
  });
  const nextSpec = mergeMcpDocument({
    templateDoc: templateSpec,
    existingDoc: existingSpec,
    envOverrides,
    commandOverride,
    preserveExisting
  });
  const existingMcpCommand = existingNative?.mcpServers?.stepfun?.command ?? existingSpec?.mcpServers?.stepfun?.command;
  const nextHooks = mergeHooksDocument({
    templateHooks,
    existingHooks,
    existingMcpCommand,
    commandOverride,
    preserveExisting
  });
  const nextSidecar = templateSidecar
    ? mergeSidecarDocument({
      templateSidecar,
      existingSidecar,
      existingMcpCommand,
      commandOverride,
      preserveExisting
    })
    : null;

  validateConfigFromEnv(nextNative.mcpServers.stepfun.env, resolvedSource);
  validateConfigFromEnv(nextSpec.mcpServers.stepfun.env, resolvedSource);

  if (options.dryRun) {
    return {
      ok: true,
      action,
      scope,
      target,
      sourceDir: resolvedSource,
      version: pkg.version,
      dryRun: true,
      command: nextNative.mcpServers.stepfun.command,
      hookCommand: nextHooks["step-worker-slash-gate"].PreToolUse[0].hooks[0].command,
      sidecarCommand: nextSidecar?.command ?? null,
      env: nextNative.mcpServers.stepfun.env,
      restartRequired: true
    };
  }

  const parentDir = path.dirname(target);
  await mkdir(parentDir, { recursive: true });
  const stagingRoot = await mkdtemp(path.join(parentDir, `.${PLUGIN_NAME}-stage-`));
  const stagedPlugin = path.join(stagingRoot, PLUGIN_NAME);
  try {
    await stagePluginTree(resolvedSource, stagedPlugin, pkg.version);
    await writeFile(path.join(stagedPlugin, "mcp_config.json"), `${JSON.stringify(nextNative, null, 2)}\n`);
    await writeFile(path.join(stagedPlugin, "mcp.json"), `${JSON.stringify(nextSpec, null, 2)}\n`);
    await writeFile(path.join(stagedPlugin, "hooks.json"), `${JSON.stringify(nextHooks, null, 2)}\n`);
    if (nextSidecar) {
      await writeFile(
        path.join(stagedPlugin, "sidecars", "stepfun_settings", "sidecar.json"),
        `${JSON.stringify(nextSidecar, null, 2)}\n`
      );
    }
    await writeFile(path.join(stagedPlugin, INSTALL_META_FILE), `${JSON.stringify({
      pluginName: PLUGIN_NAME,
      version: pkg.version,
      scope,
      sourceDir: resolvedSource,
      updatedAt: new Date().toISOString()
    }, null, 2)}\n`);
    await auditReleaseFiles(stagedPlugin);
    verifyInstalledServer(stagedPlugin, nextNative.mcpServers.stepfun.env);
    await replaceDirectory(stagedPlugin, target);
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }

  return {
    ok: true,
    action,
    scope,
    target,
    sourceDir: resolvedSource,
    version: pkg.version,
    preservedExistingConfig: preserveExisting,
    command: nextNative.mcpServers.stepfun.command,
    hookCommand: nextHooks["step-worker-slash-gate"].PreToolUse[0].hooks[0].command,
    sidecarCommand: nextSidecar?.command ?? null,
    env: nextNative.mcpServers.stepfun.env,
    verifiedEntrypoint: true,
    restartRequired: true,
    note: "Fully quit and restart Antigravity Desktop App for changes to take effect."
  };
}

const invokedDirectly = import.meta.main ?? (process.argv[1]
  && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url);
if (invokedDirectly) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
      process.stdout.write(usageText());
    } else {
      const summary = await runPluginAction(parsed.action, parsed.options);
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    }
  } catch (error) {
    process.stderr.write(`Error: ${error.message}\n`);
    process.exitCode = 1;
  }
}
