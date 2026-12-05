import { projectManagedCapacity } from "@llamactl/core/resources/managed-capacity";
import { expect, test } from "bun:test";

import {
  type LocalManagedCapacityDeps,
  readLocalManagedCapacity,
} from "../../src/residency/local-managed-capacity.js";

const GiB = 1024 ** 3;
const NOW = 100_000;
const PSI =
  "some avg10=0.00 avg60=0.00 avg300=0.00 total=42\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=18\n";
const PROC_MEMINFO =
  "MemTotal: 67108864 kB\nMemAvailable: 58720256 kB\nSwapTotal: 4194304 kB\nSwapFree: 4194304 kB\n";
const MOUNT = "36 25 0:32 / /sys/fs/cgroup rw,nosuid,nodev,noexec,relatime - cgroup2 cgroup rw\n";
const CGROUP = "/sys/fs/cgroup";
const MACBOOK_VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                  1812820.
Pages active:                                 900000.
Pages inactive:                               677719.
Pages speculative:                                 185.
Pages throttled:                                     0.
Pages wired down:                               400000.
Pages purgeable:                                   785.
"Translation faults":                     100000000.
Pages copy-on-write:                       10000000.
Pages zero filled:                         20000000.
Pages reactivated:                         30000000.
Pages purged:                                400000.
File-backed pages:                          575187.
Anonymous pages:                            900000.
Pages stored in compressor:                 800000.
Pages occupied by compressor:               700000.
Decompressions:                           1000000.
Compressions:                             2000000.
Pageins:                                  3000000.
Pageouts:                                     4000.
Swapins:                                        19.
Swapouts:                                       27.
`;
const DARWIN_FREE_BYTES = 1_812_820 * 16_384;
const DARWIN_RECLAIMABLE_BYTES = 2_388_977 * 16_384;

function darwinFixture(
  vmStat: string,
  darwinAvailability?: "free" | "reclaimable",
): LocalManagedCapacityDeps {
  const outputs: Record<string, string> = {
    "hw.memsize": String(64 * GiB),
    "kern.memorystatus_vm_pressure_level": "1\n",
    "vm.swapusage": "total = 1024.00M  used = 0.00M  free = 1024.00M  (encrypted)\n",
    vm_stat: vmStat,
  };
  return {
    platform: "darwin",
    nowMs: () => NOW,
    ...(darwinAvailability === undefined ? {} : { darwinAvailability }),
    exec: (_file, args) => outputs[args.at(-1) ?? "vm_stat"] ?? "",
  };
}

function expectDarwinBreakdown(
  sample: ReturnType<typeof readLocalManagedCapacity>,
  expected: {
    mode: "free" | "reclaimable";
    complete: boolean;
    pageSizeBytes: number | null;
    observedPages: {
      free: number | null;
      speculative: number | null;
      purgeable: number | null;
      inactive: number | null;
      fileBacked: number | null;
    };
    countedPages: {
      free: number | null;
      speculative: number | null;
      purgeable: number | null;
      fileBackedInactive: number | null;
    };
  },
): void {
  expect(sample.darwinAvailability).toEqual(expected);
}

function linuxFixture(overrides: Record<string, string> = {}): LocalManagedCapacityDeps {
  const files: Record<string, string> = {
    "/proc/meminfo": PROC_MEMINFO,
    "/proc/pressure/memory": PSI,
    "/proc/self/mountinfo": MOUNT,
    "/proc/self/cgroup": "0::/\n",
    [`${CGROUP}/cgroup.controllers`]: "cpuset cpu io memory hugetlb pids\n",
    ...overrides,
  };
  return {
    platform: "linux",
    nowMs: () => NOW,
    readFile: (path): string => {
      const value = files[path];
      if (value === undefined)
        throw Object.assign(new Error("missing fixture"), { code: "ENOENT" });
      return value;
    },
    exec: (): never => {
      throw new Error("Linux measurements must come from procfs and cgroupfs");
    },
  };
}

test("Linux managed swap proof reads exact page counters for the requested observation", () => {
  const fixture = linuxFixture({ "/proc/vmstat": "nr_free_pages 193\npswpin 2\npswpout 37\n" });
  expect(readLocalManagedCapacity(fixture).swapIo).toBeUndefined();
  expect(
    readLocalManagedCapacity({ ...fixture, includeSwapIo: true, monotonicMs: () => 12.5 }).swapIo,
  ).toEqual({ monotonicAtMs: 12.5, inPages: 2, outPages: 37 });
});

test.each([
  "pswpin 1\n",
  "pswpin 1\npswpout 2\npswpout 2\n",
  "pswpin 1\npswpout 2\npswpout invalid\n",
  "pswpin 1\npswpout 2\npswpout\n",
  "pswpin 9007199254740992\npswpout 2\n",
])("Linux managed swap proof leaves invalid vmstat evidence unavailable (%j)", (vmstat) => {
  const fixture = linuxFixture({ "/proc/vmstat": vmstat });
  expect(readLocalManagedCapacity({ ...fixture, includeSwapIo: true }).swapIo).toBeUndefined();
});

test("a finite configured budget cannot override fresh physical capacity or host reserve", () => {
  const sample = readLocalManagedCapacity(linuxFixture());
  expect(sample).toMatchObject({
    source: "linux-procfs",
    physicalBytes: 64 * GiB,
    availableBytes: 56 * GiB,
    pressure: "normal",
    swapUsedBytes: 0,
    scope: { kind: "host-physical" },
  });
  expect(projectManagedCapacity(sample, { nowMs: NOW, configuredBudgetGiB: 96 })).toMatchObject({
    ok: true,
    ledgerCeilingGiB: 48,
    launchHeadroomGiB: 40,
    budgetGiB: 40,
    hostReserveGiB: 16,
  });
  expect(
    projectManagedCapacity(sample, {
      nowMs: NOW,
      safetyMarginRatio: 1,
      hostReserveGiB: 18,
      configuredBudgetGiB: 37,
    }),
  ).toMatchObject({ ok: true, ledgerCeilingGiB: 37, launchHeadroomGiB: 38, budgetGiB: 37 });
});

test("Linux bounds physical and current launch bytes by every visible finite memory ancestor", () => {
  const parent = `${CGROUP}/parent`;
  const child = `${parent}/child`;
  const sample = readLocalManagedCapacity(
    linuxFixture({
      "/proc/self/cgroup": "0::/parent/child\n",
      [`${parent}/memory.max`]: String(12 * GiB),
      [`${parent}/memory.high`]: String(8 * GiB),
      [`${parent}/memory.current`]: String(5 * GiB),
      [`${parent}/memory.pressure`]: PSI,
      [`${child}/memory.max`]: String(16 * GiB),
      [`${child}/memory.high`]: "max",
      [`${child}/memory.current`]: String(3 * GiB),
      [`${child}/memory.pressure`]: PSI,
    }),
  );
  expect(sample).toMatchObject({
    physicalBytes: 64 * GiB,
    scope: { kind: "cgroup-v2", limitBytes: 12 * GiB, availableBytes: 3 * GiB },
  });
  expect(projectManagedCapacity(sample, { nowMs: NOW, configuredBudgetGiB: 96 })).toMatchObject({
    ok: true,
    ledgerCeilingGiB: 12,
    launchHeadroomGiB: 3,
    budgetGiB: 3,
  });
});

test("Linux honors memory.high even when the cgroup has no finite hard ceiling", () => {
  const leaf = `${CGROUP}/inference`;
  const observation = (high: string): ReturnType<typeof readLocalManagedCapacity> =>
    readLocalManagedCapacity(
      linuxFixture({
        "/proc/self/cgroup": "0::/inference\n",
        [`${leaf}/memory.max`]: "max",
        [`${leaf}/memory.high`]: high,
        [`${leaf}/memory.current`]: String(5 * GiB),
        [`${leaf}/memory.pressure`]: PSI,
      }),
    );
  const sample = observation(String(8 * GiB));
  expect(sample.scope).toEqual({ kind: "cgroup-v2", limitBytes: null, availableBytes: 3 * GiB });
  expect(projectManagedCapacity(sample, { nowMs: NOW, configuredBudgetGiB: 24 })).toMatchObject({
    ok: true,
    ledgerCeilingGiB: 24,
    launchHeadroomGiB: 3,
  });
  expect(projectManagedCapacity(observation(String(4 * GiB)), { nowMs: NOW })).toEqual({
    ok: false,
    reason: "NoMemoryHeadroom",
  });
  expect(projectManagedCapacity(observation("invalid"), { nowMs: NOW })).toEqual({
    ok: false,
    reason: "CapacityScopeUnknown",
  });
});

test("Linux does not fall back to host capacity when an ancestor or the real root cannot be proven", () => {
  const samples = [
    linuxFixture({ [`${CGROUP}/memory.max`]: "max\n" }),
    linuxFixture({ "/proc/self/cgroup": "0::/parent/child\n" }),
    linuxFixture({ "/proc/self/cgroup": "2:memory:/legacy\n" }),
    linuxFixture({ "/proc/self/mountinfo": MOUNT.replace(" / /sys/", " /container /sys/") }),
  ];
  for (const deps of samples) {
    const sample = readLocalManagedCapacity(deps);
    expect(sample.scope).toEqual({ kind: "unknown" });
    expect(projectManagedCapacity(sample, { nowMs: NOW, configuredBudgetGiB: 6 })).toEqual({
      ok: false,
      reason: "CapacityScopeUnknown",
    });
  }
});

test("a finite override cannot convert stale, future, unknown or contradictory observations into a budget", () => {
  const baseline = readLocalManagedCapacity(linuxFixture());
  const options = { nowMs: NOW, configuredBudgetGiB: 20 };
  expect(projectManagedCapacity(undefined, options)).toEqual({
    ok: false,
    reason: "CapacityUnknown",
  });
  expect(projectManagedCapacity({ ...baseline, observedAtMs: NOW - 30_001 }, options)).toEqual({
    ok: false,
    reason: "StaleCapacity",
  });
  expect(projectManagedCapacity({ ...baseline, observedAtMs: NOW + 1 }, options)).toEqual({
    ok: false,
    reason: "InvalidCapacity",
  });
  const noPhysical = readLocalManagedCapacity(
    linuxFixture({ "/proc/meminfo": PROC_MEMINFO.replace("MemTotal:", "Unknown:") }),
  );
  expect(projectManagedCapacity(noPhysical, options)).toEqual({
    ok: false,
    reason: "CapacityUnknown",
  });
  expect(projectManagedCapacity({ ...baseline, availableBytes: 65 * GiB }, options)).toEqual({
    ok: false,
    reason: "InvalidCapacity",
  });
  expect(projectManagedCapacity(baseline, { ...options, hostReserveGiB: 56 })).toEqual({
    ok: false,
    reason: "NoMemoryHeadroom",
  });
});

test("Linux missing pressure or swap is distinct from known normal pressure or zero swap", () => {
  const capacity = (overrides: Record<string, string>): ReturnType<typeof projectManagedCapacity> =>
    projectManagedCapacity(readLocalManagedCapacity(linuxFixture(overrides)), { nowMs: NOW });
  expect(capacity({ "/proc/pressure/memory": "" })).toEqual({
    ok: false,
    reason: "PressureUnknown",
  });
  expect(
    capacity({ "/proc/pressure/memory": PSI.replace("some avg10=0.00", "some avg10=0.01") }),
  ).toEqual({
    ok: false,
    reason: "MemoryPressure",
  });
  expect(capacity({ "/proc/meminfo": PROC_MEMINFO.replace("SwapFree:", "Unknown:") })).toEqual({
    ok: false,
    reason: "SwapUnknown",
  });
  const swap = readLocalManagedCapacity(
    linuxFixture({
      "/proc/meminfo": PROC_MEMINFO.replace("SwapFree: 4194304", "SwapFree: 3145728"),
    }),
  );
  expect(swap.swapUsedBytes).toBe(GiB);
  expect(projectManagedCapacity(swap, { nowMs: NOW })).toEqual({ ok: false, reason: "SwapUsed" });
  expect(projectManagedCapacity(swap, { nowMs: NOW, maxSwapUsedGiB: 1 })).toMatchObject({
    ok: true,
    budgetGiB: 40,
  });
});

test("Darwin uses exact page units and pressure flags without assuming swap or reclaimable bytes", () => {
  const outputs: Record<string, string> = {
    "hw.memsize": String(32 * GiB),
    "kern.memorystatus_vm_pressure_level": "1\n",
    "vm.swapusage": "total = 1024.00M  used = 0.00M  free = 1024.00M  (encrypted)\n",
    vm_stat:
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1048576.\nPages inactive: 524288.\n",
  };
  const deps: LocalManagedCapacityDeps = {
    platform: "darwin",
    nowMs: () => NOW,
    readFile: () => {
      throw new Error("Darwin measurements must come from the kernel utilities");
    },
    exec: (_file, args) => outputs[args.at(-1) ?? "vm_stat"] ?? "",
  };
  const sample = readLocalManagedCapacity(deps);
  expect(sample).toMatchObject({
    physicalBytes: 32 * GiB,
    availableBytes: 16 * GiB,
    pressure: "normal",
    swapUsedBytes: 0,
    source: "darwin-vm",
    scope: { kind: "host-physical" },
  });
  expect(projectManagedCapacity(sample, { nowMs: NOW })).toMatchObject({ ok: true, budgetGiB: 8 });
  outputs["kern.memorystatus_vm_pressure_level"] = "0";
  expect(readLocalManagedCapacity(deps).pressure).toBeNull();
  outputs["kern.memorystatus_vm_pressure_level"] = "4";
  expect(readLocalManagedCapacity(deps).pressure).toBe("critical");
  outputs["vm.swapusage"] = "not supported";
  expect(readLocalManagedCapacity(deps).swapUsedBytes).toBeNull();
  outputs["vm_stat"] = "Pages free: 1048576.\n";
  expect(readLocalManagedCapacity(deps).availableBytes).toBeNull();
});

test("Darwin availability defaults to free-only and reports the exact page evidence", () => {
  for (const deps of [darwinFixture(MACBOOK_VM_STAT), darwinFixture(MACBOOK_VM_STAT, "free")]) {
    const sample = readLocalManagedCapacity(deps);
    expect(sample.availableBytes).toBe(DARWIN_FREE_BYTES);
    expectDarwinBreakdown(sample, {
      mode: "free",
      complete: true,
      pageSizeBytes: 16_384,
      observedPages: {
        free: 1_812_820,
        speculative: 185,
        purgeable: 785,
        inactive: 677_719,
        fileBacked: 575_187,
      },
      countedPages: {
        free: 1_812_820,
        speculative: null,
        purgeable: null,
        fileBackedInactive: null,
      },
    });
    expect(projectManagedCapacity(sample, { nowMs: NOW })).toMatchObject({ ok: true });
  }
});

test("Darwin reclaimable availability counts only free, speculative, purgeable and file-backed inactive pages", () => {
  const sample = readLocalManagedCapacity(darwinFixture(MACBOOK_VM_STAT, "reclaimable"));
  expect(sample.availableBytes).toBe(DARWIN_RECLAIMABLE_BYTES);
  expectDarwinBreakdown(sample, {
    mode: "reclaimable",
    complete: true,
    pageSizeBytes: 16_384,
    observedPages: {
      free: 1_812_820,
      speculative: 185,
      purgeable: 785,
      inactive: 677_719,
      fileBacked: 575_187,
    },
    countedPages: {
      free: 1_812_820,
      speculative: 185,
      purgeable: 785,
      fileBackedInactive: 575_187,
    },
  });
});

test.each(["Pages speculative:", "Pages purgeable:", "Pages inactive:", "File-backed pages:"])(
  "Darwin reclaimable availability falls back to free-only when %s is missing",
  (label) => {
    const incomplete = MACBOOK_VM_STAT.split("\n")
      .filter((line) => !line.startsWith(label))
      .join("\n");
    const sample = readLocalManagedCapacity(darwinFixture(incomplete, "reclaimable"));
    expect(sample.availableBytes).toBe(DARWIN_FREE_BYTES);
    const observed: {
      free: number | null;
      speculative: number | null;
      purgeable: number | null;
      inactive: number | null;
      fileBacked: number | null;
    } = {
      free: 1_812_820,
      speculative: 185,
      purgeable: 785,
      inactive: 677_719,
      fileBacked: 575_187,
    };
    const missing = {
      "Pages speculative:": "speculative",
      "Pages purgeable:": "purgeable",
      "Pages inactive:": "inactive",
      "File-backed pages:": "fileBacked",
    }[label] as keyof typeof observed;
    observed[missing] = null;
    expectDarwinBreakdown(sample, {
      mode: "reclaimable",
      complete: false,
      pageSizeBytes: 16_384,
      observedPages: observed,
      countedPages: {
        free: 1_812_820,
        speculative: null,
        purgeable: null,
        fileBackedInactive: null,
      },
    });
  },
);

test("Darwin availability never guesses missing free pages or the page size", () => {
  const withoutFree = MACBOOK_VM_STAT.split("\n")
    .filter((line) => !line.startsWith("Pages free:"))
    .join("\n");
  const withoutPageSize = MACBOOK_VM_STAT.split("\n").slice(1).join("\n");
  for (const vmStat of [withoutFree, withoutPageSize]) {
    for (const mode of ["free", "reclaimable"] as const) {
      const sample = readLocalManagedCapacity(darwinFixture(vmStat, mode));
      expect(sample.availableBytes).toBeNull();
      expect(sample.darwinAvailability?.complete).toBe(false);
      expect(sample.darwinAvailability?.countedPages.free).toBeNull();
    }
  }
});

test("Darwin free availability does not require reclaimable-only fields", () => {
  const freeOnly = MACBOOK_VM_STAT.split("\n")
    .filter(
      (line) =>
        !line.startsWith("Pages speculative:") &&
        !line.startsWith("Pages purgeable:") &&
        !line.startsWith("Pages inactive:") &&
        !line.startsWith("File-backed pages:"),
    )
    .join("\n");
  const sample = readLocalManagedCapacity(darwinFixture(freeOnly, "free"));
  expect(sample.availableBytes).toBe(DARWIN_FREE_BYTES);
  expect(sample.darwinAvailability?.complete).toBe(true);
  expect(sample.darwinAvailability?.countedPages).toEqual({
    free: 1_812_820,
    speculative: null,
    purgeable: null,
    fileBackedInactive: null,
  });
});

test("Darwin quiet proof uses raw occupied bytes and boot-bound vm_stat counters", () => {
  const bootSessionId = "01234567-89ab-cdef-0123-456789abcdef";
  const xswUsage = Buffer.alloc(32);
  xswUsage.writeBigUInt64LE(BigInt(4 * GiB), 0);
  xswUsage.writeBigUInt64LE(BigInt(GiB - 1), 8);
  xswUsage.writeBigUInt64LE(BigInt(3 * GiB + 1), 16);
  xswUsage.writeUInt32LE(16_384, 24);
  const output: Record<string, string> = {
    "hw.memsize": String(32 * GiB),
    "kern.memorystatus_vm_pressure_level": "1",
    "kern.bootsessionuuid": bootSessionId.toUpperCase(),
    "vm.swapusage": "used = 3072.00M\n",
    vm_stat:
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 1048576.\nSwapins: 19.\nSwapouts: 27.\n",
  };
  const deps: LocalManagedCapacityDeps = {
    platform: "darwin",
    includeSwapIo: true,
    nowMs: () => NOW,
    monotonicMs: () => 12.5,
    exec: (_file, args) => output[args.at(-1) ?? "vm_stat"] ?? "",
    execBytes: () => xswUsage,
  };
  const sample = readLocalManagedCapacity(deps);
  expect(sample).toMatchObject({
    pressure: "normal",
    availableBytes: 16 * GiB,
    swapUsedBytes: 3 * GiB + 1,
    swapIo: { bootSessionId, monotonicAtMs: 12.5, inPages: 19, outPages: 27 },
  });
  expect(projectManagedCapacity(sample, { nowMs: NOW, maxSwapUsedGiB: 3 })).toEqual({
    ok: false,
    reason: "SwapUsed",
  });
  const original = output["vm_stat"];
  output["vm_stat"] = `${original ?? ""}Swapouts: 27.\n`;
  expect(readLocalManagedCapacity(deps).swapIo).toBeUndefined();
  output["vm_stat"] = original ?? "";
  output["kern.bootsessionuuid"] = "invalid";
  expect(readLocalManagedCapacity(deps).swapIo).toBeUndefined();
  xswUsage.writeBigUInt64LE(BigInt(4 * GiB), 16);
  expect(readLocalManagedCapacity(deps).swapUsedBytes).toBeNull();
  expect(
    readLocalManagedCapacity({ ...deps, execBytes: () => new Uint8Array(24) }).swapUsedBytes,
  ).toBeNull();
});

test("a moving cgroup or missing finite usage cannot be used as launch headroom", () => {
  const leaf = `${CGROUP}/workload`;
  const fixture = linuxFixture({
    "/proc/self/cgroup": "0::/workload\n",
    [`${leaf}/memory.max`]: String(8 * GiB),
    [`${leaf}/memory.high`]: "max",
    [`${leaf}/memory.pressure`]: PSI,
  });
  expect(projectManagedCapacity(readLocalManagedCapacity(fixture), { nowMs: NOW })).toEqual({
    ok: false,
    reason: "CapacityScopeUnknown",
  });
  const complete = linuxFixture({
    "/proc/self/cgroup": "0::/workload\n",
    [`${leaf}/memory.max`]: String(8 * GiB),
    [`${leaf}/memory.high`]: "max",
    [`${leaf}/memory.current`]: String(2 * GiB),
    [`${leaf}/memory.pressure`]: PSI,
  });
  const read = complete.readFile;
  if (read === undefined) throw new Error("missing test reader");
  let memberships = 0;
  complete.readFile = (path): string => {
    if (path === "/proc/self/cgroup" && memberships++ > 0) return "0::/moved\n";
    return read(path);
  };
  expect(projectManagedCapacity(readLocalManagedCapacity(complete), { nowMs: NOW })).toEqual({
    ok: false,
    reason: "CapacityScopeUnknown",
  });
});
