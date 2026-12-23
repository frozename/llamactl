import type {
  DataPlaneError,
  ExecRequest,
  Resources,
  SandboxKind,
  StreamResult,
} from "@cell/contract";

import type { DependencyPreparer } from "../prepare/types.js";
import type { WorkspaceApplier } from "../workspace/sync.js";

export interface WorkspaceStorageBudget {
  readonly bytes: number;
  readonly entries: number;
}

export interface IsolationLeaseOptions {
  readonly leaseId: string;
  /** Existing directory prepared for this lease. Linux requires workspaces/<leaseId>; cross-lease reuse is deferred. */
  readonly workspaceRoot: string;
  /** Optional node storage budget, queried anew before each installation. */
  readonly workspaceStorageRemaining?: () => WorkspaceStorageBudget;
  /** Requested allowlisted image. When omitted, an image backend requires a unique allowlist entry. */
  readonly image?: string;
  readonly kind: SandboxKind;
  readonly limits: Readonly<Resources>;
}

export interface IsolationSpawnOptions {
  readonly execId: string;
  readonly argv: readonly [string, ...string[]];
  /** Resolve this workspace-relative path inside isolation, or with a confined root handle. */
  readonly cwd: string;
  /** The complete allowed child environment, not an overlay on the host environment. */
  readonly env: Readonly<Record<string, string>>;
  /** Copy these bytes to the child and close its stdin on EOF without signalling it. */
  readonly stdin: ReadableStream<Uint8Array>;
  /** The executor enforces the deadline and output cap. Backend timeout handling is only a backstop. */
  readonly limits: Readonly<Resources>;
  /** An aborted launch must not leave a process running, including if spawn is still pending. */
  readonly signal: AbortSignal;
}

export type IsolationExit = Readonly<Pick<StreamResult, "rc" | "cpuS" | "peakRssKiB">>;

export interface IsolationChild {
  readonly stdout: ReadableStream<Uint8Array>;
  readonly stderr: ReadableStream<Uint8Array>;
  /** Resolve on foreground exit, independently of pipe EOF. Encode signal exits as 128 + signal. */
  readonly exited: Promise<IsolationExit>;
}

export interface IsolationUnit {
  readonly dependencies?: DependencyPreparer;
  readonly workspaceApplier?: WorkspaceApplier;
  spawn(options: IsolationSpawnOptions): Promise<IsolationChild>;
  /**
   * Kill the registered invocation with the given ID, or stop the whole unit when no ID is given.
   * Check and build reap the whole unit even for a targeted kill. Unknown IDs are a no-op.
   * Resolve only when the target is stopped, without waiting for inherited pipe EOF.
   */
  kill(execId?: string): Promise<void>;
  /** Release the isolation resources permanently. May repeat cleanup, but never spawn or kill again. */
  cleanup(): Promise<void>;
}

export interface ExecClock {
  now(): number;
  schedule(ms: number, callback: () => void): () => void;
}

export interface ExecOptions {
  readonly unit: IsolationUnit;
  readonly kind: SandboxKind;
  readonly limits: Readonly<Resources>;
  /** Validated arguments from an authorized request with verified SSH stdin EOF. */
  readonly args: Readonly<ExecRequest["args"]>;
  readonly allowedEnv: ReadonlySet<string>;
  readonly isCredentialValue: (value: string) => boolean;
  /** Abort with "preempted" or "lease_invalid" on lease termination, or without a code on disconnect. */
  readonly signal: AbortSignal;
  readonly stdout: (bytes: Uint8Array) => void;
  readonly stderr: (bytes: Uint8Array) => void;
  readonly clock?: ExecClock;
}

export interface ExecResult {
  readonly sshExit: number;
  /** A required stop failed. The lease owner must retire the slot rather than re-use it. */
  readonly retireSlot: boolean;
}

export type StructuredExecResult = Readonly<
  ({ ok: true; result: StreamResult } | { ok: false; error: DataPlaneError }) & {
    outputLimited: boolean;
    retireSlot: boolean;
  }
>;
