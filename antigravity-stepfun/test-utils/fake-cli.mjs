#!/usr/bin/env node
import { appendFileSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const argv = process.argv.slice(2);
const mode = process.env.FAKE_STEP_SCENARIO ?? process.env.STEPFUN_FAKE_MODE ?? "json";
const logPath = process.env.FAKE_STEP_RECORD ?? process.env.STEPFUN_FAKE_LOG;
const delayMs = Number(process.env.FAKE_STEP_DELAY_MS ?? process.env.STEPFUN_FAKE_DELAY_MS ?? 0);
const status = argv[0] === "auth";
const record = (type, extra = {}) => {
  if (!logPath) return;
  appendFileSync(logPath, `${JSON.stringify({
    type, scenario: mode, argv, cwd: process.cwd(), pid: process.pid, time: Date.now(),
    env: {
      HOME: process.env.HOME ?? null,
      PATH: process.env.PATH ?? null,
      fakeScenario: mode,
      leakedSecret: Object.hasOwn(process.env, "SECRET_SHOULD_NOT_PASS"),
      leakedToken: process.env.SECRET_TOKEN ?? null,
      apiKey: process.env.API_KEY ?? null
    },
    ...extra
  })}\n`);
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const textResult = (text) => emit({ type: "final", text });

if (!["group", "stubborn"].includes(mode)) record("start");
if (status) {
  if (["status-auth-required", "auth-required"].includes(mode)) {
    emit({ authenticated: false, provider: "step", token: "discard-token", futureField: "discard" });
    process.exitCode = 1;
  } else if (["status-check-failed", "exit"].includes(mode)) {
    process.stderr.write("synthetic auth failure\n");
    process.exitCode = 2;
  } else if (mode === "invalid") {
    process.stdout.write("not-json\n");
  } else if (mode === "status-unknown") {
    emit("not-an-object");
  } else {
    emit({ authenticated: true, loggedIn: true, isAuthenticated: true, provider: "step",
      authType: "oauth", email: "discard@example.invalid", token: "discard-token", account: { name: "discard" } });
  }
} else if (["json", "delegate"].includes(mode)) {
  textResult("fake delegate response");
} else if (mode === "jsonl") {
  emit({ type: "progress", message: "working" });
  emit({ type: "final", result: { text: "fake final response" } });
} else if (mode === "multi-terminal") {
  textResult("first");
  emit({ type: "result", text: "second" });
} else if (mode === "invalid") {
  process.stdout.write("not json\n");
} else if (["exit", "nonzero"].includes(mode)) {
  process.stderr.write("synthetic CLI failure token=discard-token\n");
  process.exitCode = Number(process.env.FAKE_STEP_EXIT_CODE ?? 7);
} else if (["delay", "slow", "cancel"].includes(mode)) {
  process.on("SIGTERM", () => { record("sigterm"); process.exit(0); });
  await sleep(delayMs || 5000);
  textResult("fake done");
} else if (mode === "serialize") {
  record("work-start");
  await sleep(Number(process.env.FAKE_STEP_SERIALIZE_MS ?? 120));
  record("work-end");
  textResult("write complete");
} else if (["output-limit", "stdout-limit"].includes(mode)) {
  process.stdout.write(`${JSON.stringify({ type: "final", text: "x".repeat(4096) })}\n`);
} else if (["stderr-limit", "stderr"].includes(mode)) {
  process.stderr.write("e".repeat(4096));
  emit({ type: "final", text: "fake degraded response" });
} else if (mode === "large") {
  emit({ type: "final", text: "x".repeat(1024 * 1024) });
} else if (["group", "stubborn"].includes(mode)) {
  process.on("SIGTERM", () => {});
  const pidPath = process.env.FAKE_STEP_CHILD_PID_FILE ?? process.env.STEPFUN_FAKE_PID_FILE;
  const child = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });
  child.unref();
  if (pidPath) writeFileSync(pidPath, JSON.stringify({ parent: process.pid, child: child.pid }));
  record("start");
  setInterval(() => {}, 1000);
  await new Promise(() => {});
}
record("end");
