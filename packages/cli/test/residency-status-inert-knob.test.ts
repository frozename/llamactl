// Part of #519: inert-knob warning lines rendered by `llamactl residency
// status`. They follow knob-scope and invalid-NodeRun warnings and belong
// before Budget:. At the pinned base the renderer ignores the field, so the CI
// cases fail BY ASSERTION — never by an import or type error.
import { describe, expect, test } from "bun:test";

import * as residencyMod from "../src/commands/residency.js";

const BASE_STATUS = {
  node: "gpu1",
  nodeRun: { present: false },
  policy: { present: false },
  budget: { memoryGiB: 24, source: "computed" },
  store: { path: "/tmp/rs/operations.sqlite", present: false, scope: "serving-process" },
  leases: { status: "unavailable", scope: "serving-process" },
};

function render(payload: unknown): string {
  return residencyMod.renderResidencyStatus(
    payload as Parameters<typeof residencyMod.renderResidencyStatus>[0],
    1_000_000,
  );
}

function lineIndex(rows: string[], prefix: string): number {
  return rows.findIndex((line) => line.startsWith(prefix));
}

describe("llamactl residency status inertKnobWarnings lines (#519)", () => {
  test("CI1: an inert-knob warning prints exactly and before Budget", () => {
    const out = render({ ...BASE_STATUS, inertKnobWarnings: ["msg I"] });
    const rows = out.split("\n");

    const warningIndex = rows.indexOf("Warning:    msg I");
    const policyIndex = lineIndex(rows, "Policy:");
    const budgetIndex = lineIndex(rows, "Budget:");
    expect(warningIndex).toBeGreaterThanOrEqual(0);
    expect(policyIndex).toBeGreaterThanOrEqual(0);
    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeGreaterThan(policyIndex);
    expect(warningIndex).toBeLessThan(budgetIndex);
  });

  test("CI2: inert-knob warnings print after invalid-NodeRun warnings and before Budget", () => {
    const out = render({
      ...BASE_STATUS,
      knobScopeWarnings: ["K"],
      invalidNodeRunWarnings: ["V"],
      inertKnobWarnings: ["I"],
    });
    const rows = out.split("\n");

    const policyBoundaryIndex = Math.max(lineIndex(rows, "Effective:"), lineIndex(rows, "Policy:"));
    const knobIndex = rows.indexOf("Warning:    K");
    const invalidIndex = rows.indexOf("Warning:    V");
    const inertIndex = rows.indexOf("Warning:    I");
    const budgetIndex = lineIndex(rows, "Budget:");
    expect(policyBoundaryIndex).toBeGreaterThanOrEqual(0);
    expect(knobIndex).toBeGreaterThan(policyBoundaryIndex);
    expect(invalidIndex).toBeGreaterThan(knobIndex);
    expect(inertIndex).toBeGreaterThan(invalidIndex);
    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(inertIndex).toBeLessThan(budgetIndex);
  });

  test("CI3: a payload without inertKnobWarnings prints no Warning lines", () => {
    expect(render(BASE_STATUS)).not.toContain("Warning:");
  });

  test("CI4: an empty inertKnobWarnings array prints no Warning lines", () => {
    expect(render({ ...BASE_STATUS, inertKnobWarnings: [] })).not.toContain("Warning:");
  });
});
