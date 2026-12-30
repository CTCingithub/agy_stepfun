import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { auditReleaseFiles, replaceDirectory } from "../scripts/release-files.mjs";
import { makeTempDir } from "../test-utils/helpers.mjs";

test("release audit scans source and configuration text for credentials", async (t) => {
  const root = await makeTempDir(t, "release-audit-");
  const safe = path.join(root, "safe");
  await mkdir(path.join(safe, "src"), { recursive: true });
  await writeFile(path.join(safe, "src/server.mjs"), "export const ready = true;\n");
  await writeFile(path.join(safe, "mcp.json"), '{"mcpServers":{"stepfun":{"env":{"STEPFUN_MAX_CONCURRENCY":"2"}}}}\n');
  await auditReleaseFiles(safe);

  const cases = [
    ["src/config.mjs", 'export const key = "sk-abcdefghijklmnop";\n', "API-key literal"],
    ["mcp.json", '{"Authorization":"Bearer abcdefghijklmnop"}\n', "bearer credential"],
    ["src/private.pem", "-----BEGIN PRIVATE KEY-----\nsynthetic\n-----END PRIVATE KEY-----\n", "private key"],
    [".env", "TOKEN=synthetic-secret-value\n", "Forbidden release entry"]
  ];
  for (const [index, [relative, content, message]] of cases.entries()) {
    const directory = path.join(root, `case-${index}`);
    await mkdir(path.dirname(path.join(directory, relative)), { recursive: true });
    await writeFile(path.join(directory, relative), content);
    await assert.rejects(
      auditReleaseFiles(directory),
      (error) => error.message.includes(message) && error.message.includes(relative),
      relative
    );
  }
});

test("release audit rejects links and local runtime state", async (t) => {
  const root = await makeTempDir(t, "release-local-state-");
  const bundle = path.join(root, "bundle");
  await mkdir(bundle);
  await writeFile(path.join(root, "outside.txt"), "local data");
  const link = path.join(bundle, "linked.txt");
  await symlink(path.join(root, "outside.txt"), link, "file");
  await assert.rejects(auditReleaseFiles(bundle), /linked\.txt/);
  await rm(link);
  for (const name of ["settings.local.json", "settings.json.lock", "settings.json.tmp-123-abcd"]) {
    await writeFile(path.join(bundle, name), "{}");
    await assert.rejects(auditReleaseFiles(bundle), /Forbidden release entry/);
    await rm(path.join(bundle, name));
  }
});

test("release dist replacement is staged and rolls back when installation fails", async (t) => {
  const root = await makeTempDir(t, "release-replace-");
  const dist = path.join(root, "dist");
  const next = path.join(root, "next-dist");
  await mkdir(dist);
  await mkdir(next);
  await writeFile(path.join(dist, "artifact.txt"), "old\n");
  await writeFile(path.join(next, "artifact.txt"), "new\n");

  await replaceDirectory(next, dist);
  assert.equal(await readFile(path.join(dist, "artifact.txt"), "utf8"), "new\n");
  assert.equal((await readdir(root)).some((entry) => entry.startsWith("dist.backup-")), false);

  await assert.rejects(replaceDirectory(path.join(root, "missing"), dist));
  assert.equal(await readFile(path.join(dist, "artifact.txt"), "utf8"), "new\n");
  assert.equal((await readdir(root)).some((entry) => entry.startsWith("dist.backup-")), false);
});
