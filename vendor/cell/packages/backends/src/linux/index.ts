import type { IsolationBackend } from "@cell/executor";

import { readEnv, resolveRoot } from "@cell/executor";
import { join } from "node:path";
import { getgid, getuid } from "node:process";

import type { LinuxBackendOptions } from "./types.js";

import { LinuxContainerBackend } from "./backend.js";
import "./helper-entry.js";

export { LinuxContainerBackend } from "./backend.js";
export type { LinuxBackendInternals } from "./backend.js";
export { ContainerLifecycle } from "./container.js";
export { runDependencyHelper } from "./dependency-helper-process.js";
export { dependencyHelperMain } from "./dependency-helper.js";
export type {
  DependencyFetcher,
  DependencyFetchOutcome,
  DependencyFetchRequest,
} from "./dependency-preparer.js";
export { isAllowedCommandEnvironment, isHostAffectingEnvironmentKey } from "./environment.js";
export { FETCH_UNIT_PREFIX, fetchUnitName, podmanFetchArgv } from "./fetch-argv.js";
export { FETCH_DRIVER_START_FAILED, fetchBunfig, fetchDriverSource } from "./fetch-driver.js";
export { type FetchLease, FetchUnit } from "./fetch-unit.js";
export { createHelperLauncher, type HelperRuntime } from "./helper-launcher.js";
export { dispatchCellHelper } from "./helper-wiring.js";
export { leaseMountsReason, podmanCreateArgv, probeMountsReason } from "./paths.js";
export { runPodmanProcess } from "./process.js";
export type {
  CommandRequest,
  CommandResult,
  StreamCommandRequest,
  StreamingCommandResult,
} from "./process.js";
export { registryProxyPlan } from "./registry-proxy-request.js";
export {
  type RegistryProxy,
  type RegistryProxyOptions,
  type RegistryProxyStats,
  startRegistryProxy,
} from "./registry-proxy.js";
export {
  defaultStorageProber,
  mountHasProjectQuota,
  STORAGE_ISOLATION_REQUIRED_DETAIL,
  storageLimitStatus,
  type StorageProber,
} from "./storage-limit.js";
export { LeaseTeardown } from "./teardown.js";
export type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  LinuxBackendProbe,
  LinuxHelperEntry,
  SpawnInArgs,
  StorageIsolation,
  StorageLimitStatus,
} from "./types.js";
export { safeLeaseName } from "./validation.js";

export type LinuxBackendConfiguration = Partial<
  Omit<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">
> &
  Pick<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">;

/** Backend exposed by the Linux platform dispatch. */
export function linuxBackends(options: LinuxBackendConfiguration): readonly IsolationBackend[] {
  const root = options.root ?? readEnv("CELL_ROOT") ?? resolveRoot();
  const identityProvider = (): { readonly uid: number; readonly gid: number } => {
    const uid = getuid?.();
    const gid = getgid?.();
    if (uid === undefined || gid === undefined)
      throw new Error("Linux service identity is unavailable");
    return { uid, gid };
  };
  const serviceIdentity = identityProvider();
  return [
    new LinuxContainerBackend({
      ...options,
      root,
      workspaceRoot: options.workspaceRoot ?? join(root, "workspaces"),
      dependencyRoot: options.dependencyRoot ?? join(root, "dependencies"),
      dependencyCacheRoot: options.dependencyCacheRoot ?? join(root, "dependency-cache"),
      podmanPath: options.podmanPath ?? "/usr/bin/podman",
      home: options.home ?? join(root, "podman", "home"),
      configHome: options.configHome ?? join(root, "podman", "config"),
      containersConfig: options.containersConfig ?? join(root, "podman", "containers.conf"),
      serviceUid: options.serviceUid ?? serviceIdentity.uid,
      serviceGid: options.serviceGid ?? serviceIdentity.gid,
      identityProvider: options.identityProvider ?? identityProvider,
    }),
  ];
}
