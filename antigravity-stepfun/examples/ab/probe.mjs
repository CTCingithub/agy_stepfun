import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_PROTOCOL_VERSION,
  PROTOCOL,
  TOOLS,
  deepEqual,
  validateMcpToolResult,
  validateTools
} from "../../contracts/index.mjs";
import { StepFunMcpClient, toolResult } from "../sdk/client.mjs";

const pluginRoot = fileURLToPath(new URL("../../", import.meta.url));
const targetRoot = path.resolve(process.argv[2] ?? ".");
const serverPath = path.join(targetRoot, "src", "server.mjs");
const fakeStep = path.join(pluginRoot, "examples", "fake-step.mjs");
const temp = await mkdtemp(path.join(tmpdir(), "stepfun-blackbox-probe-"));
await access(serverPath);

function makeClient(scenario, record, env = {}) {
  return new StepFunMcpClient({
    command: process.execPath,
    args: [serverPath],
    cwd: targetRoot,
    env: {
      STEPFUN_STEP_BIN: fakeStep,
      STEPFUN_ALLOWED_ROOTS: targetRoot,
      STEPFUN_ALLOWED_MODELS: "",
      STEPFUN_ENABLE_RETRY: "false",
      STEPFUN_DEFAULT_MODEL: "",
      STEPFUN_DEFAULT_EFFORT: "",
      STEPFUN_DEFAULT_THINKING: "",
      STEPFUN_LOG_LEVEL: "silent",
      STEPFUN_FAKE_SCENARIO: scenario,
      STEPFUN_FAKE_LOG: record,
      ...env
    },
    requestTimeoutMs: 12000
  });
}

function summarize(result) {
  if (!result) return null;
  const copy = structuredClone(result);
  delete copy.meta.durationMs;
  return copy;
}

async function waitForRecord(file) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      if ((await readFile(file, "utf8")).trim()) return;
    } catch {
      // The fake CLI has not started yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Fake CLI did not start.");
}

async function runToolCase(name, scenario, { args, expected, expectedArgv, env = {}, cancel = false, tool = "stepfun_delegate" } = {}) {
  const record = path.join(temp, `${name}.jsonl`);
  const client = makeClient(scenario, record, env);
  let contractValid = false;
  let expectedMatched = false;
  let result;
  let transportError;
  let argvMatched = expectedArgv === undefined;
  let actualArgv = null;
  try {
    await client.connect();
    const requestId = `probe-${name}`;
    const options = { requestId, timeoutMs: 12000 };
    const pending = tool === "stepfun_status" ? client.status(options) : client.delegate(args ?? {
      prompt: "Run the fake scenario.",
      cwd: targetRoot,
      profile: "read-only",
      approvalMode: "deny",
      timeoutMs: 5000
    }, options);
    if (cancel) {
      await waitForRecord(record);
      client.cancel(requestId);
    }
    const response = await pending;
    contractValid = validateMcpToolResult(response);
    result = toolResult(response);
    expectedMatched = expected(result);
    try {
      const lines = (await readFile(record, "utf8")).trim().split(/\r?\n/).filter(Boolean);
      actualArgv = lines.map((line) => JSON.parse(line));
    } catch {
      actualArgv = [];
    }
    if (expectedArgv !== undefined) {
      argvMatched = expectedArgv === null
        ? actualArgv.length === 0
        : actualArgv.length === 1 && actualArgv[0].slice(-expectedArgv.length).join("\0") === expectedArgv.join("\0");
    }
  } catch (error) {
    transportError = { code: error.code, message: error.message };
  } finally {
    await client.close();
  }
  return { name, ok: contractValid && expectedMatched && argvMatched && !transportError, contractValid, expectedMatched, argvMatched, transportError, result: summarize(result) };
}

async function runProtocolCases() {
  const client = makeClient("json", path.join(temp, "protocol.jsonl"));
  try {
    const initialized = await client.connect();
    const tools = await client.listTools();
    const initializeOk = initialized.protocolVersion === DEFAULT_PROTOCOL_VERSION
      && initialized.serverInfo.name === PROTOCOL.serverInfo.name
      && deepEqual(initialized.capabilities, PROTOCOL.capabilities);
    const toolsOk = validateTools(tools.tools) && deepEqual(tools.tools, TOOLS);
    return [
      { name: "initialize", ok: initializeOk, initializeOk, result: initialized },
      { name: "tools-list", ok: toolsOk, contractValid: toolsOk, result: { names: tools.tools.map((tool) => tool.name) } }
    ];
  } finally {
    await client.close();
  }
}

const results = await runProtocolCases();
results.push(await runToolCase("status-ok", "json", {
  tool: "stepfun_status",
  expected: (result) => result.status === "ok" && result.result.status === "ready"
    && result.result.authenticated === true && !Object.hasOwn(result.result, "futureField")
}));
results.push(await runToolCase("status-not-ready", "status-not-ready", {
  tool: "stepfun_status",
  expected: (result) => result.status === "error" && result.result === null
    && result.error.code === "AUTH_REQUIRED" && !JSON.stringify(result).includes("credentials_not_configured")
}));
results.push(await runToolCase("status-auth-required", "status-auth-required", {
  tool: "stepfun_status",
  expected: (result) => result.status === "error" && result.error.code === "AUTH_REQUIRED"
}));
results.push(await runToolCase("status-check-failed", "status-check-failed", {
  tool: "stepfun_status",
  expected: (result) => result.status === "error" && result.error.code === "AUTH_CHECK_FAILED"
}));
results.push(await runToolCase("delegate-json", "json", {
  expected: (result) => result.status === "ok" && result.result.text === "fake delegate response"
}));
results.push(await runToolCase("delegate-jsonl", "jsonl", {
  expected: (result) => result.status === "ok" && result.result.text === "fake final response"
}));
results.push(await runToolCase("delegate-step-jsonl", "step-jsonl", {
  expected: (result) => result.status === "ok" && result.result.text === "fake step response"
}));
results.push(await runToolCase("invalid-argument", "json", {
  args: { prompt: "   ", cwd: targetRoot },
  expected: (result) => result.status === "error" && result.error.code === "INVALID_ARGUMENT" && result.meta.attempts === 0
}));
results.push(await runToolCase("path-not-allowed", "json", {
  args: { prompt: "Must not start.", cwd: temp },
  expected: (result) => result.status === "error" && result.error.code === "PATH_NOT_ALLOWED" && result.meta.attempts === 0
}));
results.push(await runToolCase("unknown-output", "unknown", {
  expected: (result) => result.status === "error" && result.error.code === "PROTOCOL_PARSE_ERROR"
}));
results.push(await runToolCase("nonzero", "nonzero", {
  expected: (result) => result.status === "error" && result.error.code === "CLI_EXIT_NONZERO" && result.meta.exitCode === 7
}));
results.push(await runToolCase("timeout", "timeout", {
  args: { prompt: "Wait.", cwd: targetRoot, timeoutMs: 1000 },
  expected: (result) => result.status === "error" && result.error.code === "TIMEOUT" && result.meta.attempts === 1
}));
results.push(await runToolCase("cancel", "cancel", {
  cancel: true,
  expected: (result) => result.status === "error" && result.error.code === "CANCELLED"
}));
results.push(await runToolCase("output-limit", "output-limit", {
  env: { STEPFUN_MAX_OUTPUT_BYTES: "128" },
  expected: (result) => result.status === "error" && result.error.code === "OUTPUT_LIMIT_EXCEEDED"
}));
results.push(await runToolCase("stderr-limit", "stderr-limit", {
  env: { STEPFUN_MAX_STDERR_BYTES: "128" },
  expected: (result) => result.status === "degraded" && result.meta.truncated === true
    && result.meta.degradedReason === "stderr_truncated"
}));

const delegateSuccess = (result) => result.status === "ok";
for (const effort of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
  results.push(await runToolCase(`effort-${effort}`, "json", {
    args: { prompt: "effort", cwd: targetRoot, model: "model-x", effort },
    expected: delegateSuccess,
    expectedArgv: ["--model", "model-x", "--thinking", effort, "--", "effort"]
  }));
}
results.push(await runToolCase("thinking-alias", "json", {
  args: { prompt: "alias", cwd: targetRoot, model: "model-x", thinking: "high" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x", "--thinking", "high", "--", "alias"]
}));
results.push(await runToolCase("thinking-effort-match", "json", {
  args: { prompt: "match", cwd: targetRoot, model: "model-x", effort: "high", thinking: "high" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x", "--thinking", "high", "--", "match"]
}));
results.push(await runToolCase("thinking-effort-conflict", "json", {
  args: { prompt: "conflict", cwd: targetRoot, effort: "high", thinking: "low" },
  expected: (result) => result.error.code === "INVALID_ARGUMENT" && result.meta.attempts === 0,
  expectedArgv: null
}));
results.push(await runToolCase("effort-invalid", "json", {
  args: { prompt: "effort", cwd: targetRoot, effort: "invalid" },
  expected: (result) => result.error.code === "INVALID_ARGUMENT" && result.meta.attempts === 0,
  expectedArgv: null
}));
results.push(await runToolCase("effort-env-invalid", "json", {
  env: { STEPFUN_DEFAULT_EFFORT: "invalid" },
  expected: (result) => result.error.code === "CONFIG_ERROR" && result.meta.attempts === 0,
  expectedArgv: null
}));
results.push(await runToolCase("effort-suffix-over-env", "json", {
  args: { prompt: "suffix", cwd: targetRoot, model: "model-x:high" },
  env: { STEPFUN_DEFAULT_EFFORT: "low" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x:high", "--", "suffix"]
}));
results.push(await runToolCase("effort-default-model-suffix", "json", {
  args: { prompt: "default-suffix", cwd: targetRoot },
  env: { STEPFUN_DEFAULT_MODEL: "model-x:high", STEPFUN_DEFAULT_EFFORT: "low" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x:high", "--", "default-suffix"]
}));
results.push(await runToolCase("effort-explicit-over-default-model-suffix", "json", {
  args: { prompt: "default-explicit", cwd: targetRoot, effort: "off" },
  env: { STEPFUN_DEFAULT_MODEL: "model-x:high", STEPFUN_DEFAULT_EFFORT: "low" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x", "--thinking", "off", "--", "default-explicit"]
}));
results.push(await runToolCase("effort-explicit-over-suffix", "json", {
  args: { prompt: "explicit", cwd: targetRoot, model: "model-x:high", effort: "off" },
  env: { STEPFUN_DEFAULT_EFFORT: "low" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x", "--thinking", "off", "--", "explicit"]
}));
results.push(await runToolCase("effort-env-default", "json", {
  args: { prompt: "env", cwd: targetRoot },
  env: { STEPFUN_DEFAULT_EFFORT: "max" },
  expected: delegateSuccess,
  expectedArgv: ["--thinking", "max", "--", "env"]
}));
results.push(await runToolCase("effort-cli-default", "json", {
  args: { prompt: "default", cwd: targetRoot },
  expected: delegateSuccess,
  expectedArgv: ["--", "default"]
}));
results.push(await runToolCase("effort-unknown-suffix", "json", {
  args: { prompt: "unknown", cwd: targetRoot, model: "model-x:unknown" },
  env: { STEPFUN_DEFAULT_EFFORT: "medium" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x:unknown", "--thinking", "medium", "--", "unknown"]
}));
results.push(await runToolCase("effort-explicit-unknown-suffix", "json", {
  args: { prompt: "explicit-unknown", cwd: targetRoot, model: "model-x:unknown", effort: "off" },
  env: { STEPFUN_DEFAULT_EFFORT: "medium" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x:unknown", "--thinking", "off", "--", "explicit-unknown"]
}));
results.push(await runToolCase("effort-empty-argument-model", "json", {
  args: { prompt: "bad", cwd: targetRoot, model: ":high" },
  expected: (result) => result.error.code === "INVALID_ARGUMENT" && result.meta.attempts === 0,
  expectedArgv: null
}));
results.push(await runToolCase("effort-empty-config-model", "json", {
  env: { STEPFUN_DEFAULT_MODEL: ":high" },
  expected: (result) => result.error.code === "CONFIG_ERROR" && result.meta.attempts === 0,
  expectedArgv: null
}));
results.push(await runToolCase("model-allowlist", "json", {
  args: { prompt: "allowed", cwd: targetRoot, model: "model-x:high" },
  env: { STEPFUN_ALLOWED_MODELS: "model-x" },
  expected: delegateSuccess,
  expectedArgv: ["--model", "model-x:high", "--", "allowed"]
}));
results.push(await runToolCase("model-not-allowed", "json", {
  args: { prompt: "denied", cwd: targetRoot, model: "model-y" },
  env: { STEPFUN_ALLOWED_MODELS: "model-x" },
  expected: (result) => result.error.code === "INVALID_ARGUMENT" && result.meta.attempts === 0,
  expectedArgv: null
}));
results.push(await runToolCase("effort-status-unaffected", "json", {
  tool: "stepfun_status",
  env: { STEPFUN_DEFAULT_EFFORT: "high" },
  expected: (result) => result.status === "ok",
  expectedArgv: ["auth", "check", "--provider", "step", "--json", "--no-refresh"]
}));

let failures = 0;
for (const result of results) {
  if (!result.ok) failures += 1;
  console.log(JSON.stringify(result));
}
await rm(temp, { recursive: true, force: true });
process.exitCode = failures === 0 ? 0 : 1;
