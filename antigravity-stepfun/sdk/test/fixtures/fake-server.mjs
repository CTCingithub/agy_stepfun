import { createInterface } from "node:readline";
import { TOOLS } from "../../../contracts/index.mjs";

const scenario = process.env.FAKE_SCENARIO ?? "normal";
const cancelled = new Set();
const cancellationWaiters = new Map();
let statusCalls = 0;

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
    if (scenario === "init-invalid") {
      send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: process.env.FAKE_PROTOCOL_VERSION ?? "2025-06-18",
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "antigravity-stepfun", version: "0.1.0" }
        }
      });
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
  if (message.method === "notifications/cancelled") {
    const requestId = String(message.params.requestId);
    cancelled.add(requestId);
    cancellationWaiters.get(requestId)?.();
    return;
  }
  if (message.method === "notifications/initialized") return;
  if (Object.hasOwn(message, "id")) handleRequest(message);
});
readline.on("close", () => process.exit(0));
