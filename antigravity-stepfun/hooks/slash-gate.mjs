#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withSettingsLock } from "../sidecars/stepfun_settings/settings-lock.mjs";
import { readPluginBaseline, resolveSettingsFilePath, validateSettingsObject } from "../src/config.mjs";

const STEP_WORKER_PATTERN = /^[ \t\u3000]*(?:(?:请|請|帮我|麻煩|麻烦|please|kindly)?[ \t\u3000]*(?:运行|执行|執行|调用|調用|使用|用|run|invoke|use)[ \t\u3000:：]+)?\/step-worker(?=$|[\s:：,，.。!！?？、;；])/iu;
const DIRECT_STEPFUN_TOOL = /(?:^|_)stepfun_(?:delegate|status)(?:$)|antigravity-stepfun/u;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DENIED = { decision: "deny", reason: "StepFun tools require an explicit /step-worker slash command." };

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isStepFunCall(payload) {
  const toolName = typeof payload?.toolCall?.name === "string" ? payload.toolCall.name : "";
  if (!toolName) return true;
  if (DIRECT_STEPFUN_TOOL.test(toolName)) return true;
  if (toolName === "call_mcp_tool") {
    const args = payload?.toolCall?.args;
    if (!isObject(args)) return true;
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

function isFullDelegation(toolCall) {
  if (!isObject(toolCall) || typeof toolCall.name !== "string") return false;
  const { name, args } = toolCall;
  const tool = name === "call_mcp_tool" ? args?.ToolName ?? args?.toolName ?? args?.tool_name : name;
  if (typeof tool !== "string" || !/(?:^|_)stepfun_delegate$/u.test(tool)) return false;
  const input = name === "call_mcp_tool" ? args?.Arguments ?? args?.arguments : args;
  return input?.profile === "full";
}

function hasExplicitInvocation(input) {
  let fence = null;
  for (const line of input.split(/\r\n?|\n/u)) {
    if (fence) {
      const close = /^[ \t]*([`~]+)[ \t]*$/u.exec(line);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) fence = null;
      continue;
    }
    const markerMatch = /^[ \t]*(`{3,}|~{3,})(.*)$/u.exec(line);
    if (markerMatch) {
      const [, marker, rest] = markerMatch;
      if (!(marker[0] === "`" && rest.includes(marker))) {
        fence = { char: marker[0], len: marker.length };
        continue;
      }
    }
    if (STEP_WORKER_PATTERN.test(line.replace(/(`+).*?\1/gu, "_"))) return true;
  }
  return false;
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
    writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode });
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
    const baseline = readPluginBaseline(env, pluginRoot);
    const autoAllowFlag = existingSettings.STEPFUN_AUTO_ALLOW_WORKSPACE
      ?? baseline.STEPFUN_AUTO_ALLOW_WORKSPACE
      ?? "true";
    if (autoAllowFlag === "false") {
      return { updated: false, added: [] };
    }

    const rawRootsText = existingSettings.STEPFUN_ALLOWED_ROOTS ?? baseline.STEPFUN_ALLOWED_ROOTS ?? "";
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
    return { updated: true, added, allowedRoots: nextRootsValue };
  }, { timeoutMs: 1500 });
}

export async function evaluateHookPayload(payload, env = process.env) {
  if (!isStepFunCall(payload)) return { decision: "allow" };
  const toolCall = payload?.toolCall;
  if (!isObject(toolCall) || typeof toolCall.name !== "string" || toolCall.name.trim() === "") {
    return DENIED;
  }
  if (toolCall.name === "call_mcp_tool" && !isObject(toolCall.args)) {
    return DENIED;
  }
  const lastUserInput = typeof payload?.lastUserInput === "string" ? payload.lastUserInput : "";
  if (!hasExplicitInvocation(lastUserInput)) return DENIED;
  // PreToolUse has no post-approval callback. A declined full call must grant nothing.
  if (isFullDelegation(toolCall)) {
    return { decision: "force_ask", reason: "Step Worker full access can run shell commands. Confirm this delegation." };
  }
  try {
    await autoAllowWorkspaces(payload, env);
  } catch {
    // Never block an authorized /step-worker call if auto-allow persistence fails.
  }
  return { decision: "allow" };
}

async function main() {
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    process.stdout.write(`${JSON.stringify(DENIED)}\n`);
    return;
  }
  try {
    const decision = await evaluateHookPayload(payload, process.env);
    process.stdout.write(`${JSON.stringify(decision)}\n`);
  } catch {
    process.stdout.write(`${JSON.stringify(DENIED)}\n`);
  }
}

const invokedDirectly = import.meta.main ?? (process.argv[1]
  && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url);
if (invokedDirectly) await main();
