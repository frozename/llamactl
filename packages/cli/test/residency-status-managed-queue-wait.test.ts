// Part of #284
import { describe, expect, test } from "bun:test";

import * as residencyMod from "../src/commands/residency.js";

type RenderInput = Parameters<typeof residencyMod.renderResidencyStatus>[0];

type ExecutionGroup = {
  group: string;
  executing: number;
  queued: number;
  oldestQueuedWaitMs?: number;
  fenced: boolean;
};

const NOW_MS = 10_000_000;

const BASE_STATUS = {
  node: "gpu1",
  nodeRun: { present: true },
  policy: { present: true, residency: {} },
  budget: { memoryGiB: 24, source: "noderun" },
  store: {
    path: "/tmp/rs/operations.sqlite",
    present: true,
    nonterminalCount: 0,
    nonterminal: [],
    scope: "serving-process",
  },
  leases: { status: "unavailable", scope: "serving-process" },
};

function withExecution(execution: readonly ExecutionGroup[] | null): object {
  return {
    ...BASE_STATUS,
    managed: {
      ownerNodeId: "gpu1",
      ledger: "available",
      profile: { kind: "selected", profile: "interactive" },
      budgetGiB: 24,
      claims: [],
      execution,
    },
  };
}

function render(payload: object): string {
  return residencyMod.renderResidencyStatus(payload as RenderInput, NOW_MS);
}

function expectExactLine(output: string, expected: string): void {
  expect(output.split("\n")).toContain(expected);
}

function groupLine(output: string, group: string): string | undefined {
  return output.split("\n").find((line) => line.startsWith(`  ${group}  `));
}

describe("llamactl residency status managed queue wait", () => {
  test("C1: renders the oldest queued wait before the fenced marker", () => {
    const out = render(
      withExecution([
        { group: "metal", executing: 1, queued: 2, oldestQueuedWaitMs: 185, fenced: true },
      ]),
    );

    expectExactLine(out, "  metal  1 active  2 queued  oldest 185ms  fenced");
  });

  test("C2: formats minute-scale oldest queued waits with formatMs", () => {
    const out = render(
      withExecution([
        { group: "cpu", executing: 0, queued: 1, oldestQueuedWaitMs: 65_000, fenced: false },
      ]),
    );

    expectExactLine(out, "  cpu  0 active  1 queued  oldest 1m 5s");
  });

  test("C3: renders zero as a real oldest queued wait", () => {
    const out = render(
      withExecution([
        { group: "metal", executing: 1, queued: 1, oldestQueuedWaitMs: 0, fenced: false },
      ]),
    );

    expectExactLine(out, "  metal  1 active  1 queued  oldest 0ms");
  });

  test("G1: groups without oldestQueuedWaitMs keep the older-agent format", () => {
    const out = render(withExecution([{ group: "metal", executing: 1, queued: 2, fenced: true }]));

    expectExactLine(out, "  metal  1 active  2 queued  fenced");
    expect(out.split("\n").some((line) => line.includes("oldest"))).toBe(false);
  });

  test("G2: invalid oldest queued waits render like an absent field", () => {
    for (const oldestQueuedWaitMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const out = render(
        withExecution([
          { group: "metal", executing: 1, queued: 2, oldestQueuedWaitMs, fenced: true },
        ]),
      );

      expect(groupLine(out, "metal")).toBe("  metal  1 active  2 queued  fenced");
      expect(out.split("\n").some((line) => line.includes("oldest"))).toBe(false);
      expect(out).not.toContain("Infinity");
    }
  });

  test("G3: null and empty execution state print no group lines", () => {
    for (const execution of [null, []] as const) {
      const out = render(withExecution(execution));

      expectExactLine(out, "Managed:    gpu1 · interactive · ledger available · 24.0 GiB");
      expect(groupLine(out, "metal")).toBeUndefined();
      expect(out.split("\n").some((line) => line.includes("oldest"))).toBe(false);
    }
  });
});
