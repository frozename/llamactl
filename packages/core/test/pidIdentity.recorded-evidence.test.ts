// The bytes in a pid tracking file, pinned at the only reader that interprets
// them. Its three kinds are the whole vocabulary a caller may act on:
// "present" is the only kind that hands out a pid, "absent" is the only kind
// that proves there is no record, and every other shape — malformed digits, an
// empty write, a non-regular file, a path the OS refuses to stat — stays
// "unverified", which keeps the tracking files a caller might still own.
// Hermetic by construction: tmp dirs and literal bytes, no ps, no signals, no
// clocks.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { isValidRecordedPid, readRecordedPidEvidence } from "../src/pidIdentity.js";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "../src/safe-fs.js";
import { makeTempRuntime } from "./helpers.js";

// The largest pid a record may name; anything above it is refused rather than
// read as a pid some other process could be holding.
const PID_CEILING = 2_147_483_647;

describe("isValidRecordedPid", () => {
  test("accepts 1 through the ceiling inclusive", () => {
    for (const pid of [1, 2, 7, 4242, PID_CEILING]) {
      expect(isValidRecordedPid(pid)).toBe(true);
    }
  });

  test("refuses zero, negatives, fractional and non-finite numbers", () => {
    for (const pid of [
      0,
      -1,
      -4242,
      0.5,
      4242.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(isValidRecordedPid(pid)).toBe(false);
    }
  });

  test("refuses every number above the ceiling", () => {
    for (const pid of [PID_CEILING + 1, 4_294_967_295, 4_294_967_296, Number.MAX_SAFE_INTEGER]) {
      expect(isValidRecordedPid(pid)).toBe(false);
    }
  });
});

describe("readRecordedPidEvidence", () => {
  let temp: ReturnType<typeof makeTempRuntime>;

  beforeEach(() => {
    temp = makeTempRuntime();
    mkdirSync(temp.runtimeDir, { recursive: true });
  });

  afterEach(() => {
    temp.cleanup();
  });

  const writeRecord = (name: string, bytes: string | Buffer): string => {
    const path = join(temp.runtimeDir, name);
    writeFileSync(path, bytes);
    return path;
  };

  test("absent only for a path with no entry", () => {
    expect(readRecordedPidEvidence(join(temp.runtimeDir, "llama-server.pid"))).toEqual({
      kind: "absent",
    });
    // A record whose directory was reaped is absence too: there is nothing
    // left that a caller could still own.
    expect(
      readRecordedPidEvidence(join(temp.runtimeDir, "workloads", "ghost", "llama-server.pid")),
    ).toEqual({ kind: "absent" });
  });

  test("present for both record shapes the writers produce", () => {
    // `startServer` writes "<pid>\n" while `rpcServer` writes a bare "<pid>";
    // surrounding whitespace is never part of the evidence.
    for (const raw of ["4242", "4242\n", "\n4242", "  4242  ", "\t4242\r\n"]) {
      expect(readRecordedPidEvidence(writeRecord("server.pid", raw))).toEqual({
        kind: "present",
        pid: 4242,
      });
    }
    expect(readRecordedPidEvidence(writeRecord("low.pid", "1"))).toEqual({
      kind: "present",
      pid: 1,
    });
    expect(readRecordedPidEvidence(writeRecord("high.pid", "2147483647"))).toEqual({
      kind: "present",
      pid: PID_CEILING,
    });
  });

  test("an empty or whitespace-only record is unverified, never absent", () => {
    // A pid file truncated mid-write still exists on disk. It is not evidence
    // that nothing was ever recorded, so the reader refuses it and leaves the
    // file where it is instead of reporting an absent record.
    for (const raw of ["", "\n", "   ", "\r\n"]) {
      const path = writeRecord("server.pid", raw);
      expect(readRecordedPidEvidence(path)).toEqual({ kind: "unverified" });
      expect(existsSync(path)).toBe(true);
    }
  });

  test("only ASCII decimal digits are read as a pid", () => {
    // Most of these have a numeric value to `Number()` and all of them would
    // gain one under a looser parser: leading zeros, a sign, an exponent, a hex
    // or floating-point spelling, trailing text, a second token and non-ASCII
    // digits are all refused. The digit guard, not the range check, is what
    // turns "007" into 7-and-no-record instead of pid 7.
    for (const raw of [
      "0",
      "007",
      "0004242",
      "-4242",
      "+4242",
      "1e3",
      "0x10",
      "4242.0",
      ".4242",
      "4242abc",
      "abc4242",
      "abc",
      "null",
      "true",
      "NaN",
      "Infinity",
      "-Infinity",
      "4242 8888",
      "4242\n8888",
      "١٢٣٤",
    ]) {
      expect(readRecordedPidEvidence(writeRecord("server.pid", raw))).toEqual({
        kind: "unverified",
      });
    }
    // 0xff is not valid UTF-8, so the bytes decode to a replacement character
    // rather than to a pid: a garbled record stays unverifiable.
    expect(readRecordedPidEvidence(writeRecord("server.pid", Buffer.from([0xff, 0x34])))).toEqual({
      kind: "unverified",
    });
  });

  test("the ceiling bounds record bytes, not just parsed numbers", () => {
    expect(readRecordedPidEvidence(writeRecord("edge.pid", "2147483647"))).toEqual({
      kind: "present",
      pid: PID_CEILING,
    });
    for (const raw of ["2147483648", "99999999999999999999", "18446744073709551617"]) {
      expect(readRecordedPidEvidence(writeRecord("edge.pid", raw))).toEqual({
        kind: "unverified",
      });
    }
  });

  test("only the file at that exact path counts as evidence", () => {
    const target = writeRecord("real.pid", "4242\n");
    const dir = join(temp.runtimeDir, "server.pid");
    mkdirSync(dir);
    expect(readRecordedPidEvidence(dir)).toEqual({ kind: "unverified" });
    // Identity is pinned to the record at the path the caller was handed, so a
    // link is refused even when it points at a good record.
    const alias = join(temp.runtimeDir, "alias.pid");
    symlinkSync(target, alias);
    expect(readRecordedPidEvidence(alias)).toEqual({ kind: "unverified" });
    const broken = join(temp.runtimeDir, "broken.pid");
    symlinkSync(join(temp.runtimeDir, "nothing-here"), broken);
    expect(readRecordedPidEvidence(broken)).toEqual({ kind: "unverified" });
    // The target keeps being evidence: the links beside it change nothing.
    expect(readRecordedPidEvidence(target)).toEqual({ kind: "present", pid: 4242 });
  });

  test("a path the OS refuses to read is unverified, never absent", () => {
    const file = writeRecord("server.pid", "4242\n");
    // ENOTDIR: the answer is "I cannot tell", which must not be read as "no
    // record exists" — that would let a caller reap a workload it cannot see.
    expect(readRecordedPidEvidence(join(file, "child.pid"))).toEqual({ kind: "unverified" });
    // An argument the OS will not even accept fails the same way.
    expect(readRecordedPidEvidence(join(temp.runtimeDir, "\u0000.pid"))).toEqual({
      kind: "unverified",
    });
  });
});
