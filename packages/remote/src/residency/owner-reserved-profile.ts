import { setTimeout } from "node:timers/promises";

import type { IdleProfileWindow } from "./owner-activity.js";
import type { ReservedProfileMutation } from "./profile-protocol.js";

import { residencyApplyProfileRefusal, type ResidencyApplyProfileResult } from "./apply-profile.js";
import { MANAGED_PROFILE_RESERVATION_MAX_MS } from "./profile-protocol.js";

export type ApplyReservedProfile = (
  input: ReservedProfileMutation,
  client: AbortSignal | undefined,
) => Promise<ResidencyApplyProfileResult>;

const RETRY_MS = 25;

export function createReservedProfileApply(
  node: string,
  tryApply: (window: IdleProfileWindow) => Promise<ResidencyApplyProfileResult>,
  shutdown: AbortSignal,
): ApplyReservedProfile {
  let waiting = false;
  return async (input, client) => {
    const { from, to, expectedOperationId, deadlineMs } = input;
    const refuse = (reason: string, detail: string): ResidencyApplyProfileResult =>
      residencyApplyProfileRefusal({ reason, detail, node, from, to });
    if (input.node !== node) return refuse("ManagedOwnerRequired", "send the request to its owner");
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) return refuse("ReservationDeadlineExceeded", "the reservation expired");
    if (remaining > MANAGED_PROFILE_RESERVATION_MAX_MS) {
      return refuse("ReservationInvalidDeadline", "the reservation window exceeds the owner limit");
    }
    if (waiting) return refuse("NodeBusy", "a reservation already waits on this owner");
    const disconnected = client === undefined ? shutdown : AbortSignal.any([client, shutdown]);
    const signal = AbortSignal.any([disconnected, AbortSignal.timeout(remaining)]);
    waiting = true;
    try {
      while (!signal.aborted && Date.now() < deadlineMs) {
        const result = await tryApply({ from, to, expectedOperationId, deadlineMs, signal });
        if (result.refusal?.reason !== "OwnerNotIdle") return result;
        await setTimeout(RETRY_MS, undefined, { signal }).catch(() => undefined);
      }
      return disconnected.aborted
        ? refuse("ReservationCancelled", "the reservation was cancelled")
        : refuse("ReservationDeadlineExceeded", "the reservation expired");
    } finally {
      waiting = false;
    }
  };
}
