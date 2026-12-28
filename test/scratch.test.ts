import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { findArtifacts } from "../src/artifacts.ts";
import { applyReap, planReap, renderReapReport } from "../src/reap.ts";
import { cmdRm } from "../src/rm.ts";
import {
  allocateScratch,
  planScratchRemoval,
  removeScratch,
  scratchRoot,
  type ScratchProbes,
} from "../src/scratch.ts";
import { removeLane } from "../src/picker.ts";
import { makeRepo, type FixtureRepo } from "./harness.ts";

const wtBin = join(import.meta.dir, "..", "bin", "wt");
const idle: ScratchProbes = { openFiles: async () => [], mounts: async () => "root on / (apfs)" };
const originalTmp = process.env.WT_TMPDIR!;

let repo: FixtureRepo;
let lane: string;

beforeEach(() => {
  repo = makeRepo();
  lane = repo.addWorktree("lane");
  // Each test gets its own scratch root under the suite's private directory.
  process.env.WT_TMPDIR = mkdtempSync(join(originalTmp, "case-"));
});

afterEach(() => {
  rmSync(process.env.WT_TMPDIR!, { recursive: true, force: true });
  process.env.WT_TMPDIR = originalTmp;
  repo.rm();
});

/** Bun ignores later changes to process.env when spawning, so pass the test's root explicitly. */
function spawnScratch(args: string[]) {
  return Bun.spawn([process.execPath, wtBin, "scratch", ...args], {
    cwd: repo.dir,
    env: { ...process.env },
    stdout: "pipe",
    stderr: "ignore",
  });
}

function seedPath(worktree: string): string {
  return join(repo.gitIn(worktree, "rev-parse", "--absolute-git-dir").trim(), "wt-scratch");
}

function clean(probes: ScratchProbes = idle, dryRun = false): Promise<void> {
  return cmdRm("lane", {
    deleteBranch: false,
    cwd: repo.dir,
    cleanScratch: true,
    scratchProbes: probes,
    dryRun,
  });
}

function snapshot(): string[] {
  return readdirSync(process.env.WT_TMPDIR!, { recursive: true }).map(String).sort();
}

describe("wt scratch", () => {
  test("allocates a new private directory per job under one parent", () => {
    const first = allocateScratch(lane);
    const second = allocateScratch(lane);
    expect(second).not.toBe(first);
    expect(dirname(second)).toBe(dirname(first));
    expect(first.slice(scratchRoot().length)).toMatch(/^\/[0-9a-f]{12}\/[0-9a-f]{8}$/);
    for (const path of [first, dirname(first), scratchRoot()])
      expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(repo.gitIn(lane, "status", "--porcelain")).toBe("");
  });

  test("concurrent first calls agree on one parent", async () => {
    const calls = Array.from({ length: 6 }, () => spawnScratch([lane]));
    const paths = await Promise.all(
      calls.map(async (call) => (await Bun.readableStreamToText(call.stdout)).trim()),
    );
    expect(new Set(paths).size).toBe(6);
    expect(new Set(paths.map((path) => dirname(path))).size).toBe(1);
    expect(paths.every((path) => existsSync(path))).toBe(true);
    expect(dirname(dirname(paths[0]!))).toBe(scratchRoot());
  });

  test("refuses anything but a registered linked worktree's root", () => {
    mkdirSync(join(lane, "sub"));
    const copy = join(repo.root, "copy");
    cpSync(lane, copy, { recursive: true });
    for (const target of [repo.dir, join(lane, "sub"), copy, repo.root, join(repo.root, "gone")])
      expect(() => allocateScratch(target)).toThrow();
    expect(() => allocateScratch("lane")).toThrow("absolute");
    expect(snapshot()).toEqual([]);
    expect(existsSync(seedPath(lane))).toBe(false);
  });

  test("refuses a parent it cannot trust", () => {
    const parent = dirname(allocateScratch(lane));
    chmodSync(parent, 0o777);
    expect(() => allocateScratch(lane)).toThrow("writable by other users");
    rmSync(parent, { recursive: true });
    symlinkSync(repo.root, parent);
    expect(() => allocateScratch(lane)).toThrow("symlink");
  });

  test("CLI prints only the path, and rejects bad arguments without creating a branch", async () => {
    const run = async (args: string[]) => {
      const call = spawnScratch(args);
      return { stdout: await Bun.readableStreamToText(call.stdout), code: await call.exited };
    };
    const { stdout, code } = await run([lane]);
    expect(code).toBe(0);
    expect(stdout.startsWith(`${scratchRoot()}/`)).toBe(true);
    expect(existsSync(stdout.trimEnd())).toBe(true);
    for (const args of [[], ["lane"], [lane, "extra"], ["--json"]])
      expect(await run(args)).toEqual({ stdout: "", code: 1 });
    expect(repo.git("branch", "--list", "scratch").trim()).toBe("");
  });
});

describe("managed scratch identity", () => {
  test("is verified while the worktree exists and unverified after a plain removal", async () => {
    const job = allocateScratch(lane);
    writeFileSync(join(job, "build.bin"), Buffer.alloc(64 * 1024, 1));
    const live = (await findArtifacts(lane)).managed;
    expect(live).toMatchObject({
      searched: scratchRoot(),
      status: "scanned",
      unidentified: 0,
      scratch: [{ path: dirname(job), ownership: "verified", unexpected: [] }],
    });
    expect(live.scratch[0]!.jobs[0]).toMatchObject({ path: job });
    expect(live.scratch[0]!.jobs[0]!.apparentKb).toBeGreaterThanOrEqual(64);

    const warning = spyOn(console, "error").mockImplementation(() => {});
    try {
      await cmdRm("lane", { deleteBranch: false, cwd: repo.dir });
      expect(warning.mock.calls.flat().join("\n")).toContain(
        `Kept managed scratch ${dirname(job)}`,
      );
    } finally {
      warning.mockRestore();
    }
    expect(existsSync(job)).toBe(true);
    const retired = (await findArtifacts(lane)).managed.scratch;
    expect(retired).toHaveLength(1);
    expect(retired[0]).toMatchObject({ path: dirname(job), ownership: "unverified" });
  });

  test("does not pass to a new worktree at the same path", async () => {
    const old = allocateScratch(lane);
    repo.git("worktree", "remove", lane);
    repo.git("worktree", "add", lane, "lane");
    const current = allocateScratch(lane);
    expect(dirname(current)).not.toBe(dirname(old));
    const states = (await findArtifacts(lane)).managed.scratch.map((s) => [s.path, s.ownership]);
    expect(new Map(states as [string, string][])).toEqual(
      new Map([
        [dirname(old), "unverified"],
        [dirname(current), "verified"],
      ]),
    );
    await clean();
    expect(existsSync(old)).toBe(true);
    expect(existsSync(dirname(current))).toBe(false);
  });

  test("changes when the worktree moves", () => {
    const old = allocateScratch(lane);
    const moved = join(dirname(lane), "moved");
    repo.git("worktree", "move", lane, moved);
    expect(dirname(allocateScratch(moved))).not.toBe(dirname(old));
  });

  test("is unverified without its owner record, which allocation never recreates", async () => {
    const job = allocateScratch(lane);
    rmSync(join(dirname(job), "owner.json"));
    const { managed } = await findArtifacts(lane);
    expect(managed.scratch).toMatchObject([{ path: dirname(job), ownership: "unverified" }]);
    expect(() => allocateScratch(lane)).toThrow("owner record is missing");
    expect(existsSync(join(dirname(job), "owner.json"))).toBe(false);
  });

  test("lists a job-like folder it did not create as unexpected", async () => {
    const job = allocateScratch(lane);
    const stranger = join(dirname(job), "0a1b2c3d");
    mkdirSync(stranger);
    const [scratch] = (await findArtifacts(lane)).managed.scratch;
    expect(scratch!.jobs.map((item) => item.path)).toEqual([job]);
    expect(scratch!.unexpected).toEqual([stranger]);
  });

  test("counts directories it cannot attribute without reading into them", async () => {
    const stray = join(scratchRoot(), "0123456789ab");
    allocateScratch(lane);
    mkdirSync(stray, { mode: 0o700 });
    const { managed } = await findArtifacts(lane);
    expect(managed.unidentified).toBe(1);
    expect(managed.scratch).toHaveLength(1);
  });
});

describe("wt rm --clean-scratch", () => {
  test("removes only this worktree's scratch and never follows symlinks", async () => {
    const sibling = allocateScratch(repo.addWorktree("sibling"));
    const claude = join(process.env.WT_TMPDIR!, "claude-1", "session", "scratchpad");
    const outside = join(repo.root, "outside");
    mkdirSync(claude, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "");
    const jobs = [allocateScratch(lane), allocateScratch(lane)];
    symlinkSync(outside, join(jobs[0]!, "link"));

    const before = snapshot();
    await clean(idle, true);
    expect(snapshot()).toEqual(before);
    expect(existsSync(lane)).toBe(true);

    await clean();
    expect(existsSync(dirname(jobs[0]!))).toBe(false);
    expect(existsSync(lane)).toBe(false);
    for (const path of [sibling, claude, join(outside, "keep")])
      expect(existsSync(path)).toBe(true);
  });

  test("removes the worktree when it has no scratch", async () => {
    await clean();
    expect(existsSync(lane)).toBe(false);
  });

  const cases: [string, (job: string) => ScratchProbes | void][] = [
    ["an open file", (job) => ({ ...idle, openFiles: async () => [{ pid: 1, path: `${job}/x` }] })],
    ["unknown open files", () => ({ ...idle, openFiles: async () => null })],
    ["a mounted volume", (job) => ({ ...idle, mounts: async () => `disk on ${job}/m (apfs)` })],
    ["unknown mounts", () => ({ ...idle, mounts: async () => null })],
    ["an unexpected entry", (job) => writeFileSync(join(dirname(job), "notes.md"), "")],
    ["a linked job", (job) => symlinkSync(repo.dir, join(dirname(job), "00000000"))],
    ["a job-like folder wt has no record of", (job) => mkdirSync(join(dirname(job), "0a1b2c3d"))],
    [
      "a recorded job replaced by another folder",
      (job) => {
        renameSync(job, join(repo.root, "original"));
        mkdirSync(job);
        writeFileSync(join(job, "build"), "");
      },
    ],
    ["a missing record", (job) => rmSync(join(dirname(job), "owner.json"))],
    ["a malformed record", (job) => writeFileSync(join(dirname(job), "owner.json"), "{")],
    [
      "another worktree's record",
      (job) => {
        const path = join(dirname(job), "owner.json");
        const record = JSON.parse(readFileSync(path, "utf8"));
        writeFileSync(path, JSON.stringify({ ...record, worktree: `${lane}/../other` }));
      },
    ],
    ["a malformed identity", () => writeFileSync(seedPath(lane), "../../escape\n")],
    ["a shared parent", (job) => chmodSync(dirname(job), 0o770)],
    [
      "a linked parent",
      (job) => {
        renameSync(dirname(job), join(repo.root, "elsewhere"));
        symlinkSync(join(repo.root, "elsewhere"), dirname(job));
      },
    ],
    ["a dirty worktree", () => writeFileSync(join(lane, "new.txt"), "")],
    ["a locked worktree", () => void repo.git("worktree", "lock", lane)],
  ];
  test.each(cases)("refuses %s and removes nothing", async (_, arrange) => {
    const job = allocateScratch(lane);
    writeFileSync(join(job, "build"), "");
    const probes = arrange(job) ?? idle;
    const before = snapshot();
    await expect(clean(probes, true)).rejects.toThrow();
    await expect(clean(probes)).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(existsSync(join(job, "build"))).toBe(true);
    expect(existsSync(lane)).toBe(true);
  });

  test("sees a real process working in the scratch directory", async () => {
    const job = allocateScratch(lane);
    const child = Bun.spawn(["sleep", "60"], { cwd: job });
    try {
      // Without a complete lsof listing this still refuses, as unknown.
      await expect(planScratchRemoval(lane, { mounts: idle.mounts })).rejects.toThrow(
        /in use by pid|cannot list open files/,
      );
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test("keeps a job swapped after the check", async () => {
    const job = allocateScratch(lane);
    const plan = (await planScratchRemoval(lane, idle))!;
    renameSync(job, join(repo.root, "original"));
    mkdirSync(job);
    writeFileSync(join(job, "theirs"), "");
    expect(() => removeScratch(plan)).toThrow("changed since it was checked");
    expect(existsSync(join(job, "theirs"))).toBe(true);
  });

  test("keeps a job allocated after the check, still verified for a retry", async () => {
    allocateScratch(lane);
    const plan = (await planScratchRemoval(lane, idle))!;
    const late = allocateScratch(lane);
    expect(() => removeScratch(plan)).toThrow();
    expect((await findArtifacts(lane)).managed.scratch).toMatchObject([
      { ownership: "verified", jobs: [{ path: late }], unexpected: [] },
    ]);
    await clean();
    expect(existsSync(dirname(late))).toBe(false);
  });

  test("never loses a job that a concurrent allocation reported", async () => {
    // Removal races real allocating processes; every printed path must survive or predate its plan.
    allocateScratch(lane);
    const calls = Array.from({ length: 8 }, () => spawnScratch([lane]));
    const planned = new Set<string>();
    let running = true;
    const outputs = Promise.all(
      calls.map(async (call) => (await Bun.readableStreamToText(call.stdout)).trim()),
    ).finally(() => (running = false));
    while (running) {
      try {
        const plan = await planScratchRemoval(lane, idle);
        for (const job of plan?.jobs ?? []) planned.add(job.path);
        if (plan) removeScratch(plan);
      } catch {
        // A job arrived in between; the next pass plans again.
      }
      await Bun.sleep(1);
    }
    for (const path of (await outputs).filter(Boolean))
      expect(existsSync(path) || planned.has(path)).toBe(true);
  });

  test("wt reap keeps scratch and reports it before and after", async () => {
    repo.addOrigin();
    const job = allocateScratch(lane);
    const bin = join(repo.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o755 });
    repo.git("remote", "set-url", "origin", "https://github.com/acme/widgets.git");
    const env = { PATH: `${bin}:/usr/bin:/bin` };
    const entries = await planReap({ all: false, cwd: repo.dir, scan: { env } });
    expect(renderReapReport(entries, false)).toContain(
      `would keep managed scratch ${dirname(job)}`,
    );
    const applied = await applyReap(entries, { env });
    expect(applied.removed).toHaveLength(1);
    expect(renderReapReport(entries, true, applied)).toContain(
      `kept managed scratch ${dirname(job)}`,
    );
    expect(existsSync(job)).toBe(true);
  });

  test("the picker keeps scratch and says so", async () => {
    const job = allocateScratch(lane);
    const result = await removeLane(basename(lane), lane, repo.dir, false);
    expect(result.removed).toBe(true);
    expect(result.status).toContain(`kept managed scratch ${dirname(job)}`);
    expect(existsSync(job)).toBe(true);
  });
});
