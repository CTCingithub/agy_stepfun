import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { ServiceError, cancelledError } from "./errors.mjs";
import { AUTH_REQUIRED_TEXT_PATTERN, hasAssistantText } from "./parser.mjs";

const STEP_STREAM_START_TYPES = new Set(["session", "agent_start", "turn_start"]);
const STEP_EPHEMERAL_TYPES = new Set([
  "session",
  "agent_start",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "progress"
]);
const TERMINAL_CONTROL_TYPES = new Set(["final", "result", "complete", "completed", "done", "error", "failed"]);
const STDERR_TAIL_LIMIT_BYTES = 2048;

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function classifyStderr(stderrText) {
  if (typeof stderrText !== "string" || stderrText.length === 0) return null;
  if (AUTH_REQUIRED_TEXT_PATTERN.test(stderrText)) return "auth_required";
  if (/(?:rate.?limit|too many requests|\b429\b)/iu.test(stderrText)) return "rate_limited";
  if (/(?:model\b[^\n]{0,60}\bnot found|unknown model|unsupported model)/iu.test(stderrText)) return "model_not_found";
  if (/(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|fetch failed|network error)/iu.test(stderrText)) return "network_error";
  if (/(?:unknown option|unrecognized option|unknown flag)/iu.test(stderrText)) return "invalid_cli_option";
  return null;
}

function spawnFailure(error) {
  const causeCode = typeof error?.code === "string" ? error.code : "UNKNOWN";
  if (causeCode === "ENOENT") {
    return new ServiceError("CLI_NOT_FOUND", "The StepFun CLI executable was not found.", {
      details: { causeCode }
    });
  }
  return new ServiceError("CLI_START_FAILED", "The StepFun CLI could not be started.", {
    cause: error,
    retryable: causeCode === "EAGAIN" || causeCode === "ENOMEM",
    details: { causeCode }
  });
}

function processGroupExists(pid) {
  if (process.platform === "win32" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

export function runCliProcess({
  command,
  argv,
  cwd,
  env,
  timeoutMs,
  maxOutputBytes,
  rawStreamLimit,
  maxStderrBytes,
  signal,
  onStdoutLine,
  foldStepStream = false,
  spawnImpl = spawn,
  killGraceMs = 2000,
  killConfirmMs = 1000
}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnImpl(command, argv, {
        cwd,
        env,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32"
      });
    } catch (error) {
      reject(spawnFailure(error));
      return;
    }

    let settled = false;
    let spawned = false;
    let childClosed = false;
    let terminationRequested = false;
    let terminateAt = 0;
    let killSent = false;
    let hardKillAt = 0;
    let failure = null;
    let stdoutBytes = 0;
    let rawStdoutBytes = 0;
    let stdoutOverflow = false;
    let stderrBytes = 0;
    let stderrTruncated = false;
    let stderrTail = Buffer.alloc(0);
    let timeoutTimer = null;
    let killTimer = null;
    let hardKillTimer = null;
    let groupPollTimer = null;
    let lineRemainder = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stdoutChunks = [];
    const maxRawStreamBytes = rawStreamLimit ?? Math.max(maxOutputBytes * 64, 64 * 1024 * 1024);
    const maxEphemeralLineBytes = Math.max(maxOutputBytes * 16, 16 * 1024 * 1024);
    let stepStreamActive = false;
    let stepStreamCompleted = false;
    let lineSeq = 0;
    let preStreamLines = [];
    let controlLines = [];
    let retainedControlBytes = 0;
    let lastAssistantTextLine = null;
    let lastAssistantErrorLine = null;

    const triggerOutputOverflow = () => {
      if (stdoutOverflow) return;
      stdoutOverflow = true;
      lineRemainder = "";
      stdoutChunks.length = 0;
      preStreamLines = [];
      controlLines = [];
      lastAssistantTextLine = null;
      lastAssistantErrorLine = null;
      requestTermination(new ServiceError(
        "OUTPUT_LIMIT_EXCEEDED",
        "The StepFun CLI output exceeded the configured limit."
      ));
    };

    const retainedTotalBytes = () => (
      retainedControlBytes
      + (lastAssistantTextLine ? lastAssistantTextLine.bytes : 0)
      + (lastAssistantErrorLine ? lastAssistantErrorLine.bytes : 0)
    );

    const recordFoldedLine = (line) => {
      const seq = lineSeq;
      lineSeq += 1;
      const lineByteLength = Buffer.byteLength(line, "utf8") + 1;
      if (lineByteLength > maxEphemeralLineBytes) {
        triggerOutputOverflow();
        return;
      }
      let parsed = null;
      try {
        parsed = JSON.parse(line);
      } catch {
        // Non-JSON lines are retained as control lines so parser rejects them cleanly.
      }
      if (isObject(parsed) && typeof parsed.type === "string") {
        if (parsed.type === "message_end" && isObject(parsed.message) && parsed.message.role === "assistant") {
          if (hasAssistantText(parsed.message)) {
            if (stepStreamCompleted) return;
            const candidate = { seq, line, bytes: lineByteLength };
            if (retainedControlBytes + candidate.bytes + (lastAssistantErrorLine?.bytes ?? 0) > maxOutputBytes) {
              triggerOutputOverflow();
              return;
            }
            lastAssistantTextLine = candidate;
            return;
          }
          if (typeof parsed.message.errorMessage === "string" || parsed.message.stopReason === "error") {
            const candidate = { seq, line, bytes: lineByteLength };
            if (retainedControlBytes + (lastAssistantTextLine?.bytes ?? 0) + candidate.bytes > maxOutputBytes) {
              triggerOutputOverflow();
              return;
            }
            lastAssistantErrorLine = candidate;
            return;
          }
          return;
        }
        if (parsed.type === "message_end") {
          return;
        }
        if (STEP_EPHEMERAL_TYPES.has(parsed.type)) {
          return;
        }
        if (parsed.type === "agent_end" || parsed.type === "agent_settled" || TERMINAL_CONTROL_TYPES.has(parsed.type)) {
          if (parsed.type === "agent_settled" || (parsed.type === "agent_end" && parsed.willRetry !== true)) {
            stepStreamCompleted = true;
          }
          if (retainedTotalBytes() + lineByteLength > maxOutputBytes) {
            triggerOutputOverflow();
            return;
          }
          controlLines.push({ seq, line, bytes: lineByteLength });
          retainedControlBytes += lineByteLength;
          return;
        }
      }
      if (retainedTotalBytes() + lineByteLength > maxOutputBytes) {
        triggerOutputOverflow();
        return;
      }
      controlLines.push({ seq, line, bytes: lineByteLength });
      retainedControlBytes += lineByteLength;
    };

    const buildStdoutBuffer = () => {
      if (!stepStreamActive) {
        return Buffer.concat(stdoutChunks, stdoutBytes);
      }
      const items = [...controlLines];
      if (lastAssistantTextLine) items.push(lastAssistantTextLine);
      if (lastAssistantErrorLine) items.push(lastAssistantErrorLine);
      items.sort((left, right) => left.seq - right.seq);
      if (items.length === 0) return Buffer.alloc(0);
      return Buffer.from(`${items.map((item) => item.line).join("\n")}\n`, "utf8");
    };

    const emitLine = (rawLine) => {
      if (!onStdoutLine) return;
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.trim().length === 0) return;
      try {
        onStdoutLine(line);
      } catch {
        // Progress callbacks must never interrupt CLI execution.
      }
    };

    const cleanup = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      if (hardKillTimer) clearTimeout(hardKillTimer);
      if (groupPollTimer) clearInterval(groupPollTimer);
      signal?.removeEventListener("abort", onAbort);
    };

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };

    const sendSignal = (signalName) => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        try {
          child.kill(signalName);
        } catch {
          // The direct child may already have exited.
        }
        return;
      }
      try {
        process.kill(-child.pid, signalName);
      } catch (error) {
        if (error?.code === "ESRCH") {
          try {
            child.kill(signalName);
          } catch {
            // The direct child may already have exited.
          }
        }
      }
    };

    const sendKill = () => {
      if (settled || killSent) return;
      if (killTimer) clearTimeout(killTimer);
      killTimer = null;
      sendSignal("SIGKILL");
      killSent = true;
      hardKillAt = Date.now() + killConfirmMs;
      hardKillTimer = setTimeout(() => finish(failure), killConfirmMs);
    };

    const finishTerminated = () => {
      if (!childClosed) return;
      const now = Date.now();
      if (!processGroupExists(child.pid)) {
        finish(failure);
        return;
      }
      if (now >= terminateAt + killGraceMs) sendKill();
      if (killSent && now >= hardKillAt) {
        finish(failure);
        return;
      }
      if (groupPollTimer) return;
      groupPollTimer = setInterval(() => {
        if (!processGroupExists(child.pid) || (killSent && Date.now() >= hardKillAt)) {
          clearInterval(groupPollTimer);
          groupPollTimer = null;
          finishTerminated();
          return;
        }
        if (!killSent && Date.now() >= terminateAt + killGraceMs) {
          sendKill();
          finishTerminated();
        }
      }, 25);
      groupPollTimer.unref?.();
    };

    const requestTermination = (error) => {
      if (!failure) failure = error;
      if (terminationRequested) return;
      terminationRequested = true;
      terminateAt = Date.now();
      if (!childClosed || (process.platform !== "win32" && processGroupExists(child.pid))) sendSignal("SIGTERM");
      killTimer = setTimeout(() => {
        sendKill();
        finishTerminated();
      }, killGraceMs);
    };

    const onAbort = () => requestTermination(cancelledError());

    const guardStdout = (callback) => (...args) => {
      if (settled || terminationRequested) return;
      try {
        callback(...args);
      } catch (error) {
        requestTermination(error instanceof ServiceError ? error : new ServiceError("PROTOCOL_PARSE_ERROR"));
      }
    };

    const onStdoutData = guardStdout((chunk) => {
      if (stdoutOverflow) return;
      rawStdoutBytes += chunk.length;
      const rawLimit = foldStepStream ? maxRawStreamBytes : maxOutputBytes;
      if (rawStdoutBytes > rawLimit) {
        triggerOutputOverflow();
        return;
      }

      const needsLineScan = Boolean(onStdoutLine) || foldStepStream;
      const completedLines = [];
      if (needsLineScan) {
        lineRemainder += stdoutDecoder.write(chunk);
        let newlineIndex;
        while ((newlineIndex = lineRemainder.indexOf("\n")) !== -1) {
          const rawLine = lineRemainder.slice(0, newlineIndex);
          lineRemainder = lineRemainder.slice(newlineIndex + 1);
          const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
          if (line.trim().length > 0) completedLines.push(line);
        }
      }

      if (foldStepStream && !stepStreamActive) {
        for (const line of completedLines) {
          try {
            const parsed = JSON.parse(line);
            if (isObject(parsed) && typeof parsed.type === "string" && STEP_STREAM_START_TYPES.has(parsed.type)) {
              stepStreamActive = true;
              break;
            }
          } catch {
            // Not a JSON line yet.
          }
        }
        if (stepStreamActive) {
          stdoutChunks.length = 0;
          stdoutBytes = 0;
          const priorLines = preStreamLines;
          preStreamLines = [];
          for (const line of priorLines) {
            if (!stdoutOverflow) recordFoldedLine(line);
            if (stdoutOverflow) return;
          }
          for (const line of completedLines) {
            emitLine(line);
            if (!stdoutOverflow) recordFoldedLine(line);
            if (stdoutOverflow) return;
          }
          return;
        }
      }

      if (!stepStreamActive) {
        const nextSize = stdoutBytes + chunk.length;
        if (nextSize > maxOutputBytes) {
          triggerOutputOverflow();
          return;
        }
        stdoutBytes = nextSize;
        stdoutChunks.push(chunk);
        if (foldStepStream) {
          for (const line of completedLines) preStreamLines.push(line);
        }
        for (const line of completedLines) emitLine(line);
        return;
      }

      if (lineRemainder.length > maxEphemeralLineBytes) {
        triggerOutputOverflow();
        return;
      }

      for (const line of completedLines) {
        emitLine(line);
        if (!stdoutOverflow) recordFoldedLine(line);
        if (stdoutOverflow) return;
      }
    });

    const flushStdout = guardStdout(() => {
      const flushed = stdoutDecoder.end();
      if (flushed.length > 0) lineRemainder += flushed;
      if (lineRemainder.length > 0) {
        const finalLine = lineRemainder.endsWith("\r") ? lineRemainder.slice(0, -1) : lineRemainder;
        lineRemainder = "";
        if (finalLine.trim().length > 0) {
          if (onStdoutLine) emitLine(finalLine);
          if (stepStreamActive && !stdoutOverflow) recordFoldedLine(finalLine);
        }
      }
    });

    child.stdout?.on("data", onStdoutData);

    child.stderr?.on("data", (chunk) => {
      if (chunk.length > 0) {
        const combined = stderrTail.length === 0 ? chunk : Buffer.concat([stderrTail, chunk]);
        stderrTail = combined.length > STDERR_TAIL_LIMIT_BYTES
          ? combined.subarray(combined.length - STDERR_TAIL_LIMIT_BYTES)
          : combined;
      }
      if (stderrTruncated) return;
      const remaining = maxStderrBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrBytes += chunk.length;
      }
    });

    child.once("spawn", () => {
      spawned = true;
      if (terminationRequested) {
        sendSignal("SIGTERM");
      } else {
        timeoutTimer = setTimeout(() => {
          requestTermination(new ServiceError("TIMEOUT", "The StepFun CLI exceeded its deadline."));
        }, timeoutMs);
      }
    });

    child.once("error", (error) => {
      if (!spawned) {
        if (!failure) failure = spawnFailure(error);
        finish(failure);
      } else if (!failure) {
        failure = spawnFailure(error);
        requestTermination(failure);
      }
    });

    child.once("close", (code, signalName) => {
      childClosed = true;
      flushStdout();
      if (terminationRequested) {
        finishTerminated();
        return;
      }
      if (code === 0) {
        finish(null, {
          stdout: buildStdoutBuffer(),
          stderrTruncated,
          exitCode: 0,
          signal: signalName
        });
      } else {
        const stderrCategory = classifyStderr(stderrTail.toString("utf8"));
        const details = Number.isInteger(code) ? { exitCode: code } : { signal: signalName };
        if (stderrCategory && stderrCategory !== "auth_required") details.hint = stderrCategory;
        const error = new ServiceError("CLI_EXIT_NONZERO", "The StepFun CLI exited unsuccessfully.", {
          details
        });
        error.cliOutput = buildStdoutBuffer();
        if (stderrCategory) error.stderrCategory = stderrCategory;
        finish(error);
      }
    });

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}
