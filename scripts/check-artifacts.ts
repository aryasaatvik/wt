// Exercise the distributable without Bun, installed wt, or source on its PATH.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "bun";
import pkg from "../package.json" with { type: "json" };
import { readProvenance } from "../src/create.ts";
import { listOpenFiles } from "../src/xcode.ts";
import { addCache } from "../test/blood-fixture.ts";
import { clonefile, targetAttributes } from "../test/clone-fixture.ts";
import { makeRepo } from "../test/harness.ts";

const releaseRoot = resolve(import.meta.dir, "../dist/release");
const temp = mkdtempSync(join(tmpdir(), "wt-artifact-"));
const repo = makeRepo();
try {
  const tools = join(temp, "bin");
  mkdirSync(tools);
  for (const name of ["git", "du"]) {
    const path = Bun.which(name);
    assert(path, `${name} is required for the offline fixture`);
    symlinkSync(path, join(tools, name));
  }
  // With these on PATH wt can also check that a Blood cache is idle.
  const probes = join(temp, "probes");
  mkdirSync(probes);
  for (const name of ["lsof", "ps", "mount"]) {
    const path = Bun.which(name);
    if (path) symlinkSync(path, join(probes, name));
  }
  const canProbe = (await listOpenFiles()) !== null;
  const bloodRoot = join(repo.root, "blood");
  const env = {
    ...process.env,
    PATH: tools,
    BLOOD_CACHE_DIR: bloodRoot,
    WT_TMPDIR: temp,
    XDG_CONFIG_HOME: join(temp, "config"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  const smoke = (binary: string, branch: string) => {
    const help = spawnSync([binary, "--help"], { cwd: temp, env });
    assert.equal(help.exitCode, 0, help.stderr.toString());
    assert.match(help.stdout.toString(), /Usage:/);
    const listing = spawnSync([binary, "ls", "--json", "--no-size"], { cwd: repo.dir, env });
    assert.equal(listing.exitCode, 0, listing.stderr.toString());
    const records: unknown = JSON.parse(listing.stdout.toString());
    assert(Array.isArray(records) && records.length === 1);
    assert.equal(records[0].path, repo.dir);
    assert.equal(records[0].branch, "main");
    assert.equal(records[0].dirty, false);

    const disk = spawnSync([binary, "du", "--fresh", "--json"], { cwd: repo.dir, env });
    assert.equal(disk.exitCode, 0, disk.stderr.toString());
    const sizes: unknown = JSON.parse(disk.stdout.toString());
    assert(Array.isArray(sizes) && sizes.length === 1);
    const { checkoutKb, apparentKb, ownedKb, privateGitKb } = sizes[0].usage;
    assert(checkoutKb > 0 && apparentKb > 0);
    assert.equal(ownedKb, checkoutKb + privateGitKb);

    const created = spawnSync([binary, "new", branch, "main", "--no-install"], {
      cwd: repo.dir,
      env,
    });
    assert.equal(created.exitCode, 0, created.stderr.toString());
    const lane = join(repo.root, "repo-worktrees", branch);
    const marker = readProvenance(lane);
    assert.equal(marker?.phase, "ready");
    assert.equal(repo.gitIn(lane, "status", "--porcelain"), "");
    assert.equal(repo.gitIn(lane, "ls-files", "-s"), repo.git("ls-files", "-s"));
    assert(readFileSync(join(lane, "README.md")).equals(readFileSync(join(repo.dir, "README.md"))));
    if (process.platform !== "darwin" || !targetAttributes) {
      assert.equal(marker.checkout?.mode, "git");
    } else if (clonefile) {
      assert.deepEqual(marker.checkout, { mode: "clone", cloned: 1, rewritten: 0 });
    }

    const cache = addCache(bloodRoot, lane);
    const primaryCache = addCache(bloodRoot, repo.dir);
    const remove = (PATH: string, ...flags: string[]) => {
      const result = spawnSync([binary, "rm", branch, "--keep-xcode", ...flags], {
        cwd: repo.dir,
        env: { ...env, PATH },
      });
      assert.equal(result.exitCode, 0, result.stderr.toString());
      return result.stdout.toString() + result.stderr.toString();
    };
    assert.match(remove(tools, "--dry-run"), /cannot list open files/);
    assert(existsSync(lane) && existsSync(cache.payload));
    const removed = remove(`${tools}:${probes}`);
    assert(!existsSync(lane));
    assert.match(removed, canProbe ? /Removed Blood compiler caches/ : /cannot list open files/);
    assert.equal(existsSync(cache.payload), !canProbe);
    for (const path of [cache.origin, cache.lock, primaryCache.payload]) assert(existsSync(path));
  };
  smoke(resolve(import.meta.dir, "../dist/wt"), "smoke-local");
  const sums = readFileSync(join(releaseRoot, "SHA256SUMS"), "utf8").trim().split("\n");
  const labels = ["darwin-arm64", "linux-x64", "linux-arm64"];
  assert.equal(sums.length, labels.length);
  for (const label of labels) {
    const name = `wt-v${pkg.version}-${label}.tar.gz`;
    const archive = join(releaseRoot, name);
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    assert(sums.includes(`${digest}  ${name}`), `checksum mismatch: ${name}`);
    const unpacked = join(temp, label);
    mkdirSync(unpacked);
    const extraction = spawnSync(["tar", "-xzf", archive, "-C", unpacked]);
    assert.equal(extraction.exitCode, 0, extraction.stderr.toString());
    assert(readFileSync(join(unpacked, "wt")).length > 0);
    assert.equal(
      readFileSync(join(unpacked, "completions/wt.zsh"), "utf8"),
      readFileSync(resolve(import.meta.dir, "../completions/wt.zsh"), "utf8"),
    );
    assert.match(readFileSync(join(unpacked, "README.txt"), "utf8"), /No bun runtime needed/);
    if (label === `${process.platform}-${process.arch}`) {
      smoke(join(unpacked, "wt"), "smoke-archive");
      console.log(`Executed extracted ${label} binary; other targets checked as archives only.`);
    }
  }
  console.log("Compiled host CLI and release archives validated (offline, no Bun on PATH).");
} finally {
  repo.rm();
  rmSync(temp, { recursive: true, force: true });
}
