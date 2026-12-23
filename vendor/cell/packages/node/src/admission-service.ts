import { randomBytes } from "node:crypto";

import type { AdmissionGrant } from "./admission-catalogue.js";
import type { LeaseEvent } from "./lease-schema.js";

import {
  type AdmissionCommit,
  type AdmissionOptions,
  AdmissionQueue,
  type AdmissionResult,
  type AdmissionSuspension,
} from "./admission.js";
import { LeaseStore } from "./lease-store.js";
import { deriveWorkspaceKey } from "./workspace-key.js";

export type AdmissionServiceOptions = AdmissionOptions & {
  databasePath: string;
  pool: string;
  selectSlot(classId: string, flavour: AdmissionGrant["flavour"]): string;
  epochSeconds?: () => number;
};

export type AdmissionService = {
  /** Admit a request whose client identity and authorization were verified by the caller. */
  acquire(input: unknown): Promise<AdmissionResult>;
  /** Recheck waiters when catalogue state, reservations or measurements change. */
  wake(): void;
  close(): void;
};

type SharedAdmission = Omit<AdmissionService, "close"> & {
  refuseQueued(reason: AdmissionSuspension): void;
};

function commitLease(
  store: LeaseStore,
  options: AdmissionServiceOptions,
  onTransitions?: (events: LeaseEvent[]) => void,
): AdmissionCommit {
  return (request, grant, withinDeadline, pool) => {
    const { selectedClass, ttlS, flavour, effectivePriority, preemptible } = grant;
    try {
      const slot = options.selectSlot(selectedClass.id, flavour);
      const id = randomBytes(16).toString("hex");
      const result = store.acquire(
        {
          id,
          client: request.client,
          pool: options.pool,
          slot,
          kind: selectedClass.kind,
          class: selectedClass.id,
          memGiB: selectedClass.limits.memGiB,
          cpuPct: selectedClass.limits.cpuPct,
          ttlS,
          maxTtlS: selectedClass.maxTtlS,
          idleTtlS: selectedClass.idleTtlS ?? null,
          admission: { flavour, effectivePriority, preemptible },
          tag: request.tag,
          workspaceKey: deriveWorkspaceKey(
            request.client,
            selectedClass.kind,
            request.requirements.repoKey,
            id,
          ),
          limits: selectedClass.limits,
        },
        { slots: pool.slots.total, memGiB: pool.memGiB, cpuQuotaPct: pool.cpuQuotaPct },
        withinDeadline,
      );
      onTransitions?.(result.transitions);
      if (result.granted) return { kind: "granted", lease: result.lease };
      if (result.reason === "deadline") return { kind: "failed", failure: "deadline" };
      if (result.reason === null) return { kind: "failed", failure: "commit" };
      return { kind: "conflict", reason: result.reason };
    } catch {
      return { kind: "failed", failure: "commit" };
    }
  };
}

/** The caller owns the shared store and its restart and close lifecycle. */
export function createAdmissionWithStore(
  options: AdmissionServiceOptions,
  store: LeaseStore,
  onTransitions?: (events: LeaseEvent[]) => void,
): SharedAdmission {
  const queue = new AdmissionQueue(options, commitLease(store, options, onTransitions));
  return {
    acquire: (input) => queue.acquire(input),
    wake: (): void => {
      queue.wake();
    },
    refuseQueued: (reason): void => {
      queue.refuseQueued(reason);
    },
  };
}

export function createAdmission(options: AdmissionServiceOptions): AdmissionService {
  const store = new LeaseStore(
    options.databasePath,
    options.epochSeconds ?? ((): number => Math.floor(Date.now() / 1000)),
  );
  try {
    const { acquire, wake } = createAdmissionWithStore(options, store);
    return {
      acquire,
      wake,
      close: (): void => {
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
