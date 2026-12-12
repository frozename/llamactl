import type * as remoteMod from "@llamactl/remote";

import { afterEach, describe, expect, test } from "bun:test";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  type NodeBudgetView,
  renderNodeBudget,
  runDescribe,
} from "../src/commands/workload.js";

const base: NodeBudgetView = {
  budget: 36,
  budgetSource: "noderun",
  reserved: 0,
  safetyMarginRatio: { defaulted: false, value: 0.5 },
  workloads: [],
};

type RenderInput = Parameters<typeof renderNodeBudget>[0];
type WarningExtras = {
  knobScopeWarnings?: string[];
  inertKnobWarnings?: string[];
};

afterEach(() => {
  __resetWorkloadTestSeams();
});

async function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stderr: string; stdout: string }> {
  let stdout = "";
  let stderr = "";
  const stdoutOrig = process.stdout.write.bind(process.stdout);
  const stderrOrig = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    stdout += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  process.stderr.write = (chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === "string" ? chunk : String(chunk);
    return true;
  };
  try {
    const result = await fn();
    return { result, stderr, stdout };
  } finally {
    process.stdout.write = stdoutOrig;
    process.stderr.write = stderrOrig;
  }
}

function fakeNodeClient(payload: RenderInput): remoteMod.NodeClient {
  return {
    nodeBudget: { query: () => Promise.resolve(payload) },
  } as unknown as remoteMod.NodeClient;
}

describe("renderNodeBudget knobScopeWarnings", () => {
  test("CK1: one scope warning renders directly after the Budget line", () => {
    // Kills: describe node querying the advisory but leaving it out of the human rendering.
    const warnings: WarningExtras = { knobScopeWarnings: ["S1"] };
    const lines = renderNodeBudget({ ...base, ...warnings }).split("\n");

    expect(lines[0]).toBe("Budget:   0.0 / 36.0 GiB (spec.budget.memoryGiB)");
    expect(lines[1]).toBe("Warning:  S1");
    expect(lines[2]).toBe("Workloads:");
  });

  test("CK2: scope warnings render before inert-knob warnings", () => {
    // Kills: ordering by payload field or rendering the two advisory groups in reverse.
    const warnings: WarningExtras = {
      knobScopeWarnings: ["S1", "S2"],
      inertKnobWarnings: ["I1"],
    };
    const lines = renderNodeBudget({ ...base, ...warnings }).split("\n");

    expect(lines[0]).toBe("Budget:   0.0 / 36.0 GiB (spec.budget.memoryGiB)");
    expect(lines[1]).toBe("Warning:  S1");
    expect(lines[2]).toBe("Warning:  S2");
    expect(lines[3]).toBe("Warning:  I1");
    expect(lines[4]).toBe("Workloads:");
  });

  test("CK3: describe node renders a scope warning after the budget in human mode", async () => {
    // Kills: render-only support without carrying the field through the describe query path.
    const warnings: WarningExtras = { knobScopeWarnings: ["S1"] };
    const payload: RenderInput = { ...base, ...warnings };
    __setWorkloadTestSeams({
      getNodeClientByName: () => fakeNodeClient(payload),
      nodeQueryTimeoutMs: 1000,
    });

    const human = await withCapturedIo(() => runDescribe(["node", "gpu1"]));

    expect(human.result).toBe(0);
    expect(human.stderr).toBe("");
    const budgetIndex = human.stdout.indexOf("Budget:");
    const warningIndex = human.stdout.indexOf("Warning:  S1");
    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(warningIndex).toBeGreaterThan(budgetIndex);
  });

  test("CK4: describe node --json passes scope warnings through unchanged", async () => {
    // Guard: structured output is the raw agent payload, not the human renderer's projection.
    const warnings: WarningExtras = { knobScopeWarnings: ["S1"] };
    const payload: RenderInput = { ...base, ...warnings };
    __setWorkloadTestSeams({
      getNodeClientByName: () => fakeNodeClient(payload),
      nodeQueryTimeoutMs: 1000,
    });

    const json = await withCapturedIo(() => runDescribe(["node", "gpu1", "--json"]));

    expect(json.result).toBe(0);
    expect(json.stderr).toBe("");
    const parsed = JSON.parse(json.stdout) as { knobScopeWarnings?: unknown };
    expect(parsed.knobScopeWarnings).toEqual(["S1"]);
  });

  test("CK5: absent scope warnings render exactly like the base payload", async () => {
    // Guard: older agents and correctly scoped NodeRuns get no extra output.
    const payload: RenderInput = { ...base };
    __setWorkloadTestSeams({
      getNodeClientByName: () => fakeNodeClient(payload),
      nodeQueryTimeoutMs: 1000,
    });

    const human = await withCapturedIo(() => runDescribe(["node", "gpu1"]));

    expect(human.result).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toBe(renderNodeBudget(base));
    expect(human.stdout).not.toContain("Warning:");
  });
});
