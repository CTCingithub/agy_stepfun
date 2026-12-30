import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  McpClient,
  McpClientError,
  PendingCall,
  SDK_ERROR_CODES,
  connect
} from "../index.mjs";

const fixture = fileURLToPath(new URL("./fixtures/fake-server.mjs", import.meta.url));
const sdkRoot = fileURLToPath(new URL("../", import.meta.url));

function options(scenario = "normal", overrides = {}) {
  return {
    serverEntry: fixture,
    inheritEnv: false,
    env: { FAKE_SCENARIO: scenario },
    requestTimeoutMs: 500,
    closeTimeoutMs: 100,
    ...overrides
  };
}

async function withClient(scenario, run, overrides = {}) {
  const client = await connect(options(scenario, overrides));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

async function withBackpressure(scenario, run) {
  const directory = mkdtempSync(join(tmpdir(), "sdk-backpressure-"));
  try {
    await withClient(scenario, (client) => run(client, {
      resume: () => writeFileSync(join(directory, "resume"), ""),
      readTrace: () => JSON.parse(readFileSync(join(directory, "trace.json"), "utf8"))
    }), {
      env: { FAKE_SCENARIO: scenario, FAKE_BACKPRESSURE_DIR: directory },
      requestTimeoutMs: 2_000,
      closeTimeoutMs: 500
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function fillWriteQueue(client) {
  // The first large write blocks in the pipe; only subsequent messages count towards the limit.
  const first = client.delegate({ prompt: "first", cwd: "x".repeat(256 * 1_024) });
  const queued = Array.from({ length: 1_024 }, () => client.status());
  return [first, ...queued];
}

function hasCode(code) {
  return (error) => {
    assert.ok(error instanceof McpClientError);
    assert.equal(error.code, code);
    return true;
  };
}

test("exports the six stable SDK error codes", () => {
  assert.deepEqual(SDK_ERROR_CODES, [
    "CLIENT_CLOSED",
    "TRANSPORT_ERROR",
    "TRANSPORT_CLOSED",
    "PROTOCOL_ERROR",
    "INVALID_RESPONSE",
    "DUPLICATE_REQUEST_ID"
  ]);
  assert.ok(Object.isFrozen(SDK_ERROR_CODES));
  assert.throws(() => new McpClientError("UNKNOWN", "bad"), TypeError);

  const cause = new Error("cause");
  const error = new McpClientError("TRANSPORT_ERROR", "failed", {
    cause,
    requestId: "7",
    details: { reason: "TEST" }
  });
  assert.equal(error.name, "McpClientError");
  assert.equal(error.cause, cause);
  assert.equal(error.requestId, "7");
  assert.deepEqual(error.details, { reason: "TEST" });
});

test("connect initializes and exposes listTools, callTool, delegate, and status", async () => {
  await withClient("normal", async (client) => {
    assert.equal(await client.initialize(), client);

    const toolsCall = client.listTools();
    assert.ok(toolsCall instanceof PendingCall);
    assert.equal(toolsCall.requestId, "2");
    const tools = await toolsCall;
    assert.deepEqual(tools.map((tool) => tool.name), ["stepfun_delegate", "stepfun_status"]);

    const statusCall = client.status();
    assert.equal(statusCall.requestId, "3");
    const status = await statusCall;
    assert.equal(status.tool, "stepfun_status");
    assert.equal(status.requestId, statusCall.requestId);
    assert.equal(status.status, "ok");
    assert.equal(status.result.authenticated, true);

    const generic = await client.callTool("stepfun_status", {});
    assert.equal(generic.requestId, "4");

    const delegateCall = client.delegate({
      prompt: "Return a deterministic fake response.",
      cwd: sdkRoot,
      profile: "read-only",
      approvalMode: "deny",
      timeoutMs: 1_000
    });
    assert.equal(delegateCall.requestId, "5");
    const delegated = await delegateCall;
    assert.equal(delegated.tool, "stepfun_delegate");
    assert.equal(delegated.requestId, delegateCall.requestId);
    assert.equal(delegated.result.text, "fake:Return a deterministic fake response.");
  });
});

test("request ids are monotonic strings and concurrent responses stay matched", async () => {
  await withClient("normal", async (client) => {
    const slow = client.delegate({ prompt: "delay:40", cwd: sdkRoot });
    const fast = client.status();
    assert.equal(slow.requestId, "2");
    assert.equal(fast.requestId, "3");

    const [slowResult, fastResult] = await Promise.all([slow, fast]);
    assert.equal(slowResult.requestId, "2");
    assert.equal(fastResult.requestId, "3");

    const next = client.listTools();
    assert.equal(next.requestId, "4");
    await next;
  });
});

test("settled and expired request histories stop growing after many requests", async () => {
  const originalAdd = Set.prototype.add;
  const histories = [];
  let client;
  Set.prototype.add = function (value) {
    if (typeof value === "string" && /^\d+$/.test(value) && !histories.includes(this)) histories.push(this);
    return originalAdd.call(this, value);
  };

  try {
    client = await connect(options("normal", { requestTimeoutMs: 2_000 }));
    for (let index = 0; index < 1_100; index += 1) await client.status();
    assert.equal(histories.length, 1);
    assert.equal(histories[0].size, 1_024, "settled history limit");
    for (let index = 0; index < 100; index += 1) await client.status();
    assert.equal(histories[0].size, 1_024, "settled history after eviction");

    const circular = {};
    circular.self = circular;
    for (let index = 0; index < 1_100; index += 1) {
      await assert.rejects(client.callTool("stepfun_status", circular).promise, hasCode("PROTOCOL_ERROR"));
    }
    assert.equal(histories.length, 2);
    assert.equal(histories[1].size, 1_024, "expired history limit");
    for (let index = 0; index < 100; index += 1) {
      await assert.rejects(client.callTool("stepfun_status", circular).promise, hasCode("PROTOCOL_ERROR"));
    }
    assert.equal(histories[1].size, 1_024, "expired history after eviction");
  } finally {
    Set.prototype.add = originalAdd;
    await client?.close();
  }
});

test("PendingCall.cancel sends cancellation and resolves with the tool error Result", async () => {
  await withClient("normal", async (client) => {
    const pending = client.delegate({ prompt: "slow", cwd: sdkRoot });
    assert.equal(pending.cancel("test cancellation"), true);
    const result = await pending;
    assert.equal(result.requestId, pending.requestId);
    assert.equal(result.status, "error");
    assert.equal(result.error.code, "CANCELLED");
    assert.equal(pending.cancel(), false);
  });
});

test("stdin backpressure preserves request and cancellation order", async () => {
  await withBackpressure("backpressure-order", async (client, { resume, readTrace }) => {
    const first = client.delegate({ prompt: "first", cwd: "x".repeat(256 * 1_024) });
    const second = client.delegate({ prompt: "second", cwd: sdkRoot });
    const cancelled = client.delegate({ prompt: "slow", cwd: sdkRoot });
    assert.equal(cancelled.cancel("cancel while backpressured"), true);

    resume();
    const [firstResult, secondResult, cancelledResult] = await Promise.all([first, second, cancelled]);
    assert.equal(firstResult.result.text, "0:first");
    assert.equal(secondResult.result.text, "1:second");
    assert.equal(cancelledResult.error.code, "CANCELLED");
    await client.close();
    assert.deepEqual(readTrace(), [
      ["tools/call", first.requestId],
      ["tools/call", second.requestId],
      ["tools/call", cancelled.requestId],
      ["notifications/cancelled", cancelled.requestId]
    ]);
  });
});

test("client.cancel accepts the PendingCall request id", async () => {
  await withClient("normal", async (client) => {
    const pending = client.delegate({ prompt: "slow", cwd: sdkRoot });
    assert.equal(client.cancel(pending.requestId, "cancel by id"), true);
    const result = await pending.promise;
    assert.equal(result.error.code, "CANCELLED");
  });
});

test("close is idempotent and rejects unfinished calls", async () => {
  const client = await connect(options());
  const pending = client.delegate({ prompt: "never", cwd: sdkRoot });
  const rejection = assert.rejects(pending.promise, hasCode("CLIENT_CLOSED"));

  const firstClose = client.close();
  const secondClose = client.close();
  assert.strictEqual(firstClose, secondClose);
  await rejection;
  await firstClose;
  await client.close();

  await assert.rejects(client.status().promise, hasCode("CLIENT_CLOSED"));
  assert.throws(() => client.cancel("2"), hasCode("CLIENT_CLOSED"));
});

test("stdin accepts queued write 1024 and rejects write 1025", { timeout: 5_000 }, async () => {
  await withBackpressure("backpressure-order", async (client, { resume, readTrace }) => {
    const calls = fillWriteQueue(client);
    const overflow = client.status();
    await assert.rejects(overflow.promise, (error) => {
      assert.ok(error instanceof McpClientError);
      assert.equal(error.code, "TRANSPORT_ERROR");
      assert.equal(error.details.reason, "WRITE_QUEUE_FULL");
      return true;
    });

    resume();
    const results = await Promise.all(calls);
    assert.equal(results.at(-1).status, "ok");
    assert.equal(results.at(-1).requestId, calls.at(-1).requestId);
    await client.close();
    assert.deepEqual(readTrace(), calls.map((call) => ["tools/call", call.requestId]));
  });
});

test("close flushes a full stdin queue and cancellations in FIFO order", { timeout: 5_000 }, async () => {
  await withBackpressure("backpressure-close", async (client, { resume, readTrace }) => {
    const calls = fillWriteQueue(client);
    const rejections = calls.map((call) => assert.rejects(call.promise, hasCode("CLIENT_CLOSED")));
    const started = performance.now();
    const closing = client.close();
    resume();
    await closing;
    assert.ok(performance.now() - started < 2_000, "close() did not complete within its bounded grace period");
    await Promise.all(rejections);

    const ids = calls.map((call) => call.requestId);
    assert.deepEqual(readTrace(), [
      ...ids.map((id) => ["tools/call", id]),
      ...ids.map((id) => ["notifications/cancelled", id])
    ]);
  });
});

test("close stays bounded when the server never resumes reading", { timeout: 3_000 }, async () => {
  await withBackpressure("backpressure-close", async (client) => {
    const calls = fillWriteQueue(client);
    const rejections = calls.map((call) => assert.rejects(call.promise, hasCode("CLIENT_CLOSED")));
    // Leave the fixture paused: close must exhaust its terminate/kill grace period and resolve.
    await client.close();
    await Promise.all(rejections);
  });
});

for (const scenario of ["text-mismatch", "iserror-mismatch", "invalid-result", "wrong-request-id", "wrong-tool"]) {
  test(`rejects invalid tools/call response: ${scenario}`, async () => {
    await withClient(scenario, async (client) => {
      await assert.rejects(client.status().promise, hasCode("INVALID_RESPONSE"));
    });
  });
}

test("malformed stdout is a protocol error", async () => {
  await withClient("malformed-json", async (client) => {
    await assert.rejects(client.listTools().promise, hasCode("PROTOCOL_ERROR"));
  });
});

test("JSON-RPC errors use the SDK protocol error code", async () => {
  await withClient("rpc-error", async (client) => {
    await assert.rejects(client.status().promise, (error) => {
      assert.ok(error instanceof McpClientError);
      assert.equal(error.code, "PROTOCOL_ERROR");
      assert.equal(error.details.rpcCode, -32603);
      return true;
    });
  });
});

test("duplicate responses fail the client with DUPLICATE_REQUEST_ID", async () => {
  await withClient("duplicate-response", async (client) => {
    const result = await client.status();
    assert.equal(result.status, "ok");
    await new Promise((resolvePromise) => setImmediate(resolvePromise));
    await assert.rejects(client.listTools().promise, hasCode("DUPLICATE_REQUEST_ID"));
  });
});

test("request timeout is a transport error and late responses are ignored", async () => {
  await withClient("timeout-then-normal", async (client) => {
    await assert.rejects(client.status({ timeoutMs: 30 }).promise, (error) => {
      assert.ok(error instanceof McpClientError);
      assert.equal(error.code, "TRANSPORT_ERROR");
      assert.equal(error.details.reason, "REQUEST_TIMEOUT");
      return true;
    });

    const result = await client.status({ timeoutMs: 500 });
    assert.equal(result.status, "ok");
    assert.equal(result.requestId, "3");
  });
});

test("unexpected server exit rejects pending work with TRANSPORT_CLOSED", async () => {
  await withClient("exit-unexpected", async (client) => {
    await assert.rejects(client.listTools().promise, hasCode("TRANSPORT_CLOSED"));
  });
});

test("stdin stream errors reject pending work without unhandled errors", async () => {
  await withClient("stdin-error", async (client) => {
    const first = client.delegate({ prompt: "fail", cwd: "x".repeat(256 * 1_024) });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
    const second = client.status();
    for (const pending of [first, second]) {
      await assert.rejects(pending.promise, (error) => {
        assert.ok(error instanceof McpClientError);
        assert.equal(error.code, "TRANSPORT_ERROR");
        assert.equal(error.details.stream, "stdin");
        return true;
      });
    }
  }, { requestTimeoutMs: 2_000, closeTimeoutMs: 100 });
});

function hangingInitialize(t, requestTimeoutMs) {
  const directory = mkdtempSync(join(tmpdir(), "sdk-initialize-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const traceFile = join(directory, "trace.json");
  return {
    options: options("init-timeout", {
      requestTimeoutMs,
      env: { FAKE_SCENARIO: "init-timeout", FAKE_TRACE_FILE: traceFile }
    }),
    readTrace: () => JSON.parse(readFileSync(traceFile, "utf8"))
  };
}

test("cancel and close skip initialize but still cancel other pending requests", async (t) => {
  const trace = hangingInitialize(t, 2_000);
  const client = new McpClient(trace.options);
  const initializing = client.initialize();
  const pending = client.delegate({ prompt: "never", cwd: sdkRoot });
  const rejections = Promise.all([
    assert.rejects(initializing, hasCode("CLIENT_CLOSED")),
    assert.rejects(pending.promise, hasCode("CLIENT_CLOSED"))
  ]);
  const accepted = client.cancel("1");
  await client.close();
  await rejections;
  assert.equal(accepted, false);
  assert.deepEqual(trace.readTrace(), [
    ["initialize", "1"],
    ["tools/call", "2"],
    ["notifications/cancelled", "2"]
  ]);
});

test("initialize timeout fails boundedly without a cancellation notification", { timeout: 3_000 }, async (t) => {
  const trace = hangingInitialize(t, 250);
  await assert.rejects(connect(trace.options), (error) => {
    assert.ok(error instanceof McpClientError);
    assert.equal(error.code, "TRANSPORT_ERROR");
    assert.equal(error.requestId, "1");
    assert.equal(error.details.reason, "REQUEST_TIMEOUT");
    assert.equal(error.details.method, "initialize");
    return true;
  });
  assert.deepEqual(trace.readTrace(), [["initialize", "1"]]);
});

test("invalid initialize results reject connect", async () => {
  await assert.rejects(connect(options("init-invalid")), hasCode("INVALID_RESPONSE"));
  await assert.rejects(connect(options("normal", {
    env: { FAKE_SCENARIO: "normal", FAKE_PROTOCOL_VERSION: "unsupported" }
  })), hasCode("INVALID_RESPONSE"));
});

test("spawn failures use TRANSPORT_ERROR", async () => {
  await assert.rejects(connect(options("normal", {
    cwd: "/definitely/not/a/real/directory"
  })), hasCode("TRANSPORT_ERROR"));
});

test("env overlays respect inheritEnv and undefined removes inherited values", async () => {
  const previous = process.env.SDK_INHERIT_SENTINEL;
  process.env.SDK_INHERIT_SENTINEL = "parent";
  try {
    await withClient("normal", async (client) => {
      const result = await client.status();
      assert.equal(result.result.provider, "configured");
      assert.equal(result.result.authType, "isolated");
    }, {
      inheritEnv: false,
      env: { FAKE_SCENARIO: "normal", FAKE_PROVIDER: "configured" }
    });

    await withClient("normal", async (client) => {
      const result = await client.status();
      assert.equal(result.result.provider, "override");
      assert.equal(result.result.authType, "inherited");
    }, {
      inheritEnv: true,
      env: { FAKE_SCENARIO: "normal", FAKE_PROVIDER: "override" }
    });

    await withClient("normal", async (client) => {
      const result = await client.status();
      assert.equal(result.result.authType, "isolated");
    }, {
      inheritEnv: true,
      env: { FAKE_SCENARIO: "normal", SDK_INHERIT_SENTINEL: undefined }
    });
  } finally {
    if (previous === undefined) delete process.env.SDK_INHERIT_SENTINEL;
    else process.env.SDK_INHERIT_SENTINEL = previous;
  }
});

test("serverEntry accepts cwd-relative paths and file URLs", async () => {
  await withClient("normal", async (client) => {
    assert.equal((await client.status()).status, "ok");
  }, {
    cwd: sdkRoot,
    serverEntry: "./test/fixtures/fake-server.mjs"
  });

  await withClient("normal", async (client) => {
    assert.equal((await client.status()).status, "ok");
  }, {
    serverEntry: new URL("./fixtures/fake-server.mjs", import.meta.url)
  });
});

test("invalid options and unserializable arguments are rejected", async () => {
  await assert.rejects(connect({ serverEntry: "" }), TypeError);
  await assert.rejects(connect({ protocolVersion: "unsupported" }), TypeError);

  await withClient("normal", async (client) => {
    assert.throws(() => client.listTools({ timeoutMs: 0 }), RangeError);
    assert.throws(() => client.callTool("stepfun_status", []), TypeError);

    const circular = {};
    circular.self = circular;
    await assert.rejects(client.callTool("stepfun_status", circular).promise, hasCode("PROTOCOL_ERROR"));
    assert.equal((await client.status()).status, "ok");
  });
});
