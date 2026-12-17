// #806 batch 136: scope tombstones and pending records are launch-ownership
// handoffs, so replacing one must be atomic and must never write through a
// pre-existing symlink. These RED pins use plain temp-dir files only.

import { afterAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  readScopePending,
  scopeStopNames,
  writeScopePending,
  writeScopeStop,
} from "../../src/engines/scope.js";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "../../src/safe-fs.js";

const UNIT_A = "llamactl-engine-gufo-0123456789ab.scope";
const UNIT_B = "llamactl-engine-gufo-111111111111.scope";
const LLAMA_STEM = "llama-server";
const HOST_STEM = "modelhost";

const root = mkdtempSync(join(tmpdir(), "llamactl-scope-record-atomic-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function dirFor(name: string): string {
  const dir = join(root, name);
  mkdirSync(dir);
  return dir;
}

describe("scope record atomic replacement", () => {
  test("replacing a stop tombstone installs a new inode and the new unit", () => {
    const dir = dirFor("stop-replace");
    const record = join(dir, `${LLAMA_STEM}.scope-stop`);

    writeScopeStop(dir, LLAMA_STEM, UNIT_A);
    const ino0 = statSync(record).ino;
    writeScopeStop(dir, LLAMA_STEM, UNIT_B);

    expect(statSync(record).ino).not.toBe(ino0);
    expect(scopeStopNames(dir, LLAMA_STEM, UNIT_B)).toBe(true);
    expect(scopeStopNames(dir, LLAMA_STEM, UNIT_A)).toBe(false);
  });

  test("replacing a pending record installs a new inode and the new owner", () => {
    const dir = dirFor("pending-replace");
    const record = join(dir, `${HOST_STEM}.scope-pending`);

    writeScopePending(dir, HOST_STEM, 1111, UNIT_A);
    const ino0 = statSync(record).ino;
    writeScopePending(dir, HOST_STEM, 2222, UNIT_B);

    expect(statSync(record).ino).not.toBe(ino0);
    expect(readScopePending(dir, HOST_STEM)).toEqual({ pid: 2222, scopeUnit: UNIT_B });
  });

  test("a stop tombstone symlink is replaced rather than followed", () => {
    const dir = dirFor("stop-symlink");
    const outside = join(root, "outside-stop.txt");
    const record = join(dir, `${LLAMA_STEM}.scope-stop`);
    writeFileSync(outside, "SENTINEL");
    symlinkSync(outside, record);

    writeScopeStop(dir, LLAMA_STEM, UNIT_A);

    expect(readFileSync(outside, "utf8")).toBe("SENTINEL");
    expect(lstatSync(record).isSymbolicLink()).toBe(false);
    expect(scopeStopNames(dir, LLAMA_STEM, UNIT_A)).toBe(true);
  });

  test("a pending record symlink is replaced rather than followed", () => {
    const dir = dirFor("pending-symlink");
    const outside = join(root, "outside-pending.txt");
    const record = join(dir, `${LLAMA_STEM}.scope-pending`);
    writeFileSync(outside, "SENTINEL");
    symlinkSync(outside, record);

    writeScopePending(dir, LLAMA_STEM, 4242, UNIT_A);

    expect(readFileSync(outside, "utf8")).toBe("SENTINEL");
    expect(lstatSync(record).isSymbolicLink()).toBe(false);
    expect(readScopePending(dir, LLAMA_STEM)).toEqual({ pid: 4242, scopeUnit: UNIT_A });
  });

  test("replacement leaves only the expected record in each case directory", () => {
    const cases: readonly { dir: string; entries: readonly string[] }[] = [
      { dir: join(root, "stop-replace"), entries: [`${LLAMA_STEM}.scope-stop`] },
      { dir: join(root, "pending-replace"), entries: [`${HOST_STEM}.scope-pending`] },
      { dir: join(root, "stop-symlink"), entries: [`${LLAMA_STEM}.scope-stop`] },
      { dir: join(root, "pending-symlink"), entries: [`${LLAMA_STEM}.scope-pending`] },
    ];

    for (const entry of cases) {
      const names = readdirSync(entry.dir);
      expect(names.filter((name) => name.includes(".tmp"))).toEqual([]);
      expect([...names].sort()).toEqual([...entry.entries].sort());
    }
  });

  test("a failed rename removes the temp file and rethrows", () => {
    const stopDir = dirFor("stop-rename-fails");
    mkdirSync(join(stopDir, `${LLAMA_STEM}.scope-stop`));
    expect(() => {
      writeScopeStop(stopDir, LLAMA_STEM, UNIT_A);
    }).toThrow();
    expect(readdirSync(stopDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(stopDir)).toEqual([`${LLAMA_STEM}.scope-stop`]);

    const pendingDir = dirFor("pending-rename-fails");
    mkdirSync(join(pendingDir, `${HOST_STEM}.scope-pending`));
    expect(() => {
      writeScopePending(pendingDir, HOST_STEM, 4242, UNIT_A);
    }).toThrow();
    expect(readdirSync(pendingDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
    expect(readdirSync(pendingDir)).toEqual([`${HOST_STEM}.scope-pending`]);
  });

  test("writers do not create a missing directory", () => {
    const absentStopRoot = join(root, "absent-stop");
    const absentStop = join(absentStopRoot, "deeper");
    expect(() => {
      writeScopeStop(absentStop, LLAMA_STEM, UNIT_A);
    }).toThrow();
    expect(existsSync(absentStopRoot)).toBe(false);

    const absentPendingRoot = join(root, "absent-pending");
    const absentPending = join(absentPendingRoot, "deeper");
    expect(() => {
      writeScopePending(absentPending, LLAMA_STEM, 4242, UNIT_A);
    }).toThrow();
    expect(existsSync(absentPendingRoot)).toBe(false);
  });
});
