import type { ControlPlane } from "@cell/node";

import type { GuardLease, GuardLeases } from "./decode-guard.js";

export function createGuardLeases(
  control: Pick<ControlPlane, "list" | "preempt">,
  bearer: (client: string, procedure: "sandbox.list") => string,
  clientIds: () => readonly string[],
): GuardLeases {
  return {
    async active(): Promise<readonly GuardLease[]> {
      const leases = [];
      for (const id of clientIds()) {
        const result = await control.list({ bearer: bearer(id, "sandbox.list"), input: {} });
        if (!result.ok) throw new Error("Unable to list leases");
        leases.push(
          ...result.data
            .filter((lease) => lease.state === "active")
            .map(({ leaseId, client, preemptible }) => ({ leaseId, client, preemptible })),
        );
      }
      return leases;
    },
    async preempt(lease): Promise<void> {
      // preempt is Cell's trusted in-process operation; a lease already terminal or unknown counts as done.
      const result = await control.preempt(lease.leaseId);
      if (!result.ok) throw new Error("Unable to preempt lease");
      if (!result.data.preempted && result.data.state === "active") {
        throw new Error("Lease was not eligible for preemption");
      }
    },
  };
}
