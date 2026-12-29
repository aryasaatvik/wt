// Checks for directories under a world-writable temp root. Nothing here follows a symlink.

import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : String(error);
}

/** Resolve symlinks in the part of the path that still exists; keep the retired rest. */
export function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

export type DirectoryCheck =
  | { kind: "directory"; dev: number; ino: number }
  | { kind: "missing" }
  | { kind: "blocked"; reason: string };

/** Accept only a real directory owned by the caller. */
export function checkDirectory(path: string): DirectoryCheck {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { kind: "blocked", reason: "symlink not followed" };
    if (!stat.isDirectory()) return { kind: "blocked", reason: "not a directory" };
    if (process.getuid && stat.uid !== process.getuid())
      return { kind: "blocked", reason: "owned by another user" };
    return { kind: "directory", dev: stat.dev, ino: stat.ino };
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" ? { kind: "missing" } : { kind: "blocked", reason: code };
  }
}

/** Like checkDirectory, but also refuses directories other users can change. */
export function checkPrivate(path: string): DirectoryCheck {
  const check = checkDirectory(path);
  if (check.kind === "directory" && (lstatSync(path).mode & 0o022) !== 0)
    return { kind: "blocked", reason: "writable by other users" };
  return check;
}
