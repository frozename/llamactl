// #284 RED — pure rendering helpers for residency operation rows and store
// errors in the console. The exports are absent on the base commit, so each
// test first pins the namespace export with a typeof assertion and fails there
// by assertion, never by an import error.

import { describe, expect, test } from "bun:test";

import * as scopeModule from "../../src/console/workloads-scope";

type Row = {
  operationId: string;
  phase: string;
  model?: string | undefined;
  targetState?: string | undefined;
  reservationGiB?: number | undefined;
  createdAtMs?: number | undefined;
  updatedAtMs?: number | undefined;
};

type StoreArg = Record<string, unknown> | undefined;

const scope = scopeModule as typeof scopeModule & {
  residencyOperationLine?: (op: Row, nowMs: number) => string;
  residencyStoreNotice?: (store: StoreArg) => string | null;
};

function line(op: Row, nowMs = 0): string {
  expect(typeof scope.residencyOperationLine).toBe("function");
  return scope.residencyOperationLine(op, nowMs);
}

function notice(store: StoreArg): string | null {
  expect(typeof scope.residencyStoreNotice).toBe("function");
  return scope.residencyStoreNotice(store);
}

describe("residencyOperationLine (#284)", () => {
  test("L1: renders model, target, reservation and timing segments", () => {
    expect(
      line(
        {
          operationId: "op-1",
          phase: "committed",
          model: "qwen",
          targetState: "ready",
          reservationGiB: 12,
          createdAtMs: 0,
          updatedAtMs: 90_000,
        },
        120_000,
      ),
    ).toBe(
      "In progress · op-1 · qwen -> ready · reserves 12.0 GiB · started 2m 0s ago · last progress 30s ago",
    );
  });

  test("L2: renders a zero reservation", () => {
    expect(
      line({
        operationId: "op-2",
        phase: "pending",
        model: "big",
        targetState: "downloaded",
        reservationGiB: 0,
      }),
    ).toBe("Pending · op-2 · big -> downloaded · reserves 0.0 GiB");
  });

  test("L3: legacy rows render only phase and operation id", () => {
    expect(line({ operationId: "op-old", phase: "pending" })).toBe("Pending · op-old");
  });

  test("L4: partial fields and invalid reservations omit incomplete segments", () => {
    expect(line({ operationId: "op-3", phase: "pending", model: "qwen", targetState: "" })).toBe(
      "Pending · op-3 · qwen",
    );
    expect(
      line({ operationId: "op-4", phase: "pending", model: "   ", targetState: "ready" }),
    ).toBe("Pending · op-4");
    for (const reservationGiB of [NaN, Infinity, -1]) {
      expect(
        line({
          operationId: "op-5",
          phase: "committed",
          model: "m",
          targetState: "ready",
          reservationGiB,
        }),
      ).toBe("In progress · op-5 · m -> ready");
    }
  });

  test("L5: renders the profile-switch e2e fixture shape", () => {
    expect(
      line({
        operationId: "switch-fixture",
        phase: "committed",
        model: "profile-switch:agent-1",
        targetState: "ready",
        reservationGiB: 4,
      }),
    ).toBe("In progress · switch-fixture · profile-switch:agent-1 -> ready · reserves 4.0 GiB");
  });
});

describe("residencyStoreNotice (#284)", () => {
  test("S1: store errors render the error without leaking the path", () => {
    const rendered = notice({
      path: "/x/residency.db",
      present: true,
      error: "database is locked",
      scope: "serving-process",
    });

    expect(rendered).toBe("Residency store unreadable: database is locked");
    expect(rendered ?? "").not.toContain("/x/residency.db");
  });

  test("S2: absent, healthy and missing stores render no notice", () => {
    expect(notice({ path: "/x", present: false, scope: "serving-process" })).toBeNull();
    expect(
      notice({
        path: "/x",
        present: true,
        nonterminalCount: 0,
        nonterminal: [],
        scope: "serving-process",
      }),
    ).toBeNull();
    expect(notice(undefined)).toBeNull();
  });
});
