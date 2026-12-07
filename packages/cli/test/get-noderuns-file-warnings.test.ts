import { noderunSchema, noderunStore } from "@llamactl/remote";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runGet } from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let tmp = "";
const originalEnv = { ...process.env };

function workloadsDir(): string {
  const dir = process.env["LLAMACTL_WORKLOADS_DIR"];
  if (dir === undefined) throw new Error("LLAMACTL_WORKLOADS_DIR not set");
  return dir;
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-get-noderuns-file-warnings-"));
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

function writeNodeRun(file: string, name: string, node: string, extraSpecLines: string[]): void {
  writeFileSync(
    join(workloadsDir(), file),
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

function writeBadResidency(file: string, name: string, node: string): void {
  // minResidencySecs is an unknown spec.residency key, so validation fails.
  writeNodeRun(file, name, node, ["residency:", "  minResidencySecs: 30"]);
}

function warningLines(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.startsWith("warning: "));
}

function countExactLine(text: string, expected: string): number {
  return text.split("\n").filter((line) => line === expected).length;
}

test("R1: get noderuns prints an invalid-file warning next to a valid table", async () => {
  writeNodeRun("z13.yaml", "z13", "z13", []);
  writeBadResidency("bad.yaml", "bad", "bad");

  const invalid = noderunStore.listInvalidNodeRuns();
  expect(invalid).toHaveLength(1);
  const entry = invalid[0];
  expect(entry?.file).toBe("bad.yaml");
  expect(entry?.name).toBe("bad");
  expect(entry?.node).toBe("bad");
  const warningLine = `warning: ${noderunStore.invalidNodeRunWarning(entry ?? invalidInvalid())}`;
  expect(warningLine).toContain("bad.yaml");

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  const z13Row = stdout.split("\n").find((line) => line.startsWith("z13")) ?? "";
  expect(z13Row).not.toBe("");
  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(countExactLine(stdout, warningLine)).toBe(1);
  expect(stdout.indexOf(warningLine)).toBeGreaterThan(stdout.indexOf(z13Row));
  expect(stdout.split("\n").some((line) => line.startsWith("bad"))).toBe(false);
});

test("R2: get noderuns reports an invalid file with no valid NodeRuns", async () => {
  writeBadResidency("bad.yaml", "bad", "bad");

  const invalid = noderunStore.listInvalidNodeRuns();
  expect(invalid).toHaveLength(1);
  const entry = invalid[0];
  expect(entry?.file).toBe("bad.yaml");
  const expected = `No NodeRuns registered.\nwarning: ${noderunStore.invalidNodeRunWarning(entry ?? invalidInvalid())}\n`;

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout).toBe(expected);
  expect(stderr).toBe("");
});

test("R3: get noderuns prints a shadowed-file warning after the table", async () => {
  writeNodeRun("z13.yaml", "z13", "z13", []);
  writeNodeRun("z13-old.yaml", "z13", "z13", []);

  const shadowed = noderunStore.listShadowedNodeRuns();
  expect(shadowed).toEqual([{ file: "z13-old.yaml", name: "z13", shadowedBy: "z13.yaml" }]);
  const warningLine = `warning: ${noderunStore.shadowedNodeRunWarning(shadowed[0] ?? shadowedInvalid())}`;

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  const z13Rows = stdout.split("\n").filter((line) => line.startsWith("z13"));
  expect(z13Rows).toHaveLength(1);
  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(countExactLine(stdout, warningLine)).toBe(1);
  expect(stdout.indexOf(warningLine)).toBeGreaterThan(stdout.indexOf(z13Rows[0] ?? ""));
});

test("R4: get noderuns emits knob warnings, then shadowed, then invalid lines in file order", async () => {
  writeNodeRun("aa.yaml", "aa", "bb", ["residency:", "  minResidencySeconds: 30"]);
  writeNodeRun("z13.yaml", "z13", "z13", []);
  writeNodeRun("z13-old.yaml", "z13", "z13", []);
  writeBadResidency("b-bad.yaml", "b-bad", "b-bad");
  writeBadResidency("a-bad.yaml", "a-bad", "a-bad");

  const aa = noderunStore.listNodeRuns().find((m) => m.metadata.name === "aa");
  expect(aa).toBeDefined();
  const aaScope = noderunSchema.nodeRunKnobScopeMismatch(aa ?? manifestMissing());
  expect(aaScope).not.toBeNull();
  const shadowed = noderunStore.listShadowedNodeRuns();
  expect(shadowed).toEqual([{ file: "z13-old.yaml", name: "z13", shadowedBy: "z13.yaml" }]);
  const invalid = noderunStore.listInvalidNodeRuns();
  expect(invalid.map((e) => e.file)).toEqual(["a-bad.yaml", "b-bad.yaml"]);
  const expected = [
    `warning: ${aaScope ?? ""}`,
    `warning: ${noderunStore.shadowedNodeRunWarning(shadowed[0] ?? shadowedInvalid())}`,
    `warning: ${noderunStore.invalidNodeRunWarning(invalid[0] ?? invalidInvalid())}`,
    `warning: ${noderunStore.invalidNodeRunWarning(invalid[1] ?? invalidInvalid())}`,
  ];

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stderr).toBe("");
  expect(warningLines(stdout)).toEqual(expected);
});

test("G1: get noderuns --json stays warning-free machine output with all fixtures", async () => {
  writeNodeRun("aa.yaml", "aa", "bb", ["residency:", "  minResidencySeconds: 30"]);
  writeNodeRun("z13.yaml", "z13", "z13", []);
  writeNodeRun("z13-old.yaml", "z13", "z13", []);
  writeBadResidency("b-bad.yaml", "b-bad", "b-bad");
  writeBadResidency("a-bad.yaml", "a-bad", "a-bad");

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns", "--json"]));

  expect(result).toBe(0);
  expect(stdout).toBe(`${JSON.stringify(noderunStore.listNodeRuns(), null, 2)}\n`);
  expect(stdout).not.toContain("warning:");
  expect(stderr).toBe("");
});

test("G2: get noderuns ignores wrong-kind, non-yaml and unparseable files without warnings", async () => {
  writeNodeRun("z13.yaml", "z13", "z13", []);
  writeFileSync(
    join(workloadsDir(), "modelrun.yaml"),
    `${["apiVersion: llamactl/v1", "kind: ModelRun", "metadata:", "  name: mr1", "spec:", "  node: z13"].join("\n")}\n`,
    "utf8",
  );
  writeFileSync(join(workloadsDir(), "notes.txt"), "not a manifest\n", "utf8");
  writeFileSync(join(workloadsDir(), "broken.yaml"), "kind: NodeRun\n  - : [\n", "utf8");

  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(warningLines(stdout)).toEqual([]);
  expect(stderr).toBe("");
});

test("G3: get noderuns reports an empty workloads dir", async () => {
  const { result, stdout, stderr } = await withCapturedIo(() => runGet(["noderuns"]));

  expect(result).toBe(0);
  expect(stdout).toBe("No NodeRuns registered.\n");
  expect(stderr).toBe("");
});

function invalidInvalid(): noderunStore.InvalidNodeRunFile {
  throw new Error("expected an invalid NodeRun entry");
}

function shadowedInvalid(): noderunStore.ShadowedNodeRunFile {
  throw new Error("expected a shadowed NodeRun entry");
}

function manifestMissing(): noderunSchema.NodeRun {
  throw new Error("expected the aa manifest");
}
