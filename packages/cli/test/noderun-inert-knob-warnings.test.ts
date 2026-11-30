import { noderunSchema } from "@llamactl/remote";
import { expect, test } from "bun:test";

const lookup = (): unknown =>
  (noderunSchema as unknown as Record<string, unknown>)["nodeRunInertKnobWarnings"];

const INERT_KNOB_WARNING =
  "NodeRun 'gpu1' sets spec.budget.memoryGiB 48 and spec.residency.safetyMarginRatio 0.5: the explicit budget overrides the computed one, so admission and the residency planner never apply safetyMarginRatio; drop spec.residency.safetyMarginRatio or spec.budget.memoryGiB";

interface MinimalNodeRun {
  metadata: { name: string };
  spec: {
    node: string;
    budget?: { memoryGiB: number };
    residency?: {
      safetyMarginRatio?: number;
      minResidencySeconds?: number;
      coldLoadPenaltyMs?: number;
    };
  };
}

function warn(nodeRun: MinimalNodeRun): string[] {
  const helper = lookup();
  expect(typeof helper).toBe("function");
  return (helper as (input: MinimalNodeRun) => string[])(nodeRun);
}

test("W1: an explicit budget with safetyMarginRatio yields the inert-knob warning", () => {
  expect(
    warn({
      metadata: { name: "gpu1" },
      spec: {
        node: "gpu1",
        budget: { memoryGiB: 48 },
        residency: { safetyMarginRatio: 0.5 },
      },
    }),
  ).toEqual([INERT_KNOB_WARNING]);
});

test("W2: the default ratio still warns when an explicit budget makes it inert", () => {
  const warnings = warn({
    metadata: { name: "gpu1" },
    spec: {
      node: "gpu1",
      budget: { memoryGiB: 24 },
      residency: { safetyMarginRatio: 0.75 },
    },
  });

  expect(warnings).toHaveLength(1);
  const warning = warnings[0] ?? "";
  expect(warning).toContain("spec.residency.safetyMarginRatio 0.75");
  expect(warning).toContain("spec.budget.memoryGiB 24");
});

test("W3: safetyMarginRatio without an explicit budget is not inert", () => {
  expect(
    warn({
      metadata: { name: "gpu1" },
      spec: {
        node: "gpu1",
        residency: { safetyMarginRatio: 0.5 },
      },
    }),
  ).toEqual([]);
});

test("W4: an explicit budget without safetyMarginRatio is not inert", () => {
  expect(
    warn({
      metadata: { name: "gpu1" },
      spec: {
        node: "gpu1",
        budget: { memoryGiB: 48 },
      },
    }),
  ).toEqual([]);
});

test("W5: other residency knobs with an explicit budget are not inert", () => {
  expect(
    warn({
      metadata: { name: "gpu1" },
      spec: {
        node: "gpu1",
        budget: { memoryGiB: 48 },
        residency: { minResidencySeconds: 300, coldLoadPenaltyMs: 1000 },
      },
    }),
  ).toEqual([]);
});

test("W6: an infra-only NodeRun has no inert-knob warnings", () => {
  expect(
    warn({
      metadata: { name: "gpu1" },
      spec: { node: "gpu1" },
    }),
  ).toEqual([]);
});
