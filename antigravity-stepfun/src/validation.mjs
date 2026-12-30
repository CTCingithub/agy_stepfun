import path from "node:path";
import { THINKING_LEVELS } from "./contract.mjs";
import { resolveModelThinking } from "./argv.mjs";
import { ServiceError } from "./errors.mjs";

const DELEGATE_KEYS = new Set(["prompt", "cwd", "model", "effort", "thinking", "profile", "approvalMode", "timeoutMs"]);
const PROFILES = new Set(["read-only", "workspace-write", "full"]);
const APPROVAL_MODES = new Set(["deny", "allow"]);

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function invalid(message) {
  return new ServiceError("INVALID_ARGUMENT", message);
}

function characterLength(value) {
  return Array.from(value).length;
}

function requireNonBlank(value, field, maxLength = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== "string" || value.length === 0) throw invalid(`${field} must be a non-empty string.`);
  if (value.includes("\0")) throw invalid(`${field} must not contain NUL characters.`);
  if (characterLength(value) > maxLength) throw invalid(`${field} is too long.`);
  if (!/\S/u.test(value)) throw invalid(`${field} must contain a non-whitespace character.`);
}

export function validateToolArguments(tool, value, config, platform = process.platform) {
  const args = value === undefined ? {} : value;
  if (!isObject(args)) throw invalid("Tool arguments must be an object.");

  if (tool === "stepfun_status") {
    if (Object.keys(args).length !== 0) throw invalid("stepfun_status does not accept arguments.");
    return {};
  }

  if (tool !== "stepfun_delegate") throw invalid("Unknown tool.");
  for (const key of Object.keys(args)) {
    if (!DELEGATE_KEYS.has(key)) throw invalid(`Unknown argument: ${key}.`);
  }

  if (!Object.hasOwn(args, "prompt")) throw invalid("prompt is required.");
  if (!Object.hasOwn(args, "cwd")) throw invalid("cwd is required.");
  requireNonBlank(args.prompt, "prompt", 32000);
  requireNonBlank(args.cwd, "cwd");
  if (args.prompt.startsWith("@")) {
    throw invalid("prompt must not start with an @file reference. Describe the task and file path in words.");
  }
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (!pathApi.isAbsolute(args.cwd)) {
    throw invalid("cwd must be an absolute path.");
  }

  let model = config.defaultModel;
  let modelSource = "config";
  if (Object.hasOwn(args, "model")) {
    requireNonBlank(args.model, "model");
    model = args.model;
    modelSource = "argument";
  }
  if (Object.hasOwn(args, "effort") && !THINKING_LEVELS.includes(args.effort)) {
    throw invalid("effort must be off, minimal, low, medium, high, xhigh, or max.");
  }
  if (Object.hasOwn(args, "thinking") && !THINKING_LEVELS.includes(args.thinking)) {
    throw invalid("thinking must be off, minimal, low, medium, high, xhigh, or max.");
  }
  if (args.effort !== undefined && args.thinking !== undefined && args.effort !== args.thinking) {
    throw invalid("effort and thinking must match when both are provided.");
  }
  const requestedEffort = args.effort ?? args.thinking;
  const selected = resolveModelThinking(model, requestedEffort, config.defaultEffort ?? config.defaultThinking, modelSource);
  model = selected.model;

  if (Array.isArray(config.allowedModels) && config.allowedModels.length > 0) {
    let baseModel = model;
    if (typeof model === "string") {
      const separator = model.lastIndexOf(":");
      const suffix = separator < 0 ? undefined : model.slice(separator + 1);
      if (THINKING_LEVELS.includes(suffix)) baseModel = model.slice(0, separator);
    }
    if (!baseModel || !config.allowedModels.includes(baseModel)) {
      throw new ServiceError(
        modelSource === "config" ? "CONFIG_ERROR" : "INVALID_ARGUMENT",
        `Model "${baseModel ?? ""}" is not in STEPFUN_ALLOWED_MODELS (${config.allowedModels.join(", ")}).`
      );
    }
  }

  const profile = args.profile === undefined ? "read-only" : args.profile;
  if (!PROFILES.has(profile)) throw invalid("profile must be read-only, workspace-write, or full.");
  const approvalMode = args.approvalMode === undefined ? "deny" : args.approvalMode;
  if (!APPROVAL_MODES.has(approvalMode)) throw invalid("approvalMode must be deny or allow.");
  if (profile === "full" && approvalMode !== "allow") {
    throw invalid("The full profile requires explicit approvalMode: allow.");
  }

  const timeoutMs = args.timeoutMs === undefined ? config.defaultTimeoutMs : args.timeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) {
    throw invalid("timeoutMs must be an integer between 1000 and 600000.");
  }
  if (timeoutMs > config.maxTimeoutMs) {
    throw invalid(`timeoutMs must not exceed ${config.maxTimeoutMs}.`);
  }

  return { prompt: args.prompt, cwd: args.cwd, model, thinking: selected.thinking, profile, approvalMode, timeoutMs };
}
