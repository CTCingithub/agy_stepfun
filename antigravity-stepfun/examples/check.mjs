import { access, readFile, readdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CONTRACT_VERSION, PROTOCOL, TOOLS, deepEqual, validateMcpToolResult, validateToolInput, validateTools } from "../contracts/index.mjs";

const pluginRoot = fileURLToPath(new URL("../", import.meta.url));
const repositoryRoot = path.dirname(pluginRoot);
const docsRoot = path.join(pluginRoot, "docs");
const examplesRoot = path.join(pluginRoot, "examples");
const rulesRoot = path.join(pluginRoot, "rules");
const skillsRoot = path.join(pluginRoot, "skills");
const failures = [];
let markdownFiles = 0;
let jsonFiles = 0;
let jsonLines = 0;
let shellBlocks = 0;
let moduleFiles = 0;
let inlinePaths = 0;

function check(condition, message) {
  if (!condition) failures.push(message);
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function walk(directory) {
  const files = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await walk(full));
    else files.push(full);
  }
  return files;
}

async function checkJson(file) {
  try {
    JSON.parse(await readFile(file, "utf8"));
    jsonFiles += 1;
  } catch (error) {
    failures.push(`${path.relative(pluginRoot, file)}: invalid JSON: ${error.message}`);
  }
}

async function checkInlineCodePaths(file, text) {
  const repositoryPath = /^(?:\.\.\/)?(?:antigravity-stepfun|doc|docs|examples|sdk|src|contracts|hooks|rules|skills|assets|scripts|test|test-utils)(?:\/|$)/;
  for (const match of text.matchAll(/`([^`\n]+)`/g)) {
    const raw = match[1].trim();
    if (!repositoryPath.test(raw) || /[\s<>*`${}]/u.test(raw) || /^[a-z]+:/iu.test(raw)) continue;
    const local = raw.split("#")[0];
    const candidates = [
      path.resolve(path.dirname(file), local),
      path.resolve(pluginRoot, local),
      path.resolve(repositoryRoot, local)
    ];
    inlinePaths += 1;
    if (!(await Promise.all(candidates.map((candidate) => exists(candidate)))).some(Boolean)) {
      failures.push(`${path.relative(pluginRoot, file)}: missing inline code path ${raw}`);
    }
  }
}

async function checkMarkdown(file) {
  markdownFiles += 1;
  const text = await readFile(file, "utf8");
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let language = "";
  let block = [];
  for (const line of lines) {
    if (line.startsWith("```")) {
      if (!inFence) {
        inFence = true;
        language = line.slice(3).trim();
        block = [];
      } else {
        if (language === "sh" || language === "bash" || language === "shell") {
          shellBlocks += 1;
          const result = spawnSync("bash", ["-n"], { input: block.join("\n"), encoding: "utf8" });
          check(result.status === 0, `${path.relative(pluginRoot, file)}: invalid shell block: ${result.stderr.trim()}`);
        }
        inFence = false;
      }
    } else if (inFence) {
      block.push(line);
    }
  }
  check(!inFence, `${path.relative(pluginRoot, file)}: unclosed code fence`);
  await checkInlineCodePaths(file, text);

  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].trim();
    if (!target || /^[a-z]+:/i.test(target) || target.startsWith("#")) continue;
    const local = target.split("#")[0].split("?")[0];
    if (local && !(await exists(path.resolve(path.dirname(file), local)))) {
      failures.push(`${path.relative(pluginRoot, file)}: missing link target ${target}`);
    }
  }
}

async function checkModule(file) {
  moduleFiles += 1;
  const text = await readFile(file, "utf8");
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  check(result.status === 0, `${path.relative(pluginRoot, file)}: syntax error: ${result.stderr.trim()}`);
  for (const match of text.matchAll(/(?:from\s+|import\()["'](\.[^"']+)["']/g)) {
    const target = path.resolve(path.dirname(file), match[1]);
    check(await exists(target), `${path.relative(pluginRoot, file)}: missing import ${match[1]}`);
  }
}

async function checkProtocolFixture(file) {
  const lines = (await readFile(file, "utf8")).split(/\r?\n/).filter((line) => line.trim());
  const messages = [];
  for (const [index, line] of lines.entries()) {
    try {
      const message = JSON.parse(line);
      check(message !== null && typeof message === "object" && !Array.isArray(message), `${file}:${index + 1}: not an object`);
      messages.push(message);
      jsonLines += 1;
    } catch (error) {
      failures.push(`${path.relative(pluginRoot, file)}:${index + 1}: invalid JSON: ${error.message}`);
    }
  }
  for (const message of messages) {
    if (message.method === "tools/call") {
      check(validateToolInput(message.params?.name, message.params?.arguments), `${path.basename(file)}: invalid tool input`);
    }
    if (message.result?.tools) {
      check(validateTools(message.result.tools), `${path.basename(file)}: invalid tools/list result`);
      check(deepEqual(message.result.tools, TOOLS), `${path.basename(file)}: tools/list result differs from canonical TOOLS`);
    }
    if (message.result?.structuredContent) {
      check(validateMcpToolResult(message.result), `${path.basename(file)}: invalid MCP tool result`);
    }
  }
}

const textFiles = [...await walk(docsRoot), ...await walk(examplesRoot), ...await walk(rulesRoot), ...await walk(skillsRoot)];
for (const file of textFiles) {
  const extension = path.extname(file);
  if (extension === ".md") await checkMarkdown(file);
  else if (extension === ".json") await checkJson(file);
  else if (extension === ".jsonl") await checkProtocolFixture(file);
  else if (extension === ".mjs") await checkModule(file);
  else if (path.basename(file) === "fake-step") {
    const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
    check(result.status === 0, `${path.relative(pluginRoot, file)}: syntax error: ${result.stderr.trim()}`);
  }
}

for (const file of ["plugin.json", "hooks.json", "mcp_config.json", "mcp.json"].map((name) => path.join(pluginRoot, name))) {
  await checkJson(file);
}
for (const name of ["package.json", "plugin.json", "sdk/package.json"]) {
  const manifest = JSON.parse(await readFile(path.join(pluginRoot, name), "utf8"));
  check(manifest.version === PROTOCOL.serverInfo.version, `${name}: version differs from the MCP server`);
}
const plugin = JSON.parse(await readFile(path.join(pluginRoot, "plugin.json"), "utf8"));
check(plugin.$schema === "https://antigravity.google/schemas/v1/plugin.json", "plugin.json: expected the native Antigravity schema");
await checkModule(path.join(pluginRoot, "hooks", "slash-gate.mjs"));
for (const file of await walk(path.join(pluginRoot, "contracts", "schema"))) {
  if (path.extname(file) === ".json") await checkJson(file);
}

const docsIndex = await readFile(path.join(docsRoot, "README.md"), "utf8");
check(docsIndex.includes(`当前版本为 **${CONTRACT_VERSION}**`), "docs/README.md: current contract version must be 1.3.0");

for (const file of textFiles) {
  if (!/\.(md|mjs|json|jsonl)$/.test(file) && path.basename(file) !== "fake-step") continue;
  const text = await readFile(file, "utf8");
  check(!/\bsk-[A-Za-z0-9_-]{12,}\b/.test(text), `${path.relative(pluginRoot, file)}: possible API-key literal`);
  check(!/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/i.test(text), `${path.relative(pluginRoot, file)}: possible bearer credential`);
  if (path.extname(file) === ".md") {
    check(!/selected B architecture|A\/B 独立竞速选定 B|当前版本 `1\.2\.0`/u.test(text), `${path.relative(pluginRoot, file)}: stale current-state wording`);
  }
}

if (failures.length) {
  for (const failure of failures) console.error(`FAIL ${failure}`);
  process.exitCode = 1;
} else {
  console.log(`Static checks passed: ${markdownFiles} Markdown, ${jsonFiles} JSON, ${jsonLines} JSONL messages, ${shellBlocks} shell blocks, ${moduleFiles} ESM examples, ${inlinePaths} inline paths.`);
}
