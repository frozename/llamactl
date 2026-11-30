import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { type NodeRun, nodeRunInertKnobWarnings } from "../src/workload/noderun-schema.js";
import { saveNodeRun } from "../src/workload/noderun-store.js";

const originalEnv = { ...process.env };
let tmp = "";

type InertKnobReadout = {
  inertKnobWarnings?: string[];
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-router-node-budget-inert-knob-"));
  Object.assign(process.env, {
    LLAMACTL_WORKLOADS_DIR: tmp,
    LLAMACTL_CONFIG: join(tmp, "config-missing"),
    LLAMACTL_RESIDENCY_STORE: join(tmp, "residency-operations.sqlite"),
  });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
});

function nodeRun(name: string, node: string, spec: Partial<NodeRun["spec"]>): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { labels: {}, name },
    spec: { infra: [], node, ...spec },
  };
}

describe("nodeBudget inertKnobWarnings", () => {
  test("NI1: an explicit budget beside safetyMarginRatio reports the inert-knob warning", async () => {
    // Kills: nodeBudget omitting the advisory when spec.budget.memoryGiB makes the ratio inert.
    const manifest = nodeRun("local", "local", {
      budget: { memoryGiB: 36 },
      residency: { safetyMarginRatio: 0.5 },
    });
    saveNodeRun(manifest, tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & InertKnobReadout;

    expect(view.inertKnobWarnings).toEqual(nodeRunInertKnobWarnings(manifest));
    expect(view.inertKnobWarnings).toHaveLength(1);
    expect(result.budgetSource).toBe("noderun");
    expect(result.budget).toBe(36);
  });

  test("NI2: an explicit budget without residency omits the warning field", async () => {
    // Guard: the budget alone is not inert configuration.
    saveNodeRun(nodeRun("local", "local", { budget: { memoryGiB: 36 } }), tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("inertKnobWarnings" in result).toBe(false);
  });

  test("NI3: residency without an explicit budget omits the warning field", async () => {
    // Guard: the ratio still sizes a computed budget here, so it is not inert.
    saveNodeRun(nodeRun("local", "local", { residency: { safetyMarginRatio: 0.5 } }), tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("inertKnobWarnings" in result).toBe(false);
  });

  test("NI4: a node without a NodeRun omits the warning field", async () => {
    // Guard: no manifest means no advisory.
    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("inertKnobWarnings" in result).toBe(false);
  });

  test("NI5: a budget and ratio on a NodeRun keyed to another name omit the warning field", async () => {
    // Guard: nodeBudget selects NodeRun knobs by metadata.name, not spec.node.
    saveNodeRun(
      nodeRun("other", "local", {
        budget: { memoryGiB: 36 },
        residency: { safetyMarginRatio: 0.5 },
      }),
      tmp,
    );

    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("inertKnobWarnings" in result).toBe(false);
  });
});
