#!/usr/bin/env node
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const scenario = process.env.STEPFUN_FAKE_SCENARIO ?? process.env.PROBE_SCENARIO ?? "json";
const record = process.env.STEPFUN_FAKE_LOG ?? process.env.PROBE_RECORD;
if (record) appendFileSync(record, `${JSON.stringify(args)}\n`);
const writeJson = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (args[0] === "auth") {
  if (scenario === "status-auth-required") {
    writeJson({ authenticated: false, futureField: "discard-me" });
    process.exitCode = 1;
  } else if (scenario === "status-not-ready") {
    writeJson({ status: "not_ready", reason: "credentials_not_configured", futureField: "discard-me" });
    process.exitCode = 1;
  } else if (scenario === "status-check-failed") {
    process.stderr.write("synthetic authentication failure\n");
    process.exitCode = 2;
  } else {
    writeJson({ authenticated: true, status: "ready", provider: "step", authType: "example", futureField: "discard-me" });
  }
} else if (scenario === "json") {
  writeJson({ text: "fake delegate response" });
} else if (scenario === "jsonl") {
  writeJson({ type: "progress", message: "working" });
  writeJson({ type: "final", result: { text: "fake final response" } });
} else if (scenario === "step-jsonl") {
  writeJson({ type: "agent_start" });
  writeJson({
    type: "message_end",
    message: {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "hidden reasoning" },
        { type: "text", text: "fake " },
        { type: "toolCall", name: "read", arguments: { path: "not-final-output" } },
        { type: "text", text: "step response" }
      ]
    }
  });
  writeJson({ type: "agent_settled" });
} else if (scenario === "unknown") {
  process.stdout.write("not-json\n");
} else if (scenario === "nonzero") {
  process.stderr.write("synthetic CLI failure\n");
  process.exitCode = 7;
} else if (scenario === "timeout" || scenario === "cancel") {
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(0);
  });
} else if (scenario === "output-limit") {
  process.stdout.write(`${JSON.stringify({ text: "x".repeat(4096) })}\n`);
} else if (scenario === "stderr-limit") {
  process.stderr.write("e".repeat(4096));
  writeJson({ text: "fake degraded response" });
} else {
  writeJson({ text: "unknown fake scenario" });
}
