// Part of #284 (DF-11)

import { describe, expect, test } from "bun:test";

import { CONSOLE_ALLOWLIST } from "../../src/console/allowlist.js";

type ResidencyStatusWire = {
  node?: string;
  store?: {
    scope?: string;
    present?: boolean;
    nonterminal?: Record<string, unknown>[];
  };
  lifecycle?: {
    scope?: string;
    status?: string;
    workloads?: Record<string, unknown>[];
  };
  leases?: {
    scope?: string;
    status?: string;
    workloads?: Record<string, unknown>[];
  };
  managed?: unknown;
  omlxNative?: unknown;
} | null;

const wire = (value: unknown): ResidencyStatusWire =>
  JSON.parse(JSON.stringify(value)) as ResidencyStatusWire;

function project(out: unknown): ResidencyStatusWire {
  return wire(CONSOLE_ALLOWLIST["residencyStatus"]!.project(out));
}

function keyState(value: unknown, key: string): boolean | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? key in value
    : undefined;
}

describe("console residencyStatus lease activity projection (#284)", () => {
  test("L1: busy and draining counts reach the console while operator-only lease fields stay stripped", () => {
    const projected = project({
      node: "local",
      leases: {
        status: "available",
        scope: "serving-process",
        workloads: [
          { workload: "w1", phase: "open", epoch: 4, activeLeaseCount: 2, waiters: 1 },
          { workload: "w2", phase: "draining", epoch: 7, activeLeaseCount: 0, waiters: 3 },
        ],
        auditCount: 5,
        recentAudit: [
          {
            workload: "w1",
            epoch: 3,
            forced: true,
            revokedCount: 1,
            reason: "operator: private-lease-text",
          },
        ],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected?.leases).toEqual({
      status: "available",
      scope: "serving-process",
      workloads: [
        { workload: "w1", phase: "open", activeLeaseCount: 2, waiters: 1 },
        { workload: "w2", phase: "draining", activeLeaseCount: 0, waiters: 3 },
      ],
    });
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("private-lease-text");
    expect(serialized).not.toContain("epoch");
    expect(serialized).not.toContain("recentAudit");
    expect(serialized).not.toContain("auditCount");
  });

  test("L2: an idle row reports zero counts rather than unknown counts", () => {
    const projected = project({
      node: "local",
      leases: {
        status: "available",
        scope: "serving-process",
        workloads: [{ workload: "w1", phase: "open", epoch: 1, activeLeaseCount: 0, waiters: 0 }],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected?.leases).toEqual({
      status: "available",
      scope: "serving-process",
      workloads: [{ workload: "w1", phase: "open", activeLeaseCount: 0, waiters: 0 }],
    });
    const row = projected?.leases?.workloads?.[0];
    expect(keyState(row, "activeLeaseCount")).toBe(true);
    expect(keyState(row, "waiters")).toBe(true);
  });

  test("L3: a bad or missing count drops only that key and preserves rows, siblings and status", () => {
    const projected = project({
      node: "local",
      leases: {
        status: "available",
        scope: "serving-process",
        workloads: [
          { workload: "w1", phase: "open", activeLeaseCount: -1, waiters: 2 },
          { workload: "w2", phase: "open", activeLeaseCount: 1.5, waiters: "3" },
          { workload: "w3", phase: "draining", activeLeaseCount: 2 ** 53, waiters: 1 },
          { workload: "w4", phase: "unloaded" },
          { workload: "w5", phase: "open", activeLeaseCount: Number.NaN, waiters: 4 },
        ],
      },
      lifecycle: {
        status: "available",
        scope: "serving-process",
        workloads: [{ model: "w1", state: "ready" }],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected?.leases).toEqual({
      status: "available",
      scope: "serving-process",
      workloads: [
        { workload: "w1", phase: "open", waiters: 2 },
        { workload: "w2", phase: "open" },
        { workload: "w3", phase: "draining", waiters: 1 },
        { workload: "w4", phase: "unloaded" },
        { workload: "w5", phase: "open", waiters: 4 },
      ],
    });
    expect(projected?.lifecycle?.workloads).toEqual([{ model: "w1", state: "ready" }]);
  });
});
