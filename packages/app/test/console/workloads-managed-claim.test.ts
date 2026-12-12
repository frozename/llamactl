// #284 RED — per-workload managed claim wording in the console. The export is
// absent on the base commit, so each case first pins the namespace export with
// a typeof assertion and fails there by assertion, never by an import error.

import { describe, expect, test } from "bun:test";

import type { WorkloadResidencyStatus } from "../../src/console/workloads-scope";

import * as scopeModule from "../../src/console/workloads-scope";

const scope = scopeModule as typeof scopeModule & {
  workloadManagedClaimOf?: (
    status: WorkloadResidencyStatus | undefined,
    workload: string,
  ) => string | null;
};

type Managed = NonNullable<WorkloadResidencyStatus["managed"]>;
type Claim = Managed["claims"][number];
type ClaimState = Claim["state"];

const WORKLOAD = "qwen";

function claim(workload: string, state: ClaimState, allocationGiB: number): Claim {
  return { workload, kind: "ModelRun", state, allocationGiB };
}

function managedSection(
  claims: readonly Claim[],
  ledger: Managed["ledger"] = "available",
): Managed {
  return {
    ownerNodeId: "local",
    ledger,
    profile: { kind: "selected", profile: "interactive" },
    budgetGiB: 24,
    claims: [...claims],
    execution: null,
  };
}

function statusFixture(input: { node?: string; managed?: Managed }): WorkloadResidencyStatus {
  return {
    node: input.node ?? "local",
    ...(input.managed === undefined ? {} : { managed: input.managed }),
  };
}

function statusWithClaim(state: ClaimState, allocationGiB: number): WorkloadResidencyStatus {
  return statusFixture({ managed: managedSection([claim(WORKLOAD, state, allocationGiB)]) });
}

function managedClaimOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string | null {
  expect(typeof scope.workloadManagedClaimOf).toBe("function");
  return scope.workloadManagedClaimOf(status, workload);
}

describe("workloadManagedClaimOf (#284)", () => {
  test("M1: renders resident, pending and uncertain claim state wording", () => {
    expect(managedClaimOf(statusWithClaim("resident", 8), WORKLOAD)).toBe(
      "Managed resident · 8.0 GiB",
    );
    expect(managedClaimOf(statusWithClaim("pending", 2.5), WORKLOAD)).toBe(
      "Managed pending · 2.5 GiB",
    );
    expect(managedClaimOf(statusWithClaim("uncertain", 0), WORKLOAD)).toBe(
      "Managed uncertain · 0.0 GiB",
    );
  });

  test("M2: claims match the workload name exactly, never by prefix", () => {
    const status = statusFixture({
      managed: managedSection([claim("qwen-mlx", "resident", 8), claim(WORKLOAD, "pending", 2.5)]),
    });

    expect(managedClaimOf(status, WORKLOAD)).toBe("Managed pending · 2.5 GiB");
    expect(managedClaimOf(status, "qwen-awq")).toBeNull();
    expect(managedClaimOf(status, "qwen-mlx")).toBe("Managed resident · 8.0 GiB");
  });

  test("M3: an unavailable ledger, missing managed section or missing status renders no claim", () => {
    const unavailable = statusFixture({
      managed: managedSection([claim(WORKLOAD, "resident", 8)], "unavailable"),
    });

    expect(managedClaimOf(unavailable, WORKLOAD)).toBeNull();
    expect(managedClaimOf(statusFixture({}), WORKLOAD)).toBeNull();
    expect(managedClaimOf(undefined, WORKLOAD)).toBeNull();
  });

  test("M4: residencyForNode gates a managed claim to the status node", () => {
    const gpu: WorkloadResidencyStatus = {
      ...statusFixture({ managed: managedSection([claim(WORKLOAD, "resident", 8)]) }),
      node: "gpu-1",
    };

    expect(managedClaimOf(scope.residencyForNode(gpu, "local"), WORKLOAD)).toBeNull();
    expect(managedClaimOf(scope.residencyForNode(gpu, "gpu-1"), WORKLOAD)).toBe(
      "Managed resident · 8.0 GiB",
    );
  });
});
