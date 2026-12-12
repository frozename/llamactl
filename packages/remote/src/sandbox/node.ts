import type { LinuxBackendConfiguration } from "@cell/backends";
import type { DataPlaneVerb } from "@cell/contract";
import type { IsolationBackend } from "@cell/executor";
import type { AdmissionPriority, ControlPlane, NodeServiceDependencies } from "@cell/node";

import { resolveEnv } from "@llamactl/core/env";
import { randomUUID } from "node:crypto";

import type { HelperEntryRuntime } from "./helper-entry.js";
import type { HostFacts } from "./host-facts.js";
import type { RunningSandboxService, SandboxServiceOptions } from "./service.js";

import { createBridgeCredential } from "./bridge-credential.js";
import { sandboxClasses, sandboxFlavours } from "./catalogue.js";
import { readExecTokenKey } from "./exec-token-key.js";
import { resolveHelperEntry } from "./helper-entry.js";
import { createMeasuredHostFacts, unmeasuredHostFacts } from "./host-facts.js";
import { liveLeaseIds } from "./inventory.js";

interface SandboxServiceInput extends SandboxServiceOptions {
  platform?: string;
  runtime?: HelperEntryRuntime;
  backends?: readonly IsolationBackend[];
  listContainerNames?: () => readonly string[] | Promise<readonly string[]>;
  hostFacts?: HostFacts;
  epochSeconds?: () => number;
  sweepIntervalMs?: number;
}

const verbs: readonly DataPlaneVerb[] = [
  "hello",
  "version",
  "probe",
  "exec",
  "run",
  "signal",
  "sync-plan",
  "sync-apply",
  "prepare",
  "gc",
];
const databases = new Set<string>();

// Operator-confirmed floors for the monitored mounts when config omits them.
export const DEFAULT_MIN_DISK_GIB = 20;
export const DEFAULT_MIN_INODES_PCT = 5;

function backendOptions(
  settings: SandboxServiceOptions["settings"],
  runtime: HelperEntryRuntime | undefined,
): LinuxBackendConfiguration {
  const { podman, registry, cgroupParent, dependencyFetchControlRoot } = settings;
  const helperEntry = resolveHelperEntry(settings.helperEntry, runtime);
  return {
    root: settings.cellRoot,
    workspaceRoot: settings.workspaceRoot,
    dependencyRoot: settings.dependencyRoot,
    dependencyCacheRoot: settings.dependencyCacheRoot,
    podmanPath: podman.path,
    home: podman.home,
    configHome: podman.configHome,
    containersConfig: podman.containersConfig,
    imageAllowlist: settings.imageAllowlist,
    envAllowlist: settings.envAllowlist,
    ...(cgroupParent === undefined ? {} : { cgroupParentSlice: cgroupParent }),
    ...(dependencyFetchControlRoot === undefined ? {} : { dependencyFetchControlRoot }),
    ...(helperEntry === undefined
      ? {}
      : {
          helperEntry: {
            executable: helperEntry.executable,
            ...(helperEntry.script === undefined ? {} : { script: helperEntry.script }),
          },
        }),
    ...(registry === undefined
      ? {}
      : { registry: { default: registry.default, scopes: registry.scopes ?? {}, auth: {} } }),
  };
}

function enabled(read: SandboxServiceInput["liveSettings"]): boolean {
  try {
    return read().enabled;
  } catch {
    return false;
  }
}

function admission(
  input: SandboxServiceInput,
  facts: HostFacts,
): NodeServiceDependencies["admission"] {
  const { pool, admission } = input.settings;
  const { activeLeaseLimit, minDiskGiB, minInodesPct, requireAc, maxThermal, ...required } =
    admission;
  const { name, ...poolTotals } = pool;
  return {
    pool: name,
    poolTotals,
    // The store refuses occupied or retired slots, and selectSlot cannot see occupancy.
    // Unique ids avoid collisions. Whether retirement should lower pool capacity remains open.
    selectSlot: () => randomUUID(),
    thresholds: {
      ...required,
      minDiskGiB: minDiskGiB ?? DEFAULT_MIN_DISK_GIB,
      minInodesPct: minInodesPct ?? DEFAULT_MIN_INODES_PCT,
      ...(requireAc === undefined ? {} : { requireAc }),
      ...(maxThermal === undefined ? {} : { maxThermal }),
    },
    activeLeaseLimit,
    priorityCap: (client) =>
      (input.liveClients().find(({ id }) => id === client)?.priorityCap ?? 0) as AdmissionPriority,
    catalogue: () => ({
      enabled: enabled(input.liveSettings),
      draining: false,
      classes: sandboxClasses,
      flavours: sandboxFlavours,
    }),
    gateInputs: () => facts.gateInputs(),
    // Cell's strict host schema pick rejects report-only keys.
    hostFacts: () => facts.hostGateFacts(),
  };
}

export function startSandboxSweep(
  control: Pick<ControlPlane, "sweep">,
  interval: number,
  close: () => Promise<void>,
): () => Promise<void> {
  let sweeping: Promise<void> | undefined;
  async function sweep(): Promise<void> {
    try {
      await control.sweep();
    } catch (error) {
      console.warn("[sandbox] sweep failed:", error instanceof Error ? error.message : error);
    }
  }
  const timer = setInterval(() => {
    sweeping ??= sweep().finally(() => {
      sweeping = undefined;
    });
  }, interval);
  timer.unref();

  let closing: Promise<void> | undefined;
  async function stop(): Promise<void> {
    clearInterval(timer);
    await sweeping;
    await close();
  }
  return (): Promise<void> => (closing ??= stop());
}

export function createMeasuredSandboxService(
  input: SandboxServiceInput,
): Promise<RunningSandboxService> {
  const { cellRoot, workspaceRoot, dependencyRoot, dependencyCacheRoot } = input.settings;
  return createSandboxService({
    ...input,
    hostFacts:
      input.hostFacts ??
      createMeasuredHostFacts({
        platform: process.platform,
        diskPaths: [
          ...new Set([
            "/",
            cellRoot,
            workspaceRoot,
            dependencyRoot,
            dependencyCacheRoot,
            resolveEnv().LLAMA_CPP_MODELS,
          ]),
        ],
      }),
  });
}

export async function createSandboxService(
  input: SandboxServiceInput,
): Promise<RunningSandboxService> {
  const { settings } = input;
  const databasePath = settings.leaseDatabasePath;
  if (databases.has(databasePath)) throw new Error("Sandbox lease database is already open");
  databases.add(databasePath);
  try {
    const { createNodeService } = await import("@cell/node");
    const { backendsForPlatform } = await import("@cell/backends");
    const platform = input.platform ?? process.platform;
    const backends =
      input.backends ?? backendsForPlatform(platform, backendOptions(settings, input.runtime));
    const facts = input.hostFacts ?? unmeasuredHostFacts;
    const epochSeconds = input.epochSeconds ?? ((): number => Math.floor(Date.now() / 1000));
    const node = settings.nodeId ?? input.nodeName;
    const clientIds = (): readonly string[] => input.liveClients().map(({ id }) => id);
    const bridge = createBridgeCredential(node, clientIds, epochSeconds);
    const image = settings.imageAllowlist[0];
    const execTokenKey = await readExecTokenKey(settings.execTokenKeyFile);
    const leaseIds = await liveLeaseIds(platform, settings, input.listContainerNames);
    const service = await createNodeService({
      ...bridge,
      node,
      databasePath,
      epochSeconds,
      resolveBackend: (flavour) => backends.find((backend) => backend.flavour === flavour),
      liveLeaseIds: () => leaseIds,
      execTokenKey,
      admission: admission(input, facts),
      hostReport: () => facts.hostReport(),
      execVerbs: () => verbs,
      describeDataPlane: () => ({
        root: "/workspace",
        toolchains: { bun: ["1.4.3"] },
        implementedVerbs: verbs,
      }),
      hasMaintenanceGrant: (client) =>
        input.liveClients().find(({ id }) => id === client)?.maintenance ?? false,
      allowedEnv: new Set(settings.envAllowlist),
      workspaceRetention: settings.workspaceRetention,
      runtimeOptions: () => (image === undefined ? {} : { image }),
      sshEndpoint: (flavour) => {
        const endpoint = settings.dataPlane.find((entry) => entry.flavour === flavour);
        if (endpoint === undefined) throw new Error("Sandbox SSH endpoint is not configured");
        const { host, port, user, hostKeyFingerprint } = endpoint;
        return { host, port, user, hostKeyFingerprint };
      },
    });
    return {
      service: {
        control: service.control,
        clientBearer: bridge.clientBearer,
        operatorBearer: bridge.operatorBearer,
        clientIds,
      },
      close: startSandboxSweep(service.control, input.sweepIntervalMs ?? 15000, async () => {
        try {
          await service.close();
        } finally {
          databases.delete(databasePath);
        }
      }),
    };
  } catch (error) {
    databases.delete(databasePath);
    throw error;
  }
}
