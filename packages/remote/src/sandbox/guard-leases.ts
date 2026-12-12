import type { GuardLease, GuardLeases } from "./decode-guard.js";
import type { SandboxService } from "./service.js";

export function createGuardLeases(
  control: Pick<SandboxService["control"], "list" | "release">,
  bearer: (client: string, procedure: "sandbox.list" | "sandbox.release") => string,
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
      // Release is the available operation until cell exposes preemption.
      const result = await control.release({
        bearer: bearer(lease.client, "sandbox.release"),
        input: { leaseId: lease.leaseId },
      });
      if (!result.ok) throw new Error("Unable to release lease");
    },
  };
}
