#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SETTINGS_KEYS, loadConfig } from "../src/config.mjs";
import { isRelativeExecutablePath } from "../src/executable-paths.mjs";
import { auditReleaseFiles, replaceDirectory, stagePluginTree } from "./release-files.mjs";

const defaultSourceRoot = fileURLToPath(new URL("../", import.meta.url));
const PLUGIN_NAME = "antigravity-stepfun";
const SLASH_GATE_HOOK = "step-worker-slash-gate";
const LEGACY_ENV_KEYS = new Set(["STEPFUN_CANDIDATE_ID"]);
const INSTALL_META_FILE = ".install-meta.json";
const PUBLIC_ENV_KEYS = new Set([
  ...SETTINGS_KEYS,
  "STEPFUN_DEFAULT_THINKING",
  "STEPFUN_MAX_OUTPUT_BYTES",
  "STEPFUN_MAX_RAW_STREAM_BYTES",
  "STEPFUN_MAX_STDERR_BYTES",
  "STEPFUN_SETTINGS_FILE",
  "STEPFUN_STATE_DIR",
  "STEPFUN_LOG_DIR"
]);

function publicEnv(env) {
  if (!env || typeof env !== "object" || Array.isArray(env)) return {};
  return Object.fromEntries(
    Object.entries(env).filter(([name, value]) => PUBLIC_ENV_KEYS.has(name) && typeof value === "string")
  );
}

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
  upgrade     Atomically upgrade an existing installation while preserving user MCP and hook customizations (alias: update)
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
  --force                     install: replace an existing plugin; uninstall: skip plugin.json name check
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
        throw new Error(`Unknown action "${token}". Expected install, upgrade, uninstall, or status.`);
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
    throw new Error("Missing action. Expected install, upgrade, uninstall, or status.");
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
    await lstat(target);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

async function canonicalPath(location) {
  try {
    return await realpath(location);
  } catch (error) {
    // Resolve existing ancestors of a new target, but never follow a dangling link as a missing path.
    if (error?.code !== "ENOENT" || await pathExists(location)) throw error;
    const parent = path.dirname(location);
    if (parent === location) throw error;
    return path.join(await canonicalPath(parent), path.basename(location));
  }
}

function sameOrChild(parent, child) {
  const relative = path.relative(parent, child);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function resolveUpgradeTarget(options, { installRoot, cwd, env }) {
  const explicitTarget = options.target !== undefined || options.scope !== undefined || options.workspace !== undefined;
  const metaPath = path.join(installRoot, INSTALL_META_FILE);
  if (explicitTarget || !(await pathExists(metaPath))) return resolveInstallTarget(options, { cwd, env });

  const meta = await readJsonSafe(metaPath);
  if (meta?.pluginName !== PLUGIN_NAME || !["global", "workspace", "custom"].includes(meta.scope)) {
    throw new Error(`Invalid ${INSTALL_META_FILE} in ${installRoot}. Specify --target or --scope explicitly.`);
  }
  return { scope: meta.scope, target: installRoot, workspaceDir: null };
}

function resolveBinOverride(value, cwd) {
  return isRelativeExecutablePath(value) ? path.resolve(cwd, value) : value;
}

function buildExplicitOverrides(options, { scope, workspaceDir, action, cwd }) {
  const envOverrides = {};
  if (options.roots !== undefined) envOverrides.STEPFUN_ALLOWED_ROOTS = options.roots;
  else if (action === "install" && scope === "workspace" && workspaceDir) {
    envOverrides.STEPFUN_ALLOWED_ROOTS = workspaceDir;
  }
  if (options.models !== undefined) envOverrides.STEPFUN_ALLOWED_MODELS = options.models;
  if (options.defaultModel !== undefined) envOverrides.STEPFUN_DEFAULT_MODEL = options.defaultModel;
  if (options.effort !== undefined) envOverrides.STEPFUN_DEFAULT_EFFORT = options.effort;
  if (options.concurrency !== undefined) envOverrides.STEPFUN_MAX_CONCURRENCY = options.concurrency;
  if (options.stepBin !== undefined) {
    const stepBin = options.stepBin.trim();
    envOverrides.STEPFUN_STEP_BIN = stepBin ? resolveBinOverride(stepBin, cwd) : options.stepBin;
  }

  let commandOverride;
  if (options.nodeBin !== undefined) {
    if (options.nodeBin.trim() === "") throw new Error("--node-bin must not be empty.");
    commandOverride = resolveBinOverride(options.nodeBin.trim(), cwd);
  } else if (options.pinNode) {
    commandOverride = process.execPath;
  }
  return { envOverrides, commandOverride };
}

export function mergeMcpDocument({ templateDoc, existingDoc, envOverrides = {}, commandOverride, preserveExisting }) {
  const nextDoc = structuredClone(templateDoc);
  const templateEntry = nextDoc?.mcpServers?.stepfun;
  const existingEntry = existingDoc?.mcpServers?.stepfun;
  if (!templateEntry || typeof templateEntry !== "object") {
    throw new Error("Template MCP configuration is missing mcpServers.stepfun.");
  }

  if (preserveExisting) {
    const userEntry = existingEntry && typeof existingEntry === "object" && !Array.isArray(existingEntry)
      ? existingEntry
      : {};
    nextDoc.mcpServers = {
      ...nextDoc.mcpServers,
      ...existingDoc?.mcpServers,
      stepfun: { ...userEntry, ...templateEntry }
    };
  }

  const mergedEntry = nextDoc.mcpServers.stepfun;
  const mergedEnv = { ...(mergedEntry.env ?? {}) };
  if (preserveExisting && existingEntry?.env && typeof existingEntry.env === "object") {
    for (const [key, value] of Object.entries(existingEntry.env)) {
      if (LEGACY_ENV_KEYS.has(key)) continue;
      if (typeof value === "string") mergedEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(envOverrides)) {
    mergedEnv[key] = value;
  }
  const previousEnv = existingEntry?.env;
  if (previousEnv?.STEPFUN_DEFAULT_THINKING !== undefined && previousEnv.STEPFUN_DEFAULT_EFFORT === undefined) {
    // A new template default must not override an installation's legacy alias.
    if (Object.hasOwn(envOverrides, "STEPFUN_DEFAULT_EFFORT")) delete mergedEnv.STEPFUN_DEFAULT_THINKING;
    else delete mergedEnv.STEPFUN_DEFAULT_EFFORT;
  }
  mergedEntry.env = mergedEnv;

  if (commandOverride) {
    mergedEntry.command = commandOverride;
  } else if (preserveExisting && typeof existingEntry?.command === "string" && existingEntry.command.trim() !== "") {
    mergedEntry.command = existingEntry.command;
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

function findSlashGateHook(hooksDoc) {
  const groups = hooksDoc?.[SLASH_GATE_HOOK]?.PreToolUse;
  if (!Array.isArray(groups)) return undefined;
  for (const [groupIndex, group] of groups.entries()) {
    if (!Array.isArray(group?.hooks)) continue;
    for (const [hookIndex, hook] of group.hooks.entries()) {
      if (typeof hook?.command !== "string") continue;
      const match = /^(?:"([^"]+)"|(\S+))\s+(?:\.\/)?hooks[\\/]slash-gate\.mjs(?:\s|$)/u.exec(hook.command.trim());
      if (!match) continue;
      const nodeBin = (match[1] ?? match[2]).replaceAll('\\"', '"');
      return { groupIndex, group, hookIndex, hook, nodeBin: nodeBin === "node" ? undefined : nodeBin };
    }
  }
  return undefined;
}

export function mergeHooksDocument({
  templateHooks,
  existingHooks,
  existingMcpCommand,
  commandOverride,
  preserveExisting
}) {
  const nextHooks = structuredClone(templateHooks);
  const templateGate = nextHooks?.[SLASH_GATE_HOOK];
  const templateGroup = templateGate?.PreToolUse?.[0];
  const hookEntry = templateGroup?.hooks?.[0];
  if (!hookEntry || typeof hookEntry !== "object") {
    throw new Error("Template hooks.json is missing step-worker-slash-gate PreToolUse command.");
  }
  const existing = preserveExisting ? findSlashGateHook(existingHooks) : undefined;
  const pinnedNode = commandOverride
    || (preserveExisting ? (existing?.nodeBin || existingMcpCommand) : undefined);
  if (pinnedNode && pinnedNode !== "node") {
    hookEntry.command = formatHookNodeCommand(pinnedNode);
  }
  if (!preserveExisting) return nextHooks;

  const existingGate = existingHooks?.[SLASH_GATE_HOOK];
  const mergedGate = { ...existingGate, ...templateGate };
  if (existing) {
    if (existing.hook.timeout !== undefined) hookEntry.timeout = existing.hook.timeout;
    const hooks = [...existing.group.hooks];
    hooks[existing.hookIndex] = hookEntry;
    const groups = [...existingGate.PreToolUse];
    groups[existing.groupIndex] = { ...existing.group, ...templateGroup, hooks };
    mergedGate.PreToolUse = groups;
  } else if (Array.isArray(existingGate?.PreToolUse)) {
    mergedGate.PreToolUse = [...templateGate.PreToolUse, ...existingGate.PreToolUse];
  }
  return { ...existingHooks, ...nextHooks, [SLASH_GATE_HOOK]: mergedGate };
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
  if (preserveExisting && existingSidecar?.env && typeof existingSidecar.env === "object" && !Array.isArray(existingSidecar.env)) {
    const preservedEnv = Object.fromEntries(
      Object.entries(existingSidecar.env).filter(([, value]) => typeof value === "string")
    );
    nextSidecar.env = { ...(nextSidecar.env ?? {}), ...preservedEnv };
  }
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
  } else if (effectiveAction === "upgrade" && await canonicalPath(defaultSource) === await canonicalPath(target)) {
    const meta = await readJsonSafe(path.join(target, INSTALL_META_FILE));
    if (typeof meta?.sourceDir === "string" && meta.sourceDir.trim() !== "") {
      effectiveSource = path.resolve(meta.sourceDir);
    } else {
      throw new Error(
        `Cannot upgrade in-place from ${target} without ${INSTALL_META_FILE}. Pass --source <path/to/antigravity-stepfun>.`
      );
    }
  }

  const realSource = await canonicalPath(effectiveSource);
  const realTarget = await canonicalPath(target);
  if (sameOrChild(effectiveSource, target) || sameOrChild(target, effectiveSource)
    || sameOrChild(realSource, realTarget) || sameOrChild(realTarget, realSource)) {
    throw new Error(`Source and target directories overlap: ${effectiveSource} and ${target}. Choose separate directories.`);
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

const VERIFY_BASE_ENV_KEYS = [
  "PATH", "HOME", "USERPROFILE", "SYSTEMROOT", "COMSPEC",
  "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "PATHEXT", "APPDATA", "LOCALAPPDATA"
];

function verifyInstalledServer(pluginDir, envConfig) {
  const pluginData = mkdtempSync(path.join(path.dirname(pluginDir), "verify-data-"));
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
  const expandedEnv = { STEPFUN_SETTINGS_FILE: "", STEPFUN_DEFAULT_THINKING: "" };
  for (const key of VERIFY_BASE_ENV_KEYS) {
    if (process.env[key] !== undefined) expandedEnv[key] = process.env[key];
  }
  for (const [key, value] of Object.entries(envConfig)) {
    expandedEnv[key] = String(value)
      .replaceAll("${PLUGIN_ROOT}", pluginDir)
      .replaceAll("${PLUGIN_DATA}", pluginData);
  }
  expandedEnv.STEPFUN_STATE_DIR = path.join(pluginData, "state");
  expandedEnv.STEPFUN_LOG_DIR = path.join(pluginData, "logs");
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
  env = process.env,
  useInstallLocation = false
} = {}) {
  const resolvedDefaultSource = path.resolve(sourceRoot);
  const { scope, target, workspaceDir } = action === "upgrade" && useInstallLocation
    ? await resolveUpgradeTarget(options, { installRoot: resolvedDefaultSource, cwd, env })
    : resolveInstallTarget(options, { cwd, env });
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
      hookCommand: findSlashGateHook(hooksCfg)?.hook.command ?? null,
      sidecarCommand: sidecarCfg?.command ?? null,
      env: publicEnv(nativeCfg?.mcpServers?.stepfun?.env)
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

  if (targetExists) {
    const manifest = await readJsonSafe(path.join(target, "plugin.json"));
    if (manifest?.name !== PLUGIN_NAME) {
      throw new Error(`Refusing to replace ${target}: plugin.json name is not "${PLUGIN_NAME}".`);
    }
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
    action: effectiveAction,
    cwd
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
      hookCommand: findSlashGateHook(nextHooks)?.hook.command ?? null,
      sidecarCommand: nextSidecar?.command ?? null,
      env: publicEnv(nextNative.mcpServers.stepfun.env),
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
    hookCommand: findSlashGateHook(nextHooks)?.hook.command ?? null,
    sidecarCommand: nextSidecar?.command ?? null,
    env: publicEnv(nextNative.mcpServers.stepfun.env),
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
