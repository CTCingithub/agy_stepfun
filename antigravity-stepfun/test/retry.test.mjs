import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../src/config.mjs";
import { ServiceError } from "../src/errors.mjs";
import { runCliProcess } from "../src/process.mjs";
import { StepFunService } from "../src/service.mjs";
import { candidateRoot, makeTempDir, startServer, toolResult } from "../test-utils/helpers.mjs";

function config(enableRetry, defaultTimeoutMs = 120000) {
  return loadConfig({
    STEPFUN_ALLOWED_ROOTS: candidateRoot,
    STEPFUN_DEFAULT_TIMEOUT_MS: String(defaultTimeoutMs),
    STEPFUN_ENABLE_RETRY: enableRetry ? "true" : "false",
    STEPFUN_LOG_LEVEL: "silent",
    STEPFUN_STEP_BIN: "injected"
  });
}

function transientStartError(code = "EAGAIN") {
  return new ServiceError("CLI_START_FAILED", "Transient spawn failure.", {
    retryable: code === "EAGAIN" || code === "ENOMEM",
    details: { causeCode: code }
  });
}

const delegate = (profile, approvalMode = "deny") => ({
  prompt: "retry policy test",
  cwd: candidateRoot,
  profile,
  approvalMode
});

for (const [tool, args] of [
  ["stepfun_delegate", delegate("workspace-write")],
  ["stepfun_delegate", delegate("full", "allow")]
]) {
  test(`${args.profile} makes exactly one attempt even for transient spawn failure`, async () => {
    let calls = 0;
    const service = new StepFunService(config(true), {
      runner: async () => {
        calls += 1;
        throw transientStartError();
      }
    });
    const result = await service.execute(tool, args, { requestId: 1 });
    assert.equal(calls, 1);
    assert.equal(result.meta.attempts, 1);
    assert.equal(result.error.code, "CLI_START_FAILED");
    assert.equal(result.error.details.causeCode, "EAGAIN");
  });
}

for (const [tool, args] of [
  ["stepfun_delegate", delegate("read-only")],
  ["stepfun_status", {}]
]) {
  test(`${tool} retries transient pre-start failure at most twice when enabled`, async () => {
    let calls = 0;
    const service = new StepFunService(config(true), {
      runner: async () => {
        calls += 1;
        throw transientStartError();
      }
    });
    const result = await service.execute(tool, args, { requestId: 2 });
    assert.equal(calls, 2);
    assert.equal(result.meta.attempts, 2);
    assert.equal(result.error.code, "CLI_START_FAILED");
  });

  test(`${tool} returns success after a transient first attempt`, async () => {
    let calls = 0;
    const service = new StepFunService(config(true), {
      runner: async () => {
        calls += 1;
        if (calls === 1) throw transientStartError();
        return {
          stdout: Buffer.from(tool === "stepfun_status" ? '{"authenticated":true}' : '{"text":"recovered"}'),
          stderrTruncated: false,
          exitCode: 0
        };
      }
    });
    const result = await service.execute(tool, args, { requestId: 4 });
    assert.equal(calls, 2);
    assert.equal(result.meta.attempts, 2);
    assert.equal(result.status, "ok");
    assert.equal(result.error, null);
  });

  test(`${tool} passes the remaining absolute-deadline time to a retry`, async () => {
    const timeoutMs = tool === "stepfun_delegate" ? 1200 : 1000;
    const requestArgs = tool === "stepfun_delegate" ? { ...args, timeoutMs } : args;
    let now = 50_000;
    const attemptTimeouts = [];
    const service = new StepFunService(config(true, 1000), {
      now: () => now,
      runner: async ({ timeoutMs: attemptTimeout }) => {
        attemptTimeouts.push(attemptTimeout);
        if (attemptTimeouts.length === 1) {
          now += 250;
          throw transientStartError();
        }
        return {
          stdout: Buffer.from(tool === "stepfun_status" ? '{"authenticated":true}' : '{"text":"recovered"}'),
          stderrTruncated: false,
          exitCode: 0
        };
      }
    });
    const result = await service.execute(tool, requestArgs, { requestId: 6 });
    assert.equal(result.status, "ok");
    assert.deepEqual(attemptTimeouts, [timeoutMs, timeoutMs - 250]);
  });

  test(`${tool} returns TIMEOUT instead of resetting an exhausted deadline`, async () => {
    const timeoutMs = tool === "stepfun_delegate" ? 1200 : 1000;
    const requestArgs = tool === "stepfun_delegate" ? { ...args, timeoutMs } : args;
    let now = 50_000;
    let calls = 0;
    const service = new StepFunService(config(true, 1000), {
      now: () => now,
      runner: async () => {
        calls += 1;
        now += timeoutMs;
        throw transientStartError();
      }
    });
    const result = await service.execute(tool, requestArgs, { requestId: 7 });
    assert.equal(calls, 1);
    assert.equal(result.meta.attempts, 1);
    assert.equal(result.error.code, "TIMEOUT");
  });

  test(`${tool} does not retry when disabled or after a started CLI fails`, async () => {
    for (const enabled of [false, true]) {
      let calls = 0;
      const error = enabled
        ? new ServiceError("CLI_EXIT_NONZERO", "Started.", { retryable: true })
        : transientStartError();
      const service = new StepFunService(config(enabled), {
        runner: async () => {
          calls += 1;
          throw error;
        }
      });
      const result = await service.execute(tool, args, { requestId: 3 });
      assert.equal(calls, 1);
      assert.equal(result.meta.attempts, 1);
    }
  });
}

test("only EAGAIN and ENOMEM are marked retryable", async () => {
  const transient = new Set(["EAGAIN", "ENOMEM"]);
  for (const code of ["EAGAIN", "ENOMEM", "ENOENT", "EACCES", "EINVAL", "ETIMEDOUT", "ECONNRESET", "EIO"]) {
    await assert.rejects(
      runCliProcess({
        command: "injected",
        argv: [],
        cwd: candidateRoot,
        env: {},
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        maxStderrBytes: 1024,
        spawnImpl: () => {
          throw Object.assign(new Error("injected"), { code });
        }
      }),
      (error) => {
        assert.equal(error.code, code === "ENOENT" ? "CLI_NOT_FOUND" : "CLI_START_FAILED");
        assert.equal(error.retryable, transient.has(code));
        if (code !== "ENOENT") assert.equal(error.details.causeCode, code);
        return true;
      }
    );
  }
});

test("ambiguous spawn error codes are never retried", async () => {
  for (const code of ["ETIMEDOUT", "ECONNRESET", "EIO"]) {
    for (const [tool, args] of [["stepfun_delegate", delegate("read-only")], ["stepfun_status", {}]]) {
      let calls = 0;
      const service = new StepFunService(config(true), {
        runner: async () => {
          calls += 1;
          throw transientStartError(code);
        }
      });
      const result = await service.execute(tool, args, { requestId: 5 });
      assert.equal(calls, 1);
      assert.equal(result.meta.attempts, 1);
      assert.equal(result.error.code, "CLI_START_FAILED");
      assert.equal(result.error.details.causeCode, code);
    }
  }
});

test("real fake-CLI invocations remain exactly one per call for every profile", async (t) => {
  for (const [profile, approvalMode] of [["read-only", "deny"], ["workspace-write", "deny"], ["full", "allow"]]) {
    const directory = await makeTempDir(t, `retry-${profile}-`);
    const record = path.join(directory, "argv.jsonl");
    const server = startServer(t, { FAKE_MODE: "nonzero", FAKE_RECORD: record, STEPFUN_ENABLE_RETRY: "true" });
    const { result } = toolResult(await server.request("tools/call", {
      name: "stepfun_delegate",
      arguments: delegate(profile, approvalMode)
    }));
    assert.equal(result.error.code, "CLI_EXIT_NONZERO");
    assert.equal(result.meta.attempts, 1);
    assert.equal((await readFile(record, "utf8")).trim().split("\n").filter(Boolean).length, 1);
  }
});
