import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.mjs";
import { validateToolArguments } from "../src/validation.mjs";

const config = loadConfig({});

function validateCwd(cwd, platform) {
  return validateToolArguments("stepfun_delegate", { prompt: "test", cwd }, config, platform);
}

function assertInvalidCwd(cwd, platform) {
  assert.throws(
    () => validateCwd(cwd, platform),
    (error) => error.code === "INVALID_ARGUMENT" && error.message === "cwd must be an absolute path."
  );
}

test("win32 cwd accepts drive-letter absolute paths", () => {
  for (const cwd of [String.raw`C:\work\project`, "D:/work/project"]) {
    assert.equal(validateCwd(cwd, "win32").cwd, cwd);
  }
});

test("win32 cwd accepts UNC absolute paths", () => {
  const cwd = String.raw`\\server\share\project`;
  assert.equal(validateCwd(cwd, "win32").cwd, cwd);
});

test("win32 cwd rejects relative paths", () => {
  for (const cwd of [String.raw`work\project`, "work/project", String.raw`C:work\project`, String.raw`\work\project`, "/work/project"]) {
    assertInvalidCwd(cwd, "win32");
  }
});

test("posix cwd accepts absolute paths", () => {
  const cwd = "/work/project";
  assert.equal(validateCwd(cwd, "linux").cwd, cwd);
});

test("posix cwd rejects relative and Windows paths", () => {
  for (const cwd of ["work/project", "./work/project", "../work/project", String.raw`C:\work\project`]) {
    assertInvalidCwd(cwd, "linux");
  }
});
