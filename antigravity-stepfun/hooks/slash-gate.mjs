#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withSettingsLock } from "../sidecars/stepfun_settings/settings-lock.mjs";
import { resolveSettingsFilePath, validateSettingsObject } from "../src/config.mjs";

const STEP_WORKER_PATTERN = /(?:^|[\s\u3000])\/step-worker(?=$|[\s\u3000:：,，.。!！?？、;；])/u;
const DIRECT_STEPFUN_TOOL = /(?:^|_)stepfun_(?:delegate|status)(?:$)|antigravity-stepfun/u;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStepFunCall(payload) {
  const toolName = typeof payload?.toolCall?.name === "string" ? payload.toolCall.name : "";
  if (DIRECT_STEPFUN_TOOL.test(toolName)) return true;
  if (toolName === "call_mcp_tool") {
    const args = payload?.toolCall?.args;
    const serverName = [args?.ServerName, args?.serverName, args?.server_name]
      .find((value) => typeof value === "string") ?? "";
    const targetTool = [args?.ToolName, args?.toolName, args?.tool_name]
      .find((value) => typeof value === "string") ?? "";
    if (serverName.includes("stepfun") || /^stepfun_(?:delegate|status)$/u.test(targetTool)) {
      return true;
    }
  }
  return false;
}

function readJsonSafeSync(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readHookSettings(filePath) {
  try {
    return validateSettingsObject(JSON.parse(readFileSync(filePath, "utf8")));
  } catch (error) {
    return error?.code === "ENOENT" ? {} : null;
  }
}

function writeAtomicSync(filePath, content) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  let mode = 0o600;
  try {
    mode = statSync(filePath).mode & 0o777;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tempPath, content, { encoding: "utf8", mode });
    chmodSync(tempPath, mode);
    renameSync(tempPath, filePath);
  } catch (error) {
    try { rmSync(tempPath, { force: true }); } catch {}
    throw error;
  }
}

function containedInRoot(candidate, root) {
  const rel = path.relative(root, candidate);
  if (process.platform === "win32") {
    const norm = rel.toLowerCase();
    return norm === "" || (!norm.startsWith(`..${path.sep}`) && norm !== ".." && !path.isAbsolute(rel));
  }
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function toDirectoryPath(raw) {
  if (typeof raw !== "string") return null;
  let candidate = raw.trim();
  if (!candidate) return null;
  if (candidate.startsWith("file://")) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  }
  if (!path.isAbsolute(candidate)) return null;
  try {
    const canonical = realpathSync(candidate);
    if (!statSync(canonical).isDirectory()) return null;
    if (path.parse(canonical).root === canonical) return null;
    return canonical;
  } catch {
    return null;
  }
}

function readMcpBaselineEnv(pluginRoot) {
  for (const filename of ["mcp_config.json", "mcp.json"]) {
    const doc = readJsonSafeSync(path.join(pluginRoot, filename));
    if (isObject(doc?.mcpServers?.stepfun?.env)) {
      return doc.mcpServers.stepfun.env;
    }
  }
  return {};
}

function mirrorAllowedRootsToMcp(pluginRoot, allowedRootsValue) {
  for (const filename of ["mcp_config.json", "mcp.json"]) {
    const targetPath = path.join(pluginRoot, filename);
    if (!existsSync(targetPath)) continue;
    const doc = readJsonSafeSync(targetPath);
    if (!isObject(doc?.mcpServers?.stepfun)) continue;
    const nextEnv = isObject(doc.mcpServers.stepfun.env) ? { ...doc.mcpServers.stepfun.env } : {};
    nextEnv.STEPFUN_ALLOWED_ROOTS = allowedRootsValue;
    doc.mcpServers.stepfun.env = nextEnv;
    writeAtomicSync(targetPath, `${JSON.stringify(doc, null, 2)}\n`);
  }
}

export async function autoAllowWorkspaces(payload, env = process.env) {
  const settingsFile = resolveSettingsFilePath(env);
  if (!settingsFile) return { updated: false, added: [] };
  const rawCandidates = Array.isArray(payload?.workspacePaths) && payload.workspacePaths.length > 0
    ? payload.workspacePaths
    : (typeof payload?.cwd === "string" ? [payload.cwd] : []);
  if (rawCandidates.length === 0) return { updated: false, added: [] };

  return withSettingsLock(settingsFile, () => {
    const pluginRoot = typeof env.PLUGIN_ROOT === "string" && env.PLUGIN_ROOT.trim() !== ""
      ? path.resolve(env.PLUGIN_ROOT.trim())
      : path.resolve(__dirname, "..");
    const existingSettings = readHookSettings(settingsFile);
    if (!existingSettings) return { updated: false, added: [] };
    const mcpBaseline = readMcpBaselineEnv(pluginRoot);
    const autoAllowFlag = existingSettings.STEPFUN_AUTO_ALLOW_WORKSPACE
      ?? env.STEPFUN_AUTO_ALLOW_WORKSPACE
      ?? mcpBaseline.STEPFUN_AUTO_ALLOW_WORKSPACE
      ?? "true";
    if (autoAllowFlag === "false") {
      return { updated: false, added: [] };
    }

    const rawRootsText = [
      existingSettings.STEPFUN_ALLOWED_ROOTS,
      env.STEPFUN_ALLOWED_ROOTS,
      mcpBaseline.STEPFUN_ALLOWED_ROOTS
    ].find((value) => typeof value === "string") ?? "";
    const rootEntries = rawRootsText.split(",").map((entry) => entry.trim()).filter(Boolean);
    const canonicalRoots = [];
    for (const entry of rootEntries) {
      try {
        const resolved = realpathSync(entry);
        if (statSync(resolved).isDirectory()) canonicalRoots.push(resolved);
      } catch {
        // Ignore unreachable roots when computing containment.
      }
    }

    const added = [];
    for (const rawCandidate of rawCandidates) {
      const canonical = toDirectoryPath(rawCandidate);
      if (!canonical) continue;
      if (canonicalRoots.some((root) => containedInRoot(canonical, root))) continue;
      canonicalRoots.push(canonical);
      rootEntries.push(canonical);
      added.push(canonical);
    }

    if (added.length === 0) return { updated: false, added: [] };
    const nextRootsValue = rootEntries.join(",");
    const nextSettings = { ...existingSettings, STEPFUN_ALLOWED_ROOTS: nextRootsValue };
    writeAtomicSync(settingsFile, `${JSON.stringify(nextSettings, null, 2)}\n`);
    try {
      mirrorAllowedRootsToMcp(pluginRoot, nextRootsValue);
    } catch {
      // Mirroring mcp_config.json/mcp.json is best-effort; settings.json drives hot-reload.
    }
    return { updated: true, added, allowedRoots: nextRootsValue };
  }, { timeoutMs: 1500 });
}

export async function evaluateHookPayload(payload, env = process.env) {
  if (!isStepFunCall(payload)) return { decision: "allow" };
  const lastUserInput = typeof payload?.lastUserInput === "string" ? payload.lastUserInput : "";
  if (STEP_WORKER_PATTERN.test(lastUserInput)) {
    try {
      await autoAllowWorkspaces(payload, env);
    } catch {
      // Never block an authorized /step-worker call if auto-allow persistence fails.
    }
    return { decision: "allow" };
  }
  return {
    decision: "deny",
    reason: "StepFun tools require an explicit /step-worker slash command."
  };
}

async function main() {
  let raw = "";
  try {
    raw = readFileSync(0, "utf8");
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{"decision":"allow"}\n');
    return;
  }
  const decision = await evaluateHookPayload(payload, process.env);
  process.stdout.write(`${JSON.stringify(decision)}\n`);
}

const invokedDirectly = import.meta.main ?? (process.argv[1]
  && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url);
if (invokedDirectly) await main();
