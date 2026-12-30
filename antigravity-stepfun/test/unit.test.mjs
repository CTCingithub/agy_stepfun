import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, rename, stat, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { TOOLS } from "../contracts/index.mjs";
import { delegateArgv, resolveModelThinking, statusArgv } from "../src/argv.mjs";
import { buildChildEnv, DEFAULT_MAX_CONCURRENCY, loadConfig, loadEffectiveConfig, MAX_CONCURRENCY_LIMIT } from "../src/config.mjs";
import { delegateText, parseCliOutput, redactText, statusPayload } from "../src/parser.mjs";
import { pathsOverlap, resolveAllowedCwd } from "../src/paths.mjs";
import { makeMeta, successResult, toMcpToolResult } from "../src/result.mjs";
import { runCliProcess } from "../src/process.mjs";
import { createMcpServer } from "../src/server.mjs";
import { StepFunService } from "../src/service.mjs";
import { validateToolArguments } from "../src/validation.mjs";
import { candidateRoot, makeTempDir } from "../test-utils/helpers.mjs";

const baseArgs = { prompt: "implement feature", cwd: candidateRoot };

test("protocol fixture tools/list deeply equals the canonical TOOLS contract", async () => {
  const fixture = await readFile(new URL("../examples/protocol/mcp-session.jsonl", import.meta.url), "utf8");
  const messages = fixture.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  const listed = messages.find((message) => message.id === 2 && message.result?.tools);
  assert.deepEqual(listed.result.tools, TOOLS);
});

test("delegate validation applies defaults and rejects unsafe full profile", () => {
  const config = loadConfig({});
  const input = validateToolArguments("stepfun_delegate", baseArgs, config);
  assert.equal(input.profile, "read-only");
  assert.equal(input.approvalMode, "deny");
  assert.equal(input.timeoutMs, 120000);
  assert.throws(
    () => validateToolArguments("stepfun_delegate", { ...baseArgs, profile: "full" }, config),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  for (const prompt of ["", "   ", "\n\t"]) {
    assert.throws(
      () => validateToolArguments("stepfun_delegate", { ...baseArgs, prompt }, config),
      (error) => error.code === "INVALID_ARGUMENT"
    );
  }
  assert.throws(
    () => validateToolArguments("stepfun_delegate", { ...baseArgs, model: "" }, config),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => validateToolArguments("stepfun_delegate", { ...baseArgs, model: "  " }, config),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  for (const extra of ["extra", "provider", "quota", "routing"]) {
    assert.throws(
      () => validateToolArguments("stepfun_delegate", { ...baseArgs, [extra]: true }, config),
      (error) => error.code === "INVALID_ARGUMENT"
    );
  }
});

test("delegate rejects CLI file references and NULs before spawning", () => {
  for (const args of [
    { prompt: "@notes.md summarize this file" },
    { prompt: '@"a file.md" summarize this file' },
    { prompt: "review\0hidden" },
    { model: "model\0hidden" }
  ]) {
    assert.throws(
      () => validateToolArguments("stepfun_delegate", { ...baseArgs, ...args }, loadConfig({})),
      (error) => error.code === "INVALID_ARGUMENT"
    );
  }
  const literal = validateToolArguments("stepfun_delegate", {
    ...baseArgs, prompt: "Explain the @decorator in example.py"
  }, loadConfig({}));
  assert.equal(delegateArgv(literal).at(-1), "Explain the @decorator in example.py");
});

test("argv matches the required profile and approval policy", () => {
  const readOnlyArgv = delegateArgv({
    prompt: "p",
    cwd: "/work",
    approvalMode: "deny",
    profile: "read-only"
  });
  assert.deepEqual(readOnlyArgv, [
    "-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
    "--non-interactive-approval", "deny", "--non-interactive-denial", "terminate",
    "--tools", "read,grep,find,ls", "--no-session", "--cwd", "/work", "--", "p"
  ]);
  const readOnlyTools = readOnlyArgv[readOnlyArgv.indexOf("--tools") + 1].split(",");
  assert.deepEqual(readOnlyTools, ["read", "grep", "find", "ls"]);
  for (const forbidden of ["edit", "write", "bash", "powershell"]) {
    assert.ok(!readOnlyTools.includes(forbidden));
  }
  assert.deepEqual(delegateArgv({
    prompt: "p",
    cwd: "/work",
    model: "model-x",
    approvalMode: "allow",
    profile: "workspace-write"
  }), [
    "-p", "--provider", "step", "--mode", "json", "--approval-mode", "confirm",
    "--non-interactive-approval", "allow", "--non-interactive-denial", "terminate",
    "--tools", "read,grep,find,ls,edit,write", "--no-session", "--cwd", "/work",
    "--model", "model-x", "--", "p"
  ]);
  assert.ok(delegateArgv({ prompt: "p", cwd: "/work", approvalMode: "allow", profile: "full" })
    .includes("read,grep,find,ls,edit,write,bash,powershell"));
  assert.deepEqual(statusArgv(), ["auth", "check", "--provider", "step", "--json", "--no-refresh"]);
});

test("resolveModelThinking is not applied twice in delegateArgv", () => {
  const config = loadConfig({});
  const validated = validateToolArguments("stepfun_delegate", {
    prompt: "p",
    cwd: candidateRoot,
    model: "foo:high:high",
    thinking: "off"
  }, config);
  assert.equal(validated.model, "foo:high");
  assert.equal(validated.thinking, "off");
  assert.deepEqual(delegateArgv(validated).slice(-6), [
    "--model", "foo:high", "--thinking", "off", "--", "p"
  ]);
  assert.deepEqual(resolveModelThinking("model:high", undefined, "low"), {
    model: "model:high",
    thinking: undefined
  });
});

test("cwd allows descendants, blocks segment-prefix/symlink escapes, and detects path overlap", async (t) => {
  const root = await makeTempDir(t, "paths-");
  const allowed = path.join(root, "allowed");
  const sibling = path.join(root, "allowed-evil");
  const nested = path.join(allowed, "nested");
  await Promise.all([mkdir(nested, { recursive: true }), mkdir(sibling)]);
  await symlink(sibling, path.join(allowed, "escape"), "dir");

  assert.equal(await resolveAllowedCwd(nested, [allowed]), nested);
  await assert.rejects(
    resolveAllowedCwd(sibling, [allowed]),
    (error) => error.code === "PATH_NOT_ALLOWED"
  );
  await assert.rejects(
    resolveAllowedCwd(path.join(allowed, "escape"), [allowed]),
    (error) => error.code === "PATH_NOT_ALLOWED"
  );
  await assert.rejects(
    resolveAllowedCwd(nested, []),
    (error) => error.code === "PATH_NOT_ALLOWED"
  );
  assert.equal(pathsOverlap(allowed, nested), true);
  assert.equal(pathsOverlap(nested, allowed), true);
  assert.equal(pathsOverlap(allowed, sibling), false);
});

test("allowed root symlinks are re-resolved after retargeting", async (t) => {
  const root = await makeTempDir(t, "root-retarget-");
  const first = path.join(root, "first");
  const second = path.join(root, "second");
  const firstCwd = path.join(first, "work");
  const secondCwd = path.join(second, "work");
  const link = path.join(root, "allowed-link");
  await Promise.all([
    mkdir(firstCwd, { recursive: true }),
    mkdir(secondCwd, { recursive: true })
  ]);
  await symlink(first, link, "dir");

  const rootCache = new Map();
  assert.equal(await resolveAllowedCwd(firstCwd, [link], rootCache), firstCwd);
  await unlink(link);
  await symlink(second, link, "dir");
  assert.equal(await resolveAllowedCwd(secondCwd, [link], rootCache), secondCwd);
  await assert.rejects(
    resolveAllowedCwd(firstCwd, [link], rootCache),
    (error) => error.code === "PATH_NOT_ALLOWED"
  );
});

test("parser accepts JSON, JSONL final/result, multi-block arrays, and nested response text", () => {
  assert.deepEqual(delegateText(parseCliOutput(Buffer.from('{"text":"one"}'))), "one");
  assert.deepEqual(
    delegateText(parseCliOutput(Buffer.from('{"type":"progress","message":"work"}\n{"type":"final","result":{"text":"two"}}'))),
    "two"
  );
  assert.deepEqual(delegateText(parseCliOutput(Buffer.from('{"type":"result","result":"three"}'))), "three");
  assert.deepEqual(delegateText(parseCliOutput(Buffer.from('{"response":{"text":"four"}}'))), "four");
  assert.deepEqual(
    delegateText(parseCliOutput(Buffer.from(JSON.stringify({
      content: [{ type: "thinking", thinking: "hidden" }, { type: "text", text: "a" }, { type: "text", text: "b" }]
    })))),
    "ab"
  );
});

test("parser accepts real Step Code CLI JSONL event streams", () => {
  const singleTurn = [
    { type: "session", version: 3, id: "s1" },
    { type: "agent_start" },
    { type: "turn_start" },
    { type: "message_end", message: { role: "user", content: [{ type: "text", text: "user prompt" }] } },
    { type: "message_end", message: { role: "custom", content: "<system-reminder>ctx</system-reminder>" } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "OK" }] } },
    { type: "turn_end" },
    { type: "agent_end", willRetry: false },
    { type: "agent_settled" }
  ].map((item) => JSON.stringify(item)).join("\n");
  assert.equal(delegateText(parseCliOutput(Buffer.from(singleTurn))), "OK");

  const multiTurn = [
    { type: "agent_start" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "toolCall", name: "read" }] } },
    { type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "text", text: "part1-" }, { type: "text", text: "part2" }] } },
    { type: "agent_end", willRetry: false }
  ].map((item) => JSON.stringify(item)).join("\n");
  assert.equal(delegateText(parseCliOutput(Buffer.from(multiTurn))), "part1-part2");

  const incomplete = [
    { type: "agent_start" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }] } },
    { type: "agent_end", willRetry: true }
  ].map((item) => JSON.stringify(item)).join("\n");
  assert.throws(() => parseCliOutput(Buffer.from(incomplete)), (error) => error.code === "PROTOCOL_PARSE_ERROR");
});

test("real Step terminal events take precedence over intermediate generic errors", () => {
  const stream = [
    { type: "agent_start" },
    { type: "error", message: "recoverable intermediate error" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "final answer" }] } },
    { type: "agent_settled" }
  ].map((event) => JSON.stringify(event)).join("\n");
  assert.equal(delegateText(parseCliOutput(Buffer.from(stream))), "final answer");

  const ambiguous = [
    { type: "agent_start" },
    { type: "final", text: "generic final" },
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "step final" }] } },
    { type: "agent_settled" }
  ].map((event) => JSON.stringify(event)).join("\n");
  assert.throws(() => parseCliOutput(Buffer.from(ambiguous)), (error) => error.code === "PROTOCOL_PARSE_ERROR");
});

test("parser rejects unknown output and ambiguous JSONL", () => {
  assert.throws(() => parseCliOutput(Buffer.from("not-json")), (error) => error.code === "PROTOCOL_PARSE_ERROR");
  assert.throws(
    () => delegateText(parseCliOutput(Buffer.from('{"unexpected":true}'))),
    (error) => error.code === "PROTOCOL_PARSE_ERROR"
  );
  assert.throws(
    () => parseCliOutput(Buffer.from('{"type":"progress","message":"a"}\n{"type":"progress","message":"b"}')),
    (error) => error.code === "PROTOCOL_PARSE_ERROR"
  );
  for (const events of [
    [{ type: "final", text: "one" }, { type: "final", text: "two" }],
    [{ type: "result", text: "one" }, { type: "completed", text: "two" }],
    [{ type: "final", text: "one" }, { type: "error", error: { message: "bad" } }]
  ]) {
    const stdout = events.map((event) => JSON.stringify(event)).join("\n");
    assert.throws(() => parseCliOutput(Buffer.from(stdout)), (error) => error.code === "PROTOCOL_PARSE_ERROR");
  }
});

test("redactText and statusPayload handle secrets and wrappers", () => {
  assert.equal(redactText("Bearer abc.def.ghi"), "Bearer [REDACTED]");
  assert.equal(redactText("sk-abcdefghijklmnop"), "[REDACTED]");
  assert.equal(redactText('token="secret-val"'), 'token="[REDACTED]"');
  assert.deepEqual(
    statusPayload(parseCliOutput(Buffer.from('{"result":{"status":"ready","provider":"step"}}'))),
    { status: "ready", provider: "step" }
  );
});

test("status rejects empty/unknown payloads and credential-like safe strings", async () => {
  const serviceFor = (payload) => new StepFunService(loadConfig({ STEPFUN_LOG_LEVEL: "silent" }), {
    runner: async () => ({
      stdout: Buffer.from(JSON.stringify(payload)),
      stderrTruncated: false,
      exitCode: 0
    })
  });

  for (const payload of [
    {},
    { unexpected: true },
    { status: "mystery" },
    { authenticated: true, provider: "Bearer synthetic-secret-value" },
    { status: "ready", authType: "token=synthetic-secret-value" }
  ]) {
    const result = await serviceFor(payload).execute("stepfun_status", {}, { requestId: "status" });
    assert.equal(result.status, "error");
    assert.equal(result.error.code, "AUTH_CHECK_FAILED");
    assert.equal(result.result, null);
    assert.ok(!JSON.stringify(result).includes("synthetic-secret-value"));
  }

  const ready = await serviceFor({ status: "ready" }).execute("stepfun_status", {}, { requestId: "ready" });
  assert.equal(ready.status, "ok");
  assert.deepEqual(ready.result, { status: "ready" });
});

test("Result and MCP envelopes follow the shared contract", () => {
  const result = successResult({ tool: "stepfun_status", requestId: 7, result: { authenticated: true } });
  assert.deepEqual(Object.keys(result), ["schemaVersion", "tool", "requestId", "status", "result", "error", "meta"]);
  assert.equal(result.requestId, "7");
  assert.deepEqual(result.meta, makeMeta());
  const envelope = toMcpToolResult(result);
  assert.equal(envelope.isError, false);
  assert.deepEqual(JSON.parse(envelope.content[0].text), envelope.structuredContent);
});

test("server close is idempotent and waits for cancelled operations", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let sent = "";
  output.on("data", (chunk) => { sent += chunk; });
  const server = createMcpServer({ input, output, endStdout: false });
  input.end();
  await server.close();
  assert.equal(server.close(), server.close());
  assert.equal(sent, "");
});

test("configuration validates limits, STEPFUN_MAX_CONCURRENCY, and buildChildEnv", () => {
  assert.deepEqual(validateToolArguments("stepfun_status", {}, loadConfig({})), {});
  assert.throws(
    () => validateToolArguments("stepfun_status", { extra: true }, loadConfig({})),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  assert.throws(() => loadConfig({ STEPFUN_MAX_OUTPUT_BYTES: "nope" }), (error) => error.code === "CONFIG_ERROR");

  assert.equal(loadConfig({}).maxConcurrency, DEFAULT_MAX_CONCURRENCY);
  assert.equal(loadConfig({ STEPFUN_MAX_CONCURRENCY: "" }).maxConcurrency, DEFAULT_MAX_CONCURRENCY);
  assert.equal(loadConfig({ STEPFUN_MAX_CONCURRENCY: String(MAX_CONCURRENCY_LIMIT) }).maxConcurrency, MAX_CONCURRENCY_LIMIT);
  for (const invalid of ["0", "-1", "21", "abc", "1.5"]) {
    assert.throws(
      () => loadConfig({ STEPFUN_MAX_CONCURRENCY: invalid }),
      (error) => error.code === "CONFIG_ERROR"
    );
  }

  const prodEnv = buildChildEnv({
    HOME: "/home/user",
    XDG_CONFIG_HOME: "/home/user/.config",
    HTTPS_PROXY: "http://proxy.local:8080",
    NO_PROXY: "localhost,127.0.0.1",
    STEP_CODING_AGENT_DIR: "/home/user/.stepcode/agent",
    STEPFUN_DEFAULT_MODEL: "step-5",
    STEPFUN_CANDIDATE_ID: "root",
    FAKE_MODE: "should-not-leak",
    PROBE_SCENARIO: "should-not-leak",
    API_KEY: "secret",
    STEPFUN_SECRET_TOKEN: "secret"
  });
  assert.equal(prodEnv.XDG_CONFIG_HOME, "/home/user/.config");
  assert.equal(prodEnv.HTTPS_PROXY, "http://proxy.local:8080");
  assert.equal(prodEnv.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(prodEnv.STEP_CODING_AGENT_DIR, "/home/user/.stepcode/agent");
  assert.equal(prodEnv.STEPFUN_DEFAULT_MODEL, "step-5");
  assert.equal(prodEnv.STEPFUN_CANDIDATE_ID, undefined);
  assert.equal(prodEnv.FAKE_MODE, undefined);
  assert.equal(prodEnv.PROBE_SCENARIO, undefined);
  assert.equal(prodEnv.API_KEY, undefined);
  assert.equal(prodEnv.STEPFUN_SECRET_TOKEN, undefined);

  const testEnv = buildChildEnv({
    STEPFUN_STEP_BIN: "/tmp/fake-step",
    FAKE_MODE: "json"
  });
  assert.equal(testEnv.FAKE_MODE, "json");
});

test("settings reject malformed known values instead of silently enabling defaults", async (t) => {
  const dir = await makeTempDir(t, "settings-types-");
  const file = path.join(dir, "settings.json");
  await writeFile(file, JSON.stringify({ STEPFUN_AUTO_ALLOW_WORKSPACE: false }));
  assert.throws(
    () => loadEffectiveConfig({ STEPFUN_SETTINGS_FILE: file }),
    (error) => error.code === "CONFIG_ERROR"
  );
});

test("settings hot reload notices same-size atomic replacements with preserved mtime", async (t) => {
  const dir = await makeTempDir(t, "settings-signature-");
  const env = { STEPFUN_STATE_DIR: dir };
  const file = path.join(dir, "settings.json");
  const replacement = path.join(dir, "replacement.json");
  await writeFile(file, JSON.stringify({ STEPFUN_DEFAULT_MODEL: "one" }));
  const time = new Date("2026-01-01T00:00:00Z");
  await utimes(file, time, time);
  const initial = loadEffectiveConfig(env);
  const previous = await stat(file);
  await writeFile(replacement, JSON.stringify({ STEPFUN_DEFAULT_MODEL: "two" }));
  await utimes(replacement, time, time);
  await rename(replacement, file);
  const current = await stat(file);
  assert.equal(current.size, previous.size);
  assert.equal(current.mtimeMs, previous.mtimeMs);
  const updated = loadEffectiveConfig(env);
  assert.equal(updated.config.defaultModel, "two");
  assert.notEqual(updated.signature, initial.signature);
});

test("resolveAllowedCwd continues past invalid roots if a later valid root matches", async (t) => {
  const root = await makeTempDir(t, "multi-root-");
  const validRoot = path.join(root, "valid");
  const child = path.join(validRoot, "project");
  const missingRoot = path.join(root, "missing-root");
  await mkdir(child, { recursive: true });

  assert.equal(await resolveAllowedCwd(child, [missingRoot, validRoot]), child);
  await assert.rejects(
    resolveAllowedCwd(child, [missingRoot]),
    (error) => error.code === "CONFIG_ERROR"
  );
});

test("runCliProcess decodes split multi-byte UTF-8 chunks cleanly for onStdoutLine", async (t) => {
  const lines = [];
  const chinese = "中文进度测试";
  const script = [
    `const buf = Buffer.from(${JSON.stringify(JSON.stringify({ type: "agent_start", note: chinese }) + "\n")});`,
    "process.stdout.write(buf.subarray(0, 26));",
    "setTimeout(() => { process.stdout.write(buf.subarray(26)); }, 20);"
  ].join(" ");

  const res = await runCliProcess({
    command: process.execPath,
    argv: ["-e", script],
    cwd: candidateRoot,
    env: {},
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    maxStderrBytes: 4096,
    foldStepStream: true,
    onStdoutLine: (line) => lines.push(line)
  });
  assert.equal(res.exitCode, 0);
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).note, chinese);
});
