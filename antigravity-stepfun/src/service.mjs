import { buildChildEnv } from "./config.mjs";
import { ServiceError, cancelledError } from "./errors.mjs";
import { delegateArgv, statusArgv } from "./argv.mjs";
import { delegateText, parseCliOutput, statusPayload } from "./parser.mjs";
import { pathsOverlap, resolveAllowedCwd } from "./paths.mjs";
import { runCliProcess } from "./process.mjs";
import { errorResult, makeMeta, successResult } from "./result.mjs";
import { authCheckFailed, authRequired, requiresAuth, safeStatus } from "./status.mjs";
import { isObject, validateToolArguments } from "./validation.mjs";

const SAFE_PROGRESS_EVENTS = new Set([
  "agent_start",
  "turn_start",
  "message_end",
  "turn_end",
  "agent_end",
  "agent_settled"
]);

function timeoutError() {
  return new ServiceError("TIMEOUT", "The StepFun CLI exceeded its deadline.");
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
    const config = this.config;
    const childEnv = this.childEnv;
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
      const input = validateToolArguments(tool, args, config);
      const deadlineMs = startedAt + (tool === "stepfun_delegate" ? input.timeoutMs : config.defaultTimeoutMs);
      let cwd = process.cwd();
      let timeoutMs = config.defaultTimeoutMs;
      let onStdoutLine;

      if (tool === "stepfun_delegate") {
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
        releaseDelegateSlot = await this.acquireDelegateSlot(signal, deadlineMs, config.maxConcurrency);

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
      }, onStdoutLine, { config, childEnv, deadlineMs });
      exitCode = raw.exitCode;
      const result = tool === "stepfun_status"
        ? this.statusResult(raw, config)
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

  async invoke(tool, input, cwd, timeoutMs, signal, onAttempt, onStdoutLine, request = {}) {
    const config = request.config ?? this.config;
    const childEnv = request.childEnv ?? this.childEnv;
    const deadlineMs = request.deadlineMs ?? this.now() + timeoutMs;
    const argv = tool === "stepfun_status" ? statusArgv() : delegateArgv(input);
    const retryableKind = tool === "stepfun_status" || input.profile === "read-only";
    const maxAttempts = config.enableRetry && retryableKind ? 2 : 1;
    let attempt = 0;

    while (attempt < maxAttempts) {
      if (signal?.aborted) throw cancelledError();
      const remainingMs = deadlineMs - this.now();
      if (remainingMs <= 0) throw timeoutError();
      attempt += 1;
      onAttempt?.(attempt);
      try {
        return await this.runner({
          command: config.stepBin,
          argv,
          cwd,
          env: childEnv,
          timeoutMs: remainingMs,
          maxOutputBytes: config.maxOutputBytes,
          rawStreamLimit: config.maxRawStreamBytes,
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

  statusResult(raw, config = this.config) {
    const parsed = parseCliOutput(raw.stdout);
    const payload = statusPayload(parsed);
    if (requiresAuth(payload)) throw authRequired();
    const result = safeStatus(payload);
    if (Array.isArray(config?.allowedModels) && config.allowedModels.length > 0) {
      result.allowedModels = [...config.allowedModels];
      if (config.defaultModel) result.defaultModel = config.defaultModel;
      if (config.defaultEffort) result.defaultEffort = config.defaultEffort;
    }
    return result;
  }

  statusFailure(error) {
    if (error?.code !== "CLI_EXIT_NONZERO") return error;
    try {
      const parsed = parseCliOutput(error.cliOutput ?? Buffer.alloc(0));
      const payload = statusPayload(parsed);
      if (requiresAuth(payload)) return authRequired();
    } catch (innerError) {
      if (innerError?.code === "AUTH_REQUIRED") return authRequired();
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

  async acquireDelegateSlot(signal, deadlineMs, fallbackMaxConcurrency = 1) {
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

    if (this.activeDelegates < (this.config?.maxConcurrency ?? fallbackMaxConcurrency)) {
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
