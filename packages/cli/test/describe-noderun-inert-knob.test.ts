import { type NodeClient, noderunSchema } from "@llamactl/remote";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  runDescribe,
} from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const BUDGET_GIB = 24;
const SAFETY_MARGIN_RATIO = 0.5;
const Z13_INERT_WARNING =
  "NodeRun 'z13' sets spec.budget.memoryGiB 24 and spec.residency.safetyMarginRatio 0.5: the explicit budget overrides the computed one, so admission and the residency planner never apply safetyMarginRatio; drop spec.residency.safetyMarginRatio or spec.budget.memoryGiB";
const NR1_INERT_WARNING =
  "NodeRun 'nr1' sets spec.budget.memoryGiB 24 and spec.residency.safetyMarginRatio 0.5: the explicit budget overrides the computed one, so admission and the residency planner never apply safetyMarginRatio; drop spec.residency.safetyMarginRatio or spec.budget.memoryGiB";

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-describe-noderun-inert-knob-"));
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
});

afterEach(() => {
  __resetWorkloadTestSeams();
  process.env = { ...originalEnv };
  rmSync(tmp, { recursive: true, force: true });
});

async function withCapturedIo<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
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
    return { result, stdout, stderr };
  } finally {
    process.stdout.write = stdoutOrig;
    process.stderr.write = stderrOrig;
  }
}

function writeNodeRun(name: string, node: string, extraSpecLines: string[]): void {
  writeFileSync(
    join(process.env["LLAMACTL_WORKLOADS_DIR"]!, `${name}.yaml`),
    `${[
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${name}`,
      "spec:",
      `  node: ${node}`,
      "  infra:",
      "    - pkg: llama-cpp",
      "      version: b4500",
      ...extraSpecLines.map((line) => `  ${line}`),
    ].join("\n")}\n`,
    "utf8",
  );
}

function seamInfraList(): void {
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        infraList: { query: () => Promise.resolve([]) },
      }) as unknown as NodeClient,
    nodeQueryTimeoutMs: 1000,
  });
}

function computedInertWarnings(name: string): string[] {
  return noderunSchema.nodeRunInertKnobWarnings({
    metadata: { name },
    spec: {
      budget: { memoryGiB: BUDGET_GIB },
      residency: { safetyMarginRatio: SAFETY_MARGIN_RATIO },
    },
  });
}

function expectComputedInertWarning(name: string, literal: string): string {
  const warnings = computedInertWarnings(name);
  expect(warnings).toEqual([literal]);
  const warning = warnings[0] ?? "";
  expect(
    warning.startsWith(
      `NodeRun '${name}' sets spec.budget.memoryGiB ${String(BUDGET_GIB)} and spec.residency.safetyMarginRatio ${String(SAFETY_MARGIN_RATIO)}:`,
    ),
  ).toBe(true);
  return warning;
}

function writeBudgetAndRatio(name: string, node: string): void {
  writeNodeRun(name, node, [
    "budget:",
    `  memoryGiB: ${String(BUDGET_GIB)}`,
    "residency:",
    `  safetyMarginRatio: ${String(SAFETY_MARGIN_RATIO)}`,
  ]);
}

// Kills: describe noderun never rendering the inert safetyMarginRatio warning.
test("I1: describe noderun warns when an explicit budget makes safetyMarginRatio inert", async () => {
  writeBudgetAndRatio("z13", "z13");
  seamInfraList();
  const warning = expectComputedInertWarning("z13", Z13_INERT_WARNING);

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "z13"]));

  expect(result).toBe(0);
  expect(stdout).toContain(`Warning:    ${warning}\n`);
  const residencyIndex = stdout.indexOf("Residency:");
  const warningIndex = stdout.indexOf("Warning:");
  const infraIndex = stdout.indexOf("Infra:");
  expect(warningIndex).toBeGreaterThan(residencyIndex);
  expect(warningIndex).toBeLessThan(infraIndex);
});

// Kills: the JSON payload omitting the same advisory operators see in text output.
test("I2: describe noderun --json includes inertKnobWarnings", async () => {
  writeBudgetAndRatio("z13", "z13");
  seamInfraList();
  const warning = expectComputedInertWarning("z13", Z13_INERT_WARNING);

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "z13", "--json"]));
  const parsed = JSON.parse(stdout) as Record<string, unknown>;

  expect(result).toBe(0);
  expect(parsed["inertKnobWarnings"]).toEqual([warning]);
  expect(parsed["effectivePolicy"]).toBeDefined();
  expect(parsed["manifest"]).toMatchObject({ kind: "NodeRun", metadata: { name: "z13" } });
  expect(parsed["liveInfra"]).toEqual([]);
  expect("knobScopeWarning" in parsed).toBe(false);
});

// Kills: the inert warning replacing, preceding, or swallowing the name/node scope warning.
test("I3: describe noderun prints scope then inert warnings and reports both in json", async () => {
  writeBudgetAndRatio("nr1", "z13");
  seamInfraList();
  const warning = expectComputedInertWarning("nr1", NR1_INERT_WARNING);

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "nr1"]));

  expect(result).toBe(0);
  const warningMatches = [...stdout.matchAll(/^Warning:.*$/gm)];
  expect(warningMatches).toHaveLength(2);
  const scopeWarning = warningMatches[0]?.[0] ?? "";
  const inertWarning = warningMatches[1]?.[0] ?? "";
  expect(scopeWarning).toContain("differs from spec.node 'z13'");
  expect(inertWarning).toBe(`Warning:    ${warning}`);
  expect(inertWarning).toContain(
    "sets spec.budget.memoryGiB 24 and spec.residency.safetyMarginRatio 0.5",
  );
  const scopeIndex = stdout.indexOf(scopeWarning);
  const inertIndex = stdout.indexOf(inertWarning);
  const infraIndex = stdout.indexOf("Infra:");
  expect(scopeIndex).toBeLessThan(inertIndex);
  expect(inertIndex).toBeLessThan(infraIndex);

  const jsonRun = await withCapturedIo(() => runDescribe(["noderun", "nr1", "--json"]));
  const parsed = JSON.parse(jsonRun.stdout) as Record<string, unknown>;

  expect(jsonRun.result).toBe(0);
  expect(typeof parsed["knobScopeWarning"]).toBe("string");
  const knobScopeWarning = parsed["knobScopeWarning"];
  if (typeof knobScopeWarning === "string") {
    expect(knobScopeWarning).toContain("differs from spec.node 'z13'");
  }
  expect(parsed["inertKnobWarnings"]).toEqual([warning]);
});

// Guard: an explicit budget by itself is a valid policy and needs no advisory key.
test("G1: describe noderun with budget alone prints no warning and omits inertKnobWarnings", async () => {
  writeNodeRun("z13", "z13", ["budget:", `  memoryGiB: ${String(BUDGET_GIB)}`]);
  seamInfraList();

  const human = await withCapturedIo(() => runDescribe(["noderun", "z13"]));
  expect(human.result).toBe(0);
  expect(human.stdout).not.toContain("Warning:");

  const jsonRun = await withCapturedIo(() => runDescribe(["noderun", "z13", "--json"]));
  const parsed = JSON.parse(jsonRun.stdout) as Record<string, unknown>;
  expect(jsonRun.result).toBe(0);
  expect("inertKnobWarnings" in parsed).toBe(false);
});

// Guard: a ratio by itself still feeds the computed budget and needs no advisory key.
test("G2: describe noderun with safetyMarginRatio alone prints no warning and omits inertKnobWarnings", async () => {
  writeNodeRun("z13", "z13", ["residency:", `  safetyMarginRatio: ${String(SAFETY_MARGIN_RATIO)}`]);
  seamInfraList();

  const human = await withCapturedIo(() => runDescribe(["noderun", "z13"]));
  expect(human.result).toBe(0);
  expect(human.stdout).not.toContain("Warning:");

  const jsonRun = await withCapturedIo(() => runDescribe(["noderun", "z13", "--json"]));
  const parsed = JSON.parse(jsonRun.stdout) as Record<string, unknown>;
  expect(jsonRun.result).toBe(0);
  expect("inertKnobWarnings" in parsed).toBe(false);
});

// Guard: the inert-knob advisory never changes the rendered budget or refuses describe.
test("G3: describe noderun still renders the explicit budget and exits zero with both knobs", async () => {
  writeBudgetAndRatio("z13", "z13");
  seamInfraList();

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "z13"]));

  expect(result).toBe(0);
  expect(stdout).toContain("Budget:     24.0 GiB (spec.budget.memoryGiB)\n");
});
