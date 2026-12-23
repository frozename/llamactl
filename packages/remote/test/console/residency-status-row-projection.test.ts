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
  leases?: unknown;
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

const EVICTION_OPERATION_ID = "evict:w1:w2:0f8c2a7e-1b2c-4d5e-8f90-123456789abc";

function evictionStatusInput(): unknown {
  return {
    node: "local",
    store: {
      path: "/sensitive/residency.db",
      scope: "serving-process",
      present: true,
      nonterminal: [
        {
          operationId: EVICTION_OPERATION_ID,
          model: "evict:w1",
          phase: "pending",
          targetState: "evicted-by:w2",
          reservationGiB: 0,
          createdAtMs: 1000,
          updatedAtMs: 2000,
          ownerId: "private-owner",
          fenceToken: 3,
        },
      ],
    },
    lifecycle: {
      status: "available",
      scope: "serving-process",
      workloads: [
        { model: "w1", state: "draining" },
        { model: "w2", state: "loading" },
      ],
    },
  };
}

describe("console residencyStatus row projection (#284)", () => {
  test("R1: an eviction operation id with ':' still projects", () => {
    const projected = project(evictionStatusInput());

    expect(projected).toEqual({
      node: "local",
      store: {
        scope: "serving-process",
        present: true,
        nonterminal: [
          {
            operationId: EVICTION_OPERATION_ID,
            phase: "pending",
            createdAtMs: 1000,
            updatedAtMs: 2000,
          },
        ],
      },
      lifecycle: {
        scope: "serving-process",
        status: "available",
        workloads: [
          { model: "w1", state: "draining" },
          { model: "w2", state: "loading" },
        ],
      },
    });
  });

  test("R2: a rel-keyed keep-alive lifecycle row is dropped, its siblings and other sections survive", () => {
    const leases = {
      status: "available",
      scope: "serving-process",
      workloads: [{ workload: "w1", phase: "open" }],
    };
    const managed = {
      ownerNodeId: "worker-a",
      ledger: "available",
      profile: { kind: "selected", profile: "interactive" },
      budgetGiB: 24,
      claims: [{ workload: "w1", kind: "ModelRun", state: "pending", allocationGiB: 8 }],
      execution: [
        { group: "metal", executing: 1, queued: 2, oldestQueuedWaitMs: 185, fenced: false },
      ],
    };
    const omlxNative = {
      scope: "serving-process",
      workloads: [{ workload: "o1", mode: "process-fallback" }],
    };
    const projected = project({
      node: "local",
      lifecycle: {
        status: "available",
        scope: "serving-process",
        workloads: [
          {
            model: "Qwen3.6-35B-A3B-GGUF/Qwen3.6-35B-A3B-UD-Q4_K_M.gguf",
            state: "ready",
          },
          { model: "w1", state: "loading" },
        ],
      },
      leases,
      managed,
      omlxNative,
    });

    expect(projected).not.toBeNull();
    expect(projected?.lifecycle?.workloads).toEqual([{ model: "w1", state: "loading" }]);
    expect(projected?.leases).toEqual(leases);
    expect(projected?.managed).toEqual(managed);
    expect(projected?.omlxNative).toEqual(omlxNative);
  });

  test("R3: path-like lifecycle models never reach the wire", () => {
    const projected = project({
      node: "local",
      lifecycle: {
        status: "available",
        scope: "serving-process",
        workloads: [
          { model: "/Users/op/models/a.gguf", state: "ready" },
          { model: "sub/../../x", state: "ready" },
          { model: "../x", state: "failed" },
          { model: "w1", state: "failed" },
        ],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected?.lifecycle?.workloads).toEqual([{ model: "w1", state: "failed" }]);
    expect(JSON.stringify(projected)).not.toContain("Users");
    expect(JSON.stringify(projected)).not.toContain("..");
  });

  test("R4: a nonterminal row with an unsafe operation id is dropped, its sibling kept", () => {
    const projected = project({
      node: "local",
      store: {
        path: "/sensitive/residency.db",
        scope: "serving-process",
        present: true,
        nonterminal: [
          { operationId: "op/../../x", phase: "pending" },
          { operationId: "op-1", phase: "committed", createdAtMs: 5 },
        ],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected?.store).toEqual({
      scope: "serving-process",
      present: true,
      nonterminal: [{ operationId: "op-1", phase: "committed", createdAtMs: 5 }],
    });
  });

  test("R5: a lifecycle row with an unknown state is dropped, not the status", () => {
    const projected = project({
      node: "local",
      lifecycle: {
        status: "available",
        scope: "serving-process",
        workloads: [
          { model: "w9", state: "hibernating" },
          { model: "w1", state: "ready" },
        ],
      },
    });

    expect(projected).not.toBeNull();
    expect(projected?.lifecycle?.workloads).toEqual([{ model: "w1", state: "ready" }]);
  });

  test("G1: an unsafe top-level node still projects null", () => {
    const projected = project({
      node: "bad/node",
      lifecycle: { status: "available", scope: "serving-process", workloads: [] },
    });

    expect(projected).toBeNull();
  });

  test("G2: the evict row carries no operator-only fields", () => {
    const projected = project(evictionStatusInput());

    expect(projected).not.toBeNull();
    const row = projected?.store?.nonterminal?.[0];
    for (const key of ["model", "targetState", "reservationGiB", "ownerId", "fenceToken"]) {
      expect(keyState(row, key)).toBe(false);
    }
    expect(keyState(projected?.store, "path")).toBe(false);
  });
});
