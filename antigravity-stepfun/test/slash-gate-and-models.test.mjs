import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, cp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TOOLS } from "../contracts/index.mjs";
import { withSettingsLock } from "../sidecars/stepfun_settings/settings-lock.mjs";
import { autoAllowWorkspaces, evaluateHookPayload } from "../hooks/slash-gate.mjs";
import { delegateArgv } from "../src/argv.mjs";
import { loadConfig, resolveSettingsFilePath } from "../src/config.mjs";
import { validateToolArguments } from "../src/validation.mjs";
import { candidateRoot, makeTempDir, startServer, toolResult } from "../test-utils/helpers.mjs";

const hookPath = fileURLToPath(new URL("../hooks/slash-gate.mjs", import.meta.url));

test("slash-gate hook denies StepFun calls without /step-worker and allows when present", async () => {
  const stepfunToolNames = [
    "mcp_antigravity-stepfun_stepfun_stepfun_delegate",
    "stepfun_delegate",
    "stepfun_status"
  ];
  for (const name of stepfunToolNames) {
    const denied = await evaluateHookPayload({ toolCall: { name, args: {} }, lastUserInput: "please refactor src/" });
    assert.equal(denied.decision, "deny");
    assert.match(denied.reason, /\/step-worker/);
  }

  const lazyDenied = await evaluateHookPayload({
    toolCall: { name: "call_mcp_tool", args: { ServerName: "antigravity-stepfun_stepfun", ToolName: "stepfun_delegate" } },
    lastUserInput: "run stepfun"
  });
  assert.equal(lazyDenied.decision, "deny");

  const lazyByToolDenied = await evaluateHookPayload({
    toolCall: { name: "call_mcp_tool", args: { ServerName: "custom", ToolName: "stepfun_status" } },
    lastUserInput: "check status"
  });
  assert.equal(lazyByToolDenied.decision, "deny");

  for (const prompt of [
    "/step-worker refactor auth",
    "  /step-worker",
    "请运行 /step-worker 检查代码",
    "/step-worker：请帮我审查",
    "/step-worker、重构；继续"
  ]) {
    assert.deepEqual(
      await evaluateHookPayload({ toolCall: { name: "mcp_antigravity-stepfun_stepfun_stepfun_delegate", args: {} }, lastUserInput: prompt }),
      { decision: "allow" }
    );
    assert.deepEqual(
      await evaluateHookPayload({
        toolCall: { name: "call_mcp_tool", args: { ServerName: "antigravity-stepfun_stepfun", ToolName: "stepfun_delegate" } },
        lastUserInput: prompt
      }),
      { decision: "allow" }
    );
  }

  for (const falsePositive of ["/step-worker2 do this", "foo/step-worker bar", "/step-workers"]) {
    assert.equal(
      (await evaluateHookPayload({ toolCall: { name: "stepfun_delegate", args: {} }, lastUserInput: falsePositive })).decision,
      "deny"
    );
  }

  for (const otherTool of [
    { name: "read_file", args: { Path: "/tmp/x" } },
    { name: "run_command", args: { CommandLine: "ls" } },
    { name: "call_mcp_tool", args: { ServerName: "other_server", ToolName: "search" } },
    { name: "call_mcp_tool", args: { ServerName: "agy-fast_fast", ToolName: "batch_search" } }
  ]) {
    assert.deepEqual(await evaluateHookPayload({ toolCall: otherTool, lastUserInput: "no slash command" }), { decision: "allow" });
  }
});

test("full delegation requests host approval without granting new workspaces", async (t) => {
  const env = { PLUGIN_DATA: await makeTempDir(t, "full-approval-") };
  const input = { profile: "full", approvalMode: "allow" };
  for (const toolCall of [
    { name: "mcp_antigravity-stepfun_stepfun_stepfun_delegate", args: input },
    { name: "call_mcp_tool", args: { ServerName: "antigravity-stepfun_stepfun", ToolName: "stepfun_delegate", Arguments: input } }
  ]) {
    const denied = await evaluateHookPayload({ toolCall, lastUserInput: "check status", workspacePaths: [env.PLUGIN_DATA] }, env);
    assert.equal(denied.decision, "deny");
    const decision = await evaluateHookPayload({ toolCall, lastUserInput: "/step-worker run tests", workspacePaths: [env.PLUGIN_DATA] }, env);
    assert.equal(decision.decision, "force_ask");
    assert.match(decision.reason, /shell/);
    await assert.rejects(readFile(resolveSettingsFilePath(env)), { code: "ENOENT" });
  }
});

test("slash-gate hook subprocess reads stdin JSON and prints decision JSON", () => {
  const deniedRun = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({ toolCall: { name: "stepfun_delegate", args: {} }, lastUserInput: "fix tests" }),
    encoding: "utf8"
  });
  assert.equal(deniedRun.status, 0);
  assert.equal(JSON.parse(deniedRun.stdout).decision, "deny");

  const allowedRun = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({ toolCall: { name: "stepfun_delegate", args: {} }, lastUserInput: "/step-worker fix tests" }),
    encoding: "utf8"
  });
  assert.equal(allowedRun.status, 0);
  assert.deepEqual(JSON.parse(allowedRun.stdout), { decision: "allow" });

  const otherMcpRun = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({
      toolCall: { name: "call_mcp_tool", args: { ServerName: "agy-fast_fast", ToolName: "batch_search" } },
      lastUserInput: "search files"
    }),
    encoding: "utf8"
  });
  assert.equal(otherMcpRun.status, 0);
  assert.deepEqual(JSON.parse(otherMcpRun.stdout), { decision: "allow" });

  for (const badInput of ["", "{not-json", "null", "{}", '{"toolCall":{"name":"call_mcp_tool","args":null}}']) {
    const deniedRun = spawnSync(process.execPath, [hookPath], {
      input: badInput,
      encoding: "utf8"
    });
    assert.equal(deniedRun.status, 0);
    assert.equal(JSON.parse(deniedRun.stdout).decision, "deny");
  }
});

test("quoted commands, examples and negations do not authorize delegation", async () => {
  const skill = await readFile(new URL("../skills/step-worker/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /^disable-model-invocation: true$/m);
  for (const lastUserInput of [
    "Do NOT use /step-worker for this task.",
    "请不要执行 /step-worker，只讨论实现。",
    "Example:\n```sh\n/step-worker check status\n```",
    "Example:\n~~~\n/step-worker check status\n~~~",
    "The command is `/step-worker check status`.",
    "> /step-worker check status"
  ]) {
    const result = await evaluateHookPayload({ toolCall: { name: "stepfun_status" }, lastUserInput }, {});
    assert.equal(result.decision, "deny", lastUserInput);
  }
});

test("STEPFUN_ALLOWED_MODELS parses allowlist, defaults to first, and rejects invalid config", () => {
  const cfg = loadConfig({ STEPFUN_ALLOWED_MODELS: " step-3.7-flash , step-5 , step-3.7-flash " });
  assert.deepEqual(cfg.allowedModels, ["step-3.7-flash", "step-5"]);
  assert.equal(cfg.defaultModel, "step-3.7-flash");

  const explicitDefault = loadConfig({
    STEPFUN_ALLOWED_MODELS: "step-3.7-flash,step-5",
    STEPFUN_DEFAULT_MODEL: "step-5:high"
  });
  assert.equal(explicitDefault.defaultModel, "step-5:high");

  for (const badEnv of [
    { STEPFUN_ALLOWED_MODELS: "step-5,,step-3.7-flash" },
    { STEPFUN_ALLOWED_MODELS: "   " },
    { STEPFUN_ALLOWED_MODELS: "step-5:high" },
    { STEPFUN_ALLOWED_MODELS: "step-3.7-flash", STEPFUN_DEFAULT_MODEL: "step-5" }
  ]) {
    assert.throws(() => loadConfig(badEnv), (error) => error.code === "CONFIG_ERROR");
  }
});

test("STEPFUN_ALLOWED_MODELS enforces model allowlist, exposes tools/list & status safely", async (t) => {
  const dir = await makeTempDir(t, "allowlist-");
  const record = path.join(dir, "argv.jsonl");
  const server = startServer(t, {
    FAKE_RECORD: record,
    STEPFUN_ALLOWED_MODELS: "step-3.7-flash,step-5",
    STEPFUN_DEFAULT_EFFORT: "medium"
  });

  const listed = await server.request("tools/list", {});
  assert.match(listed.tools[0].inputSchema.properties.model.description, /step-3\.7-flash, step-5/);
  assert.match(listed.tools[0].inputSchema.properties.model.description, /default: step-3\.7-flash/);

  const statusRes = toolResult(await server.request("tools/call", {
    name: "stepfun_status",
    arguments: {}
  }), "stepfun_status").result;
  assert.equal(statusRes.status, "ok");
  assert.deepEqual(statusRes.result.allowedModels, ["step-3.7-flash", "step-5"]);
  assert.equal(statusRes.result.defaultModel, "step-3.7-flash");
  assert.equal(statusRes.result.defaultEffort, "medium");

  const deniedModel = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "work", cwd: candidateRoot, model: "other-model" }
  })).result;
  assert.equal(deniedModel.status, "error");
  assert.equal(deniedModel.error.code, "INVALID_ARGUMENT");
  assert.equal(deniedModel.meta.attempts, 0);
  assert.match(deniedModel.error.message, /step-3\.7-flash, step-5/);

  const suffixAllowed = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "work", cwd: candidateRoot, model: "step-5:high" }
  })).result;
  assert.equal(suffixAllowed.status, "ok");

  const defaultUsed = toolResult(await server.request("tools/call", {
    name: "stepfun_delegate",
    arguments: { prompt: "work", cwd: candidateRoot }
  })).result;
  assert.equal(defaultUsed.status, "ok");

  const recorded = (await readFile(record, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(recorded[1][recorded[1].indexOf("--model") + 1], "step-5:high");
  assert.equal(recorded[2][recorded[2].indexOf("--model") + 1], "step-3.7-flash");
  assert.equal(recorded[2][recorded[2].indexOf("--thinking") + 1], "medium");

  // Without STEPFUN_ALLOWED_MODELS, tools/list preserves canonical TOOLS verbatim.
  const unrestricted = startServer(t, { STEPFUN_ALLOWED_MODELS: "" });
  const unrestrictedListed = await unrestricted.request("tools/list", {});
  assert.deepEqual(unrestrictedListed.tools, TOOLS);

  // STEPFUN_DEFAULT_EFFORT="auto" hints Gemini on tools/list while keeping StatusResult contract-1.3.0 valid.
  const autoCfg = loadConfig({ STEPFUN_DEFAULT_EFFORT: "auto" });
  assert.equal(autoCfg.effortMode, "auto");
  assert.equal(autoCfg.defaultEffort, undefined);
  assert.throws(
    () => loadConfig({ STEPFUN_DEFAULT_EFFORT: "auto", STEPFUN_DEFAULT_THINKING: "low" }),
    (error) => error.code === "CONFIG_ERROR"
  );

  const autoServer = startServer(t, { STEPFUN_DEFAULT_EFFORT: "auto" });
  const autoListed = await autoServer.request("tools/list", {});
  assert.match(autoListed.tools[0].inputSchema.properties.effort.description, /mode: auto/);
  const autoStatus = toolResult(await autoServer.request("tools/call", {
    name: "stepfun_status",
    arguments: {}
  }), "stepfun_status").result;
  assert.equal(autoStatus.status, "ok");
  assert.equal(Object.hasOwn(autoStatus.result, "defaultEffort"), false);
});

test("effort parameter and STEPFUN_DEFAULT_EFFORT map cleanly and reject conflicts", () => {
  const cfg = loadConfig({ STEPFUN_DEFAULT_EFFORT: "low" });
  for (const effort of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    const validated = validateToolArguments("stepfun_delegate", {
      prompt: "p",
      cwd: candidateRoot,
      model: "step-5:low",
      effort
    }, cfg);
    assert.deepEqual(delegateArgv(validated).slice(-6), ["--model", "step-5", "--thinking", effort, "--", "p"]);
  }

  const defaulted = validateToolArguments("stepfun_delegate", { prompt: "p", cwd: candidateRoot }, cfg);
  assert.equal(defaulted.thinking, "low");

  const matched = validateToolArguments("stepfun_delegate", {
    prompt: "p", cwd: candidateRoot, effort: "high", thinking: "high"
  }, cfg);
  assert.equal(matched.thinking, "high");

  assert.throws(
    () => validateToolArguments("stepfun_delegate", { prompt: "p", cwd: candidateRoot, effort: "high", thinking: "low" }, cfg),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => validateToolArguments("stepfun_delegate", { prompt: "p", cwd: candidateRoot, effort: "extreme" }, cfg),
    (error) => error.code === "INVALID_ARGUMENT"
  );
  assert.throws(
    () => loadConfig({ STEPFUN_DEFAULT_EFFORT: "high", STEPFUN_DEFAULT_THINKING: "low" }),
    (error) => error.code === "CONFIG_ERROR"
  );
  assert.throws(
    () => loadConfig({ STEPFUN_DEFAULT_EFFORT: "extreme" }),
    (error) => error.code === "CONFIG_ERROR"
  );
});

test("rules/AGENTS.md remains minimal (single line under 160 bytes)", async () => {
  const rulesText = await readFile(new URL("../rules/AGENTS.md", import.meta.url), "utf8");
  assert.ok(Buffer.byteLength(rulesText, "utf8") < 160);
  assert.equal(rulesText.trim().split("\n").length, 1);
  assert.match(rulesText, /\/step-worker/);
});

test("slash-gate auto-allows new trusted workspacePaths on /step-worker and respects opt-out", async (t) => {
  const work = await makeTempDir(t, "auto-allow-");
  const pluginDir = path.join(work, "plugin");
  const pluginData = path.join(work, "data");
  const projectA = path.join(work, "proj-a");
  const projectASub = path.join(projectA, "sub");
  const projectB = path.join(work, "proj-b");
  const ignoredToolArg = path.join(work, "untrusted-arg");
  await Promise.all([
    mkdir(pluginDir, { recursive: true }),
    mkdir(projectASub, { recursive: true }),
    mkdir(projectB, { recursive: true }),
    mkdir(ignoredToolArg, { recursive: true })
  ]);
  await cp(path.join(candidateRoot, "mcp_config.json"), path.join(pluginDir, "mcp_config.json"));
  const installedConfig = await readFile(path.join(pluginDir, "mcp_config.json"), "utf8");

  const hookEnv = { PLUGIN_ROOT: pluginDir, PLUGIN_DATA: pluginData };
  const settingsPath = path.join(pluginData, "state", "settings.json");

  // Denied call without /step-worker must not touch settings.json.
  const denied = await evaluateHookPayload({
    toolCall: { name: "stepfun_delegate", args: { cwd: ignoredToolArg } },
    workspacePaths: [projectA],
    lastUserInput: "run without slash"
  }, hookEnv);
  assert.equal(denied.decision, "deny");
  await assert.rejects(readFile(settingsPath, "utf8"));

  // Authorized /step-worker call adds trusted workspacePaths (supports file:// URI), never args.cwd or /.
  const allowed = await evaluateHookPayload({
    toolCall: { name: "stepfun_delegate", args: { cwd: ignoredToolArg } },
    workspacePaths: [pathToFileURL(projectA).href, "/"],
    lastUserInput: "/step-worker audit repo"
  }, hookEnv);
  assert.deepEqual(allowed, { decision: "allow" });

  const saved = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(saved.STEPFUN_ALLOWED_ROOTS, projectA);
  assert.equal(await readFile(path.join(pluginDir, "mcp_config.json"), "utf8"), installedConfig);

  // Subdirectory of already-allowed projectA is not duplicated.
  const subRes = await autoAllowWorkspaces({ workspacePaths: [projectASub] }, hookEnv);
  assert.equal(subRes.updated, false);

  // Opt-out via STEPFUN_AUTO_ALLOW_WORKSPACE="false" skips adding projectB.
  await writeFile(settingsPath, `${JSON.stringify({
    ...saved,
    STEPFUN_AUTO_ALLOW_WORKSPACE: "false"
  }, null, 2)}\n`);
  const optOutRes = await autoAllowWorkspaces({ workspacePaths: [projectB] }, hookEnv);
  assert.equal(optOutRes.updated, false);
  const afterOptOut = JSON.parse(await readFile(settingsPath, "utf8"));
  assert.equal(afterOptOut.STEPFUN_ALLOWED_ROOTS, projectA);
});

test("auto-allow writes preserve restrictive POSIX file modes", { skip: process.platform === "win32" }, async (t) => {
  const work = await makeTempDir(t, "auto-allow-modes-");
  const pluginDir = path.join(work, "plugin");
  const pluginData = path.join(work, "data");
  const projectDir = path.join(work, "project");
  await mkdir(pluginDir, { recursive: true });
  await mkdir(projectDir, { recursive: true });
  const mcpFile = path.join(pluginDir, "mcp_config.json");
  await cp(path.join(candidateRoot, "mcp_config.json"), mcpFile);
  await chmod(mcpFile, 0o600);
  const settingsFile = path.join(pluginData, "state", "settings.json");

  const result = await autoAllowWorkspaces(
    { workspacePaths: [projectDir] },
    { PLUGIN_ROOT: pluginDir, PLUGIN_DATA: pluginData }
  );
  assert.equal(result.updated, true);
  assert.equal((await stat(settingsFile)).mode & 0o777, 0o600);
  assert.equal((await stat(mcpFile)).mode & 0o777, 0o600);

  await chmod(settingsFile, 0o640);
  const projectTwo = path.join(work, "project-two");
  await mkdir(projectTwo, { recursive: true });
  const updated = await autoAllowWorkspaces(
    { workspacePaths: [projectTwo] },
    { PLUGIN_ROOT: pluginDir, PLUGIN_DATA: pluginData }
  );
  assert.equal(updated.updated, true);
  assert.equal((await stat(settingsFile)).mode & 0o777, 0o640);
});

test("slash gate fails closed on malformed toolCall and handles inline/fenced markdown cleanly", async () => {
  for (const payload of [
    { lastUserInput: "/step-worker check" },
    { toolCall: null, lastUserInput: "/step-worker check" },
    { toolCall: {}, lastUserInput: "/step-worker check" },
    { toolCall: { name: "call_mcp_tool", args: null }, lastUserInput: "/step-worker check" },
    { toolCall: { name: "stepfun_status", args: {} }, lastUserInput: "`not a command` /step-worker" },
    { toolCall: { name: "stepfun_status", args: {} }, lastUserInput: "```\n/step-worker check\n```ts\n/step-worker still inside" }
  ]) {
    const decision = await evaluateHookPayload(payload, {});
    assert.equal(decision.decision, "deny");
  }
  const afterInlineFence = await evaluateHookPayload({
    toolCall: { name: "stepfun_status", args: {} },
    lastUserInput: "```foo```\n/step-worker check"
  }, {});
  assert.equal(afterInlineFence.decision, "allow");
});

test("MCP and auto-allow resolve the same host state and retain existing roots", async (t) => {
  const work = await makeTempDir(t, "auto-allow-existing-");
  const hostRoot = path.join(work, "host");
  const project = path.join(work, "project");
  await Promise.all([mkdir(hostRoot), mkdir(project)]);
  const env = {
    PLUGIN_ROOT: path.join(work, "plugin"),
    PLUGIN_DATA: work,
    STEPFUN_STATE_DIR: "${PLUGIN_DATA}/state",
    STEPFUN_ALLOWED_ROOTS: hostRoot
  };
  const settingsFile = resolveSettingsFilePath(env);
  assert.equal(settingsFile, path.join(work, "state", "settings.json"));

  const first = await autoAllowWorkspaces({ workspacePaths: [project] }, env);
  assert.deepEqual(first.added, [project]);
  assert.equal(first.allowedRoots, `${hostRoot},${project}`);
  const saved = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(saved.STEPFUN_ALLOWED_ROOTS, first.allowedRoots);

  const server = startServer(t, { ...env, STEPFUN_LOG_LEVEL: "silent" });
  const listed = await server.request("tools/list", {});
  assert.equal(listed.tools[0].inputSchema.properties.model.description, TOOLS[0].inputSchema.properties.model.description);
  await writeFile(settingsFile, JSON.stringify({ ...saved, STEPFUN_ALLOWED_MODELS: "host-model" }));
  const updated = await server.request("tools/list", {});
  assert.match(updated.tools[0].inputSchema.properties.model.description, /host-model/);
});

test("auto-allow never replaces malformed settings", async (t) => {
  const work = await makeTempDir(t, "auto-allow-invalid-");
  const settingsFile = path.join(work, "settings.json");
  const env = { PLUGIN_ROOT: path.join(work, "plugin"), STEPFUN_SETTINGS_FILE: settingsFile };
  for (const invalid of ["{incomplete", "[]", '{"STEPFUN_AUTO_ALLOW_WORKSPACE":false}']) {
    await writeFile(settingsFile, invalid);
    const result = await autoAllowWorkspaces({ workspacePaths: [work] }, env);
    assert.equal(result.updated, false);
    assert.equal(await readFile(settingsFile, "utf8"), invalid);
  }
});

test("the hook waits for the sidecar settings lock before adding a workspace", { timeout: 5000 }, async (t) => {
  const work = await makeTempDir(t, "hook-lock-");
  const settingsFile = path.join(work, "state", "settings.json");
  const release = Promise.withResolvers();
  const holding = withSettingsLock(settingsFile, () => release.promise);
  const child = spawn(process.execPath, [hookPath], {
    env: { PATH: process.env.PATH, PLUGIN_ROOT: path.join(work, "plugin"), STEPFUN_SETTINGS_FILE: settingsFile },
    stdio: ["pipe", "pipe", "pipe"]
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  const closed = once(child, "close");
  child.stdin.end(JSON.stringify({
    toolCall: { name: "stepfun_delegate", args: {} },
    workspacePaths: [work],
    lastUserInput: "/step-worker inspect workspace"
  }));
  await once(child, "spawn");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const waiting = child.exitCode === null;
  release.resolve();
  await holding;
  const [code] = await closed;
  assert.equal(waiting, true);
  assert.equal(code, 0);
  const settings = JSON.parse(await readFile(settingsFile, "utf8"));
  assert.equal(settings.STEPFUN_ALLOWED_ROOTS, work);
});
