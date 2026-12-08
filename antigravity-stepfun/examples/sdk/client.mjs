import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { DEFAULT_PROTOCOL_VERSION, deepEqual } from "../../contracts/index.mjs";

export class StepFunMcpError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = "StepFunMcpError";
    this.code = code;
    this.details = details;
  }
}

export class StepFunMcpClient {
  constructor({ command = process.execPath, args = [], cwd, env = {}, requestTimeoutMs = 10000 } = {}) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.requestTimeoutMs = requestTimeoutMs;
    this.sequence = 0;
    this.pending = new Map();
    this.child = null;
    this.lines = null;
    this.stderr = "";
    this.closing = false;
    this.closePromise = null;
    this.exitPromise = null;
  }

  async connect() {
    if (this.child) throw new StepFunMcpError("ALREADY_CONNECTED", "The client is already connected.");
    this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      shell: false
    });
    this.exitPromise = new Promise((resolve) => this.child.once("close", resolve));
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-65536);
    });
    this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.lines.on("line", (line) => this.#onLine(line));
    this.child.once("error", (error) => {
      this.#rejectPending(new StepFunMcpError("TRANSPORT_ERROR", "MCP process error.", { causeCode: error.code }));
    });
    this.child.once("close", () => {
      if (!this.closing) {
        this.#rejectPending(new StepFunMcpError("TRANSPORT_CLOSED", "MCP process closed before a response arrived."));
      }
    });

    try {
      const initialized = await this.request("initialize", {
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "stepfun-example-client", version: "0.0.0" }
      });
      this.notify("notifications/initialized", {});
      return initialized;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  #onLine(line) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      this.#rejectPending(new StepFunMcpError("PROTOCOL_ERROR", "MCP stdout was not valid JSON."));
      return;
    }
    if (!message || !Object.hasOwn(message, "id")) return;
    const entry = this.pending.get(String(message.id));
    if (!entry) return;
    this.pending.delete(String(message.id));
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new StepFunMcpError("RPC_ERROR", message.error.message ?? "JSON-RPC error.", message.error));
    } else {
      entry.resolve(message.result);
    }
  }

  #rejectPending(error) {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  #send(message) {
    if (!this.child || this.closing || this.child.stdin.destroyed) {
      throw new StepFunMcpError("NOT_CONNECTED", "The MCP client is not connected.");
    }
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request(method, params = {}, { requestId, timeoutMs = this.requestTimeoutMs } = {}) {
    const id = requestId ?? String(++this.sequence);
    if (typeof id !== "string" && typeof id !== "number") {
      throw new StepFunMcpError("INVALID_REQUEST_ID", "requestId must be a string or number.");
    }
    if (this.pending.has(String(id))) {
      throw new StepFunMcpError("DUPLICATE_REQUEST_ID", `Request id ${id} is already pending.`);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new StepFunMcpError("REQUEST_TIMEOUT", `Timed out waiting for ${method}.`));
      }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
      try {
        this.#send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(String(id));
        reject(error);
      }
    });
  }

  notify(method, params = {}) {
    this.#send({ jsonrpc: "2.0", method, params });
  }

  listTools(options) {
    return this.request("tools/list", {}, options);
  }

  delegate(args, options) {
    return this.request("tools/call", { name: "stepfun_delegate", arguments: args }, options);
  }

  status(options) {
    return this.request("tools/call", { name: "stepfun_status", arguments: {} }, options);
  }

  cancel(requestId) {
    this.notify("notifications/cancelled", { requestId });
  }

  async close() {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    if (!this.child) return;
    let killTimer;
    const terminateTimer = setTimeout(() => {
      this.child.kill("SIGTERM");
      killTimer = setTimeout(() => this.child.kill("SIGKILL"), 2000);
    }, 5000);
    this.child.stdin.end();
    this.closePromise = this.exitPromise.then(() => {
      clearTimeout(terminateTimer);
      clearTimeout(killTimer);
      this.#rejectPending(new StepFunMcpError("TRANSPORT_CLOSED", "The MCP client was closed."));
      this.lines?.close();
    });
    return this.closePromise;
  }
}

export function toolResult(response) {
  if (!response || !Array.isArray(response.content) || response.content.length !== 1
    || response.content[0]?.type !== "text" || !Object.hasOwn(response, "structuredContent")) {
    throw new StepFunMcpError("PROTOCOL_ERROR", "Missing MCP tool result envelope.");
  }
  let textResult;
  try {
    textResult = JSON.parse(response.content[0].text);
  } catch {
    throw new StepFunMcpError("PROTOCOL_ERROR", "MCP text content was not valid JSON.");
  }
  if (!deepEqual(textResult, response.structuredContent)) {
    throw new StepFunMcpError("PROTOCOL_ERROR", "Text and structured tool results differ.");
  }
  return response.structuredContent;
}
