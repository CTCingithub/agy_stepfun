import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const steps = [
  { name: "contracts-check", cwd: root, command: npm, args: ["run", "check:contracts"] },
  { name: "contracts-test", cwd: root, command: npm, args: ["run", "test:contracts"] },
  { name: "root-test", cwd: root, command: npm, args: ["test"] },
  { name: "contract-tests", cwd: root, args: ["--test", "test/contract/shared-contract.test.mjs", "test/contract/shared-lifecycle.test.mjs"], env: { SERVER_UNDER_TEST: "ROOT" } },
  { name: "sdk-interop", cwd: path.join(root, "sdk"), command: npm, args: ["test"], env: { SERVER_UNDER_TEST: "ROOT" } },
  { name: "static-check", cwd: root, args: [fileURLToPath(new URL("../examples/check.mjs", import.meta.url))] },
  { name: "blackbox-root", cwd: root, args: [fileURLToPath(new URL("../examples/ab/probe.mjs", import.meta.url)), "."], jsonLines: true }
];

const results = [];
for (const step of steps) {
  const run = spawnSync(step.command ?? process.execPath, step.args, {
    cwd: step.cwd,
    env: { ...process.env, ...step.env },
    encoding: "utf8",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024
  });
  let ok = run.status === 0 && !run.error;
  let cases;
  if (ok && step.jsonLines) {
    try {
      cases = run.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      ok = cases.length > 0 && cases.every((item) => item.ok === true);
    } catch {
      ok = false;
    }
  }
  results.push({
    name: step.name,
    ok,
    exitCode: run.status,
    ...(cases ? { cases: cases.length, passed: cases.filter((item) => item.ok).length } : {})
  });
  if (!ok) {
    process.stderr.write(`\n[FAIL] ${step.name}\n${run.stdout ?? ""}${run.stderr ?? ""}${run.error ?? ""}\n`);
  }
}

console.log(JSON.stringify({ ok: results.every((item) => item.ok), steps: results }, null, 2));
process.exitCode = results.every((item) => item.ok) ? 0 : 1;
