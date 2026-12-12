import { noderunSchema, noderunStore } from "@llamactl/remote";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runGet } from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

const BUDGET_GIB = 24;
const SAFETY_MARGIN_RATIO = 0.5;
const MIN_RESIDENCY_SECONDS = 30;

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-get-noderuns-knob-warnings-"));
  process.env["LLAMACTL_WORKLOADS_DIR"] = join(tmp, "workloads");
  process.env["LOCAL_AI_RUNTIME_DIR"] = join(tmp, "runtime");
  mkdirSync(process.env["LLAMACTL_WORKLOADS_DIR"], { recursive: true });
  mkdirSync(process.env["LOCAL_AI_RUNTIME_DIR"], { recursive: true });
});

afterEach(() => {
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

type NodeRunKnobs = Pick<noderunSchema.NodeRun["spec"], "budget" | "residency">;

function manifestShape(
  name: string,
  node: string,
  knobs: NodeRunKnobs = {},
): noderunSchema.NodeRun {
  return {
    apiVersion: "llamactl/v1",
    kind: "NodeRun",
    metadata: { name, labels: {} },
    spec: {
      node,
      ...(knobs.budget === undefined ? {} : { budget: knobs.budget }),
      ...(knobs.residency === undefined ? {} : { residency: knobs.residency }),
      infra: [
        {
          pkg: "llama-cpp",
          version: "b4500",
          service: false,
          env: {},
          replicas: 1,
        },
      ],
    },
  };
}

function writeBudgetOnly(name: string, node: string): void {
  writeNodeRun(name, node, ["budget:", `  memoryGiB: ${String(BUDGET_GIB)}`]);
}

function writeBudgetAndRatio(name: string, node: string): void {
  writeNodeRun(name, node, [
    "budget:",
    `  memoryGiB: ${String(BUDGET_GIB)}`,
    "residency:",
    `  safetyMarginRatio: ${String(SAFETY_MARGIN_RATIO)}`,
  ]);
}

function writeMinResidency(name: string, node: string): void {
  writeNodeRun(name, node, [
    "residency:",
    `  minResidencySeconds: ${String(MIN_RESIDENCY_SECONDS)}`,
  ]);
}

function writeR3Fixtures(): void {
  writeBudgetAndRatio("zz", "yy");
  writeNodeRun("mm", "mm", []);
  writeMinResidency("aa", "bb");
}

function expectScopeWarning(manifest: noderunSchema.NodeRun, prefix: string): string {
  const warning = noderunSchema.nodeRunKnobScopeMismatch(manifest);
  expect(warning).not.toBeNull();
  const text = warning ?? "";
  expect(text.startsWith(prefix)).toBe(true);
  return text;
}

function expectInertWarning(manifest: noderunSchema.NodeRun, prefix: string): string {
  const warnings = noderunSchema.nodeRunInertKnobWarnings(manifest);
  expect(warnings).toHaveLength(1);
  const warning = warnings[0] ?? "";
  expect(warning.startsWith(prefix)).toBe(true);
  return warning;
}

type TableRow = {
  name: string;
  node: string;
  phase: string;
  infra: string;
};

function currentRows(): TableRow[] {
  return noderunStore.listNodeRuns().map((manifest) => ({
    name: manifest.metadata.name,
    node: manifest.spec.node,
    phase: manifest.status?.phase ?? "Pending",
    infra: manifest.spec.infra.map((item) => `${item.pkg}@${item.version}`).join(","),
  }));
}

function tableText(rows: readonly TableRow[]): string {
  const pad = (value: string, width: number): string =>
    value.length >= width ? value : value + " ".repeat(width - value.length);
  const nameW = Math.max(4, ...rows.map((row) => row.name.length));
  const nodeW = Math.max(4, ...rows.map((row) => row.node.length));
  const phaseW = Math.max(5, ...rows.map((row) => row.phase.length));
  const lines = [
    `${pad("NAME", nameW)}  ${pad("NODE", nodeW)}  ${pad("PHASE", phaseW)}  INFRA`,
    ...rows.map(
      (row) =>
        `${pad(row.name, nameW)}  ${pad(row.node, nodeW)}  ${pad(row.phase, phaseW)}  ${row.infra}`,
    ),
  ];
  return lines.map((line) => `${line}\n`).join("");
}

function countExactLine(text: string, expected: string): number {
  return text.split("\n").filter((line) => line === expected).length;
}

function warningLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.startsWith("warning: "));
}

test("R1: get noderuns prints a mis-scoped budget warning after the table", async () => {
  writeBudgetOnly("nr1", "z13");
  const manifest = manifestShape("nr1", "z13", { budget: { memoryGiB: BUDGET_GIB } });
  const scope = expectScopeWarning(
    manifest,
    "NodeRun 'nr1' sets spec.budget but metadata.name 'nr1' differs from spec.node 'z13'",
  );
  const table = tableText(currentRows());
  const rowLine = table.trimEnd().split("\n")[1] ?? "";

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout.startsWith(table)).toBe(true);
  const warningLine = `warning: ${scope}`;
  expect(countExactLine(stdout, warningLine)).toBe(1);
  expect(stdout.indexOf(warningLine)).toBeGreaterThan(stdout.indexOf(rowLine));
  expect(stderr).toBe("");
});

test("R2: get noderuns prints an inert safetyMarginRatio warning without a scope warning", async () => {
  writeBudgetAndRatio("z13", "z13");
  const manifest = manifestShape("z13", "z13", {
    budget: { memoryGiB: BUDGET_GIB },
    residency: { safetyMarginRatio: SAFETY_MARGIN_RATIO },
  });
  const inert = expectInertWarning(
    manifest,
    "NodeRun 'z13' sets spec.budget.memoryGiB 24 and spec.residency.safetyMarginRatio 0.5:",
  );
  const table = tableText(currentRows());
  const rowLine = table.trimEnd().split("\n")[1] ?? "";

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout.startsWith(table)).toBe(true);
  const warningLine = `warning: ${inert}`;
  expect(countExactLine(stdout, warningLine)).toBe(1);
  expect(stdout.indexOf(warningLine)).toBeGreaterThan(stdout.indexOf(rowLine));
  expect(warningLines(stdout).some((line) => line.includes("differs from spec.node"))).toBe(false);
  expect(stderr).toBe("");
});

test("R3: get noderuns emits sorted scope warnings before each manifest's inert warnings", async () => {
  writeR3Fixtures();
  const aaManifest = manifestShape("aa", "bb", {
    residency: { minResidencySeconds: MIN_RESIDENCY_SECONDS },
  });
  const zzManifest = manifestShape("zz", "yy", {
    budget: { memoryGiB: BUDGET_GIB },
    residency: { safetyMarginRatio: SAFETY_MARGIN_RATIO },
  });
  const aaScope = expectScopeWarning(
    aaManifest,
    "NodeRun 'aa' sets spec.residency but metadata.name 'aa' differs from spec.node 'bb'",
  );
  const zzScope = expectScopeWarning(
    zzManifest,
    "NodeRun 'zz' sets spec.budget and spec.residency but metadata.name 'zz' differs from spec.node 'yy'",
  );
  const zzInert = expectInertWarning(
    zzManifest,
    "NodeRun 'zz' sets spec.budget.memoryGiB 24 and spec.residency.safetyMarginRatio 0.5:",
  );
  const table = tableText(currentRows());
  const lastRowLine = table.trimEnd().split("\n").at(-1) ?? "";

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout.startsWith(table)).toBe(true);
  const expectedLines = [`warning: ${aaScope}`, `warning: ${zzScope}`, `warning: ${zzInert}`];
  const actualLines = warningLines(stdout);
  expect(actualLines).toEqual(expectedLines);
  const lastRowIndex = stdout.indexOf(lastRowLine);
  for (const line of expectedLines) {
    expect(stdout.indexOf(line)).toBeGreaterThan(lastRowIndex);
  }
  expect(actualLines.some((line) => line.includes("NodeRun 'mm'"))).toBe(false);
  expect(stderr).toBe("");
});

test("G1: get noderuns prints only the table for correctly scoped and infra-only NodeRuns", async () => {
  writeBudgetOnly("z13", "z13");
  writeNodeRun("z13-infra", "z13", []);
  const expected = tableText(currentRows());

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout).toBe(expected);
  expect(stdout).not.toContain("warning:");
  expect(stderr).toBe("");
});

test("G2: get noderuns --json remains warning-free machine output", async () => {
  writeR3Fixtures();

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns", "--json"]));

  expect(result).toBe(0);
  expect(stdout).toBe(`${JSON.stringify(noderunStore.listNodeRuns(), null, 2)}\n`);
  expect(stdout).not.toContain("warning:");
  expect(stderr).toBe("");
});

test("G3: get noderuns reports an empty workloads dir", async () => {
  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout).toBe("No NodeRuns registered.\n");
  expect(stderr).toBe("");
});
