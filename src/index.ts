// wt — git worktree helper.
//
// Creates worktrees as siblings of the repo (`../<repo>-worktrees/<slug>/`,
// branch slashes → dashes), shares Scratchpad, syncs gitignored config (env, editor
// settings) from the source repo, and installs dependencies via `ni`.

import { cmdNew } from "./create.ts";
import { cmdLs } from "./ls.ts";
import { cmdRm } from "./rm.ts";
import { bold, spinner } from "./term.ts";
import { err, ExitError } from "./ui.ts";

const HELP = `${bold("Usage:")} wt <command> [args]

${bold("Commands:")}
  wt                   Interactive picker (TTY only)
  wt [new|create] <branch> [base] [flags]
                       Omit base to resume a local or cached origin branch
                       Explicit base requires the same commit or a fast-forward
                       For a conflicting history, choose an unused branch name
                       New branch base defaults to origin/HEAD, main/master/dev
                       Runs wt.toml [create] postInstall after dependencies
                       --path <dir> creates at a new destination relative to the caller or absolute
                       Extra flags are passed to git worktree add
  wt sync [flags]       Copy selected ignored files between worktrees
                       --from primary|current|<path>  source (default: primary)
                       --to <branch|path>             target (default: current)
                       --dry-run  plan only · --json  machine-readable plan
                       --force    overwrite conflicting target files
  wt scratchpad <target> [--json | --apply <plan.json>]
                       Preview or convert a reconciled local Scratchpad to shared storage
  wt rm|remove <target> [flags]
                       Remove worktree (keeps branch by default)
                       <target> is a branch name, worktree dir name, or path —
                       detached worktrees are addressed by dir name or path
                       -D, --delete-branch  Also delete the branch
                       --dry-run     run the checks, list what would go
                       --keep-xcode  keep the lane's Xcode build outputs
                       --clean-scratch  also remove the lane's own wt scratch;
                                     refuses if it's in use or can't be verified
                       Refuses dirty worktrees; wt never uses --force
                       On macOS also removes the lane's Xcode build outputs
                       (XcodeBuildMCP workspaces, Xcode DerivedData)
                       Also removes Blood compiler caches proven to be the lane's
  wt ls|list [flags]    Status table: branch, dirty, ahead/behind, PR, size, age
                       Sizes come from a 24h per-worktree cache (~ marks
                       a cached value); du only runs on cache misses
                       -v, --verdicts  append reachability verdicts
                       --json     machine-readable records
                       --all      scan every <repo>-worktrees dir under ~/Developer
                       --fresh    remeasure sizes, ignoring the cache
                       --no-size  skip size measurement entirely
  wt du [target] [flags]
                       Owned disk: checkout + lane-private Git metadata
                       --json  machine-readable breakdown · --fresh  remeasure
  wt scratch <absolute-worktree-path>
                       Print a new private temp directory for one job's disposable
                       builds and installs. Reuse the printed path for that job
  wt artifacts <absolute-worktree-path> [--json]
                       Preview the worktree's managed scratch, Blood compiler
                       caches and any matching Claude Code session scratchpads,
                       even after the worktree is gone. Read-only; unverified matches may not be yours to delete
  wt reap [flags]       Report reapable worktrees (dry run by default)
                       Auto-removable: REACHABLE, REACHABLE_BRANCH, EMPTY,
                       CONTENT_LANDED; open/unknown PR state always vetoes
                       PUSHED_ONLY requires a confirmed merged PR
                       --apply             remove them (branches are kept)
                       --keep-xcode        keep lanes' Xcode build outputs
                       --all               sweep every repo under ~/Developer
                       --older-than <days> only lanes with older last commits

${bold("Options:")}
  --verbose            Show detailed rsync output
  --no-install         Skip dependency install
  --no-post-install    Skip the wt.toml post-install command
  -h, --help           Show this help`;

const SCRATCHPAD_HELP = `${bold("Usage:")} wt scratchpad <target> [--json | --apply <plan.json>]

Preview a local Scratchpad with --json, reconcile each review entry into the
primary Scratchpad, then add its resolution to the saved plan before --apply.

Minimal plan example (keep snapshot fields from the --json preview):
{
  "version": 1,
  "primary": "/path/to/repo",
  "worktree": "/path/to/repo-worktrees/lane",
  "head": "<commit SHA from preview>",
  "state": "legacy",
  "sourceHash": "<snapshot hash from preview>",
  "entries": [
    { "path": "note.md", "kind": "file", "hash": "<entry hash from preview>", "mode": 420, "status": "review" }
  ],
  "resolutions": [
    {
      "path": "note.md",
      "sourceHash": "<entry hash from preview>",
      "disposition": "integrated",
      "reason": "Relevant facts are in the canonical note.",
      "evidence": { "path": "notes/canonical.md", "hash": "<canonical file SHA-256>" }
    }
  ]
}

Dispositions: integrated, superseded, preserved. Evidence is a regular file
inside the primary Scratchpad; its hash is the SHA-256 of its contents.`;

let verbose = false;
let install = true;
let postInstall = true;
const args: string[] = [];
for (const a of process.argv.slice(2)) {
  if (a === "--verbose") verbose = true;
  else if (a === "--no-install") install = false;
  else if (a === "--no-post-install") postInstall = false;
  else args.push(a);
}

// `help` is a reserved word, not a branch: a diagnostic call must never create a worktree.
if (args[0] === "help" || args[0] === "-h" || args[0] === "--help") {
  console.log(HELP);
  process.exit(0);
}

const cwd = process.cwd();

// Bare `wt` is the "look around" gesture: the picker owns the terminal, so it
// only makes sense on a TTY. Every subcommand stays inline and leaves its
// output in scrollback. Piped or scripted, bare wt is just help.
if (args.length === 0) {
  if (!process.stdout.isTTY) {
    console.log(HELP);
    process.exit(0);
  }
  const { runPicker } = await import("./picker.ts");
  try {
    await runPicker({ cwd });
    // The renderer owns the process from here; the picker's quit() exits.
    await new Promise(() => {});
  } catch (e) {
    exitFrom(e);
  }
}

const command = args[0]!;

if (command === "ls" || command === "list") {
  let json = false;
  let all = false;
  let verdicts = false;
  let fresh = false;
  let noSize = false;
  for (const a of args.slice(1)) {
    if (a === "--json") json = true;
    else if (a === "--all") all = true;
    else if (a === "-v" || a === "--verdicts") verdicts = true;
    else if (a === "--fresh") fresh = true;
    else if (a === "--no-size") noSize = true;
    else {
      err(`unknown flag for wt ls: ${a}`);
      process.exit(1);
    }
  }
  if (fresh && noSize) {
    err("--fresh and --no-size conflict: one remeasures sizes, the other skips them");
    process.exit(1);
  }
  const sizeMode = fresh ? "fresh" : noSize ? "skip" : undefined;
  const spin = json ? null : spinner(all ? "Scanning ~/Developer" : "Scanning worktrees");
  try {
    const out = await cmdLs({ json, all, verdicts, cwd, scan: { sizeMode } });
    spin?.stop();
    console.log(out);
  } catch (e) {
    spin?.stop();
    exitFrom(e);
  }
  process.exit(0);
}

if (command === "reap") {
  let apply = false;
  let all = false;
  let keepXcode = false;
  let olderThanDays: number | undefined;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--apply") apply = true;
    else if (a === "--all") all = true;
    else if (a === "--keep-xcode") keepXcode = true;
    else if (a === "--older-than") {
      olderThanDays = Number(rest[++i]);
      if (!Number.isFinite(olderThanDays) || olderThanDays < 0) {
        err("--older-than expects a number of days");
        process.exit(1);
      }
    } else {
      err(`unknown flag for wt reap: ${a}`);
      process.exit(1);
    }
  }
  const { applyReap, planReap, renderReapReport } = await import("./reap.ts");
  const spin = spinner(all ? "Planning reap across ~/Developer" : "Planning reap");
  try {
    const entries = await planReap({ all, olderThanDays, cwd, keepXcode });
    spin.stop();
    if (entries.length === 0) {
      console.log("no worktrees to consider");
      process.exit(0);
    }
    const applied = apply ? await applyReap(entries) : undefined;
    console.log(renderReapReport(entries, apply, applied));
    const planSkips = entries.some((e) => e.disposition === "skip");
    const applySkips = (applied?.skipped.length ?? 0) > 0;
    process.exit(planSkips || applySkips ? 1 : 0);
  } catch (e) {
    spin.stop();
    exitFrom(e);
  }
}

if (command === "scratchpad") {
  if (args[1] === "--help" || args[1] === "-h") {
    console.log(SCRATCHPAD_HELP);
    process.exit(0);
  }
  const target = args[1];
  let apply: string | undefined;
  let json = false;
  for (let i = 2; i < args.length; i++) {
    if (args[i] === "--json") json = true;
    else if (args[i] === "--apply" && args[i + 1] && !args[i + 1]!.startsWith("--"))
      apply = args[++i];
    else {
      err(`unknown or incomplete scratchpad option: ${args[i]}`);
      process.exit(1);
    }
  }
  if (!target || target.startsWith("--")) {
    err("wt scratchpad expects a worktree target");
    process.exit(1);
  }
  try {
    const { planScratchpadMigration, applyScratchpadMigration } =
      await import("./scratchpad-migration.ts");
    if (apply) {
      const plan = await Bun.file(apply).json();
      const result = await applyScratchpadMigration(cwd, target, plan);
      console.log(json ? JSON.stringify(result) : `Shared Scratchpad: ${result.worktree}`);
    } else {
      const plan = await planScratchpadMigration(cwd, target);
      console.log(
        json
          ? JSON.stringify(plan, null, 2)
          : [
              `${plan.worktree}: ${plan.state}`,
              ...plan.entries
                .filter((entry) => entry.status === "review")
                .map((entry) => `review ${entry.kind} ${entry.path}`),
              "Use --json to save a plan. Reconcile review entries into canonical storage before --apply <plan.json>.",
            ].join("\n"),
      );
    }
  } catch (error) {
    exitFrom(error);
  }
  process.exit(0);
}

if (command === "sync") {
  let from: string | undefined;
  let to: string | undefined;
  let dryRun = false;
  let json = false;
  let force = false;
  const rest = args.slice(1);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--from" || arg === "--to") {
      const value = rest[++i];
      if (!value) {
        err(`${arg} expects a value`);
        process.exit(1);
      }
      if (arg === "--from") from = value;
      else to = value;
    } else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--force") force = true;
    else {
      err(`unknown flag for wt sync: ${arg}`);
      process.exit(1);
    }
  }
  try {
    const { cmdSync, renderSyncPlan } = await import("./sync-command.ts");
    const result = await cmdSync({ cwd, from, to, dryRun, json, force, verbose });
    console.log(json ? JSON.stringify(result, null, 2) : renderSyncPlan(result.plan));
  } catch (e) {
    exitFrom(e);
  }
  process.exit(0);
}

if (command === "du") {
  let target: string | undefined;
  let json = false;
  let fresh = false;
  for (const arg of args.slice(1)) {
    if (arg === "--json") json = true;
    else if (arg === "--fresh") fresh = true;
    else if (!arg.startsWith("-") && !target) target = arg;
    else {
      err(`unknown argument for wt du: ${arg}`);
      process.exit(1);
    }
  }
  const spin = json ? null : spinner("Measuring owned disk");
  try {
    const { cmdDu } = await import("./du.ts");
    const out = await cmdDu({ cwd, target, json, fresh });
    spin?.stop();
    console.log(out);
  } catch (e) {
    spin?.stop();
    exitFrom(e);
  }
  process.exit(0);
}

if (command === "scratch") {
  const target = args[1];
  if (target === "-h" || target === "--help") {
    console.log(HELP);
    process.exit(0);
  }
  if (args.length !== 2 || !target || target.startsWith("-")) {
    err("wt scratch expects one absolute worktree path");
    process.exit(1);
  }
  try {
    const { allocateScratch } = await import("./scratch.ts");
    console.log(allocateScratch(target));
  } catch (e) {
    exitFrom(e);
  }
  process.exit(0);
}

if (command === "artifacts") {
  let target: string | undefined;
  let json = false;
  for (const arg of args.slice(1)) {
    if (arg === "--json") json = true;
    else if (arg === "-h" || arg === "--help") {
      console.log(HELP);
      process.exit(0);
    } else if (!arg.startsWith("-") && !target) target = arg;
    else {
      err(`unknown argument for wt artifacts: ${arg}`);
      process.exit(1);
    }
  }
  if (!target) {
    err("wt artifacts expects an absolute worktree path");
    process.exit(1);
  }
  const spin = json ? null : spinner("Measuring temporary files");
  try {
    const { cmdArtifacts } = await import("./artifacts.ts");
    const out = await cmdArtifacts({ target, json });
    spin?.stop();
    console.log(out);
  } catch (e) {
    spin?.stop();
    exitFrom(e);
  }
  process.exit(0);
}

if (command === "rm" || command === "remove") {
  const rest = args.slice(1);
  const target = rest[0];
  if (!target || target.startsWith("-")) {
    console.log(HELP);
    process.exit(1);
  }
  let deleteBranch = false;
  let dryRun = false;
  let keepXcode = false;
  let cleanScratch = false;
  for (const a of rest.slice(1)) {
    if (a === "-D" || a === "--delete-branch") deleteBranch = true;
    else if (a === "--dry-run") dryRun = true;
    else if (a === "--keep-xcode") keepXcode = true;
    else if (a === "--clean-scratch") cleanScratch = true;
    else {
      console.error(
        `unknown flag for wt rm: ${a} (wt never passes flags through to git worktree remove)`,
      );
      process.exit(1);
    }
  }
  try {
    await cmdRm(target, {
      deleteBranch,
      cwd,
      dryRun,
      cleanScratch,
      xcode: keepXcode ? false : undefined,
    });
  } catch (e) {
    exitFrom(e);
  }
  process.exit(0);
}

// Default command: create. `wt <branch> [base]` === `wt new <branch> [base]`.
const rest = command === "new" || command === "create" ? args.slice(1) : args;
const branch = rest[0];
if (!branch || branch.startsWith("-")) {
  console.log(HELP);
  process.exit(1);
}
let base: string | undefined;
let flagStart = 1;
if (rest.length > 1 && !rest[1]!.startsWith("-")) {
  base = rest[1]!;
  flagStart = 2;
}
try {
  let destination: string | undefined;
  const extraFlags: string[] = [];
  for (let i = flagStart; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg !== "--path" && !arg.startsWith("--path=")) {
      extraFlags.push(arg);
      continue;
    }
    if (destination !== undefined) throw new Error("--path may only be specified once");
    destination = arg === "--path" ? rest[++i] : arg.slice("--path=".length);
    if (!destination?.trim() || destination.startsWith("-"))
      throw new Error("--path requires a destination");
  }
  await cmdNew(branch, base, {
    destination,
    verbose,
    install,
    postInstall,
    cwd,
    extraFlags,
  });
} catch (e) {
  exitFrom(e);
}

function exitFrom(e: unknown): never {
  if (e instanceof ExitError) process.exit(e.code);
  err(e instanceof Error ? e.message : String(e));
  process.exit(1);
}
