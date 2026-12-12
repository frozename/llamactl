import type { SandboxKind } from "@cell/contract";
import type {
  BackendProbe,
  IsolationBackend,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
  WorkspaceTreeUsage,
} from "@cell/executor";

import { needsWholeUnit, readEnv, resolveRoot, SyncUnavailable } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { getgid, getuid } from "node:process";

import type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  SpawnInArgs,
} from "./types.js";

import { ContainerLifecycle, type InvocationState, type RemovalResult } from "./container.js";
import { LinuxDependencies } from "./dependency-preparer.js";
import { execCommand, type ExecutionArgs } from "./execution.js";
import {
  createHelperLauncher,
  type HelperLauncher,
  type HelperRuntime,
} from "./helper-launcher.js";
import { leaseHandle } from "./lease.js";
import { LinuxProbe } from "./probe.js";
import {
  type CommandRequest,
  type CommandResult,
  runPodmanProcess,
  type StreamCommandRequest,
  type StreamingCommandResult,
  streamPodmanProcess,
} from "./process.js";
import { LeaseTeardown } from "./teardown.js";
import {
  assertValidExecId,
  confinedPath,
  confinedWorkspace,
  isDigestImage,
  isSystemdSliceName,
  makeWorkspaceDirectory,
  realPath,
  safeLeaseName,
  safeVolumeSource,
} from "./validation.js";
import { linuxWorkspaceApplier, WorkspaceBatchGate } from "./workspace-applier.js";
import { workspaceMarkerAction } from "./workspace-helper-process.js";
import { WorkspaceRemoval } from "./workspace-removal.js";
import "./helper-entry.js";

export { ContainerLifecycle } from "./container.js";
export { runDependencyHelper } from "./dependency-helper-process.js";
export { dependencyHelperMain } from "./dependency-helper.js";
export type {
  DependencyFetcher,
  DependencyFetchOutcome,
  DependencyFetchRequest,
} from "./dependency-preparer.js";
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
export { LeaseTeardown } from "./teardown.js";
export type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  LinuxHelperEntry,
  SpawnInArgs,
} from "./types.js";
export { safeLeaseName } from "./validation.js";

export type LinuxBackendConfiguration = Partial<
  Omit<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">
> &
  Pick<LinuxBackendOptions, "imageAllowlist" | "envAllowlist">;

export interface LinuxBackendInternals {
  readonly helperRuntime?: HelperRuntime;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
}

type LaunchControls = Pick<
  StreamCommandRequest,
  "signal" | "afterExit" | "onHostDrainBound" | "onBackendDeadline" | "outputMaxBytes" | "timeoutMs"
>;

const TIMEOUT_MS = { management: 30_000, workspaceInspection: 60_000 };
// Leave the executor time to fire its deadline before the backend backstop can fire.
const BACKEND_BACKSTOP_GRACE_MS = 1_000;

/** Rootless Podman backend with one fresh container per lease. */
export class LinuxContainerBackend implements IsolationBackend {
  readonly flavour = "linux-container" as const;
  private readonly root: string;
  private readonly workspaceRoot: string;
  private readonly dependencyRoot: string;
  private readonly images: ReadonlySet<string>;
  private readonly podmanPath: string;
  private readonly childEnvironment: Readonly<Record<string, string>>;
  private readonly serviceUid: number;
  private readonly serviceGid: number;
  private readonly identityProvider: () => { readonly uid: number; readonly gid: number };
  private readonly envAllowlist: ReadonlySet<string>;
  private readonly cgroupParentSlice: string | undefined;
  private readonly idSource: () => string;
  private readonly probeInfoTimeoutMs: number;
  private readonly workspaceStagingTimeoutMs: number;
  private readonly workspaceInspectionTimeoutMs: number;
  private readonly kinds = new Map<string, SandboxKind>();
  private readonly suspended = new Set<string>();
  private readonly dependencies: LinuxDependencies;
  private readonly retiredLeases = new Set<string>();
  private readonly invocations = new Map<string, Map<string, InvocationState>>();
  private readonly teardown = new LeaseTeardown();
  private readonly workspaceGate = new WorkspaceBatchGate();
  private readonly workspaceRemoval: WorkspaceRemoval;
  private readonly helperLauncher: HelperLauncher;
  private readonly lifecycle: ContainerLifecycle;
  private readonly run: (request: CommandRequest) => Promise<CommandResult>;
  private readonly storageRoot: string;
  private readonly runRoot: string;

  constructor(options: LinuxBackendOptions, internals: LinuxBackendInternals = {}) {
    this.root = options.root ?? resolveRoot();
    if (!isAbsolute(this.root)) throw new Error("state root must be absolute");
    if (
      ![
        options.workspaceRoot,
        options.dependencyRoot,
        options.home,
        options.configHome,
        options.containersConfig,
      ].every(isAbsolute)
    ) {
      throw new Error("backend roots must be absolute");
    }
    if (
      !confinedPath(options.workspaceRoot, this.root) ||
      !safeVolumeSource(options.dependencyRoot)
    )
      throw new Error("workspace and dependency roots must be safe volume sources");
    if (
      ![options.home, options.configHome, options.containersConfig].every((path) =>
        confinedPath(path, this.root),
      )
    )
      throw new Error("Podman configuration paths must be beneath the state root");
    if (!isAbsolute(options.podmanPath)) throw new Error("Podman path must be absolute");
    this.helperLauncher = createHelperLauncher(
      options.helperEntry,
      options.serviceUid,
      internals.helperRuntime,
    );
    if (options.cgroupParentSlice !== undefined && !isSystemdSliceName(options.cgroupParentSlice))
      throw new Error("cgroup parent must be a systemd slice name");
    const serviceIdentity = options.identityProvider();
    const serviceUid = new Intl.NumberFormat("en-US", {
      useGrouping: false,
      maximumFractionDigits: 0,
    }).format(serviceIdentity.uid);
    this.workspaceRoot = options.workspaceRoot;
    this.dependencyRoot = options.dependencyRoot;
    this.images = new Set(options.imageAllowlist);
    this.podmanPath = options.podmanPath;
    this.childEnvironment = {
      HOME: options.home,
      XDG_CONFIG_HOME: options.configHome,
      CONTAINERS_CONF: options.containersConfig,
      PATH: "/usr/bin:/bin",
      XDG_RUNTIME_DIR: `/run/user/${serviceUid}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${serviceUid}/bus`,
    };
    this.serviceUid = options.serviceUid;
    this.serviceGid = options.serviceGid;
    this.identityProvider = options.identityProvider;
    this.envAllowlist = new Set(options.envAllowlist);
    if (options.envAllowlist.some((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)))
      throw new Error("invalid command environment allowlist");
    this.cgroupParentSlice = options.cgroupParentSlice;
    this.idSource = options.idSource ?? randomUUID;
    this.probeInfoTimeoutMs = options.probeInfoTimeoutMs ?? TIMEOUT_MS.management;
    this.workspaceStagingTimeoutMs = options.workspaceStagingTimeoutMs ?? TIMEOUT_MS.management;
    this.workspaceInspectionTimeoutMs =
      options.workspaceInspectionTimeoutMs ?? TIMEOUT_MS.workspaceInspection;
    if (
      !Number.isSafeInteger(this.workspaceStagingTimeoutMs) ||
      this.workspaceStagingTimeoutMs <= 0
    )
      throw new Error("workspace staging deadline must be a positive integer");
    if (
      !Number.isSafeInteger(this.workspaceInspectionTimeoutMs) ||
      this.workspaceInspectionTimeoutMs <= 0
    )
      throw new Error("workspace inspection deadline must be a positive integer");
    this.storageRoot = join(this.root, "podman", "root");
    this.runRoot = `/run/user/${serviceUid}/cell-podman`;
    if (this.runRoot.length > 50) throw new Error("Podman runroot exceeds the 50 character limit");
    this.run = internals.run ?? runPodmanProcess;
    this.workspaceRemoval = new WorkspaceRemoval(
      this.workspaceRoot,
      this.helperLauncher,
      (argv) => this.base(argv),
      this.run,
      options.workspaceGcTimeoutMs,
    );
    this.dependencies = new LinuxDependencies(this.root, options, {
      base: this.base.bind(this),
      run: this.run,
      launcher: this.helperLauncher,
    });
    this.lifecycle = new ContainerLifecycle({
      base: (argv: readonly string[], extras?: Partial<CommandRequest>): CommandRequest =>
        this.base(argv, extras),
      run: this.run,
      dependencyRoot: this.dependencyRoot,
      cgroupParentSlice: this.cgroupParentSlice,
      kinds: this.kinds,
      invocations: this.invocations,
      retiredLeases: this.retiredLeases,
      suspended: this.suspended,
      teardown: this.teardown,
      workspaceGate: this.workspaceGate,
      cancelWorkspaceBatch: (leaseId: string): Promise<void> => this.cancelWorkspaceBatch(leaseId),
    });
  }

  private base(argv: readonly string[], extras: Partial<CommandRequest> = {}): CommandRequest {
    return {
      argv: [this.podmanPath, "--root", this.storageRoot, "--runroot", this.runRoot, ...argv],
      env: this.childEnvironment,
      timeoutMs: TIMEOUT_MS.management,
      ...extras,
    };
  }

  async probe(): Promise<BackendProbe> {
    return await new LinuxProbe({
      images: this.images,
      run: this.run,
      base: this.base.bind(this),
      storageRoot: this.storageRoot,
      runRoot: this.runRoot,
      idSource: this.idSource,
      workspaceRoot: this.workspaceRoot,
      dependencyRoot: this.dependencyRoot,
      cgroupParentSlice: this.cgroupParentSlice,
      identityProvider: this.identityProvider,
      serviceUid: this.serviceUid,
      serviceGid: this.serviceGid,
      probeInfoTimeoutMs: this.probeInfoTimeoutMs,
      remove: this.lifecycle.remove.bind(this.lifecycle),
      removeProbeWorkspace: this.lifecycle.removeProbeWorkspace.bind(this.lifecycle),
    }).probe();
  }

  async createWorkspace(leaseId: string): Promise<string> {
    safeLeaseName(leaseId);
    const workspace = join(this.workspaceRoot, leaseId);
    await makeWorkspaceDirectory(workspace);
    return workspace;
  }

  async createLease(options: IsolationLeaseOptions): Promise<IsolationUnit> {
    const { leaseId, kind, limits, workspaceRoot } = options;
    const image = options.image ?? this.defaultLeaseImage();
    const args = { leaseId, kind, limits, image };
    this.validateUnit(args);
    const workspace = await confinedWorkspace(workspaceRoot, this.workspaceRoot, leaseId);
    await this.lifecycle.create(args, workspace);
    try {
      await this.lifecycle.start(leaseId);
    } catch (error) {
      await this.releaseFailedStart(leaseId, error);
      throw error;
    }
    const assertCurrentLease = this.workspaceGate.registerLease(leaseId);
    return leaseHandle({
      spawn: async (spawn, assertOpen) => await this.spawnLease(leaseId, spawn, assertOpen),
      knowsExec: (id) => this.invocations.get(leaseId)?.has(id) === true,
      stop: (id, release) => this.stopExecution(leaseId, kind, id, release),
      release: () => this.releaseUnit(leaseId),
      ...this.dependencies.attach(this.lifecycle, args, workspace, () => {
        this.assertWorkspaceAvailable(leaseId);
      }),
      applier: (assertOpen) =>
        linuxWorkspaceApplier(
          {
            leaseId,
            workspace,
            launcher: this.helperLauncher,
            gate: this.workspaceGate,
            assertAvailable: () => {
              assertCurrentLease();
              assertOpen();
              this.assertWorkspaceAvailable(leaseId);
            },
            retire: () => {
              this.retiredLeases.add(leaseId);
            },
            command: (argv) => this.base(argv),
            run: this.run,
            timeoutMs: this.workspaceStagingTimeoutMs,
            inspectionTimeoutMs: this.workspaceInspectionTimeoutMs,
          },
          options.workspaceStorageRemaining,
        ),
    });
  }
  private assertWorkspaceAvailable(leaseId: string): void {
    this.assertNotRetired(leaseId);
    if (!this.kinds.has(leaseId) || this.teardown.busy(leaseId) || this.suspended.has(leaseId))
      throw new SyncUnavailable("workspace lease is stopping or closed");
    for (const { state } of this.invocations.get(leaseId)?.values() ?? []) {
      if (state === "pending" || state === "launched")
        throw new SyncUnavailable("cannot synchronize workspace while an invocation is running");
    }
  }
  private async cancelWorkspaceBatch(leaseId: string): Promise<void> {
    if (!(await this.workspaceGate.cancel(leaseId))) this.retiredLeases.add(leaseId);
  }
  private defaultLeaseImage(): string {
    const [image] = this.images;
    if (this.images.size !== 1 || image === undefined)
      throw new Error(
        "createLease requires an explicit image unless exactly one image is allowlisted",
      );
    return image;
  }

  private async releaseFailedStart(leaseId: string, startup: unknown): Promise<void> {
    try {
      await this.releaseUnit(leaseId);
    } catch (cleanup) {
      throw new AggregateError([startup, cleanup], "slot must be retired: failed lease release", {
        cause: cleanup,
      });
    }
  }

  async createUnit(args: CreateUnitArgs): Promise<void> {
    this.validateUnit(args);
    const workspace = join(this.workspaceRoot, args.leaseId);
    await makeWorkspaceDirectory(workspace);
    try {
      await this.lifecycle.create(args, workspace);
    } catch (error) {
      await this.removeProbeWorkspace(workspace);
      throw error;
    }
  }

  private validateUnit(args: CreateUnitArgs): void {
    safeLeaseName(args.leaseId);
    this.assertNotRetired(args.leaseId);
    if (
      !["check", "build", "terminal", "scratch"].includes(args.kind) ||
      (args.runtimeNetwork !== undefined && args.runtimeNetwork !== "none")
    )
      throw new Error("unsupported sandbox policy");
    if (!isDigestImage(args.image) || !this.images.has(args.image))
      throw new Error("image is not allowlisted");
  }

  async startUnit(leaseId: string): Promise<void> {
    safeLeaseName(leaseId);
    try {
      await this.lifecycle.start(leaseId);
    } catch (error) {
      await this.releaseFailedStart(leaseId, error);
      throw error;
    }
  }

  async spawnIn(args: SpawnInArgs): Promise<CommandResult> {
    const execution = await this.prepareExecution(args, this.directProcessControls(args));
    this.markLaunched(execution.invocation);
    try {
      return await this.run(execution.request);
    } catch (error) {
      this.markFailed(execution.invocation);
      return await this.handleExecFailure(error, args, execution.kind);
    }
  }

  async spawnInStream(args: ExecutionArgs): Promise<StreamingCommandResult> {
    const execution = await this.prepareExecution(args, this.directProcessControls(args));
    this.markLaunched(execution.invocation);
    try {
      const result = streamPodmanProcess(execution.request);
      return {
        ...result,
        exited: result.exited.catch(async (error: unknown): Promise<never> => {
          return await this.handleExecFailure(error, args, execution.kind);
        }),
      };
    } catch (error) {
      this.markFailed(execution.invocation);
      return await this.handleExecFailure(error, args, execution.kind);
    }
  }

  private async spawnLease(
    leaseId: string,
    options: IsolationSpawnOptions,
    assertOpen: () => void,
  ): Promise<IsolationChild> {
    assertOpen();
    const args = { ...options, leaseId };
    const { request, invocation } = await this.prepareExecution(args, {
      // The quota belongs to runExec, which also classifies bytes beyond the cap.
      outputMaxBytes: Number.POSITIVE_INFINITY,
      timeoutMs: args.limits.timeoutS * 1000 + BACKEND_BACKSTOP_GRACE_MS,
      onBackendDeadline: async () => {
        console.error("Podman lease backstop fired before executor exit was observed (rc 124)");
        if (!args.signal.aborted && this.invocations.get(leaseId)?.get(args.execId) === invocation)
          await this.stopExecution(leaseId, this.kinds.get(leaseId), args.execId);
      },
    });
    try {
      assertOpen();
      // runExec proves the stop itself. Aborting the Podman client could race the stop scan.
      if (args.signal.aborted) throw new Error("invocation cancelled before launch");
      this.markLaunched(invocation);
      const { stdout, stderr, exited } = streamPodmanProcess(request);
      return {
        stdout,
        stderr,
        exited: exited.then(({ rc, cpuS, peakRssKiB }) => ({ rc, cpuS, peakRssKiB })),
      };
    } catch (error) {
      this.markFailed(invocation);
      throw error;
    }
  }

  private directProcessControls(args: ExecutionArgs): LaunchControls {
    const kind = this.kinds.get(args.leaseId);
    const stop = async (required: boolean): Promise<void> => {
      if (required || needsWholeUnit(kind))
        await this.stopExecution(args.leaseId, kind, args.execId);
    };
    const stopOnBound = async (): Promise<void> => {
      await stop(true);
    };
    return {
      outputMaxBytes: args.limits.outputMaxBytes,
      timeoutMs: args.limits.timeoutS * 1000,
      signal: args.signal,
      afterExit: async (): Promise<void> => {
        await stop(args.signal.aborted);
      },
      onHostDrainBound: stopOnBound,
      onBackendDeadline: stopOnBound,
    };
  }

  private async prepareExecution<Input extends NonNullable<StreamCommandRequest["stdin"]>>(
    args: ExecutionArgs<Input>,
    controls: LaunchControls,
  ): Promise<{
    readonly request: Omit<StreamCommandRequest, "stdin"> & { readonly stdin?: Input };
    readonly kind: SandboxKind | undefined;
    readonly invocation: InvocationState;
  }> {
    const container = safeLeaseName(args.leaseId);
    this.workspaceGate.assertIdle(args.leaseId);
    assertValidExecId(args.execId);
    this.assertNotRetired(args.leaseId);
    if (this.suspended.has(args.leaseId))
      throw new Error("isolation unit is suspended for dependency prepare");
    const command = execCommand(args, container, this.childEnvironment, this.envAllowlist);
    const entries = this.invocations.get(args.leaseId) ?? new Map<string, InvocationState>();
    if (entries.has(args.execId)) throw new Error("duplicate exec id");
    const invocation: InvocationState = { state: "pending" };
    entries.set(args.execId, invocation);
    this.invocations.set(args.leaseId, entries);
    // Let a competing stop cancel a registered invocation before it can launch.
    await Promise.resolve();
    return {
      kind: this.kinds.get(args.leaseId),
      invocation,
      request: {
        ...command,
        argv: this.base(command.argv).argv,
        ...controls,
        ...(args.stdin === null ? {} : { stdin: args.stdin }),
        onExit: (): void => {
          invocation.state = "exited";
        },
      },
    };
  }

  private markLaunched(invocation: InvocationState): void {
    if (invocation.state !== "pending") throw new Error("invocation cancelled before launch");
    invocation.state = "launched";
  }

  private markFailed(invocation: InvocationState): void {
    if (invocation.state === "pending") invocation.state = "cancelled";
    if (invocation.state === "launched") invocation.state = "exited";
  }

  private async handleExecFailure(
    error: unknown,
    args: ExecutionArgs,
    kind: SandboxKind | undefined,
  ): Promise<never> {
    if (error instanceof Error && error.message.startsWith("slot must be retired:")) {
      this.retiredLeases.add(args.leaseId);
      throw error;
    }
    if (this.retiredLeases.has(args.leaseId)) throw error;
    if (needsWholeUnit(kind) || args.signal.aborted) {
      await this.stopExecution(args.leaseId, kind, args.execId);
    }
    throw error;
  }
  async execUnit(args: SpawnInArgs): Promise<CommandResult> {
    return await this.spawnIn(args);
  }
  private async stopExecution(
    leaseId: string,
    kind: SandboxKind | undefined,
    execId: string | undefined,
    release = (): Promise<void> => this.releaseUnit(leaseId),
  ): Promise<void> {
    if (needsWholeUnit(kind)) {
      await this.lifecycle.provenCleanup(leaseId, () => this.reap(leaseId));
    } else if (execId !== undefined) {
      await this.stopInvocation(leaseId, execId);
    } else {
      await release();
    }
  }

  private assertNotRetired(leaseId: string): void {
    if (this.retiredLeases.has(leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
  }

  async killUnit(leaseId: string): Promise<boolean> {
    safeLeaseName(leaseId);
    try {
      await this.releaseUnit(leaseId);
      return true;
    } catch {
      return false;
    }
  }

  async releaseUnit(leaseId: string): Promise<void> {
    await this.lifecycle.release(leaseId);
    this.suspended.delete(leaseId);
  }

  async reap(leaseId: string): Promise<void> {
    await this.lifecycle.reap(leaseId);
  }

  /** Stops one invocation's process tree inside its lease. */
  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    return await this.lifecycle.stopInvocation(leaseId, execId);
  }
  async hasUnfinishedWorkspacePublish(leaseId: string): Promise<boolean> {
    const parent = await realPath(this.workspaceRoot);
    const command = (argv: readonly string[]): CommandRequest => this.base(argv);
    return await workspaceMarkerAction(
      this.helperLauncher,
      "pending",
      parent,
      leaseId,
      command,
      this.run,
      this.workspaceStagingTimeoutMs,
    );
  }
  measureWorkspaceTree(leaseId: string): Promise<WorkspaceTreeUsage | undefined> {
    return this.workspaceRemoval.measure(leaseId);
  }
  removeWorkspaceTree(leaseId: string): Promise<void> {
    return this.workspaceRemoval.remove(leaseId, this.workspaceStagingTimeoutMs);
  }
  async cleanup(leaseId: string): Promise<void> {
    await this.releaseUnit(leaseId);
  }
  private async removeProbeWorkspace(path: string): Promise<RemovalResult> {
    return await this.lifecycle.removeProbeWorkspace(path);
  }
}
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
