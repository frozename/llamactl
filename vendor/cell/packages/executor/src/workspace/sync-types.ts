import type { ManifestEntry } from "@cell/contract";

import type { InspectedEntry } from "./inspection.js";

export interface ArchiveEntry {
  path: string;
  type: string;
  size: number;
  mtime: string;
  mode: number;
  data: Uint8Array;
  sparse: boolean;
  /** Raw wire target. WorkspaceSync validates it only by matching the planned link. */
  link?: string;
}

/** Lease expiration is expressed in milliseconds since the Unix epoch. */
export interface LeaseState {
  state: "active" | "released" | "expired" | "preempted";
  expiresAt: number;
}

/**
 * Stages a snapshot without publishing it. The returned commit must atomically
 * recheck the given lease and signal with publication, and return false or throw
 * without publishing if the lease is inactive, expired or the signal is aborted.
 * The lease lifecycle and commit must share the synchronization that makes that
 * check and publication indivisible. Staging must never publish on its own.
 * A durable publisher must also consume the current unready generation passed as
 * the fence, rejecting missing or stale fences under that same synchronization.
 */
export interface WorkspacePublisher {
  (
    manifest: readonly ManifestEntry[],
    lease: string,
    leaseState: () => LeaseState,
    signal: AbortSignal,
    fence?: number,
  ): Promise<{ commit(): boolean }>;
  readonly markUnready?: (lease: string) => number;
}

/** Stage the manifest and return the synchronous admission check for tree publication. */
export type PrepareWorkspacePublication = (signal: AbortSignal) => Promise<{
  admit(): boolean;
  commit(signal: AbortSignal): Promise<void>;
}>;

/**
 * Remove old entries before installing replacements. Extraction must use no-follow,
 * workspace-confined semantics. Both calls must stop mutating when the lease signal aborts.
 */
export interface WorkspaceApplier {
  /** Confined, read-only inspection under exclusive access. With file hints, nonmatching files may be reported as stale instead of hashed. */
  inspect?(
    signal: AbortSignal,
    wanted?: readonly Pick<ManifestEntry, "path" | "size">[],
  ): Promise<readonly InspectedEntry[]>;
  /** Recursive removal of protected descendants in stale directories is not yet supported. */
  removeEntries(paths: readonly string[], signal?: AbortSignal): Promise<void>;
  installEntries(entries: readonly ArchiveEntry[], signal?: AbortSignal): Promise<void>;
  /**
   * Stage entries without changing the workspace, then run the optional prepare hook.
   * Immediately before authorizing publication, call its admission check. False
   * discards the stage without changing the tree or committing the manifest.
   * The operation must stop mutating and settle promptly when signal aborts.
   * Keep exclusive writer access from the first mutation through the manifest commit.
   * For Linux, atomicity means no in-unit process can observe a partially published
   * tree during the pause, not that failures roll back published entries.
   */
  applyBatch?(
    remove: readonly string[],
    entries: readonly ArchiveEntry[],
    signal: AbortSignal,
    prepare: PrepareWorkspacePublication,
  ): Promise<void>;
}

export interface ArchiveReader {
  read(signal?: AbortSignal): Promise<{ bytes: number; entries: readonly ArchiveEntry[] }>;
}
