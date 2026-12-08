#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { statusArgv } from "../../src/argv.mjs";
import {
  DEFAULT_MAX_CONCURRENCY,
  SETTINGS_KEYS,
  buildChildEnv,
  loadConfig,
  readSettingsOverrides,
  resolveLogFilePath
} from "../../src/config.mjs";
import { STATUS_BOOLEAN_FIELDS, STATUS_STRING_FIELDS } from "../../src/contract.mjs";
import { parseCliOutput, redactText, statusPayload } from "../../src/parser.mjs";
import { runCliProcess } from "../../src/process.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIND_HOST = "127.0.0.1";
const MAX_BODY_BYTES = 64 * 1024;

const DEFAULT_VALUES = Object.freeze({
  STEPFUN_ALLOWED_ROOTS: "",
  STEPFUN_ALLOWED_MODELS: "",
  STEPFUN_DEFAULT_MODEL: "",
  STEPFUN_DEFAULT_EFFORT: "auto",
  STEPFUN_MAX_CONCURRENCY: String(DEFAULT_MAX_CONCURRENCY),
  STEPFUN_DEFAULT_TIMEOUT_MS: "120000",
  STEPFUN_MAX_TIMEOUT_MS: "600000",
  STEPFUN_STEP_BIN: "",
  STEPFUN_ENABLE_RETRY: "false",
  STEPFUN_LOG_LEVEL: "info",
  STEPFUN_AUTO_ALLOW_WORKSPACE: "true",
  STEPFUN_UI_LANG: "en"
});

const NON_EMPTY_DEFAULTS = new Set([
  "STEPFUN_MAX_CONCURRENCY",
  "STEPFUN_DEFAULT_TIMEOUT_MS",
  "STEPFUN_MAX_TIMEOUT_MS",
  "STEPFUN_ENABLE_RETRY",
  "STEPFUN_LOG_LEVEL",
  "STEPFUN_AUTO_ALLOW_WORKSPACE",
  "STEPFUN_UI_LANG"
]);

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sendJson(res, statusCode, payload) {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function resolveSidecarSettingsFile(options, env, pluginRoot) {
  if (typeof options.settingsFile === "string" && options.settingsFile.trim() !== "") {
    return path.resolve(options.settingsFile.trim());
  }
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
  return path.join(pluginRoot, "settings.local.json");
}

function readJsonSafeSync(filePath) {
  try {
    return JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function readMcpBaselineEnv(pluginRoot) {
  const baseline = {};
  for (const filename of ["mcp_config.json", "mcp.json"]) {
    const doc = readJsonSafeSync(path.join(pluginRoot, filename));
    const serverEnv = doc?.mcpServers?.stepfun?.env;
    if (!isObject(serverEnv)) continue;
    for (const key of SETTINGS_KEYS) {
      if (typeof serverEnv[key] === "string") {
        baseline[key] = serverEnv[key];
      }
    }
    break;
  }
  return baseline;
}

async function writeFileAtomic(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function syncMcpConfigs(pluginRoot, normalizedSettings) {
  const synced = [];
  for (const filename of ["mcp_config.json", "mcp.json"]) {
    const targetPath = path.join(pluginRoot, filename);
    if (!existsSync(targetPath)) continue;
    const doc = readJsonSafeSync(targetPath);
    if (!isObject(doc?.mcpServers?.stepfun)) continue;
    const existingEnv = isObject(doc.mcpServers.stepfun.env) ? doc.mcpServers.stepfun.env : {};
    const nextEnv = { ...existingEnv };
    for (const key of SETTINGS_KEYS) {
      nextEnv[key] = normalizedSettings[key];
    }
    doc.mcpServers.stepfun.env = nextEnv;
    await writeFileAtomic(targetPath, `${JSON.stringify(doc, null, 2)}\n`);
    synced.push(filename);
  }
  return synced;
}

function resolveSidecarLogFile(options, env, settingsFile) {
  if (typeof options.logFile === "string" && options.logFile.trim() !== "") {
    return path.resolve(options.logFile.trim());
  }
  const resolved = resolveLogFilePath(env);
  if (resolved) return resolved;
  return path.join(path.dirname(settingsFile), "..", "logs", "step-worker.log");
}

function inspectLogFiles(logFile) {
  let bytes = 0;
  let exists = false;
  for (const candidate of [logFile, `${logFile}.1`]) {
    try {
      const stats = statSync(candidate);
      if (stats.isFile()) {
        bytes += stats.size;
        exists = true;
      }
    } catch {
      // Ignore missing log files.
    }
  }
  return { logFile, logFileBytes: bytes, logExists: exists };
}

function normalizeModelListValue(value) {
  if (typeof value !== "string") return "";
  const parts = value.split(/[,，;；\r\n]+/u).map((entry) => entry.trim()).filter(Boolean);
  const unique = [];
  const seen = new Set();
  for (const part of parts) {
    if (!seen.has(part)) {
      seen.add(part);
      unique.push(part);
    }
  }
  return unique.join(",");
}

function normalizeCandidateSettings(rawInput, currentEnv, existingOverrides = {}) {
  if (!isObject(rawInput)) {
    return { error: { status: 400, code: "INVALID_ARGUMENT", message: "Request body must be a JSON object." } };
  }
  for (const key of Object.keys(rawInput)) {
    if (!SETTINGS_KEYS.includes(key)) {
      return { error: { status: 400, code: "INVALID_ARGUMENT", message: `Unsupported setting key: ${key}` } };
    }
  }
  const normalized = {};
  const persisted = {};
  for (const key of SETTINGS_KEYS) {
    const provided = Object.hasOwn(rawInput, key);
    const value = provided ? rawInput[key] : currentEnv[key];
    if (value !== undefined && typeof value !== "string") {
      return { error: { status: 400, code: "INVALID_ARGUMENT", message: `${key} must be a string.` } };
    }
    let trimmed = typeof value === "string" ? value.trim() : "";
    if (key === "STEPFUN_ALLOWED_MODELS" && trimmed !== "") {
      trimmed = normalizeModelListValue(trimmed);
    }
    if (trimmed === "" && NON_EMPTY_DEFAULTS.has(key)) {
      normalized[key] = DEFAULT_VALUES[key];
    } else {
      normalized[key] = typeof value === "string"
        ? (key === "STEPFUN_DEFAULT_MODEL" ? value : trimmed)
        : DEFAULT_VALUES[key];
    }
    if (provided || Object.hasOwn(existingOverrides, key) || normalized[key] !== DEFAULT_VALUES[key]) {
      if (key === "STEPFUN_STEP_BIN" && normalized[key] === "" && !provided && !Object.hasOwn(existingOverrides, key)) {
        continue;
      }
      if (key === "STEPFUN_STEP_BIN" && normalized[key] === "" && !Object.hasOwn(existingOverrides, key) && currentEnv[key] === "") {
        continue;
      }
      persisted[key] = normalized[key];
    }
  }
  if (Object.hasOwn(rawInput, "STEPFUN_ALLOWED_MODELS") && !Object.hasOwn(rawInput, "STEPFUN_DEFAULT_MODEL")) {
    const nextModels = normalized.STEPFUN_ALLOWED_MODELS
      ? normalized.STEPFUN_ALLOWED_MODELS.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
    const currentDef = normalized.STEPFUN_DEFAULT_MODEL.trim();
    const sep = currentDef.lastIndexOf(":");
    const baseDef = sep > 0 ? currentDef.slice(0, sep) : currentDef;
    if (nextModels.length > 0 && (!currentDef || !nextModels.includes(baseDef))) {
      normalized.STEPFUN_DEFAULT_MODEL = nextModels[0];
      persisted.STEPFUN_DEFAULT_MODEL = nextModels[0];
    } else if (nextModels.length === 0 && currentDef) {
      normalized.STEPFUN_DEFAULT_MODEL = "";
      persisted.STEPFUN_DEFAULT_MODEL = "";
    }
  }
  return { normalized, persisted };
}

function injectBootScript(html, boot) {
  const bootTag = `<script>window.__SIDECAR_BOOT__=${JSON.stringify(boot)};</script>`;
  if (html.includes("</head>")) {
    return html.replace("</head>", `${bootTag}\n</head>`);
  }
  return `${bootTag}\n${html}`;
}

async function readJsonBody(req) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds limit.");
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks, bytes).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

function safeStatusSnapshot(parsed) {
  const payload = statusPayload(parsed);
  const notReady = new Set([
    "not_ready", "unauthenticated", "logged_out", "logged-out",
    "login_required", "auth_required", "authentication_required", "expired"
  ]);
  if (STATUS_BOOLEAN_FIELDS.some((field) => payload[field] === false)) {
    return { authenticated: false, code: "AUTH_REQUIRED" };
  }
  if (typeof payload.status === "string" && notReady.has(payload.status.toLowerCase())) {
    return { authenticated: false, code: "AUTH_REQUIRED" };
  }
  const safe = {};
  for (const field of STATUS_BOOLEAN_FIELDS) {
    if (typeof payload[field] === "boolean") safe[field] = payload[field];
  }
  for (const field of STATUS_STRING_FIELDS) {
    const val = payload[field];
    if (typeof val === "string" && val.trim() && val.length <= 128 && redactText(val) === val) {
      safe[field] = val;
    }
  }
  if (Object.keys(safe).length === 0) return { authenticated: false, code: "AUTH_CHECK_FAILED" };
  return { authenticated: true, status: safe };
}

export function createSettingsSidecar(options = {}) {
  const env = options.env ?? process.env;
  const pluginRoot = path.resolve(options.pluginRoot ?? path.resolve(__dirname, "../.."));
  const uiHtmlPath = path.resolve(options.uiHtmlPath ?? path.join(__dirname, "ui.html"));
  const settingsFile = resolveSidecarSettingsFile(options, env, pluginRoot);
  const logFile = resolveSidecarLogFile(options, env, settingsFile);
  const syncMcp = options.syncMcpFiles !== false;
  const runner = options.runner ?? runCliProcess;
  const envPort = Number.parseInt(env.ANTIGRAVITY_SIDECAR_WEB_PORT || "", 10);
  const listenPort = options.port !== undefined
    ? options.port
    : (Number.isFinite(envPort) ? envPort : 0);
  const uiAuth = String(
    options.token
      ?? env.ANTIGRAVITY_SIDECAR_UI_TOKEN
      ?? env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN
      ?? env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
      ?? ""
  ).trim();

  const computeState = () => {
    const mcpBaseline = readMcpBaselineEnv(pluginRoot);
    let overrideInfo = { exists: false, values: {} };
    let overrideError = null;
    try {
      overrideInfo = readSettingsOverrides(settingsFile);
    } catch (error) {
      overrideError = error;
    }
    const settings = { ...DEFAULT_VALUES };
    for (const key of SETTINGS_KEYS) {
      if (typeof mcpBaseline[key] === "string" && mcpBaseline[key] !== "") settings[key] = mcpBaseline[key];
      if (typeof env[key] === "string" && env[key] !== "") settings[key] = env[key];
      if (typeof overrideInfo.values[key] === "string") settings[key] = overrideInfo.values[key];
    }
    const mergedEnv = { ...env, ...settings };
    let effective = null;
    let configError = overrideError;
    if (!configError) {
      try {
        const parsed = loadConfig(mergedEnv);
        effective = {
          stepBin: parsed.stepBin,
          allowedRoots: [...parsed.allowedRoots],
          allowedModels: [...parsed.allowedModels],
          defaultModel: parsed.defaultModel ?? null,
          effortMode: parsed.effortMode,
          defaultEffort: parsed.defaultEffort ?? null,
          maxConcurrency: parsed.maxConcurrency,
          defaultTimeoutMs: parsed.defaultTimeoutMs,
          maxTimeoutMs: parsed.maxTimeoutMs,
          enableRetry: parsed.enableRetry,
          logLevel: parsed.logLevel,
          autoAllowWorkspace: parsed.autoAllowWorkspace,
          uiLang: parsed.uiLang
        };
      } catch (error) {
        configError = error;
      }
    }
    return {
      settings,
      effective,
      configError: configError ? { code: configError.code ?? "CONFIG_ERROR", message: configError.message } : null,
      hasOverrides: overrideInfo.exists,
      overrideValues: overrideInfo.values,
      settingsFile,
      pluginRoot,
      mergedEnv
    };
  };

  const hasValidHeader = (req, urlObj) => {
    if (!uiAuth) return true;
    const headerVal = typeof req.headers["x-sidecar-token"] === "string"
      ? req.headers["x-sidecar-token"].trim()
      : "";
    const queryVal = urlObj.searchParams.get("token")?.trim() || "";
    return headerVal === uiAuth || queryVal === uiAuth;
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : listenPort;
    const urlObj = new URL(req.url || "/", `http://${BIND_HOST}:${port || 80}`);
    const pathname = urlObj.pathname;

    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      sendJson(res, 200, { ok: true, service: "stepfun_settings" });
      return;
    }

    if (req.method === "GET" && (pathname === "/" || pathname === "/ui.html")) {
      try {
        const html = readFileSync(uiHtmlPath, "utf8");
        const queryKey = urlObj.searchParams.get("token")?.trim()
          || (typeof req.headers["x-sidecar-token"] === "string" ? req.headers["x-sidecar-token"].trim() : "")
          || uiAuth;
        const body = injectBootScript(html, { auth: queryKey });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(body);
      } catch (error) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`Failed to load UI: ${error.message}`);
      }
      return;
    }

    if (pathname.startsWith("/api/") && !hasValidHeader(req, urlObj)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (req.method === "GET" && pathname === "/api/settings") {
      const state = computeState();
      const logInfo = inspectLogFiles(logFile);
      sendJson(res, 200, {
        ok: true,
        settings: state.settings,
        effective: state.effective,
        configError: state.configError,
        hasOverrides: state.hasOverrides,
        settingsFile: state.settingsFile,
        pluginRoot: state.pluginRoot,
        ...logInfo
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/settings") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (error) {
        sendJson(res, 400, { ok: false, code: "INVALID_ARGUMENT", error: error.message });
        return;
      }
      const current = computeState();
      const { normalized, persisted, error } = normalizeCandidateSettings(body, current.settings, current.overrideValues);
      if (error) {
        sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
        return;
      }
      try {
        loadConfig({ ...env, ...normalized });
      } catch (configErr) {
        sendJson(res, 400, {
          ok: false,
          code: configErr.code ?? "CONFIG_ERROR",
          error: configErr.message
        });
        return;
      }
      await writeFileAtomic(settingsFile, `${JSON.stringify(persisted, null, 2)}\n`);
      const syncedMcpFiles = syncMcp ? await syncMcpConfigs(pluginRoot, normalized) : [];
      const nextState = computeState();
      const logInfo = inspectLogFiles(logFile);
      sendJson(res, 200, {
        ok: true,
        settings: nextState.settings,
        effective: nextState.effective,
        hasOverrides: nextState.hasOverrides,
        settingsFile: nextState.settingsFile,
        syncedMcpFiles,
        hotReloaded: true,
        ...logInfo
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      await rm(settingsFile, { force: true });
      const nextState = computeState();
      if (syncMcp) await syncMcpConfigs(pluginRoot, nextState.settings);
      const logInfo = inspectLogFiles(logFile);
      sendJson(res, 200, {
        ok: true,
        settings: nextState.settings,
        effective: nextState.effective,
        hasOverrides: nextState.hasOverrides,
        settingsFile: nextState.settingsFile,
        hotReloaded: true,
        ...logInfo
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/logs/clear") {
      await Promise.all([
        rm(logFile, { force: true }),
        rm(`${logFile}.1`, { force: true })
      ]);
      const logInfo = inspectLogFiles(logFile);
      sendJson(res, 200, { ok: true, cleared: true, ...logInfo });
      return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
      const state = computeState();
      if (state.configError) {
        sendJson(res, 200, { ok: false, code: state.configError.code, error: state.configError.message });
        return;
      }
      try {
        const raw = await runner({
          command: state.effective.stepBin,
          argv: statusArgv(),
          cwd: pluginRoot,
          env: buildChildEnv(state.mergedEnv),
          timeoutMs: 10_000,
          maxOutputBytes: 65536,
          maxStderrBytes: 16384
        });
        const snap = safeStatusSnapshot(parseCliOutput(raw.stdout));
        sendJson(res, 200, { ok: snap.authenticated, ...snap });
      } catch (err) {
        if (err?.code === "CLI_EXIT_NONZERO") {
          try {
            const snap = safeStatusSnapshot(parseCliOutput(err.cliOutput ?? Buffer.alloc(0)));
            sendJson(res, 200, { ok: false, ...snap });
            return;
          } catch {
            // Fall through to AUTH_CHECK_FAILED.
          }
          sendJson(res, 200, { ok: false, authenticated: false, code: "AUTH_CHECK_FAILED" });
          return;
        }
        sendJson(res, 200, {
          ok: false,
          authenticated: false,
          code: err?.code ?? "AUTH_CHECK_FAILED"
        });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  });

  return {
    server,
    settingsFile,
    start: () => new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(listenPort, BIND_HOST, () => {
        server.off("error", reject);
        const addr = server.address();
        resolve({ host: BIND_HOST, port: typeof addr === "object" && addr ? addr.port : listenPort });
      });
    }),
    close: () => new Promise((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
    })
  };
}

const invokedDirectly = import.meta.main ?? (process.argv[1]
  && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url);
if (invokedDirectly) {
  const sidecar = createSettingsSidecar();
  const { host, port } = await sidecar.start();
  process.stdout.write(`[stepfun_settings] listening on http://${host}:${port}\n`);
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.on(signal, () => {
      void sidecar.close().finally(() => process.exit(0));
    });
  }
}
