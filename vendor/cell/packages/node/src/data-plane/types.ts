import type {
  DataPlaneError,
  DataPlaneVerb,
  ExecRequest,
  Flavour,
  GcRequest,
  GcResponse,
  PrepareRequest,
  PrepareResponse,
  Resources,
  StreamResult,
  SyncApplyRequest,
  SyncApplyResponse,
  SyncPlanRequest,
  SyncPlanResponse,
  Toolchains,
} from "@cell/contract";
import type { ArchiveEntry } from "@cell/executor";

import type { ExecLeaseBinding } from "../credentials.js";

export type DataPlaneLease = Omit<
  ExecLeaseBinding,
  "authenticatedClient" | "maintenanceGranted"
> & {
  readonly limits: Pick<Resources, "timeoutS" | "outputMaxBytes">;
  readonly flavour: Flavour;
  readonly root: string;
  readonly toolchains: Toolchains;
  readonly canServe: boolean;
  readonly implementedVerbs: readonly DataPlaneVerb[];
  readonly transferMaxBytes?: number;
};

export type DataPlaneOperation = {
  readonly leaseId: string;
  readonly clientId: string;
  readonly requiresReadyWorkspace: boolean;
  readonly exclusive: boolean;
  /** Do not hold the scratch idle timer while this operation is in flight. */
  readonly idleNeutral?: true;
  readonly execId?: string;
};

type Terminated = "lease_invalid" | "preempted";
type RecheckFailure = Terminated | "grant" | "implementation" | "quota";
type Admission =
  | { readonly ok: false; readonly code: RecheckFailure | "unavailable" | "replay" }
  | {
      readonly ok: true;
      readonly signal: AbortSignal;
      // Release the activity and atomically report any terminal state before publishing the result.
      finish(refreshIdle: boolean): Terminated | undefined;
    };

export interface DataPlaneLeaseStore {
  lookup(leaseId: string): DataPlaneLease | undefined;
  // Under the same exclusion as lease transitions, pass the current record to check before
  // testing readiness/conflicts. Read live workspace readiness from the persisted row under
  // that exclusion. WorkspaceSync's cache may only be stricter. Then reject a reused execId as
  // "replay" and atomically record a fresh ID with activity acquisition, retaining it through
  // finish for the life of the lease.
  // Idle-neutral operations don't hold off scratch idle expiry and always finish(false).
  // For other operations, finish(refreshIdle) refreshes the idle clock only when true,
  // after successful completion on a still-live lease. A false value still releases activity.
  // Abort the signal on lease termination.
  begin(
    operation: DataPlaneOperation,
    check: (current: DataPlaneLease | undefined) => RecheckFailure | undefined,
  ): Admission;
}

type Args<T> = T extends { verb: infer V; args: infer A } ? { verb: V; args: A } : never;
export type DataPlaneStructuredRequest =
  | Args<SyncPlanRequest | PrepareRequest | GcRequest>
  | (Args<SyncApplyRequest> & { readonly entries: readonly ArchiveEntry[] });

type StructuredReply = SyncPlanResponse | SyncApplyResponse | PrepareResponse | GcResponse;
type Result<T> =
  { readonly ok: true; readonly reply: T } | { readonly ok: false; readonly error: DataPlaneError };
type Sink = (bytes: Uint8Array) => void;
type Context = { readonly lease: DataPlaneLease; readonly signal: AbortSignal };
export type DataPlaneExecRequest = Omit<Args<ExecRequest>, "args"> & {
  readonly args: Omit<ExecRequest["args"], "stdin"> & { readonly stdin: Uint8Array | null };
};

export interface DataPlaneVerbHandlers {
  structured(
    request: DataPlaneStructuredRequest,
    context: Context,
  ): Promise<Result<StructuredReply>>;
  // Stream raw child output only, with the granted output cap applied. The dispatcher owns stderr
  // escaping, authoritative protocol trailers and SSH exit status.
  exec(
    request: DataPlaneExecRequest,
    context: Context & { stdout: Sink; stderr: Sink },
  ): Promise<Result<StreamResult> & { readonly outputLimited: boolean }>;
}

export type DataPlaneDependencies = {
  readonly node: string;
  readonly execTokenKey: Uint8Array;
  readonly now: () => number;
  readonly leaseStore: DataPlaneLeaseStore;
  readonly hasMaintenanceGrant: (clientId: string) => boolean;
  readonly handlers: DataPlaneVerbHandlers;
  /** Node-wide limit on reserved sync-apply wire bytes, held through dispatch. Defaults to 1 GiB. */
  readonly bodyBudgetBytes?: number;
  /** Reserved sync-body bytes one client may hold across leases once it already has a reservation. Defaults to half the effective bodyBudgetBytes. */
  readonly bodyBudgetPerClientBytes?: number;
  /** Minimum sustained sync-apply body rate once the grace period ends. Defaults to 1 MiB/s. */
  readonly bodyMinBytesPerSecond?: number;
  /** Grace period before the sync-apply body rate floor is enforced. Defaults to 5 s. */
  readonly bodyRateGraceMs?: number;
  /** Elapsed time allowed separately for the header and for body framing through EOF. Defaults to 60 s. */
  readonly readDeadlineMs?: number;
};

export type HandleDataPlaneInput = {
  /** Trusted forced-command identity supplied by the embedder. */
  readonly clientId: string;
  readonly originalCommand: string;
  readonly stdin: ReadableStream<Uint8Array>;
  readonly stdout: Sink;
  readonly stderr: Sink;
  readonly deps: DataPlaneDependencies;
};
