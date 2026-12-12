import { expect, type Mock, mock, test } from "bun:test";

import { createMeasuredHostFacts, GiB, HOST_FACTS_TTL_MS } from "../src/sandbox/host-facts.js";

const meminfo = "MemAvailable:   33554432 kB\nSwapTotal: 400 kB\nSwapFree: 300 kB\n";
const storage = { bsize: 4096, bavail: GiB / 4096, files: 100, ffree: 50 };

type HostOverrides = Partial<Parameters<typeof createMeasuredHostFacts>[0]>;

function probes(): {
  platform: string;
  diskPaths: string[];
  readMeminfo: Mock<() => string>;
  loadavg: Mock<() => number[]>;
  statfs: Mock<(path: string) => typeof storage>;
  nowMs: Mock<() => number>;
} {
  return {
    platform: "linux",
    readMeminfo: mock(() => meminfo),
    loadavg: mock(() => [1, 2, 3]),
    statfs: mock((_path: string) => storage),
    diskPaths: ["/fixture"],
    nowMs: mock(() => 0),
  };
}

function unavailable(): never {
  throw new Error("probe unavailable");
}

test("memory gate inputs contain exactly the measured fields and default closed guard", () => {
  expect(createMeasuredHostFacts(probes()).gateInputs()).toEqual({
    hostMemoryAvailableGiB: 32,
    load1: 1,
    swapPct: 25,
    guardBand: "closed",
  });
});

test("a host without swap has zero swap usage", () => {
  const facts = createMeasuredHostFacts({
    ...probes(),
    readMeminfo: (): string => "MemAvailable: 33554432 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n",
  });
  expect(facts.gateInputs()).toEqual({
    hostMemoryAvailableGiB: 32,
    load1: 1,
    swapPct: 0,
    guardBand: "closed",
  });
});

test("disk gate inputs contain only the independent minima over distinct paths", () => {
  const statfs = mock((path: string) =>
    path === "/small" ? { ...storage, bavail: storage.bavail / 2 } : { ...storage, ffree: 25 },
  );
  const facts = createMeasuredHostFacts({
    ...probes(),
    statfs,
    diskPaths: ["/small", "/many", "/small"],
  });
  expect(facts.hostGateFacts()).toEqual({ freeDiskGiB: 0.5, freeInodesPct: 25 });
  expect(statfs.mock.calls).toEqual([["/small"], ["/many"]]);
});

test("the offer and both gates share a host sample until the 2-second TTL expires", () => {
  const probe = probes();
  let now = 0;
  let load = 1;
  probe.loadavg.mockImplementation(() => [load]);
  const facts = createMeasuredHostFacts({ ...probe, nowMs: (): number => now });
  expect(facts.hostReport().host.load1).toBe(1);
  load = 3;
  now = HOST_FACTS_TTL_MS - 1;
  expect(facts.hostReport().host.load1).toBe(1);
  expect(facts.gateInputs()).toMatchObject({ load1: 1 });
  expect(facts.hostGateFacts()).toEqual({ freeDiskGiB: 1, freeInodesPct: 50 });
  expect(probe.readMeminfo).toHaveBeenCalledTimes(1);
  expect(probe.loadavg).toHaveBeenCalledTimes(1);
  expect(probe.statfs).toHaveBeenCalledTimes(1);
  now = HOST_FACTS_TTL_MS;
  expect(facts.gateInputs()).toMatchObject({ load1: 3 });
  expect(probe.readMeminfo).toHaveBeenCalledTimes(2);
  expect(probe.loadavg).toHaveBeenCalledTimes(2);
  expect(probe.statfs).toHaveBeenCalledTimes(2);
});

// Kills: clock-backwards
test("a backward clock step refreshes the cached host sample", () => {
  const probe = probes();
  probe.nowMs.mockReturnValue(10_000);
  const facts = createMeasuredHostFacts(probe);
  expect(facts.gateInputs()).toMatchObject({
    hostMemoryAvailableGiB: 32,
    load1: 1,
    swapPct: 25,
  });

  probe.nowMs.mockReturnValue(5_000);
  probe.readMeminfo.mockReturnValue(
    "MemAvailable: 16777216 kB\nSwapTotal: 400 kB\nSwapFree: 200 kB\n",
  );
  probe.loadavg.mockReturnValue([3, 2, 1]);
  expect(facts.gateInputs()).toMatchObject({
    hostMemoryAvailableGiB: 16,
    load1: 3,
    swapPct: 50,
  });
  expect(probe.readMeminfo).toHaveBeenCalledTimes(2);
  expect(probe.loadavg).toHaveBeenCalledTimes(2);
  expect(probe.statfs).toHaveBeenCalledTimes(2);
});

test.each([
  ["missing MemAvailable", { readMeminfo: (): string => "SwapTotal: 0 kB\nSwapFree: 0 kB" }, 1],
  [
    "missing SwapFree",
    { readMeminfo: (): string => "MemAvailable: 33554432 kB\nSwapTotal: 0 kB" },
    1,
  ],
  ["unparsable amount", { readMeminfo: (): string => meminfo.replace("33554432", "invalid") }, 1],
  ["negative amount", { readMeminfo: (): string => meminfo.replace("300", "-300") }, 1],
  ["non-finite amount", { readMeminfo: (): string => meminfo.replace("300", "9".repeat(400)) }, 1],
  ["NaN load", { loadavg: (): number[] => [NaN] }, 0],
  ["negative load", { loadavg: (): number[] => [-1] }, 0],
  ["meminfo error", { readMeminfo: unavailable }, 1],
  ["load error", { loadavg: unavailable }, 0],
] satisfies readonly [string, HostOverrides, number][])(
  "unknown memory from %s preserves disk facts",
  (_label, override, fallbackLoad) => {
    const facts = createMeasuredHostFacts({ ...probes(), ...override });
    expect(facts.gateInputs()).toBeUndefined();
    expect(facts.hostGateFacts()).toEqual({ freeDiskGiB: 1, freeInodesPct: 50 });
    expect(facts.hostReport().host).toEqual({
      load1: fallbackLoad,
      swapPct: 100,
      swapTrend: "steady",
      freeDiskGiB: 1,
      freeInodesPct: 50,
    });
  },
);

test.each([
  [
    "a missing path",
    {
      diskPaths: ["/fixture", "/missing"],
      statfs: (path: string): typeof storage => (path === "/fixture" ? storage : unavailable()),
    },
  ],
  ["zero files", { statfs: (): typeof storage => ({ ...storage, files: 0 }) }],
  ["zero paths", { diskPaths: [] }],
  ["negative blocks", { statfs: (): typeof storage => ({ ...storage, bavail: -1 }) }],
  ["non-finite block size", { statfs: (): typeof storage => ({ ...storage, bsize: Infinity }) }],
] satisfies readonly [string, HostOverrides][])(
  "unknown disk from %s preserves memory facts",
  (_label, override) => {
    const facts = createMeasuredHostFacts({ ...probes(), ...override });
    expect(facts.hostGateFacts()).toBeUndefined();
    expect(facts.gateInputs()).toEqual({
      hostMemoryAvailableGiB: 32,
      load1: 1,
      swapPct: 25,
      guardBand: "closed",
    });
    expect(facts.hostReport().host).toEqual({
      load1: 1,
      swapPct: 25,
      swapTrend: "steady",
      freeDiskGiB: 0,
      freeInodesPct: 0,
    });
  },
);

test("darwin leaves both halves unknown without calling the probes, including for offers", () => {
  const probe = probes();
  const facts = createMeasuredHostFacts({ ...probe, platform: "darwin" });
  expect(facts.gateInputs()).toBeUndefined();
  expect(facts.hostGateFacts()).toBeUndefined();
  expect(facts.hostReport()).toMatchObject({
    os: "darwin",
    host: { load1: 0, swapPct: 100, swapTrend: "steady", freeDiskGiB: 0, freeInodesPct: 0 },
    guard: { state: "closed", probes: [] },
  });
  expect(probe.readMeminfo).not.toHaveBeenCalled();
  expect(probe.loadavg).not.toHaveBeenCalled();
  expect(probe.statfs).not.toHaveBeenCalled();
  expect(probe.nowMs).not.toHaveBeenCalled();
});

// Kills: inode-clamp
test("more free inodes than total inodes makes disk facts unknown", () => {
  const probe = probes();
  probe.statfs.mockReturnValue({ ...storage, ffree: storage.files + 1 });
  const facts = createMeasuredHostFacts(probe);
  expect(facts.hostGateFacts()).toBeUndefined();
  expect(facts.hostReport().host.freeInodesPct).toBe(0);
});
