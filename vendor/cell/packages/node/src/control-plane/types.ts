import type {
  AcquireResponse,
  DataPlaneVerb,
  DrainResponse,
  Flavour,
  Lease,
  ReleaseResponse,
  RenewResponse,
  SandboxEvent,
  SandboxKind,
  SandboxOffer,
} from "@cell/contract";

import type { AdmissionPriority } from "../admission-catalogue.js";
import type { AdmissionServiceOptions } from "../admission-service.js";
import type { ControlCredentialKey, ControlCredentialVerifier } from "../credentials.js";
import type { PoolLimits } from "../lease-store.js";

export type ControlRequest = { bearer: string | undefined; input: unknown };
export type ControlEventsRequest = ControlRequest & { signal: AbortSignal };
export type ControlEvent = { id: string; data: SandboxEvent };
export type ControlError = {
  code: "UNAUTHORIZED" | "FORBIDDEN" | "BAD_REQUEST" | "INTERNAL_SERVER_ERROR";
  message: string;
};
export type ControlResult<T> = { ok: true; data: T } | { ok: false; error: ControlError };

export type ControlPreemptResult = {
  /** True only when this call committed the preemption; false on retry or ineligibility. */
  preempted: boolean;
  /** The lease's state after the call, or "unknown" when no row carries the id. */
  state: "active" | "released" | "expired" | "preempted" | "unknown";
};

export type ControlUnitLease = Lease & {
  pool: string;
  slot: string;
  effectivePriority: AdmissionPriority;
};

export type ControlUnits = {
  start(lease: ControlUnitLease): Promise<{ ok: true } | { ok: false; retire?: string }>;
  /** Idempotent. Cleanup can be retried until the unit is confirmed gone. */
  terminate(
    leaseId: string,
    reason: "released" | "expired" | "preempted",
  ): Promise<{ cleaned: boolean; retire?: string }>;
};

type SshEndpoint = Extract<AcquireResponse, { ok: true }>["ssh"];
type HostReport = Pick<SandboxOffer, "os" | "arch" | "cpuCount" | "host" | "guard">;
type ControlAdmission = Omit<
  AdmissionServiceOptions,
  "databasePath" | "epochSeconds" | "snapshot" | "activeLeaseCount"
> & {
  poolTotals: PoolLimits;
  /** Host memory commitments not already reflected in the gate measurements, if any. */
  unmeasuredCommitmentsGiB?: () => number;
};

/**
 * The embedder transport must rate-limit acquire and cap concurrent sandbox.events streams per
 * client. Refusal events and wake fan-out are otherwise unbounded. Refusal-event retention
 * pruning is a follow-up.
 */
export type ControlPlaneDependencies = {
  node: string;
  databasePath: string;
  epochSeconds?: () => number;
  liveLeaseIds?: () => ReadonlySet<string>;
  admission: ControlAdmission;
  controlKeys: readonly ControlCredentialKey[];
  verifier: ControlCredentialVerifier;
  decodeCredential(bearer: string): { claimsBytes: Uint8Array; keyId: string } | undefined;
  isOperator(bearer: string): boolean | Promise<boolean>;
  execTokenKey: Uint8Array;
  execVerbs(kind: SandboxKind, classId: string, client: string): readonly DataPlaneVerb[];
  sshEndpoint(flavour: Flavour): SshEndpoint;
  hostReport(): HostReport;
  units: ControlUnits;
  initialDraining?: boolean;
  eventPageSize?: number;
  pollMs?: number;
  maxStreamS?: number;
  /** Sweep releases a grant that has not bound exec verbs by this age. Defaults to 60 seconds. */
  unconfirmedGraceS?: number;
  onDiagnostic?(diagnostic: { kind: "acquire-rollback-failed"; leaseId: string }): void;
};

type Handler<T, R = ControlRequest> = (request: R) => Promise<ControlResult<T>>;

export type ControlPlane = {
  offer: Handler<SandboxOffer>;
  acquire: Handler<AcquireResponse>;
  renew: Handler<RenewResponse>;
  release: Handler<ReleaseResponse>;
  list: Handler<Lease[]>;
  events: Handler<AsyncIterable<ControlEvent, void, unknown>, ControlEventsRequest>;
  drain: Handler<DrainResponse>;
  /**
   * Trusted in-process single-lease preemption. It is not a client procedure and must never
   * be bound to a client transport or appear in the contract surface.
   *
   * Eligibility — an active, preemptible lease of a preemptible kind holding a confirmed
   * exec grant — is rechecked inside the same IMMEDIATE transaction that records the
   * `preempted` terminal state and emits the single `preempt` outbox event. A due expiry
   * wins inside that transaction and is reported as `expired` with the normal `expire`
   * event. Once the transaction commits, `{ preempted: true, state: "preempted" }` is
   * returned even if cleanup then fails or `close()` begins: cleanup runs through the
   * lifecycle and retries under `sweep()` until the unit is proven gone. A retry after a
   * lost response returns `{ preempted: false, state: "preempted" }`; an ineligible lease
   * reports its own state, a missing id reports `unknown`, and a malformed id is a
   * BAD_REQUEST. Clients observe the `preempted` outcome, never `released`.
   */
  preempt(leaseId: string): Promise<ControlResult<ControlPreemptResult>>;
  /** The embedder must wake queued acquires when enabled, draining or gate measurements change. */
  wake(): void;
  /** The embedder schedules expiry and retries for unconfirmed unit cleanup. */
  sweep(): Promise<void>;
  close(): Promise<void>;
};
