import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pluginRoot = process.env.STEPFUN_TEST_PACKAGE_ROOT ?? fileURLToPath(new URL("../", import.meta.url));
const readManifest = async (name) => JSON.parse(await readFile(path.join(pluginRoot, name), "utf8"));

function checkDiscovery(command, args, options) {
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-test", version: "1" }
    } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }
  ];
  const child = spawnSync(command, args, {
    ...options,
    input: requests.map((request) => JSON.stringify(request)).join("\n") + "\n",
    encoding: "utf8",
    timeout: 5000
  });
  if (child.error) throw child.error;
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(replies.find((reply) => reply.id === 1)?.result?.protocolVersion, "2025-06-18",
    "expected an MCP initialize response");
  const tools = replies.find((reply) => reply.id === 2)?.result?.tools;
  assert.deepEqual(tools?.map((tool) => tool.name).sort(), ["stepfun_delegate", "stepfun_status"]);
}

test("both Desktop loader modes start the bundled server and list both tools", async (t) => {
  const manifest = await readManifest("plugin.json");
  assert.equal(manifest.name, "antigravity-stepfun");
  const pluginData = await mkdtemp(path.join(tmpdir(), "stepfun plugin data "));
  t.after(() => rm(pluginData, { recursive: true, force: true }));
  const expand = (value) => value.replaceAll("${PLUGIN_ROOT}", pluginRoot).replaceAll("${PLUGIN_DATA}", pluginData);
  for (const filename of ["mcp_config.json", "mcp.json"]) {
    const { mcpServers } = await readManifest(filename);
    const server = mcpServers.stepfun;
    assert.equal(Object.hasOwn(server.env, "STEPFUN_CANDIDATE_ID"), false);
    const env = { ...process.env };
    for (const [key, value] of Object.entries(server.env)) env[key] = expand(value);
    checkDiscovery(server.command, server.args.map(expand), { cwd: expand(server.cwd), env });
  }
});

test("legacy candidate selector is absent from shipped configuration", async () => {
  const envExample = await readFile(path.join(pluginRoot, "stepfun.env.example"), "utf8");
  assert.doesNotMatch(envExample, /STEPFUN_CANDIDATE_ID/u);
});

test("the bundled hook loads the settings lock and enforces the slash gate", async (t) => {
  const work = await mkdtemp(path.join(tmpdir(), "stepfun-hook-"));
  t.after(() => rm(work, { recursive: true, force: true }));
  const hook = path.join(pluginRoot, "hooks", "slash-gate.mjs");
  const mirrorRoot = path.join(work, "plugin");
  await mkdir(mirrorRoot);
  await cp(path.join(pluginRoot, "mcp_config.json"), path.join(mirrorRoot, "mcp_config.json"));
  const env = { PATH: process.env.PATH, PLUGIN_DATA: work, PLUGIN_ROOT: mirrorRoot };
  const run = (lastUserInput) => {
    const result = spawnSync(process.execPath, [hook], {
      cwd: pluginRoot,
      env,
      input: JSON.stringify({ toolCall: { name: "stepfun_status" }, workspacePaths: [work], lastUserInput }),
      encoding: "utf8",
      timeout: 5000
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).decision;
  };
  assert.equal(run("check status"), "deny");
  assert.equal(run("/step-worker check status"), "allow");
  const settings = JSON.parse(await readFile(path.join(work, "state", "settings.json"), "utf8"));
  assert.equal(settings.STEPFUN_ALLOWED_ROOTS, work);
  const mirrored = JSON.parse(await readFile(path.join(mirrorRoot, "mcp_config.json"), "utf8"));
  assert.equal(mirrored.mcpServers.stepfun.env.STEPFUN_ALLOWED_ROOTS, work);
});

test("agy-stepfun-mcp starts through a symlink to the package bin", async (t) => {
  const manifest = await readManifest("package.json");
  const binDir = await mkdtemp(path.join(tmpdir(), "stepfun bin "));
  t.after(() => rm(binDir, { recursive: true, force: true }));
  const alias = path.join(binDir, "agy-stepfun-mcp");
  await symlink(path.resolve(pluginRoot, manifest.bin["agy-stepfun-mcp"]), alias, "file");
  if (process.platform === "win32") {
    checkDiscovery(process.execPath, [alias], { cwd: binDir });
  } else {
    checkDiscovery(alias, [], { cwd: binDir });
  }
});
