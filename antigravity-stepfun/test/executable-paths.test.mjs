import assert from "node:assert/strict";
import test from "node:test";
import { resolveStepBin } from "../src/config.mjs";

function windowsProbe(files, cwd = String.raw`C:\work\app`) {
  const available = new Set(files.map((file) => file.toLowerCase()));
  return { platform: "win32", cwd, isExecutable: (file) => available.has(file.toLowerCase()) };
}

test("Windows returns the absolute native step.exe even when a shim comes first", () => {
  const env = { PATH: String.raw`C:\npm;"..\Program Files\Step";C:\other` };
  const native = String.raw`C:\work\Program Files\Step\step.exe`;
  const probe = windowsProbe([
    String.raw`C:\npm\step.cmd`,
    native,
    String.raw`C:\other\step.exe`
  ]);
  for (const raw of [undefined, "", "step"]) {
    assert.equal(resolveStepBin(raw, env, probe), native);
  }
});

test("Windows checks common native locations before reporting a PATH shim", () => {
  const env = {
    PATH: String.raw`C:\npm`,
    USERPROFILE: String.raw`C:\Users\dev`,
    LOCALAPPDATA: String.raw`D:\Local`
  };
  const shim = String.raw`C:\npm\step.bat`;
  const profile = String.raw`C:\Users\dev\.stepcode\bin\step.exe`;
  const local = String.raw`D:\Local\stepcode\bin\step.exe`;
  assert.equal(resolveStepBin(undefined, env, windowsProbe([shim, profile, local])), profile);
  assert.equal(resolveStepBin(undefined, env, windowsProbe([shim, local])), local);
});

test("Windows reports unusable shims instead of resolving step through the shell", () => {
  const env = { PATH: String.raw`C:\npm` };
  for (const shim of ["step.cmd", "step.bat"]) {
    const probe = windowsProbe([`C:\\npm\\${shim}`]);
    const error = { code: "CONFIG_ERROR", message: /native step\.exe/iu };
    assert.throws(() => resolveStepBin(undefined, env, probe), error);
    assert.throws(() => resolveStepBin(shim, env, probe), error);
  }
  assert.equal(resolveStepBin(undefined, env, windowsProbe([])), "step");
});

test("runtime rejects directory-relative overrides but preserves absolute paths and bare commands", () => {
  for (const platform of ["linux", "win32"]) {
    for (const raw of ["./tools/step", "tools/step", "../step"]) {
      assert.throws(() => resolveStepBin(raw, {}, { platform }), {
        code: "CONFIG_ERROR", message: /STEPFUN_STEP_BIN.*absolute/iu
      });
    }
    assert.equal(resolveStepBin("custom-step", {}, { platform }), "custom-step");
  }
  for (const raw of [String.raw`.\tools\step.exe`, String.raw`C:step.exe`, String.raw`\tools\step.exe`, "/tools/step.exe"]) {
    assert.throws(() => resolveStepBin(raw, {}, { platform: "win32" }), { code: "CONFIG_ERROR" });
  }
  const native = String.raw`C:\Program Files\Step\step.exe`;
  assert.equal(resolveStepBin(native, {}, { platform: "win32" }), native);
  assert.equal(resolveStepBin("/opt/my step", {}, { platform: "linux" }), "/opt/my step");
});

test("resolveStepBin honors injected isExecutable on POSIX", () => {
  const bin = "/custom/home/.stepcode/bin/step";
  const resolved = resolveStepBin(undefined, { PATH: "", HOME: "/custom/home" }, {
    platform: "linux",
    isExecutable: (file) => file === bin
  });
  assert.equal(resolved, bin);
});
