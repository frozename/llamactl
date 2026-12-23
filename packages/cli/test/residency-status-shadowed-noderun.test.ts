// #519: shadowed-NodeRun warning lines rendered by `llamactl residency status`.
// They share the Warning: line form and belong after the knob-scope warnings,
// before the invalid-NodeRun and inert-knob warnings, all before Budget:. At
// the pinned base the renderer ignores the field, so CS1 fails BY ASSERTION —
// never by an import or type error.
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

describe("llamactl residency status shadowedNodeRunWarnings lines (#519)", () => {
  test("CS1: shadowed-NodeRun warnings print exactly, after knob-scope and before the others", () => {
    const out = render({
      ...BASE_STATUS,
      knobScopeWarnings: ["K1"],
      shadowedNodeRunWarnings: ["S1"],
      invalidNodeRunWarnings: ["I1"],
      inertKnobWarnings: ["N1"],
    });
    const rows = out.split("\n");

    expect(rows).toContain("Warning:    S1");
    const knobIndex = rows.indexOf("Warning:    K1");
    const shadowedIndex = rows.indexOf("Warning:    S1");
    const invalidIndex = rows.indexOf("Warning:    I1");
    const inertIndex = rows.indexOf("Warning:    N1");
    const budgetIndex = lineIndex(rows, "Budget:");
    expect(knobIndex).toBeGreaterThanOrEqual(0);
    expect(knobIndex).toBeLessThan(shadowedIndex);
    expect(shadowedIndex).toBeLessThan(invalidIndex);
    expect(invalidIndex).toBeLessThan(inertIndex);
    expect(inertIndex).toBeLessThan(budgetIndex);
  });

  test("CS2 (guard): absent or empty shadowedNodeRunWarnings print no Warning lines", () => {
    const baseline = render(BASE_STATUS);
    expect(baseline).not.toContain("Warning:");
    expect(render({ ...BASE_STATUS, shadowedNodeRunWarnings: [] })).toBe(baseline);
    expect(render(BASE_STATUS)).toBe(baseline);
  });
});
