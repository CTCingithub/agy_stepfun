import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { runCliProcess } from "../src/process.mjs";
import { StepFunService } from "../src/service.mjs";
import { candidateRoot } from "../test-utils/helpers.mjs";

const start = { type: "agent_start" };
const settled = { type: "agent_settled" };
const partial = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } };

function streamingService(events, exitCode = 0, env = {}) {
  const output = events.map((event) => typeof event === "string" ? event : JSON.stringify(event)).join("\n");
  return new StepFunService(loadConfig({ STEPFUN_ALLOWED_ROOTS: candidateRoot, STEPFUN_LOG_LEVEL: "silent", ...env }), {
    runner: (options) => runCliProcess({
      ...options,
      command: process.execPath,
      argv: ["-e", `process.stdout.write(${JSON.stringify(output)}); process.exitCode = ${exitCode};`],
      env: {}
    })
  });
}

function execute(service) {
  return service.execute("stepfun_delegate", { prompt: "test", cwd: candidateRoot }, { requestId: "stream" });
}

test("a real CLI emitting 6000 nested arrays returns a safe error and the service stays usable", async () => {
  const nested = `${"[".repeat(6000)}"hidden"${"]".repeat(6000)}`;
  const answer = `{"type":"message_end","message":{"role":"assistant","content":["partial",${nested}]}}`;
  const result = await execute(streamingService([{ type: "session" }, answer, settled]));
  assert.equal(result.status, "error");
  assert.equal(result.error.code, "PROTOCOL_PARSE_ERROR");
  assert.equal(result.result, null);
  assert.doesNotMatch(JSON.stringify(result), /partial|hidden/u);

  const next = await execute(streamingService([start, partial, settled]));
  assert.equal(next.result.text, "partial");
});

test("unexpected stdout parsing exceptions terminate the child and hide diagnostics", async (t) => {
  const parse = JSON.parse;
  t.mock.method(JSON, "parse", (line) => {
    const event = parse(line);
    if (event?.type === "message_end") {
      Object.defineProperty(event.message, "content", {
        get() { throw new RangeError("private parser diagnostic"); }
      });
    }
    return event;
  });

  for (const ending of ["\n", ""]) {
    const output = `${JSON.stringify(start)}\n${JSON.stringify(partial)}${ending}`;
    const script = `process.stdout.write(${JSON.stringify(output)});`;
    let closed = false;
    await assert.rejects(runCliProcess({
      command: process.execPath,
      argv: ["-e", ending ? `${script} setTimeout(() => {}, 1000);` : script],
      cwd: candidateRoot,
      env: {},
      timeoutMs: 3000,
      maxOutputBytes: 4096,
      maxStderrBytes: 4096,
      foldStepStream: true,
      spawnImpl(...args) {
        const child = spawn(...args);
        child.once("close", () => { closed = true; });
        return child;
      }
    }), (error) => {
      assert.equal(error.code, "PROTOCOL_PARSE_ERROR");
      assert.doesNotMatch(error.stack, /RangeError|private parser diagnostic/u);
      return true;
    });
    assert.equal(closed, true);
  }
});

test("stream folding cannot hide a final failure behind earlier assistant text", async () => {
  for (const [events, code] of [
    [[start, partial, { type: "error", message: "fatal" }, settled], "CLI_EXIT_NONZERO"],
    [[start, partial, settled, { type: "failed", message: "fatal" }], "CLI_EXIT_NONZERO"],
    [[start, partial, { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "fatal" } }, settled], "CLI_EXIT_NONZERO"],
    [[start, { type: "failed", message: "token_expired" }, settled], "AUTH_REQUIRED"]
  ]) {
    for (const exitCode of [0, 1]) {
      const result = await execute(streamingService(events, exitCode));
      assert.equal(result.status, "error");
      assert.equal(result.error.code, code);
      assert.equal(result.meta.exitCode, exitCode);
      assert.equal(JSON.stringify(result).includes("fatal"), false);
    }
  }
});

test("Step settled failures take precedence over retained assistant output", async () => {
  const failure = { kind: "guard_stop", reason: "repeated_tool_calls", message: "private guard diagnostic" };
  const events = [start, partial, { type: "task_stop", reason: failure.reason }, { ...settled, failure }];
  for (const exitCode of [0, 1]) {
    const result = await execute(streamingService(events, exitCode));
    assert.equal(result.status, "error");
    assert.equal(result.error.code, "CLI_EXIT_NONZERO");
    assert.equal(result.result, null);
    assert.doesNotMatch(JSON.stringify(result), /private guard diagnostic|partial/);
  }
  const result = await execute(streamingService([
    start, partial, { ...settled, failure: { kind: "auth", message: "token_expired" } }
  ]));
  assert.equal(result.error.code, "AUTH_REQUIRED");
});

test("raw stream and retained output budgets are independent", async () => {
  const events = [start];
  for (let index = 0; index < 12; index += 1) {
    events.push({ type: "tool_execution_update", partialResult: "x".repeat(1024) });
  }
  events.push({ type: "message_end", message: { role: "assistant", content: "done" } }, settled);
  const limits = { STEPFUN_MAX_OUTPUT_BYTES: "512" };
  const small = await execute(streamingService(events, 0, { ...limits, STEPFUN_MAX_RAW_STREAM_BYTES: "4096" }));
  assert.equal(small.error.code, "OUTPUT_LIMIT_EXCEEDED");
  const large = await execute(streamingService(events, 0, { ...limits, STEPFUN_MAX_RAW_STREAM_BYTES: "32768" }));
  assert.equal(large.status, "ok");
  assert.equal(large.result.text, "done");
  assert.throws(() => loadConfig({ ...limits, STEPFUN_MAX_RAW_STREAM_BYTES: "511" }), { code: "CONFIG_ERROR" });
});

test("stream folding keeps a successful answer after a recovered intermediate error", async () => {
  const final = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "recovered" }] } };
  const result = await execute(streamingService([start, partial, { type: "error", message: "retry" }, final, settled]));
  assert.equal(result.status, "ok");
  assert.equal(result.result.text, "recovered");
});

test("stream folding preserves valid answer when a trailing assistant message follows completion", async () => {
  const realAnswer = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "real answer" }] } };
  const trailing = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "post-end note" }] } };
  const result = await execute(streamingService([start, realAnswer, { type: "agent_end" }, trailing]));
  assert.equal(result.status, "ok");
  assert.equal(result.result.text, "real answer");
});

test("onStdoutLine is not duplicated for pre-stream lines when folding activates", async () => {
  const seen = [];
  const line1 = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "early" }] } });
  const line2 = JSON.stringify(start);
  const line3 = JSON.stringify(settled);
  const script = `process.stdout.write(${JSON.stringify(`${line1}\n`)}); setTimeout(() => process.stdout.write(${JSON.stringify(`${line2}\n${line3}\n`)}), 25);`;
  await runCliProcess({
    command: process.execPath,
    argv: ["-e", script],
    cwd: candidateRoot,
    env: {},
    timeoutMs: 3000,
    maxOutputBytes: 4096,
    maxStderrBytes: 4096,
    foldStepStream: true,
    onStdoutLine: (line) => seen.push(JSON.parse(line).type)
  });
  assert.deepEqual(seen, ["message_end", "agent_start", "agent_settled"]);
});
