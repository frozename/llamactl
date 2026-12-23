// #284 RED — per-workload lease activity wording in the console. The export is
// absent on the base commit, so each case first pins the namespace export with
// a typeof assertion and fails there by assertion, never by an import error.

import { describe, expect, test } from "bun:test";

import type { WorkloadResidencyStatus } from "../../src/console/workloads-scope";

import * as scopeModule from "../../src/console/workloads-scope";

const scope = scopeModule as typeof scopeModule & {
  workloadLeaseActivityOf?: (
    status: WorkloadResidencyStatus | undefined,
    workload: string,
  ) => string | null;
};

type Leases = NonNullable<WorkloadResidencyStatus["leases"]>;
type LeaseRow = Extract<Leases, { status: "available" }>["workloads"][number];
type LeasePhase = LeaseRow["phase"];

const WORKLOAD = "qwen";

function leaseRow(
  workload: string,
  phase: LeasePhase,
  activeLeaseCount: number,
  waiters: number,
): LeaseRow {
  return { workload, phase, epoch: 1, activeLeaseCount, waiters };
}

function leasesSection(rows: readonly LeaseRow[]): Leases {
  return {
    status: "available",
    scope: "serving-process",
    workloads: [...rows],
    auditCount: 0,
    recentAudit: [],
  };
}

function statusFixture(input: { leases?: Leases } = {}): WorkloadResidencyStatus {
  return {
    node: "local",
    ...(input.leases === undefined ? {} : { leases: input.leases }),
  };
}

function statusWithRows(rows: readonly LeaseRow[]): WorkloadResidencyStatus {
  return statusFixture({ leases: leasesSection(rows) });
}

function leaseActivityOf(
  status: WorkloadResidencyStatus | undefined,
  workload: string,
): string | null {
  expect(typeof scope.workloadLeaseActivityOf).toBe("function");
  return scope.workloadLeaseActivityOf(status, workload);
}

describe("workloadLeaseActivityOf (#284)", () => {
  test("L1: renders active and waiting lease counts", () => {
    expect(leaseActivityOf(statusWithRows([leaseRow(WORKLOAD, "open", 1, 0)]), WORKLOAD)).toBe(
      "1 active request",
    );
    expect(leaseActivityOf(statusWithRows([leaseRow(WORKLOAD, "open", 2, 1)]), WORKLOAD)).toBe(
      "2 active requests · 1 waiting",
    );
    expect(leaseActivityOf(statusWithRows([leaseRow(WORKLOAD, "open", 0, 3)]), WORKLOAD)).toBe(
      "3 waiting",
    );
  });

  test("L2: an idle workload renders no lease activity", () => {
    expect(
      leaseActivityOf(statusWithRows([leaseRow(WORKLOAD, "open", 0, 0)]), WORKLOAD),
    ).toBeNull();
  });

  test("L3: missing or unavailable lease data renders no lease activity", () => {
    expect(leaseActivityOf(undefined, WORKLOAD)).toBeNull();
    expect(leaseActivityOf(statusFixture(), WORKLOAD)).toBeNull();
    expect(
      leaseActivityOf(
        statusFixture({ leases: { status: "unavailable", scope: "serving-process" } }),
        WORKLOAD,
      ),
    ).toBeNull();
    expect(leaseActivityOf(statusWithRows([leaseRow("other", "open", 2, 1)]), WORKLOAD)).toBeNull();
  });

  test("L4: lease rows match the workload name exactly, never by prefix", () => {
    const status = statusWithRows([
      leaseRow("qwen-mlx", "open", 2, 1),
      leaseRow(WORKLOAD, "open", 0, 0),
    ]);

    expect(leaseActivityOf(status, WORKLOAD)).toBeNull();
    expect(leaseActivityOf(status, "qwen-awq")).toBeNull();
    expect(leaseActivityOf(status, "qwen-mlx")).toBe("2 active requests · 1 waiting");
  });

  test("L5: counts outside the non-negative safe integers are treated as zero", () => {
    const nanActive = {
      workload: WORKLOAD,
      phase: "open",
      epoch: 1,
      activeLeaseCount: NaN,
      waiters: 2,
    } as unknown as LeaseRow;
    const invalidActiveAndWaiters = {
      workload: WORKLOAD,
      phase: "open",
      epoch: 1,
      activeLeaseCount: -1,
      waiters: 1.5,
    } as unknown as LeaseRow;
    const infiniteActive = {
      workload: WORKLOAD,
      phase: "open",
      epoch: 1,
      activeLeaseCount: Infinity,
      waiters: 0,
    } as unknown as LeaseRow;
    const fractionalActiveAndInfiniteWaiters = {
      workload: WORKLOAD,
      phase: "open",
      epoch: 1,
      activeLeaseCount: 1.5,
      waiters: Infinity,
    } as unknown as LeaseRow;

    expect(leaseActivityOf(statusWithRows([nanActive]), WORKLOAD)).toBe("2 waiting");
    expect(leaseActivityOf(statusWithRows([invalidActiveAndWaiters]), WORKLOAD)).toBeNull();
    expect(leaseActivityOf(statusWithRows([infiniteActive]), WORKLOAD)).toBeNull();
    expect(
      leaseActivityOf(statusWithRows([fractionalActiveAndInfiniteWaiters]), WORKLOAD),
    ).toBeNull();
  });

  test("L6: a draining phase does not suppress active lease counts", () => {
    expect(leaseActivityOf(statusWithRows([leaseRow(WORKLOAD, "draining", 2, 0)]), WORKLOAD)).toBe(
      "2 active requests",
    );
  });
});
