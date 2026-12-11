import type { GcResponse } from "@cell/contract";
import type { IsolationBackend, WorkspaceTreeUsage } from "@cell/executor";

import type { DataPlaneVerbHandlers } from "./data-plane/types.js";
import type { LeaseEvent, StoredLease } from "./lease-schema.js";
import type { LeaseStore } from "./lease-store.js";
import type { GcCandidate, GcScope, WorkspaceGcStore } from "./workspace-gc-store.js";

import { type AdmissionThresholds, isCount, isNonnegative } from "./admission-gates.js";
import { errors } from "./data-plane/result.js";
import { isText } from "./lease-schema.js";

export type WorkspaceRetentionPolicy = { readonly retainS: number; readonly minRetainS: number };
type GcBackend = Pick<IsolationBackend, "measureWorkspaceTree" | "removeWorkspaceTree">;
export type WorkspaceGcDiagnostic =
  | { readonly kind: "legacy-units-unproven" }
  | { readonly kind: "measurement-failed" | "removal-failed"; readonly leaseId: string };
type Observers = {
  /** Report retryable failures and migration fences without changing the GC reply. */
  readonly onDiagnostic?: (diagnostic: WorkspaceGcDiagnostic) => void;
  /** Observe the committed reap event. Replay missed events from the durable outbox. */
  readonly onEvent?: (event: LeaseEvent) => void;
};
type SharedOptions = {
  readonly store: LeaseStore;
  /** Resolve only the backend that owns this lease's original storage, not a fallback root. */
  readonly resolveBackend: (lease: StoredLease) => GcBackend | undefined;
  readonly policy: WorkspaceRetentionPolicy;
} & Observers;
export type CollectWorkspacesOptions = SharedOptions & {
  readonly client: string;
  readonly signal: AbortSignal;
};
type PressureSample = { readonly freeDiskGiB: number; readonly freeInodesPct: number };
export type CollectUnderPressureOptions = SharedOptions & {
  readonly thresholds: Pick<AdmissionThresholds, "minDiskGiB" | "minInodesPct">;
  readonly measure: () => Promise<PressureSample>;
  readonly signal: AbortSignal;
};

type Collection = Observers & {
  readonly store: WorkspaceGcStore;
  readonly scope: GcScope;
  readonly signal: AbortSignal;
  readonly resolveBackend: SharedOptions["resolveBackend"];
};

function validateRetention({ retainS, minRetainS }: WorkspaceRetentionPolicy): void {
  if (!isCount(retainS) || !isCount(minRetainS) || minRetainS > retainS)
    throw new TypeError("Invalid workspace retention policy");
}

function canAdd(total: GcResponse, usage: WorkspaceTreeUsage): boolean {
  return isCount(total.bytes + usage.bytes) && isCount(total.inodes + usage.inodes);
}

async function measureClaim(
  measure: () => Promise<WorkspaceTreeUsage | undefined>,
  failed: () => void,
): Promise<{ usage: WorkspaceTreeUsage | undefined } | undefined> {
  try {
    const usage = await measure();
    if (usage !== undefined && (!isCount(usage.bytes) || !isCount(usage.inodes)))
      throw new Error("Invalid workspace GC measurement");
    return { usage };
  } catch {
    failed();
    // An unreachable or unmeasurable tree is not evidence of absence.
    return undefined;
  }
}

async function attempt(
  { store, scope, signal, resolveBackend, onDiagnostic, onEvent }: Collection,
  { id, receipt, lease }: GcCandidate,
  total: GcResponse,
): Promise<{ attempted: boolean; usage?: WorkspaceTreeUsage }> {
  const backend = resolveBackend(lease);
  if (backend?.measureWorkspaceTree === undefined || backend.removeWorkspaceTree === undefined)
    return { attempted: false };
  const measure = backend.measureWorkspaceTree.bind(backend);
  const measurement =
    receipt.state === "claimed"
      ? await measureClaim(
          () => measure(id),
          () => onDiagnostic?.({ kind: "measurement-failed", leaseId: id }),
        )
      : undefined;
  if (signal.aborted) return { attempted: false };
  const usage = store.prepareRemoval(id, scope, measurement);
  if (usage === undefined || !canAdd(total, usage)) return { attempted: false };
  try {
    await backend.removeWorkspaceTree(id);
  } catch {
    // Keep the pre-removal receipt: the backend may already have unlinked part of the tree.
    onDiagnostic?.({ kind: "removal-failed", leaseId: id });
    return { attempted: true };
  }
  const credited = store.finishRemoval(id);
  if (credited === undefined) return { attempted: true };
  onEvent?.(credited.event);
  return { attempted: true, usage: credited.usage };
}

async function collect(input: Collection, pressure?: () => Promise<boolean>): Promise<GcResponse> {
  let total = { removed: 0, bytes: 0, inodes: 0 };
  const aborted = (): boolean => input.signal.aborted;
  let sample = true;
  let after: GcCandidate | undefined;
  while (!aborted()) {
    if (pressure !== undefined && sample && (!(await pressure()) || aborted())) break;
    const candidate = input.store.claimRetained(input.scope, after);
    if (candidate === "legacy-units-unproven") {
      input.onDiagnostic?.({ kind: candidate });
      break;
    }
    if (candidate === undefined) break;
    after = candidate;
    const { attempted, usage } = await attempt(input, candidate, total);
    sample = attempted;
    if (usage !== undefined) {
      total = {
        removed: total.removed + 1,
        bytes: total.bytes + usage.bytes,
        inodes: total.inodes + usage.inodes,
      };
    }
  }
  return total;
}

export async function collectWorkspaces(options: CollectWorkspacesOptions): Promise<GcResponse> {
  validateRetention(options.policy);
  if (!isText(options.client)) throw new TypeError("Invalid workspace GC client");
  return await collect({
    ...options,
    store: options.store.workspaceGc,
    scope: { client: options.client, retainS: options.policy.retainS },
  });
}

/** Compose with the other structured verbs at the authenticated data-plane boundary. */
export function createGcHandler(
  options: SharedOptions,
  fallback?: DataPlaneVerbHandlers["structured"],
): DataPlaneVerbHandlers["structured"] {
  validateRetention(options.policy);
  return async (request, context) => {
    if (request.verb !== "gc")
      return fallback === undefined
        ? { ok: false, error: errors.implementation }
        : await fallback(request, context);
    return {
      ok: true,
      reply: await collectWorkspaces({
        ...options,
        client: context.lease.client,
        signal: context.signal,
      }),
    };
  };
}

function pressureCheck({
  thresholds,
  measure,
}: CollectUnderPressureOptions): () => Promise<boolean> {
  const { minDiskGiB, minInodesPct } = thresholds;
  if (
    (minDiskGiB !== undefined && !isNonnegative(minDiskGiB)) ||
    (minInodesPct !== undefined && !isNonnegative(minInodesPct, 100))
  )
    throw new TypeError("Invalid workspace pressure thresholds");
  return async () => {
    if (minDiskGiB === undefined && minInodesPct === undefined) return false;
    const { freeDiskGiB, freeInodesPct } = await measure();
    if (!isNonnegative(freeDiskGiB) || !isNonnegative(freeInodesPct, 100))
      throw new TypeError("Invalid workspace pressure measurements");
    return (
      (minDiskGiB !== undefined && freeDiskGiB < minDiskGiB) ||
      (minInodesPct !== undefined && freeInodesPct < minInodesPct)
    );
  };
}

/** Node-internal only. Cache, orphan and lease-row collection are separate policies. */
export async function collectUnderPressure(
  options: CollectUnderPressureOptions,
): Promise<GcResponse> {
  validateRetention(options.policy);
  return await collect(
    {
      ...options,
      store: options.store.workspaceGc,
      scope: { client: null, retainS: options.policy.minRetainS },
    },
    pressureCheck(options),
  );
}
