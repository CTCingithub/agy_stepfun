import { ServiceError } from "./errors.mjs";

const TERMINAL_TYPES = new Set(["final", "result", "complete", "completed", "done", "error", "failed"]);
const TEXT_KEYS = ["text", "message", "content", "output", "result", "response"];
const SKIP_BLOCK_TYPES = new Set(["thinking", "toolCall", "toolResult", "tool_use", "tool_result"]);
export const AUTH_REQUIRED_TEXT_PATTERN = /(?:not authenticated|login required|credentials_not_configured|token expired|unauthenticated|unauthorized|invalid api key|auth_required)/iu;

function protocolError(message = "The StepFun CLI response could not be parsed unambiguously.") {
  return new ServiceError("PROTOCOL_PARSE_ERROR", message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractText(value, seen = new Set()) {
  if (typeof value === "string") return { found: true, text: value };
  if (value === null || typeof value !== "object" || seen.has(value)) return { found: false };
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (const item of value) {
        if (isObject(item) && SKIP_BLOCK_TYPES.has(item.type)) continue;
        const extracted = extractText(item, seen);
        if (extracted.found) parts.push(extracted.text);
      }
      return parts.length > 0 ? { found: true, text: parts.join("") } : { found: false };
    }
    if (SKIP_BLOCK_TYPES.has(value.type)) return { found: false };
    for (const key of TEXT_KEYS) {
      if (!Object.hasOwn(value, key)) continue;
      const extracted = extractText(value[key], seen);
      if (extracted.found) return extracted;
    }
    return { found: false };
  } finally {
    seen.delete(value);
  }
}

export function hasAssistantText(message) {
  return isObject(message) && extractText(message).found;
}

export function parseCliOutput(output) {
  const source = output.toString("utf8");
  if (source.trim().length === 0) throw protocolError("The StepFun CLI returned empty output.");

  try {
    const value = JSON.parse(source);
    if (!isObject(value)) throw protocolError("The StepFun CLI response must be a JSON object.");
    return { value, terminal: false };
  } catch (error) {
    if (error instanceof ServiceError) throw error;
  }

  const lines = source.split(/\r?\n/u).filter((line) => line.trim().length > 0);
  if (lines.length === 0) throw protocolError();
  const values = [];
  for (const line of lines) {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      throw protocolError();
    }
    if (!isObject(value)) throw protocolError("The StepFun CLI response must contain JSON objects.");
    values.push(value);
  }

  // Real Step Code streams are authoritative when they reach a terminal event.
  // Generic error/failed events may be intermediate and must not preempt agent_settled.
  const completed = values.some(
    (value) => value.type === "agent_settled" || (value.type === "agent_end" && value.willRetry !== true)
  );
  if (completed) {
    const conflicting = values.filter(
      (value) => TERMINAL_TYPES.has(value.type) && value.type !== "error" && value.type !== "failed"
    );
    if (conflicting.length > 0) throw protocolError();

    const assistantMessages = values.filter(
      (value) => value.type === "message_end" && isObject(value.message) && value.message.role === "assistant"
    );
    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      const message = assistantMessages[index].message;
      if (extractText(message).found) {
        return { value: message, terminal: true };
      }
    }
    for (let index = assistantMessages.length - 1; index >= 0; index -= 1) {
      const message = assistantMessages[index].message;
      if (typeof message.errorMessage === "string" && AUTH_REQUIRED_TEXT_PATTERN.test(message.errorMessage)) {
        throw new ServiceError("AUTH_REQUIRED", "StepFun authentication is required.");
      }
    }
    throw protocolError();
  }

  const terminals = values.filter((value) => typeof value.type === "string" && TERMINAL_TYPES.has(value.type));
  if (terminals.length > 1) throw protocolError();
  if (terminals.length === 1) return { value: terminals[0], terminal: true };
  throw protocolError();
}

export function delegateText(parsed) {
  const extracted = extractText(parsed.value);
  if (!extracted.found) throw protocolError("The StepFun CLI response did not contain text.");
  return redactText(extracted.text);
}

export function statusPayload(parsed) {
  let value = parsed.value;
  if (!isObject(value)) throw protocolError();
  if (isObject(value.result)) value = value.result;
  else if (isObject(value.data)) value = value.data;
  return value;
}

export function redactText(text) {
  return text
    .replace(/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/giu, "$1 [REDACTED]")
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]")
    .replace(
      /("?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|client[_-]?secret)"?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;]+)/giu,
      (_match, prefix, value) => {
        const quote = value.startsWith('"') ? '"' : value.startsWith("'") ? "'" : "";
        return `${prefix}${quote}[REDACTED]${quote}`;
      }
    );
}
