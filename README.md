# wt

Git worktree lifecycle tool: create with gitignored-file sync and dependency install, inspect with a live status table, remove safely, and reap landed lanes.

## What it does

1. Creates a worktree by default in `../<repo>-worktrees/<slug>/`, shares `.scratchpad` with the primary checkout, syncs other ignored files selected by `.worktreeinclude`, and installs dependencies via [`ni`](https://github.com/antfu/ni)
2. `wt ls` shows every worktree's branch, dirty state, ahead/behind, PR state, size, and age as a table; `--json` for machines, `--all` for every repo under `~/Developer`. Bare `wt` on a TTY opens the same data as an interactive picker
3. `wt rm` and `wt reap` remove worktrees through a safety pipeline that validates shared Scratchpad and refuses on env drift, never with `--force`

## Install

### From release (no bun required)

Compiled binaries for macOS (arm64) and Linux (x64, arm64):

```bash
curl -sLO https://github.com/aryasaatvik/wt/releases/latest/download/wt-v2.0.0-darwin-arm64.tar.gz
tar -xzf wt-v2.0.0-darwin-arm64.tar.gz
install -m 0755 wt ~/.local/bin/wt
cp completions/wt.zsh ~/.zsh/completions/wt.zsh   # optional
```

Verify against `SHA256SUMS` from the same release. Requires `git` and `rsync` on PATH.

### From source

```bash
git clone https://github.com/aryasaatvik/wt ~/Developer/wt
cd ~/Developer/wt && bun install
ln -s ~/Developer/wt/bin/wt ~/.local/bin/wt
ln -s ~/Developer/wt/completions/wt.zsh ~/.zsh/completions/wt.zsh
```

Requires: `git`, `rsync`, [`ni`](https://github.com/antfu/ni), and [`bun`](https://bun.sh) >= 1.4.4 when running from source.

## Usage

```bash
wt x/my-feature           # create from origin/HEAD (then main/master/dev)
wt new x/my-feature dev   # create from a specific base branch
wt new x/my-feature --path "$HOME/.codex/worktrees/my-feature/myrepo"
wt new x/my-feature --no-install
wt new x/my-feature --no-post-install
wt sync --dry-run          # preview primary -> current worktree
wt sync --dry-run --json   # machine-readable plan
wt sync --from current --to x/other
wt rm x/my-feature        # remove worktree by branch (keeps branch)
wt rm lane-1              # remove by directory name — how detached worktrees are addressed
wt rm ../myrepo-worktrees/lane-1   # remove by path
wt rm x/my-feature -D     # remove worktree and delete branch
wt rm x/my-feature --dry-run   # run the checks, list what would go (incl. Xcode outputs)
wt rm x/my-feature --keep-xcode
wt                        # interactive picker (TTY only)
wt help                   # usage (also -h/--help; never a branch name)
wt ls                     # status table — always inline, stays in scrollback
wt ls -v                  # append reachability verdicts
wt ls --all               # sweep every <repo>-worktrees dir under ~/Developer
wt ls --json              # machine-readable records
wt ls --fresh             # remeasure sizes, ignoring the 24h cache
wt ls --no-size           # skip size measurement entirely
wt du                     # checkout/private/shared disk breakdown
wt du feat/x --json       # one lane, machine-readable
wt scratch "$PWD"         # new private temp directory for one job
wt artifacts "$PWD"       # preview temporary files tied to a worktree path
wt rm x/my-feature --clean-scratch   # also remove its verified scratch
wt reap                   # dry-run report of safely-removable worktrees
wt reap --apply           # remove them (branches are kept)
wt reap --all --older-than 14
wt --verbose x/feature    # show rsync file list
```

### Interactive picker

Bare `wt` on a TTY opens the picker: `j`/`k` move · `x` remove (confirms, then runs the safety pipeline — skip reasons shown inline) · `o` open in `$EDITOR` · `enter` print the worktree path and exit · `v` toggle verdicts · `r` rescan · `q` quit.

The split is deliberate: `wt` is the "look around and act" gesture and the picker owns the terminal for it, while every subcommand answers inline and leaves its output in scrollback. Piped or scripted, bare `wt` prints help rather than a picker.

Since `enter` prints the selected path, the picker doubles as a jump command:

```bash
cd "$(wt)"
```

### Size cache

`wt ls` shows each lane's owned size, which includes checkout files and lane-private Git metadata. On APFS, checkout size counts the bytes exclusive to each file. A file cloned only between two lanes counts as zero in both, though removing both lanes frees those shared bytes. Other filesystems use the allocated size from `du`.

`wt du` shows the checkout, private Git, owned and shared sizes, plus an APPARENT column for the allocated checkout size. On APFS, APPARENT sums the filesystem-reported allocation of checkout entries, counting each hard-linked file once. Other filesystems use `du -sk`. Both `wt du --json` and `wt ls --json` report allocated checkout size as `apparentKb`. This is a breaking JSON change on APFS, where `checkoutKb` now reports private checkout bytes and matches CHECKOUT. Consumers that used `checkoutKb` for allocated bytes should switch to `apparentKb`. Pass a branch, slug, or path to measure only that lane's checkout. Shared storage still reflects the repository.

Measurements are cached for 24 hours in each worktree's gitdir (`wt-size.json`) using a versioned schema. A `~` prefix in the SIZE column marks a cached value. `--fresh` remeasures on demand, `--no-size` skips measurement entirely; sizes are display-only, so removal safety never depends on them.

Nested initialized submodules are inspected through their Git dir and common dir. Checkout content and lane-private linked-worktree/submodule metadata count toward `ownedKb`; common object stores are reported once as `sharedKb`. This makes recursive submodule hydration visible without pretending all of the primary repository's `.git` directory belongs to the primary checkout.

### Shared Scratchpad

New worktrees use a relative `.scratchpad` symlink to the primary checkout. Notes and evidence are visible immediately across lanes; assign one writer per file and record branch/SHA for unmerged work. The primary `.scratchpad` must be untracked and resolve to a directory; it may itself be a symlink to external canonical storage such as XDG. WT adds a machine-local Git exclude for the link without editing tracked ignore rules.

Scratchpad is excluded from `wt sync`, including explicit manifests and forced sync. Existing local directories require reconciliation before conversion; creation never replaces them. Shared-link removal checks the target without walking its contents or creating an archive. Broken or foreign links block removal. Disk accounting does not traverse symlinks: a real primary Scratchpad counts toward the primary checkout, while external canonical storage is outside checkout totals.

### Convert existing Scratchpads

Pause the target lane's writers before conversion. Start with a read-only preview saved outside the directory being converted:

```sh
wt scratchpad feature-branch --json > /tmp/scratchpad-plan.json
# Reconcile review entries into the primary Scratchpad, then either regenerate
# the plan (identical files need no decision) or add explicit resolutions.
wt scratchpad feature-branch --apply /tmp/scratchpad-plan.json --json
```

The preview fingerprints all files, directories, modes, and symlink text without following links. For each `review` entry, integrate its useful facts into the canonical document or preserve a needed artifact there. Keep the preview's snapshot fields and entries unchanged, then add resolutions. A complete one-entry example is:

```json
{
  "version": 1,
  "primary": "/path/to/repo",
  "worktree": "/path/to/repo-worktrees/lane",
  "head": "<commit SHA from preview>",
  "state": "legacy",
  "sourceHash": "<snapshot hash from preview>",
  "entries": [
    {
      "path": "note.md",
      "kind": "file",
      "hash": "<entry hash from preview>",
      "mode": 420,
      "status": "review"
    }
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
```

Use the actual paths and hashes from the preview; `mode: 420` represents a regular file with mode `0644`. The evidence hash is the SHA-256 of a regular file inside the primary Scratchpad. `wt scratchpad --help` shows this plan shape. Dispositions are `integrated`, `superseded`, or `preserved`. Preserved artifacts must match bytes and mode; symlinks require an explicit semantic decision because a relative target can change meaning after conversion. Directories are structural and do not require decisions. WT validates fingerprints, not the truth of prose: the reviewing agent owns semantic reconciliation. It never copies differing files into an archive automatically.

Apply rechecks Git identity, the entire source inventory, and canonical witnesses. It retains the original temporarily at `wt-scratchpad-original` in the worktree's private Git directory, establishes the link, rechecks, then disposes of the reviewed original. Failures retain recovery content and block `rm`/`reap`. Preview again and resume with a reviewed plan. A process crash can leave `wt-scratchpad-migration.lock` in that same directory; verify the migration process has stopped before removing that stale lock. Do not move or discard recovery content to bypass the checks. Conversion cannot prevent writes through already-open file descriptors, so writers must remain paused until it finishes.

Task evidence should use canonical paths and identify its source branch/SHA. Relative links into worktree code or runtime directories must be repaired during reconciliation. Retention and organization are separate from worktree removal; distinct bytes alone do not make an artifact worth keeping forever.

### Removal safety

`wt rm` and `wt reap` never pass `--force` to git. Before any removal:

- a shared `.scratchpad` link must resolve to the same directory as the primary's `.scratchpad`; the check does not traverse shared content
- an existing local Scratchpad, unexpected link, or unfinished migration blocks removal; use `wt scratchpad` to reconcile and convert it
- local env files (`.env`, `.env.*`, `.dev.vars` — never `*.example` or `*.sample`) block removal only when the lane holds a `KEY=value` the primary lacks (or a differing value). Committed env is covered by Git history and dirty checks. Primary-superset drift, comments, ordering, and a simple value written with or without enclosing quotes are lossless and do not block. Drift is reported as key **names** only; values are never printed. Reconcile with `wt sync` in the intended direction before rerunning
- existing tracked env with `assume-unchanged` or `skip-worktree` must match its saved Git blob, accounting for Git content normalization and symlinks. Omitted skip-worktree paths are allowed when their saved blob remains inspectable. With effective `core.symlinks=false`, emulated links are compared as raw target bytes. Hidden local edits or unreadable saved state block removal; inspection preserves the index and flags
- generated env under known artifact directories is skipped by default, matching legacy sync. Recorded manifest selections and current primary/lane `.worktreeinclude` selections remain protected. A legacy marker uses the generated-output defaults; an older marker without a sync mode retains its recorded env evidence conservatively. Source env created after setup is checked even when the marker lists no copied files
- dirty or status-unreadable worktrees block removal
- `wt rm` refuses a worktree that contains the caller's current directory
- initialized submodules must be clean (no changes, untracked, or ignored files). A submodule checkout that is itself a linked worktree of the submodule's shared Git directory is removed first with `git worktree remove` (never forced), so its registration disappears with the lane; a lock, ambiguous registration, an initialized submodule of its own, or nesting inside another submodule blocks removal. Remaining submodules are deinitialized, the primary's submodule config that deinit clears is restored, and lane-private submodule Git data is retained under the primary's `.git/wt-submodules-*`. If removal fails after a linked checkout was lifted, it is re-added at its original head and branch with its per-worktree config, archived lane-private Git data is put back first, and only ordinary submodules are reinitialized so the shared child config that names the primary checkout is never rewritten

An exact path given to `wt rm` may name a worktree of another repository; branch and directory names resolve only in the current repository.

`wt reap` distinguishes landed commits from `PUSHED_ONLY` feature work. An open or unknown PR state vetoes every automatic removal; `PUSHED_ONLY` requires a confirmed merged PR. Otherwise only `REACHABLE`, `REACHABLE_BRANCH`, `EMPTY`, and `CONTENT_LANDED` (squash-merge detection) can auto-remove. When the lane's PR merged and its merge commit is fetched and on the default branch, `CONTENT_LANDED` compares against that commit's tree instead of the current default branch, so a squash-merged stacked lane still lands after main later edits a lower layer's files. A path that main has returned to its pre-merge content counts as reverted and keeps the lane.

Ahead/behind counts compare a lane with its own `origin/<branch>` when that ref exists, then its upstream, then the origin default.

### Xcode build outputs

On macOS, removing a lane (`wt rm`, `wt reap --apply`, or the picker) also removes regenerable Xcode build output that belongs only to it, so it stops accumulating under `~/Library/Developer`:

- an XcodeBuildMCP (or MobileBuildMCP) workspace in `~/Library/Developer/<name>/workspaces/`. Each is named `<slug>-<sha256(root)[:12]>` after the root the MCP ran in, and holds `DerivedData/<project>-<hash>/info.plist`, whose `WorkspacePath` is the project it built. A workspace is the lane's when its key is the lane's own (or a directory inside it) and everything it built is inside the lane. A workspace of an unidentified root qualifies only when it built something and every build is inside the lane. A shared workspace, such as the primary's, keeps everything except its build folders for lane projects. A same-named workspace with a different hash belongs to another directory and is never matched by name
- Xcode's own build folders, `~/Library/Developer/Xcode/DerivedData/*`, whose `info.plist` `WorkspacePath` is inside the lane

Removal never follows a symlink: a symlinked container, workspace, or build folder is skipped and reported, and recursive deletion unlinks symlinks without traversing them. An output with an open file (machine-wide `lsof`) or a running `xcodebuild`, `XCBBuildService`, or `swift-frontend` whose command line references the lane is kept and reported; so is everything when `lsof` or `ps` cannot be read, including when `lsof` exits nonzero after printing a partial listing, since it omits processes it could not inspect. Outputs are rechecked for identity after the worktree is removed, and a kept output never fails the removal. Nothing happens on other platforms or when the directories are absent. Branches and source are untouched.

`wt rm --dry-run` and the `wt reap` preview list each output with its size. Opt out per run with `--keep-xcode`, or always with:

```toml
# ~/.config/wt/config.toml
[remove]
xcode = false
```

### Blood compiler caches

Blood 0.0.23 keeps one compiler cache per workspace directory in `v1/ws/<key>` under its cache directory, and nothing deletes it when the workspace goes away. After `wt rm` or `wt reap --apply` removes a lane, wt also removes the compiler output (`v1/ws/<key>/f36`) recorded for the lane and for workspaces nested in it, such as `tools/lint` or a generated `target/ios-engine/workspace`. There is nothing to configure, and repositories without Blood see no output.

Only the living worktree can prove which caches are its own, so wt matches them just before the removal. A cache qualifies only when all of these hold:

- its `origin` is a supported record of a canonical path inside the lane, and the directory there has the recorded inode and birth time. As in Blood, the recorded device number doesn't count, because macOS can renumber volumes on every boot
- no other cache records the same workspace
- `f36` is the only format in it, with no entry wt doesn't recognize. The cache, its record and its lock are real, private to you and on one volume
- no Blood process runs in the lane or names it, and no process has a file in the cache open, including a program started by `blood run`. This is checked before the removal, while a build's working directory is still visible, and again after it. The checks that protect your work run after the first one, so they see the lane as it is when Git removes it

After Git removes the lane, wt takes the locks Blood itself uses without waiting: the cache's own lock, the ones inside `f36`, and a shared hold on the prune lock, so removals don't block each other but no prune runs meanwhile. While holding them, it confirms that Git no longer lists the worktree, that the workspace is still gone, and that neither the cache nor its locks were replaced or deleted. Anything else is kept and reported with a reason, and never fails the removal.

Deletion covers everything in `f36`, including the lock files inside it. The `origin`, the lock files outside `f36` (`v1/locks/<key>.lock` and `.prune.lock`), other checkouts' caches, packages, shared objects and SDK files always stay. Other cache formats are kept: Blood 0.0.22 stores its output inside the checkout, and newer releases use a different lock protocol. A cache whose lane is already gone can't be verified, so wt never deletes it later. The picker reports caches and keeps them.

wt looks only where Blood would in the same environment: `BLOOD_CACHE_DIR`, then `$XDG_CACHE_HOME/blood`, then `~/.cache/blood`. When Blood can't use that directory, it warns and falls back to a private temporary one. wt doesn't search the fallback, so caches there stay and aren't reported. `wt rm --dry-run`, the `wt reap` preview and `wt artifacts` show what would go or stay, without taking locks or writing anything. The checks need `lsof` to list every process; where it can't, as is common on Linux without root, the caches stay.

### Scratch directories

`wt scratch` gives a job in a linked worktree a private directory for disposable work such as source copies, dependency installs and validation builds. It prints one path. Run it once per independent job and reuse the printed path. Keep notes and evidence in `.scratchpad`.

```bash
dir=$(wt scratch "$HOME/Developer/myrepo-worktrees/x-my-feature")
wt artifacts "$HOME/Developer/myrepo-worktrees/x-my-feature" --json   # review what's there
wt rm x/my-feature --clean-scratch --dry-run
wt rm x/my-feature --clean-scratch
```

Directories live at `/tmp/wt-<uid>/<id>/<job>`. Every job in a worktree shares its `<id>`, which depends on a random value in the worktree's private Git directory. wt also records each job there. A new worktree at the same path gets a different `<id>`, and so does a moved worktree. Set `WT_TMPDIR` to an absolute path to use another location, with the same value for all three commands.

`wt rm --clean-scratch` removes the worktree's scratch and then the worktree. It refuses, before removing anything, unless all of these hold:

- the directory's `owner.json` is present and matches this worktree
- wt has a record of creating every folder inside, and nothing else is there
- every directory is a real directory you own, not a symlink, and other users can't write to the parents
- `lsof` lists open files without errors and none are inside, and no volume is mounted there

`lsof` can't show files opened by other users' processes, and an idle job has none open. Check that no session still needs the files before you use the flag. If a job is allocated while cleanup runs, wt keeps that job and the worktree so you can retry.

**Clean scratch as part of the removal, not afterwards.** Once the worktree is gone, nothing can prove who owns its scratch. Plain `wt rm`, `wt reap` and the picker never delete scratch. They report what they kept.

### Temporary file preview

`wt artifacts` lists temporary files for one absolute path, which may be a worktree that no longer exists. It only reads, and exits with status 0 even when it finds nothing or can't read a directory. JSON output has three sections:

| Field                          | Meaning                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `managed.scratch[]`            | Scratch recorded for this path, with `ownership` set to `verified` or `unverified` (with a `reason`)                          |
| `managed.scratch[].jobs`       | Directories wt recorded creating. When unverified, directories that are only named like jobs                                  |
| `managed.scratch[].unexpected` | Entries with no record that wt created them. They block `--clean-scratch`                                                     |
| `managed.unidentified`         | Number of scratch directories with no usable owner record. They could belong to any worktree                                  |
| `claude.candidates`            | Claude Code session scratchpads whose directory name matches the path. `ownership` is always `unverified`                     |
| `claude.skipped`               | Matching entries left uninspected because they are symlinks, belong to another user or can't be read                          |
| `blood.searched`               | Where Blood caches are looked for, or `null`. `blood.unreadable` says why they could not be read                              |
| `blood.caches[]`               | Blood compiler caches recorded for this path or a workspace in it. `unverified` ones have an `ownershipReason`                |
| `status`                       | For `managed` and `claude`: `scanned`, `missing` or `unreadable` (with a `reason`)                                            |
| `apparentKb`                   | Allocated size, including blocks shared with APFS clones. `null` with a `reason` when unknown                                 |
| `privateKb`                    | Bytes exclusive to each file on APFS, a low estimate of what deletion would free. `null` when unknown or on other filesystems |

Claude Code keeps session scratchpads in `/tmp/claude-<uid>/<encoded worktree path>/<session UUID>/scratchpad`, and wt never deletes them. **A match doesn't prove that the worktree owns the files, that no session is using them, or that they're safe to delete.** Claude Code replaces every character other than an ASCII letter or digit with `-`, so `/work/app-one` and `/work/app/one` share a directory.

The preview misses sessions started in a subdirectory of the worktree, under a custom `CLAUDE_CODE_PROJECT_DIR_NAME`, or with a different temp directory. Set `CLAUDE_CODE_TMPDIR` to the value the sessions used if they had one. Claude Desktop's short `s/<number>` directories don't name a worktree, so they aren't listed. The layout belongs to Claude Code and can change between versions.

### Worktree layout

```
~/Developer/myrepo/                      <- source repo
~/Developer/myrepo-worktrees/
  x-my-feature/                          <- branch x/my-feature
  fix-login-bug/                         <- branch fix-login-bug
```

Branch slashes are converted to dashes for the directory name.

`wt new topic` resumes the local branch or, if absent, cached `origin/topic`. For a new branch, WT tries `origin/HEAD`, local `main`/`master`/`dev`, then cached origin `main`/`master`/`dev`. Creation never fetches.

`wt new topic main` requires a resolvable `main` and starts at its commit. WT reuses a branch at the same commit. If the branch is behind, WT fast-forwards the local branch or creates it at `main` when only `origin/topic` exists. The cached ref stays unchanged. If the selected branch has commits outside `main`, WT stops before checkout and setup. Choose an unused name for new work (`wt new topic-2 main`) or omit the base to resume (`wt new topic`).

Primary-checkout discovery works from nested directories, linked lanes, and initialized submodules, including repositories whose primary `core.worktree` lives in `config.worktree`. A linked lane's own configuration does not choose the primary; a missing or foreign primary checkout blocks creation.

New branches do not track their base, including `origin/<parent>` for a stacked lane. Git sets the lane's own upstream on its first `git push -u`. Pass `--track` (or `-t`) to `wt new` to explicitly track the base; `--no-track` is also forwarded. Checking out an existing branch leaves its upstream unchanged.

Creation prints the selected source ref and SHA and records them as `source: { kind, ref, head }` in the worktree's private Git directory, in `wt.json`. `kind` is `local`, `origin`, or `base`. The marker also records its current phase (`created`, `synced`, `installing`, `post-install`, `ready`, or `incomplete`). A failed dependency install exits nonzero and keeps the worktree for diagnosis, with the exact `cd … && ni` recovery command in both the terminal and marker. It never labels an incomplete worktree ready.

On macOS, `wt new` can share APFS data blocks with the primary checkout. It creates a linked worktree with `git worktree add --no-checkout` and clones tracked files and symlinks from the primary without following directory symlinks. Git verifies the files against the target commit and writes missing or different files before sync and install. If verification fails, the worktree stays in place and its marker records an incomplete checkout.

Git handles the standard checkout on other platforms, with extra Git flags, for targets with submodule entries, and when Git discovers a post-checkout hook. For other candidates, wt checks the new lane's effective Git configuration, including conditional includes, before it clones any files. Sparse checkout, checkout filters, and line-ending conversion use Git's normal file checkout. When that check sends checkout back to Git, Git writes files with up to four workers, fewer on machines with fewer CPUs, or with your `checkout.workers` setting when you have one. If the filesystem refuses cloning because the volumes differ or cloning is unsupported, Git fills in the remaining files. The marker's `checkout` entry records the mode (`clone` or `git`), how many APFS clones succeeded, how many paths Git had to write during clone verification, and the fallback reason when available.

To use the standard Git checkout for every repository, set this in your user config:

```toml
# ~/.config/wt/config.toml (or $XDG_CONFIG_HOME/wt/config.toml)
[create]
clone = false
```

### File sync

When the repository has a `.worktreeinclude`, it is the source of truth for file sync. Patterns use Git's ignore syntax, including comments, `!` negation, `/` anchoring, and `**`:

```gitignore
# Local development environment
/.env

# Local agent preferences
/.claude/settings.local.json
```

A path is copied only when it is ignored in both the source and target worktree, selected by `.worktreeinclude`, and not excluded by user configuration or hard safety rules. Tracked files are never copied. Existing target files are reported as conflicts and left untouched unless `--force` is explicit; identical files are skipped.

Without `.worktreeinclude`, wt 2.x retains the legacy config allowlist and prints a notice:

- **Env**: `.env`, `.env.*`, `.dev.vars` (never `*.example` or `*.sample`), at any depth
- **Editor**: `.vscode/`, `.idea/`, `.zed/`
- **Agent**: `.claude/` except `.claude/worktrees`

Legacy defaults skip paths beneath `node_modules`, `.next`, `.turbo`, `dist`, `.cache`, `build`, `.build`, `Pods`, and `DerivedData`, including generated `.dev.vars`. Source `.dev.vars` outside those directories still syncs and receives env-drift protection, including under `.alchemy` and `.wrangler`. These are directory-name matches, not prefixes: `buildings/.env` remains source config. Explicit manifest selections can include those directories and remain protected during removal.

Set `sync.requireInclude = true` to copy nothing from repositories without a manifest. User exclusions are subtractive and use the same pattern syntax:

```toml
# ~/.config/wt/config.toml
[sync]
requireInclude = true
exclude = [".env.production*"]
```

There is deliberately no `.worktreeignore`: repository policy stays in one ordered pattern file, where `!` rules express exceptions, and machine-specific exclusions stay in user configuration. The root `.scratchpad` is shared through its link and excluded from sync discovery even when a manifest selects it. Other hard exclusions protect Git and worktree-manager ownership state (`.git`, `.claude/worktrees`, `.conductor`), so a repository may explicitly include a large cache when that is intentional.

Selected dangling symlinks are recreated with `symlink` rather than handed to rsync. macOS openrsync `stat()`s the missing target and would otherwise fail the whole create (rsync exit 23).

`wt sync` defaults to primary → current and supports `--from primary|current|<path>`, `--to <branch|path>`, `--dry-run`, `--json`, and `--force`. If file sync fails, `wt` exits nonzero and prints the captured error output. Creation records the source, manifest hash, copied paths, file count, and byte count in the worktree's `wt.json` marker.

### Custom checkout location

Use `wt new <branch> [base] --path <dir>` for a caller-selected location. Relative paths start at the caller’s working directory. Choose a new directory outside this repository’s existing worktrees. WT creates missing parents and resolves parent links before setup. The final directory must not already exist, even as an empty directory or symlink. Sync, Scratchpad sharing, install and post-install run at the selected location.

### Post-install hook

A repository may declare a command to run in each new worktree after dependencies install, in `wt.toml` at the repository root:

```toml
[create]
postInstall = "bun run build"
```

`wt` runs it with `sh -c` from the worktree root after `ni`. A nonzero exit keeps the worktree and records `phase: incomplete` with a `cd <worktree> && <command>` recovery line in `wt.json`, matching the install-failure contract. `wt new --no-post-install` skips it; `--no-install` also skips it because dependencies were not installed. The command is read from the primary checkout, like `.worktreeinclude`, so it is repository policy rather than per-branch state.

This keeps a worktree's build fresh at creation. Workspace packages consumed through `dist` are per-worktree, so a worktree that was never built — or was built before `main` moved — can otherwise report errors for symbols that already exist on `main`.

## Agent integration

A companion plugin nudges AI coding agents (Claude Code and OpenCode) to reach for `wt` instead of raw `git worktree add`, so agent-created worktrees also get gitignored files synced and dependencies installed:

- **[wt-plugin](https://github.com/aryasaatvik/coding-agent-plugins/tree/main/plugins/wt)** — intercepts `git worktree add` and suggests the equivalent `wt new <branch> [base]`.

To run a raw `git worktree add` anyway (custom path, `--detach`, scripting), prefix the command with `WT_HOOK_OFF=1`.

## Gotchas

**Git hooks in worktrees**: `.git` in a worktree is a file, not a directory. Hook installers (`hk`, `husky`, `lefthook`) may fail. Guard your prepare script:

```json
"prepare": "[ -f .git ] || (hk install)"
```

## License

MIT

## Development and release checks

Use the exact Bun version in `packageManager` in `package.json`. CI reads that pin and runs `release:check` on Linux and macOS for pull requests and pushes to main.
Use `bun run verify` for local development. Bare `bun check` only checks types on Bun versions that support it.

```sh
bun install --frozen-lockfile --os '*' --cpu '*'
bun run verify
bun run build
bun run release:check
```

- `verify`: Oxfmt, Oxlint (no warnings), TypeScript 7 (source, tests, scripts and root configs), and normal offline Bun tests.
- `format` writes formatting; `format:check`, `lint`, `typecheck` and `test` run individual gates.
- `build`: compile the host distributable to `dist/wt`. No installed binary is replaced.
- `build:release-artifacts`: compile the existing Darwin ARM64, Linux x64 baseline and Linux ARM64 targets, package completions and instructions, and write SHA256SUMS. It first runs the frozen all-platform install, which supplies native dependencies for cross-compilation.
- `test:artifact`: validate checksums and archive contents, then exercise the host binary and matching extracted archive with `--help` and an offline Git fixture, with no Bun or installed wt on PATH. Cross-compiled targets are inspected as archives; only matching host targets are executed.
- `release:check`: run `verify`, the host build, all release builds and `test:artifact`; no tag, release, upload or publication.
- `release:publish`: the existing manual GitHub binary publication driver. It requires clean, freshly fetched `origin/main`, installs frozen all-platform dependencies, and must pass `release:check` before creating/pushing a tag or creating/uploading a GitHub release. Validation failure stops publication. CI only validates; merging does not publish.

`release:version` is not applicable: there is no automated version/changelog operation. The release driver uses the version already committed in `package.json`. npm packing and publishing are not applicable to this private binary tool.
