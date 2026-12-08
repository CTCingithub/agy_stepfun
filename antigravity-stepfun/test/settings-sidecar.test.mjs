import assert from "node:assert/strict";
import { cp, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createSettingsSidecar } from "../sidecars/stepfun_settings/server.mjs";
import { createMcp } from "../src/server.mjs";
import { candidateRoot, fakeStep, makeTempDir } from "../test-utils/helpers.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("settings sidecar validates inputs, enforces token auth, persists settings, and exposes safe status", async (t) => {
  const work = await makeTempDir(t, "sidecar-work-");
  const pluginDir = path.join(work, "plugin");
  const stateDir = path.join(work, "state");
  const allowedDir = path.join(work, "allowed");
  await mkdir(pluginDir, { recursive: true });
  await mkdir(allowedDir, { recursive: true });
  await cp(path.join(candidateRoot, "mcp_config.json"), path.join(pluginDir, "mcp_config.json"));
  await cp(path.join(candidateRoot, "mcp.json"), path.join(pluginDir, "mcp.json"));

  const sidecar = createSettingsSidecar({
    pluginRoot: pluginDir,
    uiHtmlPath: path.join(candidateRoot, "sidecars", "stepfun_settings", "ui.html"),
    settingsFile: path.join(stateDir, "settings.json"),
    token: "unit-ui-secret",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      STEPFUN_STEP_BIN: fakeStep,
      FAKE_MODE: "auth-ready-status"
    }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  const htmlRes = await fetch(`${baseUrl}/ui.html`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /window\.__SIDECAR_BOOT__/);
  assert.match(html, /<title>Step Worker Settings<\/title>/);
  assert.match(html, /id="uiLang"/);
  assert.match(html, /id="defaultModelSelect"/);
  assert.match(html, /value="auto"/);
  assert.match(html, /Decided by Gemini \(auto\)/);
  assert.match(html, /由 Gemini 决定 \(auto\)/);
  assert.match(html, /id="btnClearLogs"/);
  assert.match(html, /color-scheme:\s*dark/);
  assert.match(html, /select,\s*select option/);
  assert.equal(/<code>STEPFUN_/u.test(html), false);

  const unauthorized = await fetch(`${baseUrl}/api/settings`);
  assert.equal(unauthorized.status, 401);

  const headers = { "X-Sidecar-Token": "unit-ui-secret", "Content-Type": "application/json" };
  const badConcurrency = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_MAX_CONCURRENCY: "99" })
  });
  assert.equal(badConcurrency.status, 400);

  const badRelativeRoot = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_ALLOWED_ROOTS: "relative/path" })
  });
  assert.equal(badRelativeRoot.status, 400);

  const badAllowedModelSuffix = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_ALLOWED_MODELS: "step-5:high" })
  });
  assert.equal(badAllowedModelSuffix.status, 400);

  const savedRes = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      STEPFUN_ALLOWED_MODELS: "step-3.5-flash, step-5",
      STEPFUN_DEFAULT_MODEL: "step-5",
      STEPFUN_DEFAULT_EFFORT: "high",
      STEPFUN_MAX_CONCURRENCY: "5",
      STEPFUN_ALLOWED_ROOTS: allowedDir
    })
  });
  assert.equal(savedRes.status, 200);
  const saved = await savedRes.json();
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.effective.allowedModels, ["step-3.5-flash", "step-5"]);
  assert.equal(saved.effective.defaultModel, "step-5");
  assert.equal(saved.effective.defaultEffort, "high");
  assert.equal(saved.effective.maxConcurrency, 5);
  assert.deepEqual(saved.syncedMcpFiles, ["mcp_config.json", "mcp.json"]);

  const mirroredNative = JSON.parse(await readFile(path.join(pluginDir, "mcp_config.json"), "utf8"));
  assert.equal(mirroredNative.mcpServers.stepfun.command, "node");
  assert.equal(mirroredNative.mcpServers.stepfun.env.STEPFUN_MAX_CONCURRENCY, "5");
  assert.equal(mirroredNative.mcpServers.stepfun.env.STEPFUN_STATE_DIR, "${PLUGIN_DATA}/state");

  const statusRes = await fetch(`${baseUrl}/api/status`, { headers: { "X-Sidecar-Token": "unit-ui-secret" } });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ok, true);
  assert.deepEqual(statusJson.status, { status: "ready", provider: "step", authType: "oauth" });
});

test("MCP server hot-reloads settings saved by the sidecar without restart", async (t) => {
  const work = await makeTempDir(t, "hot-reload-");
  const stateDir = path.join(work, "state");
  const projectDir = path.join(work, "repo");
  await mkdir(projectDir, { recursive: true });

  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    syncMcpFiles: false,
    settingsFile: path.join(stateDir, "settings.json")
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages = [];
  let buf = "";
  stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });

  const server = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    endStdout: false,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      STEPFUN_STEP_BIN: fakeStep,
      STEPFUN_STATE_DIR: stateDir,
      STEPFUN_LOG_LEVEL: "silent",
      FAKE_MODE: "auth-ready-status"
    }
  });
  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });

  const rpcCall = async (id, method, params = {}) => {
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const hit = messages.find((m) => m.id === id);
      if (hit) return hit;
      await delay(5);
    }
    throw new Error(`Timed out waiting for RPC id ${id}`);
  };

  // Before saving settings: no allowed roots -> PATH_NOT_ALLOWED.
  const initialDelegate = await rpcCall(1, "tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "check", cwd: projectDir }
  });
  assert.equal(initialDelegate.result.structuredContent.error.code, "PATH_NOT_ALLOWED");

  // Save settings via sidecar HTTP API.
  const saveRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      STEPFUN_ALLOWED_MODELS: "step-3.5-flash,step-5",
      STEPFUN_DEFAULT_EFFORT: "high",
      STEPFUN_MAX_CONCURRENCY: "4",
      STEPFUN_ALLOWED_ROOTS: projectDir
    })
  });
  assert.equal(saveRes.status, 200);

  // Without restarting createMcp, tools/list, stepfun_status, and stepfun_delegate reflect new config.
  const listed = await rpcCall(2, "tools/list", {});
  assert.match(listed.result.tools[0].inputSchema.properties.model.description, /step-3\.5-flash, step-5/);

  const statusRes = await rpcCall(3, "tools/call", { name: "stepfun_status", arguments: {} });
  assert.equal(statusRes.result.structuredContent.status, "ok");
  assert.deepEqual(statusRes.result.structuredContent.result.allowedModels, ["step-3.5-flash", "step-5"]);
  assert.equal(statusRes.result.structuredContent.result.defaultModel, "step-3.5-flash");
  assert.equal(statusRes.result.structuredContent.result.defaultEffort, "high");

  const reloadedDelegate = await rpcCall(4, "tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "check", cwd: projectDir }
  });
  assert.equal(reloadedDelegate.result.structuredContent.status, "ok");
});

test("sidecar supports Step Worker i18n, free-form models, log file rotation/clearing, and auto-allow flag", async (t) => {
  const work = await makeTempDir(t, "logs-and-i18n-");
  const stateDir = path.join(work, "state");
  const logDir = path.join(work, "logs");
  const projectDir = path.join(work, "proj");
  await mkdir(projectDir, { recursive: true });

  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    syncMcpFiles: false,
    settingsFile: path.join(stateDir, "settings.json"),
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      STEPFUN_LOG_DIR: logDir
    }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const baseUrl = `http://127.0.0.1:${port}`;

  // Free-form model list with Chinese comma/newline + Simplified Chinese UI + auto-allow opt-out.
  const saveRes = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      STEPFUN_ALLOWED_MODELS: "step-3.7-flash，step-next-2027\nstep-5",
      STEPFUN_UI_LANG: "zh-CN",
      STEPFUN_AUTO_ALLOW_WORKSPACE: "false",
      STEPFUN_ALLOWED_ROOTS: projectDir
    })
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.deepEqual(saved.effective.allowedModels, ["step-3.7-flash", "step-next-2027", "step-5"]);
  assert.equal(saved.effective.uiLang, "zh-CN");
  assert.equal(saved.effective.autoAllowWorkspace, false);
  assert.equal(saved.logFile, path.join(logDir, "step-worker.log"));

  // Run MCP server with STEPFUN_LOG_DIR and verify sanitized log file creation + clearing.
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const messages = [];
  let buf = "";
  stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });
  const server = createMcp({
    stdin,
    stdout,
    stderr: new PassThrough(),
    endStdout: false,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      STEPFUN_STEP_BIN: fakeStep,
      STEPFUN_STATE_DIR: stateDir,
      STEPFUN_LOG_DIR: logDir,
      STEPFUN_LOG_LEVEL: "info",
      FAKE_MODE: "auth-ready-status"
    }
  });
  t.after(async () => {
    await server.close();
    stdin.destroy();
    stdout.destroy();
  });

  stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "stepfun_status", arguments: {} } })}\n`);
  const deadline = Date.now() + 3000;
  while (!messages.some((m) => m.id === 10) && Date.now() < deadline) await delay(5);

  const settingsAfterLog = await (await fetch(`${baseUrl}/api/settings`)).json();
  assert.ok(settingsAfterLog.logFileBytes > 0);
  const logContent = await readFile(path.join(logDir, "step-worker.log"), "utf8");
  assert.match(logContent, /"tool":"stepfun_status"/);

  const clearRes = await fetch(`${baseUrl}/api/logs/clear`, { method: "POST", body: "{}" });
  assert.equal(clearRes.status, 200);
  const cleared = await clearRes.json();
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.logFileBytes, 0);

  // Partial model-tag save persists across Refresh (GET /api/settings), and "" effort stays "" instead of reverting to "auto".
  await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      STEPFUN_ALLOWED_MODELS: "step-3.7-flash,step-5",
      STEPFUN_DEFAULT_MODEL: "step-5",
      STEPFUN_DEFAULT_EFFORT: ""
    })
  });
  const refreshed = await (await fetch(`${baseUrl}/api/settings`)).json();
  assert.equal(refreshed.settings.STEPFUN_ALLOWED_MODELS, "step-3.7-flash,step-5");
  assert.equal(refreshed.settings.STEPFUN_DEFAULT_MODEL, "step-5");
  assert.equal(refreshed.settings.STEPFUN_DEFAULT_EFFORT, "");
  assert.equal(refreshed.effective.effortMode, "cli");

  // Updating allowed models without passing defaultModel auto-syncs stale defaultModel to first allowed entry.
  const syncedRes = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      STEPFUN_ALLOWED_MODELS: "step-next",
      STEPFUN_DEFAULT_EFFORT: "auto"
    })
  });
  assert.equal(syncedRes.status, 200);
  const synced = await syncedRes.json();
  assert.equal(synced.settings.STEPFUN_DEFAULT_MODEL, "step-next");
  assert.equal(synced.settings.STEPFUN_DEFAULT_EFFORT, "auto");
  assert.equal(synced.effective.effortMode, "auto");
});
