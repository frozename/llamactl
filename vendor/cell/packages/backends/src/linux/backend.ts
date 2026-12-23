import type { SandboxKind } from "@cell/contract";
import type {
  IsolationBackend,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationSpawnOptions,
  IsolationUnit,
  WorkspaceTreeUsage,
} from "@cell/executor";

import { needsWholeUnit, SyncUnavailable } from "@cell/executor";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import type { HelperLauncher, HelperRuntime } from "./helper-launcher.js";
import type {
  CreateUnitArgs,
  InvocationStopResult,
  LinuxBackendOptions,
  LinuxBackendProbe,
  SpawnInArgs,
  StorageIsolation,
} from "./types.js";

import { resolveBackendSettings, TIMEOUT_MS } from "./backend-options.js";
import { ContainerLifecycle, type InvocationState, type RemovalResult } from "./container.js";
import { configuredCacheRoot } from "./dependency-cache.js";
import { LinuxDependencies } from "./dependency-preparer.js";
import { markFailed, markLaunched, removeExecEnvFile, writeExecEnvFile } from "./exec-env-file.js";
import { execCommand, type ExecutionArgs } from "./execution.js";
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
import { defaultStorageProber, type StorageProber } from "./storage-limit.js";
import { LeaseTeardown } from "./teardown.js";
import {
  assertValidExecId,
  confinedWorkspace,
  isDigestImage,
  makeWorkspaceDirectory,
  realPath,
  safeLeaseName,
} from "./validation.js";
import { linuxWorkspaceApplier, WorkspaceBatchGate } from "./workspace-applier.js";
import { workspaceMarkerAction } from "./workspace-helper-process.js";
import { WorkspaceRemoval } from "./workspace-removal.js";

export interface LinuxBackendInternals {
  readonly helperRuntime?: HelperRuntime;
  readonly run?: (request: CommandRequest) => Promise<CommandResult>;
  readonly storageProber?: StorageProber;
}

type LaunchControls = Pick<
  StreamCommandRequest,
  "signal" | "afterExit" | "onHostDrainBound" | "onBackendDeadline" | "outputMaxBytes" | "timeoutMs"
>;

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
  private readonly execEnvDir: string;
  private readonly dependencyCacheRoot: string;
  private readonly storageIsolation: StorageIsolation;
  private readonly storageProber: StorageProber;

  constructor(options: LinuxBackendOptions, internals: LinuxBackendInternals = {}) {
    const settings = resolveBackendSettings(options, internals.helperRuntime);
    this.root = settings.root;
    this.workspaceRoot = settings.workspaceRoot;
    this.dependencyRoot = settings.dependencyRoot;
    this.images = settings.images;
    this.podmanPath = settings.podmanPath;
    this.childEnvironment = settings.childEnvironment;
    this.serviceUid = settings.serviceUid;
    this.serviceGid = settings.serviceGid;
    this.identityProvider = settings.identityProvider;
    this.envAllowlist = settings.envAllowlist;
    this.cgroupParentSlice = settings.cgroupParentSlice;
    this.idSource = settings.idSource;
    this.probeInfoTimeoutMs = settings.probeInfoTimeoutMs;
    this.workspaceStagingTimeoutMs = settings.workspaceStagingTimeoutMs;
    this.workspaceInspectionTimeoutMs = settings.workspaceInspectionTimeoutMs;
    this.helperLauncher = settings.helperLauncher;
    this.storageIsolation = settings.storageIsolation;
    this.storageProber = internals.storageProber ?? defaultStorageProber;
    this.storageRoot = settings.storageRoot;
    this.runRoot = settings.runRoot;
    this.execEnvDir = settings.execEnvDir;
    this.run = internals.run ?? runPodmanProcess;
    this.workspaceRemoval = new WorkspaceRemoval(
      this.workspaceRoot,
      this.helperLauncher,
      (argv) => this.base(argv),
      this.run,
      options.workspaceGcTimeoutMs,
    );
    this.dependencyCacheRoot = configuredCacheRoot(this.root, options);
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

  async probe(): Promise<LinuxBackendProbe> {
    return await new LinuxProbe({
      images: this.images,
      run: this.run,
      base: this.base.bind(this),
      storageRoot: this.storageRoot,
      runRoot: this.runRoot,
      idSource: this.idSource,
      workspaceRoot: this.workspaceRoot,
      dependencyRoot: this.dependencyRoot,
      dependencyCacheRoot: this.dependencyCacheRoot,
      storageIsolation: this.storageIsolation,
      storageProber: this.storageProber,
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
    try {
      markLaunched(execution.invocation);
      return await this.run(execution.request);
    } catch (error) {
      if (execution.invocation.state === "cancelled") throw error;
      markFailed(execution.invocation);
      return await this.handleExecFailure(error, args, execution.kind);
    } finally {
      await removeExecEnvFile(this.root, execution.envFile);
    }
  }

  async spawnInStream(args: ExecutionArgs): Promise<StreamingCommandResult> {
    const execution = await this.prepareExecution(args, this.directProcessControls(args));
    try {
      markLaunched(execution.invocation);
      const result = streamPodmanProcess(execution.request);
      return {
        ...result,
        exited: result.exited.catch(async (error: unknown): Promise<never> => {
          return await this.handleExecFailure(error, args, execution.kind);
        }),
      };
    } catch (error) {
      await removeExecEnvFile(this.root, execution.envFile);
      if (execution.invocation.state === "cancelled") throw error;
      markFailed(execution.invocation);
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
    const { request, invocation, envFile } = await this.prepareExecution(args, {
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
      markLaunched(invocation);
      const { stdout, stderr, exited } = streamPodmanProcess(request);
      return {
        stdout,
        stderr,
        exited: exited.then(({ rc, cpuS, peakRssKiB }) => ({ rc, cpuS, peakRssKiB })),
      };
    } catch (error) {
      markFailed(invocation);
      await removeExecEnvFile(this.root, envFile);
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
    readonly envFile: string | undefined;
  }> {
    const container = safeLeaseName(args.leaseId);
    this.workspaceGate.assertIdle(args.leaseId);
    assertValidExecId(args.execId);
    this.assertNotRetired(args.leaseId);
    if (this.suspended.has(args.leaseId))
      throw new Error("isolation unit is suspended for dependency prepare");
    const envFilePath = join(this.execEnvDir, randomUUID());
    const command = execCommand(
      args,
      container,
      this.childEnvironment,
      this.envAllowlist,
      envFilePath,
    );
    const entries = this.invocations.get(args.leaseId) ?? new Map<string, InvocationState>();
    if (entries.has(args.execId)) throw new Error("duplicate exec id");
    const invocation: InvocationState = { state: "pending" };
    entries.set(args.execId, invocation);
    this.invocations.set(args.leaseId, entries);
    // Let a competing stop cancel a registered invocation before it can launch.
    await Promise.resolve();
    let envFile: string | undefined;
    if (Object.keys(args.env).length > 0) {
      try {
        await writeExecEnvFile(this.root, this.execEnvDir, envFilePath, args.env);
        envFile = envFilePath;
      } catch (error) {
        if (invocation.state === "pending") entries.delete(args.execId);
        throw error;
      }
    }
    return {
      kind: this.kinds.get(args.leaseId),
      invocation,
      envFile,
      request: {
        ...command,
        argv: this.base(command.argv).argv,
        ...controls,
        ...(args.stdin === null ? {} : { stdin: args.stdin }),
        onExit: (): void => {
          invocation.state = "exited";
          void removeExecEnvFile(this.root, envFile);
        },
      },
    };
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
