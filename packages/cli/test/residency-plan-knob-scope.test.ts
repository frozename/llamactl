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

const NOT_OPTED_IN_PLAN = {
  ok: false,
  reason: "NotOptedIn",
  detail: "residency plan refused: NotOptedIn",
  workloads: [],
  retryAfterMs: null,
  steps: [],
};

function row(label: string, value: string): string {
  return label.padEnd(14) + value;
}

function planWithWarnings(
  plan: object,
  warnings: { knobScopeWarnings?: string[]; inertKnobWarnings?: string[] },
): PlanPayload {
  return { ...plan, ...warnings } as unknown as PlanPayload;
}

function renderPlan(plan: PlanPayload): string[] {
  return renderResidencyPlan({ node: "gpu1", to: "code", from: "chat" }, plan).split("\n");
}

function budgetRowIndex(lines: string[]): number {
  return lines.indexOf(row("Budget:", "24.0 GiB (source: noderun)"));
}

describe("residency plan knob-scope warnings (#519)", () => {
  test("C1: knob-scope warnings render after Budget before inert-knob warnings", () => {
    const lines = renderPlan(
      planWithWarnings(OK_PLAN, {
        knobScopeWarnings: ["scope-a", "scope-b"],
        inertKnobWarnings: ["inert-a"],
      }),
    );
    const budgetIndex = budgetRowIndex(lines);

    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(lines.slice(budgetIndex + 1, budgetIndex + 4)).toEqual([
      row("Warning:", "scope-a"),
      row("Warning:", "scope-b"),
      row("Warning:", "inert-a"),
    ]);
  });

  test("C2: a Cooldown refusal renders a knob-scope warning directly after Budget", () => {
    const lines = renderPlan(planWithWarnings(COOLDOWN_PLAN, { knobScopeWarnings: ["scope-a"] }));
    const budgetIndex = budgetRowIndex(lines);

    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(lines[budgetIndex + 1]).toBe(row("Warning:", "scope-a"));
  });

  test("C3: a pre-sizing refusal renders knob-scope warnings directly after Mode", () => {
    const lines = renderPlan(
      planWithWarnings(NOT_OPTED_IN_PLAN, { knobScopeWarnings: ["scope-a", "scope-b"] }),
    );
    const modeIndex = lines.indexOf(
      row("Mode:", "dry-run (no starts, stops, loads or store writes)"),
    );
    const resultIndex = lines.indexOf(row("Result:", "refused (NotOptedIn)"));

    expect(modeIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBeGreaterThan(modeIndex);
    expect(lines.slice(modeIndex + 1, resultIndex)).toEqual([
      row("Warning:", "scope-a"),
      row("Warning:", "scope-b"),
    ]);
    expect(lines.some((line) => line.startsWith("Budget:"))).toBe(false);
  });

  test("G: a plan without knobScopeWarnings renders no Warning rows", () => {
    const lines = renderPlan(OK_PLAN as unknown as PlanPayload);

    expect(lines.some((line) => line.startsWith("Warning:"))).toBe(false);
  });

  test("G2: a pre-sizing refusal without knobScopeWarnings renders no Warning rows", () => {
    const lines = renderPlan(NOT_OPTED_IN_PLAN as unknown as PlanPayload);

    expect(lines.some((line) => line.startsWith("Warning:"))).toBe(false);
  });
});
