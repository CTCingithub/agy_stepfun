import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  auditReleaseFiles,
  copyContracts,
  packageManifest,
  replaceDirectory,
  stagePluginTree
} from "./release-files.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const dist = path.join(root, "dist");
const version = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).version;
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const date = new Date().toISOString().slice(0, 10);

function run(command, args, options = {}) {
  const started = Date.now();
  const displayCommand = command === process.execPath ? "node" : command;
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
    ...options
  });
  return {
    command: [displayCommand, ...args].join(" "),
    ok: result.status === 0 && !result.error,
    exitCode: result.status,
    durationMs: Date.now() - started,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error?.message
  };
}

async function copy(source, destination) {
  await cp(path.join(root, source), path.join(destination), { recursive: true });
}

async function stageSdk(destination) {
  await mkdir(destination, { recursive: true });
  await copy("src", path.join(destination, "src"));
  await copyContracts(root, path.join(destination, "contracts"));
  await mkdir(path.join(destination, "sdk"), { recursive: true });
  await copy("sdk/index.mjs", path.join(destination, "sdk/index.mjs"));
  await copy("sdk/index.d.ts", path.join(destination, "sdk/index.d.ts"));
  await copy("README.md", path.join(destination, "README.md"));
  await writeFile(path.join(destination, "package.json"), `${JSON.stringify(packageManifest("antigravity-stepfun-sdk", version, {
    types: "./sdk/index.d.ts",
    exports: {
      ".": { types: "./sdk/index.d.ts", import: "./sdk/index.mjs" },
      "./contracts": { types: "./contracts/index.d.ts", import: "./contracts/index.mjs" },
      "./package.json": "./package.json"
    }
  }), null, 2)}\n`);
}

async function stageContracts(destination) {
  await mkdir(destination, { recursive: true });
  await copyContracts(root, destination);
  await writeFile(path.join(destination, "package.json"), `${JSON.stringify(packageManifest("antigravity-stepfun-contracts", version, {
    types: "./index.d.ts",
    exports: {
      ".": { types: "./index.d.ts", import: "./index.mjs" },
      "./package.json": "./package.json"
    }
  }), null, 2)}\n`);
}

async function verifyStagedRuntime(packageDir, contractsOnly = false) {
  const entries = contractsOnly ? ["index.mjs"] : ["src/server.mjs", "sdk/index.mjs", "contracts/index.mjs"];
  for (const entry of entries) {
    const checked = run(process.execPath, ["--input-type=module", "-e",
      `const module = await import(${JSON.stringify(pathToFileURL(path.join(packageDir, entry)).href)}); if (Object.keys(module).length === 0) process.exit(1);`]);
    if (!checked.ok) throw new Error(`Staged runtime import failed: ${entry}\n${checked.stderr}`);
  }
}

function createArchive(packageDir, artifact, outputDirectory) {
  const result = run("tar", ["-czf", path.join(outputDirectory, artifact), "-C", path.dirname(packageDir), "package"]);
  if (!result.ok) throw new Error(`tar failed for ${artifact}: ${result.stderr}`);
}

function verifyArchive(artifact, required, outputDirectory) {
  const result = run("tar", ["-tzf", path.join(outputDirectory, artifact)]);
  if (!result.ok) throw new Error(`Cannot inspect ${artifact}: ${result.stderr}`);
  const entries = result.stdout.trim().split(/\r?\n/);
  for (const entry of required) {
    if (!entries.includes(`package/${entry}`)) throw new Error(`${artifact} is missing ${entry}`);
  }
  for (const entry of entries) {
    const parts = entry.split("/");
    if (parts.some((part) => [".topo", ".git", "node_modules", "candidate-a", "candidate-b", "race"].includes(part))
      || parts.some((part) => part === ".env" || part.startsWith(".env.") || part === "team.key" || part === ".install-meta.json")) {
      throw new Error(`${artifact} contains forbidden entry ${entry}`);
    }
  }
  return { artifact, ok: true, entries: entries.length };
}

const verification = [];
for (const [command, args] of [
  [npm, ["run", "check:contracts"]],
  [npm, ["run", "test:contracts"]],
  [npm, ["test"]],
  // Node expands this glob internally; spawnSync does not use a shell.
  [process.execPath, ["--test", "sdk/test/**/*.test.mjs"]],
  [npm, ["run", "test:integration"]],
  [npm, ["run", "bench"]],
  [process.execPath, ["--check", "src/server.mjs"]],
  [process.execPath, ["--check", "scripts/integration.mjs"]],
  [process.execPath, ["--check", "scripts/benchmark.mjs"]],
  [process.execPath, ["--check", "scripts/package-release.mjs"]],
  [process.execPath, ["--check", "scripts/release-files.mjs"]],
  [process.execPath, ["--check", "scripts/manage-plugin.mjs"]],
  [process.execPath, ["--check", "scripts/upgrade.mjs"]],
  [process.execPath, ["--check", "sidecars/stepfun_settings/settings-lock.mjs"]],
  [process.execPath, ["--check", "sidecars/stepfun_settings/server.mjs"]]
]) {
  const result = run(command, args);
  const { stdout, stderr, error, ...summary } = result;
  verification.push(summary);
  if (!result.ok) {
    process.stderr.write(`${stdout}\n${stderr}\n${error ?? ""}`);
    throw new Error(`Release verification failed: ${summary.command}`);
  }
}

const releaseRoot = await mkdtemp(path.join(root, ".release-"));
const nextDist = path.join(releaseRoot, "dist");
const staging = path.join(releaseRoot, "staging");
try {
  await mkdir(nextDist, { recursive: true });
  const plugin = path.join(staging, "plugin/package");
  const sdk = path.join(staging, "sdk/package");
  const contracts = path.join(staging, "contracts/package");
  await stagePluginTree(root, plugin, version);
  await stageSdk(sdk);
  await stageContracts(contracts);
  for (const directory of [plugin, sdk, contracts]) await auditReleaseFiles(directory);
  await verifyStagedRuntime(plugin);
  await verifyStagedRuntime(sdk);
  await verifyStagedRuntime(contracts, true);

  const artifacts = [
    `antigravity-stepfun-${version}.tgz`,
    `antigravity-stepfun-sdk-${version}.tgz`,
    `antigravity-stepfun-contracts-${version}.tgz`
  ];
  createArchive(plugin, artifacts[0], nextDist);
  createArchive(sdk, artifacts[1], nextDist);
  createArchive(contracts, artifacts[2], nextDist);
  const archiveVerification = [
    verifyArchive(artifacts[0], [
      "package.json", "plugin.json", "hooks.json", "hooks/slash-gate.mjs", "mcp_config.json", "mcp.json", "README.md",
      "src/server.mjs", "src/service.mjs", "src/status.mjs", "src/auth-state.mjs", "src/executable-paths.mjs",
      "rules/AGENTS.md", "skills/step-worker/SKILL.md",
      "assets/logo.svg", "contracts/index.mjs", "sdk/index.mjs", "sdk/index.d.ts",
      "scripts/manage-plugin.mjs", "scripts/release-files.mjs", "scripts/upgrade.mjs",
      "sidecars/stepfun_settings/sidecar.json", "sidecars/stepfun_settings/server.mjs",
      "sidecars/stepfun_settings/settings-lock.mjs", "sidecars/stepfun_settings/ui.html"
    ], nextDist),
    verifyArchive(artifacts[1], [
      "package.json", "README.md", "src/server.mjs", "src/service.mjs", "src/status.mjs", "src/auth-state.mjs", "src/executable-paths.mjs",
      "contracts/index.mjs", "sdk/index.mjs", "sdk/index.d.ts"
    ], nextDist),
    verifyArchive(artifacts[2], ["package.json", "index.mjs", "index.d.ts", "validator.mjs"], nextDist)
  ];

  const extractedPackages = [];
  for (const [index, artifact] of artifacts.entries()) {
    const extracted = path.join(staging, `unpacked-${index}`);
    await mkdir(extracted, { recursive: true });
    const unpack = run("tar", ["-xzf", path.join(nextDist, artifact), "-C", extracted]);
    if (!unpack.ok) throw new Error(`Cannot extract ${artifact} for release audit: ${unpack.stderr}`);
    await auditReleaseFiles(path.join(extracted, "package"));
    extractedPackages.push(path.join(extracted, "package"));
    archiveVerification[index].credentialScan = true;
  }

  const entrypoints = run(process.execPath, ["--test", "test/release-entrypoints.test.mjs"], {
    env: { ...process.env, STEPFUN_TEST_PACKAGE_ROOT: extractedPackages[0] }
  });
  if (!entrypoints.ok) throw new Error(`Packaged entrypoints failed:\n${entrypoints.stdout}\n${entrypoints.stderr}`);
  archiveVerification[0].entrypoints = [
    "mcp_config.json", "mcp.json", "agy-stepfun-mcp (symlink)", "hooks/slash-gate.mjs",
    "sidecars/stepfun_settings/sidecar.json"
  ];

  const report = {
    ok: true,
    version,
    date,
    rootEntry: "src/server.mjs",
    fakeCliOnly: true,
    realModelInvoked: false,
    npmPublished: false,
    verification,
    archiveVerification
  };
  const notes = `# Release ${version}\n\n- Date: ${date}\n- Runtime: consolidated src/server.mjs (contracts 1.3.0)\n- Validation: ${verification.length}/${verification.length} commands passed\n- Archives: ${archiveVerification.length}/${archiveVerification.length} inspected and credential-scanned\n- Model calls: none (fake CLI only)\n- Published: no\n\n## Boundaries\n\nAntigravity Desktop UI installation and Windows process-tree cleanup remain unverified.\n`;
  await writeFile(path.join(nextDist, "test-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(nextDist, "RELEASE_NOTES.md"), notes);
  const checksumFiles = [...artifacts, "test-report.json", "RELEASE_NOTES.md"];
  const sums = [];
  for (const file of checksumFiles) {
    const hash = createHash("sha256").update(await readFile(path.join(nextDist, file))).digest("hex");
    sums.push(`${hash}  ${file}`);
  }
  await writeFile(path.join(nextDist, "SHA256SUMS"), `${sums.join("\n")}\n`);

  await replaceDirectory(nextDist, dist);
  console.log(JSON.stringify({ ok: true, dist, artifacts, checksumFiles: "SHA256SUMS", verification: verification.length, archives: archiveVerification.length }, null, 2));
} finally {
  await rm(releaseRoot, { recursive: true, force: true });
}
