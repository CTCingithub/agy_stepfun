#!/usr/bin/env node
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  loadEffectiveConfig,
  resolveLogFilePath,
  resolveSettingsFilePath,
  statSettingsSignature
} from "./config.mjs";
import {
  DEFAULT_PROTOCOL_VERSION,
  PROTOCOL,
  PROTOCOL_VERSIONS,
  TOOL_NAMES,
  TOOLS
} from "./contract.mjs";
import { errorResult, makeMeta } from "./result.mjs";
import { StepFunService } from "./service.mjs";

export const MAX_INPUT_FRAME_BYTES = 1024 * 1024;
export const MAX_REQUEST_ID_LENGTH = 64;
export const MAX_ACTIVE_CALLS = 20;
export const MAX_BATCH_ITEMS = 100;
const BATCH_PROTOCOL_VERSION = "2025-03-26";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validRequestId(id, limit) {
  if (typeof id !== "string" && typeof id !== "number") return false;
  if (typeof id === "number" && !Number.isFinite(id)) return false;
  const text = String(id);
  return text.length > 0 && text.length <= limit;
}

function validProgressToken(token) {
  return typeof token === "string" || (typeof token === "number" && Number.isFinite(token));
}

function toolsForConfig(config, configError) {
  if (!config || configError) return TOOLS;
  const hasModels = Array.isArray(config.allowedModels) && config.allowedModels.length > 0;
  const hasEffortHint = config.effortMode === "auto" || config.effortMode === "fixed";
  if (!hasModels && !hasEffortHint) {
    return TOOLS;
  }
  const [delegateTool, statusTool] = TOOLS;
  const properties = { ...delegateTool.inputSchema.properties };
  if (hasModels) {
    properties.model = {
      ...properties.model,
      description: `Allowed: ${config.allowedModels.join(", ")} (default: ${config.defaultModel}).`
    };
  }
  if (config.effortMode === "auto") {
    properties.effort = {
      ...properties.effort,
      description: "Reasoning effort (mode: auto — choose per task complexity; alias: thinking)."
    };
  } else if (config.effortMode === "fixed" && config.defaultEffort) {
    properties.effort = {
      ...properties.effort,
      description: `Reasoning effort (configured default: ${config.defaultEffort}; omit unless user overrides; alias: thinking).`
    };
  }
  return [
    {
      ...delegateTool,
      inputSchema: {
        ...delegateTool.inputSchema,
        properties
      }
    },
    statusTool
  ];
}

export function createMcp(options = {}) {
  const stdin = options.stdin ?? options.input ?? process.stdin;
  const stdout = options.stdout ?? options.output ?? process.stdout;
  const stderr = options.stderr ?? options.errorOutput ?? process.stderr;
  const env = options.env ?? process.env;
  const frameLimit = options.frameLimit ?? MAX_INPUT_FRAME_BYTES;
  const requestIdLimit = options.requestIdLimit ?? MAX_REQUEST_ID_LENGTH;
  const maxActiveCalls = options.maxActiveCalls ?? MAX_ACTIVE_CALLS;
  const maxBatchItems = options.maxBatchItems ?? MAX_BATCH_ITEMS;
  const outputHighWaterBytes = options.outputHighWaterBytes ?? MAX_INPUT_FRAME_BYTES;
  const maxOutputQueueBytes = options.maxOutputQueueBytes ?? 4 * MAX_INPUT_FRAME_BYTES;
  const maxDeferredInputBytes = options.maxDeferredInputBytes ?? frameLimit;

  const usesExplicitConfig = Boolean(options.config || options.configError);
  let settingsFile = null;
  let lastSettingsSignature = null;
  let effectiveEnv = env;
  let config = options.config;
  let configError = options.configError ?? null;
  if (!usesExplicitConfig) {
    settingsFile = resolveSettingsFilePath(env);
    try {
      const effective = loadEffectiveConfig(env);
      config = effective.config;
      effectiveEnv = effective.mergedEnv;
      lastSettingsSignature = effective.signature;
    } catch (error) {
      configError = error;
      lastSettingsSignature = statSettingsSignature(settingsFile);
    }
  }
  const service = options.service ?? new StepFunService(config, {
    env: effectiveEnv,
    configError,
    childEnvOverrides: options.childEnvOverrides,
    runner: options.runner,
    now: options.now
  });

  const refreshConfigIfChanged = () => {
    if (usesExplicitConfig || !settingsFile) return;
    const currentSignature = statSettingsSignature(settingsFile);
    if (currentSignature === lastSettingsSignature) return;
    lastSettingsSignature = currentSignature;
    try {
      const effective = loadEffectiveConfig(env);
      config = effective.config;
      configError = null;
      effectiveEnv = effective.mergedEnv;
      lastSettingsSignature = effective.signature;
      service.updateConfig(config, null, effectiveEnv);
    } catch (error) {
      config = undefined;
      configError = error;
      service.updateConfig(undefined, error, env);
    }
  };

  const activeCalls = new Map();
  let negotiatedProtocolVersion = null;
  let batchReady = false;
  let activeBatches = 0;
  const signalHandlers = [];
  let started = false;
  let closing = false;
  let closePromise = null;
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });

  let inputBuffer = Buffer.alloc(0);
  let discardingFrame = false;
  let inputPaused = false;
  let deferredFrames = [];
  let deferredInputBytes = 0;
  let writeBlocked = false;
  let outputEnded = false;
  let outputQueue = [];
  let queuedOutputBytes = 0;

  const logFile = options.logFile ?? (usesExplicitConfig ? null : resolveLogFilePath(env));
  let logDirCreated = false;
  const maxLogFileBytes = 2 * 1024 * 1024;

  const log = (level, fields) => {
    const configured = configError ? "silent" : config?.logLevel ?? "silent";
    const ranks = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
    if ((ranks[configured] ?? 0) < (ranks[level] ?? 0)) return;
    try {
      stderr.write(`${JSON.stringify({ level, ...fields })}\n`);
    } catch {
      // Logging must never affect protocol handling.
    }
    if (!logFile) return;
    try {
      if (!logDirCreated) {
        mkdirSync(path.dirname(logFile), { recursive: true });
        logDirCreated = true;
      }
      try {
        if (statSync(logFile).size >= maxLogFileBytes) {
          renameSync(logFile, `${logFile}.1`);
        }
      } catch (statError) {
        if (statError?.code !== "ENOENT") throw statError;
      }
      appendFileSync(logFile, `${JSON.stringify({ ts: new Date().toISOString(), level, ...fields })}\n`, "utf8");
    } catch {
      // File logging is best-effort and must never affect protocol handling.
    }
  };

  const updateInputPause = () => {
    if (closing) return;
    // Keep reading control frames and EOF while ordinary requests wait for stdout.
    const wasPaused = inputPaused;
    inputPaused = writeBlocked || queuedOutputBytes >= outputHighWaterBytes;
    if (wasPaused && !inputPaused) {
      queueMicrotask(() => drainLines());
    }
  };

  const endOutput = () => {
    if (outputEnded) return;
    outputEnded = true;
    if (options.endStdout === false || !stdout.end || stdout.writableEnded || stdout.destroyed) {
      resolveClosed();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveClosed();
    };
    const timer = setTimeout(() => {
      if (!settled && !stdout.destroyed) stdout.destroy?.();
      done();
    }, 1000);
    timer.unref?.();
    stdout.once?.("finish", done);
    stdout.once?.("close", done);
    try {
      stdout.end();
    } catch {
      done();
    }
  };

  const flushOutput = () => {
    while (!closing && !writeBlocked && outputQueue.length > 0) {
      const chunk = outputQueue.shift();
      queuedOutputBytes -= chunk.length;
      let accepted;
      try {
        accepted = stdout.write(chunk);
      } catch {
        void close();
        return;
      }
      if (!accepted) {
        writeBlocked = true;
        break;
      }
    }
    updateInputPause();
  };

  const send = (message) => {
    if (closing || outputEnded || !stdout.write) return;
    const chunk = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");
    if (!writeBlocked && outputQueue.length === 0) {
      let accepted;
      try {
        accepted = stdout.write(chunk);
      } catch {
        void close();
        return;
      }
      if (!accepted) {
        writeBlocked = true;
        updateInputPause();
      }
      return;
    }
    if (queuedOutputBytes + chunk.length > maxOutputQueueBytes) {
      void close();
      return;
    }
    outputQueue.push(chunk);
    queuedOutputBytes += chunk.length;
    updateInputPause();
  };

  const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  const onStdoutDrain = () => {
    writeBlocked = false;
    flushOutput();
  };

  const onStdinData = (chunk) => {
    inputBuffer = inputBuffer.length === 0 ? chunk : Buffer.concat([inputBuffer, chunk]);
    drainLines();
  };

  const onStdinEnd = () => {
    void close();
  };

  const onStreamError = () => {
    void close();
  };

  function isCancellation(message) {
    return isObject(message) && message.jsonrpc === "2.0" && !Object.hasOwn(message, "id")
      && message.method === "notifications/cancelled" && isObject(message.params);
  }

  function applyCancellation(requestId) {
    if (!validRequestId(requestId, requestIdLimit)) return false;
    const active = activeCalls.get(requestId);
    let applied = active !== undefined;
    active?.controller.abort();
    for (const frame of deferredFrames) {
      const messages = Array.isArray(frame.message) ? frame.message : [frame.message];
      for (const pending of messages) {
        if (pending?.method === "tools/call" && pending.id === requestId) {
          frame.cancelled.add(pending);
          applied = true;
        }
      }
    }
    return applied;
  }

  function handleCancellation(message) {
    if (!isCancellation(message)) return false;
    applyCancellation(message.params.requestId);
    return true;
  }

  function deferFrame(text) {
    const bytes = Buffer.byteLength(text);
    let message = null;
    try {
      message = JSON.parse(text);
    } catch {
      // Report malformed frames in order when request dispatch resumes.
    }
    const cancelled = new Set();
    const isBatch = Array.isArray(message) && batchReady;
    if (isBatch) {
      // Overtake active or earlier deferred work only. Unmatched cancellations
      // must run in item order when a mixed batch resumes.
      for (const item of message) {
        if (isCancellation(item) && applyCancellation(item.params.requestId)) cancelled.add(item);
      }
      if (message.length > 0 && message.every(isCancellation)) return;
    } else if (handleCancellation(message)) return;
    // Cancellation consumes no deferred storage, even when the queue is full.
    if (deferredInputBytes + bytes > maxDeferredInputBytes) {
      if (!isBatch || message.length === 0 || !message.every(isCancellation)) void close();
      return;
    }
    deferredFrames.push({ message, bytes, cancelled });
    deferredInputBytes += bytes;
  }

  function dispatchFrame({ message, cancelled }) {
    if (message === null) send(rpcError(null, -32700, "Parse error."));
    else void handleMessage(message, cancelled);
  }

  function drainLines() {
    if (closing) return;
    if (!inputPaused && deferredFrames.length > 0) {
      const frames = deferredFrames;
      deferredFrames = [];
      deferredInputBytes = 0;
      for (const [index, frame] of frames.entries()) {
        if (closing) return;
        if (inputPaused) {
          deferredFrames = frames.slice(index);
          for (const pending of deferredFrames) deferredInputBytes += pending.bytes;
          break;
        }
        dispatchFrame(frame);
      }
    }
    while (!closing) {
      const newline = inputBuffer.indexOf(10);
      if (newline === -1) {
        if (discardingFrame) {
          inputBuffer = Buffer.alloc(0);
        } else if (
          inputBuffer.length > frameLimit + 1
          || (inputBuffer.length === frameLimit + 1 && inputBuffer[frameLimit] !== 13)
        ) {
          discardingFrame = true;
          inputBuffer = Buffer.alloc(0);
        }
        break;
      }

      let line = inputBuffer.subarray(0, newline);
      inputBuffer = inputBuffer.subarray(newline + 1);
      if (discardingFrame) {
        discardingFrame = false;
        send(rpcError(null, -32700, "Parse error: input frame exceeds the limit."));
        continue;
      }
      if (line.length > 0 && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
      if (line.length === 0) continue;
      if (line.length > frameLimit) {
        send(rpcError(null, -32700, "Parse error: input frame exceeds the limit."));
        continue;
      }
      if (inputPaused) {
        deferFrame(line.toString("utf8"));
        continue;
      }
      void handleLine(line.toString("utf8"));
    }
    updateInputPause();
  }

  async function handleLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send(rpcError(null, -32700, "Parse error."));
      return;
    }
    await handleMessage(message);
  }

  async function handleMessage(message, cancelled = false) {
    if (closing) return;
    const wasCancelled = (item) => cancelled instanceof Set ? cancelled.has(item) : cancelled;
    if (Array.isArray(message)) {
      if (!batchReady || message.length === 0) {
        send(rpcError(null, -32600, "Invalid Request."));
        return;
      }
      if (message.every(isCancellation)) {
        for (const item of message) {
          if (!wasCancelled(item)) handleCancellation(item);
        }
        return;
      }
      if (message.length > maxBatchItems) {
        send(rpcError(null, -32600, "Invalid Request: batch exceeds maximum size."));
        return;
      }
      if (activeBatches >= maxActiveCalls) {
        send(rpcError(null, -32600, "Too many active batches."));
        return;
      }
      activeBatches += 1;
      try {
        const pending = message.map((item) => handleRequest(item, wasCancelled(item), true));
        // Keep synchronous batches within the current frame's backpressure boundary.
        const settled = pending.some((reply) => reply instanceof Promise) ? await Promise.all(pending) : pending;
        const replies = settled.filter(Boolean);
        if (replies.length > 0) send(replies);
      } finally {
        activeBatches -= 1;
      }
      return;
    }

    const reply = handleRequest(message, wasCancelled(message));
    if (reply instanceof Promise) void reply.then(send);
    else if (reply) send(reply);
  }

  function handleRequest(message, cancelled, inBatch = false) {
    if (closing || (!cancelled && handleCancellation(message))) return;
    const hasId = isObject(message) && Object.hasOwn(message, "id");
    const id = hasId ? message.id : null;
    if (hasId && !validRequestId(id, requestIdLimit)) {
      return rpcError(null, -32600, "Invalid request id.");
    }
    if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(id, -32600, "Invalid Request.");
    }

    const key = hasId ? id : null;
    if (hasId && activeCalls.has(key)) {
      return rpcError(id, -32600, "Request id is already active.");
    }

    const params = message.params === undefined ? {} : message.params;
    if (!isObject(params)) {
      if (hasId) return rpcError(id, -32602, "Invalid params.");
      return;
    }

    if (!hasId) {
      if (!inBatch && negotiatedProtocolVersion === BATCH_PROTOCOL_VERSION && message.method === "notifications/initialized") {
        batchReady = true;
      }
      return;
    }

    if (message.method === "initialize") {
      if (inBatch) return rpcError(id, -32600, "initialize must not be batched.");
      const requested = params.protocolVersion;
      const protocolVersion = PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      negotiatedProtocolVersion = protocolVersion;
      batchReady = false;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: PROTOCOL.capabilities,
          serverInfo: PROTOCOL.serverInfo
        }
      };
    }
    if (message.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (message.method === "tools/list") {
      refreshConfigIfChanged();
      return { jsonrpc: "2.0", id, result: { tools: toolsForConfig(config, configError) } };
    }
    if (message.method !== "tools/call") {
      return rpcError(id, -32601, "Method not found.");
    }
    refreshConfigIfChanged();
    if (typeof params.name !== "string" || !TOOL_NAMES.includes(params.name)) {
      return rpcError(id, -32602, "Unknown tool.");
    }
    let activeForTool = 0;
    for (const active of activeCalls.values()) {
      if (active.tool === params.name) activeForTool += 1;
    }
    const toolCap = params.name === "stepfun_status" ? 4 : maxActiveCalls;
    if (activeForTool >= toolCap) {
      return rpcError(id, -32600, "Too many active tool calls.");
    }

    const progressToken = isObject(params._meta) && validProgressToken(params._meta.progressToken)
      ? params._meta.progressToken
      : undefined;

    const controller = new AbortController();
    if (cancelled) controller.abort();
    const entry = { tool: params.name, controller, promise: null };
    activeCalls.set(key, entry);
    entry.promise = (async () => {
      const onProgress = progressToken === undefined ? undefined : ({ progress, message: statusMessage }) => {
        if (!closing && activeCalls.get(key) === entry) {
          send({
            jsonrpc: "2.0",
            method: "notifications/progress",
            params: {
              progressToken,
              progress,
              message: statusMessage
            }
          });
        }
      };

      let result;
      try {
        result = await service.execute(params.name, params.arguments, {
          requestId: id,
          signal: controller.signal,
          onProgress
        });
      } catch (error) {
        result = errorResult({
          tool: params.name,
          requestId: id,
          error,
          meta: makeMeta()
        });
      }
      if (activeCalls.get(key) === entry) activeCalls.delete(key);
      if (!closing) {
        const response = {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result) }],
            structuredContent: result,
            isError: result.status === "error"
          }
        };
        log(result.status === "error" ? "error" : "info", {
          event: "tool_call",
          requestId: String(id),
          tool: params.name,
          code: result.error?.code ?? null,
          durationMs: result.meta.durationMs,
          attempts: result.meta.attempts,
          exitCode: result.meta.exitCode,
          truncated: result.meta.truncated
        });
        return response;
      }
      return result;
    })();
    return entry.promise;
  }

  function start() {
    if (started || closing) return api;
    started = true;
    stdin.on?.("data", onStdinData);
    stdin.on?.("end", onStdinEnd);
    stdin.on?.("error", onStreamError);
    stdout.on?.("drain", onStdoutDrain);
    stdout.on?.("error", onStreamError);
    if (stdin.readableEnded || stdin.destroyed) queueMicrotask(() => void close());
    return api;
  }

  function close() {
    if (closePromise) return closePromise;
    closing = true;
    stdin.off?.("data", onStdinData);
    stdin.off?.("end", onStdinEnd);
    stdin.off?.("error", onStreamError);
    stdout.off?.("drain", onStdoutDrain);
    stdout.off?.("error", onStreamError);
    stdin.pause?.();
    inputBuffer = Buffer.alloc(0);
    deferredFrames = [];
    deferredInputBytes = 0;
    outputQueue = [];
    queuedOutputBytes = 0;
    for (const entry of activeCalls.values()) entry.controller.abort();

    closePromise = (async () => {
      await Promise.allSettled([...activeCalls.values()].map((entry) => entry.promise));
      activeCalls.clear();
      for (const handler of signalHandlers) {
        if (handler.signal === "SIGTERM") process.off?.("SIGTERM", handler.listener);
        if (handler.signal === "SIGINT") process.off?.("SIGINT", handler.listener);
      }
      endOutput();
      await closed;
    })();
    return closePromise;
  }

  const api = {
    start,
    close,
    handleLine,
    handleMessage,
    service,
    get closed() { return closed; },
    get closing() { return closing; },
    get activeCount() { return activeCalls.size; },
    get inputPaused() { return inputPaused; },
    get queuedOutputBytes() { return queuedOutputBytes; }
  };

  if (options.installSignalHandlers) {
    for (const signal of ["SIGTERM", "SIGINT"]) {
      const listener = () => void close();
      signalHandlers.push({ signal, listener });
      process.on(signal, listener);
    }
  }
  if (options.autoStart !== false) start();
  return api;
}

export const createMcpServer = createMcp;

// Node 24.0 and 24.1 predate import.meta.main. Resolve npm's bin symlink there too.
const invokedDirectly = import.meta.main ?? (process.argv[1]
  && import.meta.resolve(pathToFileURL(process.argv[1]).href) === import.meta.url);
if (invokedDirectly) {
  createMcp({ installSignalHandlers: true });
}

export default createMcp;
