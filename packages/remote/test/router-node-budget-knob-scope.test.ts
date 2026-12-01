import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { router } from "../src/router.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { type NodeRun, nodeRunKnobScopeMismatch } from "../src/workload/noderun-schema.js";
import { saveNodeRun } from "../src/workload/noderun-store.js";

const originalEnv = { ...process.env };
let tmp = "";

type KnobScopeReadout = {
  knobScopeWarnings?: string[];
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-router-node-budget-knob-scope-"));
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

function mismatch(manifest: NodeRun): string {
  const warning = nodeRunKnobScopeMismatch(manifest);
  if (warning === null) throw new Error("test fixture must be knob-scope mismatched");
  return warning;
}

describe("nodeBudget knobScopeWarnings", () => {
  test("KB1: the name-selected NodeRun reports a scope mismatch without changing its budget", async () => {
    // Kills: nodeBudget applying the knobs while dropping the advisory that they target spec.node.
    const manifest = nodeRun("local", "other", { budget: { memoryGiB: 36 } });
    saveNodeRun(manifest, tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & KnobScopeReadout;

    expect(view.knobScopeWarnings).toEqual([mismatch(manifest)]);
    expect(result.budget).toBe(36);
    expect(result.budgetSource).toBe("noderun");
  });

  test("KB2: a residency-only NodeRun targeting the queried node reports a scope mismatch", async () => {
    // Kills: scanning only the name-selected manifest and missing spec.node-targeted knob drift.
    const manifest = nodeRun("gpu-box", "local", {
      residency: { safetyMarginRatio: 0.5 },
    });
    saveNodeRun(manifest, tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & KnobScopeReadout;

    expect(view.knobScopeWarnings).toEqual([mismatch(manifest)]);
  });

  test("KB3: scope warnings sort by NodeRun metadata.name", async () => {
    // Kills: leaking filesystem or insertion order into an operator-facing advisory list.
    const zeta = nodeRun("zeta", "local", { residency: { safetyMarginRatio: 0.5 } });
    const alpha = nodeRun("alpha", "local", { budget: { memoryGiB: 36 } });
    saveNodeRun(zeta, tmp);
    saveNodeRun(alpha, tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & KnobScopeReadout;

    expect(view.knobScopeWarnings).toEqual([mismatch(alpha), mismatch(zeta)]);
  });

  test("KB4: a correctly scoped NodeRun with knobs omits the warning field", async () => {
    // Guard: matching metadata.name and spec.node is valid even when both knob groups are set.
    saveNodeRun(
      nodeRun("local", "local", {
        budget: { memoryGiB: 36 },
        residency: { safetyMarginRatio: 0.5 },
      }),
      tmp,
    );

    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("knobScopeWarnings" in result).toBe(false);
  });

  test("KB5: no NodeRun and an infra-only mis-scoped NodeRun omit the warning field", async () => {
    // Guard: absence of knobs is valid; infra-only manifests may target another node name.
    const withoutNodeRun = await router.createCaller({}).nodeBudget({ node: "local" });
    expect("knobScopeWarnings" in withoutNodeRun).toBe(false);

    saveNodeRun(nodeRun("local-infra", "local", {}), tmp);

    const infraOnly = await router.createCaller({}).nodeBudget({ node: "local" });
    expect("knobScopeWarnings" in infraOnly).toBe(false);
  });
});
