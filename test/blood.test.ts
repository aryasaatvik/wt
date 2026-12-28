import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { findArtifacts } from "../src/artifacts.ts";
import {
  bloodCacheRoot,
  planBloodCaches,
  planBloodRemoval,
  previewBloodCaches,
  probeBloodActivity,
  recheckBloodPlan,
  removeBloodCaches,
  type BloodActivity,
  type BloodEnv,
} from "../src/blood.ts";
import { removeLane } from "../src/picker.ts";
import { applyReap, planReap, renderReapReport } from "../src/reap.ts";
import { cmdRm, removeWorktree } from "../src/rm.ts";
import { allocateScratch } from "../src/scratch.ts";
import { listOpenFiles } from "../src/xcode.ts";
import { addCache, originRecord } from "./blood-fixture.ts";
import { makeRepo, type FixtureRepo } from "./harness.ts";

const idle: BloodActivity = { openFiles: [], processes: [], mounts: "/dev/disk1 on / (apfs)\n" };

let repo: FixtureRepo;
let lane: string;
let root: string;
let env: BloodEnv;

beforeEach(() => {
  repo = makeRepo();
  repo.write(".gitignore", "target/\n.env\n");
  repo.write("tools/lint/main.blood", "fn main() {}\n");
  repo.commit("workspaces");
  lane = repo.addWorktree("lane");
  root = join(repo.root, "cache", "blood");
  env = { cacheRoot: root, activity: async () => idle };
});
afterEach(() => repo.rm());

/** Every path below a directory with the content of its files, symlinks unfollowed. */
function snapshot(directory: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const visit = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      entries[relative(directory, child)] = entry.isFile() ? readFileSync(child, "utf8") : "";
      if (entry.isDirectory()) visit(child);
    }
  };
  visit(directory);
  return entries;
}

/** The snapshot without what lies in these directories. */
function without(entries: Record<string, string>, paths: string[]): Record<string, string> {
  const gone = paths.map((path) => relative(root, path));
  return Object.fromEntries(
    Object.entries(entries).filter(
      ([name]) => !gone.some((path) => name === path || name.startsWith(`${path}/`)),
    ),
  );
}

async function output(run: () => Promise<unknown>): Promise<string> {
  const { log, error } = console;
  const lines: string[] = [];
  console.log = console.error = (line: string) => void lines.push(line);
  try {
    await run();
  } finally {
    Object.assign(console, { log, error });
  }
  return lines.join("\n");
}

const rm = (extra: Partial<Parameters<typeof cmdRm>[1]> = {}) =>
  cmdRm("lane", { deleteBranch: false, cwd: repo.dir, xcode: false, blood: env, ...extra });

/** Let reap confirm that the lane has no pull request. */
function reapable() {
  repo.addOrigin();
  repo.git("remote", "set-url", "origin", "https://github.com/acme/widgets.git");
  const bin = join(repo.root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\nprintf '[]\\n'\n", { mode: 0o755 });
  return { env: { PATH: `${bin}:/usr/bin:/bin` } };
}

/** Remove the lane with Git, optionally acting between the plan and the cache removal. */
async function retire(between: () => void = () => {}, blood = env) {
  const plan = planBloodCaches(lane, blood);
  expect(await removeWorktree(lane, repo.dir, [])).toMatchObject({ ok: true });
  between();
  return removeBloodCaches(plan, repo.dir, blood);
}

/** A separate process that takes a flock and holds it until killed. */
async function holdLock(path: string, how: number) {
  const script = `
    const { dlopen } = require("bun:ffi");
    const libc = process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6";
    const { flock } = dlopen(libc, { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols;
    const fd = require("node:fs").openSync(process.argv[1], "r+");
    console.log(flock(fd, Number(process.argv[2])) === 0 ? "held" : "busy");
    setInterval(() => {}, 1000);`;
  const child = Bun.spawn([process.execPath, "-e", script, path, String(how)], { stdout: "pipe" });
  const { value } = await child.stdout.getReader().read();
  return {
    state: new TextDecoder().decode(value).trim(),
    async release() {
      child.kill();
      await child.exited;
    },
  };
}
const SHARED_NB = 1 | 4;
const EXCLUSIVE_NB = 2 | 4;

describe("Blood cache cleanup", () => {
  test("wt rm removes the caches of the worktree and its nested workspaces, and nothing else", async () => {
    const generated = join(lane, "target/ios-engine/workspace");
    mkdirSync(generated, { recursive: true });
    const sibling = repo.addWorktree("lane-2");
    const caches = [lane, join(lane, "tools/lint"), generated].map((path) => addCache(root, path));
    addCache(root, sibling);
    addCache(root, join(sibling, "tools/lint"));
    addCache(root, repo.dir);
    const before = snapshot(root);

    const preview = await output(() => rm({ dryRun: true }));
    expect(preview).toContain("Would remove Blood compiler caches (");
    for (const { payload } of caches) expect(preview).toContain(payload);
    expect(preview).not.toContain("lane-2");
    expect(snapshot(root)).toEqual(before);

    const removed = await output(() => rm());
    expect(existsSync(lane)).toBe(false);
    expect(removed).toContain("Removed Blood compiler caches (");
    for (const { payload } of caches) expect(removed).toContain(payload);
    expect(snapshot(root)).toEqual(
      without(
        before,
        caches.map(({ payload }) => payload),
      ),
    );
    for (const { origin, lock } of caches) expect([origin, lock].every(existsSync)).toBe(true);
  });

  test("wt reap previews and applies it, reporting what it kept", async () => {
    const scan = reapable();
    const dirty = repo.addWorktree("dirty");
    writeFileSync(join(dirty, "new.txt"), "work\n");
    const cache = addCache(root, lane);
    const nested = addCache(root, join(lane, "tools/lint"));
    renameSync(nested.payload, join(nested.slot, "f37"));
    addCache(root, dirty);
    const before = snapshot(root);

    const entries = await planReap({ all: false, cwd: repo.dir, scan, xcode: false, blood: env });
    const report = renderReapReport(entries, false);
    expect(report).toContain("would remove Blood compiler caches (");
    expect(report).toContain("f37 is not a supported format");
    expect(report).toMatch(/1 reapable \(.* \+ .* Blood caches\)/);
    expect(snapshot(root)).toEqual(before);

    const applied = await applyReap(entries, { env: scan.env, blood: env });
    expect(applied.removed.map((entry) => entry.record.slug)).toEqual(["lane"]);
    const done = renderReapReport(entries, true, applied);
    expect(done).toContain(`  ${lane}  ${cache.payload}`);
    expect(done).toContain(`kept Blood compiler cache ${nested.slot}`);
    expect(snapshot(root)).toEqual(without(before, [cache.payload]));
  }, 30_000);

  test("a failed removal keeps every cache", async () => {
    addCache(root, lane);
    const before = snapshot(root);
    repo.git("worktree", "lock", lane);
    const text = await output(() => rm().catch(() => {}));
    expect(text).toContain("Failed to remove worktree");
    expect(existsSync(lane)).toBe(true);
    expect(snapshot(root)).toEqual(before);
  });

  test("works with the machine's own activity checks", async () => {
    const cache = addCache(root, lane);
    const text = await output(() => rm({ blood: { cacheRoot: root } }));
    // lsof can be missing or unable to list everything, which has to keep the cache.
    if (process.platform === "darwin" || (await listOpenFiles())) {
      expect(text).toContain("Removed Blood compiler caches");
      expect(existsSync(cache.payload)).toBe(false);
    } else {
      expect(text).toContain("cannot list open files");
      expect(existsSync(cache.payload)).toBe(true);
    }
  });

  test("checks nothing when the worktree has no cache", async () => {
    const activity = () => Promise.reject(new Error("probed"));
    addCache(root, repo.dir);
    const text = await output(() => rm({ dryRun: true, blood: { cacheRoot: root, activity } }));
    expect(text).not.toContain("Blood");
    expect(await output(() => rm({ blood: { cacheRoot: root, activity } }))).not.toContain("Blood");
    expect(existsSync(lane)).toBe(false);
  });

  test("the picker only reports caches", async () => {
    const previous = process.env.BLOOD_CACHE_DIR;
    process.env.BLOOD_CACHE_DIR = root;
    try {
      const cache = addCache(root, lane);
      const { status } = await removeLane("lane", lane, repo.dir, false);
      expect(status).toBe("removed lane · kept 1 Blood compiler cache(s)");
      expect(existsSync(cache.payload)).toBe(true);
    } finally {
      process.env.BLOOD_CACHE_DIR = previous;
    }
  });

  test("wt artifacts tells proven caches from the ones nothing can prove", async () => {
    const previous = process.env.BLOOD_CACHE_DIR;
    process.env.BLOOD_CACHE_DIR = root;
    try {
      const cache = addCache(root, lane);
      const before = snapshot(root);
      const live = (await findArtifacts(lane)).blood;
      expect(live.caches).toMatchObject([
        { workspace: lane, path: cache.payload, ownership: "verified" },
      ]);
      expect(live.caches[0]!.apparentKb).toBeGreaterThan(0);
      repo.git("worktree", "remove", lane);
      expect((await findArtifacts(lane)).blood.caches).toMatchObject([
        {
          ownership: "unverified",
          ownershipReason: "no workspace at this path can prove it owns this",
        },
      ]);
      expect(snapshot(root)).toEqual(before);
    } finally {
      process.env.BLOOD_CACHE_DIR = previous;
    }
  });
});

describe("Blood cache locks", () => {
  for (const [name, how] of [
    ["the cache lock", EXCLUSIVE_NB],
    [".prune.lock", EXCLUSIVE_NB],
    ["k2-test.lock", EXCLUSIVE_NB],
    ["k2.init.lock", EXCLUSIVE_NB],
    ["k2/owner", SHARED_NB],
  ] as const)
    test(`keeps a cache while another process holds ${name}`, async () => {
      const cache = addCache(root, lane);
      const nested = addCache(root, join(lane, "tools/lint"));
      const path = name === "the cache lock" ? cache.lock : join(cache.payload, name);
      if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
      const before = snapshot(root);
      const holder = await holdLock(path, how);
      try {
        expect(holder.state).toBe("held");
        const { removed, kept } = await retire();
        expect(kept).toEqual([
          { workspace: lane, path: cache.payload, reason: `${path} is locked` },
        ]);
        expect(removed.map((item) => item.path)).toEqual([nested.payload]);
        expect(snapshot(root)).toEqual(without(before, [nested.payload]));
      } finally {
        await holder.release();
      }
    });

  test("keeps every cache while another process prunes", async () => {
    addCache(root, lane);
    addCache(root, join(lane, "tools/lint"));
    const path = join(root, ".prune.lock");
    writeFileSync(path, "", { mode: 0o600 });
    const before = snapshot(root);
    const holder = await holdLock(path, EXCLUSIVE_NB);
    try {
      expect(holder.state).toBe("held");
      const { removed, kept } = await retire();
      expect(removed).toEqual([]);
      expect(kept.map((item) => item.reason)).toEqual(Array(2).fill(`${path} is locked`));
      expect(snapshot(root)).toEqual(before);
    } finally {
      await holder.release();
    }
  });

  test("leaves an idle prune lock in place", async () => {
    const cache = addCache(root, lane);
    writeFileSync(join(root, ".prune.lock"), "", { mode: 0o600 });
    const before = snapshot(root);
    expect((await retire()).removed).toHaveLength(1);
    expect(snapshot(root)).toEqual(without(before, [cache.payload]));
  });

  const locks: [string, (cache: ReturnType<typeof addCache>) => string][] = [
    ["the cache lock", ({ lock }) => lock],
    ["k2-test.lock", ({ payload }) => join(payload, "k2-test.lock")],
    ["k2/owner", ({ payload }) => join(payload, "k2/owner")],
    ["the prune lock", () => join(root, ".prune.lock")],
  ];
  for (const [name, locate] of locks)
    test(`keeps a cache when ${name} is replaced while it is held`, async () => {
      const cache = addCache(root, lane);
      const path = locate(cache);
      if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
      const activity = async () => {
        renameSync(path, join(repo.root, "old.lock"));
        writeFileSync(path, "", { mode: 0o600 });
        return idle;
      };
      const { removed, kept } = await retire(undefined, { ...env, activity });
      expect(removed).toEqual([]);
      expect(kept[0]!.reason).toContain("changed since it was");
      expect(existsSync(join(cache.payload, "k2-objects/ab/unit.o"))).toBe(true);
    });

  for (const [name, locate] of locks)
    test(`keeps a cache when ${name} disappears while it is held`, async () => {
      const cache = addCache(root, lane);
      const path = locate(cache);
      if (!existsSync(path)) writeFileSync(path, "", { mode: 0o600 });
      const activity = async () => (rmSync(path), idle);
      const { removed, kept } = await retire(undefined, { ...env, activity });
      expect(removed).toEqual([]);
      expect(kept).toHaveLength(1);
      expect(existsSync(join(cache.payload, "k2-objects/ab/unit.o"))).toBe(true);
    });

  test("removes the caches of two worktrees at the same time", async () => {
    const other = repo.addWorktree("other");
    const caches = [addCache(root, lane), addCache(root, other)];
    writeFileSync(join(root, ".prune.lock"), "", { mode: 0o600 });
    const plans = [lane, other].map((path) => planBloodCaches(path, env));
    for (const path of [lane, other]) repo.git("worktree", "remove", path);
    // Each holds its locks until both do.
    let waiting = 0;
    const both = Promise.withResolvers<void>();
    const activity = async () => {
      if (++waiting === 2) both.resolve();
      await both.promise;
      return idle;
    };
    const results = await Promise.all(
      plans.map((plan) => removeBloodCaches(plan, repo.dir, { ...env, activity })),
    );
    expect(results.flatMap((result) => result.kept)).toEqual([]);
    for (const { payload } of caches) expect(existsSync(payload)).toBe(false);
  });

  for (const name of ["k2-staged-checkout.lock", ".prune.lock", "../../../../.prune.lock"])
    test(`keeps a cache when ${name} appears after the others were taken`, async () => {
      const { payload } = addCache(root, lane);
      const path = join(payload, name);
      const activity = async () => (writeFileSync(path, "", { mode: 0o600 }), idle);
      const { removed, kept } = await retire(undefined, { ...env, activity });
      expect(removed).toEqual([]);
      expect(kept[0]!.reason).toBe(`${path} changed since it was locked`);
      expect(existsSync(payload)).toBe(true);
    });

  test("holds the locks while checking and releases them afterwards", async () => {
    const cache = addCache(root, lane);
    const states: string[] = [];
    const tryLock = async (path: string) => {
      const other = await holdLock(path, EXCLUSIVE_NB);
      states.push(other.state);
      await other.release();
    };
    const activity = async () => {
      await tryLock(cache.lock);
      await tryLock(join(cache.payload, "k2/owner"));
      return idle;
    };
    expect((await retire(undefined, { ...env, activity })).removed).toHaveLength(1);
    await tryLock(cache.lock);
    expect(states).toEqual(["busy", "busy", "held"]);
  });
});

describe("Blood cache activity", () => {
  const cases: [string, (payload: string) => Partial<BloodActivity>, string][] = [
    ["open files are unknown", () => ({ openFiles: null }), "cannot list open files"],
    ["processes are unknown", () => ({ processes: null }), "cannot list processes"],
    ["mounts are unknown", () => ({ mounts: null }), "cannot list mounted volumes"],
    [
      "a file in it is open",
      (payload) => ({ openFiles: [{ pid: 7, path: `${payload}/k2/objects` }] }),
      "open file",
    ],
    [
      "a volume is mounted in it",
      (payload) => ({ mounts: `/dev/disk9 on ${payload}/k2 (apfs)\n` }),
      "mounted volume",
    ],
    [
      "a Blood command names the worktree",
      () => ({
        openFiles: [{ pid: 7, path: "/", cwd: true }],
        processes: [{ pid: 7, command: `/opt/blood build ${lane}/tools/lint` }],
      }),
      "Blood is running",
    ],
    [
      "Blood runs in the removed worktree",
      () => ({
        openFiles: [{ pid: 7, path: `${lane} (deleted)`, cwd: true }],
        processes: [{ pid: 7, command: "blood lsp" }],
      }),
      "Blood is running",
    ],
    [
      "a Blood command names the worktree relative to where it runs",
      () => ({
        openFiles: [{ pid: 7, path: repo.root, cwd: true }],
        processes: [{ pid: 7, command: `blood build --root=${relative(repo.root, lane)}/tools` }],
      }),
      "Blood is running",
    ],
    [
      "nothing shows where Blood runs",
      () => ({
        openFiles: [{ pid: 7, path: "/opt/blood" }],
        processes: [{ pid: 7, command: "blood build" }],
      }),
      "cannot tell where Blood is running",
    ],
  ];
  for (const [name, activity, reason] of cases)
    test(`keeps a cache when ${name}`, async () => {
      const { payload } = addCache(root, lane);
      const before = snapshot(root);
      const blood = { ...env, activity: async () => ({ ...idle, ...activity(payload) }) };
      expect((await previewBloodCaches(lane, blood)).kept[0]?.reason).toContain(reason);
      const { removed, kept } = await retire(undefined, blood);
      expect(removed).toEqual([]);
      expect(kept[0]!.reason).toContain(reason);
      expect(snapshot(root)).toEqual(before);
    });

  test("ignores Blood in another worktree and other programs in this one", async () => {
    addCache(root, lane);
    const activity = async (): Promise<BloodActivity> => ({
      ...idle,
      openFiles: [
        { pid: 7, path: `${lane}-2`, cwd: true },
        { pid: 8, path: lane },
      ],
      processes: [{ pid: 7, command: `blood build ${lane}-2` }],
    });
    expect((await retire(undefined, { ...env, activity })).kept).toEqual([]);
  });
});

describe("Blood processes", () => {
  /** A program whose executable is named `name`, running a script. */
  function program(path: string, script: string, cwd: string) {
    mkdirSync(resolve(path, ".."), { recursive: true });
    copyFileSync(process.execPath, path, constants.COPYFILE_FICLONE);
    return Bun.spawn([path, "-e", script], { cwd, stdout: "pipe", stderr: "pipe" });
  }
  const forever = "console.log('up'); setInterval(() => {}, 1000)";
  const cli = resolve(import.meta.dir, "../src/index.ts");
  const removal = (target: string) => [process.execPath, cli, "rm", target, "--keep-xcode"];

  /** Run while a program is up. */
  async function during(child: Bun.Subprocess<any, "pipe", "pipe">, run: () => Promise<void>) {
    try {
      await child.stdout.getReader().read();
      await run();
    } finally {
      child.kill();
      await child.exited;
    }
  }

  test("finds the compiler by its executable, not by what a command mentions", async () => {
    const compiler = program(join(repo.root, "bin/blood"), forever, lane);
    const shell = Bun.spawn(
      ["sh", "-c", "echo up; read -r _; : cd /src/blood && wt rm feat/blood-x", "/bin/blood"],
      { cwd: lane, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
    );
    await during(shell, () =>
      during(compiler, async () => {
        const { processes } = await probeBloodActivity();
        const pids = processes!.map((item) => item.pid);
        expect(pids).toContain(compiler.pid);
        expect(pids).not.toContain(shell.pid);
        expect(pids).not.toContain(process.pid);
      }),
    );
  });

  test("removes the cache when only the wt command line mentions Blood", async () => {
    const target = repo.addWorktree("feat/blood-x");
    const { payload } = addCache(root, target);
    const checkout = join(repo.root, "blood");
    symlinkSync(repo.dir, checkout);
    const child = Bun.spawn(
      ["sh", "-c", 'cd "$0" && "$@"; exit $?', checkout, ...removal("feat/blood-x")],
      { env: { ...process.env, BLOOD_CACHE_DIR: root }, stdout: "pipe", stderr: "pipe" },
    );
    const text = (await new Response(child.stdout).text()) + (await child.stderr.text());
    expect(await child.exited).toBe(0);
    if (await listOpenFiles()) expect(text).toContain("Removed Blood compiler caches");
    else expect(text).toContain("cannot list open files");
    expect(existsSync(payload)).toBe(!text.includes("Removed Blood"));
  });

  test("keeps the cache when Blood itself started wt from the worktree", async () => {
    const { payload } = addCache(root, lane);
    const options = {
      cwd: repo.dir,
      env: { ...process.env, PWD: repo.dir, BLOOD_CACHE_DIR: root },
    };
    const script = `
      const { stdout, stderr } = Bun.spawnSync(${JSON.stringify(removal("lane"))}, ${JSON.stringify(options)});
      console.log(stdout.toString() + stderr.toString());`;
    const child = program(join(repo.root, "bin/blood"), script, lane);
    const text = await new Response(child.stdout).text();
    await child.exited;
    expect(existsSync(lane)).toBe(false);
    expect(text).toMatch(/Blood is running in the worktree|cannot list open files/);
    expect(existsSync(payload)).toBe(true);
  });

  test("keeps the cache while a program built by `blood run` is running", async () => {
    const { payload } = addCache(root, lane);
    const running = program(join(payload, "run/app"), forever, "/");
    await during(running, async () => {
      const { removed, kept } = await retire(undefined, { cacheRoot: root });
      expect(removed).toEqual([]);
      expect(kept[0]!.reason).toMatch(/open file .*\/run\/app|cannot list open files/);
      expect(existsSync(join(payload, "run/app"))).toBe(true);
    });
  });
});

describe("Changes during the activity check", () => {
  const probing = (change: () => void): BloodEnv => ({
    ...env,
    activity: async () => {
      if (existsSync(lane)) change();
      return idle;
    },
  });
  const commit = () =>
    void repo.gitIn(lane, "commit", "--allow-empty", "--no-verify", "-m", "late work");
  const lateEnv = () => writeFileSync(join(lane, ".env"), "TOKEN=late\n");

  test("wt rm notices a new env file", async () => {
    addCache(root, lane);
    const before = snapshot(root);
    await output(async () => expect(rm({ blood: probing(lateEnv) })).rejects.toThrow());
    expect(readFileSync(join(lane, ".env"), "utf8")).toBe("TOKEN=late\n");
    expect(snapshot(root)).toEqual(before);
  });

  test("wt rm notices a new commit", async () => {
    addCache(root, lane);
    const before = snapshot(root);
    const text = await output(async () =>
      expect(rm({ blood: probing(commit), deleteBranch: true })).rejects.toThrow(),
    );
    expect(text).toContain("changed while it was being checked");
    expect(existsSync(lane)).toBe(true);
    expect(repo.git("log", "-1", "--format=%s", "lane").trim()).toBe("late work");
    expect(snapshot(root)).toEqual(before);
  });

  // The directory is still called lane, so the name keeps finding the worktree.
  for (const [name, args] of [
    ["another branch at the same commit", ["checkout", "-b", "other"]],
    ["no branch at the same commit", ["checkout", "--detach"]],
  ] as const)
    test(`wt rm notices a switch to ${name}`, async () => {
      addCache(root, lane);
      const before = snapshot(root);
      const branches = () => repo.git("branch", "--format=%(refname) %(objectname)");
      const head = repo.gitIn(lane, "rev-parse", "HEAD");
      let switched = "";
      const change = () => {
        repo.gitIn(lane, ...args);
        switched = branches();
      };
      const text = await output(async () =>
        expect(rm({ blood: probing(change), deleteBranch: true })).rejects.toThrow(),
      );
      expect(text).toContain("changed while it was being checked");
      expect(repo.gitIn(lane, "rev-parse", "HEAD")).toBe(head);
      expect(switched).toContain("refs/heads/lane ");
      expect(branches()).toBe(switched);
      expect(snapshot(root)).toEqual(before);
    });

  test("wt rm -D keeps a branch that moved after the checks, and still cleans up", async () => {
    const { payload } = addCache(root, lane);
    allocateScratch(lane);
    // Scratch is probed after the checks, right before the removal.
    const openFiles = async () => (commit(), []);
    const text = await output(async () =>
      expect(
        rm({
          deleteBranch: true,
          cleanScratch: true,
          scratchProbes: { openFiles, mounts: async () => idle.mounts },
        }),
      ).rejects.toThrow(),
    );
    expect(text).toContain("since it was checked");
    expect(repo.git("log", "-1", "--format=%s", "lane").trim()).toBe("late work");
    expect(existsSync(lane)).toBe(false);
    expect(existsSync(payload)).toBe(false);
  });

  test("wt rm -D leaves a branch created during the cache cleanup alone", async () => {
    const { payload } = addCache(root, lane);
    const activity = async () => {
      if (!existsSync(lane)) repo.git("branch", "lane");
      return idle;
    };
    // Git would refuse the name if the old branch were still there.
    const text = await output(() => rm({ blood: { ...env, activity }, deleteBranch: true }));
    expect(text).toContain("Deleted branch");
    expect(existsSync(payload)).toBe(false);
    expect(repo.git("branch", "--list", "lane").trim()).toBe("lane");
  });

  test("wt rm notices a branch that moved to another worktree", async () => {
    addCache(root, lane);
    const swap = () => {
      repo.gitIn(lane, "checkout", "--detach");
      repo.git("worktree", "add", join(repo.root, "elsewhere"), "lane");
      renameSync(lane, `${lane}-old`);
    };
    const text = await output(() => rm({ blood: probing(swap) }).catch(() => {}));
    expect(text).toContain("changed while it was being checked");
    expect(existsSync(join(repo.root, "elsewhere"))).toBe(true);
  });

  for (const [name, change, reason] of [
    ["env file", lateEnv, "env"],
    ["commit", commit, "HEAD moved"],
  ] as const)
    test(`wt reap --apply notices a new ${name}`, async () => {
      addCache(root, lane);
      const before = snapshot(root);
      const scan = reapable();
      const entries = await planReap({ all: false, cwd: repo.dir, scan, xcode: false, blood: env });
      const applied = await applyReap(entries, { env: scan.env, blood: probing(change) });
      expect(applied.removed).toEqual([]);
      expect(applied.skipped[0]!.reason).toContain(reason);
      expect(existsSync(lane)).toBe(true);
      expect(snapshot(root)).toEqual(before);
    });

  test("only caches that stayed the same since the check are removed", async () => {
    const workspace = join(lane, "target/ios-engine/workspace");
    mkdirSync(workspace, { recursive: true });
    const same = addCache(root, lane);
    const recreated = addCache(root, workspace);
    const plan = await planBloodRemoval(lane, env);
    expect(plan.owned).toHaveLength(2);
    renameSync(workspace, `${workspace}-old`);
    mkdirSync(workspace);
    const late = addCache(root, join(lane, "tools/lint"));
    const current = recheckBloodPlan(plan, env);
    expect(current.owned.map((cache) => cache.path)).toEqual([same.payload]);
    expect(Object.fromEntries(current.kept.map((cache) => [cache.path, cache.reason]))).toEqual({
      [recreated.payload]: "the workspace directory is not the one it recorded",
      [late.payload]: "it changed while the worktree was being checked",
    });
  });
});

describe("Blood in use before the removal", () => {
  /** Blood runs in the worktree until Git deletes it, then no longer shows up. */
  const vanishing = (): BloodEnv => ({
    cacheRoot: root,
    activity: async () =>
      existsSync(lane)
        ? {
            ...idle,
            openFiles: [{ pid: 7, path: lane, cwd: true }],
            processes: [{ pid: 7, command: "blood build" }],
          }
        : idle,
  });

  test("wt rm keeps the cache", async () => {
    addCache(root, lane);
    const before = snapshot(root);
    const text = await output(() => rm({ blood: vanishing() }));
    expect(existsSync(lane)).toBe(false);
    expect(text).toContain("Blood is running in the worktree (pid 7)");
    expect(text).not.toContain("Removed Blood");
    expect(snapshot(root)).toEqual(before);
  });

  test("wt reap --apply keeps the cache, even when the preview found it idle", async () => {
    addCache(root, lane);
    const before = snapshot(root);
    const scan = reapable();
    const entries = await planReap({ all: false, cwd: repo.dir, scan, xcode: false, blood: env });
    const entry = entries.find(({ record }) => record.path === lane)!;
    expect(entry.blood?.removed).toHaveLength(1);
    const applied = await applyReap(entries, { env: scan.env, blood: vanishing() });
    expect(applied.skipped).toEqual([]);
    expect(existsSync(lane)).toBe(false);
    expect(entry.blood?.removed).toEqual([]);
    expect(entry.blood?.kept[0]!.reason).toContain("Blood is running in the worktree");
    expect(snapshot(root)).toEqual(before);
  });
});

describe("Blood cache identity", () => {
  test("reads the inode and birth time the system reports", () => {
    // GNU stat has the fraction only in its readable form, "<date> <time>.<fraction> <zone>".
    const args = process.platform === "darwin" ? ["-f", "%i %FB", lane] : ["-c", "%i %W %w", lane];
    const [inode, seconds, , time] = Bun.spawnSync(["stat", ...args])
      .stdout.toString()
      .trim()
      .split(" ");
    const birth = time ? `${seconds}.${time.split(".")[1]}` : seconds;
    const record = originRecord(lane) as {
      file_id: { low: number };
      birth: { sec: number; nsec: number };
    };
    expect(String(record.file_id.low)).toBe(inode!);
    const { sec, nsec } = record.birth;
    expect(`${sec}.${String(nsec).padStart(9, "0")}`).toBe(birth!);
  });

  const birth = { sec: 1, nsec: 0 };
  const records: [string, Record<string, unknown>, string][] = [
    ["another birth time", { birth }, "not the one it recorded"],
    ["another inode", { file_id: { dev: 1, low: 1, high: 0 } }, "not the one it recorded"],
    ["no birth time", { birth: null }, "not supported"],
    ["no file identity", { file_id: null }, "not supported"],
    ["a newer version", { version: 2 }, "not supported"],
    ["another kind", { kind: 1 }, "not supported"],
    ["a named slot", { slot: "feature" }, "not supported"],
  ];
  for (const [name, overrides, reason] of records)
    test(`keeps a cache that records ${name}`, async () => {
      addCache(root, lane, overrides);
      const before = snapshot(root);
      const { removed, kept } = await retire();
      expect(removed).toEqual([]);
      expect(kept.map((item) => item.reason).join()).toContain(reason);
      expect(snapshot(root)).toEqual(before);
    });

  test("keeps a cache whose nested workspace was recreated", async () => {
    const workspace = join(lane, "target/ios-engine/workspace");
    mkdirSync(workspace, { recursive: true });
    addCache(root, workspace);
    renameSync(workspace, `${workspace}-old`);
    mkdirSync(workspace);
    expect((await retire()).kept[0]!.reason).toContain("not the one it recorded");
  });

  test("keeps caches that record the same workspace", async () => {
    addCache(root, lane);
    addCache(root, lane, {}, "f".repeat(32));
    const { removed, kept } = await retire();
    expect(removed).toEqual([]);
    expect(kept.map((item) => item.reason)).toEqual(
      Array(2).fill("several caches record this workspace"),
    );
  });

  test("never matches a workspace linked into the worktree from elsewhere", async () => {
    const outside = join(repo.root, "outside");
    mkdirSync(outside);
    mkdirSync(join(lane, "target"));
    symlinkSync(outside, join(lane, "target/linked"));
    const real = addCache(root, outside);
    const linked = addCache(
      root,
      outside,
      { physical_path: join(lane, "target/linked") },
      "e".repeat(32),
    );
    const { removed, kept } = await retire();
    expect(removed).toEqual([]);
    expect(kept.map((item) => item.path)).toEqual([linked.payload]);
    expect(existsSync(real.payload)).toBe(true);
  });
});

describe("Blood cache replacement", () => {
  type Cache = ReturnType<typeof addCache>;
  const outside = () => join(repo.root, "outside");
  const layouts: [string, (cache: Cache) => void][] = [
    ["cache directory", ({ slot }) => (renameSync(slot, outside()), symlinkSync(outside(), slot))],
    ["payload", ({ payload }) => (renameSync(payload, outside()), symlinkSync(outside(), payload))],
    ["origin", ({ origin }) => (renameSync(origin, outside()), symlinkSync(outside(), origin))],
    ["lock", ({ lock }) => (renameSync(lock, outside()), symlinkSync(outside(), lock))],
    [
      "store",
      ({ payload }) => (
        renameSync(join(payload, "k2"), outside()),
        symlinkSync(outside(), join(payload, "k2"))
      ),
    ],
  ];
  for (const [name, link] of layouts)
    for (const when of ["before", "after"] as const)
      test(`keeps a cache whose ${name} became a symlink ${when} the plan`, async () => {
        const cache = addCache(root, lane);
        if (when === "before") link(cache);
        const { removed } = await retire(() => when === "after" && link(cache));
        expect(removed).toEqual([]);
        expect(existsSync(join(cache.payload, "k2-objects/ab/unit.o"))).toBe(true);
        expect(existsSync(outside())).toBe(true);
      });

  test("unlinks symlinks and hard links inside the output without touching their targets", async () => {
    const cache = addCache(root, lane);
    const shared = join(root, "objs/ab/shared.o");
    symlinkSync(join(root, "objs"), join(cache.payload, "k2-objects/objs"));
    linkSync(shared, join(cache.payload, "k2-objects/shared.o"));
    expect((await retire()).removed).toHaveLength(1);
    expect(readFileSync(shared, "utf8")).toBe("shared\n");
  });

  const changes: [string, (cache: Cache) => void, string][] = [
    ["the worktree path is reused", () => mkdirSync(lane), "exists again"],
    [
      "a new worktree is registered there",
      () => void repo.git("worktree", "add", "--detach", lane),
      "Git still lists the worktree",
    ],
    [
      "the output was replaced",
      ({ payload }) => (
        renameSync(payload, outside()),
        cpSync(outside(), payload, { recursive: true })
      ),
      "changed since it was checked",
    ],
    [
      "the origin was rewritten",
      ({ origin }) => writeFileSync(origin, readFileSync(origin, "utf8").replace("}\n", "} \n")),
      "changed since it was checked",
    ],
    [
      "the lock was replaced",
      ({ lock }) => (renameSync(lock, outside()), writeFileSync(lock, "", { mode: 0o600 })),
      "changed since it was checked",
    ],
    ["the lock is gone", ({ lock }) => rmSync(lock), "ENOENT"],
    [
      "another format appeared",
      ({ slot }) => mkdirSync(join(slot, "f37")),
      "changed since it was checked",
    ],
    [
      "an unknown entry appeared",
      ({ payload }) => writeFileSync(join(payload, "notes.md"), "keep\n"),
      "changed since it was checked",
    ],
    [
      "the output became writable by others",
      ({ payload }) => chmodSync(payload, 0o777),
      "changed since it was checked",
    ],
  ];
  for (const [name, change, reason] of changes)
    test(`keeps a cache when ${name} after the removal`, async () => {
      const cache = addCache(root, lane);
      const inode = lstatSync(cache.payload).ino;
      const { removed, kept } = await retire(() => change(cache));
      expect(removed).toEqual([]);
      expect(kept).toHaveLength(1);
      expect(kept[0]!.reason).toContain(reason);
      const unit = "k2-objects/ab/unit.o";
      expect(existsSync(join(cache.payload, unit))).toBe(true);
      if (name !== "the output was replaced") expect(lstatSync(cache.payload).ino).toBe(inode);
    });

  test("rechecks a path reused while the activity probe runs", async () => {
    const cache = addCache(root, lane);
    const activity = async () => (mkdirSync(lane), idle);
    expect((await retire(undefined, { ...env, activity })).kept[0]!.reason).toContain(
      "exists again",
    );
    expect(existsSync(cache.payload)).toBe(true);
  });

  test("keeps every cache when Git cannot confirm the removal", async () => {
    const cache = addCache(root, lane);
    const plan = planBloodCaches(lane, env);
    repo.git("worktree", "remove", lane);
    const { removed, kept } = await removeBloodCaches(plan, join(repo.root, "missing"), env);
    expect(removed).toEqual([]);
    expect(kept[0]!.reason).toContain("cannot confirm with Git");
    expect(existsSync(cache.payload)).toBe(true);
  });

  test("keeps every cache when a probe fails", async () => {
    addCache(root, lane);
    addCache(root, join(lane, "tools/lint"));
    const activity = () => Promise.reject(new Error("probe failed"));
    const { removed, kept } = await retire(undefined, { ...env, activity });
    expect(removed).toEqual([]);
    expect(kept.map((item) => item.reason)).toEqual(["probe failed", "probe failed"]);
  });

  test("reports a cache it could only remove in part", async () => {
    const cache = addCache(root, lane);
    const locked = join(cache.payload, "k2-objects/ab");
    chmodSync(locked, 0o500);
    try {
      const { removed, kept } = await retire();
      expect(removed).toEqual([]);
      expect(kept[0]!.reason).toContain("could not be removed completely");
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("reports an unsafe cache directory without reading it", async () => {
    addCache(root, lane);
    renameSync(root, `${root}-real`);
    symlinkSync(`${root}-real`, root);
    const { removed, kept } = await retire();
    expect(removed).toEqual([]);
    expect(kept[0]!.reason).toContain("symlink not followed");
  });
});

describe("bloodCacheRoot", () => {
  test("follows Blood's precedence", () => {
    const vars = { BLOOD_CACHE_DIR: "/b/", XDG_CACHE_HOME: "/x", HOME: "/h" };
    expect(bloodCacheRoot(vars)).toBe("/b");
    expect(bloodCacheRoot({ ...vars, BLOOD_CACHE_DIR: "" })).toBe("/x/blood");
    expect(bloodCacheRoot({ XDG_CACHE_HOME: "relative", HOME: "/h" })).toBe("/h/.cache/blood");
    expect(bloodCacheRoot({})).toBeNull();
    for (const BLOOD_CACHE_DIR of ["relative", "/a/../b"])
      expect(() => bloodCacheRoot({ ...vars, BLOOD_CACHE_DIR })).toThrow("plain absolute path");
  });
});
