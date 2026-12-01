// Part of #284
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildResidencyStatus,
  type ResidencyStatusNonterminalOperation,
} from "../../src/residency/procedures.js";
import {
  openResidencyOperationStore,
  readResidencyStoreSnapshot,
  type ResidencyOperationRecord,
} from "../../src/residency/store.js";
import { mkdtempSync, rmSync } from "../../src/safe-fs.js";

function rec(
  id: string,
  model: string,
  createdAtMs: number,
  updatedAtMs: number,
): ResidencyOperationRecord {
  return {
    operationId: id,
    model,
    targetState: "ready",
    desiredRevision: 1,
    reservationGiB: 6.5,
    phase: "committed",
    outcome: null,
    detail: null,
    ownerId: "o",
    incarnation: "i",
    fenceToken: 7,
    version: 3,
    createdAtMs,
    updatedAtMs,
  };
}

function nonterminalRows(
  store: ReturnType<typeof buildResidencyStatus>["store"],
): ResidencyStatusNonterminalOperation[] {
  if ("nonterminal" in store) {
    return store.nonterminal;
  }
  throw new Error("expected a readable residency store");
}

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "llamactl-residency-operation-progress-"));
});

afterEach(() => {
  if (dir !== "") {
    rmSync(dir, { recursive: true, force: true });
    dir = "";
  }
});

describe("residency status operation progress", () => {
  test("P1: nonterminal rows project createdAtMs and updatedAtMs", () => {
    const status = buildResidencyStatus({
      node: "n",
      nodeRun: undefined,
      budgetGiB: 10,
      budgetSource: "computed",
      store: {
        path: "/x/operations.sqlite",
        present: true,
        nonterminal: [rec("op-a", "m-a", 1000, 5000), rec("op-b", "m-b", 2000, 2500)],
      },
    });

    expect(nonterminalRows(status.store) as unknown as Record<string, unknown>[]).toEqual([
      {
        operationId: "op-a",
        model: "m-a",
        phase: "committed",
        targetState: "ready",
        reservationGiB: 6.5,
        createdAtMs: 1000,
        updatedAtMs: 5000,
      },
      {
        operationId: "op-b",
        model: "m-b",
        phase: "committed",
        targetState: "ready",
        reservationGiB: 6.5,
        createdAtMs: 2000,
        updatedAtMs: 2500,
      },
    ]);
  });

  test("P2: nonterminal rows do not expose fence identity or mutable detail", () => {
    const status = buildResidencyStatus({
      node: "n",
      nodeRun: undefined,
      budgetGiB: 10,
      budgetSource: "computed",
      store: {
        path: "/x/operations.sqlite",
        present: true,
        nonterminal: [rec("op-a", "m-a", 1000, 5000)],
      },
    });

    for (const row of nonterminalRows(status.store)) {
      for (const key of [
        "ownerId",
        "incarnation",
        "fenceToken",
        "version",
        "desiredRevision",
        "outcome",
        "detail",
      ]) {
        expect(Object.keys(row)).not.toContain(key);
      }
    }
  });

  test("P3: a real store snapshot keeps operation progress timestamps", () => {
    const path = join(dir, "operations.sqlite");
    const store = openResidencyOperationStore({ path });
    try {
      const fence = store.claimOwnership({ ownerId: "o", incarnation: "i" });
      const begun = store.beginOperation({
        fenceToken: fence.fenceToken,
        operationId: "op-a",
        model: "m-a",
        targetState: "ready",
        desiredRevision: 1,
        reservationGiB: 8,
        nowMs: 1000,
      });
      expect(begun).toMatchObject({ ok: true, created: true });
      expect(
        store.commitReservation({
          fenceToken: fence.fenceToken,
          operationId: "op-a",
          expectedVersion: store.getOperation("op-a")!.version,
          nowMs: 5000,
        }),
      ).toEqual({ ok: true });
    } finally {
      store.close();
    }

    const status = buildResidencyStatus({
      node: "n",
      nodeRun: undefined,
      budgetGiB: 10,
      budgetSource: "computed",
      store: readResidencyStoreSnapshot(path),
    });

    expect(nonterminalRows(status.store)[0] as unknown as Record<string, unknown>).toMatchObject({
      operationId: "op-a",
      createdAtMs: 1000,
      updatedAtMs: 5000,
    });
  });
});
