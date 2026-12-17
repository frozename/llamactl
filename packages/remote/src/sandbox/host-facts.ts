import { arch, availableParallelism, loadavg } from "node:os";

import type { SandboxOffer } from "./service.js";

import { readFileSync, statfsSync } from "../safe-fs.js";

export type HostReport = Pick<SandboxOffer, "os" | "arch" | "cpuCount" | "host" | "guard">;

export interface HostFacts {
  gateInputs(): unknown;
  hostGateFacts(): unknown;
  hostReport(): HostReport;
}

// An unmeasured host cannot grant a lease. The reported os follows the configured
// platform so the offer stays coherent with the catalogue the service was built for.
export function unmeasuredHostFacts(platform: string): HostFacts {
  return {
    gateInputs: () => undefined,
    hostGateFacts: () => undefined,
    hostReport: () => ({
      os: platform as HostReport["os"],
      arch: arch(),
      cpuCount: availableParallelism(),
      host: {
        load1: loadavg()[0] ?? 0,
        swapPct: 100,
        swapTrend: "steady",
        freeDiskGiB: 0,
        freeInodesPct: 0,
      },
      guard: { state: "closed", probes: [] },
    }),
  };
}

// Share one sample across the gate's 250 ms polls and offer reads.
export const HOST_FACTS_TTL_MS = 2000;
// Both procfs and statfs measurements are reported in binary gibibytes.
export const GiB = 1024 ** 3;

type GuardBand = HostReport["guard"]["state"];
type DiskFacts = Pick<HostReport["host"], "freeDiskGiB" | "freeInodesPct">;
type MemoryFacts = { load1: number; hostMemoryAvailableGiB: number; swapPct: number };
type Statfs = (path: string) => { bsize: number; bavail: number; files: number; ffree: number };

interface MeasuredHostDeps {
  platform: string;
  diskPaths: readonly string[];
  readMeminfo?: () => string;
  loadavg?: () => number[];
  statfs?: Statfs;
  guardBand?: () => GuardBand;
  guardProbes?: () => HostReport["guard"]["probes"];
  nowMs?: () => number;
}

function tryProbe<T>(probe: () => T): T | undefined {
  try {
    return probe();
  } catch {
    return undefined;
  }
}

function nonnegative(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function measureMemory(
  readMeminfo: () => string,
  load1: number | undefined,
): MemoryFacts | undefined {
  const meminfo = readMeminfo();
  const available = Number(/^MemAvailable:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/m.exec(meminfo)?.[1]);
  const swapTotal = Number(/^SwapTotal:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/m.exec(meminfo)?.[1]);
  const swapFree = Number(/^SwapFree:[ \t]+([0-9]+)[ \t]+kB[ \t]*$/m.exec(meminfo)?.[1]);
  if (![available, swapTotal, swapFree].every(nonnegative) || !nonnegative(load1)) return undefined;
  const swapPct = swapTotal === 0 ? 0 : Math.min(100, ((swapTotal - swapFree) / swapTotal) * 100);
  return nonnegative(swapPct)
    ? { load1, hostMemoryAvailableGiB: available / (GiB / 1024), swapPct }
    : undefined;
}

function measureDisk(diskPaths: ReadonlySet<string>, statfs: Statfs): DiskFacts | undefined {
  if (diskPaths.size === 0) return undefined;
  let freeDiskGiB = Infinity;
  let freeInodesPct = Infinity;
  for (const path of diskPaths) {
    const { bsize, bavail, files, ffree } = statfs(path);
    if (files <= 0 || ![bsize, bavail, files, ffree].every(nonnegative)) return undefined;
    const diskGiB = (bavail * bsize) / GiB;
    const inodesPct = (ffree / files) * 100;
    if (!nonnegative(diskGiB) || !nonnegative(inodesPct) || inodesPct > 100) return undefined;
    freeDiskGiB = Math.min(freeDiskGiB, diskGiB);
    freeInodesPct = Math.min(freeInodesPct, inodesPct);
  }
  return { freeDiskGiB, freeInodesPct };
}

type HostMeasurement = {
  memory?: MemoryFacts | undefined;
  disk?: DiskFacts | undefined;
  load1?: number | undefined;
};

export function createMeasuredHostFacts(deps: MeasuredHostDeps): HostFacts {
  const {
    readMeminfo = (): string => readFileSync("/proc/meminfo", "utf8"),
    loadavg: readLoad = loadavg,
    statfs = statfsSync,
    nowMs = Date.now,
  } = deps;
  // D31 supplies the live guard band.
  const guardBand = (): GuardBand => tryProbe(() => deps.guardBand?.()) ?? "closed";
  const diskPaths = new Set(deps.diskPaths);
  let cached: { at: number; facts: HostMeasurement } | undefined;

  function measure(): HostMeasurement {
    if (deps.platform !== "linux") return {};
    const now = tryProbe(nowMs);
    if (
      now !== undefined &&
      cached !== undefined &&
      now >= cached.at &&
      now - cached.at < HOST_FACTS_TTL_MS
    ) {
      return cached.facts;
    }
    const load1 = tryProbe(() => readLoad()[0]);
    const facts = {
      memory: tryProbe(() => measureMemory(readMeminfo, load1)),
      disk: tryProbe(() => measureDisk(diskPaths, statfs)),
      load1: nonnegative(load1) ? load1 : undefined,
    };
    cached = now === undefined ? undefined : { at: now, facts };
    return facts;
  }

  return {
    gateInputs(): (MemoryFacts & { guardBand: GuardBand }) | undefined {
      const { memory } = measure();
      return memory === undefined ? undefined : { ...memory, guardBand: guardBand() };
    },
    hostGateFacts: (): DiskFacts | undefined => measure().disk,
    hostReport(): HostReport {
      const { memory, disk, load1 } = measure();
      return {
        os: deps.platform as HostReport["os"],
        arch: arch(),
        cpuCount: availableParallelism(),
        host: {
          load1: load1 ?? 0,
          swapPct: memory?.swapPct ?? 100,
          // Admission does not use the report's swap trend.
          swapTrend: "steady",
          freeDiskGiB: disk?.freeDiskGiB ?? 0,
          freeInodesPct: disk?.freeInodesPct ?? 0,
        },
        guard: { state: guardBand(), probes: tryProbe(() => deps.guardProbes?.()) ?? [] },
      };
    },
  };
}
