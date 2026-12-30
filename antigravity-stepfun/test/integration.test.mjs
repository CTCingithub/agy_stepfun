import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PROTOCOL } from "../contracts/index.mjs";
import { candidateRoot, makeTempDir, startServer, toolResult } from "../test-utils/helpers.mjs";
import { pidRunning } from "../test-utils/server-harness.mjs";

async function recordedArgv(record) {
  const text = await readFile(record, "utf8");
  return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

async function waitForRecord(record) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      if ((await readFile(record, "utf8")).trim()) return;
    } catch {
      // The child has not written the record yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Fake CLI did not start.");
}

function delegateArgs(cwd, extra = {}) {
  return { prompt: "test task", cwd, ...extra };
}

test("MCP initialize, initialized notification, ping and tools/list use protocol-only stdout", async (t) => {
  const server = startServer(t);
  const initialized = await server.request("initialize", { protocolVersion: "2024-11-05" });
  assert.equal(initialized.serverInfo.name, "antigravity-stepfun");
  assert.equal(initialized.serverInfo.version, PROTOCOL.serverInfo.version);
  assert.equal(initialized.protocolVersion, "2024-11-05");
  assert.deepEqual(initialized.capabilities, { tools: { listChanged: false } });
  server.notify("notifications/initialized", {});
  assert.deepEqual(await server.request("ping", {}), {});
  const listed = await server.request("tools/list", {});
  assert.deepEqual(listed.tools.map((tool) => tool.name), ["stepfun_delegate", "stepfun_status"]);
  const delegate = listed.tools[0].inputSchema;
  assert.equal(delegate.additionalProperties, false);
  assert.deepEqual(delegate.required, ["prompt", "cwd"]);
  assert.deepEqual(delegate.properties.profile.default, "read-only");
  assert.deepEqual(listed.tools[1].inputSchema, { type: "object", properties: {}, additionalProperties: false });
  for (const line of server.stdout.trim().split("\n")) assert.doesNotThrow(() => JSON.parse(line));
  assert.equal(server.stderr, "");
});

for (const [mode, expected] of [["json", "hello from fake step"], ["jsonl", "jsonl complete"], ["final", "final complete"]]) {
  test(`delegate parses ${mode} output and returns both MCP representations`, async (t) => {
    const server = startServer(t, { FAKE_MODE: mode });
    const { response, result } = toolResult(await server.request("tools/call", {
      name: "stepfun_delegate",
      arguments: delegateArgs(candidateRoot)
    }));
    assert.equal(response.isError, false);
    assert.equal(result.schemaVersion, "1");
    assert.equal(result.tool, "stepfun_delegate");
    assert.equal(result.status, "ok");
    assert.deepEqual(result.result, { text: expected });
    assert.equal(result.error, null);
    assert.equal(result.meta.attempts, 1);
    assert.equal(result.meta.exitCode, 0);
    assert.equal(result.meta.truncated, false);
  });
}

test("initialize supports all specified versions and returns the newest for unsupported versions", async (t) => {
  const server = startServer(t);
  for (const version of ["2024-11-05", "2025-03-26", "2025-06-18"]) {
    assert.equal((await server.request("initialize", { protocolVersion: version })).protocolVersion, version);
  }
  for (const params of [{ protocolVersion: "2099-01-01" }, {}]) {
    assert.equal((await server.request("initialize", params)).protocolVersion, "2025-06-18");
  }
});

test("stdin EOF cancels active operations and waits for child cleanup", async (t) => {
  const directory = await makeTempDir(t, "eof-");
  const record = path.join(directory, "argv.jsonl");
  const cleanup = path.join(directory, "cleanup.jsonl");
  const server = startServer(t, { FAKE_MODE: "cancel", FAKE_RECORD: record, FAKE_CLEANUP_RECORD: cleanup });
  server.requestWithId("tools/call", {
    name: "stepfun_delegate", arguments: delegateArgs(candidateRoot)
  }).promise.catch(() => {});
  await waitForRecord(record);
  const closed = new Promise((resolve) => server.child.once("close", (...args) => resolve(args)));
  server.child.stdin.end();
  const [exitCode, exitSignal] = await closed;
  assert.equal(exitCode, 0);
  assert.equal(exitSignal, null);
  const cleaned = await readFile(cleanup, "utf8");
  assert.equal(JSON.parse(cleaned.trim()).mode, "cancel");
  assert.equal(server.stdout, "");
});

test("unknown CLI output is PROTOCOL_PARSE_ERROR", async (t) => {
  const server = startServer(t, { FAKE_MODE: "unknown" });
  const { response, result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot)
  }));
  assert.equal(response.isError, true);
  assert.equal(result.status, "error");
  assert.equal(result.error.code, "PROTOCOL_PARSE_ERROR");
  assert.equal(result.error.retryable, false);
  assert.equal(result.meta.exitCode, 0);
});

test("nonzero CLI exit is CLI_EXIT_NONZERO without leaking stderr", async (t) => {
  const server = startServer(t, { FAKE_MODE: "nonzero" });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot)
  }));
  assert.equal(result.error.code, "CLI_EXIT_NONZERO");
  assert.equal(result.meta.exitCode, 7);
  assert.ok(!JSON.stringify(result).includes("full-output-secret"));
  assert.ok(!server.stderr.includes("full-output-secret"));
});

test("timeout terminates the CLI and is never retried", async (t) => {
  const server = startServer(t, { FAKE_MODE: "timeout", STEPFUN_ENABLE_RETRY: "true" });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot, { timeoutMs: 1000 })
  }));
  assert.equal(result.error.code, "TIMEOUT");
  assert.equal(result.meta.attempts, 1);
  assert.ok(result.meta.durationMs >= 900);
});

test("cancelled notification aborts an active delegation", async (t) => {
  const directory = await makeTempDir(t, "cancel-");
  const record = path.join(directory, "argv.jsonl");
  const server = startServer(t, { FAKE_MODE: "cancel", FAKE_RECORD: record });
  const call = server.requestWithId("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot)
  });
  await waitForRecord(record);
  server.notify("notifications/cancelled", { requestId: call.id });
  const { result } = toolResult(await call.promise);
  assert.equal(result.error.code, "CANCELLED");
  assert.equal(result.meta.attempts, 1);
});

test("timeout terminates the CLI process group on POSIX", async (t) => {
  if (process.platform === "win32") return t.skip("process-group signaling is POSIX-only");
  const directory = await makeTempDir(t, "tree-");
  const record = path.join(directory, "tree.pid");
  const server = startServer(t, { FAKE_MODE: "tree", FAKE_TREE_RECORD: record });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate", arguments: delegateArgs(candidateRoot, { timeoutMs: 1000 })
  }));
  assert.equal(result.error.code, "TIMEOUT");
  const pid = Number((await readFile(record, "utf8")).trim());
  t.after(async () => { try { process.kill(pid, "SIGKILL"); } catch {} });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!pidRunning(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("CLI descendant survived timeout");
});

test("SIGKILL cleanup completes before a write-lock Result is released", async (t) => {
  if (process.platform === "win32") return t.skip("process-group signaling is POSIX-only");
  const directory = await makeTempDir(t, "hard-kill-");
  const record = path.join(directory, "tree.json");
  const server = startServer(t, { FAKE_MODE: "tree-ignore-term", FAKE_TREE_RECORD: record });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot, {
      profile: "workspace-write",
      approvalMode: "allow",
      timeoutMs: 1000
    })
  }, 10_000));
  assert.equal(result.error.code, "TIMEOUT");
  const { parent, child } = JSON.parse((await readFile(record, "utf8")).trim());
  t.after(async () => {
    for (const pid of [parent, child]) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  });
  assert.equal(pidRunning(parent), false, "CLI parent survived the Result");
  assert.equal(pidRunning(child), false, "CLI descendant survived the Result");
});

test("path prefix bypass is rejected and unconfigured roots return PATH_NOT_ALLOWED", async (t) => {
  const root = await makeTempDir(t, "roots-");
  const allowed = path.join(root, "allowed");
  const sibling = path.join(root, "allowed-evil");
  await Promise.all([mkdir(allowed), mkdir(sibling)]);
  const server = startServer(t, { STEPFUN_ALLOWED_ROOTS: allowed });
  const blocked = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(sibling)
  }));
  assert.equal(blocked.result.error.code, "PATH_NOT_ALLOWED");

  const unconfigured = startServer(t, { STEPFUN_ALLOWED_ROOTS: "" });
  const missing = toolResult(await unconfigured.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot)
  }));
  assert.equal(missing.result.error.code, "PATH_NOT_ALLOWED");
});

test("profile, approval, model, cwd and prompt produce the exact argv", async (t) => {
  const directory = await makeTempDir(t, "argv-");
  const record = path.join(directory, "argv.jsonl");
  const server = startServer(t, { FAKE_RECORD: record });
  const cwd = path.join(directory, "work");
  await mkdir(cwd);
  await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(cwd)
  });
  await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(cwd, {
      prompt: "prompt with spaces",
      profile: "workspace-write",
      approvalMode: "allow",
      model: "model-test"
    })
  });
  await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(cwd, { profile: "full", approvalMode: "allow" })
  });
  const calls = await recordedArgv(record);
  assert.deepEqual(calls[0], [
    "-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
    "--non-interactive-approval", "deny", "--non-interactive-denial", "terminate",
    "--tools", "read,grep,find,ls", "--no-session", "--cwd", cwd,
    "--", "test task"
  ]);
  const readOnlyTools = calls[0][calls[0].indexOf("--tools") + 1].split(",");
  assert.deepEqual(readOnlyTools, ["read", "grep", "find", "ls"]);
  for (const forbidden of ["edit", "write", "bash", "powershell"]) {
    assert.ok(!readOnlyTools.includes(forbidden));
  }
  assert.deepEqual(calls[1], [
    "-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
    "--non-interactive-approval", "allow", "--non-interactive-denial", "terminate",
    "--tools", "read,grep,find,ls,edit,write", "--no-session", "--cwd", cwd,
    "--model", "model-test", "--", "prompt with spaces"
  ]);
  assert.deepEqual(calls[2], [
    "-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
    "--non-interactive-approval", "allow", "--non-interactive-denial", "terminate",
    "--tools", "read,grep,find,ls,edit,write,bash,powershell", "--no-session", "--cwd", cwd,
    "--", "test task"
  ]);
});

test("full profile without explicit approval is rejected before CLI start", async (t) => {
  const directory = await makeTempDir(t, "full-");
  const record = path.join(directory, "argv.jsonl");
  const server = startServer(t, { FAKE_RECORD: record });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot, { profile: "full" })
  }));
  assert.equal(result.error.code, "INVALID_ARGUMENT");
  await assert.rejects(readFile(record, "utf8"));
});

test("status uses auth check, redacts credentials and never logs them", async (t) => {
  const directory = await makeTempDir(t, "status-");
  const record = path.join(directory, "argv.jsonl");
  const server = startServer(t, { FAKE_MODE: "auth", FAKE_RECORD: record, STEPFUN_LOG_LEVEL: "info" });
  const { response, result } = toolResult(await server.request("tools/call", {
    name: "stepfun_status",
    arguments: {}
  }));
  assert.equal(response.isError, false);
  assert.equal(result.status, "ok");
  assert.deepEqual(result.result, { authenticated: true, provider: "step", authType: "apiKey" });
  assert.ok(!JSON.stringify(result).includes("status-secret-token"));
  assert.ok(!server.stderr.includes("status-secret-token"));
  assert.deepEqual((await recordedArgv(record))[0], ["auth", "check", "--provider", "step", "--json", "--no-refresh"]);
});

test("whitespace-only prompt is rejected before CLI start", async (t) => {
  const directory = await makeTempDir(t, "blank-prompt-");
  const record = path.join(directory, "argv.jsonl");
  const server = startServer(t, { FAKE_RECORD: record });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate", arguments: delegateArgs(candidateRoot, { prompt: " \n\t " })
  }));
  assert.equal(result.error.code, "INVALID_ARGUMENT");
  assert.equal(result.meta.attempts, 0);
  await assert.rejects(readFile(record, "utf8"));
});

test("empty model is rejected before CLI start", async (t) => {
  const directory = await makeTempDir(t, "empty-model-");
  const record = path.join(directory, "argv.jsonl");
  const server = startServer(t, { FAKE_RECORD: record });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate", arguments: delegateArgs(candidateRoot, { model: "   " })
  }));
  assert.equal(result.error.code, "INVALID_ARGUMENT");
  assert.equal(result.meta.attempts, 0);
  await assert.rejects(readFile(record, "utf8"));
});

test("status maps logged-out output to AUTH_REQUIRED and failures to AUTH_CHECK_FAILED", async (t) => {
  const loggedOut = startServer(t, { FAKE_MODE: "auth-required" });
  const required = toolResult(await loggedOut.request("tools/call", { name: "stepfun_status", arguments: {} }));
  assert.equal(required.result.error.code, "AUTH_REQUIRED");

  const failed = startServer(t, { FAKE_MODE: "auth-fail" });
  const failure = toolResult(await failed.request("tools/call", { name: "stepfun_status", arguments: {} }));
  assert.equal(failure.result.error.code, "AUTH_CHECK_FAILED");
  assert.equal(failure.result.meta.exitCode, 2);
});

test("missing executable returns CLI_NOT_FOUND", async (t) => {
  const server = startServer(t, { STEPFUN_STEP_BIN: path.join(candidateRoot, "does-not-exist") });
  const { result } = toolResult(await server.request("tools/call", { name: "stepfun_status", arguments: {} }));
  assert.equal(result.error.code, "CLI_NOT_FOUND");
});

test("output limit fails while stderr truncation degrades a successful result", async (t) => {
  const limited = startServer(t, { FAKE_MODE: "output-limit", STEPFUN_MAX_OUTPUT_BYTES: "128" });
  const failed = toolResult(await limited.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot)
  }));
  assert.equal(failed.result.error.code, "OUTPUT_LIMIT_EXCEEDED");
  assert.equal(failed.result.meta.truncated, false);

  const noisy = startServer(t, { FAKE_MODE: "stderr-limit", STEPFUN_MAX_STDERR_BYTES: "128" });
  const { response, result } = toolResult(await noisy.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot)
  }));
  assert.equal(response.isError, false);
  assert.equal(result.status, "degraded");
  assert.equal(result.meta.truncated, true);
  assert.equal(result.meta.degradedReason, "stderr_truncated");
});

test("prompts, full outputs and token-like secrets never enter logs", async (t) => {
  const prompt = "PROMPT-SECRET-DO-NOT-LOG";
  const server = startServer(t, { FAKE_MODE: "secret-text", STEPFUN_LOG_LEVEL: "debug" });
  const { result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: delegateArgs(candidateRoot, { prompt })
  }));
  assert.ok(!result.result.text.includes("sk-abcdefghijklmnop"));
  assert.ok(!server.stderr.includes(prompt));
  assert.ok(!server.stderr.includes("sk-abcdefghijklmnop"));
  assert.ok(!server.stderr.includes("hello from fake step"));
});

test("invalid tool arguments still return the unified error Result", async (t) => {
  const server = startServer(t);
  const { response, result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { cwd: candidateRoot }
  }));
  assert.equal(response.isError, true);
  assert.equal(result.error.code, "INVALID_ARGUMENT");
  assert.equal(result.meta.attempts, 0);
});
