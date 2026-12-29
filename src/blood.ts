// Blood compiler caches owned by a worktree, removed after it.
//
//   <cache>/v1/ws/<key>/origin     which checkout directory the cache serves
//   <cache>/v1/ws/<key>/f36/       that checkout's compiler output
//   <cache>/v1/locks/<key>.lock    held while the compiler creates or resets a cache
//   <cache>/.prune.lock            held while the compiler trims caches
//
// Blood 0.0.23 keeps one cache per workspace directory, so a checkout has one
// for its root and one for each nested workspace. Nothing in Blood 0.0.23
// deletes them with the checkout. Earlier releases store theirs inside the
// checkout; later ones use another format and lock protocol, so wt keeps those.
//
// Only a live worktree can prove which caches are its own: each origin records
// the inode and birth time of its directory. wt matches those just before Git
// removes the worktree, and deletes only the matched f36 directories afterwards.
// The origin, the locks outside f36 and everything Blood shares between checkouts
// stay. Blood's private temporary fallback directory is not searched.

import { dlopen, FFIType } from "bun:ffi";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { measureDirectory } from "./disk.ts";
import { humanSize } from "./ls.ts";
import { canonicalPath, checkPrivate, errorCode } from "./private-dir.ts";
import { listMounts } from "./scratch.ts";
import { runAsync } from "./term.ts";
import {
  isListablePath,
  listOpenFiles,
  mentionsPath,
  totalKb,
  under,
  type Activity,
  type BuildProcess,
} from "./xcode.ts";

const KEY = /^[0-9a-f]{32}$/;
const ORIGIN = "origin";
const FORMAT = "f36";
const PRUNE_LOCK = ".prune.lock";
const MAX_ORIGIN_BYTES = 64 * 1024;
/** `ps` lines whose executable is Blood; arguments that only mention it don't count. */
const BLOOD_PROCESS = /^\s*(\d+)\s+blood(?:-[\w.-]+)?\s+(.*)$/;

/** Locks inside a cache. Commands hold them only briefly, except k2-test.lock during `blood test`. */
const CACHE_LOCKS = [
  PRUNE_LOCK,
  "k2-test.lock",
  "k2-staged-checkout.lock",
  "k2.init.lock",
  "test-witnesses.lock",
  "k2/owner",
];
/** Everything Blood 0.0.23 leaves at the top of a cache. */
const CACHE_ENTRIES = new Set([
  PRUNE_LOCK,
  "ffi-symbols",
  "k2",
  "k2-cache",
  "k2-lint-cache",
  "k2-objects",
  "k2-reach",
  "k2-runs",
  "k2-staged-checkout",
  "k2-staged-checkout.lock",
  "k2-test.lock",
  "k2-tests",
  "k2-verdicts",
  "k2.init.lock",
  "run",
  "test-runs",
  "test-witnesses",
  "test-witnesses.lock",
]);

export interface BloodActivity extends Activity {
  /** null when mounted volumes cannot be listed; every cache is then kept */
  mounts: string | null;
}

export interface BloodEnv {
  /** default: Blood's own cache directory for this environment */
  cacheRoot?: string;
  /** default: lsof, ps and mount; injectable for tests */
  activity?: () => Promise<BloodActivity>;
}

interface KeptCache {
  /** Workspace directory the cache records, or the worktree when none could be read. */
  workspace: string;
  path: string;
  reason: string;
}

interface OwnedCache {
  workspace: string;
  path: string;
  lock: string;
  /** Changes when any part of the cache's identity does. */
  fingerprint: string;
}

/** Caches recorded for a worktree or a directory in it, matched while it exists. */
interface BloodPlan {
  worktree: string;
  /** Where caches are looked for; null when this environment names no directory. */
  searched: string | null;
  /** Why the caches could not be read; none are then owned. */
  unreadable?: string;
  owned: OwnedCache[];
  kept: KeptCache[];
}

export interface BloodResult {
  removed: { workspace: string; path: string; kb: number | null }[];
  kept: KeptCache[];
}

/** The directory identity an origin records. */
interface Origin {
  inode: bigint;
  birthNs: bigint;
}

/** Blood's cache directory for this environment, by its own precedence. */
export function bloodCacheRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  let root: string;
  if (env.BLOOD_CACHE_DIR) root = env.BLOOD_CACHE_DIR;
  else if (env.XDG_CACHE_HOME && isAbsolute(env.XDG_CACHE_HOME))
    root = join(env.XDG_CACHE_HOME, "blood");
  else if (env.HOME) root = join(env.HOME, ".cache", "blood");
  else return null;
  if (!isAbsolute(root) || resolve(root) !== root.replace(/(?<=.)\/+$/, ""))
    throw new Error(`${root} is not a plain absolute path`);
  // Blood accepts symlinks above its cache directory, never at or below it.
  root = resolve(root);
  return join(canonicalPath(dirname(root)), basename(root));
}

const identity = ({ dev, ino }: Pick<Stats, "dev" | "ino">) => `${dev}:${ino}`;

/** A regular file that only this user can have written. */
function isPrivateFile(stat: Stats): boolean {
  return (
    stat.isFile() &&
    stat.nlink === 1 &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o022) === 0
  );
}

function openPrivateFile(path: string): { fd: number; stat: Stats } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stat = fstatSync(fd);
  if (isPrivateFile(stat)) return { fd, stat };
  closeSync(fd);
  throw new Error(`${path} is not a private regular file`);
}

function readOrigin(path: string): { text: string; stat: Stats } | null {
  try {
    const { fd, stat } = openPrivateFile(path);
    try {
      return stat.size <= MAX_ORIGIN_BYTES ? { text: readFileSync(fd, "utf8"), stat } : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseOrigin(text: string): { workspace: string; origin: Origin | null } | null {
  let value: Record<string, any> | null;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const workspace: unknown = value?.physical_path;
  if (!value || typeof workspace !== "string") return null;
  const { version, kind, slot, file_id: id, birth } = value;
  const supported =
    version === 1 &&
    kind === 0 &&
    slot === null &&
    id?.high === 0 &&
    [id.low, birth?.sec, birth?.nsec].every((part) => Number.isSafeInteger(part) && part >= 0);
  if (!supported) return { workspace, origin: null };
  // The recorded device is ignored, as Blood does when it has a birth time:
  // macOS can renumber volumes on every boot.
  const birthNs = BigInt(birth.sec) * 1_000_000_000n + BigInt(birth.nsec);
  return { workspace, origin: { inode: BigInt(id.low), birthNs } };
}

function requirePrivate(path: string): Pick<Stats, "dev" | "ino"> {
  const check = checkPrivate(path);
  if (check.kind === "directory") return check;
  throw new Error(`${path}: ${check.kind === "blocked" ? check.reason : "missing"}`);
}

/**
 * Read one cache recorded for the worktree. Null when it is someone else's, when
 * its origin cannot be trusted to say, or when it holds no compiler output.
 */
function readCache(
  root: string,
  key: string,
  worktree: string,
): KeptCache | (OwnedCache & { origin: Origin }) | null {
  const directory = join(root, "v1", "ws", key);
  if (checkPrivate(directory).kind !== "directory") return null;
  const record = readOrigin(join(directory, ORIGIN));
  const parsed = record && parseOrigin(record.text);
  if (!parsed || !under(parsed.workspace, [worktree])) return null;
  const { workspace, origin } = parsed;
  const path = join(directory, FORMAT);
  try {
    const formats = readdirSync(directory).filter((name) => name !== ORIGIN);
    if (formats.length === 0) return null;
    if (!origin || resolve(workspace) !== workspace)
      return { workspace, path: directory, reason: "its origin record is not supported" };
    const other = formats.find((name) => name !== FORMAT);
    if (other) return { workspace, path: directory, reason: `${other} is not a supported format` };

    const parent = requirePrivate(directory);
    const payload = requirePrivate(path);
    for (const name of readdirSync(path)) {
      const stat = lstatSync(join(path, name));
      if (
        !CACHE_ENTRIES.has(name) ||
        !(stat.isDirectory() || stat.isFile()) ||
        stat.uid !== process.getuid?.() ||
        stat.dev !== parent.dev
      )
        return { workspace, path, reason: `it contains an unexpected entry, ${name}` };
    }
    const lock = join(root, "v1", "locks", `${key}.lock`);
    const lockStat = lstatSync(lock);
    if (!isPrivateFile(lockStat)) throw new Error(`${lock} is not a private regular file`);
    if (payload.dev !== parent.dev || realpathSync.native(path) !== path)
      throw new Error("it is on another volume or behind a symlink");
    const fingerprint = [
      ...[parent, payload, record.stat, lockStat].map(identity),
      record.text,
    ].join("\n");
    return { workspace, path, lock, fingerprint, origin };
  } catch (error) {
    return { workspace, path, reason: message(error) };
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Why a cache's workspace is not the directory it recorded, or null when it is. */
function mismatch(workspace: string, origin: Origin, worktree: string): string | null {
  try {
    const stat = lstatSync(workspace, { bigint: true });
    if (
      stat.isDirectory() &&
      stat.ino === origin.inode &&
      stat.birthtimeNs === origin.birthNs &&
      stat.dev === lstatSync(worktree, { bigint: true }).dev &&
      realpathSync.native(workspace) === workspace
    )
      return null;
    return "the workspace directory is not the one it recorded";
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "no workspace at this path can prove it owns this";
    return message(error);
  }
}

/** Match a live worktree with its caches. Reads only; never throws. */
export function planBloodCaches(target: string, env: BloodEnv = {}): BloodPlan {
  const worktree = canonicalPath(target);
  const plan: BloodPlan = { worktree, searched: null, owned: [], kept: [] };
  if (process.platform !== "darwin" && process.platform !== "linux") return plan;
  try {
    const root = env.cacheRoot ?? bloodCacheRoot();
    if (!root) return plan;
    plan.searched = join(root, "v1", "ws");
    for (const path of [root, join(root, "v1"), plan.searched]) {
      const check = checkPrivate(path);
      if (check.kind === "missing") return plan;
      if (check.kind === "blocked") throw new Error(`${path}: ${check.reason}`);
    }
    const found: (OwnedCache & { origin: Origin })[] = [];
    for (const key of readdirSync(plan.searched).filter((name) => KEY.test(name))) {
      const cache = readCache(root, key, worktree);
      if (!cache) continue;
      if ("reason" in cache) plan.kept.push(cache);
      else found.push(cache);
    }
    if (found.length > 0) requirePrivate(join(root, "v1", "locks"));
    for (const { origin, ...cache } of found) {
      const { workspace, path } = cache;
      const shared = [...found, ...plan.kept].filter((other) => other.workspace === workspace);
      const reason =
        shared.length > 1
          ? "several caches record this workspace"
          : mismatch(workspace, origin, worktree);
      if (reason) plan.kept.push({ workspace, path, reason });
      else plan.owned.push(cache);
    }
  } catch (error) {
    plan.owned = [];
    plan.unreadable = message(error);
  }
  return plan;
}

/** Start a result with everything the plan already keeps. */
function keptResult({ worktree, searched, unreadable, kept }: BloodPlan): BloodResult {
  return {
    removed: [],
    kept: unreadable
      ? [...kept, { workspace: worktree, path: searched ?? "", reason: unreadable }]
      : [...kept],
  };
}

/** Running Blood compilers; null when ps cannot list processes. */
async function listBloodProcesses(): Promise<BuildProcess[] | null> {
  const ps = await runAsync(["ps", "-axww", "-o", "pid=,ucomm=,args="]);
  if (!ps.ok) return null;
  return ps.stdout
    .split("\n")
    .map((line) => BLOOD_PROCESS.exec(line))
    .filter((match) => match !== null)
    .map((match) => ({ pid: Number(match[1]), command: match[2]! }));
}

/** Machine-wide open files (lsof), Blood processes (ps) and mounted volumes. */
export async function probeBloodActivity(): Promise<BloodActivity> {
  const [openFiles, processes, mounts] = await Promise.all([
    listOpenFiles(),
    listBloodProcesses(),
    listMounts(),
  ]);
  return { openFiles, processes, mounts };
}

/** Why a cache may be in use right now, or null when it is idle. */
function busyReason(path: string, worktree: string, activity: BloodActivity): string | null {
  if (!isListablePath(path) || !isListablePath(worktree))
    return "cannot check for use under a non-ASCII path";
  if (!activity.openFiles) return "cannot list open files (lsof unavailable)";
  if (!activity.processes) return "cannot list processes (ps unavailable)";
  if (activity.mounts === null) return "cannot list mounted volumes";
  if (activity.mounts.includes(` on ${path}`)) return "it contains a mounted volume";
  // The locks this process holds are open files too.
  const files = activity.openFiles.filter((file) => file.pid !== process.pid);
  const open = files.find((file) => under(file.path, [path]));
  if (open) return `open file ${open.path} (pid ${open.pid})`;
  // Blood keeps no lock or open file for a whole build, so look for the command.
  for (const { pid, command } of activity.processes) {
    // Linux marks a removed directory with a suffix. A removed one can also be missing.
    const cwd = files
      .find((file) => file.cwd && file.pid === pid)
      ?.path.replace(/ \(deleted\)$/, "");
    if (!cwd) return `cannot tell where Blood is running (pid ${pid})`;
    const paths = command.split(/[\s=]+/).map((arg) => resolve(cwd, arg));
    if (
      [cwd, ...paths].some((used) => under(used, [worktree])) ||
      [worktree, path].some((ref) => mentionsPath(command, ref))
    )
      return `Blood is running in the worktree (pid ${pid})`;
  }
  return null;
}

async function sizeKb(path: string): Promise<number | null> {
  try {
    return (await measureDirectory(path))?.apparentKb ?? null;
  } catch {
    return null;
  }
}

/**
 * Plan a removal while the worktree still exists, keeping every cache in use.
 * Once Git deletes the worktree, a build that started in it may no longer show
 * where it runs, so this answer stands for the removal that follows. Listing
 * open files is slow: plan before the checks that make the removal safe, and
 * use recheckBloodPlan after them.
 */
export async function planBloodRemoval(target: string, env: BloodEnv = {}): Promise<BloodPlan> {
  const plan = planBloodCaches(target, env);
  if (plan.owned.length === 0) return plan;
  let activity: BloodActivity | string;
  try {
    activity = await (env.activity ?? probeBloodActivity)();
  } catch (error) {
    activity = message(error);
  }
  const owned: OwnedCache[] = [];
  for (const cache of plan.owned) {
    const reason =
      typeof activity === "string" ? activity : busyReason(cache.path, plan.worktree, activity);
    if (reason) plan.kept.push({ workspace: cache.workspace, path: cache.path, reason });
    else owned.push(cache);
  }
  return { ...plan, owned };
}

/** Drop what changed since the plan was made. Call right before Git removes the worktree. */
export function recheckBloodPlan(plan: BloodPlan, env: BloodEnv = {}): BloodPlan {
  const current = planBloodCaches(plan.worktree, env);
  const owned: OwnedCache[] = [];
  for (const cache of current.owned) {
    const { workspace, path, fingerprint } = cache;
    if (plan.owned.some((item) => item.path === path && item.fingerprint === fingerprint)) {
      owned.push(cache);
      continue;
    }
    const kept = plan.kept.find((item) => item.path === path);
    const reason = kept?.reason ?? "it changed while the worktree was being checked";
    current.kept.push({ workspace, path, reason });
  }
  return { ...current, owned };
}

/** What removing this worktree would do with its caches. Reads only. */
export async function previewBloodCaches(target: string, env: BloodEnv = {}): Promise<BloodResult> {
  const plan = await planBloodRemoval(target, env);
  const result = keptResult(plan);
  for (const { workspace, path } of plan.owned)
    result.removed.push({ workspace, path, kb: await sizeKb(path) });
  return result;
}

const LOCK_SHARED = 1;
const LOCK_EXCLUSIVE = 2;
const LOCK_NONBLOCKING = 4;

function openFlock() {
  const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
  return dlopen(libc, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
}

interface HeldLock {
  path: string;
  fd: number;
  identity: string;
}

/** Take a lock the way Blood does, without waiting or creating the file. */
function takeLock(
  path: string,
  flock: (fd: number, how: number) => number,
  mode = LOCK_EXCLUSIVE,
): HeldLock {
  const { fd, stat } = openPrivateFile(path);
  if (flock(fd, mode | LOCK_NONBLOCKING) === 0) return { path, fd, identity: identity(stat) };
  closeSync(fd);
  throw new Error(`${path} is locked`);
}

function presentLocks(cache: OwnedCache): string[] {
  return CACHE_LOCKS.map((name) => join(cache.path, name)).filter((path) =>
    lstatSync(path, { throwIfNoEntry: false }),
  );
}

/** Why Git does not show the worktree as removed, or null when it does. */
async function registrationReason(worktree: string, repoRoot: string): Promise<string | null> {
  const list = await runAsync(["git", "-C", repoRoot, "worktree", "list", "--porcelain", "-z"]);
  const paths = list.stdout
    .split("\0")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonicalPath(line.slice("worktree ".length)));
  if (!list.ok || paths.length === 0) return "cannot confirm with Git that the worktree is gone";
  return paths.some((path) => under(path, [worktree])) ? "Git still lists the worktree" : null;
}

/**
 * Remove the planned caches of a worktree Git has just removed. Every lock is
 * taken first and held to the end, so a compiler that starts for a new checkout
 * at the same path waits for its cache, and a prune can't run at the same time.
 * Anything that can no longer be proven is kept and reported. Never throws.
 */
export async function removeBloodCaches(
  plan: BloodPlan,
  repoRoot: string,
  env: BloodEnv = {},
): Promise<BloodResult> {
  const { worktree } = plan;
  const result = keptResult(plan);
  const pending = new Set(plan.owned);
  if (pending.size === 0) return result;
  const keep = (cache: OwnedCache, reason: string) => {
    pending.delete(cache);
    result.kept.push({ workspace: cache.workspace, path: cache.path, reason });
  };
  const held: HeldLock[] = [];
  let library: ReturnType<typeof openFlock> | undefined;
  try {
    library = openFlock();
    const { flock } = library.symbols;
    const pruneLock = join(cacheRootOf([...pending][0]!), PRUNE_LOCK);
    // Blood prunes under an exclusive lock. Sharing it stops a prune without
    // stopping other worktrees from being removed at the same time.
    if (lstatSync(pruneLock, { throwIfNoEntry: false }))
      held.push(takeLock(pruneLock, flock, LOCK_SHARED));
    for (const cache of pending) {
      try {
        held.push(takeLock(cache.lock, flock));
        for (const path of presentLocks(cache)) held.push(takeLock(path, flock));
      } catch (error) {
        keep(cache, message(error));
      }
    }
    if (pending.size === 0) return result;
    const sizes = new Map<OwnedCache, number | null>();
    for (const cache of pending) sizes.set(cache, await sizeKb(cache.path));
    const registration = await registrationReason(worktree, repoRoot);
    const activity = await (env.activity ?? probeBloodActivity)();
    for (const cache of pending) {
      const reason =
        registration ??
        busyReason(cache.path, worktree, activity) ??
        changedReason(cache, worktree, held);
      if (reason) {
        keep(cache, reason);
        continue;
      }
      try {
        // Recursive rm unlinks symlinks inside the tree without following them.
        rmSync(cache.path, { recursive: true });
        pending.delete(cache);
        const { workspace, path } = cache;
        result.removed.push({ workspace, path, kb: sizes.get(cache) ?? null });
      } catch (error) {
        keep(cache, `it could not be removed completely: ${message(error)}`);
      }
    }
  } catch (error) {
    for (const cache of pending) keep(cache, message(error));
  } finally {
    for (const { fd } of held) closeSync(fd);
    library?.close();
  }
  return result;
}

/** <cache> from <cache>/v1/ws/<key>/f36. */
function cacheRootOf(cache: OwnedCache): string {
  return resolve(cache.path, "../../../..");
}

/** Why a locked cache is no longer the retired one that was planned, or null when it is. */
function changedReason(cache: OwnedCache, worktree: string, held: HeldLock[]): string | null {
  try {
    for (const path of [worktree, cache.workspace])
      if (lstatSync(path, { throwIfNoEntry: false })) return `${path} exists again`;
    const current = readCache(cacheRootOf(cache), basename(dirname(cache.path)), worktree);
    if (!current || !("fingerprint" in current) || current.fingerprint !== cache.fingerprint)
      return "it changed since it was checked";
    // A lock file that was replaced or deleted no longer excludes a compiler
    // that opens it by name, and one that appeared may be held by another.
    const pruneLock = join(cacheRootOf(cache), PRUNE_LOCK);
    const heldPaths = held.map((lock) => lock.path);
    for (const path of new Set([
      cache.lock,
      ...presentLocks(cache),
      ...heldPaths.filter((path) => under(path, [cache.path])),
      pruneLock,
    ])) {
      const lock = held.find((item) => item.path === path);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (lock?.identity !== (stat && identity(stat))) return `${path} changed since it was locked`;
    }
    return null;
  } catch (error) {
    return message(error);
  }
}

/** Indented lines listing caches with sizes, then kept ones with reasons. */
export function bloodLines(
  { removed, kept }: BloodResult,
  removedVerb: string,
  keptVerb: string,
): string[] {
  const lines: string[] = [];
  if (removed.length > 0) {
    lines.push(`${removedVerb} Blood compiler caches (${humanSize(totalKb(removed))}):`);
    for (const { kb, workspace, path } of removed)
      lines.push(`  ${humanSize(kb).padStart(6)}  ${workspace}  ${path}`);
  }
  for (const { workspace, path, reason } of kept)
    lines.push(
      `${keptVerb} Blood compiler cache ${path ? `${path} ` : ""}for ${workspace}: ${reason}`,
    );
  return lines;
}
