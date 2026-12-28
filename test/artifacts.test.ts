import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "bun";
import { encodeProjectPath } from "../src/artifacts.ts";
import { makeRepo } from "./harness.ts";

const wtBin = join(import.meta.dir, "..", "bin", "wt");
const FIRST = "11111111-1111-4111-8111-111111111111";
const SECOND = "22222222-2222-4222-8222-222222222222";

let root: string;
let sessions: string;
let restore: string[];

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "wt-artifacts-")));
  sessions = join(root, "tmp", `claude-${process.getuid!()}`);
  restore = [];
});

afterEach(() => {
  for (const path of restore) chmodSync(path, 0o700);
  rmSync(root, { recursive: true, force: true });
});

function runArtifacts(args: string[], cwd = root) {
  const result = spawnSync([process.execPath, wtBin, "artifacts", ...args], {
    cwd,
    env: { ...process.env, CLAUDE_CODE_TMPDIR: join(root, "tmp"), WT_TMPDIR: join(root, "tmp") },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function preview(worktree: string) {
  const result = runArtifacts([worktree, "--json"]);
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  const report = JSON.parse(result.stdout);
  expect(report.managed.scratch).toEqual([]);
  return report.claude;
}

function addScratchpad(worktree: string, session: string, bytes = 0): string {
  const path = join(sessions, encodeProjectPath(worktree), session, "scratchpad");
  mkdirSync(path, { recursive: true });
  if (bytes) writeFileSync(join(path, "build.bin"), Buffer.alloc(bytes, 1));
  return path;
}

function block(path: string): void {
  restore.push(path);
  chmodSync(path, 0o000);
}

describe("encodeProjectPath", () => {
  test("matches names observed from Claude Code", () => {
    expect(encodeProjectPath("/work/app_one.v2/x")).toBe("-work-app-one-v2-x");
    // One dash per UTF-16 unit: é is one, the emoji is two.
    expect(encodeProjectPath("/w/é😀")).toBe("-w----");
  });

  test("shortens long paths to 200 characters plus a hash of the original path", () => {
    const dashed = encodeProjectPath(`/${"a-".repeat(150)}`);
    const dotted = encodeProjectPath(`/${"a.".repeat(150)}`);
    expect(dashed).toBe(`-${"a-".repeat(99)}a-s8v3ex`);
    expect(dotted).not.toBe(dashed);
  });
});

describe("wt artifacts", () => {
  test("lists sized scratchpads for a retired worktree and changes nothing", () => {
    const worktree = join(root, "repo-worktrees", "gone");
    const first = addScratchpad(worktree, FIRST, 256 * 1024);
    const second = addScratchpad(worktree, SECOND);
    const before = readdirSync(root, { recursive: true }).sort();

    const report = preview(worktree);
    expect(existsSync(worktree)).toBe(false);
    expect(report).toMatchObject({
      searched: join(sessions, encodeProjectPath(worktree)),
      status: "scanned",
      match: "encoded-path",
      ownership: "unverified",
      skipped: [],
    });
    expect(report.candidates.map((item: { path: string }) => item.path)).toEqual([first, second]);
    expect(report.candidates[0].apparentKb).toBeGreaterThanOrEqual(256);
    expect(report.candidates[0].apparentKb).toBeLessThan(1024);

    const text = runArtifacts([worktree]).stdout;
    expect(text).toContain(first);
    expect(text).toContain("doesn't show who owns the files");
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
  });

  test("resolves a symlinked parent of a retired worktree", () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "alias"));
    const path = addScratchpad(join(root, "real", "gone"), FIRST);
    expect(preview(join(root, "alias", "gone")).candidates[0].path).toBe(path);
  });

  test("reports colliding paths as unverified and ignores other worktrees", () => {
    const worktree = join(root, "app", "one");
    const shared = addScratchpad(join(root, "app-one"), FIRST);
    addScratchpad(join(root, "app", "one-more"), SECOND);
    addScratchpad(join(root, "app", "one", "packages"), SECOND);
    const report = preview(worktree);
    expect(report.ownership).toBe("unverified");
    expect(report.candidates.map((item: { path: string }) => item.path)).toEqual([shared]);
  });

  test("does not follow symlinks or measure what they point to", () => {
    const worktree = join(root, "gone");
    const outside = join(root, "outside");
    mkdirSync(join(outside, "scratchpad"), { recursive: true });
    writeFileSync(join(outside, "scratchpad", "large.bin"), Buffer.alloc(4 * 1024 * 1024, 1));
    const path = addScratchpad(worktree, FIRST);
    symlinkSync(outside, join(path, "link"));
    const project = join(sessions, encodeProjectPath(worktree));
    const linkedSession = join(project, SECOND);
    symlinkSync(outside, linkedSession);
    const third = join(project, "33333333-3333-4333-8333-333333333333");
    mkdirSync(third);
    symlinkSync(join(outside, "scratchpad"), join(third, "scratchpad"));

    const report = preview(worktree);
    expect(report.candidates).toHaveLength(1);
    expect(report.candidates[0].apparentKb).toBeLessThan(1024);
    expect(report.skipped).toEqual([
      { path: linkedSession, reason: "symlink not followed" },
      { path: join(third, "scratchpad"), reason: "symlink not followed" },
    ]);

    const linkedProject = join(root, "linked");
    symlinkSync(project, join(sessions, encodeProjectPath(linkedProject)));
    expect(preview(linkedProject)).toMatchObject({ status: "unreadable", candidates: [] });
  });

  test("ignores entries that are not sessions with a scratchpad", () => {
    const worktree = join(root, "gone");
    const project = join(sessions, encodeProjectPath(worktree));
    mkdirSync(join(project, FIRST, "tasks"), { recursive: true });
    mkdirSync(join(project, "notes", "scratchpad"), { recursive: true });
    expect(preview(worktree)).toMatchObject({ status: "scanned", candidates: [], skipped: [] });
  });

  test("distinguishes missing directories from unreadable ones", () => {
    const worktree = join(root, "gone");
    expect(preview(worktree).status).toBe("missing");
    expect(runArtifacts([worktree]).stdout).toContain("None found.");

    addScratchpad(worktree, FIRST);
    block(join(sessions, encodeProjectPath(worktree)));
    const report = preview(worktree);
    expect(report.status).toBe("unreadable");
    expect(report.reason).toContain("EACCES");
    expect(runArtifacts([worktree]).stdout).toContain("Leftover files are unknown");
  });

  test("reports an unknown size when contents cannot be read", () => {
    const worktree = join(root, "gone");
    const path = addScratchpad(worktree, FIRST, 64 * 1024);
    mkdirSync(join(path, "private"));
    block(join(path, "private"));
    addScratchpad(worktree, SECOND, 64 * 1024);
    const report = preview(worktree);
    expect(report.candidates[0]).toEqual({
      sessionId: FIRST,
      path,
      apparentKb: null,
      privateKb: null,
      reason: "size could not be measured",
    });
    expect(report.candidates[1].apparentKb).toBeGreaterThanOrEqual(64);
    expect(runArtifacts([worktree]).stdout).toContain(`unknown\tunknown\t${path}`);
  });

  test("rejects invalid arguments without creating a worktree", () => {
    const repo = makeRepo();
    try {
      for (const args of [[], ["--json"], ["lane"], ["/a", "/b"], ["/a", "--delete"]]) {
        const result = runArtifacts(args, repo.dir);
        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
      }
      expect(repo.git("worktree", "list").trim().split("\n")).toHaveLength(1);
      expect(repo.git("branch", "--list", "artifacts").trim()).toBe("");
    } finally {
      repo.rm();
    }
  });
});
