// #519: nodeBudget must surface the files that fail NodeRun validation whose
// metadata.name, spec.node or file name matches the queried node, as
// `invalidNodeRunWarnings`, using the same text residencyStatus reports. At
// the pinned base the router does not read listInvalidNodeRuns at all, so the
// NB cases fail BY ASSERTION on the missing field — never by an import or
// type error. The env sandbox is set here per test: the check runs from the
// repo root, so the package bunfig preloads do not fire.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NodeRun } from "../src/workload/noderun-schema.js";

import { invalidNodeRunWarnings } from "../src/residency/procedures.js";
import { router } from "../src/router.js";
import { mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";
import { listInvalidNodeRuns, saveNodeRun } from "../src/workload/noderun-store.js";
import { sandboxOperatorStorage } from "./storage-sandbox.js";

const originalEnv = { ...process.env };
let tmp = "";

type InvalidWarningsReadout = {
  invalidNodeRunWarnings?: string[];
};

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-router-node-budget-invalid-noderun-"));
  sandboxOperatorStorage(process.env, tmp);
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
  tmp = "";
});

function nodeRun(name: string, node: string, spec: Partial<NodeRun["spec"]>): NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { labels: {}, name },
    spec: { infra: [], node, ...spec },
  };
}

function writeFixture(file: string, text: string): void {
  writeFileSync(join(tmp, file), text, "utf8");
}

// safetyMarginRatio 2 is out of range, so the manifest fails schema
// validation and listNodeRuns must keep skipping it.
function invalidNodeRunYaml(name: string, node: string, budget = false): string {
  const budgetLine = budget ? "  budget:\n    memoryGiB: 36\n" : "";
  return `apiVersion: llamactl/v1
kind: NodeRun
metadata:
  name: ${name}
spec:
  node: ${node}
${budgetLine}  residency:
    safetyMarginRatio: 2
`;
}

describe("nodeBudget invalidNodeRunWarnings", () => {
  test("NB1: the queried node's invalid NodeRun file is reported without changing the computed budget", async () => {
    // Kills: nodeBudget reading only listNodeRuns and silently dropping the files that fail validation.
    writeFixture("local.yaml", invalidNodeRunYaml("local", "local", true));

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & InvalidWarningsReadout;
    const expected = invalidNodeRunWarnings("local", listInvalidNodeRuns(tmp));

    expect(expected).toHaveLength(1);
    expect(expected[0]).toContain("local.yaml");
    expect(expected[0]).toContain("safetyMarginRatio");
    expect(view.invalidNodeRunWarnings).toEqual(expected);
    // The invalid file is still not selected, so the budget stays computed.
    expect(result.budgetSource).toBe("computed");
  });

  test("NB2: two invalid files named after the queried node report in file order", async () => {
    // Kills: reporting only one match per node, or leaking insertion order instead of file order.
    writeFixture("b.yaml", invalidNodeRunYaml("local", "local"));
    writeFixture("local.yaml", invalidNodeRunYaml("local", "local"));

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & InvalidWarningsReadout;
    const expected = invalidNodeRunWarnings("local", listInvalidNodeRuns(tmp));

    expect(expected).toHaveLength(2);
    expect(expected[0]).toContain("b.yaml");
    expect(expected[1]).toContain("local.yaml");
    expect(view.invalidNodeRunWarnings).toEqual(expected);
  });

  test("NB3: an invalid file targeting the queried node via spec.node is reported", async () => {
    // Kills: matching only metadata.name and missing the spec.node-targeted files.
    writeFixture("gpu.yaml", invalidNodeRunYaml("gpu", "local"));

    const result = await router.createCaller({}).nodeBudget({ node: "local" });
    const view = result as typeof result & InvalidWarningsReadout;
    const expected = invalidNodeRunWarnings("local", listInvalidNodeRuns(tmp));

    expect(expected).toHaveLength(1);
    expect(view.invalidNodeRunWarnings).toEqual(expected);
  });

  test("G1: a valid NodeRun omits the warning field and keeps its declared budget", async () => {
    // Guard: nothing invalid on disk means no field, and a declared budget still wins.
    saveNodeRun(nodeRun("local", "local", { budget: { memoryGiB: 36 } }), tmp);

    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("invalidNodeRunWarnings" in result).toBe(false);
    expect(result.budget).toBe(36);
    expect(result.budgetSource).toBe("noderun");
  });

  test("G2: an invalid file for another node omits the warning field", async () => {
    // Guard: unrelated invalid files must not surface on this node's query.
    writeFixture("other.yaml", invalidNodeRunYaml("other", "other"));

    const result = await router.createCaller({}).nodeBudget({ node: "local" });

    expect("invalidNodeRunWarnings" in result).toBe(false);
  });
});
