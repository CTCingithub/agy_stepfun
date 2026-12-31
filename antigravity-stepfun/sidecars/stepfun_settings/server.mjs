#!/usr/bin/env node
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { THINKING_LEVELS } from "../../contracts/index.mjs";
import { statusArgv } from "../../src/argv.mjs";
import {
  DEFAULT_MAX_CONCURRENCY,
  SETTINGS_KEYS,
  applySettingsOverrides,
  buildChildEnv,
  loadConfig,
  readPluginBaseline,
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
const MAX_ACTIVE_STATUS_CHECKS = 4;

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

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const SUBDOMAIN_LOCALHOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.localhost$/iu;
const TRUSTED_DESKTOP_ORIGIN_SCHEMES = new Set(["vscode-webview:", "app:", "antigravity:", "file:"]);

function isLoopbackHostname(hostname) {
  if (typeof hostname !== "string" || !hostname) return false;
  const lower = hostname.toLowerCase();
  return LOOPBACK_HOSTNAMES.has(lower) || SUBDOMAIN_LOCALHOST.test(lower);
}

function isValidPortNumber(value) {
  const portNum = Number(value);
  return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
}

function tokensEqual(actual, expected) {
  if (typeof actual !== "string" || typeof expected !== "string" || !actual || !expected) return false;
  const a = createHash("sha256").update(actual).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

function isTrustedHost(hostHeader) {
  if (typeof hostHeader !== "string") return false;
  const match = /^(\[::1\]|[^:\s]+)(?::(\d+))?$/u.exec(hostHeader);
  if (!match) return false;
  if (!isLoopbackHostname(match[1])) return false;
  return match[2] === undefined || isValidPortNumber(match[2]);
}

function isTrustedOrigin(origin) {
  if (typeof origin !== "string") return false;
  try {
    const parsed = new URL(origin);
    if (TRUSTED_DESKTOP_ORIGIN_SCHEMES.has(parsed.protocol)) return true;
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return isLoopbackHostname(parsed.hostname)
      && !parsed.username
      && !parsed.password
      && parsed.pathname === "/"
      && !parsed.search
      && !parsed.hash
      && (parsed.port === "" || isValidPortNumber(parsed.port));
  } catch {
    return false;
  }
}

function isTrustedRequest(req) {
  if (!isTrustedHost(req.headers.host)) return false;
  return req.headers.origin === undefined || isTrustedOrigin(req.headers.origin);
}

function setCorsHeaders(req, res) {
  if (typeof req.headers.origin !== "string") return;
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token");
}

function resolveSharedSettingsFile(options, env) {
  if (typeof options.settingsFile === "string" && options.settingsFile.trim() !== "") {
    return path.resolve(options.settingsFile.trim());
  }
  return resolveSettingsFilePath(env);
}

async function writeFileAtomic(filePath, content) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const mode = statSync(filePath, { throwIfNoEntry: false })?.mode ?? 0o600;
  const tempPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmod(tempPath, mode & 0o777);
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

function resolveSidecarLogFile(options, env, settingsFile) {
  if (typeof options.logFile === "string" && options.logFile.trim() !== "") {
    return path.resolve(options.logFile.trim());
  }
  const resolved = resolveLogFilePath(env)
    ?? resolveLogFilePath({ PLUGIN_DATA: env.ANTIGRAVITY_EXECUTABLE_DATA_DIR });
  if (resolved) return resolved;
  return settingsFile ? path.join(path.dirname(settingsFile), "..", "logs", "step-worker.log") : null;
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
    // Do not turn an inherited or auto-added value into an override on a partial save.
    if (provided || Object.hasOwn(existingOverrides, key)) {
      persisted[key] = normalized[key];
    }
  }
  if (Object.hasOwn(rawInput, "STEPFUN_ALLOWED_MODELS") && !Object.hasOwn(rawInput, "STEPFUN_DEFAULT_MODEL")) {
    const nextModels = normalized.STEPFUN_ALLOWED_MODELS
      ? normalized.STEPFUN_ALLOWED_MODELS.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
    const currentDef = normalized.STEPFUN_DEFAULT_MODEL.trim();
    const sep = currentDef.lastIndexOf(":");
    const suffix = sep > 0 ? currentDef.slice(sep + 1) : "";
    const baseDef = sep > 0 && THINKING_LEVELS.includes(suffix) ? currentDef.slice(0, sep) : currentDef;
    if (nextModels.length > 0 && (!currentDef || (!nextModels.includes(currentDef) && !nextModels.includes(baseDef)))) {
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
  const sharedSettingsFile = resolveSharedSettingsFile(options, env);
  const settingsFile = sharedSettingsFile
    ?? resolveSettingsFilePath({ PLUGIN_DATA: env.ANTIGRAVITY_EXECUTABLE_DATA_DIR });
  const logFile = resolveSidecarLogFile(options, env, settingsFile);
  const atomicWrite = options.writeFileAtomic ?? writeFileAtomic;
  const runner = options.runner ?? runCliProcess;
  const activeStatusChecks = new Set();
  const listenPort = Number(options.port ?? env.ANTIGRAVITY_SIDECAR_WEB_PORT ?? 0);
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error("Invalid Antigravity Sidecar port.");
  }
  const explicitAuth = [
    options.token,
    env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
    env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN,
    env.ANTIGRAVITY_SIDECAR_WEB_TOKEN
  ].map((value) => String(value ?? "").trim()).find(Boolean) ?? "";
  // Fall back to a per-process session token when the host does not inject one.
  const uiAuth = explicitAuth || randomBytes(24).toString("hex");

  const computeState = ({ includeOverrides = true } = {}) => {
    let overrideInfo = { exists: false, values: {} };
    let overrideError = null;
    if (includeOverrides) {
      try {
        overrideInfo = readSettingsOverrides(settingsFile);
      } catch (error) {
        overrideError = error;
      }
    }
    const baseline = readPluginBaseline(env, pluginRoot);
    const launchEnv = { ...env, ...baseline };
    const mergedEnv = applySettingsOverrides(launchEnv, overrideInfo.values);
    const settings = { ...DEFAULT_VALUES, ...baseline, ...overrideInfo.values };
    if (!Object.hasOwn(overrideInfo.values, "STEPFUN_DEFAULT_EFFORT") && baseline.STEPFUN_DEFAULT_THINKING) {
      settings.STEPFUN_DEFAULT_EFFORT = baseline.STEPFUN_DEFAULT_THINKING;
    }
    delete settings.STEPFUN_DEFAULT_THINKING;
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
      launchEnv,
      mergedEnv
    };
  };

  const hasValidHeader = (req, urlObj) => {
    const headerVal = typeof req.headers["x-sidecar-token"] === "string"
      ? req.headers["x-sidecar-token"].trim()
      : "";
    const queryVal = urlObj.searchParams.get("token")?.trim() || "";
    return tokensEqual(headerVal, uiAuth) || tokensEqual(queryVal, uiAuth);
  };

  let settingsMutationQueue = Promise.resolve();
  const serializeSettingsMutation = async (res, operation) => {
    if (!settingsFile) {
      sendJson(res, 503, { ok: false, code: "CONFIG_ERROR", error: "No writable settings directory configured." });
      return;
    }
    const result = settingsMutationQueue.then(() => withSettingsLock(settingsFile, operation));
    settingsMutationQueue = result.catch(() => {});
    return result;
  };

  const handleRequest = async (req, res) => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : listenPort;
    const urlObj = new URL(req.url || "/", `http://${BIND_HOST}:${port || 80}`);
    const pathname = urlObj.pathname;

    if (!isTrustedRequest(req)) {
      sendJson(res, 403, { ok: false, error: "Forbidden" });
      return;
    }
    if (req.method === "GET" && (pathname === "/health" || pathname === "/healthz")) {
      sendJson(res, 200, { ok: true, service: "stepfun_settings" });
      return;
    }
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const isUi = pathname === "/" || pathname === "/ui.html";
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
      await serializeSettingsMutation(res, async () => {
        const current = computeState();
        const { normalized, persisted, error } = normalizeCandidateSettings(body, current.settings, current.overrideValues);
        if (error) {
          sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
          return;
        }
        try {
          loadConfig(applySettingsOverrides(current.launchEnv, persisted));
        } catch (configErr) {
          sendJson(res, 400, {
            ok: false,
            code: configErr.code ?? "CONFIG_ERROR",
            error: configErr.message
          });
          return;
        }
        await atomicWrite(settingsFile, `${JSON.stringify(persisted, null, 2)}\n`);
        const nextState = computeState();
        const logInfo = inspectLogFiles(logFile);
        sendJson(res, 200, {
          ok: true,
          settings: nextState.settings,
          effective: nextState.effective,
          hasOverrides: nextState.hasOverrides,
          settingsFile: nextState.settingsFile,
          syncedMcpFiles: [],
          hotReloaded: Boolean(sharedSettingsFile),
          ...logInfo
        });
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/reset") {
      await serializeSettingsMutation(res, async () => {
        const nextState = computeState({ includeOverrides: false });
        await rm(settingsFile, { force: true });
        const logInfo = inspectLogFiles(logFile);
        sendJson(res, 200, {
          ok: true,
          settings: nextState.settings,
          effective: nextState.effective,
          hasOverrides: nextState.hasOverrides,
          settingsFile: nextState.settingsFile,
          hotReloaded: Boolean(sharedSettingsFile),
          ...logInfo
        });
      });
      return;
    }

    if (req.method === "POST" && pathname === "/api/logs/clear") {
      if (!logFile) {
        sendJson(res, 503, { ok: false, code: "CONFIG_ERROR", error: "No log directory configured." });
        return;
      }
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
      if (activeStatusChecks.size >= MAX_ACTIVE_STATUS_CHECKS) {
        sendJson(res, 429, { ok: false, code: "AUTH_CHECK_FAILED", error: "Too many authentication checks are active." });
        return;
      }
      const controller = new AbortController();
      activeStatusChecks.add(controller);
      const onDisconnect = () => {
        if (!res.writableEnded) controller.abort();
      };
      res.once("close", onDisconnect);
      try {
        const raw = await runner({
          command: state.effective.stepBin,
          argv: statusArgv(),
          cwd: pluginRoot,
          env: buildChildEnv(state.mergedEnv),
          timeoutMs: 10_000,
          maxOutputBytes: 65536,
          maxStderrBytes: 16384,
          signal: controller.signal
        });
        if (controller.signal.aborted) return;
        const snap = safeStatusSnapshot(parseCliOutput(raw.stdout));
        sendJson(res, 200, { ok: snap.authenticated, ...snap });
      } catch (err) {
        if (controller.signal.aborted) return;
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
      } finally {
        if (controller.signal.aborted && !res.writableEnded && !res.destroyed) {
          sendJson(res, 503, { ok: false, authenticated: false, code: "CANCELLED" });
        }
        res.off("close", onDisconnect);
        activeStatusChecks.delete(controller);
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
    token: uiAuth,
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
      for (const controller of activeStatusChecks) controller.abort();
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
