import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { packageRoot, servers, underTest } from "../../test-utils/server-harness.mjs";

const moduleFor = (server) => import(new URL(servers[server], import.meta.url));

test("output backpressure serializes writes, pauses and resumes input", async (t) => {
  const { createMcp } = await moduleFor(underTest);
  const stdin = new PassThrough();
  const chunks = [];
  const callbacks = [];
  let activeWrites = 0;
  let maxActiveWrites = 0;
  const stdout = new Writable({
    highWaterMark: 1,
    write(chunk, _encoding, callback) {
      activeWrites += 1;
      maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
      chunks.push(Buffer.from(chunk));
      callbacks.push(() => { activeWrites -= 1; callback(); });
    }
  });
  const mcp = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    env: { STEPFUN_LOG_LEVEL: "silent" },
    endStdout: false,
    outputHighWaterBytes: 1
  });
  t.after(async () => {
    await mcp.close();
    stdin.destroy();
    stdout.destroy();
  });
  for (let index = 0; index < 25; index += 1) {
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: index + 1, method: "ping" })}\n`);
  }
  const deadline = Date.now() + 3000;
  while (!mcp.inputPaused && Date.now() < deadline) await delay(5);
  assert.equal(mcp.inputPaused, true);
  while ((callbacks.length > 0 || chunks.length < 25) && Date.now() < deadline) {
    const callback = callbacks.shift();
    if (callback) callback();
    else await delay(5);
  }
  assert.equal(chunks.length, 25);
  await mcp.close();
  assert.equal(maxActiveWrites, 1);
  const lines = Buffer.concat(chunks).toString("utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 25);
  assert.deepEqual(lines.map((line) => JSON.parse(line).id), Array.from({ length: 25 }, (_, index) => index + 1));
  assert.equal(mcp.inputPaused, false);
});

test("exactly 1 MiB frame is accepted; oversized frame recovery remains synchronized", async (t) => {
  const { createMcp } = await moduleFor(underTest);
  const stdin = new PassThrough();
  const received = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      received.push(...chunk.toString("utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
      callback();
    }
  });
  const mcp = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    env: { STEPFUN_LOG_LEVEL: "silent" },
    endStdout: false
  });
  t.after(async () => { await mcp.close(); stdin.destroy(); stdout.destroy(); });
  const prefix = '{"jsonrpc":"2.0","id":1,"method":"ping","pad":"';
  const suffix = '"}';
  const exact = `${prefix}${"x".repeat(1024 * 1024 - Buffer.byteLength(prefix + suffix))}${suffix}`;
  assert.equal(Buffer.byteLength(exact), 1024 * 1024);
  stdin.write(`${exact}\n`);
  const deadline = Date.now() + 2000;
  while (received.length === 0 && Date.now() < deadline) await delay(5);
  assert.deepEqual(received[0]?.result, {});
  stdin.write(`${"x".repeat(1024 * 1024 + 1)}\n`);
  while (!received.some((message) => message.error?.code === -32700) && Date.now() < deadline) await delay(5);
  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`);
  while (!received.some((message) => message.id === 2) && Date.now() < deadline) await delay(5);
  assert.deepEqual(received.find((message) => message.id === 2)?.result, {});
});

test("package root resolves to the shared fake CLI fixture", () => {
  assert.equal(packageRoot.endsWith("antigravity-stepfun/"), true);
});
