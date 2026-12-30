import { accessSync, constants, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { THINKING_LEVELS } from "../contracts/index.mjs";
import { ServiceError } from "./errors.mjs";

export const DEFAULT_MAX_CONCURRENCY = 2;
export const MAX_CONCURRENCY_LIMIT = 20;
export const SETTINGS_KEYS = Object.freeze([
  "STEPFUN_ALLOWED_ROOTS",
  "STEPFUN_ALLOWED_MODELS",
  "STEPFUN_DEFAULT_MODEL",
  "STEPFUN_DEFAULT_EFFORT",
  "STEPFUN_MAX_CONCURRENCY",
  "STEPFUN_DEFAULT_TIMEOUT_MS",
  "STEPFUN_MAX_TIMEOUT_MS",
  "STEPFUN_STEP_BIN",
  "STEPFUN_ENABLE_RETRY",
  "STEPFUN_LOG_LEVEL",
  "STEPFUN_AUTO_ALLOW_WORKSPACE",
  "STEPFUN_UI_LANG"
]);

const LOG_LEVELS = new Set(["debug", "info", "warn", "error", "silent"]);
const UI_LANGUAGES = new Set(["en", "zh-CN"]);

function configError(message) {
  return new ServiceError("CONFIG_ERROR", message);
}

function readInteger(env, name, fallback, minimum, maximum, { allowEmpty = false } = {}) {
  const raw = env[name];
  if (raw === undefined || (allowEmpty && raw === "")) return fallback;
  if (typeof raw !== "string" || !/^\d+$/u.test(raw)) {
    throw configError(`${name} must be an integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw configError(`${name} must be between ${minimum} and ${maximum}.`);
  }
  return value;
}

function isExecutableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveStepBin(rawBin, env = process.env) {
  if (rawBin !== undefined && rawBin !== "") {
    const trimmed = typeof rawBin === "string" ? rawBin.trim() : "";
    if (!trimmed) throw configError("STEPFUN_STEP_BIN must not be blank.");
    if (trimmed !== "step") return trimmed;
  }

  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  if (process.platform === "win32") {
    for (const dir of pathDirs) {
      for (const name of ["step.exe", "step.cmd", "step.bat", "step"]) {
        if (isExecutableFile(path.join(dir, name))) return "step";
      }
    }
    const winCandidates = [];
    const userProfile = env.USERPROFILE || env.HOME;
    if (typeof userProfile === "string" && userProfile.length > 0) {
      winCandidates.push(path.join(userProfile, ".stepcode", "bin", "step.exe"));
    }
    if (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.length > 0) {
      winCandidates.push(path.join(env.LOCALAPPDATA, "stepcode", "bin", "step.exe"));
    }
    for (const candidate of winCandidates) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return "step";
  }

  for (const dir of pathDirs) {
    if (isExecutableFile(path.join(dir, "step"))) return "step";
  }

  const candidates = [];
  if (typeof env.HOME === "string" && env.HOME.length > 0) {
    candidates.push(
      path.join(env.HOME, ".stepcode", "bin", "step"),
      path.join(env.HOME, ".local", "bin", "step")
    );
  }
  candidates.push("/opt/homebrew/bin/step", "/usr/local/bin/step");

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return "step";
}

function extractBaseModel(model) {
  const separator = model.lastIndexOf(":");
  if (separator < 0) return model;
  const suffix = model.slice(separator + 1);
  if (!THINKING_LEVELS.includes(suffix)) return model;
  const base = model.slice(0, separator);
  if (base.trim() === "") throw configError("A thinking suffix requires a non-blank model name.");
  return base;
}

function parseAllowedModels(rawAllowed) {
  if (rawAllowed === undefined || rawAllowed === "") return Object.freeze([]);
  if (typeof rawAllowed !== "string") throw configError("STEPFUN_ALLOWED_MODELS must be a string.");
  const parts = rawAllowed.split(",");
  const seen = new Set();
  const models = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw configError("STEPFUN_ALLOWED_MODELS contains an empty entry.");
    const separator = trimmed.lastIndexOf(":");
    const suffix = separator < 0 ? undefined : trimmed.slice(separator + 1);
    if (THINKING_LEVELS.includes(suffix)) {
      throw configError("STEPFUN_ALLOWED_MODELS entries must be base model names without :effort suffixes.");
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      models.push(trimmed);
    }
  }
  return Object.freeze(models);
}

export function loadConfig(env = process.env) {
  try {
    const stepBin = resolveStepBin(env.STEPFUN_STEP_BIN, env);

    const rawRoots = env.STEPFUN_ALLOWED_ROOTS;
    const allowedRoots = rawRoots === undefined
      ? []
      : rawRoots.split(",").map((root) => root.trim()).filter(Boolean);
    for (const root of allowedRoots) {
      if (!path.isAbsolute(root)) throw configError("STEPFUN_ALLOWED_ROOTS entries must be absolute paths.");
    }

    const allowedModels = parseAllowedModels(env.STEPFUN_ALLOWED_MODELS);

    const rawModel = env.STEPFUN_DEFAULT_MODEL;
    let defaultModel;
    if (rawModel !== undefined && rawModel !== "") {
      if (!/\S/u.test(rawModel)) throw configError("STEPFUN_DEFAULT_MODEL must not be blank.");
      defaultModel = rawModel;
    }

    if (allowedModels.length > 0) {
      if (defaultModel === undefined) {
        defaultModel = allowedModels[0];
      } else {
        const baseModel = extractBaseModel(defaultModel);
        if (!allowedModels.includes(baseModel)) {
          throw configError("STEPFUN_DEFAULT_MODEL must be listed in STEPFUN_ALLOWED_MODELS.");
        }
      }
    }

    const rawEffort = env.STEPFUN_DEFAULT_EFFORT;
    if (rawEffort !== undefined && rawEffort !== "" && rawEffort !== "auto" && !THINKING_LEVELS.includes(rawEffort)) {
      throw configError("STEPFUN_DEFAULT_EFFORT is invalid.");
    }
    const rawThinking = env.STEPFUN_DEFAULT_THINKING;
    if (rawThinking !== undefined && rawThinking !== "" && !THINKING_LEVELS.includes(rawThinking)) {
      throw configError("STEPFUN_DEFAULT_THINKING is invalid.");
    }
    if (rawEffort !== undefined && rawEffort !== "" && rawThinking !== undefined && rawThinking !== "" && rawEffort !== rawThinking) {
      throw configError("STEPFUN_DEFAULT_EFFORT and STEPFUN_DEFAULT_THINKING conflict.");
    }
    const effortMode = rawEffort === "auto"
      ? "auto"
      : ((rawEffort !== undefined && rawEffort !== "") || (rawThinking !== undefined && rawThinking !== "") ? "fixed" : "cli");
    const defaultEffort = effortMode === "fixed"
      ? (rawEffort !== undefined && rawEffort !== "" ? rawEffort : rawThinking)
      : undefined;
    const defaultThinking = defaultEffort;

    const defaultTimeoutMs = readInteger(env, "STEPFUN_DEFAULT_TIMEOUT_MS", 120000, 1000, 600000);
    const maxTimeoutMs = readInteger(env, "STEPFUN_MAX_TIMEOUT_MS", 600000, 1000, 600000);
    if (defaultTimeoutMs > maxTimeoutMs) {
      throw configError("STEPFUN_DEFAULT_TIMEOUT_MS must not exceed STEPFUN_MAX_TIMEOUT_MS.");
    }

    const maxConcurrency = readInteger(
      env,
      "STEPFUN_MAX_CONCURRENCY",
      DEFAULT_MAX_CONCURRENCY,
      1,
      MAX_CONCURRENCY_LIMIT,
      { allowEmpty: true }
    );

    const maxOutputBytes = readInteger(env, "STEPFUN_MAX_OUTPUT_BYTES", 1048576, 1, 67108864);
    const maxStderrBytes = readInteger(env, "STEPFUN_MAX_STDERR_BYTES", 65536, 1, 16777216);
    const enableRetry = env.STEPFUN_ENABLE_RETRY === "true";
    const logLevel = env.STEPFUN_LOG_LEVEL ?? "info";
    if (!LOG_LEVELS.has(logLevel)) throw configError("STEPFUN_LOG_LEVEL is invalid.");

    const rawAutoAllow = env.STEPFUN_AUTO_ALLOW_WORKSPACE;
    if (rawAutoAllow !== undefined && rawAutoAllow !== "" && rawAutoAllow !== "true" && rawAutoAllow !== "false") {
      throw configError("STEPFUN_AUTO_ALLOW_WORKSPACE must be true or false.");
    }
    const autoAllowWorkspace = rawAutoAllow !== "false";

    const rawLang = env.STEPFUN_UI_LANG;
    if (rawLang !== undefined && rawLang !== "" && !UI_LANGUAGES.has(rawLang)) {
      throw configError("STEPFUN_UI_LANG must be en or zh-CN.");
    }
    const uiLang = rawLang && rawLang !== "" ? rawLang : "en";

    return Object.freeze({
      stepBin,
      allowedRoots: Object.freeze(allowedRoots),
      allowedModels,
      defaultModel,
      effortMode,
      defaultEffort,
      defaultThinking,
      defaultTimeoutMs,
      maxTimeoutMs,
      maxConcurrency,
      maxOutputBytes,
      maxStderrBytes,
      enableRetry,
      logLevel,
      autoAllowWorkspace,
      uiLang
    });
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw configError("Invalid server configuration.");
  }
}

export function resolveSettingsFilePath(env = process.env) {
  const explicit = typeof env.STEPFUN_SETTINGS_FILE === "string" ? env.STEPFUN_SETTINGS_FILE.trim() : "";
  if (explicit && !explicit.includes("${PLUGIN_DATA}")) {
    return path.resolve(explicit);
  }
  const stateDir = typeof env.STEPFUN_STATE_DIR === "string" ? env.STEPFUN_STATE_DIR.trim() : "";
  if (stateDir && !stateDir.includes("${PLUGIN_DATA}")) {
    return path.join(path.resolve(stateDir), "settings.json");
  }
  const pluginData = typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (pluginData && !pluginData.includes("${PLUGIN_DATA}")) {
    return path.join(path.resolve(pluginData), "state", "settings.json");
  }
  return null;
}

export function resolveLogFilePath(env = process.env) {
  const logDir = typeof env.STEPFUN_LOG_DIR === "string" ? env.STEPFUN_LOG_DIR.trim() : "";
  if (logDir && !logDir.includes("${PLUGIN_DATA}")) {
    return path.join(path.resolve(logDir), "step-worker.log");
  }
  const pluginData = typeof env.PLUGIN_DATA === "string" ? env.PLUGIN_DATA.trim() : "";
  if (pluginData && !pluginData.includes("${PLUGIN_DATA}")) {
    return path.join(path.resolve(pluginData), "logs", "step-worker.log");
  }
  return null;
}

function settingsSignature(stats) {
  return `1:${stats.dev}:${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
}

export function statSettingsSignature(settingsFile) {
  if (!settingsFile) return "0:0:0";
  try {
    return settingsSignature(statSync(settingsFile));
  } catch (error) {
    if (error?.code === "ENOENT") return "0:0:0";
    return "err";
  }
}

export function validateSettingsObject(parsed) {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw configError("StepFun settings file must be a JSON object.");
  }
  for (const key of SETTINGS_KEYS) {
    if (Object.hasOwn(parsed, key) && typeof parsed[key] !== "string") {
      throw configError(`${key} must be a string in the settings file.`);
    }
  }
  return parsed;
}

export function readSettingsOverrides(settingsFile) {
  if (!settingsFile) return { exists: false, mtimeMs: 0, size: 0, values: {} };
  let stats;
  let raw;
  try {
    stats = statSync(settingsFile);
    raw = readFileSync(settingsFile, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { exists: false, mtimeMs: 0, size: 0, values: {} };
    throw configError("Failed to read StepFun settings file.");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw configError("StepFun settings file contains invalid JSON.");
  }
  validateSettingsObject(parsed);
  const values = {};
  for (const key of SETTINGS_KEYS) {
    if (Object.hasOwn(parsed, key)) values[key] = parsed[key];
  }
  return { exists: true, signature: settingsSignature(stats), values };
}

export function loadEffectiveConfig(env = process.env) {
  const settingsFile = resolveSettingsFilePath(env);
  const overrides = readSettingsOverrides(settingsFile);
  const mergedEnv = overrides.exists ? { ...env, ...overrides.values } : { ...env };
  const config = loadConfig(mergedEnv);
  return {
    config,
    mergedEnv,
    settingsFile,
    signature: overrides.signature ?? "0:0:0"
  };
}

const OS_ENV_NAMES = Object.freeze([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL",
  "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR",
  "TMPDIR", "TEMP", "TMP",
  "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
  "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "STEP_CODING_AGENT_DIR", "STEP_CODING_AGENT_SESSION_DIR",
  "STEP_PROVIDER", "STEP_MODEL", "STEP_BASE_URL"
]);
const SAFE_PREFIXES = ["STEPFUN_"];
const TEST_PREFIXES = ["PROBE_", "FAKE_", "MCP_TEST_"];
const SECRET_NAME = /(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_?KEY|PRIVATE_?KEY)/iu;
const BLOCKED_ENV_NAMES = new Set(["STEPFUN_CANDIDATE_ID"]);

export function buildChildEnv(env = process.env, overrides = {}) {
  const childEnv = {};
  for (const name of OS_ENV_NAMES) {
    const value = env[name] ?? process.env[name];
    if (typeof value === "string" && !SECRET_NAME.test(name)) childEnv[name] = value;
  }
  const rawBin = typeof env.STEPFUN_STEP_BIN === "string" ? env.STEPFUN_STEP_BIN.trim() : "";
  const customStepBin = rawBin !== "" && rawBin !== "step";
  const prefixes = customStepBin ? [...SAFE_PREFIXES, ...TEST_PREFIXES] : SAFE_PREFIXES;
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string" || SECRET_NAME.test(name) || BLOCKED_ENV_NAMES.has(name)) continue;
    if (prefixes.some((prefix) => name.startsWith(prefix))) childEnv[name] = value;
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (typeof value === "string" && !SECRET_NAME.test(name) && !BLOCKED_ENV_NAMES.has(name)) childEnv[name] = value;
  }
  return childEnv;
}
