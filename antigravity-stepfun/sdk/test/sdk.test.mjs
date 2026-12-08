import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import {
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
