import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createSettingsSidecar } from "../sidecars/stepfun_settings/server.mjs";
import { withSettingsLock } from "../sidecars/stepfun_settings/settings-lock.mjs";
import { loadConfig } from "../src/config.mjs";
import { ServiceError } from "../src/errors.mjs";
import { createMcp } from "../src/server.mjs";
import { StepFunService } from "../src/service.mjs";
import { candidateRoot, fakeStep, makeTempDir } from "../test-utils/helpers.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function requestWithHost(port, host, token, requestPath = "/api/settings") {
  return new Promise((resolve, reject) => {
    const req = http.get({
      hostname: "127.0.0.1",
      port,
      path: requestPath,
      agent: false,
      headers: token === undefined ? { Host: host } : { Host: host, "X-Sidecar-Token": token }
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    req.on("error", reject);
  });
}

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

  for (const route of ["/health", "/healthz"]) {
    const health = await fetch(`${baseUrl}${route}`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("access-control-allow-origin"), null);
    assert.equal((await health.json()).ok, true);
    const badHost = await requestWithHost(port, `evil.example:${port}`, undefined, route);
    assert.equal(badHost.status, 403);
    const badOrigin = await fetch(`${baseUrl}${route}`, { headers: { Origin: "https://evil.example" } });
    assert.equal(badOrigin.status, 403);
    assert.equal(badOrigin.headers.get("access-control-allow-origin"), null);
  }

  for (const suffix of ["", "?token=wrong-token"]) {
    const rejectedUi = await fetch(`${baseUrl}/ui.html${suffix}`);
    assert.equal(rejectedUi.status, 401);
    assert.equal((await rejectedUi.text()).includes("unit-ui-secret"), false);
  }
  const wrongHeaderUi = await fetch(`${baseUrl}/ui.html`, {
    headers: { "X-Sidecar-Token": "wrong-token" }
  });
  assert.equal(wrongHeaderUi.status, 401);
  assert.equal((await wrongHeaderUi.text()).includes("unit-ui-secret"), false);

  const htmlRes = await fetch(`${baseUrl}/ui.html?token=unit-ui-secret`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /window\.__SIDECAR_BOOT__/);
  assert.match(html, /unit-ui-secret/);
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

  const headerHtmlRes = await fetch(`${baseUrl}/ui.html`, {
    headers: { "X-Sidecar-Token": "unit-ui-secret" }
  });
  assert.equal(headerHtmlRes.status, 200);
  assert.match(await headerHtmlRes.text(), /unit-ui-secret/);

  const unauthorized = await fetch(`${baseUrl}/api/settings`);
  assert.equal(unauthorized.status, 401);
  const wrongToken = await fetch(`${baseUrl}/api/settings`, {
    headers: { "X-Sidecar-Token": "wrong-token" }
  });
  assert.equal(wrongToken.status, 401);

  const externalOrigin = await fetch(`${baseUrl}/api/settings`, {
    headers: { "X-Sidecar-Token": "unit-ui-secret", Origin: "https://evil.example" }
  });
  assert.equal(externalOrigin.status, 403);
  assert.equal(externalOrigin.headers.get("access-control-allow-origin"), null);
  const externalUi = await fetch(`${baseUrl}/ui.html?token=unit-ui-secret`, {
    headers: { Origin: "https://evil.example" }
  });
  assert.equal(externalUi.status, 403);
  assert.equal((await externalUi.text()).includes("unit-ui-secret"), false);

  const rebinding = await requestWithHost(port, `evil.example:${port}`, "unit-ui-secret");
  assert.equal(rebinding.status, 403);
  assert.equal(rebinding.body.includes("unit-ui-secret"), false);

  const sameOrigin = await fetch(`${baseUrl}/api/settings`, {
    headers: { "X-Sidecar-Token": "unit-ui-secret", Origin: baseUrl }
  });
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get("access-control-allow-origin"), baseUrl);
  await sameOrigin.arrayBuffer();

  const localhost = await fetch(`http://localhost:${port}/api/settings`, {
    headers: { "X-Sidecar-Token": "unit-ui-secret" }
  });
  assert.equal(localhost.status, 200);
  await localhost.arrayBuffer();

  const headers = { "X-Sidecar-Token": "unit-ui-secret", "Content-Type": "application/json" };
  const malformed = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers,
    body: "private-invalid-json-fragment"
  });
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.text()).includes("private-invalid-json-fragment"), false);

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

test("sidecar selects the first nonblank token and permits access when all are blank", async (t) => {
  const work = await makeTempDir(t, "sidecar-tokens-");
  const aliases = {
    ANTIGRAVITY_SIDECAR_UI_TOKEN: " ui ",
    ANTIGRAVITY_SIDECAR_AUTH_TOKEN: " auth ",
    ANTIGRAVITY_SIDECAR_WEB_TOKEN: " web "
  };
  for (const [name, token, env, expected] of [
    ["explicit token", " option ", aliases, "option"],
    ["empty option", "", aliases, "ui"],
    ["blank option and UI alias", "  ", { ...aliases, ANTIGRAVITY_SIDECAR_UI_TOKEN: " " }, "auth"],
    ["blank auth alias", undefined, { ...aliases, ANTIGRAVITY_SIDECAR_UI_TOKEN: "", ANTIGRAVITY_SIDECAR_AUTH_TOKEN: "\t" }, "web"],
    ["all blank", " ", { ANTIGRAVITY_SIDECAR_UI_TOKEN: " ", ANTIGRAVITY_SIDECAR_AUTH_TOKEN: "", ANTIGRAVITY_SIDECAR_WEB_TOKEN: "\n" }, ""]
  ]) {
    await t.test(name, async (t) => {
      const sidecar = createSettingsSidecar({
        pluginRoot: work,
        settingsFile: path.join(work, "settings.json"),
        syncMcpFiles: false,
        token,
        env
      });
      const { port } = await sidecar.start();
      t.after(() => sidecar.close());
      const url = `http://127.0.0.1:${port}/api/settings`;
      assert.equal((await fetch(url)).status, expected ? 401 : 200);
      for (const candidate of new Set(["option", "ui", "auth", "web"])) {
        const response = await fetch(url, { headers: { "X-Sidecar-Token": candidate } });
        assert.equal(response.status, !expected || candidate === expected ? 200 : 401);
      }
    });
  }
});

test("sidecar boot data cannot break out of the script element", async (t) => {
  const work = await makeTempDir(t, "sidecar-boot-escaping-");
  const token = "unit-</script><script>alert(1)</script>-secret";
  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    syncMcpFiles: false,
    settingsFile: path.join(work, "settings.json"),
    token
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const response = await fetch(`http://127.0.0.1:${port}/ui.html?token=${encodeURIComponent(token)}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  const html = await response.text();
  assert.equal(html.includes(token), false);
  assert.match(html, /unit-\\u003c\/script\\u003e\\u003cscript\\u003e/);
});

test("sidecar rejects unknown auth status with the same code as MCP", async (t) => {
  const work = await makeTempDir(t, "sidecar-unknown-status-");
  const raw = {
    stdout: Buffer.from(JSON.stringify({ status: "mystery", provider: "step" })),
    stderrTruncated: false,
    exitCode: 0
  };
  const runner = async () => raw;
  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    syncMcpFiles: false,
    settingsFile: path.join(work, "settings.json"),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STEPFUN_STEP_BIN: fakeStep },
    runner
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());

  const response = await fetch(`http://127.0.0.1:${port}/api/status`);
  assert.equal(response.status, 200);
  const sidecarResult = await response.json();
  assert.deepEqual(sidecarResult, {
    ok: false,
    authenticated: false,
    code: "AUTH_CHECK_FAILED"
  });

  const mcpService = new StepFunService(loadConfig({ STEPFUN_LOG_LEVEL: "silent" }), { runner });
  assert.throws(
    () => mcpService.statusResult(raw),
    (error) => error.code === sidecarResult.code
  );
});

test("sidecar preserves AUTH_REQUIRED for nonzero CLI error events", async (t) => {
  const work = await makeTempDir(t, "sidecar-nonzero-auth-");
  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    syncMcpFiles: false,
    settingsFile: path.join(work, "settings.json"),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STEPFUN_STEP_BIN: fakeStep },
    runner: async () => {
      const error = new ServiceError("CLI_EXIT_NONZERO", "The StepFun CLI exited unsuccessfully.");
      error.cliOutput = Buffer.from(JSON.stringify({ type: "error", status: "not_ready" }));
      throw error;
    }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const response = await fetch(`http://127.0.0.1:${port}/api/status`);
  assert.deepEqual(await response.json(), {
    ok: false,
    authenticated: false,
    code: "AUTH_REQUIRED"
  });
});

test("concurrent sidecar saves preserve partial updates", async (t) => {
  const work = await makeTempDir(t, "sidecar-concurrent-save-");
  const settingsFile = path.join(work, "settings.json");
  let releaseFirstWrite;
  let markFirstWrite;
  const firstWriteStarted = new Promise((resolve) => { markFirstWrite = resolve; });
  const firstWriteBlocked = new Promise((resolve) => { releaseFirstWrite = resolve; });
  let writes = 0;
  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    syncMcpFiles: false,
    settingsFile,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STEPFUN_STEP_BIN: fakeStep },
    writeFileAtomic: async (filePath, content) => {
      writes += 1;
      if (writes === 1) {
        markFirstWrite();
        await firstWriteBlocked;
      }
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content, "utf8");
    }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const save = (body) => fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });

  const first = save({ STEPFUN_MAX_CONCURRENCY: "3" });
  await firstWriteStarted;
  const second = save({ STEPFUN_DEFAULT_EFFORT: "high" });
  await delay(20);
  releaseFirstWrite();
  const responses = await Promise.all([first, second]);
  assert.ok(responses.every((response) => response.status === 200));
  const saved = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(saved.STEPFUN_MAX_CONCURRENCY, "3");
  assert.equal(saved.STEPFUN_DEFAULT_EFFORT, "high");
});

test("settings lock excludes another process, times out, and reclaims a dead PID", async (t) => {
  const work = await makeTempDir(t, "sidecar-process-lock-");
  const settingsFile = path.join(work, "settings.json");
  const lockPath = `${settingsFile}.lock`;
  const child = await withSettingsLock(settingsFile, async () => {
    const tickets = await readdir(lockPath);
    assert.equal(tickets.length, 1);
    assert.match(tickets[0], new RegExp(`^1-${process.pid}-[a-f0-9-]+\\.ticket$`));
    return spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { withSettingsLock } from "./sidecars/stepfun_settings/settings-lock.mjs";
      await withSettingsLock(process.argv[1], () => {}, { timeoutMs: 50 });
    `, settingsFile], { cwd: candidateRoot, encoding: "utf8", timeout: 3000 });
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /Timed out waiting for the settings lock/);

  // Exit from inside the callback without running finally, as after a crash.
  const crashed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { withSettingsLock } from "./sidecars/stepfun_settings/settings-lock.mjs";
    await withSettingsLock(process.argv[1], () => process.exit(23));
  `, settingsFile], { cwd: candidateRoot, encoding: "utf8", timeout: 3000 });
  assert.equal(crashed.status, 23, crashed.stderr);
  const abandoned = path.join(lockPath, `0-${child.pid}-12345678-abcd-4000-8000-123456789abc.choosing`);
  await writeFile(abandoned, "", { flag: "wx" });
  await withSettingsLock(settingsFile, async () => {
    assert.equal((await readdir(lockPath)).length, 1);
  });
  assert.deepEqual(await readdir(lockPath), []);
});

test("a live ticket is never reclaimed while its owner is choosing or writing", async (t) => {
  const work = await makeTempDir(t, "sidecar-live-lock-");
  const settingsFile = path.join(work, "settings.json");
  const lockPath = `${settingsFile}.lock`;
  await mkdir(lockPath);
  const choosing = path.join(lockPath, `0-${process.pid}-00000000-abcd-4000-8000-123456789abc.choosing`);
  await writeFile(choosing, "", { flag: "wx" });
  const holding = Promise.withResolvers();
  const release = Promise.withResolvers();
  let entered = false;
  let waiting;
  const owner = withSettingsLock(settingsFile, async () => {
    holding.resolve();
    await release.promise;
  });
  try {
    await delay(60);
    assert.equal(entered, false);
    assert.ok((await readdir(lockPath)).includes(path.basename(choosing)));
    await rm(choosing);
    await holding.promise;
    waiting = withSettingsLock(settingsFile, () => { entered = true; });
    await delay(60);
    assert.equal(entered, false);
  } finally {
    release.resolve();
    await rm(choosing, { force: true });
    await Promise.all([owner, waiting]);
  }
  assert.equal(entered, true);
});

test("sidecar instances exclude each other through partial writes and rollback", { timeout: 5000 }, async (t) => {
  const work = await makeTempDir(t, "sidecar-instances-");
  const settingsFile = path.join(work, "settings.json");
  const original = { STEPFUN_MAX_CONCURRENCY: "2" };
  await writeFile(settingsFile, JSON.stringify(original));
  await cp(path.join(candidateRoot, "mcp_config.json"), path.join(work, "mcp_config.json"));
  const partial = Promise.withResolvers();
  const failWrite = Promise.withResolvers();
  const rollback = Promise.withResolvers();
  const finishRollback = Promise.withResolvers();
  let firstWrite = true;
  const first = createSettingsSidecar({
    pluginRoot: work,
    settingsFile,
    env: {},
    writeFileAtomic: async (filePath, content) => {
      if (filePath !== settingsFile) throw new Error("injected MCP write failure");
      if (firstWrite) {
        firstWrite = false;
        await writeFile(filePath, content);
        partial.resolve();
        await failWrite.promise;
      } else {
        rollback.resolve();
        await finishRollback.promise;
        await writeFile(filePath, content);
      }
    }
  });
  const second = createSettingsSidecar({ pluginRoot: work, settingsFile, syncMcpFiles: false, env: {} });
  const a = await first.start();
  const b = await second.start();
  t.after(async () => {
    failWrite.resolve();
    finishRollback.resolve();
    await Promise.all([first.close(), second.close()]);
  });
  const save = (port, body) => fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    body: JSON.stringify(body)
  });

  const firstSave = save(a.port, { STEPFUN_MAX_CONCURRENCY: "5" });
  await partial.promise;
  const secondStarted = once(second.server, "request");
  let secondFinished = false;
  const secondSave = save(b.port, { STEPFUN_DEFAULT_EFFORT: "high" }).then((response) => {
    secondFinished = true;
    return response;
  });
  await secondStarted;
  await delay(40);
  assert.equal(secondFinished, false);
  failWrite.resolve();
  await rollback.promise;
  await delay(40);
  assert.equal(secondFinished, false);
  finishRollback.resolve();

  const [failed, saved] = await Promise.all([firstSave, secondSave]);
  assert.equal(failed.status, 500);
  await failed.arrayBuffer();
  assert.equal(saved.status, 200);
  const expected = { ...original, STEPFUN_DEFAULT_EFFORT: "high" };
  assert.equal((await saved.json()).effective.maxConcurrency, 2);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), expected);
  // The success response can reach the client just before the lock's finally block.
  await withSettingsLock(settingsFile, () => {}, { timeoutMs: 500 });
});

const posixOnly = { skip: process.platform === "win32" };
const fileMode = async (filePath) => (await stat(filePath)).mode & 0o777;

test("POSIX sidecar writes private new files and retains existing modes", posixOnly, async (t) => {
  const work = await makeTempDir(t, "sidecar-modes-");
  const settingsFile = path.join(work, "settings.json");
  const mcpFile = path.join(work, "mcp_config.json");
  await cp(path.join(candidateRoot, "mcp_config.json"), mcpFile);
  await chmod(mcpFile, 0o640);
  const sidecar = createSettingsSidecar({ pluginRoot: work, settingsFile, env: {} });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const save = async (maxConcurrency) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: "POST",
      body: JSON.stringify({ STEPFUN_MAX_CONCURRENCY: maxConcurrency })
    });
    assert.equal(response.status, 200);
    assert.equal(await fileMode(settingsFile), maxConcurrency === "3" ? 0o600 : 0o604);
    assert.equal(await fileMode(mcpFile), 0o640);
  };
  await save("3");
  await chmod(settingsFile, 0o604);
  await save("4");
});

test("sidecar rolls back every settings file after a later write fails", async (t) => {
  const work = await makeTempDir(t, "sidecar-write-rollback-");
  const pluginDir = path.join(work, "plugin");
  const stateDir = path.join(work, "state");
  const settingsFile = path.join(stateDir, "settings.json");
  const mcpConfigFile = path.join(pluginDir, "mcp_config.json");
  const mcpFile = path.join(pluginDir, "mcp.json");
  await mkdir(pluginDir, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await cp(path.join(candidateRoot, "mcp_config.json"), mcpConfigFile);
  await cp(path.join(candidateRoot, "mcp.json"), mcpFile);
  const originalSettings = "{\"STEPFUN_MAX_CONCURRENCY\":\"2\"}\n";
  await writeFile(settingsFile, originalSettings, "utf8");
  if (process.platform !== "win32") await chmod(settingsFile, 0o640);
  const originalMcpConfig = await readFile(mcpConfigFile, "utf8");
  const originalMcp = await readFile(mcpFile, "utf8");

  let failureInjected = false;
  const sidecar = createSettingsSidecar({
    pluginRoot: pluginDir,
    settingsFile,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STEPFUN_STEP_BIN: fakeStep },
    writeFileAtomic: async (filePath, content, mode) => {
      if (!failureInjected && filePath === mcpFile) {
        failureInjected = true;
        throw new Error("injected settings write failure");
      }
      await mkdir(path.dirname(filePath), { recursive: true });
      await writeFile(filePath, content, "utf8");
      if (mode !== undefined) await chmod(filePath, mode);
      if (filePath === settingsFile && !failureInjected) await chmod(filePath, 0o600);
    }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const save = () => fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ STEPFUN_MAX_CONCURRENCY: "5" })
  });

  const failedResponse = await save();
  assert.equal(failedResponse.status, 500);
  const failedBody = await failedResponse.text();
  assert.equal(failureInjected, true);
  assert.equal(JSON.parse(failedBody).ok, false);
  assert.equal(failedBody.includes("injected settings write failure"), false);
  assert.equal(await readFile(settingsFile, "utf8"), originalSettings);
  if (process.platform !== "win32") assert.equal(await fileMode(settingsFile), 0o640);
  assert.equal(await readFile(mcpConfigFile, "utf8"), originalMcpConfig);
  assert.equal(await readFile(mcpFile, "utf8"), originalMcp);

  const retryResponse = await save();
  assert.equal(retryResponse.status, 200);
  const retry = await retryResponse.json();
  assert.equal(retry.ok, true);
  assert.equal(retry.effective.maxConcurrency, 5);
  assert.deepEqual(retry.syncedMcpFiles, ["mcp_config.json", "mcp.json"]);

  const settingsBeforeReset = await readFile(settingsFile, "utf8");
  const mcpConfigBeforeReset = await readFile(mcpConfigFile, "utf8");
  const mcpBeforeReset = await readFile(mcpFile, "utf8");
  failureInjected = false;
  const reset = () => fetch(`http://127.0.0.1:${port}/api/reset`, {
    method: "POST",
    body: "{}"
  });
  const failedReset = await reset();
  assert.equal(failedReset.status, 500);
  await failedReset.arrayBuffer();
  assert.equal(await readFile(settingsFile, "utf8"), settingsBeforeReset);
  if (process.platform !== "win32") assert.equal(await fileMode(settingsFile), 0o640);
  assert.equal(await readFile(mcpConfigFile, "utf8"), mcpConfigBeforeReset);
  assert.equal(await readFile(mcpFile, "utf8"), mcpBeforeReset);

  const successfulReset = await reset();
  assert.equal(successfulReset.status, 200);
  assert.equal((await successfulReset.json()).hasOverrides, false);
  await assert.rejects(readFile(settingsFile, "utf8"), { code: "ENOENT" });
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
  assert.equal(saveRes.headers.get("access-control-allow-origin"), null);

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

  const externalWithoutToken = await fetch(`${baseUrl}/api/settings`, {
    headers: { Origin: "https://evil.example" }
  });
  assert.equal(externalWithoutToken.status, 403);
  assert.equal(externalWithoutToken.headers.get("access-control-allow-origin"), null);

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
