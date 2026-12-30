import { spawn } from "node:child_process";
import { dirname, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROTOCOL_VERSION,
  PROTOCOL,
  PROTOCOL_VERSIONS,
  validateMcpToolResult,
  validateResult,
  validateTools
} from "../contracts/index.mjs";

export const SDK_ERROR_CODES = Object.freeze([
  "CLIENT_CLOSED",
  "TRANSPORT_ERROR",
  "TRANSPORT_CLOSED",
  "PROTOCOL_ERROR",
  "INVALID_RESPONSE",
  "DUPLICATE_REQUEST_ID"
]);

const DEFAULT_SERVER_ENTRY = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const PACKAGE_ROOT = dirname(dirname(DEFAULT_SERVER_ENTRY));
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 2_000;
const FORCE_KILL_GRACE_MS = 1_000;
const REQUEST_HISTORY_LIMIT = 1_024;
const WRITE_QUEUE_LIMIT = 1_024;
const CLIENT_INFO = Object.freeze({ name: "antigravity-stepfun-sdk", version: PROTOCOL.serverInfo.version });

export class McpClientError extends Error {
  constructor(code, message, { cause, requestId, details } = {}) {
    if (!SDK_ERROR_CODES.includes(code)) throw new TypeError(`Unknown SDK error code: ${code}`);
    super(message, cause === undefined ? undefined : { cause });
    this.name = "McpClientError";
    this.code = code;
    if (requestId !== undefined) this.requestId = requestId;
    if (details !== undefined) this.details = details;
  }
}

export class PendingCall {
  #client;
  #requestId;
  #promise;

  constructor(client, requestId, promise) {
    this.#client = client;
    this.#requestId = requestId;
    this.#promise = promise;
    promise.catch(() => {});
  }

  get requestId() {
    return this.#requestId;
  }

  get promise() {
    return this.#promise;
  }

  cancel(reason) {
    return this.#client?.cancel(this.#requestId, reason) ?? false;
  }

  then(onFulfilled, onRejected) {
    return this.#promise.then(onFulfilled, onRejected);
  }

  catch(onRejected) {
    return this.#promise.catch(onRejected);
  }

  finally(onFinally) {
    return this.#promise.finally(onFinally);
  }

  get [Symbol.toStringTag]() {
    return "PendingCall";
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertTimeout(value, name) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new RangeError(`${name} must be an integer between 1 and 2147483647.`);
  }
  return value;
}

function normalizeOptions(options) {
  if (!isObject(options)) throw new TypeError("connect(options) requires an object.");

  const serverEntry = options.serverEntry ?? DEFAULT_SERVER_ENTRY;
  let entry;
  if (serverEntry instanceof URL) {
    entry = fileURLToPath(serverEntry);
  } else if (typeof serverEntry === "string" && serverEntry.length > 0) {
    entry = serverEntry.startsWith("file:") ? fileURLToPath(serverEntry) : resolve(options.cwd ?? PACKAGE_ROOT, serverEntry);
  } else {
    throw new TypeError("serverEntry must be a non-empty path string or file URL.");
  }

  if (options.cwd !== undefined && (typeof options.cwd !== "string" || options.cwd.length === 0)) {
    throw new TypeError("cwd must be a non-empty path string.");
  }
  if (options.inheritEnv !== undefined && typeof options.inheritEnv !== "boolean") {
    throw new TypeError("inheritEnv must be a boolean.");
  }
  if (options.env !== undefined && !isObject(options.env)) {
    throw new TypeError("env must be an object.");
  }
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value !== undefined && typeof value !== "string") {
      throw new TypeError(`Environment value for ${key} must be a string or undefined.`);
    }
  }

  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  if (!PROTOCOL_VERSIONS.includes(protocolVersion)) {
    throw new TypeError(`protocolVersion must be one of: ${PROTOCOL_VERSIONS.join(", ")}.`);
  }

  const env = { ...(options.inheritEnv === false ? {} : process.env), ...(options.env ?? {}) };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }

  return {
    serverEntry: entry,
    cwd: options.cwd,
    env,
    protocolVersion,
    requestTimeoutMs: assertTimeout(options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS, "requestTimeoutMs"),
    closeTimeoutMs: assertTimeout(options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS, "closeTimeoutMs")
  };
}

function isValidInitializeResult(value) {
  return isObject(value)
    && PROTOCOL_VERSIONS.includes(value.protocolVersion)
    && isObject(value.capabilities)
    && isObject(value.capabilities.tools)
    && value.capabilities.tools.listChanged === false
    && isObject(value.serverInfo)
    && value.serverInfo.name === PROTOCOL.serverInfo.name
    && typeof value.serverInfo.version === "string"
    && /^\d+\.\d+\.\d+$/.test(value.serverInfo.version);
}

function rejectedPending(error, requestId) {
  const promise = Promise.reject(error);
  promise.catch(() => {});
  return new PendingCall(null, requestId, promise);
}

function requestTimeout(options, fallback) {
  if (options !== undefined && !isObject(options)) throw new TypeError("Request options must be an object.");
  return assertTimeout(options?.timeoutMs ?? fallback, "timeoutMs");
}

function retainRequestId(history, requestId) {
  history.add(requestId);
  if (history.size > REQUEST_HISTORY_LIMIT) history.delete(history.values().next().value);
}

export class McpClient {
  #child;
  #stdin;
  #readline;
  #options;
  #pending = new Map();
  #settledIds = new Set();
  #expiredIds = new Set();
  #writeQueue = [];
  #backpressured = false;
  #nextId = 1n;
  #state = "open";
  #terminalError;
  #spawned = false;
  #processClosed = false;
  #initialized = false;
  #initializePromise;
  #exitPromise;
  #resolveExit;
  #closePromise;

  constructor(options = {}) {
    this.#options = normalizeOptions(options);
    this.#exitPromise = new Promise((resolvePromise) => { this.#resolveExit = resolvePromise; });

    let child;
    try {
      child = spawn(process.execPath, [this.#options.serverEntry], {
        cwd: this.#options.cwd,
        env: this.#options.env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: false
      });
    } catch (cause) {
      throw new McpClientError("TRANSPORT_ERROR", "Failed to spawn the MCP server.", {
        cause,
        details: { reason: "SPAWN" }
      });
    }

    this.#child = child;
    this.#stdin = child.stdin;
    child.once("spawn", () => { this.#spawned = true; });
    child.once("error", (cause) => this.#onProcessError(cause));
    child.once("exit", (code, signal) => this.#onExit(code, signal));
    child.once("close", (code, signal) => this.#onClose(code, signal));
    child.stderr.on("error", () => {});
    child.stderr.resume();
    child.stdout.on("error", (cause) => this.#onStreamError("stdout", cause));
    this.#stdin.on("error", (cause) => this.#onStreamError("stdin", cause));
    this.#stdin.on("drain", () => {
      this.#backpressured = false;
      this.#flushWrites();
    });

    this.#readline = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.#readline.on("line", (line) => this.#onLine(line));
    this.#readline.on("close", () => {
      if (!this.#processClosed && this.#state === "open") {
        this.#fail(new McpClientError("TRANSPORT_CLOSED", "MCP server stdout closed unexpectedly."));
      }
    });
  }

  initialize() {
    if (this.#initializePromise) return this.#initializePromise;
    if (this.#state !== "open") {
      const promise = Promise.reject(this.#closedError());
      promise.catch(() => {});
      return promise;
    }

    const pending = this.#request("initialize", {
      protocolVersion: this.#options.protocolVersion,
      capabilities: {},
      clientInfo: CLIENT_INFO
    }, this.#options.requestTimeoutMs);

    this.#initializePromise = pending.promise.then((result) => {
      if (!isValidInitializeResult(result)) {
        throw new McpClientError("INVALID_RESPONSE", "The MCP initialize result is invalid.", {
          requestId: pending.requestId
        });
      }
      this.#send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
      this.#initialized = true;
      return this;
    }).catch(async (error) => {
      await this.close();
      throw error;
    });
    return this.#initializePromise;
  }

  listTools(options) {
    const timeoutMs = requestTimeout(options, this.#options.requestTimeoutMs);
    const pending = this.#request("tools/list", undefined, timeoutMs);
    return new PendingCall(this, pending.requestId, pending.promise.then((result) => {
      if (!isObject(result) || !validateTools(result.tools)) {
        throw new McpClientError("INVALID_RESPONSE", "The MCP tools/list result is invalid.", {
          requestId: pending.requestId
        });
      }
      return result.tools;
    }));
  }

  callTool(name, args = {}, options) {
    if (typeof name !== "string" || name.length === 0) {
      throw new TypeError("Tool name must be a non-empty string.");
    }
    if (!isObject(args)) throw new TypeError("Tool arguments must be an object.");

    const timeoutMs = requestTimeout(options, this.#options.requestTimeoutMs);
    const pending = this.#request("tools/call", { name, arguments: args }, timeoutMs);
    return new PendingCall(this, pending.requestId, pending.promise.then((result) => {
      let valid = false;
      try {
        valid = isObject(result)
          && validateResult(result.structuredContent)
          && validateMcpToolResult(result)
          && result.structuredContent.tool === name
          && result.structuredContent.requestId === pending.requestId
          && result.isError === (result.structuredContent.status === "error");
      } catch {
        valid = false;
      }
      if (!valid) {
        throw new McpClientError("INVALID_RESPONSE", "The MCP tools/call result violates the public contract.", {
          requestId: pending.requestId
        });
      }
      return result.structuredContent;
    }));
  }

  delegate(input, options) {
    return this.callTool("stepfun_delegate", input, options);
  }

  status(options) {
    return this.callTool("stepfun_status", {}, options);
  }

  cancel(requestId, reason) {
    if (this.#state !== "open") throw this.#closedError();
    if (typeof requestId !== "string" && !Number.isSafeInteger(requestId)) {
      throw new TypeError("requestId must be a string or a safe integer.");
    }
    if (typeof requestId === "string" && requestId.length === 0) {
      throw new TypeError("requestId must not be empty.");
    }
    if (reason !== undefined && typeof reason !== "string") {
      throw new TypeError("Cancellation reason must be a string.");
    }

    const entry = this.#pending.get(String(requestId));
    return entry ? this.#sendCancellation(entry, reason) : false;
  }

  close() {
    if (this.#closePromise) return this.#closePromise;

    const closedError = this.#terminalError ?? new McpClientError("CLIENT_CLOSED", "The MCP client is closed.");
    this.#terminalError ??= closedError;
    this.#state = "closing";

    for (const entry of this.#pending.values()) {
      try {
        this.#sendCancellation(entry, "Client closed.");
      } catch {
        // Pending promises are rejected below even if the transport is already gone.
      }
    }
    this.#rejectAll(closedError);
    this.#endStdin();
    this.#closePromise = this.#waitForExit();
    return this.#closePromise;
  }

  #closedError() {
    return this.#terminalError ?? new McpClientError("CLIENT_CLOSED", "The MCP client is closed.");
  }

  #request(method, params, timeoutMs) {
    const requestId = String(this.#nextId++);
    if (this.#state !== "open") return rejectedPending(this.#closedError(), requestId);

    const promise = new Promise((resolvePromise, rejectPromise) => {
      const entry = {
        requestId,
        method,
        resolve: resolvePromise,
        reject: rejectPromise,
        timer: undefined
      };
      entry.timer = setTimeout(() => this.#onRequestTimeout(entry), timeoutMs);
      this.#pending.set(requestId, entry);
      try {
        this.#send({ jsonrpc: "2.0", id: requestId, method, params }, false);
      } catch (cause) {
        if (this.#pending.get(requestId) === entry) this.#pending.delete(requestId);
        clearTimeout(entry.timer);
        retainRequestId(this.#expiredIds, requestId);
        const error = cause instanceof McpClientError
          ? cause
          : new McpClientError("PROTOCOL_ERROR", `Failed to serialize the ${method} request.`, {
            cause,
            requestId,
            details: { reason: "SERIALIZATION" }
          });
        entry.reject(error);
      }
    });
    return new PendingCall(this, requestId, promise);
  }

  #onRequestTimeout(entry) {
    if (this.#pending.get(entry.requestId) !== entry) return;
    this.#pending.delete(entry.requestId);
    retainRequestId(this.#expiredIds, entry.requestId);
    try {
      this.#sendCancellation(entry, "Request timed out.");
    } catch {
      // The timeout remains the terminal result for this request.
    }
    entry.reject(new McpClientError("TRANSPORT_ERROR", `Timed out waiting for ${entry.method}.`, {
      requestId: entry.requestId,
      details: { reason: "REQUEST_TIMEOUT", method: entry.method }
    }));
  }

  #sendCancellation(entry, reason) {
    if (entry.method === "initialize") return false;
    const params = { requestId: entry.requestId };
    if (reason !== undefined) params.reason = reason;
    this.#send({ jsonrpc: "2.0", method: "notifications/cancelled", params }, true);
    return true;
  }

  #send(message, allowClosing = false) {
    if (this.#state !== "open" && !(allowClosing && this.#state === "closing")) {
      throw this.#closedError();
    }
    if (!this.#stdin || this.#stdin.destroyed || this.#stdin.writableEnded || !this.#stdin.writable) {
      throw new McpClientError("TRANSPORT_CLOSED", "The MCP server stdin is not writable.");
    }
    // Closing adds at most one cancellation per pending request.
    const queueLimit = WRITE_QUEUE_LIMIT + (this.#state === "closing" ? this.#pending.size : 0);
    if (this.#writeQueue.length >= queueLimit) {
      throw new McpClientError("TRANSPORT_ERROR", "The MCP server stdin write queue is full.", {
        details: { reason: "WRITE_QUEUE_FULL" }
      });
    }

    let line;
    try {
      line = JSON.stringify(message);
    } catch (cause) {
      throw new McpClientError("PROTOCOL_ERROR", "Failed to serialize a JSON-RPC message.", {
        cause,
        details: { reason: "SERIALIZATION" }
      });
    }
    this.#writeQueue.push(`${line}\n`);
    this.#flushWrites();
    if (this.#state === "closed") throw this.#closedError();
  }

  #flushWrites(ignoreBackpressure = false) {
    if (this.#backpressured && !ignoreBackpressure) return;
    if (ignoreBackpressure) this.#backpressured = false;

    while (this.#writeQueue.length > 0) {
      if (!this.#stdin || this.#stdin.destroyed || this.#stdin.writableEnded || !this.#stdin.writable) {
        this.#writeQueue.length = 0;
        if (this.#state === "open") {
          this.#fail(new McpClientError("TRANSPORT_CLOSED", "The MCP server stdin is not writable."));
        }
        return;
      }

      const line = this.#writeQueue.shift();
      try {
        const ready = this.#stdin.write(line);
        if (!ready && !ignoreBackpressure) {
          this.#backpressured = true;
          return;
        }
      } catch (cause) {
        this.#writeQueue.length = 0;
        if (this.#state === "open") {
          this.#fail(new McpClientError("TRANSPORT_ERROR", "MCP stdin stream failed.", {
            cause,
            details: { stream: "stdin" }
          }));
        }
        return;
      }
    }
  }

  #onLine(line) {
    if (this.#state !== "open") return;

    let message;
    try {
      message = JSON.parse(line);
    } catch (cause) {
      this.#fail(new McpClientError("PROTOCOL_ERROR", "MCP stdout was not valid JSON.", {
        cause,
        details: { reason: "PARSE" }
      }));
      return;
    }

    if (!isObject(message) || message.jsonrpc !== "2.0") {
      this.#fail(new McpClientError("PROTOCOL_ERROR", "MCP stdout contained an invalid JSON-RPC message."));
      return;
    }
    if (Object.hasOwn(message, "method")) {
      if (typeof message.method !== "string") {
        this.#fail(new McpClientError("PROTOCOL_ERROR", "MCP stdout contained an invalid JSON-RPC method."));
      }
      return;
    }
    if (!Object.hasOwn(message, "id") || typeof message.id !== "string") {
      this.#fail(new McpClientError("PROTOCOL_ERROR", "MCP responses must use the string request id."));
      return;
    }

    const requestId = message.id;
    if (this.#expiredIds.has(requestId)) return;
    const entry = this.#pending.get(requestId);
    if (!entry) {
      if (this.#settledIds.has(requestId)) {
        this.#fail(new McpClientError("DUPLICATE_REQUEST_ID", `MCP server repeated a response for request ${requestId}.`, {
          requestId
        }));
      } else {
        this.#fail(new McpClientError("PROTOCOL_ERROR", `MCP server responded to unknown request ${requestId}.`, {
          requestId
        }));
      }
      return;
    }

    const hasResult = Object.hasOwn(message, "result");
    const hasError = Object.hasOwn(message, "error");
    if (hasResult === hasError) {
      this.#fail(new McpClientError("PROTOCOL_ERROR", "MCP response must contain exactly one of result or error.", {
        requestId
      }));
      return;
    }
    if (hasError && (!isObject(message.error)
      || !Number.isSafeInteger(message.error.code)
      || typeof message.error.message !== "string")) {
      this.#fail(new McpClientError("PROTOCOL_ERROR", "MCP response contained an invalid JSON-RPC error.", {
        requestId
      }));
      return;
    }

    this.#pending.delete(requestId);
    clearTimeout(entry.timer);
    retainRequestId(this.#settledIds, requestId);
    if (hasError) {
      entry.reject(new McpClientError("PROTOCOL_ERROR", message.error.message, {
        requestId,
        details: { rpcCode: message.error.code, data: message.error.data }
      }));
    } else {
      entry.resolve(message.result);
    }
  }

  #fail(error) {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#terminalError = error;
    this.#rejectAll(error);
    this.#endStdin();
  }

  #rejectAll(error) {
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      retainRequestId(this.#expiredIds, entry.requestId);
      entry.reject(error);
    }
    this.#pending.clear();
  }

  #onStreamError(stream, cause) {
    if (this.#state !== "open") return;
    this.#fail(new McpClientError("TRANSPORT_ERROR", `MCP ${stream} stream failed.`, {
      cause,
      details: { stream }
    }));
  }

  #onProcessError(cause) {
    if (this.#state === "open") {
      this.#fail(new McpClientError("TRANSPORT_ERROR", "The MCP server process failed.", {
        cause,
        details: { reason: "PROCESS" }
      }));
    }
    if (!this.#spawned) {
      this.#processClosed = true;
      this.#resolveExit();
    }
  }

  #onExit(code, signal) {
    if (this.#state !== "open") return;
    this.#fail(new McpClientError("TRANSPORT_CLOSED", "The MCP server process exited unexpectedly.", {
      details: { code, signal }
    }));
  }

  #onClose(code, signal) {
    this.#processClosed = true;
    if (this.#state === "open") {
      this.#fail(new McpClientError("TRANSPORT_CLOSED", "The MCP server process closed unexpectedly.", {
        details: { code, signal }
      }));
    }
    this.#resolveExit();
  }

  #endStdin() {
    if (!this.#stdin || this.#stdin.destroyed || this.#stdin.writableEnded) {
      this.#writeQueue.length = 0;
      this.#backpressured = false;
      return;
    }
    if (this.#state === "closing") this.#flushWrites(true);
    else this.#writeQueue.length = 0;
    try {
      this.#stdin.end();
    } catch {
      // The process may already have closed between the state check and end().
    }
  }

  #waitForExit() {
    if (this.#processClosed) return Promise.resolve();

    return new Promise((resolvePromise) => {
      let finished = false;
      let terminateTimer;
      let killTimer;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(terminateTimer);
        clearTimeout(killTimer);
        resolvePromise();
      };

      terminateTimer = setTimeout(() => {
        if (finished || this.#processClosed) return;
        try {
          this.#child.kill("SIGTERM");
        } catch {
          // The force-kill fallback below still bounds close().
        }
        killTimer = setTimeout(() => {
          if (finished || this.#processClosed) return;
          try {
            this.#child.kill("SIGKILL");
          } catch {
            // There is nothing further to do if the process is already gone.
          }
          finish();
        }, FORCE_KILL_GRACE_MS);
      }, this.#options.closeTimeoutMs);
      this.#exitPromise.then(finish);
    });
  }
}

export async function connect(options = {}) {
  const client = new McpClient(options);
  try {
    await client.initialize();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
