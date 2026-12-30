import assert from "node:assert/strict";
import test from "node:test";
import {
  authCheckFailed,
  authRequired,
  requiresAuth,
  safeStatus
} from "../src/status.mjs";

test("shared auth errors preserve MCP codes, messages, and causes", () => {
  const required = authRequired();
  assert.equal(required.code, "AUTH_REQUIRED");
  assert.equal(required.message, "StepFun authentication is required.");

  const cause = new Error("synthetic failure");
  const failed = authCheckFailed(cause);
  assert.equal(failed.code, "AUTH_CHECK_FAILED");
  assert.equal(failed.message, "The StepFun authentication check failed.");
  assert.equal(failed.cause, cause);
});

test("safeStatus keeps only validated MCP status fields", () => {
  for (const status of ["ready", "authenticated", "ok", "success", "logged_in", "logged-in"]) {
    assert.deepEqual(
      safeStatus({ status, provider: "step", authType: "oauth", ignored: "value" }),
      { provider: "step", authType: "oauth", status }
    );
  }
  assert.deepEqual(
    safeStatus({ authenticated: true, loggedIn: true, isAuthenticated: true }),
    { authenticated: true, loggedIn: true, isAuthenticated: true }
  );
  for (const field of ["authenticated", "loggedIn", "isAuthenticated"]) {
    assert.deepEqual(safeStatus({ [field]: true, provider: "step" }), { [field]: true, provider: "step" });
  }
});

test("requiresAuth preserves NOT_READY status, boolean, and reason mappings", () => {
  for (const status of [
    "not_ready", "unauthenticated", "logged_out", "logged-out",
    "login_required", "auth_required", "authentication_required", "expired"
  ]) {
    assert.equal(requiresAuth({ status: status.toUpperCase() }), true, status);
  }
  for (const field of ["authenticated", "loggedIn", "isAuthenticated"]) {
    assert.equal(requiresAuth({ [field]: false }), true, field);
  }
  for (const reason of [
    "credentials_not_configured", "not_logged_in", "token_expired", "expired", "not_ready",
    "unauthenticated", "logged_out", "logged-out", "login_required", "auth_required", "authentication_required"
  ]) {
    assert.equal(requiresAuth({ reason: reason.toUpperCase() }), true, reason);
    assert.equal(requiresAuth({ status: "ready", authenticated: true, reason }), true, reason);
  }
  assert.equal(requiresAuth({ status: "ready", authenticated: true }), false);
  assert.equal(requiresAuth(null), false);
});

test("safeStatus rejects unknown, empty, malformed, and credential-like states", () => {
  const invalid = [
    null,
    [],
    {},
    { unexpected: true },
    { provider: "step" },
    { authType: "oauth" },
    { provider: "step", authType: "oauth" },
    { authenticated: true, loggedIn: false },
    { status: "not_ready", authenticated: true },
    { status: "ready", reason: "expired" },
    { status: "mystery", provider: "step" },
    { status: "mystery", authenticated: true },
    { status: "ready", authenticated: "true" },
    { status: "ready", provider: "" },
    { status: "ready", provider: "step\nforged" },
    { status: "ready", provider: "x".repeat(129) },
    { status: "ready", provider: "Bearer synthetic-secret-value" },
    { status: "ready", authType: "token=synthetic-secret-value" }
  ];
  for (const value of invalid) {
    assert.throws(
      () => safeStatus(value),
      (error) => error.code === "AUTH_CHECK_FAILED"
        && error.message === "The StepFun authentication check failed."
    );
  }
});
