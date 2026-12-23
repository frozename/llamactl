import type { SandboxKind } from "@cell/contract";

import { needsWholeUnit } from "@cell/executor";

import type { LeaseTeardown } from "./teardown.js";
import type { CreateUnitArgs, InvocationStopResult } from "./types.js";
import type { WorkspaceBatchGate } from "./workspace-applier.js";

import { invocationCleanupScript } from "./cleanup.js";
import { invocationMarker } from "./execution.js";
import { fetchUnitName } from "./fetch-argv.js";
import { type FetchLease, removeDependencyFetchContainer } from "./fetch-unit.js";
import { type DependencyBindSources, podmanCreateArgv } from "./paths.js";
import { type CommandRequest, type CommandResult, podmanFailure } from "./process.js";
import { assertValidExecId, safeLeaseName, safeToRemove, text } from "./validation.js";

export interface InvocationState {
  state: "pending" | "launched" | "exited" | "cancelled";
}

export type RemovalResult =
  { readonly removed: true } | { readonly removed: false; readonly error: Error };

interface ContainerLifecycleDependencies {
  readonly base: (argv: readonly string[], extras?: Partial<CommandRequest>) => CommandRequest;
  readonly run: (request: CommandRequest) => Promise<CommandResult>;
  readonly dependencyRoot: string;
  readonly cgroupParentSlice: string | undefined;
  readonly kinds: Map<string, SandboxKind>;
  readonly invocations: Map<string, Map<string, InvocationState>>;
  readonly suspended: Set<string>;
  readonly retiredLeases: Set<string>;
  readonly teardown: LeaseTeardown;
  readonly workspaceGate: WorkspaceBatchGate;
  readonly cancelWorkspaceBatch: (leaseId: string) => Promise<void>;
}

const CLEANUP_TIMEOUT_MS = 2_000;

interface FetchRegistration {
  creating?: Promise<void>;
  removing?: Promise<void>;
}

export class ContainerLifecycle implements FetchLease {
  private readonly dependencies: ContainerLifecycleDependencies;
  private readonly fetchUnits = new Map<string, FetchRegistration>();
  private readonly closing = new Set<string>();

  constructor(dependencies: ContainerLifecycleDependencies) {
    this.dependencies = dependencies;
  }

  async create(
    args: CreateUnitArgs,
    workspace: string,
    dependencyViews?: DependencyBindSources,
  ): Promise<void> {
    const argv = podmanCreateArgv({
      container: safeLeaseName(args.leaseId),
      image: args.image,
      workspace,
      limits: args.limits,
      dependencies: this.dependencies.dependencyRoot,
      ...(dependencyViews === undefined ? {} : { dependencyViews }),
      cgroupParent: this.dependencies.cgroupParentSlice,
    });
    const created = await this.dependencies.run(this.dependencies.base(argv));
    if (created.code !== 0) {
      if (/already exists|name .* in use/i.test(text(created.stderr))) {
        throw new Error(
          `isolation unit name conflict: ${text(created.stderr).slice(0, 4096).trim()}`,
        );
      }
      throw podmanFailure("Podman create isolation unit", created);
    }
    this.dependencies.kinds.set(args.leaseId, args.kind);
  }

  async start(leaseId: string): Promise<void> {
    const started = await this.dependencies.run(
      this.dependencies.base(["start", safeLeaseName(leaseId)]),
    );
    if (started.code !== 0) throw podmanFailure("Podman start isolation unit", started);
  }

  async removeProbeWorkspace(path: string): Promise<RemovalResult> {
    try {
      const removed = await this.dependencies.run(
        this.dependencies.base(["unshare", "/bin/rm", "-rf", "--one-file-system", "--", path], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (removed.code === 0) return { removed: true };
      const error = podmanFailure("Podman probe workspace removal", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure =
        error instanceof Error ? error : new Error("Podman probe workspace removal failed");
      console.error(failure.message);
      return { removed: false, error: failure };
    }
  }

  async release(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    await this.dependencies.teardown.remove(leaseId, async () => {
      this.closing.add(leaseId);
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      if (this.fetchUnits.has(leaseId)) await this.endFetch(leaseId);
      const removed = await this.remove(container);
      if (!removed.removed) {
        this.dependencies.retiredLeases.add(leaseId);
        throw new Error(`slot must be retired: ${removed.error.message}`, { cause: removed.error });
      }
      this.dependencies.kinds.delete(leaseId);
      this.closing.delete(leaseId);
      this.dependencies.workspaceGate.forget(leaseId);
      this.dependencies.invocations.delete(leaseId);
    });
  }

  fetchOpen(leaseId: string): boolean {
    return this.fetchEligible(leaseId) && !this.dependencies.teardown.busy(leaseId);
  }

  private fetchEligible(leaseId: string): boolean {
    const { kinds, suspended, retiredLeases } = this.dependencies;
    return (
      kinds.has(leaseId) &&
      suspended.has(leaseId) &&
      !this.closing.has(leaseId) &&
      !retiredLeases.has(leaseId)
    );
  }

  beginFetch(leaseId: string): string {
    if (!this.fetchEligible(leaseId) || this.dependencies.teardown.busy(leaseId))
      throw new Error("isolation lease is closed");
    const name = fetchUnitName(leaseId);
    if (this.fetchUnits.has(leaseId)) throw new Error("dependency fetch already running");
    this.fetchUnits.set(leaseId, {});
    return name;
  }

  async removeFetchUnit(leaseId: string): Promise<void> {
    const removed = await removeDependencyFetchContainer(this.dependencies, fetchUnitName(leaseId));
    if (removed) return;
    this.retireDependencyLease(leaseId);
    throw new Error("slot must be retired: fetch unit removal could not be proven");
  }

  createFetchUnit(leaseId: string, create: () => Promise<CommandResult>): Promise<CommandResult> {
    const unit = this.fetchUnits.get(leaseId);
    if (unit === undefined) throw new Error("dependency fetch is not registered");
    const created = create();
    unit.creating = created.then(
      () => undefined,
      () => undefined,
    );
    return created;
  }

  async endFetch(leaseId: string): Promise<void> {
    const unit = this.fetchUnits.get(leaseId);
    if (unit === undefined) return;
    unit.removing ??= this.finishFetchRemoval(leaseId, unit).catch((error: unknown) => {
      delete unit.removing;
      throw error;
    });
    await unit.removing;
  }

  private async finishFetchRemoval(leaseId: string, unit: FetchRegistration): Promise<void> {
    // A missing-container response cannot prove removal until the create has settled.
    await unit.creating;
    await this.removeFetchUnit(leaseId);
    this.fetchUnits.delete(leaseId);
  }

  get dependencyExposureControls(): {
    lifecycle: ContainerLifecycle;
    teardown: LeaseTeardown;
    suspended: Set<string>;
  } {
    return {
      lifecycle: this,
      teardown: this.dependencies.teardown,
      suspended: this.dependencies.suspended,
    };
  }

  hasDependencyLease(leaseId: string): boolean {
    return this.dependencies.kinds.has(leaseId);
  }

  retireDependencyLease(leaseId: string): void {
    this.dependencies.retiredLeases.add(leaseId);
  }

  assertDependencyLease(leaseId: string): void {
    if (!this.dependencies.kinds.has(leaseId)) throw new Error("isolation lease is closed");
    this.assertNotRetired(leaseId);
    if (this.fetchUnits.has(leaseId)) throw new Error("dependency fetch already running");
  }

  async detachDependencies(leaseId: string): Promise<void> {
    this.cancelInvocations(leaseId);
    this.dependencies.suspended.add(leaseId);
    await this.provenCleanup(leaseId, async () => {
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      const removed = await this.remove(safeLeaseName(leaseId));
      if (!removed.removed) throw removed.error;
      this.assertNotRetired(leaseId);
    });
  }

  private cancelInvocations(leaseId: string): void {
    for (const invocation of this.dependencies.invocations.get(leaseId)?.values() ?? []) {
      if (invocation.state === "pending") invocation.state = "cancelled";
    }
  }

  async reap(leaseId: string): Promise<void> {
    const container = safeLeaseName(leaseId);
    this.cancelInvocations(leaseId);
    await this.dependencies.teardown.stop(leaseId, async () => {
      if (this.dependencies.suspended.has(leaseId)) {
        this.assertNotRetired(leaseId);
        return;
      }
      await this.dependencies.cancelWorkspaceBatch(leaseId);
      // Restart retains the workspace and clears tmpfs /tmp and /home for the next exec.
      const restarted = await this.dependencies.run(
        this.dependencies.base(["restart", "--time", "0", container], {
          timeoutMs: CLEANUP_TIMEOUT_MS,
          outputMaxBytes: 4096,
        }),
      );
      if (restarted.code !== 0) throw podmanFailure("Podman restart for lease reaping", restarted);
    });
  }

  async stopInvocation(leaseId: string, execId: string): Promise<InvocationStopResult> {
    const container = safeLeaseName(leaseId);
    assertValidExecId(execId);
    this.assertNotRetired(leaseId);
    if (needsWholeUnit(this.dependencies.kinds.get(leaseId)))
      throw new Error("lease requires whole-unit stop");
    const invocation = this.dependencies.invocations.get(leaseId)?.get(execId);
    if (invocation === undefined) throw new Error("unknown exec id");
    if (invocation.state === "pending") invocation.state = "cancelled";
    await this.provenCleanup(leaseId, () =>
      this.dependencies.teardown.stop(leaseId, async () => {
        if (this.dependencies.suspended.has(leaseId)) {
          this.assertNotRetired(leaseId);
          return;
        }
        await this.dependencies.cancelWorkspaceBatch(leaseId);
        if (invocation.state !== "cancelled")
          await this.scanInvocation(container, execId, invocation);
      }),
    );
    return "proven";
  }

  async provenCleanup(leaseId: string, operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch (error) {
      this.dependencies.retiredLeases.add(leaseId);
      const detail = error instanceof Error ? error.message : "unknown cleanup failure";
      throw new Error(`slot must be retired: command cleanup could not be proven: ${detail}`, {
        cause: error,
      });
    }
  }

  private assertNotRetired(leaseId: string): void {
    if (this.dependencies.retiredLeases.has(leaseId))
      throw new Error("slot must be retired: lease cleanup could not be proven");
  }

  private async scanInvocation(
    container: string,
    execId: string,
    invocation: InvocationState,
  ): Promise<void> {
    const deadline = Date.now() + CLEANUP_TIMEOUT_MS;
    const marker = invocationMarker(execId);
    while (Date.now() < deadline) {
      const stopped = await this.dependencies.run(
        this.dependencies.base(
          [
            "exec",
            "--user=1000:1000",
            container,
            "/bin/sh",
            "-c",
            invocationCleanupScript(),
            "cell-reap",
            marker,
            "/proc",
            invocation.state === "launched" ? "require" : "",
          ],
          { timeoutMs: Math.max(deadline - Date.now(), 1), outputMaxBytes: 4096 },
        ),
      );
      if (stopped.code === 0 && !stopped.timedOut) return;
      if (stopped.code !== 2 || stopped.timedOut)
        throw podmanFailure("Podman invocation cleanup", stopped);
      await Bun.sleep(Math.min(50, Math.max(deadline - Date.now(), 0)));
    }
    throw new Error("invocation marker did not become visible before cleanup deadline");
  }

  async remove(container: string): Promise<RemovalResult> {
    try {
      const removed = await this.dependencies.run(
        this.dependencies.base(["rm", "--force", "--volumes", "--time", "0", container], {
          timeoutMs: 10_000,
          outputMaxBytes: 4096,
        }),
      );
      if (
        !removed.timedOut &&
        (removed.code === 0 ||
          (!removed.outputLimitReached && safeToRemove(removed.code, removed.stderr)))
      )
        return { removed: true };
      const error = podmanFailure("Podman unit removal", removed);
      console.error(error.message);
      return { removed: false, error };
    } catch (error) {
      const failure = error instanceof Error ? error : new Error("Podman unit removal failed");
      console.error(failure.message);
      return { removed: false, error: failure };
    }
  }
}
