import path from "node:path";

export function isAbsolutePlatformPath(value, platform = process.platform) {
  if (typeof value !== "string" || value.length === 0) return false;
  if (platform !== "win32") return path.posix.isAbsolute(value);
  return /^[A-Za-z]:[\\/]/u.test(value)
    || /^\\\\[?.]\\/u.test(value)
    || /^\\\\[^\\/]+[\\/][^\\/]+/u.test(value)
    || /^\/\/[^\\/]+[\\/][^\\/]+/u.test(value);
}

export function isRelativeExecutablePath(value, platform = process.platform) {
  if (isAbsolutePlatformPath(value, platform)) return false;
  const paths = platform === "win32" ? path.win32 : path.posix;
  // A Windows drive prefix without a root (C:step.exe) or drive-relative root (\step.exe) is cwd-dependent.
  return paths.parse(value).root !== "" || /[\\/]/u.test(value);
}
