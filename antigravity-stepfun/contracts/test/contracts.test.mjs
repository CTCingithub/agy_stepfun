import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTRACT_VERSION,
  DEFAULT_PROTOCOL_VERSION,
  EFFORT_LEVELS,
  ERROR_CODES,
  PROTOCOL,
  PROTOCOL_VERSIONS,
  SCHEMA_VERSION,
  THINKING_LEVELS,
  TOOL_INPUT_SCHEMAS,
  TOOL_NAMES,
  TOOLS,
  validateManifest,
  validateMcpToolResult,
  validateProtocol,
  validateResult,
  validateToolInput,
  validateTools
} from "../index.mjs";

const meta = { durationMs: 1, attempts: 1, exitCode: 0, truncated: false, degradedReason: null };
const success = {
  schemaVersion: SCHEMA_VERSION,
  tool: "stepfun_delegate",
  requestId: "1",
  status: "ok",
  result: { text: "done" },
  error: null,
  meta
};

function mcp(result) {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
    isError: result.status === "error"
  };
}

test("manifest freezes versions, protocol order, tool order and exactly thirteen error codes", () => {
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    contractVersion: CONTRACT_VERSION,
    protocolVersions: [...PROTOCOL_VERSIONS],
    defaultProtocolVersion: DEFAULT_PROTOCOL_VERSION,
    errorCodes: [...ERROR_CODES],
    toolNames: [...TOOL_NAMES]
  };
  assert.ok(validateManifest(manifest));
  assert.equal(CONTRACT_VERSION, "1.3.0");
  assert.equal(SCHEMA_VERSION, "1");
  assert.equal(ERROR_CODES.length, 13);
  assert.equal(new Set(ERROR_CODES).size, 13);
  assert.equal(validateManifest({ ...manifest, errorCodes: [...ERROR_CODES, "OTHER"] }), false);
  assert.equal(validateManifest({ ...manifest, defaultProtocolVersion: "2024-11-05" }), false);
});

test("tool definitions preserve canonical order, descriptions and input schemas", () => {
  assert.ok(validateTools(TOOLS));
  assert.deepEqual(TOOLS.map((tool) => tool.name), ["stepfun_delegate", "stepfun_status"]);
  assert.equal(TOOLS[0].description, "Run a coding task with the StepFun CLI under an explicit tool and approval policy.");
  assert.equal(TOOLS[1].description, "Check StepFun authentication status without refreshing or exposing credentials.");
  assert.equal(TOOLS[0].inputSchema, TOOL_INPUT_SCHEMAS.stepfun_delegate);
  assert.equal(TOOLS[1].inputSchema, TOOL_INPUT_SCHEMAS.stepfun_status);
  assert.equal(validateTools([...TOOLS].reverse()), false);
  assert.equal(validateTools(TOOLS.map((tool) => ({ ...tool, description: "changed" }))), false);
});

test("protocol constants match the stdio initialize contract", () => {
  assert.ok(validateProtocol(PROTOCOL));
  assert.equal(validateProtocol({ ...PROTOCOL, jsonrpc: "1.0" }), false);
  assert.equal(validateProtocol({ ...PROTOCOL, capabilities: { tools: { listChanged: true } } }), false);
});

test("delegate input accepts defaults and rejects malformed or unknown fields", () => {
  assert.ok(validateToolInput("stepfun_delegate", { prompt: "inspect", cwd: "/workspace" }));
  assert.ok(validateToolInput("stepfun_delegate", { prompt: "x", cwd: "/workspace", profile: "full", approvalMode: "allow" }));
  for (const input of [
    { prompt: " ", cwd: "/workspace" },
    { prompt: "x", cwd: "" },
    { prompt: "x", cwd: "/workspace", model: " " },
    { prompt: "x", cwd: "/workspace", profile: "full" },
    { prompt: "x", cwd: "/workspace", profile: "full", approvalMode: "deny" },
    { prompt: "x", cwd: "/workspace", timeoutMs: 999 },
    { prompt: "x", cwd: "/workspace", unknown: true }
  ]) assert.equal(validateToolInput("stepfun_delegate", input), false);
});

test("delegate thinking and effort accept exactly seven levels with no schema default", () => {
  assert.deepEqual(THINKING_LEVELS, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(EFFORT_LEVELS, THINKING_LEVELS);
  assert.equal(Object.hasOwn(TOOL_INPUT_SCHEMAS.stepfun_delegate.properties.thinking, "default"), false);
  assert.equal(Object.hasOwn(TOOL_INPUT_SCHEMAS.stepfun_delegate.properties.effort, "default"), false);
  for (const level of THINKING_LEVELS) {
    assert.ok(validateToolInput("stepfun_delegate", { prompt: "x", cwd: "/workspace", thinking: level }), level);
    assert.ok(validateToolInput("stepfun_delegate", { prompt: "x", cwd: "/workspace", effort: level }), level);
  }
  for (const bad of ["none", "HIGH", "", null, 1]) {
    assert.equal(validateToolInput("stepfun_delegate", { prompt: "x", cwd: "/workspace", thinking: bad }), false);
    assert.equal(validateToolInput("stepfun_delegate", { prompt: "x", cwd: "/workspace", effort: bad }), false);
  }
});

test("status input accepts only an empty object", () => {
  assert.ok(validateToolInput("stepfun_status", {}));
  assert.equal(validateToolInput("stepfun_status", { model: "x" }), false);
  assert.equal(validateToolInput("missing", {}), false);
});

test("unified Result accepts success, degradation and typed errors", () => {
  assert.ok(validateResult(success));
  assert.ok(validateResult({ ...success, status: "degraded", meta: { ...meta, truncated: true, degradedReason: "stderr_truncated" } }));
  const failure = {
    ...success,
    status: "error",
    result: null,
    error: { code: "TIMEOUT", message: "timed out", retryable: false }
  };
  assert.ok(validateResult(failure));
  assert.equal(validateResult({ ...failure, result: { text: "unexpected" } }), false);
  assert.equal(validateResult({ ...failure, error: null }), false);
});

test("Result rejects unknown error codes, missing metadata and tool payload mismatches", () => {
  const failure = {
    ...success,
    status: "error",
    result: null,
    error: { code: "OTHER", message: "bad", retryable: false }
  };
  assert.equal(validateResult(failure), false);
  assert.equal(validateResult({ ...success, meta: { ...meta, extra: true } }), false);
  assert.equal(validateResult({ ...success, tool: "stepfun_status" }), false);
  assert.equal(validateResult({ ...success, status: "degraded" }), false);
});

test("status Result uses the safe-field whitelist", () => {
  const status = { ...success, tool: "stepfun_status", result: { authenticated: true, provider: "step", authType: "oauth" } };
  assert.ok(validateResult(status));
  assert.ok(validateResult({ ...success, tool: "stepfun_status", result: { status: "ready", provider: "step", authType: "oauth" } }));
  assert.ok(validateResult({
    ...success,
    tool: "stepfun_status",
    result: { status: "ready", allowedModels: ["step-3.7-flash", "step-5"], defaultModel: "step-3.7-flash", defaultEffort: "medium" }
  }));
  assert.equal(validateResult({ ...status, result: { ...status.result, email: "hidden@example.test" } }), false);
  assert.equal(validateResult({ ...status, result: { status: "ready", reason: "credentials_not_configured" } }), false);
});

test("MCP result requires structuredContent and an identical text representation", () => {
  assert.ok(validateMcpToolResult(mcp(success)));
  assert.equal(validateMcpToolResult({ ...mcp(success), content: [{ type: "text", text: "{}" }] }), false);
  assert.equal(validateMcpToolResult({ ...mcp(success), isError: true }), false);
  const failure = { ...success, status: "error", result: null, error: { code: "INTERNAL_ERROR", message: "failed", retryable: false } };
  assert.ok(validateMcpToolResult(mcp(failure)));
  assert.equal(validateMcpToolResult({ ...mcp(failure), isError: false }), false);
});

test("all canonical error codes validate", () => {
  for (const code of ERROR_CODES) {
    assert.ok(validateResult({
      ...success,
      status: "error",
      result: null,
      error: { code, message: "failure", retryable: false }
    }), code);
  }
});
