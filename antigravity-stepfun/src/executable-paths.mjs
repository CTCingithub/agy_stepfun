import path from "node:path";

export function isRelativeExecutablePath(value, platform = process.platform) {
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (paths.isAbsolute(value)) return false;
  // A Windows drive prefix without a root (C:step.exe) is also cwd-dependent.
  return paths.parse(value).root !== "" || /[\\/]/u.test(value);
}
