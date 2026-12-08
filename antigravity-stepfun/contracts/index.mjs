import { validate } from "./validator.mjs";

export const CONTRACT_VERSION = "1.3.0";
export const SCHEMA_VERSION = "1";
export const PROTOCOL_VERSIONS = Object.freeze(["2024-11-05", "2025-03-26", "2025-06-18"]);
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
export const ERROR_CODES = Object.freeze([
  "INVALID_ARGUMENT",
  "CONFIG_ERROR",
  "PATH_NOT_ALLOWED",
  "CLI_NOT_FOUND",
  "CLI_START_FAILED",
  "CLI_EXIT_NONZERO",
  "TIMEOUT",
  "CANCELLED",
  "OUTPUT_LIMIT_EXCEEDED",
  "PROTOCOL_PARSE_ERROR",
  "AUTH_REQUIRED",
  "AUTH_CHECK_FAILED",
  "INTERNAL_ERROR"
]);
export const TOOL_NAMES = Object.freeze(["stepfun_delegate", "stepfun_status"]);
export const THINKING_LEVELS = Object.freeze(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
export const EFFORT_LEVELS = THINKING_LEVELS;

export const PROTOCOL = deepFreeze({
  jsonrpc: "2.0",
  transport: "stdio",
  framing: "newline-delimited-json",
  protocolVersions: PROTOCOL_VERSIONS,
  defaultProtocolVersion: DEFAULT_PROTOCOL_VERSION,
  serverInfo: { name: "antigravity-stepfun", version: "0.1.0" },
  capabilities: { tools: { listChanged: false } }
});

export const TOOL_INPUT_SCHEMAS = deepFreeze({
  stepfun_delegate: {
    type: "object",
    additionalProperties: false,
    required: ["prompt", "cwd"],
    properties: {
      prompt: { type: "string", minLength: 1, maxLength: 32000, pattern: "\\S", description: "Coding task to delegate." },
      cwd: { type: "string", minLength: 1, description: "Absolute directory in STEPFUN_ALLOWED_ROOTS." },
      model: { type: "string", minLength: 1, pattern: "\\S", description: "Optional model name (supports :level suffix)." },
      effort: { type: "string", enum: [...THINKING_LEVELS], description: "Reasoning effort (alias: thinking)." },
      thinking: { type: "string", enum: [...THINKING_LEVELS], description: "Alias for effort." },
      profile: { type: "string", enum: ["read-only", "workspace-write", "full"], default: "read-only" },
      approvalMode: { type: "string", enum: ["deny", "allow"], default: "deny" },
      timeoutMs: { type: "integer", minimum: 1000, maximum: 600000, default: 120000 }
    },
    allOf: [
      {
        if: { properties: { profile: { const: "full" } }, required: ["profile"] },
        then: { properties: { approvalMode: { const: "allow" } }, required: ["approvalMode"] }
      }
    ]
  },
  stepfun_status: { type: "object", additionalProperties: false, properties: {} }
});

export const TOOLS = deepFreeze([
  {
    name: "stepfun_delegate",
    description: "Run a coding task with the StepFun CLI under an explicit tool and approval policy.",
    inputSchema: TOOL_INPUT_SCHEMAS.stepfun_delegate
  },
  {
    name: "stepfun_status",
    description: "Check StepFun authentication status without refreshing or exposing credentials.",
    inputSchema: TOOL_INPUT_SCHEMAS.stepfun_status
  }
]);

export function validateManifest(value) {
  return validate("manifest.schema.json", value);
}

export function validateProtocol(value) {
  return validate("protocol.schema.json", value);
}

export function validateTools(value) {
  return validate("tools.schema.json", value);
}

export function validateToolInput(tool, value) {
  if (!TOOL_NAMES.includes(tool)) return false;
  return validate(TOOL_INPUT_SCHEMAS[tool], value);
}

export function validateResult(value) {
  return validate("result.schema.json", value);
}

export function validateMcpToolResult(value) {
  const valid = validate("mcp-tool-result.schema.json", value);
  if (!valid || !Object.hasOwn(value, "content") || !Object.hasOwn(value, "structuredContent")) return false;
  try {
    return deepEqual(JSON.parse(value.content[0].text), value.structuredContent);
  } catch {
    return false;
  }
}

export function deepEqual(left, right) {
  if (JSON.stringify(left) === JSON.stringify(right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]));
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}
