import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { cancelledError } from "../src/errors.mjs";
import { errorResult, successResult } from "../src/result.mjs";
import { createMcp, MAX_INPUT_FRAME_BYTES } from "../src/server.mjs";

const batchVersion = "2025-03-26";
const rpc = (id, method, params = {}) => ({ jsonrpc: "2.0", id, method, params });
const notification = (method, params = {}) => ({ jsonrpc: "2.0", method, params });
const call = (id, name = "stepfun_delegate", params = {}) => rpc(id, "tools/call", { name, ...params });

function harness(t, { blocked = false, service, ...options } = {}) {
  const stdin = new PassThrough();
  const writes = [];
  const callbacks = [];
  const stdout = new Writable({
    highWaterMark: blocked ? 1 : 64 * 1024,
    write(chunk, _encoding, callback) {
      writes.push(JSON.parse(chunk.toString("utf8")));
      if (blocked) callbacks.push(callback);
      else callback();
    }
  });
  const server = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    config: {},
    endStdout: false,
    service: service ?? {
      async execute(tool, args = {}, { requestId }) {
        const result = tool === "stepfun_delegate" ? { text: args.prompt ?? "ok" } : { authenticated: true };
        return successResult({ tool, requestId, result });
      }
    },
    ...options
  });
  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });
  const send = (message) => stdin.write(`${JSON.stringify(message)}\n`);
  return { server, stdin, writes, callbacks, send };
}

async function initialize(h, requested = batchVersion, expected = requested) {
  h.send(rpc("init", "initialize", { protocolVersion: requested }));
  assert.equal(h.writes.shift()?.result?.protocolVersion, expected);
  h.send(notification("notifications/initialized"));
  if (h.callbacks.length > 0) {
    h.callbacks.shift()();
    await nextTurn();
  }
}

function assertInvalidRequest(message) {
  assert.equal(message.jsonrpc, "2.0");
  assert.equal(message.id, null);
  assert.equal(message.error.code, -32600);
}

test("batch cannot initialize or bypass negotiation and other versions remain single-frame", async (t) => {
  const h = harness(t);
  const batch = [rpc(1, "ping")];
  h.send([rpc("init", "initialize", { protocolVersion: batchVersion })]);
  h.send(batch);
  await nextTurn();
  assert.equal(h.writes.length, 2);
  assertInvalidRequest(h.writes.shift());
  assertInvalidRequest(h.writes.shift());

  for (const [requested, expected] of [
    ["2024-11-05", "2024-11-05"],
    ["2025-06-18", "2025-06-18"],
    ["2099-01-01", "2025-06-18"]
  ]) {
    await initialize(h, requested, expected);
    h.send(batch);
    h.send(rpc(requested, "ping"));
    await nextTurn();
    assert.equal(h.writes.length, 2);
    assertInvalidRequest(h.writes.shift());
    assert.deepEqual(h.writes.shift(), { jsonrpc: "2.0", id: requested, result: {} });
  }
});

test("2025-03-26 rejects batched initialize without renegotiating or losing sibling replies", async (t) => {
  const h = harness(t);
  await initialize(h);
  h.send([
    rpc("again", "initialize", { protocolVersion: "2025-06-18" }),
    notification("notifications/initialized"),
    rpc(1, "ping")
  ]);
  await nextTurn();
  assert.equal(h.writes.length, 1);
  const replies = h.writes.shift();
  assert.equal(replies.length, 2);
  assert.equal(replies[0].id, "again");
  assert.equal(replies[0].error.code, -32600);
  assert.deepEqual(replies[1], { jsonrpc: "2.0", id: 1, result: {} });
  h.send([rpc(2, "ping")]);
  await nextTurn();
  assert.deepEqual(h.writes.shift(), [{ jsonrpc: "2.0", id: 2, result: {} }]);
});

test("2025-03-26 requires the initialization notification before batch requests", async (t) => {
  const h = harness(t);
  const batch = [rpc("early", "ping")];
  h.send(notification("notifications/initialized"));
  h.send(rpc("init", "initialize", { protocolVersion: batchVersion }));
  h.send(batch);
  await nextTurn();
  assert.equal(h.writes[0].result.protocolVersion, batchVersion);
  assertInvalidRequest(h.writes[1]);
  h.send(notification("notifications/initialized"));
  h.send(batch);
  await nextTurn();
  assert.deepEqual(h.writes[2], [{ jsonrpc: "2.0", id: "early", result: {} }]);
});

test("only notifications produce no output and an empty batch produces one Invalid Request", async (t) => {
  const h = harness(t);
  await initialize(h);
  h.send([
    notification("notifications/initialized"),
    notification("ping"),
    notification("notifications/cancelled", { requestId: "unknown" }),
    notification("unknown", [])
  ]);
  await nextTurn();
  assert.deepEqual(h.writes, []);
  h.send([]);
  await nextTurn();
  assert.equal(h.writes.length, 1);
  assertInvalidRequest(h.writes.shift());
});

test("batch isolates invalid entries and preserves raw response ids and string Result.requestId", async (t) => {
  const h = harness(t);
  await initialize(h);
  h.send([
    rpc("first", "ping"),
    null,
    1,
    [rpc("nested", "ping")],
    { jsonrpc: "1.0", id: "wrong-version", method: "ping" },
    { jsonrpc: "2.0", method: 1 },
    rpc(null, "ping"),
    rpc("x".repeat(65), "ping"),
    rpc("params", "ping", []),
    rpc("missing", "unknown"),
    notification("ignored"),
    call(7),
    call("7"),
    rpc("last", "tools/list")
  ]);
  await nextTurn();
  assert.equal(h.writes.length, 1);
  const replies = h.writes.shift();
  assert.deepEqual(replies.map((reply) => [reply.id, reply.error?.code]), [
    ["first", undefined],
    [null, -32600], [null, -32600], [null, -32600],
    ["wrong-version", -32600], [null, -32600], [null, -32600], [null, -32600],
    ["params", -32602], ["missing", -32601],
    [7, undefined], ["7", undefined], ["last", undefined]
  ]);
  assert.equal(replies[10].result.structuredContent.requestId, "7");
  assert.equal(replies[11].result.structuredContent.requestId, "7");
  assert.deepEqual(replies[12].result.tools.map((tool) => tool.name), ["stepfun_delegate", "stepfun_status"]);
});

test("batch waits for all calls, keeps progress separate and does not block single frames", async (t) => {
  const slow = Promise.withResolvers();
  const h = harness(t, {
    service: {
      async execute(tool, _args, { requestId, onProgress }) {
        onProgress({ progress: 1, message: "working" });
        await slow.promise;
        return successResult({ tool, requestId, result: { text: "done" } });
      }
    }
  });
  await initialize(h);
  h.send([call("slow", "stepfun_delegate", { _meta: { progressToken: 0 } }), rpc("fast", "ping")]);
  await nextTurn();
  assert.deepEqual(h.writes.shift(), {
    jsonrpc: "2.0", method: "notifications/progress",
    params: { progressToken: 0, progress: 1, message: "working" }
  });
  h.send(rpc("outside", "ping"));
  await nextTurn();
  assert.deepEqual(h.writes.shift(), { jsonrpc: "2.0", id: "outside", result: {} });
  slow.resolve();
  await nextTurn();
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.writes.shift().map((reply) => reply.id), ["slow", "fast"]);
});

function pendingService() {
  const calls = new Map();
  return {
    calls,
    execute(tool, _args, { requestId, signal }) {
      const { promise, resolve } = Promise.withResolvers();
      const result = tool === "stepfun_delegate" ? { text: "ok" } : { authenticated: true };
      calls.set(requestId, { signal, succeed: () => resolve(successResult({ tool, requestId, result })) });
      const cancel = () => resolve(errorResult({ tool, requestId, error: cancelledError() }));
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      return promise;
    }
  };
}

test("batch shares duplicate detection and concurrency limits with active single calls", async (t) => {
  const service = pendingService();
  const h = harness(t, { service, maxActiveCalls: 3 });
  await initialize(h);
  h.send(call("single"));
  h.send([call(7), call("7"), call(7), call("over"), call("status", "stepfun_status")]);
  assert.deepEqual([...service.calls.keys()], ["single", 7, "7", "status"]);
  assert.equal(h.server.activeCount, 4);
  assert.equal(h.writes.length, 0);

  h.send(notification("notifications/cancelled", { requestId: "7" }));
  await nextTurn();
  assert.deepEqual([...service.calls.values()].map(({ signal }) => signal.aborted), [false, false, true, false]);
  service.calls.get(7).succeed();
  service.calls.get("single").succeed();
  service.calls.get("status").succeed();
  await nextTurn();
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes.shift().id, "single");
  const replies = h.writes.shift();
  assert.deepEqual(replies.map((reply) => [reply.id, reply.error?.code]), [
    [7, undefined], ["7", undefined], [7, -32600], ["over", -32600], ["status", undefined]
  ]);
  assert.equal(replies[0].result.structuredContent.status, "ok");
  assert.equal(replies[1].result.structuredContent.error.code, "CANCELLED");
});

test("unfinished batches cannot accumulate beyond the active request budget", async (t) => {
  const service = pendingService();
  const h = harness(t, { service, maxActiveCalls: 1 });
  await initialize(h);
  h.send([call("first")]);
  h.send([call("excess")]);
  await nextTurn();
  assertInvalidRequest(h.writes.shift());
  assert.equal(service.calls.has("excess"), false);
  service.calls.get("first").succeed();
  await nextTurn();
  assert.equal(h.writes[0][0].id, "first");
});

test("a cancellation batch still reaches active calls at the default batch limit", async (t) => {
  const service = pendingService();
  const h = harness(t, { service });
  await initialize(h);
  for (let id = 0; id < 18; id += 1) h.send([call(`active-${id}`)]);
  h.send([call("status-1", "stepfun_status"), call("status-2", "stepfun_status")]);
  h.send([call(7), call("7")]);
  assert.equal(service.calls.size, 22);
  h.send([notification("notifications/cancelled", { requestId: 7 })]);
  assert.equal(service.calls.get(7).signal.aborted, true);
  assert.equal(service.calls.get("7").signal.aborted, false);
  await nextTurn();
  assert.deepEqual(h.writes, []);
  h.send([notification("notifications/cancelled", { requestId: "7" })]);
  await nextTurn();
  assert.equal(service.calls.get("7").signal.aborted, true);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.writes[0].map((reply) => reply.id), [7, "7"]);
  assert.ok(h.writes[0].every((reply) => reply.result.structuredContent.error.code === "CANCELLED"));
});

for (const blocked of [false, true]) {
  test(`in-batch cancellation targets only the matching raw id (deferred: ${blocked})`, async (t) => {
    const service = pendingService();
    const h = harness(t, { service, blocked });
    await initialize(h);
    if (blocked) h.send(rpc("blocked", "ping"));
    h.send([call(7), call("7"), notification("notifications/cancelled", { requestId: 7 })]);
    await nextTurn();
    if (blocked) {
      assert.equal(service.calls.size, 0);
      h.callbacks.shift()();
      await nextTurn();
      assert.equal(h.writes.shift().id, "blocked");
    }
    assert.equal(service.calls.get(7).signal.aborted, true);
    assert.equal(service.calls.get("7").signal.aborted, false);
    assert.equal(h.writes.length, 0);
    service.calls.get("7").succeed();
    await nextTurn();
    assert.equal(h.writes.length, 1);
    const [numeric, string] = h.writes.shift();
    assert.equal(numeric.result.structuredContent.error.code, "CANCELLED");
    assert.equal(string.result.structuredContent.status, "ok");
  });
}

test("blocked stdout defers whole batches but not cancellation and resumes without partial writes", async (t) => {
  const service = pendingService();
  const h = harness(t, { service, blocked: true });
  await initialize(h);
  h.send(rpc("blocked", "ping"));
  h.send([call(7), call("7")]);
  h.send([notification("notifications/cancelled", { requestId: "7" })]);
  h.send([rpc("last", "ping")]);
  await nextTurn();
  assert.equal(h.server.inputPaused, true);
  assert.equal(service.calls.size, 0);
  assert.deepEqual(h.writes, [{ jsonrpc: "2.0", id: "blocked", result: {} }]);

  h.callbacks.shift()();
  await nextTurn();
  assert.equal(service.calls.get(7).signal.aborted, false);
  assert.equal(service.calls.get("7").signal.aborted, true);
  assert.deepEqual(h.writes[1], [{ jsonrpc: "2.0", id: "last", result: {} }]);
  service.calls.get(7).succeed();
  await nextTurn();
  assert.equal(h.writes.length, 2);
  assert.equal(h.server.inputPaused, true);
  h.callbacks.shift()();
  await nextTurn();
  assert.equal(h.writes.length, 3);
  const [numeric, string] = h.writes[2];
  assert.equal(numeric.result.structuredContent.status, "ok");
  assert.equal(string.result.structuredContent.error.code, "CANCELLED");
  h.callbacks.shift()();
  await nextTurn();
  assert.equal(h.server.inputPaused, false);
});

test("a deferred batch counts against the pending input byte limit", { timeout: 2_000 }, async (t) => {
  const h = harness(t, { blocked: true, maxDeferredInputBytes: 128 });
  await initialize(h);
  h.send(rpc("blocked", "ping"));
  h.send([rpc("x".repeat(129), "ping")]);
  await h.server.closed;
  assert.equal(h.server.activeCount, 0);
});

for (const batch of [false, true]) {
  test(`cancellation works when the deferred byte budget is full (batch: ${batch})`, async (t) => {
    const service = pendingService();
    const calls = [call(7), call("7")];
    const ping = rpc("x".repeat(32), "ping");
    const maxDeferredInputBytes = Buffer.byteLength(JSON.stringify(calls)) + Buffer.byteLength(JSON.stringify(ping));
    const h = harness(t, { service, blocked: true, maxDeferredInputBytes });
    await initialize(h);
    h.send(rpc("blocked", "ping"));
    h.send(calls);
    h.send(ping);
    const cancel = notification("notifications/cancelled", { requestId: 7 });
    h.send(batch ? [cancel] : cancel);
    await nextTurn();
    assert.equal(h.server.closing, false);
    assert.equal(service.calls.size, 0);
    h.callbacks.shift()();
    await nextTurn();
    h.callbacks.shift()();
    await nextTurn();
    assert.equal(h.writes[1].id, ping.id);
    assert.equal(service.calls.get(7).signal.aborted, true);
    assert.equal(service.calls.get("7").signal.aborted, false);
    service.calls.get("7").succeed();
    await nextTurn();
    assert.equal(h.writes[2][0].result.structuredContent.error.code, "CANCELLED");
    assert.equal(h.writes[2][1].result.structuredContent.status, "ok");
  });
}

test("the 1 MiB limit applies to the whole batch line and preserves the next frame", async (t) => {
  const h = harness(t);
  await initialize(h);
  const exact = JSON.stringify([rpc("exact", "ping")]);
  h.stdin.write(`${exact}${" ".repeat(MAX_INPUT_FRAME_BYTES - Buffer.byteLength(exact))}\n`);
  await nextTurn();
  assert.deepEqual(h.writes.shift(), [{ jsonrpc: "2.0", id: "exact", result: {} }]);
  const oversized = JSON.stringify([rpc("large", "ping", { pad: "x".repeat(MAX_INPUT_FRAME_BYTES) })]);
  h.stdin.write(`${oversized}\n${JSON.stringify([rpc("after", "ping")])}\n`);
  await nextTurn();
  assert.equal(h.writes.length, 2);
  assert.equal(h.writes.shift().error.code, -32700);
  assert.deepEqual(h.writes.shift(), [{ jsonrpc: "2.0", id: "after", result: {} }]);
});

test("unmatched cancellation-only batch consumes no deferred bytes under backpressure", async (t) => {
  // Larger than notifications/initialized (69 bytes), smaller than the cancel batch (~166 bytes).
  const h = harness(t, { blocked: true, maxDeferredInputBytes: 128 });
  await initialize(h);
  h.send(rpc("blocked", "ping"));
  h.send([notification("notifications/cancelled", { requestId: "missing-id-".repeat(8) })]);
  await nextTurn();
  assert.equal(h.server.closing, false);
  h.callbacks.shift()();
  await nextTurn();
  assert.equal(h.server.inputPaused, false);
});

test("batch exceeding maxBatchItems is rejected with Invalid Request", async (t) => {
  const h = harness(t, { maxBatchItems: 3 });
  await initialize(h);
  h.send([rpc(1, "ping"), rpc(2, "ping"), rpc(3, "ping"), rpc(4, "ping")]);
  await nextTurn();
  assert.equal(h.writes.length, 1);
  assert.equal(h.writes[0].error.code, -32600);
});
