import { STATUS_BOOLEAN_FIELDS } from "./contract.mjs";

const READY_STATUSES = new Set(["ready", "authenticated", "ok", "success", "logged_in", "logged-in"]);
const NOT_READY_STATUSES = new Set([
  "not_ready",
  "unauthenticated",
  "logged_out",
  "logged-out",
  "login_required",
  "auth_required",
  "authentication_required",
  "expired"
]);
const AUTH_REQUIRED_REASONS = new Set([
  ...NOT_READY_STATUSES,
  "credentials_not_configured",
  "not_logged_in",
  "not_authenticated",
  "token_expired"
]);

function matches(value, states) {
  return typeof value === "string" && states.has(value.toLowerCase());
}

export function classifyAuthState(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "unknown";
  if (STATUS_BOOLEAN_FIELDS.some((field) => value[field] === false)
    || matches(value.status, NOT_READY_STATUSES)
    || matches(value.reason, AUTH_REQUIRED_REASONS)) {
    return "required";
  }

  const ready = matches(value.status, READY_STATUSES);
  if (Object.hasOwn(value, "status") && !ready) return "unknown";
  if (ready || STATUS_BOOLEAN_FIELDS.some((field) => value[field] === true)) return "ready";
  return "unknown";
}

export function requiresAuth(value) {
  return classifyAuthState(value) === "required";
}
