import type { Resources, SandboxKind } from "@cell/contract";
import type { BackendProbe, RegistryConfig } from "@cell/executor";

import type { DependencyFetcher } from "./dependency-preparer.js";

/**
 * How the Linux backend launches its two helper processes inside `podman unshare`.
 * Omit to run the helper sources next to this module with the current Bun (source checkouts only).
 */
export interface LinuxHelperEntry {
  /** Absolute host path of the executable to run. For a compiled host, pass `process.execPath`. */
  readonly executable: string;
  /**
   * Absolute host path of the host's bundled entry script, when the host runs as
   * `bun <script>` rather than as a compiled binary. Omit for a compiled binary.
   */
  readonly script?: string;
}

export interface LinuxBackendOptions {
  readonly root?: string;
  readonly workspaceRoot: string;
  readonly dependencyRoot: string;
  /** Absolute cache root under root. Defaults to the dependency-cache subdirectory. */
  readonly dependencyCacheRoot?: string;
  /** Without node registry configuration, dependency preparation is unavailable. */
  readonly registry?: RegistryConfig;
  /** Overrides the default rootless Podman fetch unit, which is used whenever `registry` is set. */
  readonly dependencyFetcher?: DependencyFetcher;
  /** Parent of per-fill proxy control directories. Default `/run/user/<serviceUid>/cell-fetch`. Absolute, at most 64 bytes. */
  readonly dependencyFetchControlRoot?: string;
  /** Deadline for one fetch unit run (`podman start --attach`). Default 600_000 ms. */
  readonly dependencyFetchTimeoutMs?: number;
  readonly imageAllowlist: readonly string[];
  readonly podmanPath: string;
  /** Launch helpers through the host entry point instead of from source. */
  readonly helperEntry?: LinuxHelperEntry;
  readonly home: string;
  readonly configHome: string;
  readonly containersConfig: string;
  readonly serviceUid: number;
  readonly serviceGid: number;
  readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  readonly idSource?: () => string;
  readonly envAllowlist: readonly string[];
  /** Bound on the probe's `podman info`; a cold rootless start can take several seconds. Default 30 s. */
  readonly probeInfoTimeoutMs?: number;
  /** Deadline for workspace helper upload and staging, not publication. Default 30 s. */
  readonly workspaceStagingTimeoutMs?: number;
  /** Deadline for read-only workspace inspection, including hashing and startup. Default 60 s. */
  readonly workspaceInspectionTimeoutMs?: number;
  /** Deadline per workspace tree measurement or removal. Default 300 s. */
  readonly workspaceGcTimeoutMs?: number;
  /** systemd slice verified by the probe and passed as the cgroup parent. */
  readonly cgroupParentSlice?: string;
  /** "report" (default) only reports storageLimit; "required" makes the probe unavailable when storageLimit is "unenforced". */
  readonly storageIsolation?: StorageIsolation;
}

export interface CreateUnitArgs {
  readonly leaseId: string;
  readonly kind: SandboxKind;
  readonly limits: Resources;
  readonly image: string;
  readonly runtimeNetwork?: "none" | "brokered" | "lease-private" | "open";
}

/** Outcome of a public invocation stop. `"unproven"` means the lease's slot must be retired. */
export type InvocationStopResult = "proven" | "unproven";

/** Storage-limit posture of the filesystem layout the backend reports. */
export type StorageLimitStatus = "enforced" | "separated" | "unenforced";

export type StorageIsolation = "report" | "required";

export interface LinuxBackendProbe extends BackendProbe {
  readonly storageLimit?: StorageLimitStatus;
}

export interface SpawnInArgs {
  readonly leaseId: string;
  /** Addresses this invocation for `stopInvocation`; validated like a lease id. */
  readonly execId: string;
  readonly argv: readonly [string, ...string[]];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
  readonly stdin: Uint8Array | null;
  readonly limits: Resources;
  readonly signal: AbortSignal;
}
