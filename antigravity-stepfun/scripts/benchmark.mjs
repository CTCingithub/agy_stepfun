import { performance } from "node:perf_hooks";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateResult } from "../contracts/index.mjs";
import { connect } from "../sdk/index.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const fakeStep = fileURLToPath(new URL("../examples/fake-step.mjs", import.meta.url));
const iterations = Number(process.argv[2] ?? 50);
if (!Number.isInteger(iterations) || iterations < 10 || iterations > 500) {
  throw new Error("Usage: node scripts/benchmark.mjs [iterations:10..500]");
}

function percentile(values, ratio) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(sorted.length * ratio) - 1)];
}

const client = await connect({
  serverEntry: path.join(root, "src/server.mjs"),
  cwd: root,
  requestTimeoutMs: 10_000,
  closeTimeoutMs: 500,
  env: {
    STEPFUN_STEP_BIN: fakeStep,
    STEPFUN_ALLOWED_ROOTS: root,
    STEPFUN_MAX_CONCURRENCY: "20",
    STEPFUN_FAKE_SCENARIO: "json",
    STEPFUN_ENABLE_RETRY: "false",
    STEPFUN_LOG_LEVEL: "silent"
  }
});

let result;
try {
  const invoke = () => client.delegate({ prompt: "fake benchmark", cwd: root, timeoutMs: 5000 });
  for (let index = 0; index < 3; index += 1) {
    const warmup = await invoke();
    if (!validateResult(warmup) || warmup.status !== "ok") throw new Error("root: warmup failed.");
  }

  const sequentialMs = [];
  for (let index = 0; index < iterations; index += 1) {
    const started = performance.now();
    const call = await invoke();
    sequentialMs.push(performance.now() - started);
    if (!validateResult(call) || call.status !== "ok") throw new Error(`root: sequential call ${index} failed.`);
  }

  const concurrentMs = [];
  const concurrentResults = await Promise.all(Array.from({ length: 20 }, async () => {
    const started = performance.now();
    const call = await invoke();
    concurrentMs.push(performance.now() - started);
    return call;
  }));
  if (concurrentResults.some((call) => !validateResult(call) || call.status !== "ok")) {
    throw new Error("root: concurrent call failed.");
  }
  if (new Set(concurrentResults.map((call) => call.requestId)).size !== 20) {
    throw new Error("root: concurrent request IDs were not unique.");
  }

  const p95 = percentile(sequentialMs, 0.95);
  result = {
    server: "src/server.mjs",
    iterations,
    sequential: {
      p50Ms: Number(percentile(sequentialMs, 0.5).toFixed(2)),
      p95Ms: Number(p95.toFixed(2)),
      maxMs: Number(Math.max(...sequentialMs).toFixed(2)),
      callsPerSecond: Number((iterations * 1000 / sequentialMs.reduce((sum, value) => sum + value, 0)).toFixed(2))
    },
    concurrency: {
      requests: 20,
      p95Ms: Number(percentile(concurrentMs, 0.95).toFixed(2)),
      maxMs: Number(Math.max(...concurrentMs).toFixed(2))
    },
    withinBudget: p95 <= 2000
  };
} finally {
  await client.close();
}

console.log(JSON.stringify({ fakeCliOnly: true, budget: { sequentialP95Ms: 2000 }, results: [result] }, null, 2));
process.exitCode = result.withinBudget ? 0 : 1;
