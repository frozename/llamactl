import type { Flavour } from "@cell/contract";

import type { IsolationLeaseOptions, IsolationUnit } from "./exec/types.js";

export interface BackendProbe {
  readonly available: boolean;
  readonly detail: string;
}

export interface WorkspaceTreeUsage {
  readonly bytes: number;
  readonly inodes: number;
}

/** One isolation mechanism. Implementations live in @cell/backends, one directory per host OS. */
export interface IsolationBackend {
  readonly flavour: Flavour;
  probe(): Promise<BackendProbe>;
  /** Creates exactly one new empty directory <workspaceRoot>/<leaseId> exclusively.
   * Fails if it already exists and returns the path accepted by createLease. */
  createWorkspace?(leaseId: string): Promise<string>;
  /** Required to admit leases. Pending probe-only backends leave this undefined. */
  createLease?(options: IsolationLeaseOptions): Promise<IsolationUnit>;
  /**
   * Required when createLease provides an applier with applyBatch. Recovery cannot
   * create or inspect a new lease to discover its applier, so a lease-creating backend
   * must provide this check to recover retained workspaces. A backend without batch
   * publication can report false. A pending or uncheckable publish leaves the
   * workspace unready and the node may end the lease.
   */
  hasUnfinishedWorkspacePublish?(leaseId: string): Promise<boolean>;
  /** Implement together with removeWorkspaceTree. Missing directory returns undefined. */
  measureWorkspaceTree?(leaseId: string): Promise<WorkspaceTreeUsage | undefined>;
  /** Idempotently remove only this lease's tree and staging residue without following links. */
  removeWorkspaceTree?(leaseId: string): Promise<void>;
}

export function needsRetirement(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message === "slot must be retired" || error.message.startsWith("slot must be retired:"))
  );
}

/** The first backend of the requested flavour whose probe reports it available. */
export async function selectBackend(
  backends: readonly IsolationBackend[],
  flavour: Flavour,
): Promise<IsolationBackend | undefined> {
  for (const backend of backends) {
    if (backend.flavour !== flavour) {
      continue;
    }
    const probe = await backend.probe();
    if (probe.available) {
      return backend;
    }
  }
  return undefined;
}
