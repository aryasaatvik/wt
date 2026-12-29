// A disposable Blood cache directory, laid out as Blood 0.0.23 writes it.

import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface FakeCache {
  key: string;
  /** v1/ws/<key> */
  slot: string;
  /** v1/ws/<key>/f36 */
  payload: string;
  origin: string;
  lock: string;
}

/** What Blood records about a workspace directory. */
export function originRecord(workspace: string): Record<string, unknown> {
  const stat = lstatSync(workspace, { bigint: true });
  return {
    version: 1,
    kind: 0,
    slot: null,
    physical_path: realpathSync.native(workspace),
    // Blood's record outlives a boot that renumbers the volume.
    file_id: { dev: Number(stat.dev) + 1, low: Number(stat.ino), high: 0 },
    birth: {
      sec: Number(stat.birthtimeNs / 1_000_000_000n),
      nsec: Number(stat.birthtimeNs % 1_000_000_000n),
    },
  };
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, content, { mode: 0o600 });
}

/** Add a populated cache for a live workspace, with the entries Blood shares between checkouts. */
export function addCache(
  root: string,
  workspace: string,
  overrides: Record<string, unknown> = {},
  key = new Bun.CryptoHasher("md5").update(workspace).digest("hex"),
): FakeCache {
  const slot = join(root, "v1", "ws", key);
  const cache = {
    key,
    slot,
    payload: join(slot, "f36"),
    origin: join(slot, "origin"),
    lock: join(root, "v1", "locks", `${key}.lock`),
  };
  write(cache.origin, `${JSON.stringify({ ...originRecord(workspace), ...overrides })}\n`);
  write(cache.lock, "");
  for (const name of ["k2.init.lock", "k2-test.lock", "k2/owner"])
    write(join(cache.payload, name), "");
  write(join(cache.payload, "k2-objects", "ab", "unit.o"), "object\n".repeat(4096));
  write(join(cache.payload, "run", "main"), "binary\n");
  for (const name of ["objs/ab/shared.o", "v1/pkgs/package", "k2-std/std", "plan.key"])
    write(join(root, name), "shared\n");
  return cache;
}
