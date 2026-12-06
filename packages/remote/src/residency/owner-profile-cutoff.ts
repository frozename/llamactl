import type { LocalEngineDemand } from "@llamactl/core/residency/engine-forwarder";

import { setTimeout } from "node:timers/promises";

import type { IdleProfileWindow } from "./owner-activity.js";

import { residencyApplyProfileRefusal, type ResidencyApplyProfileResult } from "./apply-profile.js";
import {
  MANAGED_PROFILE_APPLY_TIMEOUT_MS,
  MANAGED_PROFILE_RESERVATION_MAX_MS,
} from "./profile-protocol.js";
import { RequestAdmissionError } from "./request-admission.js";

export interface OwnerCutoffWork {
  ordering: { kind: "independent" } | { kind: "sequence"; key: string };
  pinned?: boolean;
}

export interface OwnerProfileCutoffOptions {
  classify: (request: Readonly<LocalEngineDemand>) => OwnerCutoffWork | undefined;
  verifyExclusiveIngress: () => unknown;
  maxSwitchWaitMs: number;
}

/** From a trusted adapter's oldest compatible undispatched independent head. */
export interface OwnerCutoffHead {
  requestId: string;
  independent: boolean;
  from: string;
  to: string;
  expectedOperationId: string;
  parkedAtMs: number;
  firstResponseDeadlineMs: number;
  switchMs: number;
  readinessMs: number;
  prefillMs: number;
}

export type ApplyCutoffProfile = (
  head: OwnerCutoffHead,
  client?: AbortSignal,
) => Promise<ResidencyApplyProfileResult>;

interface Reservation {
  signature: string;
  cutoffMs: number;
  retainUntilMs: number;
  barrier: AbortController;
  signal: AbortSignal;
  result: Promise<ResidencyApplyProfileResult>;
}

const RECHECK_MS = 25;
const MAX_RECENT = 64;

function verified(options: OwnerProfileCutoffOptions): boolean {
  try {
    return options.verifyExclusiveIngress() === true;
  } catch {
    return false;
  }
}

function nonnegativeMs(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function headRefusal(
  head: OwnerCutoffHead,
  now: number,
): [reason: string, detail: string] | undefined {
  if (!head.independent)
    return ["ReservationOrderingBarrier", "the head is not independently qualified"];
  const {
    requestId,
    expectedOperationId,
    from,
    to,
    parkedAtMs,
    firstResponseDeadlineMs,
    switchMs,
    readinessMs,
    prefillMs,
  } = head;
  const valid =
    requestId.length > 0 &&
    requestId.length <= 256 &&
    expectedOperationId.length > 0 &&
    [parkedAtMs, firstResponseDeadlineMs, switchMs, readinessMs, prefillMs].every(nonnegativeMs) &&
    parkedAtMs <= now &&
    firstResponseDeadlineMs - parkedAtMs <= MANAGED_PROFILE_APPLY_TIMEOUT_MS &&
    from.trim() !== "" &&
    to.trim() !== "" &&
    from !== to;
  return valid ? undefined : ["ReservationInvalidDeadline", "invalid switch head or timing"];
}

export class OwnerProfileCutoff {
  private current: Reservation | undefined;
  private readonly recent = new Map<string, Reservation>();

  constructor(private readonly options: OwnerProfileCutoffOptions) {
    if (
      !Number.isSafeInteger(options.maxSwitchWaitMs) ||
      options.maxSwitchWaitMs <= 0 ||
      options.maxSwitchWaitMs > MANAGED_PROFILE_RESERVATION_MAX_MS
    ) {
      throw new Error("ManagedOwnerCutoffInvalidSwitchWait");
    }
  }

  private isWaiting(reservation: Reservation | undefined): reservation is Reservation {
    return (
      reservation !== undefined &&
      this.current === reservation &&
      !reservation.signal.aborted &&
      Date.now() < reservation.cutoffMs
    );
  }

  checkDemand(request: LocalEngineDemand | undefined): RequestAdmissionError | undefined {
    const reservation = this.current;
    if (!this.isWaiting(reservation)) return undefined;
    const ingress = verified(this.options);
    if (!this.isWaiting(reservation)) return undefined;
    if (!ingress) {
      reservation.barrier.abort("ingress-unverified");
      return undefined;
    }
    let work: OwnerCutoffWork | undefined;
    try {
      if (request !== undefined && request.pinned !== true) work = this.options.classify(request);
    } catch {
      // Unavailable classification is an ordering barrier.
    }
    if (!this.isWaiting(reservation)) return undefined;
    if (work?.ordering.kind !== "independent" || work.pinned === true) {
      reservation.barrier.abort();
      return undefined;
    }
    return new RequestAdmissionError("QueueFull", 1000, "owner-profile-cutoff");
  }

  apply(
    node: string,
    tryApply: (window: IdleProfileWindow, cutoffMs: number) => Promise<ResidencyApplyProfileResult>,
    shutdown: AbortSignal,
  ): ApplyCutoffProfile {
    return (head, client) => {
      const {
        requestId,
        from,
        to,
        expectedOperationId,
        parkedAtMs,
        firstResponseDeadlineMs,
        switchMs,
        readinessMs,
        prefillMs,
      } = head;
      const refuse = (reason: string, detail: string): ResidencyApplyProfileResult =>
        residencyApplyProfileRefusal({ node, from, to, reason, detail });
      const now = Date.now();
      const invalid = headRefusal(head, now);
      if (invalid !== undefined) return Promise.resolve(refuse(...invalid));
      const cutoffMs = Math.min(
        parkedAtMs + this.options.maxSwitchWaitMs,
        firstResponseDeadlineMs - switchMs - readinessMs - prefillMs,
      );
      const signature = JSON.stringify([
        from,
        to,
        expectedOperationId,
        parkedAtMs,
        firstResponseDeadlineMs,
        switchMs,
        readinessMs,
        prefillMs,
      ]);
      for (const [id, entry] of this.recent) {
        if (entry !== this.current && entry.retainUntilMs <= now) this.recent.delete(id);
      }
      const existing = this.recent.get(requestId);
      if (existing !== undefined) {
        return existing.signature === signature
          ? existing.result
          : Promise.resolve(
              refuse(
                "ReservationHeadChanged",
                "the request already fixed its profile and deadline",
              ),
            );
      }
      if (cutoffMs <= now) {
        return Promise.resolve(refuse("ReservationDeadlineExceeded", "the switch cutoff elapsed"));
      }
      if (this.current !== undefined || this.recent.size >= MAX_RECENT) {
        return Promise.resolve(refuse("NodeBusy", "owner switch reservations are at capacity"));
      }
      if (!verified(this.options)) {
        return Promise.resolve(
          refuse("OwnerIngressUnverified", "exclusive owner ingress is unverified"),
        );
      }
      const barrier = new AbortController();
      const disconnected = client === undefined ? shutdown : AbortSignal.any([client, shutdown]);
      const deadlineMs = firstResponseDeadlineMs - prefillMs;
      const timedOut = AbortSignal.timeout(Math.min(2_147_483_647, deadlineMs - now));
      const signal = AbortSignal.any([disconnected, barrier.signal, timedOut]);
      const window = { from, to, expectedOperationId, deadlineMs, claimBeforeMs: cutoffMs, signal };
      // Publish before the switch callback can reenter owner admission.
      const result = Promise.resolve().then(async () => {
        try {
          while (!signal.aborted && Date.now() < cutoffMs) {
            if (!verified(this.options)) {
              return refuse("OwnerIngressUnverified", "exclusive owner ingress is unverified");
            }
            const applied = await tryApply(window, cutoffMs);
            if (applied.refusal?.reason !== "OwnerNotIdle") return applied;
            await setTimeout(Math.max(1, Math.min(RECHECK_MS, cutoffMs - Date.now())), undefined, {
              signal,
            }).catch(() => undefined);
          }
          if (disconnected.aborted)
            return refuse("ReservationCancelled", "the reservation was cancelled");
          if (barrier.signal.aborted) {
            return barrier.signal.reason === "ingress-unverified"
              ? refuse("OwnerIngressUnverified", "exclusive owner ingress is unverified")
              : refuse("ReservationOrderingBarrier", "legacy or pinned work arrived");
          }
          return refuse("ReservationDeadlineExceeded", "the switch cutoff elapsed");
        } finally {
          this.current = undefined;
        }
      });
      const reservation = {
        signature,
        cutoffMs,
        retainUntilMs: firstResponseDeadlineMs,
        barrier,
        signal,
        result,
      };
      this.current = reservation;
      this.recent.set(requestId, reservation);
      return result;
    };
  }
}
