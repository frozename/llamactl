// #519: `describe node` must render each invalid-NodeRun warning as a
// `Warning:` line after any knob-scope warnings and before any inert-knob
// warnings. At the pinned base renderNodeBudget ignores the payload field, so
// the CI cases fail BY ASSERTION — never by an import or type error. The env
// sandbox is set here per test: the check runs from the repo root, so the
// package bunfig preloads do not fire.
import type * as remoteMod from "@llamactl/remote";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  type NodeBudgetView,
  renderNodeBudget,
  runDescribe,
} from "../src/commands/workload.js";
import { mkdtempSync, rmSync } from "../src/safe-fs.js";
import { sandboxOperatorStorage } from "./storage-sandbox.js";

const originalEnv = { ...process.env };
let tmp = "";

const base: NodeBudgetView = {
  budget: 36,
  budgetSource: "noderun",
  reserved: 0,
  safetyMarginRatio: { defaulted: false, value: 0.5 },
  workloads: [],
};

type RenderInput = Parameters<typeof renderNodeBudget>[0];
type WarningExtras = {
  invalidNodeRunWarnings?: string[];
  knobScopeWarnings?: string[];
  inertKnobWarnings?: string[];
};

function extrasInput(extras: WarningExtras): RenderInput {
  return extras as RenderInput;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-describe-node-invalid-noderun-"));
  sandboxOperatorStorage(process.env, tmp);
});

afterEach(() => {
  __resetWorkloadTestSeams();
  rmSync(tmp, { recursive: true, force: true });
  for (const k of Object.keys(process.env)) Reflect.deleteProperty(process.env, k);
  Object.assign(process.env, originalEnv);
  tmp = "";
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

describe("renderNodeBudget invalidNodeRunWarnings", () => {
  test("CI1: invalid-NodeRun warnings render directly after the Budget line", () => {
    // Kills: describe node querying the advisory but leaving it out of the human rendering.
    const extras = extrasInput({ invalidNodeRunWarnings: ["I1", "I2"] });
    const lines = renderNodeBudget({ ...base, ...extras }).split("\n");

    expect(lines.join("\n")).toContain("Warning:  I1\nWarning:  I2");
    const budgetIndex = lines.findIndex((line) => line.startsWith("Budget:"));
    expect(budgetIndex).toBeGreaterThanOrEqual(0);
    expect(lines[budgetIndex + 1]).toBe("Warning:  I1");
    expect(lines[budgetIndex + 2]).toBe("Warning:  I2");
  });

  test("CI2: invalid-NodeRun warnings render between the knob-scope and inert-knob warnings", () => {
    // Kills: ordering by payload field or rendering the three advisory groups in the wrong order.
    const extras = extrasInput({
      knobScopeWarnings: ["K"],
      invalidNodeRunWarnings: ["I"],
      inertKnobWarnings: ["N"],
    });
    const lines = renderNodeBudget({ ...base, ...extras }).split("\n");

    expect(lines[0]).toContain("Budget:");
    expect(lines[1]).toBe("Warning:  K");
    expect(lines[2]).toBe("Warning:  I");
    expect(lines[3]).toBe("Warning:  N");
    expect(lines[4]).toBe("Workloads:");
  });

  test("CI3: describe node renders an invalid-NodeRun warning in human mode", async () => {
    // Kills: render-only support without carrying the field through the describe query path.
    const payload = { ...base, ...extrasInput({ invalidNodeRunWarnings: ["I"] }) };
    __setWorkloadTestSeams({
      getNodeClientByName: () => fakeNodeClient(payload),
      nodeQueryTimeoutMs: 1000,
    });

    const human = await withCapturedIo(() => runDescribe(["node", "local"]));

    expect(human.result).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Warning:  I");
  });

  test("G1: absent or empty invalidNodeRunWarnings render no Warning: line", async () => {
    // Guard: older agents and nodes with valid files get no extra output.
    __setWorkloadTestSeams({
      getNodeClientByName: () => fakeNodeClient({ ...base }),
      nodeQueryTimeoutMs: 1000,
    });
    const absent = await withCapturedIo(() => runDescribe(["node", "local"]));
    expect(absent.result).toBe(0);
    expect(absent.stdout).not.toContain("Warning:");

    __setWorkloadTestSeams({
      getNodeClientByName: () =>
        fakeNodeClient({ ...base, ...extrasInput({ invalidNodeRunWarnings: [] }) }),
      nodeQueryTimeoutMs: 1000,
    });
    const empty = await withCapturedIo(() => runDescribe(["node", "local"]));
    expect(empty.result).toBe(0);
    expect(empty.stdout).not.toContain("Warning:");
  });

  test("G2: describe node --json passes invalidNodeRunWarnings through unchanged", async () => {
    // Guard: structured output is the raw agent payload, not the human renderer's projection.
    const payload = { ...base, ...extrasInput({ invalidNodeRunWarnings: ["I"] }) };
    __setWorkloadTestSeams({
      getNodeClientByName: () => fakeNodeClient(payload),
      nodeQueryTimeoutMs: 1000,
    });

    const json = await withCapturedIo(() => runDescribe(["node", "local", "--json"]));

    expect(json.result).toBe(0);
    expect(json.stderr).toBe("");
    const parsed = JSON.parse(json.stdout) as { invalidNodeRunWarnings?: unknown };
    expect(parsed.invalidNodeRunWarnings).toEqual(["I"]);
  });
});
