import type { LinuxBackendConfiguration } from "@cell/backends";
import type { AcquireRequestSchema, DataPlaneVerb } from "@cell/contract";
import type { IsolationBackend } from "@cell/executor";
import type { AdmissionPriority, ControlPlane, NodeServiceDependencies } from "@cell/node";

import { resolveEnv } from "@llamactl/core/env";
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import type { GuardBand, SandboxGuardHandle } from "./decode-guard.js";
import type { HelperEntryRuntime } from "./helper-entry.js";
import type { HostFacts, HostReport } from "./host-facts.js";
import type { RunningSandboxService, SandboxServiceOptions } from "./service.js";

import { recordSandboxPreemption } from "../server/metrics.js";
import { createBridgeCredential } from "./bridge-credential.js";
import { sandboxClasses, sandboxFlavours } from "./catalogue.js";
import { dataPlaneSocketPath } from "./data-plane-relay-frames.js";
import { startDataPlaneRelay } from "./data-plane-relay-server.js";
import { createDecodeGuard, GUARD_SLICE } from "./decode-guard.js";
import {
  createGuardHistory,
  GUARD_HISTORY_MAX_ROWS,
  guardHistoryPath,
  withGuardHistory,
} from "./decode-history.js";
import { readExecTokenKey } from "./exec-token-key.js";
import { createGuardLeases } from "./guard-leases.js";
import { createDecodeProbe, createPassiveObserver, createSliceThrottle } from "./guard-signals.js";
import { resolveHelperEntry } from "./helper-entry.js";
import { createMeasuredHostFacts, unmeasuredHostFacts } from "./host-facts.js";
import { liveLeaseIds } from "./inventory.js";
import { configuredClients, createRevokedClientReaper, sweepThenReap } from "./revoked-clients.js";

interface SandboxServiceInput extends SandboxServiceOptions {
  platform?: string;
  runtime?: HelperEntryRuntime;
  backends?: readonly IsolationBackend[];
  listContainerNames?: () => readonly string[] | Promise<readonly string[]>;
  hostFacts?: HostFacts;
  guard?: SandboxGuardHandle;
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

type SandboxControl = RunningSandboxService["service"]["control"];

const repositoryRefusal = {
  ok: false,
  reason: "KindNotOffered",
  detail: "The repository is not in the sandbox repository allowlist",
} as const;

// Entries match a repoKey exactly and, like the image and environment allowlists, are fixed at
// startup. A request without a repoKey gets a lease-scoped workspace that no entry covers, so a
// non-empty allowlist refuses it too. Cell still answers malformed requests itself.
function restrictRepositories(
  control: SandboxControl,
  allowlist: readonly string[],
  schema: typeof AcquireRequestSchema,
): SandboxControl {
  if (allowlist.length === 0) return control;
  const allowed = new Set(allowlist);
  return {
    ...control,
    acquire: (request): ReturnType<SandboxControl["acquire"]> => {
      const parsed = schema.safeParse(request.input);
      const repoKey = parsed.data?.requirements.repoKey;
      if (!parsed.success || (repoKey !== undefined && allowed.has(repoKey))) {
        return control.acquire(request);
      }
      return Promise.resolve({ ok: true, data: repositoryRefusal });
    },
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

export async function createMeasuredSandboxService(
  input: SandboxServiceInput,
): Promise<RunningSandboxService> {
  const { cellRoot, workspaceRoot, dependencyRoot, dependencyCacheRoot } = input.settings;
  const historyDb =
    input.guard === undefined && input.hostFacts === undefined
      ? new Database(guardHistoryPath(input.settings.leaseDatabasePath))
      : undefined;
  const history =
    historyDb === undefined ? undefined : createGuardHistory(historyDb, GUARD_HISTORY_MAX_ROWS);
  const guard =
    historyDb === undefined
      ? undefined
      : createDecodeGuard({
          thresholds: input.settings.guard,
          ...(history === undefined ? {} : { history }),
          cpuQuotaPct: input.settings.pool.cpuQuotaPct,
          throttleEnabled:
            input.settings.cgroupParent === GUARD_SLICE && input.settings.pool.cpuQuotaPct > 0,
          observe: createPassiveObserver(),
          probe: createDecodeProbe({
            url: input.settings.guard.probe.url,
            tokens: input.settings.guard.probe.tokens,
          }),
          setQuota: createSliceThrottle(),
          nowMs: Date.now,
        });
  let running: RunningSandboxService;
  try {
    running = await createSandboxService({
      ...input,
      ...(guard === undefined || historyDb === undefined
        ? {}
        : { guard: withGuardHistory(guard, historyDb) }),
      hostFacts:
        input.hostFacts ??
        createMeasuredHostFacts({
          platform: process.platform,
          ...(guard === undefined
            ? {}
            : {
                guardBand: (): GuardBand => guard.band(),
                guardProbes: (): HostReport["guard"]["probes"] => guard.probes(),
              }),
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
  } catch (error) {
    historyDb?.close();
    throw error;
  }
  return { ...running, ...(history === undefined ? {} : { guardHistory: history }) };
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
    const { AcquireRequestSchema } = await import("@cell/contract");
    const platform = input.platform ?? process.platform;
    const backends =
      input.backends ?? backendsForPlatform(platform, backendOptions(settings, input.runtime));
    const facts = input.hostFacts ?? unmeasuredHostFacts(platform);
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
    const relay = await startDataPlaneRelay({
      socketPath: dataPlaneSocketPath(settings.cellRoot),
      handle: (request) => service.handle(request),
    }).catch(async (error: unknown) => {
      await service.close();
      throw error;
    });
    input.guard?.start({
      wake: () => {
        service.control.wake();
      },
      leases: createGuardLeases(
        service.control,
        bridge.clientBearer,
        clientIds,
        recordSandboxPreemption,
      ),
    });
    const revoked = createRevokedClientReaper(service.control, bridge, configuredClients(input));
    const closeSweep = startSandboxSweep(
      { sweep: () => sweepThenReap(service.control, revoked) },
      input.sweepIntervalMs ?? 15000,
      async () => {
        try {
          await service.close();
        } finally {
          databases.delete(databasePath);
        }
      },
    );
    let closing: Promise<void> | undefined;
    async function close(): Promise<void> {
      try {
        await input.guard?.stop();
      } catch (error) {
        console.warn("[sandbox] guard stop failed:", error);
      }
      await relay.close();
      await closeSweep();
    }
    return {
      service: {
        control: restrictRepositories(
          service.control,
          settings.repoAllowlist,
          AcquireRequestSchema,
        ),
        clientBearer: bridge.clientBearer,
        operatorBearer: bridge.operatorBearer,
        clientIds,
      },
      close: () => (closing ??= close()),
    };
  } catch (error) {
    databases.delete(databasePath);
    throw error;
  }
}
