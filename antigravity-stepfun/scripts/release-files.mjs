import { cp, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const FORBIDDEN_ENTRIES = new Set([
  ".topo", ".git", "node_modules", "candidate-a", "candidate-b", "race", "team.key",
  "settings.local.json", "settings.local.json.lock", "settings.json.lock"
]);
const TEMP_STATE_FILE = /\.json\.tmp-[a-z0-9-]+$/iu;
const CREDENTIAL_PATTERNS = [
  ["private key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/u],
  ["API-key literal", /\b(?:sk|rk)-[A-Za-z0-9_-]{12,}\b/u],
  ["bearer credential", /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/iu],
  ["credential assignment", /["']?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|secret|client[_-]?secret)["']?\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}/iu],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/u],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{36,}\b/u],
  ["JWT", /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/u]
];

export const CONTRACT_ENTRIES = Object.freeze([
  "index.mjs",
  "index.d.ts",
  "validator.mjs",
  "schema",
  "generated",
  "FREEZE.md"
]);

export const PLUGIN_BUNDLE_ENTRIES = Object.freeze([
  "rules",
  "skills",
  "hooks",
  "sidecars",
  "assets",
  "hooks.json",
  "plugin.json",
  "mcp_config.json",
  "mcp.json",
  "README.md",
  "stepfun.env.example"
]);

export const PLUGIN_SCRIPT_ENTRIES = Object.freeze([
  "manage-plugin.mjs",
  "release-files.mjs",
  "upgrade.mjs"
]);

export function packageManifest(name, version, extra = {}) {
  return {
    name,
    version,
    private: true,
    type: "module",
    engines: { node: ">=24" },
    ...extra
  };
}

export async function copyContracts(sourceRoot, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of CONTRACT_ENTRIES) {
    await cp(path.join(sourceRoot, "contracts", entry), path.join(destination, entry), { recursive: true });
  }
}

export async function stagePluginTree(sourceRoot, destination, version) {
  await mkdir(destination, { recursive: true });
  await cp(path.join(sourceRoot, "src"), path.join(destination, "src"), { recursive: true });
  await copyContracts(sourceRoot, path.join(destination, "contracts"));
  await mkdir(path.join(destination, "sdk"), { recursive: true });
  await cp(path.join(sourceRoot, "sdk/index.mjs"), path.join(destination, "sdk/index.mjs"));
  await cp(path.join(sourceRoot, "sdk/index.d.ts"), path.join(destination, "sdk/index.d.ts"));
  for (const entry of PLUGIN_BUNDLE_ENTRIES) {
    await cp(path.join(sourceRoot, entry), path.join(destination, entry), { recursive: true });
  }
  await mkdir(path.join(destination, "scripts"), { recursive: true });
  for (const scriptEntry of PLUGIN_SCRIPT_ENTRIES) {
    await cp(path.join(sourceRoot, "scripts", scriptEntry), path.join(destination, "scripts", scriptEntry));
  }
  for (const licenseCandidate of [path.join(sourceRoot, "LICENSE"), path.join(sourceRoot, "..", "LICENSE")]) {
    try {
      await cp(licenseCandidate, path.join(destination, "LICENSE"));
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  await writeFile(path.join(destination, "package.json"), `${JSON.stringify(packageManifest("antigravity-stepfun", version, {
    types: "./sdk/index.d.ts",
    exports: {
      ".": { types: "./sdk/index.d.ts", import: "./sdk/index.mjs" },
      "./contracts": { types: "./contracts/index.d.ts", import: "./contracts/index.mjs" },
      "./package.json": "./package.json"
    },
    bin: { "agy-stepfun-mcp": "./src/server.mjs" }
  }), null, 2)}\n`);
}

export async function auditReleaseFiles(directory, relative = "") {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const next = path.posix.join(relative, entry.name);
    if (FORBIDDEN_ENTRIES.has(entry.name) || TEMP_STATE_FILE.test(entry.name)
      || entry.name === ".env" || entry.name.startsWith(".env.")) {
      throw new Error(`Forbidden release entry: ${next}`);
    }
    if (entry.isDirectory()) {
      await auditReleaseFiles(path.join(directory, entry.name), next);
      continue;
    }
    if (!entry.isFile()) throw new Error(`Unsupported release entry: ${next}`);

    const content = await readFile(path.join(directory, entry.name));
    if (content.includes(0)) continue;
    const text = content.toString("utf8");
    for (const [name, pattern] of CREDENTIAL_PATTERNS) {
      if (pattern.test(text)) throw new Error(`${name} found in release entry: ${next}`);
    }
  }
}

export async function replaceDirectory(source, destination) {
  const backup = `${destination}.backup-${process.pid}-${Date.now()}`;
  let movedPrevious = false;
  try {
    await rename(destination, backup);
    movedPrevious = true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  try {
    await rename(source, destination);
  } catch (error) {
    if (movedPrevious) await rename(backup, destination);
    throw error;
  }

  if (movedPrevious) await rm(backup, { recursive: true, force: true });
}
