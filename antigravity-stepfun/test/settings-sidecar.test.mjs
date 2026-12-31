import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { autoAllowWorkspaces } from "../hooks/slash-gate.mjs";
import { createSettingsSidecar } from "../sidecars/stepfun_settings/server.mjs";
import { withSettingsLock } from "../sidecars/stepfun_settings/settings-lock.mjs";
import { loadConfig, loadEffectiveConfig } from "../src/config.mjs";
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

test("host state overrides the installed baseline without rewriting the plugin", async (t) => {
  const work = await makeTempDir(t, "sidecar-host-state-");
  const pluginRoot = path.join(work, "plugin");
  const project = path.join(work, "project");
  await Promise.all([mkdir(pluginRoot), mkdir(project)]);
  const template = JSON.stringify({
    mcpServers: { stepfun: { env: {
      STEPFUN_ALLOWED_ROOTS: project,
      STEPFUN_ALLOWED_MODELS: "model-a,model-b",
      STEPFUN_DEFAULT_MODEL: "model-b",
      STEPFUN_DEFAULT_EFFORT: "low",
      STEPFUN_MAX_CONCURRENCY: "3"
    } } }
  });
  for (const name of ["mcp_config.json", "mcp.json"]) {
    await writeFile(path.join(pluginRoot, name), template);
  }
  const token = "test-host-token";
  const env = { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: path.join(work, "data") };
  const initial = loadEffectiveConfig(env).config;
  assert.equal(initial.maxConcurrency, 3);
  assert.equal(initial.defaultModel, "model-b");
  assert.equal(initial.defaultEffort, "low");
  const extraRoot = path.join(work, "second");
  await mkdir(extraRoot);
  const sidecar = createSettingsSidecar({ pluginRoot, env, token });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const base = `http://127.0.0.1:${port}/api`;
  const headers = { "X-Sidecar-Token": token };
  const saved = await fetch(`${base}/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_DEFAULT_EFFORT: "high", STEPFUN_MAX_CONCURRENCY: "6" })
  });
  assert.equal(saved.status, 200);
  const changed = loadEffectiveConfig(env).config;
  assert.equal(changed.defaultEffort, "high");
  assert.equal(changed.maxConcurrency, 6);
  assert.deepEqual(changed.allowedRoots, [project]);
  await autoAllowWorkspaces({ workspacePaths: [extraRoot] }, env);
  assert.deepEqual(loadEffectiveConfig(env).config.allowedRoots, [project, extraRoot]);
  const reset = await fetch(`${base}/reset`, { method: "POST", headers });
  assert.equal(reset.status, 200);
  assert.deepEqual(loadEffectiveConfig(env).config, initial);
  for (const name of ["mcp_config.json", "mcp.json"]) {
    assert.equal(await readFile(path.join(pluginRoot, name), "utf8"), template);
  }
});

test("injected launcher settings never inherit another template's roots or effort", async (t) => {
  const pluginRoot = await makeTempDir(t, "launcher-settings-");
  const env = { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: path.join(pluginRoot, "data") };
  const writeTemplate = (name, settings) => writeFile(path.join(pluginRoot, name), JSON.stringify({
    mcpServers: { stepfun: { env: settings } }
  }));
  await writeTemplate("mcp_config.json", { STEPFUN_ALLOWED_ROOTS: pluginRoot, STEPFUN_DEFAULT_EFFORT: "auto" });
  const empty = loadEffectiveConfig({ ...env, STEPFUN_ALLOWED_ROOTS: "", STEPFUN_DEFAULT_EFFORT: "" }).config;
  assert.deepEqual(empty.allowedRoots, []);
  assert.equal(empty.effortMode, "cli");
  const partial = loadEffectiveConfig({ ...env, STEPFUN_STEP_BIN: fakeStep }).config;
  assert.deepEqual(partial.allowedRoots, []);
  assert.equal(partial.effortMode, "cli");
  const alias = loadEffectiveConfig({ ...env, STEPFUN_DEFAULT_THINKING: "low" }).config;
  assert.deepEqual(alias.allowedRoots, []);
  assert.equal(alias.defaultEffort, "low");
  assert.throws(() => loadEffectiveConfig({ ...env, STEPFUN_DEFAULT_THINKING: "low", STEPFUN_DEFAULT_EFFORT: "high" }),
    { code: "CONFIG_ERROR" });
});

test("template fallback follows the declared manifest rather than trusting the other launcher", async (t) => {
  const pluginRoot = await makeTempDir(t, "manifest-fallback-");
  const env = { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: path.join(pluginRoot, "data") };
  const native = "https://antigravity.google/schemas/v1/plugin.json";
  const portable = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
  const manifest = (schema) => writeFile(path.join(pluginRoot, "plugin.json"), JSON.stringify({ $schema: schema }));
  const writeTemplate = (name, settings) => writeFile(path.join(pluginRoot, name), JSON.stringify({
    mcpServers: { stepfun: { env: settings } }
  }));
  await writeTemplate("mcp_config.json", { STEPFUN_ALLOWED_ROOTS: pluginRoot, STEPFUN_DEFAULT_EFFORT: "auto" });
  await writeTemplate("mcp.json", { STEPFUN_DEFAULT_THINKING: "low" });
  await manifest(portable);
  const portableConfig = loadEffectiveConfig(env).config;
  assert.deepEqual(portableConfig.allowedRoots, []);
  assert.equal(portableConfig.defaultEffort, "low");
  await manifest(native);
  assert.deepEqual(loadEffectiveConfig(env).config.allowedRoots, [pluginRoot]);
  await writeFile(path.join(pluginRoot, "mcp_config.json"), "invalid JSON");
  assert.deepEqual(loadEffectiveConfig(env).config.allowedRoots, []);
});

test("Sidecar displays, saves and resets a native template using the effort alias", async (t) => {
  const pluginRoot = await makeTempDir(t, "alias-template-");
  await writeFile(path.join(pluginRoot, "mcp_config.json"), JSON.stringify({
    mcpServers: { stepfun: { env: { STEPFUN_DEFAULT_THINKING: "low" } } }
  }));
  const env = { PLUGIN_ROOT: pluginRoot, PLUGIN_DATA: path.join(pluginRoot, "data") };
  const sidecar = createSettingsSidecar({ pluginRoot, env, token: "test-host-token" });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const headers = { "X-Sidecar-Token": "test-host-token" };
  const base = `http://127.0.0.1:${port}/api`;
  const initial = await (await fetch(`${base}/settings`, { headers })).json();
  assert.equal(initial.settings.STEPFUN_DEFAULT_EFFORT, "low");
  assert.equal(loadEffectiveConfig(env).config.defaultEffort, "low");
  const saved = await fetch(`${base}/settings`, {
    method: "POST", headers, body: JSON.stringify({ STEPFUN_MAX_CONCURRENCY: "5" })
  });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).effective.defaultEffort, "low");
  const reset = await (await fetch(`${base}/reset`, { method: "POST", headers })).json();
  assert.equal(reset.effective.defaultEffort, "low");
  assert.equal(loadEffectiveConfig(env).config.defaultEffort, "low");

  await writeFile(path.join(pluginRoot, "mcp_config.json"), JSON.stringify({
    mcpServers: { stepfun: { env: { STEPFUN_DEFAULT_EFFORT: "auto", STEPFUN_DEFAULT_THINKING: "low" } } }
  }));
  const conflict = await (await fetch(`${base}/settings`, { headers })).json();
  assert.equal(conflict.configError?.code, "CONFIG_ERROR");
  assert.throws(() => loadEffectiveConfig(env), { code: "CONFIG_ERROR" });
  const corrected = await fetch(`${base}/settings`, {
    method: "POST", headers, body: JSON.stringify({ STEPFUN_DEFAULT_EFFORT: "high" })
  });
  assert.equal(corrected.status, 200);
  assert.equal((await corrected.json()).effective.defaultEffort, "high");
  assert.equal(loadEffectiveConfig(env).config.defaultEffort, "high");
});

test("an explicit canonical effort overrides an inherited alias but not a conflicting launch pair", async (t) => {
  const work = await makeTempDir(t, "effort-override-");
  const env = {
    PLUGIN_DATA: work,
    STEPFUN_DEFAULT_THINKING: "low"
  };
  const sidecar = createSettingsSidecar({ pluginRoot: work, env, token: "test-host-token" });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const url = `http://127.0.0.1:${port}/api/settings`;
  const headers = { "X-Sidecar-Token": "test-host-token" };
  const save = () => fetch(url, {
    method: "POST", headers, body: JSON.stringify({ STEPFUN_DEFAULT_EFFORT: "high" })
  });
  assert.equal((await save()).status, 200);
  assert.equal((await (await save()).json()).effective.defaultEffort, "high");
  assert.equal(loadEffectiveConfig(env).config.defaultEffort, "high");
  assert.throws(() => loadEffectiveConfig({ ...env, PLUGIN_DATA: path.join(work, "other"), STEPFUN_DEFAULT_EFFORT: "medium" }),
    { code: "CONFIG_ERROR" });
});

test("managed sidecar serves UI with a session token when host token is omitted and never writes to the bundle", async (t) => {
  const work = await makeTempDir(t, "sidecar-managed-");
  const env = {
    PLUGIN_ROOT: work,
    PLUGIN_DATA: path.join(work, "data"),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: " ",
    ANTIGRAVITY_SIDECAR_WEB_PORT: "0"
  };
  const sidecar = createSettingsSidecar({ pluginRoot: work, env });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const base = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const uiRes = await fetch(`${base}/ui.html`);
  assert.equal(uiRes.status, 200);
  const uiHtml = await uiRes.text();
  assert.ok(uiHtml.includes(sidecar.token));
  for (const route of ["/api/settings", "/api/status"]) {
    const response = await fetch(`${base}${route}`);
    assert.equal(response.status, 401);
    assert.equal((await response.text()).includes(sidecar.token), false);
  }
  for (const route of ["/api/settings", "/api/reset", "/api/logs/clear"]) {
    const response = await fetch(`${base}${route}`, { method: "POST", body: "{}" });
    assert.equal(response.status, 401);
    await response.arrayBuffer();
  }
  const authed = await fetch(`${base}/api/settings`, {
    headers: { "X-Sidecar-Token": sidecar.token }
  });
  assert.equal(authed.status, 200);
  await authed.arrayBuffer();
  assert.deepEqual(await readdir(work), []);
});

test("standalone Sidecar data is writable without claiming MCP hot reload", async (t) => {
  const work = await makeTempDir(t, "sidecar-private-");
  const data = path.join(work, "data");
  const token = "test-sidecar-token";
  const sidecar = createSettingsSidecar({
    pluginRoot: work,
    env: { ANTIGRAVITY_EXECUTABLE_DATA_DIR: data, ANTIGRAVITY_SIDECAR_UI_TOKEN: token }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const response = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers: { "X-Sidecar-Token": token },
    body: JSON.stringify({ STEPFUN_MAX_CONCURRENCY: "5" })
  });
  assert.equal(response.status, 200);
  const state = await response.json();
  assert.equal(state.settingsFile, path.join(data, "state", "settings.json"));
  assert.equal(state.hotReloaded, false);
  assert.equal(state.effective.maxConcurrency, 5);
  assert.deepEqual(await readdir(work), ["data"]);
});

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

  // GET /ui.html loads on trusted loopback Host without requiring ?token=, injecting boot token.
  for (const suffix of ["", "?token=wrong-token"]) {
    const uiRes = await fetch(`${baseUrl}/ui.html${suffix}`);
    assert.equal(uiRes.status, 200);
    assert.match(await uiRes.text(), /window\.__SIDECAR_BOOT__/);
  }
  const preflight = await fetch(`${baseUrl}/api/settings`, {
    method: "OPTIONS",
    headers: {
      Origin: `http://localhost:${port}`,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type,x-sidecar-token"
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), `http://localhost:${port}`);
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /X-Sidecar-Token/);
  const ipv6Health = await requestWithHost(port, `[::1]:${port}`, undefined, "/health");
  assert.equal(ipv6Health.status, 200);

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
  assert.deepEqual(saved.syncedMcpFiles, []);

  const native = JSON.parse(await readFile(path.join(pluginDir, "mcp_config.json"), "utf8"));
  assert.equal(native.mcpServers.stepfun.command, "node");
  assert.equal(native.mcpServers.stepfun.env.STEPFUN_MAX_CONCURRENCY, "2");
  assert.equal(native.mcpServers.stepfun.env.STEPFUN_STATE_DIR, "${PLUGIN_DATA}/state");

  const statusRes = await fetch(`${baseUrl}/api/status`, { headers: { "X-Sidecar-Token": "unit-ui-secret" } });
  assert.equal(statusRes.status, 200);
  const statusJson = await statusRes.json();
  assert.equal(statusJson.ok, true);
  assert.deepEqual(statusJson.status, { status: "ready", provider: "step", authType: "oauth" });
});

test("standalone sidecar selects the first nonblank token and generates a session token when all are blank", async (t) => {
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
        token,
        env
      });
      const { port } = await sidecar.start();
      t.after(() => sidecar.close());
      const url = `http://127.0.0.1:${port}/api/settings`;
      assert.equal((await fetch(url)).status, 401);
      if (expected) {
        assert.equal(sidecar.token, expected);
      } else {
        assert.match(sidecar.token, /^[a-f0-9]{48}$/u);
        assert.equal((await fetch(url, { headers: { "X-Sidecar-Token": sidecar.token } })).status, 200);
      }
      for (const candidate of new Set(["option", "ui", "auth", "web"])) {
        const response = await fetch(url, { headers: { "X-Sidecar-Token": candidate } });
        assert.equal(response.status, expected && candidate === expected ? 200 : 401);
      }
    });
  }
});

test("sidecar boot data cannot break out of the script element", async (t) => {
  const work = await makeTempDir(t, "sidecar-boot-escaping-");
  const token = "unit-</script><script>alert(1)</script>-secret";
  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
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
    settingsFile: path.join(work, "settings.json"),
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STEPFUN_STEP_BIN: fakeStep },
    runner
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());

  const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
    headers: { "X-Sidecar-Token": sidecar.token }
  });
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
  const response = await fetch(`http://127.0.0.1:${port}/api/status`, {
    headers: { "X-Sidecar-Token": sidecar.token }
  });
  assert.deepEqual(await response.json(), {
    ok: false,
    authenticated: false,
    code: "AUTH_REQUIRED"
  });
});

test("Sidecar limits authentication processes and aborts them on shutdown", { timeout: 5000 }, async (t) => {
  const work = await makeTempDir(t, "sidecar-status-lifecycle-");
  const fourStarted = Promise.withResolvers();
  const signals = [];
  const sidecar = createSettingsSidecar({
    pluginRoot: work,
    settingsFile: path.join(work, "settings.json"),
    env: {},
    runner: ({ signal }) => new Promise((resolve) => {
      signals.push(signal);
      if (signals.length === 4) fourStarted.resolve();
      const finish = () => resolve({ stdout: Buffer.from('{"status":"ready"}') });
      signal?.addEventListener("abort", finish, { once: true });
      setTimeout(finish, 500).unref();
    })
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const url = `http://127.0.0.1:${port}/api/status`;
  const authHeaders = { Connection: "close", "X-Sidecar-Token": sidecar.token };
  const requests = Array.from({ length: 4 }, () => fetch(url, { headers: authHeaders }).then((res) => res.json()));
  await fourStarted.promise;
  const extra = await fetch(url, { headers: authHeaders });
  assert.equal(extra.status, 429);
  await extra.arrayBuffer();
  await sidecar.close();
  await Promise.all(requests);
  assert.equal(signals.length, 4);
  assert.ok(signals.every((signal) => signal.aborted));
  assert.ok((await Promise.all(requests)).every((response) => response.code === "CANCELLED"));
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
    headers: { "Content-Type": "application/json", "X-Sidecar-Token": sidecar.token },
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

test("sidecar instances serialize saves even if the first writer fails", { timeout: 5000 }, async (t) => {
  const work = await makeTempDir(t, "sidecar-instances-");
  const settingsFile = path.join(work, "settings.json");
  const original = { STEPFUN_MAX_CONCURRENCY: "2" };
  await writeFile(settingsFile, JSON.stringify(original));
  await cp(path.join(candidateRoot, "mcp_config.json"), path.join(work, "mcp_config.json"));
  const started = Promise.withResolvers();
  const failWrite = Promise.withResolvers();
  const first = createSettingsSidecar({
    pluginRoot: work,
    settingsFile,
    env: {},
    writeFileAtomic: async (filePath, content) => {
      assert.equal(filePath, settingsFile);
      started.resolve();
      await failWrite.promise;
      throw new Error("injected settings write failure");
    }
  });
  const second = createSettingsSidecar({ pluginRoot: work, settingsFile, env: {} });
  const a = await first.start();
  const b = await second.start();
  t.after(async () => {
    failWrite.resolve();
    await Promise.all([first.close(), second.close()]);
  });
  const save = (sidecar, port, body) => fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers: { "X-Sidecar-Token": sidecar.token },
    body: JSON.stringify(body)
  });

  const firstSave = save(first, a.port, { STEPFUN_MAX_CONCURRENCY: "5" });
  await started.promise;
  const secondStarted = once(second.server, "request");
  let secondFinished = false;
  const secondSave = save(second, b.port, { STEPFUN_DEFAULT_EFFORT: "high" }).then((response) => {
    secondFinished = true;
    return response;
  });
  await secondStarted;
  await delay(40);
  assert.equal(secondFinished, false);
  assert.deepEqual(JSON.parse(await readFile(settingsFile, "utf8")), original);
  failWrite.resolve();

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
      headers: { "X-Sidecar-Token": sidecar.token },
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

test("failed state writes leave existing settings and installed configs untouched", async (t) => {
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

  let failNext = true;
  const sidecar = createSettingsSidecar({
    pluginRoot: pluginDir,
    settingsFile,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, STEPFUN_STEP_BIN: fakeStep },
    writeFileAtomic: async (filePath, content) => {
      assert.equal(filePath, settingsFile);
      if (failNext) {
        failNext = false;
        throw new Error("injected settings write failure");
      }
      await writeFile(`${filePath}.new`, content, { flag: "wx", mode: 0o600 });
      await rename(`${filePath}.new`, filePath);
    }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const save = () => fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Sidecar-Token": sidecar.token },
    body: JSON.stringify({ STEPFUN_MAX_CONCURRENCY: "5" })
  });

  const failedResponse = await save();
  assert.equal(failedResponse.status, 500);
  const failedBody = await failedResponse.text();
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
  assert.deepEqual(retry.syncedMcpFiles, []);

  const settingsBeforeReset = await readFile(settingsFile, "utf8");
  const mcpConfigBeforeReset = await readFile(mcpConfigFile, "utf8");
  const mcpBeforeReset = await readFile(mcpFile, "utf8");
  const reset = async () => {
    const response = await fetch(`http://127.0.0.1:${port}/api/reset`, {
      method: "POST",
      headers: { "X-Sidecar-Token": sidecar.token }
    });
    return { status: response.status, body: await response.json() };
  };
  await rm(settingsFile);
  await mkdir(settingsFile);
  await writeFile(path.join(settingsFile, "keep"), "unchanged");
  const failedReset = await reset();
  assert.equal(failedReset.status, 500);
  assert.equal(await readFile(path.join(settingsFile, "keep"), "utf8"), "unchanged");
  await rm(settingsFile, { recursive: true });
  await writeFile(settingsFile, settingsBeforeReset);

  assert.equal(await readFile(mcpConfigFile, "utf8"), mcpConfigBeforeReset);
  assert.equal(await readFile(mcpFile, "utf8"), mcpBeforeReset);

  const successfulReset = await reset();
  assert.equal(successfulReset.status, 200);
  assert.equal(successfulReset.body.hasOverrides, false);
  await assert.rejects(readFile(settingsFile, "utf8"), { code: "ENOENT" });
});

test("MCP server hot-reloads settings saved by the sidecar without restart", async (t) => {
  const work = await makeTempDir(t, "hot-reload-");
  const stateDir = path.join(work, "state");
  const projectDir = path.join(work, "repo");
  await mkdir(projectDir, { recursive: true });

  const sidecar = createSettingsSidecar({
    pluginRoot: candidateRoot,
    settingsFile: path.join(stateDir, "settings.json"),
    env: {}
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
    headers: { "Content-Type": "application/json", "X-Sidecar-Token": sidecar.token },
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
  const authHeaders = { "X-Sidecar-Token": sidecar.token };
  const saveRes = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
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

  const settingsAfterLog = await (await fetch(`${baseUrl}/api/settings`, { headers: authHeaders })).json();
  assert.ok(settingsAfterLog.logFileBytes > 0);
  const logContent = await readFile(path.join(logDir, "step-worker.log"), "utf8");
  assert.match(logContent, /"tool":"stepfun_status"/);

  const clearRes = await fetch(`${baseUrl}/api/logs/clear`, { method: "POST", headers: authHeaders, body: "{}" });
  assert.equal(clearRes.status, 200);
  const cleared = await clearRes.json();
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.logFileBytes, 0);

  // Partial model-tag save persists across Refresh (GET /api/settings), and "" effort stays "" instead of reverting to "auto".
  await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
    body: JSON.stringify({
      STEPFUN_ALLOWED_MODELS: "step-3.7-flash,step-5",
      STEPFUN_DEFAULT_MODEL: "step-5",
      STEPFUN_DEFAULT_EFFORT: ""
    })
  });
  const refreshed = await (await fetch(`${baseUrl}/api/settings`, { headers: authHeaders })).json();
  assert.equal(refreshed.settings.STEPFUN_ALLOWED_MODELS, "step-3.7-flash,step-5");
  assert.equal(refreshed.settings.STEPFUN_DEFAULT_MODEL, "step-5");
  assert.equal(refreshed.settings.STEPFUN_DEFAULT_EFFORT, "");
  assert.equal(refreshed.effective.effortMode, "cli");

  // Updating allowed models without passing defaultModel auto-syncs stale defaultModel to first allowed entry.
  const syncedRes = await fetch(`${baseUrl}/api/settings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders },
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

test("empty STEPFUN_DEFAULT_EFFORT override does not snap back to legacy STEPFUN_DEFAULT_THINKING", async (t) => {
  const work = await makeTempDir(t, "sidecar-legacy-effort-");
  const settingsFile = path.join(work, "settings.json");
  const sidecar = createSettingsSidecar({
    pluginRoot: work,
    settingsFile,
    env: { STEPFUN_DEFAULT_THINKING: "high" }
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const headers = { "Content-Type": "application/json", "X-Sidecar-Token": sidecar.token };
  const saveRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_DEFAULT_EFFORT: "" })
  });
  assert.equal(saveRes.status, 200);
  const refreshed = await (await fetch(`http://127.0.0.1:${port}/api/settings`, { headers })).json();
  assert.equal(refreshed.settings.STEPFUN_DEFAULT_EFFORT, "");
  assert.equal(refreshed.effective.effortMode, "cli");
});

test("partial allowed-models save preserves a non-thinking :tag default model", async (t) => {
  const work = await makeTempDir(t, "sidecar-model-tag-");
  const sidecar = createSettingsSidecar({
    pluginRoot: work,
    settingsFile: path.join(work, "settings.json"),
    env: {}
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());
  const headers = { "Content-Type": "application/json", "X-Sidecar-Token": sidecar.token };
  await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_ALLOWED_MODELS: "base-a,custom:v2", STEPFUN_DEFAULT_MODEL: "custom:v2" })
  });
  const partial = await (await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "POST",
    headers,
    body: JSON.stringify({ STEPFUN_ALLOWED_MODELS: "base-a,custom:v2,base-b" })
  })).json();
  assert.equal(partial.settings.STEPFUN_DEFAULT_MODEL, "custom:v2");
});

test("sidecar accepts reverse-proxied loopback hosts and desktop webview origins while rejecting external domains", async (t) => {
  const work = await makeTempDir(t, "sidecar-proxy-origin-");
  const sidecar = createSettingsSidecar({
    pluginRoot: work,
    settingsFile: path.join(work, "settings.json"),
    env: {}
  });
  const { port } = await sidecar.start();
  t.after(() => sidecar.close());

  const send = (method, reqPath, headers) => new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port,
      method,
      path: reqPath,
      agent: false,
      headers
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8")
      }));
    });
    req.on("error", reject);
    req.end();
  });

  for (const host of ["localhost:5387", "127.0.0.1:44444", "localhost", "sidecar.localhost:5387", "[::1]:5387"]) {
    assert.equal((await send("GET", "/health", { Host: host })).status, 200, host);
    assert.equal((await send("GET", "/ui.html", { Host: host })).status, 200, host);
    assert.equal((await send("GET", "/api/settings", { Host: host, "X-Sidecar-Token": sidecar.token })).status, 200, host);
  }

  for (const origin of [
    "http://localhost:5387",
    "https://127.0.0.1:5387",
    "http://sidecar.localhost:5387",
    "vscode-webview://step-worker",
    "app://antigravity",
    "antigravity://panel",
    "file://"
  ]) {
    const uiRes = await send("GET", "/ui.html", { Host: "localhost:5387", Origin: origin });
    assert.equal(uiRes.status, 200, origin);
    const optRes = await send("OPTIONS", "/api/settings", { Host: "localhost:5387", Origin: origin });
    assert.equal(optRes.status, 204, origin);
    assert.equal(optRes.headers["access-control-allow-origin"], origin);
    const apiRes = await send("GET", "/api/settings", {
      Host: "localhost:5387",
      Origin: origin,
      "X-Sidecar-Token": sidecar.token
    });
    assert.equal(apiRes.status, 200, origin);
  }

  for (const host of ["evil.example:5387", "localhost.evil.example:5387", "127.0.0.1:99999"]) {
    const res = await send("GET", "/ui.html", { Host: host });
    assert.equal(res.status, 403, host);
    assert.equal(res.body.includes(sidecar.token), false);
  }

  for (const origin of ["https://evil.example", "http://localhost.evil.example:5387", "null", "http://user:pass@localhost:5387"]) {
    const res = await send("GET", "/ui.html", { Host: "localhost:5387", Origin: origin });
    assert.equal(res.status, 403, origin);
    assert.equal(res.body.includes(sidecar.token), false);
  }
});
