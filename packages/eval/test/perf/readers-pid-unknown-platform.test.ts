// RED pins for #521: an unknown or invalid engine PID produces the
// platform's own missing-reader reason. macOS must name proc_pid_rusage
// rather than Linux-only VmHWM; unsupported platforms keep their no-reader
// reasons even when the pid is missing or invalid.

import { describe, expect, test } from "bun:test";

import type { PerfSuiteReaders } from "../../src/perf/runner.js";

import * as evalIndex from "../../src/index.js";

type ProcPidRusage = (pid: number, flavor: number, buffer: Uint8Array) => number | Promise<number>;

type CreatePerfHostReaders = (opts: {
  pid: number | null | (() => number | null);
  platform: NodeJS.Platform;
  readFile: (path: string) => Promise<string>;
  procPidRusage?: ProcPidRusage;
}) => { readers: PerfSuiteReaders; reasons: { io?: string; peakRss?: string } };

function hostReaders(): CreatePerfHostReaders {
  const fn = (evalIndex as Record<string, unknown>)["createPerfHostReaders"];
  expect(typeof fn).toBe("function");
  return fn as CreatePerfHostReaders;
}

const DARWIN =
  "engine PID unknown; proc_pid_rusage I/O and lifetime peak-footprint counters need the engine process id";
const LINUX = "engine PID unknown; per-process I/O and VmHWM counters need the engine process id";
const ioOther = (platform: string): string =>
  `per-process disk I/O counters are read from /proc/<pid>/io on Linux and proc_pid_rusage on macOS; no I/O reader on ${platform}`;
const rssOther = (platform: string): string =>
  `VmHWM (/proc/<pid>/status) is Linux-only; no peak-RSS reader on ${platform}`;

interface RusageCall {
  pid: number;
  flavor: number;
  byteLength: number;
}

function recordingRusage(): { procPidRusage: ProcPidRusage; calls: RusageCall[] } {
  const calls: RusageCall[] = [];
  const procPidRusage: ProcPidRusage = (pid, flavor, buffer) => {
    calls.push({ pid, flavor, byteLength: buffer.byteLength });
    return 0;
  };
  return { procPidRusage, calls };
}

function readersFor(
  platform: NodeJS.Platform,
  pid: number | null | (() => number | null),
): {
  readers: PerfSuiteReaders;
  reasons: { io?: string; peakRss?: string };
  calls: RusageCall[];
} {
  const fake = recordingRusage();
  const { readers, reasons } = hostReaders()({
    pid,
    platform,
    readFile: () => Promise.resolve(""),
    procPidRusage: fake.procPidRusage,
  });
  return { readers, reasons, calls: fake.calls };
}

function expectDarwinUnknownPid(result: ReturnType<typeof readersFor>): void {
  expect(result.reasons.io).toBe(DARWIN);
  expect(result.reasons.peakRss).toBe(DARWIN);
  expect(result.reasons.io).not.toContain("VmHWM");
  expect(result.reasons.peakRss).not.toContain("VmHWM");
  expect(result.readers.io).toBeUndefined();
  expect(result.readers.peakRss).toBeUndefined();
  expect(result.calls).toEqual([]);
}

describe("#521 createPerfHostReaders unknown-pid platform reasons", () => {
  test("R1 darwin null pid names proc_pid_rusage rather than VmHWM", () => {
    expectDarwinUnknownPid(readersFor("darwin", null));
  });

  for (const pid of [0, -1, 1.5]) {
    test(`R2 darwin invalid pid ${String(pid)} names proc_pid_rusage rather than VmHWM`, () => {
      expectDarwinUnknownPid(readersFor("darwin", pid));
    });
  }

  test("R3 win32 null pid keeps the platform no-reader reasons", () => {
    const result = readersFor("win32", null);

    expect(result.reasons).toEqual({ io: ioOther("win32"), peakRss: rssOther("win32") });
    expect(result.readers).toEqual({});
    expect(result.calls).toEqual([]);
  });

  test("R4 freebsd invalid pid keeps the platform no-reader reasons", () => {
    const result = readersFor("freebsd", 0);

    expect(result.reasons).toEqual({ io: ioOther("freebsd"), peakRss: rssOther("freebsd") });
    expect(result.readers).toEqual({});
    expect(result.calls).toEqual([]);
  });

  test("G1 guard: linux null pid keeps the VmHWM engine-PID reason byte-for-byte", () => {
    const result = readersFor("linux", null);

    expect(result.reasons.io).toBe(LINUX);
    expect(result.reasons.peakRss).toBe(LINUX);
    expect(result.readers).toEqual({});
    expect(result.calls).toEqual([]);
  });

  test("G2 guard: win32 valid pid keeps the platform no-reader reasons", () => {
    const result = readersFor("win32", 4242);

    expect(result.reasons).toEqual({ io: ioOther("win32"), peakRss: rssOther("win32") });
    expect(result.readers).toEqual({});
    expect(result.calls).toEqual([]);
  });

  test("G3 guard: a darwin pid getter is never treated as an unknown pid", () => {
    const result = readersFor("darwin", () => null);

    expect(typeof result.readers.io).toBe("function");
    expect(typeof result.readers.peakRss).toBe("function");
    expect(result.reasons.io).toBeUndefined();
    expect(result.reasons.peakRss).toBeUndefined();
    expect(result.calls).toEqual([]);
  });
});
