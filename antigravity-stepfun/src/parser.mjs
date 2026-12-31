import { requiresAuth } from "./auth-state.mjs";
import { ServiceError } from "./errors.mjs";

const TERMINAL_TYPES = new Set(["final", "result", "complete", "completed", "done", "error", "failed"]);
const CLI_FAILURE_TYPES = new Set(["error", "failed"]);
const TEXT_KEYS = ["text", "message", "content", "output", "result", "response"];
const SKIP_BLOCK_TYPES = new Set(["thinking", "toolCall", "toolResult", "tool_use", "tool_result"]);
const MAX_CONTENT_DEPTH = 100;
export const AUTH_REQUIRED_TEXT_PATTERN = /(?:not[ _-](?:authenticated|logged[ _-]in|ready)|logged[ _-]out|login[ _-]required|credentials_not_configured|token[ _-]expired|unauthenticated|unauthorized|invalid[ _]api[ _]key|auth[ _-]required|authentication[ _-]required)/iu;

function protocolError(message = "The StepFun CLI response could not be parsed unambiguously.") {
  return new ServiceError("PROTOCOL_PARSE_ERROR", message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isAssistantEnd(value) {
  return value.type === "message_end" && isObject(value.message) && value.message.role === "assistant";
}

function isAssistantFailure(message) {
  return isObject(message) && (message.stopReason === "error" || typeof message.errorMessage === "string");
}

function isSettledFailure(event) {
  return event.type === "agent_settled" && isObject(event.failure);
}

function containsAuthRequired(value, seen = new Set(), depth = 0) {
  if (typeof value === "string") return AUTH_REQUIRED_TEXT_PATTERN.test(value);
  if (value === null || typeof value !== "object" || seen.has(value)) return false;
  if (depth > MAX_CONTENT_DEPTH) throw protocolError();
  seen.add(value);
  try {
    return requiresAuth(value) || Object.values(value).some((item) => containsAuthRequired(item, seen, depth + 1));
  } finally {
    seen.delete(value);
  }
}

function rejectCliFailure(value) {
  if (!CLI_FAILURE_TYPES.has(value.type) && !isSettledFailure(value)
    && !(isAssistantEnd(value) && isAssistantFailure(value.message))) return;
  if (containsAuthRequired(value)) {
    throw new ServiceError("AUTH_REQUIRED", "StepFun authentication is required.");
  }
  throw new ServiceError("CLI_EXIT_NONZERO", "The StepFun CLI reported a failure.");
}

function extractText(value, seen = new Set(), depth = 0) {
  if (typeof value === "string") return { found: true, text: value };
  if (value === null || typeof value !== "object" || seen.has(value)) return { found: false };
  if (depth > MAX_CONTENT_DEPTH) throw protocolError();
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (const item of value) {
        if (isObject(item) && SKIP_BLOCK_TYPES.has(item.type)) continue;
        const extracted = extractText(item, seen, depth + 1);
        if (extracted.found) parts.push(extracted.text);
      }
      return parts.length > 0 ? { found: true, text: parts.join("") } : { found: false };
    }
    if (SKIP_BLOCK_TYPES.has(value.type)) return { found: false };
    let firstMatch = null;
    for (const key of TEXT_KEYS) {
      if (!Object.hasOwn(value, key)) continue;
      // Validate later fields for excessive nesting without changing key precedence.
      const extracted = extractText(value[key], seen, depth + 1);
      if (extracted.found && !firstMatch) firstMatch = extracted;
    }
    return firstMatch ?? { found: false };
  } finally {
    seen.delete(value);
  }
}

export function hasAssistantText(message) {
  return isObject(message) && !isAssistantFailure(message) && extractText(message).found;
}

function isStepCompletion(value) {
  return value.type === "agent_settled" || (value.type === "agent_end" && value.willRetry !== true);
}

function parseStepStream(values) {
  if (values.some((value) => TERMINAL_TYPES.has(value.type) && !CLI_FAILURE_TYPES.has(value.type))) {
    throw protocolError();
  }

  let completed = false;
  let answer = null;
  let pendingFailure = null;
  for (const event of values) {
    if (isSettledFailure(event)) {
      completed = true;
      pendingFailure = event;
    } else if (isStepCompletion(event)) {
      completed = true;
    } else if (CLI_FAILURE_TYPES.has(event.type)) {
      pendingFailure = event;
    } else if (isAssistantEnd(event)) {
      rejectCliFailure(event);
      // Only a later successful answer can supersede a generic intermediate failure.
      if (!completed && extractText(event.message).found) {
        answer = event.message;
        pendingFailure = null;
      }
    }
  }
  if (pendingFailure) rejectCliFailure(pendingFailure);
  if (!answer) throw protocolError();
  return { value: answer, terminal: true };
}

export function parseCliOutput(output) {
  const source = output.toString("utf8");
  if (source.trim().length === 0) throw protocolError("The StepFun CLI returned empty output.");

  try {
    const value = JSON.parse(source);
    if (!isObject(value)) throw protocolError("The StepFun CLI response must be a JSON object.");
    rejectCliFailure(value);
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

  if (values.some(isStepCompletion)) {
    // Folded output is normally already ordered; honor seq when it survives on every line.
    if (values.every((value) => Number.isSafeInteger(value.seq))) {
      values.sort((left, right) => left.seq - right.seq);
    }
    return parseStepStream(values);
  }

  const terminals = values.filter((value) => typeof value.type === "string" && TERMINAL_TYPES.has(value.type));
  if (terminals.length > 1) throw protocolError();
  if (terminals.length === 1) {
    rejectCliFailure(terminals[0]);
    return { value: terminals[0], terminal: true };
  }
  throw protocolError();
}

export function delegateText(parsed) {
  rejectCliFailure(parsed.value);
  const extracted = extractText(parsed.value);
  if (!extracted.found) throw protocolError("The StepFun CLI response did not contain text.");
  return redactText(extracted.text);
}

export function statusPayload(parsed) {
  const outer = parsed.value;
  if (!isObject(outer)) throw protocolError();
  const payload = isObject(outer.result) ? outer.result : isObject(outer.data) ? outer.data : outer;
  if (payload === outer) return outer;

  // Negative wrapper signals take precedence over conflicting fields in the payload.
  const negatives = Object.entries(outer).filter(([key, value]) => requiresAuth({ [key]: value }));
  return negatives.length > 0 ? { ...payload, ...Object.fromEntries(negatives) } : payload;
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
