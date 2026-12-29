---
name: wt
description: "Git worktree helper that creates worktrees with gitignored file sync, dependency install, and the repository wt.toml post-install command. Use when: (1) Creating new worktrees for parallel development, (2) Managing worktree lifecycle (create, remove, list), (3) Troubleshooting worktree-related issues (hook failures, file sync). Located at ~/Developer/wt."
disable-model-invocation: true
---

# wt - Git Worktree Helper

Quickly spin up git worktrees with a shared Scratchpad, selected ignored files synced, dependencies installed, and the repository's `wt.toml` post-install command.

## When to use

- Create a new worktree for parallel feature development
- Remove a finished worktree while retaining its branch by default
- List active worktrees
- Debug worktree setup issues (e.g., git hooks, file sync)

Requires: `git`, `rsync`, [`ni`](https://github.com/antfu/ni).

## Quick Decision Tree

```
Worktree task?
├─ New feature branch     → wt new x/my-feature
├─ Branch off non-main    → wt new x/my-feature develop
├─ Skip repo post-install → wt new x/my-feature --no-post-install
├─ Done with branch       → wt rm x/my-feature
├─ See worktree status    → wt ls  (always inline; bare `wt` is a TTY picker — never use it)
├─ Preview ignored sync   → wt sync --dry-run --json
├─ Convert local Scratchpad → wt scratchpad x/my-feature --json  (regenerate or resolve, then --apply)
├─ Fleet-wide inventory   → wt ls --all --json
├─ Explain disk ownership → wt du --json
├─ Disposable build space → wt scratch <absolute-worktree-path>
├─ Leftover temp files    → wt artifacts <absolute-worktree-path> --json  (read-only)
└─ Clean up landed lanes  → wt reap   (dry run; --apply to remove)
```

## Commands

### Create

```bash
# Implicit create
wt x/my-feature

# Explicit create
wt new x/my-feature # local branch, same-name origin ref, then default base
wt create x/my-feature

# From a specific base branch
wt new x/my-feature develop

# Skip dependency install (also skips post-install)
wt new x/my-feature --no-install

# Skip the repository post-install command
wt new x/my-feature --no-post-install
```

Use `--path <dir>` after the branch and optional base for a new destination outside the repository’s existing worktrees. For Codex Desktop, use `wt new <branch> [base] --path "$HOME/.codex/worktrees/<name>/<repo>"` and then attach the checkout. Do not redirect the destination with a symlink.

By default, creates a worktree at `../<repo>-worktrees/<slug>/` where slashes in the branch name become dashes (e.g., `x/my-feature` → `x-my-feature`).

`wt new topic` resumes the local branch or, if absent, cached `origin/topic`. For a new branch, WT tries `origin/HEAD`, local `main`/`master`/`dev`, then cached origin `main`/`master`/`dev`. Creation never fetches.

`wt new topic main` requires a resolvable `main` and starts at its commit. WT reuses a branch at the same commit. If the branch is behind, WT fast-forwards the local branch or creates it at `main` when only `origin/topic` exists. The cached ref stays unchanged. If the selected branch has commits outside `main`, WT stops before checkout and setup. For new work, retry with an unused name and the same base. Omit the base only to resume existing work.

The terminal prints the selected ref/SHA and the private Git directory's `wt.json` records `source: { kind, ref, head }`; read that marker to verify which source setup used. Primary discovery uses the primary's configuration, including `config.worktree`, and refuses missing or foreign checkout identity.

Steps performed:

1. Check out an existing local branch, or `git worktree add --no-track -b <branch> <path> <source>` — by default a new local branch never tracks its source, so a
   stacked lane from `origin/<parent>` does not compare against its parent; its first `git push -u`
   sets its own upstream. Pass `--track` (or `-t`) to track the base deliberately.
2. Link `.scratchpad` to the primary checkout (relative symlink; creation never replaces an existing local directory)
3. Sync other gitignored config (env, editor/agent settings) via rsync — Scratchpad is excluded
4. Run `ni` to install dependencies when a lockfile or `packageManager` field identifies the package manager
5. Run `wt.toml` `[create].postInstall` with `sh -c` from the worktree root after `ni`, when that command is set and install ran

The hook is repository policy, read from the primary checkout like `.worktreeinclude`:

```toml
[create]
postInstall = "bun run build"
```

`--no-post-install` skips it; `--no-install` skips it too, because dependencies were not installed. If install or post-install fails, wt exits nonzero but keeps the worktree and records `phase: incomplete` in `wt.json` with a recovery command (`cd <worktree> && ni`, or `cd <worktree> && <command>`). The marker phase is `post-install` while the hook runs. An incomplete lane is never reported ready.

### Remove

```bash
wt rm x/my-feature                 # by branch name
wt rm lane-1                       # by worktree dir name (how detached worktrees are addressed)
wt rm ../myrepo-worktrees/lane-1   # by path
wt rm x/my-feature -D              # explicitly also delete the local branch
wt rm x/my-feature --dry-run       # run every check, list what would go, remove nothing
```

Runs `git worktree remove` and preserves the local branch. Pass `-D` or `--delete-branch` only when
branch deletion is explicitly requested.

The target resolves in order: exact branch name → worktree directory name under `<repo>-worktrees/`
→ filesystem path. An exact path may name a worktree of another repository; branch and directory names
resolve only in the current repository. `wt rm` refuses a target that contains the caller's current
directory — run it from the primary checkout or another worktree. `wt rm --dry-run` runs the same
checks and lists what would be removed, including Xcode build outputs and their sizes.

On macOS, `wt rm`, `wt reap --apply`, and the picker also remove the lane's Xcode build outputs:
its XcodeBuildMCP/MobileBuildMCP workspace and Xcode DerivedData folders whose `info.plist`
`WorkspacePath` lies inside the lane. Symlinks are never followed; an output with an open file or a
running `xcodebuild`/`XCBBuildService`/`swift-frontend` that references the lane is kept and reported.
Pass `--keep-xcode`, or set `[remove] xcode = false` in `~/.config/wt/config.toml`, to keep them.

After a successful `wt rm` or `wt reap --apply`, wt also removes the Blood 0.0.23 compiler output (`f36`)
that the lane and its nested workspaces provably owned. Caches that are busy, replaced, shared or in another
format are kept and reported with a reason. Origins, locks outside `f36`, packages, shared objects and other checkouts'
caches always stay. Remove lanes through `wt` for this: once a lane is gone, nothing can verify its caches.
Never delete a kept cache by hand on the strength of its path. The picker keeps caches and reports them.

Every removal runs the same fail-closed safety pipeline. It refuses dirty or status-unreadable
worktrees and local env files that drifted from the primary (reporting key names, never values).
Committed env is covered by Git history and dirty checks. A shared `.scratchpad` link must resolve
to the primary's real directory; the check validates that identity
without walking notes or creating an archive. A local Scratchpad directory, broken or foreign link,
or unfinished migration (`wt-scratchpad-original` / `wt-scratchpad-migration.lock`) blocks removal —
preview and convert first with `wt scratchpad`. `wt` evaluates the pipeline read-only first, and it
never passes `--force` to Git.

Existing tracked env marked `assume-unchanged` or `skip-worktree` must match its saved Git blob; hidden local edits or unreadable saved state block removal. Omitted skip-worktree paths may pass when their saved blob remains inspectable. The check handles content normalization and effective `core.symlinks=false` emulated links (raw target bytes) without changing the index or its flags.

Generated env under known artifact directories follows the legacy sync exclusions below. Explicit manifest selections remain protected, including selections introduced after creation; recorded manifest selections and older markers without a known sync mode retain their env evidence. Unique source env created after setup still blocks removal even if the marker copied nothing.

A lane with initialized submodules is removed only when every submodule checkout is clean (no
changes, untracked, or ignored files); `wt rm` and `wt reap --apply` then run `git submodule deinit
--all`, restore the primary's submodule config that deinit clears, and retain the lane's submodule Git
data under the primary's `.git/wt-submodules-*`.

### Scratchpad

```bash
wt scratchpad x/my-feature --json > /tmp/scratchpad-plan.json
# Reconcile review entries into the primary Scratchpad, then either regenerate
# the plan (identical files need no decision) or append explicit resolutions.
wt scratchpad x/my-feature --apply /tmp/scratchpad-plan.json --json
```

`--apply` rejects leftover `review` entries (`unreconciled Scratchpad entry`) and names the failing
resolution field. Unique, modified, or symlink entries need a resolution (`integrated` / `superseded`
/ `preserved`) on the saved plan; identical files do not. `wt scratchpad --help` prints a complete
plan example.

New worktrees use a relative `.scratchpad` symlink to the primary. Notes are visible immediately
across lanes; Scratchpad is excluded from `wt sync`, including explicit manifests and `--force`.
Existing local directories require reconciliation before conversion. Do not `wt rm` / `wt reap` a
lane that still has a local `.scratchpad`, a broken or foreign link, or an unfinished migration.

### List

```bash
wt ls            # status table: branch, dirty, ahead/behind, PR, size, age
wt ls --json     # machine-readable records
wt ls -v         # append reachability verdicts
wt ls --all      # every <repo>-worktrees dir under ~/Developer, incl. stray registrations
wt ls --fresh    # remeasure sizes, ignoring the 24h cache
wt ls --no-size  # skip size measurement entirely
wt du            # checkout + private Git + owned + shared
wt du feat/x --json
```

`wt ls` is always inline and safe for agents. The interactive picker (j/k move, x remove via the safety pipeline, o editor, enter print path, v verdicts, r rescan, q quit) is reserved for **bare `wt`** on a TTY — an agent must never invoke it, since it takes over the terminal and waits for keys. Bare `wt` without a TTY prints help.

PR state comes from `gh` and degrades to `?`/`"unknown"` when gh is missing or offline. SIZE is lane-owned space (checkout plus private Git metadata), not the primary's whole `.git` directory. `wt du` shows checkout/private/owned/shared fields. Sizes come from a versioned 24h per-worktree cache (`~` prefix = cached; `sizeCached` in `--json`), so `--all` is fast after the first sweep.

### Scratch directories

```bash
wt scratch /path/to/repo-worktrees/x-my-feature           # prints one new private directory
wt artifacts /path/to/repo-worktrees/x-my-feature --json  # read-only, works after the worktree is gone
wt rm x/my-feature --clean-scratch --dry-run
wt rm x/my-feature --clean-scratch
```

Run `wt scratch` once per independent job that needs disposable copies, installs or builds, and reuse the printed path. Keep evidence in `.scratchpad`. Older versions treat unknown commands as branch names, so check that `wt --help` lists `wt scratch` first.

`wt artifacts` reports `managed.scratch` as `verified` or `unverified`, and Claude Code session scratchpads under `claude`, which are always `unverified`. `blood.caches` lists Blood compiler caches with the same two values. An unverified match never proves ownership, inactivity or safe deletion. Get approval before deleting one.

`--clean-scratch` removes only verified scratch, before the worktree. It refuses and removes nothing if the owner record is missing or different, if there's an entry wt has no record of creating, or if the files are open or can't be checked. Review the preview for unique evidence and active sessions first, because an idle job has no open files. Clean scratch as part of the removal: afterwards it can't be verified. Plain `wt rm` and `wt reap` keep scratch and report it.

### Reap

```bash
wt reap                       # dry-run report: WOULD REMOVE / SKIP / KEEP with reasons
wt reap --apply               # remove the safe set (branches are never deleted)
wt reap --all --older-than 14 # fleet sweep, only lanes idle >= 14 days
```

Open or unknown PR state vetoes automatic removal. PUSHED_ONLY lanes require a confirmed merged PR;
otherwise only REACHABLE / REACHABLE_BRANCH / EMPTY / CONTENT_LANDED lanes auto-remove. For a lane
whose PR merged, CONTENT_LANDED compares the lane's files with that PR's merge commit when it is
fetched and on the default branch, so a squash-merged stacked lane lands even after main later edits
a lower layer's files; a path main has reverted to its pre-merge content keeps the lane. Apply is sequential and rechecks the exact HEAD, current PR state, merge
commit, verdict, and safety pipeline immediately before each removal; any change demotes the lane to SKIP. Branches remain available. Exit code 1 means
something was skipped and needs a human.

## Options

| Flag                | Description                               |
| ------------------- | ----------------------------------------- |
| `--verbose`         | Show detailed rsync file list during sync |
| `--no-install`      | Skip dependency install                   |
| `--no-post-install` | Skip the wt.toml post-install command     |
| `-h`, `--help`      | Show help                                 |

### Sync

```bash
wt sync --dry-run                   # primary -> current
wt sync --dry-run --json            # inspect exact actions and bytes
wt sync --from current --to feat/x  # explicit lanes
wt sync --force                     # overwrite reported conflicts
```

Prefer a tracked `.worktreeinclude` with Git ignore syntax. A file must be ignored by source and target, selected by the manifest, and not excluded by `~/.config/wt/config.toml`. Scratchpad is never copied, including under `--force`. Existing target files are never overwritten without `--force`.

## File Sync

The sync step uses `.worktreeinclude` as repository policy. Without one, wt 2.x warns and retains this legacy allowlist:

- **Env**: `.env`, `.env.*`, `.dev.vars` (never `*.example`)
- **Editor**: `.vscode/`, `.idea/`, `.zed/`
- **Agent**: `.claude/` except `.claude/worktrees`

Legacy sync and default removal checks skip paths beneath `node_modules`, `.next`, `.turbo`, `dist`, `.cache`, `build`, `.build`, `Pods`, and `DerivedData`. This includes generated `.dev.vars`; source `.dev.vars` elsewhere, including under `.alchemy` and `.wrangler`, still syncs and is protected. A repository can deliberately select these paths with `.worktreeinclude`, which preserves their removal protection.

Set `sync.requireInclude = true` under `[sync]` in `~/.config/wt/config.toml` to disable the fallback. `sync.exclude` is an array of subtractive Git-style patterns. Hard exclusions only protect `.git`, `.claude/worktrees`, and `.conductor`. Scratchpad is always filtered out of sync, including fallback and `--force`. There is no separate `.worktreeignore`; use ordered `!` rules in the manifest and user config for machine-specific exclusions.

Creation also writes a provenance marker (`.git/worktrees/<name>/wt.json` in the primary) recording the branch, base, source, manifest hash, and copied paths/counts/bytes.

If file sync fails, `wt` exits nonzero and prints the captured error output.

## Known Gotchas

- **Git hooks in worktrees**: `.git` in a worktree is a file (not a directory), so hook installers like `hk`, `husky`, or `lefthook` may fail. Guard the prepare script with `[ -f .git ]` to skip in worktrees.
- **File sync is filesystem-based**: Uses `git ls-files --ignored` + rsync, not `git archive`. This is intentional since .env files are gitignored and have no committed version.

## Agent Plugin

The [wt-plugin](https://github.com/aryasaatvik/coding-agent-plugins/tree/main/plugins/wt) (Claude Code + OpenCode) nudges `git worktree add` toward `wt new`. When you need a raw `git worktree add` anyway (custom path, `--detach`, scripting), prefix the command with `WT_HOOK_OFF=1`.

## Completions

Zsh completions are provided in `completions/wt.zsh`. They complete subcommands, flags, existing worktree branches (for `rm`), and local branches (for base branch argument).
