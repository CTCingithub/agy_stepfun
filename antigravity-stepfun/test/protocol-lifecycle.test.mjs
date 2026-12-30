import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { DEFAULT_PROTOCOL_VERSION, PROTOCOL_VERSIONS, TOOLS } from "../src/contract.mjs";
import { cancelledError } from "../src/errors.mjs";
import { errorResult } from "../src/result.mjs";
import { createMcp, MAX_INPUT_FRAME_BYTES } from "../src/server.mjs";
import { StepFunService } from "../src/service.mjs";
import { candidateRoot, fakeStep, makeTempDir, serverPath } from "../test-utils/helpers.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rpc(id, method, params = {}) {
  return { jsonrpc: "2.0", id, method, params };
}

async function createInProcessHarness(t, { env = {}, options = {} } = {}) {
  const root = await makeTempDir(t, "inproc-");
  const record = path.join(root, "calls.jsonl");
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const messages = [];
  let buffered = "";
  stdout.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    let newline;
    while ((newline = buffered.indexOf("\n")) !== -1) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  stderr.resume();

  const server = createMcp({
    stdin,
    stdout,
    stderr,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      STEPFUN_STEP_BIN: fakeStep,
      STEPFUN_ALLOWED_ROOTS: root,
      STEPFUN_LOG_LEVEL: "silent",
      FAKE_RECORD: record,
      ...env
    },
    endStdout: false,
    ...options
  });

  const send = (message) => stdin.write(`${JSON.stringify(message)}\n`);
  const sendRaw = (line) => stdin.write(line);
  const notify = (method, params = {}) => send({ jsonrpc: "2.0", method, params });
  const waitFor = async (predicate, timeoutMs = 5000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = messages.find(predicate);
      if (found) return found;
      await delay(5);
    }
    throw new Error("Timed out waiting for an MCP message.");
  };
  const request = async (method, params = {}, id = String(messages.length + 1)) => {
    send({ jsonrpc: "2.0", id, method, params });
    return waitFor((message) => message.id === id);
  };
  const call = async (name, args = {}, id) => {
    const response = await request("tools/call", { name, arguments: args }, id);
    return response.result.structuredContent;
  };
  const records = async () => {
    try {
      const text = await readFile(record, "utf8");
      return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    } catch (error) {
      if (error?.code === "ENOENT") return [];
      throw error;
    }
  };

  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
    stderr.destroy();
  });

  return { root, record, stdin, stdout, stderr, server, messages, send, sendRaw, notify, request, call, waitFor, records };
}

test("request ids are limited to 64 characters and numeric ids are supported", async (t) => {
  const h = await createInProcessHarness(t);
  const id64 = "a".repeat(64);
  const accepted = await h.request("ping", {}, id64);
  assert.equal(accepted.id, id64);
  h.send(rpc("b".repeat(65), "ping"));
  const rejected = await h.waitFor((message) => message.id === null && message.error?.code === -32600);
  assert.equal(rejected.error.code, -32600);
  const numeric = await h.request("ping", {}, 42);
  assert.equal(numeric.id, 42);
  assert.deepEqual((await h.request("tools/list", {}, "tools")).result.tools, TOOLS);
  assert.equal((await h.request("initialize", {}, "init")).result.protocolVersion, DEFAULT_PROTOCOL_VERSION);
  assert.ok(PROTOCOL_VERSIONS.includes(DEFAULT_PROTOCOL_VERSION));
});

test("input frames over 1 MiB are rejected without losing framing", async (t) => {
  const h = await createInProcessHarness(t);
  h.sendRaw(`${"x".repeat(MAX_INPUT_FRAME_BYTES + 1)}\n`);
  const oversized = await h.waitFor((message) => message.error?.code === -32700);
  assert.equal(oversized.id, null);
  const ping = await h.request("ping", {}, "after-large-frame");
  assert.deepEqual(ping.result, {});

  const base = JSON.stringify(rpc("exact", "ping"));
  const exact = base + " ".repeat(MAX_INPUT_FRAME_BYTES - Buffer.byteLength(base));
  h.sendRaw(`${exact}\n`);
  const exactResponse = await h.waitFor((message) => message.id === "exact");
  assert.deepEqual(exactResponse.result, {});
});

test("duplicate active ids reject the new request and preserve the original", async (t) => {
  const h = await createInProcessHarness(t, { env: { FAKE_MODE: "cancel" } });
  h.send(rpc("duplicate", "tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "wait", cwd: h.root, timeoutMs: 5000 }
  }));
  const deadline = Date.now() + 3000;
  while ((await h.records()).length === 0 && Date.now() < deadline) await delay(5);
  assert.equal((await h.records()).length, 1);

  h.send(rpc("duplicate", "tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "replacement", cwd: h.root, timeoutMs: 5000 }
  }));
  const rejected = await h.waitFor((message) => message.id === "duplicate" && message.error);
  assert.equal(rejected.error.code, -32600);
  assert.equal(h.server.activeCount, 1);

  h.notify("notifications/cancelled", { requestId: "duplicate" });
  const original = await h.waitFor((message) => message.id === "duplicate" && message.result);
  assert.equal(original.result.structuredContent.error.code, "CANCELLED");
  assert.equal((await h.records()).length, 1);
});

for (const id of [7, "7"]) {
  test(`active numeric and string ids stay distinct when cancelling ${typeof id} 7`, async (t) => {
    const service = {
      async execute(tool, _args, { requestId, signal }) {
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
        return errorResult({ tool, requestId, error: cancelledError() });
      }
    };
    const h = await createInProcessHarness(t, { options: { service } });
    const call = (requestId) => h.send(rpc(requestId, "tools/call", { name: "stepfun_delegate" }));
    call(7);
    call("7");
    assert.equal(h.server.activeCount, 2);

    call(id);
    const duplicate = await h.waitFor((message) => message.id === id && message.error);
    assert.equal(duplicate.error.code, -32600);
    assert.equal(h.server.activeCount, 2);

    h.notify("notifications/cancelled", { requestId: id });
    const cancelled = await h.waitFor((message) => message.id === id && message.result);
    assert.equal(cancelled.result.structuredContent.error.code, "CANCELLED");
    assert.equal(cancelled.result.structuredContent.requestId, "7");
    assert.equal(h.server.activeCount, 1);

    const otherId = id === 7 ? "7" : 7;
    h.notify("notifications/cancelled", { requestId: otherId });
    const other = await h.waitFor((message) => message.id === otherId && message.result);
    assert.equal(other.result.structuredContent.error.code, "CANCELLED");
    assert.equal(other.result.structuredContent.requestId, "7");
  });
}

test("at most 20 delegate calls may be active simultaneously while stepfun_status still bypasses", async (t) => {
  const h = await createInProcessHarness(t, { env: { FAKE_MODE: "cancel" } });
  for (let index = 0; index < 21; index += 1) {
    h.send(rpc(`active-${index}`, "tools/call", {
      name: "stepfun_delegate",
      arguments: { prompt: "wait", cwd: h.root, timeoutMs: 5000 }
    }));
  }
  const rejected = await h.waitFor((message) => message.id === "active-20" && message.error);
  assert.equal(rejected.error.code, -32600);
  assert.equal(h.server.activeCount, 20);

  const statusRes = await h.call("stepfun_status", {}, "status-while-full");
  assert.equal(statusRes.status, "ok");

  for (let index = 0; index < 20; index += 1) {
    h.notify("notifications/cancelled", { requestId: `active-${index}` });
  }
  const deadline = Date.now() + 5000;
  while (h.server.activeCount !== 0 && Date.now() < deadline) await delay(5);
  assert.equal(h.server.activeCount, 0);
});

test("stdout backpressure pauses and resumes normal requests", async (t) => {
  const stdin = new PassThrough();
  const callbacks = [];
  const received = [];
  const stdout = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      received.push(chunk.toString("utf8"));
      callbacks.push(callback);
    }
  });
  const server = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    env: { STEPFUN_LOG_LEVEL: "silent" },
    endStdout: false,
    outputHighWaterBytes: 1
  });
  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });

  stdin.write(`${JSON.stringify(rpc("blocked-1", "ping"))}\n`);
  const deadline = Date.now() + 2000;
  while (!server.inputPaused && Date.now() < deadline) await delay(5);
  assert.equal(server.inputPaused, true);
  stdin.write(`${JSON.stringify(rpc("blocked-2", "ping"))}\n`);
  await delay(20);
  assert.equal(received.length, 1);

  callbacks.shift()();
  const secondDeadline = Date.now() + 2000;
  while (callbacks.length === 0 && Date.now() < secondDeadline) await delay(5);
  assert.equal(received.length, 2);
  callbacks.shift()();
  await delay(20);
  assert.equal(server.inputPaused, false);
});

for (const action of ["cancel", "EOF"]) {
  test(`stdout backpressure does not delay ${action} for active work`, { timeout: 4000 }, async (t) => {
    const stdin = new PassThrough();
    const callbacks = [];
    const stdout = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) { callbacks.push(callback); }
    });
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const service = new StepFunService(loadConfig({ STEPFUN_ALLOWED_ROOTS: process.cwd() }), {
      runner: ({ signal }) => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(cancelledError()), { once: true });
        markStarted(signal);
      })
    });
    const server = createMcp({ stdin, stdout, service, stderr: new PassThrough() });
    t.after(async () => {
      const closing = server.close();
      while (callbacks.length > 0) callbacks.shift()();
      await closing;
      stdin.destroy();
      stdout.destroy();
    });

    stdin.write(`${JSON.stringify(rpc("active", "tools/call", {
      name: "stepfun_delegate", arguments: { prompt: "wait", cwd: process.cwd() }
    }))}\n`);
    const signal = await started;
    stdin.write(`${JSON.stringify(rpc("blocked", "ping"))}\n`);
    assert.equal(server.inputPaused, true);
    if (action === "cancel") {
      stdin.write(`${JSON.stringify(rpc("deferred", "ping"))}\n`);
      stdin.write('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"active"}}\n');
    } else {
      stdin.end();
    }
    const deadline = Date.now() + 500;
    while (!signal.aborted && Date.now() < deadline) await delay(5);
    assert.equal(signal.aborted, true);
    if (action === "cancel") stdin.end();
    while (callbacks.length > 0) callbacks.shift()();
    await server.closed;
    assert.equal(server.activeCount, 0);
  });
}

for (const id of [7, "7"]) {
  test(`cancellation overtakes only the matching deferred ${typeof id} id`, async (t) => {
    const stdin = new PassThrough();
    const callbacks = [];
    const replies = [];
    const stdout = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        replies.push(JSON.parse(chunk.toString("utf8")));
        callbacks.push(callback);
      }
    });
    let attempts = 0;
    const service = new StepFunService(loadConfig({ STEPFUN_ALLOWED_ROOTS: process.cwd() }), {
      runner: async () => {
        attempts += 1;
        return { stdout: Buffer.from('{"text":"ok"}'), stderrTruncated: false, exitCode: 0 };
      }
    });
    const server = createMcp({ stdin, stdout, service, stderr: new PassThrough(), endStdout: false });
    t.after(async () => {
      await server.close();
      stdin.destroy();
      stdout.destroy();
    });
    const call = (requestId) => `${JSON.stringify(rpc(requestId, "tools/call", {
      name: "stepfun_delegate", arguments: { prompt: "wait", cwd: process.cwd() }
    }))}\n`;
    stdin.write(`${JSON.stringify(rpc("blocked", "ping"))}\n`);
    stdin.write(call(7));
    stdin.write(call("7"));
    stdin.write(call(id));
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id } })}\n`);
    assert.equal(server.activeCount, 0);
    const deadline = Date.now() + 1000;
    while (replies.length < 4 && Date.now() < deadline) {
      if (callbacks.length > 0) callbacks.shift()();
      await delay(5);
    }
    assert.equal(attempts, 1);
    assert.equal(replies.length, 4);
    assert.equal(replies.find((message) => message.error)?.error.code, -32600);
    const cancelled = replies.find((message) => message.id === id && message.result).result.structuredContent;
    assert.equal(cancelled.error.code, "CANCELLED");
    assert.equal(cancelled.meta.attempts, 0);
    const otherId = id === 7 ? "7" : 7;
    const other = replies.find((message) => message.id === otherId).result.structuredContent;
    assert.equal(other.status, "ok");
    assert.equal(other.requestId, "7");
  });
}

test("blocked stdout cannot accumulate an unbounded backlog of new requests", async (t) => {
  const stdin = new PassThrough();
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) { setImmediate(callback); }
  });
  const server = createMcp({
    stdin, stdout, stderr: new PassThrough(), maxDeferredInputBytes: 128
  });
  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });
  stdin.write(`${JSON.stringify(rpc("first", "ping"))}\n`);
  stdin.write(`${JSON.stringify(rpc("x".repeat(129), "ping"))}\n`);
  await server.closed;
  assert.equal(server.activeCount, 0);
});

test("stdout output queue closes the connection at its hard limit", async (t) => {
  const stdin = new PassThrough();
  const callbacks = [];
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      callbacks.push(callback);
    }
  });
  const server = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    env: { STEPFUN_LOG_LEVEL: "silent" },
    endStdout: false,
    outputHighWaterBytes: 1,
    maxOutputQueueBytes: 256
  });
  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });

  for (let index = 0; index < 20; index += 1) {
    await server.handleMessage(rpc(`queued-${index}`, "ping"));
  }
  assert.equal(server.closing, true);
  assert.equal(server.queuedOutputBytes, 0);
  assert.ok(callbacks.length > 0);
  callbacks.shift()();
  await server.closed;
});

test("output queue overflow cancels active work and ends stdout", async (t) => {
  const stdin = new PassThrough();
  const callbacks = [];
  const stdout = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      callbacks.push(callback);
    }
  });
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  let aborted = false;
  const service = {
    execute(tool, _args, { requestId, signal }) {
      return new Promise((resolve) => {
        const onAbort = () => {
          aborted = true;
          resolve(errorResult({ tool, requestId, error: cancelledError() }));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
        markStarted();
      });
    }
  };
  const server = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    service,
    env: { STEPFUN_LOG_LEVEL: "silent" },
    outputHighWaterBytes: 1,
    maxOutputQueueBytes: 256
  });
  t.after(async () => {
    while (callbacks.length > 0) callbacks.shift()();
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });

  await server.handleMessage(rpc("active", "tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "wait", cwd: process.cwd() }
  }));
  await started;
  for (let index = 0; index < 20; index += 1) {
    await server.handleMessage(rpc(`overflow-${index}`, "ping"));
  }
  assert.equal(server.closing, true);
  assert.equal(aborted, true);
  while (callbacks.length > 0) callbacks.shift()();
  await server.closed;
  assert.equal(stdout.writableEnded, true);
});

test("SIGTERM shuts down the stdio server cleanly after cancelling child", async (t) => {
  const root = await makeTempDir(t, "sigterm-");
  const record = path.join(root, "calls.jsonl");
  const cleanup = path.join(root, "cleanup.jsonl");
  const child = spawn(process.execPath, [serverPath], {
    cwd: candidateRoot,
    env: {
      ...process.env,
      STEPFUN_STEP_BIN: fakeStep,
      STEPFUN_ALLOWED_ROOTS: root,
      STEPFUN_LOG_LEVEL: "silent",
      FAKE_MODE: "cancel",
      FAKE_RECORD: record,
      FAKE_CLEANUP_RECORD: cleanup
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const stdout = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk.toString("utf8")));
  const exit = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });

  child.stdin.write(`${JSON.stringify(rpc("term", "tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "wait", cwd: root, timeoutMs: 5000 }
  }))}\n`);
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    try {
      if ((await readFile(record, "utf8")).trim()) break;
    } catch {
      // Wait for fake CLI start.
    }
    await delay(10);
  }
  child.kill("SIGTERM");
  assert.deepEqual(await exit, { code: 0, signal: null });
  assert.equal(stdout.join(""), "");
  assert.ok((await readFile(cleanup, "utf8")).includes('"mode":"cancel"'));
});

test("unexpected service failures become generic INTERNAL_ERROR results", async (t) => {
  const h = await createInProcessHarness(t, {
    options: {
      service: Object.assign(Object.create(StepFunService.prototype), {
        async execute() {
          throw new Error("secret internal detail");
        }
      })
    }
  });
  const result = await h.call("stepfun_status", {}, "internal");
  assert.equal(result.error.code, "INTERNAL_ERROR");
  assert.doesNotMatch(result.error.message, /secret internal detail/u);
});
