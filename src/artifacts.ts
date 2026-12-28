// Preview temp directories tied to a worktree path. Read-only.
//
// Managed scratch comes from `wt scratch` and can be verified while its worktree
// exists. Claude Code also gives each session a scratchpad of its own:
//   <tmp>/claude-<uid>/<encoded worktree path>/<session UUID>/scratchpad
// That encoding is lossy: `/a/b-c`, `/a/b_c` and `/a/b/c` share one directory. A
// match there is a candidate, never evidence of ownership or safe deletion.

import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { planBloodCaches } from "./blood.ts";
import { measureDirectory } from "./disk.ts";
import { humanSize } from "./ls.ts";
import { canonicalPath, checkDirectory, errorCode } from "./private-dir.ts";
import { findManagedScratch, type ManagedReport, type ManagedScratch } from "./scratch.ts";
import { pool } from "./term.ts";

const MAX_ENCODED_LENGTH = 200;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface MeasuredDirectory {
  path: string;
  /** Allocated size, including blocks shared with APFS clones. Null when unknown. */
  apparentKb: number | null;
  /** Bytes exclusive to each file on APFS. Null when unknown or unsupported. */
  privateKb: number | null;
  /** Why the size is unknown. */
  reason?: string;
}

interface ClaudeReport {
  /** The only Claude Code directory searched. */
  searched: string;
  status: "scanned" | "missing" | "unreadable";
  /** Why the directory was unreadable. */
  reason?: string;
  match: "encoded-path";
  ownership: "unverified";
  candidates: ({ sessionId: string } & MeasuredDirectory)[];
  /** Matching entries left uninspected, such as symlinks. */
  skipped: { path: string; reason: string }[];
}

interface BloodReport {
  /** Null when this environment names no Blood cache directory. */
  searched: string | null;
  /** Why the caches could not be read. */
  unreadable?: string;
  /** Compiler output recorded for this path or a workspace in it. */
  caches: ({
    workspace: string;
    ownership: "verified" | "unverified";
    /** Why `wt rm` would keep it. */
    ownershipReason?: string;
  } & MeasuredDirectory)[];
}

interface ArtifactsReport {
  /** The requested path with symlinks resolved as far as it still exists. */
  worktree: string;
  managed: Omit<ManagedReport, "scratch"> & {
    scratch: (Omit<ManagedScratch, "jobs"> & { jobs: MeasuredDirectory[] })[];
  };
  claude: ClaudeReport;
  blood: BloodReport;
}

/** Claude Code's directory name for a working directory. */
export function encodeProjectPath(path: string): string {
  const encoded = path.replace(/[^a-zA-Z0-9]/g, "-");
  if (encoded.length <= MAX_ENCODED_LENGTH) return encoded;
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = ((hash << 5) - hash + path.charCodeAt(i)) | 0;
  return `${encoded.slice(0, MAX_ENCODED_LENGTH)}-${Math.abs(hash).toString(36)}`;
}

function claudeRoot(): string {
  // Claude Code uses /tmp on macOS, not the per-user TMPDIR.
  const base =
    process.env.CLAUDE_CODE_TMPDIR || (process.platform === "darwin" ? "/tmp" : tmpdir());
  return join(canonicalPath(resolve(base)), `claude-${process.getuid?.() ?? 0}`);
}

export async function measure(path: string): Promise<MeasuredDirectory> {
  const unknown = { path, apparentKb: null, privateKb: null };
  try {
    const size = await measureDirectory(path);
    return size ? { path, ...size } : { ...unknown, reason: "removed during the scan" };
  } catch {
    return { ...unknown, reason: "size could not be measured" };
  }
}

async function findClaudeScratchpads(worktree: string): Promise<ClaudeReport> {
  const root = claudeRoot();
  const name = process.platform === "darwin" ? worktree.normalize("NFC") : worktree;
  const searched = join(root, encodeProjectPath(name));
  const report: ClaudeReport = {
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
  report.candidates = await pool(found, 4, async ({ sessionId, path }) => ({
    sessionId,
    ...(await measure(path)),
  }));
  return report;
}

async function findBloodCaches(worktree: string): Promise<BloodReport> {
  const { searched, unreadable, owned, kept } = planBloodCaches(worktree);
  const caches = [
    ...owned.map(({ workspace, path }) => ({ workspace, path, ownership: "verified" as const })),
    ...kept.map(({ workspace, path, reason }) => ({
      workspace,
      path,
      ownership: "unverified" as const,
      ownershipReason: reason,
    })),
  ].sort((a, b) => a.workspace.localeCompare(b.workspace));
  return {
    searched,
    ...(unreadable && { unreadable }),
    caches: await pool(caches, 4, async (cache) => ({ ...cache, ...(await measure(cache.path)) })),
  };
}

export async function findArtifacts(target: string): Promise<ArtifactsReport> {
  if (!isAbsolute(target)) throw new Error("wt artifacts expects an absolute worktree path");
  const worktree = canonicalPath(resolve(target));
  const managed = findManagedScratch(worktree);
  const scratch: ArtifactsReport["managed"]["scratch"] = [];
  for (const item of managed.scratch)
    scratch.push({ ...item, jobs: await pool(item.jobs, 4, measure) });
  return {
    worktree,
    managed: { ...managed, scratch },
    claude: await findClaudeScratchpads(worktree),
    blood: await findBloodCaches(worktree),
  };
}

/** An indented size row; sizes that could not be measured read "unknown". */
export function measuredLine({ path, apparentKb, privateKb, reason }: MeasuredDirectory): string {
  const sizes = [apparentKb, privateKb].map((kb) => (kb === null ? "unknown" : humanSize(kb)));
  return `  ${[...sizes, reason ? `${path} (${reason})` : path].join("\t")}`;
}

const SIZE_HEADER = "  APPARENT\tPRIVATE\tPATH";

function renderArtifacts({ worktree, managed, claude, blood }: ArtifactsReport): string {
  const lines = [`Temporary files for ${worktree}`, "", `Managed scratch in ${managed.searched}`];
  if (managed.status === "unreadable")
    lines.push(`  Could not inspect it: ${managed.reason}. Leftover files are unknown.`);
  else if (managed.scratch.length === 0) lines.push("  None found.");
  for (const item of managed.scratch) {
    lines.push(`  ${item.path}: ${item.ownership}${item.reason ? ` (${item.reason})` : ""}`);
    if (item.jobs.length > 0) lines.push(SIZE_HEADER, ...item.jobs.map(measuredLine));
    for (const path of item.unexpected) lines.push(`  No record that wt created ${path}`);
  }
  if (managed.unidentified > 0)
    lines.push(`  ${managed.unidentified} more with no usable owner record, for any worktree.`);

  lines.push("", `Claude Code session scratchpads in ${claude.searched}`);
  if (claude.status === "unreadable")
    lines.push(`  Could not inspect ${claude.reason}. Leftover files are unknown.`);
  else if (claude.candidates.length === 0) lines.push("  None found.");
  else lines.push(SIZE_HEADER, ...claude.candidates.map(measuredLine));
  for (const { path, reason } of claude.skipped) lines.push(`  Skipped ${path} (${reason})`);
  if (claude.candidates.length > 0 || claude.skipped.length > 0)
    lines.push(
      "  Matched by encoded path only. Different paths can share this directory, so a match",
      "  doesn't show who owns the files, whether they're in use, or that they're safe to delete.",
    );

  // Most repositories don't use Blood, so say nothing when there is nothing.
  if (blood.unreadable)
    lines.push("", `Could not inspect Blood compiler caches: ${blood.unreadable}`);
  if (blood.caches.length > 0) {
    lines.push("", `Blood compiler caches in ${blood.searched}`, SIZE_HEADER);
    for (const { ownershipReason, ...cache } of blood.caches)
      lines.push(
        measuredLine(cache),
        `    ${cache.workspace}: ${cache.ownership}${ownershipReason ? ` (${ownershipReason})` : ""}`,
      );
  }
  return lines.join("\n");
}

export async function cmdArtifacts(options: { target: string; json: boolean }): Promise<string> {
  const report = await findArtifacts(options.target);
  return options.json ? JSON.stringify(report, null, 2) : renderArtifacts(report);
}
