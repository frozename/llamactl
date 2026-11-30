// Part of #284
import { describe, expect, test } from "bun:test";

import * as residencyMod from "../src/commands/residency.js";

type RenderInput = Parameters<typeof residencyMod.renderResidencyStatus>[0];
type PlanInput = Parameters<typeof residencyMod.renderResidencyPlan>[1];

type OperationRow = {
  operationId: string;
  model: string;
  phase: string;
  targetState: string;
  reservationGiB: number;
  createdAtMs?: number | undefined;
  updatedAtMs?: number | undefined;
};

const NOW_MS = 10_000_000;

const BASE_ROW: OperationRow = {
  operationId: "op-1",
  model: "qwen3-8b",
  phase: "committed",
  targetState: "ready",
  reservationGiB: 6.5,
};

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

function row(overrides: Partial<OperationRow> = {}): OperationRow {
  return { ...BASE_ROW, ...overrides };
}

function statusWithRows(rows: OperationRow[]): object {
  return {
    ...BASE_STATUS,
    store: {
      present: true,
      nonterminalCount: rows.length,
      nonterminal: rows,
      scope: "serving-process",
      path: "/tmp/rs/operations.sqlite",
    },
  };
}

function render(payload: object): string {
  return residencyMod.renderResidencyStatus(payload as RenderInput, NOW_MS);
}

function operationLine(output: string): string | undefined {
  return output.split("\n").find((line) => line.startsWith("  op-1  "));
}

function planWithRow(storeRow: OperationRow): PlanInput {
  return {
    ok: true,
    noop: false,
    node: "gpu1",
    from: "chat",
    to: "code",
    victims: ["chat-a"],
    replacements: ["code-b"],
    retained: [],
    protected: ["embed"],
    skipped: [],
    beforeGiB: 10,
    afterGiB: 12,
    peakGiB: 12,
    budgetGiB: 24,
    deadlineMs: 1_800_000_000_000,
    dryRun: true,
    inFlightOperationId: null,
    storeAppliesToNode: true,
    servingNode: "gpu1",
    budget: { memoryGiB: 24, source: "noderun" },
    store: {
      path: "/tmp/rs/operations.sqlite",
      present: true,
      nonterminalCount: 1,
      nonterminal: [storeRow],
      scope: "serving-process",
    },
    steps: [
      { kind: "fence-admission" },
      { kind: "drain", workloads: ["chat-a"] },
      { kind: "persist-suppression", workloads: ["chat-a"] },
      { kind: "unload", workloads: ["chat-a"] },
      { kind: "verify-release", workloads: ["chat-a"], freedGiB: 10 },
      { kind: "reserve", workloads: ["code-b"], reservationGiB: 12 },
      { kind: "start", workloads: ["code-b"] },
      { kind: "verify-ready", workloads: ["code-b"] },
      { kind: "publish", profile: "code" },
      { kind: "complete" },
    ],
  } as unknown as PlanInput;
}

describe("llamactl residency status operation progress", () => {
  test("C1: rows render started and last-progress ages", () => {
    const out = render(
      statusWithRows([row({ createdAtMs: NOW_MS - 120_000, updatedAtMs: NOW_MS - 30_000 })]),
    );

    expect(operationLine(out)).toBe(
      "  op-1  qwen3-8b  committed -> ready  6.5 GiB  started 2m 0s ago  last progress 30s ago",
    );
  });

  test("C2: future-dated operation timestamps clamp to zero ages", () => {
    const out = render(
      statusWithRows([row({ createdAtMs: NOW_MS + 5000, updatedAtMs: NOW_MS + 1000 })]),
    );

    expect(operationLine(out)).toBe(
      "  op-1  qwen3-8b  committed -> ready  6.5 GiB  started 0ms ago  last progress 0ms ago",
    );
    expect(out).not.toMatch(/started -\d/);
    expect(out).not.toMatch(/last progress -\d/);
  });

  test("C3: createdAtMs and updatedAtMs render independently", () => {
    const createdOnly = render(statusWithRows([row({ createdAtMs: NOW_MS - 90_000 })]));
    const progressOnly = render(statusWithRows([row({ updatedAtMs: NOW_MS - 45_000 })]));

    expect(operationLine(createdOnly)).toBe(
      "  op-1  qwen3-8b  committed -> ready  6.5 GiB  started 1m 30s ago",
    );
    expect(operationLine(progressOnly)).toBe(
      "  op-1  qwen3-8b  committed -> ready  6.5 GiB  last progress 45s ago",
    );
  });

  test("G1: rows without usable timestamps keep the older-agent format", () => {
    const withoutTimestamps = render(statusWithRows([row()]));
    const nullUpdatedAt = render(statusWithRows([row({ updatedAtMs: null as unknown as number })]));

    expect(operationLine(withoutTimestamps)).toBe("  op-1  qwen3-8b  committed -> ready  6.5 GiB");
    expect(operationLine(nullUpdatedAt)).toBe("  op-1  qwen3-8b  committed -> ready  6.5 GiB");
  });

  test("G2: residency plan reservation rows omit operation progress ages", () => {
    const plan = planWithRow(row({ createdAtMs: NOW_MS - 120_000, updatedAtMs: NOW_MS - 30_000 }));
    const out = residencyMod.renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, plan);

    expect(operationLine(out)).toBe("  op-1  qwen3-8b  committed -> ready  6.5 GiB");
  });
});
