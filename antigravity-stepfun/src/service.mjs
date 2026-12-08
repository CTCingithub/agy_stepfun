import { buildChildEnv } from "./config.mjs";
import { STATUS_BOOLEAN_FIELDS, STATUS_STRING_FIELDS } from "./contract.mjs";
import { ServiceError, cancelledError } from "./errors.mjs";
import { delegateArgv, statusArgv } from "./argv.mjs";
import { delegateText, parseCliOutput, redactText, statusPayload } from "./parser.mjs";
import { pathsOverlap, resolveAllowedCwd } from "./paths.mjs";
import { runCliProcess } from "./process.mjs";
import { errorResult, makeMeta, successResult } from "./result.mjs";
import { isObject, validateToolArguments } from "./validation.mjs";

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

const READY_STATUSES = new Set(["ready", "authenticated", "ok", "success", "logged_in", "logged-in"]);

const AUTH_REQUIRED_REASONS = new Set([
  "credentials_not_configured",
  "not_logged_in",
  "token_expired",
  "unauthenticated",
  "auth_required"
]);

const SAFE_PROGRESS_EVENTS = new Set([
  "agent_start",
  "turn_start",
  "message_end",
  "turn_end",
  "agent_end",
  "agent_settled"
]);

function authRequired() {
  return new ServiceError("AUTH_REQUIRED", "StepFun authentication is required.");
}

function authCheckFailed(cause) {
  return new ServiceError("AUTH_CHECK_FAILED", "The StepFun authentication check failed.", { cause });
}

function timeoutError() {
  return new ServiceError("TIMEOUT", "The StepFun CLI exceeded its deadline.");
}

function safeStatus(value) {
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
  if (typeof value.status === "string") {
    const normalized = value.status.toLowerCase();
    if (!READY_STATUSES.has(normalized) && !NOT_READY_STATUSES.has(normalized)) throw authCheckFailed();
  }

  const result = {};
  for (const field of STATUS_BOOLEAN_FIELDS) {
    if (typeof value[field] === "boolean") result[field] = value[field];
  }
  for (const field of STATUS_STRING_FIELDS) {
    if (typeof value[field] === "string") result[field] = value[field];
  }
  if (Object.keys(result).length === 0) throw authCheckFailed();
  return result;
}

function requiresAuth(value) {
  if (!isObject(value)) return false;
  if (STATUS_BOOLEAN_FIELDS.some((field) => value[field] === false)) return true;
  if (typeof value.status === "string" && NOT_READY_STATUSES.has(value.status.toLowerCase())) return true;
  if (typeof value.reason === "string" && AUTH_REQUIRED_REASONS.has(value.reason.toLowerCase())) return true;
  return false;
}

function awaitWithSignalAndDeadline(promise, signal, deadlineMs, now, onCancelOrTimeout) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      onCancelOrTimeout?.();
      reject(error);
    };

    const onAbort = () => fail(cancelledError());

    if (signal?.aborted) {
      onAbort();
      return;
    }

    const remaining = deadlineMs - now();
    if (remaining <= 0) {
      fail(timeoutError());
      return;
    }

    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => fail(timeoutError()), remaining);
    timer.unref?.();

    promise.then(
      () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      }
    );
  });
}

export class StepFunService {
  constructor(config, {
    env = process.env,
    configError = null,
    runner = runCliProcess,
    childEnvOverrides = {},
    now = Date.now,
    progressHeartbeatMs = 10_000
  } = {}) {
    this.config = config;
    this.configError = configError;
    this.runner = runner;
    this.baseEnv = env;
    this.childEnvOverrides = childEnvOverrides;
    this.childEnv = buildChildEnv(env, childEnvOverrides);
    this.now = now;
    this.progressHeartbeatMs = progressHeartbeatMs;
    this.writeLockEntries = [];
    this.activeDelegates = 0;
    this.delegateQueue = [];
  }

  updateConfig(config, configError = null, mergedEnv = null) {
    this.config = config;
    this.configError = configError;
    if (mergedEnv) {
      this.baseEnv = mergedEnv;
      this.childEnv = buildChildEnv(mergedEnv, this.childEnvOverrides);
    }
    if (!configError && config && this.delegateQueue.length > 0) {
      while (this.activeDelegates < config.maxConcurrency && this.delegateQueue.length > 0) {
        const next = this.delegateQueue.shift();
        if (next.cancelled) continue;
        this.activeDelegates += 1;
        next.grant();
      }
    }
  }

  async execute(tool, args, { requestId, signal, onProgress } = {}) {
    const startedAt = this.now();
    let attempts = 0;
    let exitCode = null;
    let releaseWriteLock = null;
    let releaseDelegateSlot = null;
    let heartbeatTimer = null;
    let progressStep = 0;

    const emitProgress = (message) => {
      if (tool !== "stepfun_delegate" || typeof onProgress !== "function") return;
      progressStep += 1;
      try {
        onProgress({ progress: progressStep, message });
      } catch {
        // Progress emission must never break tool execution.
      }
    };

    try {
      if (this.configError) throw this.configError;
      const config = this.config;
      const input = validateToolArguments(tool, args, config);
      let cwd = process.cwd();
      let timeoutMs = config.defaultTimeoutMs;
      let onStdoutLine;

      if (tool === "stepfun_delegate") {
        const deadlineMs = startedAt + input.timeoutMs;
        cwd = await resolveAllowedCwd(input.cwd, config.allowedRoots);

        const needsWriteLock = input.profile !== "read-only";
        const wouldWaitSlot = this.activeDelegates >= config.maxConcurrency;
        const wouldWaitWrite = needsWriteLock && this.writeLockEntries.some((entry) => pathsOverlap(entry.cwd, cwd));
        if (wouldWaitWrite || wouldWaitSlot) {
          emitProgress("queued");
        }

        if (needsWriteLock) {
          releaseWriteLock = await this.acquireWriteLock(cwd, signal, deadlineMs);
        }
        releaseDelegateSlot = await this.acquireDelegateSlot(signal, deadlineMs);

        timeoutMs = deadlineMs - this.now();
        if (timeoutMs <= 0) throw timeoutError();

        if (typeof onProgress === "function") {
          onStdoutLine = (line) => {
            try {
              const event = JSON.parse(line);
              if (isObject(event) && typeof event.type === "string" && SAFE_PROGRESS_EVENTS.has(event.type)) {
                emitProgress(`step event: ${event.type}`);
              }
            } catch {
              // Ignore non-JSON lines for progress notifications.
            }
          };
          if (this.progressHeartbeatMs > 0) {
            heartbeatTimer = setInterval(() => {
              const elapsedSec = Math.max(1, Math.floor((this.now() - startedAt) / 1000));
              emitProgress(`running (${elapsedSec}s)`);
            }, this.progressHeartbeatMs);
            heartbeatTimer.unref?.();
          }
        }
      }

      const raw = await this.invoke(tool, input, cwd, timeoutMs, signal, (attempt) => {
        attempts = attempt;
        if (attempt === 1) emitProgress("started");
      }, onStdoutLine);
      exitCode = raw.exitCode;
      const result = tool === "stepfun_status"
        ? this.statusResult(raw)
        : { text: delegateText(parseCliOutput(raw.stdout)) };
      return successResult({
        tool,
        requestId,
        result,
        meta: makeMeta({
          durationMs: this.now() - startedAt,
          attempts,
          exitCode,
          truncated: raw.stderrTruncated,
          degradedReason: raw.stderrTruncated ? "stderr_truncated" : null
        })
      });
    } catch (error) {
      if (Number.isInteger(error?.details?.exitCode)) exitCode = error.details.exitCode;
      const failure = tool === "stepfun_status"
        ? this.statusFailure(error)
        : this.delegateFailure(error);
      return errorResult({
        tool,
        requestId,
        error: failure,
        meta: makeMeta({
          durationMs: this.now() - startedAt,
          attempts,
          exitCode,
          truncated: false,
          degradedReason: null
        })
      });
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      releaseDelegateSlot?.();
      releaseWriteLock?.();
    }
  }

  async invoke(tool, input, cwd, timeoutMs, signal, onAttempt, onStdoutLine) {
    const config = this.config;
    const argv = tool === "stepfun_status" ? statusArgv() : delegateArgv(input);
    const retryableKind = tool === "stepfun_status" || input.profile === "read-only";
    const maxAttempts = config.enableRetry && retryableKind ? 2 : 1;
    let attempt = 0;

    while (attempt < maxAttempts) {
      if (signal?.aborted) throw cancelledError();
      attempt += 1;
      onAttempt?.(attempt);
      try {
        return await this.runner({
          command: config.stepBin,
          argv,
          cwd,
          env: this.childEnv,
          timeoutMs,
          maxOutputBytes: config.maxOutputBytes,
          maxStderrBytes: config.maxStderrBytes,
          signal,
          onStdoutLine,
          foldStepStream: tool === "stepfun_delegate"
        });
      } catch (error) {
        const canRetry = config.enableRetry
          && retryableKind
          && attempt < maxAttempts
          && error?.code === "CLI_START_FAILED"
          && error?.retryable === true
          && ["EAGAIN", "ENOMEM"].includes(error?.details?.causeCode);
        if (!canRetry) throw error;
      }
    }
    throw new ServiceError("CLI_START_FAILED", "The StepFun CLI could not be started.");
  }

  statusResult(raw) {
    const parsed = parseCliOutput(raw.stdout);
    const payload = statusPayload(parsed);
    if (requiresAuth(payload)) throw authRequired();
    const result = safeStatus(payload);
    if (Array.isArray(this.config?.allowedModels) && this.config.allowedModels.length > 0) {
      result.allowedModels = [...this.config.allowedModels];
      if (this.config.defaultModel) result.defaultModel = this.config.defaultModel;
      if (this.config.defaultEffort) result.defaultEffort = this.config.defaultEffort;
    }
    return result;
  }

  statusFailure(error) {
    if (error?.code !== "CLI_EXIT_NONZERO") return error;
    try {
      const parsed = parseCliOutput(error.cliOutput ?? Buffer.alloc(0));
      const payload = statusPayload(parsed);
      if (requiresAuth(payload)) return authRequired();
    } catch {
      // Non-zero authentication checks without a known logged-out shape are check failures.
    }
    return authCheckFailed(error);
  }

  delegateFailure(error) {
    if (error?.code !== "CLI_EXIT_NONZERO") return error;
    if (error?.stderrCategory === "auth_required") return authRequired();
    try {
      const parsed = parseCliOutput(error.cliOutput ?? Buffer.alloc(0));
      const payload = statusPayload(parsed);
      if (requiresAuth(payload)) return authRequired();
    } catch (innerError) {
      if (innerError?.code === "AUTH_REQUIRED") return authRequired();
    }
    return error;
  }

  async acquireWriteLock(cwd, signal, deadlineMs) {
    const overlapping = this.writeLockEntries.filter((entry) => pathsOverlap(entry.cwd, cwd));
    let releaseSelf;
    let released = false;
    const done = new Promise((resolve) => {
      releaseSelf = () => {
        if (released) return;
        released = true;
        const idx = this.writeLockEntries.indexOf(entry);
        if (idx !== -1) this.writeLockEntries.splice(idx, 1);
        resolve();
      };
    });
    const entry = { cwd, done, release: releaseSelf };
    this.writeLockEntries.push(entry);

    try {
      if (overlapping.length > 0) {
        await awaitWithSignalAndDeadline(
          Promise.all(overlapping.map((item) => item.done)),
          signal,
          deadlineMs,
          this.now
        );
      }
      if (signal?.aborted) throw cancelledError();
      return releaseSelf;
    } catch (error) {
      releaseSelf();
      throw error;
    }
  }

  async acquireDelegateSlot(signal, deadlineMs) {
    if (signal?.aborted) throw cancelledError();
    if (this.now() >= deadlineMs) throw timeoutError();

    const makeRelease = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (this.activeDelegates <= (this.config?.maxConcurrency ?? 1)) {
          while (this.delegateQueue.length > 0) {
            const next = this.delegateQueue.shift();
            if (next.cancelled) continue;
            next.grant();
            return;
          }
        }
        this.activeDelegates = Math.max(0, this.activeDelegates - 1);
      };
    };

    if (this.activeDelegates < this.config.maxConcurrency) {
      this.activeDelegates += 1;
      return makeRelease();
    }

    let waiter;
    const granted = new Promise((resolve) => {
      waiter = {
        cancelled: false,
        grant: () => {
          waiter.granted = true;
          resolve();
        },
        granted: false
      };
      this.delegateQueue.push(waiter);
    });

    const cancelWaiter = () => {
      waiter.cancelled = true;
      const idx = this.delegateQueue.indexOf(waiter);
      if (idx !== -1) this.delegateQueue.splice(idx, 1);
    };

    try {
      await awaitWithSignalAndDeadline(granted, signal, deadlineMs, this.now, cancelWaiter);
      const release = makeRelease();
      if (signal?.aborted) {
        release();
        throw cancelledError();
      }
      return release;
    } catch (error) {
      cancelWaiter();
      if (waiter.granted) {
        const release = makeRelease();
        release();
      }
      throw error;
    }
  }
}
