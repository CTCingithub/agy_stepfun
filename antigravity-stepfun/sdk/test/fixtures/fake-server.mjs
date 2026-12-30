import { closeSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PROTOCOL, TOOLS } from "../../../contracts/index.mjs";

const scenario = process.env.FAKE_SCENARIO ?? "normal";
const backpressureDir = process.env.FAKE_BACKPRESSURE_DIR;
const traceFile = process.env.FAKE_TRACE_FILE;
const tracePath = traceFile ?? (backpressureDir ? join(backpressureDir, "trace.json") : null);
const stdinEvents = [];
const cancelled = new Set();
const cancellationWaiters = new Map();
let statusCalls = 0;
let toolArrival = 0;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function makeResult(name, requestId, args) {
  if (name === "stepfun_delegate") {
    return {
      schemaVersion: "1",
      tool: name,
      requestId,
      status: "ok",
      result: { text: `fake:${args.prompt}` },
      error: null,
      meta: {
        durationMs: 1,
        attempts: 1,
        exitCode: 0,
        truncated: false,
        degradedReason: null
      }
    };
  }

  return {
    schemaVersion: "1",
    tool: name,
    requestId,
    status: "ok",
    result: {
      authenticated: true,
      provider: process.env.FAKE_PROVIDER ?? "fake",
      authType: process.env.SDK_INHERIT_SENTINEL === "parent" ? "inherited" : "isolated"
    },
    error: null,
    meta: {
      durationMs: 1,
      attempts: 1,
      exitCode: 0,
      truncated: false,
      degradedReason: null
    }
  };
}

function cancelledResult(name, requestId) {
  return {
    schemaVersion: "1",
    tool: name,
    requestId,
    status: "error",
    result: null,
    error: {
      code: "CANCELLED",
      message: "The operation was cancelled.",
      retryable: false
    },
    meta: {
      durationMs: 1,
      attempts: 1,
      exitCode: null,
      truncated: false,
      degradedReason: null
    }
  };
}

function envelope(structuredContent, isError = structuredContent.status === "error") {
  return {
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
    isError
  };
}

function respondTool(message, structuredContent, isError) {
  send({ jsonrpc: "2.0", id: message.id, result: envelope(structuredContent, isError) });
}

function handleToolCall(message) {
  const { name, arguments: args = {} } = message.params;
  const requestId = String(message.id);
  const arrival = toolArrival++;

  if (scenario === "stdin-error") {
    process.stdin.pause();
    closeSync(0);
    setInterval(() => {}, 1_000);
    return;
  }

  if (scenario === "rpc-error") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32603, message: "Synthetic JSON-RPC failure.", data: { fake: true } }
    });
    return;
  }

  if (name === "stepfun_status") statusCalls += 1;
  if (scenario === "timeout-then-normal" && statusCalls === 1) return;

  if (name === "stepfun_delegate" && args.prompt === "never") return;

  if (name === "stepfun_delegate" && args.prompt === "slow") {
    const waiter = () => {
      cancellationWaiters.delete(requestId);
      respondTool(message, cancelledResult(name, requestId));
    };
    if (cancelled.has(requestId)) {
      waiter();
    } else {
      cancellationWaiters.set(requestId, waiter);
    }
    return;
  }

  const delayMatch = name === "stepfun_delegate" ? /^delay:(\d+)$/.exec(args.prompt) : null;
  if (delayMatch) {
    setTimeout(() => respondTool(message, makeResult(name, requestId, args)), Number(delayMatch[1]));
    return;
  }

  const result = makeResult(name, requestId, args);
  if (scenario === "backpressure-order" && name === "stepfun_delegate") {
    result.result.text = `${arrival}:${args.prompt}`;
  }
  if (scenario === "text-mismatch") {
    const textResult = { ...result, requestId: "different-text-result" };
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: JSON.stringify(textResult) }],
        structuredContent: result,
        isError: false
      }
    });
    return;
  }
  if (scenario === "iserror-mismatch") {
    respondTool(message, cancelledResult(name, requestId), false);
    return;
  }
  if (scenario === "invalid-result") {
    result.meta.attempts = -1;
    respondTool(message, result);
    return;
  }
  if (scenario === "wrong-request-id") {
    result.requestId = "not-the-request-id";
    respondTool(message, result);
    return;
  }
  if (scenario === "wrong-tool") {
    const wrongTool = {
      ...result,
      tool: "stepfun_delegate",
      result: { text: "valid delegate result for the wrong tool" }
    };
    respondTool(message, wrongTool);
    return;
  }
  if (scenario === "duplicate-response") {
    respondTool(message, result);
    respondTool(message, result);
    return;
  }

  respondTool(message, result);
}

function handleRequest(message) {
  if (message.method === "initialize") {
    if (scenario === "init-timeout") return;
    if (scenario === "init-invalid") {
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: process.env.FAKE_PROTOCOL_VERSION ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: PROTOCOL.serverInfo
        }
      });
      if (backpressureDir) {
        process.stdin.pause();
        const resumePath = join(backpressureDir, "resume");
        const timer = setInterval(() => {
          if (!existsSync(resumePath)) return;
          clearInterval(timer);
          process.stdin.resume();
        }, 5);
      }
    }
    return;
  }

  if (message.method === "tools/list") {
    if (scenario === "malformed-json") {
      process.stdout.write("{not-json}\n");
    } else if (scenario === "exit-unexpected") {
      process.exit(2);
    } else {
      send({ jsonrpc: "2.0", id: message.id, result: { tools: TOOLS } });
    }
    return;
  }

  if (message.method === "tools/call") {
    if (scenario === "backpressure-close") return;
    handleToolCall(message);
    return;
  }

  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "Method not found." }
  });
}

const readline = createInterface({ input: process.stdin, crlfDelay: Infinity });
readline.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "notifications/initialized") return;
  if (tracePath && (traceFile || message.method !== "initialize")) {
    stdinEvents.push([message.method, message.id ?? message.params?.requestId]);
  }
  if (message.method === "notifications/cancelled") {
    const requestId = String(message.params.requestId);
    cancelled.add(requestId);
    cancellationWaiters.get(requestId)?.();
    return;
  }
  if (Object.hasOwn(message, "id")) handleRequest(message);
});
readline.on("close", () => {
  if (tracePath) writeFileSync(tracePath, JSON.stringify(stdinEvents));
  if (scenario !== "stdin-error") process.exit(0);
});
