#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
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
  resolveLogFilePath,
  resolveSettingsFilePath
} from "../../src/config.mjs";
import { parseCliOutput, statusPayload } from "../../src/parser.mjs";
import { runCliProcess } from "../../src/process.mjs";
import { requiresAuth, safeStatus } from "../../src/status.mjs";
import { withSettingsLock } from "./settings-lock.mjs";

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

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost"]);

function isTrustedHost(hostHeader, port) {
  if (typeof hostHeader !== "string") return false;
  const match = /^(127\.0\.0\.1|localhost)(?::(\d+))?$/iu.exec(hostHeader);
  if (!match) return false;
  const hostPort = match[2] === undefined ? 80 : Number(match[2]);
  return Number.isInteger(hostPort) && hostPort === port;
}

function isTrustedOrigin(origin, port) {
  if (typeof origin !== "string") return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === "http:"
      && LOOPBACK_HOSTNAMES.has(parsed.hostname)
      && !parsed.username
      && !parsed.password
      && parsed.pathname === "/"
      && !parsed.search
      && !parsed.hash
      && Number(parsed.port || 80) === port;
  } catch {
    return false;
  }
}

function isTrustedRequest(req, port) {
  if (!isTrustedHost(req.headers.host, port)) return false;
  return req.headers.origin === undefined || isTrustedOrigin(req.headers.origin, port);
}

function setCorsHeaders(req, res) {
  if (typeof req.headers.origin !== "string") return;
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");
}

function resolveSidecarSettingsFile(options, env, pluginRoot) {
  if (typeof options.settingsFile === "string" && options.settingsFile.trim() !== "") {
    return path.resolve(options.settingsFile.trim());
  }
  return resolveSettingsFilePath(env) ?? path.join(pluginRoot, "settings.local.json");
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

async function writeFileAtomic(filePath, content, previousMode) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const mode = previousMode ?? statSync(filePath, { throwIfNoEntry: false })?.mode;
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmod(tempPath, mode === undefined ? 0o600 : mode & 0o777);
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function readFileSnapshot(filePath) {
  try {
    const mode = statSync(filePath).mode & 0o777;
    return { existed: true, content: readFileSync(filePath, "utf8"), mode };
  } catch (error) {
    if (error?.code === "ENOENT") return { existed: false, content: null };
    throw error;
  }
}

function prepareFileWrite(filePath, content) {
  const previous = readFileSnapshot(filePath);
  return {
    filePath,
    content,
    existed: previous.existed,
    previousMode: previous.mode,
    previousContent: previous.content
  };
}

function prepareMcpConfigWrites(pluginRoot, normalizedSettings) {
  const writes = [];
  for (const filename of ["mcp_config.json", "mcp.json"]) {
    const targetPath = path.join(pluginRoot, filename);
    if (!existsSync(targetPath)) continue;
    const previous = readFileSnapshot(targetPath);
    if (!previous.existed) continue;
    let doc;
    try {
      doc = JSON.parse(previous.content);
    } catch {
      continue;
    }
    if (!isObject(doc?.mcpServers?.stepfun)) continue;
    const existingEnv = isObject(doc.mcpServers.stepfun.env) ? doc.mcpServers.stepfun.env : {};
    const nextEnv = { ...existingEnv };
    for (const key of SETTINGS_KEYS) {
      nextEnv[key] = normalizedSettings[key];
    }
    doc.mcpServers.stepfun.env = nextEnv;
    writes.push({
      filePath: targetPath,
      content: `${JSON.stringify(doc, null, 2)}\n`,
      existed: previous.existed,
      previousMode: previous.mode,
      previousContent: previous.content,
      filename
    });
  }
  return writes;
}

async function rollbackFileWrite(write, atomicWrite) {
  if (write.existed) {
    await atomicWrite(write.filePath, write.previousContent, write.previousMode);
  } else {
    await rm(write.filePath, { force: true });
  }
}

async function commitFileWrites(writes, atomicWrite) {
  const applied = [];
  try {
    for (const write of writes) {
      if (write.content === null) {
        await rm(write.filePath, { force: true });
      } else {
        await atomicWrite(write.filePath, write.content);
      }
      applied.push(write);
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const write of [...applied].reverse()) {
      try {
        await rollbackFileWrite(write, atomicWrite);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
      }
    }
    if (rollbackErrors.length > 0) {
      throw new AggregateError(
        [error, ...rollbackErrors],
        "Settings update failed and rollback was incomplete.",
        { cause: error }
      );
    }
    throw error;
  }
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
  const serialized = JSON.stringify(boot)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  const bootTag = `<script>window.__SIDECAR_BOOT__=${serialized};</script>`;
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
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Request body must be valid JSON.");
  }
}

function safeStatusSnapshot(parsed) {
  const payload = statusPayload(parsed);
  if (requiresAuth(payload)) return { authenticated: false, code: "AUTH_REQUIRED" };
  try {
    return { authenticated: true, status: safeStatus(payload) };
  } catch {
    return { authenticated: false, code: "AUTH_CHECK_FAILED" };
  }
}

export function createSettingsSidecar(options = {}) {
  const env = options.env ?? process.env;
  const pluginRoot = path.resolve(options.pluginRoot ?? path.resolve(__dirname, "../.."));
  const uiHtmlPath = path.resolve(options.uiHtmlPath ?? path.join(__dirname, "ui.html"));
  const settingsFile = resolveSidecarSettingsFile(options, env, pluginRoot);
  const logFile = resolveSidecarLogFile(options, env, settingsFile);
  const syncMcp = options.syncMcpFiles !== false;
  const atomicWrite = options.writeFileAtomic ?? writeFileAtomic;
  const runner = options.runner ?? runCliProcess;
  const envPort = Number.parseInt(env.ANTIGRAVITY_SIDECAR_WEB_PORT || "", 10);
  const listenPort = options.port !== undefined
    ? options.port
    : (Number.isFinite(envPort) ? envPort : 0);
  const uiAuth = [
    options.token,
    env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
    env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN,
    env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
  ].map((value) => String(value ?? "").trim()).find(Boolean) ?? "";

  const computeState = ({ includeOverrides = true } = {}) => {
    const mcpBaseline = readMcpBaselineEnv(pluginRoot);
    let overrideInfo = { exists: false, values: {} };
    let overrideError = null;
    if (includeOverrides) {
      try {
        overrideInfo = readSettingsOverrides(settingsFile);
      } catch (error) {
        overrideError = error;
      }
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

  let settingsMutationQueue = Promise.resolve();
  const serializeSettingsMutation = (operation) => {
    const result = settingsMutationQueue.then(() => withSettingsLock(settingsFile, operation));
    settingsMutationQueue = result.catch(() => {});
    return result;
  };

  const handleRequest = async (req, res) => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : listenPort;
    const urlObj = new URL(req.url || "/", `http://${BIND_HOST}:${port || 80}`);
    const pathname = urlObj.pathname;

    if (!isTrustedRequest(req, port)) {
      sendJson(res, 403, { ok: false, error: "Forbidden" });
      return;
    }
    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      sendJson(res, 200, { ok: true, service: "stepfun_settings" });
      return;
    }
    setCorsHeaders(req, res);

    const isUi = pathname === "/" || pathname === "/ui.html";
    if ((pathname.startsWith("/api/") || isUi) && !hasValidHeader(req, urlObj)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized" });
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && isUi) {
      try {
        const html = readFileSync(uiHtmlPath, "utf8");
        const body = injectBootScript(html, { auth: uiAuth });
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer"
        });
        res.end(body);
      } catch {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Failed to load UI.");
      }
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
      await serializeSettingsMutation(async () => {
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
        const settingsWrite = prepareFileWrite(settingsFile, `${JSON.stringify(persisted, null, 2)}\n`);
        const mcpWrites = syncMcp ? prepareMcpConfigWrites(pluginRoot, normalized) : [];
        await commitFileWrites([settingsWrite, ...mcpWrites], atomicWrite);
        const syncedMcpFiles = mcpWrites.map((write) => write.filename);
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
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      await serializeSettingsMutation(async () => {
        const nextState = computeState({ includeOverrides: false });
        const mcpWrites = syncMcp ? prepareMcpConfigWrites(pluginRoot, nextState.settings) : [];
        await commitFileWrites([prepareFileWrite(settingsFile, null), ...mcpWrites], atomicWrite);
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
            const payload = statusPayload(parseCliOutput(err.cliOutput ?? Buffer.alloc(0)));
            sendJson(res, 200, {
              ok: false,
              authenticated: false,
              code: requiresAuth(payload) ? "AUTH_REQUIRED" : "AUTH_CHECK_FAILED"
            });
            return;
          } catch (innerError) {
            if (innerError?.code === "AUTH_REQUIRED") {
              sendJson(res, 200, { ok: false, authenticated: false, code: "AUTH_REQUIRED" });
              return;
            }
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
  };

  const server = http.createServer(async (req, res) => {
    try {
      await handleRequest(req, res);
    } catch {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, 500, {
        ok: false,
        code: "INTERNAL_ERROR",
        error: "An unexpected internal error occurred."
      });
    }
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
