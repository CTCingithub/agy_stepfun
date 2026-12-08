import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const candidateRoot = path.resolve(here, "..");
export const fakeStep = path.join(here, "fake-step");
export const serverPath = path.join(candidateRoot, "src", "server.mjs");
export const tempRoot = path.join(candidateRoot, "test", ".tmp");

export async function makeTempDir(t, prefix = "case-") {
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(path.join(tempRoot, prefix));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export function startServer(t, env = {}) {
  const child = spawn(process.execPath, [serverPath], {
    cwd: candidateRoot,
    env: {
      ...process.env,
      STEPFUN_STEP_BIN: fakeStep,
      STEPFUN_ALLOWED_ROOTS: candidateRoot,
      STEPFUN_LOG_LEVEL: "silent",
      ...env
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const pending = new Map();
  let stderr = "";
  let stdout = "";
  let sequence = 0;
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    stdout += `${line}\n`;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      for (const entry of pending.values()) entry.reject(new Error(`Non-JSON stdout: ${line}`));
      pending.clear();
      return;
    }
    const entry = pending.get(String(message.id));
    if (!entry) return;
    pending.delete(String(message.id));
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
    else entry.resolve(message.result);
  });

  const requestWithId = (method, params, timeoutMs = 6000) => {
    const id = ++sequence;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      pending.set(String(id), {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return { id, promise };
  };
  const request = (method, params, timeoutMs) => requestWithId(method, params, timeoutMs).promise;

  const notify = (method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once("close", resolve);
    });
  });

  return {
    child,
    request,
    requestWithId,
    notify,
    get stderr() { return stderr; },
    get stdout() { return stdout; }
  };
}

export function toolResult(response) {
  if (!response || !Array.isArray(response.content) || response.structuredContent === undefined) {
    throw new Error("Missing MCP tool result envelope.");
  }
  const parsed = JSON.parse(response.content[0].text);
  if (JSON.stringify(parsed) !== JSON.stringify(response.structuredContent)) {
    throw new Error("content text and structuredContent differ.");
  }
  return { response, result: parsed };
}
