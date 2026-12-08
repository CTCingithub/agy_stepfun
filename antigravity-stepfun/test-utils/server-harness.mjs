import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { TOOLS, validateMcpToolResult, validateResult } from "../contracts/index.mjs";

export const packageRoot = fileURLToPath(new URL("../", import.meta.url));
export const fakeCliPath = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
export const servers = Object.freeze({
  ROOT: resolve(packageRoot, "src/server.mjs")
});
export const underTest = process.env.SERVER_UNDER_TEST ?? "ROOT";
if (!Object.hasOwn(servers, underTest)) throw new Error(`Unknown SERVER_UNDER_TEST: ${underTest}`);

export function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), `stepfun-${underTest}-`));
  const logPath = join(root, "calls.jsonl");
  const outside = mkdtempSync(join(tmpdir(), "stepfun-outside-"));
  const env = {
    ...process.env,
    HOME: root,
    PATH: process.env.PATH,
    STEPFUN_STEP_BIN: fakeCliPath,
    STEPFUN_ALLOWED_ROOTS: root,
    STEPFUN_DEFAULT_TIMEOUT_MS: "5000",
    STEPFUN_MAX_TIMEOUT_MS: "10000",
    STEPFUN_MAX_OUTPUT_BYTES: "2097152",
    STEPFUN_MAX_STDERR_BYTES: "65536",
    STEPFUN_ENABLE_RETRY: "false",
    STEPFUN_LOG_LEVEL: "silent",
    FAKE_STEP_RECORD: logPath,
    STEPFUN_FAKE_LOG: logPath,
    SECRET_SHOULD_NOT_PASS: "must-not-reach-child",
    SECRET_TOKEN: "must-not-reach-child",
    API_KEY: "must-not-reach-child"
  };
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });
  return { root, outside, logPath, env };
}

export function startServer(serverEntry, env = {}, cwd) {
  const child = spawn(process.execPath, [serverEntry], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const messages = [];
  const waiters = [];
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
    let index;
    while ((index = stdout.indexOf("\n")) >= 0) {
      const line = stdout.slice(0, index);
      stdout = stdout.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      messages.push(message);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(message)) {
          const waiter = waiters.splice(i, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(message);
        }
      }
    }
  });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  return {
    child, messages, exited,
    get stderr() { return stderr; },
    send(value) { child.stdin.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`); },
    waitFor(predicate, timeoutMs = 8000) {
      const existing = messages.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolveWait, reject) => {
        const waiter = { predicate, resolve: resolveWait };
        waiter.timer = setTimeout(() => {
          waiters.splice(waiters.indexOf(waiter), 1);
          reject(new Error(`Timed out waiting for MCP response; stderr=${stderr}`));
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    response(id) { return this.waitFor((message) => Object.hasOwn(message, "id") && String(message.id) === String(id)); },
    async initialize(version = "2025-06-18", id = 1) {
      this.send({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: version } });
      const response = await this.response(id);
      this.send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
      return response;
    },
    end() { child.stdin.end(); },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      return exited;
    }
  };
}

export function readCalls(logPath) {
  try {
    return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

export const toolCall = (id, name, args = {}) => ({
  jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args }
});

export function resultOf(response, tool = "stepfun_delegate") {
  assert.ok(response.result, JSON.stringify(response));
  assert.ok(validateMcpToolResult(response.result));
  const result = response.result.structuredContent;
  assert.ok(validateResult(result));
  assert.equal(result.tool, tool);
  assert.equal(result.requestId, String(response.id));
  return result;
}

export async function waitUntil(predicate, timeoutMs = 5000, label = "condition") {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

export async function waitForCalls(logPath, count) {
  await waitUntil(() => readCalls(logPath).filter((call) => call.type === "start").length >= count,
    5000, `${count} CLI starts`);
}

export function withTimeout(promise, timeoutMs = 8000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs); })
  ]).finally(() => clearTimeout(timer));
}

export function pidRunning(pid) {
  try { process.kill(pid, 0); } catch (error) { if (error?.code === "ESRCH") return false; throw error; }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] === "Z") return false;
    } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
  }
  return true;
}

export function setup(t, envOverrides = {}) {
  const f = fixture(t);
  Object.assign(f.env, envOverrides);
  const client = startServer(servers[underTest], f.env);
  t.after(() => client.close());
  return { ...f, client };
}

export async function initialized(t, envOverrides = {}) {
  const f = setup(t, envOverrides);
  const init = await f.client.initialize();
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.deepEqual(init.result.serverInfo, { name: "antigravity-stepfun", version: "0.1.0" });
  return f;
}

export { TOOLS, symlinkSync };
