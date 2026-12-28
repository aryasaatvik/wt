// Preview Claude Code session scratchpads recorded under a worktree's path.
//
// Claude Code keeps them outside the checkout, so they outlive it:
//   <tmp>/claude-<uid>/<encoded worktree path>/<session UUID>/scratchpad
// The encoding is lossy: `/a/b-c`, `/a/b_c` and `/a/b/c` share one directory. A
// match is therefore a candidate, never evidence of ownership or safe deletion.

import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { measureDirectory } from "./disk.ts";
import { humanSize } from "./ls.ts";
import { pool } from "./term.ts";

const MAX_ENCODED_LENGTH = 200;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ScratchpadCandidate {
  sessionId: string;
  path: string;
  /** Allocated size, including blocks shared with APFS clones. Null when unknown. */
  apparentKb: number | null;
  /** Bytes exclusive to each file on APFS. Null when unknown or unsupported. */
  privateKb: number | null;
  /** Why the size is unknown. */
  reason?: string;
}

interface ArtifactsReport {
  /** The requested path with symlinks resolved as far as it still exists. */
  worktree: string;
  /** The only directory searched. */
  searched: string;
  status: "scanned" | "missing" | "unreadable";
  /** Why the directory was unreadable. */
  reason?: string;
  match: "encoded-path";
  ownership: "unverified";
  candidates: ScratchpadCandidate[];
  /** Matching entries left uninspected, such as symlinks. */
  skipped: { path: string; reason: string }[];
}

/** Claude Code's directory name for a working directory. */
export function encodeProjectPath(path: string): string {
  const encoded = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length <= MAX_ENCODED_LENGTH) return encoded;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${encoded.slice(0, MAX_ENCODED_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

/** Resolve symlinks in the part of the path that still exists; keep the retired rest. */
function canonicalRetired(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalRetired(parent), basename(path));
  }
}

function sessionRoot(): string {
  // Claude Code uses /tmp on macOS, not the per-user TMPDIR.
  const base =
    process.env.CLAUDE_CODE_TMPDIR || (process.platform === "darwin" ? "/tmp" : tmpdir());
  return join(canonicalRetired(resolve(base)), `claude-${process.getuid?.() ?? 0}`);
}

function errorCode(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : String(error);
}

type DirectoryCheck = { kind: "directory" | "missing" } | { kind: "blocked"; reason: string };

/** Accept only a real directory owned by the caller: the temp root is world-writable. */
function checkDirectory(path: string): DirectoryCheck {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return { kind: "blocked", reason: "symlink not followed" };
    if (!stat.isDirectory()) return { kind: "blocked", reason: "not a directory" };
    if (process.getuid && stat.uid !== process.getuid())
      return { kind: "blocked", reason: "owned by another user" };
    return { kind: "directory" };
  } catch (error) {
    const code = errorCode(error);
    return code === "ENOENT" ? { kind: "missing" } : { kind: "blocked", reason: code };
  }
}

async function measureCandidate(sessionId: string, path: string): Promise<ScratchpadCandidate> {
  const unknown = { sessionId, path, apparentKb: null, privateKb: null };
  try {
    const size = await measureDirectory(path);
    return size ? { sessionId, path, ...size } : { ...unknown, reason: "removed during the scan" };
  } catch {
    return { ...unknown, reason: "size could not be measured" };
  }
}

export async function findArtifacts(target: string): Promise<ArtifactsReport> {
  if (!isAbsolute(target)) throw new Error("wt artifacts expects an absolute worktree path");
  const canonical = canonicalRetired(resolve(target));
  const worktree = process.platform === "darwin" ? canonical.normalize("NFC") : canonical;
  const root = sessionRoot();
  const searched = join(root, encodeProjectPath(worktree));
  const report: ArtifactsReport = {
    worktree,
    searched,
    status: "scanned",
    match: "encoded-path",
    ownership: "unverified",
    candidates: [],
    skipped: [],
  };

  for (const path of [root, searched]) {
    const check = checkDirectory(path);
    if (check.kind === "missing") return { ...report, status: "missing" };
    if (check.kind === "blocked")
      return { ...report, status: "unreadable", reason: `${path}: ${check.reason}` };
  }

  let sessions: string[];
  try {
    sessions = readdirSync(searched)
      .filter((name) => SESSION_ID.test(name))
      .sort();
  } catch (error) {
    return { ...report, status: "unreadable", reason: `${searched}: ${errorCode(error)}` };
  }

  const found: { sessionId: string; path: string }[] = [];
  for (const sessionId of sessions) {
    // Check the session first: lstat on the scratchpad would follow a linked parent.
    let path = join(searched, sessionId);
    let check = checkDirectory(path);
    if (check.kind === "directory") {
      path = join(path, "scratchpad");
      check = checkDirectory(path);
    }
    if (check.kind === "directory") found.push({ sessionId, path });
    else if (check.kind === "blocked") report.skipped.push({ path, reason: check.reason });
  }
  report.candidates = await pool(found, 4, ({ sessionId, path }) =>
    measureCandidate(sessionId, path),
  );
  return report;
}

function renderArtifacts(report: ArtifactsReport): string {
  const lines = [`Claude Code session scratchpads matching ${report.worktree}`];
  lines.push(`Searched ${report.searched}`);
  if (report.status === "unreadable") {
    lines.push(`Could not inspect ${report.reason}. Leftover files are unknown.`);
    return lines.join("\n");
  }
  if (report.candidates.length === 0) lines.push("No session scratchpads found.");
  else {
    lines.push("", "APPARENT\tPRIVATE\tPATH");
    for (const { apparentKb, privateKb, path, reason } of report.candidates) {
      const sizes = [apparentKb, privateKb].map((kb) => (kb === null ? "unknown" : humanSize(kb)));
      lines.push([...sizes, reason ? `${path} (${reason})` : path].join("\t"));
    }
  }
  for (const { path, reason } of report.skipped) lines.push(`Skipped ${path} (${reason})`);
  if (report.candidates.length > 0 || report.skipped.length > 0) {
    lines.push(
      "",
      "Matched by encoded path only. Different paths can share this directory, so a match",
      "doesn't show who owns the files, whether they're in use, or that they're safe to delete.",
    );
  }
  return lines.join("\n");
}

export async function cmdArtifacts(options: { target: string; json: boolean }): Promise<string> {
  const report = await findArtifacts(options.target);
  return options.json ? JSON.stringify(report, null, 2) : renderArtifacts(report);
}
