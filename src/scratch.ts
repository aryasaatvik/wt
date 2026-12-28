// Managed scratch: disposable directories tied to one worktree.
//
//   <tmp>/wt-<uid>/<id>/owner.json
//   <tmp>/wt-<uid>/<id>/<job>/       one per `wt scratch` call
//
// The id hashes a random seed kept in the worktree's private Git directory with
// that directory's path and the worktree's path. The same Git directory records
// each job wt creates. Git deletes both with the worktree, so a later worktree
// at the same path, a moved one or a copy gets a different id. Only a live
// worktree can prove ownership: its scratch has to be removed before it is.

import { createHash, randomBytes } from "node:crypto";
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { canonicalPath, checkDirectory, errorCode, type DirectoryCheck } from "./private-dir.ts";
import { run, runAsync } from "./term.ts";
import { listOpenFiles, type OpenFile } from "./xcode.ts";

const SEED_FILE = "wt-scratch";
const JOBS_DIRECTORY = "wt-scratch-jobs";
const OWNER_FILE = "owner.json";
const SEED = /^[0-9a-f]{32}\n$/;
const ID = /^[0-9a-f]{12}$/;
const JOB = /^[0-9a-f]{8}$/;
const MAX_OWNER_BYTES = 64 * 1024;

interface Owner {
  version: 1;
  id: string;
  worktree: string;
  gitDir: string;
}

/** Probes for current use; null means the answer is unknown. Injectable for tests. */
export interface ScratchProbes {
  openFiles?: () => Promise<OpenFile[] | null>;
  mounts?: () => Promise<string | null>;
}

interface PlannedDirectory {
  path: string;
  dev: number;
  ino: number;
}

export interface ScratchPlan {
  directory: PlannedDirectory;
  jobs: PlannedDirectory[];
}

export interface ManagedScratch {
  id: string;
  path: string;
  ownership: "verified" | "unverified";
  reason?: string;
  /** Recorded jobs when verified; otherwise directories that are only named like jobs. */
  jobs: string[];
  /** Entries this worktree has no record of creating. */
  unexpected: string[];
}

export function scratchRoot(): string {
  // One fixed location, not TMPDIR: allocation, preview and removal must agree.
  const base = process.env.WT_TMPDIR || "/tmp";
  if (!isAbsolute(base)) throw new Error("WT_TMPDIR must be an absolute path");
  return join(canonicalPath(base), `wt-${process.getuid?.() ?? 0}`);
}

/** Like checkDirectory, but also refuses directories other users can change. */
function checkPrivate(path: string): DirectoryCheck {
  const check = checkDirectory(path);
  if (check.kind === "directory" && (lstatSync(path).mode & 0o022) !== 0)
    return { kind: "blocked", reason: "writable by other users" };
  return check;
}

/** The linked worktree at exactly this path, confirmed by its Git registration. */
function registeredWorktree(target: string): Pick<Owner, "worktree" | "gitDir"> {
  if (!isAbsolute(target)) throw new Error("expected an absolute worktree path");
  let worktree: string;
  try {
    worktree = realpathSync.native(target);
  } catch (error) {
    throw new Error(`cannot resolve worktree ${target}: ${errorCode(error)}`);
  }
  const notLinked = new Error(`not the root of a registered linked worktree: ${target}`);
  const lines = run([
    "git",
    "-C",
    worktree,
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
  ])
    .trimEnd()
    .split("\n");
  if (lines.length !== 3) throw notLinked;
  try {
    const gitDir = realpathSync.native(lines[1]!);
    const commonDir = realpathSync.native(resolve(worktree, lines[2]!));
    // Git's back-pointer rejects a copied checkout that still names the original's Git directory.
    const registered = resolve(gitDir, readFileSync(join(gitDir, "gitdir"), "utf8").trimEnd());
    if (
      realpathSync.native(lines[0]!) === worktree &&
      dirname(gitDir) === join(commonDir, "worktrees") &&
      realpathSync.native(dirname(registered)) === worktree
    )
      return { worktree, gitDir };
  } catch {
    // The primary checkout has no `gitdir` file.
  }
  throw notLinked;
}

function readSeed(gitDir: string): string | null {
  const path = join(gitDir, SEED_FILE);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  const seed = stat.isFile() ? readFileSync(path, "utf8") : "";
  if (!SEED.test(seed)) throw new Error(`invalid scratch identity: ${path}`);
  return seed.trimEnd();
}

/** Create the seed once. Linking a finished file keeps concurrent callers from reading half of it. */
function ensureSeed(gitDir: string): string {
  const existing = readSeed(gitDir);
  if (existing) return existing;
  const temporary = join(gitDir, `${SEED_FILE}.${randomBytes(8).toString("hex")}`);
  writeFileSync(temporary, `${randomBytes(16).toString("hex")}\n`, { flag: "wx", mode: 0o600 });
  try {
    linkSync(temporary, join(gitDir, SEED_FILE));
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  } finally {
    unlinkSync(temporary);
  }
  return readSeed(gitDir)!;
}

function ownerFor({ worktree, gitDir }: Pick<Owner, "worktree" | "gitDir">, seed: string): Owner {
  const id = createHash("sha256").update([seed, gitDir, worktree].join("\0")).digest("hex");
  return { version: 1, id: id.slice(0, 12), worktree, gitDir };
}

/** The owner a live worktree can prove, or null when it never allocated scratch. */
function currentOwner(worktree: string): Owner | null {
  const registered = registeredWorktree(worktree);
  const seed = readSeed(registered.gitDir);
  return seed ? ownerFor(registered, seed) : null;
}

function readOwner(directory: string): Owner | "missing" | "invalid" {
  try {
    const path = join(directory, OWNER_FILE);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return "missing";
    if (!stat.isFile() || stat.size > MAX_OWNER_BYTES) return "invalid";
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Owner> | null;
    return value?.version === 1 &&
      typeof value.id === "string" &&
      typeof value.worktree === "string" &&
      typeof value.gitDir === "string"
      ? (value as Owner)
      : "invalid";
  } catch {
    return "invalid";
  }
}

function recordMatches(record: ReturnType<typeof readOwner>, owner: Owner): boolean {
  return (
    typeof record === "object" &&
    record.id === owner.id &&
    record.worktree === owner.worktree &&
    record.gitDir === owner.gitDir
  );
}

/** Whether wt recorded creating this very directory, not just one with its name. */
function isRecordedJob(gitDir: string, name: string, ino: number): boolean {
  const path = join(gitDir, JOBS_DIRECTORY, name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(stat?.isFile()) && readFileSync(path, "utf8") === `${ino}\n`;
}

/** Pass the owner to accept only recorded jobs; without one, names are all there is. */
function listEntries(
  directory: string,
  owner: Owner | null,
): { jobs: PlannedDirectory[]; unexpected: string[] } {
  const jobs: PlannedDirectory[] = [];
  const unexpected: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    if (name === OWNER_FILE) continue;
    const path = join(directory, name);
    const check = checkDirectory(path);
    if (check.kind === "missing") continue;
    if (
      JOB.test(name) &&
      check.kind === "directory" &&
      (!owner || isRecordedJob(owner.gitDir, name, check.ino))
    )
      jobs.push({ path, dev: check.dev, ino: check.ino });
    else unexpected.push(path);
  }
  return { jobs, unexpected };
}

function makeDirectory(path: string): boolean {
  try {
    mkdirSync(path, { mode: 0o700 });
    return true;
  } catch (error) {
    if (errorCode(error) === "EEXIST") return false;
    throw error;
  }
}

/** Create the parent with its owner record already inside, so neither appears alone. */
function createParent(root: string, directory: string, owner: Owner): void {
  const staged = join(root, `new-${randomBytes(8).toString("hex")}`);
  mkdirSync(staged, { mode: 0o700 });
  writeFileSync(join(staged, OWNER_FILE), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  try {
    renameSync(staged, directory);
  } catch (error) {
    rmSync(staged, { recursive: true });
    // A concurrent call got there first; the caller checks what is there now.
    if (!["EEXIST", "ENOTEMPTY"].includes(errorCode(error))) throw error;
  }
}

/** Allocate a new private directory for one job in this worktree. */
export function allocateScratch(target: string): string {
  const registered = registeredWorktree(target);
  const root = scratchRoot();
  const owner = ownerFor(registered, ensureSeed(registered.gitDir));
  const directory = join(root, owner.id);
  makeDirectory(root);
  if (checkPrivate(root).kind === "directory" && checkPrivate(directory).kind === "missing")
    createParent(root, directory, owner);
  for (const path of [root, directory]) {
    const check = checkPrivate(path);
    if (check.kind !== "directory")
      throw new Error(`cannot use ${path}: ${check.kind === "blocked" ? check.reason : "missing"}`);
  }
  if (!recordMatches(readOwner(directory), owner))
    throw new Error(`${directory}: owner record is missing or does not match this worktree`);
  // Temp cleaners delete files that look unused.
  const now = new Date();
  utimesSync(join(directory, OWNER_FILE), now, now);

  const records = join(registered.gitDir, JOBS_DIRECTORY);
  makeDirectory(records);
  for (;;) {
    const name = randomBytes(4).toString("hex");
    const job = join(directory, name);
    if (!makeDirectory(job)) continue;
    try {
      // Replaces a stale record from a job a temp cleaner removed.
      writeFileSync(join(records, name), `${lstatSync(job).ino}\n`, { mode: 0o600 });
    } catch (error) {
      rmdirSync(job);
      throw error;
    }
    return job;
  }
}

export interface ManagedReport {
  searched: string;
  status: "scanned" | "missing" | "unreadable";
  reason?: string;
  scratch: ManagedScratch[];
  /** Directories whose owner record is missing or invalid; they could be anyone's. */
  unidentified: number;
}

/** Find scratch recorded for a path that may no longer exist. Reads owner records only. */
export function findManagedScratch(worktree: string): ManagedReport {
  const searched = scratchRoot();
  const report: ManagedReport = { searched, status: "scanned", scratch: [], unidentified: 0 };
  const check = checkPrivate(searched);
  if (check.kind === "missing") return { ...report, status: "missing" };
  if (check.kind === "blocked") return { ...report, status: "unreadable", reason: check.reason };

  let owner: Owner | null = null;
  try {
    owner = currentOwner(worktree);
  } catch {
    // A retired or unregistered path proves nothing; its matches stay unverified.
  }
  let names: string[];
  try {
    names = readdirSync(searched).filter((name) => ID.test(name));
  } catch (error) {
    return { ...report, status: "unreadable", reason: errorCode(error) };
  }
  for (const id of names.sort()) {
    const path = join(searched, id);
    const directory = checkPrivate(path);
    if (directory.kind === "missing") continue;
    const record = directory.kind === "directory" ? readOwner(path) : "invalid";
    const own = id === owner?.id;
    if (!own) {
      if (typeof record === "string" || record.id !== id) {
        report.unidentified++;
        continue;
      }
      if (record.worktree !== worktree) continue;
    }
    const found: ManagedScratch = { id, path, ownership: "unverified", jobs: [], unexpected: [] };
    report.scratch.push(found);
    if (directory.kind === "blocked") {
      found.reason = directory.reason;
      continue;
    }
    try {
      const verified = own && recordMatches(record, owner!);
      const entries = listEntries(path, verified ? owner : null);
      if (verified) found.ownership = "verified";
      else if (own) found.reason = "owner record is missing or does not match";
      else found.reason = "no current worktree at this path can prove it created this";
      found.jobs = entries.jobs.map((job) => job.path);
      found.unexpected = entries.unexpected;
    } catch (error) {
      found.ownership = "unverified";
      found.reason = `cannot be read: ${errorCode(error)}`;
    }
  }
  return report;
}

/** Scratch that removing this worktree without --clean-scratch leaves behind. Never throws. */
export function keptScratch(worktree: string): string | null {
  try {
    const owner = currentOwner(worktree);
    const path = owner && join(scratchRoot(), owner.id);
    return path && lstatSync(path, { throwIfNoEntry: false }) ? path : null;
  } catch {
    return null;
  }
}

async function listMounts(): Promise<string | null> {
  const result = await runAsync(["mount"]);
  return result.ok && result.stdout.trim() ? result.stdout : null;
}

/**
 * Check that a live worktree's scratch is its own, holds nothing unknown and is
 * idle. Returns null when there is none; throws when any of that is unproven.
 */
export async function planScratchRemoval(
  worktree: string,
  probes: ScratchProbes = {},
): Promise<ScratchPlan | null> {
  const owner = currentOwner(worktree);
  if (!owner) return null;
  const root = scratchRoot();
  const path = join(root, owner.id);
  let directory: PlannedDirectory | undefined;
  for (const candidate of [root, path]) {
    const check = checkPrivate(candidate);
    if (check.kind === "missing") return null;
    if (check.kind === "blocked") throw new Error(`${candidate}: ${check.reason}`);
    directory = { path: candidate, dev: check.dev, ino: check.ino };
  }
  if (!recordMatches(readOwner(path), owner))
    throw new Error(`${path}: owner record is missing or does not match this worktree`);
  const { jobs, unexpected } = listEntries(path, owner);
  if (unexpected.length > 0)
    throw new Error(`${unexpected[0]}: no record that wt scratch created this`);

  // lsof and mount escape other characters, so a match could be missed.
  if (!/^[\x20-\x5b\x5d-\x7e]+$/.test(path))
    throw new Error(`${path}: cannot check for use under a non-ASCII path`);
  const [openFiles, mounts] = await Promise.all([
    (probes.openFiles ?? listOpenFiles)(),
    (probes.mounts ?? listMounts)(),
  ]);
  if (!openFiles) throw new Error(`${path}: cannot list open files (lsof unavailable)`);
  if (mounts === null) throw new Error(`${path}: cannot list mounted volumes`);
  const open = openFiles.find((file) => file.path === path || file.path.startsWith(`${path}/`));
  if (open) throw new Error(`${open.path}: in use by pid ${open.pid}`);
  if (mounts.includes(` on ${path}`)) throw new Error(`${path}: contains a mounted volume`);
  return { directory: directory!, jobs };
}

function assertUnchanged(planned: PlannedDirectory): void {
  const check = checkDirectory(planned.path);
  if (
    check.kind !== "directory" ||
    check.dev !== planned.dev ||
    check.ino !== planned.ino ||
    realpathSync.native(planned.path) !== planned.path
  )
    throw new Error(`${planned.path}: changed since it was checked`);
}

/**
 * Remove planned scratch. Throws on the first failure and leaves the rest, which
 * the worktree can still prove it owns.
 */
export function removeScratch(plan: ScratchPlan): void {
  const { directory, jobs } = plan;
  for (const planned of [directory, ...jobs]) assertUnchanged(planned);
  for (const job of jobs) {
    assertUnchanged(directory);
    assertUnchanged(job);
    // Recursive rm unlinks symlinks inside the tree without following them.
    rmSync(job.path, { recursive: true });
  }
  assertUnchanged(directory);
  const ownerPath = join(directory.path, OWNER_FILE);
  const record = readFileSync(ownerPath);
  unlinkSync(ownerPath);
  try {
    // Fails when a job was allocated since the plan, which keeps that job.
    rmdirSync(directory.path);
  } catch (error) {
    writeFileSync(ownerPath, record, { flag: "wx", mode: 0o600 });
    throw error;
  }
}
