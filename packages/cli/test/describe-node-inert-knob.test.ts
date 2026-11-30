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

function budgetWithWarnings(inertKnobWarnings: string[]): RenderInput {
  return { ...base, inertKnobWarnings };
}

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

describe("renderNodeBudget inertKnobWarnings", () => {
  test("CN1: one warning renders directly after the Budget line", () => {
    // Kills: renderNodeBudget dropping the advisory, or placing it away from the budget readout.
    const lines = renderNodeBudget(budgetWithWarnings(["msg I"])).split("\n");

    expect(lines[0]).toBe("Budget:   0.0 / 36.0 GiB (spec.budget.memoryGiB)");
    expect(lines[1]).toBe("Warning:  msg I");
    expect(lines[2]).toBe("Workloads:");
  });

  test("CN2: two warnings render consecutively and in order", () => {
    // Kills: collapsing, sorting, or truncating the advisory list.
    const lines = renderNodeBudget(budgetWithWarnings(["A", "B"])).split("\n");

    expect(lines[1]).toBe("Warning:  A");
    expect(lines[2]).toBe("Warning:  B");
  });

  test("CN3: absent and empty warning fields render exactly like the base payload", () => {
    // Guard: older agents and empty advisory lists get no extra output.
    const expected = renderNodeBudget(base);
    const absent = renderNodeBudget({ ...base });
    const empty = renderNodeBudget(budgetWithWarnings([]));

    expect(absent).toBe(expected);
    expect(absent).not.toContain("Warning:");
    expect(empty).toBe(expected);
    expect(empty).not.toContain("Warning:");
  });

  test("CN4: describe node renders warnings in human mode and passes them through in json mode", async () => {
    // Kills: describe node querying the field but rendering only the budget table.
    const warnings = ["msg I"];
    const payload = budgetWithWarnings(warnings);
    __setWorkloadTestSeams({
      getNodeClientByName: () =>
        ({
          nodeBudget: { query: () => Promise.resolve(payload) },
        }) as unknown as remoteMod.NodeClient,
      nodeQueryTimeoutMs: 1000,
    });

    const human = await withCapturedIo(() => runDescribe(["node", "gpu1"]));
    expect(human.result).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("\nWarning:  msg I\n");

    const json = await withCapturedIo(() => runDescribe(["node", "gpu1", "--json"]));
    expect(json.result).toBe(0);
    expect(json.stderr).toBe("");
    const parsed = JSON.parse(json.stdout) as { inertKnobWarnings?: unknown };
    expect(parsed.inertKnobWarnings).toEqual(warnings);
  });
});
