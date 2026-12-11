import type { Resources } from "@cell/contract";

import type { IdMap } from "./probe-data.js";

export interface Inspection {
  readonly Mounts?: readonly {
    readonly Type?: string;
    readonly Source?: string;
    readonly Destination?: string;
    readonly RW?: boolean;
    readonly Mode?: string;
    readonly Options?: readonly string[];
  }[];
  readonly Config?: { readonly User?: string };
  readonly EffectiveCaps?: readonly string[] | null;
  readonly IdMappings?: { readonly UIDMap?: readonly IdMap[]; readonly GIDMap?: readonly IdMap[] };
  readonly HostConfig?: {
    readonly Binds?: readonly string[];
    readonly Tmpfs?: Readonly<Record<string, string>>;
    readonly CapDrop?: readonly string[];
    readonly NetworkMode?: string;
    readonly UsernsMode?: string;
    readonly Privileged?: boolean;
    readonly SecurityOpt?: readonly string[];
    readonly User?: string;
    readonly ReadonlyRootfs?: boolean;
    readonly Memory?: number;
    readonly PidsLimit?: number;
    readonly NanoCpus?: number;
    readonly CpuQuota?: number;
    readonly CpuPeriod?: number;
  };
}

function diagnosticValue(value: string | undefined): string {
  if (value === undefined) return "missing";
  const bounded = value.slice(0, 80);
  return bounded.includes("/") ? "[path-containing value]" : bounded;
}

function mapsSandboxIdentity(maps: readonly IdMap[] | undefined): boolean {
  return (
    maps?.some((mapping) => {
      const containerId = mapping.container_id;
      const hostId = mapping.host_id;
      const size = mapping.size;
      return (
        containerId !== undefined &&
        hostId !== undefined &&
        size !== undefined &&
        containerId <= 1000 &&
        containerId + size > 1000 &&
        hostId + (1000 - containerId) >= 1 &&
        !maps.some(
          (range) =>
            range.host_id !== undefined &&
            range.size !== undefined &&
            range.host_id <= 0 &&
            range.host_id + range.size > 0,
        )
      );
    }) ?? false
  );
}

export function probeResourceReason(
  config: Inspection["HostConfig"],
  limits: Resources,
): string | undefined {
  const memory = limits.memGiB * 1024 ** 3;
  if (config?.Memory !== memory)
    return `probe memory limit: observed ${String(config?.Memory)}, expected ${String(memory)}`;
  if (config.PidsLimit !== limits.pids)
    return `probe pids limit: observed ${String(config.PidsLimit)}, expected ${String(limits.pids)}`;
  const nanoCpus = (limits.cpuPct / 100) * 1_000_000_000;
  if (
    config.NanoCpus !== nanoCpus &&
    !(config.CpuQuota === limits.cpuPct * 1000 && config.CpuPeriod === 100_000)
  )
    return `probe cpu limit: observed ${String(config.NanoCpus ?? `${String(config.CpuQuota)}/${String(config.CpuPeriod)}`)}, expected ${String(nanoCpus)} nanocpus`;
  return undefined;
}

export function probeConfigurationReason(values: readonly Inspection[]): string | undefined {
  const value = values[0];
  if (value === undefined) return "probe inspection: observed no units, expected one";
  if (values.length !== 1)
    return `probe inspection: observed ${String(values.length)} units, expected 1`;
  const config = value.HostConfig;
  if (config?.NetworkMode !== "none")
    return `probe network: observed ${diagnosticValue(config?.NetworkMode)}, expected none`;
  if (config.Privileged !== false)
    return `probe privileged mode: observed ${String(config.Privileged)}, expected false`;
  if (
    config.CapDrop === undefined ||
    config.CapDrop.length === 0 ||
    !config.CapDrop.every((capability) => /^CAP_[A-Z0-9_]+$/.test(capability))
  )
    return `probe capability drop: observed ${String(config.CapDrop?.length ?? "missing")} entries, expected named dropped capabilities`;
  if (config.UsernsMode !== "private")
    return `probe user namespace: observed ${String(config.UsernsMode)}, expected private`;
  if (value.Config?.User !== "1000:1000")
    return `probe user: observed ${diagnosticValue(value.Config?.User)}, expected 1000:1000`;
  if (
    value.EffectiveCaps !== undefined &&
    value.EffectiveCaps !== null &&
    value.EffectiveCaps.length !== 0
  )
    return `probe effective capabilities: observed ${String(value.EffectiveCaps.length)}, expected 0`;
  if (config.ReadonlyRootfs !== true)
    return `probe read-only rootfs: observed ${String(config.ReadonlyRootfs)}, expected true`;
  if (config.SecurityOpt?.includes("no-new-privileges") !== true)
    return `probe security option: observed ${diagnosticValue(config.SecurityOpt?.join(","))}, expected no-new-privileges`;
  return undefined;
}

export function probeCgroupParentReason(
  observed: string,
  expectedSlice: string,
): string | undefined {
  const bounded = observed.trim().slice(0, 160) || "empty output";
  const cgroupPath = observed
    .split("\n")
    .map((line) => line.split("::")[1])
    .find((path) => path !== undefined);
  if (cgroupPath === undefined)
    return `probe cgroup parent: observed ${bounded}, expected a cgroup v2 path under ${expectedSlice}`;
  if (!cgroupPath.split("/").includes(expectedSlice))
    return `probe cgroup parent: observed ${bounded}, expected the unit's cgroup under ${expectedSlice}`;
  return undefined;
}

export function probeCapEffReason(capEff: string | undefined): string | undefined {
  return capEff === "0000000000000000"
    ? undefined
    : `probe CapEff: observed ${String(capEff)}, expected 0000000000000000`;
}

export function probeIdentityReason(
  identity: { readonly uid: number; readonly gid: number },
  serviceUid: number,
  serviceGid: number,
  uidMap: readonly IdMap[] | undefined,
  gidMap: readonly IdMap[] | undefined,
): string | undefined {
  if (identity.uid !== serviceUid)
    return `probe service uid: observed ${String(identity.uid)}, expected ${String(serviceUid)}`;
  if (identity.gid !== serviceGid)
    return `probe service gid: observed ${String(identity.gid)}, expected ${String(serviceGid)}`;
  if (!mapsSandboxIdentity(uidMap))
    return `probe uid map: observed ${String(uidMap?.length ?? "missing")} ranges, expected an unprivileged mapping for uid 1000`;
  if (!mapsSandboxIdentity(gidMap))
    return `probe gid map: observed ${String(gidMap?.length ?? "missing")} ranges, expected an unprivileged mapping for gid 1000`;
  return undefined;
}
