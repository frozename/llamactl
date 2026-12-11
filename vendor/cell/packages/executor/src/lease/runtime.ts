import type {
  DataPlaneError,
  ManifestEntry,
  PrepareRequest,
  PrepareResponse,
  SyncApplyResponse,
  SyncPlanResponse,
} from "@cell/contract";

import type {
  ExecClock,
  ExecOptions,
  IsolationChild,
  IsolationLeaseOptions,
  IsolationUnit,
  StructuredExecResult,
} from "../exec/types.js";
import type { DependencyInputLimits } from "../prepare/lockfile.js";
import type { TupleLocks } from "../prepare/locks.js";
import type { DependencyCacheStore, PrepareNetwork } from "../prepare/types.js";

import { type IsolationBackend, needsRetirement } from "../backend.js";
import { systemClock } from "../exec/clock.js";
import { execErrors, runStructuredExec } from "../exec/core.js";
import { derivePrepareNamespace } from "../prepare/cache-key.js";
import { runPrepare } from "../prepare/run.js";
import { classifyInspection } from "../workspace/inspection.js";
import {
  type ArchiveEntry,
  type LeaseState,
  SyncLeaseInvalid,
  SyncPreempted,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
  validateDesiredManifest,
  type WorkspaceApplier,
  type WorkspacePublisher,
  WorkspaceSync,
} from "../workspace/sync.js";

type Termination = Exclude<LeaseState["state"], "active">;
type WorkspaceOrigin =
  | { readonly origin: "fresh" }
  | {
      readonly origin: "restored";
      readonly manifest: readonly ManifestEntry[];
      readonly ready: boolean;
    };

export interface LeaseRuntimeOptions extends IsolationLeaseOptions {
  readonly backend: IsolationBackend;
  readonly leaseState: () => LeaseState;
  readonly now: () => number;
  readonly nextId: () => string;
  /** Fresh attests an empty per-lease directory. Restored comes from workspace recovery. */
  readonly workspace: WorkspaceOrigin;
  readonly publish: WorkspacePublisher;
  readonly beforeMutation?: (lease: string) => number;
  readonly allowedEnv: ExecOptions["allowedEnv"];
  readonly isCredentialValue: ExecOptions["isCredentialValue"];
  readonly clock?: ExecClock;
  readonly onRetire?: (reason: string) => void;
  readonly dependencyCache?: {
    readonly client: string;
    readonly store: DependencyCacheStore;
    readonly locks: TupleLocks;
    readonly prepareNetwork: PrepareNetwork;
    readonly limits?: Partial<DependencyInputLimits>;
  };
}

export type LeaseRuntimeResult<T> =
  { readonly ok: true; readonly reply: T } | { readonly ok: false; readonly error: DataPlaneError };

function failed(error: DataPlaneError): { ok: false; error: DataPlaneError } {
  return { ok: false, error };
}

function syncError(error: unknown): DataPlaneError {
  if (error instanceof SyncReject) {
    return { code: error.code, sshExit: 65, message: "Invalid workspace synchronization" };
  }
  if (error instanceof SyncQuota) {
    return { code: error.code, sshExit: 65, message: "Workspace synchronization exceeds quota" };
  }
  if (
    error instanceof SyncPreempted ||
    error instanceof SyncLeaseInvalid ||
    error instanceof SyncUnavailable
  ) {
    return execErrors[error.code];
  }
  return execErrors.unavailable;
}

function permitsSync(kind: IsolationLeaseOptions["kind"]): boolean {
  return kind === "check" || kind === "build" || kind === "eval" || kind === "macos-ui";
}

/** Owns one lease's local resources. The node supplies authoritative state and drives termination. */
export class LeaseRuntime {
  private readonly options: LeaseRuntimeOptions;
  private readonly lifetime = new AbortController();
  private unit: IsolationUnit | undefined;
  private sync: WorkspaceSync | undefined;
  private inspectedWanted: ReadonlyMap<string, number> | undefined;
  private applier: WorkspaceApplier | undefined;
  private operation: Promise<unknown> | undefined;
  private closing: Promise<void> | undefined;
  private terminated: Termination | undefined;
  private retired = false;
  private cleanupUnproven = false;

  constructor(options: LeaseRuntimeOptions) {
    this.options = options;
  }

  isReady(): boolean {
    return this.sync?.isReady() === true && this.inactive() === undefined;
  }

  canPrepare(): boolean {
    return this.unit?.dependencies !== undefined && this.options.dependencyCache !== undefined;
  }

  isBusy(): boolean {
    return this.operation !== undefined || (this.closing !== undefined && this.unit !== undefined);
  }

  isRetired(): boolean {
    return this.retired;
  }

  isCleanupUnproven(): boolean {
    return this.cleanupUnproven;
  }

  private readonly leaseState = (): LeaseState =>
    this.terminated === undefined
      ? this.options.leaseState()
      : { state: this.terminated, expiresAt: 0 };

  private leaseError(): DataPlaneError | undefined {
    const { state, expiresAt } = this.leaseState();
    if (state === "preempted") return execErrors.preempted;
    if (state !== "active" || this.options.now() >= expiresAt) return execErrors.lease_invalid;
    return undefined;
  }

  private inactive(): DataPlaneError | undefined {
    return this.leaseError() ?? (this.retired ? execErrors.unavailable : undefined);
  }

  private conflict(): DataPlaneError | undefined {
    return this.inactive() ?? (this.isBusy() ? execErrors.unavailable : undefined);
  }

  private retire(reason: string): void {
    if (this.retired) return;
    this.retired = true;
    this.options.onRetire?.(reason);
  }

  private run<T>(task: () => Promise<T>): Promise<T> {
    // Reserve exclusivity before invoking callbacks or the backend.
    const pending = Promise.resolve()
      .then(task)
      .finally(() => {
        this.operation = undefined;
      });
    this.operation = pending;
    return pending;
  }

  start(): Promise<LeaseRuntimeResult<undefined>> {
    const refusal = this.conflict();
    if (refusal !== undefined) return Promise.resolve(failed(refusal));
    if (this.unit !== undefined) return Promise.resolve({ ok: true, reply: undefined });
    return this.run(async () => await this.acquire());
  }

  private async acquire(): Promise<LeaseRuntimeResult<undefined>> {
    const { backend, leaseId, workspaceRoot, kind, limits, image, workspaceStorageRemaining } =
      this.options;
    const refusal = this.inactive();
    if (refusal !== undefined) return failed(refusal);
    if (!permitsSync(kind)) {
      return failed({
        ...execErrors.unavailable,
        message: "Lease runtime requires a workspace sync kind",
      });
    }
    if (backend.createLease === undefined) {
      return failed({ ...execErrors.unavailable, message: "Backend does not support createLease" });
    }
    try {
      this.unit = await backend.createLease({
        leaseId,
        workspaceRoot,
        kind,
        limits,
        ...(image === undefined ? {} : { image }),
        ...(workspaceStorageRemaining === undefined ? {} : { workspaceStorageRemaining }),
      });
    } catch (error) {
      if (needsRetirement(error)) {
        this.cleanupUnproven = true;
        this.retire("Lease creation cleanup could not be proven");
      }
      return failed(this.leaseError() ?? execErrors.unavailable);
    }
    const liveError = this.leaseError();
    if (liveError !== undefined) {
      await this.cleanup();
      return failed(liveError);
    }
    const { workspaceApplier } = this.unit;
    if (workspaceApplier === undefined) {
      await this.cleanup();
      return failed(
        this.leaseError() ?? {
          ...execErrors.unavailable,
          message: "Backend has no workspace applier for this kind",
        },
      );
    }
    this.applier = workspaceApplier;
    this.sync = this.createSync(workspaceApplier);
    return { ok: true, reply: undefined };
  }

  private createSync(applier: WorkspaceApplier): WorkspaceSync {
    const { now, nextId, publish, workspace, beforeMutation, workspaceStorageRemaining } =
      this.options;
    const remainingStorage =
      workspaceStorageRemaining === undefined
        ? undefined
        : (): number => workspaceStorageRemaining().bytes;
    if (workspace.origin === "restored") {
      return WorkspaceSync.restore(workspace, {
        now,
        nextId,
        applier,
        publish,
        ...(remainingStorage === undefined ? {} : { remainingStorage }),
        ...(beforeMutation === undefined ? {} : { beforeMutation }),
      });
    }
    return new WorkspaceSync(
      now,
      nextId,
      applier,
      publish,
      [],
      false,
      remainingStorage,
      beforeMutation,
    );
  }

  exec(
    input: Pick<ExecOptions, "args" | "stdout" | "stderr"> & { readonly signal?: AbortSignal },
  ): Promise<StructuredExecResult> {
    const { unit, sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || unit === undefined || sync?.isReady() !== true) {
      return Promise.resolve({
        ...failed(refusal ?? execErrors.unavailable),
        outputLimited: false,
        retireSlot: false,
      });
    }
    return this.run(async (): Promise<StructuredExecResult> => {
      const { kind, limits, allowedEnv, isCredentialValue, clock } = this.options;
      const before = this.leaseError();
      if (before !== undefined)
        return { ...failed(before), outputLimited: false, retireSlot: false };
      const completion = await runStructuredExec(
        {
          ...input,
          unit: this.execUnit(unit, sync),
          kind,
          limits,
          allowedEnv,
          isCredentialValue,
          signal: this.lifetime.signal,
          ...(clock === undefined ? {} : { clock }),
        },
        input.signal,
      );
      if (completion.retireSlot) this.retire("Execution stop could not be proven");
      const ended = this.leaseError();
      if (ended === undefined) return completion;
      return {
        ...failed(ended),
        retireSlot: completion.retireSlot,
        outputLimited: completion.outputLimited,
      };
    });
  }

  prepare(
    args: Pick<PrepareRequest["args"], "lockfileDigest" | "bun">,
  ): Promise<LeaseRuntimeResult<PrepareResponse>> {
    const { unit, sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || unit === undefined || sync?.isReady() !== true) {
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    }
    const { dependencyCache, kind, leaseId } = this.options;
    if (dependencyCache === undefined) {
      return Promise.resolve(
        failed({
          ...execErrors.unavailable,
          message: "Prepare not implemented for this node/class",
        }),
      );
    }
    return this.run(async () => {
      const clock = this.options.clock ?? systemClock;
      const started = clock.now();
      const result = await runPrepare({
        ...dependencyCache,
        preparer: unit.dependencies,
        leaseId,
        namespace: derivePrepareNamespace(dependencyCache.client, kind),
        kind,
        lockfileDigest: args.lockfileDigest,
        bun: args.bun,
        nowS: () => Math.floor(this.options.now() / 1000),
        leaseError: () => this.leaseError(),
        signal: this.lifetime.signal,
        retire: (reason) => {
          this.retire(reason);
        },
      });
      if (!result.ok) return result;
      const secs = Math.max(0, (clock.now() - started) / 1000);
      return { ok: true, reply: { ...result.reply, secs } };
    });
  }

  private execUnit(unit: IsolationUnit, sync: WorkspaceSync): IsolationUnit {
    return {
      spawn: async (options): Promise<IsolationChild> => {
        // Even a failed launch can mutate the tree. Fence off persisted readiness first.
        sync.invalidate(this.options.leaseId);
        return await unit.spawn(options);
      },
      kill: (execId) => unit.kill(execId),
      cleanup: () => unit.cleanup(),
    };
  }

  syncPlan(manifest: ManifestEntry[]): Promise<LeaseRuntimeResult<SyncPlanResponse>> {
    const { sync, applier } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || sync === undefined || applier === undefined)
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    return this.run(async () => {
      try {
        const reply = await this.planWorkspace(sync, applier, manifest);
        const ended = this.leaseError();
        return ended === undefined ? { ok: true, reply } : failed(ended);
      } catch (error) {
        return failed(this.leaseError() ?? syncError(error));
      }
    });
  }

  private async planWorkspace(
    sync: WorkspaceSync,
    applier: WorkspaceApplier,
    manifest: ManifestEntry[],
  ): Promise<SyncPlanResponse> {
    const required = sync.requiresInspection();
    const previous = this.inspectedWanted;
    if (!required && previous === undefined)
      return sync.plan(this.options.leaseId, this.leaseState, manifest);
    if (applier.inspect === undefined) throw new SyncUnavailable();
    const desired = validateDesiredManifest(manifest);
    const wanted = desired.flatMap(({ type, path, size }) =>
      type === "file" ? [{ path, size }] : [],
    );
    if (
      !required &&
      previous?.size === wanted.length &&
      wanted.every(({ path, size }) => previous.get(path) === size)
    )
      return sync.plan(this.options.leaseId, this.leaseState, desired);
    const { entries, stale } = classifyInspection(
      await applier.inspect(this.lifetime.signal, wanted),
    );
    // Until apply publishes a complete snapshot, the retained digest set depends on these hints.
    this.inspectedWanted = new Map(wanted.map(({ path, size }) => [path, size]));
    return sync.plan(this.options.leaseId, this.leaseState, desired, entries, stale);
  }

  syncApply(input: {
    readonly planId: string;
    readonly bytes: number;
    readonly entries: readonly ArchiveEntry[];
  }): Promise<LeaseRuntimeResult<SyncApplyResponse>> {
    const { sync } = this;
    const refusal = this.conflict();
    if (refusal !== undefined || sync === undefined) {
      return Promise.resolve(failed(refusal ?? execErrors.unavailable));
    }
    return this.run(async () => {
      try {
        const { planId, bytes, entries } = input;
        const dependencies = this.unit?.dependencies;
        const views = dependencies?.currentViews();
        if (views !== null && views !== undefined && views.members.length > 0) {
          await dependencies?.expose(null);
          this.options.dependencyCache?.store.setView(this.options.leaseId, null);
        }
        const reply = await sync.apply(
          this.options.leaseId,
          this.leaseState,
          this.lifetime.signal,
          planId,
          bytes,
          {
            read: () => Promise.resolve({ bytes, entries }),
          },
        );
        this.inspectedWanted = undefined;
        const ended = this.leaseError();
        return ended === undefined ? { ok: true, reply } : failed(ended);
      } catch (error) {
        if (needsRetirement(error)) this.retire("Dependency view detach could not be proven");
        return failed(this.leaseError() ?? syncError(error));
      }
    });
  }

  /** Waits for in-flight createLease and kill before cleanup, bounded by backend timeouts. */
  terminate(reason: Termination): Promise<void> {
    if (this.closing !== undefined) return this.closing;
    this.terminated = reason;
    const pending = this.operation;
    this.closing = Promise.resolve().then(async () => {
      try {
        // cleanup permanently closes the unit. Let a live exec's required kill settle first.
        await pending;
      } finally {
        await this.cleanup();
      }
    });
    this.lifetime.abort(reason === "preempted" ? "preempted" : "lease_invalid");
    return this.closing;
  }

  private async cleanup(): Promise<void> {
    if (this.unit === undefined) return;
    try {
      await this.unit.cleanup();
    } catch {
      this.cleanupUnproven = true;
      this.retire("Lease cleanup could not be proven");
    } finally {
      this.unit = undefined;
      this.sync = undefined;
    }
  }
}
