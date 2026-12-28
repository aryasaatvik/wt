// wt reap — report (default) and remove (--apply) safely-reapable worktrees.
//
// Policy (see isRemovable in verdict.ts): REACHABLE / REACHABLE_BRANCH /
// EMPTY / CONTENT_LANDED auto-remove; PUSHED_ONLY needs a merged PR; an open
// or unknown PR vetoes every verdict. The safety pipeline can still demote any
// of them to SKIP. STRANDED and edge verdicts never auto-remove. Reap never
// deletes branches.

import { basename, dirname, join } from "node:path";
import {
  bloodLines,
  planBloodRemoval,
  previewBloodCaches,
  probeBloodActivity,
  recheckBloodPlan,
  removeBloodCaches,
  type BloodEnv,
  type BloodResult,
} from "./blood.ts";
import { discoverPrimaries, humanSize } from "./ls.ts";
import { resolvePrimaryRepo } from "./git.ts";
import { inspectSubmodules, removeWorktree, xcodeLines } from "./rm.ts";
import { runSafetyPipeline, type SafetyResult } from "./safety.ts";
import {
  fetchPrs,
  prForCommit,
  prStateFor,
  remoteRepos,
  scanWorktrees,
  type ScanOptions,
  type WorktreeStatus,
} from "./scan.ts";
import { keptScratch } from "./scratch.ts";
import { bold, dim, gray, green, pool, red, runAsync, yellow } from "./term.ts";
import { err, ExitError } from "./ui.ts";
import { classifyWorktree, isRemovable, verdictLabel, type Verdict } from "./verdict.ts";
import {
  memoizeActivity,
  planXcodeOutputs,
  probeActivity,
  removeXcodeOutputs,
  resolveXcodeSetting,
  totalKb,
  worktreeRoots,
  type XcodeEnv,
  type XcodeOutput,
  type XcodePlan,
  type XcodeRemoval,
  type XcodeSetting,
} from "./xcode.ts";

export type Disposition = "remove" | "skip" | "keep";

export interface ReapEntry {
  record: WorktreeStatus;
  repoRoot: string;
  verdict: Verdict | null;
  verdictText: string;
  disposition: Disposition;
  reasons: string[];
  safety: SafetyResult | null;
  /** the lane's Xcode build outputs, planned for removable lanes unless opted out */
  xcode?: XcodePlan;
  /** what removal did with them, after --apply */
  xcodeRemoval?: XcodeRemoval;
  /** the lane's Blood compiler caches: a preview, then what removal did with them */
  blood?: BloodResult;
  /** managed scratch this removal leaves behind; reap never deletes it */
  scratch?: string | null;
}

export interface ReapOptions {
  all: boolean;
  olderThanDays?: number;
  cwd: string;
  devRoot?: string;
  scan?: ScanOptions;
  keepXcode?: boolean;
  /** false keeps Xcode build outputs; omitted reads `[remove] xcode` from config */
  xcode?: XcodeSetting;
  /** where Blood keeps its caches and how to check they are idle; defaults to the real machine */
  blood?: BloodEnv;
}

async function planRepo(
  repoRoot: string,
  opts: ReapOptions,
  xcode: XcodeSetting,
  blood: BloodEnv,
): Promise<ReapEntry[]> {
  const records = await scanWorktrees(repoRoot, opts.scan);
  const cutoffMs = opts.olderThanDays ? Date.now() - opts.olderThanDays * 86400_000 : null;

  return pool(
    records.filter((r) => !r.primary),
    8,
    async (record): Promise<ReapEntry> => {
      const base = { record, repoRoot, safety: null as SafetyResult | null };
      if (record.locked) {
        return {
          ...base,
          verdict: null,
          verdictText: "-",
          disposition: "keep",
          reasons: ["locked"],
        };
      }
      if (record.prunable) {
        return {
          ...base,
          verdict: null,
          verdictText: "-",
          disposition: "keep",
          reasons: ["prunable (directory missing — use git worktree prune)"],
        };
      }
      const verdict = await classifyWorktree(
        record.path,
        record.prState === "merged" ? record.mergeCommit : null,
      );
      const verdictText = verdictLabel(verdict, record.prState, record.prNumber);
      if (!isRemovable(verdict.kind, record.prState)) {
        const reason =
          record.prState === "open"
            ? `open PR #${record.prNumber} — active lane (${verdict.kind})`
            : record.prState === "unknown"
              ? `PR state unknown — keeping (${verdict.kind})`
              : verdictText;
        return { ...base, verdict, verdictText, disposition: "keep", reasons: [reason] };
      }
      if (cutoffMs !== null) {
        const lastCommitMs = record.lastCommitAt ? Date.parse(record.lastCommitAt) : Number.NaN;
        if (Number.isNaN(lastCommitMs)) {
          // The user asked for old lanes only; unknowable age keeps the lane.
          return {
            ...base,
            verdict,
            verdictText,
            disposition: "keep",
            reasons: ["age unknown — keeping (--older-than set)"],
          };
        }
        if (lastCommitMs > cutoffMs) {
          return {
            ...base,
            verdict,
            verdictText,
            disposition: "keep",
            reasons: [`last commit newer than ${opts.olderThanDays}d`],
          };
        }
      }
      const submodules = await inspectSubmodules(record.path);
      if (!submodules.ok) {
        return { ...base, verdict, verdictText, disposition: "skip", reasons: [submodules.reason] };
      }
      const safety = await runSafetyPipeline(record.path, repoRoot);
      if (!safety.ok) {
        return {
          ...base,
          verdict,
          verdictText,
          disposition: "skip",
          reasons: safety.flags.map((f) => `[${f.kind}] ${f.detail}`),
          safety,
        };
      }
      return {
        ...base,
        verdict,
        verdictText,
        disposition: "remove",
        reasons: [verdictText],
        safety,
        scratch: keptScratch(record.path),
        blood: await previewBloodCaches(record.path, blood),
        ...(xcode === false
          ? {}
          : { xcode: await planXcodeOutputs(record.path, xcode, { checkActivity: true }) }),
      };
    },
  );
}

/** One activity probe serves the whole preview; removal probes afresh. */
function planBloodEnv({ blood = {} }: ReapOptions): BloodEnv {
  return { ...blood, activity: memoizeActivity(blood.activity ?? probeBloodActivity) };
}

/** One open-file probe serves the whole preview; removal probes afresh. */
function planXcodeSetting(opts: ReapOptions): XcodeSetting {
  const setting = resolveXcodeSetting(opts.keepXcode ?? false, opts.xcode);
  if (setting === false) return false;
  return { ...setting, activity: memoizeActivity(setting.activity ?? probeActivity) };
}

export async function planReap(opts: ReapOptions): Promise<ReapEntry[]> {
  if (!opts.all) {
    let repoRoot: string;
    try {
      repoRoot = resolvePrimaryRepo(opts.cwd);
    } catch {
      err("not inside a git repository (use wt reap --all to sweep ~/Developer)");
      throw new ExitError(1);
    }
    return planRepo(repoRoot, opts, planXcodeSetting(opts), planBloodEnv(opts));
  }
  const devRoot = opts.devRoot ?? join(process.env.HOME ?? "~", "Developer");
  const primaries = discoverPrimaries(devRoot);
  const xcode = planXcodeSetting(opts);
  const blood = planBloodEnv(opts);
  const perRepo = await pool(primaries, 4, async (primary) => {
    try {
      return await planRepo(primary, opts, xcode, blood);
    } catch {
      return [];
    }
  });
  return perRepo.flat();
}

export interface ApplyResult {
  removed: ReapEntry[];
  skipped: Array<{ entry: ReapEntry; reason: string }>;
}

export interface ApplyOptions {
  env?: Record<string, string | undefined>;
  /** where and how to remove planned Xcode outputs; defaults to the real machine */
  xcode?: XcodeEnv;
  /** where Blood keeps its caches and how to check they are idle; defaults to the real machine */
  blood?: BloodEnv;
}

export async function applyReap(
  entries: ReapEntry[],
  opts: ApplyOptions = {},
): Promise<ApplyResult> {
  const removed: ReapEntry[] = [];
  const skipped: ApplyResult["skipped"] = [];
  const reposByRoot = new Map<string, Awaited<ReturnType<typeof remoteRepos>>>();
  const prsByRoot = new Map<string, Awaited<ReturnType<typeof fetchPrs>>>();
  for (const entry of entries) {
    if (entry.disposition !== "remove") continue;
    const { record, repoRoot } = entry;
    // Slow, so it comes before every check: those then describe the lane as it
    // is when Git removes it.
    const bloodPlan = await planBloodRemoval(record.path, opts.blood);
    // TOCTOU guard: the lane must still be at the sha the plan classified
    const headNow = await runAsync(["git", "-C", record.path, "rev-parse", "HEAD"]);
    if (!headNow.ok || headNow.stdout.trim() !== record.head) {
      skipped.push({ entry, reason: "HEAD moved since scan" });
      continue;
    }
    // PR state is external and can change without moving HEAD. Recheck by
    // commit immediately before removal; a failed lookup becomes unknown and
    // therefore cannot authorize the stale plan.
    let repos = reposByRoot.get(repoRoot);
    if (!repos) {
      repos = await remoteRepos(repoRoot);
      reposByRoot.set(repoRoot, repos);
    }
    if (!prsByRoot.has(repoRoot))
      prsByRoot.set(repoRoot, await fetchPrs(repoRoot, opts.env ?? process.env));
    const branchPr = prStateFor(record.branch, prsByRoot.get(repoRoot) ?? null);
    const commitPr =
      repos.length > 0
        ? await prForCommit(repos, record.head, opts.env ?? process.env)
        : { prState: "unknown" as const, prNumber: null, mergeCommit: null };
    // An open PR on the branch vetoes removal; otherwise only a PR that
    // contains HEAD is evidence, so an older merged PR on the same branch
    // cannot vouch for commits published after it merged.
    const latestPr = branchPr.prState === "open" ? branchPr : commitPr;
    const latestPrState = latestPr?.prState ?? "unknown";
    if (!entry.verdict || !isRemovable(entry.verdict.kind, latestPrState)) {
      const reason =
        latestPrState === "open"
          ? `PR #${latestPr?.prNumber} opened since planning`
          : `PR state became ${latestPrState} since planning`;
      skipped.push({ entry, reason });
      continue;
    }
    if (
      record.prState === "merged" &&
      record.mergeCommit &&
      latestPr?.mergeCommit !== record.mergeCommit
    ) {
      skipped.push({ entry, reason: "PR merge commit changed since planning" });
      continue;
    }
    const verdictNow = await classifyWorktree(
      record.path,
      latestPrState === "merged" ? latestPr?.mergeCommit : null,
    );
    if (
      verdictNow.kind !== entry.verdict.kind ||
      verdictNow.ref !== entry.verdict.ref ||
      !isRemovable(verdictNow.kind, latestPrState)
    ) {
      skipped.push({ entry, reason: "landing verdict changed since planning" });
      continue;
    }
    // Re-evaluate: something may have changed since the plan (a file touched).
    const submodules = await inspectSubmodules(record.path);
    if (!submodules.ok) {
      skipped.push({ entry, reason: submodules.reason });
      continue;
    }
    const safety = await runSafetyPipeline(record.path, repoRoot);
    if (!safety.ok) {
      skipped.push({
        entry,
        reason: safety.flags.map((f) => `[${f.kind}] ${f.detail}`).join("; "),
      });
      continue;
    }
    // Recorded paths may use either spelling; the realpath is gone after removal.
    const roots = worktreeRoots(record.path);
    entry.scratch = keptScratch(record.path);
    const blood = recheckBloodPlan(bloodPlan, opts.blood);
    const rm = await removeWorktree(record.path, repoRoot, submodules.paths);
    if (!rm.ok) {
      skipped.push({ entry, reason: rm.reason });
      continue;
    }
    entry.blood = await removeBloodCaches(blood, repoRoot, opts.blood);
    if (entry.xcode) entry.xcodeRemoval = await removeXcodeOutputs(entry.xcode, roots, opts.xcode);
    entry.safety = safety;
    removed.push(entry);
  }
  return { removed, skipped };
}

export function renderReapReport(
  entries: ReapEntry[],
  apply: boolean,
  applied?: ApplyResult,
): string {
  // After --apply, rows reflect what actually happened: a planned removal
  // that apply skipped (TOCTOU, late safety flag) must not read as REMOVE.
  const removedPaths = new Set(applied?.removed.map((e) => e.record.path));
  const applySkipReasons = new Map(applied?.skipped.map((s) => [s.entry.record.path, s.reason]));
  const effective = entries.map((e) => {
    if (applied && e.disposition === "remove" && !removedPaths.has(e.record.path)) {
      return {
        ...e,
        disposition: "skip" as Disposition,
        reasons: [applySkipReasons.get(e.record.path) ?? "skipped at apply time"],
      };
    }
    return e;
  });

  const byRepo = new Map<string, ReapEntry[]>();
  for (const e of effective) {
    const list = byRepo.get(e.repoRoot) ?? [];
    list.push(e);
    byRepo.set(e.repoRoot, list);
  }
  const lines: string[] = [];
  const label: Record<Disposition, string> = {
    remove: apply ? "REMOVED" : "WOULD REMOVE",
    skip: "SKIP",
    keep: "KEEP",
  };
  const color: Record<Disposition, (s: string | number) => string> = {
    remove: green,
    skip: yellow,
    keep: gray,
  };
  const labelWidth = apply ? 7 : 12;
  for (const [repoRoot, repoEntries] of byRepo) {
    lines.push(`${bold(basename(repoRoot))} ${gray(dirname(repoRoot))}`);
    for (const disposition of ["remove", "skip", "keep"] as const) {
      for (const e of repoEntries.filter((x) => x.disposition === disposition)) {
        const size = humanSize(e.record.sizeKb);
        lines.push(
          `  ${color[disposition](label[disposition].padEnd(labelWidth))}  ${e.record.slug.padEnd(30)} ${size.padStart(6)}  ${dim(e.reasons.join("; "))}`,
        );
        if (disposition !== "remove") continue;
        const xcode = applied
          ? e.xcodeRemoval &&
            xcodeLines(e.xcodeRemoval.removed, e.xcodeRemoval.skipped, {
              removed: "removed",
              kept: "kept",
            })
          : e.xcode &&
            xcodeLines(e.xcode.outputs, e.xcode.skipped, {
              removed: "would remove",
              kept: "would keep",
            });
        const notes = [...(xcode ?? [])];
        if (e.blood)
          notes.push(
            ...(applied
              ? bloodLines(e.blood, "removed", "kept")
              : bloodLines(e.blood, "would remove", "would keep")),
          );
        if (e.scratch)
          notes.push(`${applied ? "kept" : "would keep"} managed scratch ${e.scratch}`);
        for (const line of notes) lines.push(`  ${" ".repeat(labelWidth)}  ${dim(line)}`);
      }
    }
    lines.push("");
  }
  const removable = entries.filter((e) => e.disposition === "remove");
  const laneKb = removable.reduce((s, e) => s + (e.record.sizeKb ?? 0), 0);
  const extras = (entries: ReapEntry[], xcode: (e: ReapEntry) => XcodeOutput[] | undefined) =>
    [
      { kb: totalKb(entries.flatMap((e) => xcode(e) ?? [])), label: "Xcode build outputs" },
      { kb: totalKb(entries.flatMap((e) => e.blood?.removed ?? [])), label: "Blood caches" },
    ]
      .filter(({ kb }) => kb > 0)
      .map(({ kb, label }) => ` + ${humanSize(kb)} ${label}`)
      .join("");
  const skips = entries.filter((e) => e.disposition === "skip").length;
  if (applied) {
    const freedKb = applied.removed.reduce((s, e) => s + (e.record.sizeKb ?? 0), 0);
    const note = extras(applied.removed, (e) => e.xcodeRemoval?.removed);
    lines.push(
      `${bold(String(applied.removed.length))} removed (${humanSize(freedKb)}${note} freed), ${applied.skipped.length} skipped at apply time, ${skips} skipped at plan time`,
    );
    for (const s of applied.skipped) {
      lines.push(`  ${red("skipped")} ${s.entry.record.slug}: ${s.reason}`);
    }
  } else {
    const note = extras(removable, (e) => e.xcode?.outputs);
    lines.push(
      `${bold(String(removable.length))} reapable (${humanSize(laneKb)}${note}), ${skips} skipped, ${entries.filter((e) => e.disposition === "keep").length} kept — run with --apply to remove`,
    );
  }
  if (
    effective.some(
      (e) => e.disposition === "skip" && e.safety?.flags.some((f) => f.kind === "env-drift"),
    )
  ) {
    lines.push(
      dim(
        "  env-drift: reconcile a lane's env with the primary, then rerun — wt sync --dry-run previews the direction",
      ),
    );
  }
  return lines.join("\n");
}
