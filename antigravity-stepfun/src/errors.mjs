import { ERROR_CODES } from "./contract.mjs";

const DEFAULT_MESSAGES = Object.freeze({
  INVALID_ARGUMENT: "Invalid tool arguments.",
  CONFIG_ERROR: "Invalid server configuration.",
  PATH_NOT_ALLOWED: "The requested working directory is not allowed.",
  CLI_NOT_FOUND: "The StepFun CLI executable was not found.",
  CLI_START_FAILED: "The StepFun CLI could not be started.",
  CLI_EXIT_NONZERO: "The StepFun CLI exited unsuccessfully.",
  TIMEOUT: "The StepFun CLI exceeded its deadline.",
  CANCELLED: "The operation was cancelled.",
  OUTPUT_LIMIT_EXCEEDED: "The StepFun CLI output exceeded the configured limit.",
  PROTOCOL_PARSE_ERROR: "The StepFun CLI response could not be parsed unambiguously.",
  AUTH_REQUIRED: "StepFun authentication is required.",
  AUTH_CHECK_FAILED: "The StepFun authentication check failed.",
  INTERNAL_ERROR: "An unexpected internal error occurred."
});

export class ServiceError extends Error {
  constructor(code, message = DEFAULT_MESSAGES[code], options = {}) {
    if (!ERROR_CODES.includes(code)) throw new TypeError(`Unknown error code: ${code}`);
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ServiceError";
    this.code = code;
    this.retryable = options.retryable === true;
    if (options.details !== undefined) this.details = options.details;
  }
}

export function publicError(error) {
  const code = ERROR_CODES.includes(error?.code) ? error.code : "INTERNAL_ERROR";
  const message = code === "INTERNAL_ERROR"
    ? DEFAULT_MESSAGES[code]
    : typeof error?.message === "string" && error.message.length > 0
      ? error.message
      : DEFAULT_MESSAGES[code];
  const value = { code, message, retryable: error?.retryable === true };
  if (code !== "INTERNAL_ERROR" && error?.details !== undefined) value.details = error.details;
  return value;
}

export function isServiceError(error) {
  return error instanceof ServiceError;
}

export function cancelledError(cause) {
  return new ServiceError("CANCELLED", DEFAULT_MESSAGES.CANCELLED, { cause });
}
