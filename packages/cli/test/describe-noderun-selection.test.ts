import type * as remoteMod from "@llamactl/remote";

import { afterEach, beforeEach, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  __resetWorkloadTestSeams,
  __setWorkloadTestSeams,
  runDescribe,
} from "../src/commands/workload.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "../src/safe-fs.js";

let tmp = "";
const originalEnv = { ...process.env };

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "llamactl-describe-noderun-selection-"));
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

function writeNodeRunFile(fileName: string, metadataName: string, specLines: string[]): void {
  writeFileSync(
    join(process.env["LLAMACTL_WORKLOADS_DIR"]!, fileName),
    `${[
      "apiVersion: llamactl/v1",
      "kind: NodeRun",
      "metadata:",
      `  name: ${metadataName}`,
      "spec:",
      "  node: z13",
      "  infra:",
      "    - pkg: llama-cpp",
      "      version: b4500",
      ...specLines.map((line) => `  ${line}`),
    ].join("\n")}\n`,
    "utf8",
  );
}

function seamInfraList(): void {
  __setWorkloadTestSeams({
    getNodeClientByName: () =>
      ({
        infraList: { query: () => Promise.resolve([]) },
      }) as unknown as remoteMod.NodeClient,
    nodeQueryTimeoutMs: 1000,
  });
}

test("S1: describe noderun finds a non-canonical file by metadata.name", async () => {
  writeNodeRunFile("gpu1-copy.yaml", "gpu1", ["residency:", "  minResidencySeconds: 300"]);
  seamInfraList();

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "gpu1"]));

  expect(result).toBe(0);
  expect(stdout).toContain("Name:       gpu1\n");
  expect(stdout).toContain("minResidencySeconds 300,");
});

test("S2: describe noderun finds the target metadata.name in a differently named file", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu2", ["residency:", "  switchCooldownSeconds: 60"]);
  seamInfraList();

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "gpu2"]));

  expect(result).toBe(0);
  expect(stdout).toContain("Name:       gpu2\n");
  expect(stdout).toContain("switchCooldownSeconds 60,");
});

test("S3: describe noderun does not select a file stem whose metadata.name differs", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu2", ["residency:", "  switchCooldownSeconds: 60"]);
  seamInfraList();

  const { result, stdout, stderr } = await withCapturedIo(() => runDescribe(["noderun", "gpu1"]));

  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("NodeRun gpu1 not found");
});

test("S4: describe noderun falls back to a valid duplicate when the canonical file is invalid", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", ["residency:", "  unknownKnob: 1"]);
  writeNodeRunFile("gpu1-b.yaml", "gpu1", ["residency:", "  minResidencySeconds: 120"]);
  seamInfraList();

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "gpu1"]));

  expect(result).toBe(0);
  expect(stdout).toContain("minResidencySeconds 120,");
});

test("S5: describe noderun --json finds a non-canonical file by metadata.name", async () => {
  writeNodeRunFile("gpu1-copy.yaml", "gpu1", ["residency:", "  minResidencySeconds: 300"]);
  seamInfraList();

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "gpu1", "--json"]));

  expect(result).toBe(0);
  const parsed = JSON.parse(stdout) as {
    manifest?: { metadata?: { name?: string } };
    effectivePolicy?: {
      knobs?: { name: string; value: number; defaulted: boolean }[];
    };
  };
  expect(parsed.manifest?.metadata?.name).toBe("gpu1");
  expect(parsed.effectivePolicy?.knobs).toContainEqual({
    name: "minResidencySeconds",
    value: 300,
    defaulted: false,
  });
});

test("G1: describe noderun prefers the canonical file over a valid duplicate", async () => {
  writeNodeRunFile("gpu1.yaml", "gpu1", ["residency:", "  minResidencySeconds: 300"]);
  writeNodeRunFile("gpu1-copy.yaml", "gpu1", ["residency:", "  minResidencySeconds: 900"]);
  seamInfraList();

  const { result, stdout } = await withCapturedIo(() => runDescribe(["noderun", "gpu1"]));

  expect(result).toBe(0);
  expect(stdout).toContain("minResidencySeconds 300,");
  expect(stdout).not.toContain("minResidencySeconds 900");
});

test("G2: describe noderun reports a missing name when no files exist", async () => {
  seamInfraList();

  const { result, stdout, stderr } = await withCapturedIo(() => runDescribe(["noderun", "nope"]));

  expect(result).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).toContain("NodeRun nope not found");
});
