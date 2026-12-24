// #284 RED — the console projection must expose createdAtMs/updatedAtMs on
// nonterminal residency operations while continuing to strip operator-only
// fields. Assertions run on the JSON wire shape because zod's catch(undefined)
// leaves undefined-valued keys in the in-memory object.

import { describe, expect, test } from "bun:test";

import { CONSOLE_ALLOWLIST } from "../../src/console/allowlist.js";

type OperationRowInput = Record<string, unknown>;

type OperationWire = {
  operationId: string;
  phase: string;
  createdAtMs?: number;
  updatedAtMs?: number;
};

type ResidencyWire = {
  node: string;
  store?: {
    present: boolean;
    scope: string;
    nonterminal?: OperationWire[];
  };
};

const wire = (value: unknown): ResidencyWire => JSON.parse(JSON.stringify(value)) as ResidencyWire;

function project(out: unknown): ResidencyWire {
  const entry = CONSOLE_ALLOWLIST["residencyStatus"];
  expect(entry).toBeDefined();
  return wire(entry!.project(out));
}

function outWithRows(nonterminal: readonly OperationRowInput[]): unknown {
  return {
    node: "local",
    store: {
      path: "/sensitive/residency.db",
      scope: "serving-process",
      present: true,
      nonterminal: [...nonterminal],
    },
  };
}

function projectRows(nonterminal: readonly OperationRowInput[]): ResidencyWire {
  return project(outWithRows(nonterminal));
}

function hasKey(row: OperationWire | undefined, key: string): boolean | undefined {
  return row === undefined ? undefined : key in row;
}

const RICH_OPERATION = {
  operationId: "op-1",
  model: "profile-switch:local",
  phase: "committed",
  targetState: "ready",
  reservationGiB: 6.5,
  createdAtMs: 1_000,
  updatedAtMs: 91_000,
  ownerId: "private-owner",
  fenceToken: 7,
};

const CREATED_ONLY = {
  operationId: "op-c",
  phase: "pending",
  createdAtMs: 2_000,
};

const UPDATED_ONLY = {
  operationId: "op-u",
  phase: "committed",
  updatedAtMs: 3_000,
};

const INVALID_UPDATED = {
  operationId: "op-soon",
  phase: "committed",
  createdAtMs: 4_000,
  updatedAtMs: "soon",
};

const INVALID_CREATED = {
  operationId: "op-neg",
  phase: "pending",
  createdAtMs: -5,
  updatedAtMs: 6_000,
};

describe("console residencyStatus operation progress projection (#284)", () => {
  test("P1: committed rows expose timing without store or operator-only fields", () => {
    const projected = projectRows([RICH_OPERATION]);

    expect(projected.store?.nonterminal?.[0]).toEqual({
      operationId: "op-1",
      phase: "committed",
      createdAtMs: 1_000,
      updatedAtMs: 91_000,
    });
    expect("path" in projected.store!).toBe(false);
  });

  test("P2-red: createdAtMs and updatedAtMs project independently", () => {
    const rows = projectRows([CREATED_ONLY, UPDATED_ONLY]).store?.nonterminal;

    expect(rows?.[0]).toEqual({
      operationId: "op-c",
      phase: "pending",
      createdAtMs: 2_000,
    });
    expect(rows?.[1]).toEqual({
      operationId: "op-u",
      phase: "committed",
      updatedAtMs: 3_000,
    });
  });

  test("P3-red: a valid sibling timestamp survives an invalid timestamp", () => {
    const rows = projectRows([INVALID_UPDATED, INVALID_CREATED]).store?.nonterminal;

    expect(rows?.[0]?.createdAtMs).toBe(4_000);
    expect(rows?.[1]?.updatedAtMs).toBe(6_000);
  });

  test("P2-guard: the older-agent row shape remains exactly operationId and phase", () => {
    const projected = projectRows([{ operationId: "op-old", phase: "pending" }]);

    expect(projected.store?.nonterminal?.[0]).toEqual({
      operationId: "op-old",
      phase: "pending",
    });
  });

  test("P3-guard: invalid timestamps drop only their own keys and preserve row order", () => {
    const projected = projectRows([INVALID_UPDATED, INVALID_CREATED]);

    expect(projected).not.toBeNull();
    const rows = projected.store?.nonterminal;
    expect(rows).toHaveLength(2);
    expect(rows?.map((row) => row.operationId)).toEqual(["op-soon", "op-neg"]);
    expect(hasKey(rows?.[0], "updatedAtMs")).toBe(false);
    expect(hasKey(rows?.[1], "createdAtMs")).toBe(false);
  });

  test("P4-guard: operator-only operation fields never reach the wire", () => {
    const rows = projectRows([
      RICH_OPERATION,
      CREATED_ONLY,
      UPDATED_ONLY,
      INVALID_UPDATED,
      INVALID_CREATED,
    ]).store?.nonterminal;
    const forbidden = ["model", "targetState", "reservationGiB", "ownerId", "fenceToken"];

    expect(rows).toHaveLength(5);
    for (const row of rows ?? []) {
      for (const key of forbidden) {
        expect(hasKey(row, key)).toBe(false);
      }
    }
  });
});

test("console residencyStatus preserves execution fence detail", () => {
  const entry = CONSOLE_ALLOWLIST["residencyStatus"];
  expect(entry).toBeDefined();
  const projected = wire(
    entry!.project({
      node: "local",
      managed: {
        ownerNodeId: "local",
        ledger: "available",
        profile: { kind: "unselected" },
        budgetGiB: null,
        claims: [],
        execution: [
          {
            group: "metal",
            executing: 0,
            queued: 0,
            fenced: true,
            fenceReason: "deadline",
            fenceWorkload: "granite",
            fenceDurationMs: 12,
            fenceBytesReceived: 34,
            operatorOnly: "drop-me",
          },
        ],
      },
    }),
  ) as unknown as {
    managed?: { execution?: Record<string, unknown>[] };
  };

  expect(projected.managed?.execution?.[0]).toEqual({
    group: "metal",
    executing: 0,
    queued: 0,
    fenced: true,
    fenceReason: "deadline",
    fenceWorkload: "granite",
    fenceDurationMs: 12,
    fenceBytesReceived: 34,
  });
});
