import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { ServiceError } from "./errors.mjs";

export function contained(candidate, root) {
  const relative = path.relative(root, candidate);
  if (process.platform === "win32") {
    const normalized = relative.toLowerCase();
    return normalized === "" || (!normalized.startsWith(`..${path.sep}`) && normalized !== ".." && !path.isAbsolute(relative));
  }
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

export function pathsOverlap(left, right) {
  return contained(left, right) || contained(right, left);
}

export async function canonicalDirectory(value, code, message) {
  let canonical;
  try {
    canonical = await realpath(value);
  } catch (error) {
    throw new ServiceError(code, message, { cause: error });
  }
  try {
    if (!(await stat(canonical)).isDirectory()) throw new Error("Not a directory.");
  } catch (error) {
    throw new ServiceError(code, message, { cause: error });
  }
  return canonical;
}

export async function resolveAllowedCwd(cwd, allowedRoots) {
  if (allowedRoots.length === 0) {
    throw new ServiceError("PATH_NOT_ALLOWED", "No allowed working-directory roots are configured.");
  }
  const canonicalCwd = await canonicalDirectory(
    cwd,
    "PATH_NOT_ALLOWED",
    "The requested working directory does not exist or is not a directory."
  );

  let validRoots = 0;
  let hadInvalidRoot = false;
  for (const root of allowedRoots) {
    let canonicalRoot;
    try {
      canonicalRoot = await canonicalDirectory(
        root,
        "CONFIG_ERROR",
        "An allowed working-directory root is invalid."
      );
      validRoots += 1;
    } catch {
      hadInvalidRoot = true;
      continue;
    }
    if (contained(canonicalCwd, canonicalRoot)) return canonicalCwd;
  }
  if (validRoots === 0 && hadInvalidRoot) {
    throw new ServiceError("CONFIG_ERROR", "An allowed working-directory root is invalid.");
  }
  throw new ServiceError("PATH_NOT_ALLOWED", "The requested working directory is not allowed.");
}
