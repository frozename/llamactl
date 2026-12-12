// packages/app/test/console/workloads-residency-label.test.ts
// Issue #335 batch 115 — pins the residency read-out the workloads drawer
// renders: the console wording for each of the eight lifecycle states
// (downloaded reads "Cold", unloading reads "Draining"), the ready-plus-
// unloaded fall-through to "Unknown", a failed state outranking a draining
// lease, the guarded reads of the lifecycle and leases sections (an
// unavailable section contributes nothing, even when a stale raw workloads
// array rides along on the payload), exact model matching for the lifecycle
// row so a sibling model never labels a workload, and the node gate that
// stops another node's status from labelling this node's rows.

import { describe, expect, test } from "bun:test";

import type { WorkloadResidencyStatus } from "../../src/console/workloads-scope";

import { residencyForNode, workloadResidencyOf } from "../../src/console/workloads-scope";

type Lifecycle = NonNullable<WorkloadResidencyStatus["lifecycle"]>;
type Leases = NonNullable<WorkloadResidencyStatus["leases"]>;
type LifecycleRow = Extract<Lifecycle, { status: "available" }>["workloads"][number];
type LeaseRow = Extract<Leases, { status: "available" }>["workloads"][number];
type LifecycleState = LifecycleRow["state"];
type LeasePhase = LeaseRow["phase"];

const WORKLOAD = "qwen2.5-7b";
const UPDATED_AT_MS = 1_753_900_000_000;

function lifecycleRow(model: string, state: LifecycleState): LifecycleRow {
  return {
    model,
    group: null,
    state,
    occupying: state === "ready",
    version: 1,
    updatedAtMs: UPDATED_AT_MS,
  };
}

function leaseRow(workload: string, phase: LeasePhase): LeaseRow {
  return { workload, phase, epoch: 3, activeLeaseCount: 1, waiters: 0 };
}

function lifecycleSection(rows: readonly LifecycleRow[]): Lifecycle {
  return {
    status: "available",
    scope: "serving-process",
    workloads: [...rows],
    exclusiveViolations: [],
  };
}

function leasesSection(rows: readonly LeaseRow[]): Leases {
  return {
    status: "available",
    scope: "serving-process",
    workloads: [...rows],
    auditCount: rows.length,
    recentAudit: [],
  };
}

interface FixtureInput {
  node?: string;
  lifecycle?: Lifecycle;
  leases?: Leases;
}

function statusFixture(input: FixtureInput): WorkloadResidencyStatus {
  return {
    node: input.node ?? "local",
    ...(input.lifecycle !== undefined ? { lifecycle: input.lifecycle } : {}),
    ...(input.leases !== undefined ? { leases: input.leases } : {}),
  };
}

// One lifecycle row for the pinned workload, optionally with a lease row.
function residencyFor(state: LifecycleState, phase?: LeasePhase): WorkloadResidencyStatus {
  return statusFixture({
    lifecycle: lifecycleSection([lifecycleRow(WORKLOAD, state)]),
    ...(phase !== undefined ? { leases: leasesSection([leaseRow(WORKLOAD, phase)]) } : {}),
  });
}

// The wording each lifecycle state maps to. `downloaded` is deliberately not
// "Downloaded" (the console says "Cold") and `unloading` is not "Unloading"
// (an unload in flight is still draining its leases).
const LABEL_BY_STATE: readonly [LifecycleState, string][] = [
  ["unavailable", "Unavailable"],
  ["downloaded", "Cold"],
  ["loading", "Loading"],
  ["warming", "Loading"],
  ["ready", "Ready"],
  ["draining", "Draining"],
  ["unloading", "Draining"],
  ["failed", "Failed"],
];

describe("console workload residency labels (#335 batch 115)", () => {
  test("case 1: renders each lifecycle state with its console wording", () => {
    const rendered = LABEL_BY_STATE.map(([state]) =>
      workloadResidencyOf(residencyFor(state), WORKLOAD),
    );
    expect(rendered).toEqual(LABEL_BY_STATE.map(([, label]) => label));
  });

  test("case 2: a ready workload with an unloaded lease is Unknown, with an open lease it is Ready", () => {
    expect(workloadResidencyOf(residencyFor("ready", "unloaded"), WORKLOAD)).toBe("Unknown");
    expect(workloadResidencyOf(residencyFor("ready", "draining"), WORKLOAD)).toBe("Draining");
    expect(workloadResidencyOf(residencyFor("ready", "open"), WORKLOAD)).toBe("Ready");
  });

  test("case 3: a failed lifecycle state outranks a draining lease", () => {
    expect(workloadResidencyOf(residencyFor("failed", "draining"), WORKLOAD)).toBe("Failed");
  });

  test("case 4: an unreadable lifecycle section is Unknown whatever the leases say", () => {
    const status = statusFixture({
      lifecycle: { status: "unavailable", scope: "serving-process", reason: "StoreUnreadable" },
      leases: leasesSection([leaseRow(WORKLOAD, "open")]),
    });
    expect(workloadResidencyOf(status, WORKLOAD)).toBe("Unknown");

    // No lifecycle section at all (an older payload) is Unknown even with an
    // open lease, and so is a lifecycle the workload simply is not in.
    expect(
      workloadResidencyOf(
        statusFixture({ leases: leasesSection([leaseRow(WORKLOAD, "open")]) }),
        WORKLOAD,
      ),
    ).toBe("Unknown");
    const other = statusFixture({
      lifecycle: lifecycleSection([lifecycleRow("other-model", "ready")]),
      leases: leasesSection([leaseRow(WORKLOAD, "open")]),
    });
    expect(workloadResidencyOf(other, WORKLOAD)).toBe("Unknown");
  });

  test("case 5: an unavailable leases section contributes nothing, raw array or not", () => {
    const plain = statusFixture({
      lifecycle: lifecycleSection([lifecycleRow(WORKLOAD, "ready")]),
      leases: { status: "unavailable", scope: "serving-process" },
    });
    // A payload that reports leases unavailable while a stale raw workloads
    // array is still hanging off the section: the status guard decides, not
    // the presence of the array.
    const raw = statusFixture({
      lifecycle: lifecycleSection([lifecycleRow(WORKLOAD, "ready")]),
      leases: {
        status: "unavailable",
        scope: "serving-process",
        workloads: [{ workload: WORKLOAD, phase: "draining" }],
      } as Leases,
    });
    expect(workloadResidencyOf(plain, WORKLOAD)).toBe("Ready");
    expect(workloadResidencyOf(raw, WORKLOAD)).toBe("Ready");
  });

  test("case 6: a draining lease outranks a cold resident", () => {
    expect(workloadResidencyOf(residencyFor("downloaded", "draining"), WORKLOAD)).toBe("Draining");
  });

  test("case 7: the lifecycle row matches the model exactly, never by prefix", () => {
    const status = statusFixture({
      lifecycle: lifecycleSection([
        lifecycleRow(`${WORKLOAD}-mlx`, "failed"),
        lifecycleRow(WORKLOAD, "ready"),
      ]),
    });
    expect(workloadResidencyOf(status, WORKLOAD)).toBe("Ready");
    expect(workloadResidencyOf(status, `${WORKLOAD}-awq`)).toBe("Unknown");
    expect(workloadResidencyOf(status, `${WORKLOAD}-mlx`)).toBe("Failed");
  });

  test("case 8: residencyForNode keeps another node status out of the label", () => {
    const local = statusFixture({
      node: "local",
      lifecycle: lifecycleSection([lifecycleRow(WORKLOAD, "ready")]),
    });
    expect(residencyForNode(local, "local")).toBe(local);
    expect(residencyForNode(local, "gpu-1")).toBeUndefined();
    expect(residencyForNode(undefined, "local")).toBeUndefined();
    expect(residencyForNode(null, "local")).toBeUndefined();
    // A status from another node never leaks its labels into this node's rows.
    const gpu = { ...residencyFor("failed"), node: "gpu-1" };
    expect(residencyForNode(gpu, "local")).toBeUndefined();
    expect(residencyForNode(gpu, "gpu-1")).toBe(gpu);
    expect(workloadResidencyOf(residencyForNode(gpu, "local"), WORKLOAD)).toBe("Unknown");
  });
});
