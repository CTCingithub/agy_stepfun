import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { StepFunService } from "../src/service.mjs";
import { candidateRoot } from "../test-utils/helpers.mjs";

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function settings(model, command, effort) {
  return {
    STEPFUN_ALLOWED_ROOTS: candidateRoot,
    STEPFUN_ALLOWED_MODELS: model,
    STEPFUN_DEFAULT_MODEL: model,
    STEPFUN_DEFAULT_EFFORT: effort,
    STEPFUN_LOG_LEVEL: "silent",
    STEPFUN_MAX_CONCURRENCY: "1",
    STEPFUN_STEP_BIN: command,
    PROBE_CONFIG_VERSION: model
  };
}

const oldEnv = settings("old-model", "/old-step", "low");
const newEnv = settings("new-model", "/new-step", "high");
const delegate = (prompt) => ({ prompt, cwd: candidateRoot, timeoutMs: 5000 });
const cliResult = (text) => ({
  stdout: Buffer.from(JSON.stringify(text)),
  stderrTruncated: false,
  exitCode: 0
});

test("queued delegate keeps its request config while later requests use the update", async () => {
  const calls = [];
  const firstStarted = deferred();
  const releaseFirst = deferred();
  const service = new StepFunService(loadConfig(oldEnv), {
    env: oldEnv,
    runner: async (options) => {
      calls.push(options);
      if (calls.length === 1) {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      return cliResult({ text: "ok" });
    }
  });

  const first = service.execute("stepfun_delegate", delegate("holder"), { requestId: 1 });
  await firstStarted.promise;
  const queued = deferred();
  const second = service.execute("stepfun_delegate", delegate("queued"), {
    requestId: 2,
    onProgress: ({ message }) => {
      if (message === "queued") queued.resolve();
    }
  });
  await queued.promise;

  service.updateConfig(loadConfig(newEnv), null, newEnv);
  releaseFirst.resolve();
  const results = await Promise.all([first, second]);
  assert.ok(results.every((result) => result.status === "ok"));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].command, "/old-step");
  assert.equal(calls[1].argv[calls[1].argv.indexOf("--model") + 1], "old-model");
  assert.equal(calls[1].env.PROBE_CONFIG_VERSION, "old-model");
  assert.equal(calls[1].env.STEPFUN_DEFAULT_MODEL, "old-model");

  const third = await service.execute("stepfun_delegate", delegate("new-request"), { requestId: 3 });
  assert.equal(third.status, "ok");
  assert.equal(calls[2].command, "/new-step");
  assert.equal(calls[2].argv[calls[2].argv.indexOf("--model") + 1], "new-model");
  assert.equal(calls[2].env.PROBE_CONFIG_VERSION, "new-model");
});

test("status result keeps the config captured before an in-flight update", async () => {
  const started = deferred();
  const finish = deferred();
  const service = new StepFunService(loadConfig(oldEnv), {
    env: oldEnv,
    runner: async () => {
      started.resolve();
      await finish.promise;
      return cliResult({ authenticated: true });
    }
  });

  const pending = service.execute("stepfun_status", {}, { requestId: 4 });
  await started.promise;
  service.updateConfig(loadConfig(newEnv), null, newEnv);
  finish.resolve();
  const result = await pending;

  assert.equal(result.status, "ok");
  assert.deepEqual(result.result, {
    authenticated: true,
    allowedModels: ["old-model"],
    defaultModel: "old-model",
    defaultEffort: "low"
  });
});

test("in-flight delegate does not crash when hot reload sets config error", async () => {
  const service = new StepFunService(loadConfig(oldEnv), {
    env: oldEnv,
    runner: async () => cliResult({ text: "ok" })
  });
  const origAcquire = service.acquireWriteLock.bind(service);
  service.acquireWriteLock = async (...args) => {
    const release = await origAcquire(...args);
    service.updateConfig(undefined, new Error("broken hot reload"), oldEnv);
    return release;
  };
  const result = await service.execute(
    "stepfun_delegate",
    { ...delegate("write"), profile: "workspace-write", approvalMode: "allow" },
    { requestId: 5 }
  );
  assert.equal(result.status, "ok");
  assert.equal(result.result.text, "ok");
});
