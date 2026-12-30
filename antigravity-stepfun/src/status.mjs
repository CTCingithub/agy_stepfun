import { classifyAuthState, requiresAuth } from "./auth-state.mjs";
import { STATUS_BOOLEAN_FIELDS, STATUS_STRING_FIELDS } from "./contract.mjs";
import { ServiceError } from "./errors.mjs";
import { redactText } from "./parser.mjs";

export { requiresAuth };

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function authRequired() {
  return new ServiceError("AUTH_REQUIRED", "StepFun authentication is required.");
}

export function authCheckFailed(cause) {
  return new ServiceError("AUTH_CHECK_FAILED", "The StepFun authentication check failed.", { cause });
}

export function safeStatus(value) {
  if (!isObject(value)) throw authCheckFailed();
  for (const field of STATUS_BOOLEAN_FIELDS) {
    if (Object.hasOwn(value, field) && typeof value[field] !== "boolean") throw authCheckFailed();
  }
  for (const field of STATUS_STRING_FIELDS) {
    if (!Object.hasOwn(value, field)) continue;
    const fieldValue = value[field];
    if (typeof fieldValue !== "string"
      || fieldValue.trim().length === 0
      || fieldValue.length > 128
      || /[\u0000-\u001f\u007f]/u.test(fieldValue)
      || redactText(fieldValue) !== fieldValue) {
      throw authCheckFailed();
    }
  }
  if (classifyAuthState(value) !== "ready") throw authCheckFailed();

  const result = {};
  for (const field of STATUS_BOOLEAN_FIELDS) {
    if (typeof value[field] === "boolean") result[field] = value[field];
  }
  for (const field of STATUS_STRING_FIELDS) {
    if (typeof value[field] === "string") result[field] = value[field];
  }
  return result;
}
