// Pins the operator guidance carried by the budget refusals and the
// defaultNodeBudgetGiB sizing rule it describes (Part of #519).
import { MEMORY_BUDGET_HEADROOM_RATIO } from "@llamactl/core/residency/admission";
import { expect, test } from "bun:test";
import { totalmem } from "node:os";

import type { ModelRun } from "../../src/workload/schema.js";

import {
  type AdmissionInput,
  computeNodeBudget,
  defaultNodeBudgetGiB,
} from "../../src/workload/admission.js";

const mkManifest = (name: string, expectedMemoryGiB: number): ModelRun => ({
  apiVersion: "llamactl/v1",
  kind: "ModelRun",
  metadata: { name, labels: {}, annotations: {} },
  spec: {
    node: "local",
    enabled: true,
    target: { kind: "rel", value: "x.gguf" },
    extraArgs: [],
    workers: [],
    restartPolicy: "Always",
    gateway: false,
    allowExternalBind: false,
    timeoutSeconds: 60,
    resources: { expectedMemoryGiB },
  },
});

const mkInput = (overrides: Partial<AdmissionInput> = {}): AdmissionInput => ({
  nodeName: "local",
  nodeBudgetGiB: 8,
  livingManifests: [mkManifest("holder", 6)],
  incoming: mkManifest("candidate", 4),
  forceAdmit: false,
  ...overrides,
});

test("over-budget refusal names every operator lever and the safetyMarginRatio default", () => {
  const result = computeNodeBudget(mkInput());
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected refusal");
  expect(result.kind).toBe("over-budget");
  expect(result.reason).toContain("'local' would reserve 10.0 GiB after adding 'candidate'");
  expect(result.reason).toContain("'holder' 6.0 GiB");
  expect(result.reason).toContain("Budget is 8.0 GiB");
  expect(result.reason).toContain("llamactl.io/force-admit");
  expect(result.reason).toContain("apply --force");
  expect(result.reason).toContain("--evict");
  expect(result.reason).toContain("NodeRun spec.budget.memoryGiB");
  expect(result.reason).toContain(
    "NodeRun spec.residency.safetyMarginRatio x total RAM, 75% unless set",
  );
});

test("over-budget refusal without force-admit support drops the annotation and apply --force levers", () => {
  const result = computeNodeBudget(mkInput({ supportsForceAdmit: false }));
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected refusal");
  expect(result.kind).toBe("over-budget");
  expect(result.reason).not.toContain("llamactl.io/force-admit");
  expect(result.reason).not.toContain("--force");
  expect(result.reason).toContain(
    "free capacity by removing or disabling other workloads on this node",
  );
  expect(result.reason).toContain("NodeRun spec.budget.memoryGiB");
  expect(result.reason).toContain("spec.residency.safetyMarginRatio x total RAM, 75% unless set");
});

test("unknown-budget refusal points at declaring a budget and names the force-admit escape hatch", () => {
  const result = computeNodeBudget(mkInput({ nodeBudgetGiB: null }));
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected refusal");
  expect(result.kind).toBe("unknown-budget");
  expect(result.reason).toContain("memory budget is unknown");
  expect(result.reason).toContain("NodeRun spec.budget.memoryGiB");
  expect(result.reason).toContain("llamactl node test local");
  expect(result.reason).toContain(
    "llamactl.io/force-admit annotation is the explicit escape hatch",
  );
});

test("unknown-budget refusal without force-admit support omits the escape hatch", () => {
  const result = computeNodeBudget(mkInput({ nodeBudgetGiB: null, supportsForceAdmit: false }));
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected refusal");
  expect(result.kind).toBe("unknown-budget");
  expect(result.reason).not.toContain("force-admit");
  expect(result.reason).toContain("NodeRun spec.budget.memoryGiB");
});

test("defaultNodeBudgetGiB prefers an explicit NodeRun budget over any residency knob", () => {
  expect(defaultNodeBudgetGiB(12, 64 * 1024 ** 3, { safetyMarginRatio: 0.5 })).toBe(12);
  expect(defaultNodeBudgetGiB(0, 64 * 1024 ** 3, { safetyMarginRatio: 0.5 })).toBe(0);
});

test("defaultNodeBudgetGiB sizes the budget as safetyMarginRatio x node memory, defaulting to 75%", () => {
  const mem = 64 * 1024 ** 3;
  expect(defaultNodeBudgetGiB(undefined, mem)).toBe(
    (mem / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO,
  );
  expect(defaultNodeBudgetGiB(undefined, mem, null)).toBe(
    (mem / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO,
  );
  expect(defaultNodeBudgetGiB(undefined, mem, {})).toBe(
    (mem / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO,
  );
  expect(defaultNodeBudgetGiB(undefined, mem, { safetyMarginRatio: 0.5 })).toBe(
    (mem / 1024 ** 3) * 0.5,
  );
  // Invalid or out-of-range ratios fall back to the default, never to a
  // tighter or looser budget.
  expect(defaultNodeBudgetGiB(undefined, mem, { safetyMarginRatio: 0 })).toBe(
    (mem / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO,
  );
  expect(defaultNodeBudgetGiB(undefined, mem, { safetyMarginRatio: 1.5 })).toBe(
    (mem / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO,
  );
  expect(defaultNodeBudgetGiB(undefined, mem, { safetyMarginRatio: Number.NaN })).toBe(
    (mem / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO,
  );
});

test("defaultNodeBudgetGiB falls back to the controller's own memory when node memory is unusable", () => {
  const expected = (totalmem() / 1024 ** 3) * MEMORY_BUDGET_HEADROOM_RATIO;
  expect(defaultNodeBudgetGiB(undefined, null, { safetyMarginRatio: 0.5 })).toBe(
    (totalmem() / 1024 ** 3) * 0.5,
  );
  expect(defaultNodeBudgetGiB(undefined, 0)).toBeCloseTo(expected, 9);
  expect(defaultNodeBudgetGiB(undefined, -1)).toBeCloseTo(expected, 9);
  expect(defaultNodeBudgetGiB(undefined, Number.POSITIVE_INFINITY)).toBeCloseTo(expected, 9);
});
