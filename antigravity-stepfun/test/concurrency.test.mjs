import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, resolveStepBin } from "../src/config.mjs";
import { StepFunService } from "../src/service.mjs";
import { candidateRoot, fakeStep, makeTempDir, startServer, toolResult } from "../test-utils/helpers.mjs";

test("STEPFUN_MAX_CONCURRENCY caps parallel delegate runs and preserves FIFO order", async (t) => {
  const dir = await makeTempDir(t, "concurrency-");
  const eventLog = path.join(dir, "events.jsonl");
  const server = startServer(t, {
    FAKE_MODE: "concurrency-sleep",
    FAKE_DELAY_MS: "180",
    FAKE_EVENT_RECORD: eventLog,
    STEPFUN_MAX_CONCURRENCY: "2"
  });

  const calls = Array.from({ length: 5 }, (_, index) =>
    server.request("tools/call", {
      name: "stepfun_delegate",
      arguments: { prompt: `job-${index}`, cwd: candidateRoot }
    }, 10_000)
  );
  const responses = await Promise.all(calls);
  for (const [index, raw] of responses.entries()) {
    const { result } = toolResult(raw);
    assert.equal(result.status, "ok");
    assert.equal(result.result.text, `done:job-${index}`);
  }

  const events = (await readFile(eventLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  let active = 0;
  let peak = 0;
  for (const event of events) {
    if (event.type === "start") {
      active += 1;
      peak = Math.max(peak, active);
    } else if (event.type === "end") {
      active -= 1;
    }
  }
  assert.equal(peak, 2);

  // Verify strict FIFO queue release order with concurrency=1 (avoids parallel spawn races).
  const fifoDir = await makeTempDir(t, "fifo-");
  const fifoLog = path.join(fifoDir, "fifo.jsonl");
  const fifoServer = startServer(t, {
    FAKE_MODE: "concurrency-sleep",
    FAKE_DELAY_MS: "120",
    FAKE_EVENT_RECORD: fifoLog,
    STEPFUN_MAX_CONCURRENCY: "1"
  });
  const holder = fifoServer.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "fifo-0", cwd: candidateRoot }
  }, 10_000);
  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await readFile(fifoLog, "utf8")).includes('"prompt":"fifo-0"')) break;
    } catch {
      // Wait for holder start.
    }
    await delay(10);
  }
  const queued = [];
  for (const index of [1, 2, 3]) {
    queued.push(fifoServer.request("tools/call", {
      name: "stepfun_delegate",
      arguments: { prompt: `fifo-${index}`, cwd: candidateRoot }
    }, 10_000));
    await delay(15);
  }
  await Promise.all([holder, ...queued]);
  const fifoStarts = (await readFile(fifoLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((event) => event.type === "start")
    .map((event) => event.prompt);
  assert.deepEqual(fifoStarts, ["fifo-0", "fifo-1", "fifo-2", "fifo-3"]);
});

test("stepfun_status bypasses delegate concurrency limit", async (t) => {
  const dir = await makeTempDir(t, "status-bypass-");
  const eventLog = path.join(dir, "events.jsonl");
  const server = startServer(t, {
    FAKE_MODE: "concurrency-sleep",
    FAKE_DELAY_MS: "400",
    FAKE_EVENT_RECORD: eventLog,
    STEPFUN_MAX_CONCURRENCY: "1"
  });

  const delegatePromise = server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "slow-job", cwd: candidateRoot }
  }, 10_000);

  // Wait until delegate has started.
  for (let i = 0; i < 100; i += 1) {
    try {
      const content = await readFile(eventLog, "utf8");
      if (content.includes('"type":"start"')) break;
    } catch {
      // Wait for start record.
    }
    await delay(10);
  }

  const startedAt = Date.now();
  const statusResponse = await server.request("tools/call", {
    name: "stepfun_status",
    arguments: {}
  }, 10_000);
  const elapsedMs = Date.now() - startedAt;
  const { result: statusResult } = toolResult(statusResponse);
  assert.equal(statusResult.status, "ok");
  assert.ok(elapsedMs < 350, `Expected status to bypass queue, took ${elapsedMs}ms`);

  const { result: delegateResult } = toolResult(await delegatePromise);
  assert.equal(delegateResult.status, "ok");
});

test("queued delegate supports cancellation and queue timeout with attempts: 0", async (t) => {
  const dir = await makeTempDir(t, "queue-cancel-timeout-");
  const eventLog = path.join(dir, "events.jsonl");
  const server = startServer(t, {
    FAKE_MODE: "concurrency-sleep",
    FAKE_DELAY_MS: "1500",
    FAKE_EVENT_RECORD: eventLog,
    STEPFUN_MAX_CONCURRENCY: "1"
  });

  const first = server.requestWithId("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "holder", cwd: candidateRoot, timeoutMs: 5000 }
  }, 10_000);

  for (let i = 0; i < 100; i += 1) {
    try {
      if ((await readFile(eventLog, "utf8")).includes('"prompt":"holder"')) break;
    } catch {
      // Wait for holder start.
    }
    await delay(10);
  }

  const queuedCancel = server.requestWithId("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "to-cancel", cwd: candidateRoot, timeoutMs: 5000 }
  }, 10_000);
  const queuedTimeout = server.requestWithId("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "to-timeout", cwd: candidateRoot, timeoutMs: 1000 }
  }, 10_000);

  await delay(50);
  server.notify("notifications/cancelled", { requestId: queuedCancel.id });

  const cancelled = toolResult(await queuedCancel.promise).result;
  assert.equal(cancelled.error.code, "CANCELLED");
  assert.equal(cancelled.meta.attempts, 0);

  const timedOut = toolResult(await queuedTimeout.promise).result;
  assert.equal(timedOut.error.code, "TIMEOUT");
  assert.equal(timedOut.meta.attempts, 0);

  const holderResult = toolResult(await first.promise).result;
  assert.equal(holderResult.status, "ok");

  const starts = (await readFile(eventLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line)).filter((e) => e.type === "start");
  assert.equal(starts.length, 1);
});

test("overlapping-path write lock serializes parent/child cwds but allows disjoint cwds", async (t) => {
  const root = await makeTempDir(t, "write-lock-");
  const child = path.join(root, "sub");
  const other = path.join(root, "other");
  await Promise.all([mkdir(child), mkdir(other)]);

  const config = loadConfig({
    STEPFUN_ALLOWED_ROOTS: root,
    STEPFUN_MAX_CONCURRENCY: "4",
    STEPFUN_LOG_LEVEL: "silent"
  });

  const timeline = [];
  const service = new StepFunService(config, {
    runner: async ({ argv, cwd }) => {
      const prompt = argv[argv.length - 1];
      timeline.push({ type: "start", prompt, cwd });
      await delay(80);
      timeline.push({ type: "end", prompt, cwd });
      return { stdout: Buffer.from(`{"text":"${prompt}"}`), stderrTruncated: false, exitCode: 0 };
    }
  });

  const overlapping = Promise.all([
    service.execute("stepfun_delegate", { prompt: "parent", cwd: root, profile: "workspace-write", approvalMode: "allow" }, { requestId: "p1" }),
    delay(10).then(() =>
      service.execute("stepfun_delegate", { prompt: "child", cwd: child, profile: "workspace-write", approvalMode: "allow" }, { requestId: "c1" })
    )
  ]);
  await overlapping;
  assert.deepEqual(
    timeline.map((item) => `${item.type}:${item.prompt}`),
    ["start:parent", "end:parent", "start:child", "end:child"]
  );

  timeline.length = 0;
  await Promise.all([
    service.execute("stepfun_delegate", { prompt: "child", cwd: child, profile: "workspace-write", approvalMode: "allow" }, { requestId: "c2" }),
    service.execute("stepfun_delegate", { prompt: "other", cwd: other, profile: "workspace-write", approvalMode: "allow" }, { requestId: "o2" })
  ]);
  const firstTwo = timeline.slice(0, 2).map((item) => item.type);
  assert.deepEqual(firstTwo, ["start", "start"]);
});

test("real step auth shapes and Step Code JSONL stream work end-to-end", async (t) => {
  const readyServer = startServer(t, { FAKE_MODE: "auth-ready-status" });
  const ready = toolResult(await readyServer.request("tools/call", { name: "stepfun_status", arguments: {} }), "stepfun_status").result;
  assert.equal(ready.status, "ok");
  assert.deepEqual(ready.result, { status: "ready", provider: "step", authType: "oauth" });

  for (const mode of ["auth-not-ready", "auth-expired-zero"]) {
    const server = startServer(t, { FAKE_MODE: mode });
    const res = toolResult(await server.request("tools/call", { name: "stepfun_status", arguments: {} }), "stepfun_status").result;
    assert.equal(res.status, "error");
    assert.equal(res.error.code, "AUTH_REQUIRED");
    assert.equal(res.result, null);
    assert.equal(JSON.stringify(res).includes("credentials_not_configured"), false);
  }

  for (const [mode, expected] of [["step-stream", "OK"], ["step-stream-multiturn", "part-1 part-2"]]) {
    const server = startServer(t, { FAKE_MODE: mode });
    const res = toolResult(await server.request("tools/call", {
      name: "stepfun_delegate",
      arguments: { prompt: "run", cwd: candidateRoot }
    })).result;
    assert.equal(res.status, "ok");
    assert.equal(res.result.text, expected);
    assert.equal(res.result.text.includes("secret-internal-thought"), false);
  }
});

test("stdin is ignored/closed immediately and notifications/progress stays sanitized", async (t) => {
  const eofServer = startServer(t, { FAKE_MODE: "stdin-eof-check" });
  const eofRes = toolResult(await eofServer.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "check stdin", cwd: candidateRoot, timeoutMs: 2000 }
  })).result;
  assert.equal(eofRes.status, "ok");
  assert.equal(eofRes.result.text, "stdin closed immediately");

  const progressServer = startServer(t, { FAKE_MODE: "step-stream" });
  const secretPrompt = "SUPER_SECRET_PROMPT_DO_NOT_LEAK";
  const notifications = [];
  const origSend = progressServer.request;
  progressServer.child.stdout.on("data", (chunk) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
      const msg = JSON.parse(line);
      if (msg.method === "notifications/progress") notifications.push(msg.params);
    }
  });
  const res = toolResult(await origSend("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: secretPrompt, cwd: candidateRoot },
    _meta: { progressToken: "tok-1" }
  })).result;
  assert.equal(res.status, "ok");
  assert.ok(notifications.length >= 2);
  assert.ok(notifications.every((n) => n.progressToken === "tok-1" && Number.isInteger(n.progress)));
  assert.ok(notifications.some((n) => n.message === "started"));
  assert.ok(notifications.some((n) => n.message === "step event: agent_start"));
  assert.equal(JSON.stringify(notifications).includes(secretPrompt), false);
});

test("resolveStepBin probes common POSIX paths when STEPFUN_STEP_BIN is unset", { skip: process.platform === "win32" }, async (t) => {
  const fakeHome = await makeTempDir(t, "probe-home-");
  const binDir = path.join(fakeHome, ".stepcode", "bin");
  const stepPath = path.join(binDir, "step");
  await mkdir(binDir, { recursive: true });
  await writeFile(stepPath, "#!/bin/sh\nexit 0\n");
  await chmod(stepPath, 0o755);

  assert.equal(resolveStepBin(undefined, { HOME: fakeHome, PATH: "/nonexistent" }), stepPath);
  assert.equal(resolveStepBin("", { HOME: fakeHome, PATH: "/nonexistent" }), stepPath);
  assert.equal(resolveStepBin("step", { HOME: fakeHome, PATH: "/nonexistent" }), stepPath);
  assert.equal(resolveStepBin(fakeStep, { HOME: fakeHome, PATH: "/nonexistent" }), fakeStep);
  assert.equal(resolveStepBin(undefined, { HOME: path.join(fakeHome, "empty"), PATH: "/nonexistent" }), "step");
});

test("streaming Step Code JSONL folding survives large intermediate events beyond STEPFUN_MAX_OUTPUT_BYTES", async (t) => {
  const server = startServer(t, {
    FAKE_MODE: "step-stream-large",
    STEPFUN_MAX_OUTPUT_BYTES: "2048"
  });
  const { response, result } = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "audit", cwd: candidateRoot }
  }));
  assert.equal(response.isError, false);
  assert.equal(result.status, "ok");
  assert.equal(result.result.text, "large stream folded ok");
});

test("delegate maps auth-required stderr to AUTH_REQUIRED and rate-limit stderr to safe hint", async (t) => {
  const authServer = startServer(t, { FAKE_MODE: "delegate-auth-required" });
  const authRes = toolResult(await authServer.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "run", cwd: candidateRoot }
  })).result;
  assert.equal(authRes.status, "error");
  assert.equal(authRes.error.code, "AUTH_REQUIRED");
  assert.equal(JSON.stringify(authRes).includes("secret-token-value"), false);

  const rateServer = startServer(t, { FAKE_MODE: "delegate-rate-limit" });
  const rateRes = toolResult(await rateServer.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "run", cwd: candidateRoot }
  })).result;
  assert.equal(rateRes.status, "error");
  assert.equal(rateRes.error.code, "CLI_EXIT_NONZERO");
  assert.equal(rateRes.error.details.hint, "rate_limited");
  assert.equal(JSON.stringify(rateRes).includes("should-not-leak"), false);
});
