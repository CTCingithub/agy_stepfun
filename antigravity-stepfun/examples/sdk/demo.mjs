import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StepFunMcpClient, toolResult } from "./client.mjs";

const pluginRoot = fileURLToPath(new URL("../../", import.meta.url));
const fakeStep = path.join(pluginRoot, "test-utils", "fake-step");
const temp = await mkdtemp(path.join(tmpdir(), "stepfun-sdk-demo-"));
const record = path.join(temp, "delegate.jsonl");
const cancelRecord = path.join(temp, "cancel.jsonl");
const baseEnv = {
  STEPFUN_STEP_BIN: fakeStep,
  STEPFUN_ALLOWED_ROOTS: pluginRoot,
  STEPFUN_ENABLE_RETRY: "false",
  STEPFUN_LOG_LEVEL: "silent"
};

function makeClient(env) {
  return new StepFunMcpClient({
    command: process.execPath,
    args: [path.join(pluginRoot, "src", "server.mjs")],
    cwd: pluginRoot,
    env: { ...baseEnv, ...env },
    requestTimeoutMs: 10000
  });
}

async function waitForRecord(file) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      if ((await readFile(file, "utf8")).trim()) return;
    } catch {
      // The fake CLI has not started yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Fake CLI did not start.");
}

const summary = {};
let client = makeClient({ FAKE_MODE: "json", FAKE_RECORD: record });
try {
  summary.initialize = await client.connect();
  summary.tools = (await client.listTools()).tools.map(({ name }) => name);
  summary.status = toolResult(await client.status());
  summary.delegate = toolResult(await client.delegate({
    prompt: "Return the fake response; do not call a model.",
    cwd: pluginRoot,
    model: "example-model",
    effort: "off",
    profile: "read-only",
    approvalMode: "deny",
    timeoutMs: 5000
  }));
} finally {
  await client.close();
}

client = makeClient({ FAKE_MODE: "cancel", FAKE_RECORD: cancelRecord });
try {
  await client.connect();
  const requestId = "sdk-cancel-demo";
  const pending = client.delegate({
    prompt: "Wait until cancelled.",
    cwd: pluginRoot,
    profile: "read-only",
    approvalMode: "deny",
    timeoutMs: 10000
  }, { requestId, timeoutMs: 12000 });
  await waitForRecord(cancelRecord);
  client.cancel(requestId);
  summary.cancel = toolResult(await pending);
} finally {
  await client.close();
  await rm(temp, { recursive: true, force: true });
}

console.log(JSON.stringify(summary, null, 2));
