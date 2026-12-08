import assert from "node:assert/strict";
import { readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { TOOLS, validateMcpToolResult } from "../../contracts/index.mjs";
import {
  fakeCliPath, initialized, pidRunning, readCalls, resultOf, servers, setup,
  toolCall, underTest, waitForCalls, waitUntil, withTimeout
} from "../../test-utils/server-harness.mjs";

const cwdOf = (f) => ({ prompt: "work", cwd: f.root });

test("handshake, protocol negotiation, discovery, ping and JSON-RPC errors", async (t) => {
  const f = setup(t);
  for (const [index, version] of ["2024-11-05", "2025-03-26", "2025-06-18", "2099-01-01"].entries()) {
    const id = index + 1;
    f.client.send({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: version } });
    const response = await f.client.response(id);
    assert.equal(response.result.protocolVersion, version === "2099-01-01" ? "2025-06-18" : version);
    f.client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  }
  f.client.send({ jsonrpc: "2.0", id: 8, method: "tools/list" });
  assert.deepEqual((await f.client.response(8)).result.tools, TOOLS);
  f.client.send({ jsonrpc: "2.0", id: 9, method: "ping" });
  assert.deepEqual((await f.client.response(9)).result, {});
  f.client.send({ jsonrpc: "2.0", id: 10, method: "missing" });
  assert.equal((await f.client.response(10)).error.code, -32601);
  f.client.send(toolCall(11, "missing_tool", {}));
  assert.equal((await f.client.response(11)).error.code, -32602);
  f.client.send("{bad json");
  assert.equal((await f.client.waitFor((m) => m.id === null)).error.code, -32700);
  f.client.send({ jsonrpc: "2.0", id: 12, method: "ping" });
  assert.deepEqual((await f.client.response(12)).result, {});
});

test("delegate/status results, MCP envelope, argv and child environment", async (t) => {
  const f = await initialized(t);
  f.client.send(toolCall(2, "stepfun_delegate", cwdOf(f)));
  const response = await f.client.response(2);
  const result = resultOf(response);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.result, { text: "fake delegate response" });
  assert.equal(response.result.isError, false);
  const [call] = readCalls(f.logPath).filter((entry) => entry.type === "start");
  assert.deepEqual(call.argv, ["-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
    "--non-interactive-approval", "deny", "--non-interactive-denial", "terminate",
    "--tools", "read,grep,find,ls", "--no-session", "--cwd", f.root, "--", "work"]);
  assert.equal(call.cwd, f.root);
  assert.equal(call.env.HOME, f.root);
  assert.equal(call.env.leakedSecret, false);
  assert.equal(call.env.leakedToken, null);
  assert.equal(call.env.apiKey, null);

  f.client.send(toolCall(3, "stepfun_status", {}));
  const status = resultOf(await f.client.response(3), "stepfun_status");
  assert.equal(status.status, "ok");
  assert.deepEqual(status.result, { authenticated: true, loggedIn: true, isAuthenticated: true,
    provider: "step", authType: "oauth" });
  const statusCall = readCalls(f.logPath).filter((entry) => entry.type === "start")[1];
  assert.deepEqual(statusCall.argv, ["auth", "check", "--provider", "step", "--json", "--no-refresh"]);
});

test("profiles, model, approval and canonical argv", async (t) => {
  const f = await initialized(t);
  const profiles = [["read-only", "deny", "read,grep,find,ls"], ["workspace-write", "allow", "read,grep,find,ls,edit,write"],
    ["full", "allow", "read,grep,find,ls,edit,write,bash,powershell"]];
  for (const [index, [profile, approvalMode, tools]] of profiles.entries()) {
    const id = index + 2;
    f.client.send(toolCall(id, "stepfun_delegate", { ...cwdOf(f), profile, approvalMode, model: "fake-model" }));
    assert.equal(resultOf(await f.client.response(id)).status, "ok");
    const call = readCalls(f.logPath).filter((entry) => entry.type === "start")[index];
    assert.deepEqual(call.argv, ["-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
      "--non-interactive-approval", approvalMode, "--non-interactive-denial", "terminate",
      "--tools", tools, "--no-session", "--cwd", f.root, "--model", "fake-model", "--", "work"]);
  }
});

test("validation and path/symlink confinement fail before CLI start", async (t) => {
  const f = await initialized(t);
  const cases = [
    ["blank", { prompt: " ", cwd: f.root }, "INVALID_ARGUMENT"],
    ["missing", { prompt: "work" }, "INVALID_ARGUMENT"],
    ["extra", { ...cwdOf(f), unknown: true }, "INVALID_ARGUMENT"],
    ["unsafe-full", { ...cwdOf(f), profile: "full" }, "INVALID_ARGUMENT"],
    ["timeout", { ...cwdOf(f), timeoutMs: 600001 }, "INVALID_ARGUMENT"],
    ["outside", { prompt: "work", cwd: f.outside }, "PATH_NOT_ALLOWED"],
    ["missing-dir", { prompt: "work", cwd: join(f.root, "absent") }, "PATH_NOT_ALLOWED"]
  ];
  const link = join(f.root, "escape");
  symlinkSync(f.outside, link);
  cases.push(["symlink", { prompt: "work", cwd: link }, "PATH_NOT_ALLOWED"]);
  for (const [index, [, args, code]] of cases.entries()) {
    const id = index + 2;
    f.client.send(toolCall(id, "stepfun_delegate", args));
    const result = resultOf(await f.client.response(id));
    assert.equal(result.status, "error");
    assert.equal(result.error.code, code);
    assert.equal(result.meta.attempts, 0);
    assert.ok(validateMcpToolResult((await f.client.response(id)).result));
  }
  f.client.send(toolCall(20, "stepfun_status", { unexpected: true }));
  assert.equal(resultOf(await f.client.response(20), "stepfun_status").error.code, "INVALID_ARGUMENT");
  assert.deepEqual(readCalls(f.logPath), []);
});

test("JSONL parsing, multi-terminal rejection, unknown output and exit mapping", async (t) => {
  for (const [scenario, expected] of [
    ["jsonl", { status: "ok", text: "fake final response" }],
    ["multi-terminal", { status: "error", code: "PROTOCOL_PARSE_ERROR" }],
    ["invalid", { status: "error", code: "PROTOCOL_PARSE_ERROR" }],
    ["exit", { status: "error", code: "CLI_EXIT_NONZERO" }]
  ]) {
    await t.test(scenario, async (t) => {
      const f = await initialized(t, { FAKE_STEP_SCENARIO: scenario, STEPFUN_FAKE_MODE: scenario });
      f.client.send(toolCall(2, "stepfun_delegate", cwdOf(f)));
      const result = resultOf(await f.client.response(2));
      assert.equal(result.status, expected.status);
      if (expected.text) assert.deepEqual(result.result, { text: expected.text });
      if (expected.code) assert.equal(result.error.code, expected.code);
      assert.equal(result.meta.attempts, 1);
    });
  }
});

test("status authentication failures map to canonical error codes", async (t) => {
  for (const [scenario, code] of [["status-auth-required", "AUTH_REQUIRED"], ["status-check-failed", "AUTH_CHECK_FAILED"]]) {
    await t.test(scenario, async (t) => {
      const f = await initialized(t, { FAKE_STEP_SCENARIO: scenario, STEPFUN_FAKE_MODE: scenario });
      f.client.send(toolCall(2, "stepfun_status", {}));
      assert.equal(resultOf(await f.client.response(2), "stepfun_status").error.code, code);
    });
  }
});

test("configuration errors and missing executables return unified errors", async (t) => {
  await t.test("missing executable", async (t) => {
    const f = setup(t, { STEPFUN_STEP_BIN: join(process.cwd(), "definitely-missing-stepfun") });
    await f.client.initialize();
    f.client.send(toolCall(2, "stepfun_delegate", cwdOf(f)));
    const result = resultOf(await f.client.response(2));
    assert.equal(result.error.code, "CLI_NOT_FOUND");
    assert.equal(result.meta.attempts, 1);
  });
  await t.test("invalid config", async (t) => {
    const f = setup(t, { STEPFUN_DEFAULT_TIMEOUT_MS: "999" });
    await f.client.initialize();
    f.client.send(toolCall(2, "stepfun_delegate", cwdOf(f)));
    assert.equal(resultOf(await f.client.response(2)).error.code, "CONFIG_ERROR");
  });
});

test("stdout limit errors and stderr truncation degradation", async (t) => {
  for (const [scenario, status, code, reason] of [
    ["output-limit", "error", "OUTPUT_LIMIT_EXCEEDED", null],
    ["stderr-limit", "degraded", null, "stderr_truncated"]
  ]) {
    await t.test(scenario, async (t) => {
      const f = await initialized(t, { FAKE_STEP_SCENARIO: scenario, STEPFUN_FAKE_MODE: scenario,
        STEPFUN_MAX_OUTPUT_BYTES: "128", STEPFUN_MAX_STDERR_BYTES: "128" });
      f.client.send(toolCall(2, "stepfun_delegate", cwdOf(f)));
      const result = resultOf(await f.client.response(2));
      assert.equal(result.status, status);
      if (code) assert.equal(result.error.code, code);
      if (reason) {
        assert.equal(result.meta.truncated, true);
        assert.equal(result.meta.degradedReason, reason);
      }
      assert.equal(result.meta.attempts, 1);
    });
  }
});

test("timeout, cancellation, duplicate ID and EOF suppress late responses", async (t) => {
  await t.test("timeout", async (t) => {
    const f = await initialized(t, { FAKE_STEP_SCENARIO: "delay", STEPFUN_FAKE_MODE: "slow", FAKE_STEP_DELAY_MS: "5000" });
    f.client.send(toolCall("timeout", "stepfun_delegate", { ...cwdOf(f), timeoutMs: 1000 }));
    const result = resultOf(await f.client.response("timeout"));
    assert.equal(result.error.code, "TIMEOUT");
    assert.equal(result.meta.attempts, 1);
  });
  await t.test("cancel and duplicate active id", async (t) => {
    const f = await initialized(t, { FAKE_STEP_SCENARIO: "delay", STEPFUN_FAKE_MODE: "slow", FAKE_STEP_DELAY_MS: "5000" });
    f.client.send(toolCall("same", "stepfun_delegate", cwdOf(f)));
    await waitForCalls(f.logPath, 1);
    f.client.send(toolCall("same", "stepfun_delegate", cwdOf(f)));
    assert.equal((await f.client.response("same")).error.code, -32600);
    f.client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: "same" } });
    const cancelled = await f.client.waitFor((message) => message.id === "same" && message.result);
    assert.equal(resultOf(cancelled).error.code, "CANCELLED");
    const count = f.client.messages.filter((m) => m.id === "same").length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(f.client.messages.filter((m) => m.id === "same").length, count);
  });
  await t.test("EOF with active work", async (t) => {
    const f = await initialized(t, { FAKE_STEP_SCENARIO: "delay", STEPFUN_FAKE_MODE: "slow", FAKE_STEP_DELAY_MS: "5000" });
    f.client.send(toolCall(2, "stepfun_delegate", cwdOf(f)));
    await waitForCalls(f.logPath, 1);
    f.client.end();
    assert.deepEqual(await withTimeout(f.client.exited), { code: 0, signal: null });
    assert.equal(f.client.messages.some((m) => m.id === 2), false);
    await waitUntil(() => readCalls(f.logPath).some((entry) => entry.type === "sigterm"), 3000, "child SIGTERM");
  });
});

test("SIGTERM and detached process group cleanup", { skip: process.platform === "win32" }, async (t) => {
  for (const [trigger, scenario] of [["SIGTERM", "delay"], ["EOF", "group"]]) {
    await t.test(trigger, async (t) => {
      const f = setup(t);
      const pidPath = join(f.root, "pids.json");
      const second = setup(t, { FAKE_STEP_SCENARIO: scenario, STEPFUN_FAKE_MODE: scenario,
        FAKE_STEP_DELAY_MS: "5000", STEPFUN_FAKE_DELAY_MS: "5000",
        FAKE_STEP_CHILD_PID_FILE: pidPath, STEPFUN_FAKE_PID_FILE: pidPath });
      await second.client.initialize();
      second.client.send(toolCall(2, "stepfun_delegate", cwdOf(second)));
      await waitForCalls(second.logPath, 1);
      if (trigger === "SIGTERM") second.client.child.kill("SIGTERM");
      else second.client.end();
      assert.deepEqual(await withTimeout(second.client.exited), { code: 0, signal: null });
      assert.equal(second.client.messages.some((m) => m.id === 2), false);
      if (scenario === "group") {
        await waitUntil(() => {
          try { return JSON.parse(requireRead(pidPath)).child > 0; } catch { return false; }
        }, 3000, "descendant pid");
        const { parent, child } = JSON.parse(requireRead(pidPath));
        await waitUntil(() => !pidRunning(parent) && !pidRunning(child), 5000, "process group exit");
      }
    });
  }
});

function requireRead(path) {
  return readFileSync(path, "utf8");
}

test("1 MiB frame, 64-character ID and 20-active limits preserve framing", async (t) => {
  const f = await initialized(t, { FAKE_STEP_SCENARIO: "delay", STEPFUN_FAKE_MODE: "slow", FAKE_STEP_DELAY_MS: "5000" });
  f.client.send(`{"jsonrpc":"2.0","id":99,"method":"ping","pad":"${"x".repeat(1024 * 1024)}"}`);
  assert.equal((await f.client.waitFor((m) => m.id === null)).error.code, -32700);
  const id64 = "x".repeat(64);
  f.client.send({ jsonrpc: "2.0", id: id64, method: "ping" });
  assert.deepEqual((await f.client.response(id64)).result, {});
  const id65 = "x".repeat(65);
  f.client.send({ jsonrpc: "2.0", id: id65, method: "ping" });
  assert.equal((await f.client.waitFor((message) => message.id === null && message.error?.code === -32600)).error.code, -32600);
  for (let index = 0; index < 21; index += 1) {
    f.client.send(toolCall(`active-${index}`, "stepfun_delegate", cwdOf(f)));
  }
  assert.equal((await f.client.response("active-20")).error.code, -32600);
  for (let index = 0; index < 20; index += 1) {
    f.client.send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: `active-${index}` } });
  }
  for (let index = 0; index < 20; index += 1) {
    assert.equal(resultOf(await f.client.response(`active-${index}`)).error.code, "CANCELLED");
  }
  f.client.send({ jsonrpc: "2.0", id: 100, method: "ping" });
  assert.deepEqual((await f.client.response(100)).result, {});
});

test("20 concurrent calls complete with correlated unique IDs", async (t) => {
  const f = await initialized(t);
  for (let index = 0; index < 20; index += 1) {
    f.client.send(toolCall(index + 2, "stepfun_delegate", cwdOf(f)));
  }
  for (let index = 0; index < 20; index += 1) {
    const response = await f.client.response(index + 2);
    assert.equal(resultOf(response).status, "ok");
  }
  const ids = f.client.messages.filter((m) => Object.hasOwn(m, "id")).map((m) => String(m.id));
  assert.equal(new Set(ids).size, ids.length);
});

test("same-cwd write-profile calls are serialized", async (t) => {
  const f = await initialized(t, { FAKE_STEP_SCENARIO: "serialize", STEPFUN_FAKE_MODE: "serialize", FAKE_STEP_SERIALIZE_MS: "80" });
  for (let index = 0; index < 3; index += 1) {
    f.client.send(toolCall(index + 2, "stepfun_delegate", { ...cwdOf(f), profile: "workspace-write", approvalMode: "allow" }));
  }
  for (let index = 0; index < 3; index += 1) {
    assert.equal(resultOf(await f.client.response(index + 2)).status, "ok");
  }
  const events = readCalls(f.logPath);
  const starts = events.filter((entry) => entry.type === "work-start");
  const ends = events.filter((entry) => entry.type === "work-end");
  assert.equal(starts.length, 3);
  assert.equal(ends.length, 3);
  for (let index = 0; index < 2; index += 1) {
    assert.ok(ends[index].time <= starts[index + 1].time, "write CLI executions overlapped");
  }
});
