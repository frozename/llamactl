import {
  type ManifestEntry,
  parseWorkspaceInspection,
  type SyncPlanResponse,
} from "@cell/contract";

import type {
  ArchiveEntry,
  ArchiveReader,
  LeaseState,
  WorkspaceApplier,
  WorkspacePublisher,
} from "./sync-types.js";

import { calculatePlan } from "./plan.js";
import { SyncLeaseInvalid, SyncPreempted, SyncQuota, SyncUnavailable } from "./sync-errors.js";
import {
  canonicalArchive,
  manifestInput,
  type Plan,
  reject,
  validateArchive,
  validateDesiredManifest,
} from "./sync-input.js";
import { maxArchiveWireBytes, maxEntryPayloadBytes } from "./transfer-limits.js";

export {
  SyncLeaseInvalid,
  SyncPreempted,
  SyncQuota,
  SyncReject,
  SyncUnavailable,
} from "./sync-errors.js";
export { validateDesiredManifest } from "./sync-input.js";
export type {
  ArchiveEntry,
  ArchiveReader,
  LeaseState,
  PrepareWorkspacePublication,
  WorkspaceApplier,
  WorkspacePublisher,
} from "./sync-types.js";

/**
 * Synchronizes plain data decoded by the node wire decoder. Wire bytes are untrusted;
 * in-process objects and intrinsics are trusted. Record accessors and exotic prototypes
 * are rejected. Byte arrays contribute only their indexed data.
 * The clock returns milliseconds since the Unix epoch. The lease signal must abort on
 * release, expiry or preemption and remains aborted thereafter. nextId must never
 * return an identifier it has returned before. remainingStorage returns bytes.
 * initial describes the actual workspace snapshot; ready indicates whether it is
 * usable. After invalidation, inspected must describe the actual workspace
 * snapshot before a new plan can be issued. A durable publisher couples staging with
 * its markUnready hook unless an explicit beforeMutation hook is supplied. The hook
 * must durably invalidate readiness, return its fence, or throw. The in-memory
 * readiness flag is a cache, not authority for live admission.
 */
export class WorkspaceSync {
  private current: Plan | undefined;
  private readonly ids = new Map<string, number>();
  private snapshot: ManifestEntry[] | undefined;
  private stale: readonly string[] = [];
  private generation = 0;
  private ready: boolean;
  private busy = false;
  private needsInspection = false;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly applier: WorkspaceApplier;
  private readonly publish: WorkspacePublisher;
  private readonly remainingStorage: () => number;
  private readonly beforeMutation: ((lease: string) => void) | undefined;
  private mutationFence: number | undefined;

  constructor(
    now: () => number,
    nextId: () => string,
    applier: WorkspaceApplier,
    publish: WorkspacePublisher,
    initial: readonly ManifestEntry[] = [],
    ready = false,
    remainingStorage: () => number = () => Number.MAX_SAFE_INTEGER,
    beforeMutation?: (lease: string) => number,
  ) {
    this.remainingStorage = remainingStorage;
    this.now = now;
    this.nextId = nextId;
    this.applier = applier;
    this.publish = publish;
    this.snapshot = structuredClone([...initial]);
    this.ready = ready;
    const markUnready = beforeMutation ?? publish.markUnready;
    if (markUnready !== undefined) {
      this.beforeMutation = (lease): void => {
        this.mutationFence = markUnready(lease);
      };
    }
  }

  /** Restore a recovered snapshot, or require inspection for the empty unready recovery fallback. */
  static restore(
    snapshot: { readonly manifest: readonly ManifestEntry[]; readonly ready: boolean },
    options: {
      now: () => number;
      nextId: () => string;
      applier: WorkspaceApplier;
      publish: WorkspacePublisher;
      remainingStorage?: () => number;
      beforeMutation?: (lease: string) => number;
    },
  ): WorkspaceSync {
    const sync = new WorkspaceSync(
      options.now,
      options.nextId,
      options.applier,
      options.publish,
      snapshot.manifest,
      snapshot.ready,
      options.remainingStorage,
      options.beforeMutation,
    );
    // Recovery's fallback does not attest that the retained tree is empty.
    if (!snapshot.ready && snapshot.manifest.length === 0) sync.snapshot = undefined;
    return sync;
  }

  isReady(): boolean {
    return this.ready;
  }

  requiresInspection(): boolean {
    return this.needsInspection || this.snapshot === undefined;
  }

  plan(
    lease: string,
    leaseState: () => LeaseState,
    desired: ManifestEntry[],
    inspected?: ManifestEntry[],
    stale: readonly string[] = [],
  ): SyncPlanResponse {
    this.checkLease(leaseState);
    try {
      const manifest = validateDesiredManifest(desired);
      const inspectedInput = inspected === undefined ? undefined : manifestInput(inspected);
      this.checkLease(leaseState);
      if (this.busy) throw new SyncUnavailable();
      if (this.needsInspection || inspected !== undefined || this.snapshot === undefined) {
        const actual = parseWorkspaceInspection(inspectedInput);
        if (actual === undefined) reject();
        this.snapshot = actual;
        this.stale = [...stale];
        this.needsInspection = false;
      }
      const id = this.nextId();
      for (const [issued, expiry] of this.ids) {
        if (this.now() >= expiry) this.ids.delete(issued);
      }
      if (this.ids.has(id)) reject();
      let response: SyncPlanResponse;
      try {
        response = calculatePlan(this.snapshot, manifest, id, this.stale);
      } catch {
        return reject();
      }
      const expiry = this.checkLease(leaseState);
      this.ids.set(id, expiry);
      this.current = {
        lease,
        generation: this.generation,
        response,
        manifest,
      };
      return structuredClone(response);
    } catch (error) {
      this.checkLease(leaseState);
      throw error;
    }
  }

  invalidate(lease: string): void {
    if (this.busy) throw new SyncUnavailable();
    this.ready = false;
    this.generation += 1;
    this.needsInspection = true;
    this.beforeMutation?.(lease);
  }

  private checkLease(query: () => LeaseState, signal?: AbortSignal): number {
    const state: unknown = query();
    const now = this.now();
    if (
      typeof state !== "object" ||
      state === null ||
      !("state" in state) ||
      !("expiresAt" in state) ||
      typeof state.expiresAt !== "number" ||
      !Number.isSafeInteger(state.expiresAt) ||
      state.expiresAt < 0 ||
      !Number.isFinite(now) ||
      (state.state !== "active" &&
        state.state !== "released" &&
        state.state !== "expired" &&
        state.state !== "preempted")
    )
      reject();
    if (state.state === "preempted") throw new SyncPreempted();
    if (state.state !== "active" || now >= state.expiresAt || signal?.aborted === true)
      throw new SyncLeaseInvalid();
    return state.expiresAt;
  }

  private async untilTermination<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    let abort = (): void => undefined;
    const stopped = new Promise<never>((_resolve, rejectOperation) => {
      abort = (): void => {
        rejectOperation(new SyncLeaseInvalid());
      };
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    try {
      return await Promise.race([operation, stopped]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }

  private validateRequest(planId: string, bytes: number): void {
    if (
      typeof planId !== "string" ||
      planId.length === 0 ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    )
      reject();
    if (bytes > maxArchiveWireBytes) throw new SyncQuota();
  }

  private async readArchive(
    reader: ArchiveReader,
    signal: AbortSignal,
    leaseState: () => LeaseState,
    bytes: number,
  ): Promise<ArchiveEntry[]> {
    const archive: unknown = await this.untilTermination(reader.read(signal), signal);
    this.checkLease(leaseState, signal);
    const canonical = canonicalArchive(archive);
    if (!Number.isSafeInteger(canonical.bytes) || canonical.bytes < 0) reject();
    if (canonical.bytes > maxArchiveWireBytes) throw new SyncQuota();
    if (canonical.bytes !== bytes) reject();
    let total = 0;
    for (const entry of canonical.entries as unknown[]) {
      if (
        typeof entry !== "object" ||
        entry === null ||
        !("size" in entry) ||
        typeof entry.size !== "number" ||
        !Number.isSafeInteger(entry.size) ||
        entry.size < 0
      )
        reject();
      total += entry.size;
      if (total > maxEntryPayloadBytes) throw new SyncQuota();
    }
    const remaining = this.remainingStorage();
    if (!Number.isSafeInteger(remaining) || remaining < 0) reject();
    if (total > remaining) throw new SyncQuota();
    return canonical.entries;
  }

  private async stageManifest(
    plan: Plan,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    fence: number | undefined,
  ): Promise<{ commit(): boolean }> {
    this.checkLease(leaseState, signal);
    const commit = await this.untilTermination(
      this.publish(structuredClone(plan.manifest), plan.lease, leaseState, signal, fence),
      signal,
    );
    const candidate: unknown = commit;
    if (
      typeof candidate !== "object" ||
      candidate === null ||
      !("commit" in candidate) ||
      typeof candidate.commit !== "function"
    )
      reject();
    return commit;
  }

  private canPublish(leaseState: () => LeaseState, signal: AbortSignal): boolean {
    try {
      this.checkLease(leaseState, signal);
      return true;
    } catch (error) {
      if (error instanceof SyncLeaseInvalid || error instanceof SyncPreempted) return false;
      throw error;
    }
  }

  private prepareMutation(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): void {
    this.mutationFence = undefined;
    // Once admitted, even an apply that fails validation must remain unready after restart.
    this.beforeMutation?.(plan.lease);
    validateArchive(plan, entries, bytes);
    this.checkLease(leaseState, signal);
    this.ready = false;
    this.generation += 1;
    this.needsInspection = true;
  }

  private async applyAndPublish(
    plan: Plan,
    entries: readonly ArchiveEntry[],
    bytes: number,
    leaseState: () => LeaseState,
    signal: AbortSignal,
  ): Promise<void> {
    this.prepareMutation(plan, entries, bytes, leaseState, signal);
    const fence = this.mutationFence;
    if (this.applier.applyBatch !== undefined) {
      await this.applier.applyBatch(plan.response.remove, entries, signal, async (active) => {
        const manifest = await this.stageManifest(plan, leaseState, active, fence);
        return {
          admit: (): boolean => this.canPublish(leaseState, active),
          commit: (commitSignal): Promise<void> => {
            this.checkLease(leaseState, commitSignal);
            if (!manifest.commit()) reject();
            return Promise.resolve();
          },
        };
      });
      return;
    }
    await this.untilTermination(this.applier.removeEntries(plan.response.remove, signal), signal);
    this.checkLease(leaseState, signal);
    await this.untilTermination(this.applier.installEntries(entries, signal), signal);
    const manifest = await this.stageManifest(plan, leaseState, signal, fence);
    this.checkLease(leaseState, signal);
    if (!manifest.commit()) reject();
  }

  async apply(
    lease: string,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    planId: string,
    bytes: number,
    reader: ArchiveReader,
  ): Promise<{ applied: number; bytes: number }> {
    this.checkLease(leaseState, signal);
    this.validateRequest(planId, bytes);
    let entries: ArchiveEntry[];
    try {
      entries = await this.readArchive(reader, signal, leaseState, bytes);
    } catch (error) {
      try {
        this.checkLease(leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    }
    this.checkLease(leaseState, signal);
    const plan = this.current;
    if (plan?.response.planId === planId && plan.lease === lease && this.busy)
      throw new SyncUnavailable();
    if (
      plan?.response.planId !== planId ||
      plan.lease !== lease ||
      plan.generation !== this.generation
    )
      reject();
    this.checkLease(leaseState, signal);
    this.busy = true;
    this.ready = false;
    try {
      await this.applyAndPublish(plan, entries, bytes, leaseState, signal);
      this.checkLease(leaseState, signal);
      this.snapshot = structuredClone(plan.manifest);
      this.stale = [];
      this.needsInspection = false;
      this.ready = true;
      return { applied: entries.length, bytes };
    } catch (error) {
      try {
        this.checkLease(leaseState, signal);
      } catch (leaseError) {
        this.ready = false;
        this.needsInspection = true;
        throw leaseError;
      }
      throw error;
    } finally {
      this.ids.delete(plan.response.planId);
      this.current = undefined;
      this.busy = false;
    }
  }
}
