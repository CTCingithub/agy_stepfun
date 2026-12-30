import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.mjs";
import { ServiceError } from "../src/errors.mjs";
import { delegateText, hasAssistantText, parseCliOutput, statusPayload } from "../src/parser.mjs";
import { runCliProcess } from "../src/process.mjs";
import { StepFunService } from "../src/service.mjs";
import { requiresAuth } from "../src/status.mjs";
import { candidateRoot } from "../test-utils/helpers.mjs";

const formats = {
  single: (event) => JSON.stringify(event),
  jsonl: (event) => [
    JSON.stringify({ type: "progress", message: "working" }),
    JSON.stringify(event)
  ].join("\n")
};

function captureFailure(output) {
  try {
    delegateText(parseCliOutput(Buffer.from(output)));
  } catch (error) {
    return error;
  }
  assert.fail("Expected CLI output to fail delegation");
}

function stream(...events) {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

const partial = {
  type: "message_end",
  message: { role: "assistant", content: [{ type: "text", text: "partial" }] }
};
const settled = { type: "agent_settled" };

test("over-deep text and error content fail without returning partial text", () => {
  const nested = `${"[".repeat(6000)}"hidden"${"]".repeat(6000)}`;
  for (const source of [
    `{"content":${nested}}`,
    `{"content":["partial",${nested}]}`,
    `{"text":"partial","content":${nested}}`
  ]) {
    const value = JSON.parse(source);
    assert.throws(() => hasAssistantText(value), { code: "PROTOCOL_PARSE_ERROR" });
    assert.throws(() => delegateText({ value }), { code: "PROTOCOL_PARSE_ERROR" });
  }
  assert.equal(captureFailure(`{"type":"failed","details":${nested}}`).code, "PROTOCOL_PARSE_ERROR");
});

test("normal nested content preserves text precedence, block order, and authentication detection", () => {
  const message = { role: "assistant", content: [
    { type: "thinking", text: "hidden" },
    [{ result: { response: [[{ text: "first" }, { content: " second" }]] } }],
    { text: " third", message: "ignored" }
  ] };
  assert.equal(hasAssistantText(message), true);
  const output = stream({ type: "message_end", message }, settled);
  assert.equal(delegateText(parseCliOutput(Buffer.from(output))), "first second third");
  const failure = { type: "error", details: [{ cause: { message: "login required" } }] };
  assert.equal(captureFailure(stream(failure)).code, "AUTH_REQUIRED");
});

test("terminal error and failed events fail for single JSON and JSONL", () => {
  for (const [format, encode] of Object.entries(formats)) {
    for (const type of ["error", "failed"]) {
      const failure = captureFailure(encode({ type, message: `${type} from CLI` }));
      assert.equal(failure.code, "CLI_EXIT_NONZERO", `${format} ${type}`);
      assert.equal(failure.retryable, false);
    }
  }
});

test("terminal authentication failures map to AUTH_REQUIRED without exposing diagnostics", () => {
  const secret = "sk-abcdefghijklmnop";
  for (const [format, encode] of Object.entries(formats)) {
    const failure = captureFailure(encode({
      type: "failed",
      error: { code: "token_expired", message: `login required: ${secret} token=hidden-value` }
    }));
    assert.equal(failure.code, "AUTH_REQUIRED", format);
    assert.ok(!String(failure.stack).includes(secret));
    assert.ok(!String(failure.stack).includes("hidden-value"));
  }
});

test("delegate returns CLI failures at exit code zero without leaking output", async () => {
  const secret = "sk-abcdefghijklmnop";
  const marker = "sensitive-cli-detail";
  for (const [output, code] of [
    [JSON.stringify({ type: "error", message: `error from CLI: ${marker} ${secret}` }), "CLI_EXIT_NONZERO"],
    [formats.jsonl({ type: "failed", message: `failed from CLI: ${marker} token=hidden-value` }), "CLI_EXIT_NONZERO"],
    [formats.jsonl({ type: "error", message: `invalid api key: ${marker} ${secret}` }), "AUTH_REQUIRED"]
  ]) {
    const service = new StepFunService(loadConfig({
      STEPFUN_LOG_LEVEL: "silent",
      STEPFUN_ALLOWED_ROOTS: candidateRoot
    }), {
      runner: async () => ({ stdout: Buffer.from(output), stderrTruncated: false, exitCode: 0 })
    });
    const result = await service.execute("stepfun_delegate", {
      prompt: "test", cwd: candidateRoot
    }, { requestId: "parser-error" });
    assert.equal(result.status, "error");
    assert.equal(result.result, null);
    assert.equal(result.error.code, code);
    assert.equal(result.meta.exitCode, 0);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(marker));
    assert.ok(!serialized.includes(secret));
    assert.ok(!serialized.includes("hidden-value"));
  }
});

test("real Step streams still recover from intermediate error and failed events", () => {
  for (const type of ["error", "failed"]) {
    const output = stream(
      { type: "agent_start" },
      { type, message: "recoverable intermediate error" },
      { type: "message_end", message: { role: "assistant", content: [
        { type: "text", text: "final " },
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "answer" }
      ] } },
      settled
    );
    assert.equal(delegateText(parseCliOutput(Buffer.from(output))), "final answer");
  }
});

test("assistant failures override partial or diagnostic text even when the agent settles", () => {
  for (const [fields, code] of [
    [{ stopReason: "error", errorMessage: "fatal failure" }, "CLI_EXIT_NONZERO"],
    [{ stopReason: "error" }, "CLI_EXIT_NONZERO"],
    [{ stopReason: "error", content: "diagnostic text" }, "CLI_EXIT_NONZERO"],
    [{ stopReason: "error", errorMessage: "token_expired" }, "AUTH_REQUIRED"]
  ]) {
    const failure = { type: "message_end", message: { role: "assistant", content: [], ...fields } };
    assert.equal(captureFailure(stream(partial, failure, settled)).code, code);
  }
});

test("only generic failures before the selected successful text are recoverable", () => {
  for (const type of ["error", "failed"]) {
    const failure = { type, message: "fatal failure", text: "diagnostic text" };
    for (const events of [[partial, failure, settled], [partial, settled, failure], [failure, settled]]) {
      assert.equal(captureFailure(stream(...events)).code, "CLI_EXIT_NONZERO", type);
    }
    const expired = { type, error: { code: "token_expired" } };
    assert.equal(captureFailure(stream(expired, settled)).code, "AUTH_REQUIRED", type);
  }
});

test("folded Step streams respect the order of retained text, errors, and sequenced controls", () => {
  const answer = { type: "message_end", message: { role: "assistant", content: "answer" } };
  const failure = { type: "failed", message: "late failure" };
  const end = { type: "agent_end", willRetry: false, seq: 9 };
  const late = stream(end, { ...failure, seq: 7 }, { ...answer, seq: 4 });
  assert.equal(captureFailure(late).code, "CLI_EXIT_NONZERO");
  const output = stream({ ...failure, seq: 2 }, { ...answer, seq: 5 }, end);
  assert.equal(delegateText(parseCliOutput(Buffer.from(output))), "answer");
});

test("process folding retains an assistant error separately from its diagnostic text", async () => {
  const failure = {
    type: "message_end",
    message: { role: "assistant", stopReason: "error", errorMessage: "token_expired", content: "diagnostic" }
  };
  const output = stream({ type: "agent_start" }, partial, failure, settled);
  const folded = await runCliProcess({
    command: process.execPath,
    argv: ["-e", `process.stdout.write(${JSON.stringify(output)});`],
    cwd: candidateRoot,
    env: {},
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    maxStderrBytes: 4096,
    foldStepStream: true
  });
  assert.equal(folded.stdout.toString("utf8").trim().split("\n").length, 3);
  assert.equal(captureFailure(folded.stdout).code, "AUTH_REQUIRED");
});

test("statusPayload preserves outer authentication failures when unwrapping ready responses", () => {
  for (const wrapped of [
    { authenticated: false, result: { status: "ready", authenticated: true } },
    { status: "not_ready", data: { status: "ready" } },
    { loggedIn: false, data: { isAuthenticated: true } },
    { reason: "expired", result: { status: "ready" } }
  ]) {
    const payload = statusPayload(parseCliOutput(Buffer.from(JSON.stringify(wrapped))));
    assert.equal(requiresAuth(payload), true, JSON.stringify(wrapped));
  }
});

test("statusPayload still unwraps normal status responses", () => {
  const payload = { status: "ready", provider: "step" };
  for (const key of ["result", "data"]) {
    assert.deepEqual(statusPayload(parseCliOutput(Buffer.from(JSON.stringify({ [key]: payload })))), payload);
  }
});

test("nonzero status error events preserve AUTH_REQUIRED", async () => {
  const failure = new ServiceError("CLI_EXIT_NONZERO", "The StepFun CLI exited unsuccessfully.", {
    details: { exitCode: 1 }
  });
  failure.cliOutput = Buffer.from(JSON.stringify({ type: "error", status: "not_ready" }));
  const service = new StepFunService(loadConfig({ STEPFUN_LOG_LEVEL: "silent" }), {
    runner: async () => { throw failure; }
  });
  const result = await service.execute("stepfun_status", {}, { requestId: "status-auth-error" });
  assert.equal(result.status, "error");
  assert.equal(result.error.code, "AUTH_REQUIRED");
});
