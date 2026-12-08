import { SCHEMA_VERSION } from "./contract.mjs";
import { publicError } from "./errors.mjs";

export function requestIdString(value) {
  return String(value);
}

export function makeMeta({ durationMs = 0, attempts = 0, exitCode = null, truncated = false, degradedReason = null } = {}) {
  return {
    durationMs: Number.isFinite(durationMs) ? Math.max(0, Math.floor(durationMs)) : 0,
    attempts: Number.isFinite(attempts) ? Math.max(0, Math.floor(attempts)) : 0,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    truncated: truncated === true,
    degradedReason: degradedReason === "stderr_truncated" ? "stderr_truncated" : null
  };
}

export function successResult({ tool, requestId, result, meta = makeMeta() }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    tool,
    requestId: requestIdString(requestId),
    status: meta.degradedReason === "stderr_truncated" ? "degraded" : "ok",
    result,
    error: null,
    meta
  };
}

export function errorResult({ tool, requestId, error, meta = makeMeta() }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    tool,
    requestId: requestIdString(requestId),
    status: "error",
    result: null,
    error: publicError(error),
    meta
  };
}

export function toMcpToolResult(result) {
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    structuredContent: result,
    isError: result.status === "error"
  };
}
