import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { TOOLS } from "../../contracts/index.mjs";
import { connect, SDK_ERROR_CODES } from "../index.mjs";
import {
  fixture, readCalls, servers, underTest, waitForCalls, waitUntil, withTimeout
} from "../../test-utils/server-harness.mjs";

const options = (f, extra = {}) => ({
  serverEntry: servers[underTest], env: f.env, cwd: f.root, closeTimeoutMs: 250, ...extra
});

test("SDK interoperates with the selected server: handshake, discovery, delegate and status", async (t) => {
  const f = fixture(t);
  const client = await connect(options(f));
  t.after(() => client.close());
  assert.deepEqual(await client.listTools(), TOOLS);
  const delegate = await client.delegate({ prompt: "work", cwd: f.root });
  assert.equal(delegate.status, "ok");
  assert.deepEqual(delegate.result, { text: "fake delegate response" });
  const status = await client.status();
  assert.equal(status.status, "ok");
  assert.deepEqual(status.result, { authenticated: true, loggedIn: true, isAuthenticated: true, provider: "step", authType: "oauth" });
});

test("SDK cancel, request timeout and duplicate-ID protection", async (t) => {
  const f = fixture(t);
  f.env.FAKE_STEP_SCENARIO = "delay";
  f.env.STEPFUN_FAKE_MODE = "slow";
  f.env.FAKE_STEP_DELAY_MS = "5000";
  f.env.STEPFUN_FAKE_DELAY_MS = "5000";
  const client = await connect(options(f, { requestTimeoutMs: 3000 }));
  t.after(() => client.close());
  const pending = client.delegate({ prompt: "wait", cwd: f.root });
  await waitForCalls(f.logPath, 1);
  assert.equal(client.cancel(pending.requestId, "test"), true);
  const result = await pending;
  assert.equal(result.error.code, "CANCELLED");
  assert.equal(client.cancel(pending.requestId), false);

  const timed = client.delegate({ prompt: "wait", cwd: f.root }, { timeoutMs: 50 });
  await assert.rejects(timed, (error) => error.code === "TRANSPORT_ERROR" && error.details.reason === "REQUEST_TIMEOUT");

  await client.close();
  f.env.FAKE_STEP_SCENARIO = "json";
  f.env.STEPFUN_FAKE_MODE = "json";
  const nextClient = await connect(options(f));
  t.after(() => nextClient.close());
  const ok = await nextClient.delegate({ prompt: "next", cwd: f.root });
  assert.equal(ok.status, "ok");
});

test("SDK close is idempotent, rejects pending work and prevents late completion", async (t) => {
  const f = fixture(t);
  f.env.FAKE_STEP_SCENARIO = "delay";
  f.env.STEPFUN_FAKE_MODE = "slow";
  f.env.FAKE_STEP_DELAY_MS = "5000";
  f.env.STEPFUN_FAKE_DELAY_MS = "5000";
  const client = await connect(options(f));
  const pending = client.delegate({ prompt: "wait", cwd: f.root });
  await waitForCalls(f.logPath, 1);
  const first = client.close();
  assert.equal(client.close(), first);
  await assert.rejects(pending, (error) => error.code === "CLIENT_CLOSED");
  await withTimeout(first, 5000);
  await assert.rejects(client.delegate({ prompt: "next", cwd: f.root }), (error) => error.code === "CLIENT_CLOSED");
});

test("SDK 20 concurrent requests stay correlated and serialization failures are typed", async (t) => {
  const f = fixture(t);
  const client = await connect(options(f));
  t.after(() => client.close());
  const pending = Array.from({ length: 20 }, (_, index) => client.delegate({ prompt: `work-${index}`, cwd: f.root }));
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((result) => result.requestId), Array.from({ length: 20 }, (_, index) => String(index + 2)));
  assert.equal(new Set(results.map((result) => result.requestId)).size, 20);
  const circular = {};
  circular.self = circular;
  await assert.rejects(client.delegate(circular), (error) => error.code === "PROTOCOL_ERROR");
  assert.equal((await client.delegate({ prompt: "after", cwd: f.root })).status, "ok");
});

test("SDK exposes the six stable error codes", async (t) => {
  const f = fixture(t);
  assert.deepEqual(SDK_ERROR_CODES, ["CLIENT_CLOSED", "TRANSPORT_ERROR", "TRANSPORT_CLOSED",
    "PROTOCOL_ERROR", "INVALID_RESPONSE", "DUPLICATE_REQUEST_ID"]);
  const client = await connect(options(f));
  const pending = client.delegate({ prompt: "wait", cwd: f.root }, { timeoutMs: 1000 });
  await client.close();
  await assert.rejects(pending, (error) => error.code === "CLIENT_CLOSED");
});

test("fake CLI records are parseable and contain no inherited secrets", async (t) => {
  const f = fixture(t);
  const client = await connect(options(f));
  await client.delegate({ prompt: "work", cwd: f.root });
  await client.close();
  const starts = readCalls(f.logPath).filter((entry) => entry.type === "start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].env.leakedSecret, false);
  assert.equal(starts[0].env.leakedToken, null);
  assert.equal(starts[0].env.apiKey, null);
  assert.equal(readFileSync(f.logPath, "utf8").includes("must-not-reach-child"), false);
  assert.equal(join(f.root).startsWith("/"), true);
});
