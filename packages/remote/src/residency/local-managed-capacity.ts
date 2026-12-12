import type {
  DarwinAvailabilityBreakdown,
  DarwinAvailabilityMode,
  ManagedCapacitySample,
  ManagedCapacityScope,
  ManagedMemoryPressure,
} from "@llamactl/core/resources/managed-capacity";

import { execFileSync } from "node:child_process";

import { readFileSync } from "../safe-fs.js";

export interface LocalManagedCapacityDeps {
  platform?: NodeJS.Platform;
  nowMs?: () => number;
  includeSwapIo?: boolean;
  monotonicMs?: () => number;
  readFile?: (path: string) => string;
  exec?: (file: string, args: string[]) => string;
  execBytes?: (file: string, args: string[]) => Uint8Array;
  darwinAvailability?: DarwinAvailabilityMode;
}

type ReadFile = NonNullable<LocalManagedCapacityDeps["readFile"]>;
type Exec = NonNullable<LocalManagedCapacityDeps["exec"]>;
type ExecBytes = NonNullable<LocalManagedCapacityDeps["execBytes"]>;
type Measurements = Omit<ManagedCapacitySample, "observedAtMs">;

const cgroupRoot = "/sys/fs/cgroup";
const unknownScope = { kind: "unknown" } as const;
const hostScope = { kind: "host-physical" } as const;

function readSafely(read: () => string): string {
  try {
    return read();
  } catch {
    return "";
  }
}

function unsigned(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function scaled(count: number | null, unit: number | null): number | null {
  if (count === null || unit === null) return null;
  const bytes = count * unit;
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function readMeminfo(raw: string): Map<string, number | null> {
  const fields = new Map<string, number | null>();
  for (const [, name, count] of raw.matchAll(/^(\w+):[ \t]+(\d+)[ \t]+kB[ \t]*$/gm)) {
    if (name !== undefined)
      fields.set(name, fields.has(name) ? null : scaled(unsigned(count), 1024));
  }
  return fields;
}

function psiAverage(line: string | undefined): number | null {
  const match = /(?:^|\s)avg10=(\d+(?:\.\d+)?)(?:\s|$)/.exec(line ?? "");
  if (match?.[1] === undefined) return null;
  const percent = Number(match[1]);
  return percent <= 100 ? percent : null;
}

function linuxPressure(raw: string): ManagedMemoryPressure {
  const lines = raw.split("\n");
  const some = psiAverage(lines.find((line) => line.startsWith("some ")));
  const full = psiAverage(lines.find((line) => line.startsWith("full ")));
  if (some === null || full === null || full > some) return null;
  if (full > 0) return "critical";
  return some > 0 ? "warning" : "normal";
}

function worsePressure(a: ManagedMemoryPressure, b: ManagedMemoryPressure): ManagedMemoryPressure {
  if (a === "critical" || b === "critical") return "critical";
  if (a === "warning" || b === "warning") return "warning";
  return a === null || b === null ? null : "normal";
}

function hasPhysicalCgroupRoot(read: ReadFile): boolean {
  const mounts = read("/proc/self/mountinfo").split("\n");
  const complete = mounts.some((line) => {
    const [mount, fs] = line.split(" - ");
    const fields = mount?.split(" ");
    return fields?.[3] === "/" && fields[4] === cgroupRoot && fs?.startsWith("cgroup2 ") === true;
  });
  if (
    !complete ||
    !read(`${cgroupRoot}/cgroup.controllers`).trim().split(/\s+/).includes("memory")
  ) {
    return false;
  }
  // The real root exposes the enabled controller but no memory.max. A
  // namespaced subtree can look like "/" in mountinfo and /proc/self/cgroup.
  try {
    read(`${cgroupRoot}/memory.max`);
    return false;
  } catch (error: unknown) {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }
}

function cgroupDirectories(raw: string): string[] | null {
  const membership = /^0::(\/[^\n]*)$/.exec(raw.trim())?.[1];
  if (membership === undefined) return null;
  if (membership === "/") return [];
  const parts = membership.slice(1).split("/");
  if (
    parts.length > 32 ||
    parts.some((part) => !/^[\w@.:-]+$/.test(part) || part === "." || part === "..")
  ) {
    return null;
  }
  let directory = cgroupRoot;
  return parts.map((part) => (directory += "/" + part));
}

function cgroupMemoryLimit(raw: string): number | null {
  return raw.trim() === "max" ? Number.POSITIVE_INFINITY : unsigned(raw);
}

function cgroupMemoryBounds(read: ReadFile, path: string): { limit: number; available: number } {
  const limit = cgroupMemoryLimit(read(path + "/memory.max"));
  const high = cgroupMemoryLimit(read(path + "/memory.high"));
  if (limit === null || high === null) throw new Error("unverified cgroup memory bound");
  const headroomLimit = Math.min(limit, high);
  if (!Number.isFinite(headroomLimit)) return { limit, available: headroomLimit };
  const usage = unsigned(read(path + "/memory.current"));
  if (usage === null) throw new Error("unverified cgroup memory usage");
  return { limit, available: Math.max(0, headroomLimit - usage) };
}

function linuxCgroup(read: ReadFile): {
  scope: ManagedCapacityScope;
  pressure: ManagedMemoryPressure;
} {
  try {
    const membership = read("/proc/self/cgroup").trim();
    const directories = cgroupDirectories(membership);
    if (directories === null || !hasPhysicalCgroupRoot(read)) {
      return { scope: unknownScope, pressure: null };
    }
    let limitBytes = Number.POSITIVE_INFINITY;
    let availableBytes = Number.POSITIVE_INFINITY;
    let pressure: ManagedMemoryPressure = "normal";
    for (const path of directories) {
      const view = cgroupMemoryBounds(read, path);
      limitBytes = Math.min(limitBytes, view.limit);
      availableBytes = Math.min(availableBytes, view.available);
      pressure = worsePressure(
        pressure,
        linuxPressure(readSafely(() => read(path + "/memory.pressure"))),
      );
    }
    if (read("/proc/self/cgroup").trim() !== membership) {
      return { scope: unknownScope, pressure: null };
    }
    const scope: ManagedCapacityScope = Number.isFinite(availableBytes)
      ? {
          kind: "cgroup-v2",
          limitBytes: Number.isFinite(limitBytes) ? limitBytes : null,
          availableBytes,
        }
      : hostScope;
    return { scope, pressure };
  } catch {
    return { scope: unknownScope, pressure: null };
  }
}

function linuxSwapIo(read: ReadFile, monotonicMs: () => number): ManagedCapacitySample["swapIo"] {
  const raw = readSafely(() => read("/proc/vmstat"));
  const values = new Map<string, number | null>();
  for (const [, name, count] of raw.matchAll(/^(pswpin|pswpout)\b([^\n]*)$/gm)) {
    if (name !== undefined) values.set(name, values.has(name) ? null : unsigned(count));
  }
  const inPages = values.get("pswpin") ?? null;
  const outPages = values.get("pswpout") ?? null;
  return inPages === null || outPages === null
    ? undefined
    : { monotonicAtMs: monotonicMs(), inPages, outPages };
}

function linuxMeasurements(read: ReadFile, deps: LocalManagedCapacityDeps): Measurements {
  const fields = readMeminfo(readSafely(() => read("/proc/meminfo")));
  const total = fields.get("SwapTotal") ?? null;
  const free = fields.get("SwapFree") ?? null;
  const hostPressure = linuxPressure(readSafely(() => read("/proc/pressure/memory")));
  const cgroup = linuxCgroup(read);
  const swapIo =
    deps.includeSwapIo === true
      ? linuxSwapIo(read, deps.monotonicMs ?? ((): number => performance.now()))
      : undefined;
  return {
    source: "linux-procfs",
    physicalBytes: fields.get("MemTotal") ?? null,
    availableBytes: fields.get("MemAvailable") ?? null,
    pressure: worsePressure(hostPressure, cgroup.pressure),
    swapUsedBytes: total !== null && free !== null && total >= free ? total - free : null,
    ...(swapIo === undefined ? {} : { swapIo }),
    scope: cgroup.scope,
  };
}

function darwinPressure(raw: string): ManagedMemoryPressure {
  switch (raw.trim()) {
    case "1":
      return "normal";
    case "2":
      return "warning";
    case "4":
      return "critical";
    default:
      return null;
  }
}

function darwinSwapUsed(raw: string): number | null {
  const [, amount, unit] = /\bused\s*=\s*(\d+(?:\.\d+)?)([BKMGT])(?:\s|$)/.exec(raw) ?? [];
  if (amount === undefined || unit === undefined) return null;
  const bytes = Math.ceil(Number(amount) * 1024 ** "BKMGT".indexOf(unit));
  return Number.isSafeInteger(bytes) ? bytes : null;
}

function darwinRawSwapUsed(exec: ExecBytes): number | null {
  let bytes: Uint8Array;
  try {
    bytes = exec("/usr/sbin/sysctl", ["-b", "vm.swapusage"]);
  } catch {
    return null;
  }
  // xsw_usage uses native 64-bit counters. Darwin's supported targets are little-endian.
  if (bytes.byteLength !== 32) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const total = view.getBigUint64(0, true);
  const available = view.getBigUint64(8, true);
  const used = view.getBigUint64(16, true);
  return used + available === total && used <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(used)
    : null;
}

function darwinVmStatPages(raw: string, label: string): number | null {
  const [line, duplicate] = raw.split("\n").filter((line) => line.startsWith(label));
  return line === undefined || duplicate !== undefined
    ? null
    : unsigned(/^[ \t]*(\d+)\.[ \t]*$/.exec(line.slice(label.length))?.[1]);
}

function darwinSwapPages(raw: string, label: "Swapins:" | "Swapouts:"): number | null {
  return darwinVmStatPages(raw, label);
}

function darwinSwapIo(
  vmStat: string,
  bootSessionId: string,
  monotonicMs: () => number,
): ManagedCapacitySample["swapIo"] {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(bootSessionId)) return undefined;
  const inPages = darwinSwapPages(vmStat, "Swapins:");
  const outPages = darwinSwapPages(vmStat, "Swapouts:");
  return inPages === null || outPages === null
    ? undefined
    : { monotonicAtMs: monotonicMs(), inPages, outPages, bootSessionId };
}

function darwinPageSize(raw: string): number | null {
  const matches = [
    ...raw.matchAll(/^Mach Virtual Memory Statistics: \(page size of (\d+) bytes\)[ \t]*$/gm),
  ];
  if (matches.length !== 1) return null;
  const pageSize = unsigned(matches[0]?.[1]);
  return pageSize !== null && pageSize > 0 ? pageSize : null;
}

type DarwinObservedPages = DarwinAvailabilityBreakdown["observedPages"];
type DarwinCountedPages = DarwinAvailabilityBreakdown["countedPages"];

function reclaimableFieldsComplete(observed: DarwinObservedPages): boolean {
  return (
    observed.speculative !== null &&
    observed.purgeable !== null &&
    observed.inactive !== null &&
    observed.fileBacked !== null
  );
}

function fileBackedInactivePages(observed: DarwinObservedPages): number | null {
  return observed.inactive === null || observed.fileBacked === null
    ? null
    : Math.min(observed.inactive, observed.fileBacked);
}

function addSafely(total: number, pages: number): number | null {
  const sum = total + pages;
  return Number.isSafeInteger(sum) ? sum : null;
}

function countedAvailabilityPages(
  observed: DarwinObservedPages,
  countable: boolean,
  countReclaimable: boolean,
): DarwinCountedPages {
  return {
    free: countable ? observed.free : null,
    speculative: countReclaimable ? observed.speculative : null,
    purgeable: countReclaimable ? observed.purgeable : null,
    fileBackedInactive: countReclaimable ? fileBackedInactivePages(observed) : null,
  };
}

function totalCountedPages(free: number | null, counted: DarwinCountedPages): number | null {
  if (free === null) return null;
  let total = free;
  for (const pages of [counted.speculative, counted.purgeable, counted.fileBackedInactive]) {
    if (pages === null) continue;
    const sum = addSafely(total, pages);
    if (sum === null) return null;
    total = sum;
  }
  return total;
}

function measureDarwinAvailability(
  raw: string,
  mode: DarwinAvailabilityMode,
): { availableBytes: number | null; breakdown: DarwinAvailabilityBreakdown } {
  const pageSizeBytes = darwinPageSize(raw);
  const observedPages = {
    free: darwinVmStatPages(raw, "Pages free:"),
    speculative: darwinVmStatPages(raw, "Pages speculative:"),
    purgeable: darwinVmStatPages(raw, "Pages purgeable:"),
    inactive: darwinVmStatPages(raw, "Pages inactive:"),
    fileBacked: darwinVmStatPages(raw, "File-backed pages:"),
  };
  const reclaimableComplete = reclaimableFieldsComplete(observedPages);
  const useReclaimable = mode === "reclaimable" && reclaimableComplete;
  const countable = pageSizeBytes !== null && observedPages.free !== null;
  const countedPages = countedAvailabilityPages(
    observedPages,
    countable,
    countable && useReclaimable,
  );
  const totalPages = totalCountedPages(observedPages.free, countedPages);
  const complete =
    pageSizeBytes !== null &&
    observedPages.free !== null &&
    totalPages !== null &&
    (mode === "free" || reclaimableComplete);
  return {
    availableBytes: totalPages === null ? null : scaled(totalPages, pageSizeBytes),
    breakdown: {
      mode,
      complete,
      pageSizeBytes,
      observedPages,
      countedPages,
    },
  };
}

function darwinMeasurements(deps: LocalManagedCapacityDeps): Measurements {
  const exec = deps.exec ?? defaultExec;
  const sysctl = (key: string): string => readSafely(() => exec("/usr/sbin/sysctl", ["-n", key]));
  const physicalBytes = unsigned(sysctl("hw.memsize"));
  const pressure = darwinPressure(sysctl("kern.memorystatus_vm_pressure_level"));
  const includeSwapIo = deps.includeSwapIo === true;
  const swapUsedBytes = includeSwapIo
    ? darwinRawSwapUsed(deps.execBytes ?? defaultExecBytes)
    : darwinSwapUsed(sysctl("vm.swapusage"));
  const bootSessionId = includeSwapIo ? sysctl("kern.bootsessionuuid").trim().toLowerCase() : "";
  const vmStat = readSafely(() => exec("/usr/bin/vm_stat", []));
  const swapIo = darwinSwapIo(
    vmStat,
    bootSessionId,
    deps.monotonicMs ?? ((): number => performance.now()),
  );
  const availability = measureDarwinAvailability(vmStat, deps.darwinAvailability ?? "free");
  return {
    source: "darwin-vm",
    physicalBytes,
    availableBytes: availability.availableBytes,
    pressure,
    swapUsedBytes,
    ...(swapIo === undefined ? {} : { swapIo }),
    scope: hostScope,
    darwinAvailability: availability.breakdown,
  };
}

const defaultRead: ReadFile = (path) => readFileSync(path, "utf8");
const defaultExec: Exec = (file, args) =>
  execFileSync(file, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 750,
  });
const defaultExecBytes: ExecBytes = (file, args) =>
  execFileSync(file, args, {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 750,
    maxBuffer: 1024,
  });

function readMeasurements(deps: LocalManagedCapacityDeps): Measurements {
  const platform = deps.platform ?? process.platform;
  if (platform === "linux") return linuxMeasurements(deps.readFile ?? defaultRead, deps);
  if (platform === "darwin") return darwinMeasurements(deps);
  return {
    source: "unsupported",
    physicalBytes: null,
    availableBytes: null,
    pressure: null,
    swapUsedBytes: null,
    scope: unknownScope,
  };
}

export function readLocalManagedCapacity(
  deps: LocalManagedCapacityDeps = {},
): ManagedCapacitySample {
  const observedAtMs = (deps.nowMs ?? Date.now)();
  return { ...readMeasurements(deps), observedAtMs };
}
