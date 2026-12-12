import { describe, expect, test } from "bun:test";
import {
  existsSync,
  realpathSync,
  symlinkSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { spawnSync } from "bun";
import { makeRepo } from "./harness.ts";
import { readProvenance } from "../src/create.ts";

const wtBin = join(import.meta.dir, "..", "bin", "wt");

function runWt(cwd: string, args: string[]) {
  return spawnSync([process.execPath, wtBin, ...args], { cwd, stdout: "pipe", stderr: "pipe" });
}

describe("wt cli", () => {
  test("creates and sets up a custom destination through a linked parent", () => {
    const repo = makeRepo();
    try {
      const root = join(repo.root, ".codex", "worktrees");
      mkdirSync(root, { recursive: true });
      symlinkSync(root, join(repo.root, "alias"));
      const lane = join(root, "task with spaces", "repo");
      writeFileSync(join(repo.dir, ".worktreeinclude"), ".example\n");
      writeFileSync(join(repo.dir, ".gitignore"), ".example\n");
      repo.commit("share sync configuration with the checkout");
      writeFileSync(join(repo.dir, ".example"), "synced");
      const result = runWt(repo.dir, [
        "new",
        "feature/custom",
        "HEAD",
        "--path",
        "../alias/task with spaces/repo",
        "--no-install",
      ]);
      expect(result.exitCode).toBe(0);
      expect(repo.gitIn(lane, "branch", "--show-current").trim()).toBe("feature/custom");
      expect(realpathSync(join(lane, ".scratchpad"))).toBe(
        realpathSync(join(repo.dir, ".scratchpad")),
      );
      expect(readFileSync(join(lane, ".example"), "utf8")).toBe("synced");
      expect(readProvenance(lane)?.phase).toBe("ready");
      expect(repo.git("worktree", "list", "--porcelain")).toContain(lane);
    } finally {
      repo.rm();
    }
  });

  test("rejects missing, repeated, nested and occupied destinations before creating a branch", () => {
    const repo = makeRepo();
    try {
      const redirect = join(repo.root, "redirect");
      symlinkSync(repo.dir, redirect);
      const empty = join(repo.root, "empty");
      mkdirSync(empty);
      for (const args of [
        ["--path"],
        ["--path="],
        ["--path", empty],
        ["--path", redirect],
        ["--path", join(redirect, "inside", "lane")],
        ["--path=../one", "--path=../two"],
      ]) {
        const result = runWt(repo.dir, ["new", "bad", "HEAD", ...args]);
        expect(result.exitCode).not.toBe(0);
        expect(repo.git("branch", "--list", "bad").trim()).toBe("");
      }
      expect(existsSync(join(repo.dir, "inside"))).toBe(false);
    } finally {
      repo.rm();
    }
  });

  test("selects a remote-only branch without a default trunk or fetching", () => {
    const repo = makeRepo();
    try {
      const head = repo.git("rev-parse", "HEAD").trim();
      repo.git("branch", "-m", "custom");
      repo.git("update-ref", "refs/remotes/origin/topic", head);
      // A nonexistent origin proves create uses only cached refs.
      repo.git("remote", "add", "origin", join(repo.root, "offline-origin.git"));
      const result = runWt(repo.dir, ["new", "topic", "--no-install"]);
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
      const lane = join(repo.root, "repo-worktrees", "topic");
      expect(repo.gitIn(lane, "rev-parse", "HEAD").trim()).toBe(head);
      expect(readProvenance(lane)?.source).toEqual({
        kind: "origin",
        ref: "refs/remotes/origin/topic",
        head,
      });
      expect(result.stdout.toString()).toContain(head);
    } finally {
      repo.rm();
    }
  });

  test("requires a base only for a genuinely new branch", () => {
    const repo = makeRepo();
    try {
      repo.git("branch", "-m", "custom");
      repo.git("branch", "local-topic");
      expect(runWt(repo.dir, ["new", "local-topic", "--no-install"]).exitCode).toBe(0);
      const result = runWt(repo.dir, ["new", "brand-new", "--no-install"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain("cannot determine a default base");
      expect(existsSync(join(repo.root, "repo-worktrees", "brand-new"))).toBe(false);
    } finally {
      repo.rm();
    }
  });

  test("`wt help` prints usage instead of creating a worktree named help", () => {
    const repo = makeRepo();
    try {
      const result = runWt(repo.dir, ["help"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("Usage:");
      expect(result.stdout.toString()).not.toContain("Creating worktree");
      expect(repo.git("branch", "--list", "help").trim()).toBe("");
      expect(existsSync(join(repo.root, "repo-worktrees", "help"))).toBe(false);
    } finally {
      repo.rm();
    }
  });

  test("`wt --help` still prints usage", () => {
    const repo = makeRepo();
    try {
      const result = runWt(repo.dir, ["--help"]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout.toString()).toContain("Usage:");
    } finally {
      repo.rm();
    }
  });

  test("`wt scratchpad --help` prints usage and a complete plan example", () => {
    const repo = makeRepo();
    try {
      const result = runWt(repo.dir, ["scratchpad", "--help"]);
      const output = result.stdout.toString();
      expect(result.exitCode).toBe(0);
      expect(output).toContain("Usage: wt scratchpad <target>");
      expect(output).not.toContain("expects a worktree target");
      const start = output.indexOf("{\n");
      const end = output.lastIndexOf("\n}");
      const example = JSON.parse(output.slice(start, end + 2));
      expect(Object.keys(example)).toEqual([
        "version",
        "primary",
        "worktree",
        "head",
        "state",
        "sourceHash",
        "entries",
        "resolutions",
      ]);
      expect(example.entries[0]).toEqual({
        path: "note.md",
        kind: "file",
        hash: "<entry hash from preview>",
        mode: 420,
        status: "review",
      });
      expect(example.resolutions[0]).toEqual({
        path: "note.md",
        sourceHash: "<entry hash from preview>",
        disposition: "integrated",
        reason: "Relevant facts are in the canonical note.",
        evidence: { path: "notes/canonical.md", hash: "<canonical file SHA-256>" },
      });
    } finally {
      repo.rm();
    }
  });
});
