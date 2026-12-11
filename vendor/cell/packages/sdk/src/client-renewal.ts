import {
  decodeExecToken,
  type EpochS,
  RenewRequestSchema,
  RenewResponseSchema,
  type SandboxExecClaimsV1,
} from "@cell/contract";

import type { ClientGrant, RunClientDependencies } from "./client-api.js";

const minimumDelayMs = 1000;
const maxRenewAttempts = 8;

type LeaseToken = { readonly execToken: string; readonly expiresAt: EpochS };
type TimedLeaseToken = LeaseToken & { readonly deadline: EpochS };

function sameGrant(left: SandboxExecClaimsV1, right: SandboxExecClaimsV1): boolean {
  return (
    left.leaseId === right.leaseId &&
    left.client === right.client &&
    left.node === right.node &&
    left.kind === right.kind &&
    left.class === right.class &&
    left.workspaceKey === right.workspaceKey
  );
}

async function tryRenew(
  initial: SandboxExecClaimsV1,
  ttlS: number,
  control: RunClientDependencies["control"],
): Promise<TimedLeaseToken | undefined> {
  try {
    const request = RenewRequestSchema.parse({ leaseId: initial.leaseId, ttlS });
    const next = RenewResponseSchema.parse(await control.renew(request));
    if (!next.ok) return undefined;
    const claims = decodeExecToken(next.execToken);
    if (claims === undefined || !sameGrant(initial, claims)) return undefined;
    return { execToken: next.execToken, expiresAt: next.expiresAt, deadline: claims.exp };
  } catch {
    // A failed control-plane renewal is not a result for live data-plane work.
    return undefined;
  }
}

export function startRenewing(
  grant: ClientGrant,
  initial: SandboxExecClaimsV1,
  ttlS: number,
  deps: RunClientDependencies,
): { token: () => string; stop: () => void } {
  let current: TimedLeaseToken = {
    execToken: grant.execToken,
    expiresAt: grant.expiresAt,
    deadline: initial.exp,
  };
  const state = { active: true };
  const isActive = (): boolean => state.active;
  const renew = async (): Promise<void> => {
    for (let attempt = 0; isActive() && attempt < maxRenewAttempts; attempt += 1) {
      const delayMs = (current.deadline - ttlS / 3 - deps.nowEpochS()) * 1000;
      await deps.sleep(Math.max(minimumDelayMs, delayMs));
      if (!isActive() || deps.nowEpochS() >= current.expiresAt) return;
      const next = await tryRenew(initial, ttlS, deps.control);
      if (!isActive()) return;
      if (next === undefined) continue;
      const advanced = next.deadline > current.deadline;
      current = next;
      if (!advanced) return;
    }
  };
  void renew().catch(() => undefined);
  return {
    token: () => current.execToken,
    stop: (): void => {
      state.active = false;
    },
  };
}
