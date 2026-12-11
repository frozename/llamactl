import type {
  AdmissionGateInputs,
  NodeSandboxRefusal,
  Resources,
  SandboxOffer,
} from "@cell/contract";

import { SandboxOfferSchema } from "@cell/contract";

import type { AdmissionPriority } from "./admission-catalogue.js";

const thermalLevels = ["nominal", "fair", "serious", "critical"] as const;
const hostFactsSchema = SandboxOfferSchema.shape.host.pick({
  freeDiskGiB: true,
  freeInodesPct: true,
  onAc: true,
  thermal: true,
});
type AdmissionHostFacts = Pick<SandboxOffer["host"], keyof typeof hostFactsSchema.shape>;

export type AdmissionThresholds = {
  hostMemoryReserveGiB: number;
  maxLoad1: number;
  maxSwapPct: number;
  minDiskGiB?: number;
  minInodesPct?: number;
  requireAc?: boolean;
  maxThermal?: NonNullable<AdmissionHostFacts["thermal"]>;
};

export type AdmissionPoolAccounting = {
  pool: SandboxOffer["pool"];
  grantedCpuPct: number;
  unmeasuredCommitmentsGiB: number;
};

export type AdmissionEvaluation = AdmissionPoolAccounting & {
  requestedResources: Resources;
  higherPriorityPending: boolean;
  effectivePriority: AdmissionPriority;
  measurements: AdmissionGateInputs | null;
  thresholds: AdmissionThresholds;
  hostFacts?: AdmissionHostFacts;
  readHostFacts?: () => unknown;
  activeLeaseCount: number | (() => number);
  activeLeaseLimit: number;
};

export function isNonnegative(value: number, max = Number.POSITIVE_INFINITY): boolean {
  return Number.isFinite(value) && value >= 0 && value <= max;
}

export function isCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function validateThresholds(t: AdmissionThresholds): void {
  const checks = {
    hostMemoryReserveGiB: isNonnegative(t.hostMemoryReserveGiB),
    maxLoad1: isNonnegative(t.maxLoad1),
    maxSwapPct: isNonnegative(t.maxSwapPct, 100),
    minDiskGiB: t.minDiskGiB === undefined || isNonnegative(t.minDiskGiB),
    minInodesPct: t.minInodesPct === undefined || isNonnegative(t.minInodesPct, 100),
    requireAc: t.requireAc === undefined || typeof t.requireAc === "boolean",
    maxThermal: t.maxThermal === undefined || thermalLevels.includes(t.maxThermal),
  };
  for (const [name, valid] of Object.entries(checks)) {
    if (!valid) throw new TypeError(`Invalid admission threshold: ${name}`);
  }
}

function configuredHostGates(
  t: AdmissionThresholds,
): readonly [
  ["DiskLow", (facts: AdmissionHostFacts) => boolean],
  ["InodesLow", (facts: AdmissionHostFacts) => boolean],
  ["OnBattery", (facts: AdmissionHostFacts) => boolean],
  ["ThermalHigh", (facts: AdmissionHostFacts) => boolean],
] {
  return [
    ["DiskLow", (h): boolean => t.minDiskGiB === undefined || h.freeDiskGiB >= t.minDiskGiB],
    [
      "InodesLow",
      (h): boolean => t.minInodesPct === undefined || h.freeInodesPct >= t.minInodesPct,
    ],
    ["OnBattery", (h): boolean => t.requireAc !== true || h.onAc === true],
    [
      "ThermalHigh",
      (h): boolean =>
        t.maxThermal === undefined ||
        (h.thermal !== undefined &&
          thermalLevels.indexOf(h.thermal) <= thermalLevels.indexOf(t.maxThermal)),
    ],
  ];
}

export function firstHostGate(t: AdmissionThresholds): NodeSandboxRefusal | null {
  if (t.minDiskGiB !== undefined) return "DiskLow";
  if (t.minInodesPct !== undefined) return "InodesLow";
  if (t.requireAc === true) return "OnBattery";
  if (t.maxThermal !== undefined) return "ThermalHigh";
  return null;
}

function hostGate(input: AdmissionEvaluation): NodeSandboxRefusal | null {
  const first = firstHostGate(input.thresholds);
  if (first === null) return null;
  try {
    const facts = hostFactsSchema.parse(input.readHostFacts?.() ?? input.hostFacts);
    return configuredHostGates(input.thresholds).find(([, passes]) => !passes(facts))?.[0] ?? null;
  } catch {
    return first;
  }
}

function poolGate(input: AdmissionEvaluation): NodeSandboxRefusal | null {
  const { pool, requestedResources: r } = input;
  if (pool.usedGiB + r.memGiB > pool.memGiB) return "PoolMemoryExhausted";
  if (input.grantedCpuPct + r.cpuPct > pool.cpuQuotaPct) return "CpuQuotaExhausted";
  if (pool.slots.used + 1 > pool.slots.total || input.higherPriorityPending)
    return "ConcurrencyCap";
  return null;
}

function hostLoadGate(
  input: AdmissionEvaluation,
  m: AdmissionGateInputs | null,
): NodeSandboxRefusal | null {
  const { requestedResources: r, thresholds: t } = input;
  if (
    m === null ||
    m.hostMemoryAvailableGiB - input.unmeasuredCommitmentsGiB - r.memGiB < t.hostMemoryReserveGiB
  ) {
    return "HostMemoryHeadroomLow";
  }
  if (m.load1 > t.maxLoad1) return "LoadHigh";
  if (m.swapPct > t.maxSwapPct) return "SwapHigh";
  return hostGate(input);
}

function clientGate(input: AdmissionEvaluation): NodeSandboxRefusal | null {
  try {
    const count =
      typeof input.activeLeaseCount === "function"
        ? input.activeLeaseCount()
        : input.activeLeaseCount;
    return isCount(count) && count < input.activeLeaseLimit ? null : "ClientQuotaExceeded";
  } catch {
    return "ClientQuotaExceeded";
  }
}

/** The first refusal must follow the order in sandbox-v1 section 3.4. */
export function evaluate(input: AdmissionEvaluation): NodeSandboxRefusal | null {
  const m = input.measurements;
  const reason = poolGate(input) ?? hostLoadGate(input, m);
  if (reason !== null) return reason;
  if (m?.guardBand === "closed" || (m?.guardBand === "throttled" && input.effectivePriority < 2)) {
    return "InferenceGuardClosed";
  }
  return clientGate(input);
}
