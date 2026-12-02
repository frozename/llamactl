// #284 RED — pure rendering helper for residency operation timing in the
// console. The export is absent on the base commit, so each test first pins
// the namespace export with a typeof assertion and fails there by assertion.

import { describe, expect, test } from "bun:test";

import * as scopeModule from "../../src/console/workloads-scope";

type OperationTiming = {
  createdAtMs?: number | undefined;
  updatedAtMs?: number | undefined;
};

type ResidencyOperationProgress = (operation: OperationTiming, nowMs: number) => string;

const scope = scopeModule as typeof scopeModule & {
  residencyOperationProgress?: ResidencyOperationProgress;
};

function progress(operation: OperationTiming, nowMs: number): string {
  expect(typeof scope.residencyOperationProgress).toBe("function");
  return scope.residencyOperationProgress(operation, nowMs);
}

describe("residencyOperationProgress (#284)", () => {
  test("A1: renders started and last-progress ages", () => {
    expect(progress({ createdAtMs: 0, updatedAtMs: 90_000 }, 120_000)).toBe(
      " · started 2m 0s ago · last progress 30s ago",
    );
  });

  test("A2: future timestamps clamp to zero ages", () => {
    const rendered = progress({ createdAtMs: 200_000, updatedAtMs: 200_000 }, 120_000);

    expect(rendered).toBe(" · started 0ms ago · last progress 0ms ago");
    expect(rendered).not.toContain("-");
  });

  test("A3: createdAtMs and updatedAtMs render independently", () => {
    expect(progress({ updatedAtMs: 75_000 }, 120_000)).toBe(" · last progress 45s ago");
    expect(progress({ createdAtMs: 0 }, 7_260_000)).toBe(" · started 2h 1m ago");
  });

  test("A4: absent and non-finite timestamps render no suffix", () => {
    expect(progress({}, 120_000)).toBe("");
    expect(progress({ createdAtMs: NaN, updatedAtMs: Infinity }, 120_000)).toBe("");
  });
});
