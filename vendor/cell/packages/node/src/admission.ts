import {
  type AcquireRequest,
  AcquireRequestSchema,
  type AdmissionGateInputs,
  AdmissionGateInputsSchema,
  type NodeSandboxRefusal,
  SandboxOfferSchema,
} from "@cell/contract";
import { isDeepStrictEqual } from "node:util";

import type { StoredLease } from "./lease-schema.js";
import type { PoolRefusal } from "./lease-store.js";

import {
  type AdmissionCatalogue,
  type AdmissionGrant,
  type AdmissionPriority,
  eligibility,
  normalizeGrant,
  validateCatalogue,
} from "./admission-catalogue.js";
import {
  type AdmissionPoolAccounting,
  type AdmissionThresholds,
  evaluate,
  firstHostGate,
  isCount,
  isNonnegative,
  validateThresholds,
} from "./admission-gates.js";
import { type AdmissionScheduler, createScheduler } from "./admission-scheduler.js";

export { type AdmissionCatalogue, eligibility } from "./admission-catalogue.js";
export { type AdmissionEvaluation, evaluate } from "./admission-gates.js";
export type { AdmissionScheduler } from "./admission-scheduler.js";

export type AdmissionOptions = {
  catalogue(): AdmissionCatalogue;
  snapshot(): AdmissionPoolAccounting;
  gateInputs: () => unknown;
  thresholds: AdmissionThresholds;
  scheduler?: AdmissionScheduler;
  /** Resolve the configured cap, including the v1 default of zero, for this client. */
  priorityCap(client: string): AdmissionPriority;
  activeLeaseCount(client: string): number;
  activeLeaseLimit: number;
  hostFacts?: () => unknown;
  onMeasurementError?: () => void;
};

type Failure = { kind: "failed"; failure: "provider" | "commit" | "deadline" };
export type AdmissionResult =
  | { kind: "invalid-request" }
  | { reason: NodeSandboxRefusal }
  | (AdmissionGrant & { kind: "granted"; lease: StoredLease })
  | Failure;

export type CommitOutcome =
  | { kind: "granted"; lease: StoredLease }
  | { kind: "conflict"; reason: PoolRefusal }
  | { kind: "failed"; failure: "commit" | "deadline" };

export type AdmissionCommit = (
  request: AcquireRequest,
  grant: AdmissionGrant,
  withinDeadline: () => boolean,
  pool: AdmissionPoolAccounting["pool"],
) => CommitOutcome;

type Decision = AdmissionResult | { wait: NodeSandboxRefusal } | "retry";

export type AdmissionSuspension = "Draining" | "SandboxDisabled";
type Pending = { priority: AdmissionPriority; refusal?: AdmissionSuspension };

export class AdmissionQueue {
  private readonly pending = new Set<Pending>();
  private readonly scheduler: AdmissionScheduler;
  private readonly thresholds: AdmissionThresholds;
  private readonly options: AdmissionOptions;
  private readonly commit: AdmissionCommit;
  private readonly activeLeaseLimit: number;

  constructor(options: AdmissionOptions, commit: AdmissionCommit) {
    this.options = options;
    this.commit = commit;
    this.thresholds = { ...options.thresholds };
    validateThresholds(this.thresholds);
    if (firstHostGate(this.thresholds) !== null && typeof options.hostFacts !== "function") {
      throw new TypeError("Admission hostFacts provider is required for configured host gates");
    }
    if (!isCount(options.activeLeaseLimit))
      throw new TypeError("Invalid admission activeLeaseLimit");
    this.activeLeaseLimit = options.activeLeaseLimit;
    validateCatalogue(options.catalogue());
    this.scheduler = options.scheduler ?? createScheduler();
  }

  wake(): void {
    this.scheduler.wake();
  }

  refuseQueued(reason: AdmissionSuspension): void {
    for (const entry of this.pending) entry.refusal ??= reason;
    this.wake();
  }

  private measurements(): AdmissionGateInputs | null {
    try {
      return AdmissionGateInputsSchema.parse(this.options.gateInputs());
    } catch {
      try {
        this.options.onMeasurementError?.();
      } catch {
        // Diagnostics must not replace the fail-closed result.
      }
      return null;
    }
  }

  private snapshot(): AdmissionPoolAccounting {
    const { pool, grantedCpuPct, unmeasuredCommitmentsGiB } = this.options.snapshot();
    if (!isCount(grantedCpuPct) || !isNonnegative(unmeasuredCommitmentsGiB)) {
      throw new TypeError("Invalid admission pool accounting");
    }
    return {
      pool: SandboxOfferSchema.shape.pool.parse(pool),
      grantedCpuPct,
      unmeasuredCommitmentsGiB,
    };
  }

  private check(
    request: AcquireRequest,
    grant: AdmissionGrant,
    snapshot: AdmissionPoolAccounting,
    measurements: AdmissionGateInputs | null,
  ): NodeSandboxRefusal | null {
    const { hostFacts } = this.options;
    return evaluate({
      ...snapshot,
      requestedResources: grant.selectedClass.limits,
      higherPriorityPending: [...this.pending].some(
        ({ priority }) => priority > grant.effectivePriority,
      ),
      effectivePriority: grant.effectivePriority,
      measurements,
      thresholds: this.thresholds,
      ...(hostFacts === undefined ? {} : { readHostFacts: () => this.options.hostFacts?.() }),
      activeLeaseCount: () => this.options.activeLeaseCount(request.client),
      activeLeaseLimit: this.activeLeaseLimit,
    });
  }

  private readEligibility(
    request: AcquireRequest,
    entry?: Pending,
  ): ReturnType<typeof eligibility> {
    return entry?.refusal === undefined
      ? eligibility(request, this.options.catalogue())
      : { reason: entry.refusal };
  }

  private decide(
    request: AcquireRequest,
    grant: AdmissionGrant,
    withinDeadline: () => boolean,
  ): Decision {
    const measurements = this.measurements();
    const snapshot = this.snapshot();
    const reason = this.check(request, grant, snapshot, measurements);
    if (reason !== null) return { wait: reason };
    const fresh = this.readEligibility(request);
    if ("reason" in fresh) return fresh;
    // An all-clear first observed at expiry is not a timely grant or a failing gate.
    if (!withinDeadline()) return { kind: "failed", failure: "deadline" };
    if (
      fresh.flavour !== grant.flavour ||
      !isDeepStrictEqual(fresh.selectedClass, grant.selectedClass)
    ) {
      return request.waitMs === 0 ? { kind: "failed", failure: "provider" } : "retry";
    }
    const outcome = this.commit(request, grant, withinDeadline, snapshot.pool);
    switch (outcome.kind) {
      case "granted": {
        return { ...grant, ...outcome };
      }
      case "conflict": {
        return { wait: outcome.reason };
      }
      case "failed": {
        return outcome;
      }
    }
  }

  private async run(
    request: AcquireRequest,
    initial: Pick<AdmissionGrant, "selectedClass" | "flavour">,
    priority: AdmissionPriority,
    deadline: number,
  ): Promise<AdmissionResult> {
    const withinDeadline = (): boolean => request.waitMs === 0 || this.scheduler.now() < deadline;
    const entry = { priority };
    this.pending.add(entry);
    let selection = initial;
    try {
      for (;;) {
        const grant = normalizeGrant(selection, request, priority);
        const decision = this.decide(request, grant, withinDeadline);
        if (decision !== "retry") {
          if (!("wait" in decision)) return decision;
          const remaining = deadline - this.scheduler.now();
          if (request.waitMs === 0 || remaining <= 0) return { reason: decision.wait };
          await this.scheduler.wait(remaining);
        }
        const next = this.readEligibility(request, entry);
        if ("reason" in next) return next;
        selection = next;
      }
    } catch {
      return { kind: "failed", failure: "provider" };
    } finally {
      this.pending.delete(entry);
      this.scheduler.wake();
    }
  }

  async acquire(input: unknown): Promise<AdmissionResult> {
    const parsed = AcquireRequestSchema.safeParse(input);
    if (!parsed.success) return { kind: "invalid-request" };
    const request = parsed.data;
    try {
      const deadline = this.scheduler.now() + request.waitMs;
      const selection = this.readEligibility(request);
      if ("reason" in selection) return selection;
      const cap = this.options.priorityCap(request.client);
      if (!isCount(cap) || cap > 3) return { kind: "failed", failure: "provider" };
      const priority = cap < request.priority ? cap : request.priority;
      return await this.run(request, selection, priority, deadline);
    } catch {
      return { kind: "failed", failure: "provider" };
    }
  }
}
