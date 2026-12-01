// Part of #519
import { describe, expect, test } from "bun:test";

import { renderResidencyPlan } from "../src/commands/residency.js";

type PlanPayload = Parameters<typeof renderResidencyPlan>[1];

const BUDGET = { memoryGiB: 24, source: "noderun" };
const STORE = {
  path: "/tmp/rs/operations.sqlite",
  present: false,
  scope: "serving-process",
};

const OK_PLAN = {
  ok: true,
  noop: false,
  node: "gpu1",
  from: "chat",
  to: "code",
  victims: ["chat-a"],
  replacements: ["code-b"],
  retained: [],
  protected: [],
  skipped: [],
  beforeGiB: 10,
  afterGiB: 12,
  peakGiB: 12,
  budgetGiB: 24,
  steps: [],
  dryRun: true,
  inFlightOperationId: null,
  storeAppliesToNode: true,
  servingNode: "gpu1",
  budget: BUDGET,
  store: STORE,
};

const COOLDOWN_PLAN = {
  ok: false,
  reason: "Cooldown",
  detail: "switch cooldown active (50000ms remaining)",
  workloads: [],
  retryAfterMs: 50_000,
  steps: [],
  dryRun: true,
  inFlightOperationId: null,
  storeAppliesToNode: true,
  servingNode: "gpu1",
  budget: BUDGET,
  store: STORE,
};

function row(label: string, value: string): string {
  return label.padEnd(14) + value;
}

function planWithWarnings(plan: object, inertKnobWarnings: string[]): PlanPayload {
  return { ...plan, inertKnobWarnings } as unknown as PlanPayload;
}

function renderPlan(plan: PlanPayload): string[] {
  return renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, plan).split("\n");
}

function budgetRowIndex(lines: string[]): number {
  return lines.indexOf(row("Budget:", "24.0 GiB (source: noderun)"));
}

describe("residency plan inert-knob warnings (#519)", () => {
  test("C1: an ok plan renders one warning directly after Budget", () => {
    const lines = renderPlan(planWithWarnings(OK_PLAN, ["msg I"]));
    const budgetIndex = budgetRowIndex(lines);
    const warningIndex = lines.indexOf(row("Warning:", "msg I"));
    const resultIndex = lines.findIndex((line) => line.startsWith("Result:"));

    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBe(budgetIndex + 1);
    expect(warningIndex).toBeLessThan(resultIndex);
  });

  test("C2: an ok plan renders warnings after Budget in order", () => {
    const lines = renderPlan(planWithWarnings(OK_PLAN, ["A", "B"]));
    const budgetIndex = budgetRowIndex(lines);

    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf(row("Warning:", "A"))).toBe(budgetIndex + 1);
    expect(lines.indexOf(row("Warning:", "B"))).toBe(budgetIndex + 2);
  });

  test("C3: a Cooldown refusal renders one warning before the refusal result", () => {
    const lines = renderPlan(planWithWarnings(COOLDOWN_PLAN, ["msg R"]));
    const budgetIndex = budgetRowIndex(lines);
    const warningIndex = lines.indexOf(row("Warning:", "msg R"));
    const resultIndex = lines.indexOf(row("Result:", "refused (Cooldown)"));

    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBe(budgetIndex + 1);
    expect(warningIndex).toBeLessThan(resultIndex);
  });

  test("C4: a plan without inertKnobWarnings renders no Warning rows", () => {
    const lines = renderPlan(OK_PLAN as unknown as PlanPayload);

    expect(lines.some((line) => line.startsWith("Warning:"))).toBe(false);
  });
});
