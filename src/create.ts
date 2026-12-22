// wt new — create a worktree, sync gitignored config, install dependencies.

import {
  existsSync,
  lstatSync,
  realpathSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  type CheckoutRecord,
  type ClonePlan,
  checkoutClone,
  checkoutWithGit,
  cloneCheckoutReason,
  planClone,
} from "./clone.ts";
import {
  type CreateSource,
  listWorktrees,
  resolveCommit,
  resolveCreateSource,
  resolvePrimaryRepo,
} from "./git.ts";
import { applySyncPlan, planSync } from "./sync.ts";
import { ensureSharedScratchpad } from "./scratchpad.ts";
import { bold, dim, run, runAsync, spinner } from "./term.ts";
import { detail, err, ExitError, info, log } from "./ui.ts";

export interface CreateOptions {
  verbose: boolean;
  install: boolean;
  /** Run the repository's `wt.toml` post-install command; defaults to enabled. */
  postInstall?: boolean;
  cwd: string;
  extraFlags: string[];
  destination?: string;
  installRunner?: (wtDir: string) => Promise<number>;
  postInstallRunner?: (wtDir: string, command: string) => Promise<number>;
}

export interface CreateConfig {
  /** Command run in the new worktree after dependencies install. */
  postInstall?: string;
}

const CONFIG_FILE = "wt.toml";

function readCloneEnabled(): boolean {
  const configHome = process.env.XDG_CONFIG_HOME || join(process.env.HOME || homedir(), ".config");
  const path = join(configHome, "wt", "config.toml");
  if (!existsSync(path)) return true;
  const parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as { create?: { clone?: unknown } };
  const value = parsed.create?.clone;
  if (value !== undefined && typeof value !== "boolean")
    throw new Error(`${path}: create.clone must be a boolean`);
  return value ?? true;
}

/**
 * Read repository create policy from `<repoRoot>/wt.toml`. Read from the primary
 * checkout, like `.worktreeinclude`, so the command is repository policy rather
 * than whatever a branch happens to carry.
 */
export function readCreateConfig(repoRoot: string): CreateConfig {
  const path = join(repoRoot, CONFIG_FILE);
  if (!existsSync(path)) return {};
  let parsed: { create?: { postInstall?: unknown } };
  try {
    parsed = Bun.TOML.parse(readFileSync(path, "utf8")) as typeof parsed;
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const postInstall = parsed.create?.postInstall;
  if (postInstall !== undefined && (typeof postInstall !== "string" || postInstall.trim() === "")) {
    throw new Error(`${path}: create.postInstall must be a non-empty string`);
  }
  return postInstall ? { postInstall: postInstall.trim() } : {};
}

export function slugFor(branch: string): string {
  return branch.replaceAll("/", "-");
}

const LOCKFILES = [
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "deno.lock",
];

function hasDependencyConfig(dir: string): boolean {
  if (LOCKFILES.some((f) => existsSync(join(dir, f)))) return true;
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return false;
  try {
    return typeof JSON.parse(readFileSync(pkg, "utf8")).packageManager === "string";
  } catch {
    return false;
  }
}

/** Absolute path of the worktree's private git dir (<primary>/.git/worktrees/<name>), or null on git failure. */
function worktreeGitDir(wtDir: string): string | null {
  return run(["git", "-C", wtDir, "rev-parse", "--absolute-git-dir"]).trim() || null;
}

export interface ProvenanceMarker {
  createdAt: string;
  updatedAt: string;
  branch: string;
  base: string | null;
  /** Absent on markers written before source selection was recorded. */
  source?: CreateSource;
  /** Absent on markers written before checkout mode was recorded. */
  checkout?: CheckoutRecord;
  phase: "created" | "synced" | "installing" | "post-install" | "ready" | "incomplete";
  syncedFiles: string[];
  failure?: string;
  recoveryCommand?: string;
  postInstall?: {
    command: string;
  };
  sync?: {
    source: string;
    mode: "manifest" | "legacy" | "none";
    manifestHash: string | null;
    copiedPaths: string[];
    copiedFiles: number;
    copiedBytes: number;
  };
}

function writeProvenance(wtDir: string, marker: ProvenanceMarker): void {
  const gitDir = worktreeGitDir(wtDir);
  if (!gitDir) {
    info("Skipping provenance marker (could not resolve the worktree's git dir)");
    return;
  }
  try {
    marker.updatedAt = new Date().toISOString();
    writeFileSync(join(gitDir, "wt.json"), JSON.stringify(marker, null, 2) + "\n");
  } catch (e) {
    info(`Skipping provenance marker (${e instanceof Error ? e.message : e})`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function readProvenance(wtDir: string): ProvenanceMarker | null {
  const gitDir = worktreeGitDir(wtDir);
  if (!gitDir) return null;
  const markerPath = join(gitDir, "wt.json");
  if (!existsSync(markerPath)) return null;
  try {
    return JSON.parse(readFileSync(markerPath, "utf8")) as ProvenanceMarker;
  } catch {
    return null;
  }
}

// Resolve existing parents before computing relative links, even when the caller
// reaches the destination through a symlink. Never follow a redirect at the leaf.
function explicitDestination(repoRoot: string, cwd: string, destination: string): string {
  const target = resolve(cwd, destination);
  if (lstatSync(target, { throwIfNoEntry: false }))
    throw new Error(`Destination already exists: ${target}`);
  let parent = dirname(target);
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  const physical = resolve(realpathSync.native(parent), relative(parent, target));
  for (const { path } of listWorktrees(repoRoot)) {
    if (physical === path || physical.startsWith(path + sep)) {
      throw new Error(`Destination is inside an existing worktree: ${path}`);
    }
  }
  return physical;
}

async function planSource(
  repoRoot: string,
  branch: string,
  base: string | undefined,
): Promise<{ source: CreateSource; advance?: { head: string; behind: number } }> {
  const source = resolveCreateSource(repoRoot, branch, base);
  if (base === undefined || source.kind === "base") return { source };

  const head = resolveCommit(repoRoot, base);
  if (!head) throw new Error(`cannot resolve worktree base ${base}`);
  if (head === source.head) return { source };

  const counts = await runAsync([
    "git",
    "-C",
    repoRoot,
    "rev-list",
    "--left-right",
    "--count",
    `${head}...${source.head}`,
  ]);
  const match = /^(\d+)\s+(\d+)$/.exec(counts.stdout.trim());
  if (!counts.ok || !match)
    throw new Error(`cannot compare ${branch} with ${base}: ${counts.stderr.trim()}`);
  const behind = Number(match[1]);
  const ahead = Number(match[2]);
  if (ahead > 0) {
    const name = source.kind === "local" ? `Local branch ${branch}` : `Cached origin/${branch}`;
    throw new Error(
      `${name} has commits outside ${base}.\n` +
        `To resume, run wt new ${shellQuote(branch)}.\n` +
        `To start from ${base}, use an unused branch name, e.g. wt new ${shellQuote(branch + "-2")} ${shellQuote(base)}.`,
    );
  }

  // Only a local ref can be advanced. Leave the cached origin ref where Git last saw it.
  if (source.kind === "origin") return { source: { kind: "base", ref: base, head } };
  return { source, advance: { head, behind } };
}

export async function cmdNew(
  branch: string,
  base: string | undefined,
  opts: CreateOptions,
): Promise<string> {
  const repoRoot = resolvePrimaryRepo(opts.cwd);
  const { source, advance } = await planSource(repoRoot, branch, base);
  let createConfig: CreateConfig;
  let cloneEnabled: boolean;
  try {
    createConfig = readCreateConfig(repoRoot);
    cloneEnabled = process.platform !== "darwin" || readCloneEnabled();
  } catch (e) {
    err(e instanceof Error ? e.message : String(e));
    throw new ExitError(1);
  }
  const wtDir =
    opts.destination === undefined
      ? join(dirname(repoRoot), `${basename(repoRoot)}-worktrees`, slugFor(branch))
      : explicitDestination(repoRoot, opts.cwd, opts.destination);

  console.log("");
  mkdirSync(dirname(wtDir), { recursive: true });

  const existing = source.kind === "local";
  let fastForwardedFrom: string | null = null;
  let laneCreated = false;
  let checkoutPlan: ClonePlan;
  try {
    if (advance) {
      if (listWorktrees(repoRoot).some((wt) => wt.branch === branch))
        throw new Error(`cannot fast-forward ${branch}: branch is already checked out`);
      const updated = await runAsync([
        "git",
        "-C",
        repoRoot,
        "update-ref",
        source.ref,
        advance.head,
        source.head,
      ]);
      if (!updated.ok) throw new Error(`cannot fast-forward ${branch}: ${updated.stderr.trim()}`);
      fastForwardedFrom = source.head;
      source.head = advance.head;
      info(
        `Fast-forwarded ${branch} to ${base} (${advance.behind} commits behind, no unique commits)`,
      );
    }
    const trackingFlag = opts.extraFlags.some(
      (flag) =>
        flag === "-t" || flag === "--track" || flag.startsWith("--track=") || flag === "--no-track",
    );
    const newBranchFlags = opts.extraFlags.map((flag) => (flag === "-t" ? "--track" : flag));
    checkoutPlan = cloneEnabled
      ? await planClone(repoRoot, source.head, opts.extraFlags)
      : { reason: "disabled by create.clone in user config" };
    const add = [
      "git",
      "-C",
      repoRoot,
      "worktree",
      "add",
      ...("files" in checkoutPlan ? ["--no-checkout"] : []),
    ];
    const addArgs = existing
      ? [...add, wtDir, branch, ...opts.extraFlags]
      : [
          ...add,
          ...(trackingFlag ? [] : ["--no-track"]),
          "-b",
          branch,
          wtDir,
          source.ref,
          ...newBranchFlags,
        ];
    info(
      existing
        ? `Checking out existing branch ${bold(branch)}`
        : `Creating worktree ${bold(branch)} from ${dim(source.ref)}`,
    );
    info(`Source: ${source.ref} (${source.head})`);
    const spin = spinner("Creating worktree");
    const added = await runAsync(addArgs);
    laneCreated = added.ok;
    spin.stop();
    if (!added.ok) {
      err("Failed to create worktree");
      detail(added.stderr);
      throw new ExitError(1);
    }
  } catch (error) {
    if (fastForwardedFrom !== null && !laneCreated) {
      const lane = listWorktrees(repoRoot).find((wt) => wt.branch === branch);
      if (lane) {
        err(
          `Worktree exists at ${lane.path}, but setup did not complete; keeping ${branch} unchanged`,
        );
      } else {
        const restored = await runAsync([
          "git",
          "-C",
          repoRoot,
          "update-ref",
          source.ref,
          fastForwardedFrom,
          source.head,
        ]);
        if (!restored.ok) {
          err(
            `Could not restore ${branch} after lane creation failed (the branch may have changed)`,
          );
          detail(restored.stderr);
        }
      }
    }
    throw error;
  }
  if (base !== undefined && resolveCommit(wtDir, "HEAD") !== source.head)
    throw new Error(
      `Worktree at ${wtDir} differs from the requested commit ${source.head}. Setup stopped. Inspect the checkout before continuing.`,
    );
  log(`Worktree created at ${dim(wtDir)}`);

  const createdAt = new Date().toISOString();
  const checkout: CheckoutRecord =
    "files" in checkoutPlan
      ? { mode: "clone", cloned: 0, rewritten: 0 }
      : { mode: "git", cloned: 0, rewritten: 0, reason: checkoutPlan.reason };
  const marker: ProvenanceMarker = {
    createdAt,
    updatedAt: createdAt,
    branch,
    base: existing ? null : source.ref,
    source,
    checkout,
    phase: "created",
    syncedFiles: [],
  };
  writeProvenance(wtDir, marker);

  if ("files" in checkoutPlan) {
    const checkoutSpin = spinner("Checking out tracked files");
    try {
      const reason = await cloneCheckoutReason(wtDir, source.head, checkoutPlan.files);
      if (reason) {
        checkout.mode = "git";
        checkout.reason = reason;
        await checkoutWithGit(wtDir);
      } else {
        checkoutSpin.update("Cloning and verifying tracked files");
        await checkoutClone(repoRoot, wtDir, source.head, checkoutPlan.files, checkout);
      }
    } catch (e) {
      checkoutSpin.stop();
      marker.phase = "incomplete";
      marker.failure = e instanceof Error ? e.message : String(e);
      const quotedLane = shellQuote(wtDir);
      marker.recoveryCommand = `git -C ${quotedLane} --work-tree=${quotedLane} restore --source=HEAD --staged --worktree -- .`;
      writeProvenance(wtDir, marker);
      err("Failed to check out tracked files");
      detail(
        `${marker.failure}\nWorktree kept at ${wtDir}\n` +
          `After saving any local edits, restore tracked files with: ${marker.recoveryCommand}\n` +
          `Then run wt sync and any remaining setup steps.`,
      );
      throw new ExitError(1);
    }
    checkoutSpin.stop();
    writeProvenance(wtDir, marker);
  }

  info("Syncing gitignored files");
  let synced: string[] = [];
  let syncPlan: Awaited<ReturnType<typeof planSync>> | null = null;
  const syncSpin = spinner("Syncing files");
  try {
    await ensureSharedScratchpad(repoRoot, wtDir);
    syncPlan = await planSync(repoRoot, wtDir);
    if (syncPlan.mode === "legacy")
      info("No .worktreeinclude found; using v2 legacy sync defaults");
    const copyCount = syncPlan.summary.copy;
    if (copyCount > 0) {
      syncSpin.update(`Syncing ${copyCount} files`);
      synced = await applySyncPlan(syncPlan, opts.verbose);
    }
    syncSpin.stop();
    if (synced.length === 0) log("No gitignored files to sync");
    else log(`Synced ${bold(synced.length)} files`);
  } catch (e) {
    syncSpin.stop();
    marker.phase = "incomplete";
    marker.failure = e instanceof Error ? e.message : String(e);
    marker.recoveryCommand = `cd ${shellQuote(repoRoot)} && wt sync --to ${shellQuote(wtDir)}`;
    writeProvenance(wtDir, marker);
    err("Failed to sync gitignored files");
    detail(marker.failure);
    detail(`Worktree kept at ${wtDir}\nRetry with: ${marker.recoveryCommand}`);
    throw new ExitError(1);
  }

  marker.phase = "synced";
  marker.syncedFiles = synced;
  marker.sync = syncPlan
    ? {
        source: syncPlan.source,
        mode: syncPlan.mode,
        manifestHash: syncPlan.manifestHash,
        copiedPaths: synced,
        copiedFiles: synced.length,
        copiedBytes: syncPlan.bytesToCopy,
      }
    : undefined;
  writeProvenance(wtDir, marker);

  let installRan = false;
  if (!opts.install) {
    info("Skipping install (--no-install)");
  } else if (!opts.installRunner && !Bun.which("ni")) {
    info("Skipping install (ni not found)");
  } else if (!hasDependencyConfig(wtDir)) {
    info("Skipping install (no lockfile or packageManager)");
  } else {
    marker.phase = "installing";
    writeProvenance(wtDir, marker);
    installRan = true;
    info("Installing dependencies");
    console.log("");
    let code: number;
    try {
      code = opts.installRunner
        ? await opts.installRunner(wtDir)
        : await Bun.spawn(["ni"], { cwd: wtDir, stdout: "inherit", stderr: "inherit" }).exited;
    } catch (e) {
      marker.phase = "incomplete";
      marker.failure = `dependency install failed: ${e instanceof Error ? e.message : String(e)}`;
      marker.recoveryCommand = `cd ${shellQuote(wtDir)} && ni`;
      writeProvenance(wtDir, marker);
      console.log("");
      err("Dependency install failed");
      detail(`${marker.failure}\nWorktree kept at ${wtDir}\nRetry with: ${marker.recoveryCommand}`);
      throw new ExitError(1);
    }
    console.log("");
    if (code === 0) log("Dependencies installed");
    else {
      marker.phase = "incomplete";
      marker.failure = `dependency install exited ${code}`;
      marker.recoveryCommand = `cd ${shellQuote(wtDir)} && ni`;
      writeProvenance(wtDir, marker);
      err("Dependency install failed");
      detail(`Worktree kept at ${wtDir}\nRetry with: ${marker.recoveryCommand}`);
      throw new ExitError(code || 1);
    }
  }

  if (createConfig.postInstall && opts.postInstall !== false && installRan) {
    const command = createConfig.postInstall;
    marker.phase = "post-install";
    marker.postInstall = { command };
    writeProvenance(wtDir, marker);
    info(`Running post-install: ${bold(command)}`);
    console.log("");
    let code: number;
    try {
      code = opts.postInstallRunner
        ? await opts.postInstallRunner(wtDir, command)
        : await Bun.spawn(["/bin/sh", "-c", command], {
            cwd: wtDir,
            stdout: "inherit",
            stderr: "inherit",
          }).exited;
    } catch (e) {
      marker.phase = "incomplete";
      marker.failure = `post-install failed: ${e instanceof Error ? e.message : String(e)}`;
      marker.recoveryCommand = `cd ${shellQuote(wtDir)} && ${command}`;
      writeProvenance(wtDir, marker);
      console.log("");
      err("Post-install failed");
      detail(`${marker.failure}\nWorktree kept at ${wtDir}\nRetry with: ${marker.recoveryCommand}`);
      throw new ExitError(1);
    }
    console.log("");
    if (code === 0) log("Post-install finished");
    else {
      marker.phase = "incomplete";
      marker.failure = `post-install exited ${code}`;
      marker.recoveryCommand = `cd ${shellQuote(wtDir)} && ${command}`;
      writeProvenance(wtDir, marker);
      err("Post-install failed");
      detail(`${marker.failure}\nWorktree kept at ${wtDir}\nRetry with: ${marker.recoveryCommand}`);
      throw new ExitError(code || 1);
    }
  } else if (createConfig.postInstall && opts.postInstall === false) {
    info("Skipping post-install (--no-post-install)");
  } else if (createConfig.postInstall && !installRan && opts.install) {
    info("Skipping post-install (dependencies were not installed)");
  }

  marker.phase = "ready";
  delete marker.failure;
  delete marker.recoveryCommand;
  writeProvenance(wtDir, marker);
  console.log("");
  log(`Worktree ready at ${bold(wtDir)}`);
  console.log("");
  return wtDir;
}
